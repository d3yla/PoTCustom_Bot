import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Rcon, encodePacket, decodePackets } from '../src/rcon.js';
import { CommandRouter, parseChatLine, sanitize } from '../src/commands.js';
import { LogTail } from '../src/logtail.js';

// --- Fake Source RCON server --------------------------------------------------
function fakeServer(password, handler) {
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      const r = decodePackets(Buffer.concat([buf, d]));
      buf = r.rest;
      for (const p of r.packets) {
        if (p.type === 3) {
          sock.write(encodePacket(p.id, 0, '')); // Source quirk: empty RESPONSE_VALUE first
          sock.write(encodePacket(p.body === password ? p.id : -1, 2, ''));
        } else if (p.type === 2) {
          const reply = handler(p.body);
          if (reply !== null) sock.write(encodePacket(p.id, 0, reply));
        }
      }
    });
  });
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res(server)));
}

test('packet encode/decode round trip, including split chunks', () => {
  const a = encodePacket(7, 2, 'announce hello');
  const b = encodePacket(8, 0, 'ünïcode');
  const both = Buffer.concat([a, b]);
  const first = decodePackets(both.subarray(0, a.length + 3));
  assert.equal(first.packets.length, 1);
  assert.deepEqual(first.packets[0], { id: 7, type: 2, body: 'announce hello' });
  const second = decodePackets(Buffer.concat([first.rest, both.subarray(a.length + 3)]));
  assert.deepEqual(second.packets[0], { id: 8, type: 0, body: 'ünïcode' });
});

test('rcon auth + commands against fake server', async () => {
  const seen = [];
  const server = await fakeServer('secret', (cmd) => { seen.push(cmd); return cmd === 'silent' ? null : `ok:${cmd}`; });
  const { port } = server.address();
  const rcon = new Rcon({ port, password: 'secret', timeoutMs: 300 });
  await rcon.connect();
  const [r1, r2, r3] = await Promise.all([rcon.send('day'), rcon.send('silent'), rcon.send('heal Bob')]);
  assert.equal(r1, 'ok:day');
  assert.equal(r2, ''); // no reply -> resolves empty after timeout
  assert.equal(r3, 'ok:heal Bob');
  assert.deepEqual(seen, ['day', 'silent', 'heal Bob']);
  rcon.close();

  const bad = new Rcon({ port, password: 'nope', timeoutMs: 500 });
  await assert.rejects(bad.connect(), /auth failed/);
  server.close();
});

// --- Command routing -----------------------------------------------------------
const cfg = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url)));
cfg.admins = ['bossrex'];
cfg.prefix = '!'; // router tests below use "!"; the live config uses "." (the game drops chat starting with "!")

test('chat pattern parses real server chat log lines', () => {
  const re = new RegExp(cfg.chatPattern);
  const line = '[2026.11.12-19.03.22:118][515]AlderonLogParse: ChannelId: 1 ChannelName: Global PlayerName: Pathos Message: .heal now AlderonId: 700-800-900 bServerAdmin: false FromWhisper: false ';
  assert.deepEqual(parseChatLine(line, re), { player: 'Pathos', message: '.heal now', alderonId: '700-800-900' });
  const spaced = '[x]AlderonLogParse: ChannelId: 2 ChannelName: Local Chat PlayerName: Big Rex Message: hi there AlderonId: 1-2-3 bServerAdmin: true FromWhisper: false';
  assert.deepEqual(parseChatLine(spaced, re), { player: 'Big Rex', message: 'hi there', alderonId: '1-2-3' });
  // Login lines also use AlderonLogParse but have no Message field
  assert.equal(parseChatLine('[x]AlderonLogParse: ServerName: S PlayerName: Pathos AlderonId: 700-800-900 BattlEyeGUID: abc', re), null);
});

