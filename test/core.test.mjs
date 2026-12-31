import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanEnv } from '../src/client.mjs';
import { BridgeError, Core, NeedsUser, withoutAdvice, labelOf } from '../src/core.mjs';
import { Store } from '../src/store.mjs';
import { languageOf, say, speak, texts } from '../src/text.mjs';
import { checkFields, tools, toolsFor } from '../src/tools.mjs';

function setup({ store = new Store(':memory:'), ...options } = {}) {
  const core = new Core({ store, syncDelay: 0, ...options });
  const fakes = {};
  for (const agent of ['claude', 'codex']) {
    const fake = {
      agent, delivered: [], notices: [], avatars: [], launched: [], gone: new Set(), result: { state: 'sent' },
      async deliver(session, message, sender) {
        await sleep(message.body.startsWith('slow') ? 20 : 0);
        if (fake.result instanceof Error) throw fake.result;
        fake.delivered.push({ to: session.id, from: sender.id, body: message.body });
        return fake.result;
      },
      check: async (s) => (fake.gone.has(s.id) ? { alive: false } : fake.seen ?? { alive: null }),
      syncAvatars: async (foreign) => { fake.avatars = foreign.map((s) => s.id).sort(); },
      notify: async (session, { message }) => { fake.notices.push({ to: session.id, state: message.state }); },
      launch: async (options) => { fake.launched.push(options); return { nativeId: `child${fake.launched.length}` }; },
      interrupt: async () => {},
    };
    core.register(fake);
    fakes[agent] = fake;
  }
  const add = (agent, nativeId, extra = {}) => core.upsertSession({ agent, nativeId, cwd: 'K:/x', ...extra });
  return { core, store, add, ...fakes };
}

test('a message goes to the recipient and records its state', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  const message = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'hi' });
  assert.equal(message.state, 'sent');
  assert.deepEqual(codex.delivered, [{ to: 'codex:bbb', from: 'claude:aaa', body: 'hi' }]);
});

test('an answer finds its way by the native address on the message, too', async () => {
  const { core, add, claude, codex } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  claude.lineageAt = (address) => (address === 'uds:x' ? 'codex:bbb' : undefined);
  add('codex', 'after clear', { continues: 'bbb' });
  await core.send({ from: 'claude:aaa', to: 'uds:x', body: 'hi' });
  assert.equal(codex.delivered[0].to, 'codex:after clear');
  await assert.rejects(core.send({ from: 'claude:aaa', to: 'uds:y', body: 'hi' }), /no session matches "uds:y"/);
});

test('a tool called with the wrong fields says which ones it takes', () => {
  const tool = tools.find((t) => t.name === 'send_message');
  assert.throws(() => checkFields(tool, { session_id: 'x', message: 'hi' }), { message: 'send_message takes to, message, reply_to (optional). It has no "session_id". "to" is missing.' });
  checkFields(tool, { to: 'x', message: 'hi' });
});

test('a new session never inherits mail from a dead one with the same name', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('codex', 'old', { name: 'worker' });
  codex.result = new Error('unreachable');
  await core.send({ from: 'claude:aaa', to: 'worker', body: 'old task' });
  core.endSession('codex:old', 'gone');
  codex.result = { state: 'sent' };
  add('codex', 'new', { name: 'worker' });
  await sleep(10);
  assert.deepEqual(codex.delivered.filter((d) => d.to === 'codex:new'), []);
  await core.send({ from: 'claude:aaa', to: 'worker', body: 'new task' });
  assert.equal(codex.delivered.at(-1).to, 'codex:new');
});

test('mail follows a window across /clear', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('codex', 'one', { name: 'w' });
  add('codex', 'two', { continues: 'one' });
  const message = await core.send({ from: 'claude:aaa', to: 'codex:one', body: 'x' });
  assert.equal(message.to, 'codex:two');
  assert.equal(codex.delivered[0].to, 'codex:two');
  assert.equal(core.store.session('codex:one').status, 'ended');
  assert.equal(core.store.session('codex:two').name, 'w');
});

test('the late end of an old session does not touch its successor', () => {
  const { core, add } = setup();
  add('codex', 'one'); add('codex', 'two', { continues: 'one' });
  core.endSession('codex:one', 'SessionEnd');
  assert.equal(core.store.session('codex:two').status, 'live');
});

test('a message that cannot be delivered fails at once and is never tried again', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  codex.result = new Error('app closed');
  assert.equal((await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: '1' })).state, 'failed');
  core.endSession('codex:bbb', 'gone');
  codex.result = { state: 'sent' };
  add('codex', 'bbb');
  await sleep(20);
  assert.deepEqual(codex.delivered, []);
});

test('an agent is told to involve its user only for what it cannot solve', async () => {
  const { core, add, codex, claude } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  const detail = async (error) => { codex.result = error; return (await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'x' })).detail; };
  assert.equal(await detail(new BridgeError('it has ended')), 'it has ended');
  assert.match(await detail(new NeedsUser('the App is closed')), /^the App is closed\. .*tell your user/);
  assert.match(await detail(new Error('connect EPIPE')), /^connect EPIPE\. .*tell your user/);
  codex.result = { state: 'sent' };
  const { id } = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'x' });
  core.messageStatus(id, 'held');
  assert.match(core.store.message(id).detail, /tell your user/);
  assert.equal(claude.notices.length, 1);
});

