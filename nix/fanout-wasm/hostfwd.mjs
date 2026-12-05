// SPDX-License-Identifier: MIT
// Real inbound TCP for unkernel guests — the QEMU-slirp "hostfwd" unkernel's
// own backends do not have.
//
// unkernel's NetStack (js/core/net.ts, re-exported as part of the public
// `unkernel` API) is a user-mode TCP/IP stack: the guest's kwnet device
// hands it raw Ethernet frames, and it terminates TCP itself, bridging
// established connections to a pluggable NetBackend. Its own header comment
// says plainly what's missing: "inbound connections and datagrams (except
// through a tunnel)" — NetBackend.connect() is GUEST-initiated only; nothing
// lets an external TCP client dial into the guest over the real network
// stack. That's what forced the vsock-bridge workaround this file replaces.
//
// The fix does not touch unkernel's source. NetStack already exposes
// everything needed to originate a connection from the host side of the
// wire, over its PUBLIC surface:
//   - `stack.tcp`      a plain Map<string, TcpConn-shaped>, keyed
//                       `${gport}/${ip}/${port}` (NetStack's own TcpConn
//                       looks itself up there; nothing requires the value
//                       to BE a TcpConn, only that it has the methods
//                       NetStack's dispatch calls: `.input(seg, payload)`
//                       and `.close()`)
//   - `stack.sendTcp(endpoint, flags, seq, payloadLen, opts, wnd)`
//                       builds and emits one frame to the guest for any
//                       object shaped like NetStack's internal TcpEndpoint
//                       (`ip`, `port`, `gport`, `rcvNxt`, `sndUna`, `sendq`)
//   - `stack.guest`/`stack.gw`/`stack.mask`, `ip4`/`ip4str`
//
// So a real inbound flow is: pick a synthetic peer address inside the
// guest's own subnet (PEER_IP below — the guest's ARP handler already
// answers for ANY address in 10.0.2.0/24 with the gateway's MAC, since the
// whole virtual subnet is one L2 peer from the guest's side, so no NetStack
// change is needed there either), register an `InboundTcpConn` in
// `stack.tcp` under the matching key, and actively open the connection by
// sending our own SYN — the reverse of what NetStack's own TcpConn does
// (passive open: wait for the guest's SYN, reply SYN-ACK). Once the guest's
// SYN-ACK arrives, NetStack's existing dispatch (`tcpInput`) finds our
// pre-registered entry and calls `.input()` on it exactly as it would a
// real TcpConn — we only need to implement that method, plus the
// established-state byte relay to/from the real accepted host socket.
//
// Known simplification: NetStack's `tcpInput` only parses a segment's TCP
// options (MSS, window scale) when it creates a brand-new, guest-initiated
// TcpConn; for every other dispatch (including ours) it hands `.input()` a
// `Segment` with no `mss`/`wscale` fields; the raw option bytes never reach
// us. We cannot read the guest's advertised MSS/window-scale this way, so
// this forwarder runs with the conservative defaults NetStack itself falls
// back to when a peer sends none (MSS 536, no window scaling) — correct,
// slightly less throughput-efficient than the 1460 MSS a direct connection
// gets. Fine for SSH/control-plane traffic; revisit if this ever forwards
// bulk transfers.
//
// Guest-to-guest reuses the exact same trick, in the opposite direction.
// NetStack's `ownRange()`/`backendHost()` refuse to call the backend at
// all for anything inside the guest's own /24 (10.0.2.0/24) other than the
// gateway — so one guest's subnet can never address another guest's by
// construction. Give each guest a synthetic address *outside* that /24
// (`guestPeerAddress()`, 10.0.3.x) and NetStack treats it as an ordinary
// off-subnet destination, routed to the gateway and handed to the
// backend's `connect()` like any other outbound connection. `withGuestPeers()`
// wraps `directBackend()` so that dialing one of those addresses, instead of
// opening a real socket, opens a *second* `InboundTcpConn` into the target
// guest's own NetStack (identical to `forwardToGuest`'s technique) and
// bridges the two guests' TCP flows directly — no real socket, no copy
// through the host's loopback, at either end.
import net from "node:net";
import { EventEmitter } from "node:events";
import { ip4, ip4str } from "unkernel";

