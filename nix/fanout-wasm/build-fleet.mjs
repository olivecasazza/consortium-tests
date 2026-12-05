#!/usr/bin/env node
// build-fleet.mjs — a resident fanout-wasm fleet that consortium can build
// on: N guests, each with its own Nix store (store-fleet.mjs), sshd, its
// hostname set to wasm<i+1>, and every other guest reachable by that name
// over the guest-to-guest bridge. Everything after bring-up is driven from
// outside, with consortium's own tools (claw, pinch, molt, cast,
// cascade-copy) and plain Nix — see doc/fanout-wasm.md, "Distributed Nix
// builds", and build-bench.sh.
//
// Writes into --out-dir:
//   ssh_config      Host wasm1..wasmN -> this process's SSH forwards
//   bin/ssh         `ssh -F ssh_config`, so anything that execs `ssh` from
//                   PATH — claw, cascade-copy, Nix's ssh-ng — reaches the
//                   guests by name with no per-tool flags
//   machines        a Nix machines file, every guest an aarch64-linux builder
//   inventory.toml  cascade-copy's inventory: this host as the seed (its
//                   copies run locally), every guest a node
//   fleet.json      a consortium fleet whose builders are the guests, for
//                   `cast health`
//   env             `source` it: PATH (bin/ssh first) and NIX_REMOTE, a
//                   chroot store in --out-dir, so nothing here touches the
//                   host's own /nix/store
// then prints `fleet up: ...` on stderr and stays resident until SIGINT or
// SIGTERM, when it tears the fleet down and removes the guests' disks.

import { readSeed, resolveDistro } from "./seed.mjs";
import { guestPeerAddress } from "./hostfwd.mjs";
import { startShards, writeSshConfig } from "./shards.mjs";
import { captureWithStore, cloneDisks, scratchRoot } from "./store-fleet.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseArgs(argv) {
  const args = {
    count: 8,
    outDir: null,
    memMiB: 512,
    diskMiB: 512,
    distro: "alpine",
    basePort: 23500,
    sshKey: path.join(import.meta.dirname, "keys", "id_fanout"),
    workers: os.availableParallelism(),
    seed: null,
    seedClosure: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const next = () => argv[++i];
    switch (argv[i]) {
      case "--count": args.count = Number(next()); break;
      case "--out-dir": args.outDir = next(); break;
      case "--mem-mib": args.memMiB = Number(next()); break;
      case "--disk-mib": args.diskMiB = Number(next()); break;
      case "--distro": args.distro = next(); break;
      case "--base-port": args.basePort = Number(next()); break;
      case "--ssh-key": args.sshKey = next(); break;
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
  if (!args.outDir) {
    console.error("--out-dir is required");
    process.exit(2);
  }
  if (!Number.isInteger(args.workers) || args.workers < 1) {
    console.error("--workers must be a positive integer");
    process.exit(2);
  }
  return args;
}

const guestName = (i) => `wasm${i + 1}`;

/** Each guest: its own name as hostname, and every guest reachable by name — `ssh wasm3` inside wasm1 goes over the guest-to-guest bridge. */
async function nameGuests(guests) {
  const peers = guests.map((g) => `Host ${guestName(g.index)}\\n  HostName ${guestPeerAddress(g.index)}\\n`).join("");
  await Promise.all(guests.map(async (g) => {
    const r = await g.exec("sh", ["-c", `hostname ${guestName(g.index)} && printf '${peers}' >> /root/.ssh/config`], { user: "root" });
    if (r.exitCode !== 0) throw new Error(`naming ${guestName(g.index)} failed: ${r.stderr}`);
  }));
}

function writeFleetFiles(outDir, guests, { basePort, sshKey }) {
  const dir = path.resolve(outDir);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  const sshConfig = path.join(dir, "ssh_config");
  writeSshConfig(sshConfig, guests.map((g) => ({ index: g.index, hostPort: basePort + g.index })), sshKey);

  const realSsh = process.env.PATH.split(":").map((d) => path.join(d, "ssh")).find((p) => fs.existsSync(p));
  if (!realSsh) throw new Error("no ssh on PATH");
  fs.writeFileSync(path.join(dir, "bin", "ssh"), `#!/bin/sh\nexec ${realSsh} -F ${sshConfig} "$@"\n`, { mode: 0o755 });

  const names = guests.map((g) => guestName(g.index));
  fs.writeFileSync(path.join(dir, "machines"), names.map((n) => `ssh-ng://root@${n} aarch64-linux - 1 1 - - -`).join("\n") + "\n");
  fs.writeFileSync(path.join(dir, "inventory.toml"), `seed = "${os.userInfo().username}@${os.hostname()}"\nnodes = [\n${names.map((n) => `  "root@${n}",`).join("\n")}\n]\n`);
  fs.writeFileSync(path.join(dir, "fleet.json"), JSON.stringify({
    nodes: {},
    builders: Object.fromEntries(names.map((n) => [n, { host: n, user: "root", maxJobs: 1, speedFactor: 1, systems: ["aarch64-linux"], features: [], sshKey: null, protocol: "ssh-ng" }])),
    flakeUri: ".",
  }, null, 2));
  // NIX_CONFIG: the host's Nix here may have no nix.conf at all (a check's sandbox), and the chroot store substitutes from nowhere.
  fs.writeFileSync(path.join(dir, "env"), `export PATH=${path.join(dir, "bin")}:$PATH\nexport NIX_REMOTE=${path.join(dir, "store")}\nexport NIX_CONFIG='experimental-features = nix-command\nsubstituters ='\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // git checks out files at 644 and OpenSSH refuses a group/other-readable identity file outright.
  fs.chmodSync(args.sshKey, 0o600);
  const nWorkers = Math.min(args.workers, args.count);
  const seed = readSeed(args.seed, args.seedClosure);
  const scratchDir = fs.mkdtempSync(path.join(scratchRoot(args.count, seed.bytes), "fanout-wasm-build-"));
  const cleanup = () => fs.rmSync(scratchDir, { recursive: true, force: true });
  try {
    const t0 = performance.now();
    const distro = await resolveDistro(args.distro);
    const { snapBytes, goldenPath, kernelModule } = await captureWithStore({
      distro,
      memMiB: args.memMiB,
      diskMiB: args.diskMiB,
      scratchDir,
      sshKey: args.sshKey,
      seed,
    });
    const upT0 = performance.now();
    const diskPaths = cloneDisks(goldenPath, scratchDir, args.count);
    const { guests } = await startShards({
      nWorkers,
      count: args.count,
      distro,
      kernelModule,
      snapBytes,
      guestSpec: (index) => ({ diskPath: diskPaths[index], hostPort: args.basePort + index }),
    });
    await nameGuests(guests);
    writeFleetFiles(args.outDir, guests, args);
    const s = (ms) => (ms / 1000).toFixed(2);
    process.stderr.write(`fleet up: wasm[1-${args.count}] on ${nWorkers} workers (capture ${s(upT0 - t0)} s, restore ${s(performance.now() - upT0)} s); source ${path.resolve(args.outDir, "env")}\n`);
  } catch (err) {
    cleanup();
    console.error(err.stack || err.message || err);
    process.exit(1);
  }
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      cleanup();
      process.exit(0);
    });
  }
}

main();
