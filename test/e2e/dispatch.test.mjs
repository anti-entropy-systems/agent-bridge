// Every kind of session starts every other one, follows it, and ends it.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createWorld, tell, until } from '../stand-ins/world.mjs';

const KINDS = ['claude', 'codex', 'codex window', 'codex plain', 'antigravity'];
const AGENTS = ['claude', 'codex', 'antigravity'];
let world;
const people = {};

before(async () => {
  world = await createWorld({ loopGuard: { messages: 1000, seconds: 1 } });
  await Promise.all(KINDS.map(async (kind) => { people[kind] = await world.open(kind, `${kind} boss`); }));
});
after(() => world.end());
const folder = () => world.app.root;
const childOf = (text) => { const id = /(claude|codex|antigravity):[0-9a-z-]+/.exec(text)?.[0]; assert.ok(id, text); return id; };

for (const kind of KINDS) {
  for (const agent of AGENTS) {
    test(`${kind} dispatches ${agent}: the task arrives, its last words come back, and it can be asked again and closed`, async () => {
      const boss = people[kind];
      const tag = `${kind}-${agent}`;
      const text = await boss.use('dispatch', { agent, prompt: `TASK-${tag}. [[say RESULT-${tag}.]]`, name: `child ${tag}`, cwd: folder(), visible: false });
      const id = childOf(text);
      await until(() => `the result\n${text}\n${world.logs.slice(-3).join('\n')}`, () => { world.check(); return world.got(boss, `RESULT-${tag}.`).length; });
      await sleep(60);
      assert.deepEqual([world.got({ id }, `TASK-${tag}.`).length, world.got(boss, `RESULT-${tag}.`).length], [1, 1]);
      assert.equal(world.store.parentOf(id, 'dispatched'), boss.id);

      const graph = await boss.use('session_graph', { session: id });
      assert.ok(graph.includes(`${boss.id} -dispatched-> ${id}`), graph);

      await world.api('POST', '/api/messages', { from: boss.id, to: id, body: `AND-${tag}. ${tell(`MORE-${tag}.`)}` });
      await until('the second answer', () => world.got(boss, `MORE-${tag}.`).length);
      await sleep(60);
      assert.equal(world.got(boss, `MORE-${tag}.`).length, 1);

      const other = people[KINDS[(KINDS.indexOf(kind) + 1) % KINDS.length]];
      if (agent !== 'claude') { // the end of a Claude program has tests of its own
        assert.match(await boss.use('close_session', { session: id }), /losed/);
        await until('the end', () => world.store.session(id).status === 'ended');
        assert.match(await other.use('list_sessions', { query: id }), /No /);
      }
    });
  }
}

for (const agent of AGENTS) {
  test(`the user dispatches ${agent} from the dashboard and reads its answer there`, async () => {
    const { session } = await world.api('POST', '/api/dispatch', { from: 'user', agent, prompt: `[[say HELLO-${agent}.]]`, cwd: folder(), visible: false });
    await until('the answer', () => world.toUser({ id: session.id ?? session }, `HELLO-${agent}.`).length);
    await sleep(60);
    assert.equal(world.toUser({ id: session.id ?? session }, `HELLO-${agent}.`).length, 1);
  });
}

test('a chain: each answer goes one step back', async () => {
  const boss = people.claude;
  const first = childOf(await boss.use('dispatch', { agent: 'codex', prompt: 'FIRST.', cwd: folder(), visible: false }));
  await until('the first', () => world.got({ id: first }, 'FIRST.').length);
  await world.quiet();
  const second = childOf(await world.people.get(first).use('dispatch', { agent: 'antigravity', prompt: '[[say DEEP.]]', cwd: folder(), visible: false }));
  await until('the answer', () => world.got({ id: first }, 'DEEP.').length);
  await sleep(100);
  assert.equal(world.got(boss, 'DEEP.').length, 0);
  assert.equal(world.store.parentOf(second, 'dispatched'), first);
});

test('what cannot be started says why, and leaves nothing behind', async () => {
  const boss = people.claude;
  const live = () => world.store.live().length;
  const before = live();
  for (const [args, reason] of [
    [{ agent: 'codex', prompt: 'x', cwd: `${folder()}-nowhere` }, /folder/i], [{ agent: 'codex', prompt: '', cwd: folder() }, /empty/i],
    [{ agent: 'gemini', prompt: 'x' }, /gemini/], [{ agent: 'codex', prompt: 'x', cwd: folder(), permission_mode: 'nonsense', visible: false }, /permission mode/i],
    [{ agent: 'codex' }, /prompt/], [{ agent: 'codex', prompt: 'x', wrong: 1 }, /wrong/],
  ]) assert.match(await boss.use('dispatch', args), reason);
  assert.equal(live(), before);
});

test('nobody closes a session of the user, or itself', async () => {
  for (const kind of KINDS) {
    const other = people[KINDS[(KINDS.indexOf(kind) + 1) % KINDS.length]];
    assert.match(await other.use('close_session', { session: people[kind].id }), /^ERROR .*(only your user|user)/i, kind);
    assert.match(await people[kind].use('close_session', { session: people[kind].id }), /^ERROR .*itself/i, kind);
    assert.equal(world.store.session(people[kind].id).status, 'live');
  }
});
