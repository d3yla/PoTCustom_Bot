// Forwards the bot's log lines to a Discord channel through a channel webhook.
// Lines are batched (one message every few seconds) to stay inside Discord's rate limits,
// and mentions are disabled so a player name like "@everyone" can't ping anyone.
export class DiscordLog {
  // username: the name the messages are posted under (defaults to the webhook's own name).
  constructor({ url, username, flushMs = 3000, maxQueue = 500, fetchFn = fetch, onError = () => {} }) {
    Object.assign(this, { url, username, flushMs, maxQueue, fetchFn, onError });
    this.queue = [];
    this.busy = false;
    this.pauseUntil = 0;
    this.dropped = 0;
  }

  start() {
    this.timer = setInterval(() => this.flush().catch(() => {}), this.flushMs);
    this.timer.unref?.();
    return this;
  }

  stop() { clearInterval(this.timer); }

  push(line) {
    if (this.queue.length >= this.maxQueue) { this.queue.shift(); this.dropped++; }
    this.queue.push(String(line).replace(/`/g, "'"));
  }

  /** Send as many queued lines as fit in one Discord message. */
  async flush(now = Date.now()) {
    if (this.busy || !this.queue.length || now < this.pauseUntil) return;
    this.busy = true;
    let take = 0;
    let size = 0;
    const head = this.dropped ? `(${this.dropped} older lines dropped)\n` : '';
    while (take < this.queue.length && size + this.queue[take].length + 1 <= 1850 - head.length) size += this.queue[take++].length + 1;
    if (!take) { this.queue[0] = this.queue[0].slice(0, 1800); take = 1; } // one over-long line
    const content = '```\n' + head + this.queue.slice(0, take).join('\n') + '\n```';
    try {
      const res = await this.fetchFn(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] }, ...(this.username ? { username: this.username } : {}) }),
      });
      if (res.status === 429) {
        const wait = Number((await res.json().catch(() => ({}))).retry_after ?? 5);
        this.pauseUntil = now + wait * 1000;
      } else if (res.ok) {
        this.queue.splice(0, take);
        this.dropped = 0;
      } else {
        this.pauseUntil = now + 30000;
        this.onError(new Error(`Discord webhook returned ${res.status}`));
        if (res.status === 401 || res.status === 404) this.queue.length = 0; // webhook deleted: don't pile up
      }
    } catch (e) {
      this.pauseUntil = now + 15000;
      this.onError(e);
    } finally {
      this.busy = false;
    }
  }
}

/** One readable line for a game webhook, or null for types not worth logging. */
export function describeEvent(type, b = {}) {
  const who = `${b.PlayerName ?? '?'}${b.CharacterName ? ` as ${b.CharacterName}` : ''}${b.DinosaurType ? ` (${b.DinosaurType}${Number.isFinite(b.DinosaurGrowth) ? `, growth ${Number(b.DinosaurGrowth).toFixed(2)}` : ''})` : ''}`;
  switch (String(type).toLowerCase()) {
    case 'playerlogin': return `login: ${b.PlayerName} (${b.AlderonId ?? b.PlayerAlderonId})`;
    case 'playerlogout': return `logout: ${b.PlayerName}`;
    case 'playerrespawn': return `spawn: ${who}`;
    case 'playerleave': return `${b.FromDeath ? 'death' : 'leave'}: ${who}${b.FromDeath ? '' : b.SafeLog === false ? ' (unsafe log)' : ''}`;
    case 'playerkilled': return `killed: ${JSON.stringify(b).slice(0, 300)}`;
    case 'playerquestcomplete': return `quest: ${who} completed ${b.Quest}`;
    case 'playerquestfailed': return `quest failed: ${who} ${b.Quest ?? ''}`;
    case 'nestinvite': return `nest invite: ${b.InviterPlayerName} -> ${b.BabyPlayerName} (${b.InviteType}, ${b.bAccepted ? 'accepted' : 'declined'})`;
    case 'playerjoinnest': return `nest: ${b.ChildName ?? b.PlayerName} joined ${b.ParentName}'s nest (${b.InviteType})`;
    case 'playerpurchase': return `purchase: ${who} bought ${b.SkinName ?? '?'} for ${b.Cost}`;
    case 'playerchat': return b.FromWhisper ? null : `chat [${b.ChannelName ?? '?'}] ${b.PlayerName}: ${b.Message}`; // private whispers stay private
    default: return `${type}: ${JSON.stringify(b).slice(0, 300)}`;
  }
}
