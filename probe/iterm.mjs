import { existsSync, mkdtempSync, readFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join } from 'node:path'; import { setTimeout as sleep } from 'node:timers/promises';
import { openTerminal } from '../src/terminal.mjs'; import { cleanEnv } from '../src/client.mjs';
const T = mkdtempSync(join(homedir(), '.probe-')); const out = join(T, 'out');
const code = `require('fs').writeFileSync(${JSON.stringify(out)}, process.env.TERM_PROGRAM + ' ' + process.stdout.isTTY + ' ' + process.cwd())`;
for (let n = 0; n < 3 && !existsSync(out); n += 1) {
  try { await openTerminal({ title: 't', command: process.execPath, args: ['-e', code], cwd: T, env: cleanEnv(), config: { home: T, terminal: 'iTerm' } }); console.log('ITERM asked'); } catch (error) { console.log('ITERM error', error.message); }
  for (let i = 0; i < 20 && !existsSync(out); i += 1) await sleep(1000);
}
console.log('ITERM ran:', existsSync(out) ? readFileSync(out, 'utf8') : 'nothing'); process.exit();
