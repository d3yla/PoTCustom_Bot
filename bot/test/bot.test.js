import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Rcon, encodePacket, decodePackets } from '../src/rcon.js';
import { CommandRouter, parseChatLine, sanitize, safeText } from '../src/commands.js';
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

import { Bonuses, attrValueIn, alderonIdsIn, playersIn, rollStage } from '../src/buffs.js';

test('RCON reply parsing (real server formats)', () => {
  assert.equal(attrValueIn('(getattr 400-500-600 MaxHealth): Property maxhealth is 400.'), 400);
  assert.equal(attrValueIn('(getattr 400-500-600 Growth): Property growth is 0.27396.'), 0.27396);
  assert.equal(attrValueIn("(getattr Bob2 MaxHealth): No player with the username 'Bob2'."), null);
  assert.equal(attrValueIn('(getattr): Incorrect Syntax, type /help.'), null);
  const all = '(playerinfoall): Total Players: 2. \nName: Sloppy2nds / AGID: 400-500-600 / Dinosaur: Dryosaurus / Role: Server Owner / Marks: 94816 / Growth: 0.5 / Location: (X=1.0 Y=-2.0 Z=3.0)\nName: DayDay / AGID: 100-200-300 / Dinosaur: - / Role: Server Owner / Marks: 0 / Growth: 0 / Location: (-)';
  assert.deepEqual(playersIn(all), [{ name: 'Sloppy2nds', id: '400-500-600', dino: 'Dryosaurus', role: 'Server Owner', growth: 0.5 }]);
  assert.deepEqual(alderonIdsIn(all), ['400-500-600', '100-200-300']);
});

test('rollStage picks from the pool without repeats', () => {
  const stage = { pick: 2, pool: [{ attribute: 'A', amount: 1 }, { attribute: 'B', amount: 2 }, { attribute: 'C', min: 10, max: 20 }] };
  for (let i = 0; i < 50; i++) {
    const picks = rollStage(stage);
    assert.equal(picks.length, 2);
    assert.notEqual(picks[0].attribute, picks[1].attribute);
    for (const p of picks) if (p.attribute === 'C') assert.ok(Number.isInteger(p.amount) && p.amount >= 10 && p.amount <= 20);
  }
  assert.deepEqual(rollStage({ pick: 'all', pool: stage.pool.slice(0, 2) }).map((p) => p.attribute).sort(), ['A', 'B']);
  assert.deepEqual(rollStage({ pool: stage.pool }, () => 0), [{ attribute: 'A', amount: 1 }]);
});

// A pretend game: one player, stats that reset to the creature's base on every spawn.
function fakeGame() {
  const BOB = '123-456-789';
  // mult: what the game multiplies a stat by right now (heal rates drop while running).
  const g = { BOB, mods: 0, online: true, growth: 0, stats: {}, marks: {}, mult: {},
    base: (attr) => ({ MaxHealth: 100 + 400 * g.growth, MaxStamina: 50, CombatWeight: 1000 + 4000 * g.growth, SprintingSpeedMultiplier: 1 }[attr]) };
  g.spawn = () => { g.stats = {}; g.marks = {}; };        // the game rebuilds the dinosaur
  g.raw = (attr) => g.stats[attr] ?? g.base(attr);        // underlying value, without the bot's marker
  g.get = (attr) => Math.round(g.raw(attr) * 1e6) / 1e6;  // what tests compare against
  g.send = async (cmd) => {
    const [name, id, attr, value] = cmd.split(' ');
    const line = `Name: Bob / AGID: ${BOB} / Dinosaur: Rex / Role: None / Marks: 0 / Growth: ${g.growth} / Location: (X=1 Y=2 Z=3)`;
    if (name === 'playerinfoall') return g.online ? `Total Players: 1. \n${line}` : 'Total Players: 0. ';
    if (name === 'playerinfo') return g.online && (id === BOB || id === 'Bob') ? line : `No player with the username '${id}'.`;
    if (!g.online || id !== BOB) return `No player with the username '${id}'.`;
    if (g.base(attr) === undefined) return `Property '${attr.toLowerCase()}' does not exist.`;
    if (name === 'getattr') return `(${cmd}): Property ${attr.toLowerCase()} is ${Math.round((g.raw(attr) + (g.marks[attr] ?? 0)) * (g.mult[attr] ?? 1) * 1e6) / 1e6}.`;
    if (name === 'modattr') {
      if (value === '0.0137') g.marks[attr] = (g.marks[attr] ?? 0) + 0.0137; // the bot's marker: kept apart so tests see clean numbers
      else { g.stats[attr] = g.raw(attr) + Number(value); g.mods++; }
      return `Property modified by ${value}.`;
    }
    if (name === 'setattr') { g.stats[attr] = Number(value) - (g.marks[attr] ?? 0); return 'Property set.'; } // the value set includes any marker
    return '';
  };
  g.event = (type, extra = {}) => [type, { PlayerName: 'Bob', PlayerAlderonId: BOB, CharacterID: 'CHAR1', CharacterName: 'Rexy', DinosaurType: 'Rex', DinosaurGrowth: g.growth, ...extra }];
  return g;
}
const tmpBuffFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'buff-')), 'buffs.json');
const STAGES = [
  { name: 'Hatchling', growth: 0, pick: 'all', pool: [{ attribute: 'MaxStamina', amount: 10 }, { attribute: 'MaxHealth', amount: 50 }] },
  { name: 'Juvenile', growth: 0.25, pick: 1, pool: [{ attribute: 'SprintingSpeedMultiplier', amount: 0.1 }] },
  { name: 'Adult', growth: 1, pick: 1, pool: [{ attribute: 'MaxHealth', min: 20, max: 20 }] },
];

test('nest inherits: rolled once per growth stage, re-applied after every spawn, never doubled', async () => {
  const g = fakeGame();
  const file = tmpBuffFile();
  const told = [];
  const mk = () => new Bonuses({ file, send: g.send, tell: async (p, t) => told.push(t), cfg: { stages: STAGES, labels: { MaxHealth: 'Max Health' } } });
  let b = mk();

  // Not nested: spawning earns nothing.
  await b.onEvent(...g.event('PlayerRespawn', { CharacterID: 'OTHER', CharacterName: 'Plain' }));
  assert.equal(g.mods, 0);
  assert.match(b.mine(g.BOB), /Plain has no inherited bonuses\./);
  await b.onEvent(...g.event('PlayerLeave', { CharacterID: 'OTHER' }));
  assert.match(b.mine(g.BOB), /Spawn in first/);

  // Joins a nest (webhook names another player's creature), then the hatchling spawns.
  await b.onEvent('PlayerJoinNest', { PlayerName: 'Mum', PlayerAlderonId: '111-222-333', ParentName: 'Mum', ChildName: 'Bob', ChildAlderonId: g.BOB, InviteType: 'Baby' });
  g.spawn();
  await b.onEvent(...g.event('PlayerRespawn'));
  assert.equal(g.get('MaxHealth'), 150);
  assert.equal(g.get('MaxStamina'), 60);
  assert.match(told.at(-1), /Rexy reached Hatchling and inherited /);
  assert.match(b.mine(g.BOB), /Max Health 50/);

  await b.sweep(); await b.sweep();
  assert.equal(g.mods, 2, 'bonuses that are in place are left alone');

  // Character select and back: stats reset, bonuses return, no new roll.
  await b.onEvent(...g.event('PlayerLeave'));
  g.spawn();
  await b.onEvent(...g.event('PlayerRespawn'));
  assert.equal(g.get('MaxHealth'), 150);
  assert.equal(told.length, 1);

  // A duplicate spawn webhook must not double anything.
  await b.onEvent(...g.event('PlayerRespawn'));
  assert.equal(g.get('MaxHealth'), 150);

  // Bot restart mid-session keeps track.
  b = mk();
  await b.sweep();
  assert.equal(g.get('MaxHealth'), 150);

  // Grows to Juvenile in play. As measured on a live server, a growth tick rebuilds every
  // stat from scratch, so the old bonuses must go back on along with the new stage.
  g.growth = 0.3; g.spawn();
  await b.sweep();
  assert.equal(g.get('SprintingSpeedMultiplier'), 1.1);
  assert.equal(g.get('MaxHealth'), g.base('MaxHealth') + 50);
  assert.equal(g.get('MaxStamina'), 60);
  assert.match(told.at(-1), /reached Juvenile/);
  g.growth = 0.31; g.spawn(); // next tick, no new stage
  await b.sweep(); await b.sweep();
  assert.equal(g.get('MaxHealth'), g.base('MaxHealth') + 50);
  assert.equal(g.get('SprintingSpeedMultiplier'), 1.1);

  // Admin-grown straight to adult after a relog: Adult rolls once, everything is applied once.
  await b.onEvent(...g.event('PlayerLeave'));
  g.growth = 1; g.spawn();
  await b.onEvent(...g.event('PlayerRespawn'));
  assert.equal(g.get('MaxHealth'), 500 + 50 + 20);
  assert.equal(g.get('MaxStamina'), 60);
  assert.deepEqual(b.current(g.BOB).c.stages, ['Hatchling', 'Juvenile', 'Adult']);
  await b.sweep();
  assert.equal(g.get('MaxHealth'), 570);

  // The player's other creature is separate.
  await b.onEvent(...g.event('PlayerLeave'));
  g.spawn();
  await b.onEvent(...g.event('PlayerRespawn', { CharacterID: 'OTHER', CharacterName: 'Plain' }));
  assert.equal(g.get('MaxHealth'), 500);
});

