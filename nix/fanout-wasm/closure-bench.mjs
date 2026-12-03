#!/usr/bin/env node
// closure-bench.mjs — a real multi-file payload, relayed log2-fanout
// across the fanout-wasm fleet, onto REAL persistent disks. This closes
// the one honest gap doc/fanout-wasm.md flagged after the first
// head-to-head benchmark against fanout64: fanout64's `deployment_s` (a
// real payload relayed onto an on-disk store) had no fanout-wasm
// counterpart there, because every guest kept everything in memory.
//
// Not a literal Nix closure: unkernel guests here run Alpine (musl)
// userland, and fanout64's payload (nixpkgs `hello`) is glibc, built for
// the guest's own system — an unmodified copy would just fail to link
// inside this fleet's guests, and cross-building a musl `hello` just to
// reuse one binary's bytes is not worth it for what this measures. The
// payload here is a small multi-part bundle (a POSIX shell launcher plus
// filler data of comparable size) that exercises the same property
// fanout64's payload does: real multi-part content, relayed intact
// across a log2-fanout tree, landing on a real disk, not memory — same
// shape, different bytes.
//
// Real disk, not a side channel either: unkernel's own block-device API
// (js/core/block.ts's BlockDevice, js/node/disk.ts's FileDisk) is public,
// just like NetStack. createKernel({ disks }) takes a FileDisk directly,
// exactly as createKernel({ net }) takes a NetStack. One real wrinkle
// snapshots make hard, not unkernel's doing: a restore's disks must each
// report *exactly* the write generation and `stamp` (size + mtime, to
// the nanosecond) the snapshot recorded — reasonably so, since a disk
// that moved on since would make the restored kernel's own cached state
// wrong. Node's fs.utimesSync only carries millisecond precision, nowhere
// near enough; `touch -r` (a plain subprocess call) copies a file's
// mtime at full native precision, and that is enough.
//
// Flow, per run:
//   1. Capture once: one guest, with a disk attached (`golden.img`,
//      reused unformatted by nothing else — see note above). Inside the
//      guest, `apk add e2fsprogs`, `mkfs.ext4 /dev/wdb`, mount it at
//      /mnt/store, then snapshot — the formatted, empty filesystem is
//      what every guest starts from.
//   2. Restore N times, each with its OWN clone of golden.img (copy the
//      bytes, the write-generation sidecar, and the exact mtime via
//      `touch -r`, so each clone's own FileDisk reports a snapshotState
//      identical to what golden.img had at the moment it was sealed).
//   3. Deliver the bundle to guest 0 directly (vm.exec's stdin — no
//      network hop needed for a single write onto the already-mounted
//      disk), then relay guest-to-guest, log2-fanout, the same shape as
//      fanout64's own cascade (round r: every node that already has it
//      sends to node i + 2^r), over the real guest-to-guest bridge
//      (hostfwd.mjs's withGuestPeers) — not host-mediated at all.
//   4. Verify on every node: the launcher's exact output, the filler's
//      exact hash, and — matching fanout64's own bar for why this
//      matters — that /mnt/store really is ext4-on-/dev/wdb, not tmpfs,
//      where none of this would have proven anything.

import { createKernel, fetchDistro, encodeSnapshot, decodeSnapshot, NetStack } from "unkernel";
import { directBackend, FileDisk } from "unkernel/node";
import { forwardToGuest, withGuestPeers, guestPeerAddress } from "./hostfwd.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const RELAY_PORT = 9100;

function parseArgs(argv) {
  const args = {
    count: 8,
    memMiB: 160,
    diskMiB: 64,
    dataKiB: 64,
    distro: "alpine",
    basePort: 23200,
  };
  for (let i = 0; i < argv.length; i++) {
    const next = () => argv[++i];
    switch (argv[i]) {
      case "--count": args.count = Number(next()); break;
      case "--mem-mib": args.memMiB = Number(next()); break;
      case "--disk-mib": args.diskMiB = Number(next()); break;
      case "--data-kib": args.dataKiB = Number(next()); break;
      case "--distro": args.distro = next(); break;
      case "--base-port": args.basePort = Number(next()); break;
      default:
        console.error(`unknown argument: ${argv[i]}`);
        process.exit(2);
    }
  }
  if (!Number.isInteger(args.count) || args.count < 2 || args.count > 512) {
    console.error("--count must be between 2 and 512");
    process.exit(2);
  }
  return args;
}

function nowMs() {
  return performance.now();
}

function newNetStack(peers) {
  return new NetStack({ backend: withGuestPeers(directBackend(), peers), hostLoopback: true });
}

