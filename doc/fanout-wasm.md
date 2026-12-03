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
closure spreads across a fleet with its own *writable* on-disk store, over
a kernel booted (or restored) by a real hypervisor — that is what the
number in `doc/fanout64.md` is worth, on nixpkgs-built, glibc guests.
`swarm.mjs`, this fleet's default driver, keeps every guest's writes in
ephemeral memory only (see "What this buys" below) — fast, and enough
for `claw`/`cast`'s existing SSH fanout/gather logic, which is what it
answers: **can N independent, isolated Linux shells come up with less
host machinery than a microVM needs.** `closure-bench.mjs`, a second
driver in this same fleet, adds a real per-guest disk and a real
multi-part payload relayed log2-fanout onto it — not a literal Nix
closure (these guests are Alpine/musl; fanout64's glibc payload would
not run here unmodified), but the same shape of property, see
"Head-to-head" below for what that one costs.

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

## Head-to-head vs fanout64, on this same machine

Both harnesses, run back to back, same host (24 vCPU, 60 GiB RAM, `/dev/kvm`
present — unlike the rest of this doc's numbers, `fanout64` ran locally here
too, not on its usual 128-core remote target), 3 runs per size, median
reported (fanout64's own doc does the same, for the same reason: a single
run on a busy host is not a measurement).

| N  | fanout-wasm readiness (median of 3) | fanout64 readiness (median of 3) | fanout-wasm RSS | fanout64 deployment (median of 3) |
|----|--------------------------------------|-------------------------------------|-------------------|--------------------------------------|
| 8  | 0.269 s                               | 1.628 s                              | 868 MiB           | 1.064 s                                |
| 32 | 1.005 s                               | 2.187 s                              | 2674 MiB          | 1.670 s                                |
| 64 | 1.939 s                               | 3.501 s                              | 4860 MiB          | 2.520 s                                |

fanout-wasm reaches ready faster at every size on this host — but this is
not the apples-to-apples comparison it looks like. fanout64's readiness
already includes real virtualization setup (QEMU launch, virtio devices,
QMP) that fanout-wasm has nothing equivalent to, and this host has 24
cores against fanout64's usual 128-core target — at `vcpu = 2` per guest,
64 fanout64 nodes want 128 host threads (see `doc/fanout64.md`'s own vCPU
curve), 5.3x oversubscribed here, which is most of why fanout64's numbers
on this host (3.5 s at 64 nodes) are worse than its published 0.42-0.97 s
on its usual host — a hardware difference, not a regression in either
harness.

