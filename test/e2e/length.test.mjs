// No agent gets more than 100 words to another one, whichever way it takes, and it hears why. File paths do not count.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createWorld, until } from '../stand-ins/world.mjs';
import { lengthOf } from '../../src/length.mjs';

const KINDS = ['claude', 'codex', 'codex window', 'codex plain', 'antigravity'];
const AGENTS = ['claude', 'codex', 'antigravity'];
const WHY = /Too long: 101 words, at most 100/;
let world;
let reader;
const people = {};

before(async () => {
  world = await createWorld({ loopGuard: { messages: 1000, seconds: 1 } });
  reader = await world.open('codex', 'reader');
  await Promise.all(KINDS.map(async (kind) => { people[kind] = await world.open(kind, `${kind} at work`); }));
});
after(() => world.end());

const long = (tag, words = 101) => `${tag} ${'长'.repeat(words - lengthOf(tag))}`;
const arrived = (tag) => world.inbox.filter((m) => m.text.includes(tag) && !/Too long/.test(m.text)).length;
/** Sent the native way, it is refused at once, or the sender is told right after. */
async function refused(from, to, text, options) {
  const told = world.got(from, 'Too long').length;
  const error = await from.tell(to, text, options).then(() => null, (e) => e.message);
  if (error) return error;
  return (await until('word to the sender', () => world.got(from, 'Too long').slice(told)[0])).text;
}

for (const kind of KINDS) {
  test(`${kind} writes 101 words: nobody gets them, and it hears why; 100 and a long path arrive`, async () => {
    const me = people[kind];
    const tag = `T${KINDS.indexOf(kind)}`;
    const to = await world.addressFor(me, reader);
    const why = await refused(me, to, long(`${tag}LONG`));
    assert.match(why, WHY);
    if (kind === 'claude') assert.doesNotMatch(why, /NOT delivered/, 'before it is sent');
    await me.tell(to, long(`${tag}FULL`, 100));
    await me.tell(to, `${long(`${tag}PATH`, 100)} K:/a/${'deep/'.repeat(40)}file.md:12 \`C:/我的 文档/很长 很长 的名字.md\``);
    await until('both', () => arrived(`${tag}FULL`) && arrived(`${tag}PATH`));
    await sleep(60);
    assert.deepEqual([arrived(`${tag}LONG`), arrived(`${tag}FULL`), arrived(`${tag}PATH`)], [0, 1, 1]);
  });

  test(`${kind} writes 101 words with the tools of the bridge, to one, to all and to a group: all refused`, async () => {
    const me = people[kind];
    const name = `G${KINDS.indexOf(kind)}`;
    const made = await me.use('group', { action: 'create', group: name, members: [reader.id] });
    assert.match(made, /group:/);
    for (const to of [reader.id, '*', `group:${name}`]) {
      const said = kind === 'codex' || kind === 'codex window' ? await me.use('send_message_to_thread', { threadId: to, prompt: long(`${name}TOOL`) }) : await me.use('send_message', { to, message: long(`${name}TOOL`) });
      assert.match(said, WHY, to);
      assert.match(said, /^ERROR /);
      assert.doesNotMatch(said, /tell your user/);
    }
    const address = await world.addressFor(me, { id: `group:${name}`, nativeId: name, kind: 'the group' });
    assert.match(await refused(me, address, long(`${name}CHAT`)), WHY);
    await sleep(60);
    assert.equal(arrived(`${name}TOOL`) + arrived(`${name}CHAT`), 0);
  });

  test(`${kind} dispatches with 101 words: nothing is started; 100 are fine`, async () => {
    const me = people[kind];
    const count = () => [world.store.launches({ states: ['starting', 'started', 'failed'], limit: 1000 }).length, world.people.size, world.store.live().length];
    const before = count();
    for (const agent of AGENTS) {
      assert.match(await me.use('dispatch', { agent, prompt: long('TASK'), cwd: world.app.root, visible: false }), WHY);
      await assert.rejects(world.api('POST', '/api/dispatch', { from: me.id, agent, prompt: long('TASK'), cwd: world.app.root, visible: false }), WHY);
    }
    await sleep(60);
    assert.deepEqual(count(), before);
    const tag = `D${KINDS.indexOf(kind)}`;
    for (const agent of AGENTS) assert.match(await me.use('dispatch', { agent, prompt: `${long(`${tag}${agent}`, 100)} K:/plans/a/b.md`, cwd: world.app.root, visible: false }), /^Started/);
    await until('the tasks', () => AGENTS.every((agent) => arrived(`${tag}${agent}`)));
  });

  test(`${kind} says more than 100 words at the end: who started it gets the beginning and a file with all of it`, async () => {
    const tag = `E${KINDS.indexOf(kind)}`;
    const words = `${long(tag, 400)} STOP.`;
    const me = await world.open(kind, `${kind} of many words`); // one that has asked the reader nothing
    world.store.link(reader.id, me.id, 'dispatched', 1);
    await world.api('POST', '/api/messages', { from: reader.id, to: me.id, body: `GO-${tag} [[call hold {}]]` });
    await until('it works', () => me.release);
    me.says = words;
    me.release();
    const [{ text }] = await until('the beginning', () => { const found = world.got(reader, `${tag} `); return found.length && found; });
    const file = /…\n\n`([^`\n]+)`/.exec(text)?.[1];
    assert.ok(file, text);
    assert.equal(readFileSync(file, 'utf8'), words);
    const { body } = world.store.recentMessages(500, 0).find((m) => m.to === reader.id && m.body.startsWith(`${tag} `));
    assert.equal(lengthOf(body), 100);
  });

  test(`the user writes to ${kind} as much as they like, and reads all it says`, async () => {
    const tag = `U${KINDS.indexOf(kind)}`;
    const answer = long(`${tag}BACK`, 300);
    await world.fromUser(people[kind], `${long(`${tag}ASK`, 300)} [[say ${answer}]]`);
    await until('the answer', () => world.toUser(people[kind], `${tag}BACK`).length);
    assert.equal(world.toUser(people[kind], `${tag}BACK`)[0].body, answer);
    assert.equal(arrived(`${tag}ASK`), 1);
  });
}

for (const agent of AGENTS) {
  test(`the user dispatches ${agent} with a task of any length`, async () => {
    await world.api('POST', '/api/dispatch', { from: 'user', agent, prompt: long(`FREE${agent}`, 500), cwd: world.app.root, visible: false });
    await until('the task', () => arrived(`FREE${agent}`));
  });
}

test('a Claude whose hook did not run is told by the stand-in it wrote to, and is held back from other Claudes, too', async () => {
  const me = people.claude;
  const to = await world.addressFor(me, reader);
  assert.match(await refused(me, to, long('UNHOOKED'), { hooked: false }), /NOT delivered to [^\n]+: Too long: 101 words/);
  const other = await world.open('claude', 'another claude');
  assert.match(await refused(me, `uds:${other.claude.pipe}`, long('KIN')), WHY);
  await me.tell(`uds:${other.claude.pipe}`, long('KINFULL', 100));
  await until('it', () => arrived('KINFULL'));
  assert.equal(arrived('UNHOOKED') + arrived('KIN '), 0);
});
