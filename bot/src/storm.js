// Growth Storm: while it rains or storms, every spawned-in creature grows faster.
//
// The game has no switch for growth speed, so the bot adds growth on top with RewardGrowth:
// each tick it gives every creature that is still growing (multiplier - 1) x the growth it
// would normally gain in that time. A storm is "on" when the game's own weather matches
// `weather` (natural storms), or while an admin-started storm is running.
//
// config.storm: { multiplier, growthPerMinute, weather, natural, tickSec, forceWeather,
//                 clearWeather, roles, startText, endText }
// growthPerMinute is how much growth (0..1 scale) a creature gains per minute on its own,
// measured on the server. Without it the storm is announced but adds nothing.
import { playersIn } from './buffs.js';

/** The weather name in a ServerInfo reply, or null. */
export function weatherIn(reply) {
  return /Weather:\s*([A-Za-z_ ]+?)\s*(?:\/|$)/m.exec(String(reply ?? ''))?.[1] ?? null;
}

export class GrowthStorm {
  constructor({ send, cfg = {}, log = () => {}, now = Date.now }) {
    Object.assign(this, { send, log, now });
    this.cfg = {
      multiplier: 1.5, growthPerMinute: null, weather: ['rain', 'storm'], natural: true, tickSec: 60,
      forceWeather: 'Storm', clearWeather: 'ClearSky', roles: [], command: 'storm',
      startText: 'A Growth Storm has rolled in! Creatures grow faster while it lasts.',
      endText: 'The Growth Storm has passed. Growth is back to normal.', ...cfg,
    };
    this.active = false;
    this.forcedUntil = 0;
    this.weSetWeather = false;
    this.lastTick = null;
    this.weather = null;
  }

  matches(weather) { return !!weather && this.cfg.weather.some((w) => weather.toLowerCase().includes(String(w).toLowerCase())); }

  /** Call every tickSec. Starts and ends storms, and pays out the extra growth. */
  async tick() {
    const t = this.now();
    const minutes = this.lastTick == null ? 0 : Math.min((t - this.lastTick) / 60000, 3); // never back-pay a long gap
    this.lastTick = t;
    this.weather = weatherIn(await this.send('serverinfo'));
    const forced = t < this.forcedUntil;
    if (!forced && this.weSetWeather) { // an admin storm just ran out: give the sky back
      this.weSetWeather = false;
      if (this.matches(this.weather)) { await this.send(`weather ${this.cfg.clearWeather}`); this.weather = this.cfg.clearWeather; }
    }
    const on = forced || (this.cfg.natural && this.matches(this.weather));
    if (on !== this.active) {
      this.active = on;
      this.log(`storm: ${on ? `started (${forced ? 'admin' : `weather ${this.weather}`})` : 'ended'}`);
      await this.send(`systemmessageall ${on ? this.cfg.startText : this.cfg.endText}`).catch(() => {});
      return; // the first full minute is paid on the next tick
    }
    if (!on || !minutes) return;
    const rate = this.cfg.growthPerMinute;
    if (!(rate > 0)) return;
    const amount = Math.round((this.cfg.multiplier - 1) * rate * minutes * 1e6) / 1e6;
    if (!amount) return;
    for (const p of playersIn(await this.send('playerinfoall'))) {
      if (p.growth >= 1) continue; // adults have nothing left to grow
      await this.send(`rewardgrowth ${p.id} ${amount}`).catch((e) => this.log(`storm: could not boost ${p.name}: ${e.message}`));
    }
  }

  /** Start an admin storm for `minutes`. */
  async start(minutes, by) {
    this.forcedUntil = this.now() + minutes * 60000;
    this.weSetWeather = true;
    await this.send(`weather ${this.cfg.forceWeather}`);
    this.log(`storm: ${by} started a ${minutes} minute storm`);
    await this.tick();
  }

  async stop(by) {
    this.forcedUntil = 0;
    this.log(`storm: ${by} stopped the storm`);
    await this.tick();
  }

  status() {
    const left = Math.ceil((this.forcedUntil - this.now()) / 60000);
    if (!this.active) return `No Growth Storm right now. Weather is ${this.weather ?? 'unknown'}.`;
    return left > 0 ? `Growth Storm is active for ${left} more minutes.` : `Growth Storm is active while the ${this.weather} lasts.`;
  }

  /**
   * `.storm` (status, anyone) | `.storm <minutes>` | `.storm stop` (staff only).
   * may: whether this player is allowed to control storms. Returns the reply.
   */
  async command(args, { by, may }) {
    const a = (args[0] ?? '').toLowerCase();
    if (!a || a === 'status') return this.status();
    if (!may) return 'You are not allowed to control Growth Storms.';
    if (a === 'stop' || a === 'off' || a === 'end') { await this.stop(by); return 'Growth Storm stopped.'; }
    const minutes = Number(a);
    if (!(minutes >= 1 && minutes <= 240)) return `Usage: ${this.cfg.command} <minutes 1-240> | ${this.cfg.command} stop`;
    await this.start(minutes, by);
    return `Growth Storm started for ${minutes} minutes.`;
  }
}
