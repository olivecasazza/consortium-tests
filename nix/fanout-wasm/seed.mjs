// seed.mjs — everything a fanout-wasm guest runs beyond unkernel's base
// image, from Nix rather than from the network, so a run needs no network at
// all and can be a flake `check`.
//
//   distro  unkernel's Alpine image, as a file: the flake fetches it once as
//           a fixed-output derivation (pinned to the sha256 in unkernel's
//           own distros.json) and passes its path. A bare name ("alpine")
//           still works and goes through unkernel's fetchDistro, which
//           downloads it on first use.
//   seed    a Nix-built directory of static aarch64 tools — OpenSSH always,
//           Nix for guests with a store; bin/ and libexec/, stripped, with
//           their store references nuked so the closure is that one path
//           (flake.nix's mkWasmSeed) — and its closureInfo (store-paths,
//           registration). The closure is streamed into the capture guest
//           as one tar over exec stdin, extracted at its real /nix/store
//           path, and bin/ and libexec/ linked into /usr; a guest with a
//           store also registers it in its Nix database, so the path is
//           valid, not just present.
//
// Static binaries need nothing from the base image but a kernel, so the same
// seed works on any of unkernel's distros.

import { fetchDistro } from "unkernel";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/** A distro image path as-is, or a distro name resolved (and downloaded on first use) by unkernel. */
export async function resolveDistro(spec) {
  return spec.includes("/") ? path.resolve(spec) : await fetchDistro(spec);
}

/** Reads a seed: its bin/ directory, its closure's store paths and registration, and their total size. */
export function readSeed(seed, seedClosure) {
  if (!seed || !seedClosure) throw new Error("--seed and --seed-closure are required (the flake apps supply both)");
  const paths = fs.readFileSync(path.join(seedClosure, "store-paths"), "utf8").trim().split("\n");
  return {
    bin: path.join(seed, "bin"),
    paths,
    registration: fs.readFileSync(path.join(seedClosure, "registration")),
    bytes: Number(execFileSync("du", ["-scb", ...paths], { encoding: "utf8" }).trim().split("\n").pop().split("\t")[0]),
  };
}

async function run(cap, what, script, input) {
  const r = await cap.exec("sh", ["-c", script], { user: "root", ...(input ? { input } : {}) });
  if (r.exitCode !== 0) throw new Error(`capture: ${what} failed (exit ${r.exitCode}): ${r.stdout}${r.stderr}`);
  return r;
}

/** Extracts the seed's closure into the capture guest and puts its tools in /usr/bin and /usr/libexec; with `register`, also makes the guest's Nix (from the seed) treat them as valid store paths. */
export async function installSeed(cap, seed, { register = false } = {}) {
  const tar = execFileSync("tar", ["-c", "-C", "/", ...seed.paths.map((p) => p.slice(1))], { maxBuffer: 1 << 30 });
  const link = (dir) => `mkdir -p /usr/${dir} && for f in ${path.dirname(seed.bin)}/${dir}/*; do ln -sf "$f" /usr/${dir}/; done`;
  await run(cap, "extracting the seed closure", `mkdir -p /nix/store && tar -x -C / && ${link("bin")} && ${link("libexec")}`, tar);
  if (register) await run(cap, "registering the seed closure", "mkdir -p /etc/nix && nix-store --load-db", seed.registration);
}

/**
 * Configures and starts the seed's sshd: root by key only (the fixture
 * key), one ed25519 host key, privilege separation in /var/empty, its
 * helpers where the seed's libexec is linked (the paths compiled into the
 * binary were nuked), and a PATH for remote commands that reaches the
 * seed's tools (`nix-daemon --stdio` for ssh-ng). With `clientKey`, also
 * installs the fixture private key and turns off host-key checking, so this
 * guest can ssh to its peers.
 */
export async function startSshd(cap, { pubkey, clientKey }) {
  const sshdConfig = [
    "Port 22",
    "HostKey /etc/ssh/ssh_host_ed25519_key",
    "PermitRootLogin prohibit-password",
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "AuthorizedKeysFile .ssh/authorized_keys",
    "PidFile /run/sshd.pid",
    "SshdSessionPath /usr/libexec/sshd-session",
    "SshdAuthPath /usr/libexec/sshd-auth",
    "SetEnv PATH=/usr/bin:/bin:/usr/sbin:/sbin",
  ].join("\\n");
  await run(cap, "configuring sshd", [
    "mkdir -p /etc/ssh /var/empty /run /root/.ssh",
    "chmod 700 /root/.ssh",
    "grep -q '^sshd:' /etc/passwd || adduser -D -H -h /var/empty -s /sbin/nologin sshd",
    `printf '${sshdConfig}\\n' > /etc/ssh/sshd_config`,
    "ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key",
    `printf '%s\\n' '${pubkey}' > /root/.ssh/authorized_keys`,
    "chmod 600 /root/.ssh/authorized_keys",
  ].join(" && "));
  if (clientKey) {
    await run(cap, "installing the fixture client key", "cat > /root/.ssh/id_ed25519 && chmod 600 /root/.ssh/id_ed25519", clientKey);
    await run(cap, "configuring the ssh client", "printf 'Host *\\n  StrictHostKeyChecking no\\n  UserKnownHostsFile /dev/null\\n  LogLevel ERROR\\n' > /root/.ssh/config");
  }
  // sshd re-execs itself and refuses a relative argv[0]; /usr/bin/sshd is the seed's, by link.
  await run(cap, "starting sshd", "/usr/bin/sshd");
}
