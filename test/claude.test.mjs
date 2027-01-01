// The Claude side here is a stand-in that speaks the real wire format over real sockets, in a throwaway config folder.
// AGENT_BRIDGE_LIVE=1 adds a check against the installed Claude Code; it uses no tokens.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { BridgeError, Core, NeedsUser } from '../src/core.mjs';
import { Store } from '../src/store.mjs';
import { modeFrom } from '../src/launch-options.mjs';

const live = process.env.AGENT_BRIDGE_LIVE === '1';
const dir = live ? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude') : mkdtempSync(join(tmpdir(), 'bridge-claude-'));
const home = mkdtempSync(join(tmpdir(), 'bridge-home-'));
const SESSIONS = join(dir, 'sessions');
// Without this the bridge would also serve the real ~/.claude.
process.env.AGENT_BRIDGE_CLAUDE_DIRS = dir;
if (!live) mkdirSync(SESSIONS, { recursive: true });
const { default: create } = await import('../src/adapters/claude.mjs');

const cleanups = [];
after(async () => {
  for (const f of cleanups.reverse()) await f();
  if (!live) rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  if (sockets) rmSync(sockets, { recursive: true, force: true });
});

const until = async (what, probe, timeout = 5000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(20)) { const hit = await probe(); if (hit) return hit; }
  throw new Error(`timed out waiting for ${what}`);
};
const WINDOWS = process.platform === 'win32';
const keyOf = (pid, pipe, sessions = SESSIONS) => join(sessions, `${pid}.${createHash('sha256').update(WINDOWS ? pipe.toLowerCase() : pipe).digest('hex')}.key`);
// Short, because the path of a Unix socket has to be.
const sockets = WINDOWS ? null : mkdtempSync('/tmp/bridge-');
const newSocket = () => (WINDOWS ? `\\\\.\\pipe\\LOCAL\\cc-msg-${randomBytes(16).toString('hex')}` : join(sockets, `${randomBytes(4).toString('hex')}.sock`));
const entries = (sessions = SESSIONS) => readdirSync(sessions).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(sessions, f), 'utf8')));
const avatars = () => entries().filter((e) => e.entrypoint === 'agent-bridge');

const send = (pipe, token, ...frames) => new Promise((resolve, reject) => {
  const socket = connect(pipe, () => socket.end([{ type: 'auth', token }, ...frames].map((f) => `${JSON.stringify(f)}\n`).join('')));
  socket.once('error', reject).once('close', resolve).resume();
});

let nextPid = 5_000_001;
async function fakeClaude({ name = 'worker', status = 'idle', cwd = 'C:\\work', sessions = SESSIONS } = {}) {
  const pid = nextPid++;
  const pipe = newSocket();
  const token = randomBytes(16).toString('hex');
  const frames = [];
  const server = createServer((socket) => {
    let text = '';
    socket.on('error', () => {}).on('data', (d) => { text += d; }).on('end', () => {
      const [auth, ...rest] = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      if (auth?.token === token) frames.push(...rest);
      socket.end();
    });
  });
  server.listen(pipe);
  await once(server, 'listening');
  const self = {
    pid, pipe, token, frames, sessionId: randomUUID(), transcript: join(dir, `${pid}.jsonl`),
    write(extra = {}) {
      writeFileSync(join(sessions, `${pid}.json`), JSON.stringify({
        pid, sessionId: self.sessionId, cwd, name, status, version: '2.1.358', peerProtocol: 1, kind: 'interactive', entrypoint: 'cli', messagingSocketPath: pipe, ...extra,
      }));
    },
    hook: (adapter, event, payload = {}, env = {}) => adapter.onHook({
      event, payload: { session_id: self.sessionId, transcript_path: self.transcript, cwd, ...payload },
      env: { CLAUDE_PID: String(pid), CLAUDE_CODE_MESSAGING_SOCKET: pipe, ...env },
    }),
    reply: (avatar, body, id = randomUUID()) => send(avatar.messagingSocketPath, JSON.parse(readFileSync(keyOf(avatar.pid, avatar.messagingSocketPath), 'utf8')).peerToken,
      { msgV: 1, msg_id: id, type: 'user', from: `uds:${pipe}`, message: { role: 'user', content: `<cross-session-message from="uds:${pipe}" from-name="${name}" from-mode="bypass">\n${body}\n</cross-session-message>` } }),
    close: async () => { server.close(); rmSync(join(sessions, `${pid}.json`), { force: true }); rmSync(keyOf(pid, pipe, sessions), { force: true }); },
  };
  writeFileSync(keyOf(pid, pipe, sessions), JSON.stringify({ peerToken: token, procStartFt: '1', pidDomain: 'win32:test' }));
  self.write();
  cleanups.push(self.close);
  return self;
}

