#!/usr/bin/env node
// build-demo.mjs — a distributed Nix build across the fanout-wasm fleet,
// run two ways on the same guests so the difference is visible:
//
//   hub      Nix's own distributed builds: the host's Nix, with every guest
//            listed in `builders` and `max-jobs = 0`, schedules the graph
//            itself through its build hook. Every input a builder needs
//            goes out from the host and every output comes back to it —
//            the `HubBaseline` of consortium's doc/scatter-gather-build.md.
//   scatter  That doc's P0 scatter–gather: the host ships each guest only
//            the derivations of the subtree it owns (its §6 step 1),
//            each guest builds its subtree with its own Nix, pulls the one
//            intermediate it lacks straight from the peer that built it
//            (`nix copy --from ssh-ng://<peer>`, guest to guest), and the
//            host gathers only the root's output.
//
// The graph is a merge sort (build-demo.nix): `--leaves` leaf derivations
// each generate and sort `--per-leaf` numbers, and a binary tree of merge
// derivations merges them. Scatter placement is subtree partitioning in its
// simplest form: leaf i on guest i mod N, each merge on the guest that built
// its left child — so every merge needs exactly one peer copy, the mirror
// image of closure-bench's log2 broadcast.
//
// Verified, per mode: the root's sorted list equals the one the host
// computes itself; the root's trace names every derivation exactly once
// (each built exactly once — the doc's §8 invariant); and for scatter,
// every derivation was built on the guest the plan put it on. Reported:
// makespan, which guests built what, and how many intermediate outputs
// landed on the host (the doc's "bytes over R's link").
//
// The host side never touches the host's own /nix/store: derivations are
// instantiated into, and results gathered into, a throwaway chroot store in
// the run's scratch directory, as an unprivileged user.

import { fetchDistro } from "unkernel";
import { guestPeerAddress } from "./hostfwd.mjs";
import { startShards, writeSshConfig } from "./shards.mjs";
import { captureWithStore, cloneDisks, scratchRoot, hostNix, forwardSshOpts } from "./store-fleet.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";

function parseArgs(argv) {
  const args = {
    count: 8,
    leaves: null,
    perLeaf: 2000,
    mode: "both",
    memMiB: 512,
    diskMiB: 512,
    distro: "alpine",
    basePort: 23500,
    sshKey: path.join(import.meta.dirname, "keys", "id_fanout"),
    workers: os.availableParallelism(),
  };
  for (let i = 0; i < argv.length; i++) {
    const next = () => argv[++i];
    switch (argv[i]) {
      case "--count": args.count = Number(next()); break;
      case "--leaves": args.leaves = Number(next()); break;
      case "--per-leaf": args.perLeaf = Number(next()); break;
      case "--mode": args.mode = next(); break;
      case "--mem-mib": args.memMiB = Number(next()); break;
      case "--disk-mib": args.diskMiB = Number(next()); break;
      case "--distro": args.distro = next(); break;
      case "--base-port": args.basePort = Number(next()); break;
      case "--ssh-key": args.sshKey = next(); break;
      case "--workers": args.workers = Number(next()); break;
      default:
        console.error(`unknown argument: ${argv[i]}`);
        process.exit(2);
    }
  }
  args.leaves ??= args.count;
  if (!Number.isInteger(args.count) || args.count < 2 || args.count > 512) {
    console.error("--count must be between 2 and 512");
    process.exit(2);
  }
  if (!Number.isInteger(args.leaves) || args.leaves < 2) {
    console.error("--leaves must be an integer >= 2");
    process.exit(2);
  }
  if (!Number.isInteger(args.perLeaf) || args.perLeaf < 1) {
    console.error("--per-leaf must be a positive integer");
    process.exit(2);
  }
  if (!["hub", "scatter", "both"].includes(args.mode)) {
    console.error("--mode must be hub, scatter or both");
    process.exit(2);
  }
  if (!Number.isInteger(args.workers) || args.workers < 1) {
    console.error("--workers must be a positive integer");
    process.exit(2);
  }
  return args;
}

const nowMs = () => performance.now();
const secs = (ms) => Math.round(ms) / 1000;

