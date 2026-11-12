// Path of Titans chat command bot.
// Gets chat messages from the server's webhooks and/or its log file, and runs the
// matching RCON commands from config.json.
//
//   npm start              run the bot
//   npm start -- --sniff   don't run commands; print chat-looking log lines and webhook
//                          payloads so chatPattern / field names can be checked
import { Rcon } from './rcon.js';
import { LogTail } from './logtail.js';
import { WebhookServer } from './webhook.js';
import { loadConfig } from './config.js';
import { CommandRouter, parseChatLine, parseCommand, render, sanitize } from './commands.js';
import { HealthBuffs, alderonIdsIn, rewardsFor } from './buffs.js';

const cfg = loadConfig();
const sniff = process.argv.includes('--sniff');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sources = new Set(cfg.chatSources ?? ['webhook', 'log']);

// ---- chat sources ---------------------------------------------------------------
const chatHandlers = [];
const onChat = (fn) => chatHandlers.push(fn);
const eventHandlers = []; // every webhook: (type, body)
const onEvent = (fn) => eventHandlers.push(fn);
const recent = new Map(); // de-dup when both sources report the same message
function emitChat(chat, via) {
  const key = `${chat.player.toLowerCase()}|${chat.message}`;
  const now = Date.now();
  for (const [k, t] of recent) if (now - t > 5000) recent.delete(k);
  if (recent.has(key)) return;
  recent.set(key, now);
  for (const fn of chatHandlers) fn(chat, via);
}

if (sources.has('log')) {
  const pattern = new RegExp(cfg.chatPattern);
  const tail = new LogTail(cfg.logFile).start();
  tail.on('rotate', () => log('Log file restarted (server restart?)'));
  tail.on('error', (e) => log('Log read error:', e.message));
  tail.on('line', (line) => {
    const chat = parseChatLine(line, pattern);
    if (sniff && /chat/i.test(line) && !/LogSourceRconServer/.test(line)) {
      console.log(chat ? `  [log] MATCH ${JSON.stringify(chat)}\n        ${line}` : `  [log] no match: ${line}`);
    }
    if (chat) emitChat(chat, 'log');
  });
  log(`Watching log ${cfg.logFile}`);
}

if (sources.has('webhook')) {
  const wh = new WebhookServer(cfg.webhook);
  await wh.start();
  log(`Webhook receiver on http://${wh.host}:${wh.port}/${wh.allowFrom ? ` (only from ${[...wh.allowFrom].join(', ')})` : ''}`);
  if (!wh.allowFrom && !['127.0.0.1', '::1', 'localhost'].includes(wh.host)) {
    log('WARNING: webhook listens beyond localhost with no webhook.allowFrom; anyone who can reach it can fake chat.');
  }
  wh.on('rejected', (from) => log(`  [webhook] rejected request from ${from}`));
  wh.on('event', (type, body) => {
    if (sniff || cfg.logWebhooks) log(`  [webhook ${type}] ${JSON.stringify(body)}`);
    for (const fn of eventHandlers) fn(type, body);
  });
  wh.on('bad', (type, raw) => log(`  [webhook ${type}] non-JSON body: ${raw.slice(0, 200)}`));
  wh.on('chat', (chat) => emitChat(chat, 'webhook'));
}