const SYN = 2, ACK = 16, FIN = 1, PSH = 8, RST = 4;
const RCVBUF = 256 * 1024;
const RTO_MS = 1000;
const RTO_MAX_MS = 8000;
const MAX_RETRIES = 8;

const seqLt = (a, b) => ((a - b) | 0) < 0;
const seqLe = (a, b) => ((a - b) | 0) <= 0;
const seqAdd = (a, n) => (a + n) >>> 0;
const seqDiff = (a, b) => (a - b) | 0;

/** A synthetic peer inside the guest's subnet, chosen clear of the stack's own addresses (.2 gateway, .3 DNS, .15 guest by default). Every forwarded connection looks, to the guest, like it came from here. */
const PEER_IP = ip4("10.0.2.254");

// FIFO of bytes with random-access reads from the front — the exact shape
// `NetStack.sendTcp` needs from `endpoint.sendq` (js/core/net.ts's own
// ByteQueue, reimplemented here since it is not part of the public API).
class ByteQueue {
  chunks = [];
  head = 0;
  length = 0;
  push(u8) {
    if (!u8.length) return;
    this.chunks.push(u8);
    this.length += u8.length;
  }
  drop(n) {
    this.length -= n;
    while (n > 0) {
      const c = this.chunks[0];
      const avail = c.length - this.head;
      if (n < avail) {
        this.head += n;
        return;
      }
      n -= avail;
      this.chunks.shift();
      this.head = 0;
    }
  }
  copyTo(dst, dstOff, offset, len) {
    let i = 0, pos = this.head + offset;
    while (pos >= this.chunks[i].length) pos -= this.chunks[i++].length;
    while (len > 0) {
      const c = this.chunks[i++];
      const take = Math.min(len, c.length - pos);
      dst.set(c.subarray(pos, pos + take), dstOff);
      dstOff += take;
      len -= take;
      pos = 0;
    }
  }
}

/**
 * One forwarded TCP flow: an active-open connection into the guest, bridged
 * to a real host socket that already accepted the inbound client. Mirrors
 * NetStack's own (unexported) TcpConn for the established-state byte relay;
 * differs only in how the connection opens (we send the first SYN) and in
 * bridging to an already-live `net.Socket` instead of calling out to a
 * NetBackend.
 */
class InboundTcpConn {
  constructor(stack, key, gport, ip, port) {
    this.stack = stack;
    this.key = key;
    this.gport = gport; // the guest's listening port (e.g. 22)
    this.ip = ip; // our synthetic peer address (PEER_IP)
    this.port = port; // this flow's synthetic peer port (unique per connection)
    this.iss = (Math.random() * 0x100000000) >>> 0;
    this.sndUna = this.iss;
    this.sndNxt = this.iss; // our SYN not sent yet
    this.irs = 0; // the guest's ISN; known once its SYN-ACK arrives
    this.rcvNxt = 0;
    this.mss = 536; // see the file-level comment: the guest's real MSS option never reaches us
    this.sndWscale = 0;
    this.rcvWscale = 0;
    this.sndWl = 0; // right edge of the guest's window; set once its SYN-ACK arrives
    this.sendq = new ByteQueue(); // real-socket -> guest: in flight, then unsent
    this.state = "synsent"; // -> "established" -> "closed"
    this.remoteEof = false;
    this.finSent = false;
    this.guestFin = false;
    this.paused = false;
    this.rto = RTO_MS;
    this.retries = 0;
    this.timer = null;
    this.lastWnd = 0;
    this.socket = null; // the real, already-accepted host socket
  }

  rcvWnd() {
    const free = Math.max(0, RCVBUF - (this.socket ? this.socket.writableLength : 0));
    return Math.min(free >> this.rcvWscale, 0xffff);
  }

  send(flags, seq, payloadLen = 0, opts = null) {
    const wnd = this.rcvWnd();
    this.lastWnd = wnd << this.rcvWscale;
    this.stack.sendTcp(this, flags, seq, payloadLen, opts, wnd);
  }