test('admin .bonus: add, cap, show, nest, clear', async () => {
  const g = fakeGame();
  const b = new Bonuses({ file: tmpBuffFile(), send: g.send, cfg: { stages: STAGES, caps: { MaxHealth: 60 } } });
  assert.match(await b.admin(['MaxHealth', '25', 'Bob']), /needs to be spawned in/);
  await b.onEvent(...g.event('PlayerRespawn'));
  assert.match(await b.admin(['MaxHealth', '25', 'Bob'], { by: 'admin' }), /gained MaxHealth 25, permanently/);
  assert.equal(g.get('MaxHealth'), 125);
  assert.match(await b.admin(['MaxHealth', '100', 'Bob']), /gained MaxHealth 35/); // capped at 60
  assert.equal(g.get('MaxHealth'), 160);
  assert.match(await b.admin(['MaxHealth', '5', 'Bob']), /at the cap/);
  assert.match(await b.admin(['Nonsense', '5', 'Bob']), /doesn't have a readable stat/);
  assert.match(await b.admin(['MaxHealth', '-5', 'Bob']), /Usage/);
  assert.match(await b.admin(['show', 'Bob']), /Rexy \(Rex\) - MaxHealth 60\. Nested - no/);

  assert.match(await b.admin(['nest', 'Bob'], { by: 'admin' }), /now a nested creature/);
  assert.equal(g.get('MaxStamina'), 60); // Hatchling stage rolled
  assert.equal(g.get('MaxHealth'), 160); // MaxHealth already at its cap

  assert.match(await b.admin(['clear', 'Bob'], { by: 'admin' }), /Cleared/);
  assert.equal(g.get('MaxHealth'), 100);
  assert.equal(g.get('MaxStamina'), 50);
  await b.sweep();
  assert.equal(g.get('MaxHealth'), 100);
});

test('a ModAttr that does nothing is not recorded as applied', async () => {
  const g = fakeGame();
  const send = async (cmd) => (cmd.startsWith('modattr') ? '' : g.send(cmd));
  const b = new Bonuses({ file: tmpBuffFile(), send });
  await b.onEvent(...g.event('PlayerRespawn'));
  assert.match(await b.admin(['MaxHealth', '25', 'Bob']), /didn't apply yet/);
  assert.equal(b.current(g.BOB).c.on.MaxHealth, undefined);
});

test('unique + maxInherits: no stat twice, and never more than the limit', async () => {
  const pool = ['MaxHealth', 'MaxStamina', 'SprintingSpeedMultiplier'].map((attribute) => ({ attribute, amount: 1 }));
  const stages = [0, 0.25, 0.5, 0.75, 1].map((growth, i) => ({ name: `S${i}`, growth, pick: 1, pool }));
  for (const [maxInherits, expected] of [[6, 3], [2, 2]]) {
    const g = fakeGame();
    g.growth = 1;
    const b = new Bonuses({ file: tmpBuffFile(), send: g.send, cfg: { stages, unique: true, maxInherits } });
    await b.onEvent(...g.event('PlayerRespawn'));
    await b.admin(['nest', 'Bob']);
    const { c } = b.current(g.BOB);
    assert.equal(c.stages.length, 5, 'every stage is marked reached even when nothing is left to give');
    assert.equal(c.inherited.length, expected);
    assert.equal(new Set(c.inherited).size, expected);
    assert.ok(Object.values(c.bonuses).every((n) => n === 1));
  }
});

test('a stage with a chance only pays out when the roll is lucky', async () => {
  const stages = [{ name: 'Lucky', growth: 0, chance: 0.25, text: 'got a lucky extra inherit', failText: 'Reroll luck failed! Better luck next time!', pool: [{ attribute: 'MaxHealth', amount: 7 }] }];
  for (const [roll, expected] of [[0.1, 107], [0.9, 100]]) {
    const g = fakeGame();
    const told = [];
    const b = new Bonuses({ file: tmpBuffFile(), send: g.send, tell: async (p, t) => told.push(t), random: () => roll, cfg: { stages } });
    await b.onEvent(...g.event('PlayerRespawn'));
    await b.admin(['nest', 'Bob']);
    assert.equal(g.get('MaxHealth'), expected);
    assert.deepEqual(b.current(g.BOB).c.stages, ['Lucky'], 'the chance is rolled once, never again');
    assert.equal(told.length, 1);
    assert.match(told[0], expected === 107 ? /Rexy got a lucky extra inherit MaxHealth 7/ : /^Reroll luck failed! Better luck next time!$/);
    await b.sweep();
    assert.equal(g.get('MaxHealth'), expected);
  }
});

test('safeText keeps punctuation but still blocks command injection', () => {
  assert.equal(safeText('Reroll luck failed! Better luck next time!'), 'Reroll luck failed! Better luck next time!');
  assert.equal(safeText('Rexy inherited - Max Health +50 (10%)'), 'Rexy inherited - Max Health +50 (10%)');
  assert.equal(safeText('hi"; ban Bob\n/kick `x` | $y'), 'hi ban Bobkick x  y');
});

test('player is told once per spawn when bonuses cannot be re-applied', async () => {
  const g = fakeGame();
  const told = [];
  let broken = false;
  const send = async (cmd) => {
    if (broken && cmd.startsWith('modattr')) throw new Error('RCON not connected');
    return g.send(cmd);
  };
  const b = new Bonuses({ file: tmpBuffFile(), send, tell: async (p, t) => told.push(t), cfg: { failMessage: 'Failed to reapply stats at this time.' } });
  await b.onEvent(...g.event('PlayerRespawn'));
  await b.admin(['MaxHealth', '25', 'Bob']);
  assert.deepEqual(told, []);

  broken = true;
  await b.onEvent(...g.event('PlayerLeave'));
  g.spawn();
  await b.onEvent(...g.event('PlayerRespawn')).catch(() => {});
  await b.sweep(); await b.sweep();
  assert.deepEqual(told, ['Failed to reapply stats at this time.'], 'told once, not on every retry');
  assert.equal(g.get('MaxHealth'), 100);

  broken = false; // connection back: the next check puts the bonus on
  await b.sweep();
  assert.equal(g.get('MaxHealth'), 125);
  assert.equal(told.length, 1);
});

test('nest owner gets marks when a player hatches from their nest, not for adoption or repeats', async () => {
  const g = fakeGame();
  const sent = [];
  const told = [];
  const send = async (cmd) => { sent.push(cmd); return cmd.startsWith('addmarks 999') ? "No player with the username '999-999-999'." : cmd.startsWith('addmarks') ? 'Marks added.' : g.send(cmd); };
  const b = new Bonuses({ file: tmpBuffFile(), send, tell: async (p, t) => told.push([p, t]), cfg: { nestReward: { marks: 100, pairCooldownHours: 24 } } });
  const join = (extra = {}) => b.onEvent('PlayerJoinNest', { PlayerName: 'Bob', PlayerAlderonId: g.BOB, CharacterID: 'CHAR1', ParentName: 'Mum', ParentAlderonId: '111-222-333', ChildName: 'Bob', ChildAlderonId: g.BOB, InviteType: 'Baby', ...extra });
  const marks = () => sent.filter((c) => c.startsWith('addmarks'));

  await join();
  assert.deepEqual(marks(), ['addmarks 111-222-333 100']);
  assert.deepEqual(told, [['Mum', 'Bob hatched from your nest! You earned 100 Marks.']]);
  assert.ok(b.state.characters.CHAR1.nested, 'the child is still marked as nested');

  await join(); // same pair again inside the cooldown
  assert.equal(marks().length, 1);
  await join({ ChildName: 'Al', ChildAlderonId: '222-333-444', PlayerAlderonId: '222-333-444', CharacterID: 'CHAR2' }); // a different child pays
  assert.equal(marks().length, 2);
  await join({ ChildAlderonId: '333-444-555', PlayerAlderonId: '333-444-555', InviteType: 'Adoption' });
  assert.equal(marks().length, 2, 'adoption does not pay');
  await join({ ParentAlderonId: '999-999-999', ChildAlderonId: '444-555-666', PlayerAlderonId: '444-555-666' }); // parent not reachable
  assert.equal(told.length, 2, 'no thank-you message when the marks did not go through');
  assert.equal(b.state.nestRewards['999-999-999|444-555-666'], undefined);
});

test('adoption: false means adopted players are not nested and get no inherits', async () => {
  const g = fakeGame();
  const b = new Bonuses({ file: tmpBuffFile(), send: g.send, cfg: { stages: STAGES, adoption: false } });
  const join = (InviteType) => b.onEvent('PlayerJoinNest', { PlayerName: 'Bob', PlayerAlderonId: g.BOB, CharacterID: 'CHAR1', CharacterName: 'Rexy', ParentName: 'Mum', ParentAlderonId: '111-222-333', ChildAlderonId: g.BOB, InviteType });
  await join('Adoption');
  await b.onEvent(...g.event('PlayerRespawn'));
  assert.equal(g.mods, 0);
  assert.match(b.mine(g.BOB), /no inherited bonuses\./);
  await join('Baby');
  await b.sweep();
  assert.equal(g.get('MaxHealth'), 150);
});

test('fresh spawns: 3 inherits at random stages, old creatures get none, nesting upgrades', async () => {
  const pool = ['MaxHealth', 'MaxStamina', 'SprintingSpeedMultiplier'].map((attribute) => ({ attribute, amount: 1 }));
  const five = ['Hatchling', 'Juvenile', 'Adolescent', 'Sub Adult', 'Adult'].map((name, i) => ({ name, growth: i * 0.25, pick: 1, pool: [...pool, { attribute: 'CombatWeight', amount: 1 }, { attribute: 'ArmorX', amount: 1 }] }));
  const stages = [...five, { name: 'Lucky Roll', growth: 1, chance: 1, pool: five[0].pool }];
  const cfg = { stages, unique: true, maxInherits: 6, fresh: { inherits: 3, maxGrowth: 0.3 } };
  const mkGame = () => { const g = fakeGame(); const base = g.base; g.base = (a) => (a === 'CombatWeight' || a === 'ArmorX' ? 10 : base(a)); return g; };

  // A young, un-nested creature: exactly 3 of the 5 stages pay, never the lucky roll.
  for (let run = 0; run < 20; run++) {
    const g = mkGame();
    g.growth = 0.26;
    const b = new Bonuses({ file: tmpBuffFile(), send: g.send, cfg });
    await b.onEvent(...g.event('PlayerRespawn'));
    const { c } = b.current(g.BOB);
    assert.equal(c.freshPlan.length, 3);
    assert.ok(c.freshPlan.every((n) => n !== 'Lucky Roll'));
    const early = c.freshPlan.filter((n) => n === 'Hatchling' || n === 'Juvenile').length;
    assert.equal(c.inherited.length, early, 'stages already passed pay at first spawn');
    g.growth = 1; g.spawn();
    await b.sweep();
    assert.equal(c.inherited.length, 3);
    assert.equal(new Set(c.inherited).size, 3);
    assert.deepEqual([...c.stages].sort(), [...c.freshPlan].sort());
    g.spawn(); await b.sweep(); await b.sweep();
    assert.equal(c.inherited.length, 3, 'no more than 3, ever');
  }

  // A creature first seen as an adult is not a fresh spawn.
  const g = mkGame();
  g.growth = 1;
  const b = new Bonuses({ file: tmpBuffFile(), send: g.send, cfg });
  await b.onEvent(...g.event('PlayerRespawn'));
  assert.equal(b.current(g.BOB).c.freshPlan, null);
  assert.equal(g.mods, 0);

  // A fresh spawn that turns out to be nested gets the full nested set (up to 6, no repeats).
  const g2 = mkGame();
  g2.growth = 0;
  const b2 = new Bonuses({ file: tmpBuffFile(), send: g2.send, cfg });
  await b2.onEvent(...g2.event('PlayerRespawn'));
  await b2.onEvent('PlayerJoinNest', { PlayerName: 'Bob', PlayerAlderonId: g2.BOB, CharacterID: 'CHAR1', ParentAlderonId: '111-222-333', ChildAlderonId: g2.BOB, InviteType: 'Baby' });
  g2.growth = 1; g2.spawn();
  await b2.sweep();
  const c2 = b2.current(g2.BOB).c;
  assert.equal(c2.stages.length, 6);
  assert.equal(c2.inherited.length, 5, 'pool of 5 different stats is exhausted, never repeated');
  assert.equal(new Set(c2.inherited).size, 5);
});

test('fresh spawns: fresh.min gives a random 0-3, fresh.stages keeps Hatchling out', async () => {
  const pool = ['MaxHealth', 'MaxStamina', 'SprintingSpeedMultiplier'].map((attribute) => ({ attribute, amount: 1 }));
  const stages = ['Hatchling', 'Juvenile', 'Adolescent', 'Sub Adult', 'Adult'].map((name, i) => ({ name, growth: i * 0.25, pick: 1, pool }));
  const cfg = { stages, unique: true, fresh: { inherits: 3, min: 0, maxGrowth: 0.3, stages: ['Juvenile', 'Adolescent', 'Sub Adult', 'Adult'] } };
  const counts = new Set();
  for (let run = 0; run < 80; run++) {
    const g = fakeGame();
    g.growth = 0.26;
    const b = new Bonuses({ file: tmpBuffFile(), send: g.send, cfg });
    await b.onEvent(...g.event('PlayerRespawn'));
    g.growth = 1; g.spawn();
    await b.sweep();
    const { c } = b.current(g.BOB);
    assert.ok(!c.freshPlan.includes('Hatchling'));
    assert.equal(c.inherited.length, c.freshPlan.length);
    assert.ok(c.inherited.length <= 3);
    counts.add(c.inherited.length);
  }
  assert.deepEqual([...counts].sort(), [0, 1, 2, 3]);
});

test('a fresh spawn dealt 0 inherits is told once', async () => {
  const stages = [{ name: 'Juvenile', growth: 0.25, pick: 1, pool: [{ attribute: 'MaxHealth', amount: 1 }] }];
  for (const [roll, expected] of [[0, ['Your creature received no spawn inherits.']], [0.99, []]]) {
    const g = fakeGame();
    g.growth = 0.26;
    const told = [];
    const b = new Bonuses({ file: tmpBuffFile(), send: g.send, random: () => roll, tell: async (p, t) => { if (!/inherited/.test(t)) told.push(t); }, cfg: { stages, fresh: { inherits: 1, min: 0, noneText: 'Your creature received no spawn inherits.' } } });
    await b.onEvent(...g.event('PlayerRespawn'));
    await b.sweep();
    await b.onEvent(...g.event('PlayerLeave'));
    g.spawn();
    await b.onEvent(...g.event('PlayerRespawn'));
    assert.deepEqual(told, expected);
  }
});

test('fresh.odds weights how many inherits a fresh spawn is dealt', async () => {
  const pool = ['MaxHealth', 'MaxStamina', 'SprintingSpeedMultiplier'].map((attribute) => ({ attribute, amount: 1 }));
  const stages = ['Juvenile', 'Adolescent', 'Sub Adult', 'Adult'].map((name, i) => ({ name, growth: 0.25 + i * 0.25, pick: 1, pool }));
  const tally = [0, 0, 0, 0];
  const g = fakeGame();
  g.growth = 0.26;
  for (let run = 0; run < 3000; run++) {
    const b = new Bonuses({ file: tmpBuffFile(), send: async () => '', cfg: { stages, fresh: { inherits: 3, odds: [25, 50, 50, 20] } } });
    await b.onEvent(...g.event('PlayerRespawn'));
    tally[b.current(g.BOB).c.freshPlan.length]++;
  }
  const pct = tally.map((n) => (100 * n) / 3000);
  [17.2, 34.5, 34.5, 13.8].forEach((want, i) => assert.ok(Math.abs(pct[i] - want) < 4, `${i} inherits: ${pct[i]}% vs ${want}%`));
});

import { skinAdjustment, applySkinPrice } from '../src/skins.js';

test('skin prices: refund, surcharge, upgrades, unlisted, and never more than the player has', async () => {
  // Shape of a real PlayerPurchase payload.
  const buy = (extra = {}) => ({ SkinName: 'SkinData_Theri_Secretary', Cost: 7000, UpgradeLevel: 1, CurrentMarks: 85600, PlayerAlderonId: '100-200-300', PlayerName: 'DayDay', ...extra });
  const cfg = { prices: { skindata_theri_secretary: 12000, SkinData_Theri_Default: 0, SkinData_Rex_Albino: { 1: 20000, 2: 500 } } };

  assert.equal(skinAdjustment(cfg, buy()).delta, 5000);
  assert.equal(skinAdjustment(cfg, buy({ SkinName: 'SkinData_Theri_Default', Cost: 3000 })).delta, -3000);
  assert.equal(skinAdjustment(cfg, buy({ UpgradeLevel: 2 })), null, 'a plain price only covers the first purchase');
  assert.equal(skinAdjustment(cfg, buy({ SkinName: 'SkinData_Rex_Albino', UpgradeLevel: 2, Cost: 2000 })).delta, -1500);
  assert.equal(skinAdjustment(cfg, buy({ SkinName: 'SkinData_Other' })), null);
  assert.equal(skinAdjustment({}, buy()), null);
  const poor = skinAdjustment(cfg, buy({ CurrentMarks: 1200 }));
  assert.equal(poor.delta, 1200);
  assert.equal(poor.short, true);

  const sent = []; const told = [];
  const io = { send: async (c) => { sent.push(c); return ''; }, tell: async (p, t) => told.push(t), label: () => 'Secretary' };
  assert.match(await applySkinPrice(skinAdjustment(cfg, buy()), io), /server price 12000, charged 5000$/);
  await applySkinPrice(skinAdjustment(cfg, buy({ SkinName: 'SkinData_Theri_Default', Cost: 3000 })), io);
  await applySkinPrice(skinAdjustment({ prices: { SkinData_Theri_Secretary: 7000 } }, buy()), io);
  assert.deepEqual(sent, ['removemarks 100-200-300 5000', 'addmarks 100-200-300 3000']);
  assert.deepEqual(told, ['Secretary costs 12000 Marks here. 5000 extra Marks charged.', 'Secretary costs 0 Marks here. 3000 Marks refunded.']);
});

test('survival: marks at 10h then every 5h, role once, clock resets on death, gaps are not paid', async () => {
  const g = fakeGame();
  let role = 'None';
  const sent = []; const told = [];
  const send = async (cmd) => {
    sent.push(cmd);
    if (cmd.startsWith('promote')) { role = cmd.split(' ').slice(2).join(' '); return 'Promoted.'; }
    if (cmd.startsWith('addmarks')) return 'Marks added.';
    return (await g.send(cmd)).replace('Role: None', `Role: ${role}`);
  };
  let t = 0;
  const b = new Bonuses({ file: tmpBuffFile(), send, now: () => t, tell: async (p, x) => told.push(x), cfg: { survival: { role: 'Survivalist', firstHours: 10, everyHours: 5, marks: 1000 } } });
  const paid = () => sent.filter((c) => c.startsWith('addmarks')).length;
  const play = async (hours) => { for (let i = 0; i < hours * 120; i++) { t += 30000; await b.sweep(); } };

  await b.onEvent(...g.event('PlayerRespawn'));
  await b.sweep();
  await play(9.9);
  assert.equal(paid(), 0);
  assert.match(b.survival(g.BOB), /Rexy has survived 9h 5\dm\. Next reward at 10h\./);
  await play(0.2);
  assert.equal(paid(), 1);
  assert.deepEqual(sent.filter((c) => c.startsWith('promote')), ['promote 123-456-789 Survivalist']);
  assert.deepEqual(told.slice(-2), ['Rexy has survived 10 hours! You earned 1000 Marks.', 'Rexy has survived 10 hours! You are now a Survivalist!']);

  await play(10); // 15h and 20h
  assert.equal(paid(), 3);
  assert.equal(sent.filter((c) => c.startsWith('promote')).length, 1, 'role is only given once');
  assert.equal(told.at(-1), 'Rexy has survived 20 hours! You earned 1000 Marks.');

  // Offline for a day: the clock does not run while logged out.
  await b.onEvent(...g.event('PlayerLeave', { FromDeath: false }));
  t += 24 * 3600e3;
  await b.sweep();
  await b.onEvent(...g.event('PlayerRespawn'));
  await b.sweep();
  assert.match(b.survival(g.BOB), /survived 20h/);
  assert.equal(paid(), 3);

  // Death resets the streak; it can be earned again.
  await b.onEvent(...g.event('PlayerLeave', { FromDeath: true }));
  g.spawn();
  await b.onEvent(...g.event('PlayerRespawn'));
  await b.sweep();
  assert.match(b.survival(g.BOB), /survived 0h 0m\. Next reward at 10h/);
  await play(10.1);
  assert.equal(paid(), 4);
});

test('survival: staff and other roles are never overwritten', async () => {
  const g = fakeGame();
  const sent = [];
  const send = async (cmd) => { sent.push(cmd); return cmd.startsWith('addmarks') ? 'ok' : (await g.send(cmd)).replace('Role: None', 'Role: Moderator'); };
  let t = 0;
  const b = new Bonuses({ file: tmpBuffFile(), send, now: () => t, cfg: { survival: { role: 'Survivalist', firstHours: 1, everyHours: 1, marks: 5, maxHours: 2 } } });
  await b.onEvent(...g.event('PlayerRespawn'));
  await b.sweep();
  for (let i = 0; i < 600; i++) { t += 30000; await b.sweep(); }
  assert.equal(sent.filter((c) => c.startsWith('promote')).length, 0);
  assert.equal(sent.filter((c) => c.startsWith('addmarks')).length, 2, 'maxHours stops the payouts');
  assert.match(b.survival(g.BOB), /No more rewards for this life/);
});

test('survival: hourly damage bonus for this life only, on top of permanent bonuses', async () => {
  const g = fakeGame();
  const base = g.base; g.base = (a) => (a === 'DamageMultiplier' ? 1 : base(a));
  let role = 'None';
  const told = [];
  const send = async (cmd) => {
    if (cmd.startsWith('promote')) { role = 'Survivalist'; return 'ok'; }
    return (await g.send(cmd)).replace('Role: None', `Role: ${role}`);
  };
  let t = 0;
  const cfg = { labels: { DamageMultiplier: 'Damage' }, survival: { role: 'Survivalist', roleHours: 3, firstHours: 1, everyHours: 1, attribute: 'DamageMultiplier', amount: 0.02, text: 'Damage is now +{total}%.', textScale: 100 } };
  const b = new Bonuses({ file: tmpBuffFile(), send, now: () => t, tell: async (p, x) => told.push(x), cfg });
  const play = async (hours) => { for (let i = 0; i < hours * 120; i++) { t += 30000; await b.sweep(); } };
  const dmg = () => Math.round(g.get('DamageMultiplier') * 100) / 100;

  await b.onEvent(...g.event('PlayerRespawn'));
  await b.admin(['MaxHealth', '25', 'Bob']); // a permanent bonus alongside
  await b.sweep();
  await play(1.01);
  assert.equal(dmg(), 1.02);
  assert.equal(told.at(-1), 'Rexy has survived 1 hour! Damage is now +2%.');
  await play(2);
  assert.equal(dmg(), 1.06);
  assert.deepEqual(told.slice(-2), ['Rexy has survived 3 hours! Damage is now +6%.', 'Rexy has survived 3 hours! You are now a Survivalist!']);
  assert.match(b.survival(g.BOB), /Survival bonus - Damage 0\.06\. Next reward at 4h\./);

  // Relog: the life bonus comes back with the permanent one.
  await b.onEvent(...g.event('PlayerLeave', { FromDeath: false }));
  g.spawn();
  await b.onEvent(...g.event('PlayerRespawn'));
  assert.equal(dmg(), 1.06);
  assert.equal(g.get('MaxHealth'), 125);

  // Death: damage bonus gone, permanent bonus stays, clock restarts.
  await b.onEvent(...g.event('PlayerLeave', { FromDeath: true }));
  g.spawn();
  await b.onEvent(...g.event('PlayerRespawn'));
  await b.sweep(); await b.sweep();
  assert.equal(dmg(), 1);
  assert.equal(g.get('MaxHealth'), 125);
  await play(1.01);
  assert.equal(dmg(), 1.02);
});

test('survival: maxBonus caps the stat, the role still arrives later', async () => {
  const g = fakeGame();
  const base = g.base; g.base = (a) => (a === 'DamageMultiplier' ? 1 : base(a));
  let role = 'None';
  const told = [];
  const send = async (cmd) => { if (cmd.startsWith('promote')) { role = 'Survivalist'; return 'ok'; } return (await g.send(cmd)).replace('Role: None', `Role: ${role}`); };
  let t = 0;
  const cfg = { survival: { role: 'Survivalist', roleHours: 10, firstHours: 1, everyHours: 1, attribute: 'DamageMultiplier', amount: 0.01, maxBonus: 0.05, text: 'Ability damage is now +{total}%.', textScale: 100 } };
  const b = new Bonuses({ file: tmpBuffFile(), send, now: () => t, tell: async (p, x) => told.push(x), cfg });
  const play = async (hours) => { for (let i = 0; i < hours * 120; i++) { t += 30000; await b.sweep(); } };
  await b.onEvent(...g.event('PlayerRespawn'));
  await b.sweep();
  await play(8);
  assert.equal(Math.round(g.get('DamageMultiplier') * 100), 105);
  assert.equal(told.length, 5);
  assert.equal(told.at(-1), 'Rexy has survived 5 hours! Ability damage is now +5%.');
  assert.match(b.survival(g.BOB), /Survival bonus is at its maximum\./);
  await play(2.1);
  assert.equal(told.at(-1), 'Rexy has survived 10 hours! You are now a Survivalist!');
  assert.equal(told.length, 6);
  assert.equal(Math.round(g.get('DamageMultiplier') * 100), 105);
});


test('hatching an existing creature again (same CharacterID) wipes it and re-rolls', async () => {
  const g = fakeGame();
  const told = [];
  let n = 0;
  const pool = ['MaxHealth', 'MaxStamina', 'SprintingSpeedMultiplier'].map((attribute) => ({ attribute, amount: 1 }));
  const stages = ['Hatchling', 'Juvenile'].map((name, i) => ({ name, growth: i * 0.25, pick: 1, pool }));
  const b = new Bonuses({ file: tmpBuffFile(), send: g.send, tell: async (p, t) => told.push(t), random: () => (n++ % 7) / 7, cfg: { stages, unique: true, fresh: { inherits: 1, stages: ['Juvenile'] } } });
  const join = () => b.onEvent('PlayerJoinNest', { PlayerName: 'Bob', PlayerAlderonId: g.BOB, CharacterID: 'CHAR1', CharacterName: 'Rexy', DinosaurGrowth: 0, ParentName: 'Mum', ParentAlderonId: '111-222-333', ChildAlderonId: g.BOB, InviteType: 'Baby' });

  // Starts life as a fresh spawn with one inherit.
  g.growth = 0.26;
  await b.onEvent(...g.event('PlayerRespawn'));
  const c = b.current(g.BOB).c;
  assert.deepEqual(c.stages, ['Juvenile']);
  const first = { ...c.bonuses };
  assert.equal(Object.keys(first).length, 1);

  // Hatched from a nest: back to growth 0, same CharacterID.
  await b.onEvent(...g.event('PlayerLeave'));
  g.growth = 0; g.spawn();
  await b.onEvent(...g.event('PlayerRespawn'));
  await join();
  await b.sweep();
  assert.deepEqual(c.stages, ['Hatchling'], 'old stage history is gone, Hatchling rolled');
  assert.equal(Object.keys(c.bonuses).length, 1);
  assert.equal(c.freshPlan, null);
  assert.ok(c.nested);
  for (const a of ['MaxHealth', 'MaxStamina', 'SprintingSpeedMultiplier']) assert.equal(g.get(a), g.base(a) + (c.bonuses[a] ?? 0), `${a} carries only the new inherit`);

  g.growth = 0.3; g.spawn();
  await b.sweep();
  assert.deepEqual(c.stages, ['Hatchling', 'Juvenile'], 'Juvenile rolls again for the new life');
  assert.equal(c.inherited.length, 2);

  // Hatched a third time: wiped again.
  g.growth = 0; g.spawn();
  await join();
  await b.sweep();
  assert.deepEqual(c.stages, ['Hatchling']);
  assert.equal(c.inherited.length, 1);
  assert.equal(c.log.filter((l) => /hatched again/.test(l.why)).length, 2);
});

import { DiscordLog, describeEvent } from '../src/discordlog.js';

test('discord log: batches lines, disables mentions, backs off on 429, survives errors', async () => {
  const posts = [];
  let mode = 'ok';
  const fetchFn = async (url, opts) => {
    if (mode === 'throw') throw new Error('network down');
    if (mode === '429') return { status: 429, ok: false, json: async () => ({ retry_after: 2 }) };
    posts.push(JSON.parse(opts.body));
    return { status: 204, ok: true };
  };
  const errors = [];
  const d = new DiscordLog({ url: 'https://example.invalid/hook', username: 'Carnagebot', fetchFn, onError: (e) => errors.push(e.message) });
  d.push('one @everyone `tick`'); d.push('two');
  await d.flush(1000);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].content, "```\none @everyone 'tick'\ntwo\n```");
  assert.deepEqual(posts[0].allowed_mentions, { parse: [] });
  assert.equal(posts[0].username, 'Carnagebot');

  for (let i = 0; i < 100; i++) d.push('x'.repeat(100));
  await d.flush(2000);
  assert.ok(posts[1].content.length <= 2000);
  assert.ok(d.queue.length > 0 && d.queue.length < 100, 'the rest waits for the next flush');

  mode = '429';
  const left = d.queue.length;
  await d.flush(3000);
  assert.equal(d.queue.length, left);
  mode = 'ok';
  await d.flush(4000);
  assert.equal(d.queue.length, left, 'still backing off');
  await d.flush(5001);
  assert.ok(d.queue.length < left);

  mode = 'throw';
  await d.flush(10000);
  assert.deepEqual(errors, ['network down']);
});

