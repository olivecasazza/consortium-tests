#!/usr/bin/env node
// fanout-wasm — a second, software-only fanout fleet: N aarch64 Linux guests
// booted by unkernel (https://github.com/pithings/unkernel), a real Linux
// kernel compiled to WebAssembly with a real MMU, run as in-process wasm
// instances with no QEMU process, no KVM/HVF, and no VM-capable host at all.
//
// Unlike nix/fanout-vms (QEMU microVMs, which this fleet does not replace:
// see doc/fanout-wasm.md for what each is for), every guest here is a wasm
// linear memory inside this one Node process.
//
// Real inbound networking, not a side channel: unkernel's own backends
// (directBackend()/wispBackend()) are outbound-only NAT — nothing external
// can dial into a guest over its real network stack, only over vsock
// (vm.connect()/vm.fetch()). hostfwd.mjs fixes that on unkernel's own
// public surface (its exported NetStack class), with no fork and no
// rebuild: each guest gets its own NetStack instance we construct
// ourselves, and hostfwd.mjs forwards a real host TCP port into it as a
// normal inbound connection — the guest's sshd sees an ordinary peer on
// its NIC, not a tunnel. See hostfwd.mjs's header for exactly how and
// doc/fanout-wasm.md for the design writeup.
//
// Guests run across Node worker_threads (shards.mjs), not all on the main
// thread and not with unkernel's own `worker: true`, which cannot carry
// the NetStack hostfwd.mjs needs; see shards.mjs's header.
//
// Flow:
//   1. Boot one guest ("capture"), install and start sshd, bake in the
//      fixture public key, then snapshot it (memory only; disks are not
//      used, so nothing here touches /nix or a Nix store).
//   2. Restore the snapshot N times across the workers, each guest with its
//      own NetStack and hostfwd rule (host port basePort+i -> guest port 22).
//   3. Verify every guest the same way nix/fanout-vms does: a durable
//      per-node write/sync/read-back (payload_verified), distinct nonces
//      across nodes (state_isolation_verified — VM i's write must be
//      invisible to VM j even though every guest restored the same
//      captured memory image), and distinct `/dev/urandom` draws
//      (entropy_isolation_verified — virtio-rng-equivalent draws from the
//      host per guest, so restored guests must not share a captured stream).
//   4. `--up` keeps the fleet resident, with a host-side ssh_config (Host
//      wasm1..wasmN) and inventory.toml written to --out-dir, so an external
//      tool — `claw -w 'wasm[1-N]' --options="-F out/ssh_config" ...` — can
//      fan out into it exactly as it would into any other inventory, over
//      a real `ssh` TCP connection all the way to the guest's sshd.
//
// Needs network at run time: capture `apk add`s inside the guest, and the
// SDK downloads Alpine's distro image on first use (see doc/fanout-wasm.md
// for why this is an `app`, not a `check`).

import { createKernel, fetchDistro, encodeSnapshot } from "unkernel";
import { guestPeerAddress } from "./hostfwd.mjs";
import { newNetStack, startShards } from "./shards.mjs";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