/** The merge-sort graph and its scatter placement: leaf i on guest i mod `count`; each merge on its left child's guest. */
function makePlan(leaves, count) {
  const nodes = [];
  let level = [];
  for (let i = 0; i < leaves; i++) {
    const n = { name: `leaf-${i}`, kind: "leaf", seed: i + 1, guest: i % count, level: 0 };
    nodes.push(n);
    level.push(n);
  }
  let k = 0;
  while (level.length > 1) {
    k++;
    const next = [];
    for (let m = 0; m < level.length; m += 2) {
      if (m + 1 === level.length) {
        next.push(level[m]);
        continue;
      }
      const [left, right] = [level[m], level[m + 1]];
      const n = { name: `merge-${k}-${m / 2}`, kind: "merge", left: left.name, right: right.name, guest: left.guest, level: k };
      nodes.push(n);
      next.push(n);
    }
    level = next;
  }
  return { nodes, byName: new Map(nodes.map((n) => [n.name, n])), root: level[0], levels: k + 1 };
}

/** The answer, computed on the host: every leaf's Park–Miller sequence (exact in doubles: x * 16807 < 2^53), all of them sorted. */
function expectedSorted(plan, perLeaf) {
  const all = [];
  for (const n of plan.nodes) {
    if (n.kind !== "leaf") continue;
    let x = n.seed;
    for (let i = 0; i < perLeaf; i++) {
      x = (x * 16807) % 2147483647;
      all.push(x);
    }
  }
  all.sort((a, b) => a - b);
  return all.join("\n") + "\n";
}

/** Writes the derivations for `plan` into `store` (a chroot store path) and returns name -> { drv, out }. */
function instantiate(plan, perLeaf, salt, store, scratchDir) {
  const planFile = path.join(scratchDir, `plan-${salt}.json`);
  fs.writeFileSync(planFile, JSON.stringify({
    perLeaf,
    nodes: plan.nodes.map(({ name, kind, seed, left, right }) => ({ name, kind, seed, left, right })),
  }));
  const json = execFileSync("nix-instantiate", [
    "--store", store,
    "--eval", "--strict", "--json", "--read-write-mode",
    path.join(import.meta.dirname, "build-demo.nix"),
    "--argstr", "planFile", planFile,
    "--argstr", "salt", salt,
  ], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(json);
}

const storeDir = (store, storePath) => path.join(store, storePath);

function treeBytes(p) {
  const st = fs.lstatSync(p);
  if (!st.isDirectory()) return st.size;
  return fs.readdirSync(p).reduce((sum, e) => sum + treeBytes(path.join(p, e)), 0);
}

/** Which of the graph's outputs ended up in the host's store, and how big they are: the doc's "bytes over R's link". */
function requesterOutputs(plan, drvs, store) {
  let count = 0;
  let bytes = 0;
  for (const n of plan.nodes) {
    const p = storeDir(store, drvs[n.name].out);
    if (fs.existsSync(p)) {
      count++;
      bytes += treeBytes(p);
    }
  }
  return { count, bytes };
}

/** Checks the gathered root: the sorted list, and a trace naming every derivation exactly once. Returns the placement it records. */
function verifyRoot(plan, drvs, store, expected) {
  const rootDir = storeDir(store, drvs[plan.root.name].out);
  const failures = [];
  const sorted = fs.readFileSync(path.join(rootDir, "sorted"), "utf8");
  if (sorted !== expected) failures.push(`root's sorted list differs from the host's (${sorted.length} vs ${expected.length} bytes)`);
  const placement = new Map();
  for (const line of fs.readFileSync(path.join(rootDir, "trace"), "utf8").trim().split("\n")) {
    const [name, node] = line.split(" ");
    if (placement.has(name)) failures.push(`${name} built twice (${placement.get(name)}, ${node})`);
    placement.set(name, node);
  }
  for (const n of plan.nodes) if (!placement.has(n.name)) failures.push(`${n.name} missing from the trace`);
  return { failures, placement, sortedSha: execFileSync("sha256sum", [path.join(rootDir, "sorted")], { encoding: "utf8" }).split(" ")[0] };
}

const guestName = (i) => `wasm${i + 1}`;

function countBy(placement) {
  const by = {};
  for (const node of placement.values()) by[node] = (by[node] ?? 0) + 1;
  return by;
}

/** Spawns `cmd`, calling `onLine(line, ms)` for each stderr line as it arrives. */
function spawnTimed(cmd, args, env, onLine) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    const tail = [];
    child.stdout.resume();
    child.stderr.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        onLine(line, nowMs());
        tail.push(line);
        if (tail.length > 40) tail.shift();
      }
    });
    child.on("close", (code) => resolve({ code, tail: tail.join("\n") }));
  });
}

