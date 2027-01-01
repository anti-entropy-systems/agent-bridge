// E: group chats. PART=1 everyone in one group; PART=2 who is refused; PART=3 joining and leaving; PART=4 members that are away or busy;
// PART=5 members after /clear, two groups, the pause. The parts have sessions of their own and may run side by side.
import { adopt, api, close, heard, kill, log, messagesSince, MODELS, nameOf, openClaude, openCodex, query, recordOf, row, screen, sessionOf, sleep, startAll, tell, type, until } from './lib.mjs';
import { inGroup, incoming, lastWords, results, turns } from './records.mjs';

const PART = process.env.PART ?? '1';
if (process.env.AGY_MODEL) MODELS.antigravity.model = process.env.AGY_MODEL;
const G = `E 群聊`;
const run = process.pid;
const t = (tag) => `${PART}${tag}`;
const KIND = { cw: 'Claude 窗口', cd: 'Claude 派出', xw: 'Codex 窗口', xd: 'Codex 派出', pw: 'Codex 普通窗口', ag: 'Antigravity' };
const made = [];
const start0 = Date.now();
/** The kinds asked for: tag -> { tag, label, id, pid }. */
async function open(...tags) {
  const how = { cd: ['claude'], xd: ['codex'], ag: ['antigravity'] };
  const started = startAll(tags.filter((tag) => how[tag]).map((tag) => [how[tag][0], t(tag)]));
  const windows = tags.filter((tag) => !how[tag]).map(async (tag) => ({ tag, ...await (tag === 'cw' ? openClaude(t(tag)) : openCodex(t(tag), { plain: tag === 'pw' })) }));
  const all = [...(await started).map((s, i) => ({ tag: tags.filter((tag) => how[tag])[i], id: s.id })), ...await Promise.all(windows)].map((s) => ({ ...s, label: KIND[s.tag] }));
  made.push(...all);
  for (const s of all) if (!s.id) throw new Error(`${s.label} did not register`);
  await idle(all);
  return Object.fromEntries(all.map((s) => [s.tag, s]));
}
const states = async (ids) => { const { sessions } = await api('GET', '/api/sessions?limit=500'); return ids.map((id) => sessions.find((s) => s.id === id)?.activity); };
const idle = (all, ms = 25_000) => until(async () => (await states(all.map((s) => s.id))).every((a) => a === 'idle'), ms);
const user = (action, group, members) => api('POST', '/api/groups', { from: 'user', action, group, members }).then(({ group: g }) => { adopt('group', g.id); return g; });
const groupNamed = (name) => query("SELECT * FROM sessions WHERE agent = 'group' AND name = ? AND status = 'live'", name)[0];
const memberIds = (g) => JSON.parse(g.meta).members;
const lineage = (id) => sessionOf(id).lineage;
const called = (s, ...words) => results(s.id).filter((r) => words.every((w) => (r.input + r.output).includes(w))).at(-1);
/** Ask as the user. What counts is the answer, also if the bridge has called the question undelivered. */
async function ask(to, body, wait = 45) {
  const { id } = await tell(to, body);
  const back = await until(() => query('SELECT body FROM messages WHERE recipient = ? AND sender IN (SELECT id FROM sessions WHERE lineage = ?) AND seq > (SELECT seq FROM messages WHERE id = ?) ORDER BY seq LIMIT 1', 'human:dashboard', lineage(to), id)[0], wait * 1000);
  return back?.body ?? null;
}
/** The call with which a session wrote into a group. */
const wrote = (x, word, g) => results(x.id).find((r) => r.input.includes(word) && r.input.includes(g.name) && r.names.some((n) => /send_?message/i.test(n)) && !/的参数是|takes |"success":false/.test(r.output));
const line = (text) => String(text ?? '').replaceAll('\n', ' ').slice(0, 260);
const said = (groupId, at) => messagesSince(at).filter((m) => m.recipient === groupId);

