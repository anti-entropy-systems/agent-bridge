// The whole matrix, three parts at a time: node run.mjs [part …]. Results go to $OUT/results.jsonl, the output of each part to $OUT/logs.
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const OUT = process.env.OUT ?? join(homedir(), '.agent-bridge-live');
mkdirSync(join(OUT, 'logs'), { recursive: true });
// What is asked for here looks wrong on purpose, and Haiku now and then declines it.
const STEADY = { CLAUDE_MODEL: process.env.CLAUDE_MODEL ?? 'sonnet' };
const parts = {
  'idle-start': ['b-idle', 'b', ['start']],
  a: ['a-messages', 'a'], f: ['f-lifecycle', 'f'], c1: ['c-dispatch', 'c'],
  b1: ['b-states', 'b', ['load']], b2: ['b-states', 'b', ['windows']], b3: ['b-states', 'b', ['ended']], b4: ['b-states', 'b', ['errors'], STEADY], b5: ['b-states', 'b', ['collide']], b6: ['b-states', 'b', ['both']], b7: ['b-states', 'b', ['fork']],
  ...Object.fromEntries(['options,folders,chain', 'agents,failures', 'rights-claude', 'rights-codex', 'windows,quoting'].map((ONLY, i) => [`c${i + 2}`, ['c-options', 'c', [], { ONLY }]])),
  d1: ['d-control', 'd', ['turns']], d2: ['d-control', 'd', ['engine']], d3: ['d-control', 'd', ['close']], d4: ['d-control', 'd', ['busy']],
  ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`e${n}`, ['e-groups', 'e', [], { PART: String(n), ...(n === 2 && STEADY) }]])),
  g: ['g-graph', 'g'], h: ['h-dashboard', 'h'], m: ['m-models', 'm'],
  'idle-check': ['b-idle', 'b', ['check']],
  // Many windows at once use up what the service for titles allows in a minute.
  title: ['b-states', 'b', ['title']],
  restart: ['f2-restart', 'f'],
};
const asked = process.argv.slice(2);
const names = asked.length ? asked : Object.keys(parts);
const t0 = Date.now();
const run = (name) => new Promise((done) => {
  const [file, LANE, args = [], env = {}] = parts[name];
  const child = spawn(process.execPath, [join(import.meta.dirname, `${file}.mjs`), ...args], { env: { ...process.env, OUT, LANE, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const log = createWriteStream(join(OUT, 'logs', `${name}.log`));
  child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
  const from = Date.now();
  const timer = setTimeout(() => child.kill(), 15 * 60_000);
  child.on('exit', (code) => { clearTimeout(timer); console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s ${name} ended after ${((Date.now() - from) / 1000).toFixed(0)}s, code ${code}`); done(); });
});
const alone = names.filter((n) => ['idle-check', 'title', 'restart'].includes(n));
if (names.includes('idle-start')) await run('idle-start');
const queue = names.filter((n) => n !== 'idle-start' && !alone.includes(n));
await Promise.all(Array.from({ length: 3 }, async () => { while (queue.length) await run(queue.shift()); }));
for (const name of alone) await run(name);