/** A live progress line on stderr (stdout stays the JSON report): seconds since `t0`, then what happened. */
const progress = (t0, line) => process.stderr.write(`  [${((nowMs() - t0) / 1000).toFixed(1).padStart(6)} s] ${line}\n`);

/** hub: the host's Nix schedules everything through its build hook, every guest a `builders` entry. */
async function runHub({ plan, drvs, store, scratchDir, guests, sshConfig }) {
  const machines = path.join(scratchDir, "machines");
  fs.writeFileSync(machines, guests.map((g) => `ssh-ng://root@${guestName(g.index)} aarch64-linux - 1 1 - - -`).join("\n") + "\n");
  const byDrv = new Map(plan.nodes.map((n) => [drvs[n.name].drv, n.name]));
  const dispatches = [];
  const t0 = nowMs();
  const r = await spawnTimed("nix-store", [
    "--store", store,
    "--realise", drvs[plan.root.name].drv,
    "--option", "max-jobs", "0",
    "--option", "builders", `@${machines}`,
    "--option", "builders-use-substitutes", "false",
    "--option", "substituters", "",
  ], { ...process.env, NIX_SSHOPTS: `-F ${sshConfig}` }, (line, ms) => {
    const m = line.match(/building '([^']+\.drv)' on '([^']+)'/);
    if (!m) return;
    const d = { name: byDrv.get(m[1]), on: m[2].replace(/^ssh-ng:\/\/root@/, ""), at_s: secs(ms - t0) };
    dispatches.push(d);
    progress(t0, `host    -> ${d.on.padEnd(7)} ${d.name}`);
  });
  const makespanMs = nowMs() - t0;
  if (r.code !== 0) throw new Error(`hub: nix-store --realise exited ${r.code}:\n${r.tail}`);
  const gaps = dispatches.slice(1).map((d, i) => d.at_s - dispatches[i].at_s).sort((a, b) => a - b);
  return { makespan_s: secs(makespanMs), dispatches, dispatchGapMedian: gaps.length ? secs(gaps[Math.floor(gaps.length / 2)] * 1000) : null };
}

/**
 * scatter: ship each guest the derivations of the subtree it owns, straight
 * from the host and all at once (a subtree root's .drv closure is every
 * .drv below it, a few KB each); build each node where the plan puts it as
 * soon as its guest has its derivations and its children are built, pulling
 * the child it lacks from the peer that built it; gather only the root.
 */
