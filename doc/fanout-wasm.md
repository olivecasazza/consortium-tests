# fanout-wasm — unkernel wasm microVM swarm (experimental)

`nix/fanout-wasm/` is a third fleet, alongside `nix/fanout-vms/` (fanout64,
QEMU microVMs) and `vm-gpu/`: N aarch64 Linux guests booted by
[unkernel](https://github.com/pithings/unkernel) — Linux 7.x compiled
straight to WebAssembly, with a real MMU and an aarch64 CPU emulator
(`kwemu`) for user space — as in-process wasm instances inside one Node
process. It needs no QEMU, no KVM, no HVF and no VM-capable host: the guests
are wasm linear memory. (Both hosts the numbers below were taken on have
`/dev/kvm`, because fanout64 ran on them for the comparison; nothing in
fanout-wasm uses it.)

Three drivers share the fleet:

- `swarm.mjs` (`nix run .#fanout-wasm`) brings N guests up with sshd and
  verifies them; with `--up` it stays resident so `claw`/`cast` can fan
  out into it over real SSH. Guest writes stay in memory.
- `closure-bench.mjs` (`nix run .#fanout-wasm-closure`) is fanout64's
  closure-distribution benchmark on this fleet: a real Nix store path,
  relayed log2-fanout with fanout64's own per-hop command into every
  guest's Nix store on a real ext4 disk.
- `build-demo.mjs` (`nix run .#fanout-wasm-build`) distributes a real Nix
  build — a merge sort as a derivation graph — across the guests, twice:
  with Nix's own remote builders, and with consortium's scatter–gather
  design (guests exchange intermediates directly). See "Distributed Nix
  builds".

**This does not replace fanout64.** It measures the same thing on a fleet
that needs no virtualization, and on the same host it comes up faster and
distributes a closure several times slower (see "Head-to-head").

## Real inbound networking, not a side channel

unkernel's shipped backends (`directBackend()`, `wispBackend()`) are
outbound-only NAT: the guest can reach the internet, but nothing external
can open a connection *into* it — its own README says so plainly
("inbound connections and datagrams" are not implemented). The only
documented way in is `vm.connect()`/`vm.fetch()`, which tunnel over vsock,
a side channel with no relation to the guest's real network stack.

`hostfwd.mjs` implements the real thing: a host TCP connection becomes an
ordinary inbound TCP flow on the guest's actual NIC, indistinguishable (from
inside the guest) from a real peer connecting. **No fork of unkernel, no
rebuild.** unkernel's `NetStack` — the user-mode TCP/IP stack that
terminates the guest's Ethernet frames — is part of its public API
(`import { NetStack } from "unkernel"`), and `createKernel({ net })` accepts
an already-constructed `NetStack` instance directly, bypassing its own
internal (outbound-only) wrapping. `NetStack` exposes exactly the two
primitives a new connection needs — `sendTcp()` to emit a frame to the
guest, and the `tcp` map a received frame is dispatched through — and both
are plain public class members, not a private implementation detail. So:

1. Pick a synthetic peer address inside the guest's own subnet (`10.0.2.254`
   — the guest's ARP handler already answers for *any* address in
   `10.0.2.0/24` with the gateway's MAC, since the whole virtual subnet is
   one L2 peer from the guest's side; no NetStack change needed there).
2. Register a connection object in `NetStack.tcp` under the key its
   dispatch will compute for the guest's reply, then **actively open** the
   connection ourselves — send the first SYN, rather than wait for one
   (the reverse of what `NetStack`'s own connection class does: it only
   ever answers a SYN the guest sent).
3. Once the guest's SYN-ACK arrives, `NetStack`'s existing dispatch finds
   the pre-registered entry and calls `.input()` on it exactly as it would
   on one of its own — bridge that established flow to the real, already
   -accepted host socket.

