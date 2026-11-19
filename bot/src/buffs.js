// Permanent stat bonuses, kept per creature (CharacterID).
//
// A stat changed with ModAttr is forgotten whenever the game rebuilds a dinosaur (spawning
// in from character select or after a relog). This keeps every creature's bonuses in a file
// and puts them back on after each spawn.
//
// Bonuses come from two places:
//   - "inherits": a creature that joined a nest rolls a random bonus from a pool each time
//     it reaches a growth stage (config: bonuses.stages), once per stage;
//   - an admin, with the .bonus chat command.
//
// How it avoids adding a bonus twice: for each stat on the live dinosaur we remember
// { amount we added, value before, value after }. On each check we read the stat:
//   - equals "value after"  -> the bonus is on; nothing to do (or add only newly earned points)
//   - equals "value before" -> the game reset it; add the bonus again
//   - anything else         -> the game rebuilt the stat, so add the bonus again. Measured on
//                              a live server: every growth tick recalculates all of a
//                              dinosaur's stats from scratch and drops anything ModAttr added,
//                              so a growing creature loses its bonuses about once a minute
//                              and gets them back on the next check. (Set bonuses.reapply to
//                              "spawn" to only do this right after a spawn.)
// Only use stats that hold still (MaxHealth, MaxStamina, rates, multipliers), never ones that
// move during play (Health, Stamina).
import fs from 'node:fs';

export const AGID = /\b\d{3}-\d{3}-\d{3}\b/g;
const MARK = 0.0137; // size of the marker left on the canary stats
const isId = (s) => /^\d{3}-\d{3}-\d{3}$/.test(String(s));
const round = (n) => Math.round(n * 1e6) / 1e6;

const fmtHours = (ms) => `${Math.floor(ms / 3600e3)}h ${Math.floor((ms % 3600e3) / 60e3)}m`;

/** All AlderonIds mentioned in an RCON reply. */
export function alderonIdsIn(text) {
  return [...new Set(String(text ?? '').match(AGID) ?? [])];
}

/** The value in a GetAttr reply ("Property maxhealth is 400."), or null. */
export function attrValueIn(reply) {
  const body = String(reply ?? '').replace(/^\s*\([^)]*\)\s*:?/, '');
  const m = /\bis\s+(-?\d+(?:\.\d+)?)/.exec(body);
  if (m) return Number(m[1]);
  if (/no player|incorrect|not exist|invalid|unknown/i.test(body)) return null;
  const nums = body.replace(AGID, ' ').match(/-?\d+(?:\.\d+)?/g);
  return nums ? Number(nums[nums.length - 1]) : null;
}

/** Players spawned into the map, from a PlayerInfoAll reply: [{ id, name, dino, growth }]. */
export function playersIn(reply) {
  const out = [];
  for (const line of String(reply ?? '').split(/\r?\n/)) {
    const m = /Name: (.*?) \/ AGID: (\d{3}-\d{3}-\d{3}) \/ Dinosaur: (.*?) \/ Role: (.*?) \/.*?Growth: (-?[\d.]+)/.exec(line);
    if (m && m[3].trim() !== '-') out.push({ name: m[1], id: m[2], dino: m[3], role: m[4].trim(), growth: Number(m[5]) });
  }
  return out;
}

// Case-insensitive field lookup, since webhook field names vary (CharacterID / CharacterId).
const field = (o, name) => {
  const k = Object.keys(o ?? {}).find((x) => x.toLowerCase() === String(name).toLowerCase());
  return k === undefined ? undefined : o[k];
};

/**
 * Roll one stage's inherits. Pure given `random`.
 * stage: { pick: number | "all", pool: [{ attribute, amount } | { attribute, min, max, step } | { attribute, tiers: [5, 10, 15] }, weight?] }
 * Returns [{ attribute, amount }] or, for tiered entries, [{ attribute, percent, tier }].
 */
export function rollStage(stage, random = Math.random) {
  const pool = [...(stage.pool ?? [])];
  const want = stage.pick === 'all' ? pool.length : Math.min(stage.pick ?? 1, pool.length);
  const picks = [];
  while (picks.length < want) {
    const total = pool.reduce((s, o) => s + (o.weight ?? 1), 0);
    let r = random() * total;
    let i = pool.findIndex((o) => (r -= (o.weight ?? 1)) < 0);
    if (i < 0) i = pool.length - 1;
    const [o] = pool.splice(i, 1);
    if (o.tiers) {
      // Tiered inherit: "+1 / +2 / +3 Max Health", each tier a percentage of the creature's
      // own stat. tierWeights makes some tiers rarer; without it they are equally likely.
      const w = o.tierWeights ?? o.tiers.map(() => 1);
      let rt = random() * w.reduce((a, b) => a + b, 0);
      let ti = w.findIndex((x) => (rt -= x) < 0);
      if (ti < 0) ti = o.tiers.length - 1;
      picks.push({ attribute: o.attribute, percent: o.tiers[ti], tier: ti + 1 });
      continue;
    }
    let amount = o.amount;
    if (amount == null) {
      const step = o.step ?? (Number.isInteger(o.min) && Number.isInteger(o.max) ? 1 : 0.01);
      amount = o.min + Math.round((random() * (o.max - o.min)) / step) * step;
    }
    picks.push({ attribute: o.attribute, amount: round(amount) });
  }
  return picks;
}

