// H: the dashboard with real sessions, in a real browser. BROWSER is a module with `launch()`, which gives pages that can be clicked and typed into.
// The page is loaded through a relay of ours, so that its connection can be cut without touching the bridge.
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { adopt, api, ask, close, heard, kill, log, nameOf, openClaude, openCodex, OUT, query, row, sessionOf, sleep, startAll, tell, until } from './lib.mjs';
import { incoming, inGroup } from './records.mjs';

const G = 'H 仪表盘';
const run = process.pid;
const { launch } = await import(pathToFileURL(process.env.BROWSER).href);
const line = (text) => String(text ?? '').replaceAll('\n', ' ').slice(0, 240);

const REAL = '127.0.0.1:47788';
const cables = new Set();
let cut = false;
const relay = createServer((req, res) => {
  if (cut) return void req.socket.destroy();
  // The bridge serves only its own address, so what goes through here has to carry that.
  const headers = { ...req.headers, host: REAL, ...(req.headers.origin && { origin: `http://${REAL}` }) };
  req.pipe(request(`http://${REAL}${req.url}`, { method: req.method, headers }, (back) => { res.writeHead(back.statusCode, back.headers); res.flushHeaders(); back.pipe(res); })
    .on('error', () => res.destroy()));
  res.on('close', () => req.destroy());
  return undefined;
}).on('connection', (socket) => { cables.add(socket); socket.on('close', () => cables.delete(socket)); });
await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
const url = (await api('POST', '/dashboard', {})).url.replace(REAL, `127.0.0.1:${relay.address().port}`);