test('concurrent sends keep their order', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  await Promise.all(['slow 1', '2', 'slow 3', '4'].map((body) => core.send({ from: 'claude:aaa', to: 'codex:bbb', body })));
  assert.deepEqual(codex.delivered.map((d) => d.body), ['slow 1', '2', 'slow 3', '4']);
});

test('a failure is returned to the waiting sender and does not block later mail', async () => {
  const { core, add, codex, claude } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  codex.result = new Error('pipe gone');
  const failed = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: '1' });
  assert.equal(failed.state, 'failed');
  assert.match(failed.detail, /^pipe gone/);
  assert.deepEqual(claude.notices, []);
  codex.result = { state: 'sent' };
  assert.equal((await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: '2' })).state, 'sent');
});

test('a message held after it was sent is reported to the sender', async () => {
  const { core, add, claude } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  const { id } = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: '1' });
  core.messageStatus(id, 'held', 'needs approval');
  assert.deepEqual(claude.notices, [{ to: 'claude:aaa', state: 'held' }]);
});

test('delivery interrupted by a restart is not repeated', async () => {
  const { store, core, add } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  const { id } = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: '1' });
  store.setMessage(id, { state: 'sending' }, 1);
  const next = setup({ store });
  await next.core.start();
  assert.equal(store.message(id).state, 'unconfirmed');
  assert.deepEqual(next.codex.delivered, []);
});

test('only a definite answer ends a session', async () => {
  const { core, add, codex } = setup();
  add('codex', 'bbb', { activity: 'busy' }); add('codex', 'ccc');
  codex.gone.add('codex:ccc');
  await core.reap();
  assert.equal(core.store.session('codex:bbb').status, 'live');
  assert.equal(core.store.session('codex:bbb').activity, 'busy');
  assert.equal(core.store.session('codex:ccc').endReason, 'gone');
});

test('each agent gets avatars for exactly the live foreign sessions', async () => {
  const { core, add, claude, codex } = setup();
  add('claude', 'aaa'); add('codex', 'bbb'); add('codex', 'sub', { kind: 'subagent' });
  await core.sync();
  assert.deepEqual([claude.avatars, codex.avatars], [['codex:bbb'], ['claude:aaa']]);
  core.endSession('codex:bbb', 'exit');
  await core.sync();
  assert.deepEqual(claude.avatars, []);
});

test('dispatch sends the task as a message from the dispatcher', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa', { cwd: 'K:/x' });
  const { session } = await core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'do it' });
  assert.equal(session.cwd, 'K:/x');
  assert.equal(codex.launched[0].parent.id, 'claude:aaa');
  assert.deepEqual(codex.delivered, [{ to: 'codex:child1', from: 'claude:aaa', body: 'do it' }]);
});

test('a dispatched session reports back once per task, and only if it stayed silent', async () => {
  const { core, add, claude } = setup();
  add('claude', 'aaa');
  await core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'do it' });
  await core.turnEnded('codex:child1', { text: 'done' });
  await core.turnEnded('codex:child1', { text: 'done again' });
  assert.deepEqual(claude.delivered.map((d) => d.body), ['done']);
  await core.send({ from: 'claude:aaa', to: 'codex:child1', body: 'more' });
  await core.send({ from: 'codex:child1', to: 'claude:aaa', body: 'my reply' });
  await core.turnEnded('codex:child1', { text: 'final text' });
  assert.deepEqual(claude.delivered.map((d) => d.body), ['done', 'my reply']);
});

test('a window of the user answers what they asked on the dashboard, even if it only says it', async () => {
  const { core, add } = setup();
  add('codex', 'aaa');
  const said = () => core.store.messages({ limit: 9 }).filter((m) => m.from === 'codex:aaa').map((m) => m.body);
  await core.turnEnded('codex:aaa', { text: 'said to the user in the window' });
  assert.deepEqual(said(), []);
  await core.send({ from: core.user().id, to: 'codex:aaa', body: 'how far?' });
  await core.turnEnded('codex:aaa', { text: 'half way' });
  await core.turnEnded('codex:aaa', { text: 'something else, in the window' });
  assert.deepEqual(said(), ['half way']);
});

test('what a session says before it has read a message is no answer to that message', async () => {
  const { core, add, claude, codex } = setup();
  add('claude', 'aaa');
  const { message: first } = await core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'one' });
  const second = await core.send({ from: 'claude:aaa', to: 'codex:child1', body: 'two' });
  codex.unread = () => [second.id];
  await core.turnEnded('codex:child1', { text: 'to one' });
  await core.turnEnded('codex:child1', { text: 'to one, again' });
  assert.deepEqual(claude.delivered.map((d) => d.body), ['to one']);
  assert.equal((await core.answer(first.id)).answer.body, 'to one');
  assert.equal((await core.answer(second.id)).answer, null);

  codex.unread = () => [];
  await core.turnEnded('codex:child1', { text: 'to two' });
  assert.equal((await core.answer(second.id)).answer.body, 'to two');
  assert.equal(core.store.hasReplied('codex:child1', 'claude:aaa'), true);

  const third = await core.send({ from: 'claude:aaa', to: 'codex:child1', body: 'three' });
  codex.unread = () => [third.id];
  await core.turnEnded('codex:child1', { text: 'still about two' });
  assert.equal(claude.delivered.length, 2);
});