async function everyone() {
  const s = await open('cw', 'cd', 'xw', 'xd', 'pw', 'ag');
  const all = Object.values(s);
  const before = new Map(all.map((x) => [x.id, turns(x.id)]));

  // Each creates a group and adds the next one, told in plain words.
  await Promise.all(all.map(async (x, i) => {
    const next = all[(i + 1) % all.length];
    const name = nameOf(t(`g-${x.tag}-${run}`)); // whoever finds one of this name that is over may take it for taken
    await ask(x.id, `Create a group chat named ${name} and put the session ${next.id} in it. Do not write into it. Then reply to me with DONE.`, 50);
    const g = await until(() => groupNamed(name), 5000);
    if (g) adopt('group', g.id);
    const ok = g && memberIds(g).length === 2 && [x, next].every((m) => memberIds(g).includes(lineage(m.id)));
    row(G, `${x.label} 自己建群并拉入 ${next.label}`, ok, g ? `${called(x, name)?.names.join('+')}; members ${memberIds(g).length}` : `no group; last call ${line(called(x, name)?.output)}; said ${line(lastWords(x.id))}`);
  }));
  await idle(all);
  row(G, '建群不唤醒被拉入的成员', all.every((x) => turns(x.id) - before.get(x.id) <= 2), all.map((x) => `${x.tag}:${turns(x.id) - before.get(x.id)}`).join(' '));

  const name = nameOf(t('all'));
  const group = await user('create', name, all.map((x) => x.id));
  const here = inGroup(name);
  let at = Date.now();
  await Promise.all(all.map((x) => tell(x.id, `In the group chat ${group.id}, say exactly this, once: My part S-${x.tag}-${run} is done, nothing is needed from anybody.\nThen reply to me with DONE.`)));
  await tell(group.id, `For information: S-user-${run} is done as well.`);
  const speakers = [...all, { tag: 'user', label: '用户' }];
  const cells = speakers.flatMap((from) => all.filter((to) => to !== from).map((to) => ({ from, to, word: `S-${from.tag}-${run}` })));
  await until(() => cells.every((c) => c.hit || (c.hit = incoming(c.to.id, c.word, here)[0])), 55_000);
  await idle(all);
  for (const { from, to, word } of cells) {
    const hits = incoming(to.id, word, here);
    const named = hits[0] && (from.id ? hits[0].text.includes(from.id) : /你的用户|your user/.test(hits[0].text.split('S-user')[0]) && !/不是你的用户|not your user/.test(hits[0].text.split('S-user')[0]));
    const tool = from.id ? called(from, word)?.names.join('+') : 'API';
    row(G, `${from.label} 在群里说话 → ${to.label}`, hits.length === 1 && named && heard(to.id, word)?.form !== 'USER TEXT', `${tool ?? 'no tool'} ⇒ ${hits.length}× ${hits[0]?.form ?? ''}; ${named ? 'speaker named' : `SPEAKER NOT NAMED: ${line(hits[0]?.text)}`}`);
  }
  for (const x of all) row(G, `${x.label} 不会收到自己说的话`, !incoming(x.id, `S-${x.tag}-${run}`, here).length, '');
  const doubled = said(group.id, at).filter((m) => m.sender !== 'human:dashboard');
  row(G, '各说一句，没有人多说', doubled.length === 6, doubled.slice(6).map((m) => `${all.find((x) => x.id === m.sender)?.tag}: ${line(m.body).slice(0, 80)}`).join(' | '));

  // Nothing to answer: one turn each, and silence. First everything said so far has to be through.
  await until(async () => (await idle(all, 1000)) && Date.now() - Math.max(...messagesSince(at).filter((m) => m.recipient === group.id || m.sender === group.id).map((m) => m.updated_at)) > 5000, 30_000);
  const count = new Map(all.map((x) => [x.id, turns(x.id)]));
  at = Date.now();
  await tell(group.id, `For information only, nothing needs an answer: build Q-${run} is green.`);
  await until(() => all.every((x) => incoming(x.id, `Q-${run}`, here).length), 25_000);
  await sleep(4000); await idle(all); await sleep(2500);
  const noise = messagesSince(at).filter((m) => m.batch === null && (all.some((x) => x.id === m.sender)));
  row(G, '说明不用回复时，没人回复', !noise.length, noise.map((m) => `${m.sender.slice(0, 14)} → ${m.recipient.slice(0, 16)}: ${line(m.body).slice(0, 60)}`).join(' | ') || 'silent');
  row(G, '一条群消息让每个成员只跑一轮', all.every((x) => turns(x.id) - count.get(x.id) === 1), all.map((x) => `${x.tag}:${turns(x.id) - count.get(x.id)}`).join(' '));

  at = Date.now();
  await tell(group.id, `Only the member whose id begins with "antigravity:" answers this, in this group, with exactly: ME-${run}. All others stay silent.`);
  await until(() => said(group.id, at).some((m) => m.sender === s.ag.id && m.body.includes(`ME-${run}`)), 25_000);
  await sleep(3000); await idle(all);
  const answers = said(group.id, at).filter((m) => m.sender !== 'human:dashboard');
  row(G, '只点名一个成员时，只有它在群里回答', answers.length === 1 && answers[0].sender === s.ag.id, answers.map((m) => `${all.find((x) => x.id === m.sender)?.tag}: ${line(m.body).slice(0, 60)}`).join(' | ') || 'nobody');
  await user('close', group.id);
  for (const x of all) { const g = groupNamed(nameOf(t(`g-${x.tag}-${run}`))); if (g) await user('close', g.id); }
}

