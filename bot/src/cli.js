// Interactive RCON console:  npm run rcon            (REPL)
//                            npm run rcon -- announce hi   (one-shot)
import readline from 'node:readline';
import { Rcon } from './rcon.js';
import { loadConfig } from './config.js';

const cfg = loadConfig();
const rcon = new Rcon(cfg.rcon);
try {
  await rcon.connect();
} catch (e) {
  console.error(`Could not connect to ${cfg.rcon.host}:${cfg.rcon.port}: ${e.message}`);
  process.exit(1);
}

const oneShot = process.argv.slice(2).join(' ');
if (oneShot) {
  console.log((await rcon.send(oneShot)) || '(no response)');
  rcon.close();
} else {
  console.log(`Connected to ${cfg.rcon.host}:${cfg.rcon.port}. Type commands, "exit" to quit.`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'rcon> ' });
  rl.prompt();
  rl.on('line', async (line) => {
    line = line.trim();
    if (line === 'exit' || line === 'quit') return rl.close();
    if (line) {
      try { console.log((await rcon.send(line)) || '(no response)'); }
      catch (e) { console.error('Error:', e.message); }
    }
    rl.prompt();
  });
  rl.on('close', () => rcon.close());
}
