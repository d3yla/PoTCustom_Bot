// Marks shop with a token inventory.
//
//   .shop                    what is for sale
//   .buy <item>              buy one token with the Marks of the creature being played; it goes
//                            into the player's inventory (Marks belong to creatures, tokens to
//                            the player)
//   .buy <item> <choice>     buy one and use it straight away, e.g. `.buy reroll 4`
//   .use <item> [choice]     use a token from the inventory
//   .inv                     the inventory
//
// Only players linked to Discord have an inventory. It holds `maxItems` tokens in total.
// A cooldown is server-wide and starts when a token is USED, so tokens can be bought and
// stored during it. A token is only taken once its effect has happened.
//
// Items (config.shop.items; leave one out to not sell it):
//   reroll:  { price }                  swap one inherit of the current creature for a new random one
//   weather: { price, cooldownMinutes, options, minMinutes, maxMinutes }
//                                       force a weather type for a random time, then let it go
//   any other key with `stormMinutes`: { price, cooldownMinutes, cooldownGroup, stormMinutes, label, announce }
//                                       start a Growth Storm of that length
//
// Weather tokens cannot be used during a Growth Storm, and `options` should not include the
// storm's own weather, or a weather token would start one.
import fs from 'node:fs';
import { playersIn } from './buffs.js';
import { weatherIn } from './storm.js';

const marksIn = (reply) => { const m = /Marks:\s*(-?\d+)/.exec(String(reply ?? '')); return m ? Number(m[1]) : null; };
const fill = (text, vars) => String(text).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
const span = (minutes) => {
  const h = Math.floor(minutes / 60); const m = minutes % 60;
  return [h && `${h} hour${h === 1 ? '' : 's'}`, (m || !h) && `${m} minute${m === 1 ? '' : 's'}`].filter(Boolean).join(' ');
};
const length = (minutes) => (minutes % 60 ? `${minutes} minute` : `${minutes / 60} hour`); // "a 30 minute storm"
const LABELS = { reroll: 'Reroll Token', weather: 'Weather Token' };

export class Shop {
  constructor({ send, bonuses = null, storm = null, announce = async () => {}, isLinked = () => true, file = null, cfg = {}, log = () => {}, now = Date.now, random = Math.random }) {
    Object.assign(this, { send, bonuses, storm, announce, isLinked, file, log, now, random });
    this.cfg = { command: 'shop', buyCommand: 'buy', useCommand: 'use', inventoryCommand: 'inv', prefix: '.', maxItems: 10, requireLinked: true, items: {}, ...cfg };
    // players: alderonId -> { name, items: { key: count } }; cooldowns: key -> when last used;
    // hold: { weather, until } while a weather token is in force.
    this.state = { players: {}, cooldowns: {}, hold: null };
    if (file && fs.existsSync(file)) this.state = { ...this.state, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
    this.busy = new Set(); // players with a purchase or use in progress
  }

  save() {
    if (!this.file) return;
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n');
    fs.renameSync(tmp, this.file);
  }

  /** The items on sale: [key, item]. Re-rolls need the inherit system, storm tokens the storm. */
  get items() {
    return Object.entries(this.cfg.items).filter(([k, it]) => it && (k === 'reroll' ? this.bonuses : k === 'weather' ? true : it.stormMinutes > 0 && this.storm));
  }
  label(key) { return this.cfg.items[key]?.label ?? LABELS[key] ?? `${this.cfg.items[key]?.stormMinutes} Storm Token`; }
  cmd(name, text) { return `${this.cfg.prefix}${this.cfg[`${name}Command`]}${text ? ` ${text}` : ''}`; }
  #key(word) {
    const w = String(word ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return this.items.map(([k]) => k).find((k) => k.toLowerCase() === w || this.label(k).toLowerCase().replace(/[^a-z0-9]/g, '').replace(/token$/, '') === w) ?? null;
  }
  count(id, key) { return this.state.players[id]?.items?.[key] ?? 0; }
  total(id) { return Object.values(this.state.players[id]?.items ?? {}).reduce((a, b) => a + b, 0); }
  #add(id, player, key, n) {
    const rec = this.state.players[id] ??= { name: player, items: {} };
    rec.name = player;
    rec.items[key] = (rec.items[key] ?? 0) + n;
    if (rec.items[key] <= 0) delete rec.items[key];
    this.save();
  }