  ack() {
    this.send(ACK, this.sndNxt);
  }

  /** Active open: our own initial SYN, carrying an MSS option (no window scale: see the file-level comment). */
  openSyn() {
    this.send(SYN, this.iss, 0, Uint8Array.of(2, 4, 0x05, 0xb4));
    this.sndNxt = seqAdd(this.iss, 1);
    this.armTimer();
  }

  /** Send whatever the guest's window allows, then FIN if due — identical to NetStack's own TcpConn.flush(). */
  flush() {
    if (this.state !== "established") return;
    let sent = false;
    for (;;) {
      const off = seqDiff(this.sndNxt, this.sndUna);
      const unsent = this.sendq.length - off;
      const room = seqDiff(this.sndWl, this.sndNxt);
      if (unsent <= 0 || room <= 0) break;
      const n = Math.min(unsent, room, this.mss);
      this.send(ACK | PSH, this.sndNxt, n);
      this.sndNxt = seqAdd(this.sndNxt, n);
      sent = true;
    }
    if (this.remoteEof && !this.finSent && seqDiff(this.sndNxt, this.sndUna) === this.sendq.length) {
      this.send(FIN | ACK, this.sndNxt);
      this.sndNxt = seqAdd(this.sndNxt, 1);
      this.finSent = true;
      sent = true;
    }
    if (sent || (this.sendq.length && seqDiff(this.sndWl, this.sndNxt) <= 0)) this.armTimer();
    if (this.paused && this.sendq.length < RCVBUF) {
      this.paused = false;
      this.socket?.resume();
    }
  }

  armTimer() {
    if (this.timer) return;
    this.timer = setTimeout(() => this.onTimer(), this.rto);
  }

  clearTimer() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  onTimer() {
    this.timer = null;
    if (this.state === "closed") return;
    if (++this.retries > MAX_RETRIES) {
      this.stack.log?.(`[hostfwd] guest:${this.gport} unresponsive to ${ip4str(this.ip)}:${this.port}, giving up`);
      if (this.state === "established") this.send(RST | ACK, this.sndNxt);
      this.close();
      return;
    }
    this.rto = Math.min(this.rto * 2, RTO_MAX_MS);
    if (this.state === "synsent") {
      this.sndNxt = this.iss;
      this.openSyn();
    } else if (seqDiff(this.sndNxt, this.sndUna) > 0) {
      this.sndNxt = this.sndUna;
      this.finSent = false;
      this.flush();
    } else if (this.sendq.length) {
      this.send(ACK, seqAdd(this.sndUna, -1));
      this.armTimer();
    }
  }

  close() {
    if (this.state === "closed") return;
    this.state = "closed";
    this.clearTimer();
    this.stack.tcp.delete(this.key);
    this.socket?.destroy();
  }

  maybeDone() {
    if (this.guestFin && this.finSent && this.sndUna === this.sndNxt) this.close();
  }

  /** Wire the real, already-accepted socket to the now-established guest flow. */
  attachSocket(socket) {
    this.socket = socket;
    socket.on("data", (chunk) => {
      if (this.state === "closed") return;
      this.sendq.push(chunk);
      if (!this.paused && this.sendq.length >= RCVBUF) {
        this.paused = true;
        socket.pause();
      }
      this.flush();
    });
    socket.on("end", () => {
      if (this.state === "closed") return;
      this.remoteEof = true;
      this.flush();
    });
    socket.on("drain", () => {
      if (this.state === "established" && this.lastWnd < RCVBUF / 2) this.ack();
    });
    socket.on("close", (hadError) => {
      if (this.state === "closed") return;
      if (hadError) {
        this.send(RST | ACK, this.sndNxt);
        this.close();
      } else {
        this.remoteEof = true;
        this.flush();
      }
    });
    socket.on("error", () => {}); // "close" follows every "error"; avoid an unhandled-error crash
  }

