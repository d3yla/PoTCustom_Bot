// Family growth boost: a nested creature and the parent it hatched from both grow faster
// while they are close to each other.
//
// Every tick the bot looks at how much each of them grew since the last tick and adds a
// share of that on top (`ModAttr <id> Growth x`, which is exact for every species). So the
// boost follows whatever the creature really earned: passive growth, quests, storms.
//
// Measured on the live server: the game itself already gives a baby +3% passive growth next
// to its parent (`gameBabyBoost`), and the parent nothing. The bot tops the baby up so the
// total is `babyBoost`.
//
// config.family: { enabled, babyBoost, parentBoost, gameBabyBoost, rangeMeters, tickSec,
//                  maxPerMinute }
const line = /Name: (.*?) \/ AGID: (\d{3}-\d{3}-\d{3}) \/ Dinosaur: (.*?) \/.*?Growth: (-?[\d.]+) \/ Location: \(X=(-?[\d.]+) Y=(-?[\d.]+) Z=(-?[\d.]+)/;

/** Spawned-in players with their position (game units are centimetres). */
export function positionsIn(reply) {
  const out = [];
  for (const l of String(reply ?? '').split(/\r?\n/)) {
    const m = line.exec(l);
    if (m && m[3].trim() !== '-') out.push({ name: m[1], id: m[2], dino: m[3], growth: Number(m[4]), x: Number(m[5]), y: Number(m[6]), z: Number(m[7]) });
  }
  return out;
}

export class FamilyBoost {
  constructor({ send, bonuses, cfg = {}, log = () => {}, now = Date.now }) {
    Object.assign(this, { send, bonuses, log, now });
    this.cfg = { babyBoost: 0.1, parentBoost: 0.1, gameBabyBoost: 0.03, rangeMeters: 50, maxPerMinute: 0.02, ...cfg };
    this.last = new Map(); // alderonId -> { cid, growth (after anything we added), t }
    this.together = new Set(); // "babyId|parentId" pairs that were in range last tick, for the log
  }

  // The parent a player's current creature hatched from, if that parent is on the creature
  // that laid the nest (or, for nests from before that was recorded, on any creature).
  #parentOf(id) {
    const n = this.bonuses.current(id)?.c?.nested;
    if (!n?.parentId || n.parentId === id) return null;
    if (n.parentCid && this.bonuses.state.active[n.parentId] !== n.parentCid) return null;
    return n.parentId;
  }

  /** Call every tickSec. */
  async tick() {
    const t = this.now();
    const players = positionsIn(await this.send('playerinfoall'));
    const by = new Map(players.map((p) => [p.id, p]));
    // Who is boosted this tick, and by how much of their own growth.
    const share = new Map();
    const near = new Set();
    for (const baby of players) {
      const parent = by.get(this.#parentOf(baby.id));
      if (!parent) continue;
      const meters = Math.hypot(baby.x - parent.x, baby.y - parent.y, baby.z - parent.z) / 100;
      if (meters > this.cfg.rangeMeters) continue;
      const key = `${baby.id}|${parent.id}`;
      near.add(key);
      if (!this.together.has(key)) this.log(`family: ${baby.name} is with their parent ${parent.name} (${Math.round(meters)} m), growth boost on`);
      // The baby's measured growth already includes the game's own boost.
      share.set(baby.id, Math.max(share.get(baby.id) ?? 0, (1 + this.cfg.babyBoost) / (1 + this.cfg.gameBabyBoost) - 1));
      share.set(parent.id, Math.max(share.get(parent.id) ?? 0, this.cfg.parentBoost));
    }
    for (const key of this.together) if (!near.has(key)) this.log(`family: ${key.replace('|', ' and ')} are apart, growth boost off`);
    this.together = near;

    for (const p of players) {
      const cid = this.bonuses.state.active[p.id];
      const was = this.last.get(p.id);
      let growth = p.growth;
      const s = share.get(p.id);
      if (s > 0 && was && was.cid === cid && p.growth < 1) {
        const minutes = (t - was.t) / 60000;
        const gained = p.growth - was.growth;
        // Only ordinary growth is boosted: not a drop, not a jump from an admin command, and
        // not time the bot was not watching.
        if (gained > 0 && minutes > 0 && minutes <= 3 && gained <= this.cfg.maxPerMinute * minutes) {
          const add = Number(Math.min(gained * s, 1 - p.growth).toFixed(6));
          if (add > 0) {
            const r = String(await this.send(`modattr ${p.id} Growth ${add}`).catch((e) => `failed: ${e.message}`));
            if (/modified/i.test(r)) growth += add;
            else this.log(`family: could not add growth for ${p.name}: ${r.trim()}`);
          }
        }
      }
      this.last.set(p.id, { cid, growth, t });
    }
    for (const id of this.last.keys()) if (!by.has(id)) this.last.delete(id);
  }
}
