// Restart countdown in Discord. The game server restarts itself at fixed times each day
// (Game.ini ScheduledRestartTimes) and shows its own countdown in game. This posts the same
// warning in a Discord channel: one message at each of `warnMinutes` before the restart, and
// one when it happens. `warnSeconds` adds marks counted in seconds (e.g. every second of the
// last minute, like the game's RestartNotificationTimestamps). With `keepOld` false each new
// message replaces the bot's previous one, so the channel only ever holds the latest.
// Discord renders <t:...:R> as a live "in 5 minutes" countdown.
//
// config.restarts: { enabled, channelId, timesUtc: ['00:00', ...], warnMinutes: [15, 5, 1],
//                    warnSeconds: [], message, secondsMessage, nowMessage, keepOld, tickSec, file }
import fs from 'node:fs';

const DAY = 86400e3;
const fill = (text, vars) => String(text).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));

/** '06:00', '0600' or '6' -> milliseconds after midnight UTC. */
export function parseTime(s) {
  const m = /^(\d{1,2}):?(\d{2})?$/.exec(String(s).trim());
  if (!m || Number(m[1]) > 23 || Number(m[2] ?? 0) > 59) throw new Error(`restarts.timesUtc: "${s}" is not a time like 06:00`);
  return (Number(m[1]) * 60 + Number(m[2] ?? 0)) * 60000;
}

export class RestartCountdown {
  /** `post(text)` resolves to the new message's id (or null); `remove(id)` deletes one. */
  constructor({ post, remove = async () => {}, file, cfg = {}, log = () => {}, now = Date.now }) {
    Object.assign(this, { post, remove, file, log, now });
    this.cfg = {
      timesUtc: [], warnMinutes: [15, 5, 1], warnSeconds: [], keepOld: false,
      message: 'Server restart {when} (at {time}). Find a safe spot and log out before then to keep your progress.',
      secondsMessage: 'Server restart in {seconds} second{s}.',
      nowMessage: 'The server is restarting now. It should be back in a few minutes.',
      ...cfg,
    };
    this.times = this.cfg.timesUtc.map(parseTime).sort((a, b) => a - b);
    if (!this.times.length) throw new Error('restarts.timesUtc must list at least one time');
    // Marks are seconds before the restart, longest first; 0 is the restart itself.
    this.marks = [...new Set([...this.cfg.warnMinutes.map((m) => m * 60), ...this.cfg.warnSeconds.map(Number), 0])].sort((a, b) => b - a);
    this.busy = false;
    this.lastTick = null;
    this.lastMessage = null;
    if (file && fs.existsSync(file)) this.lastMessage = JSON.parse(fs.readFileSync(file, 'utf8')).lastMessage ?? null;
  }

  /** The first restart at or after `t`. */
  next(t = this.now()) {
    const midnight = Math.floor(t / DAY) * DAY;
    for (const day of [midnight, midnight + DAY]) for (const ms of this.times) if (day + ms >= t) return day + ms;
    return null;
  }

  /** Call every tickSec. Posts each warning whose moment passed since the previous call. */
  async tick() {
    if (this.busy) return; // still posting the last one; the next tick picks up the latest mark
    const t = this.now();
    const from = this.lastTick;
    this.lastTick = t;
    if (from == null || t - from > 5 * 60000) return; // just started, or the clock jumped: don't post stale warnings
    const restart = this.next(from + 1);
    // The latest mark crossed in (from, t]; if several were crossed at once, only the last matters.
    const due = this.marks.filter((m) => restart - m * 1000 > from && restart - m * 1000 <= t).pop();
    if (due === undefined) return;
    const unix = Math.round(restart / 1000);
    const text = due === 0 ? this.cfg.nowMessage
      : due < 60 ? fill(this.cfg.secondsMessage, { seconds: due, s: due === 1 ? '' : 's' })
        : fill(this.cfg.message, { when: `<t:${unix}:R>`, time: `<t:${unix}:t>`, minutes: due / 60 });
    const old = this.lastMessage;
    this.busy = true;
    let id;
    try { id = await this.post(text); } finally { this.busy = false; }
    if (due === 0 || due >= 60) this.log(`restarts: posted the ${due === 0 ? 'restart' : `${due / 60} minute`} notice`);
    if (!id) return;
    this.lastMessage = id;
    if (this.file) fs.writeFileSync(this.file, JSON.stringify({ lastMessage: id }) + '\n');
    if (old && !this.cfg.keepOld) await this.remove(old).catch((e) => this.log(`restarts: could not remove the old notice: ${e.message}`));
  }
}
