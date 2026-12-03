#!/usr/bin/env node
// closure-bench.mjs — a real multi-file payload, relayed log2-fanout
// across the fanout-wasm fleet, onto REAL persistent disks. fanout64's
// counterpart measurement (`deployment_s`, a real payload relayed onto an
// on-disk store) had no fanout-wasm equivalent until this, because
// swarm.mjs keeps every guest's writes in memory.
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
// Many host cores, not one: an inline unkernel guest runs on the thread
// that created it, and unkernel's own `worker: true` only takes a
// serializable net spec (worker-host.ts checkWorkerOptions), so it cannot
// carry the NetStack hostfwd.mjs needs. Measured with every guest on the
// main thread, a 64-guest run saturated that one thread (7.3 s of CPU in
// ~9 s of wall time) while 23 other cores sat idle. So this shards the
// fleet across Node worker_threads instead: each worker owns a slice of
// the guests, inline, with their own NetStacks; a hop between guests on
// the same worker is hostfwd.mjs's in-process bridge, a hop between
// workers is the same bridgeToGuest() opened on the worker that owns the
// target guest, with the dialing guest's events proxied over a
// MessagePort — still no real socket in the middle.
//
// Flow, per run:
//   1. Capture once, on the main thread: one guest, with a disk attached
//      (`golden.img`). Inside the guest, `apk add e2fsprogs`,
//      `mkfs.ext4 /dev/wdb`, mount it at /mnt/store, and start the relay
//      receiver (below) — then snapshot. The formatted, empty filesystem
//      and the already-listening receiver are what every guest starts
//      from, the same way fanout64's guests come back from their snapshot
//      with sshd already running.
//   2. Prepare N clones of golden.img (copy the bytes and the
//      write-generation sidecar, then ONE `touch -r` for all of them, so
//      each clone's own FileDisk reports a snapshotState identical to
//      golden.img's at the moment it was sealed), start the workers, and
//      have each restore its guests, one clone each.
//   3. Deliver the bundle to guest 0 directly (vm.exec's stdin — no
//      network hop needed for a single write onto the already-mounted
//      disk), then relay guest-to-guest, log2-fanout, the same shape as
//      fanout64's own cascade (round r: every node that already has it
//      sends to node i + 2^r), over the real guest-to-guest bridge — not
//      host-mediated. One hop is one exec on the sender: `nc` streams the
//      bundle to the peer's receiver, which writes it, syncs it, renames
//      it into place, syncs again, and only then answers `ok` — so the
//      sender's exec returning `ok` means the bundle is durable on the
//      peer's disk.
//   4. Verify on every node, in one exec: the launcher's exact output,
//      the filler's exact hash, and — matching fanout64's own bar for why
//      this matters — that /mnt/store really is ext4-on-/dev/wdb, not
//      tmpfs, where none of this would have proven anything.
//
// An earlier version of this file started a fresh listener per hop behind
// a fixed `sleep 0.2`, then polled the receiver's file size with repeated
// execs and synced in yet another one: measured at 32 guests, the listener
// setup alone was ~0.3 s per hop, most of every round. The receiver baked
// into the snapshot is what removed it, not anything about wasm or disks.

import { createKernel, fetchDistro, encodeSnapshot, decodeSnapshot, NetStack } from "unkernel";
import { directBackend, FileDisk } from "unkernel/node";
import { withGuestPeers, guestPeerAddress, bridgeToGuest } from "./hostfwd.mjs";
import { Worker, MessageChannel, isMainThread, parentPort, workerData } from "node:worker_threads";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const RELAY_PORT = 9100;

// One relay hop's receiving end, run by `nc -lk -e` per connection: take
// the whole bundle, make it durable, rename it into place (a partial
// transfer never shows up as bundle.bin), then ack to the sender.
const RECEIVER = `#!/bin/sh
cat > /mnt/store/.incoming && sync /mnt/store/.incoming && mv -f /mnt/store/.incoming /mnt/store/bundle.bin && sync && echo ok
`;

