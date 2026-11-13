// Turns a chat line into an RCON action. Pure logic (no I/O) so it is easy to test.

/** Parse a server log line into { player, message } or null. */
export function parseChatLine(line, pattern) {
  const m = pattern.exec(line);
  if (!m?.groups?.player || m.groups.message == null) return null;
  const chat = { player: m.groups.player.trim(), message: m.groups.message.trim() };
  if (m.groups.alderonId) chat.alderonId = m.groups.alderonId;
  return chat;
}

/** Split "!heal  foo bar" -> { name: 'heal', args: ['foo','bar'] } (or null if not a command). */
export function parseCommand(message, prefix) {
  if (!message.startsWith(prefix)) return null;
  const parts = message.slice(prefix.length).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  return { name: parts[0].toLowerCase(), args: parts.slice(1) };
}

// Player-supplied text is pasted into an admin console command, so keep it boring:
// no quotes, no newlines, no command separators. Player names get the same treatment.
export function sanitize(s, max = 64) {
  return String(s).replace(/[^\p{L}\p{N} _.\-#]/gu, '').slice(0, max).trim();
}

// For messages the bot writes itself (which may include a creature's name): the same idea
// as sanitize, but keeps ordinary punctuation so "Better luck next time!" survives.
export function safeText(s, max = 200) {
  return String(s).replace(/[^\p{L}\p{N} _.\-#!?,:+%()]/gu, '').slice(0, max).trim();
}

/** Fill {player}, {args}, {arg1}.. {argN} placeholders. */
export function render(template, vars) {
  return template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? ''));
}

export class CommandRouter {
  constructor(cfg, { now = () => Date.now() } = {}) {
    this.cfg = cfg;
    this.now = now;
    this.lastUse = new Map(); // `${player}|${cmd}` -> ms
    this.globalLastUse = new Map(); // cmd -> ms
  }

  // `admins` may hold AlderonIds (e.g. "123-456-789", can't be faked; only known when chat
  // arrives by webhook) or usernames (fallback for log-sourced chat).
  isAdmin(player, alderonId) {
    if (alderonId && this.cfg.admins.includes(String(alderonId).toLowerCase())) return true;
    return !this.cfg.adminsByIdOnly && this.cfg.admins.includes(player.toLowerCase());
  }

  /**
   * Decide what to do with a chat message.
   * Returns { rcon: string[], reply?: string } or null when the message is ignored.
   */
  handle(player, message, { alderonId } = {}) {
    const isAdmin = this.isAdmin(player, alderonId);
    const parsed = parseCommand(message, this.cfg.prefix);
    if (!parsed) return null;
    const { name, args } = parsed;
    const safePlayer = sanitize(player);
    const vars = { player: safePlayer, args: sanitize(args.join(' '), 120) };
    args.forEach((a, i) => { vars[`arg${i + 1}`] = sanitize(a); });

    if (name === 'help' || name === 'commands') {
      const list = Object.entries(this.cfg.commands)
        .filter(([, c]) => !c.adminOnly || isAdmin)
        .map(([n]) => this.cfg.prefix + n);
      return { rcon: [], reply: `Commands: ${[this.cfg.prefix + 'help', ...list].join(', ')}` };
    }

    const cmd = this.cfg.commands[name];
    if (!cmd || cmd.enabled === false) return null;

    if (cmd.adminOnly && !isAdmin) {
      return { rcon: [], reply: `${safePlayer}, ${this.cfg.prefix}${name} is admin-only.` };
    }
    const minArgs = cmd.minArgs ?? 0;
    if (args.length < minArgs) {
      return { rcon: [], reply: `Usage: ${this.cfg.prefix}${name} ${cmd.usage ?? ''}`.trim() };
    }

    const t = this.now();
    if (!isAdmin) {
      const key = `${player.toLowerCase()}|${name}`;
      const wait = remaining(this.lastUse.get(key), cmd.cooldown, t);
      if (wait > 0) return { rcon: [], reply: `${safePlayer}, ${this.cfg.prefix}${name} is on cooldown (${wait}s).` };
      const gwait = remaining(this.globalLastUse.get(name), cmd.globalCooldown, t);
      if (gwait > 0) return { rcon: [], reply: `${this.cfg.prefix}${name} was used recently, try again in ${gwait}s.` };
      this.lastUse.set(key, t);
    }
    this.globalLastUse.set(name, t);

    const actions = [].concat(cmd.rcon ?? []).map((tpl) => render(tpl, vars));
    return { rcon: actions, reply: cmd.reply ? render(cmd.reply, vars) : undefined };
  }
}

function remaining(last, cooldownSec, now) {
  if (last == null || !cooldownSec) return 0;
  return Math.max(0, Math.ceil((last + cooldownSec * 1000 - now) / 1000));
}
