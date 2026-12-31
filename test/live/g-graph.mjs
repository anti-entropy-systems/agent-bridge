// G: finding sessions and seeing how they relate, asked by agents in plain words and by the command line, compared with what the agents have on record.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cleanEnv } from '../../src/client.mjs';
import { adopt, api, close, kill, log, MODELS, nameOf, openClaude, openCodex, OUT, query, recordOf, row, screen, sessionOf, sleep, start, startAll, tell, type, until, WORK } from './lib.mjs';
import { incoming, results } from './records.mjs';

const G = 'G 检索和图谱';
const run = process.pid;
if (process.env.AGY_MODEL) MODELS.antigravity.model = process.env.AGY_MODEL;
const line = (text) => String(text ?? '').replaceAll('\n', ' ').slice(0, 300);
const lineage = (id) => sessionOf(id).lineage;
async function ask(to, body, wait = 60) {
  const { id } = await tell(to, body);
  return (await until(() => query('SELECT body FROM messages WHERE recipient = ? AND sender = ? AND seq > (SELECT seq FROM messages WHERE id = ?) ORDER BY seq LIMIT 1', 'human:dashboard', to, id)[0], wait * 1000))?.body ?? null;
}
const cli = (...args) => spawnSync(process.execPath, [join(process.env.APPDATA, 'npm/node_modules/agent-bridge/bin/agent-bridge.mjs'), ...args], { encoding: 'utf8', env: cleanEnv() }).stdout;
const graph = (id, depth = 1) => api('GET', `/api/graph?session=${encodeURIComponent(id)}&depth=${depth}`);
const edge = async (kind, parent, child) => (await graph(parent)).edges.find((e) => e.kind === kind && e.parent === parent && (!child || e.child === child));

