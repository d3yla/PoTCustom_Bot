// Playtime Marks: every spawned-in player is paid `marksPerMinute` Marks for each minute they
// are spawned in, silently (no chat message). Marks belong to creatures, so they land on the
// creature being played. Part minutes are kept and count towards the next one.
//
// Payouts are not logged one by one (that would be a line per player per minute); a total is
// logged every `reportMinutes`.
//
// config.playtime: { enabled, marksPerMinute, tickSec, reportMinutes }
import { playersIn } from './buffs.js';

export class PlaytimeMarks {
  constructor({ send, cfg = {}, log = () => {}, now = Date.now }) {
    Object.assign(this, { send, log, now });
    this.cfg = { marksPerMinute: 10, reportMinutes: 60, ...cfg };
    this.lastTick = null;
    this.banked = new Map(); // alderonId -> part of a minute not yet paid
    this.paid = { marks: 0, players: new Set(), since: null };
  }

  /** Call every tickSec. */
  async tick() {
    const t = this.now();
    const minutes = this.lastTick == null ? 0 : Math.min((t - this.lastTick) / 60000, 3); // never back-pay a long gap
    this.lastTick = t;
    this.paid.since ??= t;
    const online = new Set();
    if (minutes > 0) {
      for (const p of playersIn(await this.send('playerinfoall'))) {
        online.add(p.id);
        const banked = (this.banked.get(p.id) ?? 0) + minutes;
        const whole = Math.floor(banked + 1e-3); // a tick that fires a few ms early still counts as the minute
        this.banked.set(p.id, Math.max(0, banked - whole));
        const marks = Math.round(whole * this.cfg.marksPerMinute);
        if (!(marks > 0)) continue;
        const r = String(await this.send(`addmarks ${p.id} ${marks}`).catch((e) => `failed: ${e.message}`));
        if (/no player|incorrect|not exist|failed/i.test(r)) { this.log(`playtime: could not pay ${p.name}: ${r.trim()}`); continue; }
        this.paid.marks += marks;
        this.paid.players.add(p.id);
      }
      for (const id of this.banked.keys()) if (!online.has(id)) this.banked.delete(id); // logged out: the part minute is dropped
    }
    if (t - this.paid.since >= this.cfg.reportMinutes * 60000) {
      if (this.paid.marks) this.log(`playtime: paid ${this.paid.marks} marks to ${this.paid.players.size} player${this.paid.players.size === 1 ? '' : 's'} in the last ${this.cfg.reportMinutes} minutes`);
      this.paid = { marks: 0, players: new Set(), since: t };
    }
  }
}