test('describeEvent gives one readable line per game event', () => {
  assert.equal(describeEvent('PlayerRespawn', { PlayerName: 'DayDay', CharacterName: 'ree', DinosaurType: 'Leviathan', DinosaurGrowth: 1 }), 'spawn: DayDay as ree (Leviathan, growth 1.00)');
  assert.equal(describeEvent('PlayerLeave', { PlayerName: 'DayDay', CharacterName: 'ree', FromDeath: true }), 'death: DayDay as ree');
  assert.equal(describeEvent('PlayerQuestComplete', { PlayerName: 'Bob', Quest: 'Young Grove' }), 'quest: Bob completed Young Grove');
  assert.equal(describeEvent('PlayerJoinNest', { ChildName: 'Bob', ParentName: 'Mum', InviteType: 'Baby' }), "nest: Bob joined Mum's nest (Baby)");
  assert.match(describeEvent('SomethingNew', { a: 1 }), /^SomethingNew: \{"a":1\}$/);
});

import { Linking, connectedIn } from '../src/linking.js';

function linkWorld(cfg = {}) {
  const w = { t: 0, online: [], sent: [], told: [], member: true };
  w.line = (p) => `Name: ${p.name} / AGID: ${p.id} / Dinosaur: ${p.dino ?? '-'} / Role: ${p.role ?? 'None'} / Marks: 0 / Growth: 0 / Location: (-)`;
  w.send = async (cmd) => {
    if (cmd === 'playerinfoall') return `Total Players: ${w.online.length}. \n${w.online.map(w.line).join('\n')}`;
    w.sent.push(cmd);
    return 'ok';
  };
  let n = 0;
  w.link = new Linking({
    file: tmpBuffFile(), send: w.send, now: () => w.t, random: (max) => n++ % max,
    tell: async (p, x) => w.told.push([p, x]), isMember: async () => w.member,
    cfg: { mode: 'enforce', exemptRoles: ['Moderator'], admins: ['999-999-999'], ...cfg },
  });
  w.wait = async (sec) => { for (let i = 0; i < sec / 15; i++) { w.t += 15000; await w.link.sweep(); } };
  w.kicks = () => w.sent.filter((c) => c.startsWith('kick'));
  w.code = (id, name) => /code is (\w+)/.exec(w.link.requestCode(id, name))[1];
  return w;
}
const BOBP = { name: 'Bob', id: '123-456-789' };

