// Growth Storm: while it rains or storms, every spawned-in creature that is still growing
// is paid a little growth at regular intervals.
//
// Measured on the live server: creatures there do not grow just by existing (growth comes
// from rewards such as quests), and `RewardGrowth <player> X` pays out X multiplied by the
// species' own Core.GrowthPerSecond value for its current stage, spread over 60 seconds. So
// the same X is automatically fair across species: a slow-growing apex gets proportionally
// less of its bar than a fast-growing small creature, exactly as with quest rewards.
//
// A storm is "on" when the game's own weather matches `weather` (natural storms), or while
// an admin-started storm is running. Time spent spawned in during a storm is counted per
// player; every `payoutMinutes` of it earns one `payoutGrowth`. Leftover minutes carry over
// to the next storm, so nobody loses time when the rain stops at minute 9.
//
// config.storm: { payoutMinutes, payoutGrowth, weather, natural, tickSec, forceWeather,
//                 clearWeather, roles, startText, endText, categories }
import { playersIn } from './buffs.js';

/** The weather name in a ServerInfo reply, or null. */
export function weatherIn(reply) {
  return /Weather:\s*([A-Za-z_ ]+?)\s*(?:\/|$)/m.exec(String(reply ?? ''))?.[1] ?? null;
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

export class GrowthStorm {
  constructor({ send, cfg = {}, log = () => {}, now = Date.now }) {
    Object.assign(this, { send, log, now });
    this.cfg = {
      payoutMinutes: 10, payoutGrowth: 0, weather: ['rain', 'storm'], natural: true, tickSec: 60,
      forceWeather: 'Storm', clearWeather: 'ClearSky', roles: [], command: 'storm',
      startText: 'A Growth Storm has rolled in! Creatures grow faster while it lasts.',
      endText: 'The Growth Storm has passed. Growth is back to normal.', ...cfg,
    };
    this.active = false;
    this.forcedUntil = 0;
    this.weSetWeather = false;
    this.lastTick = null;
    this.weather = null;
    this.banked = new Map(); // alderonId -> storm minutes not yet paid out
    // Categories: a species in one gets growth added directly instead of the default payout.
    // { name, growHours, stormMinutes, savesMinutes, dinos }: sitting through `stormMinutes`
    // of storm saves `savesMinutes` of a `growHours` grow (0 to adult). So each storm minute
    // adds savesMinutes / stormMinutes minutes' worth of growth, a minute being 1 / (growHours * 60).
    this.cfg.categories ??= [];
    this.cats = new Map();
    this.unlisted = new Set();
    for (const c of this.cfg.categories) {
      const cat = { name: c.name, perMinute: (c.savesMinutes / c.stormMinutes) / (c.growHours * 60) };
      if (!(cat.perMinute > 0)) throw new Error(`storm category ${c.name}: growHours, stormMinutes and savesMinutes must be positive numbers`);
      for (const d of c.dinos ?? []) this.cats.set(norm(d), cat);
    }
  }

  matches(weather) { return !!weather && this.cfg.weather.some((w) => weather.toLowerCase().includes(String(w).toLowerCase())); }

  /** Call every tickSec. Starts and ends storms, and pays out the extra growth. */
  async tick() {
    const t = this.now();
    const prev = this.lastTick;
    // An admin storm that ran out since the last tick only counts up to the moment it ended.
    const until = prev != null && this.forcedUntil > prev && this.forcedUntil < t ? this.forcedUntil : t;
    const minutes = prev == null ? 0 : Math.min((until - prev) / 60000, 3); // never back-pay a long gap
    const wasOn = this.active;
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
    }
    // Time is earned for the stretch since the last tick, so it counts if the storm was on
    // during it: the tick that starts a storm earns nothing, the tick that ends one still does.
    if (!wasOn || !minutes) return;
    const need = this.cfg.payoutMinutes;
    for (const p of playersIn(await this.send('playerinfoall'))) {
      if (p.growth >= 1) continue; // adults have nothing left to grow
      const cat = this.categoryOf(p.dino);
      if (!cat && !(this.cfg.payoutGrowth > 0)) continue;
      if (!cat && this.cfg.categories.length && !this.unlisted.has(p.dino)) {
        this.unlisted.add(p.dino);
        this.log(`storm: ${p.dino} is in no storm category, it gets the default payout`);
      }
      let banked = (this.banked.get(p.id) ?? 0) + minutes;
      let growth = p.growth;
      while (banked + 1e-6 >= need) {
        banked = Math.max(0, banked - need);
        if (cat) {
          // Growth is added directly, so the amount is exact and the same for every species.
          const add = Number(Math.min(cat.perMinute * need, 1 - growth).toFixed(6));
          if (!(add > 0)) break;
          growth += add;
          const r = String(await this.send(`modattr ${p.id} Growth ${add}`).catch((e) => `failed: ${e.message}`));
          this.log(`storm: ${p.name} (${p.dino}, ${cat.name}) +${add} growth for ${need} minutes in the storm: ${r.replace(/^\([^)]*\):\s*/, '').trim() || '(no reply)'}`);
        } else {
          const r = String(await this.send(`rewardgrowth ${p.id} ${this.cfg.payoutGrowth}`).catch((e) => `failed: ${e.message}`));
          this.log(`storm: ${p.name} (${p.dino}) paid ${this.cfg.payoutGrowth} growth for ${need} minutes in the storm: ${r.replace(/^\([^)]*\):\s*/, '').trim() || '(no reply)'}`);
        }
      }
      this.banked.set(p.id, banked);
    }
  }

  /** The storm category a species belongs to (names compared without spaces or case), or null. */
  categoryOf(dino) {
    return this.cats.get(norm(dino)) ?? null;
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