async function bridge({ store = new Store(':memory:'), config = {} } = {}) {
  const core = new Core({ store, syncDelay: 0 });
  const logs = [];
  const adapter = create({ core, config: { home, ...config, claude: { tick: 50, ...config.claude } }, kv: store.kv('claude'), log: (...line) => logs.push(line) });
  const codex = {
    agent: 'codex', got: [], result: { state: 'sent' }, async check() { return { alive: null }; },
    async deliver(session, message, sender) { codex.got.push({ from: sender.id, body: message.body }); if (codex.result instanceof Error) throw codex.result; return codex.result; },
  };
  core.register(adapter);
  core.register(codex);
  await core.start();
  const stop = () => core.stop();
  cleanups.push(stop);
  const addCodex = async (nativeId = randomUUID(), extra = {}) => {
    const session = core.upsertSession({ agent: 'codex', nativeId, name: 'zz-probe', cwd: 'K:\\x', activity: 'idle', ...extra });
    return { session, avatar: await until('the avatar', () => avatars().find((a) => a.sessionId === nativeId)) };
  };
  return { core, store, adapter, codex, stop, addCodex, logs };
}

test('SendMessage to a name or id only the bridge knows is told the address', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { adapter, addCodex, stop } = await bridge();
  const { session, avatar } = await addCodex();
  await claude.hook(adapter, 'SessionStart');
  const sent = (to, success) => claude.hook(adapter, 'PostToolUse', { tool_name: 'SendMessage', tool_input: { to, message: 'x' }, tool_response: [{ type: 'text', text: JSON.stringify({ success, message: '' }) }] });
  for (const to of [session.id, 'zz-probe']) {
    assert.ok((await sent(to, false)).hookSpecificOutput.additionalContext.includes(`uds:${avatar.messagingSocketPath}`), to);
  }
  assert.equal(await sent('zz-probe', true), undefined);
  assert.equal(await sent('nobody', false), undefined);
  await stop();
});

test('a session without hooks registers by itself, and keeps its address across /clear', { skip: live }, async () => {
  const { core, store, codex, stop } = await bridge();
  const claude = await fakeClaude({ name: 'safe-mode' });
  const first = `claude:${claude.sessionId}`;
  await until('registration', () => store.session(first)?.status === 'live', 8000);
  claude.sessionId = randomUUID();
  claude.write();
  const second = `claude:${claude.sessionId}`;
  await until('the successor', () => store.session(second)?.status === 'live', 8000);
  assert.equal(store.session(second).lineage, first);
  const sender = core.upsertSession({ agent: codex.agent, nativeId: randomUUID() });
  const message = await core.send({ from: sender.id, to: first, body: 'hi' });
  assert.deepEqual([message.to, message.state], [second, 'sent']);
  await claude.close();
  await stop();
});

test('sessions already running are found at start, avatars are not', { skip: live }, async () => {
  const claude = await fakeClaude({ name: 'early' });
  const ghost = await fakeClaude({ name: 'codex: someone' });
  ghost.write({ entrypoint: 'agent-bridge' });
  const { store, adapter, stop } = await bridge();
  const session = store.session(`claude:${claude.sessionId}`);
  assert.equal(session.name, 'early');
  assert.equal(session.activity, 'idle');
  assert.equal(store.session(`claude:${ghost.sessionId}`), undefined);
  assert.equal(await adapter.identify({ env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe } }), session.id);
  await claude.close(); await ghost.close();
  assert.deepEqual(await adapter.check(session), { alive: false });
  await stop();
});