test('a group hands on what a member writes to all the others, and says who it was', async () => {
  const { core, add, claude, codex } = setup();
  add('claude', 'aaa', { name: 'lead' }); add('claude', 'ccc'); add('codex', 'bbb', { name: 'worker' }); add('codex', 'out');
  const run = (args, caller) => tools.find((t) => t.name === 'group').run(core, args, caller);
  assert.match(run({ action: 'create', group: 'design review', members: ['worker', 'claude:ccc'] }, 'claude:aaa'), /^Created group:design-review, 3 members: lead, worker, claude:ccc\n/);
  assert.equal(claude.delivered.length + codex.delivered.length, 0, 'nobody is woken up by it');
  assert.throws(() => run({ action: 'create', group: 'Design-Review' }, 'codex:bbb'), /exists already/);

  const { id, state, replyTo } = await core.send({ from: 'claude:aaa', to: 'design-review', body: 'tabs or spaces?' });
  assert.deepEqual([state, replyTo], ['confirmed', null]);
  assert.deepEqual([...claude.delivered, ...codex.delivered].map((d) => [d.to, d.from]), [['claude:ccc', 'group:design-review'], ['codex:bbb', 'group:design-review']]);
  assert.match(codex.delivered[0].body, /^In the group chat "design-review" \(3 members\), from lead \(claude:aaa\), not your user\..*\n\ntabs or spaces\?$/);
  const copy = core.store.messages({ limit: 9 }).find((m) => m.to === 'codex:bbb');
  assert.deepEqual([copy.batch, copy.body, copy.replyTo], [id, 'tabs or spaces?', null]);

  const answer = await core.send({ from: 'codex:bbb', to: 'group:design-review', body: 'spaces' });
  assert.equal(answer.replyTo, copy.id);
  assert.equal((await core.answer(id)).answer.body, 'spaces');
  assert.deepEqual(claude.delivered.slice(-2).map((d) => d.to).sort(), ['claude:aaa', 'claude:ccc']);
  await core.send({ from: core.user().id, to: 'group:design-review', body: 'neither' });
  assert.match(claude.delivered.at(-1).body, /, from your user\./);
  await core.send({ from: core.user().id, to: 'group:design-review', body: 'why?', replyTo: answer.id });
  assert.match(claude.delivered.at(-1).body, /, from your user\..*\nIt is about the message "spaces"\n\nwhy\?$/);
  assert.deepEqual(core.store.recentMessages(1, 0).map((m) => m.body), ['why?', 'why?'], 'the last copy, and what it is a copy of');
  assert.match(run({ action: 'history', group: 'design-review' }, 'claude:aaa'), /lead: tabs or spaces\?\n.*worker: spaces\n.*: neither\n.*: why\?$/);

  await assert.rejects(tools.find((t) => t.name === 'send_message').run(core, { to: 'group:design-review', message: 'x' }, 'codex:out'), /not in group:design-review/);
  assert.throws(() => run({ action: 'remove', group: 'design-review', members: ['worker'] }, 'codex:out'), /not in group/);
  assert.match(run({ action: 'add', group: 'design-review' }, 'codex:out'), /4 members/);
  assert.match(run({ action: 'remove', group: 'design-review' }, 'codex:out'), /3 members/);
  assert.throws(() => run({ action: 'add', group: 'design-review', members: ['group:design-review'] }, 'claude:aaa'), /only sessions of agents/);
  assert.match(tools[0].run(core, {}, 'claude:aaa'), /^group:design-review {2}design-review {2}members: lead, worker, claude:ccc$/m);
  assert.equal(core.graph('codex:bbb', 1).edges.filter((e) => e.kind === 'member').length, 1);

  const before = claude.delivered.length;
  await core.broadcast({ from: 'codex:out', body: 'all' });
  assert.equal(claude.delivered.length, before + 2, 'a message to everyone does not come once more through the group');
  assert.match(run({ action: 'close', group: 'design-review' }, 'claude:aaa'), /^Closed/);
  assert.match((await core.send({ from: 'claude:aaa', to: 'group:design-review', body: 'x' })).detail, /has been closed$/);
  assert.match(run({ action: 'create', group: 'design-review' }, 'claude:aaa'), /group:design-review-2/, 'a new group does not show what was said in an old one');
});

test('a member of a group stays in it through /clear, and one that is away or fails is reported', async () => {
  const { core, add, claude, codex } = setup();
  add('claude', 'aaa', { name: 'lead' }); add('codex', 'bbb', { name: 'b' }); add('codex', 'ccc', { name: 'c' });
  core.groups.create({ name: 'g', members: ['b', 'c'], by: core.store.session('claude:aaa') });
  add('codex', 'after clear', { continues: 'bbb', name: 'b' });
  core.endSession('codex:ccc', 'exit');
  const { state, detail } = await core.send({ from: 'claude:aaa', to: 'g', body: 'hi' });
  assert.deepEqual([state, detail, codex.delivered.map((d) => d.to)], ['confirmed', 'not there at the moment: c', ['codex:after clear']]);

  add('claude', 'ddd', { name: 'd' });
  core.groups.add({ group: 'g', members: ['d'], by: core.store.session('claude:aaa') });
  codex.result = new Error('pipe gone');
  assert.equal((await core.send({ from: 'claude:aaa', to: 'g', body: 'again' })).state, 'confirmed');
  await sleep(5);
  assert.deepEqual(claude.notices, [{ to: 'claude:aaa', state: 'failed' }]);
  core.endSession('claude:ddd', 'exit');
  const failed = await core.send({ from: 'claude:aaa', to: 'g', body: 'anybody?' });
  assert.equal(failed.state, 'failed');
  assert.match(failed.detail, /nobody in the group got it:\ncodex:after clear: pipe gone.*tell your user/s);
  core.endSession('codex:after clear', 'exit');
  assert.match((await core.send({ from: 'claude:aaa', to: 'g', body: 'x' })).detail, /nobody else is in/);
});

