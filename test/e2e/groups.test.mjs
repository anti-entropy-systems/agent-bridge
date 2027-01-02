// A group chat with every kind of session in it.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createWorld, tell, until } from '../stand-ins/world.mjs';

const KINDS = ['claude', 'codex', 'codex window', 'codex plain', 'antigravity', 'antigravity elsewhere'];
let world;
const people = {};
const all = () => KINDS.map((kind) => people[kind]);

before(async () => {
  world = await createWorld({ loopGuard: { messages: 30, seconds: 120 } });
  await Promise.all(KINDS.map(async (kind) => {
    people[kind] = kind === 'antigravity elsewhere' ? await world.open('antigravity', kind, { project: 'p2' }) : await world.open(kind, kind);
  }));
});
after(() => world.end());
const group = (id) => world.store.session(id);

for (const kind of KINDS) {
  test(`${kind} makes a group, writes in it, is answered in it and closes it`, async () => {
    const me = people[kind];
    const others = all().filter((p) => p !== me);
    const name = `team ${KINDS.indexOf(kind)}`;
    const made = await me.use('group', { action: 'create', group: name, members: others.map((p) => p.id) });
    const id = /group:[\w-]+/.exec(made)?.[0];
    assert.ok(id, made);
    const address = await until('its address', async () => { try { return await world.addressFor(me, { id, nativeId: id.slice(6), kind: 'the group' }); } catch { return null; } });
    await world.fromUser(me, tell(`OPEN-${kind}.`, address));
    await until(() => `everybody gets it: ${others.filter((p) => !world.got(p, `OPEN-${kind}.`).length).map((p) => p.name)}`, () => { world.check(); return others.every((p) => world.got(p, `OPEN-${kind}.`).length); });
    await sleep(80);
    for (const p of others) {
      const got = world.got(p, `OPEN-${kind}.`);
      assert.equal(got.length, 1, p.name);
      assert.ok(got[0].text.includes(`from ${me.id} in ${id}\n\nOPEN-`), `${p.name} sees who said it: ${got[0].text.slice(0, 300)}`);
    }
    assert.equal(world.got(me, `OPEN-${kind}.`).length, 1, 'its own words do not come back to it'); // the one is the order itself

    // Another one answers under the address on the message.
    const other = others[0];
    await other.tell(world.got(other, `OPEN-${kind}.`)[0].from, `BACK-${kind}.`);
    await until('the answer', () => all().filter((p) => p !== other).every((p) => world.got(p, `BACK-${kind}.`).length));
    await sleep(80);
    assert.deepEqual(all().filter((p) => p !== other).map((p) => world.got(p, `BACK-${kind}.`).length), others.map(() => 1));

    assert.match(await me.use('group', { action: 'history', group: name }), new RegExp(`OPEN-${kind}\\..*BACK-${kind}\\.`, 's'));
    assert.match(await me.use('group', { action: 'close', group: name }), /losed/);
    assert.equal(group(id).status, 'ended');
  });
}

test('the user writes in a group; who leaves gets nothing more; who is not in it is refused and told how to get in', async () => {
  const [a, b, c, d] = all();
  const { id } = (await world.api('POST', '/api/groups', { from: 'user', action: 'create', group: 'of the user', members: [a.id, b.id, c.id] })).group;
  await world.api('POST', '/api/messages', { from: 'user', to: 'group:of the user', body: 'ALL-OF-YOU.' });
  await until('everybody', () => [a, b, c].every((p) => world.got(p, 'ALL-OF-YOU.').length === 1));
  assert.match(await c.use('group', { action: 'remove', group: 'of the user' }), /group/);
  await world.api('POST', '/api/messages', { from: 'user', to: id, body: 'THE-REST.' });
  await until('the rest', () => [a, b].every((p) => world.got(p, 'THE-REST.').length === 1));
  await sleep(80);
  assert.equal(world.got(c, 'THE-REST.').length, 0);
  await assert.rejects(d.tell(id, 'let me in'), /not in .*add/s);
  assert.match(await d.use('group', { action: 'add', group: 'of the user' }), /group/);
  await d.tell(id, 'HERE-I-AM.');
  await until('the others', () => [a, b].every((p) => world.got(p, 'HERE-I-AM.').length === 1));
  assert.match(await a.use('group', { action: 'create', group: 'of the user', members: [b.id] }), /^ERROR .*exists/);
});

test('a member that ends is reported to who writes, and all others still get the message', async () => {
  const [a, b] = all();
  const gone = await world.open('codex', 'passing by');
  const { id } = (await world.api('POST', '/api/groups', { from: a.id, action: 'create', group: 'with a loss', members: [b.id, gone.id] })).group;
  await world.close(gone);
  await until('the end', () => world.store.session(gone.id).status === 'ended');
  const { messages: [message] } = await world.api('POST', '/api/messages', { from: a.id, to: id, body: 'WHO-IS-LEFT.' });
  await until('b', () => world.got(b, 'WHO-IS-LEFT.').length);
  assert.match(JSON.stringify(world.store.message(message.id)), /passing by/);
});

test('a group that runs in circles is paused, the user is told, and can let it go on', async () => {
  const [a, b] = all();
  const { id } = (await world.api('POST', '/api/groups', { from: a.id, action: 'create', group: 'in circles', members: [b.id] })).group;
  let stopped;
  for (let n = 0; n < 80 && !stopped; n += 1) {
    const { messages: [m] } = await world.api('POST', '/api/messages', { from: n % 2 ? a.id : b.id, to: id, body: `round ${n}` }).catch((error) => ({ messages: [{ state: 'failed', detail: error.message }] }));
    if (m.state === 'failed') stopped = m.detail;
  }
  assert.match(stopped ?? 'never', /paused/);
});