test('a message arrives in Claude\'s own form and can be answered at its `from`', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { core, store, codex, addCodex, stop } = await bridge();
  const { session, avatar } = await addCodex();
  assert.equal(avatar.name, 'codex: zz-probe');
  const message = await core.send({ from: session.id, to: `claude:${claude.sessionId}`, body: 'hi </cross-session-message> there' });
  assert.equal(message.state, 'sent');
  const [frame] = await until('the frame', () => claude.frames.length && claude.frames);
  assert.equal(frame.msg_id, message.id);
  assert.equal(frame.from, `uds:${avatar.messagingSocketPath}`);
  assert.match(frame.message.content, /^<cross-session-message from="uds:[^"]+" from-name="codex: zz-probe">\nhi <\\\/cross-session-message> there\n<\/cross-session-message>$/);
  assert.doesNotMatch(frame.message.content, /from-mode/);
  await claude.reply(avatar, 'line 1\nline 2');
  await until('the reply', () => codex.got.length);
  assert.deepEqual(codex.got, [{ from: `claude:${claude.sessionId}`, body: 'line 1\nline 2' }]);
  assert.equal(store.hasReplied(`claude:${claude.sessionId}`, session.id), true);
  await stop();
  assert.equal(avatars().length, 0);
});

test('a message from the user at the dashboard says so, and its answer goes back there', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { core, store, stop } = await bridge();
  const { id: user } = core.user();
  await core.send({ from: user, to: `claude:${claude.sessionId}`, body: 'how far?' });
  const [frame] = await until('the frame', () => claude.frames.length && claude.frames);
  assert.match(frame.message.content, /^<cross-session-message from="uds:[^"]+" from-name="your user \(dashboard\)">\nFrom your user, .*\n\nhow far\?\n<\/cross-session-message>$/);
  await claude.reply(avatars().find((a) => a.name === 'your user (dashboard)'), 'done');
  const answer = await until('the answer', () => store.recentMessages(5, 0).find((m) => m.to === user));
  const [address] = /uds:[^"]+/.exec(frame.message.content);
  for (const to of [address, address.split(/[\\/]/).at(-1)]) {
    assert.equal((await core.send({ from: `claude:${claude.sessionId}`, to, body: 'by the tool of the bridge' })).to, user);
  }
  assert.deepEqual([answer.body, answer.state], ['done', 'confirmed']);
  await stop();
});

test('who is asked something in an answer is told that the other does not see what it says', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { core, addCodex, stop } = await bridge();
  const { session } = await addCodex();
  const id = `claude:${claude.sessionId}`;
  const told = await core.send({ from: id, to: session.id, body: 'the build is over' });
  await core.send({ from: session.id, to: id, body: 'thanks', replyTo: told.id });
  const again = await core.send({ from: id, to: session.id, body: 'and the tests too' });
  await core.send({ from: session.id, to: id, body: 'how many?', replyTo: again.id });
  await core.send({ from: session.id, to: id, body: 'is it raining?' });
  const texts = await until('the frames', () => claude.frames.length >= 3 && claude.frames.map((f) => f.message.content));
  assert.deepEqual(['thanks', 'how many?', 'is it raining?'].map((t) => /SendMessage/.test(texts.find((x) => x.includes(t)))), [false, true, false]);
  await stop();
});

test('a message is confirmed by the transcript, not by its arrival in the queue', { skip: live }, async () => {
  const claude = await fakeClaude({ status: 'busy' });
  const { core, store, adapter, addCodex, stop } = await bridge();
  await claude.hook(adapter, 'SessionStart', { source: 'startup' });
  const { session } = await addCodex();
  for (const record of [(origin) => ({ type: 'user', origin }), (origin) => ({ type: 'attachment', attachment: { type: 'queued_command', origin } })]) {
    const { id } = await core.send({ from: session.id, to: `claude:${claude.sessionId}`, body: 'x' });
    appendFileSync(claude.transcript, `${JSON.stringify({ type: 'queue-operation', content: `… ${id} …` })}\n`);
    await sleep(1300);
    assert.equal(store.message(id).state, 'sent');
    appendFileSync(claude.transcript, `${JSON.stringify(record({ kind: 'peer', msg_id: id }))}\n`);
    await until('confirmation', () => store.message(id).state === 'confirmed');
  }
  await stop();
});