function parseArgs(argv) {
  const args = {
    count: 8,
    memMiB: 160,
    diskMiB: 64,
    dataKiB: 64,
    distro: "alpine",
    workers: os.availableParallelism(),
  };
  for (let i = 0; i < argv.length; i++) {
    const next = () => argv[++i];
    switch (argv[i]) {
      case "--count": args.count = Number(next()); break;
      case "--mem-mib": args.memMiB = Number(next()); break;
      case "--disk-mib": args.diskMiB = Number(next()); break;
      case "--data-kib": args.dataKiB = Number(next()); break;
      case "--distro": args.distro = next(); break;
      case "--workers": args.workers = Number(next()); break;
      default:
        console.error(`unknown argument: ${argv[i]}`);
        process.exit(2);
    }
  }
  if (!Number.isInteger(args.count) || args.count < 2 || args.count > 512) {
    console.error("--count must be between 2 and 512");
    process.exit(2);
  }
  if (!Number.isInteger(args.workers) || args.workers < 1) {
    console.error("--workers must be a positive integer");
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
  const install = await cap.exec("sh", ["-c", "cat > /usr/local/bin/fanout-recv && chmod +x /usr/local/bin/fanout-recv"], { user: "root", input: RECEIVER });
  if (install.exitCode !== 0) {
    throw new Error(`capture: installing the relay receiver failed (exit ${install.exitCode}): ${install.stdout}${install.stderr}`);
  }
  const listening = `netstat -ltn | grep -q ':${RELAY_PORT} '`;
  const script = [
    "apk add --no-cache e2fsprogs >/tmp/apk-e2fs.log 2>&1",
    "mkfs.ext4 -F -q /dev/wdb >/tmp/mkfs.log 2>&1",
    "mkdir -p /mnt/store",
    "mount /dev/wdb /mnt/store",
    `(nc -lk -p ${RELAY_PORT} -e /usr/local/bin/fanout-recv >/dev/null 2>&1 &)`,
    `for i in $(seq 40); do ${listening} && break; sleep 0.05; done`,
    listening,
  ].join(" && ");
  const setup = await cap.exec("sh", ["-c", script], { user: "root" });
  if (setup.exitCode !== 0) {
    throw new Error(`capture disk/receiver setup failed (exit ${setup.exitCode}): ${setup.stdout}${setup.stderr}`);
  }
  let snapBytes;
  await cap.snapshot({ commit: (snap) => { snapBytes = encodeSnapshot(snap); } });
  // The capture's compiled kernel: posted to every worker as-is, so N
  // workers do not each compile the same wasm module again.
  return { snapBytes, goldenPath, kernelModule: cap.module };
}

/** N fresh clones of the formatted golden disk: same bytes, same write-generation sidecar, same mtime to the nanosecond (touch -r, not fs.utimesSync — see the file header) — one touch for all of them, not one subprocess per guest. */
function cloneDisks(goldenPath, scratchDir, count) {
  const paths = Array.from({ length: count }, (_, i) => path.join(scratchDir, `guest${i}.img`));
  for (const p of paths) {
    fs.copyFileSync(goldenPath, p);
    fs.copyFileSync(`${goldenPath}.kwsnap`, `${p}.kwsnap`);
  }
  execFileSync("touch", ["-r", goldenPath, ...paths]);
  return paths;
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
  const r = await guest0.exec("sh", ["-c", "cat > /mnt/store/bundle.bin && sync"], { user: "root", input: bundle.bundle });
  if (r.exitCode !== 0) {
    throw new Error(`delivering to seed (guest 0) failed (exit ${r.exitCode}): ${r.stdout}${r.stderr}`);
  }
}

/** One hop, over the real guest-to-guest bridge: one exec on the sender, which only returns `ok` once the peer's receiver has the bundle durably in place. */
async function relayBundle(guestA, guestB) {
  const peerAddr = guestPeerAddress(guestB.index);
  const send = await guestA.exec("sh", ["-c", `nc -w10 ${peerAddr} ${RELAY_PORT} < /mnt/store/bundle.bin`], { user: "root" });
  if (send.exitCode !== 0 || send.stdout !== "ok\n") {
    throw new Error(`guest ${guestA.index} -> guest ${guestB.index} relay failed (exit ${send.exitCode}, stdout ${JSON.stringify(send.stdout)}): ${send.stderr}`);
  }
}

/** log2-fanout, the same shape as fanout64's own cascade: round r, every node that already has the bundle sends to node i + 2^r. */
async function cascadeRelay(guests) {
  const have = new Set([0]);
  const roundSizes = [];
  let r = 0;
  while (have.size < guests.length) {
    const sends = [];
    for (const i of [...have]) {
      const j = i + (1 << r);
      if (j < guests.length && !have.has(j)) {
        sends.push(relayBundle(guests[i], guests[j]));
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
  const f = "/mnt/store/bundle.bin";
  const script = [
    `tail -c +${expected.scriptOffset + 1} ${f} | head -c ${expected.scriptLen} > /mnt/store/hello.sh`,
    `echo "hash=$(tail -c +${expected.dataOffset + 1} ${f} | head -c ${expected.dataLen} | sha256sum | cut -d' ' -f1)"`,
    "sh /mnt/store/hello.sh > /mnt/store/hello.out; echo \"rc=$?\"",
    "echo \"out=$(base64 < /mnt/store/hello.out | tr -d '\\n')\"",
    "echo \"mount=$(grep ' /mnt/store ' /proc/mounts)\"",
  ].join("; ");
  const r = await guest.exec("sh", ["-c", script], { user: "root" });
  const got = Object.fromEntries(r.stdout.split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  if (got.hash !== expected.dataSha256) {
    return { index: guest.index, ok: false, reason: `data hash mismatch: want ${expected.dataSha256}, got ${got.hash}` };
  }
  const out = Buffer.from(got.out ?? "", "base64").toString("utf8");
  if (got.rc !== "0" || out !== "Hello, world!\n") {
    return { index: guest.index, ok: false, reason: `hello.sh gave exit ${got.rc}, stdout ${JSON.stringify(out)}` };
  }
  const [dev, mnt, fstype] = (got.mount ?? "").split(" ");
  if (dev !== "/dev/wdb" || mnt !== "/mnt/store" || fstype !== "ext4") {
    return { index: guest.index, ok: false, reason: `/mnt/store is not ext4-on-/dev/wdb: ${JSON.stringify(got.mount)}` };
  }
  return { index: guest.index, ok: true };
}

/**
 * Starts `nWorkers` workers, each restoring its share of the guests (guest
 * i on worker i % nWorkers), wired to each other with one MessageChannel
 * per pair. Resolves once every guest is up, with one exec handle per
 * guest: `exec(file, args, opts)` runs on whichever worker owns it.
 */
async function startShards({ nWorkers, count, distroName, kernelModule, snapBytes, diskPaths }) {
  const owners = Array.from({ length: count }, (_, i) => i % nWorkers);
  const ports = Array.from({ length: nWorkers }, () => ({}));
  for (let a = 0; a < nWorkers; a++) {
    for (let b = a + 1; b < nWorkers; b++) {
      const { port1, port2 } = new MessageChannel();
      ports[a][b] = port1;
      ports[b][a] = port2;
    }
  }
  const snapShared = new SharedArrayBuffer(snapBytes.length);
  new Uint8Array(snapShared).set(snapBytes);

  const pending = new Map();
  let nextId = 0;
  const bootMs = new Array(count);
  const workers = await Promise.all(Array.from({ length: nWorkers }, (_, w) => new Promise((resolve, reject) => {
    const guests = owners.flatMap((o, index) => (o === w ? [{ index, diskPath: diskPaths[index] }] : []));
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { myId: w, distroName, kernelModule, snapShared, guests, owners, peerPorts: ports[w] },
      transferList: Object.values(ports[w]),
    });
    worker.on("error", reject);
    worker.on("message", (m) => {
      if (m.k === "up") {
        for (const [index, ms] of m.bootMs) bootMs[index] = ms;
        resolve(worker);
      } else if (m.k === "res") {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.err) p.reject(new Error(m.err));
        else p.resolve(m.r);
      }
    });
  })));

  const guests = owners.map((w, index) => ({
    index,
    exec: (file, args, opts) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      workers[w].postMessage({ k: "exec", id, guest: index, file, args, opts });
    }),
  }));
  return { guests, bootMs, workers };
}

