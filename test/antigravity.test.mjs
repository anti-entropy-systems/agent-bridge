import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import create from '../src/adapters/antigravity.mjs';
import { BridgeError, Core, NeedsUser } from '../src/core.mjs';
import { Store } from '../src/store.mjs';

const WINDOWS = process.platform === 'win32';
const cleanups = [];
after(async () => { for (const clean of cleanups.reverse()) await clean(); });

const until = async (what, probe) => {
  for (let i = 0; i < 400; i += 1) { const found = await probe(); if (found) return found; await sleep(10); }
  throw new Error(`timed out waiting for ${what}`);
};
const stamp = (ms = Date.now()) => `${new Date(ms).toISOString().replace('T', ' ').slice(0, 23)}+00:00`;
const NEVER = '0001-01-01 00:00:00+00:00';
const IDLE = 'CASCADE_RUN_STATUS_IDLE';
const RUNNING = 'CASCADE_RUN_STATUS_RUNNING';

/** Stands in for the App: the parts of its server, database and folders the adapter uses. */
function fakeApp() {
  const root = mkdtempSync(join(tmpdir(), 'ab-antigravity-'));
  const data = join(root, 'data');
  const projects = join(root, 'projects');
  for (const dir of [join(data, 'daemon'), join(data, 'annotations'), projects]) mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(data, 'conversation_summaries.db'));
  db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT,
    not_fully_idle numeric, killed numeric, last_modified_time datetime, parent_conversation_id TEXT, nesting_depth INTEGER,
    project_id TEXT, workspace_uris TEXT, app_data_dir TEXT)`);
  const app = { root, data, projects, calls: [], conversations: new Map(), trusted: true, wakes: true, server: null };
  const box = (id) => join(data, 'brain', id, '.system_generated', 'messages');

  app.set = (id, fields) => {
    for (const [k, v] of Object.entries(fields)) db.prepare(`UPDATE conversation_summaries SET ${k} = ? WHERE conversation_id = ?`).run(v, id);
  };
  app.add = ({ id = randomUUID(), title = 't', project = 'p1', parent = '', at = stamp(), status = IDLE } = {}) => {
    app.conversations.set(id, { id, project, annotations: { title } });
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)')
      .run(id, title, status, at, parent, parent ? 1 : 0, project, WINDOWS ? '["file:///k%3A/work"]' : '["file:///home/x/a%20b"]', 'antigravity');
    return id;
  };
  app.mail = (id) => { try { return readdirSync(box(id)).filter((f) => f !== 'read.json').map((f) => JSON.parse(readFileSync(join(box(id), f), 'utf8'))); } catch { return []; } };
  app.post = (to, from, content, extra = {}) => {
    mkdirSync(box(to), { recursive: true });
    const id = randomUUID();
    writeFileSync(join(box(to), `${id}.json`), JSON.stringify({ id, recipient: to, sender: from, timestamp: new Date().toISOString(), content, ...extra }));
    return id;
  };
  app.read = (id) => writeFileSync(join(box(id), 'read.json'), JSON.stringify(Object.fromEntries(app.mail(id).map((m) => [m.id, true]))));
  app.archive = (id) => writeFileSync(join(data, 'annotations', `${id}.pbtxt`), 'title:"x"  archived:true');
  app.turn = (id, text, more = {}) => {
    const dir = join(data, 'brain', id, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'transcript_full.jsonl'), [
      { type: 'PLANNER_RESPONSE', content: 'earlier' }, { type: 'SYSTEM_MESSAGE', content: 'mail' }, { type: 'PLANNER_RESPONSE', content: text, ...more },
    ].map((s) => JSON.stringify(s)).join('\n'));
  };
  app.avatars = () => [...app.conversations.values()].filter((c) => c.tags?.includes('agent-bridge'));
  app.did = (method) => app.calls.filter((c) => c.method === method).map((c) => c.body);

  const state = (id) => {
    const row = db.prepare('SELECT status, last_modified_time AS at FROM conversation_summaries WHERE conversation_id = ?').get(id);
    return { runState: row.status === RUNNING ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE', ...(row.at !== NEVER && { updateTime: row.at }) };
  };
  const methods = {
    Heartbeat: () => ({}),
    ListConversations: () => ({}),
    GetConversation({ conversationId: id }) {
      const c = app.conversations.get(id);
      return c && { id, metadata: { projectId: c.project }, annotations: c.annotations, state: state(id) };
    },
    CreateConversation({ projectId = 'outside-of-project', title = '', tags }) {
      const id = app.add({ project: projectId, title, at: NEVER });
      app.conversations.get(id).tags = tags;
      return { conversation: { id } };
    },
    UpdateConversation({ conversationId, annotations }) {
      const conversation = app.conversations.get(conversationId);
      return conversation && Object.assign(conversation.annotations, annotations) && {};
    },
    DeleteConversation: ({ conversationId }) => (app.conversations.delete(conversationId) ? {} : undefined),
    SendAgentMessage({ senderId = 'system', recipient, content, displayTitle }) {
      app.post(recipient, senderId, content, { renderDetails: { messageTitle: displayTitle } });
      if (app.wakes && state(recipient).updateTime) app.read(recipient);
      return {};
    },
    DeleteAgentMessage({ messageId, recipient }) { rmSync(join(box(recipient), `${messageId}.json`)); return {}; },
    SendUserCascadeMessage({ cascadeId }) { app.set(cascadeId, { status: RUNNING, last_modified_time: stamp() }); app.read(cascadeId); return {}; },
    GetProjectTrustStatus: () => ({ status: { isProjectTrusted: app.trusted } }),
    SetWorkspaceTrust: () => { app.trusted = true; return {}; },
    CreateProject({ project }) {
      const taken = readdirSync(projects).map((f) => JSON.parse(readFileSync(join(projects, f), 'utf8')).name);
      if (taken.includes(project.name)) throw Object.assign(new Error(`project with name "${project.name}" already exists`), { code: 'already_exists' });
      writeFileSync(join(projects, `${project.id}.json`), JSON.stringify(project));
      return {};
    },
    CancelCascadeInvocation: () => ({}),
    ForceStopCascadeTree: ({ conversationId }) => { app.set(conversationId, { status: IDLE }); return { stoppedConversationIds: [conversationId] }; },
  };
  app.open = async () => {
    app.server = createServer(async (req, res) => {
      let text = '';
      for await (const chunk of req) text += chunk;
      const method = req.url.split('/').at(-1);
      const body = JSON.parse(text);
      app.calls.push({ method, body });
      let reply;
      let failure = { code: 'not_found', message: `not_found: ${method}` };
      try { reply = req.headers['x-antigravity-csrf-token'] === 'secret' ? methods[method](body) : undefined; }
      catch (error) { if (!error.code) throw error; failure = { code: error.code, message: `${error.code}: ${error.message}` }; }
      res.writeHead(reply ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply ?? failure));
    });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();
    // The App leaves this file behind when it exits, so only the process tells.
    app.process = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    writeFileSync(join(data, 'daemon', `hub_${port}.json`), JSON.stringify({ pid: app.process.pid, httpPort: port, csrfToken: 'secret', lsVersion: '2.43.1' }));
  };
  app.close = async () => {
    app.process.kill();
    await once(app.process, 'exit');
    app.server.closeAllConnections();
    await new Promise((resolve) => app.server.close(resolve));
  };
  cleanups.push(async () => { if (app.server?.listening) await app.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  return app;
}

async function bridge(app, store = new Store(':memory:')) {
  const core = new Core({ store, syncDelay: 0 });
  const logs = [];
  const adapter = create({
    core, kv: store.kv('antigravity'), log: (...line) => logs.push(line),
    config: { antigravity: { data: app.data, projects: app.projects, tick: 20 } },
  });
  const claude = {
    agent: 'claude', got: [], notices: [], result: { state: 'sent' }, check: async () => ({ alive: null }),
    async notify(session, { message }) { claude.notices.push({ to: session.id, id: message.id, detail: message.detail }); },
    async deliver(session, message, sender) { if (claude.result instanceof Error) throw claude.result; claude.got.push({ from: sender.id, body: message.body }); return claude.result; },
  };
  core.register(adapter);
  core.register(claude);
  await core.start();
  const stop = () => core.stop();
  cleanups.push(stop);
  const outsider = core.upsertSession({ agent: 'claude', nativeId: randomUUID(), name: 'boss', cwd: 'K:\\x' });
  return { core, store, adapter, claude, outsider, stop, logs };
}

const setup = async () => { const app = fakeApp(); await app.open(); return { app, ...await bridge(app) }; };
const idOf = (id) => `antigravity:${id}`;
/** The mailbox may be read before send() returns. */
const arrived = (message) => assert.ok(['sent', 'confirmed'].includes(message.state), `${message.state}: ${message.detail}`);

test('only conversations that ran since the App started are sessions', async () => {
  const app = fakeApp();
  await app.open();
  const used = app.add({ title: 'used' });
  const child = app.add({ parent: used, status: RUNNING });
  const old = app.add({ at: stamp(Date.now() - 3_600_000) });
  const shelved = app.add();
  app.archive(shelved);
  const report = app.post(used, child, 'from the subagent');
  const { core, store } = await bridge(app);
  assert.equal(store.message(report).from, idOf(child));
  assert.deepEqual([store.session(idOf(used)).name, store.session(idOf(used)).cwd.toLowerCase()], ['used', WINDOWS ? 'k:\\work' : '/home/x/a b']);
  assert.equal(store.session(idOf(child)).kind, 'subagent');
  assert.equal(store.parentOf(idOf(child), 'subagent'), idOf(used));
  assert.equal(store.session(idOf(old)), undefined);
  assert.equal(store.session(idOf(shelved)), undefined);
  app.set(child, { status: IDLE, last_modified_time: stamp() });
  await until('the subagent to end', () => store.session(idOf(child)).status === 'ended');
  app.archive(used);
  await core.reap();
  assert.equal(store.session(idOf(used)).status, 'ended');
});

test('a message comes from an avatar in the recipient\'s project, and is confirmed once read', async () => {
  const { app, core, store, outsider } = await setup();
  const id = app.add({ project: 'p7' });
  app.wakes = false;
  app.set(id, { status: RUNNING });
  await until('registration', () => store.session(idOf(id)));
  const message = await core.send({ from: outsider.id, to: idOf(id), body: 'hi' });
  assert.equal(message.state, 'sent');
  const [avatar] = app.avatars();
  assert.deepEqual([avatar.project, avatar.annotations.archived], ['p7', true]);
  const [mail] = app.mail(id);
  assert.equal(mail.sender, avatar.id);
  assert.equal(mail.content, 'From claude session "boss" in K:\\x:\n\nhi');
  assert.equal(app.did('SendUserCascadeMessage').length, 0);
  app.read(id);
  await until('confirmation', () => store.message(message.id).state === 'confirmed');
  assert.equal(store.session(idOf(avatar.id)), undefined);
});

test('a message from the user at the dashboard says so, and its answer goes back there', async () => {
  const { app, core, store } = await setup();
  const id = app.add();
  await until('registration', () => store.session(idOf(id)));
  const { id: user } = core.user();
  await core.send({ from: user, to: idOf(id), body: 'how far?' });
  const [mail] = app.mail(id);
  assert.match(mail.content, /^From your user, .*\n\nhow far\?$/);
  assert.match(app.conversations.get(mail.sender).annotations.title, /your user \(dashboard\)/);
  app.post(mail.sender, id, 'done');
  const answer = await until('the answer', () => store.recentMessages(5, 0).find((m) => m.to === user));
  assert.deepEqual([answer.body, answer.state], ['done', 'confirmed']);
  assert.equal((await core.send({ from: idOf(id), to: mail.sender, body: 'by the tool of the bridge' })).to, user);
});

test('an idle conversation that ignores its mail is started without a user message', async () => {
  const { app, core, store, outsider } = await setup();
  const id = app.add();
  app.wakes = false;
  await until('registration', () => store.session(idOf(id)));
  await core.send({ from: outsider.id, to: idOf(id), body: 'hi' });
  assert.deepEqual(app.did('SendUserCascadeMessage'), [{ cascadeId: id, items: [] }]);
});

test('mail to an avatar is passed on once and removed; what a person types there is not', async () => {
  const { app, core, store, claude, outsider } = await setup();
  const id = app.add();
  await until('registration', () => store.session(idOf(id)));
  await core.send({ from: outsider.id, to: idOf(id), body: 'hi' });
  const [avatar] = app.avatars();
  app.post(avatar.id, id, 'one');
  await sleep(2);
  app.post(avatar.id, id, 'two');
  app.post(avatar.id, 'user', undefined, { stepPayload: 'AA' });
  await until('both', () => claude.got.length === 2 && app.mail(avatar.id).length === 1);
  await sleep(80);
  assert.deepEqual(claude.got, [{ from: idOf(id), body: 'one' }, { from: idOf(id), body: 'two' }]);

  await core.send({ from: outsider.id, to: idOf(id), body: 'again' });
  assert.equal(app.avatars().length, 1);

  app.set(avatar.id, { last_modified_time: stamp() });
  await until('a new avatar', async () => { await core.send({ from: outsider.id, to: idOf(id), body: 'x' }); return app.avatars().length === 2; });
  app.post(avatar.id, id, 'to the old address');
  await until('the old address to work', () => claude.got.at(-1).body === 'to the old address');
  assert.equal(store.session(idOf(avatar.id)), undefined);
});

test('a sender hears that its message was not delivered, from "system"', async () => {
  const { app, core, store, claude, outsider } = await setup();
  const id = app.add();
  await until('registration', () => store.session(idOf(id)));
  await core.send({ from: outsider.id, to: idOf(id), body: 'hi' });
  claude.result = new Error('inbox closed');
  app.post(app.avatars()[0].id, id, 'reply');
  const notice = await until('the notice', () => app.mail(id).find((m) => m.sender === 'system'));
  assert.match(notice.content, /claude: boss was NOT delivered: inbox closed\. You cannot fix this yourself.*\nIt began: reply/);
});

test('a sender hears who is missing in a group: once, and again when that changes', async () => {
  const { app, core, store, claude, outsider } = await setup();
  const id = app.add();
  await until('registration', () => store.session(idOf(id)));
  for (const name of ['two', 'three']) core.upsertSession({ agent: 'claude', nativeId: name, name });
  const group = core.groups.create({ name: 'g', members: [idOf(id), 'claude:two', 'claude:three'], by: outsider });
  await core.send({ from: outsider.id, to: group.id, body: 'welcome' });
  const [avatar] = app.avatars();
  const notices = () => app.mail(id).filter((m) => m.sender === 'system').map((m) => m.content);
  const speak = async (text) => { app.post(avatar.id, id, text); await until(text, () => claude.got.some((g) => g.body.includes(text))); await sleep(600); };
  await speak('all here');
  assert.deepEqual(notices(), []);
  core.endSession('claude:two', 'exit');
  await speak('one gone'); await speak('still gone');
  assert.equal(notices().length, 1);
  assert.match(notices()[0], /was delivered; not there at the moment: two\nIt began: one gone/);
  core.endSession('claude:three', 'exit');
  await speak('two gone');
  assert.equal(notices().length, 2);
  assert.ok(notices().some((text) => /at the moment: two, three\n/.test(text)));
});

test('when the App closes, senders are told at once, and mail already written is still passed on', async () => {
  const { app, core, store, claude, outsider, stop } = await setup();
  const id = app.add();
  await until('registration', () => store.session(idOf(id)));
  app.wakes = false;
  app.set(id, { status: RUNNING });
  const unread = await core.send({ from: outsider.id, to: idOf(id), body: 'hi' });
  assert.equal(unread.state, 'sent');
  const [avatar] = app.avatars();
  await app.close();
  await until('the notice', () => claude.notices.length);
  assert.deepEqual([claude.notices[0].id, store.message(unread.id).state], [unread.id, 'failed']);
  assert.match(claude.notices[0].detail, /still in the recipient's mailbox, so it may yet be read/);
  await until('the state to be unknown', () => store.session(idOf(id)).activity === 'unknown');

  const refused = await core.send({ from: outsider.id, to: idOf(id), body: 'later' });
  assert.equal(refused.state, 'failed');
  assert.match(refused.detail, /App is not running and has to be opened\. You cannot fix this yourself: tell your user/);
  await assert.rejects(core.dispatch({ from: outsider.id, agent: 'antigravity', prompt: 'x', cwd: app.root }), /has to be opened/);
  await core.reap();
  assert.equal(store.session(idOf(id)).status, 'live');
  await stop();

  app.post(avatar.id, id, 'written while the bridge was down');
  const second = await bridge(app, store);
  await until('the mail', () => second.claude.got.length === 1);
  await app.open();
  await until('the mailbox to be emptied', () => app.mail(avatar.id).length === 0);
  assert.equal(second.claude.got.length, 1);
});

test('mail left unread when the App closed is reported even if the bridge was down then', async () => {
  const { app, core, store, outsider, stop } = await setup();
  const id = app.add();
  await until('registration', () => store.session(idOf(id)));
  app.wakes = false;
  app.set(id, { status: RUNNING });
  const message = await core.send({ from: outsider.id, to: idOf(id), body: 'hi' });
  await stop();
  await app.close();
  await bridge(app, store);
  assert.equal(store.message(message.id).state, 'failed');
});

test('dispatch uses the folder\'s project, trusts only that folder, and starts with the message', async () => {
  const { app, core, store, claude, outsider } = await setup();
  app.trusted = false;
  const cwd = app.root;
  const { session, message } = await core.dispatch({ from: outsider.id, agent: 'antigravity', prompt: 'do it', cwd, model: 'gemini-4-carbon', effort: 'high' });
  arrived(message);
  assert.deepEqual(app.did('SetWorkspaceTrust').map((b) => b.paths), [[cwd]]);
  const created = app.did('CreateConversation')[0];
  assert.equal(created.model, 'gemini-4-carbon-high');
  assert.deepEqual(readdirSync(app.projects), [`${created.projectId}.json`]);
  const [mail] = app.mail(session.nativeId);
  assert.match(mail.content, /do it$/);
  assert.deepEqual(app.did('SendUserCascadeMessage'), [{ cascadeId: session.nativeId, items: [] }]);

  app.turn(session.nativeId, 'result');
  app.set(session.nativeId, { status: IDLE, not_fully_idle: 1, last_modified_time: stamp() });
  await sleep(80);
  assert.equal(claude.got.length, 0);
  app.set(session.nativeId, { not_fully_idle: 0, last_modified_time: stamp() });
  await until('the final text', () => claude.got.length);
  await sleep(80);
  assert.deepEqual(claude.got, [{ from: session.id, body: 'result' }]);

  await core.dispatch({ from: outsider.id, agent: 'antigravity', prompt: 'again', cwd });
  assert.equal(readdirSync(app.projects).length, 1);
  assert.equal(store.live().filter((s) => s.agent === 'antigravity').length, 2);
});

test('a dispatched conversation that answered itself is not echoed', async () => {
  const { app, core, claude, outsider } = await setup();
  const { session } = await core.dispatch({ from: outsider.id, agent: 'antigravity', prompt: 'do it', cwd: app.root });
  app.post(app.avatars()[0].id, session.nativeId, 'my answer');
  app.turn(session.nativeId, 'I have answered.');
  app.set(session.nativeId, { status: IDLE, last_modified_time: stamp() });
  await until('the answer', () => claude.got.length);
  await sleep(80);
  assert.deepEqual(claude.got.map((g) => g.body), ['my answer']);
});

test('the end of the turn before, noticed late, is no answer to a new question', async () => {
  const { app, core, store, claude, outsider } = await setup();
  const { session } = await core.dispatch({ from: outsider.id, agent: 'antigravity', prompt: 'do it', cwd: app.root });
  app.turn(session.nativeId, 'first');
  app.set(session.nativeId, { status: IDLE, last_modified_time: stamp() });
  await until('the first answer', () => claude.got.length);
  // As after a restart of the bridge: the question is read, but the App has not yet written down that a new turn began.
  const before = stamp();
  await sleep(20);
  await core.send({ from: outsider.id, to: session.id, body: 'and now?' });
  app.read(session.nativeId);
  app.turn(session.nativeId, '');
  app.set(session.nativeId, { status: IDLE, last_modified_time: before });
  await until('confirmation', () => store.unanswered(outsider.id, session.id)[0]?.state === 'confirmed');
  await sleep(150);
  assert.equal(claude.got.length, 1);
  app.turn(session.nativeId, 'second');
  app.set(session.nativeId, { status: IDLE, last_modified_time: stamp() });
  await until('the second answer', () => claude.got.length > 1);
  assert.deepEqual(claude.got.map((g) => g.body), ['first', 'second']);
});

test('mail to sessions long over is found among hundreds of them, at work and at rest', async () => {
  const first = await setup();
  const { app, store } = first;
  const id = app.add({ status: RUNNING });
  await until('registration', () => store.session(idOf(id)));
  await first.stop();
  const kv = store.kv('antigravity');
  const boxes = Array.from({ length: 350 }, (_, i) => {
    const box = app.add({ at: NEVER });
    store.insertSession({ id: `claude:old${i}`, agent: 'claude', nativeId: `old${i}`, kind: 'session', lineage: `claude:old${i}`, activity: 'unknown', createdAt: Date.now() });
    store.updateSession(`claude:old${i}`, { status: 'ended', endedAt: Date.now() });
    kv.set(`avatar:${box}`, { lineage: `claude:old${i}`, project: 'outside-of-project', title: 'x' });
    return box;
  });
  (await bridge(app, store)).claude.result = new Error('it is over');
  const told = (n) => app.mail(id).filter((m) => m.sender === 'system').length >= n;
  app.post(boxes[340], id, 'while at work');
  await until('word that it was not delivered', () => told(1));
  app.set(id, { status: IDLE, last_modified_time: stamp() });
  app.post(boxes[170], id, 'the last thing');
  await until('word on the other', () => told(2));
});

test('an avatar the user has deleted holds up no other, and is opened again when needed', async () => {
  const { app, core, store, outsider } = await setup();
  const other = core.upsertSession({ agent: 'claude', nativeId: randomUUID(), name: 'second', cwd: '/x' });
  const id = app.add({ project: 'p7' });
  await until('registration', () => store.session(idOf(id)));
  for (const from of [outsider.id, other.id]) await core.send({ from, to: idOf(id), body: 'hi' });
  const avatarOf = (label) => [...app.conversations.values()].find((c) => c.annotations.title?.includes(label));
  app.conversations.delete(avatarOf('boss').id);
  core.upsertSession({ agent: 'claude', nativeId: outsider.nativeId, name: 'boss 2' });
  core.upsertSession({ agent: 'claude', nativeId: other.nativeId, name: 'second 2' });
  await until('the other title', () => avatarOf('second 2'));
  await core.send({ from: outsider.id, to: idOf(id), body: 'again' });
  assert.ok(avatarOf('boss 2'));
});

test('an avatar goes a week after its session, and one that was typed into is left to the user', async () => {
  const { app, core, store, adapter, outsider } = await setup();
  const id = app.add();
  await until('registration', () => store.session(idOf(id)));
  await core.send({ from: outsider.id, to: idOf(id), body: 'hi' });
  const [used] = app.avatars();
  app.set(used.id, { last_modified_time: stamp() });
  await until('a new avatar', async () => { await core.send({ from: outsider.id, to: idOf(id), body: 'x' }); return app.avatars().length === 2; });
  core.endSession(outsider.id, 'exit');
  await adapter.syncAvatars([]);
  assert.equal(app.avatars().length, 2);
  store.updateSession(outsider.id, { endedAt: Date.now() - 8 * 86_400_000 });
  await adapter.syncAvatars([]);
  assert.deepEqual(app.avatars().map((a) => a.id), [used.id]);
  assert.deepEqual(store.kv('antigravity').entries('avatar:'), []);
});

test('folders of the same name each get a project of their own', async () => {
  const { app, core, outsider } = await setup();
  const folders = ['one', 'two'].map((parent) => join(app.root, parent, 'src'));
  for (const cwd of folders) {
    mkdirSync(cwd, { recursive: true });
    await core.dispatch({ from: outsider.id, agent: 'antigravity', prompt: 'x', cwd });
  }
  const names = readdirSync(app.projects).map((f) => JSON.parse(readFileSync(join(app.projects, f), 'utf8')).name);
  assert.deepEqual(names.sort(), ['src', 'src (two)']);
});

test('sessions of different projects reach each other through avatars, those of one project directly', async () => {
  const { app, core, store, adapter } = await setup();
  const [a, b, c] = [app.add({ project: 'p1', title: 'A' }), app.add({ project: 'p2', title: 'B' }), app.add({ project: 'p1' })];
  await until('registration', () => store.session(idOf(c)));
  const all = () => store.db.prepare('SELECT sender, recipient FROM messages ORDER BY seq').all().map((m) => [m.sender, m.recipient]);

  const caller = await adapter.identify({ meta: { 'antigravity.google/conversation_id': a } });
  const address = (id) => adapter.addressOf(store.session(idOf(id)), caller);
  assert.equal(address(c), c);
  const bInP1 = app.avatars().find((v) => v.annotations.title.includes('antigravity: B'));
  assert.deepEqual([address(b), bInP1.project], [bInP1.id, 'p1']);

  app.post(bInP1.id, a, 'question');
  const [question] = await until('the question', () => app.mail(b).length && app.mail(b));
  const aInP2 = app.conversations.get(question.sender);
  assert.equal(aInP2.project, 'p2');
  assert.match(question.content, /^From antigravity session "A".*\n\nquestion$/);
  app.post(aInP2.id, b, 'answer');
  const [answer] = await until('the answer', () => app.mail(a).length && app.mail(a));
  assert.deepEqual([answer.sender, answer.content.split('\n').at(-1)], [bInP1.id, 'answer']);

  arrived(await core.send({ from: idOf(a), to: idOf(c), body: 'hello' }));
  assert.deepEqual(app.mail(c).map((m) => [m.sender, m.content]), [[a, 'hello']]);
  for (const id of [a, b, c]) app.set(id, { last_modified_time: stamp() });
  await sleep(120);
  assert.deepEqual(all(), [[idOf(a), idOf(b)], [idOf(b), idOf(a)], [idOf(a), idOf(c)]]);
  assert.deepEqual([a, b, c].map((id) => app.mail(id).length), [1, 1, 1]);
  assert.equal(app.avatars().length, 3);
});

test('who waits for a conversation that is stopped in the middle of a call hears that, not what it said before', async () => {
  const { app, core, adapter, claude, outsider } = await setup();
  const { session } = await core.dispatch({ from: outsider.id, agent: 'antigravity', prompt: 'do it', cwd: app.root });
  app.turn(session.nativeId, 'Let me run that.', { tool_calls: [{ name: 'run_command' }] });
  app.set(session.nativeId, { status: IDLE, last_modified_time: stamp() });
  await until('the word', () => claude.got.length);
  assert.match(claude.got[0].body, /^\(its turn was interrupted before it answered\)$/);

  // The App moves a long command into the background, and the conversation ends its turn with a word on that.
  await core.send({ from: outsider.id, to: session.id, body: 'and now?' });
  app.turn(session.nativeId, 'Waiting for the command.');
  app.set(session.nativeId, { status: RUNNING, last_modified_time: stamp() });
  await until('busy', () => core.store.session(session.id).activity === 'busy');
  await adapter.interrupt(session);
  app.set(session.nativeId, { status: IDLE, last_modified_time: stamp() });
  await until('the second word', () => claude.got.length > 1);
  assert.match(claude.got[1].body, /^Waiting for the command\.\n\n\(its turn was interrupted/);
});

test('an Antigravity session can dispatch into another project and gets the final text', async () => {
  const { app, core, store } = await setup();
  const a = app.add({ project: 'p1', title: 'A' });
  await until('registration', () => store.session(idOf(a)));
  const { session, message } = await core.dispatch({ from: idOf(a), agent: 'antigravity', prompt: 'do it', cwd: app.root, name: 'kid' });
  arrived(message);
  assert.notEqual(session.meta.project, 'p1');
  app.turn(session.nativeId, 'result');
  app.set(session.nativeId, { status: IDLE, last_modified_time: stamp() });
  const [mail] = await until('the result', () => app.mail(a).length && app.mail(a));
  assert.match(mail.content, /^From antigravity session "kid"[^]*result$/);
  await sleep(80);
  assert.equal(app.mail(a).length, 1);
});

test('an agent that calls a tool is known by its conversation, and sees addresses in its own project', async () => {
  const { app, adapter, outsider, logs } = await setup();
  const id = app.add({ project: 'p3', status: RUNNING });
  const caller = await adapter.identify({ meta: { 'antigravity.google/conversation_id': id } });
  assert.equal(caller, idOf(id));
  const [avatar] = app.avatars();
  assert.equal(adapter.addressOf(outsider, caller), avatar.id);
  assert.equal(avatar.project, 'p3');
  assert.equal(await adapter.identify({ meta: { 'antigravity.google/conversation_id': avatar.id } }), null);
  assert.equal(await adapter.identify({ meta: {} }), null);
  assert.equal((await adapter.health()).ok, true);
  assert.ok(!JSON.stringify(logs).includes('secret'));
});

test('closing stops and archives; what only the App can do is said, not ignored', async () => {
  const app = await fakeApp();
  await app.open();
  const { core, adapter, stop } = await bridge(app);
  const options = { cwd: app.data, name: 'x' };
  await assert.rejects(adapter.launch({ ...options, permissionMode: 'turbo' }), BridgeError);
  await assert.rejects(adapter.launch({ ...options, args: ['-x'] }), BridgeError);
  assert.equal(app.calls.some((c) => c.method === 'CreateConversation'), false);
  const session = core.upsertSession({ agent: 'antigravity', ...await adapter.launch(options) });
  await assert.rejects(adapter.setEngine(session, { model: 'flash' }), NeedsUser);
  await adapter.close(session);
  assert.deepEqual([app.calls.some((c) => c.method === 'ForceStopCascadeTree'), app.conversations.get(session.nativeId).annotations.archived], [true, true]);
  const late = await core.send({ from: core.user().id, to: session.id, body: 'still there?' });
  assert.deepEqual([late.state, app.calls.some((c) => c.method === 'SendAgentMessage')], ['failed', false], 'a message does not wake it out of sight');
  assert.match(late.detail, /archived/);
  await stop();
});
