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
- `build-fleet.mjs` (`nix run .#fanout-wasm-build-fleet`) keeps N guests
  with Nix stores up for consortium to build on; `build-bench.sh` (`nix run
  .#fanout-wasm-build`) times a distributed Nix build on it, driven by
  consortium's own tools. See "Distributed Nix builds".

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

1. **Capture.** Boot one guest, install the seed's static OpenSSH (see
   "Built by Nix, and a check"), bake the fixture public key into
   `/root/.ssh/authorized_keys`, start `sshd`, then `vm.snapshot()`.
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
   (`golden.img`, unkernel's `FileDisk`, formatted ext4 on the host) mounted
   at `/nix`, with the seed's static Nix and OpenSSH registered in that
   store, sshd, the fixture key pair, and host-key checking off for peers.
   Snapshot. Every guest comes back from it with its store mounted and sshd
   running — as fanout64's guests come back from their snapshot.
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

On hp02, a nixlab worker otherwise idle (1-minute load 0.91 before the
first run): Xeon E5-2650 v3, 40 hardware threads, 62 GiB RAM, KVM, rotational
RAID storage. All three harnesses run interleaved — run *i* of each size back
to back, after one unrecorded warm-up of each — 3 runs per size, median with
min–max, at consortium-tests `1006d97`. The load average at the start of
each run (0.58–7.28) is the harnesses' own: it lags the previous run.

| N  | fanout64 readiness | wasm `closure-bench` readiness | wasm `swarm` readiness | fanout64 deployment | wasm deployment |
|----|--------------------|--------------------------------|------------------------|---------------------|-----------------|
| 8  | 2.170 s (1.924–2.189) | 0.439 s (0.432–0.444) | 0.426 s (0.419–0.427) | 1.923 s (1.908–1.935) | 9.722 s (9.594–9.768) |
| 32 | 2.182 s (2.160–2.186) | 0.659 s (0.654–0.664) | 0.645 s (0.641–0.650) | 3.058 s (3.025–3.080) | 15.264 s (15.254–15.317) |
| 64 | 2.925 s (2.913–2.972) | 1.082 s (1.053–1.086) | 0.995 s (0.960–0.997) | 4.328 s (4.307–4.340) | 20.436 s (20.116–20.534) |

fanout64 is within 0.7 % of its first measurement on this host (at
`4fd4521`) for deployment and 5.7 % for readiness, so the host is
comparable. The wasm guests then ran Alpine's Nix and OpenSSH packages:
deployment took 12.830, 20.792 and 28.691 s, and readiness 0.868–1.965 s
with a disk and 0.598–1.279 s without.

What this shows:

- **Readiness: wasm wins**, 2.7–4.9× with a disk per guest, 2.9–5.1× without
  one.
- **Deployment, the same work per hop: fanout64 wins, ~4.7× at 64 nodes**
  (~6.6× on the Alpine-package guests). wasm's host-to-seed copy takes
  ~1.5–1.6 s and each relay round ~2.7–3.1 s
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
  idled. Sharding across workers fixed that for every driver; `swarm.mjs`'s
  64-guest readiness went from 1.99–4.27 s on one worker to 1.36–1.42 s on
  24 (on a 24-core host).
- **Compiling the kernel per worker.** Handing every worker the capture's
  compiled module took 64-guest readiness from ~2.1 s to ~1.3 s.
- **The relay protocol.** An earlier version relayed a raw bundle
  over TCP, starting a fresh listener per hop behind a fixed `sleep 0.2`
  and polling for completion (~0.3 s per hop in setup alone). That relay is
  gone; hops are now fanout64's `nix copy`.

## Distributed Nix builds, driven by consortium

consortium's [`doc/scatter-gather-build.md`](https://github.com/olivecasazza/consortium/blob/master/doc/scatter-gather-build.md)
is a design spec with nothing implemented: fan a derivation graph out over
a pool, let nodes exchange intermediates with each other, gather only what
was asked for. Its P0 is "Nix does the heavy lifting … validates the win on
real hardware". This fleet is real hardware for that purpose, and the point
of this repo is to test consortium, so every step below is a consortium
command (`cast`, `claw`, `pinch`, `cascade-copy`, `molt`) or plain Nix over
real SSH. The Node process only hosts the guests.

**The fleet** (`build-fleet.mjs`, `nix run .#fanout-wasm-build-fleet --
--count N --out-dir DIR`): N guests whose hostnames are `wasm1`..`wasmN`,
each reaching the others by name over the guest-to-guest bridge. It writes
into `DIR`: `ssh_config`; `bin/ssh`, which is `ssh -F DIR/ssh_config`, so
anything that execs `ssh` from `PATH` — `claw`, `cascade-copy`, Nix's
`ssh-ng` — reaches the guests by name with no per-tool flags; a Nix
`machines` file; `inventory.toml` for `cascade-copy` (this host as the
seed); `fleet.json` with the guests as builders for `cast health`; and
`env`, which puts `bin/` first on `PATH` and points `NIX_REMOTE` at a chroot
store in `DIR`, so the host's `/nix/store` is never touched. It stays up
until SIGTERM.

**The graph** (`build-demo/default.nix`): a merge sort. `--arg leaves L`
leaf derivations each generate 2000 Park–Miller numbers and sort them; a
binary tree of merge derivations merges them (a streaming two-way merge in
`awk` — busybox's `sort` has no merge mode and silently re-sorts: 24.2 s vs
5.8 s for 128k lines in a guest). 2L−1 derivations, log2 L + 1 deep. The
builder is the guest image's own busybox `/bin/sh` with Nix's sandbox off,
so the graph has no inputs but itself and only these `aarch64-linux`
guests can build it. Every output carries a `trace` of `<guest>:
<derivation>` lines, so the gathered root records the whole placement in
`molt`'s input format. `steps.<guest>.l<k>` is the scatter placement — the
spec's `SubtreePartition`: leaf i on `wasm<i+1>`, each merge on the guest
that built its left child — and `step.sh` is what a guest runs to do its
part of one level.

**Every step, by hand** (8 guests; the recording on the info site is
exactly this):

```sh
export PATH=$(nix build --no-link --print-out-paths --inputs-from . consortium#consortium-cli)/bin:$PATH
nix run .#fanout-wasm-build-fleet -- --count 8 --out-dir /tmp/fw &
source /tmp/fw/env
cast -c /tmp/fw/fleet.json health                    # every guest: ssh + nix store ping

# hub: Nix's own scheduler, every guest a builder
nix-build nix/fanout-wasm/build-demo -A root --arg leaves 8 --argstr salt hub \
  --no-out-link --max-jobs 0 --builders @/tmp/fw/machines

# scatter-gather: relay the graph's source to every guest peer-to-peer ...
src=$(nix-store --add nix/fanout-wasm/build-demo)
cascade-copy $src -i /tmp/fw/inventory.toml
# ... then one claw per level; level k's builders are a pinch stride set
claw -w 'wasm[1-8]'   -- sh $src/step.sh 0 8          # every leaf
claw -w 'wasm[1-8/2]' -- sh $src/step.sh 1 8          # wasm1 wasm3 wasm5 wasm7
claw -w 'wasm[1-8/4]' -- sh $src/step.sh 2 8
claw -w wasm1         -- sh $src/step.sh 3 8
# ... gather only the root, and see who built what
out=$(nix eval --raw -f nix/fanout-wasm/build-demo --arg leaves 8 root.outPath)
nix copy --no-check-sigs --from ssh-ng://root@wasm1 $out
molt -b < $NIX_REMOTE$out/trace
kill %1
```

On each guest, `step.sh` evaluates the graph itself (no `.drv` is
shipped), pulls the one child it did not build straight from the guest
that did (`nix copy --from ssh-ng://root@<peer>`, guest to guest), and
builds. Both schedulers issue every remote action over SSH.

**The benchmark** (`build-bench.sh`, `nix run .#fanout-wasm-build --
--count N`, N a power of two) runs exactly those commands on a fresh fleet,
plus `cast cascade verify` on `cascade-copy`'s event stream to prove the
source relayed peer-to-peer, and times them. **Verified**, every run: `cast
health` finds every builder; the root's sorted list hashes the same as one
the host computes natively; the root's trace names every derivation
exactly once (each built exactly once — the spec's §8 invariant); for
scatter, the trace equals `default.nix`'s `placement`. Any failure exits 1
and names itself in the report's `failures`.

**Results** — hp02 (as above), 3 runs per size, median with min–max, at
consortium-tests `1006d97` on the hermetic guests described below:

| N  | derivations | hub makespan | scatter makespan | hub ÷ scatter | guests building (hub / scatter) | outputs landing on the host (hub / scatter) |
|----|-------------|--------------|------------------|---------------|---------------------------------|---------------------------------------------|
| 16 | 31  | 46.0 s (45.7–46.1)    | 49.2 s (49.0–49.6)    | 0.93× | 4 / 16   | 31 (1.68 MB) / 1 (0.34 MB) |
| 32 | 63  | 91.2 s (91.2–91.3)    | 78.6 s (77.1–79.3)    | 1.16× | 4–5 / 32 | 63 (4.03 MB) / 1 (0.67 MB) |
| 64 | 127 | 184.6 s (184.5–185.8) | 151.9 s (151.6–157.3) | 1.22× | 7 / 64   | 127 (9.40 MB) / 1 (1.34 MB) |

Scatter's makespan splits into the source relay (`cascade-copy`: 12.1,
16.0 and 20.8 s), the five-to-seven `claw` levels (36.1, 61.6 and 130.0 s)
and the gather (1.1, 1.1 and 1.2 s). Load average at the end of each run:
2.67–6.74, the harness's own (0.43 before the first).

The first measurement, at `4fd4521` on guests running Alpine's Nix 2.31.5
and OpenSSH packages, found 74.1 / 71.0, 147.3 / 112.9 and 285.7 / 221.3 s
(1.04×, 1.31×, 1.29×). The static Nix and OpenSSH cut the hub's time by
35–38 % and scatter's by 30–31 %, and the hub's dispatch gap — one SSH
connect per derivation, in series (below) — by 41 %.

What it shows:

- **Nix dispatches remote builds one at a time.** In hub mode the host
  starts a build every 0.92–0.94 s (median, every run, every fleet size;
  1.56–1.59 s on the Alpine-package guests), and keeps only 4, 4–5 and 7
  guests busy at 16, 32 and 64. The cause is in
  Nix:
  [`DerivationBuildingGoal::tryBuildHook`](https://github.com/NixOS/nix/blob/master/src/libstore/build/derivation-building-goal.cc)
  blocks the requester's worker on a `readLine` from the build hook, and
  the hook
  ([`build-remote.cc`](https://github.com/NixOS/nix/blob/master/src/nix/build-remote/build-remote.cc))
  opens the SSH store and calls `connect()` before it answers `# accept`.
  So the requester starts builds one SSH connect at a time, and builders
  whose `ssh` + `nix-daemon --stdio` startup is slow (here: emulated) cap
  the pool at roughly build time ÷ connect time, however many machines are
  listed. The spec's §2 now lists this as item 6.
- **Scatter uses every guest** and wins by 1.16× and 1.22× at 32 and 64
  guests, while all 2L−1 outputs land on the host in hub mode against 1
  in scatter (9.40 MB vs 1.34 MB at 64). At 16 it loses (0.93×): shipping
  the source costs more than the parallelism saves.
- **A relay is the wrong tool for a few kilobytes.** `cascade-copy` moves
  the graph source (a 5,592-byte NAR) in log2 rounds, and every hop pays a fixed `ssh` +
  `nix-daemon` startup on an emulated guest: 12.1 s at 16 guests, 20.8 s
  at 64. On the Alpine-package guests the relay took 18.6, 25.0 and 33.5
  s, and the earlier version of this harness, which pushed `.drv`s from
  the host to every guest at once in one round, took 5.2, 13.8 and 38.5 s
  (not re-measured on these guests). So for a tiny payload the relay lost
  below 64 guests and won at 64 — the spec's §7 "Can lose" case.
- **Each level waits for its slowest guest.** One `claw` per level is a
  static plan with a barrier between levels — the spec's §5 calls for
  work stealing on top — and every `step.sh` also evaluates the graph in
  its guest's emulated Nix before building.
- **The critical path bounds both.** A merge sort's top merges handle the
  most data, one guest each; the spec's §7 predicts it ("No win: the
  critical path").
- **Testing consortium found a bug in the pin.** consortium-tests pinned
  consortium 0.3.0 (`d96f964`), whose `claw -b` printed a blank line after
  every line of SSH output; master had fixed it (#46). The pin is now
  `ff291e7`, and fanout64 re-ran green against it.

## Built by Nix, and a check

Nothing a guest runs comes from the network (`seed.mjs`):

- **The base image** is unkernel's `alpine.erofs`, fetched once by
  `pkgs.fetchurl` with the sha256 from unkernel's own `distros.json` for the
  unkernel version in `package-lock.json`. The flake apps pass it as
  `--distro <path>`, so unkernel never downloads it.
- **The tools** are static aarch64 binaries from Nix: `nixStatic` (Nix
  2.34.8) from the binary cache, and OpenSSH 10.5p1 cross-built
  (`pkgsCross.aarch64-multiplatform-musl.pkgsStatic.openssh`), since the
  cache has none and buildbot's builders are x86_64-linux. The *seed*
  (`mkWasmSeed`) holds only the binaries a guest runs — `ssh`, `sshd`,
  `ssh-keygen`, `sshd-session`, `sshd-auth`, and Nix's one multi-call
  `nix` binary for store guests — stripped, with their store references
  nuked, so its closure is that one path: 26.2 MB for ssh, 58.8 MB with
  Nix, against 67 MB and 118 MB for the packages' whole closures. sshd's
  nuked helper paths are set again by `SshdSessionPath`/`SshdAuthPath`.
  Capture streams the seed into the guest as one tar over `exec` stdin,
  extracted at its real `/nix/store` path with `bin/` and `libexec/`
  linked into `/usr`; a guest with a store also runs `nix-store --load-db`
  on its `closureInfo` registration, so the path is valid in its own Nix
  database. Static, so the tools need nothing from the base image: no
  `apk`, no Alpine packages, no `e2fsprogs` in the guest (the host formats
  the disk).

`checks.x86_64-linux.fanout-wasm-build` runs `build-bench.sh` on 8 guests
inside the Nix sandbox — `cast health`, Nix's own builders, then
`cascade-copy`, a `claw` per level and the gather, with every check above —
and fails the build if any fails. Built locally with `sandbox = true` it
takes 31 s; its log shows Nix's "you don't have Internet access" warnings
and the report is green. That it can fail: with the merge's comparison
flipped in `default.nix`, the same script exits 1 with "root's sorted list
differs from the host's" for both modes.

The hp02 numbers above were measured on these guests, at `1006d97`; the
first measurements, at `4fd4521` on guests running Alpine's own Nix 2.31.5
and OpenSSH packages, are quoted beside them.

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
  with real `nix copy` hops is ~4.7× slower than fanout64 on the same host
  (above). Anything that starts many short-lived processes or does
  public-key crypto in the guest pays the same tax.
- **aarch64 user space only, emulated.** Confirmed against unkernel's own
  README: the kernel itself runs as native wasm (not emulated), and only
  aarch64 *user* programs run through kwemu, an aarch64 CPU JIT linked into
  the kernel. Payloads have to be built for aarch64 (musl) to run.
- **Some inputs only come from the binary cache.** The guests' static Nix
  is aarch64-linux, which buildbot's x86_64 builders can substitute but
  not build: a nixpkgs bump whose `nixStatic` Hydra has not built yet
  breaks the check until it has. The closure payload
  (`pkgsStatic.hello`) has the same dependency. And every store guest's
  disk carries the 58.8 MB seed, so a 64-guest run clones about 3.8 GB
  onto `/dev/shm` (`scratchRoot` falls back to the temp dir when that does
  not fit); every swarm guest holds the 26.2 MB ssh seed in memory.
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
nix run .#fanout-wasm-build -- --count 16                   # distributed Nix build: hub vs consortium scatter
```

`swarm.mjs`'s flags: `--count`, `--workers` (default: host cores),
`--mem-mib`, `--distro` (an image path, or a name unkernel downloads),
`--seed` and `--seed-closure` (required; the flake apps pass both),
`--base-port`, `--ssh-key`, `--up`, `--out-dir`,
`--startup-deadline`. Exit code 0 only when every guest passed every check;
any failure, or exceeding `--startup-deadline`, exits 1 with the same JSON
report naming which guest and which check failed.

`closure-bench.mjs`'s flags: `--count`, `--workers`, `--mem-mib` (default
512, fanout64's guest size), `--disk-mib`, `--distro`, `--seed`,
`--seed-closure`, `--base-port`,
`--ssh-key`, `--store-path`, `--binary` (default `bin/hello`),
`--expect-stdout` (`\n` decodes to a newline). The flake app supplies
`--store-path` and `--expect-stdout`. Same exit code convention;
`closure_verified` counts nodes that passed, and `failures` names which
node and why — wrong output, a store path that isn't valid with the host's
NAR hash, or `/nix` not being real ext4 on `/dev/wdb`. The report also
records `disk_dir`, `host_load_1m`, `host_to_seed_s` and `relay_s`.

`build-fleet.mjs`'s flags: `--count`, `--out-dir` (required), `--workers`,
`--mem-mib`, `--disk-mib`, `--distro`, `--seed`, `--seed-closure`,
`--base-port` (default 23500), `--ssh-key`. `build-bench.sh` takes
`--count`, a power of two (each merge
level is one `pinch` stride set); it prints the JSON report on stdout and
exits 0 only when every check above passed.
