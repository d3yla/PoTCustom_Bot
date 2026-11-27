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
import { CommandRouter, parseChatLine, parseCommand, render, safeText, sanitize } from './commands.js';
import { Bonuses } from './buffs.js';
import { skinAdjustment, applySkinPrice } from './skins.js';
import { DiscordLog, describeEvent } from './discordlog.js';
import { Linking } from './linking.js';
import { DiscordBot, LINK_COMMANDS } from './discordbot.js';
import { RolePanels } from './rolepanels.js';
import { GrowthStorm } from './storm.js';
import { Streaks } from './streak.js';
import { Shop } from './shop.js';
import { FamilyBoost } from './family.js';
import { RestartCountdown, parseTime } from './restarts.js';
import { LiveStatus } from './status.js';
import { PlaytimeMarks } from './playtime.js';
import { playersIn } from './buffs.js';

const cfg = loadConfig();
const sniff = process.argv.includes('--sniff');
// Everything the bot logs also goes to a Discord channel when discordLog.url is set.
const discordLog = cfg.discordLog?.url
  ? new DiscordLog({ url: cfg.discordLog.url, username: cfg.discordLog.username ?? cfg.name, onError: (e) => console.log(new Date().toISOString().slice(11, 19), `discord log: ${e.message}`) }).start()
  : null;
