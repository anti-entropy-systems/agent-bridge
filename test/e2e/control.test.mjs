// What one session, or the user, may do to another: stop its turn, change its model, end it. And the bridge itself going away.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createWorld, order, tell, until } from '../stand-ins/world.mjs';

const KINDS = ['claude', 'codex window', 'codex plain', 'antigravity'];
let world;
let asker;
const people = {};
const idle = (p) => until(`${p.name} is idle`, () => world.store.session(p.id).activity === 'idle');
const ask = async (to, body) => (await world.api('POST', '/api/messages', { from: asker.id, to: to.id, body })).messages[0];

before(async () => {
  world = await createWorld({ loopGuard: { messages: 12, seconds: 120 } });
  asker = await world.open('codex window', 'asker');
  await Promise.all(KINDS.map(async (kind) => { people[kind] = await world.open(kind, `${kind} at work`); }));
});
after(() => world.end());

// A window of Claude and one opened without the launcher belong to the user alone. What only the user can do is said, never ignored.
const ALLOWED = { interrupt: ['codex window', 'antigravity'], set_model: ['codex window'] };
for (const kind of KINDS) {
  test(`${kind}: its turn can be stopped${ALLOWED.interrupt.includes(kind) ? '' : ' only by its user, which the refusal says'}`, async () => {
    const said = await asker.use('interrupt', { session: people[kind].id });
    if (ALLOWED.interrupt.includes(kind)) assert.match(said, /nterrupted/);
    else assert.match(said, /^ERROR .*(window|Esc).*user/s);
  });

  test(`${kind}: its model can be changed${ALLOWED.set_model.includes(kind) ? '' : ' only by its user, which the refusal says'}`, async () => {
    const said = await asker.use('set_model', { session: people[kind].id, model: 'gpt-6-luna' });
    if (ALLOWED.set_model.includes(kind)) {
      assert.match(said, /gpt-6-luna/);
      assert.equal(world.server.calls.findLast((c) => c.method === 'thread/settings/update').params.model, 'gpt-6-luna');
    } else assert.match(said, /^ERROR .*user/s);
  });

  test(`${kind} and another write to each other without end: they are paused, the user is told and lets them go on`, async () => {
    const other = await world.open('codex', `talks to ${kind}`);
    let refusal;
    for (let n = 0; n < 20 && !refusal; n += 1) {
      const [from, to] = n % 2 ? [other, people[kind]] : [people[kind], other];
      const { messages: [m] } = await world.api('POST', '/api/messages', { from: from.id, to: to.id, body: `round ${n}` });
      if (m.state === 'failed') refusal = m.detail;
    }
    assert.match(refusal ?? 'never', /paused/);
    await world.api('POST', '/api/resume', { a: people[kind].id, b: other.id });
    const { messages: [m] } = await world.api('POST', '/api/messages', { from: other.id, to: people[kind].id, body: `ON-${kind}.` });
    assert.notEqual(m.state, 'failed');
    await until('it', () => world.got(people[kind], `ON-${kind}.`).length);
    await idle(people[kind]);
  });
}

test('the bridge stops and starts again while all are at work: what they answer meanwhile arrives afterwards, once', async () => {
  const at = {};
  for (const kind of KINDS) {
    const to = await world.open(kind, `${kind} goes on`);
    await ask(to, `GO-${kind}. ${order('hold')}${kind.startsWith('codex') ? `[[say WENT-${kind}.]]` : ''}`);
    at[kind] = to;
  }
  await until('work', () => KINDS.every((kind) => at[kind].release));
  await until('all is read', () => KINDS.every((kind) => world.store.recentMessages(50, 0).some((m) => m.to === at[kind].id && m.state === 'confirmed')));
  await world.stop();
  // Those with a hook or an address of the bridge have nobody to talk to now; the others finish as usual.
  for (const kind of KINDS.filter((k) => k.startsWith('codex'))) at[kind].release();
  await sleep(300);
  await world.start();
  for (const kind of KINDS.filter((k) => k.startsWith('codex'))) {
    await until(`the answer of ${kind}`, () => world.got(asker, `WENT-${kind}.`).length, 15_000);
    await sleep(100);
    assert.equal(world.got(asker, `WENT-${kind}.`).length, 1, kind);
  }
  for (const kind of ['claude', 'antigravity']) at[kind].release();
});

test('after that restart everybody is still there under the same address, and is reached as before', async () => {
  for (const kind of KINDS) await until(`${kind} is known`, () => world.store.session(people[kind].id).status === 'live', 15_000);
  await Promise.all(KINDS.map(async (kind) => {
    await ask(people[kind], `HERE-${kind}? ${tell(`YES-${kind}.`)}`);
    await until(`${kind} answers`, () => world.got(asker, `YES-${kind}.`).length, 15_000);
    assert.equal(world.got(people[kind], `HERE-${kind}?`).length, 1);
  }));
});

test('the user closes the window of a Codex session: it is over at once, and who waits hears of it', async () => {
  const gone = await world.open('codex window', 'about to go');
  await ask(gone, `SLOW. ${order('hold')}`);
  await until('work', () => gone.release);
  const at = Date.now();
  await world.close(gone);
  await until('the end', () => world.store.session(gone.id).status === 'ended');
  assert.ok(Date.now() - at < 5000);
  const late = await ask(gone, 'too late').catch((error) => ({ state: 'failed', detail: error.message }));
  assert.equal(late.state, 'failed');
});