test('who waits for a session that is interrupted hears of it, unlike after a turn that ended', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { core, store, adapter, addCodex, stop } = await bridge();
  await claude.hook(adapter, 'SessionStart', { source: 'startup' });
  const { session } = await addCodex();
  const id = `claude:${claude.sessionId}`;
  const work = async (body) => {
    claude.write({ status: 'busy' });
    await core.reap();
    const message = await core.send({ from: session.id, to: id, body });
    appendFileSync(claude.transcript, `${JSON.stringify({ type: 'user', origin: { kind: 'peer', msg_id: message.id } })}\n`);
    await until('reading', () => store.message(message.id).state === 'confirmed');
    return message;
  };
  await work('for your information');
  await claude.hook(adapter, 'Stop', { last_assistant_message: 'done' });
  claude.write({ status: 'idle' });
  await core.reap();
  await sleep(4500);
  assert.equal(store.lastTo(session.id), undefined);
  await work('how far?');
  claude.write({ status: 'idle' });
  await core.reap();
  await until('the word', () => store.lastTo(session.id), 9000);
  assert.match(store.lastTo(session.id).body, /interrupted before it answered/);
  // That the turn before ended just now says nothing about this one.
  await claude.hook(adapter, 'Stop', { last_assistant_message: 'done' });
  const { id: again } = await work('and now?');
  claude.write({ status: 'idle' });
  await core.reap();
  await until('the word on the second', () => store.lastTo(session.id).replyTo === again, 9000);
  await stop();
});

test('a message handed over right before a restart is still confirmed', { skip: live }, async () => {
  const claude = await fakeClaude({ status: 'busy' });
  const store = new Store(':memory:');
  const first = await bridge({ store });
  await claude.hook(first.adapter, 'SessionStart', { source: 'startup' });
  const { session } = await first.addCodex();
  const { id } = await first.core.send({ from: session.id, to: `claude:${claude.sessionId}`, body: 'x' });
  await first.stop();
  appendFileSync(claude.transcript, `${JSON.stringify({ type: 'user', origin: { kind: 'peer', msg_id: id } })}\n`);
  const second = await bridge({ store });
  await until('confirmation', () => store.message(id).state === 'confirmed');
  assert.deepEqual(store.kv('claude').entries('unread:'), []);
  await second.stop();
});

test('an id SendMessage does not know is answered with the address it takes', { skip: live }, async () => {
  const claude = await fakeClaude({});
  const { core, adapter, addCodex, stop } = await bridge();
  await claude.hook(adapter, 'SessionStart', { source: 'startup' });
  const { session, avatar } = await addCodex();
  const failed = (to) => claude.hook(adapter, 'PostToolUse', { tool_name: 'SendMessage', tool_input: { to, message: 'x' }, tool_response: [{ type: 'text', text: JSON.stringify({ success: false, message: `No agent named '${to}' is reachable.` }) }] });
  for (const ref of [session.id, 'zz-probe']) assert.ok((await failed(ref)).hookSpecificOutput.additionalContext.endsWith(`to = uds:${avatar.messagingSocketPath}`));
  assert.equal(await failed('nobody'), undefined);
  core.endSession(session.id, 'closed');
  assert.equal(await failed(session.id), undefined);
  await stop();
});

test('held and refused messages change state and are told to the right side', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { core, store, codex, addCodex, stop } = await bridge();
  const { session, avatar } = await addCodex();
  const { peerToken } = JSON.parse(readFileSync(keyOf(avatar.pid, avatar.messagingSocketPath), 'utf8'));
  const { id } = await core.send({ from: session.id, to: `claude:${claude.sessionId}`, body: 'x' });
  const status = (s) => send(avatar.messagingSocketPath, peerToken, { type: 'control', action: 'peer_message_status', status: s, reason: `is ${s}`, orig_msg_id: id, from: `uds:${claude.pipe}`, msgV: 1 });
  await status('held');
  await until('held', () => store.message(id).state === 'held');
  await status('expired');
  await until('failed', () => store.message(id).state === 'failed');
  assert.match(store.message(id).detail, /^is expired\. .*tell your user/);

  claude.frames.length = 0;
  codex.result = new Error('codex is broken');
  await claude.reply(avatar, 'to nobody', 'native-1');
  const notice = await until('the notice', () => claude.frames[0]);
  // Not as "expired": Claude would make of that that nobody approved it.
  assert.equal(notice.type, 'user');
  assert.match(notice.message.content, /NOT delivered: codex is broken\. You cannot fix this yourself: tell your user what happened and what is needed from them\.\nIt began: to nobody/);

  const again = await core.send({ from: session.id, to: `claude:${claude.sessionId}`, body: 'y' }).catch((error) => error);
  await send(avatar.messagingSocketPath, peerToken, { type: 'control', action: 'peer_message_status', status: 'dropped', reason: 'duplicate.', orig_msg_id: again.id, from: `uds:${claude.pipe}`, msgV: 1 });
  await until('failed', () => store.message(again.id).state === 'failed');
  assert.match(store.message(again.id).detail, /^Claude Code did not take it in: duplicate\. .*in other words$/);
  await stop();
});

