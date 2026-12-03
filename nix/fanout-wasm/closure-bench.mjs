#!/usr/bin/env node
// closure-bench.mjs — fanout64's closure-distribution benchmark, on the
// fanout-wasm fleet: a real Nix store path, relayed log2-fanout from guest
// to guest with exactly the command fanout64's relay runs per hop
// (consortium-nix cascade_executor.rs: `nix copy --no-check-sigs --to
// ssh-ng://root@<target> <path>`, run on the source node), into each
// guest's own Nix store on a real ext4 disk.
//
// The payload has to run on these guests, which are Alpine (musl) aarch64,
// so it is a static aarch64 build (the flake app passes nixpkgs'
// `pkgsStatic.hello` for aarch64-linux, fetched from the binary cache).
// fanout64's payload is the glibc `hello` for its own guests; both are one
// store path with nothing else to copy (fanout64's closure dependencies are
// already in its guests' immutable store; the static one has none).
//
// Real disk, not a side channel: unkernel's own block-device API
// (js/core/block.ts's BlockDevice, js/node/disk.ts's FileDisk) is public,
// just like NetStack, and createKernel({ disks }) takes a FileDisk
// directly. One real wrinkle snapshots make hard, not unkernel's doing: a
// restore's disks must each report *exactly* the write generation and
// `stamp` (size + mtime, to the nanosecond) the snapshot recorded —
// reasonably so, since a disk that moved on since would make the restored
// kernel's own cached state wrong. Node's fs.utimesSync only carries
// millisecond precision; `touch -r` copies a file's mtime at full native
// precision, and that is enough.
//
// Where the disk images live matters as much as how they are copied.
// golden.img is a sparse file with a few MB of data in it. On a btrfs host
// fs.copyFileSync clones it in ~0.25 ms; on a rotational ext4/XFS volume
// the same call writes every hole out as zeros, ~1 s per guest (measured
// on hp02: 52-66 s of readiness at 64 guests, all of it cloning). So the
// images go on /dev/shm when it has room — fanout64 puts its per-guest
// qcow2 overlays there for the same reason (bench.py create_vm_scratch) —
// and are cloned with `cp --sparse=always`, which writes only the data.
// As in fanout64, "durable" therefore means durable at the guest's block
// layer: a sync reaches the host file backing the guest's disk, and that
// file is in host RAM.
//
// Many host cores, not one: the fleet runs across Node worker_threads
// (shards.mjs; see its header for why not unkernel's own `worker: true`).
//
// Flow, per run:
//   1. Capture once, on the main thread: one guest with a disk attached
//      (`golden.img`), formatted ext4 and mounted at /nix, with Nix
//      (Alpine community's package), sshd, the fixture key pair, and
//      host-key checking off for peers. Snapshot. Every guest comes back
//      from it with its store mounted and sshd running — as fanout64's
//      guests come back from their snapshot.
//   2. Restore N guests across the workers, each with its own clone of
//      golden.img (the bytes, the write-generation sidecar, and the mtime
//      via one `touch -r` for all clones).
//   3. Deploy: the host `nix copy`s the store path into guest 0 over
//      ssh-ng, through guest 0's hostfwd.mjs SSH forward (fanout64's
//      deployment also starts with a host-to-seed `nix copy`). Then relay
//      log2-fanout (round r: every node that has it copies to node
//      i + 2^r) over the guest-to-guest bridge, one `nix copy` per hop.
//   4. Verify on every node, in one exec: the binary's exact output, the
//      path valid in that node's store with the same NAR hash the host
//      has, and /nix really ext4 on /dev/wdb, not tmpfs.

