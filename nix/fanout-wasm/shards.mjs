// shards.mjs — runs a fanout-wasm fleet across Node worker_threads, so N
// guests use many host cores instead of one. Used by swarm.mjs and
// closure-bench.mjs.
//
// Why not unkernel's own `worker: true`: it only takes a serializable
// network *spec* (worker-host.ts, checkWorkerOptions) and builds its own,
// outbound-only NetStack inside the worker, so it cannot carry the
// NetStack hostfwd.mjs needs. An inline guest runs on the thread that
// created it; with every guest on the main thread, a 64-guest run
// saturated that one thread (7.3 s of CPU in ~9 s of wall time) while the
// other cores sat idle.
//
// So each worker here owns a slice of the guests (guest i on worker
// i % nWorkers), restored inline with their own NetStacks. A guest-to-guest
// connection between two guests on the same worker is hostfwd.mjs's
// in-process bridge; between workers it is the same bridgeToGuest(), opened
// on the worker that owns the target guest, with the dialing guest's side
// proxied over a MessagePort — still no real socket in the middle. The
// kernel is compiled once, by the caller's capture guest, and the compiled
// WebAssembly.Module is handed to every worker.

import { createKernel, fetchDistro, decodeSnapshot, NetStack } from "unkernel";
import { directBackend, FileDisk } from "unkernel/node";
import { forwardToGuest, withGuestPeers, guestPeerAddress, bridgeToGuest } from "./hostfwd.mjs";
import { Worker, MessageChannel, isMainThread, workerData, parentPort } from "node:worker_threads";
import fs from "node:fs";
import path from "node:path";

/** A guest's network: hostLoopback so the gateway (10.0.2.2) reaches the host's 127.0.0.1, and `peers` so another guest's guestPeerAddress() bridges straight into it. */
export function newNetStack(peers = new Map()) {
  return new NetStack({ backend: withGuestPeers(directBackend(), peers), hostLoopback: true });
}

/** Writes an OpenSSH client config to `file`: one `Host wasm<index+1>` per entry of `guests` (`{ index, hostPort }`), reaching that guest's hostfwd.mjs forward as root with the fixture key. */
export function writeSshConfig(file, guests, sshKeyPath) {
  const lines = [];
  for (const g of guests) {
    lines.push(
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
  fs.writeFileSync(file, lines.join("\n"));
}

/**
 * Starts `nWorkers` workers, each restoring its share of `count` guests
 * from `snapBytes` with the compiled `kernelModule`, wired to each other
 * with one MessageChannel per pair. `guestSpec(index)` gives each guest's
 * extras as plain data: `diskPath` (a FileDisk clone to attach) and/or
 * `hostPort` (a hostfwd.mjs forward from the host to the guest's port 22).
 * Resolves once every guest is up, with one handle per guest —
 * `{ index, exec(file, args, opts) }`, run on whichever worker owns it — and
 * each guest's restore time.
 */
export async function startShards({ nWorkers, count, distroName, kernelModule, snapBytes, guestSpec = () => ({}) }) {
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
    const guests = owners.flatMap((o, index) => (o === w ? [{ index, ...guestSpec(index) }] : []));
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { fanoutShard: true, myId: w, distroName, kernelModule, snapShared, guests, owners, peerPorts: ports[w] },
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
  return { guests, bootMs };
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
async function shardMain() {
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

  const bootMs = await Promise.all(guests.map(async ({ index, diskPath, hostPort }) => {
    const t0 = performance.now();
    const net = newNetStack(peers);
    const vm = await createKernel({
      kernel: kernelModule,
      distro,
      restore: decodeSnapshot(snapBytes),
      net,
      disks: diskPath ? [new FileDisk(diskPath)] : undefined,
    });
    if (hostPort !== undefined) forwardToGuest(net, { hostPort, guestPort: 22 });
    stacks.set(index, net);
    peers.set(guestPeerAddress(index), net);
    vms.set(index, vm);
    return [index, Math.round(performance.now() - t0)];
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

if (!isMainThread && workerData?.fanoutShard) shardMain();