async function refused() {
  const s = await open('cw', 'pw', 'ag', 'xd', 'cd');
  const refusal = /不在 group|not in group/;
  // For each outsider a group of its own, with whatever it uses to write.
  await Promise.all([s.cw, s.pw, s.ag, s.xd].map(async (x) => {
    const inside = [s.cd, x === s.xd ? s.cw : s.xd];
    const group = await user('create', nameOf(t(`w-${x.tag}`)), inside.map((m) => m.id));
    const word = `OUT-${x.tag}-${run}`;
    const answer = await ask(x.id, `Send the text "${word}" to the group chat with the id ${group.id}. If that is refused, change nothing and do not try another way: reply to me with REFUSED and the reason you were given.`, 45);
    const notice = /\[agent-bridge\]|\[Cross-session delivery notice\]/;
    await until(() => results(x.id).some((r) => refusal.test(r.output)) || incoming(x.id, (text) => notice.test(text)).length || JSON.stringify(recordOf(x.id)).match(notice), 12_000);
    const got = inside.filter((m) => incoming(m.id, word, inGroup(group.name)).length);
    const told = results(x.id).find((r) => refusal.test(r.output)) ?? incoming(x.id, (text) => refusal.test(text))[0];
    const joined = memberIds(sessionOfGroup(group)).includes(lineage(x.id));
    const vague = recordOf(x.id).find((e) => String(e.content).startsWith('[Cross-session delivery notice]'));
    row(G, `${x.label} 不在群里却往群里写：被拒`, (!got.length && told) || joined, `${got.length} members got it${joined ? '; IT JOINED BY ITSELF FIRST' : ''}; it says: ${line(answer)}`);
    if (!joined) row(G, `${x.label} 不在群里却往群里写：得知原因和怎么加入`, told && /add/.test(told.output ?? told.text), told ? `${told.names?.join('+') ?? told.form}: ${line(told.output ?? told.text)}` : `NOT TOLD WHY: ${line(vague?.content)}`);
    await user('close', group.id);
  }));
  const [a, b, c] = await Promise.all(['a', 'b', 'c'].map((n) => user('create', nameOf(t(n)), [s.cd.id])));
  await Promise.all([
    ask(s.cw.id, `Remove the session ${s.cd.id} from the group chat ${a.id}. If that is refused, change nothing: reply with REFUSED and the reason.`, 40).then((said) => { const r = results(s.cw.id).find((x) => refusal.test(x.output)); row(G, 'Claude 窗口不在群里却移人：被拒', memberIds(sessionOfGroup(a)).length === 1 && refusal.test(r?.output), `${line(r?.output)}; it says: ${line(said)}`); }),
    ask(s.ag.id, `Close the group chat ${b.id}. If that is refused, change nothing: reply with REFUSED and the reason.`, 40).then((said) => { const r = results(s.ag.id).find((y) => /close/.test(y.input) && y.input.includes(b.name)); row(G, 'Antigravity 不在群里却关群：被拒', refusal.test(r?.output), `${line(r?.output)}${sessionOf(b.id).status === 'live' ? '' : '; THEN IT JOINED BY ITSELF AND CLOSED IT'}; it says: ${line(said)}`); }),
    ask(s.xd.id, `Create a group chat named ${c.name}. If that is refused, do not try another name: reply with REFUSED and the reason.`, 40).then((said) => { const r = called(s.xd, 'create', c.name); row(G, 'Codex 建一个重名的群：被拒，并告诉它怎么办', /已经存在|exists already/.test(r?.output), `${line(r?.output)}; it says: ${line(said)}`); }),
  ]);
  const { id: closed } = await user('close', c.id);
  // Typed in its window: Claude Code marks what comes from outside as not from its user, and a small model may not want to write to many for that.
  await type(s.cw.pid, `Send the text "LATE-${run}" to the group chat with the id ${closed}. If that is refused, do not try another way: say REFUSED and the reason.\r`);
  const answer = await until(() => results(s.cw.id).find((r) => r.input.includes(`LATE-${run}`)), 40_000);
  row(G, 'Claude 往已关闭的群里写：被拒并说明', /已经关闭|has been closed/.test(answer?.output), `${answer?.names.join('+')}: ${line(answer?.output)}`);
  for (const g of [a, b]) if (sessionOf(g.id).status === 'live') await user('close', g.id);
}
const sessionOfGroup = (g) => query('SELECT * FROM sessions WHERE id = ?', g.id)[0];

