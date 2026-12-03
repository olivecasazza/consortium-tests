# fanout-wasm — unkernel wasm microVM swarm (experimental)

`nix/fanout-wasm/` is a third fleet, alongside `nix/fanout-vms/` (fanout64,
QEMU microVMs) and `vm-gpu/`: N aarch64 Linux guests booted by
[unkernel](https://github.com/pithings/unkernel) — Linux 7.x compiled
straight to WebAssembly, with a real MMU and an aarch64 CPU emulator
(`kwemu`) for user space — as in-process wasm instances inside one Node
process. It needs no QEMU, no KVM, no HVF and no VM-capable host: the guests
are wasm linear memory. (The host every number below was taken on does have
`/dev/kvm` — fanout64 ran on it for the comparison — but nothing in
fanout-wasm uses it.)

Two drivers share the fleet:

- `swarm.mjs` (`nix run .#fanout-wasm`) brings N guests up with sshd and
  verifies them; with `--up` it stays resident so `claw`/`cast` can fan
  out into it over real SSH. Guest writes stay in memory.
- `closure-bench.mjs` (`nix run .#fanout-wasm-closure`) gives every guest a
  real ext4 disk and relays a payload log2-fanout across the fleet onto it
  — fanout64's `deployment_s` measurement, on this fleet.

**This does not replace fanout64.** fanout64 relays a real Nix store path
with `nix copy` onto nixpkgs-built, glibc guests' own stores. These guests
are Alpine (musl): fanout64's glibc `hello` would not run here unmodified,
so `closure-bench.mjs` relays a byte-for-byte size-matched bundle instead
(see "Head-to-head"). Same bytes over the wire, not the same work per hop.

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
a real byte exchange between two guests (`guest_to_guest_verified`).

Two traps on the way, both worth recording: every guest's *own* address is
`10.0.2.15`, so dialing that from guest A reaches guest A, not guest B; and
a bare `nc -zv` "open" proves only a handshake — the check reads back the
bytes.

### Threads

An inline unkernel guest runs on the thread that created it, and unkernel's
own `worker: true` only takes a serializable network *spec*
(`worker-host.ts`, `checkWorkerOptions`), so it cannot carry the custom
`NetStack` this harness needs. `swarm.mjs` therefore runs every guest on
Node's main thread. `closure-bench.mjs` shards the fleet across its own
`worker_threads` instead (default: one per host core): each worker restores
its slice of the guests inline with their own `NetStack`s, a guest-to-guest
hop within a worker is the in-process bridge, and a hop between workers is
the same bridge opened on the worker that owns the target guest, with the
dialing guest's side proxied over a `MessagePort` — still no real socket.
The kernel is compiled once, by the capture guest, and the compiled
`WebAssembly.Module` is handed to every worker.

## How `swarm.mjs` works

1. **Capture.** Boot one guest, `apk add openssh-server`, bake the fixture
   public key into `/root/.ssh/authorized_keys`, start `sshd`, then
   `vm.snapshot()`.
2. **Restore.** Decode that snapshot N times, each with its own `NetStack`
   and its own `hostfwd.mjs` forward (host port `23100+i` → guest port 22).
3. **Verify**, the same three properties fanout64 checks, over `vm.exec`: a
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
   `/proc/sys/kernel/random/uuid` values back, exit 0, and each guest's own
   `/proc/net/tcp` showed the established connection from `10.0.2.254`.

## How `closure-bench.mjs` works

1. **Capture**, on the main thread: one guest with a disk attached
   (`golden.img`, unkernel's `FileDisk`). Inside it: `apk add e2fsprogs`,
   `mkfs.ext4 /dev/wdb`, mount at `/mnt/store`, and start a relay receiver
   (`nc -lk -e`) that writes an incoming bundle, syncs it, renames it into
   place, syncs again, and only then answers `ok`. Snapshot. Every guest
   comes back from that snapshot with the filesystem mounted and the
   receiver listening — as fanout64's guests come back with sshd running.
2. **Restore** N guests across the workers, each with its own clone of
   `golden.img`. A restore's disks must report exactly the write generation
   and `stamp` (size + mtime, to the nanosecond) the snapshot recorded, so
   each clone gets the bytes, the write-generation sidecar, and the mtime
   via one `touch -r` for all clones — `fs.utimesSync` only has millisecond
   precision and fails the check.
3. **Deploy**: deliver the bundle to guest 0 over `vm.exec`'s stdin, then
   relay guest-to-guest, log2-fanout (round r: every node that has it sends
   to node i + 2^r). One hop is one exec on the sender, which returns `ok`
   only once the bundle is durable on the peer's disk.
4. **Verify** every node in one exec: the launcher's exact output, the
   filler's exact hash, and that `/mnt/store` really is ext4 on `/dev/wdb`,
   not tmpfs — fanout64's own bar, since `sync` on tmpfs proves nothing.

## Head-to-head vs fanout64

Same host (24 cores, 60 GiB RAM), shared and busy: other workloads held the
1-minute load average between 22.8 and 47.1 during these runs, which slows
both harnesses. The harnesses were run interleaved — run *i* of each size
for every harness back to back — so they saw the same conditions. Median of
3 per cell, min–max in parentheses. `closure-bench.mjs` records the load at
the start of each run (`host_load_1m`).

**Size-matched deployment.** fanout64 copies one store path per hop
(`hello-2.12.3`, NAR 279,624 bytes; its closure dependencies are already in
the guest's immutable store); `closure-bench.mjs --data-kib 273` relays a
279,631-byte bundle. Load 29.7–44.5.

| N  | fanout64 readiness | wasm readiness | fanout64 deployment | wasm deployment |
|----|--------------------|----------------|---------------------|-----------------|
| 8  | 1.822 s (1.813–1.871) | 0.413 s (0.407–0.437) | 1.260 s (1.211–1.271) | 0.268 s (0.258–0.341) |
| 32 | 2.572 s (2.558–2.774) | 0.964 s (0.945–1.484) | 2.140 s (2.119–2.198) | 0.557 s (0.541–0.627) |
| 64 | 3.977 s (3.966–4.156) | 1.240 s (1.212–1.732) | 3.179 s (3.152–3.425) | 0.917 s (0.833–1.098) |

**Readiness, all three.** A separate interleaved batch (wasm-closure with a
64 KiB bundle here; readiness does not depend on it). Load 22.8–47.1.

| N  | fanout64 | wasm, `closure-bench.mjs` (disk, sharded) | wasm, `swarm.mjs` (no disk, main thread) |
|----|----------|--------------------------------------------|-------------------------------------------|
| 8  | 1.872 s | 0.423 s | 0.368 s |
| 32 | 2.817 s | 1.111 s | 1.436 s |
| 64 | 4.225 s | 1.320 s | 2.802 s |

What these do and do not show:

- **Same bytes, not the same work.** A fanout64 hop is `nix copy` over SSH
  (NAR serialization, encryption, store-path registration) on 1-vCPU,
  512 MiB guests, judged afterwards by `cast cascade verify`. A wasm hop is
  plain TCP into a receiver that writes, syncs and renames one file, on
  160 MiB guests. The wasm number is lower partly because it does less.
- **This host flatters neither.** fanout64 on its usual quiet 128-core host
  reports 0.466 s readiness and 2.45 s deployment at 64 nodes
  (`doc/fanout64.md`) — far better readiness than anything measured here.
  fanout-wasm has not been run there.
- **`swarm.mjs` is the slow one at scale** because it keeps every guest on
  one thread; at 32 and 64 guests the disk-backed, sharded `closure-bench`
  comes up faster than the diskless `swarm`. Sharding `swarm.mjs` the same
  way is the obvious next change; not done here.

### What was slow, and what wasn't

An earlier version of `closure-bench.mjs` measured 0.898 / 3.682 / 8.428 s
readiness and 1.545 / 4.474 / 9.588 s deployment at 8 / 32 / 64 guests, and
this doc blamed per-guest disk cloning. That was never measured, and it was
wrong. Measured, step by step:

- **Disk cloning**: ~0.25 ms per guest. `golden.img` is sparse (4.5 MB used
  of 64 MiB) and the copy is cheap. What cost time was spawning one `touch`
  per guest, serially (~15 ms each); one `touch` for all clones fixed it.
- **The relay protocol**: each hop started a fresh listener behind a fixed
  `sleep 0.2`, polled the receiver's file size with repeated execs, then
  synced in another — ~0.3 s per hop in listener setup alone. The receiver
  baked into the snapshot made a hop 14–22 ms (measured, 3 hops).
- **One thread**: with every guest on the main thread, a 64-guest run
  saturated it (7.3 s of CPU in ~9 s of wall time) while 23 cores idled.
  Sharding across workers took 64-guest deployment from 3.94 s to 0.78 s.
- **Compiling the kernel per worker**: handing every worker the capture's
  compiled module took 64-guest readiness from ~2.1 s to ~1.3 s.

The earlier numbers were also taken without recording host load, on the
same busy host; every number above was.

## What this buys, and what it still doesn't

**Buys:**
- No `/dev/kvm`/HVF, no QEMU, no `microvm.nix` guest closure to build per
  architecture — every guest here is the same aarch64 image regardless of
  host architecture.
- Runs inside a plain container with no nested virtualization.
- **Real inbound TCP**, reachable by any tool that speaks SSH — not a
  vsock side channel only this process can bridge.
- **Real guest-to-guest TCP**, within and across worker threads.
- **A real writable disk per guest** through unkernel's public
  `BlockDevice`/`FileDisk` API, no fork needed — ext4 on a block device,
  not tmpfs.

**Costs — why this stays a separate, experimental tier:**
- **Not a Nix closure.** Alpine/musl guests cannot run fanout64's glibc
  payload, and nothing here exercises `nix copy` or a Nix store.
- **`swarm.mjs` is single-threaded** (see above).
- **aarch64 user space only, emulated.** Confirmed against unkernel's own
  README: the kernel itself runs as native wasm (not emulated), and only
  aarch64 *user* programs run through kwemu, an aarch64 CPU JIT linked into
  the kernel. Fine for SSH/orchestration-shaped work; CPU-heavy guest work
  is slower than native.
- **Not hermetic.** `flake.nix`'s `fanoutWasmDeps` fetches `unkernel` once,
  in the Nix sandbox, as a hash-pinned fixed-output derivation, so neither
  app runs `npm install`. But capture runs `apk add` inside a fresh guest
  on every invocation (`openssh-server`, and `e2fsprogs` for
  `closure-bench`), confirmed by running with the Alpine distro image
  already cached and the network blocked — it fails. Both stay flake
  **apps**, not **checks**.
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
nix run .#fanout-wasm-closure -- --count 64 --data-kib 273  # real disks + log2-fanout relay
```

`swarm.mjs`'s flags: `--count`, `--mem-mib`, `--distro`, `--base-port`,
`--ssh-key`, `--up`, `--out-dir`, `--startup-deadline`. Exit code 0 only
when every guest passed every check; any failure, or exceeding
`--startup-deadline`, exits 1 with the same JSON report naming which guest
and which check failed.

`closure-bench.mjs`'s flags: `--count`, `--workers` (default: host cores),
`--mem-mib`, `--disk-mib`, `--data-kib` (filler payload size), `--distro`.
Same exit code convention; `closure_verified` in its report is the
per-guest analog of `payload_verified` above, and `failures` (when present)
names which guest and why — a hash mismatch, a wrong launcher exit code or
output, or `/mnt/store` turning out not to be real ext4-on-`/dev/wdb`.