test('a group that talks too much is paused as a whole, but not for the user', async () => {
  const { core, add, codex } = setup({ loopGuard: { messages: 2, seconds: 60 } });
  add('claude', 'aaa'); add('codex', 'bbb');
  const { id } = core.groups.create({ name: 'g', members: ['codex:bbb'], by: core.store.session('claude:aaa') });
  const say = async (from) => (await core.send({ from, to: id, body: 'ok' })).state;
  assert.deepEqual([await say('claude:aaa'), await say('codex:bbb'), await say('claude:aaa'), await say('codex:bbb')], Array(4).fill('confirmed'));
  assert.equal(await say('claude:aaa'), 'failed');
  assert.deepEqual(core.store.paused().map((p) => [p.a, p.b]), [[id, id]]);
  const before = codex.delivered.length;
  assert.equal(await say(core.user().id), 'confirmed');
  assert.equal(codex.delivered.length, before + 1);
  core.resume(id, id);
  assert.equal(await say('claude:aaa'), 'confirmed');
});

test('graph and search find related sessions', async () => {
  const { core, add } = setup();
  add('claude', 'aaa', { name: 'lead', cwd: 'K:\\proj' });
  await core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'fix the zebra bug', name: 'fixer' });
  add('codex', 'other');
  const graph = core.graph('lead', 1);
  assert.deepEqual(graph.nodes.map((n) => n.id).sort(), ['claude:aaa', 'codex:child1']);
  assert.deepEqual(graph.edges.map((e) => e.kind).sort(), ['dispatched', 'messaged']);
  assert.equal(core.store.search({ query: 'zebra' }).length, 2);
  assert.equal(core.store.search({ cwd: 'k:/PROJ' }).length, 2);
  assert.deepEqual(core.store.search({ query: '100%' }), []);
});

test('a name stays good after /clear, whatever the new session is called', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa');
  add('codex', 'long ago', { name: 'worker' }); core.endSession('codex:long ago', 'closed');
  add('codex', 'bbb', { name: 'worker' });
  add('codex', 'ccc', { name: 'something else', continues: 'bbb' });
  await core.send({ from: 'claude:aaa', to: 'worker', body: 'hi' });
  assert.equal(codex.delivered.at(-1).to, 'codex:ccc');
  add('codex', 'ddd', { name: 'worker' });
  await core.send({ from: 'claude:aaa', to: 'worker', body: 'hi' });
  assert.equal(codex.delivered.at(-1).to, 'codex:ddd');
});

test('an ambiguous name is refused with the candidates', async () => {
  const { core, add } = setup();
  add('claude', 'aaa'); add('codex', 'one', { name: 'w' }); add('codex', 'two', { name: 'w' });
  await assert.rejects(core.send({ from: 'claude:aaa', to: 'w', body: 'x' }), /codex:one[\s\S]*codex:two|codex:two[\s\S]*codex:one/);
});

test('list_sessions shows foreign sessions at the address the caller can message', () => {
  const { core, add, claude } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  claude.addressOf = (s) => `native-${s.nativeId}`;
  const list = (caller) => tools.find((t) => t.name === 'list_sessions').run(core, {}, caller);
  assert.match(list('claude:aaa'), /codex:bbb.*address: native-bbb/);
  assert.match(list('claude:aaa'), /claude:aaa.*<- you$/m);
  assert.doesNotMatch(list(null), /address/);
});

test('each agent sees one way to send, under the name it knows', async () => {
  const names = (agent) => toolsFor(agent).map((t) => t.name).filter((n) => n.startsWith('send'));
  assert.deepEqual(names('codex-window'), ['send_message'], 'it has a send_message_to_thread of its own');
  assert.deepEqual([names('claude'), names('antigravity'), names('codex')], [['send_message'], ['send_message'], ['send_message_to_thread']]);
  assert.deepEqual(Object.keys(toolsFor('codex')[0]), ['name', 'description', 'inputSchema']);

  const { core, add, claude } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  const run = (threadId) => tools.find((t) => t.name === 'send_message_to_thread').run(core, { threadId, prompt: 'hi' }, 'codex:bbb');
  assert.equal(await run('claude:aaa'), '{"threadId":"claude:aaa"}');
  assert.deepEqual(claude.delivered, [{ to: 'claude:aaa', from: 'codex:bbb', body: 'hi' }]);
  claude.result = { state: 'held', detail: 'needs approval' };
  assert.match(await run('claude:aaa'), /Not delivered yet.*needs approval.*tell your user/);
  claude.result = new Error('pipe gone');
  await assert.rejects(run('claude:aaa'), /NOT delivered: pipe gone/);
});