export class Bonuses {
  /**
   * cfg: { stages, labels, caps, reapply: 'spawn' | 'change', adoption, unique, maxInherits }
   * tell(playerName, text): send the player a message (optional).
   */
  // hasPerk(alderonId): resolves true if the player currently holds the perk role (config: daily).
  constructor({ file, send, cfg = {}, log = () => {}, tell = async () => {}, random = Math.random, now = Date.now, hasPerk = async () => false }) {
    Object.assign(this, { file, send, log, tell, random, now, hasPerk });
    this.lastTick = null;
    this.cfg = { stages: [], labels: {}, caps: {}, reapply: 'change', adoption: true, unique: false, maxInherits: null, failMessage: null, nestReward: null, fresh: null, survival: null, master: null, daily: null, canaries: ['CombatWeight', 'MaxStamina'], ...cfg };
    this.cfg.stages = [...this.cfg.stages].sort((a, b) => a.growth - b.growth);
    // characters: cid -> { player, alderonId, name, dino, nested, stages[], bonuses{attr: total},
    //                      on{attr: {amount, base, value}}, fresh, log[] }
    // active: alderonId -> cid of the creature they are spawned in as
    // pendingNest: alderonId -> nest info, waiting for that player's hatchling to spawn
    this.state = { characters: {}, active: {}, pendingNest: {} };
    this.queue = Promise.resolve(); // one change at a time
    this.warned = new Set();
    this.load();
  }

  load() {
    try { this.state = { ...this.state, ...JSON.parse(fs.readFileSync(this.file, 'utf8')) }; }
    catch (e) { if (e.code !== 'ENOENT') throw new Error(`Cannot read ${this.file}: ${e.message}`); }
  }

