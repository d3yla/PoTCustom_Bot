// A very small Discord bot client: enough to offer slash commands and answer them.
// No dependencies; uses Node's built-in fetch and WebSocket (Node 22+).
// It asks for no privileged intents. Membership is checked with a REST call when needed.
import { EventEmitter } from 'node:events';

const API = 'https://discord.com/api/v10';

export class DiscordBot extends EventEmitter {
  constructor({ token, guildId, commands = [], log = () => {} }) {
    super();
    Object.assign(this, { token, guildId, commands, log });
    this.seq = null;
    this.closed = false;
  }

  async api(method, path, body) {
    const res = await fetch(API + path, {
      method,
      headers: { Authorization: `Bot ${this.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = res.status === 204 ? null : await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, json };
  }

  /** Register the slash commands in the guild and connect. Throws if the token is bad. */
  async start() {
    const app = await this.api('GET', '/oauth2/applications/@me');
    if (!app.ok) throw new Error(`Discord rejected the bot token (${app.status})`);
    this.appId = app.json.id;
    const reg = await this.api('PUT', `/applications/${this.appId}/guilds/${this.guildId}/commands`, this.commands);
    if (!reg.ok) throw new Error(`Could not register slash commands (${reg.status} ${JSON.stringify(reg.json).slice(0, 200)}). Is the bot in the server, invited with the applications.commands scope?`);
    this.log(`discord: ${app.json.name} ready, ${this.commands.length} slash commands registered`);
    await this.#connect();
    return this;
  }

  async #connect() {
    if (this.closed) return;
    const gw = await this.api('GET', '/gateway/bot').catch(() => null);
    const url = gw?.json?.url;
    if (!url) return this.#retry('could not reach the Discord gateway');
    const ws = new WebSocket(`${url}/?v=10&encoding=json`);
    this.ws = ws;
    let beat;
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.s != null) this.seq = msg.s;
      if (msg.op === 10) { // hello: start heartbeats, then identify
        // Discord answers every heartbeat (op 11). If one goes unanswered the connection is dead
        // even though the socket still looks open, and no slash commands would arrive: reconnect.
        let acked = true;
        ws.acked = () => { acked = true; };
        beat = setInterval(() => {
          if (ws.readyState !== 1) return;
          if (!acked) { this.log('discord: gateway stopped answering heartbeats'); return ws.close(); }
          acked = false;
          ws.send(JSON.stringify({ op: 1, d: this.seq }));
        }, msg.d.heartbeat_interval);
        ws.send(JSON.stringify({ op: 2, d: { token: this.token, intents: 0, properties: { os: 'linux', browser: 'pot-bot', device: 'pot-bot' } } }));
      } else if (msg.op === 1) ws.send(JSON.stringify({ op: 1, d: this.seq }));
      else if (msg.op === 11) ws.acked?.();
      else if (msg.op === 7 || msg.op === 9) { this.log(`discord: gateway asked for a reconnect (op ${msg.op})`); ws.close(); }
      else if (msg.op === 0 && msg.t === 'READY') this.log('discord: gateway connected, listening for slash commands');
      else if (msg.op === 0 && msg.t === 'INTERACTION_CREATE') this.emit('interaction', msg.d);
    });
    // A socket that will not finish closing must not block the reconnect.
    const gone = () => { if (this.ws !== ws) return; this.ws = null; clearInterval(beat); this.#retry('gateway connection closed'); };
    ws.addEventListener('close', gone);
    const close = ws.close.bind(ws);
    ws.close = (...a) => { close(...a); setTimeout(gone, 5000); };
    ws.addEventListener('error', () => {});
  }

  #retry(why) {
    if (this.closed || this.retrying) return;
    this.retrying = true;
    this.log(`discord: ${why}; reconnecting in 10s`);
    setTimeout(() => { this.retrying = false; this.#connect().catch(() => this.#retry('reconnect failed')); }, 10000);
  }

  stop() { this.closed = true; this.ws?.close(); }

  /** Answer a slash command so that only the person who ran it sees the reply. */
  reply(interaction, content) {
    return this.api('POST', `/interactions/${interaction.id}/${interaction.token}/callback`, { type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });
  }

  /** The member's role ids, false if they are not in the server, null if Discord could not be asked. */
  async memberRoles(userId) {
    const r = await this.api('GET', `/guilds/${this.guildId}/members/${userId}`).catch(() => null);
    if (r?.status === 200) return r.json.roles ?? [];
    if (r?.status === 404) return false;
    return null;
  }

  /** Give or take a role. Needs Manage Roles, and the bot's own role must sit above the target role. */
  async setRole(userId, roleId, on = true) {
    const r = await this.api(on ? 'PUT' : 'DELETE', `/guilds/${this.guildId}/members/${userId}/roles/${roleId}`).catch(() => null);
    return { ok: !!r?.ok, status: r?.status ?? 0, why: r?.json?.message };
  }

  /** true / false, or null when Discord could not be asked. */
  async isMember(userId) {
    const r = await this.api('GET', `/guilds/${this.guildId}/members/${userId}`).catch(() => null);
    if (r?.status === 200) return true;
    if (r?.status === 404) return false;
    return null;
  }
}

export const LINK_COMMANDS = [
  { name: 'link', description: 'Link your AlderonID to your Discord account', options: [{ type: 3, name: 'code', description: 'The code from typing .link in game chat', required: true }] },
  // Hidden from everyone but server admins by default; server settings can grant it to staff roles.
  { name: 'unlink', description: 'Staff: remove a link', default_member_permissions: '0', options: [{ type: 3, name: 'who', description: 'AlderonID, in-game name, or Discord user ID', required: true }] },
];
