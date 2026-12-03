// store-fleet.mjs — a fanout-wasm fleet whose guests each have their own
// Nix store on a real ext4 disk. Used by closure-bench.mjs (relay one store
// path) and build-demo.mjs (build a derivation graph across the fleet).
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

import { createKernel, encodeSnapshot } from "unkernel";
import { FileDisk } from "unkernel/node";
import { guestPeerAddress } from "./hostfwd.mjs";
import { newNetStack } from "./shards.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Boots one guest with a fresh `diskMiB` disk (`golden.img` in
 * `scratchDir`), formats it ext4 and mounts it at /nix, installs Nix
 * (Alpine community's package), sshd, the fixture key pair, and host-key
 * checking off for peers, then snapshots it. Every guest restored from the
 * snapshot comes back with its store mounted and sshd running — as
 * fanout64's guests come back from their snapshot.
 */
export async function captureWithStore({ distro, memMiB, diskMiB, scratchDir, sshKey }) {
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
    "printf 'build-users-group =\\nexperimental-features = nix-command\\nsandbox = false\\nsubstituters =\\n' > /etc/nix/nix.conf",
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
export function cloneDisks(goldenPath, scratchDir, count) {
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
export function scratchRoot(count) {
  const needBytes = (count + 1) * 64 * 1024 * 1024;
  try {
    const s = fs.statfsSync("/dev/shm");
    if (s.bavail * s.bsize >= needBytes) return "/dev/shm";
  } catch {}
  return os.tmpdir();
}

/** Runs the host's own `nix` with `args`, its ssh-ng connections going through `sshOpts` (NIX_SSHOPTS) — e.g. `-p <hostfwd port> -i key`, or `-F ssh_config`. */
export async function hostNix(args, sshOpts) {
  try {
    return await execFileAsync("nix", args, { env: { ...process.env, NIX_SSHOPTS: sshOpts }, maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    throw new Error(`host nix ${args.join(" ")} failed: ${err.stderr || err.message}`);
  }
}

/** NIX_SSHOPTS for one guest's hostfwd.mjs SSH forward. */
export function forwardSshOpts(hostPort, sshKey) {
  return `-p ${hostPort} -i ${path.resolve(sshKey)} -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR`;
}

/** One hop, fanout64's own relay command (consortium-nix cascade_executor.rs), run on the source guest. */
export async function relayHop(guestA, guestB, storePath) {
  const peerAddr = guestPeerAddress(guestB.index);
  const r = await guestA.exec("sh", ["-c", `nix copy --no-check-sigs --to ssh-ng://root@${peerAddr} ${storePath}`], { user: "root" });
  if (r.exitCode !== 0) {
    throw new Error(`guest ${guestA.index} -> guest ${guestB.index} nix copy failed (exit ${r.exitCode}): ${r.stderr}`);
  }
}

/** log2-fanout, the same shape as fanout64's own cascade: round r, every node that already has the path copies it to node i + 2^r. */
export async function cascadeRelay(guests, storePath) {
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