test('an avatar refuses anyone without its key', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { codex, addCodex, stop } = await bridge();
  const { avatar } = await addCodex();
  await send(avatar.messagingSocketPath, 'x'.repeat(32), { msgV: 1, msg_id: '1', type: 'user', from: `uds:${claude.pipe}`, message: { role: 'user', content: 'no' } }).catch(() => {});
  await sleep(100);
  assert.deepEqual(codex.got, []);
  await stop();
});

test('/clear keeps the window: same lineage, and mail reaches the new session', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { core, store, adapter, addCodex, stop } = await bridge();
  const { session } = await addCodex();
  await claude.hook(adapter, 'SessionStart', { source: 'startup' });
  const old = `claude:${claude.sessionId}`;
  await claude.hook(adapter, 'SessionEnd', { reason: 'clear' });
  assert.equal(store.session(old).status, 'live');
  claude.sessionId = randomUUID();
  claude.write();
  await claude.hook(adapter, 'SessionStart', { source: 'clear' });
  const now = store.session(`claude:${claude.sessionId}`);
  assert.equal(store.session(old).status, 'ended');
  assert.equal(now.lineage, store.session(old).lineage);
  assert.equal((await core.send({ from: session.id, to: old, body: 'still there?' })).to, now.id);
  await until('the frame', () => claude.frames.length);
  // Switching to another conversation with /resume is not a continuation.
  claude.sessionId = randomUUID();
  claude.write();
  await claude.hook(adapter, 'SessionStart', { source: 'resume' });
  assert.equal(store.session(now.id).status, 'ended');
  assert.notEqual(store.session(`claude:${claude.sessionId}`).lineage, now.lineage);
  await stop();
});

test('subagents are recorded, Claude\'s own helpers are not', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { store, adapter, stop } = await bridge();
  await claude.hook(adapter, 'SubagentStop', { agent_id: 'helper', agent_type: '' });
  await claude.hook(adapter, 'SubagentStart', { agent_id: 'a1', agent_type: 'Explore' });
  assert.equal(store.parentOf('claude:a1', 'subagent'), `claude:${claude.sessionId}`);
  await claude.hook(adapter, 'SubagentStop', { agent_id: 'a1', agent_type: 'Explore' });
  assert.equal(store.session('claude:a1').status, 'ended');
  assert.equal(store.session('claude:helper'), undefined);
  await stop();
});

test('a dispatched session reports its last words only once it is really done', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { core, adapter, codex, addCodex, stop } = await bridge();
  const { session } = await addCodex();
  core.store.link(session.id, `claude:${claude.sessionId}`, 'dispatched', 1);
  await claude.hook(adapter, 'Stop', { last_assistant_message: 'waiting', background_tasks: [{ type: 'subagent' }] });
  await sleep(50);
  assert.deepEqual(codex.got, []);
  await claude.hook(adapter, 'Stop', { last_assistant_message: 'done', background_tasks: [{ type: 'shell', command: 'npm run dev' }] });
  await until('the report', () => codex.got.length);
  assert.equal(codex.got[0].body, 'done\n(still running in the background: npm run dev)');
  await stop();
});

