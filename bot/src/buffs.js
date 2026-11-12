// Permanent max-health buffs.
//
// The game forgets an attribute set with SetAttr whenever it recalculates a dinosaur's stats
// (growth, relog, respawn). This keeps each buff in a file, keyed by AlderonId, and puts it
// back whenever the live value is no longer the one we set.
//
// How it avoids stacking: after every SetAttr we remember the value we wrote (`lastApplied`).
// On each check we read the attribute. If it still equals `lastApplied` the buff is intact.
// Any other value means the game reset it, so that value is the new base and the buff is
// applied on top of it once.
import fs from 'node:fs';

export const AGID = /\b\d{3}-\d{3}-\d{3}\b/g;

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

export class HealthBuffs {
  constructor({ file, send, log = () => {}, attribute = 'MaxHealth', maxPercent = 100, tolerance = 0.005 }) {
    Object.assign(this, { file, send, log, attribute, maxPercent, tolerance });
    this.buffs = {}; // alderonId -> { percent, name, lastApplied, grantedBy, grantedAt }
    this.busy = new Set();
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

  near(a, b) { return Math.abs(a - b) <= Math.max(0.5, Math.abs(b) * this.tolerance); }

  async read(id) { return attrValueIn(await this.send(`getattr ${id} ${this.attribute}`)); }

  /** Find the AlderonId for a player name (or pass an id straight through). Null if not online. */
  async resolve(nameOrId) {
    const direct = String(nameOrId).match(/^\d{3}-\d{3}-\d{3}$/);
    if (direct) return direct[0];
    return alderonIdsIn(await this.send(`playerinfo ${nameOrId}`))[0] ?? null;
  }

  async grant(id, percent, { name, grantedBy } = {}) {
    const prev = this.buffs[id];
    // Changing the size of an existing buff: take the old one off first so the new one
    // is measured from the real base.
    if (prev) await this.#remove(id, prev);
    this.buffs[id] = { percent, name, lastApplied: null, grantedBy, grantedAt: new Date().toISOString() };
    this.save();
    return this.check(id);
  }

  async revoke(id) {
    const b = this.buffs[id];
    if (!b) return false;
    await this.#remove(id, b);
    delete this.buffs[id];
    this.save();
    return true;
  }

  // Put the attribute back to its base, but only if our buff is what's currently there.
  async #remove(id, b) {
    if (b.lastApplied == null) return;
    const cur = await this.read(id).catch(() => null);
    if (cur != null && this.near(cur, b.lastApplied)) {
      await this.send(`setattr ${id} ${this.attribute} ${Math.round(cur / (1 + b.percent / 100))}`);
    }
  }

  /**
   * Make sure one online player's buff is in place.
   * Returns 'intact' | 'applied' | 'unreadable' | 'failed' | 'none'.
   */
  async check(id) {
    const b = this.buffs[id];
    if (!b) return 'none';
    if (this.busy.has(id)) return 'intact';
    this.busy.add(id);
    try {
      const cur = await this.read(id);
      if (cur == null || cur <= 0) return 'unreadable';
      if (b.lastApplied != null && this.near(cur, b.lastApplied)) return 'intact';

      const target = Math.round(cur * (1 + b.percent / 100));
      await this.send(`setattr ${id} ${this.attribute} ${target}`);
      const after = await this.read(id);
      if (after == null || this.near(after, cur)) {
        this.log(`buff: SetAttr had no effect for ${b.name ?? id} (${this.attribute} still ${after ?? 'unreadable'})`);
        return 'failed';
      }
      if (!this.near(after, target)) {
        this.log(`buff: ${b.name ?? id} ${this.attribute} is ${after} after setting ${target}; treating ${after} as applied`);
      }
      // Record what the game reports, not what we asked for, so the next check compares like with like.
      b.lastApplied = after;
      this.save();
      this.log(`buff: ${b.name ?? id} ${this.attribute} ${cur} -> ${after} (+${b.percent}%)`);
      return 'applied';
    } finally {
      this.busy.delete(id);
    }
  }

  /** Check every buffed player who is online right now. */
  async sweep() {
    if (!Object.keys(this.buffs).length) return;
    const online = alderonIdsIn(await this.send('playerinfoall'));
    for (const id of online) {
      if (this.buffs[id]) await this.check(id).catch((e) => this.log(`buff: check failed for ${id}: ${e.message}`));
    }
  }

  /**
   * Admin chat command. args: ["20", "Some", "Name"] | ["off", "Some Name"] | ["list"].
   * `clean` strips unsafe characters from player-typed text. Returns the reply text.
   */
  async command(args, { by, clean = (s) => s, usage = 'hpbuff' } = {}) {
    const help = `Usage: ${usage} <percent> <player> | ${usage} off <player> | ${usage} list`;
    const [first, ...rest] = args;
    if (!first) return help;

    if (first.toLowerCase() === 'list') {
      const rows = Object.entries(this.buffs).map(([id, b]) => `${b.name ?? id} +${b.percent}%`);
      return rows.length ? `Health buffs: ${rows.join(', ')}` : 'No health buffs set.';
    }

    const who = clean(rest.join(' '));
    if (!who) return help;
    const off = first.toLowerCase() === 'off';
    const percent = Number(first);
    if (!off && !(percent > 0 && percent <= this.maxPercent)) {
      return `Percent must be between 1 and ${this.maxPercent}.`;
    }

    const stored = Object.entries(this.buffs).find(([, b]) => b.name?.toLowerCase() === who.toLowerCase())?.[0];
    const id = (await this.resolve(who)) ?? (off ? stored : null);
    if (!id) return `Can't find ${who}. They need to be online (or use their AlderonId).`;

    if (off) return (await this.revoke(id)) ? `Health buff removed from ${who}.` : `${who} has no health buff.`;

    const name = /^\d{3}-\d{3}-\d{3}$/.test(who) ? this.buffs[id]?.name : who;
    const result = await this.grant(id, percent, { name, grantedBy: by });
    if (result === 'applied') return `${who} now has a permanent +${percent}% health buff.`;
    return `Saved +${percent}% for ${who}, but couldn't apply it yet (${result}). It will retry automatically.`;
  }
}
