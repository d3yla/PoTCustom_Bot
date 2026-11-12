// Permanent bonus health points.
//
// Points added with ModAttr are forgotten whenever the game rebuilds a dinosaur's stats
// (going back to character select, relogging). This keeps each player's earned points in
// a file, keyed by AlderonId, and adds them back whenever the live value is no longer the
// one we left there.
//
// How it avoids stacking: after every change we remember the value the game reports
// (`lastApplied`). On each check we read the attribute. If it still equals `lastApplied`
// the bonus is in place. Any other value means the game reset it, so the bonus is added
// to that value once.
import fs from 'node:fs';

export const AGID = /\b\d{3}-\d{3}-\d{3}\b/g;
const isId = (s) => /^\d{3}-\d{3}-\d{3}$/.test(String(s));

/** All AlderonIds mentioned in an RCON reply (PlayerInfo / PlayerInfoAll). */
export function alderonIdsIn(text) {
  return [...new Set(String(text ?? '').match(AGID) ?? [])];
}

/** The attribute value in a GetAttr reply, or null. Ignores the echoed command and any ids. */
export function attrValueIn(reply) {
  const body = String(reply ?? '').replace(/^\s*\([^)]*\)\s*:?/, '').replace(AGID, ' ');
  const nums = body.match(/-?\d+(?:\.\d+)?/g);
  if (!nums) return null;
  const n = Number(nums[nums.length - 1]);
  return Number.isFinite(n) ? n : null;
}

// Case-insensitive field lookup, since webhook field names vary (CharacterID / CharacterId).
const field = (o, name) => {
  const k = Object.keys(o ?? {}).find((x) => x.toLowerCase() === String(name).toLowerCase());
  return k === undefined ? undefined : o[k];
};

/**
 * Which reward rules a webhook earns. Pure, so it is easy to test.
 * Rule: { event, points, idField?, nameField?, where?: { Field: "regex" }, message? }
 * Returns [{ id, name, points, rule }].
 */
export function rewardsFor(rules, type, body) {
  const out = [];
  for (const rule of rules ?? []) {
    if (String(rule.event).toLowerCase() !== String(type).toLowerCase()) continue;
    const ok = Object.entries(rule.where ?? {}).every(([k, re]) => new RegExp(re, 'i').test(String(field(body, k) ?? '')));
    if (!ok) continue;
    const id = field(body, rule.idField ?? 'PlayerAlderonId') ?? field(body, 'AlderonId');
    if (!isId(id) || !(rule.points > 0)) continue;
    out.push({ id: String(id), name: field(body, rule.nameField ?? 'PlayerName'), points: rule.points, rule });
  }
  return out;
}

export class HealthBuffs {
  constructor({ file, send, log = () => {}, attribute = 'MaxHealth', maxPoints = 1000, tolerance = 0.25 }) {
    Object.assign(this, { file, send, log, attribute, maxPoints, tolerance });
    this.buffs = {}; // alderonId -> { points, name, lastApplied, history: [{ at, points, why }] }
    this.queue = Promise.resolve(); // one change at a time, so two rewards can't interleave
    this.load();
  }

  load() {
    try { this.buffs = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw new Error(`Cannot read ${this.file}: ${e.message}`); }
  }