async function runScatter({ plan, drvs, store, guests, basePort, sshKey }) {
  const events = new Map();
  const peerCopies = [];
  const t0 = nowMs();

  const top = new Map();
  for (const n of plan.nodes) top.set(n.guest, n);
  let shipMs = 0;
  const shipped = new Map([...top].map(([guest, n]) => [guest, (async () => {
    await hostNix(["copy", "--no-check-sigs", "--from", store, "--to", "ssh-ng://root@127.0.0.1", drvs[n.name].drv], forwardSshOpts(basePort + guest, sshKey));
    shipMs = Math.max(shipMs, nowMs() - t0);
  })()]));

  const done = new Map();
  const build = (n) => {
    if (!done.has(n.name)) done.set(n.name, (async () => {
      const g = guests[n.guest];
      const children = n.kind === "merge" ? [plan.byName.get(n.left), plan.byName.get(n.right)] : [];
      await Promise.all([shipped.get(n.guest), ...children.map(build)]);
      for (const c of children) {
        if (c.guest === n.guest) continue;
        const c0 = nowMs();
        const r = await g.exec("sh", ["-c", `nix copy --no-check-sigs --from ssh-ng://root@${guestPeerAddress(c.guest)} ${drvs[c.name].out}`], { user: "root" });
        if (r.exitCode !== 0) throw new Error(`${guestName(n.guest)} fetching ${c.name} from ${guestName(c.guest)} failed (exit ${r.exitCode}): ${r.stderr}`);
        peerCopies.push({ path: c.name, from: guestName(c.guest), to: guestName(n.guest), s: secs(nowMs() - c0) });
        progress(t0, `${guestName(n.guest).padEnd(7)} <- ${guestName(c.guest).padEnd(7)} ${c.name}`);
      }
      const b0 = nowMs();
      const r = await g.exec("sh", ["-c", `nix-store --realise ${drvs[n.name].drv} --option substituters '' --option builders '' >/dev/null`], { user: "root" });
      if (r.exitCode !== 0) throw new Error(`${guestName(n.guest)} building ${n.name} failed (exit ${r.exitCode}): ${r.stderr}`);
      events.set(n.name, { start_s: secs(b0 - t0), end_s: secs(nowMs() - t0) });
      progress(t0, `${guestName(n.guest).padEnd(7)} built      ${n.name}`);
    })());
    return done.get(n.name);
  };
  await build(plan.root);
  const builtMs = nowMs();

  await hostNix(["copy", "--no-check-sigs", "--from", "ssh-ng://root@127.0.0.1", "--to", store, drvs[plan.root.name].out], forwardSshOpts(basePort + plan.root.guest, sshKey));
  progress(t0, `host    <- ${guestName(plan.root.guest).padEnd(7)} ${plan.root.name} (gathered)`);
  const makespanMs = nowMs() - t0;
  return { makespan_s: secs(makespanMs), ship_s: secs(shipMs), gather_s: secs(makespanMs - (builtMs - t0)), events, peerCopies };
}