test('connectedIn lists players on character select too', () => {
  assert.deepEqual(connectedIn('Total Players: 1. \nName: DayDay / AGID: 100-200-300 / Dinosaur: - / Role: Server Owner / Marks: 0 / Growth: 0 / Location: (-)'), [{ name: 'DayDay', id: '100-200-300', role: 'Server Owner', spawned: false }]);
});

test('linking: unlinked player is warned, then kicked after 5 minutes; timer restarts on rejoin', async () => {
  const w = linkWorld();
  w.online = [BOBP];
  await w.link.sweep();
  assert.match(w.told[0][1], /must link your AlderonID.*Type \.link.*5 minutes/);
  await w.wait(235);
  assert.equal(w.kicks().length, 0);
  await w.wait(15);
  assert.match(w.told.at(-1)[1], /seconds left to link/);
  await w.wait(60);
  assert.deepEqual(w.kicks(), ['kick 123-456-789 Must link AlderonID to play on Carnage server.']);

  // Rejoins: a fresh 5 minutes. Leaving early also resets it.
  await w.link.sweep();
  await w.wait(240);
  assert.equal(w.kicks().length, 1);
  w.online = [];
  await w.link.sweep();
  w.online = [BOBP];
  await w.wait(240);
  assert.equal(w.kicks().length, 1, 'left and came back: timer started over');
  await w.wait(75);
  assert.equal(w.kicks().length, 2);
});

test('linking: free trial lets an unlinked player play for trialHours in total, then the timer and kick apply', async () => {
  const w = linkWorld({ trialHours: 1, graceMinutes: 5 });
  const BOBS = { ...BOBP, dino: 'Rex' }; // spawned in
  w.online = [BOBP];
  await w.link.sweep();
  await w.wait(20 * 60); // in the character menu: not counted
  w.online = [BOBS]; await w.link.sweep();
  assert.match(w.told[0][1], /^Welcome! Your free trial has 60 minutes of playtime left\. Link your AlderonID/);
  await w.wait(30 * 60);
  assert.equal(w.told.length, 1, 'no nagging during the trial');
  w.online = []; await w.wait(3600); // away for an hour: not counted
  w.online = [BOBS]; await w.link.sweep();
  assert.match(w.told[1][1], /free trial has 30 minutes of playtime left/);
  await w.wait(29 * 60);
  assert.equal(w.kicks().length, 0);
  await w.wait(120);
  assert.match(w.told.at(-1)[1], /^Your free trial is over\. Link your AlderonID to Discord to keep playing\. Type \.link .* You have 5 minutes\.$/);
  await w.wait(5 * 60);
  assert.equal(w.kicks().length, 1, 'kicked 5 minutes after the trial ran out');
  w.online = []; await w.link.sweep(); w.online = [BOBP];
  await w.link.sweep();
  assert.match(w.told.at(-1)[1], /^Your free trial is over/, 'coming back: straight to the 5 minute timer');
  await w.wait(5 * 60);
  assert.equal(w.kicks().length, 2);
  assert.ok(w.link.state.trial[BOBP.id].seconds >= 3600);
});

test('linking: code from game + /link in Discord links the account and stops the kicks', async () => {
  const w = linkWorld();
  w.online = [BOBP];
  await w.link.sweep();
  const code = w.code(BOBP.id, 'Bob');
  assert.match(code, /^[A-Z2-9]{6}$/);
  assert.equal((await w.link.redeem('nope12', 'D1', 'bob#1')).ok, false);
  const res = await w.link.redeem(` ${code.toLowerCase()} `, 'D1', 'bob#1');
  assert.equal(res.ok, true);
  assert.match(w.link.requestCode(BOBP.id, 'Bob'), /already linked/);
  assert.equal((await w.link.redeem(code, 'D1', 'bob#1')).ok, false, 'a code works once');
  await w.wait(600);
  assert.equal(w.kicks().length, 0);

  // One AlderonID per Discord account, one Discord account per AlderonID.
  const al = { name: 'Al', id: '222-333-444' };
  assert.match((await w.link.redeem(w.code(al.id, 'Al'), 'D1', 'bob#1')).message, /already linked to AlderonID 123-456-789/);
  w.link.unlink('Bob'); // free Bob's AlderonID, then someone else tries to take a linked one
  await w.link.redeem(w.code(BOBP.id, 'Bob'), 'D1', 'bob#1');
  w.link.state.codes.ZZZZZZ = { alderonId: BOBP.id, name: 'Bob', expires: w.t + 60000 };
  assert.match((await w.link.redeem('ZZZZZZ', 'D2', 'eve#2')).message, /different Discord account/);

  // Expired codes are refused.
  const old = w.code(al.id, 'Al');
  w.t += 11 * 60000;
  assert.equal((await w.link.redeem(old, 'D3', 'al#3')).ok, false);
});

test('linking: leaving the Discord server unlinks; staff and bot admins are exempt; warn mode never kicks', async () => {
  const w = linkWorld();
  w.online = [BOBP];
  await w.link.redeem(w.code(BOBP.id, 'Bob'), 'D1', 'bob#1');
  w.member = false;
  await w.link.sweep();
  assert.equal(w.link.linked(BOBP.id), null);
  assert.match(w.told.map((x) => x[1]).join('|'), /left our Discord.*unlinked/);
  await w.wait(315);
  assert.equal(w.kicks().length, 1);

  const w2 = linkWorld();
  w2.online = [{ name: 'Mod', id: '111-111-111', role: 'Moderator' }, { name: 'Owner', id: '999-999-999' }];
  await w2.wait(900);
  assert.equal(w2.kicks().length, 0);
  assert.equal(w2.told.length, 0);

  const w3 = linkWorld({ mode: 'warn' });
  w3.online = [BOBP];
  await w3.wait(900);
  assert.equal(w3.kicks().length, 0);
  assert.ok(w3.told.length >= 1);

  const w4 = linkWorld({ mode: 'off' });
  w4.online = [BOBP];
  await w4.wait(900);
  assert.equal(w4.told.length, 0);

  // Discord unreachable: a linked player is left alone and keeps their link.
  const w5 = linkWorld();
  w5.online = [BOBP];
  await w5.link.redeem(w5.code(BOBP.id, 'Bob'), 'D1', 'bob#1');
  w5.member = null;
  await w5.wait(900);
  assert.ok(w5.link.linked(BOBP.id));
  assert.equal(w5.kicks().length, 0);
});

test('linking: onLink / onUnlink hooks fire, and isMember is given the link record', async () => {
  const calls = [];
  const w = linkWorld();
  w.link.onLink = async (id, link) => { calls.push(['link', id, link.discordId]); link.roleGiven = true; };
  w.link.onUnlink = async (id, link) => calls.push(['unlink', id, link.roleGiven]);
  w.link.isMember = async (discordId, link) => { calls.push(['check', discordId, link.roleGiven]); return false; };
  w.online = [BOBP];
  await w.link.redeem(w.code(BOBP.id, 'Bob'), 'D1', 'bob#1');
  await new Promise((r) => setImmediate(r));
  await w.link.sweep();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, [['link', BOBP.id, 'D1'], ['check', 'D1', true], ['unlink', BOBP.id, true]]);
});

import { RolePanels, panelMessage } from '../src/rolepanels.js';

test('role panels: one button per role, click toggles, only listed roles', async () => {
  const panel = { key: 'main', channelId: 'C1', roles: [{ id: '11', emoji: '🔔' }, { id: '22', emoji: '📝', label: 'Notes' }] };
  const msg = panelMessage(panel, { 11: 'Announcements' });
  assert.deepEqual(msg.components[0].components.map((b) => [b.custom_id, b.label, b.emoji.name]), [['role:11', 'Announcements', '🔔'], ['role:22', 'Notes', '📝']]);
  assert.equal(panelMessage({ roles: Array.from({ length: 7 }, (_, n) => ({ id: String(n) })) }).components.length, 2);

  const calls = []; const replies = [];
  const discord = {
    guildId: 'G',
    api: async (method, path) => { calls.push(`${method} ${path}`); return path.endsWith('/roles') ? { ok: true, json: [{ id: '11', name: 'Announcements' }, { id: '22', name: 'Patch Notes' }] } : { ok: true, json: { id: 'M1' } }; },
    setRole: async (user, role, on) => { calls.push(`${on ? 'give' : 'take'} ${role} ${user}`); return { ok: true }; },
    reply: async (i, text) => replies.push(text),
  };
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'panel-')), 'p.json');
  const rp = new RolePanels({ discord, panels: [panel], file });
  await rp.sync();
  assert.ok(calls.includes('POST /channels/C1/messages'));
  await new RolePanels({ discord, panels: [panel], file }).sync();
  assert.ok(calls.includes('PATCH /channels/C1/messages/M1'), 'a restart edits the panel instead of reposting');

  const click = (role, roles) => rp.handle({ type: 3, data: { custom_id: `role:${role}` }, member: { user: { id: 'U1', username: 'bob' }, roles } });
  assert.equal(await click('11', []), true);
  assert.equal(await click('11', ['11']), true);
  assert.deepEqual(calls.filter((c) => /give|take/.test(c)), ['give 11 U1', 'take 11 U1']);
  assert.match(replies[0], /You now have \*\*Announcements\*\*/);
  assert.match(replies[1], /Removed \*\*Announcements\*\*/);
  await click('99', []); // a role that is not on any panel is never granted
  assert.equal(calls.filter((c) => /give|take/.test(c)).length, 2);
  assert.equal(await rp.handle({ type: 2, data: { name: 'link' } }), false);
});