  /** A segment from the guest for this flow. */
  input(seg, payload) {
    if (seg.flags & RST) return this.close();

    if (this.state === "synsent") {
      if ((seg.flags & (SYN | ACK)) === (SYN | ACK) && seg.ack === this.sndNxt) {
        // The guest's SYN-ACK: the other half of the handshake we opened.
        this.irs = seg.seq;
        this.rcvNxt = seqAdd(seg.seq, 1);
        this.sndUna = seg.ack;
        this.sndWl = seqAdd(this.sndUna, seg.win);
        this.clearTimer();
        this.retries = 0;
        this.rto = RTO_MS;
        this.state = "established";
        this.ack(); // the handshake's final ACK
        this.stack.stats.tcpOpened++;
        this.onEstablished?.();
      }
      // Anything else (a stray SYN, a retransmit before the SYN-ACK) is
      // answered by our own retransmit timer, not here.
      return;
    }

    if (!(seg.flags & ACK)) return;

    const ack = seg.ack;
    if (seqLt(this.sndUna, ack) && seqLe(ack, this.sndNxt)) {
      let n = seqDiff(ack, this.sndUna);
      if (this.finSent && ack === this.sndNxt) n--;
      if (n > 0) this.sendq.drop(n);
      this.sndUna = ack;
      this.retries = 0;
      this.rto = RTO_MS;
      this.clearTimer();
      if (this.sndUna !== this.sndNxt) this.armTimer();
    }
    if (seqLe(this.sndUna, ack)) this.sndWl = seqAdd(ack, seg.win);
    if (this.sndUna === this.sndNxt) this.retries = 0;

    const len = payload.length;
    let seq = seg.seq;
    let data = payload;
    let needAck = false;
    if (len || seg.flags & FIN) {
      const skip = seqDiff(this.rcvNxt, seq);
      if (skip > 0) {
        if (skip >= len + (seg.flags & FIN ? 1 : 0)) {
          this.ack();
          return;
        }
        data = data.subarray(Math.min(skip, len));
        seq = this.rcvNxt;
      } else if (skip < 0) {
        this.ack();
        return;
      }
      if (data.length && !this.guestFin) {
        this.socket.write(data);
        this.rcvNxt = seqAdd(this.rcvNxt, data.length);
      }
      if (seg.flags & FIN && !this.guestFin) {
        this.guestFin = true;
        this.rcvNxt = seqAdd(this.rcvNxt, 1);
        this.socket.end();
      }
      needAck = true;
    }
    const before = this.sndNxt;
    this.flush();
    if (needAck && this.sndNxt === before) this.ack();
    this.maybeDone();
  }
}

/**
 * Forward one host TCP port into one guest port over `stack`'s real
 * network stack (no vsock, no side channel): accepted connections look to
 * the guest exactly like a normal inbound TCP client, reachable the same
 * way sshd (or anything else bound to 0.0.0.0) would be from a real peer.
 *
 * Returns the listening `net.Server`; `close()` it to stop forwarding (in
 * flight connections finish on their own).
 *
 * `allowHalfOpen: true` is load-bearing, not cosmetic: with Node's default
 * (false), a client that half-closes — sends its request, then EOF, then
 * waits for the answer, as `nc < file` does — gets its socket auto-ended
 * by Node the moment that EOF arrives, and every byte the guest replies
 * with afterwards is silently dropped. The guest-side flow already
 * handles half-close correctly (FIN one way, data the other); the host
 * socket has to let it.
 */
export function forwardToGuest(stack, { hostPort, guestPort, hostAddress = "127.0.0.1" }) {
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    socket.pause(); // no data until the guest-side handshake completes
    let port;
    let key;
    for (let tries = 0; ; tries++) {
      port = 20000 + Math.floor(Math.random() * 40000);
      key = `${guestPort}/${PEER_IP}/${port}`;
      if (!stack.tcp.has(key)) break;
      if (tries > 1000) {
        socket.destroy(new Error("hostfwd: no free synthetic port"));
        return;
      }
    }
    const conn = new InboundTcpConn(stack, key, guestPort, PEER_IP, port);
    stack.tcp.set(key, conn);
    conn.onEstablished = () => {
      conn.attachSocket(socket);
      socket.resume();
    };
    socket.once("close", () => conn.close());
    conn.openSyn();
  });
  server.listen(hostPort, hostAddress);
  return server;
}

