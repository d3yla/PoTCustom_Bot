import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadConfig(file = process.env.POT_BOT_CONFIG || path.join(root, 'config.json')) {
  if (!fs.existsSync(file)) {
    throw new Error(`Config not found: ${file}\nCopy config.example.json to config.json and fill it in (or run scripts\\setup-rcon.ps1).`);
  }
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.rcon = { host: '127.0.0.1', port: 7779, timeoutMs: 5000, ...cfg.rcon };
  if (process.env.POT_RCON_PASSWORD) cfg.rcon.password = process.env.POT_RCON_PASSWORD;
  if (!cfg.rcon.password) throw new Error('rcon.password is empty in config.json');
  cfg.logFile = path.resolve(root, cfg.logFile);
  cfg.webhook = { host: '127.0.0.1', port: 8090, ...cfg.webhook };
  cfg.webhook.sampleLog = path.resolve(root, cfg.webhook.sampleLog ?? 'webhook-samples.log');
  cfg.prefix ??= '!';
  if (process.env.POT_LOG_WEBHOOKS) cfg.logWebhooks = true;
  cfg.admins = (cfg.admins ?? []).map((a) => String(a).toLowerCase());
  cfg.commands ??= {};
  cfg.bonuses = {
    adminCommand: 'bonus', playerCommand: 'inherit', survivalCommand: 'survival', questCommand: 'quests', pollSec: 10, spawnDelaySec: 5, file: 'buffs.json',
    stages: [], labels: {}, caps: {}, reapply: 'change', adoption: true, ...cfg.bonuses,
  };
  cfg.bonuses.file = path.resolve(root, cfg.bonuses.file);
  cfg.skinPrices = { prices: {}, labels: {}, ...cfg.skinPrices };
  cfg.linking = {
    mode: 'off', command: 'link', graceMinutes: 5, codeMinutes: 10, pollSec: 15, file: 'links.json',
    kickReason: 'Must link AlderonID to play on Carnage server.', exemptRoles: [], warnAtSeconds: [60], ...cfg.linking,
  };
  cfg.linking.file = path.resolve(root, cfg.linking.file);
  cfg.linking.discord = { ...cfg.linking.discord };
  if (process.env.POT_DISCORD_TOKEN) cfg.linking.discord.token = process.env.POT_DISCORD_TOKEN;
  cfg.streak = { enabled: false, command: 'streak', tickSec: 60, file: 'streaks.json', ...cfg.streak };
  cfg.streak.file = path.resolve(root, cfg.streak.file);
  cfg.shop = { enabled: false, command: 'shop', buyCommand: 'buy', useCommand: 'use', inventoryCommand: 'inv', file: 'inventory.json', items: {}, ...cfg.shop, prefix: cfg.prefix };
  cfg.shop.file = path.resolve(root, cfg.shop.file);
  cfg.family = { enabled: false, tickSec: 60, ...cfg.family };
  cfg.playtime = { enabled: false, tickSec: 60, ...cfg.playtime };
  cfg.restarts = { enabled: false, tickSec: 10, timesUtc: [], file: 'restarts.json', ...cfg.restarts };
  cfg.restarts.file = path.resolve(root, cfg.restarts.file);
  cfg.status = { enabled: false, tickSec: 60, file: 'status.json', ...cfg.status };
  cfg.status.file = path.resolve(root, cfg.status.file);
  cfg.storm = { enabled: false, command: 'storm', payoutMinutes: 10, payoutGrowth: 0, weather: ['rain', 'storm'], natural: true, tickSec: 60, roles: [], ...cfg.storm };
  cfg.rolePanels ??= [];
  cfg.rolePanelsFile = path.resolve(root, 'role-panels.json');
  return cfg;
}
