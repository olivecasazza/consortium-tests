# fanout-wasm — unkernel wasm microVM swarm (experimental)

`nix/fanout-wasm/` is a third fleet, alongside `nix/fanout-vms/` (fanout64,
QEMU microVMs) and `vm-gpu/`: N aarch64 Linux guests booted by
[unkernel](https://github.com/pithings/unkernel) — Linux 7.x compiled
straight to WebAssembly, with a real MMU and an aarch64 CPU emulator
(`kwemu`) for user space — as in-process wasm instances inside one Node
process. There is no QEMU process, no KVM, no HVF, and no VM-capable host at
all: the guests are wasm linear memory, and every one of this doc's numbers
was taken on a plain Linux container with no `/dev/kvm`.

**This does not replace fanout64.** fanout64 measures how fast a real Nix
closure spreads across a fleet with its own on-disk store, over a kernel
booted (or restored) by a real hypervisor — that is what the number in
`doc/fanout64.md` is worth, and unkernel guests have no disk at all (changes
live in guest memory only), so they cannot run that benchmark. fanout-wasm
answers a narrower question: **can `claw`/`cast`'s existing SSH fanout reach
N independent, isolated Linux shells with less host machinery than a
microVM needs**, for test swarms where the thing under test is the
fanout/gather logic itself, not closure distribution.

## Real inbound networking, not a side channel

unkernel's shipped backends (`directBackend()`, `wispBackend()`) are
outbound-only NAT: the guest can reach the internet, but nothing external
can open a connection *into* it — its own README says so plainly
("inbound connections and datagrams" are not implemented). The only
documented way in is `vm.connect()`/`vm.fetch()`, which tunnel over vsock,
a side channel with no relation to the guest's real network stack.

An earlier version of this harness used exactly that: a host TCP listener
piping bytes through `vm.connect(22)` per guest. It worked, but it was not
networking — every byte crossed a private channel this Node process held
open, invisible to the guest's own kernel.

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

**Proof, not a claim:** inside a forwarded guest, `cat /proc/net/tcp` shows
a real `ESTABLISHED` row between `10.0.2.15:22` (the guest) and
`10.0.2.254:<ephemeral>` (the synthetic host peer) — a side channel would
never appear there at all; only a connection the guest's own kernel is
actually tracking does.

### Why no `worker: true`

Each guest's `NetStack` is a live JS object (sockets, timers, byte queues).
unkernel's `worker: true` mode runs the kernel in its own OS thread and
only accepts a plain, serializable network *spec* across that boundary —
it builds its own (backend-only, outbound-only) `NetStack` **inside** the
worker, where this file has no reach. So guests here restore on the main
thread, trading some bring-up parallelism for real networking. Measured
cost: comparable, not dramatically worse — see below.

### How it works end to end

1. **Capture.** Boot one guest, `apk add openssh-server`, bake the fixture
   public key into `/root/.ssh/authorized_keys`, start `sshd`, then
   `vm.snapshot()` — guest memory only, never touches disk.
2. **Restore.** Decode that snapshot N times, each with its own `NetStack`
   and its own `hostfwd.mjs` forward (host port `23100+i` → guest port 22).
3. **Verify**, the same three properties fanout64 checks, over `vm.exec`
   rather than ssh (the forwarded port exists for *external* tools; the
   harness's own verification does not need the extra hop): a durable
   per-node write/read-back (`payload_verified`), distinct nonces across
   nodes (`state_isolation_verified`), and distinct
   `/proc/sys/kernel/random/uuid` draws (`entropy_isolation_verified`).
4. `--up --out-dir DIR` keeps the fleet resident and writes
   `DIR/ssh_config` (`Host wasm1`..`wasmN`) plus `DIR/inventory.toml`, so an
   external tool fans out into it exactly as into any other inventory —
   and this time over a real `ssh` TCP connection the whole way:

   ```sh
   nix run .#fanout-wasm -- --count 8 --up --out-dir /tmp/fw &
   claw -w 'wasm[1-8]' --options="-F /tmp/fw/ssh_config" uname -a
   kill %1   # tears the fleet down
   ```

   Run for real against the built `claw` binary: 8 guests, 8 distinct
   `/proc/sys/kernel/random/uuid` values came back, exit 0, and each
   guest's own `/proc/net/tcp` showed the real established connection from
   `10.0.2.254`.

## Measured (this machine: 24 vCPU, 60 GiB RAM, no KVM, Node 24)

| N  | capture (one-time) | readiness (restore + hostfwd) | per-guest boot | RSS after bring-up |
|----|---------------------|--------------------------------|----------------|---------------------|
| 8  | ~2.5–4.7 s          | 0.18–0.33 s                    | 72–287 ms       | ~720–870 MiB        |
| 32 | ~1.9 s              | 1.28 s                         | 500–820 ms      | ~2.9 GiB             |

Capture is paid once per run; every guest after it is a snapshot restore
plus one `hostfwd` forward. Dropping `worker: true` (see above) did not
regress bring-up meaningfully: 32 guests at 1.28 s here against 1.09 s with
`worker: true` and the vsock bridge in the earlier version of this harness
— real networking, essentially for free at this scale. RSS is lower than
the vsock-bridge version too (no extra per-guest Worker thread).

Set against fanout64's 64-node numbers (0.42–0.97 s readiness on a 128-core
KVM host, `doc/fanout64.md`): comparable readiness at roughly a quarter the
guest memory and zero virtualization privilege, on a host with no KVM.
Not reproduced at N=64 here — nothing in the design caps it there (`--count`
takes up to 512), it just was not run at that size in this pass.

## What this buys, and what it still doesn't

**Buys:**
- No `/dev/kvm`/HVF, no QEMU, no `microvm.nix` guest closure to build per
  architecture — every guest here is the same aarch64 image regardless of
  host architecture.
- Lighter per-guest footprint: a wasm linear memory, not a QEMU process
  with its own virtio devices, QMP socket, and disk images.
- Runs inside a plain container with no nested virtualization.
- **Real inbound TCP**, reachable by any tool that speaks SSH — not a
  vsock side channel only this process can bridge.

**Costs — why this stays a separate, experimental tier rather than replacing
fanout64:**
- **No disk, so no closure benchmark.** fanout64 exists to measure Nix
  closure distribution onto a real on-disk store; unkernel guests keep
  everything in memory.
- **Guest-to-guest is still not wired up.** Each guest's `NetStack` is its
  own isolated `10.0.2.0/24` — fine for host→N fanout (what `claw`/`cast` do
  by default), but there is no shared L2/L3 between guests, so fanout64's
  multi-hop `cascade-copy` relay (guest-to-guest, `root@10.0.2.2:<port>`)
  has nothing to run on here. `hostfwd.mjs`'s inbound mechanism could in
  principle forward guest→guest too (same active-open trick, guest B's
  `NetStack` playing the "host" side), but that is a second, unattempted
  piece of work, not a limitation of the technique.
- **aarch64 user space only, emulated.** Fine for SSH/orchestration-shaped
  work; CPU-heavy guest work is slower than native.
- **Not hermetic.** `npm install` (the `unkernel` package) and the SDK's
  first-use download of the Alpine distro image both need the network, so
  `fanout-wasm` is a flake **app**, not a **check** — same reasoning as
  fanout64's real run also being an app rather than a check.
- Licensing: the npm package is `MIT AND GPL-2.0-only` (SDK/CLI MIT, the
  compiled kernel GPL-2.0) — compatible to vendor, same shape as Linux
  itself. `hostfwd.mjs` is original code against unkernel's public API, not
  a derivative of its source, and is MIT-licensed to match the SDK it sits
  beside.

## Running it

```sh
nix run .#fanout-wasm -- --count 8                       # boot, verify, report JSON, exit
nix run .#fanout-wasm -- --count 32 --up --out-dir /tmp/fw   # stay resident for external fanout
```

`swarm.mjs`'s flags: `--count`, `--mem-mib`, `--distro`, `--base-port`,
`--ssh-key`, `--up`, `--out-dir`, `--startup-deadline`. Exit code 0 only
when every guest passed all three checks; any failure, or exceeding
`--startup-deadline`, exits 1 with the same JSON report naming which guest
and which check failed.
