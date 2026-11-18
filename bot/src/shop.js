// Marks shop: `.shop` lists what is for sale, `.buy <item> ...` buys it with the Marks of the
// creature the player is on (Marks belong to creatures).
//
// Items (config.shop.items, each can be left out to not sell it):
//   reroll:  { price }                    swap one inherit of the current creature for a new random one
//   weather: { price, options, cooldownMinutes }   change the weather for everyone
//
// Weather cannot be bought during a Growth Storm (it would end the storm for everybody), and
// the options should not include the storm's own weather, or a purchase would start one.
import { playersIn } from './buffs.js';

const marksIn = (reply) => { const m = /Marks:\s*(-?\d+)/.exec(String(reply ?? '')); return m ? Number(m[1]) : null; };

export class Shop {
  constructor({ send, bonuses = null, storm = null, announce = async () => {}, cfg = {}, log = () => {}, now = Date.now }) {
    Object.assign(this, { send, bonuses, storm, announce, log, now });
    this.cfg = { command: 'shop', buyCommand: 'buy', prefix: '.', items: {}, ...cfg };
    this.weatherAt = -Infinity;
    this.busy = new Set(); // players with a purchase in progress
  }

  get reroll() { return this.bonuses && this.cfg.items.reroll; }
  get weather() { return this.cfg.items.weather; }
  buy(text) { return `${this.cfg.prefix}${this.cfg.buyCommand} ${text}`; }

  /** `.shop` */
  list() {
    const items = [];
    if (this.reroll) items.push(`Inherit re-roll ${this.reroll.price} Marks (${this.buy('reroll')})`);
    if (this.weather) items.push(`Weather change ${this.weather.price} Marks (${this.buy('weather')})`);
    return items.length ? `Shop - ${items.join(', ')}` : 'The shop has nothing for sale right now.';
  }

  /** `.buy <item> [choice]`. Returns the reply for the player. */
  async purchase(args, { id, player }) {
    const item = (args[0] ?? '').toLowerCase();
    if (!item) return this.list();
    if (!id) return 'Could not read your AlderonID.';
    if (this.busy.has(id)) return 'Your last purchase is still going through.';
    this.busy.add(id);
    try {
      if (item === 'reroll' && this.reroll) return await this.#buyReroll(args[1], id, player);
      if (item === 'weather' && this.weather) return await this.#buyWeather(args[1], id, player);
      return `The shop does not sell that. ${this.list()}`;
    } finally { this.busy.delete(id); }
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

  async #refund(id, price, what) {
    const r = String(await this.send(`addmarks ${id} ${price}`).catch((e) => `failed: ${e.message}`));
    this.log(`shop: refunded ${price} marks to ${id} (${what}): ${r.trim() || 'ok'}`);
  }

  async #buyReroll(choice, id, player) {
    const list = this.bonuses.rerollable(id);
    if (!list) return 'Spawn in first, then try again.';
    if (!list.length) return 'This creature has no inherits to re-roll.';
    const n = Number(choice);
    if (!Number.isInteger(n) || n < 1 || n > list.length) {
      return `Re-roll which inherit? ${list.map((x, i) => `${i + 1} ${x.text}`).join(', ')}. Type ${this.buy('reroll <number>')}. Costs ${this.reroll.price} Marks, the new one is random.`;
    }
    const price = this.reroll.price;
    const no = await this.#charge(id, price);
    if (no) return no;
    let res;
    try { res = await this.bonuses.reroll(id, n); } catch (e) { res = { ok: false, message: 'The re-roll failed.' }; this.log(`shop: reroll error for ${player}: ${e.message}`); }
    if (!res.ok) { await this.#refund(id, price, 'reroll did not happen'); return `${res.message} Your Marks were returned.`; }
    this.log(`shop: ${player} (${id}) paid ${price} marks to re-roll ${res.was} into ${res.now}`);
    return `${res.name} traded ${res.was} for ${res.now}. ${price} Marks spent.`;
  }

  async #buyWeather(choice, id, player) {
    const w = this.weather;
    const options = w.options ?? [];
    const pick = options.find((o) => o.toLowerCase() === String(choice ?? '').toLowerCase());
    if (!pick) return `Weather options - ${options.join(', ')}. Type ${this.buy('weather <option>')}. Costs ${w.price} Marks.`;
    if (this.storm?.active) return 'The weather cannot be changed during a Growth Storm.';
    const wait = Math.ceil((this.weatherAt + (w.cooldownMinutes ?? 0) * 60000 - this.now()) / 60000);
    if (wait > 0) return `The weather was changed recently. It can be bought again in ${wait} minute${wait === 1 ? '' : 's'}.`;
    const no = await this.#charge(id, w.price);
    if (no) return no;
    const r = String(await this.send(`weather ${pick}`).catch((e) => `failed: ${e.message}`));
    if (!/success/i.test(r)) { await this.#refund(id, w.price, 'weather did not change'); return 'The weather could not be changed. Your Marks were returned.'; }
    this.weatherAt = this.now();
    this.log(`shop: ${player} (${id}) paid ${w.price} marks to set the weather to ${pick}`);
    await this.announce((w.announce ?? '{player} paid {price} Marks to change the weather to {weather}.').replace('{player}', player).replace('{price}', w.price).replace('{weather}', pick)).catch(() => {});
    return `Weather set to ${pick}. ${w.price} Marks spent.`;
  }
}