/** The synthetic address other guests dial to reach guest `index` (0-based) — outside 10.0.2.0/24, so NetStack routes it to the backend instead of refusing it as same-subnet. */
export function guestPeerAddress(index) {
  return ip4str(ip4("10.0.3.0") + index + 1);
}

/**
 * Opens a second `InboundTcpConn`, into `peerStack`, and bridges it
 * directly to `ev` (the `NetConnectionEvents` of the GUEST making the
 * outbound call) — no real socket anywhere in the middle. `aSideConn`,
 * returned to the caller, is the `NetConnection` NetStack's own internal
 * TcpConn expects back from `NetBackend.connect()`. Exported so a caller
 * running guests on several threads can open the same bridge on the
 * thread that owns `peerStack`, with `ev` proxied from another thread.
 */
export function bridgeToGuest(peerStack, guestPort, ev) {
  const bus = new EventEmitter(); // the "socket" InboundTcpConn.attachSocket listens on
  let destroyed = false;

  const bSideSocket = {
    on: (name, cb) => { bus.on(name, cb); },
    write(data) { if (!destroyed) ev.onData(data); }, // the peer guest sent data -> deliver to the dialing guest
    end() { if (!destroyed) ev.onEnd(); }, // the peer guest sent FIN
    pause() {},
    resume() {},
    destroy() { if (!destroyed) { destroyed = true; ev.onClose(null); } }, // the peer guest's flow closed
    get writableLength() { return 0; }, // no real OS buffer in the middle; the dialing guest's own window is the only limit that matters
  };

  let port;
  let key;
  for (let tries = 0; ; tries++) {
    port = 20000 + Math.floor(Math.random() * 40000);
    key = `${guestPort}/${PEER_IP}/${port}`;
    if (!peerStack.tcp.has(key)) break;
    if (tries > 1000) {
      ev.onClose(new Error("guest bridge: no free synthetic port"));
      return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 };
    }
  }
  const conn = new InboundTcpConn(peerStack, key, guestPort, PEER_IP, port);
  peerStack.tcp.set(key, conn);
  conn.onEstablished = () => {
    conn.attachSocket(bSideSocket);
    ev.onConnect();
  };
  conn.openSyn();

  return {
    write(data) { if (!destroyed) bus.emit("data", data); }, // the dialing guest sent data -> deliver to the peer guest
    end() { if (!destroyed) bus.emit("end"); }, // the dialing guest sent FIN
    destroy() { if (!destroyed) { destroyed = true; bus.emit("close", false); } },
    pause() {},
    resume() {},
    get buffered() { return 0; },
  };
}

/**
 * Wraps a real `NetBackend` (e.g. `directBackend()`) so that dialing
 * another guest's `guestPeerAddress()` bridges directly into that guest's
 * NetStack, at whatever port was dialed, instead of opening a real
 * connection; everything else (the real internet, `apk`'s mirrors, the
 * gateway) is unaffected. `peers` is a live `Map<string, NetStack |
 * { connectPeer(port, ev) }>` — a NetStack for a guest on this thread,
 * or a connector for one on another thread (which must return a
 * `NetConnection` and report through `ev`, as `bridgeToGuest` does).
 * Safe to populate after this wrapper is built and handed to
 * `createKernel()`, since `connect()` only reads it lazily, at dial time.
 */
export function withGuestPeers(backend, peers) {
  return {
    connect(addr, ev) {
      const peer = peers.get(addr.host);
      if (!peer) return backend.connect(addr, ev);
      if (typeof peer.connectPeer === "function") return peer.connectPeer(addr.port, ev);
      return bridgeToGuest(peer, addr.port, ev);
    },
    udp: backend.udp ? (addr, ev) => backend.udp(addr, ev) : undefined,
    lookup: (name) => backend.lookup(name),
    ping: backend.ping ? (host, timeoutMs) => backend.ping(host, timeoutMs) : undefined,
    close: () => backend.close?.(),
  };
}