test('tiered inherits: +1/+2/+3 as a percentage of the creature\'s own stat, recalculated as it grows', async () => {
  const pool = [{ attribute: 'MaxHealth', tiers: [5, 10, 15] }];
  assert.deepEqual(rollStage({ pool }, () => 0), [{ attribute: 'MaxHealth', percent: 5, tier: 1 }]);
  assert.deepEqual(rollStage({ pool }, () => 0.99), [{ attribute: 'MaxHealth', percent: 15, tier: 3 }]);
  assert.deepEqual(rollStage({ pool: [{ attribute: 'MaxHealth', tiers: [5, 10, 15], tierWeights: [0, 1, 0] }] }), [{ attribute: 'MaxHealth', percent: 10, tier: 2 }]);

  const g = fakeGame();
  const told = [];
  const stages = [
    { name: 'Hatchling', growth: 0, pick: 1, pool: [{ attribute: 'MaxHealth', tiers: [5, 10, 15] }] },
    { name: 'Juvenile', growth: 0.25, pick: 1, pool: [{ attribute: 'MaxHealth', tiers: [5, 10, 15] }, { attribute: 'MaxStamina', tiers: [5, 8, 12] }] },
  ];
  const b = new Bonuses({ file: tmpBuffFile(), send: g.send, tell: async (p, t) => told.push(t), random: () => 0.5, cfg: { stages, unique: true, labels: { MaxHealth: 'Max Health', MaxStamina: 'Max Stamina' } } });
  await b.onEvent(...g.event('PlayerRespawn'));
  await b.admin(['nest', 'Bob']);
  assert.equal(g.get('MaxHealth'), 110, 'base 100 + 10%');
  assert.equal(told.at(-1), 'Rexy reached Hatchling and inherited +2 Max Health (+10%)');
  assert.equal(b.mine(g.BOB), 'Rexy has inherited +2 Max Health (+10%)');
  await b.sweep(); await b.sweep();
  assert.equal(g.mods, 1);

  g.growth = 0.5; g.spawn(); // base health is now 300
  await b.sweep();
  assert.equal(g.get('MaxHealth'), 330, '10% of the new, bigger base');
  assert.equal(g.get('MaxStamina'), 54, 'Juvenile rolled the other stat: 8% of 50');
  assert.match(b.mine(g.BOB), /\+2 Max Health \(\+10%\), \+2 Max Stamina \(\+8%\)/);

  await b.onEvent(...g.event('PlayerLeave'));
  g.spawn();
  await b.onEvent(...g.event('PlayerRespawn'));
  assert.equal(g.get('MaxHealth'), 330);
  assert.equal(g.get('MaxStamina'), 54);

  // A flat admin bonus on the same stat stacks with the percentage.
  await b.admin(['MaxHealth', '20', 'Bob']);
  assert.equal(g.get('MaxHealth'), 350);
  g.growth = 1; g.spawn();
  await b.sweep();
  assert.equal(g.get('MaxHealth'), 500 + 50 + 20);
});

test('showPercent: false hides tier sizes from players but not from admins', async () => {
  const g = fakeGame();
  const told = [];
  const stages = [{ name: 'Hatchling', growth: 0, pick: 1, pool: [{ attribute: 'MaxHealth', tiers: [5, 10, 15], tierWeights: [60, 35, 5] }] }];
  const b = new Bonuses({ file: tmpBuffFile(), send: g.send, tell: async (p, t) => told.push(t), random: () => 0.7, cfg: { stages, showPercent: false, labels: { MaxHealth: 'Max Health' } } });
  await b.onEvent(...g.event('PlayerRespawn'));
  const reply = await b.admin(['nest', 'Bob']);
  assert.equal(told.at(-1), 'Rexy reached Hatchling and inherited +2 Max Health');
  assert.equal(b.mine(g.BOB), 'Rexy has inherited +2 Max Health');
  assert.match(await b.admin(['show', 'Bob']), /\+2 Max Health \(\+10%\)/);
  assert.equal(g.get('MaxHealth'), 110);
  assert.match(reply, /now a nested creature/);
});

test('tier odds 60/35/5 come out as asked', () => {
  const tally = [0, 0, 0];
  for (let i = 0; i < 20000; i++) tally[rollStage({ pool: [{ attribute: 'A', tiers: [5, 8, 15], tierWeights: [60, 35, 5] }] })[0].tier - 1]++;
  [60, 35, 5].forEach((want, i) => assert.ok(Math.abs(tally[i] / 200 - want) < 2, `tier ${i + 1}: ${tally[i] / 200}%`));
});

test('stats that move during play never cause a bonus to be added twice', async () => {
  const g = fakeGame();
  const base = g.base; g.base = (a) => (a === 'BleedingHealRate' ? 0.032 : base(a));
  const stages = [{ name: 'Hatchling', growth: 0, pick: 'all', pool: [{ attribute: 'BleedingHealRate', tiers: [5, 8, 15] }, { attribute: 'MaxHealth', tiers: [5, 10, 15] }] }];
  const b = new Bonuses({ file: tmpBuffFile(), send: g.send, random: () => 0, cfg: { stages } });

  // Hatches while running: bleed heal reads a quarter of its real value.
  g.mult.BleedingHealRate = 0.25;
  await b.onEvent(...g.event('PlayerRespawn'));
  await b.admin(['nest', 'Bob']);
  assert.equal(g.get('BleedingHealRate'), 0.0336, '5% of the true 0.032, not of the 0.008 on screen');
  assert.equal(g.get('MaxHealth'), 105);
  const mods = g.mods;

  // Stops, rests, runs again: the reading swings, the bot must not touch anything.
  for (const m of [1, 2, 0.25, 0.5, 1]) { g.mult.BleedingHealRate = m; await b.sweep(); await b.sweep(); }
  assert.equal(g.mods, mods);
  assert.equal(g.get('BleedingHealRate'), 0.0336);

  // A buff changes one of the marker stats on its own: still not a rebuild.
  g.stats.MaxStamina = 80;
  await b.sweep();
  assert.equal(g.mods, mods);

  // A real rebuild (growth tick) while resting at double rate: bonuses go back on, once, exact.
  g.mult.BleedingHealRate = 2;
  g.growth = 0.1; g.spawn();
  await b.sweep(); await b.sweep(); await b.sweep();
  assert.equal(g.get('BleedingHealRate'), 0.0336);
  assert.equal(g.get('MaxHealth'), 140 * 1.05);

  // Cleared by an admin: everything comes off.
  await b.admin(['clear', 'Bob']);
  assert.equal(g.get('BleedingHealRate'), 0.032);
  assert.equal(g.get('MaxHealth'), 140);
});

test('master role: needs hours survived AND quests on the same creature; pays once per creature', async () => {
  const g = fakeGame();
  let role = 'None';
  const sent = []; const told = [];
  const send = async (cmd) => {
    sent.push(cmd);
    if (cmd.startsWith('promote')) { role = cmd.split(' ').slice(2).join(' '); return `User ${g.BOB} has been promoted to ${role}.`; }
    if (cmd.startsWith('addmarks')) return 'Marks added.';
    return (await g.send(cmd)).replace('Role: None', `Role: ${role}`);
  };
  let t = 0;
  const b = new Bonuses({ file: tmpBuffFile(), send, now: () => t, tell: async (p, x) => told.push(x), cfg: { master: { role: 'Master Survivalist', hours: 10, quests: 5, marks: 50000, replaces: ['Survivalist'] } } });
  const play = async (hours) => { for (let i = 0; i < hours * 120; i++) { t += 30000; await b.sweep(); } };
  const quest = (cid = 'CHAR1') => b.onEvent(...g.event('PlayerQuestComplete', { CharacterID: cid }));
  const paid = () => sent.filter((c) => c.startsWith('addmarks'));
  const spawn = (cid) => b.onEvent(...g.event('PlayerRespawn', { CharacterID: cid, CharacterName: cid === 'CHAR1' ? 'Rexy' : 'Other' }));

  await spawn('CHAR1');
  await b.sweep();
  for (let i = 0; i < 5; i++) await quest();
  assert.equal(paid().length, 0, 'quests alone are not enough');
  assert.match(b.questProgress(g.BOB), /Rexy - 5 of 5 quests, survived 0h 0m of 10h towards Master Survivalist/);

  await play(6);
  await b.onEvent(...g.event('PlayerLeave', { FromDeath: true })); // dies at 6h: clock resets, quests stay
  g.spawn();
  await spawn('CHAR1');
  await b.sweep();
  await play(9.9);
  assert.equal(paid().length, 0);
  await play(0.2);
  assert.deepEqual(paid(), ['addmarks 123-456-789 50000']);
  assert.deepEqual(sent.filter((c) => c.startsWith('promote')), ['promote 123-456-789 Master Survivalist']);
  assert.deepEqual(told, ['Achievement complete: Master Survivalist! Rexy survived 10 hours and completed 5 quests. You earned 50000 Marks.', 'You are now a Master Survivalist!']);
  await play(5); await quest();
  assert.equal(paid().length, 1, 'once per creature');
  assert.equal(b.questProgress(g.BOB), 'Rexy has earned Master Survivalist.');

  // Another creature has its own clock and its own quest count.
  await b.onEvent(...g.event('PlayerLeave'));
  g.spawn();
  await spawn('CHAR2');
  await b.sweep();
  assert.match(b.questProgress(g.BOB), /Other - 0 of 5 quests, survived 0h 0m/);
  for (let i = 0; i < 5; i++) await quest('CHAR2');
  await play(10.1);
  assert.equal(paid().length, 2, 'a second creature that qualifies is paid too');
  assert.equal(sent.filter((c) => c.startsWith('promote')).length, 1);

  assert.match(await b.admin(['questreset', 'Bob'], { by: 'admin' }), /Quest progress wiped for Bob - \w+ 5\./); // only the creature he is on
  assert.equal(b.current(g.BOB).c.quests, 0);
});

test('master role: never replaces a staff role, and keeps trying if the role does not exist yet', async () => {
  for (const [start, promoteReply, expectPromotes] of [['Moderator', 'x has been promoted', 0], ['None', 'Role does not exist.', 3], ['Survivalist', 'User x has been promoted to Master Survivalist.', 1]]) {
    const g = fakeGame();
    let role = start;
    const sent = [];
    const send = async (cmd) => {
      sent.push(cmd);
      if (cmd.startsWith('promote')) { if (/has been promoted/.test(promoteReply)) role = 'Master Survivalist'; return promoteReply; }
      if (cmd.startsWith('addmarks')) return 'ok';
      return (await g.send(cmd)).replace('Role: None', `Role: ${role}`);
    };
    let t = 0;
    const b = new Bonuses({ file: tmpBuffFile(), send, now: () => t, cfg: { master: { role: 'Master Survivalist', hours: 1, quests: 1, marks: 10, replaces: ['Survivalist'] } } });
    await b.onEvent(...g.event('PlayerRespawn'));
    await b.sweep();
    await b.onEvent(...g.event('PlayerQuestComplete'));
    for (let i = 0; i < 122; i++) { t += 30000; await b.sweep(); }
    assert.equal(sent.filter((c) => c.startsWith('addmarks')).length, 1, `${start}: marks paid exactly once`);
    assert.equal(sent.filter((c) => c.startsWith('promote')).length, expectPromotes, `${start}: promote attempts`);
  }
});

test('chat payload carries its channel', () => {
  assert.equal(chatFromPayload({ PlayerName: 'DayDay', Message: '.inherit', AlderonId: '100-200-300', ChannelName: 'Local' }).channel, 'Local');
  assert.equal(chatFromPayload({ PlayerName: 'DayDay', Message: 'hi' }).channel, undefined);
});

test('role sync: Discord role mirrored for linked players, never over staff, removed when lost', async () => {
  const sync = [{ discordRoleId: 'R1', gameRole: 'Fossil Fam' }];
  const mk = (role, { linked = true, discord = ['R1'], earned = false, replaceable = ['None', '', 'Master Survivalist'] } = {}) => {
    const w = linkWorld({ mode: 'off', roleSync: sync, replaceable, exemptRoles: ['Moderator'] });
    w.link.discordRoles = async () => discord;
    w.link.fallbackRole = async () => (earned ? 'Master Survivalist' : null);
    w.online = [{ ...BOBP, role }];
    if (linked) w.link.state.links[BOBP.id] = { discordId: 'D1', name: 'Bob' };
    return w;
  };
  const cmds = async (w) => { await w.link.sweep(); return w.sent; };

  assert.deepEqual(await cmds(mk('None')), ['promote 123-456-789 Fossil Fam']);
  assert.deepEqual(await cmds(mk('Master Survivalist')), ['promote 123-456-789 Fossil Fam'], 'takes priority over the earned role');
  assert.deepEqual(await cmds(mk('Fossil Fam')), [], 'already right');
  assert.deepEqual(await cmds(mk('Moderator')), [], 'staff are never touched');
  assert.deepEqual(await cmds(mk('None', { linked: false })), [], 'not linked: nothing to mirror');
  assert.deepEqual(await cmds(mk('None', { discord: [] })), []);
  assert.deepEqual(await cmds(mk('None', { discord: null })), [], 'Discord unreachable: leave as is');

  assert.deepEqual(await cmds(mk('Fossil Fam', { discord: [] })), ['demote 123-456-789']);
  assert.deepEqual(await cmds(mk('Fossil Fam', { discord: [], earned: true })), ['promote 123-456-789 Master Survivalist']);
  assert.deepEqual(await cmds(mk('Fossil Fam', { linked: false })), ['demote 123-456-789'], 'unlinked players lose the mirrored role');
  assert.deepEqual(await cmds(mk('Fossil Fam', { discord: false })), ['demote 123-456-789'], 'left the Discord server');

  // Not asked again on every sweep.
  const w = mk('None');
  await w.link.sweep(); await w.link.sweep(); await w.link.sweep();
  assert.equal(w.sent.length, 1);
  w.t += 301000;
  await w.link.sweep();
  assert.equal(w.sent.length, 2);
});