function parseArgs(argv) {
  const args = {
    count: 8,
    memMiB: 160,
    distro: "alpine",
    basePort: 23100,
    sshKey: path.join(import.meta.dirname, "keys", "id_fanout"),
    up: false,
    outDir: null,
    startupDeadlineS: 30,
    workers: os.availableParallelism(),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case "--count": args.count = Number(next()); break;
      case "--mem-mib": args.memMiB = Number(next()); break;
      case "--distro": args.distro = next(); break;
      case "--base-port": args.basePort = Number(next()); break;
      case "--ssh-key": args.sshKey = next(); break;
      case "--up": args.up = true; break;
      case "--out-dir": args.outDir = next(); break;
      case "--startup-deadline": args.startupDeadlineS = Number(next()); break;
      case "--workers": args.workers = Number(next()); break;
      default:
        console.error(`unknown argument: ${a}`);
        process.exit(2);
    }
  }
  if (!(args.count >= 2 && args.count <= 512)) {
    console.error("--count must be between 2 and 512");
    process.exit(2);
  }
  if (args.up && !args.outDir) {
    console.error("--up requires --out-dir");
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

async function captureSshGuest({ distro, memMiB, pubkey }) {
  const cap = await createKernel({ distro, memoryMiB: memMiB, net: newNetStack() });
  const script = [
    "apk add --no-cache openssh-server >/tmp/apk.log 2>&1",
    "ssh-keygen -A >/tmp/keygen.log 2>&1",
    "sed -i 's/#PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config",
    "sed -i 's/#PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config",
    "mkdir -p /root/.ssh && chmod 700 /root/.ssh",
    `printf '%s\\n' '${pubkey}' > /root/.ssh/authorized_keys`,
    "chmod 600 /root/.ssh/authorized_keys",
    "/usr/sbin/sshd",
  ].join(" && ");
  const setup = await cap.exec("sh", ["-c", script], { user: "root" });
  if (setup.exitCode !== 0) {
    throw new Error(`capture guest setup failed (exit ${setup.exitCode}): ${setup.stdout}${setup.stderr}`);
  }
  let snapBytes;
  await cap.snapshot({ commit: (snap) => { snapBytes = encodeSnapshot(snap); } });
  // The capture's compiled kernel, handed to every worker as-is.
  return { snapBytes, kernelModule: cap.module };
}

// Guest-to-guest, over the same real network stack, not a second channel:
// vm A sends a nonce over a plain TCP connection to vm B's
// guestPeerAddress() (10.0.3.<B+1>), not B's own 10.0.2.15 (every guest's
// own subnet has that exact address — dialing it reaches yourself, not
// another guest). The direct bridge, not a detour through the gateway
// (10.0.2.2) and the host's loopback into B's hostfwd listener: that
// detour works too since forwardToGuest allows half-open sockets, but it
// costs two real host sockets per connection for nothing. Plain `nc`, not
// ssh: both guests are clones of the same captured image with the same
// host key and no client-side identity for each other's sshd, and this
// check only needs to prove real bytes crossed, not reproduce ssh.
const GUEST_TO_GUEST_PORT = 9009;
async function verifyGuestToGuest(guestA, guestB) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const listen = await guestB.exec(
    "sh",
    ["-c", `rm -f /tmp/g2g-received; (nc -l -p ${GUEST_TO_GUEST_PORT} > /tmp/g2g-received 2>/tmp/g2g.log &); sleep 0.2`],
    { user: "root" },
  );
  if (listen.exitCode !== 0) {
    return { ok: false, reason: `starting listener on guest ${guestB.index} failed (exit ${listen.exitCode}): ${listen.stdout}${listen.stderr}` };
  }
  const peerAddr = guestPeerAddress(guestB.index);
  const send = await guestA.exec(
    "sh",
    ["-c", `printf '%s' '${nonce}' | nc -w3 ${peerAddr} ${GUEST_TO_GUEST_PORT}`],
    { user: "root" },
  );
  if (send.exitCode !== 0) {
    return { ok: false, reason: `guest ${guestA.index} -> ${peerAddr} (guest ${guestB.index}) failed (exit ${send.exitCode}): ${send.stdout}${send.stderr}` };
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  const read = await guestB.exec("sh", ["-c", "cat /tmp/g2g-received"], { user: "root" });
  if (read.stdout !== nonce) {
    return { ok: false, reason: `guest ${guestA.index} -> guest ${guestB.index}: wrote ${nonce}, guest ${guestB.index} received ${JSON.stringify(read.stdout)}` };
  }
  return { ok: true };
}

// The three checks nix/fanout-vms makes on every node, over exec rather
// than ssh (the host-fwd listener exists for external tools; the harness's
// own verification does not need the extra TCP hop).
async function verifyGuest(guest) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const script = [
    `printf '%s' '${nonce}' > /tmp/fanout-probe`,
    "sync /tmp/fanout-probe",
    "cat /tmp/fanout-probe",
    "echo ---",
    "cat /proc/sys/kernel/random/uuid",
  ].join(" && ");
  const r = await guest.exec("sh", ["-c", script], { user: "root" });
  if (r.exitCode !== 0) {
    return { index: guest.index, ok: false, reason: `exec failed (exit ${r.exitCode}): ${r.stderr}` };
  }
  const [echoed, uuid] = r.stdout.split("---\n");
  if (echoed !== nonce) {
    return { index: guest.index, ok: false, reason: `write/read-back mismatch: wrote ${nonce}, read ${echoed}` };
  }
  return { index: guest.index, ok: true, nonce, uuid: uuid.trim() };
}

