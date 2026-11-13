// Custom skin prices.
//
// The game sells every skin at its own price and offers no setting to change it. The
// PlayerPurchase webhook tells us what was bought and for how much, so right after a
// purchase the bot adds or removes marks to make the total match the server's price list.
//
// config.skinPrices.prices: { "<SkinName>": price | { "<UpgradeLevel>": price } }
// A plain number is the price of buying the skin (UpgradeLevel 1); upgrades keep the game's
// price unless listed by level. Names are matched without regard to case.

/**
 * What to do about one PlayerPurchase payload. Pure.
 * Returns null (not a listed skin) or { id, player, skin, paid, price, delta } where
 * delta > 0 means marks to take and delta < 0 marks to give back.
 */
export function skinAdjustment(cfg, body) {
  const skin = body?.SkinName;
  const id = body?.PlayerAlderonId;
  const paid = Number(body?.Cost);
  if (!skin || !/^\d{3}-\d{3}-\d{3}$/.test(String(id)) || !Number.isFinite(paid)) return null;
  const key = Object.keys(cfg?.prices ?? {}).find((k) => k.toLowerCase() === String(skin).toLowerCase());
  if (!key) return null;
  const entry = cfg.prices[key];
  const level = String(body.UpgradeLevel ?? 1);
  const price = typeof entry === 'object' ? entry[level] : level === '1' ? entry : undefined;
  if (!Number.isFinite(price) || price < 0) return null;
  let delta = Math.round(price - paid);
  // Never take more than the player has left.
  const left = Number(body.CurrentMarks);
  if (delta > 0 && Number.isFinite(left)) delta = Math.min(delta, Math.max(0, Math.floor(left)));
  return { id: String(id), player: body.PlayerName, skin: key, paid, price, delta, short: delta < Math.round(price - paid) };
}

/** Carry out an adjustment over RCON and tell the player. Returns a log line. */
export async function applySkinPrice(adj, { send, tell = async () => {}, label = (s) => s }) {
  const name = label(adj.skin);
  if (adj.delta === 0 && !adj.short) return `skin: ${adj.player} bought ${adj.skin} for ${adj.paid}, already the server price`;
  if (adj.delta > 0) await send(`removemarks ${adj.id} ${adj.delta}`);
  if (adj.delta < 0) await send(`addmarks ${adj.id} ${-adj.delta}`);
  const text = adj.delta < 0
    ? `${name} costs ${adj.price} Marks here. ${-adj.delta} Marks refunded.`
    : `${name} costs ${adj.price} Marks here. ${adj.delta} extra Marks charged.`;
  if (adj.player) await tell(adj.player, text).catch(() => {});
  return `skin: ${adj.player} bought ${adj.skin} for ${adj.paid}, server price ${adj.price}, ${adj.delta < 0 ? `refunded ${-adj.delta}` : `charged ${adj.delta}`}${adj.short ? ' (could not afford the full price)' : ''}`;
}
