// Account linking: a player must tie their AlderonId to a Discord account to stay on the
// game server.
//
//   1. In game the player types `.link` and is sent a one-time code. Getting the code in
//      game proves they own that AlderonId.
//   2. In Discord they run `/link code:<code>`. That stores Discord account <-> AlderonId.
//   3. Anyone online and still unlinked after `graceMinutes` is kicked. The timer starts
//      again every time they join.
//
// Rules: one AlderonId per Discord account and one Discord account per AlderonId. A linked
// player who has left the Discord server is unlinked the next time they join the game.
// Players with an exempt role, and the bot's admins, are never kicked.
//
// mode: 'off' (nothing), 'warn' (messages and log lines, no kicks), 'enforce' (kicks).
// With `trialHours` set, enforce mode first lets an unlinked player spend that many hours
// spawned in on the server (added up over all their visits, kept in the state file); only
// when it is used up do the grace timer and the kick apply.
import fs from 'node:fs';
import crypto from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L

/** Everyone connected, including players still on character select: [{ id, name, role }]. */
export function connectedIn(reply) {
  const out = [];
  for (const line of String(reply ?? '').split(/\r?\n/)) {
    const m = /Name: (.*?) \/ AGID: (\d{3}-\d{3}-\d{3}) \/ Dinosaur: (.*?) \/ Role: (.*?) \//.exec(line);
    if (m) out.push({ name: m[1], id: m[2], role: m[4].trim(), spawned: m[3].trim() !== '-' });
  }
  return out;
}