async function captureWithDisk({ distro, memMiB, diskMiB, scratchDir }) {
  const goldenPath = path.join(scratchDir, "golden.img");
  const fd = fs.openSync(goldenPath, "w");
  fs.ftruncateSync(fd, diskMiB * 1024 * 1024);
  fs.closeSync(fd);
  const goldenDisk = new FileDisk(goldenPath);

  const cap = await createKernel({ distro, memoryMiB: memMiB, net: newNetStack(new Map()), disks: [goldenDisk] });
  const script = [
    "apk add --no-cache e2fsprogs >/tmp/apk-e2fs.log 2>&1",
    "mkfs.ext4 -F -q /dev/wdb >/tmp/mkfs.log 2>&1",
    "mkdir -p /mnt/store",
    "mount /dev/wdb /mnt/store",
  ].join(" && ");
  const setup = await cap.exec("sh", ["-c", script], { user: "root" });
  if (setup.exitCode !== 0) {
    throw new Error(`capture disk setup failed (exit ${setup.exitCode}): ${setup.stdout}${setup.stderr}`);
  }
  let snapBytes;
  await cap.snapshot({ commit: (snap) => { snapBytes = encodeSnapshot(snap); } });
  return { snapBytes, goldenPath };
}

/** A fresh per-guest clone of the formatted golden disk: same bytes, same write-generation sidecar, same mtime to the nanosecond (touch -r, not fs.utimesSync — see the file header). */
function cloneDisk(goldenPath, guestPath) {
  fs.copyFileSync(goldenPath, guestPath);
  fs.copyFileSync(`${goldenPath}.kwsnap`, `${guestPath}.kwsnap`);
  execFileSync("touch", ["-r", goldenPath, guestPath]);
  return new FileDisk(guestPath);
}

async function bringUpOne({ index, snapBytes, distro, basePort, peers, goldenPath, scratchDir }) {
  const t0 = nowMs();
  const snap = decodeSnapshot(snapBytes);
  const netStack = newNetStack(peers);
  const diskPath = path.join(scratchDir, `guest${index}.img`);
  const disk = cloneDisk(goldenPath, diskPath);
  const vm = await createKernel({ distro, restore: snap, net: netStack, disks: [disk] });
  const hostPort = basePort + index;
  const server = forwardToGuest(netStack, { hostPort, guestPort: 22 });
  peers.set(guestPeerAddress(index), netStack);
  const bootMs = nowMs() - t0;
  return { index, vm, server, hostPort, bootMs };
}

/** A deterministic (not /dev/urandom) multi-part bundle: a launcher script plus filler data, concatenated with byte offsets the host already knows — no parsing needed on the guest side. */
function buildBundle({ dataKiB }) {
  const script = "#!/bin/sh\necho 'Hello, world!'\n";
  const scriptBytes = Buffer.from(script, "utf8");
  const filler = Buffer.alloc(dataKiB * 1024);
  let h = crypto.createHash("sha256").update("fanout-wasm-closure-bench-filler").digest();
  for (let off = 0; off < filler.length; off += h.length) {
    h = crypto.createHash("sha256").update(h).digest();
    h.copy(filler, off, 0, Math.min(h.length, filler.length - off));
  }
  const header = Buffer.from(`fanout-wasm-closure-bench script=${scriptBytes.length} data=${filler.length}\n`, "utf8");
  const bundle = Buffer.concat([header, scriptBytes, filler]);
  return {
    bundle,
    scriptOffset: header.length,
    scriptLen: scriptBytes.length,
    dataOffset: header.length + scriptBytes.length,
    dataLen: filler.length,
    dataSha256: crypto.createHash("sha256").update(filler).digest("hex"),
  };
}

async function deliverToSeed(guest0, bundle) {
  const r = await guest0.vm.exec("sh", ["-c", "cat > /mnt/store/bundle.bin && sync"], { user: "root", input: bundle.bundle });
  if (r.exitCode !== 0) {
    throw new Error(`delivering to seed (guest 0) failed (exit ${r.exitCode}): ${r.stdout}${r.stderr}`);
  }
}