See `hostfwd.mjs`'s header comment for the full design, including the one
real simplification it makes (the guest's advertised MSS/window-scale never
reaches a dispatched-but-not-newly-created flow in `NetStack`, so this
forwarder runs at a conservative, safe default MSS of 536 instead of 1460 —
correct, just not maximally efficient; irrelevant for SSH-sized traffic).
The host listener allows half-open sockets: a client that sends its request,
then EOF, then waits for the answer (`nc < file`) gets the answer. Without
that, Node ends the host socket on the client's EOF and drops the reply —
an earlier version of this file did exactly that.

**Proof, not a claim:** inside a forwarded guest, `cat /proc/net/tcp` shows
a real `ESTABLISHED` row between `10.0.2.15:22` (the guest) and
`10.0.2.254:<ephemeral>` (the synthetic host peer) — a side channel would
never appear there at all; only a connection the guest's own kernel is
actually tracking does.

### Guest-to-guest

`NetStack` refuses its backend entirely for any address inside a guest's
own `/24` other than the gateway, so one guest can never address another's
subnet. Each guest gets a synthetic address *outside* it
(`guestPeerAddress()`, `10.0.3.x`); `withGuestPeers()` wraps the backend so
dialing one opens the same active-open flow `hostfwd.mjs` uses for host
connections, into the target guest's own `NetStack`, and bridges the two
flows directly — no real socket in the middle. `swarm.mjs` verifies it with
a real byte exchange between two guests (`guest_to_guest_verified`), and
`closure-bench.mjs` runs every relay hop over it.

Two traps on the way, both worth recording: every guest's *own* address is
`10.0.2.15`, so dialing that from guest A reaches guest A, not guest B; and
a bare `nc -zv` "open" proves only a handshake — the check reads back the
bytes.

### Threads

An inline unkernel guest runs on the thread that created it, and unkernel's
own `worker: true` only takes a serializable network *spec*
(`worker-host.ts`, `checkWorkerOptions`), so it cannot carry the custom
`NetStack` this harness needs. Both drivers therefore shard the fleet across
their own `worker_threads` (`shards.mjs`; default: one per host core, guest
i on worker i mod workers). Each worker restores its guests inline with
their own `NetStack`s; a guest-to-guest hop within a worker is the
in-process bridge, and a hop between workers is the same bridge opened on
the worker that owns the target guest, with the dialing guest's side
proxied over a `MessagePort` — still no real socket. The kernel is compiled
once, by the capture guest, and the compiled `WebAssembly.Module` is handed
to every worker.

## How `swarm.mjs` works

1. **Capture.** Boot one guest, `apk add openssh-server`, bake the fixture
   public key into `/root/.ssh/authorized_keys`, start `sshd`, then
   `vm.snapshot()`.
2. **Restore** the snapshot N times across the workers, each guest with its
   own `NetStack` and `hostfwd.mjs` forward (host port `23100+i` → guest
   port 22).
3. **Verify**, the same three properties fanout64 checks, over `exec`: a
   durable per-node write/read-back (`payload_verified`), distinct nonces
   across nodes (`state_isolation_verified`), and distinct
   `/proc/sys/kernel/random/uuid` draws (`entropy_isolation_verified`) —
   plus `guest_to_guest_verified` (above).
4. `--up --out-dir DIR` keeps the fleet resident and writes
   `DIR/ssh_config` (`Host wasm1`..`wasmN`) plus `DIR/inventory.toml`:

   ```sh
   nix run .#fanout-wasm -- --count 8 --up --out-dir /tmp/fw &
   claw -w 'wasm[1-8]' --options="-F /tmp/fw/ssh_config" uname -a
   kill %1   # tears the fleet down
   ```

   Run against the built `claw` binary: 8 distinct
   `/proc/sys/kernel/random/uuid` values back, exit 0.

## How `closure-bench.mjs` works

