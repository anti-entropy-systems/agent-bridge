// The whole matrix, six parts at a time (LANES): node run.mjs [part …]. Results go to $OUT/results.jsonl, the output of each part to $OUT/logs.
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
  b1: ['b-states', 'b', ['load']], b2: ['b-states', 'b', ['windows']], b3: ['b-states', 'b', ['ended']], b4: ['b-states', 'b', ['errors'], STEADY], b5: ['b-states', 'b', ['collide']], b6: ['b-states', 'b', ['both']], b7: ['b-states', 'b', ['fork']], b8: ['b-states', 'b', ['back']],
  ...Object.fromEntries(['options,folders,chain', 'agents,failures', 'rights-claude', 'rights-codex', 'windows,quoting'].map((ONLY, i) => [`c${i + 2}`, ['c-options', 'c', [], { ONLY }]])),
  d1: ['d-control', 'd', ['turns']], d2: ['d-control', 'd', ['engine']], d3: ['d-control', 'd', ['close']], d4: ['d-control', 'd', ['busy']],
  ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`e${n}`, ['e-groups', 'e', [], { PART: String(n), ...(n === 2 && STEADY) }]])),
  g: ['g-graph', 'g'], h: ['h-dashboard', 'h'], m1: ['m-models', 'm', [], { ONLY: 'claude,antigravity' }], m2: ['m-models', 'k', [], { ONLY: 'codex' }],
  'idle-check': ['b-idle', 'b', ['check']],
  // Many windows at once use up what the service for titles allows in a minute.
  title: ['b-states', 'b', ['title']],
  restart: ['f2-restart', 'f'],
};
const asked = process.argv.slice(2);
const names = asked.length ? asked : Object.keys(parts);
const t0 = Date.now();
// What holds the matrix up is how much Codex may ask of one model in a minute, so the parts take two models in turn.
const CODEX = ['gpt-6.2-sol', 'gpt-6-luna'];
let begun = 0;
const run = (name) => new Promise((done) => {
  const [file, LANE, args = [], env = {}] = parts[name];
  begun += 1;
  const child = spawn(process.execPath, [join(import.meta.dirname, `${file}.mjs`), ...args], { env: { CODEX_MODEL: CODEX[begun % 2], ...process.env, OUT, LANE, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const log = createWriteStream(join(OUT, 'logs', `${name}.log`));
  child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
  const from = Date.now();
  const timer = setTimeout(() => child.kill(), 15 * 60_000);
  child.on('exit', (code) => { clearTimeout(timer); console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s ${name} ended after ${((Date.now() - from) / 1000).toFixed(0)}s, code ${code}`); done(); });
});
const alone = names.filter((n) => ['idle-check', 'title', 'restart'].includes(n));
if (names.includes('idle-start')) await run('idle-start');
// The longest first, so that none of them is left to run on at the end.
const LONG = ['m2', 'm1', 'b6', 'b2', 'c1', 'b1', 'a', 'e2', 'b3', 'g', 'e1', 'd4', 'd1', 'd3', 'b4', 'e3', 'h', 'b5', 'd2'];
const place = (n) => (LONG.includes(n) ? LONG.indexOf(n) : LONG.length);
const queue = names.filter((n) => n !== 'idle-start' && !alone.includes(n)).sort((x, y) => place(x) - place(y));
await Promise.all(Array.from({ length: Number(process.env.LANES ?? 6) }, async () => { while (queue.length) await run(queue.shift()); }));
await Promise.all(alone.filter((n) => n !== 'restart').map(run));
if (alone.includes('restart')) await run('restart');