test('last words are no answer to a message still in the queue', { skip: live }, async () => {
  const claude = await fakeClaude({ status: 'busy' });
  const { core, adapter, codex, addCodex, stop } = await bridge();
  await claude.hook(adapter, 'SessionStart', { source: 'startup' });
  const { session } = await addCodex();
  const id = `claude:${claude.sessionId}`;
  core.store.link(session.id, id, 'dispatched', 1);
  const read = (message) => appendFileSync(claude.transcript, `${JSON.stringify({ type: 'user', origin: { kind: 'peer', msg_id: message.id } })}\n`);
  const first = await core.send({ from: session.id, to: id, body: 'one' });
  read(first);
  const second = await core.send({ from: session.id, to: id, body: 'two' });
  await claude.hook(adapter, 'Stop', { last_assistant_message: 'to one' });
  await until('the first answer', () => codex.got.length);
  assert.equal(core.store.answerTo(second.id), undefined);
  read(second);
  await claude.hook(adapter, 'Stop', { last_assistant_message: 'to two' });
  await until('the second answer', () => codex.got.length === 2);
  assert.deepEqual([first, second].map((m) => core.store.answerTo(m.id).body), ['to one', 'to two']);
  await stop();
});

test('idle notices work in both directions', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { core, store, adapter, addCodex, stop } = await bridge();
  const { session, avatar } = await addCodex(undefined, { activity: 'busy' });
  const { peerToken } = JSON.parse(readFileSync(keyOf(avatar.pid, avatar.messagingSocketPath), 'utf8'));
  await send(avatar.messagingSocketPath, peerToken, { type: 'control', action: 'notify_when_idle', from: `uds:${claude.pipe}`, msg_id: 'sub-1', msgV: 1 });
  await sleep(1300);
  assert.deepEqual(claude.frames, []);
  core.setActivity(session.id, 'idle');
  const notice = await until('the notice', () => claude.frames[0]);
  assert.deepEqual([notice.action, notice.orig_msg_id, notice.state], ['peer_idle_notice', 'sub-1', 'idle']);

  claude.frames.length = 0;
  const waiting = adapter.watchIdle(store.session(`claude:${claude.sessionId}`), session);
  const ask = await until('the subscription', () => claude.frames[0]);
  assert.equal(ask.action, 'notify_when_idle');
  await send(avatar.messagingSocketPath, peerToken, { type: 'control', action: 'peer_idle_notice', orig_msg_id: ask.msg_id, state: 'idle', from: `uds:${claude.pipe}`, msgV: 1 });
  assert.equal(await waiting, 'idle');
  await stop();
});

test('an avatar keeps its address across a restart, and leftovers of a crash are removed', { skip: live }, async () => {
  const store = new Store(':memory:');
  const first = await bridge({ store });
  const { session, avatar } = await first.addCodex();
  await first.stop();
  assert.equal(existsSync(join(SESSIONS, `${avatar.pid}.json`)), false);
  writeFileSync(join(SESSIONS, `${avatar.pid}.json`), JSON.stringify(avatar));
  const second = await bridge({ store });
  const again = await until('the avatar', () => avatars().find((a) => a.pid !== avatar.pid));
  assert.equal(again.messagingSocketPath, avatar.messagingSocketPath);
  assert.equal(again.sessionId, session.nativeId);
  assert.equal(avatars().length, 1);
  await second.stop();
});

test('health names what no longer looks as expected, and the exported token still delivers', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { core, adapter, addCodex, stop } = await bridge();
  assert.deepEqual(await adapter.health(), { ok: true });
  const { session } = await addCodex();
  rmSync(keyOf(claude.pid, claude.pipe));
  assert.match((await adapter.health()).degraded, /cannot be messaged/);
  assert.equal((await core.send({ from: session.id, to: `claude:${claude.sessionId}`, body: 'x' })).state, 'failed');
  await claude.hook(adapter, 'UserPromptSubmit', {}, { CLAUDE_CODE_MESSAGING_TOKEN: claude.token });
  assert.equal((await core.send({ from: session.id, to: `claude:${claude.sessionId}`, body: 'x' })).state, 'sent');
  await until('the frame', () => claude.frames.length);
  claude.write({ peerProtocol: 2 });
  assert.match((await adapter.health()).degraded, /peer protocol 2/);
  await stop();
});