test('router: heal, cooldowns, admin gating, help', () => {
  let t = 0;
  const r = new CommandRouter({ ...cfg, admins: ['bossrex'] }, { now: () => t });
  assert.deepEqual(r.handle('Bob', '!heal'), { rcon: ['heal Bob'], reply: 'Bob has been healed.' });
  assert.match(r.handle('Bob', '!heal').reply, /cooldown \(600s\)/);
  t = 601_000;
  assert.deepEqual(r.handle('Bob', '!heal').rcon, ['heal Bob']);

  assert.match(r.handle('Bob', '!night').reply, /admin-only/);
  assert.deepEqual(r.handle('BossRex', '!night').rcon, ['night']);
  assert.match(r.handle('BossRex', '!weather').reply, /Usage: !weather <type>/);
  assert.deepEqual(r.handle('BossRex', '!weather Rain').rcon, ['weather Rain']);

  assert.equal(r.handle('Bob', 'hello'), null);
  assert.equal(r.handle('Bob', '!nosuch'), null);
  const help = r.handle('Bob', '!help').reply;
  assert.match(help, /!heal/);
  assert.doesNotMatch(help, /!night/);
});

test('sanitize blocks injection into console commands', () => {
  assert.equal(sanitize('Rain"; ban Bob\nkick'), 'Rain ban Bobkick');
  const r = new CommandRouter(cfg);
  assert.deepEqual(r.handle('BossRex', '!announce hi "there"; quit').rcon, ['announce hi there quit']);
});

// --- Log tail -----------------------------------------------------------------
test('logtail picks up appended lines and restarts on truncation', async () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pot-')), 'test.log');
  fs.writeFileSync(f, 'old line\n');
  const lines = [];
  const t = new LogTail(f, { intervalMs: 20 }).start();
  t.on('line', (l) => lines.push(l));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  fs.appendFileSync(f, 'one\ntw');
  await wait(60);
  fs.appendFileSync(f, 'o\r\n');
  await wait(60);
  fs.writeFileSync(f, 'fresh\n'); // shorter than before -> treated as a new log
  await wait(60);
  t.stop();
  assert.deepEqual(lines, ['one', 'two', 'fresh']);
});

// --- Webhooks + admin by AlderonId ----------------------------------------------
import { WebhookServer, chatFromPayload } from '../src/webhook.js';

test('chatFromPayload tolerates field-name variations', () => {
  assert.deepEqual(chatFromPayload({ PlayerName: 'Bob', Message: '!heal', AlderonId: '111-222-333' }),
    { player: 'Bob', message: '!heal', alderonId: '111-222-333' });
  assert.deepEqual(chatFromPayload({ data: 1, Player: { Username: 'Amy' }, chatmessage: '!rules' }),
    { player: 'Amy', message: '!rules', alderonId: undefined });
  assert.equal(chatFromPayload({ PlayerName: 'Bob' }), null);
});

test('webhook server emits chat and logs samples', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pot-'));
  const wh = await new WebhookServer({ port: 0, sampleLog: path.join(dir, 's.log') }).start();
  const { port } = wh.server.address();
  const got = new Promise((r) => wh.once('chat', r));
  const res = await fetch(`http://127.0.0.1:${port}/PlayerChat`, { method: 'POST', body: JSON.stringify({ PlayerName: 'Bob', Message: '!heal', AlderonId: '1-2-3' }) });
  assert.equal(res.status, 200);
  assert.deepEqual(await got, { player: 'Bob', message: '!heal', alderonId: '1-2-3' });
  assert.match(fs.readFileSync(path.join(dir, 's.log'), 'utf8'), /PlayerChat .*"!heal"/);
  wh.stop();
});

test('admins by AlderonId; adminsByIdOnly ignores names', () => {
  const r = new CommandRouter({ ...cfg, admins: ['111-222-333', 'bossrex'] });
  assert.deepEqual(r.handle('Anyone', '!night', { alderonId: '111-222-333' }).rcon, ['night']);
  assert.deepEqual(r.handle('BossRex', '!night').rcon, ['night']);
  const strict = new CommandRouter({ ...cfg, admins: ['111-222-333', 'bossrex'], adminsByIdOnly: true });
  assert.match(strict.handle('BossRex', '!night').reply, /admin-only/);
});

