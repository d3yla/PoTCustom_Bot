// Follows a growing log file (like `tail -F`) and emits each new line.
// Handles the server truncating/recreating the log on restart.
import fs from 'node:fs';
import { EventEmitter } from 'node:events';

export class LogTail extends EventEmitter {
  constructor(file, { intervalMs = 500, fromStart = false } = {}) {
    super();
    this.file = file;
    this.intervalMs = intervalMs;
    this.fromStart = fromStart;
    this.pos = null;
    this.partial = '';
  }

  start() {
    this.timer = setInterval(() => this.#poll(), this.intervalMs);
    this.#poll();
    return this;
  }

  stop() { clearInterval(this.timer); }

  #poll() {
    let st;
    try { st = fs.statSync(this.file); } catch { return; } // log not created yet
    if (this.pos === null) this.pos = this.fromStart ? 0 : st.size;
    if (st.size < this.pos) { this.pos = 0; this.partial = ''; this.emit('rotate'); }
    if (st.size === this.pos) return;

    let fd;
    try {
      fd = fs.openSync(this.file, 'r');
      const len = st.size - this.pos;
      const buf = Buffer.alloc(len);
      const read = fs.readSync(fd, buf, 0, len, this.pos);
      this.pos += read;
      const lines = (this.partial + buf.toString('utf8', 0, read)).split(/\r?\n/);
      this.partial = lines.pop();
      for (const line of lines) if (line) this.emit('line', line);
    } catch (e) {
      this.emit('error', e);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
}
