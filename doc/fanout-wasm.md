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

## How it works

1. **Capture.** Boot one guest, `apk add openssh-server`, bake the fixture
   public key (`keys/id_fanout.pub`, TEST-ONLY, same convention as
   `nix/fanout-vms/keys`) into `/root/.ssh/authorized_keys`, start `sshd`,
   then `vm.snapshot()` — guest memory only, encoded to a buffer that never
   touches disk.
2. **Restore.** Decode that snapshot N times concurrently, each restore its
   own kernel instance with `worker: true` (a real OS thread per guest, so N
   guests resume in parallel rather than taking turns on one JS thread).
3. **Bridge.** unkernel has **no inbound network route** — the SDK's own
   [known limits](https://github.com/pithings/unkernel#-known-limits) say
   so: all a guest's TCP goes out through the host's sockets, nothing comes
   in except over vsock. So each guest's sshd is reached by a host TCP
   listener that pipes bytes to `vm.connect(22)`, a vsock byte stream the
   SDK opens into the guest with no network in between (`swarm.mjs`,
   `bridgeToVsockPort`). Once bridged, port 23100+i behaves like any other
   SSH endpoint to anything outside the Node process — `ssh`, and `claw`/
   `cast` built on it, never see the difference.
4. **Verify**, the same three properties fanout64 checks, over `vm.exec`
   rather than ssh (the bridge exists for *external* tools; the harness's
   own verification does not need the extra hop): a durable per-node
   write/read-back (`payload_verified`), distinct nonces across nodes
   (`state_isolation_verified` — every guest restored the *same* captured
   memory image, so a leak would show as two nodes reading each other's
   write), and distinct `/proc/sys/kernel/random/uuid` draws
   (`entropy_isolation_verified` — a captured RNG stream would show as two
   restored guests drawing identical bytes).
5. `--up --out-dir DIR` keeps the fleet resident and writes `DIR/ssh_config`
   (`Host wasm1`..`wasmN`, pointing at 127.0.0.1 and each guest's bridged
   port) plus `DIR/inventory.toml`, so an external tool fans out into it
   exactly as into any other inventory:

   ```sh
   nix run .#fanout-wasm -- --count 8 --up --out-dir /tmp/fw &
   claw -w 'wasm[1-8]' --options="-F /tmp/fw/ssh_config" uname -a
   kill %1   # tears the fleet down
   ```

   This was run for real against the built `claw` binary (not simulated):
   8 guests, 8 distinct hostnames' worth of `/proc/sys/kernel/random/uuid`
   came back, exit 0.

## Measured (this machine: 24 vCPU, 60 GiB RAM, no KVM, Node 24)

| N  | capture (one-time) | readiness (concurrent restore) | per-guest boot | RSS after bring-up |
|----|---------------------|--------------------------------|----------------|---------------------|
| 8  | ~2.9–3.9 s          | 0.23–1.1 s                     | 130–270 ms     | ~1.2–1.3 GiB        |
| 32 | ~2.3 s              | 1.09 s                         | 620–1010 ms    | ~4.0 GiB            |

Capture is paid once per run (like fanout64's snapshot capture); every guest
after it is a snapshot restore. At 32 guests the whole fleet — capture,
32-way restore, and the 3-check verification pass — completes in under 4
seconds total. RSS scales close to linearly with `N * mem_mib` (default 160
MiB/guest): there is no separate hypervisor process per guest to amortize,
so the per-guest fixed cost that dominates fanout64's QEMU-process-per-node
model (ports, QMP sockets, a `-kernel`/`-initrd` ROM blob on every restore)
does not exist here at all.

Set against fanout64's 64-node numbers (0.42–0.97 s readiness on a 128-core
KVM host, `doc/fanout64.md`): comparable readiness at roughly a quarter the
guest memory and zero virtualization privilege, on a host with no KVM.
Not reproduced at N=64 here — nothing in the design caps it there (`--count`
takes up to 512), it just was not run at that size in this pass.

## What this buys, and what it costs

**Buys:**
- No `/dev/kvm`/HVF, no QEMU, no `microvm.nix` guest closure to build per
  architecture — every guest here is the same aarch64 image regardless of
  host architecture, so there is no cross-builder story (contrast
  fanout64's `linux-builder.nix` for the Apple leg).
- Lighter per-guest footprint: a wasm linear memory and an OS thread, not a
  QEMU process with its own virtio devices, QMP socket, and disk images.
- Runs inside a plain container with no nested virtualization — the actual
  constraint that made this worth evaluating.

**Costs — why this stays a separate, experimental tier rather than replacing
fanout64:**
- **No disk, so no closure benchmark.** fanout64 exists to measure Nix
  closure distribution onto a real on-disk store; unkernel guests keep
  everything in memory, so they cannot run or replace that test.
- **No inbound network.** Every guest needs a host-side bridge process
  (this Node process) holding live `vm` handles for the run's duration;
  there is no equivalent to QEMU's `hostfwd`/`forwardPorts` that works with
  the guest alone. Multi-hop fanout (fanout64's `cascade-copy` relay,
  guest-to-guest over `root@10.0.2.2:<port>`) is **not** implemented here —
  only host→N, single-hop fanout (what `claw`/`cast` do by default) is
  wired up. A relay check would need a second bridge layer per guest pair
  and is future work, not attempted.
- **aarch64 user space only, emulated.** Fine for SSH/orchestration-shaped
  work; CPU-heavy guest work (builds, `apk add` over the network in the
  capture step) is slower than native — the capture step itself is the
  slowest part of a run and is a network fetch of an Alpine package, not a
  kwemu limitation.
- **Not hermetic.** `npm install` (the `unkernel` package) and the SDK's
  first-use download of the Alpine distro image both need the network, so
  `fanout-wasm` is a flake **app**, not a **check** — the same reason
  fanout64's real run is also an app rather than a check (`checks` run in
  the network-less Nix sandbox; `checks.fanout-bench-test` covers only
  fanout64's pure-Python launcher logic for the same reason). A future pass
  could vendor `unkernel`'s npm package and the Alpine image as
  fixed-output derivations to make a bounded, hermetic version of this
  checkable, but that was not attempted here.
- Licensing: the npm package is `MIT AND GPL-2.0-only` (SDK/CLI MIT, the
  compiled kernel GPL-2.0) — compatible to vendor, same shape as Linux
  itself.

## Running it

```sh
nix run .#fanout-wasm -- --count 8                       # boot, verify, report JSON, exit
nix run .#fanout-wasm -- --count 32 --up --out-dir /tmp/fw   # stay resident for external fanout
```

`swarm.mjs --help`-equivalent: see the flags parsed at the top of the file
(`--count`, `--mem-mib`, `--distro`, `--base-port`, `--ssh-key`, `--up`,
`--out-dir`, `--startup-deadline`). Exit code 0 only when every guest passed
all three checks; any failure, or exceeding `--startup-deadline`, exits 1
with the same JSON report naming which guest and which check failed.
