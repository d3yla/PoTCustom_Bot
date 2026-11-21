// Restart countdown in Discord. The game server restarts itself at fixed times each day
// (Game.ini ScheduledRestartTimes) and shows its own countdown in game. This posts the same
// warning in a Discord channel: one message at each of `warnMinutes` before the restart, and
// one when it happens. `warnSeconds` adds marks counted in seconds (e.g. every second of the
// last minute, like the game's RestartNotificationTimestamps). Marks under a minute share one
// message that is edited each time and deleted at the restart, so the channel never fills
// with them. With `keepOld` false each new minute notice also replaces the previous one.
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
  /** `post(text)` resolves to the new message's id (or null); `edit(id, text)` to true if it
   *  worked; `remove(id)` deletes one. */
  constructor({ post, edit = async () => false, remove = async () => {}, file, cfg = {}, log = () => {}, now = Date.now }) {
    Object.assign(this, { post, edit, remove, file, log, now });
    this.cfg = {
      timesUtc: [], warnMinutes: [15, 5, 1], warnSeconds: [], keepOld: false,
      // {when} is a live Discord countdown: fine for a notice that gets replaced, but every kept
      // notice would tick down together and read the same. So with keepOld the default is fixed text.
      message: cfg.keepOld
        ? 'Server restart in {minutes} minute{s} (at {time}). Find a safe spot and log out before then to keep your progress.'
        : 'Server restart {when} (at {time}). Find a safe spot and log out before then to keep your progress.',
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
    this.secondsId = null; // the one message that counts down the seconds
    if (file && fs.existsSync(file)) ({ lastMessage: this.lastMessage = null, secondsId: this.secondsId = null } = JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  #save() { if (this.file) fs.writeFileSync(this.file, JSON.stringify({ lastMessage: this.lastMessage, secondsId: this.secondsId }) + '\n'); }
  async #drop(id) { await this.remove(id).catch((e) => this.log(`restarts: could not remove an old notice: ${e.message}`)); }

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
        : fill(this.cfg.message, { when: `<t:${unix}:R>`, time: `<t:${unix}:t>`, minutes: due / 60, s: due === 60 ? '' : 's' });
    this.busy = true;
    try {
      if (due > 0 && due < 60) {
        if (this.secondsId && await this.edit(this.secondsId, text)) return;
        const stale = this.secondsId;
        const id = await this.post(text);
        if (!id) return;
        this.secondsId = id;
        this.#save();
        if (stale) await this.#drop(stale);
        return;
      }
      const id = await this.post(text);
      this.log(`restarts: posted the ${due === 0 ? 'restart' : `${due / 60} minute`} notice`);
      const old = this.lastMessage;
      const seconds = due === 0 ? this.secondsId : null;
      if (id) this.lastMessage = id;
      if (seconds) this.secondsId = null;
      this.#save();
      if (seconds) await this.#drop(seconds);
      if (id && old && !this.cfg.keepOld) await this.#drop(old);
    } finally { this.busy = false; }
  }
}