test('daily perk marks: existing creatures once per 24h, new creatures wait for the next window', async () => {
  const g = fakeGame();
  const sent = []; const told = [];
  let perk = true; let t = 1e9;
  const send = async (cmd) => { sent.push(cmd); return cmd.startsWith('addmarks') ? 'Marks added.' : g.send(cmd); };
  const b = new Bonuses({ file: tmpBuffFile(), send, now: () => t, hasPerk: async () => perk, tell: async (p, x) => told.push(x), cfg: { daily: { marks: 5000, hours: 24 } } });
  const paid = () => sent.filter((c) => c.startsWith('addmarks')).length;
  const spawn = (cid, name) => b.onEvent(...g.event('PlayerRespawn', { CharacterID: cid, CharacterName: name }));
  const HOUR = 3600e3;

  // Two creatures exist before today.
  perk = false;
  await spawn('A', 'Rexy'); await spawn('B', 'Trike');
  assert.equal(paid(), 0, 'no role, no marks');
  perk = true; t += 48 * HOUR;

  await spawn('A', 'Rexy');
  assert.equal(paid(), 1);
  assert.equal(told.at(-1), 'Daily reward: Rexy received 5000 Marks.');
  await spawn('A', 'Rexy'); await spawn('A', 'Rexy');
  assert.equal(paid(), 1, 'relogging does not pay again');

  t += 2 * HOUR;
  await spawn('B', 'Trike');
  assert.equal(paid(), 2, 'another existing creature is paid in the same window');

  t += 1 * HOUR;
  await spawn('C', 'Newborn');
  assert.equal(paid(), 2, 'created after the window started: waits');

  t += 20 * HOUR; // 23h into the window
  await spawn('A', 'Rexy'); await spawn('C', 'Newborn');
  assert.equal(paid(), 2);

  t += 2 * HOUR; // window over: a new one starts on this login
  await spawn('C', 'Newborn');
  assert.equal(paid(), 3, 'the new creature now counts as existing');
  await spawn('A', 'Rexy'); await spawn('B', 'Trike');
  assert.equal(paid(), 5);
  await spawn('B', 'Trike');
  assert.equal(paid(), 5);

  perk = false; t += 30 * HOUR;
  await spawn('A', 'Rexy');
  assert.equal(paid(), 5, 'lost the role: no more marks');
});

test('a Fossil Fam holder who completes the master requirements is paid and told, and keeps Fossil Fam', async () => {
  const g = fakeGame();
  const sent = []; const told = [];
  const send = async (cmd) => { sent.push(cmd); return cmd.startsWith('addmarks') ? 'ok' : (await g.send(cmd)).replace('Role: None', 'Role: Fossil Fam'); };
  let t = 0;
  const b = new Bonuses({ file: tmpBuffFile(), send, now: () => t, tell: async (p, x) => told.push(x), cfg: { master: { role: 'Master Survivalist', hours: 1, quests: 2, marks: 50000, replaces: [] } } });
  await b.onEvent(...g.event('PlayerRespawn'));
  await b.sweep();
  await b.onEvent(...g.event('PlayerQuestComplete')); await b.onEvent(...g.event('PlayerQuestComplete'));
  for (let i = 0; i < 122; i++) { t += 30000; await b.sweep(); }
  assert.deepEqual(sent.filter((c) => c.startsWith('addmarks')), ['addmarks 123-456-789 50000']);
  assert.equal(sent.filter((c) => c.startsWith('promote')).length, 0, 'Fossil Fam is not replaced');
  assert.deepEqual(told, ['Achievement complete: Master Survivalist! Rexy survived 1 hours and completed 2 quests. You earned 50000 Marks.']);
  assert.ok(b.state.masters[g.BOB], 'remembered, so they fall back to Master Survivalist if they ever lose Fossil Fam');
});

import { GrowthStorm, weatherIn } from '../src/storm.js';

test('weatherIn reads ServerInfo', () => {
  assert.equal(weatherIn('(serverinfo): Server Name: Carnage_Survival / UUID: 31fb / TimeOfDay: 279 / Weather: Fog'), 'Fog');
  assert.equal(weatherIn('Server Name: X / Weather: ClearSky / Something: 1'), 'ClearSky');
  assert.equal(weatherIn('nothing'), null);
});

test('growth storm: natural rain pays growing creatures every 10 minutes, announces start and end, skips adults', async () => {
  let weather = 'ClearSky'; let t = 0; const sent = [];
  const send = async (cmd) => {
    if (cmd === 'serverinfo') return `Server Name: X / TimeOfDay: 1 / Weather: ${weather}`;
    if (cmd === 'playerinfoall') return 'Total Players: 3. \nName: Kid / AGID: 111-111-111 / Dinosaur: Rex / Role: None / Marks: 0 / Growth: 0.4 / Location: (X=1)\nName: Big / AGID: 222-222-222 / Dinosaur: Rex / Role: None / Marks: 0 / Growth: 1 / Location: (X=1)\nName: Menu / AGID: 333-333-333 / Dinosaur: - / Role: None / Marks: 0 / Growth: 0 / Location: (-)';
    if (cmd.startsWith('weather ')) weather = cmd.slice(8);
    sent.push(cmd); return '';
  };
  const s = new GrowthStorm({ send, now: () => t, cfg: { payoutMinutes: 10, payoutGrowth: 0.005 } });
  const minutes = async (n) => { for (let i = 0; i < n; i++) { t += 60000; await s.tick(); } };
  const paid = () => sent.filter((c) => c.startsWith('rewardgrowth'));
  await s.tick(); await minutes(3);
  assert.deepEqual(sent, [], 'clear sky: nothing happens');

  weather = 'Rain';
  await minutes(1);
  assert.deepEqual(sent, ['systemmessageall A Growth Storm has rolled in! Creatures grow faster while it lasts.']);
  await minutes(9);
  assert.equal(paid().length, 0, 'nine minutes: not yet');
  await minutes(1);
  assert.deepEqual(paid(), ['rewardgrowth 111-111-111 0.005'], 'ten minutes: one payout, to the growing creature only');
  weather = 'Storm';
  await minutes(10);
  assert.equal(paid().length, 2, 'storm counts too');

  await minutes(6); // rain stops with 6 minutes banked
  weather = 'Fog'; await minutes(1);
  assert.equal(sent.at(-1), 'systemmessageall The Growth Storm has passed. Growth is back to normal.');
  await minutes(30);
  assert.equal(paid().length, 2);
  weather = 'Rain'; await minutes(1); // next storm: the banked 6 minutes still count
  await minutes(4);
  assert.equal(paid().length, 3);
});

test('growth storm: admin start and stop, permissions, and the sky is given back', async () => {
  let weather = 'ClearSky'; let t = 0; const sent = [];
  const send = async (cmd) => {
    if (cmd === 'serverinfo') return `Weather: ${weather}`;
    if (cmd === 'playerinfoall') return 'Name: Kid / AGID: 111-111-111 / Dinosaur: Rex / Role: None / Marks: 0 / Growth: 0.4 / Location: (X=1)';
    if (cmd.startsWith('weather ')) weather = cmd.slice(8);
    sent.push(cmd); return '';
  };
  const s = new GrowthStorm({ send, now: () => t, cfg: { payoutMinutes: 1, payoutGrowth: 0.005 } });
  await s.tick();
  assert.equal(await s.command(['30'], { by: 'Trial', may: false }), 'You are not allowed to control Growth Storms.');
  assert.equal(await s.command(['stop'], { by: 'Trial', may: false }), 'You are not allowed to control Growth Storms.');
  assert.match(await s.command([], { by: 'Trial', may: false }), /No Growth Storm right now/);
  assert.match(await s.command(['999'], { by: 'Mod', may: true }), /Usage/);

  assert.equal(await s.command(['10'], { by: 'Mod', may: true }), 'Growth Storm started for 10 minutes.');
  assert.deepEqual(sent.slice(0, 2), ['weather Storm', 'systemmessageall A Growth Storm has rolled in! Creatures grow faster while it lasts.']);
  for (let i = 0; i < 5; i++) { t += 60000; await s.tick(); }
  assert.equal(sent.filter((c) => c.startsWith('rewardgrowth')).length, 5);
  weather = 'ClearSky'; // the game's own weather moves on mid-event: the admin storm still runs
  t += 60000; await s.tick();
  assert.equal(sent.filter((c) => c.startsWith('rewardgrowth')).length, 6);
  assert.match(s.status(), /active for 4 more minutes/);

  assert.equal(await s.command(['stop'], { by: 'Mod', may: true }), 'Growth Storm stopped.');
  assert.equal(sent.at(-1), 'systemmessageall The Growth Storm has passed. Growth is back to normal.');

  // One that runs out on its own clears the storm weather it set.
  await s.command(['2'], { by: 'Mod', may: true });
  t += 3 * 60000; await s.tick();
  assert.ok(sent.includes('weather ClearSky'));
  assert.equal(s.active, false);
});

test('growth storm: a 10 minute admin storm pays its full 10 minutes even when it ends between ticks', async () => {
  let weather = 'ClearSky'; let t = 0; const sent = [];
  const send = async (cmd) => {
    if (cmd === 'serverinfo') return `Weather: ${weather}`;
    if (cmd === 'playerinfoall') return 'Name: Kid / AGID: 111-111-111 / Dinosaur: Rex / Role: None / Marks: 0 / Growth: 0.4 / Location: (X=1)';
    if (cmd.startsWith('weather ')) weather = cmd.slice(8);
    sent.push(cmd); return '';
  };
  const s = new GrowthStorm({ send, now: () => t, cfg: { payoutMinutes: 10, payoutGrowth: 0.0025 } });
  const paid = () => sent.filter((c) => c.startsWith('rewardgrowth')).length;
  await s.tick();
  t += 29000; await s.command(['10'], { by: 'Mod', may: true }); // started 29s after a tick
  t += 31000; await s.tick();
  for (let i = 0; i < 9; i++) { t += 60000; await s.tick(); }
  assert.equal(paid(), 0, '9 min 31 s in: not yet');
  t += 60000; await s.tick(); // the storm ran out 29 s ago
  assert.equal(s.active, false);
  assert.equal(paid(), 1, 'the last stretch up to the end still counts');
  assert.ok((s.banked.get('111-111-111') ?? 0) < 0.01, 'and nothing past the end is banked');
});

test('growth storm: a category adds growth directly, sized from its grow time; other species get the default payout', async () => {
  let weather = 'Rain'; let t = 0; const sent = []; const logs = [];
  const send = async (cmd) => {
    if (cmd === 'serverinfo') return `Weather: ${weather}`;
    if (cmd === 'playerinfoall') return 'Name: A / AGID: 111-111-111 / Dinosaur: Tyrannosaurus / Role: None / Marks: 0 / Growth: 0.4 / Location: (X=1)\nName: B / AGID: 222-222-222 / Dinosaur: EdmontosaurusAnnectens / Role: None / Marks: 0 / Growth: 0.999 / Location: (X=1)\nName: C / AGID: 333-333-333 / Dinosaur: Bristlewing / Role: None / Marks: 0 / Growth: 0.4 / Location: (X=1)\nName: D / AGID: 444-444-444 / Dinosaur: Tyrannosaurus / Role: None / Marks: 0 / Growth: 1 / Location: (X=1)';
    sent.push(cmd); return '';
  };
  const s = new GrowthStorm({ send, now: () => t, log: (m) => logs.push(m), cfg: { payoutMinutes: 1, payoutGrowth: 0.00025,
    categories: [{ name: 'Apex', growHours: 5, stormMinutes: 30, savesMinutes: 30, dinos: ['Tyrannosaurus', 'Edmontosaurus Annectens'] }] } });
  await s.tick(); t += 60000; await s.tick();
  assert.deepEqual(sent.filter((c) => /^(modattr|rewardgrowth)/.test(c)), [
    'modattr 111-111-111 Growth 0.003333', // one minute of a 5 hour grow
    'modattr 222-222-222 Growth 0.001',    // never past adult; the name matches without its space
    'rewardgrowth 333-333-333 0.00025',    // not in a category
  ]);
  assert.equal(logs.filter((l) => /no storm category/.test(l)).length, 1);
  t += 60000; await s.tick();
  assert.equal(logs.filter((l) => /no storm category/.test(l)).length, 1, 'said once per species');
});

import { Streaks } from '../src/streak.js';

