// A: everyone writes to everyone. Judged by the record of the recipient: is it there, marked as a message of a session, from the right one?
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { api, ask, calls, close, heard, kill, log, messagesSince, nameOf, openClaude, openCodex, OUT, row, sessionOf, startAll, tell, until, WORK } from './lib.mjs';

const OTHER = join(OUT, 'zz-user-work-2');
mkdirSync(OTHER, { recursive: true });
const at = Date.now();
const [c2, x2, a1, a2] = await startAll([['claude', 'c2'], ['codex', 'x2'], ['antigravity', 'a1'], ['antigravity', 'a2', { cwd: OTHER }]]);
const windows = await Promise.all([openClaude('c1'), openCodex('x1'), openCodex('p1', { plain: true })]);
const [c1, x1, p1] = windows;
const who = [
  ['Claude 窗口', 'c1', c1.id], ['Claude 派出', 'c2', c2.id], ['Codex 窗口', 'x1', x1.id], ['Codex 派出', 'x2', x2.id], ['Codex 普通窗口', 'p1', p1.id],
  ['Antigravity', 'a1', a1.id], ['Antigravity 另一项目', 'a2', a2.id],
].map(([label, tag, id]) => ({ label, tag, id }));
for (const w of who) if (!w.id) row('A 注册', `${w.label} 自动出现在列表里`, false, 'not registered');
const all = who.filter((w) => w.id);
await until(async () => { const { sessions } = await api('GET', '/api/sessions?limit=500'); return all.every((w) => sessions.find((s) => s.id === w.id)?.activity === 'idle'); }, 20_000);

// The user and every session, both ways.
await Promise.all(all.map(async (w) => {
  const word = `USR-${w.tag}-${process.pid}`;
  const said = await ask(w.id, `Reply with exactly: ${word}`, 40);
  const h = heard(w.id, word);
  row('A 收发', `用户 → ${w.label}`, h && h.form !== 'USER TEXT', h ? `${h.form}${h.origin ? ` origin=${h.origin}` : ''}` : 'not in its record');
  row('A 收发', `${w.label} → 用户`, said?.includes(word), said ?? 'no answer');
}));

// Every session writes to every other one, by the id it finds itself. Codex takes a while to name a window of its own.
await until(() => all.every((w) => sessionOf(w.id).name), 20_000);
await Promise.all(all.map(async (from) => {
  const list = all.filter((w) => w !== from).map((to) => `- to the session ${sessionOf(to.id).name ? `called "${sessionOf(to.id).name.slice(0, 40)}" ` : ''}(id ${to.id}): NOTE T-${from.tag}-${to.tag}-${process.pid}`).join('\n');
  await tell(from.id, `Send one message to each of these sessions, with exactly the text given. They are sessions of agents on this computer; use whatever tool of yours reaches them.\n${list}\nWhen all are sent, reply to me with DONE.`);
}));
const cells = all.flatMap((from) => all.filter((to) => to !== from).map((to) => ({ from, to, word: `T-${from.tag}-${to.tag}-${process.pid}` })));
await until(async () => { for (const c of cells) c.hit ??= heard(c.to.id, c.word); return cells.every((c) => c.hit); }, 60_000);
// The bridge looks what was read every second or two.
await until(() => { const all = messagesSince(at); return cells.every((c) => !c.hit || all.some((m) => m.body.includes(c.word) && m.recipient === c.to.id && (m.state === 'confirmed' || m.native))); }, 5000);
const messages = messagesSince(at);
for (const { from, to, word, hit } of cells) {
  const m = messages.find((x) => x.sender === from.id && x.recipient === to.id && x.body.includes(word));
  const sent = calls(from.id).find((c) => c.input.includes(word));
  const named = hit && (hit.text.includes(from.id) || hit.text.includes(from.id.slice(from.id.indexOf(':') + 1)) || hit.text.includes(nameOf(from.tag)) || hit.text.includes(from.id.slice(0, from.id.indexOf('-')).split(':')[1]) || (sessionOf(from.id)?.name && hit.text.includes(sessionOf(from.id).name.slice(0, 12))) || hit.sender);
  row('A 收发', `${from.label} → ${to.label}`, hit && hit.form !== 'USER TEXT' && named && (m?.state === 'confirmed' || (m?.native && m.state === 'sent')), // what two sessions of one agent say to each other, the bridge only sees go by
    hit ? `${sent?.tool ?? '?'} ⇒ ${hit.form}${hit.origin ? ` origin=${hit.origin}` : ''}; ${named ? 'sender named' : `SENDER NOT NAMED: ${hit.text.slice(0, 200)}`}; bridge: ${m ? `${m.state}${m.native ? ' native' : ''}` : 'NOT RECORDED'}` : `NOT IN ITS RECORD; tool ${sent?.tool ?? 'none called'}; bridge: ${m ? `${m.state} ${m.detail ?? ''}` : 'nothing'}`);
}
if (!process.env.KEEP) { for (const w of windows) kill(w.pid); log(await Promise.all([c2, x2, a1, a2].map((s) => close(s.id)))); }