test('dispatch is an error when the new session did not get its task', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa');
  codex.result = new Error('pipe gone');
  const dispatch = tools.find((t) => t.name === 'dispatch');
  await assert.rejects(dispatch.run(core, { agent: 'codex', prompt: 'x' }, 'claude:aaa'), /Started codex:child1, but without its task\. NOT delivered: pipe gone\. .*tell your user/);
});

test('a message from the user says so, and an answer to the user needs no agent to take it', async () => {
  const { core, add, codex } = setup();
  add('codex', 'bbb');
  const { id: user } = core.user();
  const sent = await core.send({ from: user, to: 'codex:bbb', body: 'go on' });
  assert.match(codex.delivered[0].body, /^From your user, .*\n\ngo on$/);
  assert.equal(sent.body, 'go on');
  const answer = await core.send({ from: 'codex:bbb', to: user, body: 'done' });
  assert.deepEqual([answer.state, answer.replyTo], ['confirmed', sent.id]);
  await core.send({ from: user, to: 'codex:bbb', body: 'thanks', replyTo: answer.id });
  assert.match(codex.delivered[1].body, /about the message "done"\n\nthanks$/);
  await core.reap();
  assert.equal(core.store.session(user).status, 'live');
  await assert.rejects(core.interrupt(user), /is your user/);
});

test('last words that were passed on ask for no more words', async () => {
  const { core, add } = setup();
  add('codex', 'aaa'); add('codex', 'bbb');
  const { id } = await core.send({ from: 'codex:aaa', to: 'codex:bbb', body: 'thanks for your help' });
  assert.equal(core.owesWords(core.store.message(id)), true);
  await core.turnEnded('codex:bbb', { to: ['codex:aaa'], text: 'you are welcome' });
  const back = core.store.answerTo(id);
  assert.deepEqual([back.body, core.owesWords(back)], ['you are welcome', false]);
  // Nor are they a question to whoever gets them: what that one says next is not for the first.
  await core.turnEnded('codex:aaa', { to: ['codex:bbb'], text: 'what was that about?' });
  assert.equal(core.store.lastTo('codex:bbb').body, 'thanks for your help');
});

test('a session is found by the name another agent sees on its messages', () => {
  const { core, add } = setup();
  const { id } = add('codex', 'aaa', { name: 'fix the\n"parser"' });
  assert.equal(labelOf(core.store.session(id)), 'codex: fix the parser');
  assert.equal(core.resolve('codex: fix the parser').id, id);
  assert.equal(core.resolve('codex: fix the parser [57bc9c]').id, id);
  assert.throws(() => core.resolve('claude: fix the parser'), /no session/i);
});

test('two sessions take turns in asking and answering', async () => {
  const { core, add } = setup();
  add('codex', 'aaa'); add('codex', 'bbb');
  const say = async (from, to, body) => core.isAnswer(await core.send({ from: `codex:${from}`, to: `codex:${to}`, body }));
  assert.deepEqual([
    await say('aaa', 'bbb', 'how far?'), await say('bbb', 'aaa', 'half way'),
    await say('aaa', 'bbb', 'and now?'), await say('bbb', 'aaa', 'done'), await say('bbb', 'aaa', 'shall I go on?'),
  ], [false, true, false, true, false]);
});

test('an answer is linked to the message it answers', async () => {
  const { core, add } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  const question = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: '?' });
  assert.equal(question.replyTo, null);
  assert.equal((await core.send({ from: 'codex:bbb', to: 'claude:aaa', body: '!' })).replyTo, question.id);
  assert.equal((await core.send({ from: 'codex:bbb', to: 'claude:aaa', body: 'one more thing' })).replyTo, null);
  await assert.rejects(core.send({ from: 'codex:bbb', to: 'claude:aaa', body: 'x', replyTo: 'nope' }), /no message nope/);
});

test('a message to everyone goes to each live session, and one failure stops none', async () => {
  const { core, add, claude, codex } = setup();
  add('claude', 'aaa'); add('claude', 'ccc'); add('codex', 'bbb'); core.user();
  codex.result = new Error('pipe gone');
  const run = (caller) => tools.find((t) => t.name === 'send_message').run(core, { to: '*', message: 'hi' }, caller);
  const text = await run('claude:aaa');
  assert.match(text, /^Handed to 1 of 2 sessions\.\ncodex:bbb  \(unnamed\): NOT delivered: pipe gone/);
  assert.deepEqual(claude.delivered.map((d) => d.to), ['claude:ccc']);
  const batches = new Set(core.store.recentMessages(10, 0).map((m) => m.batch));
  assert.equal(batches.size, 1);
  const alone = setup(); alone.add('claude', 'aaa');
  await assert.rejects(alone.core.broadcast({ from: 'claude:aaa', body: 'hi' }), /no other live session/);
});