/** One hop, over the real guest-to-guest bridge (hostfwd.mjs's withGuestPeers) — the same mechanism verified earlier, not a new one. */
async function relayBundle(guestA, guestB, bundleLen) {
  const listen = await guestB.vm.exec(
    "sh",
    ["-c", `rm -f /mnt/store/bundle.bin; (nc -l -p ${RELAY_PORT} > /mnt/store/bundle.bin 2>/tmp/relay.log &); sleep 0.2`],
    { user: "root" },
  );
  if (listen.exitCode !== 0) {
    throw new Error(`guest ${guestB.index}: starting relay listener failed (exit ${listen.exitCode}): ${listen.stdout}${listen.stderr}`);
  }
  const peerAddr = guestPeerAddress(guestB.index);
  const send = await guestA.vm.exec("sh", ["-c", `nc -w10 ${peerAddr} ${RELAY_PORT} < /mnt/store/bundle.bin`], { user: "root" });
  if (send.exitCode !== 0) {
    throw new Error(`guest ${guestA.index} -> guest ${guestB.index} relay failed (exit ${send.exitCode}): ${send.stdout}${send.stderr}`);
  }
  for (let tries = 0; tries < 100; tries++) {
    const sz = await guestB.vm.exec("sh", ["-c", "wc -c < /mnt/store/bundle.bin 2>/dev/null || echo 0"], { user: "root" });
    if (parseInt(sz.stdout.trim(), 10) === bundleLen) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const syncR = await guestB.vm.exec("sh", ["-c", "sync"], { user: "root" });
  if (syncR.exitCode !== 0) {
    throw new Error(`guest ${guestB.index}: sync after relay failed (exit ${syncR.exitCode})`);
  }
}

/** log2-fanout, the same shape as fanout64's own cascade: round r, every node that already has the bundle sends to node i + 2^r. */
async function cascadeRelay(guests, bundleLen) {
  const have = new Set([0]);
  const roundSizes = [];
  let r = 0;
  while (have.size < guests.length) {
    const sends = [];
    for (const i of [...have]) {
      const j = i + (1 << r);
      if (j < guests.length && !have.has(j)) {
        sends.push(relayBundle(guests[i], guests[j], bundleLen));
        have.add(j);
      }
    }
    await Promise.all(sends);
    roundSizes.push(sends.length);
    r++;
  }
  return { rounds: r, roundSizes };
}

async function verifyClosure(guest, expected) {
  const extract = await guest.vm.exec(
    "sh",
    ["-c", `tail -c +${expected.scriptOffset + 1} /mnt/store/bundle.bin | head -c ${expected.scriptLen} > /mnt/store/hello.sh`],
    { user: "root" },
  );
  if (extract.exitCode !== 0) {
    return { index: guest.index, ok: false, reason: `extracting script failed (exit ${extract.exitCode}): ${extract.stderr}` };
  }

  const hash = await guest.vm.exec(
    "sh",
    ["-c", `tail -c +${expected.dataOffset + 1} /mnt/store/bundle.bin | head -c ${expected.dataLen} | sha256sum | cut -d' ' -f1`],
    { user: "root" },
  );
  const gotHash = hash.stdout.trim();
  if (gotHash !== expected.dataSha256) {
    return { index: guest.index, ok: false, reason: `data hash mismatch: want ${expected.dataSha256}, got ${gotHash}` };
  }

  const run = await guest.vm.exec("sh", ["/mnt/store/hello.sh"], { user: "root" });
  if (run.exitCode !== 0 || run.stdout !== "Hello, world!\n") {
    return { index: guest.index, ok: false, reason: `hello.sh gave exit ${run.exitCode}, stdout ${JSON.stringify(run.stdout)}` };
  }

  const mountCheck = await guest.vm.exec("sh", ["-c", "mount | grep /mnt/store"], { user: "root" });
  if (!mountCheck.stdout.includes("ext4") || !mountCheck.stdout.includes("/dev/wdb")) {
    return { index: guest.index, ok: false, reason: `/mnt/store is not ext4-on-/dev/wdb: ${JSON.stringify(mountCheck.stdout)}` };
  }

  return { index: guest.index, ok: true };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "fanout-wasm-closure-"));
  const report = { count: args.count, mem_mib: args.memMiB, disk_mib: args.diskMiB, distro: args.distro };
  let guests = [];

  try {
    const t0 = nowMs();
    const distro = await fetchDistro(args.distro);
    report.fetch_distro_s = (nowMs() - t0) / 1000;

    const capT0 = nowMs();
    const { snapBytes, goldenPath } = await captureWithDisk({ distro, memMiB: args.memMiB, diskMiB: args.diskMiB, scratchDir });
    report.capture_s = (nowMs() - capT0) / 1000;

    const upT0 = nowMs();
    const peers = new Map();
    guests = await Promise.all(
      Array.from({ length: args.count }, (_, index) =>
        bringUpOne({ index, snapBytes, distro, basePort: args.basePort, peers, goldenPath, scratchDir }),
      ),
    );
    report.readiness_s = (nowMs() - upT0) / 1000;
    report.per_guest_boot_ms = guests.map((g) => Math.round(g.bootMs));

    const bundle = buildBundle({ dataKiB: args.dataKiB });
    report.bundle_bytes = bundle.bundle.length;

    const deployT0 = nowMs();
    await deliverToSeed(guests[0], bundle);
    const cascade = await cascadeRelay(guests, bundle.bundle.length);
    const results = await Promise.all(guests.map((g) => verifyClosure(g, bundle)));
    report.deployment_s = (nowMs() - deployT0) / 1000;
    report.cascade_topology = { nodes: guests.length, rounds: cascade.rounds, round_sizes: cascade.roundSizes };

    const failures = results.filter((r) => !r.ok);
    report.closure_verified = results.length - failures.length;
    report.rss_mib = Math.round(process.memoryUsage().rss / 1048576);
    report.status = failures.length > 0 ? "closure_verification_failed" : "ok";
    if (failures.length > 0) report.failures = failures;

    console.log(JSON.stringify(report, null, 2));
    for (const g of guests) g.server.close();
    fs.rmSync(scratchDir, { recursive: true, force: true });
    process.exit(report.status === "ok" ? 0 : 1);
  } catch (err) {
    for (const g of guests) g.server?.close();
    fs.rmSync(scratchDir, { recursive: true, force: true });
    console.error(err.stack || err.message || err);
    process.exit(1);
  }
}

main();