1. **Capture**, on the main thread: one guest with a disk attached
   (`golden.img`, unkernel's `FileDisk`), formatted ext4 and mounted at
   `/nix`, with Nix (Alpine community's package), sshd, the fixture key
   pair, and host-key checking off for peers. Snapshot. Every guest comes
   back from it with its store mounted and sshd running — as fanout64's
   guests come back from their snapshot.
2. **Restore** N guests across the workers, each with its own clone of
   `golden.img`. A restore's disks must report exactly the write generation
   and `stamp` (size + mtime, to the nanosecond) the snapshot recorded, so
   each clone gets the bytes, the write-generation sidecar, and the mtime
   via `touch -r` — `fs.utimesSync` only has millisecond precision and
   fails the check. The images live on `/dev/shm` when it has room and are
   cloned hole-preserving (`cp --sparse=always`); see "What was slow".
3. **Deploy**: the host `nix copy`s the store path into guest 0 over
   `ssh-ng`, through guest 0's SSH forward. Then relay log2-fanout (round
   r: every node that has it copies to node i + 2^r), each hop exactly
   fanout64's relay command (consortium-nix `cascade_executor.rs`), run on
   the source guest:

   ```sh
   nix copy --no-check-sigs --to ssh-ng://root@<target> <store path>
   ```
4. **Verify** every node in one exec: the binary's exact output
   (`--expect-stdout`), the path valid in that node's store with the NAR
   hash the host has, and `/nix` really ext4 on `/dev/wdb`, not tmpfs.

The payload has to run on Alpine (musl) aarch64 guests whatever the host
is, so the flake app passes nixpkgs' static aarch64 `hello`
(`legacyPackages.aarch64-linux.pkgsStatic.hello`, from the binary cache;
NAR 330,920 bytes). fanout64 copies the glibc `hello` for its own guests
(NAR 279,624 bytes). Each is one store path with nothing else to copy:
fanout64's dependencies are already in its guests' immutable store, and the
static build has none.

## Head-to-head vs fanout64

On hp02, a nixlab worker otherwise idle (1-minute load 0.76 before the
first run): Xeon E5-2650 v3, 40 hardware threads, 62 GiB RAM, KVM, rotational
RAID storage. Both harnesses run interleaved — run *i* of each size back to
back — 3 runs per size, median with min–max. The load average during the
runs (1.6–15.1) is the harnesses' own: it lags the previous run.

| N  | fanout64 readiness | wasm `closure-bench` readiness | wasm `swarm` readiness | fanout64 deployment | wasm deployment |
|----|--------------------|--------------------------------|------------------------|---------------------|-----------------|
| 8  | 2.264 s (2.243–2.298) | 0.868 s (0.830–0.877) | 0.598 s (0.596–0.599) | 1.931 s (1.910–1.955) | 12.830 s (12.819–12.973) |
| 32 | 2.313 s (2.309–2.448) | 1.373 s (1.207–2.048) | 0.933 s (0.918–1.041) | 3.079 s (3.056–3.121) | 20.792 s (20.668–20.885) |
| 64 | 2.928 s (2.911–2.948) | 1.965 s (1.882–2.004) | 1.279 s (1.252–1.466) | 4.330 s (4.306–4.360) | 28.691 s (28.402–28.955) |

(`swarm` was measured in an earlier interleaved batch on the same host;
fanout64's medians in that batch were within 2 % of these for readiness and
within 5.3 % for deployment.)

What this shows:

- **Readiness: wasm wins**, 1.5–2.6× with a disk per guest, 2.3–3.9× without
  one.
- **Deployment, the same work per hop: fanout64 wins, ~6.6× at 64 nodes.**
  wasm's host-to-seed copy takes ~2.0–2.3 s and each relay round ~3.1–3.6 s
  on this host. A hop starts `nix`, an SSH session and a remote
  `nix-daemon`, and in these guests all of that is aarch64 user space under
  kwemu's emulation; in fanout64 it runs natively under KVM. Measured on a
  faster host, one hop broke down into ~0.3–0.5 s of Nix client startup,
  ~0.65–1.3 s of SSH handshake and ~1 s more to start the remote daemon —
  process startup and key exchange, not the 331 KB payload.
- **fanout64 does more per hop, not less.** Its seed runs `cascade-copy`,
  which reaches every non-seed source over SSH to issue the copy, and its
  run ends with `cast cascade verify` over the relay trace; wasm issues each
  hop with an `exec` and verifies each node directly.
- **This is not fanout64's usual host.** Its 128-core host reports 0.466 s
  readiness and 2.45 s deployment at 64 (`doc/fanout64.md`); hp02's older,
  slower cores are where both harnesses were measured here.

### What was slow, and what wasn't

Earlier versions of this harness published slower numbers and blamed the
wrong things. Measured step by step instead:

- **Disk cloning depends on the host's filesystem.** `golden.img` is a
  sparse 512 MiB file with a few MB of data. On a btrfs host
  `fs.copyFileSync` cloned it in ~0.25 ms; on hp02's rotational volume the
  same call wrote every hole out, ~1 s per guest — 52–66 s of readiness at
  64 guests, all of it cloning. Moving the images to `/dev/shm` (what
  fanout64 does with its per-guest overlays, for the same reason) and
  cloning hole-preserving took cloning to 0.04–0.08 s and readiness at 64
  guests to 1.97 s.
  As in fanout64, "durable" therefore means durable at the guest's block
  layer: a sync reaches the host file backing the guest's disk, and that
  file is in host RAM.
- **One thread.** With every guest on Node's main thread, a 64-guest run
  saturated it (7.3 s of CPU in ~9 s of wall time) while the other cores
  idled. Sharding across workers fixed that for both drivers; `swarm.mjs`'s
  64-guest readiness went from 1.99–4.27 s on one worker to 1.36–1.42 s on
  24 (on a 24-core host).
- **Compiling the kernel per worker.** Handing every worker the capture's
  compiled module took 64-guest readiness from ~2.1 s to ~1.3 s.
- **The relay protocol.** An earlier version relayed a raw bundle
  over TCP, starting a fresh listener per hop behind a fixed `sleep 0.2`
  and polling for completion (~0.3 s per hop in setup alone). That relay is
  gone; hops are now fanout64's `nix copy`.

## Distributed Nix builds (`build-demo.mjs`)

consortium's [`doc/scatter-gather-build.md`](https://github.com/olivecasazza/consortium/blob/master/doc/scatter-gather-build.md)
is a design spec with nothing implemented: fan a derivation graph out over
a pool, let nodes exchange intermediates with each other, gather only what
was asked for. Its P0 is "Nix does the heavy lifting … validates the win on
real hardware". This fleet is real hardware for that purpose — every guest
has its own Nix store, sshd and guest-to-guest TCP — so `build-demo.mjs`
runs P0 against the baseline it is meant to beat.

**The graph** (`build-demo.nix`): a merge sort. L leaf derivations each
generate 2000 Park–Miller numbers and sort them; a binary tree of merge
derivations merges them (a streaming two-way merge in `awk` — busybox's
`sort` has no merge mode and silently re-sorts: 24.2 s vs 5.8 s for 128k
lines in a guest). 2L−1 derivations, log2 L + 1 deep. The builder is the
guest image's own busybox `/bin/sh` with Nix's sandbox off, so the graph has
no inputs but itself and only these `aarch64-linux` guests can build it.
Every output carries a `trace` naming the guest that built each derivation
below it, so the gathered root records the whole placement.

**Two schedulers, same guests, same graph** (a different `salt`, so no
output is shared between them):

- **hub** — Nix's own distributed builds: the host runs `nix-store
  --realise` with every guest in `builders` and `max-jobs = 0`. The host
  pushes every input out and pulls every output back. This is the spec's
  `HubBaseline`.
- **scatter** — the spec's P0 with `SubtreePartition` placement: leaf i on
  guest i, each merge on the guest that built its left child. The host
  ships each guest only the `.drv` closure of the subtree it owns (§6 step
  1), all guests at once; each guest builds a node as soon as its children
  are built, pulling the one child it lacks from the peer that built it
  (`nix copy --from ssh-ng://<peer>`, guest to guest); the host gathers
  only the root.

The host side uses a throwaway chroot store (`--store <scratch>/host-store`)
as an unprivileged user and never touches the host's `/nix/store`.

**Verified**, every run, both modes: the root's sorted list is
byte-identical to the one the host computes itself; the root's trace names
every derivation exactly once (each built exactly once — the spec's §8
invariant); for scatter, every derivation was built on the guest the plan
put it on; and both modes' results have the same SHA-256.

**Results** — hp02 (as above), 3 runs per size, median with min–max:

| N  | derivations | hub makespan | scatter makespan | hub ÷ scatter | guests building (hub / scatter) | outputs landing on the host (hub / scatter) |
|----|-------------|--------------|------------------|---------------|---------------------------------|---------------------------------------------|
| 16 | 31  | 69.9 s (69.7–71.0)    | 47.1 s (46.3–47.8)    | 1.49× | 4 / 16 | 31 (1.68 MB) / 1 (0.34 MB) |
| 32 | 63  | 138.4 s (138.3–139.7) | 88.6 s (82.9–88.9)    | 1.56× | 4 / 32 | 63 (4.03 MB) / 1 (0.67 MB) |
| 64 | 127 | 283.0 s (280.7–283.3) | 185.8 s (182.3–186.1) | 1.52× | 6 / 64 | 127 (9.40 MB) / 1 (1.34 MB) |

Load average during the runs: 1.96–6.83, the harness's own.

What it shows:

- **Nix dispatches remote builds one at a time.** In hub mode the host
  starts a build every 1.57–1.59 s (median, every run, every fleet size),
  and keeps only 4, 4 and 6 guests busy at 16, 32 and 64. At 64, hub's
  leaf level alone takes 102.7 s: 64 dispatches × 1.59 s. The cause is in
  Nix:
  [`DerivationBuildingGoal::tryBuildHook`](https://github.com/NixOS/nix/blob/master/src/libstore/build/derivation-building-goal.cc)
  blocks the requester's worker on a `readLine` from the build hook, and
  the hook
  ([`build-remote.cc`](https://github.com/NixOS/nix/blob/master/src/nix/build-remote/build-remote.cc))
  opens the SSH store and calls `connect()` before it answers `# accept`.
  So the requester starts builds one SSH-connect at a time, and a builder
  whose `ssh` + `nix-daemon --stdio` startup is slow (here: emulated) caps
  the pool at roughly build time ÷ connect time, however many machines are
  listed. The spec's §2 lists the hub's costs; this one is not among them.
- **Scatter uses every guest** and wins by 1.49–1.56×, while all 2L−1
  outputs land on the host in hub mode against 1 in scatter (9.40 MB vs
  1.34 MB at 64).
- **The critical path bounds both.** A merge sort's top merges handle the
  most data on one guest each. In one 64-guest run (186 s), scatter's top
  three levels — 7 of 127 derivations — took 87 s, the root merge alone
  43 s. The spec's §7 predicts exactly this ("No win: the critical path").
- **Scatter's costs are per-process startup.** Shipping the `.drv`s takes
  5.2, 13.8 and 38.5 s at 16/32/64 guests (one host `nix copy` per guest, all at once,
  each starting `sshd` and `nix-daemon` in an emulated guest), and a peer
  copy 2.9, 3.2 and 5.7 s median — for at most 1.3 MB.

## What this buys, and what it still doesn't

**Buys:**
- No `/dev/kvm`/HVF, no QEMU, no `microvm.nix` guest closure to build per
  architecture — every guest here is the same aarch64 image regardless of
  host architecture.
- Runs inside a plain container with no nested virtualization.
- Faster bring-up than fanout64 on the same host (above).
- **Real inbound TCP**, reachable by any tool that speaks SSH — not a
  vsock side channel only this process can bridge.
- **Real guest-to-guest TCP**, within and across worker threads.
- **A real Nix store per guest** on a writable ext4 disk, through
  unkernel's public `BlockDevice`/`FileDisk` API, no fork needed.

**Costs — why this stays a separate, experimental tier:**
- **Emulated user space makes per-process work slow.** Closure distribution
  with real `nix copy` hops is ~6.6× slower than fanout64 on the same host
  (above). Anything that starts many short-lived processes or does
  public-key crypto in the guest pays the same tax.
- **aarch64 user space only, emulated.** Confirmed against unkernel's own
  README: the kernel itself runs as native wasm (not emulated), and only
  aarch64 *user* programs run through kwemu, an aarch64 CPU JIT linked into
  the kernel. Payloads have to be built for aarch64 (musl) to run.
- **Not hermetic.** `flake.nix`'s `fanoutWasmDeps` fetches `unkernel` once,
  in the Nix sandbox, as a hash-pinned fixed-output derivation, so neither
  app runs `npm install`. But capture runs `apk add` inside a fresh guest
  on every invocation (`openssh-server`; plus `e2fsprogs`, `nix` from
  Alpine's community repository and `openssh-client` for `closure-bench`),
  confirmed by running with the Alpine distro image already cached and the
  network blocked — it fails. Both stay flake **apps**, not **checks**.
- Licensing: confirmed via `npm view unkernel license` and the shipped
  `LICENSE` file — `MIT AND GPL-2.0-only` (SDK/CLI MIT, the compiled
  kernel GPL-2.0) — compatible to vendor, same shape as Linux itself.
  `hostfwd.mjs` read side by side with unkernel's internal, unexported
  `TcpConn`/`ByteQueue` (`js/core/net.ts`): same protocol shape, because
  interoperating with `NetStack`'s dispatch requires it, but independently
  written code, not a copy — original, MIT-licensed to match the SDK it
  sits beside.

## Running it

```sh
nix run .#fanout-wasm -- --count 8                          # boot, verify, report JSON, exit
nix run .#fanout-wasm -- --count 32 --up --out-dir /tmp/fw  # stay resident for external fanout
nix run .#fanout-wasm-closure -- --count 64                 # real Nix stores + log2-fanout nix copy
nix run .#fanout-wasm-build -- --count 16                   # distributed Nix build: hub vs scatter
```

`swarm.mjs`'s flags: `--count`, `--workers` (default: host cores),
`--mem-mib`, `--distro`, `--base-port`, `--ssh-key`, `--up`, `--out-dir`,
`--startup-deadline`. Exit code 0 only when every guest passed every check;
any failure, or exceeding `--startup-deadline`, exits 1 with the same JSON
report naming which guest and which check failed.

`closure-bench.mjs`'s flags: `--count`, `--workers`, `--mem-mib` (default
512, fanout64's guest size), `--disk-mib`, `--distro`, `--base-port`,
`--ssh-key`, `--store-path`, `--binary` (default `bin/hello`),
`--expect-stdout` (`\n` decodes to a newline). The flake app supplies
`--store-path` and `--expect-stdout`. Same exit code convention;
`closure_verified` counts nodes that passed, and `failures` names which
node and why — wrong output, a store path that isn't valid with the host's
NAR hash, or `/nix` not being real ext4 on `/dev/wdb`. The report also
records `disk_dir`, `host_load_1m`, `host_to_seed_s` and `relay_s`.

`build-demo.mjs`'s flags: `--count`, `--workers`, `--leaves` (default:
`--count`), `--per-leaf` (default 2000), `--mode` (`hub`, `scatter` or
`both`, the default), `--mem-mib`, `--disk-mib`, `--distro`, `--base-port`,
`--ssh-key`. Live progress — every dispatch, build and peer copy with its
time — and a per-level summary go to stderr; the JSON report to stdout.
Exit code 0 only when every check above passed in every mode run; the
report's `failures` lists what didn't.
