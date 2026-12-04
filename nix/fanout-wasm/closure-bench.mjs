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
// Each guest's store is a real ext4 disk through unkernel's public
// BlockDevice/FileDisk API, set up by store-fleet.mjs (see its header for
// how disks survive snapshot/restore, and why they live on /dev/shm).
//
// Many host cores, not one: the fleet runs across Node worker_threads
// (shards.mjs; see its header for why not unkernel's own `worker: true`).
//
// Flow, per run:
//   1. Capture once, on the main thread: one guest with a disk attached
//      (`golden.img`, formatted ext4 on the host) mounted at /nix, with the
//      seed's static Nix and OpenSSH (seed.mjs; from the flake, no network),
//      sshd, the fixture key pair, and host-key checking off for peers.
//      Snapshot. Every guest comes back from it with its store mounted and
//      sshd running — as fanout64's guests come back from their snapshot.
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

import { readSeed, resolveDistro } from "./seed.mjs";
import { startShards } from "./shards.mjs";
import { captureWithStore, cloneDisks, scratchRoot, hostNix, forwardSshOpts, cascadeRelay } from "./store-fleet.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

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
    seed: null,
    seedClosure: null,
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
      case "--seed": args.seed = next(); break;
      case "--seed-closure": args.seedClosure = next(); break;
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

/** Host to seed: the host's own `nix copy` over ssh-ng into guest 0, through its hostfwd.mjs SSH forward. */
async function deliverToSeed({ storePath, hostPort, sshKey }) {
  await hostNix(["copy", "--no-check-sigs", "--to", "ssh-ng://root@127.0.0.1", storePath], forwardSshOpts(hostPort, sshKey));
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
  const seed = readSeed(args.seed, args.seedClosure);
  const scratchDir = fs.mkdtempSync(path.join(scratchRoot(args.count, seed.bytes), "fanout-wasm-closure-"));
  const narHash = execFileSync("nix-store", ["-q", "--hash", args.storePath], { encoding: "utf8" }).trim();
  const narSize = Number(execFileSync("nix-store", ["-q", "--size", args.storePath], { encoding: "utf8" }).trim());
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
    const distro = await resolveDistro(args.distro);
    report.fetch_distro_s = (nowMs() - t0) / 1000;

    const capT0 = nowMs();
    const { snapBytes, goldenPath, kernelModule } = await captureWithStore({
      distro,
      memMiB: args.memMiB,
      diskMiB: args.diskMiB,
      scratchDir,
      sshKey: args.sshKey,
      seed,
    });
    report.capture_s = (nowMs() - capT0) / 1000;

    const upT0 = nowMs();
    const diskPaths = cloneDisks(goldenPath, scratchDir, args.count);
    report.disk_clone_s = (nowMs() - upT0) / 1000;
    const { guests, bootMs } = await startShards({
      nWorkers,
      count: args.count,
      distro,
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
