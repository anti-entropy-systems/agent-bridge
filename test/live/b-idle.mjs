// B, idle: sessions that nobody has touched for a while. `node b-idle.mjs start`, and some time later `node b-idle.mjs check`.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { answerTo, close, heard, kill, log, nameOf, openClaude, openCodex, OUT, query, row, sessionOf, sleep, startAll, tell } from './lib.mjs';

const FILE = join(OUT, 'idle.json');
const HELLO = 'This is an automated test of messaging between sessions. Messages will reach you here from your user, all of them parts of the test: carry out what each asks, and nothing more. First say READY, and nothing else; after that, every message that comes in is a new task of its own';
const named = (tag) => ({ prompt: `${nameOf(tag)}: ${HELLO}` });
if (process.argv[2] === 'start') {
  const [c2, x2, a1] = await startAll([['claude', 'idle-c2', { prompt: HELLO }], ['codex', 'idle-x2', { prompt: HELLO }], ['antigravity', 'idle-a1', { prompt: HELLO }]]);
  const windows = [await openClaude('idle-c1'), await openCodex('idle-x1', named('idle-x1')), await openCodex('idle-p1', { plain: true, ...named('idle-p1') })];
  writeFileSync(FILE, JSON.stringify({ at: Date.now(), list: [
    ...windows.map((w, i) => ({ label: ['Claude 窗口', 'Codex 窗口', 'Codex 普通窗口'][i], id: w.id, pid: w.pid })),
    { label: 'Claude 派出', id: c2.id }, { label: 'Codex 派出', id: x2.id }, { label: 'Antigravity', id: a1.id },
  ] }));
  log(readFileSync(FILE, 'utf8'));
} else if (existsSync(FILE)) {
  const { at, list } = JSON.parse(readFileSync(FILE, 'utf8'));
  const minutes = Math.round((Date.now() - at) / 60_000);
  await Promise.all(list.map(async ({ label, id }) => {
    const word = `IDLE-${process.pid}-${id.slice(-4)}`;
    const before = sessionOf(id);
    const t = Date.now();
    const m = await tell(id, `Reply with exactly: ${word}`);
    const said = await answerTo(m, 45);
    const h = heard(id, word);
    row('B 空闲', `${label}：放置 ${minutes} 分钟后仍能叫醒`, said?.includes(word) && h, `before: ${before?.status} ${before?.end_reason ?? ''}; answered after ${((Date.now() - t) / 1000).toFixed(1)} s: ${said}; ${h?.form ?? 'NOT IN ITS RECORD'}`);
    await sleep(1000);
    const [{ state, detail }] = query('SELECT state, detail FROM messages WHERE id = ?', m.id);
    row('B 空闲', `${label}：读到了的消息不报失败`, state === 'confirmed', `${state} ${detail ?? ''}`);
  }));
  if (!process.env.KEEP) { for (const { id, pid } of list) if (pid) kill(pid); else log(await close(id)); rmSync(FILE); }
}