  /** `.shop` */
  list() {
    const items = this.items.map(([k, it]) => `${this.label(k)} ${it.price} Marks (${this.cmd('buy', k)})`);
    return items.length ? `Shop - ${items.join(', ')}. Tokens go to your inventory (${this.cmd('inventory')}); use one with ${this.cmd('use', '<item>')}.` : 'The shop has nothing for sale right now.';
  }

  /** `.inv` */
  inventory(id) {
    if (this.cfg.requireLinked && !this.isLinked(id)) return `Link your account to Discord first to get an inventory.`;
    const held = Object.entries(this.state.players[id]?.items ?? {}).filter(([k, n]) => n > 0 && this.cfg.items[k]);
    if (!held.length) return `Your inventory is empty (0/${this.cfg.maxItems}). ${this.cmd('shop')} shows what you can buy.`;
    return `Inventory (${this.total(id)}/${this.cfg.maxItems}): ${held.map(([k, n]) => `${n} ${this.label(k)}`).join(', ')}. Use one with ${this.cmd('use', '<item>')}.`;
  }

  async #locked(id, fn) {
    if (!id) return 'Could not read your AlderonID.';
    if (this.cfg.requireLinked && !this.isLinked(id)) return 'Link your account to Discord first to use the shop.';
    if (this.busy.has(id)) return 'Your last purchase is still going through.';
    this.busy.add(id);
    try { return await fn(); } finally { this.busy.delete(id); }
  }

  /** `.buy <item> [choice]`. Returns the reply for the player. */
  async purchase(args, { id, player }) {
    if (!args[0]) return this.list();
    return this.#locked(id, async () => {
      const key = this.#key(args[0]);
      if (!key) return `The shop does not sell that. ${this.list()}`;
      const it = this.cfg.items[key];
      if (this.total(id) >= this.cfg.maxItems) return `Your inventory is full (${this.total(id)}/${this.cfg.maxItems}). Use a token first with ${this.cmd('use', '<item>')}.`;
      const no = await this.#charge(id, it.price);
      if (no) return no;
      this.#add(id, player, key, 1);
      this.log(`shop: ${player} (${id}) paid ${it.price} marks for a ${this.label(key)} (now holds ${this.count(id, key)})`);
      const bought = `Bought a ${this.label(key)} for ${it.price} Marks.`;
      if (args[1] == null) return `${bought} You hold ${this.count(id, key)} (inventory ${this.total(id)}/${this.cfg.maxItems}). Use it with ${this.cmd('use', key)}.`;
      const res = await this.#use(key, args[1], id, player);
      return res.ok ? `${bought} ${res.text}` : `${bought} It is in your inventory. ${res.text}`;
    });
  }

  /** `.use <item> [choice]`. */
  async use(args, { id, player }) {
    if (!args[0]) return this.inventory(id);
    return this.#locked(id, async () => {
      const key = this.#key(args[0]);
      if (!key) return `There is no such token. ${this.inventory(id)}`;
      if (this.count(id, key) < 1) return `You have no ${this.label(key)}. Buy one with ${this.cmd('buy', key)} (${this.cfg.items[key].price} Marks).`;
      return (await this.#use(key, args[1], id, player)).text;
    });
  }

  // Uses one token the player holds. The token is taken only if the effect happened.
  async #use(key, choice, id, player) {
    const it = this.cfg.items[key];
    const group = it.cooldownGroup ?? key; // items with the same cooldownGroup share one cooldown
    const wait = Math.ceil(((this.state.cooldowns[group] ?? -Infinity) + (it.cooldownMinutes ?? 0) * 60000 - this.now()) / 60000);
    if (wait > 0) return { ok: false, text: `${it.cooldownGroup ? `A ${it.cooldownGroup} token` : `A ${this.label(key)}`} was used recently. One can be used again in ${span(wait)}.` };
    let res;
    try {
      res = key === 'reroll' ? await this.#reroll(choice, id) : key === 'weather' ? await this.#weather(it, choice, player) : await this.#storm(it, player);
    } catch (e) { this.log(`shop: ${key} failed for ${player}: ${e.message}`); res = { ok: false, text: 'That did not work. You still have your token.' }; }
    if (!res.ok) return res;
    this.#add(id, player, key, -1);
    if (it.cooldownMinutes > 0) { this.state.cooldowns[group] = this.now(); this.save(); }
    this.log(`shop: ${player} (${id}) used a ${this.label(key)}: ${res.log} (${this.count(id, key)} left)`);
    return res;
  }

  // Takes the price from the creature the player is on. Returns null if paid, or why not.
  async #charge(id, price) {
    const reply = await this.send(`playerinfo ${id}`);
    if (!playersIn(reply).length) return 'Spawn in first, then try again.';
    const marks = marksIn(reply);
    if (marks == null) return 'Could not read your Marks right now. Try again in a moment.';
    if (marks < price) return `That costs ${price} Marks and this creature has ${marks}.`;
    const r = String(await this.send(`removemarks ${id} ${price}`));
    if (/no player|incorrect|not exist|failed/i.test(r)) return 'Could not take the Marks right now. Nothing was bought.';
    return null;
  }

  async #reroll(choice, id) {
    const list = this.bonuses.rerollable(id);
    if (!list) return { ok: false, text: 'Spawn in first, then try again.' };
    if (!list.length) return { ok: false, text: 'This creature has no inherits to re-roll.' };
    const n = Number(choice);
    if (!Number.isInteger(n) || n < 1 || n > list.length) {
      return { ok: false, text: `Re-roll which inherit? ${list.map((x, i) => `[${i + 1}] ${x.text}`).join(' ')}. Type ${this.cmd('use', 'reroll <number>')}. The new one is random.` };
    }
    const res = await this.bonuses.reroll(id, n);
    if (!res.ok) return { ok: false, text: res.message };
    return { ok: true, text: `${res.name} traded ${res.was} for ${res.now}.`, log: `${res.was} into ${res.now}` };
  }

  async #weather(it, choice, player) {
    const options = it.options ?? [];
    const pick = options.find((o) => o.toLowerCase() === String(choice ?? '').toLowerCase());
    if (!pick) return { ok: false, text: `Weather options - ${options.join(', ')}. Type ${this.cmd('use', 'weather <option>')}.` };
    if (this.storm?.active) return { ok: false, text: 'The weather cannot be changed during a Growth Storm.' };
    const r = String(await this.send(`weather ${pick}`).catch((e) => `failed: ${e.message}`));
    if (!/success/i.test(r)) return { ok: false, text: 'The weather could not be changed. You still have your token.' };
    const min = it.minMinutes ?? 15; const max = Math.max(min, it.maxMinutes ?? 60);
    const minutes = min + Math.floor(this.random() * (max - min + 1));
    this.state.hold = { weather: pick, until: this.now() + minutes * 60000 };
    this.save();
    await this.announce(fill(it.announce ?? '{player} used a Weather Token: {weather} for {minutes} minutes.', { player, weather: pick, minutes })).catch(() => {});
    return { ok: true, text: `Weather set to ${pick} for ${minutes} minutes.`, log: `${pick} for ${minutes} minutes` };
  }

  async #storm(it, player) {
    if (this.storm.active) return { ok: false, text: 'A Growth Storm is already active. Use it when this one has passed.' };
    if (this.state.hold) { this.state.hold = null; this.save(); } // the storm replaces a token's weather
    await this.storm.start(it.stormMinutes, `${player} (shop token)`);
    await this.announce(fill(it.announce ?? `A ${length(it.stormMinutes)} growth storm has been used!`, { player, minutes: it.stormMinutes })).catch(() => {});
    return { ok: true, text: `A ${length(it.stormMinutes)} Growth Storm has begun.`, log: `${it.stormMinutes} minute storm` };
  }

  /** Call every minute: keeps a weather token's weather in place until its time is up. */
  async tick() {
    const hold = this.state.hold;
    if (!hold) return;
    if (this.now() >= hold.until) {
      this.state.hold = null;
      this.save();
      this.log(`shop: the ${hold.weather} from a Weather Token has run its time`);
      return;
    }
    if (this.storm?.active) return;
    const weather = weatherIn(await this.send('serverinfo'));
    const same = (x) => x.toLowerCase().replace(/[^a-z]/g, '');
    if (weather && same(weather) !== same(hold.weather)) await this.send(`weather ${hold.weather}`);
  }
}