  save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.buffs, null, 2) + '\n');
    fs.renameSync(tmp, this.file);
  }

  #serial(fn) {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  // Absolute, and well under 1, so that even a 1-point bonus is told apart from no change.
  near(a, b) { return Math.abs(a - b) <= this.tolerance; }

  async read(id) { return attrValueIn(await this.send(`getattr ${id} ${this.attribute}`)); }

  /** Find the AlderonId for a player name (or pass an id straight through). Null if not online. */
  async resolve(nameOrId) {
    if (isId(nameOrId)) return String(nameOrId);
    return alderonIdsIn(await this.send(`playerinfo ${nameOrId}`))[0] ?? null;
  }

  /**
   * Make sure one online player's bonus is in place.
   * Returns 'intact' | 'applied' | 'unreadable' | 'failed' | 'none'.
   */
  check(id) { return this.#serial(() => this.#check(id)); }

  async #check(id) {
    const b = this.buffs[id];
    if (!b || !(b.points > 0)) return 'none';
    const cur = await this.read(id);
    if (cur == null || cur <= 0) return 'unreadable';
    if (b.lastApplied != null && this.near(cur, b.lastApplied)) return 'intact';
    return this.#add(id, b, cur, b.points);
  }

  // ModAttr `amount` onto the live value `cur`, then record what the game reports.
  async #add(id, b, cur, amount) {
    await this.send(`modattr ${id} ${this.attribute} ${amount}`);
    const after = await this.read(id);
    if (after == null || this.near(after, cur)) {
      this.log(`buff: ModAttr had no effect for ${b.name ?? id} (${this.attribute} still ${after ?? 'unreadable'})`);
      b.lastApplied = null; // unknown state: the next check starts from whatever is there
      this.save();
      return 'failed';
    }
    if (!this.near(after, cur + amount)) {
      this.log(`buff: ${b.name ?? id} ${this.attribute} is ${after}, expected ${cur + amount}; treating ${after} as applied`);
    }
    b.lastApplied = after;
    this.save();
    this.log(`buff: ${b.name ?? id} ${this.attribute} ${cur} -> ${after} (bonus ${b.points})`);
    return 'applied';
  }

  /**
   * Give a player `points` more bonus health (kept forever). Works if they are offline too:
   * the points are stored and applied when they are next seen.
   * Returns { status, added, total } where `added` may be less than asked because of maxPoints.
   */
  award(id, points, { name, why } = {}) {
    return this.#serial(async () => {
      const b = (this.buffs[id] ??= { points: 0, name, lastApplied: null, history: [] });
      if (name) b.name = name;
      const added = Math.max(0, Math.min(points, this.maxPoints - b.points));
      if (!added) return { status: 'capped', added: 0, total: b.points };
      const had = b.points;
      b.points += added;
      (b.history ??= []).push({ at: new Date().toISOString(), points: added, why });
      if (b.history.length > 50) b.history.splice(0, b.history.length - 50);
      this.save();

      const cur = await this.read(id).catch(() => null);
      if (cur == null || cur <= 0) return { status: 'unreadable', added, total: b.points };
      // Old bonus still in place: only the new points are missing. Otherwise add the lot.
      const intact = had > 0 && b.lastApplied != null && this.near(cur, b.lastApplied);
      const status = await this.#add(id, b, cur, intact ? added : b.points);
      return { status, added, total: b.points };
    });
  }

  /** Remove a player's bonus entirely and put their health back if the bonus is currently on. */
  revoke(id) {
    return this.#serial(async () => {
      const b = this.buffs[id];
      if (!b) return false;
      const cur = await this.read(id).catch(() => null);
      if (cur != null && b.lastApplied != null && this.near(cur, b.lastApplied)) {
        await this.send(`setattr ${id} ${this.attribute} ${Math.round(cur - b.points)}`);
      }
      delete this.buffs[id];
      this.save();
      return true;
    });
  }

  /** Check every player with a bonus who is online right now. */
  async sweep() {
    if (!Object.keys(this.buffs).length) return;
    const online = alderonIdsIn(await this.send('playerinfoall'));
    for (const id of online) {
      if (this.buffs[id]) await this.check(id).catch((e) => this.log(`buff: check failed for ${id}: ${e.message}`));
    }
  }

  /**
   * Admin chat command. args: ["25", "Some", "Name"] | ["off", "Some Name"] | ["list"].
   * `clean` strips unsafe characters from player-typed text. Returns the reply text.
   */
  async command(args, { by, clean = (s) => s, usage = 'hpbuff' } = {}) {
    const help = `Usage: ${usage} <points> <player> | ${usage} off <player> | ${usage} list`;
    const [first, ...rest] = args;
    if (!first) return help;

    if (first.toLowerCase() === 'list') {
      const rows = Object.entries(this.buffs).map(([id, b]) => `${b.name ?? id} +${b.points}`);
      return rows.length ? `Bonus health: ${rows.join(', ')}` : 'Nobody has bonus health.';
    }

    const who = clean(rest.join(' '));
    if (!who) return help;
    const off = first.toLowerCase() === 'off';
    const points = Number(first);
    if (!off && !(Number.isInteger(points) && points > 0)) return 'Points must be a whole number above 0.';

    const stored = Object.entries(this.buffs).find(([, b]) => b.name?.toLowerCase() === who.toLowerCase())?.[0];
    const id = (await this.resolve(who)) ?? stored ?? null;
    if (!id) return `Can't find ${who}. They need to be online (or use their AlderonId).`;

    if (off) return (await this.revoke(id)) ? `Bonus health removed from ${who}.` : `${who} has no bonus health.`;

    const r = await this.award(id, points, { name: isId(who) ? undefined : who, why: `admin ${by ?? ''}`.trim() });
    if (r.status === 'capped') return `${who} is already at the cap (${r.total} bonus health).`;
    const capped = r.added < points ? ` (capped at ${this.maxPoints})` : '';
    if (r.status === 'applied') return `${who} gained ${r.added} permanent bonus health, total ${r.total}${capped}.`;
    return `Saved +${r.added} for ${who}, total ${r.total}${capped}, but couldn't apply it yet (${r.status}). It will retry automatically.`;
  }
}