const folder = join(OUT, `zz-user-work-g${run}`);
mkdirSync(folder, { recursive: true });
const windows = [];
let started = [];
try {
  started = await startAll([['claude', 'lead'], ['codex', 'needle'], ['antigravity', 'app'], ['claude', 'far', { cwd: folder }], ['claude', 'gone']]);
  const [lead, needle, app, far, gone] = started;
  const [win, plain] = await Promise.all([openClaude('win'), openCodex('plain', { plain: true })]);
  windows.push(win, plain);
  await close(gone.id);
  const { group } = await api('POST', '/api/groups', { from: 'user', action: 'create', group: nameOf('grp'), members: [lead.id, needle.id] });
  adopt('group', group.id);

  // Make every kind of relation, each by an agent itself.
  const child = nameOf('child');
  await Promise.all([
    ask(lead.id, `Do two things. 1. Send two separate messages to the session ${needle.id}, one with the text WALNUT-${run} and one with the text HAZEL-${run}. 2. Start an independent codex session named ${child} in your folder, without a window, model gpt-6-luna, effort low, with this task: "Answer with exactly: READY". Then reply to me with DONE.`, 60),
    ask(win.id, 'Start one subagent (with your Agent tool, type general-purpose, in the foreground) with this task: "Answer with exactly: SUB". Then reply to me with DONE.', 60),
    ask(needle.id, 'Spawn one sub-agent of your own team with this task: "Answer with exactly: SUB". Wait for it, then reply to me with DONE. If you have no way to do that, reply with NONE.', 60),
    ask(app.id, 'Start one subagent of your own with this task: "Answer with exactly: SUB". Wait for it, then reply to me with DONE. If you have no way to do that, reply with NONE.', 60),
    (async () => { windows.push(Object.assign(await openClaude('fork', ['--resume', far.id.slice(7), '--fork-session', 'Answer with exactly: READY'], folder), { tag: 'fork' })); })(),
  ]);
  const kid = await until(() => query('SELECT id FROM sessions WHERE name = ? ORDER BY created_at DESC', child)[0], 15_000);
  if (kid) { adopt('codex', kid.id); started.push(kid); }
  row(G, '关系：Claude 自己派出 Codex', kid && await edge('dispatched', lead.id, kid.id), kid ? `${lead.id} -dispatched-> ${kid.id}` : 'no session');
  row(G, '关系：用户派出', await edge('dispatched', 'human:dashboard', needle.id), '');

  const sub = await edge('subagent', win.id);
  const spawned = recordOf(win.id).map((e) => e.toolUseResult?.agentId).filter(Boolean);
  row(G, '关系：Claude 的 subagent', sub && spawned.some((a) => sub.child === `claude:${a}`), `native ${spawned}; graph ${sub?.child}`);
  for (const [x, label] of [[needle, 'Codex'], [app, 'Antigravity']]) {
    const has = await edge('subagent', x.id);
    const tools = [...new Set(results(x.id).flatMap((r) => r.names))].filter((n) => /agent/i.test(n) && !/bridge|codex_tui/.test(n));
    const back = has && sessionOf(has.child);
    row(G, `关系：${label} 的 subagent`, has, `native tool ${tools.join() || 'none used'}; graph ${has?.child ?? 'no edge'} ${back?.kind ?? ''}`);
  }
  const fork = windows.find((w) => w.tag === 'fork');
  const from = await until(() => recordOf(fork.id ?? '').find((e) => e.type === 'derived-from')?.sessions[0], 10_000);
  row(G, '关系：Claude 分叉（--fork-session）', fork.id && await edge('forked', far.id, fork.id), `${far.id} → ${fork.id}; native derived-from ${from?.id} via ${from?.via}`);
  const walnut = incoming(needle.id, `WALNUT-${run}`).length + incoming(needle.id, `HAZEL-${run}`).length;
  const count = query('SELECT count(*) n FROM messages WHERE sender = ? AND recipient = ?', lead.id, needle.id)[0].n;
  const messaged = await edge('messaged', lead.id, needle.id);
  row(G, '关系：互发消息和条数', walnut === 2 && count === 2 && messaged?.count === 2, `in its record ${walnut}, graph x${messaged?.count}`);
  row(G, '关系：群成员', await edge('member', group.id, lead.id) && await edge('member', group.id, needle.id), group.id);
  const old = win.id;
  type(win.pid, '/clear\r');
  const now = await until(() => query("SELECT id FROM sessions WHERE lineage = ? AND status = 'live'", lineage(old)).find((s) => s.id !== old)?.id, 15_000);
  if (now) { adopt('claude', now); win.id = now; }
  row(G, '关系：/clear 前后的接续', now && await edge('continued', old, now), `${old} → ${now}`);

  // The same questions to each kind of agent, in plain words.
  const questions = `Answer these questions about the agent sessions on this computer. Look everything up with your tools for sessions; do not guess and do not read files. Reply to me with one message, a line for each, beginning with its number, giving full ids.
1. Which live session has "needle" in its name and belongs to the prefix zz-g? (id)
2. Which live session named zz-g-far works in the folder ${folder}? (id)
3. The id of one session begins with ${kid.id.slice(0, 22)}. What is its name?
4. Two sessions exchanged a message with the text WALNUT, a hyphen and ${run}. Which two? (ids)
5. Which session did ${lead.id} dispatch? (id)
6. There was a session named ${nameOf('gone')} that has ended. (id of the latest)
7. Who is in the group chat ${group.id}? (names)`;
  const expected = [[needle.id], [far.id], [child], [lead.id, needle.id], [kid.id], [gone.id], ['zz-g-lead', 'zz-g-needle']];
  const topics = ['按名字', '按目录', '按 id 前缀', '按消息内容', '按谁派出的', '已结束的', '群聊成员'];
  await Promise.all([[lead, 'Claude'], [needle, 'Codex'], [plain, 'Codex 普通窗口'], [app, 'Antigravity']].map(async ([x, label]) => {
    // The smallest model gets them one by one.
    const [intro, ...each] = questions.split('\n');
    const text = x === app && !process.env.AGY_MODEL ? (await each.reduce(async (before, q) => `${await before}\n${(await ask(x.id, `${intro}\n${q}`, 40) ?? '').replace(/^(?!\s*\**\d[.:：、)])/, `${q[0]}. `)}`, Promise.resolve(''))) : await ask(x.id, questions, 100) ?? '';
    const lines = text.split(/\n(?=\s*\**[1-7][.:：、)])/);
    const used = results(x.id).filter((r) => r.names.some((n) => /list_sessions|session_graph|group/.test(n)));
    expected.forEach((want, i) => {
      const mine = lines.find((l) => new RegExp(`^\\s*\\**${i + 1}[.:：、)]`).test(l)) ?? '';
      const shown = want.every((w) => used.some((r) => r.output.includes(w)));
      row(G, `${label} 检索：${topics[i]}`, want.every((w) => mine.includes(w) || mine.includes(w.slice(w.indexOf(':') + 1))), `${line(mine) || `NO ANSWER: ${line(text)}`}${shown ? '' : ' | ITS TOOLS NEVER SHOWED IT'}`);
    });
    log(label, 'calls', used.length, used.filter((r) => /参数是|isError":true|Encountered error/.test(r.output)).length, 'with an error');
  }));

  // The fork has the name of its origin, so it comes after the questions.
  const cut = await openCodex('cut', { args: ['fork', needle.id.slice(6)], prompt: `${nameOf('cut')}: Answer with exactly: READY` });
  windows.push(cut);
  const meta = recordOf(cut.id ?? '').find((e) => e.type === 'session_meta')?.payload;
  row(G, '关系：Codex 分叉（codex fork）', cut.id && await edge('forked', needle.id, cut.id), cut.id ? `${needle.id} → ${cut.id}; native forked_from_id ${meta?.forked_from_id}` : `not registered: ${line(screen(cut.pid))}`);


  // Filters by the tool itself, as one session, and the command line.
  const has = (text, ...ids) => ids.every((id) => text.includes(id));
  const by = cli('sessions', '--by', lead.id);
  row(G, '命令行：--by 只列它派出的', has(by, kid.id) && !has(by, needle.id), line(by));
  const mineOnly = cli('sessions', 'zz-g-needle');
  row(G, '命令行：按名字，叫这个名字的排在只提到它的前面', mineOnly.split('\n').findIndex((l) => l.includes(lead.id)) === -1 || mineOnly.indexOf(needle.id) < mineOnly.indexOf(lead.id), mineOnly.split('\n').map((l) => l.split('  ').slice(0, 2).join(' ')).join(' | '));
  row(G, '命令行：按目录', has(cli('sessions', `zz-user-work-g${run}`), far.id), '');
  row(G, '命令行：按 id 前缀', has(cli('sessions', needle.id.slice(0, 20)), needle.id), '');
  row(G, '命令行：按消息内容', has(cli('sessions', `HAZEL-${run}`), needle.id, lead.id), '');
  row(G, '命令行：已结束的只在 --all 里', !has(cli('sessions', nameOf('gone')), gone.id) && has(cli('sessions', nameOf('gone'), '--all'), gone.id), '');
  const drawn = cli('graph', lead.id);
  row(G, '命令行：graph 与接口一致', [['dispatched', kid.id], ['messaged', needle.id], ['member', group.id]].every(([k, id]) => drawn.split('\n').some((l) => l.includes(k) && l.includes(id))), line(drawn));
} catch (error) { row(G, '跑完', false, error.stack); } finally {
  await api('POST', '/api/groups', { from: 'user', action: 'close', group: nameOf('grp') }).catch(() => {});
  if (!process.env.KEEP) { for (const w of windows) kill(w.pid); await Promise.all(started.map((s) => close(s.id))); log('closed'); }
  await sleep(100);
}