The bigger gap, now closed: `nix/fanout-wasm/closure-bench.mjs` adds a
real per-guest disk (unkernel's `FileDisk`, formatted ext4, same public
block-device API as `NetStack` is for networking — no fork needed there
either) and relays a real multi-part payload log2-fanout across the
fleet, over the guest-to-guest bridge above, landing on that disk, not
memory. Not a literal Nix closure (these guests are Alpine/musl; a
glibc `hello` built for fanout64's guest would not run here unmodified),
but the same shape of property: real multi-part content, relayed intact,
durable on a real disk. Measured here, same machine, median of 3:

| N  | fanout-wasm readiness (disk-backed) | fanout-wasm deployment (closure relay) | fanout64 deployment |
|----|---------------------------------------|-------------------------------------------|------------------------|
| 8  | 0.898 s                                | 1.545 s                                    | 1.064 s                 |
| 32 | 3.682 s                                | 4.474 s                                    | 1.670 s                 |
| 64 | 8.428 s                                | 9.588 s                                    | 2.520 s                 |

Here fanout64 wins, clearly, and the reason is visible in the readiness
column: adding a real disk costs fanout-wasm most of its earlier speed
advantage (0.269/1.005/1.939 s in the table above, without a disk,
against 0.898/3.682/8.428 s with one) — each guest's restore now
includes a synchronous host-side file copy (`cloneDisk`, a full
`diskMiB` read-and-write plus an `fsync`), not just a snapshot decode,
and that cost was never paid by fanout64's own, already-virtualized
disk path. The relay itself (`deployment_s` minus the disk-driven
readiness cost) is fast at every size; the disk-provisioning step, not
the network relay, is this benchmark's actual bottleneck now — worth
optimizing (e.g. a `reflink`/CoW clone instead of a full byte copy,
where the host filesystem supports it) before reading more into these
numbers than "it works, and the disk clone is where the time goes."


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
- **Real guest-to-guest TCP.** A synthetic address outside each guest's
  own `/24` (`guestPeerAddress()`, `10.0.3.x`) routes to `withGuestPeers()`
  instead of being refused as same-subnet; from there it's the exact same
  active-open bridge `hostfwd.mjs` already uses for host→guest, pointed at
  a second guest's `NetStack` instead of a real socket. Verified with a
  real byte exchange (`nc`, not ssh — no guest has another's identity) —
  worth recording that the first check of this (`nc -zv`, reporting
  "open" on a shallow probe) was a false positive caught only by checking
  an actual banner; see the earlier note in this doc.
- **Real persistent, writable disk per guest.** unkernel's public
  `BlockDevice`/`FileDisk` API (`js/core/block.ts`, `js/node/disk.ts`) —
  same shape of unlock as `NetStack`, no fork needed — gives each guest
  a real ext4-on-block-device mount, not tmpfs. `nix/fanout-wasm/
  closure-bench.mjs` uses it for a real closure-shaped benchmark (see
  "Head-to-head" above); replicating one golden, formatted disk image
  per guest exactly (same write-generation, same mtime to the
  nanosecond — `touch -r`, not `fs.utimesSync`, which only has
  millisecond precision) is what lets unkernel's own snapshot-disk
  matching accept each guest's independent clone.

**Costs — why this stays a separate, experimental tier rather than replacing
fanout64:**
- **Disk cloning is now the dominant cost, not the network relay.**
  Each guest's restore clones the golden disk image byte for byte
  (`cloneDisk`) before booting — a real, synchronous file copy plus an
  `fsync`, paid per guest, that swarm.mjs's own (diskless) restores never
  pay. Measured: readiness goes from 0.269/1.005/1.939 s (no disk, 8/32/
  64 guests) to 0.898/3.682/8.428 s (with one) — most of fanout-wasm's
  earlier speed advantage over fanout64. A reflink/CoW clone instead of
  a full byte copy (where the host filesystem supports it) is the
  obvious next optimization; not done here.
- **aarch64 user space only, emulated.** Confirmed against unkernel's own
  README, not just this doc's own wording: the kernel itself runs as
  native wasm (not emulated), and only aarch64 *user* programs run through
  kwemu, an aarch64 CPU JIT linked into the kernel. Fine for
  SSH/orchestration-shaped work; CPU-heavy guest work is slower than
  native.
- **Not hermetic — the npm dependency is now Nix-managed, but a bigger
  network need was hiding behind it.** `flake.nix`'s `fanoutWasmDeps`
  fetches `unkernel` once, in the Nix sandbox, as a normal hash-pinned
  fixed-output derivation — the app's own script no longer runs `npm
  install` at every invocation. What that does *not* fix: capture runs
  `apk add --no-cache openssh-server` inside a fresh guest on *every*
  invocation (nothing from a prior process run is cached to disk),
  confirmed by running with the Alpine distro image already cached and
  the network blocked — it still fails. So `fanout-wasm` needs live
  network on every run regardless, and stays a flake **app**, not a
  **check**, for the same reason fanout64's real run is an app rather
  than a check — now for the `apk` reason alone, not `npm` too.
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
nix run .#fanout-wasm -- --count 8                       # boot, verify, report JSON, exit
nix run .#fanout-wasm -- --count 32 --up --out-dir /tmp/fw   # stay resident for external fanout
nix run .#fanout-wasm-closure -- --count 32               # real disk + log2-fanout closure relay
```

`swarm.mjs`'s flags: `--count`, `--mem-mib`, `--distro`, `--base-port`,
`--ssh-key`, `--up`, `--out-dir`, `--startup-deadline`. Exit code 0 only
when every guest passed all three checks; any failure, or exceeding
`--startup-deadline`, exits 1 with the same JSON report naming which guest
and which check failed.

`closure-bench.mjs`'s flags: `--count`, `--mem-mib`, `--disk-mib`,
`--data-kib` (filler payload size), `--distro`, `--base-port`. Same exit
code convention; `closure_verified` in its report is the per-guest
analog of `payload_verified` above, and `failures` (when present) names
which guest and why — a hash mismatch, a wrong launcher exit code or
output, or `/mnt/store` turning out not to be real ext4-on-`/dev/wdb`.
