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
  cfg.healthBuff = { command: 'hpbuff', attribute: 'MaxHealth', maxPoints: 1000, pollSec: 30, eventDelaySec: 5, file: 'buffs.json', rewards: [], rewardMessage: 'You earned {points} permanent bonus health. Total {total}.', ...cfg.healthBuff };
  cfg.healthBuff.file = path.resolve(root, cfg.healthBuff.file);
  return cfg;
}