test('webhook allowFrom rejects senders that are not listed', async () => {
  const blocked = await new WebhookServer({ port: 0, allowFrom: ['203.0.113.9'] }).start();
  let chats = 0;
  blocked.on('chat', () => chats++);
  const rejected = new Promise((r) => blocked.once('rejected', r));
  const body = JSON.stringify({ PlayerName: 'Bob', Message: '.heal' });
  const res = await fetch(`http://127.0.0.1:${blocked.server.address().port}/PlayerChat`, { method: 'POST', body }).catch((e) => e);
  assert.ok(res instanceof Error || res.status === 403);
  assert.equal(await rejected, '127.0.0.1');
  assert.equal(chats, 0);
  blocked.stop();

  const allowed = await new WebhookServer({ port: 0, allowFrom: ['127.0.0.1'] }).start();
  const got = new Promise((r) => allowed.once('chat', r));
  const ok = await fetch(`http://127.0.0.1:${allowed.server.address().port}/PlayerChat`, { method: 'POST', body });
  assert.equal(ok.status, 200);
  assert.equal((await got).player, 'Bob');
  allowed.stop();
});

import { HealthBuffs, attrValueIn, alderonIdsIn, rewardsFor } from '../src/buffs.js';

test('attrValueIn / alderonIdsIn read RCON replies', () => {
  assert.equal(attrValueIn('(getattr 123-456-789 MaxHealth): MaxHealth: 1500.5'), 1500.5);
  assert.equal(attrValueIn('(getattr Bob2 MaxHealth): 123-456-789 has MaxHealth 900'), 900);
  assert.equal(attrValueIn('(getattr): Incorrect Syntax, type /help.'), null);
  // Real replies from a live server:
  assert.equal(attrValueIn('(getattr 400-500-600 MaxHealth): Property maxhealth is 400.'), 400);
  assert.equal(attrValueIn('(getattr 400-500-600 Growth): Property growth is 0.25.'), 0.25);
  assert.deepEqual(alderonIdsIn('(playerinfoall): Total Players: 1. \nName: Sloppy2nds / AGID: 400-500-600 / Dinosaur: Dryosaurus / Role: Server Owner / Marks: 94816 / Growth: 1 / Location: (X=113591.670 Y=-361209.950 Z=-1690.230)'), ['400-500-600']);
  assert.deepEqual(alderonIdsIn('Name: Bob / AGID: 123-456-789\nName: Al / AGID: 111-222-333 / 123-456-789'), ['123-456-789', '111-222-333']);
});

function fakeGame(hp = 1000) {
  const game = { hp, mods: 0, online: true };
  game.send = async (cmd) => {
    const [name, id, , value] = cmd.split(' ');
    if (name === 'playerinfo') return cmd.includes('Bob') && game.online ? 'Name: Bob / AGID: 123-456-789' : 'Player not found';
    if (name === 'playerinfoall') return game.online ? 'Total Players: 1.\nName: Bob / AGID: 123-456-789' : 'Total Players: 0.';
    if (!game.online) return 'Player not found';
    if (name === 'getattr') return `(${cmd}): MaxHealth: ${game.hp}`;
    if (name === 'modattr') { assert.equal(id, '123-456-789'); game.hp += Number(value); game.mods++; return ''; }
    if (name === 'setattr') { game.hp = Number(value); return ''; }
    return '';
  };
  return game;
}
const tmpBuffFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'buff-')), 'buffs.json');
const BOB = '123-456-789';

