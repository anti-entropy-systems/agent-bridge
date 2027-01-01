// Every kind of session writes to every other, and the user to all of them.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createWorld, tell, until } from '../stand-ins/world.mjs';

const KINDS = ['claude', 'codex', 'codex window', 'codex plain', 'antigravity', 'antigravity elsewhere'];
let world;
const one = {};
const two = {}; // a second of each kind, so that each also writes to its own

before(async () => {
  world = await createWorld({ loopGuard: { messages: 1000, seconds: 1 } });
  const open = (kind, name) => (kind === 'antigravity elsewhere' ? world.open('antigravity', name, { project: 'p2' }) : world.open(kind, name));
  await Promise.all(KINDS.flatMap((kind) => [open(kind, `${kind} one`).then((p) => { one[kind] = p; }), open(kind, `${kind} two`).then((p) => { two[kind] = p; })]));
});
after(() => world.end());

/** Each agent shows a message from another session in a form of its own, which is never that of its user. */
const FORMS = {
  claude: ({ form }) => /^<cross-session-message from="uds:[^"]+" from-name="[^"]+">\n/.test(form),
  codex: ({ form }) => /^<codex_delegation>\n {2}<source_thread_id>[^<]+<\/source_thread_id>\n {2}<input>/.test(form),
  antigravity: ({ form }) => form.sender !== 'user' && world.app.conversations.has(form.sender),
};
let count = 0;

for (const a of KINDS) {
  for (const b of KINDS) {
    test(`${a} → ${b}: arrives once as a message of another session, and the answer comes back once`, async () => {
      const [from, to] = [one[a], two[b]];
      const n = count += 1;
      const address = await world.addressFor(from, to);
      await world.fromUser(from, tell(`ASK-${n}. ${tell(`ANSWER-${n}.`)}`, address));
      await until(() => `the answer\n${world.logs.slice(-3).join('\n')}`, () => { world.check(); return world.got(from, `ANSWER-${n}.`).some((m) => !m.text.includes('ASK-')); });
      await sleep(60);
      const arrived = world.got(to, `ASK-${n}.`);
      assert.equal(arrived.length, 1);
      assert.ok(FORMS[to.agent](arrived[0]), JSON.stringify(arrived[0].form));
      const answers = world.got(from, `ANSWER-${n}.`).filter((m) => !m.text.includes('ASK-'));
      assert.equal(answers.length, 1);
      assert.ok(FORMS[from.agent](answers[0]), JSON.stringify(answers[0].form));
    });
  }
}
