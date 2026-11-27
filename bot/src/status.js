// Live server report in Discord: one message in a channel, edited every `tickSec`, showing who
// is on the game server right now. Locations are never shown (that would let players hunt each
// other from Discord), and neither are AlderonIDs.
//
// config.status: { enabled, channelId, tickSec, title, showNames, showSpecies, showGrowth, file }
import fs from 'node:fs';
import { connectedIn } from './linking.js';
import { weatherIn } from './storm.js';
import { playersIn } from './buffs.js';

const clean = (s) => String(s ?? '').replace(/[\\`*~|<>@#]/g, '').replace(/_/g, ' ').trim();

export class LiveStatus {
  /** `info()` resolves to { players, server } RCON replies, or null when the game server cannot
   *  be reached. `extra()` returns more lines (storm, next restart). */
  constructor({ post, edit, info, extra = () => [], file, cfg = {}, log = () => {}, now = Date.now }) {
    Object.assign(this, { post, edit, info, extra, file, log, now });
    this.cfg = { title: 'Server status', showNames: true, showSpecies: true, showGrowth: true, ...cfg };
    this.messageId = null;
    this.busy = false;
    if (file && fs.existsSync(file)) this.messageId = JSON.parse(fs.readFileSync(file, 'utf8')).messageId ?? null;
  }

  /** The text of the report. */
  render(data) {
    const c = this.cfg;
    const stamp = `Updated <t:${Math.round(this.now() / 1000)}:R>`;
    const name = c.serverName ?? (/Server Name:\s*(.*?)\s*(?:\/|$)/m.exec(String(data?.server ?? ''))?.[1]) ?? this.lastName ?? c.title;
    this.lastName = name; // kept so the report still carries the name while the server is down
    if (!data) return `**${clean(name)}**\nStatus: 🔴 Offline or restarting\n${stamp}`;
    const spawned = new Map(playersIn(data.players).map((p) => [p.id, p]));
    const players = connectedIn(data.players).map((p) => ({ ...p, ...spawned.get(p.id) }));
    const lines = [`**${clean(name)}**`, 'Status: 🟢 Online', `Players online: **${players.length}**`];
    const weather = weatherIn(data.server);
    if (weather) lines.push(`Weather: ${weather}`);
    lines.push(...this.extra());
    if (c.showNames && players.length) {
      lines.push('');
      for (const p of players.slice(0, 40)) {
        let line = `• ${clean(p.name)}`;
        if (!p.spawned) line += ' (choosing a creature)';
        else if (c.showSpecies) line += `: ${clean(p.dino)}${c.showGrowth && p.growth != null ? ` (${p.growth >= 1 ? 'adult' : `${Math.floor(p.growth * 100)}% grown`})` : ''}`;
        lines.push(line);
      }
      if (players.length > 40) lines.push(`…and ${players.length - 40} more`);
    }
    lines.push('', stamp);
    return lines.join('\n');
  }

  /** Call every tickSec. Edits the report, or posts a new one if it is gone. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const text = this.render(await this.info().catch(() => null));
      if (this.messageId && await this.edit(this.messageId, text)) return;
      const id = await this.post(text);
      if (!id) return;
      this.messageId = id;
      if (this.file) fs.writeFileSync(this.file, JSON.stringify({ messageId: id }) + '\n');
      this.log('status: posted the live report');
    } finally { this.busy = false; }
  }
}