test('a pair that exchanges too much is paused until it is resumed, but never for the user', async () => {
  let at = 1_000_000;
  const { core, add, codex } = setup({ now: () => at, loopGuard: { messages: 3, seconds: 10 } });
  add('claude', 'aaa'); add('codex', 'bbb'); add('codex', 'other');
  const say = async (from, to) => { at += 1000; return (await core.send({ from, to, body: 'x' })).state; };
  const ping = () => say('claude:aaa', 'codex:bbb');
  const pong = () => say('codex:bbb', 'claude:aaa');
  assert.deepEqual([await ping(), await pong(), await ping()], ['sent', 'sent', 'sent']);
  at += 20_000;
  assert.deepEqual([await ping(), await pong(), await ping(), await pong()], ['sent', 'sent', 'sent', 'failed']);
  assert.match(core.store.recentMessages(1, at)[0].detail, /look like a loop.*agent-bridge dashboard.*tell your user/);
  at += 60_000;
  assert.equal(await ping(), 'failed', 'time alone does not resume it');
  assert.equal(await say('claude:aaa', 'codex:other'), 'sent');
  add('codex', 'after-clear', { continues: 'bbb' });
  assert.equal(await say('claude:aaa', 'codex:after-clear'), 'failed', '/clear does not resume it');
  const { id: user } = core.user();
  for (let i = 0; i < 9; i += 1) assert.equal(await say(user, 'codex:bbb'), 'sent');
  assert.equal(codex.delivered.filter((d) => d.from === 'claude:aaa').length, 5);
  const [pair] = core.store.paused();
  core.resume(pair.a, pair.b);
  assert.deepEqual([await ping(), core.store.paused()], ['sent', []]);
  assert.throws(() => core.resume(pair.a, pair.b), /not paused/);
});

test('who was read by a session that ends in the middle of its work hears of it', async () => {
  const { core, add } = setup();
  add('claude', 'aaa'); add('claude', 'ccc'); add('codex', 'bbb');
  const { id: before } = await core.send({ from: 'claude:ccc', to: 'codex:bbb', body: 'long ago' });
  core.store.setMessage(before, { state: 'confirmed' }, core.now() - 60_000);
  core.setActivity('codex:bbb', 'busy');
  const { id } = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'how far?' });
  core.messageStatus(id, 'confirmed');
  core.endSession('codex:bbb', 'gone');
  await sleep(20);
  assert.match(core.store.answerTo(id).body, /ended in the middle of its work/);
  assert.equal(core.store.lastTo('claude:ccc'), undefined);
});

test('a session that ends while it does nothing owes nobody a word', async () => {
  const { core, add } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  core.setActivity('codex:bbb', 'busy');
  const { id } = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'for your information' });
  core.messageStatus(id, 'confirmed');
  core.setActivity('codex:bbb', 'idle');
  core.endSession('codex:bbb', 'gone');
  await sleep(20);
  assert.equal(core.store.lastTo('claude:aaa'), undefined);
});

test('last words make no loop, and are not lost to a pause', async () => {
  const { core, add } = setup({ loopGuard: { messages: 3, seconds: 60 } });
  add('claude', 'aaa'); add('codex', 'bbb');
  const ask = async () => (await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'and?' })).state;
  const end = (text) => core.turnEnded('codex:bbb', { to: ['claude:aaa'], text });
  const last = () => { const { body, state } = core.store.lastTo('claude:aaa'); return [body, state]; };
  assert.equal(await ask(), 'sent');
  await end('one');
  assert.equal(await ask(), 'sent');
  await end('two');
  assert.deepEqual([await ask(), await ask()], ['sent', 'failed']);
  await end('three');
  assert.deepEqual(last(), ['three', 'sent']);
  // The question that failed waits for nothing.
  await end('not for them');
  assert.deepEqual(last(), ['three', 'sent']);
});

test('agents may close what was dispatched, the user anything', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('codex', 'mine');
  await core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'x' });
  const close = (session, by) => tools.find((t) => t.name === 'close_session').run(core, { session }, by);
  await assert.rejects(close('codex:child1', 'claude:aaa'), /cannot close a codex session/);
  assert.equal(core.store.session('codex:child1').status, 'live');
  const closed = [];
  codex.close = async (s) => { closed.push(s.id); };
  await assert.rejects(close('codex:mine', 'claude:aaa'), /only your user may close it/);
  await assert.rejects(close('codex:child1', 'codex:child1'), /cannot close itself/);
  assert.equal(await close('codex:child1', 'claude:aaa'), 'Closed codex:child1.');
  await close('codex:mine', core.user().id);
  assert.deepEqual(closed, ['codex:child1', 'codex:mine']);
  assert.equal(core.store.session('codex:child1').endReason, 'closed');
  await assert.rejects(close('codex:child1', 'claude:aaa'), /has ended/);
});

test('model, effort and permission mode reach the adapter', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  const run = (name, args) => tools.find((t) => t.name === name).run(core, args, 'claude:aaa');
  await assert.rejects(run('set_model', { session: 'codex:bbb', model: 'm' }), /cannot change the model or effort of a running codex session/);
  codex.setEngine = async (session, engine) => { codex.engine = { id: session.id, ...engine }; };
  await assert.rejects(run('set_model', { session: 'codex:bbb' }), /give a model, an effort/);
  assert.equal(await run('set_model', { session: 'codex:bbb', effort: 'high' }), 'Changed codex:bbb: high.');
  assert.deepEqual(codex.engine, { id: 'codex:bbb', model: undefined, effort: 'high' });
  await run('dispatch', { agent: 'codex', prompt: 'x', permission_mode: 'plan' });
  assert.equal(codex.launched[0].permissionMode, 'plan');
});