/** One line per level for the human on stderr: what ran where, and when. */
function levelSummary(plan, mode, timeOf) {
  const lines = [];
  for (let k = 0; k < plan.levels; k++) {
    const at = plan.nodes.filter((n) => n.level === k).map((n) => ({ n, t: timeOf(n.name) })).filter((x) => x.t);
    if (at.length === 0) continue;
    const from = Math.min(...at.map((x) => x.t[0]));
    const to = Math.max(...at.map((x) => x.t[1] ?? x.t[0]));
    lines.push(`  ${mode.padEnd(8)} level ${k} (${k === 0 ? "leaves" : "merges"}): ${String(at.length).padStart(3)} builds on ${String(new Set(at.map((x) => x.t[2])).size).padStart(3)} guests, ${from.toFixed(2)}–${to.toFixed(2)} s`);
  }
  return lines;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // git checks out files at 644 and OpenSSH refuses a group/other-readable identity file outright.
  fs.chmodSync(args.sshKey, 0o600);
  const nWorkers = Math.min(args.workers, args.count);
  const scratchDir = fs.mkdtempSync(path.join(scratchRoot(args.count), "fanout-wasm-build-"));
  const store = path.join(scratchDir, "host-store");
  const plan = makePlan(args.leaves, args.count);
  const expected = expectedSorted(plan, args.perLeaf);
  const report = {
    count: args.count,
    workers: nWorkers,
    leaves: args.leaves,
    per_leaf: args.perLeaf,
    derivations: plan.nodes.length,
    critical_path_builds: plan.levels,
    host_load_1m: os.loadavg()[0],
  };
  // Nix makes everything in a store read-only, the chroot store included.
  const cleanup = () => {
    execFileSync("chmod", ["-R", "u+w", scratchDir]);
    fs.rmSync(scratchDir, { recursive: true, force: true });
  };
  try {
    const distro = await fetchDistro(args.distro);
    const capT0 = nowMs();
    process.stderr.write(`capture: one guest, ext4 /nix, Nix, sshd -> snapshot\n`);
    const { snapBytes, goldenPath, kernelModule } = await captureWithStore({ distro, memMiB: args.memMiB, diskMiB: args.diskMiB, scratchDir, sshKey: args.sshKey });
    report.capture_s = secs(nowMs() - capT0);

    const upT0 = nowMs();
    const diskPaths = cloneDisks(goldenPath, scratchDir, args.count);
    const { guests } = await startShards({
      nWorkers,
      count: args.count,
      distroName: args.distro,
      kernelModule,
      snapBytes,
      guestSpec: (index) => ({ diskPath: diskPaths[index], hostPort: args.basePort + index }),
    });
    await Promise.all(guests.map(async (g) => {
      const r = await g.exec("sh", ["-c", `echo ${guestName(g.index)} > /etc/fanout-node`], { user: "root" });
      if (r.exitCode !== 0) throw new Error(`naming ${guestName(g.index)} failed: ${r.stderr}`);
    }));
    report.readiness_s = secs(nowMs() - upT0);
    process.stderr.write(`fleet: ${args.count} guests restored on ${nWorkers} workers in ${report.readiness_s} s; graph: ${args.leaves} leaves, ${plan.nodes.length} derivations, ${plan.levels} deep\n`);
    const sshConfig = path.join(scratchDir, "ssh_config");
    writeSshConfig(sshConfig, guests.map((g) => ({ index: g.index, hostPort: args.basePort + g.index })), args.sshKey);

    const failures = [];
    const human = [];
    const modes = args.mode === "both" ? ["hub", "scatter"] : [args.mode];
    for (const mode of modes) {
      const drvs = instantiate(plan, args.perLeaf, `${mode}-${process.pid}`, store, scratchDir);
      process.stderr.write(mode === "hub"
        ? `\nhub: the host's nix-store --realise, every guest in builders, max-jobs 0\n`
        : `\nscatter: subtree .drvs to every guest, peer-to-peer inputs, gather the root\n`);
      const out = { mode };
      let timeOf;
      if (mode === "hub") {
        const r = await runHub({ plan, drvs, store, scratchDir, guests, sshConfig });
        out.makespan_s = r.makespan_s;
        out.dispatched = r.dispatches.length;
        out.dispatch_gap_s_median = r.dispatchGapMedian;
        const at = new Map(r.dispatches.map((d) => [d.name, d]));
        timeOf = (name) => at.has(name) && [at.get(name).at_s, null, at.get(name).on];
      } else {
        const r = await runScatter({ plan, drvs, store, guests, basePort: args.basePort, sshKey: args.sshKey });
        Object.assign(out, { makespan_s: r.makespan_s, ship_s: r.ship_s, gather_s: r.gather_s, peer_copies: r.peerCopies.length });
        out.peer_copy_s_median = r.peerCopies.map((c) => c.s).sort((a, b) => a - b)[Math.floor(r.peerCopies.length / 2)] ?? null;
        timeOf = (name) => r.events.has(name) && [r.events.get(name).start_s, r.events.get(name).end_s, guestName(plan.byName.get(name).guest)];
      }
      const v = verifyRoot(plan, drvs, store, expected);
      if (mode === "scatter") {
        for (const n of plan.nodes) {
          const want = guestName(n.guest);
          if (v.placement.has(n.name) && v.placement.get(n.name) !== want) v.failures.push(`${n.name} built on ${v.placement.get(n.name)}, plan said ${want}`);
        }
      }
      const req = requesterOutputs(plan, drvs, store);
      Object.assign(out, {
        result_sha256: v.sortedSha,
        built_on: countBy(v.placement),
        guests_used: new Set(v.placement.values()).size,
        requester_outputs: req.count,
        requester_output_bytes: req.bytes,
        verified: v.failures.length === 0,
      });
      if (v.failures.length) failures.push(...v.failures.map((f) => `${mode}: ${f}`));
      report[mode] = out;
      human.push(`${mode}: ${out.makespan_s} s, ${out.guests_used} guests built ${plan.nodes.length} derivations, ${req.count} outputs (${req.bytes} B) landed on the host`);
      human.push(...levelSummary(plan, mode, timeOf));
    }
    if (report.hub && report.scatter && report.hub.result_sha256 !== report.scatter.result_sha256) failures.push("hub and scatter produced different results");

    report.status = failures.length ? "build_verification_failed" : "ok";
    if (failures.length) report.failures = failures;
    report.rss_mib = Math.round(process.memoryUsage().rss / 1048576);
    console.error(`\nsummary\n${human.join("\n")}`);
    console.log(JSON.stringify(report, null, 2));
    cleanup();
    process.exit(report.status === "ok" ? 0 : 1);
  } catch (err) {
    cleanup();
    console.error(err.stack || err.message || err);
    process.exit(1);
  }
}

main();