// ---- command handling -----------------------------------------------------------
if (sniff) {
  log('Sniff mode: no commands will run. Type in game chat and watch the output.');
} else {
  const rcon = new Rcon(cfg.rcon);
  const router = new CommandRouter(cfg);
  let connecting = null; // shared promise so concurrent callers wait on one attempt

  function connectLoop() {
    if (rcon.connected) return Promise.resolve();
    connecting ??= (async () => {
      for (let delay = 2000; ; delay = Math.min(delay * 2, 30000)) {
        try {
          await rcon.connect();
          log(`RCON connected to ${cfg.rcon.host}:${cfg.rcon.port}`);
          return;
        } catch (e) {
          log(`RCON connect failed (${e.message}); retrying in ${delay / 1000}s`);
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    })().finally(() => { connecting = null; });
    return connecting;
  }
  rcon.on('error', () => {}); // reported via close + reconnect
  rcon.on('close', () => { if (!connecting) { log('RCON disconnected'); setTimeout(connectLoop, 1000); } });
  await connectLoop();

  // The server drops RCON connections idle longer than [SourceRCON] Timeout (60s),
  // so send a cheap command periodically to keep it open.
  setInterval(() => { if (rcon.connected) rcon.send('serverinfo').catch(() => {}); }, (cfg.rcon.keepAliveSec ?? 45) * 1000);

  // Retry once after reconnecting if the connection dropped mid-command.
  async function send(command) {
    try { return await rcon.send(command); } catch (e) {
      if (rcon.connected) throw e;
      await connectLoop();
      return rcon.send(command);
    }
  }

  // ---- permanent bonus health (see buffs.js) --------------------------------------
  const hb = cfg.healthBuff;
  const buffs = hb.enabled === false ? null : new HealthBuffs({
    file: hb.file, send, log, attribute: hb.attribute, maxPoints: hb.maxPoints,
  });
  const tell = (player, text) => cfg.replyCommand
    ? send(render(cfg.replyCommand, { player: sanitize(player), text: sanitize(text, 200) })).catch(() => {})
    : Promise.resolve();
  if (buffs) {
    const sweep = () => { if (rcon.connected) buffs.sweep().catch((e) => log(`buff: sweep failed: ${e.message}`)); };
    setInterval(sweep, hb.pollSec * 1000);
    sweep();
    onEvent(async (type, body) => {
      // Earned points, e.g. finishing a quest or joining a nest (healthBuff.rewards).
      for (const r of rewardsFor(hb.rewards, type, body)) {
        try {
          const res = await buffs.award(r.id, r.points, { name: r.name, why: r.rule.name ?? type });
          log(`buff: ${r.name ?? r.id} earned ${res.added}/${r.points} for ${r.rule.name ?? type} (total ${res.total}, ${res.status})`);
          if (res.added && r.name && r.rule.message !== false) {
            await tell(r.name, render(r.rule.message ?? hb.rewardMessage, { points: res.added, total: res.total }));
          }
        } catch (e) { log(`buff: reward failed for ${r.id}: ${e.message}`); }
      }
      // Spawning into the map resets the attribute, so check that player a few seconds
      // later instead of waiting for the next sweep.
      if (/login|respawn/i.test(type)) {
        for (const id of alderonIdsIn(JSON.stringify(body))) {
          if (buffs.buffs[id]) setTimeout(() => buffs.check(id).catch(() => {}), hb.eventDelaySec * 1000);
        }
      }
    });
    log(`Bonus health: ${Object.keys(buffs.buffs).length} players stored, ${hb.rewards.length} reward rules, checking every ${hb.pollSec}s`);
  }

  onChat(async (chat, via) => {
    const parsed = parseCommand(chat.message, cfg.prefix);
    if (buffs && parsed?.name === hb.command) {
      log(`[${via}] ${chat.player}${chat.alderonId ? ` (${chat.alderonId})` : ''}: ${chat.message}`);
      try {
        const reply = router.isAdmin(chat.player, chat.alderonId)
          ? await buffs.command(parsed.args, { by: chat.alderonId ?? chat.player, clean: sanitize, usage: cfg.prefix + hb.command })
          : `${sanitize(chat.player)}, ${cfg.prefix}${hb.command} is admin-only.`;
        log(`  ${reply}`);
        await tell(chat.player, reply);
      } catch (e) {
        log(`  buff command error: ${e.message}`);
      }
      return;
    }
    const result = router.handle(chat.player, chat.message, { alderonId: chat.alderonId });
    if (!result) return;
    log(`[${via}] ${chat.player}${chat.alderonId ? ` (${chat.alderonId})` : ''}: ${chat.message}`);
    try {
      for (const command of result.rcon) {
        const out = await send(command);
        log(`  > ${command}${out ? `  => ${out.trim()}` : ''}`);
      }
      if (result.reply && cfg.replyCommand) {
        await send(render(cfg.replyCommand, { player: sanitize(chat.player), text: sanitize(result.reply, 200) }));
      }
    } catch (e) {
      log(`  RCON error: ${e.message}`);
    }
  });
}

process.on('SIGINT', () => process.exit(0));