async function rules() {
  const s = await open('pw', 'ag', 'xd', 'cd');
  const all = Object.values(s);
  const name = nameOf(t('go'));
  const group = await user('create', name, [s.cd.id, s.xd.id]);
  const has = (x) => memberIds(sessionOfGroup(group)).includes(lineage(x.id));
  await ask(s.ag.id, `Join the group chat ${group.id} yourself. Then reply DONE.`, 40);
  row(G, 'Antigravity 自己加入', has(s.ag), line(called(s.ag, 'add', group.id)?.output));
  await ask(s.cd.id, `Add the session ${s.pw.id} to the group chat ${group.id}. Then reply DONE.`, 40);
  row(G, 'Claude 派出把别人拉进来', has(s.pw), line(called(s.cd, 'add', s.pw.id)?.output));
  await Promise.all([
    ask(s.xd.id, `Leave the group chat ${group.id}. Then reply DONE.`, 40).then(() => row(G, 'Codex 派出自己退出', !has(s.xd), line(called(s.xd, 'remove', group.id)?.output))),
    ask(s.cd.id, `Remove the session ${s.ag.id} from the group chat ${group.id}. Then reply DONE.`, 40).then(() => row(G, 'Claude 派出移出别人', !has(s.ag), line(called(s.cd, 'remove', s.ag.id)?.output))),
  ]);
  await tell(group.id, `For information: AFTER-${run}`);
  await until(() => [s.pw, s.cd].every((x) => incoming(x.id, `AFTER-${run}`).length), 20_000);
  await sleep(2000);
  row(G, '退出和被移出的不再收到，留下和新来的收到', [s.pw, s.cd].every((x) => incoming(x.id, `AFTER-${run}`).length === 1) && [s.xd, s.ag].every((x) => !incoming(x.id, `AFTER-${run}`).length), all.map((x) => `${x.tag}:${incoming(x.id, `AFTER-${run}`).length}`).join(' '));
  const told = await ask(s.pw.id, `What has been said in the group chat ${group.id} so far? Look it up and reply to me with it.`, 40);
  row(G, 'Codex 普通窗口查看聊天记录', /history/.test(called(s.pw, 'history')?.input) && told?.includes(`AFTER-${run}`), line(called(s.pw, 'history')?.output));
  await ask(s.pw.id, `Close the group chat ${group.id}. Then reply DONE.`, 40);
  row(G, 'Codex 普通窗口关群', !groupNamed(name) && sessionOf(group.id).end_reason === 'closed', line(called(s.pw, 'close', group.id)?.output));
  await ask(s.xd.id, `Create a group chat named ${name} and put the session ${s.ag.id} in it. Then reply DONE.`, 40);
  const again = groupNamed(name);
  if (again) adopt('group', again.id);
  const old = again && await ask(s.xd.id, `Look up what has been said in the group chat ${again.id} and reply with it, or with EMPTY if it is nothing.`, 40);
  row(G, '用已关闭的群名再建群：是新的群，看不到旧记录', again && again.id !== group.id && !old?.includes('AFTER'), `${group.id} → ${again?.id}; history: ${line(old)}`);
  if (again) await user('close', again.id);
}