function writeInventory(outDir, guests, sshKeyPath) {
  fs.mkdirSync(outDir, { recursive: true });
  const sshConfigLines = [];
  for (const g of guests) {
    sshConfigLines.push(
      `Host wasm${g.index + 1}`,
      `  HostName 127.0.0.1`,
      `  Port ${g.hostPort}`,
      `  User root`,
      `  IdentityFile ${path.resolve(sshKeyPath)}`,
      `  IdentitiesOnly yes`,
      `  StrictHostKeyChecking no`,
      `  UserKnownHostsFile /dev/null`,
      `  BatchMode yes`,
      `  LogLevel ERROR`,
      "",
    );
  }
  fs.writeFileSync(path.join(outDir, "ssh_config"), sshConfigLines.join("\n"));

  const inventoryLines = [
    `seed = "wasm1"`,
    "nodes = [",
    ...guests.slice(1).map((g) => `  "wasm${g.index + 1}",`),
    "]",
  ];
  fs.writeFileSync(path.join(outDir, "inventory.toml"), inventoryLines.join("\n") + "\n");

  fs.writeFileSync(
    path.join(outDir, "ports.json"),
    JSON.stringify(guests.map((g) => ({ node: `wasm${g.index + 1}`, port: g.hostPort })), null, 2),
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pubkey = fs.readFileSync(`${args.sshKey}.pub`, "utf8").trim();
  // git checks out regular files at 644 regardless of what is committed,
  // and OpenSSH refuses a group/other-readable identity file outright
  // ("Permission denied", not a warning) — so the private key needs this
  // every run, not just once after cloning.
  fs.chmodSync(args.sshKey, 0o600);

  const deadline = nowMs() + args.startupDeadlineS * 1000;
  const nWorkers = Math.min(args.workers, args.count);
  const report = { count: args.count, workers: nWorkers, mem_mib: args.memMiB, distro: args.distro, host_load_1m: os.loadavg()[0] };

  const t0 = nowMs();
  const distro = await fetchDistro(args.distro);
  report.fetch_distro_s = (nowMs() - t0) / 1000;

  const capT0 = nowMs();
  const { snapBytes, kernelModule } = await captureSshGuest({ distro, memMiB: args.memMiB, pubkey });
  report.capture_s = (nowMs() - capT0) / 1000;
  report.snapshot_kib = Math.round(snapBytes.length / 1024);

  const upT0 = nowMs();
  const { guests, bootMs } = await startShards({
    nWorkers,
    count: args.count,
    distroName: args.distro,
    kernelModule,
    snapBytes,
    guestSpec: (index) => ({ hostPort: args.basePort + index }),
  });
  for (const g of guests) g.hostPort = args.basePort + g.index;
  report.readiness_s = (nowMs() - upT0) / 1000;
  report.per_guest_boot_ms = bootMs;

  if (nowMs() > deadline) {
    report.status = "startup_deadline_exceeded";
    console.log(JSON.stringify(report, null, 2));
    process.exit(1);
  }

  const verifyT0 = nowMs();
  const results = await Promise.all(guests.map(verifyGuest));
  report.verify_s = (nowMs() - verifyT0) / 1000;

  const failures = results.filter((r) => !r.ok);
  const nonces = new Set(results.filter((r) => r.ok).map((r) => r.nonce));
  const uuids = new Set(results.filter((r) => r.ok).map((r) => r.uuid));

  report.payload_verified = results.length - failures.length;
  report.state_isolation_verified = nonces.size === results.filter((r) => r.ok).length ? results.length - failures.length : 0;
  report.entropy_isolation_verified = uuids.size === results.filter((r) => r.ok).length ? results.length - failures.length : 0;
  report.rss_mib = Math.round(process.memoryUsage().rss / 1048576);

  if (failures.length > 0) {
    report.status = "verification_failed";
    report.failures = failures;
  } else if (nonces.size !== results.length) {
    report.status = "state_isolation_failed";
  } else if (uuids.size !== results.length) {
    report.status = "entropy_isolation_failed";
  } else {
    report.status = "ready";
  }

  if (report.status === "ready" && guests.length >= 2) {
    const g2g = await verifyGuestToGuest(guests[0], guests[1]);
    report.guest_to_guest_verified = g2g.ok;
    if (!g2g.ok) {
      report.status = "guest_to_guest_failed";
      report.guest_to_guest_reason = g2g.reason;
    }
  }

  if (args.up && report.status === "ready") {
    writeInventory(args.outDir, guests, args.sshKey);
    report.ssh_config = path.join(args.outDir, "ssh_config");
    report.inventory = path.join(args.outDir, "inventory.toml");
    console.log(JSON.stringify(report, null, 2));
    const shutdown = () => process.exit(0);
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    await new Promise(() => {}); // stay resident for external fanout tools
  }

  console.log(JSON.stringify(report, null, 2));
  process.exit(report.status === "ready" ? 0 : 1);
}

main().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