export class Linking {
  /**
   * cfg: { mode, graceMinutes, codeMinutes, kickReason, exemptRoles, admins, warnAtSeconds }
   * isMember(discordId): resolves true/false, or null if Discord could not be asked.
   */
  // onLink(alderonId, link) / onUnlink(alderonId, link): hooks for giving and taking the Discord role.
  constructor({ file, send, cfg = {}, log = () => {}, tell = async () => {}, isMember = async () => null, onLink = async () => {}, onUnlink = async () => {}, discordRoles = async () => null, fallbackRole = async () => null, now = Date.now, random = crypto.randomInt }) {
    Object.assign(this, { file, send, log, tell, isMember, onLink, onUnlink, discordRoles, fallbackRole, now, random });
    this.roleChecked = new Map(); // alderonId -> when their Discord roles were last compared
    this.cfg = {
      mode: 'off', graceMinutes: 5, codeMinutes: 10, kickReason: 'Must link AlderonID to play on Carnage server.',
      exemptRoles: [], admins: [], warnAtSeconds: [60], trialHours: 0, command: 'link', where: 'chat', roleSync: [], replaceable: ['None', ''], roleSyncSec: 300, ...cfg,
    };
    // links: alderonId -> { discordId, discordName, name, at }; trial: alderonId -> { name, first, seconds }
    this.state = { links: {}, codes: {}, trial: {} };
    this.trialSaved = 0;
    this.seen = new Map(); // alderonId -> { since, warned: Set, checked } for players online now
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

  get active() { return this.cfg.mode === 'warn' || this.cfg.mode === 'enforce'; }
  linked(id) { return this.state.links[id] ?? null; }
  byDiscord(discordId) { return Object.keys(this.state.links).find((k) => this.state.links[k].discordId === String(discordId)) ?? null; }
  exempt(p) { return this.cfg.exemptRoles.includes(p.role) || this.cfg.admins.includes(p.id); }

  // ---- in game: `.link` ------------------------------------------------------------

  /** A player asked for a code. Returns the reply to send them. */
  requestCode(id, name) {
    if (!id) return 'Could not read your AlderonID. Try again in a moment.';
    if (this.linked(id)) return 'Your AlderonID is already linked to Discord.';
    const t = this.now();
    for (const [code, c] of Object.entries(this.state.codes)) if (c.expires < t || c.alderonId === id) delete this.state.codes[code];
    let code;
    do { code = Array.from({ length: 6 }, () => ALPHABET[this.random(ALPHABET.length)]).join(''); } while (this.state.codes[code]);
    this.state.codes[code] = { alderonId: id, name, expires: t + this.cfg.codeMinutes * 60000 };
    this.save();
    const where = this.cfg.channelName ? `In the ${this.cfg.channelName} channel of our Discord` : 'In our Discord';
    return `Your link code is ${code}. ${where}, type /link, pick the command that pops up, and enter the code. It lasts ${this.cfg.codeMinutes} minutes.`;
  }

  // ---- in Discord: `/link code` ----------------------------------------------------

  /** A Discord user submitted a code. Returns { ok, message } for the reply to them. */
  async redeem(rawCode, discordId, discordName) {
    const code = String(rawCode ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const entry = this.state.codes[code];
    if (!entry || entry.expires < this.now()) {
      // Logged without the code itself, so a failed attempt can be diagnosed.
      const open = Object.values(this.state.codes).filter((c) => c.expires >= this.now()).length;
      this.log(`link: /link by ${discordName ?? discordId} failed: ${!entry ? 'no such code' : 'code expired'} (entered ${code.length} characters, ${/^[A-Z2-9]{6}$/.test(code) ? 'right shape' : 'not the shape of a code'}; ${open} unused code(s) waiting)`);
      return { ok: false, message: 'That code is not valid or has expired. Join the game server, type `.link` in chat, and use the new code.' };
    }
    const existing = this.byDiscord(discordId);
    if (existing && existing !== entry.alderonId) {
      return { ok: false, message: `Your Discord account is already linked to AlderonID ${existing}. Only one AlderonID per Discord account is allowed. Ask staff if this needs changing.` };
    }
    const other = this.linked(entry.alderonId);
    if (other && other.discordId !== String(discordId)) {
      return { ok: false, message: 'That AlderonID is already linked to a different Discord account. Ask staff if this needs changing.' };
    }
    this.state.links[entry.alderonId] = { discordId: String(discordId), discordName, name: entry.name, at: new Date(this.now()).toISOString() };
    delete this.state.codes[code];
    this.save();
    this.seen.delete(entry.alderonId);
    this.log(`link: ${entry.name} (${entry.alderonId}) linked to Discord ${discordName ?? discordId}`);
    Promise.resolve(this.onLink(entry.alderonId, this.state.links[entry.alderonId])).catch((e) => this.log(`link: role step failed: ${e.message}`));
    // Not awaited: Discord wants its answer within 3 seconds and RCON can be slower than that.
    if (entry.name) this.tell(entry.name, 'Your AlderonID is now linked. Welcome to Carnage!').catch(() => {});
    return { ok: true, message: `Linked! AlderonID ${entry.alderonId} (${entry.name}) is now tied to your Discord account.` };
  }

  /** Remove a link by AlderonId, player name or Discord id. Returns the removed AlderonId or null. */
  unlink(key, why = 'admin') {
    const k = String(key).toLowerCase();
    const id = Object.keys(this.state.links).find((a) => a === key || this.state.links[a].discordId === String(key) || this.state.links[a].name?.toLowerCase() === k);
    if (!id) return null;
    const was = this.state.links[id];
    delete this.state.links[id];
    this.save();
    this.log(`link: ${was.name} (${id}) unlinked from Discord ${was.discordName ?? was.discordId} (${why})`);
    Promise.resolve(this.onUnlink(id, was)).catch(() => {});
    return id;
  }

  // ---- enforcement -----------------------------------------------------------------

  // ---- Discord roles mirrored into the game (config: roleSync) -----------------------
  // roleSync: [{ discordRoleId, gameRole }], highest priority first. A linked player who has
  // the Discord role is promoted to the game role, but only over a role listed in
  // `replaceable` (no role, or a lower earned role); staff roles are never touched. A player
  // holding a mirrored game role without the Discord role (or without a link) loses it:
  // they go to fallbackRole(id) if they have earned one, otherwise to no role.
  async #syncRole(p, t) {
    const sync = this.cfg.roleSync;
    if (!sync.length || this.cfg.exemptRoles.includes(p.role)) return;
    if (t - (this.roleChecked.get(p.id) ?? -Infinity) < this.cfg.roleSyncSec * 1000) return;
    const link = this.linked(p.id);
    let roles = [];
    if (link) {
      roles = await this.discordRoles(link.discordId).catch(() => null);
      if (roles === null) return; // Discord could not be asked: try again next sweep
      if (roles === false) roles = [];
    }
    this.roleChecked.set(p.id, t);
    const want = sync.find((r) => roles.includes(String(r.discordRoleId)));
    const mirrored = sync.some((r) => r.gameRole === p.role);
    if (want && p.role !== want.gameRole && (mirrored || this.cfg.replaceable.includes(p.role))) {
      const r = String(await this.send(`promote ${p.id} ${want.gameRole}`));
      this.log(`roles: ${p.name} has the Discord role, set game role ${want.gameRole}: ${r.replace(/^\([^)]*\):\s*/, '').trim() || '(no reply)'}`);
    } else if (!want && mirrored) {
      const back = await this.fallbackRole(p.id).catch(() => null);
      const r = String(await this.send(back ? `promote ${p.id} ${back}` : `demote ${p.id}`));
      this.log(`roles: ${p.name} no longer has the Discord role, ${back ? `set game role ${back}` : 'removed game role'}: ${r.replace(/^\([^)]*\):\s*/, '').trim() || '(no reply)'}`);
    }
  }

  /** Call every few seconds. Mirrors roles, and warns and kicks players who are not linked. */
  async sweep() {
    if (!this.active && !this.cfg.roleSync.length) return;
    const online = connectedIn(await this.send('playerinfoall'));
    const t = this.now();
    for (const id of this.roleChecked.keys()) if (!online.some((p) => p.id === id)) this.roleChecked.delete(id);
    for (const p of online) await this.#syncRole(p, t).catch((e) => this.log(`roles: sync failed for ${p.name}: ${e.message}`));
    if (!this.active) return;
    for (const id of this.seen.keys()) if (!online.some((p) => p.id === id)) this.seen.delete(id); // left: timer resets

    let trialDirty = false;
    for (const p of online) {
      if (this.exempt(p)) continue;
      let s = this.seen.get(p.id);
      if (!s) this.seen.set(p.id, (s = { since: t, warned: new Set(), checked: false }));

      const link = this.linked(p.id);
      if (link) {
        // Once per visit, make sure a linked player is still in the Discord server.
        if (!s.checked) {
          const member = await this.isMember(link.discordId, link).catch(() => null);
          if (member === false) {
            this.unlink(p.id, 'left the Discord server');
            await this.tell(p.name, `You left our Discord, so your AlderonID was unlinked. Rejoin and type .${this.cfg.command} in ${this.cfg.where} to link again.`).catch(() => {});
            s.since = t;
            s.warned.clear();
          } else if (member === true) s.checked = true; // null = Discord unreachable: ask again next time
        }
        if (this.linked(p.id)) continue;
      }

      // Free trial: time connected while unlinked is counted; nothing else happens until it runs out.
      const limit = this.cfg.mode === 'enforce' ? this.cfg.trialHours * 3600 : 0;
      if (limit > 0) {
        const tr = this.state.trial[p.id] ??= { name: p.name, first: t, seconds: 0 };
        if (tr.seconds < limit) {
          tr.name = p.name;
          // Only time spawned in counts: not the character menu, and not time offline.
          if (p.spawned && s.last != null) tr.seconds += Math.min(Math.max(0, (t - s.last) / 1000), 120);
          s.last = p.spawned ? t : null;
          trialDirty = true;
          if (!s.warned.has('trial')) {
            s.warned.add('trial');
            const mins = Math.max(1, Math.ceil((limit - tr.seconds) / 60));
            const leftText = mins >= 120 ? `${Math.floor(mins / 60)} hours` : `${mins} minute${mins === 1 ? '' : 's'}`;
            await this.tell(p.name, `Welcome! Your free trial has ${leftText} of playtime left. Link your AlderonID to Discord to keep playing after that and to unlock the shop and login streak rewards: type .${this.cfg.command} in ${this.cfg.where}.`).catch(() => {});
            this.log(`link: ${p.name} (${p.id}) is not linked, free trial has ${leftText} left`);
          }
          s.since = t; // the grace timer starts when the trial ends
          continue;
        }
      }
      const trialOver = limit > 0;

      const left = this.cfg.graceMinutes * 60 - (t - s.since) / 1000;
      if (!s.warned.has('join')) {
        s.warned.add('join');
        if (this.cfg.mode !== 'enforce') {
          // Nobody is kicked in warn mode, so this is an invitation, said once, with no countdown.
          await this.tell(p.name, this.cfg.inviteMessage ?? `Welcome! Link your AlderonID to Discord to unlock the shop and login streak rewards. Type .${this.cfg.command} in ${this.cfg.where} for your code.`).catch(() => {});
          this.log(`link: ${p.name} (${p.id}) is not linked (not kicked, warn-only mode)`);
          s.warned.add('kick');
          continue;
        }
        await this.tell(p.name, `${trialOver ? 'Your free trial is over. Link your AlderonID to Discord to keep playing.' : 'You must link your AlderonID to Discord to play here.'} Type .${this.cfg.command} in ${this.cfg.where} for your code. You have ${this.cfg.graceMinutes} minutes.`).catch(() => {});
        this.log(`link: ${p.name} (${p.id}) is not linked${trialOver ? ', free trial used up' : ''}, ${this.cfg.graceMinutes} minute timer started`);
      }
      if (this.cfg.mode !== 'enforce') continue;
      for (const at of this.cfg.warnAtSeconds) {
        if (left <= at && left > 0 && !s.warned.has(at)) {
          s.warned.add(at);
          await this.tell(p.name, `${Math.ceil(left)} seconds left to link your AlderonID. Type .${this.cfg.command} in ${this.cfg.where}.`).catch(() => {});
        }
      }
      if (left > 0 || s.warned.has('kick')) continue;
      s.warned.add('kick');
      if (this.cfg.mode !== 'enforce') {
        this.log(`link: WOULD KICK ${p.name} (${p.id}), not linked after ${this.cfg.graceMinutes} minutes (warn-only mode)`);
        continue;
      }
      const reply = String(await this.send(`kick ${p.id} ${this.cfg.kickReason}`));
      this.log(`link: kicked ${p.name} (${p.id}), not linked after ${this.cfg.graceMinutes} minutes. Server said: ${reply.trim() || '(nothing)'}`);
      this.seen.delete(p.id);
    }
    if (trialDirty && t - this.trialSaved >= 60000) { this.trialSaved = t; this.save(); }
  }
}