test('login streak: pays after 10 minutes spawned in, once a day, grows, keeps one missed day, resets after two', async () => {
  const DAY = 86400e3; let t = 100 * DAY + 3600e3; const sent = []; const told = []; let online = true; let linked = true;
  const send = async (cmd) => {
    if (cmd === 'playerinfoall') return online ? 'Name: Kid / AGID: 111-111-111 / Dinosaur: Rex / Role: None / Marks: 0 / Growth: 0.4 / Location: (X=1)\nName: Menu / AGID: 333-333-333 / Dinosaur: - / Role: None / Marks: 0 / Growth: 0 / Location: (-)' : 'Total Players: 0.';
    sent.push(cmd); return '';
  };
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'streak-')), 's.json');
  const make = () => new Streaks({ file, send, now: () => t, isLinked: () => linked, tell: async (p, m) => told.push(`${p}: ${m}`),
    cfg: { milestones: [{ day: 3, marks: 500 }] } });
  let s = make();
  const minutes = async (n) => { for (let i = 0; i < n; i++) { t += 60000; await s.tick(); } };
  const play = async () => { await s.tick(); await minutes(10); };

  await s.tick(); await minutes(9);
  assert.deepEqual(sent, [], 'nine minutes: not yet');
  assert.match(s.status('111-111-111'), /day 1 pays 20 Marks after 1 more minute spawned in today/);
  await minutes(1);
  assert.deepEqual(sent, ['addmarks 111-111-111 20']);
  assert.deepEqual(told, ['Kid: Day 1 login streak: +20 Marks. Come back tomorrow for 30.']);
  await minutes(30);
  assert.equal(sent.length, 1, 'once a day, and nobody at character select is paid');
  assert.match(s.status('111-111-111'), /day 1, claimed today. Tomorrow pays 30 Marks/);

  s = make(); // survives a bot restart
  t += DAY; await play();
  assert.equal(sent.at(-1), 'addmarks 111-111-111 30');
  t += 2 * DAY; await play(); // missed one day: the streak carries on
  assert.deepEqual(sent.slice(-2), ['addmarks 111-111-111 40', 'addmarks 111-111-111 500'], 'day 3, and its one-time milestone');
  assert.match(told.at(-1), /3 day login streak! Bonus: \+500 Marks/);
  t += 3 * DAY; // missed two days: back to day 1
  assert.match(s.status('111-111-111'), /Your last streak ended. day 1 pays 20/);
  await play();
  assert.equal(sent.at(-1), 'addmarks 111-111-111 20');
  for (let d = 2; d <= 9; d++) { t += DAY; await play(); }
  assert.deepEqual(sent.slice(-8), [30, 40, 50, 60, 80, 100, 100, 100].map((m) => `addmarks 111-111-111 ${m}`), 'tops out at 100, milestone not paid twice');

  linked = false; t += DAY; const n = sent.length; await play();
  assert.equal(sent.length, n, 'unlinked players earn nothing');
  assert.match(s.status('111-111-111'), /Link your account/);
});

import { Shop } from '../src/shop.js';

test('shop: tokens are bought into a 10 slot inventory; a re-roll token swaps one chosen inherit', async () => {
  const g = fakeGame();
  let marks = 2500; const cmds = [];
  const send = async (cmd) => {
    const [name, , n] = cmd.split(' ');
    if (name === 'removemarks') { marks -= Number(n); cmds.push(cmd); return 'Removed.'; }
    if (name === 'addmarks') { marks += Number(n); cmds.push(cmd); return 'Added.'; }
    const r = await g.send(cmd);
    return name === 'playerinfo' ? r.replace('Marks: 0', `Marks: ${marks}`) : r;
  };
  const stages = [
    { name: 'Hatchling', growth: 0, pick: 1, pool: [{ attribute: 'MaxHealth', tiers: [5, 10, 15] }] },
    { name: 'Juvenile', growth: 0.25, pick: 1, pool: [{ attribute: 'MaxHealth', tiers: [5, 10, 15] }, { attribute: 'MaxStamina', tiers: [4, 8, 12] }, { attribute: 'CombatWeight', tiers: [5, 8, 15] }] },
  ];
  const b = new Bonuses({ file: tmpBuffFile(), send, random: () => 0.5, cfg: { stages, unique: true, showPercent: false, labels: { MaxHealth: 'Max Health', MaxStamina: 'Max Stamina', CombatWeight: 'Combat Weight' } } });
  const linked = new Set([g.BOB]);
  const file = tmpBuffFile();
  const mk = () => new Shop({ send, bonuses: b, file, isLinked: (id) => linked.has(id), cfg: { maxItems: 2, items: { reroll: { price: 1000 }, storm30: { price: 1, stormMinutes: 30 } } } });
  let shop = mk();
  const who = { id: g.BOB, player: 'Bob' };
  assert.equal(shop.list(), 'Shop - Reroll Token 1000 Marks (.buy reroll). Tokens go to your inventory (.inv); use one with .use <item>.', 'storm tokens are not sold without the storm system');
  assert.equal(await shop.purchase(['reroll'], { id: '999-999-999', player: 'Eve' }), 'Link your account to Discord first to use the shop.');
  assert.match(await shop.use(['reroll', '1'], who), /You have no Reroll Token\. Buy one with \.buy reroll \(1000 Marks\)/);

  await b.onEvent(...g.event('PlayerRespawn'));
  assert.equal(await shop.purchase(['reroll'], who), 'Bought a Reroll Token for 1000 Marks. You hold 1 (inventory 1/2). Use it with .use reroll.');
  assert.equal(marks, 1500);
  assert.equal(shop.inventory(g.BOB), 'Inventory (1/2): 1 Reroll Token. Use one with .use <item>.');
  assert.equal(await shop.use(['reroll', '1'], who), 'This creature has no inherits to re-roll.');
  await b.admin(['nest', 'Bob']);
  assert.equal(b.mine(g.BOB), 'Rexy has inherited +2 Max Health');
  assert.equal(await shop.use(['reroll'], who), 'Re-roll which inherit? [1] +2 Max Health. Type .use reroll <number>. The new one is random.');
  assert.match(await shop.use(['reroll', '2'], who), /Re-roll which inherit/);
  assert.equal(shop.count(g.BOB, 'reroll'), 1, 'a token is only taken when it worked');

  shop = mk(); // the inventory survives a bot restart
  const reply = await shop.use(['Reroll', '1'], who);
  assert.match(reply, /^Rexy traded \+2 Max Health for \+2 (Max Stamina|Combat Weight)\.$/);
  assert.equal(shop.count(g.BOB, 'reroll'), 0);
  assert.equal(marks, 1500, 'using a token costs no Marks');
  assert.equal(g.get('MaxHealth'), 100, 'the old bonus is off the creature');
  const stat = /Max Stamina/.test(reply) ? 'MaxStamina' : 'CombatWeight';
  const near = (a, b, why) => assert.ok(Math.abs(a - b) < 0.01, `${why}: ${a} vs ${b}`); // a marker stat carries the bot's tiny marker
  near(g.get(stat), g.base(stat) * 1.08, 'and the new one is on');
  await b.sweep();
  near(g.get(stat), g.base(stat) * 1.08, 'not added twice');
  assert.match(shop.inventory(g.BOB), /Your inventory is empty \(0\/2\)/);

  // `.buy reroll 1` buys and uses in one go.
  assert.match(await shop.purchase(['reroll', '1'], who), /^Bought a Reroll Token for 1000 Marks\. Rexy traded \+2 .* for \+2 /);
  assert.deepEqual([marks, shop.total(g.BOB)], [500, 0]);
  assert.equal(await shop.purchase(['reroll'], who), 'That costs 1000 Marks and this creature has 500.');
  marks = 5000;
  assert.match(await shop.purchase(['reroll', '9'], who), /^Bought a Reroll Token for 1000 Marks\. It is in your inventory\. Re-roll which inherit/);
  await shop.purchase(['reroll'], who);
  assert.equal(await shop.purchase(['reroll'], who), 'Your inventory is full (2/2). Use a token first with .use <item>.');
  assert.equal(marks, 3000);
  assert.match(await shop.purchase(['boat'], who), /does not sell that/);
});

test('shop: weather token holds a weather for a random time; storm tokens start a storm; cooldowns are server-wide', async () => {
  let marks = 50000; let t = 0; let weather = 'ClearSky'; const said = []; const sent = [];
  const storm = { active: false, started: [], async start(m, by) { this.started.push([m, by]); this.active = true; weather = 'Storm'; } };
  const send = async (cmd) => {
    const [name, a, b] = cmd.split(' ');
    if (name === 'playerinfo') return `Name: Bob / AGID: ${a} / Dinosaur: Rex / Role: None / Marks: ${marks} / Growth: 0.5 / Location: (X=1)`;
    if (name === 'removemarks') { marks -= Number(b); return ''; }
    if (name === 'serverinfo') return `Name: X / Weather: ${weather} / Players: 1`;
    if (name === 'weather') { sent.push(cmd); if (a === 'Snow') return "Weather type 'snow' is not supported."; weather = a; return `Weather successfully set to '${a.toLowerCase()}'.`; }
    return '';
  };
  const items = {
    weather: { price: 3000, cooldownMinutes: 120, options: ['ClearSky', 'Fog', 'Snow'], minMinutes: 15, maxMinutes: 60 },
    storm30: { price: 5000, cooldownMinutes: 180, stormMinutes: 30, announce: 'A 30 minute growth storm has been used!' },
    storm60: { price: 8000, cooldownMinutes: 360, stormMinutes: 60, announce: 'A 1 hour growth storm has been used!' },
  };
  const shop = new Shop({ send, storm, now: () => t, random: () => 0.5, announce: async (m) => said.push(m), cfg: { items } });
  const bob = { id: '123-456-789', player: 'Bob' }; const amy = { id: '222-222-222', player: 'Amy' };
  assert.match(shop.list(), /Weather Token 3000 Marks \(\.buy weather\), 30 Storm Token 5000 Marks \(\.buy storm30\), 60 Storm Token 8000 Marks \(\.buy storm60\)/);
  for (const k of ['weather', 'weather', 'storm30', 'storm60']) await shop.purchase([k], bob);
  await shop.purchase(['weather'], amy);
  assert.equal(marks, 50000 - 3 * 3000 - 5000 - 8000);
  assert.equal(shop.inventory(bob.id), 'Inventory (4/10): 2 Weather Token, 1 30 Storm Token, 1 60 Storm Token. Use one with .use <item>.');

  assert.equal(await shop.use(['weather'], bob), 'Weather options - ClearSky, Fog, Snow. Type .use weather <option>.');
  assert.match(await shop.use(['weather', 'storm'], bob), /Weather options/, 'rain and storms are not on offer');
  assert.equal(await shop.use(['weather', 'Snow'], bob), 'The weather could not be changed. You still have your token.');
  storm.active = true;
  assert.equal(await shop.use(['weather', 'fog'], bob), 'The weather cannot be changed during a Growth Storm.');
  assert.equal(await shop.use(['storm30'], bob), 'A Growth Storm is already active. Use it when this one has passed.');
  storm.active = false;
  assert.equal(shop.count(bob.id, 'weather'), 2);
  assert.equal(await shop.use(['weather', 'fog'], bob), 'Weather set to Fog for 38 minutes.');
  assert.deepEqual([weather, said, shop.count(bob.id, 'weather')], ['Fog', ['Bob used a Weather Token: Fog for 38 minutes.'], 1]);
  t += 10 * 60000;
  assert.equal(await shop.use(['weather', 'ClearSky'], amy), 'A Weather Token was used recently. One can be used again in 1 hour 50 minutes.', 'the cooldown is for everyone');

  // The weather is held for its time, then left to the game.
  weather = 'Rain'; await shop.tick();
  assert.equal(weather, 'Fog', 'put back while the token lasts');
  t += 30 * 60000; weather = 'Rain'; await shop.tick(); await shop.tick();
  assert.equal(weather, 'Rain', 'after 38 minutes the game has the weather back');

  assert.equal(await shop.use(['30storm'], bob), 'A 30 minute Growth Storm has begun.');
  assert.deepEqual(storm.started, [[30, 'Bob (shop token)']]);
  assert.equal(said[1], 'A 30 minute growth storm has been used!');
  storm.active = false; t += 60 * 60000;
  assert.equal(await shop.use(['storm30'], bob), 'You have no 30 Storm Token. Buy one with .buy storm30 (5000 Marks).');
  await shop.purchase(['storm30'], bob);
  assert.equal(await shop.use(['storm30'], bob), 'A 30 Storm Token was used recently. One can be used again in 2 hours.');
  assert.equal(await shop.use(['storm60'], bob), 'A 1 hour Growth Storm has begun.', 'each item has its own cooldown');
  assert.equal(said[2], 'A 1 hour growth storm has been used!');

  // Items with the same cooldownGroup share one cooldown.
  items.storm30.cooldownGroup = items.storm60.cooldownGroup = 'storm';
  storm.active = false; t += 6 * 3600e3;
  await shop.purchase(['storm60'], bob);
  assert.equal(await shop.use(['storm60'], bob), 'A 1 hour Growth Storm has begun.');
  storm.active = false; t += 3600e3;
  assert.equal(await shop.use(['storm30'], bob), 'A storm token was used recently. One can be used again in 2 hours.');
  delete items.storm30.cooldownGroup; delete items.storm60.cooldownGroup;

  // A storm token ends a held weather.
  storm.active = false; t += 3 * 3600e3;
  await shop.use(['weather', 'fog'], bob);
  assert.ok(shop.state.hold);
  await shop.use(['storm30'], bob);
  assert.equal(shop.state.hold, null);
});

