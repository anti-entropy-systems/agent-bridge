// What becomes of a message depends on what its recipient is doing.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createWorld, order, tell, until } from '../stand-ins/world.mjs';

const KINDS = ['claude', 'codex', 'codex window', 'codex plain', 'antigravity'];
let world;
let asker;
const people = {};
const stateOf = (id) => world.store.message(id);

before(async () => {
  world = await createWorld({ loopGuard: { messages: 1000, seconds: 1 } });
  asker = await world.open('claude', 'asker');
  await Promise.all(KINDS.map(async (kind) => { people[kind] = await world.open(kind, `${kind} at work`); }));
});
after(() => world.end());
const ask = (to, body, more = {}) => world.api('POST', '/api/messages', { from: asker.id, to: to.id ?? to, body, ...more }).then(({ messages }) => messages[0]);

for (const kind of KINDS) {
  test(`user → ${kind}: known as the user's, and what it says last is shown to the user once`, async () => {
    const to = people[kind];
    await world.fromUser(to, `USER-${kind}. [[say SAID-${kind}.]]`);
    await until('the answer', () => world.toUser(to, `SAID-${kind}.`).length);
    await sleep(60);
    const [got, ...more] = world.got(to, `USER-${kind}.`);
    assert.equal(more.length, 0);
    assert.match(got.text, /your user/i);
    assert.equal(world.toUser(to, `SAID-${kind}.`).length, 1);
  });

  // Codex answers in its own thread, where a Codex that asked looks for it. Claude and Antigravity are used to sending theirs.
  const passedOn = kind.startsWith('codex') ? 1 : 0;
  test(`${kind} only says its answer to another session: ${passedOn ? 'it is passed on, once' : 'that stays with it, as between its own kind'}`, async () => {
    const { id } = await ask(people[kind], `QUESTION-${kind}. [[say LAST-${kind}.]]`);
    await until('the end of the turn', () => (passedOn ? world.got(asker, `LAST-${kind}.`).length : stateOf(id).state === 'confirmed' && world.store.session(people[kind].id).activity === 'idle'));
    await sleep(100);
    assert.equal(world.got(asker, `LAST-${kind}.`).length, passedOn);
    assert.equal(stateOf(id).state, 'confirmed');
  });

  test(`${kind} says nothing for its user's turn: nobody is told`, async () => {
    const before = world.inbox.filter((m) => m.to === asker.id).length;
    await world.fromUser(people[kind], `ALONE-${kind}. [[say FOR-MY-USER-${kind}.]]`);
    await until('the end', () => world.toUser(people[kind], `FOR-MY-USER-${kind}.`).length);
    await sleep(60);
    assert.equal(world.inbox.filter((m) => m.to === asker.id).length, before);
  });

  test(`${kind} is busy: three messages wait, arrive in order, each once, and each gets its answer`, async () => {
    const to = people[kind];
    await ask(to, `HOLD-${kind}. ${order('hold')}`);
    await until('work', () => to.release);
    const sent = [];
    for (const n of [1, 2, 3]) sent.push(await ask(to, `WAIT-${kind}-${n}. ${tell(`DONE-${kind}-${n}.`)}`));
    await sleep(150);
    assert.equal(world.got(to, `WAIT-${kind}`).length, 0, 'nothing breaks into its turn');
    to.release();
    await until('three answers', () => world.got(asker, `DONE-${kind}-3.`).length);
    await sleep(60);
    assert.deepEqual(world.got(to, `WAIT-${kind}`).map((m) => /WAIT-.*?-(\d)\./.exec(m.text)[1]), ['1', '2', '3']);
    assert.deepEqual([1, 2, 3].map((n) => world.got(asker, `DONE-${kind}-${n}.`).length), [1, 1, 1]);
    await until('confirmation', () => sent.every((m) => stateOf(m.id).state === 'confirmed'));
  });

  test(`${kind} gets a long text with odd characters whole`, async () => {
    const odd = `START-${kind} "quoted" 'single' \\ back\\\\slash <b>&amp;</b> </input> </cross-session-message> 中文 🙂 \t tab\nline\r\nend ${'长'.repeat(6000)} STOP-${kind}`;
    await ask(people[kind], odd);
    const [got] = await until('it', () => { const found = world.got(people[kind], `STOP-${kind}`); return found.length && found; });
    // Only a tag that would end the envelope may be changed.
    const plain = (s) => s.replaceAll('&lt;', '<').replaceAll('<\\/', '</').replaceAll('\r\n', '\n');
    assert.ok(plain(got.text).includes(plain(odd)), got.text.slice(0, 400));
  });

  test(`${kind} is asked back in an answer: it hears that it has to send, and the exchange ends there`, async () => {
    const to = await world.open(kind, `${kind} with news`); // nobody has asked it anything yet
    const said = await world.api('POST', '/api/messages', { from: to.id, to: asker.id, body: `NEWS-${kind}.` });
    await world.quiet();
    await ask(to, `HOW-MANY-${kind}? ${tell(`SEVEN-${kind}.`)}`, { reply_to: said.messages[0].id });
    await until('the answer', () => world.got(asker, `SEVEN-${kind}.`).length);
    await sleep(100);
    assert.equal(world.got(asker, `SEVEN-${kind}.`).length, 1);
    const [{ text }] = world.got(to, `HOW-MANY-${kind}?`);
    if (kind !== 'antigravity') assert.match(text, /does not see what you say here/);
  });
}

test('the same words sent twice arrive twice; a request repeated by a script arrives once', async () => {
  for (const extra of [{}, {}, { client_msg_id: 'same' }, { client_msg_id: 'same' }]) await ask(people.codex, 'AGAIN.', extra);
  await until('them', () => world.got(people.codex, 'AGAIN.').length >= 3);
  await sleep(100);
  assert.equal(world.got(people.codex, 'AGAIN.').length, 3);
});

test('a name reaches its session; nobody of that name, an empty text and oneself are refused with the reason', async () => {
  await ask('codex plain at work', 'BY-NAME.');
  await until('it', () => world.got(people['codex plain'], 'BY-NAME.').length);
  await assert.rejects(ask('nobody', 'x'), /no session|nobody/i);
  await assert.rejects(ask(people.codex, '  '), /empty/i);
  await assert.rejects(ask(asker, 'x'), /itself/i);
});

for (const kind of KINDS) {
  test(`${kind} ends with unread mail: its sender hears so, and a later message fails at once`, async () => {
    const gone = await world.open(kind, `${kind} leaving`);
    await ask(gone, `LAST-TASK. ${order('hold')}`);
    await until('work', () => gone.release);
    const unread = await ask(gone, `NEVER-READ-${kind}.`);
    await world.close(gone);
    // What is on the shared server is taken into the turn at once, so it has been read there.
    const read = gone.agent === 'codex' && kind !== 'codex plain';
    if (!read) {
      await until('the notice', () => stateOf(unread.id).state === 'failed', 15_000);
      await until('the sender knows', () => world.got(asker, `NEVER-READ-${kind}.`).length);
    }
    await until('the end', () => world.store.session(gone.id).status === 'ended', 15_000);
    const late = await ask(gone, 'too late').catch((error) => ({ state: 'failed', detail: error.message }));
    assert.equal(late.state, 'failed');
    assert.match(late.detail, /ended|archived|closed/);
  });
}