test('a database from before the dashboard is brought up to date', () => {
  const folder = mkdtempSync(join(tmpdir(), 'bridge-store-'));
  try {
    const file = join(folder, 'bridge.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, agent TEXT NOT NULL, native_id TEXT NOT NULL, lineage TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'session',
      name TEXT, cwd TEXT, pid INTEGER, status TEXT NOT NULL DEFAULT 'live', activity TEXT NOT NULL DEFAULT 'unknown', created_at INTEGER NOT NULL,
      seen_at INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT, meta TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL, body TEXT NOT NULL,
      state TEXT NOT NULL, detail TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO messages (id, sender, recipient, body, state, created_at, updated_at) VALUES ('m1', 'claude:a', 'codex:b', 'hi', 'sent', 1, 1);`);
    old.close();
    for (let i = 0; i < 2; i += 1) {
      const store = new Store(file);
      const { body, replyTo, native } = store.message('m1');
      assert.deepEqual([body, replyTo, native], ['hi', null, false]);
      store.close();
    }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

const listing = (core, args, caller) => tools.find((t) => t.name === 'list_sessions').run(core, args, caller);

test('list_sessions shows what a session dispatched, and how each launch went', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('claude', 'other');
  const started = await core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'work', name: 'worker' });
  await core.dispatch({ from: 'claude:other', agent: 'codex', prompt: 'work', name: 'not mine' });
  const { launch } = codex;
  let finish;
  codex.launch = () => new Promise((resolve) => { finish = resolve; });
  const waiting = core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'work', name: 'slow one' });
  assert.match(listing(core, {}, 'claude:aaa'), /^codex  slow one  still starting, for \ds  K:\/x  dispatched by claude:aaa\n/);
  finish({ nativeId: 'late' });
  await waiting;
  codex.launch = async () => { throw new Error('codex is not installed'); };
  await assert.rejects(core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'work', name: 'broken' }), /not installed/);
  codex.launch = launch;

  const mine = listing(core, { dispatched_by: 'me' }, 'claude:aaa').split('\n');
  assert.equal(mine.length, 3);
  assert.match(mine[0], /^codex  broken  did not start, \ds ago: codex is not installed/);
  assert.ok(mine.some((line) => line.startsWith(started.session.id) && line.includes('dispatched by claude:aaa')));
  assert.doesNotMatch(mine.join(), /not mine/);
  assert.doesNotMatch(listing(core, {}, 'claude:aaa'), /broken/, 'a plain list is about sessions that exist');
  assert.throws(() => listing(core, { dispatched_by: 'me' }, null), /not registered/);
});

test('a task that did not arrive is on record, and so is a launch cut off by a restart', async () => {
  const { core, store, add, codex } = setup();
  add('claude', 'aaa');
  codex.result = new Error('pipe gone');
  await core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'work' });
  assert.match(listing(core, { dispatched_by: 'claude:aaa' }), /its task did NOT reach it: pipe gone$/);
  codex.launch = () => new Promise(() => {});
  core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'work' });
  await setup({ store }).core.start();
  assert.match(listing(core, { dispatched_by: 'claude:aaa' }), /did not start, .*: the bridge was restarted while it was starting/);
});

test('further arguments reach the adapter, and only as a list of texts', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa');
  await core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'x', args: ['--add-dir', 'K:/y'] });
  assert.deepEqual(codex.launched[0].args, ['--add-dir', 'K:/y']);
  await assert.rejects(core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'x', args: '--add-dir K:/y' }), /list of texts/);
  assert.equal(codex.launched.length, 1);
});

test('a folder names its sessions, and the name comes before the one the agent gives', () => {
  const folder = mkdtempSync(join(tmpdir(), 'bridge-names-'));
  const write = (name, value) => writeFileSync(join(folder, name), typeof value === 'string' ? value : JSON.stringify(value));
  const logged = [];
  const { core, add } = setup({ log: (level, text) => logged.push(text) });
  try {
    write('.agent-bridge.json', { peer: 'everyone', peers: { claude: ' lead ' } });
    assert.equal(add('claude', 'one', { cwd: folder, name: 'fix the login' }).name, 'lead');
    assert.equal(add('codex', 'one', { cwd: folder }).name, 'everyone');
    assert.equal(add('claude', 'two', { cwd: folder }).name, 'lead-2');
    assert.equal(core.resolve('lead').id, 'claude:one');
    assert.equal(core.resolve('lead-2').id, 'claude:two');
    assert.equal(core.resolve('fix the login').id, 'claude:one');
    assert.equal(add('claude', 'one', { name: 'another title' }).name, 'lead');

    write('.agent-bridge.local.json', '\uFEFF{ "peers": { "claude": "mine" } }');
    assert.equal(add('claude', 'three', { cwd: folder }).name, 'mine');
    assert.equal(add('claude', 'four', { cwd: folder, alias: 'from the environment' }).name, 'from the environment');
    assert.equal(add('claude', 'five', { cwd: folder, continues: 'four' }).name, 'from the environment', '/clear keeps the name');

    write('.agent-bridge.local.json', { peers: { claude: 'a/b' }, peer: 'me' });
    assert.equal(add('claude', 'six', { cwd: folder }).name, 'lead-3', 'a name that cannot be used is passed over');
    core.endSession('claude:one', 'exit');
    assert.equal(add('claude', 'seven', { cwd: folder }).name, 'lead');
    write('.agent-bridge.local.json', '{');
    assert.equal(add('claude', 'eight', { cwd: folder }).name, 'lead-4');
    assert.match(logged.at(-1), /\.agent-bridge\.local\.json is ignored/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('a name given to one dispatched session comes before the one of its folder', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'bridge-names-'));
  writeFileSync(join(folder, '.agent-bridge.json'), '{ "peer": "lead" }');
  const { core, add } = setup();
  add('claude', 'aaa');
  try {
    const dispatch = async (name) => (await core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'x', cwd: folder, name })).session.name;
    assert.equal(await dispatch('reviewer'), 'reviewer');
    assert.equal(await dispatch(), 'lead');
  } finally { rmSync(folder, { recursive: true, force: true }); }
  assert.ok(!('AGENT_BRIDGE_PEER' in cleanEnv({ AGENT_BRIDGE_PEER: 'lead' })), 'the daemon does not pass on the name of the session that started it');
});

test('an answer can name the message it is for', async () => {
  const { core, add } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  const first = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'one' });
  await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'two' });
  const run = (name, args, caller) => tools.find((t) => t.name === name).run(core, args, caller);
  await run('send_message_to_thread', { threadId: 'claude:aaa', prompt: 'about one', reply_to: first.id }, 'codex:bbb');
  assert.equal(core.store.messages({ limit: 1 })[0].replyTo, first.id);
  await assert.rejects(run('send_message', { to: 'codex:bbb', message: 'x', reply_to: 'nothing' }, 'claude:aaa'), /no message nothing/);
});

test('the same message sent again under one id goes out once', async () => {
  const { core, add, codex, claude } = setup();
  add('claude', 'aaa'); add('codex', 'bbb'); add('claude', 'ccc');
  const send = (extra) => core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'slow', clientId: 'job 1', ...extra });
  const [one, two] = await Promise.all([send(), send()]);
  assert.equal(one.id, two.id);
  assert.equal(two.state, 'sent', 'the second call waits for the outcome of the first');
  assert.equal(codex.delivered.length, 1);
  await send({ from: 'claude:ccc' });
  await send({ clientId: 'job 2' });
  assert.equal(codex.delivered.length, 3);

  const everyone = () => core.broadcast({ from: 'codex:bbb', body: 'news', clientId: 'news' });
  assert.deepEqual((await everyone()).map((m) => m.id), (await everyone()).map((m) => m.id));
  assert.equal(claude.delivered.length, 2);
});

test('waiting for an answer ends with the answer, the session, or the time', async () => {
  const { core, add } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  await core.send({ from: 'codex:bbb', to: 'claude:aaa', body: 'from before' });
  const { id } = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'question' });
  assert.deepEqual(await core.answer(id, 10), { answer: null, ended: false });
  const waiting = core.answer(id, 5000);
  add('codex', 'after clear', { continues: 'bbb' });
  await core.send({ from: 'codex:after clear', to: 'claude:aaa', body: 'answer' });
  assert.equal((await waiting).answer.body, 'answer');
  assert.equal((await core.answer(id)).answer.body, 'answer');

  const other = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'another' });
  const last = core.answer(other.id, 5000);
  core.endSession('codex:after clear', 'exit');
  assert.deepEqual(await last, { answer: null, ended: true });
  assert.equal(core.store.listeners.size, 0);
});

test('waiting for an answer goes on while a session that had ended comes back', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  core.endSession('codex:bbb', 'gone');
  await sleep(5);
  codex.result = { state: 'confirmed' };
  const { id } = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'question' });
  const waiting = core.answer(id, 5000);
  await sleep(1100);
  add('codex', 'bbb');
  await core.send({ from: 'codex:bbb', to: 'claude:aaa', body: 'answer' });
  assert.equal((await waiting).answer?.body, 'answer');
});

test('both languages have the same texts with the same blanks', () => {
  const blanks = (table) => Object.fromEntries(Object.entries(table).map(([key, text]) => [key, [...new Set(text.match(/\{\w+\}/g))].sort()]).sort());
  assert.deepEqual(blanks(texts.zh), blanks(texts.en));
});

test('the language comes from the environment, then the settings, then the system', () => {
  assert.equal(languageOf({ language: 'zh' }, { AGENT_BRIDGE_LANG: 'en_US.UTF-8' }), 'en');
  assert.equal(languageOf({ language: 'zh-CN' }, {}), 'zh');
  assert.equal(languageOf({ language: 'en' }, { AGENT_BRIDGE_LANG: 'fr' }), 'en');
  assert.ok(['zh', 'en'].includes(languageOf({}, {})));
});

test('messages and errors are in the chosen language', async () => {
  const { core, add, codex } = setup();
  add('codex', 'bbb');
  speak('zh');
  try {
    await core.send({ from: core.user().id, to: 'codex:bbb', body: '进展如何？' });
    assert.match(codex.delivered[0].body, /^这是你的用户发来的，不是别的 agent。.*\n\n进展如何？$/);
    codex.result = new Error('pipe gone.');
    const { detail } = await core.send({ from: core.user().id, to: 'codex:bbb', body: 'x' });
    assert.equal(detail, 'pipe gone。这不是你能解决的问题：请告诉你的用户发生了什么、需要他们做什么。');
    speak('en');
    assert.equal(withoutAdvice(detail), 'pipe gone', 'also when it was written in the other language');
    assert.equal(say('closed', { id: '$&' }), 'Closed $&.');
  } finally { speak('en'); }
});