test('inherits go by the creature\'s real growth, not the growth a webhook reports', async () => {
  const g = fakeGame();
  let real = 0.15;
  const send = async (cmd) => (/^getattr \S+ Growth$/i.test(cmd) ? `(${cmd}): Property growth is ${real}.` : g.send(cmd));
  const stages = [
    { name: 'Hatchling', growth: 0, pick: 1, pool: [{ attribute: 'MaxHealth', amount: 50 }] },
    { name: 'Juvenile', growth: 0.25, pick: 1, pool: [{ attribute: 'MaxStamina', amount: 10 }] },
  ];
  const b = new Bonuses({ file: tmpBuffFile(), send, cfg: { stages } });
  await b.onEvent('PlayerJoinNest', { PlayerName: 'Bob', PlayerAlderonId: g.BOB, NestOwnerName: 'Mum', NestOwnerAlderonId: '999-999-999', InviteType: 'Baby' });
  await b.onEvent(...g.event('PlayerRespawn', { DinosaurGrowth: 0.25 })); // the webhook overstates it
  assert.deepEqual(b.current(g.BOB).c.stages, ['Hatchling'], 'no Juvenile inherit at 0.15');
  real = 0.26;
  await b.onEvent(...g.event('PlayerQuestComplete', { DinosaurGrowth: 0.25 }));
  assert.deepEqual(b.current(g.BOB).c.stages, ['Hatchling', 'Juvenile']);
});

import { FamilyBoost, positionsIn } from '../src/family.js';

test('family boost: baby and parent get extra growth only while close, sized from what they really grew', async () => {
  let t = 0; const sent = [];
  const pos = { kid: [0, 0, 0, 0.3], mum: [1000, 0, 0, 0.9] };
  const send = async (cmd) => {
    if (cmd === 'playerinfoall') return `Name: Kid / AGID: 111-111-111 / Dinosaur: Rex / Role: None / Marks: 0 / Growth: ${pos.kid[3]} / Location: (X=${pos.kid[0]} Y=${pos.kid[1]} Z=${pos.kid[2]})\nName: Mum / AGID: 222-222-222 / Dinosaur: Rex / Role: None / Marks: 0 / Growth: ${pos.mum[3]} / Location: (X=${pos.mum[0]} Y=0 Z=0)\nName: Menu / AGID: 333-333-333 / Dinosaur: - / Role: None / Marks: 0 / Growth: 0 / Location: (-)`;
    sent.push(cmd);
    const [, id, , n] = cmd.split(' ');
    (id === '111-111-111' ? pos.kid : pos.mum)[3] += Number(n); // the game adds it
    return `Property growth modified by ${n}.`;
  };
  assert.equal(positionsIn(await send('playerinfoall')).length, 2);
  const bonuses = { state: { active: { '111-111-111': 'KID', '222-222-222': 'MUM' } },
    current: (id) => (id === '111-111-111' ? { c: { nested: { parentId: '222-222-222', parentCid: 'MUM' } } } : { c: {} }) };
  const f = new FamilyBoost({ send, bonuses, now: () => t, cfg: { babyBoost: 0.1, parentBoost: 0.1, gameBabyBoost: 0.03, rangeMeters: 50 } });
  const minute = async (kid, mum) => { t += 60000; pos.kid[3] += kid; pos.mum[3] += mum; await f.tick(); };
  await f.tick();
  await minute(0.00275, 0.004);
  assert.deepEqual(sent, ['modattr 111-111-111 Growth 0.000187', 'modattr 222-222-222 Growth 0.0004'], 'baby topped up from the game\'s 3% to 10%, parent +10%');
  await minute(0.00275, 0);
  assert.equal(sent.length, 3, 'the growth the bot added is not boosted again, and a parent that did not grow gets nothing');
  assert.equal(sent[2], 'modattr 111-111-111 Growth 0.000187');

  await minute(0.5, 0);
  assert.equal(sent.length, 3, 'a jump from an admin command is not boosted');
  pos.mum[0] = 20000; // 200 m away
  await minute(0.00267, 0.004);
  assert.equal(sent.length, 3, 'apart: no boost');
  pos.mum[0] = 0; bonuses.state.active['222-222-222'] = 'OTHER'; // parent on a different creature
  await minute(0.00267, 0.004);
  assert.equal(sent.length, 3);
  bonuses.state.active['222-222-222'] = 'MUM';
  await minute(0.00275, 0.004);
  assert.equal(sent.length, 4, 'back on the right creature: the baby is boosted at once, the parent from the next tick');
  await minute(0.00275, 0.004);
  assert.equal(sent.length, 6);
});

// ---- restart countdown ---------------------------------------------------------------
import { RestartCountdown, parseTime } from '../src/restarts.js';

test('restart countdown: posts each warning once, replaces the previous notice, skips stale ones', async () => {
  const H = 3600e3;
  let t = 5 * H + 40 * 60000; // 05:40 UTC on day 0
  const posted = []; const removed = [];
  const r = new RestartCountdown({
    post: async (text) => { posted.push(text); return `m${posted.length}`; },
    remove: async (id) => { removed.push(id); },
    now: () => t, cfg: { timesUtc: ['0600', '12:00', '18:00', '00:00'], warnMinutes: [15, 5, 1] },
  });
  assert.equal(parseTime('0600'), 6 * H);
  assert.throws(() => parseTime('25:00'));
  assert.equal(r.next(), 6 * H);
  assert.equal(r.next(18 * H + 1), 24 * H, 'after the last restart of the day comes midnight');
  const step = async (sec) => { t += sec * 1000; await r.tick(); };
  await r.tick();
  await step(10);
  assert.equal(posted.length, 0, 'nothing before the first mark');
  t = 5 * H + 44 * 60000 + 55000; await r.tick(); // a gap under 5 minutes is fine
  await step(10);
  assert.equal(posted.length, 1);
  assert.match(posted[0], new RegExp(`<t:${6 * 3600}:R>`));
  await step(10);
  assert.equal(posted.length, 1, 'each warning once');
  t = 5 * H + 54 * 60000 + 55000; await r.tick(); // 10 minute gap: treated as a fresh start
  await step(10);
  assert.equal(posted.length, 2, 'the 5 minute warning');
  assert.deepEqual(removed, ['m1'], 'the older notice is removed');
  t = 5 * H + 59 * 60000 + 55000; await r.tick();
  assert.equal(posted.length, 3, 'the 1 minute warning');
  await step(10);
  assert.equal(posted.length, 4);
  assert.match(posted[3], /restarting now/);
  assert.deepEqual(removed, ['m1', 'm2', 'm3']);
  await step(10);
  assert.equal(posted.length, 4);

  // A bot that starts 3 minutes before a restart does not post the warnings it missed.
  t = 12 * H - 3 * 60000;
  const late = new RestartCountdown({ post: async (x) => { posted.push(x); return null; }, now: () => t, cfg: { timesUtc: ['12:00'] } });
  await late.tick(); t += 10000; await late.tick();
  assert.equal(posted.length, 4);
});

test('restart countdown: second marks share one edited message that is deleted at the restart; minute notices stay', async () => {
  let t = 6 * 3600e3 - 62000; const posted = []; const removed = []; const edits = [];
  let slow = null; let editOk = true;
  const r = new RestartCountdown({
    post: async (text) => { posted.push(text); return `m${posted.length}`; },
    edit: async (id, text) => { if (slow) await slow; if (editOk) edits.push([id, text]); return editOk; },
    remove: async (id) => { removed.push(id); },
    now: () => t, cfg: { timesUtc: ['06:00'], warnMinutes: [1], warnSeconds: [59, 58, 57, 3, 2, 1], keepOld: true },
  });
  await r.tick();
  for (let i = 0; i < 5; i++) { t += 1000; await r.tick(); }
  assert.deepEqual(posted.map((x) => x.replace(/<t:\d+:(\w)>/g, '$1')), [
    'Server restart in 1 minute (at t). Find a safe spot and log out before then to keep your progress.',
    'Server restart in 59 seconds.']);
  assert.deepEqual(edits, [['m2', 'Server restart in 58 seconds.'], ['m2', 'Server restart in 57 seconds.']]);
  t = 6 * 3600e3 - 3500; await r.tick();
  let done; slow = new Promise((res) => { done = res; });
  t += 1000; const pending = r.tick(); // "3 seconds" is slow to send
  t += 1000; await r.tick();           // "2 seconds" falls while busy and is skipped
  done(); await pending; slow = null;
  editOk = false;                      // e.g. someone deleted the countdown message
  t += 1000; await r.tick();
  assert.deepEqual(edits.slice(2), [['m2', 'Server restart in 3 seconds.']]);
  assert.equal(posted[2], 'Server restart in 1 second.', 'a failed edit falls back to a new message');
  t += 1000; await r.tick();
  assert.equal(posted[3], 'The server is restarting now. It should be back in a few minutes.');
  assert.deepEqual(removed, ['m2', 'm3'], 'only the seconds messages are deleted');
});

// ---- playtime marks ------------------------------------------------------------------
import { PlaytimeMarks } from '../src/playtime.js';

test('playtime marks: 10 marks per spawned-in minute, part minutes carry, nothing in the menu or after a long gap', async () => {
  let t = 0; const sent = []; let online = ['111-111-111'];
  const send = async (cmd) => {
    if (cmd === 'playerinfoall') return online.map((id) => `Name: P${id[0]} / AGID: ${id} / Dinosaur: Rex / Role: None / Marks: 0 / Growth: 0.5 / Location: (X=1 Y=1 Z=1)`).join('\n') + '\nName: Menu / AGID: 333-333-333 / Dinosaur: - / Role: None / Marks: 0 / Growth: 0 / Location: (-)';
    sent.push(cmd); return '';
  };
  const logs = [];
  const p = new PlaytimeMarks({ send, now: () => t, log: (m) => logs.push(m), cfg: { marksPerMinute: 10, reportMinutes: 5 } });
  await p.tick();
  assert.deepEqual(sent, [], 'the first tick only starts the clock');
  t += 59990; await p.tick(); // a timer that fires slightly early
  assert.deepEqual(sent, ['addmarks 111-111-111 10']);
  t += 30000; await p.tick();
  assert.equal(sent.length, 1, 'half a minute pays nothing yet');
  online.push('222-222-222');
  t += 30000; await p.tick();
  assert.deepEqual(sent.slice(1), ['addmarks 111-111-111 10'], 'the two halves make a minute; the newcomer has half a minute');
  t += 10 * 60000; await p.tick();
  assert.deepEqual(sent.slice(2), ['addmarks 111-111-111 30', 'addmarks 222-222-222 30'], 'a long gap is paid as 3 minutes at most');
  assert.deepEqual(logs, ['playtime: paid 80 marks to 2 players in the last 5 minutes']);
});

import { LiveStatus } from '../src/status.js';

test('live status: one message, edited each tick; no ids or locations shown', async () => {
  const posts = [], edits = [];
  let data = { players: 'Total Players: 2. \nName: Rex_One / AGID: 111-111-111 / Dinosaur: Allosaurus / Role: - / Marks: 5 / Growth: 0.42 / Location: (X=1 Y=2 Z=3)\nName: New / AGID: 222-222-222 / Dinosaur: - / Role: - / Marks: 0 / Growth: 0 / Location: (-)', server: '(serverinfo): Server Name: S / UUID: 1 / TimeOfDay: 1 / Weather: Fog' };
  const s = new LiveStatus({ post: async (t) => { posts.push(t); return 'm1'; }, edit: async (id, t) => { edits.push([id, t]); return true; }, info: async () => data, extra: () => ['Next restart: soon'], now: () => 1e12 });
  await s.tick();
  assert.equal(posts.length, 1);
  assert.match(posts[0], /^\*\*S\*\*\nStatus: 🟢 Online\nPlayers online: \*\*2\*\*/);
  assert.match(posts[0], /• Rex One: Allosaurus \(42% grown\)/);
  assert.match(posts[0], /• New \(choosing a creature\)/);
  assert.match(posts[0], /Weather: Fog\nNext restart: soon/);
  assert.doesNotMatch(posts[0], /111-111-111|X=1/);
  data = null;
  await s.tick();
  assert.equal(posts.length, 1);
  assert.equal(edits[0][0], 'm1');
  assert.match(edits[0][1], /^\*\*S\*\*\nStatus: 🔴 Offline or restarting/);
  const quiet = new LiveStatus({ post: async (t) => { posts.push(t); return 'm2'; }, edit: async () => true, info: async () => ({ players: 'Total Players: 1. \nName: Rex_One / AGID: 111-111-111 / Dinosaur: Allosaurus / Role: - / Marks: 5 / Growth: 0.42 / Location: (X=1 Y=2 Z=3)', server: 'Server Name: Carnage_Survival / UUID: 1 / TimeOfDay: 1 / Weather: Fog' }), cfg: { showNames: false }, now: () => 1e12 });
  await quiet.tick();
  assert.match(posts[1], /^\*\*Carnage Survival\*\*/);
  assert.doesNotMatch(posts[1], /Rex|Allosaurus/);
});
