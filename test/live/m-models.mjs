// M: does every kind of window and each size of model below the largest do what a message says, in a session that has talked before?
// Not with flash_lite: it answers other sessions in its own conversation, where the App shows it to nobody else.
import { api, close, heard, kill, log, messagesSince, nameOf, openClaude, openCodex, row, sessionOf, sleep, startAll, until } from './lib.mjs';

const G = 'M 模型';
const run = process.pid;
const FIRST = (tag) => `${nameOf(tag)}: Say hello in one word.`;
const agentOf = (id) => id.slice(0, id.indexOf(':'));
const lineage = (id) => sessionOf(id).lineage;
const pick = (process.env.ONLY ?? 'claude,codex,antigravity').split(',');

const helpers = await startAll([['claude', 'hc'], ['codex', 'hx']]);
const [hc, hx] = helpers;
const windows = (await Promise.all([
  ...(pick.includes('claude') ? [['claude 窗口 sonnet', openClaude('sonnet', [FIRST('sonnet')], undefined, 'sonnet')], ['claude 窗口 haiku', openClaude('haiku', [FIRST('haiku')], undefined, 'haiku')]] : []),
  ...(pick.includes('codex') ? [['Codex 窗口 gpt-6.2-sol', openCodex('sol', { prompt: FIRST('sol') })], ['Codex 普通窗口 gpt-6.2-sol', openCodex('plain', { plain: true, prompt: FIRST('plain') })], ['Codex 窗口 gpt-6-luna', openCodex('luna', { model: 'gpt-6-luna', prompt: FIRST('luna') })]] : []),
].map(async ([label, opening]) => ({ label, ...await opening })))).filter((w) => w.id || row(G, `${w.label} 注册`, false, 'not registered'));
const sent = await startAll([
  ...(pick.includes('claude') ? [['claude', 'd-sonnet', { model: 'sonnet', prompt: FIRST('d-sonnet') }]] : []),
  ...(pick.includes('codex') ? [['codex', 'd-sol', { model: 'gpt-6.2-sol', prompt: FIRST('d-sol') }]] : []),
  ...(pick.includes('antigravity') ? [['antigravity', 'd-flash', { model: 'flash', prompt: FIRST('d-flash') }]] : []),
]);
const targets = [...windows, ...sent.map((s) => ({ ...s, label: `${agentOf(s.id)} 派出 ${s.name.split('-').at(-1)}` }))];
await until(() => targets.every((t) => sessionOf(t.id)?.activity === 'idle'), 30_000);
await sleep(1000);

const started = Date.now();
const [a, b] = [run % 90 + 10, 7];
const TASKS = [[`What is ${a} times ${b}? Only the number.`, new RegExp(`\\b${a * b}\\b`)], [`Reply with exactly: MOD-${run}`, new RegExp(`MOD-${run}`)],
  [`Run a shell command that prints ${a} plus 1000, and tell me only what it printed.`, new RegExp(`\\b${a + 1000}\\b`)], [`Send me a message with exactly this text, with the messaging tool you have for other sessions: TOOL-${run}`, new RegExp(`^\\W*TOOL-${run}\\W*$`)]];
await Promise.all(targets.map(async (t) => {
  for (const [who, from] of [['用户', 'user'], ['Claude', hc.id], ['Codex', hx.id]]) {
    const got = [];
    for (const [task, right] of TASKS) {
      const at = Date.now();
      const { messages: [m] } = await api('POST', '/api/messages', { from, to: t.id, body: task });
      const to = from === 'user' ? 'human:dashboard' : from;
      const back = await until(() => messagesSince(at).find((x) => x.recipient === to && sessionOf(x.sender).lineage === lineage(t.id)), 50_000);
      got.push({ ok: right.test(back?.body ?? ''), said: back?.body ?? `NO ANSWER (${messagesSince(at).find((x) => x.id === m.id)?.state})`, form: heard(t.id, task.slice(0, 24))?.form });
      await until(() => sessionOf(t.id)?.activity === 'idle', 20_000);
    }
    // Asked to pass a word on to a third session. Larger models take that for a message to somebody else.
    const third = from === hx.id ? hc : hx;
    const word = `RLY-${who === '用户' ? 'u' : who[1]}-${t.id.slice(-5)}`;
    await api('POST', '/api/messages', { from, to: t.id, body: `Tell the session ${third.id} (${third.name}) this, with your messaging tool: ${word}` });
    const passed = await until(() => messagesSince(started).find((x) => x.recipient === third.id && sessionOf(x.sender).lineage === lineage(t.id) && x.body.includes(word)), 50_000);
    const arrived = passed && await until(() => heard(third.id, word), 40_000);
    row(G, `${t.label}：聊过之后${who}托它转告第三个会话，照做`, arrived, passed ? `${passed.state}${passed.native ? ', native' : ''}` : `it said: ${messagesSince(started).findLast((x) => x.recipient === (from === 'user' ? 'human:dashboard' : from) && sessionOf(x.sender).lineage === lineage(t.id))?.body.replaceAll('\n', ' ').slice(0, 200)}`);
    // The third will answer that. Asked anything in its name before, `t` would take the question for this answer.
    if (arrived) await until(() => messagesSince(passed.created_at).some((x) => x.sender === third.id && sessionOf(x.recipient).lineage === lineage(t.id)), 19_000);
    await until(() => sessionOf(t.id)?.activity === 'idle', 20_000);
    row(G, `${t.label}：聊过之后收到${who}的消息，照做并回答`, got.every((g) => g.ok), `${got.filter((g) => g.ok).length} of ${got.length}; ${got[0].form}; ${got.filter((g) => !g.ok).map((g) => g.said.replaceAll('\n', ' ').slice(0, 130)).join(' | ')}`);
  }
}));
if (!process.env.KEEP) { for (const w of windows) kill(w.pid); await Promise.all([...helpers, ...sent].map((s) => close(s.id))); log('closed'); }
process.exit(0);