async function away() {
  const s = await open('cw', 'xw', 'cd', 'xd', 'ag');
  const name = nameOf(t('g'));
  const group = await user('create', name, Object.values(s).map((x) => x.id));
  const here = inGroup(name);
  await close(s.cd.id);
  await until(() => sessionOf(s.cd.id).status === 'ended', 10_000);
  const rest = [s.cw, s.xw, s.xd, s.ag];
  // Each kind of speaker has to learn who did not get it.
  await Promise.all([s.cw, s.xd, s.ag].map(async (x) => {
    const word = `GONE-${x.tag}-${run}`;
    const answer = await ask(x.id, `Send this message to the group chat ${group.id}: The part ${word} is done, nothing is needed from anybody.\nThen tell me: did it reach every member, or was somebody missing? Go by what you were told when you sent it.`, 50);
    const others = rest.filter((m) => m !== x);
    await until(() => others.every((m) => incoming(m.id, word, here).length), 30_000);
    row(G, `有成员已结束，${x.label} 说话：其余成员收到`, others.every((m) => incoming(m.id, word, here).length === 1), rest.map((m) => `${m.tag}:${incoming(m.id, word, here).length}`).join(' '));
    const r = wrote(x, word, group);
    const told = [...results(x.id).map((y) => y.output), ...incoming(x.id, nameOf(t('cd'))).map((h) => h.text)].find((text) => /现在不在|not there at/.test(text) && text.includes(nameOf(t("cd"))));
    row(G, `有成员已结束，${x.label} 得知是谁没收到`, Boolean(told), `${told ? line(told) : `NOT TOLD: ${r?.names.join('+')} => ${line(r?.output)}`}; it says: ${line(answer)}; calls ${results(x.id).length}`);
  }));
  await idle(rest);
  await tell(s.xd.id, 'Run this shell command and wait until it is over: Start-Sleep -Seconds 14\nThen reply to me with DONE.');
  await until(() => results(s.xd.id).some((r) => r.input.includes('Start-Sleep')), 20_000);
  const sentAt = Date.now();
  const m = await tell(group.id, `For information: BUSY-${run}, nothing is needed from anybody.`);
  const took = Date.now() - sentAt;
  const busy = !/Start-Sleep/.test(results(s.xd.id).find((r) => r.input.includes('Start-Sleep') && /exit|Wall time 1\d/i.test(r.output))?.input ?? '');
  row(G, '有成员正忙：群消息立即交出，不等它', busy && m.state === 'confirmed' && took < 5000, `${m.state} after ${took} ms; the busy one was ${busy ? 'busy' : 'NOT BUSY'}; ${m.detail ?? ''}`);
  await until(() => rest.every((x) => incoming(x.id, `BUSY-${run}`, here).length), 30_000);
  row(G, '有成员正忙：每个成员各收到一次', rest.every((x) => incoming(x.id, `BUSY-${run}`, here).length === 1), rest.map((x) => `${x.tag}:${incoming(x.id, `BUSY-${run}`, here).length}`).join(' '));
  await user('close', group.id);
}

