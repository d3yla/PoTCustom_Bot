// Daily login streak: the first time a player has been spawned in for `minMinutes` on a day,
// they are paid Marks for that day of their streak. Days are counted from `resetHourUtc`.
// The streak grows by one for each day played. Missing up to `graceDays` days in a row keeps
// it; missing more starts it again at day 1. Milestones pay once per player, ever.
//
// Marks belong to creatures, so the payout goes to whichever creature the player is on.
//
// config.streak: { enabled, command, rewards, minMinutes, resetHourUtc, graceDays, milestones,
//                  requireLinked, tickSec, file, message, lastMessage, milestoneMessage }
import fs from 'node:fs';
import { playersIn } from './buffs.js';

const DAY = 86400e3;
const fill = (text, vars) => String(text).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));

export class Streaks {
  constructor({ file, send, tell = async () => {}, isLinked = () => true, cfg = {}, log = () => {}, now = Date.now }) {
    Object.assign(this, { file, send, tell, isLinked, log, now });
    this.cfg = {
      command: 'streak', rewards: [20, 30, 40, 50, 60, 80, 100], minMinutes: 10, resetHourUtc: 0,
      graceDays: 1, milestones: [], requireLinked: true,
      message: 'Day {day} login streak: +{marks} Marks. Come back tomorrow for {next}.',
      milestoneMessage: '{day} day login streak! Bonus: +{marks} Marks.',
      ...cfg,
    };
    if (!this.cfg.rewards.length) throw new Error('streak.rewards must list at least one amount');
    this.state = { players: {} };
    if (file && fs.existsSync(file)) this.state = { players: {}, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
    this.lastTick = null;
    this.played = new Map(); // alderonId -> { day, minutes } spawned in today, before the payout
  }

  save() {
    if (!this.file) return;
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n');
    fs.renameSync(tmp, this.file);
  }

  day(t = this.now()) { return Math.floor((t - this.cfg.resetHourUtc * 3600e3) / DAY); }
  reward(streakDay) { return this.cfg.rewards[Math.min(streakDay, this.cfg.rewards.length) - 1]; }

  /** The streak day a player would be on if they claimed today (1 if new or lapsed). */
  nextDay(rec, today = this.day()) {
    if (!rec) return 1;
    const missed = today - rec.lastDay - 1;
    return missed <= this.cfg.graceDays ? rec.streak + 1 : 1;
  }

  /** Call every tickSec: counts spawned-in time and pays whoever has reached minMinutes today. */
  async tick() {
    const t = this.now();
    const minutes = this.lastTick == null ? 0 : Math.min((t - this.lastTick) / 60000, 3);
    this.lastTick = t;
    const today = this.day(t);
    for (const p of playersIn(await this.send('playerinfoall'))) {
      const rec = this.state.players[p.id];
      if (rec?.lastDay === today) continue;
      if (this.cfg.requireLinked && !this.isLinked(p.id)) continue;
      let seen = this.played.get(p.id);
      if (seen?.day !== today) seen = { day: today, minutes: 0 };
      seen.minutes += minutes;
      this.played.set(p.id, seen);
      if (seen.minutes + 1e-6 < this.cfg.minMinutes) continue;
      await this.#claim(p, rec, today);
    }
  }

  async #claim(p, rec, today) {
    const streak = this.nextDay(rec, today);
    const marks = this.reward(streak);
    const reply = String(await this.send(`addmarks ${p.id} ${marks}`));
    if (/no player|incorrect|not exist|failed/i.test(reply)) return this.log(`streak: could not pay ${p.name}: ${reply.trim()}`);
    rec = this.state.players[p.id] = { name: p.name, streak, lastDay: today, best: Math.max(streak, rec?.best ?? 0), milestones: rec?.milestones ?? [] };
    this.played.delete(p.id);
    this.save();
    this.log(`streak: ${p.name} (${p.id}) day ${streak}, paid ${marks} marks`);
    await this.tell(p.name, fill(this.cfg.message, { day: streak, marks, next: this.reward(streak + 1) })).catch(() => {});
    for (const m of this.cfg.milestones) {
      if (streak < m.day || rec.milestones.includes(m.day)) continue;
      const r = String(await this.send(`addmarks ${p.id} ${m.marks}`));
      if (/no player|incorrect|not exist|failed/i.test(r)) { this.log(`streak: could not pay ${p.name} the day ${m.day} milestone: ${r.trim()}`); continue; }
      rec.milestones.push(m.day);
      this.save();
      this.log(`streak: ${p.name} (${p.id}) reached the day ${m.day} milestone, paid ${m.marks} marks`);
      await this.tell(p.name, fill(m.message ?? this.cfg.milestoneMessage, { day: m.day, marks: m.marks })).catch(() => {});
    }
  }

  /** `.streak`: where the player stands. */
  status(id) {
    const rec = this.state.players[id];
    const today = this.day();
    if (this.cfg.requireLinked && !this.isLinked(id)) return 'Link your account to Discord to earn login streak rewards.';
    if (rec?.lastDay === today) return `Login streak: day ${rec.streak}, claimed today. Tomorrow pays ${this.reward(rec.streak + 1)} Marks.`;
    const next = this.nextDay(rec, today);
    const left = Math.max(1, Math.ceil(this.cfg.minMinutes - (this.played.get(id)?.day === today ? this.played.get(id).minutes : 0)));
    const lapsed = rec && next === 1 ? ' Your last streak ended.' : '';
    return `Login streak:${lapsed} day ${next} pays ${this.reward(next)} Marks after ${left} more minute${left === 1 ? '' : 's'} spawned in today.`;
  }
}