test('bonus health: survives resets, never stacks, adds up, comes off cleanly', async () => {
  const file = tmpBuffFile();
  const game = fakeGame();
  const mk = () => new HealthBuffs({ file, send: game.send, maxPoints: 100 });
  let buffs = mk();

  assert.match(await buffs.command(['20', 'Bob'], { by: 'admin' }), /gained 20 permanent bonus health, total 20/);
  assert.equal(game.hp, 1020);
  await buffs.sweep(); await buffs.sweep();
  assert.equal(game.hp, 1020, 'bonus that is in place is left alone');
  assert.equal(game.mods, 1);

  buffs = mk(); // bot restart must not add it again
  await buffs.sweep();
  assert.equal(game.hp, 1020);

  game.hp = 1100; // back from character select at a higher growth: stats rebuilt
  await buffs.sweep();
  assert.equal(game.hp, 1120);

  // earning more while the old bonus is in place adds only the new points
  assert.deepEqual(await buffs.award(BOB, 30, { name: 'Bob', why: 'quest' }), { status: 'applied', added: 30, total: 50 });
  assert.equal(game.hp, 1150);

  game.hp = 1100; // reset, then earn more before the bot noticed: whole bonus goes back on once
  await buffs.award(BOB, 10, { why: 'nest' });
  assert.equal(game.hp, 1160);

  // two rewards at the same moment don't interleave
  await Promise.all([buffs.award(BOB, 5), buffs.award(BOB, 5), buffs.check(BOB)]);
  assert.equal(game.hp, 1170);

  const capped = await buffs.award(BOB, 500); // maxPoints 100
  assert.equal(capped.added, 30);
  assert.equal(game.hp, 1200);
  assert.equal((await buffs.award(BOB, 1)).status, 'capped');

  assert.match(await buffs.command(['list']), /Bob \+100/);
  assert.match(await buffs.command(['20', 'Nobody']), /Can't find/);
  assert.match(await buffs.command(['1.5', 'Bob']), /whole number/);

  assert.match(await buffs.command(['off', 'Bob']), /removed/);
  assert.equal(game.hp, 1100);
  await buffs.sweep();
  assert.equal(game.hp, 1100);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
});

test('bonus health: points earned while unreadable are stored and applied later', async () => {
  const game = fakeGame();
  const buffs = new HealthBuffs({ file: tmpBuffFile(), send: game.send });
  game.online = false;
  assert.deepEqual(await buffs.award(BOB, 25, { name: 'Bob' }), { status: 'unreadable', added: 25, total: 25 });
  assert.equal(game.hp, 1000);
  game.online = true;
  await buffs.sweep();
  assert.equal(game.hp, 1025);
});

test('bonus health: a ModAttr that does nothing is reported, not recorded', async () => {
  const send = async (cmd) => (cmd.startsWith('getattr') ? 'MaxHealth: 1000' : cmd.startsWith('playerinfo') ? 'AGID: 123-456-789' : '');
  const buffs = new HealthBuffs({ file: tmpBuffFile(), send });
  assert.match(await buffs.command(['20', 'Bob']), /couldn't apply it yet \(failed\)/);
  assert.equal(buffs.buffs[BOB].lastApplied, null);
});

test('rewardsFor matches webhook events to reward rules', () => {
  const rules = [
    { event: 'PlayerQuestComplete', where: { Quest: '^Collect' }, points: 5 },
    { event: 'PlayerJoinNest', idField: 'ChildAlderonId', nameField: 'ChildName', points: 25 },
  ];
  const quest = { Quest: 'Collect Mushrooms', PlayerName: 'Bob', PlayerAlderonId: BOB };
  assert.deepEqual(rewardsFor(rules, 'PlayerQuestComplete', quest).map((r) => [r.id, r.name, r.points]), [[BOB, 'Bob', 5]]);
  assert.equal(rewardsFor(rules, 'PlayerQuestComplete', { ...quest, Quest: 'Deliver Meat' }).length, 0);
  const nest = { PlayerName: 'Mum', PlayerAlderonId: '111-222-333', ChildName: 'Bob', ChildAlderonId: BOB };
  assert.deepEqual(rewardsFor(rules, 'playerjoinnest', nest).map((r) => [r.id, r.name, r.points]), [[BOB, 'Bob', 25]]);
  assert.equal(rewardsFor(rules, 'PlayerJoinNest', { ChildAlderonId: 'not-an-id' }).length, 0);
  assert.equal(rewardsFor(undefined, 'PlayerChat', {}).length, 0);
});