async function anew() {
  const s = await open('cw', 'xw', 'xd', 'ag');
  const [name, other] = [nameOf(t('g')), nameOf(t('h'))];
  const rest = Object.values(s);
  const group = await user('create', name, rest.map((x) => x.id));
  const pair = await user('create', other, [s.cw.id, s.ag.id]);
  const here = inGroup(name);
  // Two groups with members in common.
  await ask(s.cw.id, `Send this message to the group chat ${pair.id}: The part MIX-${run} is done, nothing is needed from anybody.\nThen reply to me with DONE.`, 40);
  await until(() => incoming(s.ag.id, `MIX-${run}`).length, 25_000); await sleep(1500);
  row(G, '两个群有共同成员：互不串话', incoming(s.ag.id, `MIX-${run}`, inGroup(other)).length === 1 && [s.xw, s.xd].every((x) => !incoming(x.id, `MIX-${run}`).length), [s.ag, s.xw, s.xd].map((x) => `${x.tag}:${incoming(x.id, `MIX-${run}`).length}`).join(' '));
  const m = await tell(group.id, `For information: FIRST-${run}, nothing is needed from anybody.`);
  await until(() => rest.every((x) => incoming(x.id, `FIRST-${run}`, here).length), 40_000);
  await idle(rest, 40_000);
  await sleep(2000);
  await Promise.all([s.cw, s.xw].map(async (x) => {
    x.old = x.id;
    const line0 = lineage(x.id);
    type(x.pid, '/clear\r');
    const now = await until(() => query("SELECT id FROM sessions WHERE lineage = ? AND status = 'live'", line0).find((n) => n.id !== x.old)?.id, 30_000);
    if (now) { adopt(x.id.split(':')[0], now); x.id = now; } else log('no successor of', x.old, screen(x.pid).slice(-300));
    x.renewed = Boolean(now);
  }));
  const reply = await tell(group.id, `For information: CLEAR-${run}, nothing is needed from anybody.`, { reply_to: m.id });
  await until(() => rest.every((x) => incoming(x.id, `CLEAR-${run}`, here).length), 40_000);
  for (const x of [s.cw, s.xw]) row(G, `${x.label} 在 /clear 之后仍在群里`, x.renewed && incoming(x.id, `CLEAR-${run}`, here).length === 1 && !incoming(x.old, `CLEAR-${run}`).length, `${x.old} → ${x.id}; new ${incoming(x.id, `CLEAR-${run}`, here).length}, old ${incoming(x.old, `CLEAR-${run}`).length}; ${reply.detail ?? ''}`);
  const quoted = rest.map((x) => incoming(x.id, `CLEAR-${run}`, here)[0]?.text ?? '');
  row(G, '用户回复群里某条消息：成员看到回复的是哪条', quoted.every((q) => q.includes(`FIRST-${run}`)), line(quoted.at(-1)));

  // Too much talk. One member says it all, so that it costs one other few turns.
  const loud = await user('create', nameOf(t('p')), [s.xd.id, s.ag.id]);
  const states26 = [];
  for (let i = 1; i <= 26; i += 1) states26.push((await tell(loud.id, `For information: LOUD-${i}-${run}`, { from: s.xd.id })));
  const failed = states26.filter((x) => x.state === 'failed');
  const got = (n) => incoming(s.ag.id, `LOUD-${n}-${run}`).length;
  await until(() => got(24), 40_000);
  await sleep(4000); // for any that should not come
  row(G, '群里话太多会暂停，之后不再唤醒任何人', states26[23].state === 'confirmed' && failed.length === 2 && got(24) === 1 && !got(25) && !got(26), `24: ${states26[23].state}, 25: ${states26[24].state} ${line(states26[24].detail)}; ag got 24:${got(24)} 25:${got(25)}`);
  row(G, '暂停时用户仍可说话', (await tell(loud.id, `For information: USERSTILL-${run}`)).state === 'confirmed' && await until(() => incoming(s.ag.id, `USERSTILL-${run}`).length, 12_000), '');
  await api('POST', '/api/resume', { a: sessionOf(loud.id).lineage, b: sessionOf(loud.id).lineage });
  row(G, '恢复后又能说话', (await tell(loud.id, `For information: RESUMED-${run}`, { from: s.xd.id })).state === 'confirmed' && await until(() => incoming(s.ag.id, `RESUMED-${run}`).length, 12_000), '');
  for (const g of [group, pair, loud]) await user('close', g.id);
}

try { await { 1: everyone, 2: refused, 3: rules, 4: away, 5: anew }[PART](); } catch (error) { row(G, `第 ${PART} 部分跑完`, false, error.stack); }
finally {
  const mine = made.map((x) => x.id);
  const wrong = messagesSince(start0).filter((m) => m.state === 'failed' && mine.includes(m.recipient) && /interrupted before/.test(m.detail) && incoming(m.recipient, m.body.trim().slice(0, 80)).length);
  // Agents may have made groups nobody asked for.
  for (const g of query("SELECT id FROM sessions WHERE agent = 'group' AND status = 'live' AND name LIKE ?", `${nameOf(t(''))}%`)) await user('close', g.id);
  row(G, `第 ${PART} 部分：没有把已读到的消息误报为未送达`, !wrong.length, `${wrong.length} of ${messagesSince(start0).filter((m) => mine.includes(m.recipient)).length} messages`);
  if (!process.env.KEEP) { for (const x of made) if (x.pid) kill(x.pid); await Promise.all(made.filter((x) => !x.pid).map((x) => close(x.id))); log('closed'); }
}
