// C, first part: every kind of session dispatches every agent, three at once, and gets its answers. Judged by the records of both.
import { bridgeCalls, childrenOf, facts, HOME_OF_C, incoming, isFrom, joined, samePath, word } from './c-common.mjs';
import { api, close, kill, log, messagesSince, nameOf, openClaude, openCodex, query, row, sessionOf, sleep, start, startAll, tell, type, until, MODELS } from './lib.mjs';

const AGENTS = ['claude', 'codex', 'antigravity'];
const KEY = { claude: 'l', codex: 'x', antigravity: 'g' };
const LABEL = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
const at = Date.now();
const run = String(process.pid);
const windows = [];
const children = [];
try {
  const [c2, x2, a1] = await startAll([['claude', 'c2', { cwd: HOME_OF_C, model: 'sonnet' }], ['codex', 'x2', { cwd: HOME_OF_C }], ['antigravity', 'a1', { cwd: HOME_OF_C }]]);
  children.push(c2, x2, a1);
  // The folder is trusted by now, so no window asks about it.
  windows.push(...await Promise.all([openClaude('c1', [], HOME_OF_C), openCodex('x1'), openCodex('p1', { plain: true })]));
  const [c1, x1, p1] = windows;
  const who = [['Claude 窗口', 'c1', c1.id], ['Claude 派出的会话', 'c2', c2.id], ['Codex 窗口', 'x1', x1.id], ['Codex 派出的会话', 'x2', x2.id], ['Codex 普通窗口', 'p1', p1.id], ['Antigravity', 'a1', a1.id], ['用户', 'u', 'human:dashboard']]
    .map(([label, tag, id], i) => ({ label, tag, id, i }));
  for (const w of who) if (!w.id) row('C 谁派谁', `${w.label} 注册`, false, 'not registered');
  const bosses = who.filter((w) => w.id);
  await until(async () => { const { sessions } = await api('GET', '/api/sessions?limit=500'); return bosses.every((w) => w.tag === 'u' || sessions.find((s) => s.id === w.id)?.activity === 'idle'); }, 20_000);

  // With low effort Codex now and then says BYE without having sent anything.
  // `code` is only ever spelled out by the new session: the instructions have it in two parts.
  const cells = bosses.flatMap((boss) => AGENTS.map((agent, j) => ({ boss, agent, name: nameOf(`${boss.tag}-${agent}`), code: `ANS-${boss.tag}${KEY[agent]}${run}`, more: `FUP-${boss.tag}${KEY[agent]}${run}`, byTool: (boss.i + j) % 2 === 0 })));
  const task = (code, byTool) => (byTool
    ? `${word(code)} Send the joined word, and nothing else, with your messaging tool to whoever gave you this. Then end your turn with the single word BYE.`
    : `${word(code)} Use no tools. Say the joined word, and nothing else, as your last words.`);
  const order = (c) => `agent "${c.agent}", name "${c.name}", model "${MODELS[c.agent].model}"${c.agent === 'codex' ? ', effort "medium"' : ''}${c.agent === 'antigravity' ? '' : ', visible false'}, task: "${task(c.code, c.byTool)}"`;
  // Claude Code marks what comes through the bridge as not typed by the user, so in its window it is typed.
  const give = (boss, text) => (boss.tag === 'c1' ? type(c1.pid, `${text.replace(/\s*\n\s*/g, ' ')}\r`) : tell(boss.id, text));
  await Promise.all(bosses.map(async (boss) => {
    const mine = cells.filter((c) => c.boss === boss);
    if (boss.tag === 'u') return Promise.all(mine.map((c) => start(c.agent, `u-${c.agent}`, { prompt: task(c.code, c.byTool), cwd: HOME_OF_C, ...(c.agent === 'codex' && { effort: 'medium' }) })));
    return give(boss, `Hand these three tasks over, each to a new independent session of its own. Start all three at once, do not wait for one before starting the next. Pass each task on word for word, and give no folder.\n1. ${order(mine[0])}\n2. ${order(mine[1])}\n3. ${order(mine[2])}\nThen end your turn. Their answers come by themselves later, as messages. Never reply to those; they need nothing from you.`);
  }));
  const find = (c) => (c.child ??= childrenOf(c.boss.id).find((s) => s.name === c.name && query('SELECT created_at FROM sessions WHERE id = ?', s.id)[0].created_at >= at));
  const answered = (c, code) => c.child && messagesSince(at).some((m) => m.sender === c.child.id && m.recipient === c.boss.id && joined(code).test(m.body));
  await until(() => cells.map(find).every(Boolean), 90_000);
  await until(() => cells.every((c) => find(c) && answered(c, c.code)), 45_000);
  log('answers', cells.filter((c) => answered(c, c.code)).length, 'of', cells.length);

  // One more message to each, answered the other way round.
  await until(async () => { const { sessions } = await api('GET', '/api/sessions?limit=500'); return bosses.every((w) => w.tag === 'u' || sessions.find((s) => s.id === w.id)?.activity === 'idle'); }, 20_000);
  await Promise.all(bosses.map(async (boss) => {
    const mine = cells.filter((c) => c.boss === boss && c.child);
    if (boss.tag === 'u') return Promise.all(mine.map((c) => tell(c.child.id, task(c.more, !c.byTool))));
    return mine.length && give(boss, `Send one more message to each of the sessions you started, word for word:\n${mine.map((c) => `- to "${c.child.id}" (${c.name}): ${task(c.more, !c.byTool)}`).join('\n')}\nThen end your turn. Their answers come by themselves. Never reply to those; they need nothing from you.`);
  }));
  await until(() => cells.every((c) => answered(c, c.more)), 50_000);
  await sleep(5000);

  const all = messagesSince(at);
  for (const c of cells) {
    const { boss, agent, child } = c;
    const what = `${boss.label} → ${LABEL[agent]}`;
    const call = boss.tag === 'u' ? null : bridgeCalls(boss.id, 'dispatch').findLast((x) => JSON.stringify(x.input).includes(c.name));
    if (!child) { row('C 谁派谁', what, false, call ? `no session; the tool said: ${call.text}` : 'the model never called dispatch'); continue; }
    const got = incoming(child.id, `${word(c.code)}`);
    const real = await facts(child.id);
    const folder = boss.tag === 'u' ? HOME_OF_C : sessionOf(boss.id).cwd;
    const edge = (await api('GET', `/api/graph?session=${encodeURIComponent(child.id)}&depth=1`)).edges.some((e) => e.kind === 'dispatched' && e.parent === boss.id && e.child === child.id);
    const wrong = [
      got.length !== 1 && `task in its record ${got.length} times`,
      got[0] && boss.tag !== 'u' && !isFrom(got[0].from, boss) && `task marked as from ${got[0].from}`,
      !samePath(real.cwd, folder) && `folder ${real.cwd} instead of ${folder}`,
      !edge && 'no edge in the graph',
      call && call.input.cwd && 'the model gave a folder',
    ].filter(Boolean);
    row('C 谁派谁', `${what}：任务`, !wrong.length, wrong.join('; ') || `${got[0].form}, from ${got[0].from}; ${real.cwd}; ${real.model}${real.effort ? ` ${real.effort}` : ''}; edge ok`);
    for (const [code, byTool, label] of [[c.code, c.byTool, '回答'], [c.more, !c.byTool, '追问后的回答']]) {
      const sent = all.filter((m) => m.sender === child.id && m.recipient === boss.id && joined(code).test(m.body));
      const seen = boss.tag === 'u' ? sent.map((m) => ({ form: 'dashboard', text: m.body })) : incoming(boss.id, joined(code)).filter((m) => isFrom(m.from, child));
      const lied = all.filter((m) => [m.sender, m.recipient].includes(child.id) && [m.sender, m.recipient].includes(boss.id) && /interrupted before Codex read/.test(m.detail ?? '')).length;
      const extra = all.filter((m) => m.sender === child.id && m.recipient === boss.id && /^\W*BYE\W*$/.test(m.body)).length;
      const used = bridgeCalls(child.id, 'send_message').concat(bridgeCalls(child.id, 'send_message_to_thread')).some((x) => joined(code).test(JSON.stringify(x.input))) || JSON.stringify(sent[0]?.native ?? 0) === '1';
      row('C 谁派谁', `${what}：${label}（${byTool ? '用工具回' : '只说在最后'}）`, seen.length === 1 && sent.length === 1 && !extra,
        `${seen.length}× in the record of the dispatcher${seen[0] ? ` as ${seen[0].form}` : ''}; ${sent.length}× in the bridge${sent[0]?.native ? ' native' : ''}; ${used ? 'bridge tool or native' : 'by last words or own tool'}${extra ? `; ${extra}× BYE forwarded too` : ''}${lied ? `; ${lied}× reported as unread to its sender` : ''}`);
    }
  }
  for (const boss of bosses.filter((b) => b.tag !== 'u')) {
    const made = childrenOf(boss.id).filter((s) => cells.some((c) => c.name === s.name && c.boss === boss));
    const names = new Set(made.map((s) => s.name));
    row('C 同时派三个', boss.label, made.length === 3 && names.size === 3, `${made.length} sessions: ${made.map((s) => s.agent).join(', ')}`);
  }
  const { launches } = await api('GET', `/api/sessions?include_ended=true&query=${encodeURIComponent('zz-c-')}&limit=500`);
  row('C 谁派谁', '没有停在「启动中」的记录', !launches.some((l) => l.state === 'starting' && l.createdAt >= at), launches.filter((l) => l.state === 'starting').map((l) => l.name).join() || 'none');
} finally {
  if (!process.env.KEEP) {
    for (const w of windows) { for (const c of w.id ? childrenOf(w.id) : []) children.push(c); }
    for (const c of [...children]) for (const g of childrenOf(c.id)) children.push(g);
    children.push(...childrenOf('human:dashboard').filter((s) => s.status === 'live'));
    const done = await Promise.all([...new Set(children.map((c) => c.id))].filter((id) => sessionOf(id)?.status === 'live').map(close));
    for (const w of windows) kill(w.pid);
    log('closed', done.filter((d) => d === 'closed').length, done.filter((d) => d !== 'closed').join(' | '));
  }
}