test('a message nobody read before the session ended fails, one read after /clear does not', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { core, store, adapter, addCodex, stop } = await bridge();
  const { session, avatar } = await addCodex();
  await claude.hook(adapter, 'SessionStart', { source: 'startup' });
  writeFileSync(claude.transcript, '');
  const send = () => core.send({ from: session.id, to: `claude:${claude.sessionId}`, body: 'x' });

  const moved = await send();
  claude.sessionId = randomUUID();
  claude.transcript = join(dir, `${claude.pid}-2.jsonl`);
  writeFileSync(claude.transcript, `${JSON.stringify({ type: 'user', origin: { msg_id: moved.id } })}\n`);
  claude.write();
  await claude.hook(adapter, 'SessionStart', { source: 'clear' });
  await until('confirmation from the new transcript', () => store.message(moved.id).state === 'confirmed');

  const lost = await send();
  assert.equal(lost.state, 'sent');
  const ended = core.store.session(`claude:${claude.sessionId}`);
  await claude.hook(adapter, 'SessionEnd', { reason: 'prompt_input_exit' });
  await until('failure', () => store.message(lost.id).state === 'failed');
  assert.match(store.message(lost.id).detail, /did not read it/);
  await assert.rejects(adapter.deliver({ ...ended, status: 'ended' }, { id: 'x', body: 'x' }, session), /has ended/);
  assert.ok(avatar);
  await stop();
});

test('the permission mode of a session follows its hooks', { skip: live }, async () => {
  const claude = await fakeClaude();
  const { store, adapter, stop } = await bridge();
  const mode = () => store.session(`claude:${claude.sessionId}`).meta.permissionMode;
  await claude.hook(adapter, 'UserPromptSubmit', { permission_mode: 'plan' });
  assert.equal(mode(), 'plan');
  await claude.hook(adapter, 'SessionStart', { source: 'compact' });
  assert.equal(mode(), 'plan');
  await claude.hook(adapter, 'PreToolUse', { permission_mode: 'acceptEdits' });
  assert.equal(mode(), 'acceptEdits');
  await stop();
});

test('sessions of several accounts see each other, and avatars show in every account', { skip: live }, async () => {
  const other = join(dir, 'second-account');
  const theirs = join(other, 'sessions');
  mkdirSync(theirs, { recursive: true });
  process.env.AGENT_BRIDGE_CLAUDE_DIRS = [dir, other].join(delimiter);
  try {
    const { core, store, stop, addCodex } = await bridge();
    const [mine, yours] = [await fakeClaude({ name: 'mine' }), await fakeClaude({ name: 'yours', sessions: theirs })];
    await until('both registered', () => [mine, yours].every((c) => store.session(`claude:${c.sessionId}`)?.status === 'live'), 8000);
    const shown = (sessions, claude) => entries(sessions).find((e) => e.pid === claude.pid);
    await until('the exchange', () => shown(SESSIONS, yours) && shown(theirs, mine));
    assert.deepEqual([shown(theirs, mine).name, shown(theirs, mine).entrypoint, shown(theirs, mine).messagingSocketPath], ['mine', 'agent-bridge', mine.pipe]);
    assert.equal(JSON.parse(readFileSync(keyOf(mine.pid, mine.pipe, theirs), 'utf8')).peerToken, mine.token);
    assert.equal(shown(SESSIONS, mine).entrypoint, 'cli', 'its own entry stays as Claude wrote it');
    assert.equal(store.session(`claude:${yours.sessionId}`).meta.folder, other);
    mine.write({ name: 'renamed' });
    await until('the new name', () => shown(theirs, mine)?.name === 'renamed');

    const { session, avatar } = await addCodex();
    assert.ok(entries(theirs).some((e) => e.pid === avatar.pid));
    await core.send({ from: session.id, to: `claude:${yours.sessionId}`, body: 'across' });
    await until('delivery', () => yours.frames.some((f) => f.message?.content.includes('across')));

    await mine.close();
    await until('its removal', () => !shown(theirs, mine) && !existsSync(keyOf(mine.pid, mine.pipe, theirs)));
    await stop();
    assert.deepEqual([entries(theirs).map((e) => e.name), entries().filter((e) => e.pid === yours.pid)], [['yours'], []]);
    await yours.close();
  } finally { process.env.AGENT_BRIDGE_CLAUDE_DIRS = dir; }
});

test('what a crashed bridge showed to other accounts is taken back at the next start', { skip: live }, async () => {
  const claude = await fakeClaude({ name: 'elsewhere' });
  claude.write({ entrypoint: 'agent-bridge' });
  const store = new Store(':memory:');
  store.kv('claude').set('mirrors', [{ folder: dir, pid: claude.pid, pipe: claude.pipe }]);
  const { stop } = await bridge({ store });
  assert.deepEqual([entries().some((e) => e.pid === claude.pid), existsSync(keyOf(claude.pid, claude.pipe))], [false, false]);
  await claude.close(); await stop();
});