/**
 * One shard: restores its guests inline (on this worker's own thread),
 * serves exec requests for them, and carries guest-to-guest connections to
 * and from the other shards over its MessagePorts.
 *
 * Wire format, per pair channel. From the side that dialed: `open` (id,
 * guest, port), `w` (data), `e` (FIN), `x` (destroy). From the side that
 * owns the target guest: `c` (connected), `d` (data), `f` (FIN), `z`
 * (closed, with an error message or null). The dialer's ids are its own,
 * so the owner keys its incoming connections by (channel, id).
 */
async function workerMain() {
  const { myId, distroName, kernelModule, snapShared, guests, owners, peerPorts } = workerData;
  const snapBytes = new Uint8Array(snapShared).slice();
  const distro = await fetchDistro(distroName);
  const peers = new Map();
  const stacks = new Map();
  const vms = new Map();
  const outgoing = new Map();
  const incoming = new Map();
  let nextConn = 0;

  for (const [other, port] of Object.entries(peerPorts)) {
    port.on("message", (m) => {
      const key = `${other}/${m.id}`;
      switch (m.k) {
        case "open": {
          const ev = {
            onConnect: () => port.postMessage({ k: "c", id: m.id }),
            onData: (d) => port.postMessage({ k: "d", id: m.id, d }),
            onEnd: () => port.postMessage({ k: "f", id: m.id }),
            onDrain() {},
            onClose: (err) => {
              incoming.delete(key);
              port.postMessage({ k: "z", id: m.id, err: err ? String(err.message ?? err) : null });
            },
          };
          incoming.set(key, bridgeToGuest(stacks.get(m.guest), m.port, ev));
          break;
        }
        case "w": incoming.get(key)?.write(m.d); break;
        case "e": incoming.get(key)?.end(); break;
        case "x": {
          const conn = incoming.get(key);
          incoming.delete(key);
          conn?.destroy();
          break;
        }
        case "c": outgoing.get(m.id)?.onConnect(); break;
        case "d": outgoing.get(m.id)?.onData(m.d); break;
        case "f": outgoing.get(m.id)?.onEnd(); break;
        case "z": {
          const ev = outgoing.get(m.id);
          outgoing.delete(m.id);
          ev?.onClose(m.err ? new Error(m.err) : null);
          break;
        }
      }
    });
  }

  owners.forEach((owner, index) => {
    if (owner === myId) return;
    const port = peerPorts[owner];
    peers.set(guestPeerAddress(index), {
      connectPeer(guestPort, ev) {
        const id = nextConn++;
        outgoing.set(id, ev);
        port.postMessage({ k: "open", id, guest: index, port: guestPort });
        return {
          write: (d) => port.postMessage({ k: "w", id, d }),
          end: () => port.postMessage({ k: "e", id }),
          destroy: () => {
            outgoing.delete(id);
            port.postMessage({ k: "x", id });
          },
          pause() {},
          resume() {},
          buffered: 0,
        };
      },
    });
  });

  const bootMs = await Promise.all(guests.map(async ({ index, diskPath }) => {
    const t0 = nowMs();
    const net = newNetStack(peers);
    const vm = await createKernel({ kernel: kernelModule, distro, restore: decodeSnapshot(snapBytes), net, disks: [new FileDisk(diskPath)] });
    stacks.set(index, net);
    peers.set(guestPeerAddress(index), net);
    vms.set(index, vm);
    return [index, Math.round(nowMs() - t0)];
  }));

  parentPort.on("message", async (m) => {
    if (m.k !== "exec") return;
    try {
      const r = await vms.get(m.guest).exec(m.file, m.args, m.opts);
      parentPort.postMessage({ k: "res", id: m.id, r });
    } catch (err) {
      parentPort.postMessage({ k: "res", id: m.id, err: String(err?.stack ?? err) });
    }
  });
  parentPort.postMessage({ k: "up", bootMs });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const nWorkers = Math.min(args.workers, args.count);
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "fanout-wasm-closure-"));
  const report = { count: args.count, workers: nWorkers, mem_mib: args.memMiB, disk_mib: args.diskMiB, distro: args.distro, host_load_1m: os.loadavg()[0] };
  try {
    const t0 = nowMs();
    const distro = await fetchDistro(args.distro);
    report.fetch_distro_s = (nowMs() - t0) / 1000;

    const capT0 = nowMs();
    const { snapBytes, goldenPath, kernelModule } = await captureWithDisk({ distro, memMiB: args.memMiB, diskMiB: args.diskMiB, scratchDir });
    report.capture_s = (nowMs() - capT0) / 1000;

    const upT0 = nowMs();
    const diskPaths = cloneDisks(goldenPath, scratchDir, args.count);
    report.disk_clone_s = (nowMs() - upT0) / 1000;
    const { guests, bootMs } = await startShards({ nWorkers, count: args.count, distroName: args.distro, kernelModule, snapBytes, diskPaths });
    report.readiness_s = (nowMs() - upT0) / 1000;
    report.per_guest_boot_ms = bootMs;

    const bundle = buildBundle({ dataKiB: args.dataKiB });
    report.bundle_bytes = bundle.bundle.length;

    const deployT0 = nowMs();
    await deliverToSeed(guests[0], bundle);
    const cascade = await cascadeRelay(guests);
    report.relay_s = (nowMs() - deployT0) / 1000;
    const results = await Promise.all(guests.map((g) => verifyClosure(g, bundle)));
    report.deployment_s = (nowMs() - deployT0) / 1000;
    report.cascade_topology = { nodes: guests.length, rounds: cascade.rounds, round_sizes: cascade.roundSizes };

    const failures = results.filter((r) => !r.ok);
    report.closure_verified = results.length - failures.length;
    report.rss_mib = Math.round(process.memoryUsage().rss / 1048576);
    report.status = failures.length > 0 ? "closure_verification_failed" : "ok";
    if (failures.length > 0) report.failures = failures;

    console.log(JSON.stringify(report, null, 2));
    fs.rmSync(scratchDir, { recursive: true, force: true });
    process.exit(report.status === "ok" ? 0 : 1);
  } catch (err) {
    fs.rmSync(scratchDir, { recursive: true, force: true });
    console.error(err.stack || err.message || err);
    process.exit(1);
  }
}

if (isMainThread) main();
else workerMain();