import { createKernel, fetchDistro, encodeSnapshot } from "unkernel";
import { FileDisk } from "unkernel/node";
import { guestPeerAddress } from "./hostfwd.mjs";
import { newNetStack, startShards } from "./shards.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function parseArgs(argv) {
  const args = {
    count: 8,
    memMiB: 512,
    diskMiB: 512,
    distro: "alpine",
    basePort: 23300,
    sshKey: path.join(import.meta.dirname, "keys", "id_fanout"),
    storePath: null,
    binary: "bin/hello",
    expectStdout: null,
    workers: os.availableParallelism(),
  };
  for (let i = 0; i < argv.length; i++) {
    const next = () => argv[++i];
    switch (argv[i]) {
      case "--count": args.count = Number(next()); break;
      case "--mem-mib": args.memMiB = Number(next()); break;
      case "--disk-mib": args.diskMiB = Number(next()); break;
      case "--distro": args.distro = next(); break;
      case "--base-port": args.basePort = Number(next()); break;
      case "--ssh-key": args.sshKey = next(); break;
      case "--store-path": args.storePath = next(); break;
      case "--binary": args.binary = next(); break;
      case "--expect-stdout": args.expectStdout = next().replace(/\\n/g, "\n"); break;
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
  if (!args.storePath || args.expectStdout === null) {
    console.error("--store-path and --expect-stdout are required (the flake app supplies both)");
    process.exit(2);
  }
  return args;
}

function nowMs() {
  return performance.now();
}

async function captureWithStore({ distro, memMiB, diskMiB, scratchDir, sshKey }) {
  const goldenPath = path.join(scratchDir, "golden.img");
  const fd = fs.openSync(goldenPath, "w");
  fs.ftruncateSync(fd, diskMiB * 1024 * 1024);
  fs.closeSync(fd);

  const cap = await createKernel({ distro, memoryMiB: memMiB, net: newNetStack(), disks: [new FileDisk(goldenPath)] });
  const key = await cap.exec(
    "sh",
    ["-c", "mkdir -p /root/.ssh && chmod 700 /root/.ssh && cat > /root/.ssh/id_ed25519 && chmod 600 /root/.ssh/id_ed25519"],
    { user: "root", input: fs.readFileSync(sshKey) },
  );
  if (key.exitCode !== 0) throw new Error(`capture: installing the fixture key failed (exit ${key.exitCode}): ${key.stderr}`);
  const pubkey = fs.readFileSync(`${sshKey}.pub`, "utf8").trim();
  const script = [
    "apk add --no-cache e2fsprogs >/tmp/apk-e2fs.log 2>&1",
    "mkfs.ext4 -F -q /dev/wdb >/tmp/mkfs.log 2>&1",
    "mkdir -p /nix",
    "mount /dev/wdb /nix",
    "echo https://dl-cdn.alpinelinux.org/alpine/v$(cut -d. -f1,2 /etc/alpine-release)/community >> /etc/apk/repositories",
    "apk add --no-cache nix openssh-server openssh-client >/tmp/apk-nix.log 2>&1",
    "mkdir -p /etc/nix",
    "printf 'build-users-group =\\nexperimental-features = nix-command\\nsandbox = false\\n' > /etc/nix/nix.conf",
    "nix-store --init",
    "ssh-keygen -A >/dev/null",
    "sed -i 's/#PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config",
    "sed -i 's/#PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config",
    `printf '%s\\n' '${pubkey}' > /root/.ssh/authorized_keys`,
    "chmod 600 /root/.ssh/authorized_keys",
    "printf 'Host *\\n  StrictHostKeyChecking no\\n  UserKnownHostsFile /dev/null\\n  LogLevel ERROR\\n' > /root/.ssh/config",
    "/usr/sbin/sshd",
  ].join(" && ");
  const setup = await cap.exec("sh", ["-c", script], { user: "root" });
  if (setup.exitCode !== 0) {
    const logs = await cap.exec("sh", ["-c", "tail -5 /tmp/apk-e2fs.log /tmp/mkfs.log /tmp/apk-nix.log 2>/dev/null"], { user: "root" });
    throw new Error(`capture store/sshd setup failed (exit ${setup.exitCode}): ${setup.stderr}${logs.stdout}`);
  }
  let snapBytes;
  await cap.snapshot({ commit: (snap) => { snapBytes = encodeSnapshot(snap); } });
  return { snapBytes, goldenPath, kernelModule: cap.module };
}

/** N fresh clones of the formatted golden disk: hole-preserving copies of the bytes, the write-generation sidecar, and the mtime to the nanosecond (touch -r, not fs.utimesSync — see the file header) — one subprocess for all of them. */
function cloneDisks(goldenPath, scratchDir, count) {
  const paths = Array.from({ length: count }, (_, i) => path.join(scratchDir, `guest${i}.img`));
  for (const p of paths) fs.copyFileSync(`${goldenPath}.kwsnap`, `${p}.kwsnap`);
  execFileSync("sh", [
    "-c",
    'g="$1"; shift; for d in "$@"; do cp --sparse=always --reflink=auto "$g" "$d" & done; wait; touch -r "$g" "$@"',
    "sh",
    goldenPath,
    ...paths,
  ]);
  return paths;
}

/** /dev/shm if it can hold every guest's disk image with headroom (each grows by what its guest writes, a few MB here), else the OS temp dir. */
function scratchRoot(count) {
  const needBytes = (count + 1) * 64 * 1024 * 1024;
  try {
    const s = fs.statfsSync("/dev/shm");
    if (s.bavail * s.bsize >= needBytes) return "/dev/shm";
  } catch {}
  return os.tmpdir();
}

/** Host to seed: the host's own `nix copy` over ssh-ng into guest 0, through its hostfwd.mjs SSH forward. */
async function deliverToSeed({ storePath, hostPort, sshKey }) {
  const sshOpts = `-p ${hostPort} -i ${path.resolve(sshKey)} -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR`;
  try {
    await execFileAsync("nix", ["copy", "--no-check-sigs", "--to", "ssh-ng://root@127.0.0.1", storePath], {
      env: { ...process.env, NIX_SSHOPTS: sshOpts },
    });
  } catch (err) {
    throw new Error(`host -> guest 0 nix copy failed: ${err.stderr || err.message}`);
  }
}

/** One hop, fanout64's own relay command, run on the source guest. */
async function relayHop(guestA, guestB, storePath) {
  const peerAddr = guestPeerAddress(guestB.index);
  const r = await guestA.exec("sh", ["-c", `nix copy --no-check-sigs --to ssh-ng://root@${peerAddr} ${storePath}`], { user: "root" });
  if (r.exitCode !== 0) {
    throw new Error(`guest ${guestA.index} -> guest ${guestB.index} nix copy failed (exit ${r.exitCode}): ${r.stderr}`);
  }
}

/** log2-fanout, the same shape as fanout64's own cascade: round r, every node that already has the path copies it to node i + 2^r. */
async function cascadeRelay(guests, storePath) {
  const have = new Set([0]);
  const roundSizes = [];
  let r = 0;
  while (have.size < guests.length) {
    const hops = [];
    for (const i of [...have]) {
      const j = i + (1 << r);
      if (j < guests.length && !have.has(j)) {
        hops.push(relayHop(guests[i], guests[j], storePath));
        have.add(j);
      }
    }
    await Promise.all(hops);
    roundSizes.push(hops.length);
    r++;
  }
  return { rounds: r, roundSizes };
}

async function verifyNode(guest, { storePath, binary, expectStdout, narHash }) {
  const script = [
    `${storePath}/${binary} > /tmp/payload.out; echo "rc=$?"`,
    "echo \"out=$(base64 < /tmp/payload.out | tr -d '\\n')\"",
    `echo "valid=$(nix-store --verify-path ${storePath} >/dev/null 2>&1 && echo yes || echo no)"`,
    `echo "hash=$(nix-store -q --hash ${storePath} 2>/dev/null)"`,
    "echo \"mount=$(grep ' /nix ' /proc/mounts)\"",
  ].join("; ");
  const r = await guest.exec("sh", ["-c", script], { user: "root" });
  const got = Object.fromEntries(r.stdout.split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const out = Buffer.from(got.out ?? "", "base64").toString("utf8");
  if (got.rc !== "0" || out !== expectStdout) {
    return { index: guest.index, ok: false, reason: `${binary} gave exit ${got.rc}, stdout ${JSON.stringify(out)}` };
  }
  if (got.valid !== "yes" || got.hash !== narHash) {
    return { index: guest.index, ok: false, reason: `store path not valid with the host's NAR hash: valid=${got.valid}, hash ${got.hash} (want ${narHash})` };
  }
  const [dev, mnt, fstype] = (got.mount ?? "").split(" ");
  if (dev !== "/dev/wdb" || mnt !== "/nix" || fstype !== "ext4") {
    return { index: guest.index, ok: false, reason: `/nix is not ext4-on-/dev/wdb: ${JSON.stringify(got.mount)}` };
  }
  return { index: guest.index, ok: true };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // git checks out files at 644 and OpenSSH refuses a group/other-readable identity file outright.
  fs.chmodSync(args.sshKey, 0o600);
  const nWorkers = Math.min(args.workers, args.count);
  const scratchDir = fs.mkdtempSync(path.join(scratchRoot(args.count), "fanout-wasm-closure-"));
  const narHash = execFileSync("nix-store", ["-q", "--hash", args.storePath], { encoding: "utf8" }).trim();
  const narSize = Number(execFileSync("nix", ["path-info", "--json", args.storePath], { encoding: "utf8" }).match(/"narSize":\s*(\d+)/)[1]);
  const report = {
    count: args.count,
    workers: nWorkers,
    mem_mib: args.memMiB,
    disk_mib: args.diskMiB,
    distro: args.distro,
    store_path: args.storePath,
    nar_bytes: narSize,
    disk_dir: path.dirname(scratchDir),
    host_load_1m: os.loadavg()[0],
  };
  try {
    const t0 = nowMs();
    const distro = await fetchDistro(args.distro);
    report.fetch_distro_s = (nowMs() - t0) / 1000;

    const capT0 = nowMs();
    const { snapBytes, goldenPath, kernelModule } = await captureWithStore({
      distro,
      memMiB: args.memMiB,
      diskMiB: args.diskMiB,
      scratchDir,
      sshKey: args.sshKey,
    });
    report.capture_s = (nowMs() - capT0) / 1000;

    const upT0 = nowMs();
    const diskPaths = cloneDisks(goldenPath, scratchDir, args.count);
    report.disk_clone_s = (nowMs() - upT0) / 1000;
    const { guests, bootMs } = await startShards({
      nWorkers,
      count: args.count,
      distroName: args.distro,
      kernelModule,
      snapBytes,
      guestSpec: (index) => ({ diskPath: diskPaths[index], ...(index === 0 ? { hostPort: args.basePort } : {}) }),
    });
    report.readiness_s = (nowMs() - upT0) / 1000;
    report.per_guest_boot_ms = bootMs;

    const deployT0 = nowMs();
    await deliverToSeed({ storePath: args.storePath, hostPort: args.basePort, sshKey: args.sshKey });
    report.host_to_seed_s = (nowMs() - deployT0) / 1000;
    const cascade = await cascadeRelay(guests, args.storePath);
    report.relay_s = (nowMs() - deployT0) / 1000;
    const results = await Promise.all(guests.map((g) => verifyNode(g, { storePath: args.storePath, binary: args.binary, expectStdout: args.expectStdout, narHash })));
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

main();