test('a session is named after AGENT_BRIDGE_PEER, and its account folder is found through its hooks', { skip: live }, async () => {
  const { core, adapter, store, stop } = await bridge();
  const given = [];
  const upsert = core.upsertSession.bind(core);
  core.upsertSession = (session) => { given.push(session); return upsert(session); };
  const late = join(dir, 'late-account');
  mkdirSync(join(late, 'sessions'), { recursive: true });
  const claude = await fakeClaude({ sessions: join(late, 'sessions') });
  await claude.hook(adapter, 'SessionStart', { source: 'startup' }, { AGENT_BRIDGE_PEER: 'reviewer', CLAUDE_CONFIG_DIR: late });
  assert.equal(given.at(-1).alias, 'reviewer');
  const session = store.session(`claude:${claude.sessionId}`);
  assert.deepEqual([session.meta.folder, (await adapter.check(session)).activity], [late, 'idle']);
  await claude.close(); await stop();
});

test('a session for which no mode was asked follows the user, but is no way around a limit', () => {
  const from = (agent, permissionMode) => ({ agent, meta: { permissionMode } });
  for (const [parent, agent, mode, usual] of [
    [from('human'), 'claude', undefined], [from('antigravity'), 'claude', undefined], [from('claude', 'plan'), 'claude', 'plan'],
    [from('codex', 'read-only'), 'claude', 'default'], [from('codex', 'danger-full-access'), 'claude', undefined],
    [from('codex', 'workspace-write'), 'codex', 'workspace-write'], [from('claude', 'plan'), 'codex', 'read-only'], [from('claude', 'bypassPermissions'), 'codex', undefined],
    [from('claude', 'default'), 'codex', 'read-only'], [from('claude', 'acceptEdits'), 'codex', 'workspace-write'], [from('claude', 'acceptEdits'), 'codex', undefined, 'read-only'], [from('claude', 'default'), 'codex', 'read-only', 'danger-full-access'],
  ]) assert.equal(modeFrom(parent, agent, usual), mode, `${parent.agent} ${parent.meta.permissionMode} -> ${agent}`);
});

test('launch refuses what it cannot do before anything starts, and windows keep their engine', { skip: live }, async () => {
  const { adapter, store, stop } = await bridge();
  const asker = { agent: 'claude', meta: { permissionMode: 'acceptEdits' } };
  const launch = (options) => adapter.launch({ cwd: dir, visible: false, parent: asker, ...options });
  for (const [options, message] of [
    [{ permissionMode: 'danger-full-access' }, /has no permission mode "danger-full-access"\. It has: .*bypassPermissions/],
    [{ permissionMode: 'bypassPermissions' }, /more without asking than this one may \(acceptEdits\)/],
    [{ effort: 'enormous' }, /no effort "enormous"/],
    [{ args: ['--permission-mode=plan'] }, /--permission-mode cannot be given in args/],
    [{ args: 'x' }, /list of strings/],
    [{ cwd: join(dir, 'nowhere') }, /there is no folder/],
  ]) await assert.rejects(launch(options), (error) => error instanceof BridgeError && message.test(error.message));

  const claude = await fakeClaude();
  await claude.hook(adapter, 'SessionStart', { source: 'startup' });
  const session = store.session(`claude:${claude.sessionId}`);
  await assert.rejects(adapter.setEngine(session, { effort: 'high' }), NeedsUser);
  await claude.close();
  await assert.rejects(adapter.close(session), NeedsUser);
  await stop();
});

test('LIVE: the installed Claude opens an inbox and answers an idle subscription', { skip: !live, timeout: 90_000 }, async () => {
  const { store, adapter, addCodex, core, stop } = await bridge();
  const { session } = await addCodex();
  const launched = await adapter.launch({ cwd: home, name: 'zz-probe-live', visible: false, env: {} });
  const claude = core.upsertSession({ agent: 'claude', ...launched });
  assert.equal(await Promise.race([adapter.watchIdle(claude, session), sleep(20_000)]), 'idle');
  await stop();
  await until('exit', () => store.session(claude.id).status === 'ended', 20_000);
});