  save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n');
    fs.renameSync(tmp, this.file);
  }

  #serial(fn) {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  label(attr) { return this.cfg.labels[attr] ?? attr; }
  describe(bonuses) { return Object.entries(bonuses).map(([a, n]) => `${this.label(a)} ${n}`).join(', '); }
  // showPercent: false keeps the size of a tier secret from players ("+2 Max Health").
  tierText(attr, tier, percent, full = this.cfg.showPercent !== false) { return `+${tier} ${this.label(attr)}${full ? ` (+${percent}%)` : ''}`; }
  /** Everything permanent on a creature, as text: tiered inherits first, then flat bonuses. */
  inherits(c, full) {
    const tiered = Object.entries(c.percent ?? {}).map(([a, p]) => this.tierText(a, c.tier?.[a] ?? '?', p, full));
    return [...tiered, this.describe(c.bonuses)].filter(Boolean).join(', ');
  }

  #char(cid, body) {
    const c = (this.state.characters[cid] ??= { stages: [], inherited: [], bonuses: {}, on: {}, log: [], firstSeen: this.now() });
    if (body) {
      c.player = field(body, 'PlayerName') ?? c.player;
      c.alderonId = field(body, 'PlayerAlderonId') ?? c.alderonId;
      c.name = field(body, 'CharacterName') ?? c.name;
      c.dino = field(body, 'DinosaurType') ?? c.dino;
    }
    return c;
  }

  /** The creature a player is spawned in as, or null. */
  current(id) {
    const cid = this.state.active[id];
    return cid ? { cid, c: this.state.characters[cid] } : null;
  }

  async read(id, attr) { return attrValueIn(await this.send(`getattr ${id} ${attr}`)); }

  async resolve(nameOrId) {
    if (isId(nameOrId)) return String(nameOrId);
    return alderonIdsIn(await this.send(`playerinfo ${nameOrId}`))[0] ?? null;
  }

  // ---- events ---------------------------------------------------------------------

  /** Feed every webhook here. Returns a promise that settles when it has been handled. */
  onEvent(type, body) {
    return this.#serial(async () => {
      const t = String(type).toLowerCase();
      const id = field(body, 'PlayerAlderonId') ?? field(body, 'AlderonId');
      const cid = field(body, 'CharacterID');
      let growth = Number(field(body, 'DinosaurGrowth'));

      if (t === 'playerjoinnest') return this.#joinedNest(body);
      if (t === 'playerquestcomplete' && isId(id)) await this.#quest(id, body).catch((e) => this.log(`quests: failed for ${id}: ${e.message}`));
      if ((t === 'playerleave' || t === 'playerlogout') && isId(id)) {
        // Death ends the creature's survival streak.
        const dead = cid && this.state.characters[cid];
        if (dead && field(body, 'FromDeath') === true) {
          if (dead.aliveMs) this.log(`survival: ${dead.name} (${dead.player}) died after ${fmtHours(dead.aliveMs)}`);
          dead.aliveMs = 0;
          dead.survivedCount = 0;
          dead.life = {};
        }
        delete this.state.active[id];
        return this.save();
      }
      if (!isId(id) || !cid) return;
      // The growth in a webhook can be wrong (seen live: 0.25 reported for a hatchling at 0.15,
      // and 1.00 for a creature at 0.21), so ask the game when the player is there to ask.
      const live = await this.read(id, 'Growth').catch(() => null);
      if (live != null) growth = live;

      if (t === 'playerrespawn') {
        this.state.active[id] = cid;
        const c = this.#char(cid, body);
        c.fresh = true; // a newly spawned dinosaur has the game's own stats
        c.quiet = false;
        c.failTold = false;
        const nest = this.state.pendingNest[id];
        if (nest && this.#isNewborn(growth)) {
          await this.#rebirth(id, c, nest);
          delete this.state.pendingNest[id];
          this.log(`bonus: ${c.name ?? cid} (${c.player}) is a nested hatchling`);
        }
        this.save();
      }
      if (t === 'playerrespawn') await this.#daily(id, cid).catch((e) => this.log(`daily: failed for ${id}: ${e.message}`));
      // Any event that reports this creature's growth can move it to the next stage.
      if (this.state.active[id] === cid && Number.isFinite(growth)) await this.#refresh(id, growth);
    });
  }

  #isNewborn(growth) {
    const next = this.cfg.stages.find((s) => s.growth > 0)?.growth ?? 0.25;
    return !Number.isFinite(growth) || growth < next;
  }

  async #joinedNest(body) {
    const type = field(body, 'InviteType') ?? 'Baby';
    const child = field(body, 'ChildAlderonId') ?? field(body, 'PlayerAlderonId');
    if (!isId(child)) return;
    await this.#rewardParent(body, type, child).catch((e) => this.log(`nest: parent reward failed: ${e.message}`));
    if (!this.cfg.adoption && /adopt/i.test(type)) return;
    const nest = { at: new Date().toISOString(), type, parent: field(body, 'ParentName'), parentId: field(body, 'ParentAlderonId') };
    // Which of the parent's creatures laid the nest (the one they are on right now).
    if (nest.parentId && this.state.active[nest.parentId]) nest.parentCid = this.state.active[nest.parentId];
    // If the webhook is about the child's own creature we know which one it is; otherwise
    // wait for that player's next hatchling to spawn.
    const cid = field(body, 'PlayerAlderonId') === child ? field(body, 'CharacterID') : null;
    if (cid) {
      const c = this.#char(cid, body);
      await this.#rebirth(child, c, nest);
      this.log(`bonus: ${c.name ?? cid} (${c.player}) hatched from ${nest.parent ?? 'a'} nest`);
    } else {
      this.state.pendingNest[child] = nest;
    }
    this.save();
  }

  // Marks for the nest owner each time a player joins their nest (config: nestReward).
  // pairCooldownHours stops two players farming it by re-nesting the same child.
  async #rewardParent(body, type, child) {
    const r = this.cfg.nestReward;
    const parent = field(body, 'ParentAlderonId') ?? field(body, 'InviterPlayerAlderonId');
    if (!r?.marks || !isId(parent) || parent === child) return;
    if (!r.adoption && /adopt/i.test(type)) return;
    const paid = (this.state.nestRewards ??= {});
    const key = `${parent}|${child}`;
    const waitMs = (r.pairCooldownHours ?? 0) * 3600e3;
    if (paid[key] && Date.now() - Date.parse(paid[key]) < waitMs) {
      return this.log(`nest: no marks for ${parent}, ${child} already hatched from their nest recently`);
    }
    const reply = String(await this.send(`addmarks ${parent} ${r.marks}`));
    if (/no player|incorrect|not exist/i.test(reply)) return this.log(`nest: could not give marks to ${parent}: ${reply.trim()}`);
    paid[key] = new Date().toISOString();
    this.save();
    const parentName = field(body, 'ParentName') ?? field(body, 'InviterPlayerName');
    const childName = field(body, 'ChildName') ?? field(body, 'BabyPlayerName') ?? 'A player';
    this.log(`nest: ${parentName ?? parent} got ${r.marks} marks, ${childName} joined their nest (${type})`);
    if (parentName && r.message !== false) {
      const text = (r.message ?? '{child} hatched from your nest! You earned {marks} Marks.').replace('{child}', childName).replace('{marks}', r.marks);
      await this.tell(parentName, text).catch(() => {});
    }
  }

  // Hatching from a nest starts a creature over. Seen on a live server: the game re-uses
  // the same CharacterID when an existing creature is hatched again, so "a new hatchling" is
  // not a new record. Everything the creature had earned is dropped (inherits, stage history,
  // survival streak) and it begins again as a nested hatchling with fresh rolls.
  async #rebirth(id, c, nest) {
    await this.#strip(id, c);
    if (c.stages.length || Object.keys(c.bonuses).length) c.log.push({ at: new Date().toISOString(), why: 'hatched again, previous inherits dropped', had: { ...c.bonuses, ...Object.fromEntries(Object.entries(c.percent ?? {}).map(([k, v]) => [`${k}%`, v])) } });
    Object.assign(c, { bonuses: {}, percent: {}, tier: {}, on: {}, stages: [], inherited: [], life: {}, aliveMs: 0, survivedCount: 0, quests: 0, masterPaid: null, freshPlan: null, nested: nest });
  }

  // ---- stages and applying --------------------------------------------------------

  /** Award any growth stages this creature has reached, then make sure its bonuses are on. */
  refresh(id, growth) { return this.#serial(() => this.#refresh(id, growth)); }

  async #refresh(id, growth) {
    const cur = this.current(id);
    if (!cur?.c) return;
    const { c } = cur;
    this.#planFresh(c, growth);
    // A fresh spawn dealt no inherits is told so, once.
    if (c.freshPlan && !c.freshPlan.length && !c.nested && !c.noneTold && this.cfg.fresh?.noneText && c.player) {
      try { await this.tell(c.player, this.cfg.fresh.noneText); c.noneTold = true; this.save(); } catch {}
    }
    if ((c.nested || c.freshPlan?.length) && Number.isFinite(growth)) {
      for (const stage of this.cfg.stages) {
        if (growth + 1e-6 < stage.growth || c.stages.includes(stage.name)) continue;
        // A fresh spawn only rolls at the stages picked for it; a nested creature rolls at all.
        if (!c.nested && !c.freshPlan.includes(stage.name)) continue;
        // unique: never roll a stat this creature has already inherited.
        // maxInherits: stop rolling once the creature has that many inherits.
        const had = (c.inherited ??= []);
        const pool = (stage.pool ?? []).filter((o) => !this.cfg.unique || !had.includes(o.attribute));
        const limit = c.nested ? this.cfg.maxInherits : this.cfg.fresh.inherits;
        const room = limit == null ? Infinity : Math.max(0, limit - had.length);
        // chance: a stage that only pays out some of the time (0.25 = one creature in four).
        const lucky = stage.chance == null || this.random() < stage.chance;
        const want = lucky ? Math.min(stage.pick === 'all' ? pool.length : (stage.pick ?? 1), room) : 0;
        const picks = rollStage({ pool, pick: want }, this.random).map((p) => {
          if (p.percent == null) return { ...p, amount: this.#grant(c, p.attribute, p.amount) };
          (c.percent ??= {})[p.attribute] = p.percent;
          (c.tier ??= {})[p.attribute] = p.tier;
          return p;
        }).filter((p) => p.amount || p.percent);
        had.push(...picks.map((p) => p.attribute));
        c.stages.push(stage.name);
        c.log.push({ at: new Date().toISOString(), why: stage.name, picks });
        this.save();
        const got = picks.map((p) => (p.percent != null ? this.tierText(p.attribute, p.tier, p.percent) : `${this.label(p.attribute)} ${p.amount}`)).join(', ');
        this.log(`bonus: ${c.name} (${c.player}) reached ${stage.name}: ${got || 'nothing'}`);
        if (!lucky && stage.failText && c.player) await this.tell(c.player, stage.failText).catch(() => {});
        if (got && c.player) await this.tell(c.player, `${c.name} ${stage.text ?? `reached ${stage.name} and inherited`} ${got}`).catch(() => {});
      }
    }
    try {
      if (await this.#apply(id, c)) await this.#applyFailed(c);
    } catch (e) {
      await this.#applyFailed(c); // e.g. the RCON connection dropped part-way
      throw e;
    }
  }

  // Fresh spawns (config: fresh). The first time a creature that is not nested is seen, and
  // only if it is still young (growth <= fresh.maxGrowth), pick at random which growth stages
  // will give it an inherit: `fresh.inherits` of the guaranteed stages. Older creatures, and
  // any seen before this was switched on at a higher growth, get nothing. If the creature
  // later turns out to be nested, the nested rules take over for the stages it hasn't rolled.
  #planFresh(c, growth) {
    const f = this.cfg.fresh;
    if (!f?.inherits || c.nested || c.freshPlan !== undefined || !Number.isFinite(growth)) return;
    // fresh.stages limits which stages can be picked; fresh.min makes the number random
    // (min..inherits, each equally likely) instead of always `inherits`.
    const names = this.cfg.stages.filter((s) => s.chance == null && (!f.stages || f.stages.includes(s.name))).map((s) => s.name);
    c.freshPlan = null;
    if (growth <= (f.maxGrowth ?? 0.3)) {
      const min = Math.min(f.min ?? f.inherits, f.inherits);
      let count = min + Math.floor(this.random() * (f.inherits - min + 1));
      if (f.odds?.length) {
        // fresh.odds: weights for getting 0, 1, 2, ... inherits. They need not add up to 100.
        let r = this.random() * f.odds.reduce((a, b) => a + b, 0);
        count = f.odds.findIndex((w) => (r -= w) < 0);
        if (count < 0) count = f.odds.length - 1;
      }
      count = Math.min(count, names.length);
      c.freshPlan = [];
      while (c.freshPlan.length < count) {
        c.freshPlan.push(names.splice(Math.floor(this.random() * names.length), 1)[0]);
      }
      this.log(`bonus: ${c.name} (${c.player}) is a fresh spawn, inherits at ${c.freshPlan.join(', ') || 'no stage'}`);
    }
    this.save();
  }

  // Tell the player, once per spawn, that their bonuses could not be put back. If the
  // message itself can't be sent (connection down) it is tried again on the next check.
  async #applyFailed(c) {
    if (c.failTold || !this.cfg.failMessage || !c.player) return;
    try { await this.tell(c.player, this.cfg.failMessage); c.failTold = true; this.save(); } catch {}
  }

  // Add to a creature's stored total, respecting caps. Returns the amount actually added.
  #grant(c, attr, amount) {
    const cap = this.cfg.caps[attr];
    const had = c.bonuses[attr] ?? 0;
    const total = cap != null ? Math.min(had + amount, cap) : had + amount;
    if (total === had) return 0;
    c.bonuses[attr] = round(total);
    return round(total - had);
  }

  // ---- putting bonuses on the live dinosaur ----------------------------------------
  //
  // What a live server taught us:
  //   - GetAttr returns the stat as it is right now, and for several stats (heal rates,
  //     recovery rates) the game multiplies it by what the creature is doing: a bleed heal
  //     rate reads a quarter of its usual value while the creature runs. ModAttr and SetAttr
  //     change the underlying value, before that multiplier.
  //   - Whenever the game rebuilds a dinosaur (spawn, every growth tick) all stats go back to
  //     their own values and everything ModAttr added is gone.
  //
  // So a stat's value can't tell us whether our bonus is still on it. Instead the bot leaves
  // two tiny markers (+0.0137) on stats that never move in play (config: canaries). Markers
  // still there = nothing was rebuilt = leave every stat alone, apart from adding anything
  // newly earned. Both markers gone = the dinosaur was rebuilt = add every bonus once and put
  // the markers back. One marker changed on its own is treated as a buff, not a rebuild.
  //
  // Percentages are of the creature's resting value. To get that while a multiplier is
  // active, the bot adds the bonus worked out from the current reading, sees how much the
  // reading actually moved, and from that ratio knows the multiplier and corrects the amount.

  // true = rebuilt (or never marked), false = untouched, null = could not tell.
  async #rebuilt(id, c) {
    if (!c.canary) return true;
    let changed = 0;
    for (const [attr, was] of Object.entries(c.canary)) {
      const cur = await this.read(id, attr);
      if (cur == null) return null;
      if (Math.abs(cur - was) > MARK / 3) changed++;
    }
    return changed === Object.keys(c.canary).length;
  }

  async #mark(id, c) {
    c.canary = {};
    for (const attr of this.cfg.canaries) {
      await this.send(`modattr ${id} ${attr} ${MARK}`);
      const v = await this.read(id, attr);
      if (v != null) c.canary[attr] = v;
    }
    if (!Object.keys(c.canary).length) c.canary = null;
  }

  // Returns true if any bonus could not be put on.
  async #apply(id, c) {
    const totals = Object.entries(this.#totals(c)).filter(([, t]) => t.flat || t.pct);
    if (!totals.length) { if (c.canary || Object.keys(c.on ?? {}).length) { c.canary = null; c.on = {}; this.save(); } return false; }
    const rebuilt = await this.#rebuilt(id, c);
    if (rebuilt === null) { this.#warn(`${id}|canary`, `bonus: can't read ${c.player ?? id}'s stats right now`); return true; }
    if (rebuilt) c.on = {};
    let failed = false;
    for (const [attr, t] of totals) {
      const on = c.on[attr];
      if (on) {
        // Still on from before: only add what has been earned since.
        const total = round(t.flat + (on.base * t.pct) / 100);
        const add = round(total - on.amount);
        if (Math.abs(add) < 1e-9) continue;
        await this.send(`modattr ${id} ${attr} ${add}`);
        on.amount = total;
        this.log(`bonus: ${c.name} (${c.player}) ${attr} +${add} more, now +${total}`);
        continue;
      }
      const before = await this.read(id, attr);
      if (before == null) { this.#warn(`${id}|${attr}`, `bonus: can't read ${attr} for ${c.player ?? id}`); failed = true; continue; }
      let total = round(t.flat + (before * t.pct) / 100);
      let base = before;
      if (!total) continue;
      await this.send(`modattr ${id} ${attr} ${total}`);
      const after = await this.read(id, attr);
      if (after == null || Math.abs(after - before) < Math.abs(total) * 1e-3) {
        this.log(`bonus: ModAttr ${attr} ${total} had no effect for ${c.name} (now ${after ?? 'unreadable'})`);
        failed = true;
        continue;
      }
      // The reading moved by (what we added) x (the game's current multiplier), which tells
      // us the stat's real underlying value.
      const mult = (after - before) / total;
      if (mult > 0.02 && mult < 50 && Math.abs(mult - 1) > 0.02) {
        base = before / mult;
        const exact = round(t.flat + (base * t.pct) / 100);
        if (Math.abs(exact - total) > 1e-9) await this.send(`modattr ${id} ${attr} ${round(exact - total)}`);
        total = exact;
      }
      c.on[attr] = { amount: total, base: round(base) };
      if (!c.quiet) this.log(`bonus: ${c.name} (${c.player}) ${attr} +${total} (was ${round(base)})`);
    }
    if (rebuilt) await this.#mark(id, c);
    c.quiet = true; // a growing creature is rebuilt about once a minute; log the first time only
    c.fresh = false;
    this.save();
    return failed;
  }

  // Take everything the bot added off the live dinosaur (if it is still on).
  async #strip(id, c) {
    if (!Object.keys(c.on ?? {}).length) return;
    if ((await this.#rebuilt(id, c).catch(() => null)) === false) {
      // Put each stat back to the value it had before the bonus. (SetAttr, because the game
      // refuses to lower some stats with a negative ModAttr: MaxHealth -70 came back as +1.)
      for (const [attr, on] of Object.entries(c.on)) await this.send(`setattr ${id} ${attr} ${on.base}`).catch(() => {});
    }
    c.on = {};
  }

  // Everything that should be on the creature: permanent bonuses (inherits, admin grants)
  // plus what it has earned this life by surviving, which is lost when it dies.
  #totals(c) {
    const t = {};
    const slot = (attr) => (t[attr] ??= { flat: 0, pct: 0 });
    for (const [attr, n] of Object.entries(c.bonuses)) slot(attr).flat = round(slot(attr).flat + n);
    for (const [attr, n] of Object.entries(c.life ?? {})) slot(attr).flat = round(slot(attr).flat + n);
    for (const [attr, p] of Object.entries(c.percent ?? {})) slot(attr).pct += p;
    return t;
  }

  #warn(key, msg) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.log(msg);
  }

  /** Check everyone who is spawned in: growth stages, missing bonuses, survival time. */
  async sweep() {
    // Time since the last check counts as survived. A long gap (bot or RCON down) only
    // counts for a minute, so nobody is paid for time we could not see.
    const t = this.now();
    const dt = this.lastTick == null ? 0 : Math.max(0, Math.min(t - this.lastTick, 60000));
    this.lastTick = t;
    if (!Object.keys(this.state.active).length) return;
    const online = playersIn(await this.send('playerinfoall'));
    for (const p of online) {
      if (!this.state.active[p.id]) continue;
      await this.refresh(p.id, p.growth).catch((e) => this.log(`bonus: check failed for ${p.name}: ${e.message}`));
      await this.#serial(() => this.#survive(p, dt)).catch((e) => this.log(`survival: failed for ${p.name}: ${e.message}`));
    }
    if (this.cfg.survival && online.length) this.save();
  }

  // ---- daily marks for a perk role (config: daily) -----------------------------------
  // daily: { marks, hours, message }. A player who holds the perk role gets a window of
  // `hours` starting when they first spawn in. During that window every creature they
  // already owned when it started is paid `marks` once, when they spawn in as it (marks
  // belong to the creature, and can only be given to the one being played). A creature
  // made after the window started has to wait for the next window.
  async #daily(id, cid) {
    const d = this.cfg.daily;
    const c = this.state.characters[cid];
    if (!d?.marks || !c || !(await this.hasPerk(id))) return;
    const t = this.now();
    const all = (this.state.daily ??= {});
    let w = all[id];
    if (!w || t - w.start >= (d.hours ?? 24) * 3600e3) w = all[id] = { start: t, paid: [] };
    if (w.paid.includes(cid)) return;
    if ((c.firstSeen ?? 0) > w.start) {
      const mins = Math.ceil((w.start + (d.hours ?? 24) * 3600e3 - t) / 60000);
      this.log(`daily: ${c.name} (${c.player}) is a new creature, no marks until the next window in ${Math.floor(mins / 60)}h ${mins % 60}m`);
      return this.save();
    }
    const reply = String(await this.send(`addmarks ${id} ${d.marks}`));
    if (/no player|incorrect|not exist/i.test(reply)) return this.log(`daily: could not pay ${c.player}: ${reply.trim()}`);
    w.paid.push(cid);
    this.save();
    this.log(`daily: ${c.name} (${c.player}) received ${d.marks} marks`);
    if (c.player) await this.tell(c.player, (d.message ?? 'Daily reward: {name} received {marks} Marks.').replace('{name}', c.name ?? 'your creature').replace('{marks}', d.marks)).catch(() => {});
  }

  // ---- master role (config: master) ------------------------------------------------
  // Earned per creature: it must have survived `hours` without dying AND completed `quests`
  // quests itself. The quest count belongs to the creature and survives death; the survival
  // clock does not. When both are met the player is promoted to `role` and paid `marks`
  // while on that creature (marks in this game belong to the creature). Paid once per
  // creature; a creature hatched again starts over.
  async #quest(id, body) {
    const m = this.cfg.master;
    const cid = field(body, 'CharacterID');
    if (!m?.quests || !cid) return;
    const c = this.#char(cid, body);
    c.quests = (c.quests ?? 0) + 1;
    this.save();
    if (this.state.active[id] !== cid) return;
    const p = playersIn(await this.send(`playerinfo ${id}`))[0];
    if (p) await this.#master(p, c);
  }

  async #master(p, c) {
    const m = this.cfg.master;
    if (!m || (c.aliveMs ?? 0) < m.hours * 3600e3 || (c.quests ?? 0) < m.quests) return;
    if (!c.masterPaid) {
      if (m.marks) {
        const reply = String(await this.send(`addmarks ${p.id} ${m.marks}`));
        if (/no player|incorrect|not exist/i.test(reply)) return this.log(`master: could not pay ${p.name}: ${reply.trim()}`);
      }
      c.masterPaid = new Date().toISOString();
      (this.state.masters ??= {})[p.id] = c.masterPaid; // the player has earned the role, whatever they hold now
      this.save();
      this.log(`master: ${c.name} (${p.name}) survived ${m.hours}h with ${c.quests} quests${m.marks ? `, paid ${m.marks} marks` : ''}`);
      await this.tell(p.name, `Achievement complete: ${m.role}! ${c.name} survived ${m.hours} hours and completed ${m.quests} quests.${m.marks ? ` You earned ${m.marks} Marks.` : ''}`).catch(() => {});
    }
    // The role: only over no role or a listed lower one, never over staff. Tried again on
    // later checks if it could not be given (for example the role does not exist yet).
    if (!m.role || p.role === m.role || !(p.role === 'None' || p.role === '' || (m.replaces ?? []).includes(p.role))) return;
    const r = String(await this.send(`promote ${p.id} ${m.role}`));
    if (!/has been promoted/i.test(r)) return this.#warn(`master|${p.id}`, `master: could not promote ${p.name} to ${m.role}: ${r.trim() || '(no reply)'}`);
    p.role = m.role;
    this.log(`master: ${p.name} promoted to ${m.role}`);
    await this.tell(p.name, `You are now a ${m.role}!`).catch(() => {});
  }

  /** `.quests`: the current creature's progress towards the master role. */
  questProgress(id) {
    const m = this.cfg.master;
    const c = id && this.current(id)?.c;
    if (!m) return 'Quest rewards are switched off.';
    if (!c) return 'Spawn in first, then try again.';
    if (c.masterPaid) return `${c.name} has earned ${m.role}.`;
    return `${c.name} - ${Math.min(c.quests ?? 0, m.quests)} of ${m.quests} quests, survived ${fmtHours(c.aliveMs ?? 0)} of ${m.hours}h towards ${m.role}.`;
  }

  // ---- survival rewards (config: survival) -----------------------------------------
  // A creature's clock runs while it is spawned in and resets when it dies. At firstHours,
  // and every everyHours after (up to maxHours if set), it earns `marks` and/or `amount` more
  // of `attribute`. The stat bonus lasts for this life only. The role is given at roleHours,
  // unless the player already holds a different role.
  async #survive(p, dt) {
    const sv = this.cfg.survival;
    const c = this.current(p.id)?.c;
    if (!c) return;
    c.aliveMs = (c.aliveMs ?? 0) + dt; // the clock runs whether or not survival rewards are on
    await this.#master(p, c);
    if (!sv) return;
    let earned = false;
    for (;;) {
      const hours = sv.firstHours + (c.survivedCount ?? 0) * sv.everyHours;
      if (c.aliveMs < hours * 3600e3 || (sv.maxHours != null && hours > sv.maxHours)) break;
      // maxBonus: the most of the stat a creature can hold from surviving. Once it is there
      // (and no marks are being paid) there is nothing more to give.
      const capped = sv.maxBonus != null && (c.life?.[sv.attribute] ?? 0) >= sv.maxBonus - 1e-9;
      if (capped && !sv.marks) break;
      const parts = [];
      if (sv.marks) {
        const reply = String(await this.send(`addmarks ${p.id} ${sv.marks}`));
        if (/no player|incorrect|not exist/i.test(reply)) { this.log(`survival: could not pay ${p.name}: ${reply.trim()}`); break; }
        parts.push(`You earned ${sv.marks} Marks.`);
      }
      if (sv.attribute && sv.amount && !capped) {
        const life = (c.life ??= {});
        life[sv.attribute] = round(Math.min((life[sv.attribute] ?? 0) + sv.amount, sv.maxBonus ?? Infinity));
        parts.push(sv.text ? sv.text.replace('{total}', round(life[sv.attribute] * (sv.textScale ?? 1))) : `${this.label(sv.attribute)} +${sv.amount}, now +${life[sv.attribute]}.`);
        earned = true;
      }
      c.survivedCount = (c.survivedCount ?? 0) + 1;
      this.save();
      this.log(`survival: ${c.name} (${p.name}) reached ${hours}h. ${parts.join(' ')}`);
      await this.tell(p.name, `${c.name} has survived ${hours} ${hours === 1 ? 'hour' : 'hours'}! ${parts.join(' ')}`).catch(() => {});
    }
    if (earned && await this.#apply(p.id, c)) await this.#applyFailed(c);
    // The role has its own clock, separate from the stat rewards.
    const roleAt = sv.roleHours ?? sv.firstHours;
    if (sv.role && c.aliveMs >= roleAt * 3600e3 && p.role !== sv.role && (p.role === 'None' || p.role === '')) {
      const r = String(await this.send(`promote ${p.id} ${sv.role}`));
      if (/no player|incorrect|not exist|invalid/i.test(r)) return this.#warn(`promote|${p.id}`, `survival: could not promote ${p.name} to ${sv.role}: ${r.trim()}`);
      p.role = sv.role;
      this.log(`survival: ${p.name} promoted to ${sv.role} (${c.name}, ${roleAt}h)`);
      await this.tell(p.name, `${c.name} has survived ${roleAt} hours! You are now a ${sv.role}!`).catch(() => {});
    }
  }

  /** `.survival`: how long the caller's creature has lasted and when the next reward is. */
  survival(id) {
    const sv = this.cfg.survival;
    const c = id && this.current(id)?.c;
    if (!sv) return 'Survival rewards are switched off.';
    if (!c) return 'Spawn in first, then try again.';
    const next = sv.firstHours + (c.survivedCount ?? 0) * sv.everyHours;
    const capped = sv.maxBonus != null && !sv.marks && (c.life?.[sv.attribute] ?? 0) >= sv.maxBonus - 1e-9;
    const more = capped ? 'Survival bonus is at its maximum.' : sv.maxHours != null && next > sv.maxHours ? 'No more rewards for this life.' : `Next reward at ${next}h.`;
    const life = this.describe(c.life ?? {});
    return `${c.name} has survived ${fmtHours(c.aliveMs ?? 0)}. ${life ? `Survival bonus - ${life}. ` : ''}${more}`;
  }

  // ---- chat commands --------------------------------------------------------------

  /** `.inherit`: what the caller's current creature has. */
  mine(id) {
    const cur = id && this.current(id);
    if (!cur?.c) return 'Spawn in first, then try again.';
    const { c } = cur;
    const list = this.inherits(c);
    return list ? `${c.name} has inherited ${list}` : `${c.name} has no inherited bonuses${c.nested ? ' yet' : ''}.`;
  }

  // ---- re-rolling one inherit (used by the shop) -----------------------------------

  /** The tiered inherits on the caller's current creature, in `.inherit` order: [{ attribute, text }]. */
  rerollable(id) {
    const c = id && this.current(id)?.c;
    if (!c) return null;
    return Object.entries(c.percent ?? {}).map(([a, p]) => ({ attribute: a, text: this.tierText(a, c.tier?.[a] ?? '?', p) }));
  }

  /**
   * Swap inherit number `n` (1-based, `.inherit` order) on the caller's current creature for
   * a new random one: a stat the creature does not hold, at a freshly rolled tier.
   * Returns { ok, message, was, now }.
   */
  reroll(id, n) {
    return this.#serial(async () => {
      const c = id && this.current(id)?.c;
      const list = this.rerollable(id);
      if (!c || !list) return { ok: false, message: 'Spawn in first, then try again.' };
      const old = list[n - 1];
      if (!old) return { ok: false, message: list.length ? `Pick a number from 1 to ${list.length}.` : `${c.name} has no inherits to re-roll.` };
      // Every tiered stat any stage can give, minus the ones this creature holds (the one
      // being replaced included, so a re-roll always changes the stat).
      const seen = new Set(Object.keys(c.percent));
      const pool = [];
      for (const st of this.cfg.stages) for (const o of st.pool ?? []) if (o.tiers && !seen.has(o.attribute)) { seen.add(o.attribute); pool.push(o); }
      const [pick] = rollStage({ pool, pick: 1 }, this.random);
      if (!pick) return { ok: false, message: 'There is no other inherit left to roll.' };
      await this.#strip(id, c); // stats back to their own values; #apply below puts the new set on
      const percent = {}; const tier = {};
      for (const a of Object.keys(c.percent)) { // keep the order, so the numbers players see stay put
        const k = a === old.attribute ? pick.attribute : a;
        percent[k] = a === old.attribute ? pick.percent : c.percent[a];
        tier[k] = a === old.attribute ? pick.tier : c.tier?.[a];
      }
      c.percent = percent; c.tier = tier;
      c.inherited = (c.inherited ?? []).map((a) => (a === old.attribute ? pick.attribute : a));
      const now = this.tierText(pick.attribute, pick.tier, pick.percent);
      c.log.push({ at: new Date().toISOString(), why: 'reroll', was: old.attribute, picks: [pick] });
      c.quiet = false;
      this.save();
      this.log(`bonus: ${c.name} (${c.player}) re-rolled ${old.text} into ${now}`);
      const failed = await this.#apply(id, c).catch(() => true);
      if (failed) await this.#applyFailed(c);
      return { ok: true, was: old.text, now, name: c.name };
    });
  }

  /**
   * Admin: [attr, amount, ...player] | ["show", ...player] | ["clear", ...player] | ["nest", ...player]
   * Acts on the creature the player is spawned in as.
   */
  admin(args, { by, clean = (s) => s, usage = 'bonus' } = {}) {
    return this.#serial(async () => {
      const help = `Usage: ${usage} <stat> <amount> <player> | ${usage} show|clear|nest|questreset <player>`;
      const verb = (args[0] ?? '').toLowerCase();
      const simple = ['show', 'clear', 'nest', 'questreset'].includes(verb);
      const who = clean(args.slice(simple ? 1 : 2).join(' '));
      if (!verb || !who) return help;
      if (verb === 'questreset') {
        // Wipes the quest count of the creature the player is on, or of all their creatures
        // if they are not spawned in.
        const qid = await this.resolve(who);
        const mine = Object.values(this.state.characters).filter((x) => (qid ? x.alderonId === qid : x.player?.toLowerCase() === who.toLowerCase()));
        const cur = qid && this.current(qid)?.c;
        const targets = (cur ? [cur] : mine).filter((x) => x.quests);
        if (!targets.length) return `${who} has no quest progress.`;
        const had = targets.map((x) => `${x.name} ${x.quests}`).join(', ');
        for (const x of targets) x.quests = 0;
        this.save();
        this.log(`master: quest counts reset for ${who} (${had}) by ${by}`);
        return `Quest progress wiped for ${who} - ${had}. Roles and marks already earned are unchanged.`;
      }
      const id = await this.resolve(who);
      const cur = id && this.current(id);
      if (!cur?.c) return `${who} needs to be spawned in (seen since the bot started).`;
      const { c } = cur;

      if (verb === 'show') {
        return `${c.name} (${c.dino}) - ${this.inherits(c, true) || 'no bonuses'}. Nested - ${c.nested ? 'yes' : c.freshPlan ? 'no, fresh spawn' : 'no'}. Stages - ${c.stages.join(' ') || 'none'}`;
      }
      if (verb === 'nest') {
        c.nested ??= { at: new Date().toISOString(), type: 'Admin', parent: by };
        this.save();
        const p = playersIn(await this.send(`playerinfo ${id}`))[0];
        await this.#refresh(id, p?.growth);
        return `${c.name} is now a nested creature. ${this.mine(id)}`;
      }
      if (verb === 'clear') {
        await this.#strip(id, c);
        Object.assign(c, { bonuses: {}, percent: {}, tier: {}, on: {}, stages: [], inherited: [], nested: undefined, freshPlan: null });
        c.log.push({ at: new Date().toISOString(), why: `cleared by ${by}` });
        this.save();
        return `Cleared all bonuses on ${c.name}.`;
      }

      const attr = clean(args[0]);
      const amount = Number(args[1]);
      if (!attr || !Number.isFinite(amount) || amount <= 0) return help;
      if ((await this.read(id, attr)) == null) return `The server doesn't have a readable stat called ${attr} for ${who}.`;
      const added = this.#grant(c, attr, amount);
      if (!added) return `${c.name} is at the cap for ${this.label(attr)}.`;
      c.log.push({ at: new Date().toISOString(), why: `admin ${by ?? ''}`.trim(), picks: [{ attribute: attr, amount: added }] });
      await this.#apply(id, c);
      const ok = !!c.on[attr];
      return ok ? `${c.name} gained ${this.label(attr)} ${added}, permanently.` : `Saved ${this.label(attr)} ${added} for ${c.name}, but it didn't apply yet. Check the bot log.`;
    });
  }
}
