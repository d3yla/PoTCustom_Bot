// Self-service Discord roles: the bot posts a message with one button per role, and a click
// adds the role or takes it off again. Panels are described in config.rolePanels:
//   [{ key, channelId, text, roles: [{ id, emoji, label }] }]
// The posted message's id is remembered in a small file so a restart edits the existing
// panel instead of posting a second one.
import fs from 'node:fs';

/** The message body (content + button rows) for one panel. Pure. */
export function panelMessage(panel, roleNames = {}) {
  const buttons = panel.roles.map((r) => ({
    type: 2, style: 2, custom_id: `role:${r.id}`,
    label: String(r.label ?? roleNames[r.id] ?? 'Role').slice(0, 80),
    ...(r.emoji ? { emoji: { name: r.emoji } } : {}),
  }));
  const rows = [];
  for (let i = 0; i < buttons.length && rows.length < 5; i += 5) rows.push({ type: 1, components: buttons.slice(i, i + 5) });
  return {
    content: panel.text ?? '**Pick your roles**\nClick a button to get that role. Click it again to remove it.',
    components: rows,
    allowed_mentions: { parse: [] },
  };
}

export class RolePanels {
  constructor({ discord, panels = [], file, log = () => {} }) {
    Object.assign(this, { discord, panels, file, log });
    this.allowed = new Set(panels.flatMap((p) => p.roles.map((r) => String(r.id))));
    this.names = {};
    this.posted = {};
    try { this.posted = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  }

  /** Post each panel, or update the one already there. */
  async sync() {
    const roles = await this.discord.api('GET', `/guilds/${this.discord.guildId}/roles`);
    if (roles.ok) for (const r of roles.json) this.names[r.id] = r.name;
    for (const panel of this.panels) {
      const key = panel.key ?? panel.channelId;
      const body = panelMessage(panel, this.names);
      const old = this.posted[key];
      let res = old ? await this.discord.api('PATCH', `/channels/${panel.channelId}/messages/${old}`, body) : null;
      if (!res?.ok) res = await this.discord.api('POST', `/channels/${panel.channelId}/messages`, body);
      if (!res.ok) {
        this.log(`roles: COULD NOT post the role panel in channel ${panel.channelId} (${res.status} ${res.json?.message ?? ''}). The bot needs View Channel and Send Messages there.`);
        continue;
      }
      if (res.json?.id && res.json.id !== old) {
        this.posted[key] = res.json.id;
        fs.writeFileSync(this.file, JSON.stringify(this.posted, null, 2) + '\n');
        this.log(`roles: posted role panel "${key}" with ${panel.roles.length} roles`);
      } else this.log(`roles: role panel "${key}" is up to date`);
    }
  }

  /** Handle a button click. Returns true if the interaction was one of ours. */
  async handle(i) {
    const id = /^role:(\d+)$/.exec(i.data?.custom_id ?? '')?.[1];
    if (i.type !== 3 || !id) return false;
    // Only roles that are on a panel, whatever the button claims.
    if (!this.allowed.has(id)) { await this.discord.reply(i, 'That role is no longer available here.'); return true; }
    const user = i.member?.user;
    const has = (i.member?.roles ?? []).includes(id);
    const r = await this.discord.setRole(user.id, id, !has);
    const name = this.names[id] ?? 'that role';
    if (r.ok) {
      this.log(`roles: ${user.username} ${has ? 'removed' : 'added'} ${name}`);
      await this.discord.reply(i, has ? `Removed **${name}**.` : `You now have **${name}**. Click the button again to remove it.`);
    } else {
      this.log(`roles: could not ${has ? 'remove' : 'give'} ${name} for ${user.username} (${r.status} ${r.why ?? ''}). Is that role below the bot's role?`);
      await this.discord.reply(i, `Sorry, I couldn't change **${name}** for you. Staff have been told.`);
    }
    return true;
  }
}