let quietRetries = 0; // don't flood Discord while the game server is down
const log = (...a) => {
  const stamp = new Date().toISOString().slice(11, 19);
  console.log(stamp, ...a);
  if (!discordLog) return;
  const text = a.join(' ');
  if (/RCON connect failed/.test(text)) { if (quietRetries++) return; } else if (/RCON connected/.test(text)) quietRetries = 0;
  discordLog.push(`${stamp} ${text.replace(/^\s+/, '  ')}`);
};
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
    if (cfg.discordLog?.events !== false && discordLog && !sniff && !cfg.logWebhooks) {
      const line = describeEvent(type, body);
      if (line) log(line);
    }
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
  // Don't wait for the game server here: the Discord side (role buttons, /link) and the
  // webhook receiver must come up even while the game server is down. Everything that needs
  // RCON checks rcon.connected or retries through send().
  connectLoop().catch(() => {});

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

  // ---- permanent per-creature stat bonuses and nest inherits (see buffs.js) ---------
  const bc = cfg.bonuses;
  const tell = (player, text) => cfg.replyCommand
    ? send(render(cfg.replyCommand, { player: sanitize(player), text: safeText(text) }))
    : Promise.resolve();
  // Filled in once the Discord side is up: does this player hold the daily-reward role?
  let perkCheck = async () => false;
  const bonuses = bc.enabled === false ? null : new Bonuses({ file: bc.file, send, log, tell, cfg: bc, hasPerk: (id) => perkCheck(id) });
  if (bonuses) {
    const sweep = () => { if (rcon.connected) bonuses.sweep().catch((e) => log(`bonus: sweep failed: ${e.message}`)); };
    setInterval(sweep, bc.pollSec * 1000);
    // Spawn events are handled a few seconds late so the dinosaur exists when we read it.
    onEvent((type, body) => {
      const run = () => bonuses.onEvent(type, body).catch((e) => log(`bonus: ${type} failed: ${e.message}`));
      if (/respawn/i.test(type)) setTimeout(run, bc.spawnDelaySec * 1000); else run();
    });
    log(`Bonuses: ${Object.keys(bonuses.state.characters).length} creatures stored, ${bc.stages.length} growth stages, checking every ${bc.pollSec}s`);
  }

  // ---- custom skin prices (see skins.js) --------------------------------------------
  onEvent(async (type, body) => {
    if (!/^playerpurchase$/i.test(type) || !body?.SkinName) return;
    try {
      const adj = skinAdjustment(cfg.skinPrices, body);
      // Unlisted skins are logged too, so the log doubles as a list of real skin names.
      if (!adj) return log(`skin: ${body.PlayerName} bought ${body.SkinName} (level ${body.UpgradeLevel ?? 1}) for ${body.Cost}, no server price set`);
      log(await applySkinPrice(adj, { send, tell, label: (k) => cfg.skinPrices.labels?.[k] ?? k }));
    } catch (e) { log(`skin: price adjust failed: ${e.message}`); }
  });

  // ---- Discord account linking (see linking.js) -------------------------------------
  const lc = cfg.linking;
  let linking = null;
  let discordApi = null; // the connected Discord bot, for features outside linking
  if (lc.mode !== 'off' || lc.discord?.token) {
    let discord = null;
    const roleId = lc.discord?.linkedRoleId;
    // Give the "linked" role. Remembered on the link so a later missing role can be told
    // apart from a role we never managed to give.
    const giveRole = async (alderonId, link) => {
      if (!discord || !roleId) return;
      const r = await discord.setRole(link.discordId, roleId, true);
      if (r.ok) { link.roleGiven = true; linking.save(); log(`link: gave the linked role to ${link.discordName ?? link.discordId}`); }
      else log(`link: COULD NOT give the linked role to ${link.discordName ?? link.discordId} (${r.status} ${r.why ?? ''}). The bot needs Manage Roles and its role must be above the linked role.`);
    };
    linking = new Linking({
      file: lc.file, send, log, tell, cfg: { ...lc, admins: cfg.admins, where: cfg.commandChannels?.length ? `${cfg.commandChannels.join(' or ')} chat` : 'chat', replaceable: ['None', '', ...(bc.master?.role ? [bc.master.role] : [])] },
      // Still linked only if they are in the server. If we gave them the role and it is gone,
      // they left and came back (Discord drops roles on leave), so they must link again.
      isMember: async (id, link) => {
        if (!discord) return null;
        const roles = await discord.memberRoles(id);
        if (roles === null) return null;
        if (roles === false) return false;
        if (roleId && link?.roleGiven && !roles.includes(roleId)) return false;
        if (roleId && !link?.roleGiven) await giveRole(null, link);
        return true;
      },
      onLink: giveRole,
      // Discord roles mirrored into the game (linking.roleSync). An earned master role is
      // what a player falls back to if they lose the mirrored one.
      discordRoles: (id) => (discord ? discord.memberRoles(id) : Promise.resolve(null)),
      fallbackRole: async (id) => (bonuses?.state.masters?.[id] && bc.master?.role) || null,
      onUnlink: async (alderonId, link) => { if (discord && roleId && link.roleGiven) await discord.setRole(link.discordId, roleId, false); },
    });
    if (lc.discord?.token && lc.discord?.guildId) {
      const d = new DiscordBot({ token: lc.discord.token, guildId: lc.discord.guildId, commands: LINK_COMMANDS, log });
      const panels = cfg.rolePanels?.length ? new RolePanels({ discord: d, panels: cfg.rolePanels, file: cfg.rolePanelsFile, log }) : null;
      d.on('interaction', async (i) => {
        try {
          if (panels && await panels.handle(i)) return;
          const user = i.member?.user ?? i.user;
          const arg = i.data?.options?.[0]?.value;
          if (i.data?.name) log(`discord: /${i.data.name} from ${user?.global_name ?? user?.username ?? user?.id}`);
          if (i.data?.name === 'link') await d.reply(i, (await linking.redeem(arg, user.id, user.global_name ?? user.username)).message);
          // Discord's own command permissions can be opened up by mistake in the server settings,
          // so /unlink also checks here that the member is staff (admin, manage server, kick or timeout).
          else if (i.data?.name === 'unlink' && !(BigInt(i.member?.permissions ?? 0) & ((1n << 3n) | (1n << 5n) | (1n << 1n) | (1n << 40n)))) {
            log(`discord: refused /unlink from ${user?.username}: not staff`);
            await d.reply(i, 'Only staff can unlink accounts.');
          }
          else if (i.data?.name === 'unlink') await d.reply(i, linking.unlink(arg, `Discord staff ${user.username}`) ? `Unlinked ${arg}.` : `No link found for ${arg}.`);
        } catch (e) { log(`discord: command failed: ${e.message}`); }
      });
      d.start().then(async () => {
        discord = d;
        discordApi = d;
        // Daily marks (bonuses.daily) go to linked players who hold that Discord role.
        perkCheck = async (id) => {
          const link = linking.linked(id);
          const want = bc.daily?.discordRoleId;
          if (!link || !want) return false;
          const roles = await d.memberRoles(link.discordId);
          return Array.isArray(roles) && roles.includes(String(want));
        };
        if (panels) await panels.sync().catch((e) => log(`roles: panel sync failed: ${e.message}`));
        // People who linked before the role existed (or while it could not be given).
        for (const [id, link] of Object.entries(linking.state.links)) if (roleId && !link.roleGiven) await giveRole(id, link);
      }).catch((e) => log(`discord: NOT CONNECTED: ${e.message}`));
    } else if (lc.mode !== 'off') {
      log('link: no Discord bot token/guildId set, so nobody can complete a link yet');
    }
    setInterval(() => { if (rcon.connected) linking.sweep().catch((e) => log(`link: sweep failed: ${e.message}`)); }, lc.pollSec * 1000);
    log(`Linking: mode ${lc.mode}, ${Object.keys(linking.state.links).length} accounts linked, ${lc.graceMinutes} minute grace`);
  }

  // ---- growth storms (see storm.js) --------------------------------------------------
  const sc = cfg.storm;
  const storm = sc.enabled === false ? null : new GrowthStorm({ send, log, cfg: sc });
  if (storm) {
    setInterval(() => { if (rcon.connected) storm.tick().catch((e) => log(`storm: tick failed: ${e.message}`)); }, sc.tickSec * 1000);
    log(`Growth storms: ${sc.payoutGrowth} growth per ${sc.payoutMinutes} minutes in ${sc.weather.join('/')}`);
  }

  // ---- daily login streak (see streak.js) ----------------------------------------------
  const kc = cfg.streak;
  const streaks = kc.enabled === false ? null : new Streaks({ file: kc.file, send, tell, log, cfg: kc, isLinked: (id) => !linking || !!linking.linked(id) });
  if (streaks) {
    setInterval(() => { if (rcon.connected) streaks.tick().catch((e) => log(`streak: tick failed: ${e.message}`)); }, kc.tickSec * 1000);
    log(`Login streaks: ${streaks.cfg.rewards.join('/')} marks, after ${streaks.cfg.minMinutes} minutes spawned in, ${Object.keys(streaks.state.players).length} players tracked`);
  }

  // ---- family growth boost (see family.js) -------------------------------------------
  const fc = cfg.family;
  const family = fc.enabled === false || !bonuses ? null : new FamilyBoost({ send, bonuses, log, cfg: fc });
  if (family) {
    setInterval(() => { if (rcon.connected) family.tick().catch((e) => log(`family: tick failed: ${e.message}`)); }, fc.tickSec * 1000);
    log(`Family boost: baby +${family.cfg.babyBoost * 100}%, parent +${family.cfg.parentBoost * 100}% growth within ${family.cfg.rangeMeters} m`);
  }

  // ---- playtime marks (see playtime.js) ----------------------------------------------
  const pc = cfg.playtime;
  if (pc.enabled !== false) {
    const playtime = new PlaytimeMarks({ send, log, cfg: pc });
    setInterval(() => { if (rcon.connected) playtime.tick().catch((e) => log(`playtime: tick failed: ${e.message}`)); }, pc.tickSec * 1000);
    log(`Playtime marks: ${playtime.cfg.marksPerMinute} marks per minute spawned in`);
  }

  // ---- restart countdown in Discord (see restarts.js) --------------------------------
  const rc = cfg.restarts;
  if (rc.enabled !== false && rc.channelId) {
    const post = async (content) => {
      if (!discordApi) { log('restarts: Discord is not connected, notice not posted'); return null; }
      const r = await discordApi.api('POST', `/channels/${rc.channelId}/messages`, { content, allowed_mentions: { parse: [] } });
      if (!r.ok) { log(`restarts: COULD NOT post in channel ${rc.channelId} (${r.status} ${r.json?.message ?? ''}). The bot needs View Channel and Send Messages there.`); return null; }
      return r.json.id;
    };
    const remove = async (id) => { await discordApi?.api('DELETE', `/channels/${rc.channelId}/messages/${id}`); };
    const edit = async (id, content) => !!(await discordApi?.api('PATCH', `/channels/${rc.channelId}/messages/${id}`, { content }))?.ok;
    const restarts = new RestartCountdown({ post, edit, remove, file: rc.file, log, cfg: rc });
    setInterval(() => restarts.tick().catch((e) => log(`restarts: tick failed: ${e.message}`)), rc.tickSec * 1000);
    restarts.tick().catch(() => {});
    log(`Restart countdown: ${rc.timesUtc.join(', ')} UTC, Discord notices ${restarts.marks.filter((m) => m >= 60).map((m) => m / 60).join('/')} minutes${rc.warnSeconds?.length ? ` and ${rc.warnSeconds.length} second marks` : ''} before${rc.keepOld ? ', old notices kept' : ''}`);
  }

  // ---- live player report in Discord (see status.js) ---------------------------------
  const lc2 = cfg.status;
  if (lc2.enabled !== false && lc2.channelId) {
    const nextRestart = () => {
      if (!cfg.restarts.timesUtc?.length) return [];
      const t = Date.now(), day = Math.floor(t / 86400e3) * 86400e3;
      const all = [day, day + 86400e3].flatMap((d) => cfg.restarts.timesUtc.map((x) => d + parseTime(x))).filter((x) => x > t).sort((a, b) => a - b);
      return all.length ? [`Next restart: <t:${Math.round(all[0] / 1000)}:R>`] : [];
    };
    const status = new LiveStatus({
      file: lc2.file, log, cfg: lc2,
      post: async (content) => {
        if (!discordApi) return null;
        const r = await discordApi.api('POST', `/channels/${lc2.channelId}/messages`, { content, allowed_mentions: { parse: [] } });
        if (!r.ok) { log(`status: COULD NOT post in channel ${lc2.channelId} (${r.status} ${r.json?.message ?? ''}). The bot needs View Channel and Send Messages there.`); return null; }
        return r.json?.id ?? null;
      },
      edit: async (id, content) => !!(await discordApi?.api('PATCH', `/channels/${lc2.channelId}/messages/${id}`, { content, allowed_mentions: { parse: [] } }))?.ok,
      info: async () => (rcon.connected ? { players: await send('playerinfoall'), server: await send('serverinfo') } : null),
      extra: () => [...(storm?.active ? ['⛈️ Growth Storm active'] : []), ...nextRestart()],
    });
    setInterval(() => { if (discordApi) status.tick().catch((e) => log(`status: tick failed: ${e.message}`)); }, lc2.tickSec * 1000);
    log(`Live status: report in Discord channel ${lc2.channelId}, updated every ${lc2.tickSec}s`);
  }

  // ---- marks shop (see shop.js) -------------------------------------------------------
  const hc = cfg.shop;
  const shop = hc.enabled === false ? null : new Shop({ send, bonuses, storm, log, cfg: hc, file: hc.file, isLinked: (id) => !linking || !!linking.linked(id), announce: (text) => send(`systemmessageall ${safeText(text)}`) });
  if (shop) {
    setInterval(() => { if (rcon.connected) shop.tick().catch((e) => log(`shop: tick failed: ${e.message}`)); }, 60000);
    log(`Shop: ${shop.list()}`);
  }

  // Bot commands are only answered in the chat channels listed in commandChannels (e.g. Local),
  // to keep them out of Global. Anywhere else they are ignored without a reply.
  const knownCommands = () => new Set(['help', 'commands', 'unlink', ...(storm ? [sc.command] : []), ...(streaks ? [kc.command] : []), ...(shop ? [hc.command, hc.buyCommand, hc.useCommand, hc.inventoryCommand, 'inventory'] : []), ...Object.keys(cfg.commands), bc.adminCommand, bc.playerCommand, bc.survivalCommand, bc.questCommand, lc.command]);
  const wrongChannel = (chat, parsed) => {
    const allowed = (cfg.commandChannels ?? []).map((x) => String(x).toLowerCase());
    if (!allowed.length || !parsed || !chat.channel || allowed.includes(chat.channel.toLowerCase())) return false;
    if (!knownCommands().has(parsed.name)) return false;
    log(`[${chat.channel}] ${chat.player}: ${chat.message} (ignored, commands are ${cfg.commandChannels.join('/')} only)`);
    return true;
  };

  onChat(async (chat, via) => {
    const parsed = parseCommand(chat.message, cfg.prefix);
    if (wrongChannel(chat, parsed)) return;
    if (storm && parsed?.name === sc.command) {
      log(`[${via}] ${chat.player}${chat.alderonId ? ` (${chat.alderonId})` : ''}: ${chat.message}`);
      try {
        // Storm control: bot admins, or players whose game role is in storm.roles right now.
        let may = router.isAdmin(chat.player, chat.alderonId);
        if (!may && parsed.args.length && chat.alderonId) {
          const role = playersIn(await send(`playerinfo ${chat.alderonId}`))[0]?.role;
          may = !!role && sc.roles.includes(role);
        }
        const reply = await storm.command(parsed.args, { by: chat.player, may });
        log(`  ${reply}`);
        await tell(chat.player, reply);
      } catch (e) { log(`  storm command error: ${e.message}`); }
      return;
    }
    if (shop && [hc.command, hc.buyCommand, hc.useCommand, hc.inventoryCommand, 'inventory'].includes(parsed?.name)) {
      log(`[${via}] ${chat.player}${chat.alderonId ? ` (${chat.alderonId})` : ''}: ${chat.message}`);
      try {
        const who = { id: chat.alderonId, player: sanitize(chat.player) };
        const reply = parsed.name === hc.command ? shop.list()
          : parsed.name === hc.buyCommand ? await shop.purchase(parsed.args, who)
            : parsed.name === hc.useCommand ? await shop.use(parsed.args, who) : shop.inventory(chat.alderonId);
        log(`  ${reply}`);
        await tell(chat.player, reply);
      } catch (e) { log(`  shop command error: ${e.message}`); }
      return;
    }
    if (streaks && parsed?.name === kc.command) {
      log(`[${via}] ${chat.player}${chat.alderonId ? ` (${chat.alderonId})` : ''}: ${chat.message}`);
      const reply = chat.alderonId ? streaks.status(chat.alderonId) : 'Could not read your AlderonID.';
      log(`  ${reply}`);
      await tell(chat.player, reply).catch(() => {});
      return;
    }
    if (linking && (parsed?.name === lc.command || parsed?.name === 'unlink')) {
      log(`[${via}] ${chat.player}${chat.alderonId ? ` (${chat.alderonId})` : ''}: ${chat.message}`);
      let reply;
      if (parsed.name === lc.command) reply = linking.requestCode(chat.alderonId, chat.player);
      else if (!router.isAdmin(chat.player, chat.alderonId)) reply = `${sanitize(chat.player)}, ${cfg.prefix}unlink is admin-only.`;
      else {
        const who = sanitize(parsed.args.join(' '));
        reply = !who ? `Usage: ${cfg.prefix}unlink <player or AlderonID>` : linking.unlink(who, `admin ${chat.alderonId ?? chat.player}`) ? `Unlinked ${who}.` : `No link found for ${who}.`;
      }
      log(`  ${reply.replace(/code is \w+/, 'code is ******')}`); // codes stay out of the log
      await tell(chat.player, reply).catch(() => {});
      return;
    }
    const mine = bonuses && parsed?.name === bc.playerCommand;
    const surv = bonuses && parsed?.name === bc.survivalCommand;
    const quest = bonuses && parsed?.name === bc.questCommand;
    if (mine || surv || quest || (bonuses && parsed?.name === bc.adminCommand)) {
      log(`[${via}] ${chat.player}${chat.alderonId ? ` (${chat.alderonId})` : ''}: ${chat.message}`);
      try {
        const reply = mine ? bonuses.mine(chat.alderonId)
          : surv ? bonuses.survival(chat.alderonId)
          : quest ? bonuses.questProgress(chat.alderonId)
          : router.isAdmin(chat.player, chat.alderonId)
            ? await bonuses.admin(parsed.args, { by: chat.alderonId ?? chat.player, clean: sanitize, usage: cfg.prefix + bc.adminCommand })
            : `${sanitize(chat.player)}, ${cfg.prefix}${bc.adminCommand} is admin-only.`;
        log(`  ${reply}`);
        await tell(chat.player, reply);
      } catch (e) {
        log(`  bonus command error: ${e.message}`);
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
