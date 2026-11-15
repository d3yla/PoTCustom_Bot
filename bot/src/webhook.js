// Receives Path of Titans server webhooks ([ServerWebhooks] Format="General") and emits
//   'chat'  { player, message, alderonId }
//   'event' (type, payload)   for every webhook (PlayerLogin, PlayerLogout, ...)
// Every raw payload is appended to webhook-samples.log so the field names can be checked.
import http from 'node:http';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';

const pick = (o, keys) => {
  for (const k of keys) {
    for (const actual of Object.keys(o)) if (actual.toLowerCase() === k.toLowerCase() && o[actual] != null) return o[actual];
  }
  return undefined;
};

/** Pull { player, message, alderonId } out of a chat payload, tolerating different field names. */
export function chatFromPayload(body) {
  if (!body || typeof body !== 'object') return null;
  const flat = { ...body, ...(typeof body.Player === 'object' ? body.Player : {}), ...(typeof body.Data === 'object' ? body.Data : {}) };
  const player = pick(flat, ['PlayerName', 'Username', 'UserName', 'Name', 'CharacterName', 'Sender']);
  const message = pick(flat, ['Message', 'ChatMessage', 'Text', 'Content', 'Msg']);
  if (player == null || message == null) return null;
  const alderonId = pick(flat, ['AlderonId', 'AlderonID', 'PlayerAlderonId', 'Id']);
  const channel = pick(flat, ['ChannelName']);
  const chat = { player: String(player), message: String(message), alderonId: alderonId != null ? String(alderonId) : undefined };
  if (channel != null) chat.channel = String(channel);
  return chat;
}

export class WebhookServer extends EventEmitter {
  // allowFrom: optional list of sender IPs. When set, requests from any other address get a 403.
  // Use it whenever host is not loopback, so strangers can't post fake chat (and fake admin ids).
  constructor({ host = '127.0.0.1', port = 8090, sampleLog, allowFrom } = {}) {
    super();
    Object.assign(this, { host, port, sampleLog });
    this.allowFrom = allowFrom?.length ? new Set(allowFrom.map(String)) : null;
  }

  start() {
    this.server = http.createServer((req, res) => {
      const from = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      if (this.allowFrom && !this.allowFrom.has(from)) {
        res.writeHead(403).end(); req.destroy(); this.emit('rejected', from); return;
      }
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
        const type = decodeURIComponent(req.url.split('?')[0].split('/').filter(Boolean).pop() || 'unknown');
        if (this.sampleLog) {
          try { fs.appendFileSync(this.sampleLog, `${new Date().toISOString()} ${type} ${raw}\n`); } catch {}
        }
        let body;
        try { body = JSON.parse(raw); } catch { this.emit('bad', type, raw); return; }
        this.emit('event', type, body);
        if (/chat/i.test(type)) {
          const chat = chatFromPayload(body);
          if (chat) this.emit('chat', chat);
        }
      });
    });
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => resolve(this));
    });
  }

  stop() { this.server?.close(); }
}
