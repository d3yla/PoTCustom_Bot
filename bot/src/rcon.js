// Minimal Source RCON client (Valve protocol), no dependencies.
// Packet: int32 size | int32 id | int32 type | body\0 | \0   (little-endian)
import net from 'node:net';
import { EventEmitter } from 'node:events';

const SERVERDATA_AUTH = 3;
const SERVERDATA_AUTH_RESPONSE = 2;
const SERVERDATA_EXECCOMMAND = 2;
const SERVERDATA_RESPONSE_VALUE = 0;

export function encodePacket(id, type, body) {
  const bodyBuf = Buffer.from(body, 'utf8');
  const size = 4 + 4 + bodyBuf.length + 2;
  const buf = Buffer.alloc(4 + size); // zero-filled, so the two trailing NULs are already there
  buf.writeInt32LE(size, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  bodyBuf.copy(buf, 12);
  return buf;
}

// Pulls complete packets off the front of `buf`. Returns { packets, rest }.
export function decodePackets(buf) {
  const packets = [];
  let off = 0;
  while (buf.length - off >= 4) {
    const size = buf.readInt32LE(off);
    if (size < 10 || size > 1 << 20) throw new Error(`Bad RCON packet size ${size}`);
    if (buf.length - off < 4 + size) break;
    const id = buf.readInt32LE(off + 4);
    const type = buf.readInt32LE(off + 8);
    const body = buf.toString('utf8', off + 12, off + 4 + size - 2);
    packets.push({ id, type, body });
    off += 4 + size;
  }
  return { packets, rest: buf.subarray(off) };
}

export class Rcon extends EventEmitter {
  constructor({ host = '127.0.0.1', port = 7779, password, timeoutMs = 5000 }) {
    super();
    Object.assign(this, { host, port, password, timeoutMs });
    this.socket = null;
    this.authed = false;
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer, auth? }
    this.buffer = Buffer.alloc(0);
    this.queue = Promise.resolve(); // one command in flight at a time
  }

  get connected() { return !!this.socket && !this.socket.destroyed && this.authed; }

  connect() {
    return new Promise((resolve, reject) => {
      this.authed = false;
      this.buffer = Buffer.alloc(0);
      const sock = net.createConnection({ host: this.host, port: this.port });
      this.socket = sock;
      sock.setNoDelay(true);
      sock.setKeepAlive(true, 10000);

      let settled = false;
      const timer = setTimeout(() => fail(new Error('RCON connect/auth timed out')), this.timeoutMs);
      const fail = (err) => {
        if (settled) return;
        settled = true; clearTimeout(timer); sock.destroy(); reject(err);
      };
      const ok = () => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.authed = true; this.emit('connect'); resolve();
      };

      sock.on('data', (d) => this.#onData(d));
      sock.on('error', (err) => { fail(err); this.#rejectAll(err); if (this.listenerCount('error')) this.emit('error', err); });
      sock.on('close', () => {
        this.authed = false;
        fail(new Error('RCON connection closed during auth'));
        this.#rejectAll(new Error('RCON connection closed'));
        this.emit('close');
      });

      sock.once('connect', () => {
        const id = this.#id();
        this.pending.set(id, { auth: true, resolve: ok, reject: fail });
        // A failed auth replies with id -1.
        this.pending.set(-1, { auth: true, resolve: () => fail(new Error('RCON auth failed (wrong password?)')), reject: fail });
        sock.write(encodePacket(id, SERVERDATA_AUTH, this.password ?? ''));
      });
    });
  }

  #id() {
    const id = this.nextId++;
    if (this.nextId > 0x7fffffff) this.nextId = 1;
    return id;
  }

  #onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    let res;
    try { res = decodePackets(this.buffer); } catch (e) { this.socket.destroy(e); return; }
    this.buffer = res.rest;
    for (const p of res.packets) {
      const waiter = this.pending.get(p.id);
      if (!waiter) continue;
      if (waiter.auth) {
        if (p.type !== SERVERDATA_AUTH_RESPONSE) continue; // Source sends an empty RESPONSE_VALUE before the auth reply
        this.pending.delete(p.id); this.pending.delete(-1);
        waiter.resolve();
      } else if (p.type === SERVERDATA_RESPONSE_VALUE) {
        this.pending.delete(p.id);
        clearTimeout(waiter.timer);
        waiter.resolve(p.body);
      }
    }
  }

  #rejectAll(err) {
    for (const [id, w] of this.pending) { clearTimeout(w.timer); this.pending.delete(id); w.reject(err); }
  }

  /** Send a console command; resolves with the server's text reply ('' if it never replies). */
  send(command) {
    const run = () => new Promise((resolve, reject) => {
      if (!this.connected) return reject(new Error('RCON not connected'));
      const id = this.#id();
      // Some commands never reply; treat silence as success with an empty body.
      const timer = setTimeout(() => { this.pending.delete(id); resolve(''); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(encodePacket(id, SERVERDATA_EXECCOMMAND, command));
    });
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  close() { this.socket?.end(); this.socket = null; this.authed = false; }
}