const browser = await launch();
const windows = [];
let started = [];
try {
  started = await startAll([['claude', 'cd'], ['codex', 'xd'], ['antigravity', 'ag'], ['claude', 'end']]);
  const [cd, xd, ag, end] = started;
  const [cw, xw, pw] = await Promise.all([openClaude('cw'), openCodex('xw'), openCodex('pw', { plain: true })]);
  windows.push(cw, xw, pw);
  const kinds = [[cw, 'Claude 窗口'], [cd, 'Claude 派出'], [xw, 'Codex 窗口'], [xd, 'Codex 派出'], [pw, 'Codex 普通窗口'], [ag, 'Antigravity']].map(([x, label]) => ({ id: x.id, label, pid: x.pid }));
  await sleep(1500);

  const p = await browser.page({ dark: true });
  await p.go(`${url}&lang=zh`, 1500);
  const js = (code) => p.evaluate(`(() => { ${code} })()`);
  const q = (s) => JSON.stringify(s);
  await js("window.faults = []; addEventListener('error', (e) => faults.push(new Date().toISOString().slice(11, 23) + ' ' + e.message + ' at line ' + e.lineno)); addEventListener('unhandledrejection', (e) => faults.push('promise: ' + e.reason))");
  const until1 = (code, ms = 15_000) => until(() => js(code), ms);
  const rowSel = (id) => `[data-session=${q(id)}]`;
  row(G, '打开就是已连接，列出所有在线会话', await until1(`return document.querySelector('#conn').dataset.state === 'connected'`)
    && await js(`return ${JSON.stringify(kinds.map((k) => k.id))}.every((id) => document.querySelector('#to option[value="' + id + '"]'))`), await js(`return document.querySelector('#tb-stats').textContent`));
  await js(`window.seen = {}; setInterval(() => document.querySelectorAll('[data-session]').forEach((r) => { const s = r.querySelector('.dot').className.replace('dot ', ''), a = window.seen[r.dataset.session] ??= []; if (a.at(-1) !== s) a.push(s); }), 50)`);

  /** Write as the user does: choose, type, Ctrl+Enter. */
  const write = async (to, text) => {
    const chosen = await js(`const s = document.querySelector('#to'); s.value = ${q(to)}; s.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#body').focus(); return s.value`);
    if (chosen !== to) throw new Error(`cannot choose ${to}`);
    await p.type(text); await p.key('Enter', 'Enter', 13, 2);
    return until1(`return !document.querySelector('#body').value`, 8000);
  };
  /** A card with exactly this text, from this session. */
  const card = (from, text) => `return [...document.querySelectorAll('#stream .card')].some((c) => c.querySelector('.md').textContent.trim().includes(${q(text)}) && c.querySelector('.route span').textContent === ${q(from)})`;
  const shownName = (id) => js(`return document.querySelector('${`#peers [data-session="${id}"]`}  .row-name')?.textContent ?? document.querySelector('#to option[value="${id}"]').textContent.split(' · ')[0]`);
  for (const k of kinds) { k.name = await shownName(k.id); k.word = `H-${kinds.indexOf(k)}-${run}`; await write(k.id, `A new request: tell me the code word ${k.word} back, nothing else.`); }
  await Promise.all(kinds.map(async (k) => {
    // Codex gives a window without a name one while it works.
    const shown = await until(async () => { k.name = await shownName(k.id); return js(card(k.name, k.word)); }, 45_000);
    const back = query('SELECT body FROM messages WHERE sender = ? AND body LIKE ?', k.id, `%${k.word}%`)[0];
    row(G, `页面上写给${k.label}，回答实时出现`, shown && heard(k.id, k.word)?.form !== 'USER TEXT', shown ? `from "${line(k.name).slice(0, 40)}"` : `NOT SHOWN; bridge has ${back ? line(back.body) : 'no answer'}; heard ${heard(k.id, k.word)?.form}`);
  }));
  await until(() => kinds.every((k) => sessionOf(k.id).activity === 'idle'), 20_000);
  await Promise.all(kinds.map((k) => ask(k.id, `Run exactly this shell command in the foreground, wait for it, then reply with SLEPT: node -e "setTimeout(() => {}, 7000)"`, 90)));
  await until(() => kinds.every((k) => sessionOf(k.id).activity === 'idle'), 30_000);
  await sleep(3000);
  const seen = await js('return window.seen');
  for (const k of kinds) row(G, `${k.label}：空闲 → 正忙 → 空闲 实时变化`, /busy.*idle$/.test((seen[k.id] ?? []).join(' ')), (seen[k.id] ?? ['row not visible']).join(' → '));

  // Ending, one by the bridge and one by closing its window.
  const gone = (id) => `return !document.querySelector('#peers [data-session="${id}"]') && !document.querySelector('#to option[value="${id}"]')`;
  await close(end.id); kill(xw.pid);
  row(G, '会话被关闭后实时消失', await until1(gone(end.id), 12_000), '');
  const left = await until1(gone(xw.id), 15_000);
  row(G, '窗口被关掉后实时消失', left, left ? '' : `bridge: ${sessionOf(xw.id).status}; page: ${await js(`return document.querySelector('#conn').dataset.state + ', row ' + (document.querySelector('#peers [data-session="${xw.id}"]')?.outerHTML.slice(0, 300) ?? 'gone') + ', choice ' + Boolean(document.querySelector('#to option[value="${xw.id}"]')) + ', faults ' + JSON.stringify(window.faults)`)}`);

  // The mouse button goes down on "reply", news comes, the button is let go.
  const held = (await tell(cd.id, `For information: HELD-${run}, nothing is needed.`)).id;
  const spot = await until1(`return document.querySelector('#stream [data-id="${held}"] [data-action="reply"]') && (() => { const e = document.querySelector('#stream [data-id="${held}"] [data-action="reply"]'); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await js(`document.querySelector('#to').value = ${JSON.stringify(xd.id)}`);
  const under = spot && await js(`const e = document.elementFromPoint(${spot.x}, ${spot.y}); return [e?.tagName, e?.id, e?.className, e?.closest('[data-id]')?.dataset.id === '${held}' ? 'its card' : 'NOT ITS CARD', 'view ' + innerWidth + 'x' + innerHeight].join(' ')`);
  if (process.env.SHOT) { await p.shot(join(OUT, 'held.png')); console.log('SPOT', JSON.stringify(spot), under); }
  if (spot) {
    await p.on('Input.dispatchMouseEvent', { type: 'mousePressed', ...spot, button: 'left', clickCount: 1 });
    await tell(ag.id, `For information: HELD2-${run}, nothing is needed.`);
    await sleep(400);
    await p.on('Input.dispatchMouseEvent', { type: 'mouseReleased', ...spot, button: 'left', clickCount: 1 });
    await sleep(200);
  }
  const chosen = await js(`return document.querySelector('#to').value`);
  row(G, '按下“回复”时正好来了新消息：点击不丢，收件人不错', spot && chosen === cd.id, `writes to ${chosen === cd.id ? 'the right one' : chosen}; under the pointer: ${under || 'no reply button found'}`);
  await js(`document.querySelector('#reply-clear').click()`);

  // An agent asks its user, who answers on the page.
  await tell(cd.id, `Send your user this message, to the dashboard: Which colour, ASK-${run}? Then wait; when the answer comes, reply to it with GOT and the colour.`);
  const asks = await until(() => query('SELECT id FROM messages WHERE sender = ? AND recipient = ? AND body LIKE ? ORDER BY seq', cd.id, 'human:dashboard', `%ASK-${run}%`)[0]?.id, 25_000);
  const there = asks && await until1(`return Boolean(document.querySelector('#stream [data-id="${asks}"] [data-action="reply"]'))`);
  if (there) {
    await p.click(`#stream [data-id="${asks}"] [data-action="reply"]`);
    await js(`document.querySelector('#body').focus()`); await p.type(`mauve-${run}`); await p.key('Enter', 'Enter', 13, 2);
    await until(() => query('SELECT 1 FROM messages WHERE body = ?', `mauve-${run}`)[0], 8000);
    await until1(`return [...document.querySelectorAll('#stream .card')].some((c) => /GOT/.test(c.querySelector('.md').textContent) && c.querySelector('.md').textContent.includes('mauve'))`, 25_000);
  }
  const reply = query('SELECT reply_to, recipient, body FROM messages WHERE sender = ? AND body = ?', 'human:dashboard', `mauve-${run}`)[0];
  row(G, '在页面上回复 agent 提的问题', there && reply?.reply_to === asks && query('SELECT 1 FROM messages WHERE sender = ? AND body LIKE ?', cd.id, `%GOT%mauve%`)[0], `reply_to ${reply?.reply_to === asks ? 'right' : reply?.reply_to}; the agent sees: ${line(incoming(cd.id, `mauve-${run}`)[0]?.text.split('>').slice(1).join('>'))}`);

  // A group from beginning to end.
  const name = nameOf(`grp${run}`);
  await p.click('[data-action="new-group"]');
  await js(`document.querySelector('[data-draft="name"]').focus()`); await p.type(name);
  const pick = async (id) => {
    if (await js(`return Boolean(document.querySelector('[data-draft="q"]'))`)) { await js(`const f = document.querySelector('[data-draft="q"]'); f.value = ''; f.focus()`); await p.type((sessionOf(id).name ?? id).slice(0, 12)); await sleep(150); }
    await js(`document.querySelector('[data-pick="${id}"]').click()`);
  };
  await pick(cd.id); await pick(xd.id);
  await p.click('[data-action="create-group"]');
  const group = await until(() => query("SELECT * FROM sessions WHERE agent = 'group' AND name = ? AND status = 'live'", name)[0], 8000);
  if (group) adopt('group', group.id);
  const members = () => JSON.parse(sessionOf(group.id) && query('SELECT meta FROM sessions WHERE id = ?', group.id)[0].meta).members.length;
  const listed = (n) => until1(`return document.querySelectorAll('#drawer .mem').length === ${n}`, 6000);
  row(G, '页面上建群', group && members() === 2 && await listed(2), `${group?.id}: ${await js(`return [...document.querySelectorAll('#drawer .mem .row-name')].map((e) => e.textContent).join()`)}`);
  await p.click('[data-action="show-add"]'); await pick(ag.id); await p.click('[data-action="add-members"]');
  row(G, '页面上加成员', await listed(3) && members() === 3, '');
  await write(group.id, `For information: GRP1-${run}, nothing is needed from anybody.`);
  const all3 = [cd, xd, ag];
  const heardAll = await until(() => all3.every((x) => incoming(x.id, `GRP1-${run}`, inGroup(name)).length === 1), 20_000);
  const cards = await js(`return [...document.querySelectorAll('#stream .card')].filter((c) => c.textContent.includes('GRP1-${run}')).map((c) => c.querySelector('.card-head').textContent + ' | ' + [...c.querySelectorAll('.dlv')].map((d) => d.textContent).join(', '))`);
  row(G, '页面上在群里说话：所有成员收到，页面只有一张卡片', heardAll && cards.length === 1, cards.join(' || '));
  await tell(cd.id, `Send this message to the group chat ${group.id}: GRP2-${run} from a member, nothing is needed from anybody.`);
  row(G, '成员在群里说话，页面实时出现并写明是谁', await until1(card(kinds[1].name, `GRP2-${run}`), 25_000), '');
  await p.click('#view-graph'); await sleep(900);
  const drawn = await js(`return { nodes: [...document.querySelectorAll('#peer-layer .g-node[data-node]')].map((n) => n.dataset.node), edges: [...document.querySelectorAll('#peer-layer [data-from]')].map((e) => e.dataset.from + '>' + e.dataset.to) }`);
  row(G, '图谱上有真实会话和群，连线与记录一致', [cd.id, xd.id, ag.id, group.id].every((id) => drawn.nodes.includes(id)) && drawn.edges.includes(`human:dashboard>${cd.id}`) && drawn.edges.includes(`${cd.id}>${group.id}`) && !drawn.edges.includes(`human:dashboard>${end.id}x`), `${drawn.nodes.length} nodes, ${drawn.edges.length} lines`);
  await p.shot(join(OUT, 'h-graph.png'));
  await p.click('#view-msg');
  if (!(await js(`return Boolean(document.querySelector('[data-action="remove-member"]'))`))) await js(`document.querySelector('#peers [data-session="${group.id}"]').click()`);
  await sleep(200);
  await p.click(`[data-action="remove-member"][data-member="${ag.id}"]`);
  row(G, '页面上移出成员', await listed(2) && members() === 2, '');
  await p.shot(join(OUT, 'h-group.png'));
  await p.click('[data-action="close-group"]'); await sleep(150);
  const still = sessionOf(group.id).status === 'live';
  await p.click('[data-action="close-group"]');
  row(G, '页面上关群（要点两次）', still && await until(() => sessionOf(group.id).status === 'ended', 6000) && await until1(gone(group.id), 6000), '');

  // The line is cut, something happens meanwhile, and it comes back.
  const before = p.problems.length;
  cut = true; for (const c of cables) c.destroy();
  const told = await until1(`return !document.querySelector('#reconnect').hidden`, 8000);
  await tell(cd.id, `Reply with exactly: MISSED-${run}`);
  await until(() => query('SELECT 1 FROM messages WHERE sender = ? AND body LIKE ?', cd.id, `%MISSED-${run}%`)[0], 25_000);
  const blind = !(await js(card(kinds[1].name, `MISSED-${run}`)));
  cut = false;
  const back = await until1(`return document.querySelector('#conn').dataset.state === 'connected' && document.querySelector('#reconnect').hidden`, 20_000);
  row(G, '断线时有提示，恢复后自动重连并补上错过的消息', told && blind && back && await until1(card(kinds[1].name, `MISSED-${run}`), 5000), `banner ${Boolean(told)}, reconnected ${Boolean(back)}`);
  const during = p.problems.splice(before).filter((x) => !/ERR_|Failed to load/.test(x));

  const words = () => js(`return [document.documentElement.lang, document.querySelector('#view-graph').textContent, document.querySelector('#send-btn').textContent, (document.body.innerText.match(/\\b(grp|kv|dlv|status|rel|conn|peers|nav)\\.[a-zA-Z]+/g) || []).join()]`);
  const zh = await words(); await p.click('#lang-toggle'); await sleep(300); const en = await words();
  row(G, '中文和英文', zh[1] === '图谱' && en[1] === 'Graph' && !zh[3] && !en[3], JSON.stringify([zh, en]));
  await p.size(420, 800); await sleep(300);
  row(G, '窄屏不会横向溢出', await js('return document.documentElement.scrollWidth <= innerWidth'), '');
  row(G, '全程没有脚本错误', !p.problems.length && !during.length, [...during, ...p.problems].join(' | '));
} catch (error) { row(G, '跑完', false, error.stack); } finally {
  await browser.close(); for (const c of cables) c.destroy(); relay.close();
  if (!process.env.KEEP) { for (const w of windows) kill(w.pid); await Promise.all(started.map((s) => close(s.id))); log('closed'); }
}
process.exit(0);
