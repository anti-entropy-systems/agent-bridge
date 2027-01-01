// The Antigravity App as the bridge sees it: its server, its database and its folders, all of them throwaway. No App is used.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const WINDOWS = process.platform === 'win32';
export const stamp = (ms = Date.now()) => `${new Date(ms).toISOString().replace('T', ' ').slice(0, 23)}+00:00`;
export const NEVER = '0001-01-01 00:00:00+00:00';
export const IDLE = 'CASCADE_RUN_STATUS_IDLE';
export const RUNNING = 'CASCADE_RUN_STATUS_RUNNING';

const apps = [];
export async function cleanUp() { for (const end of apps) await end(); }

/** Stands in for the App: the parts of its server, database and folders the adapter uses. */
export function fakeApp() {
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
  app.read = (id, ids = app.mail(id).map((m) => m.id)) => writeFileSync(join(box(id), 'read.json'), JSON.stringify(Object.fromEntries(ids.map((one) => [one, true]))));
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
  app.state = state;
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
      for await (const chunk of req.setEncoding('utf8')) text += chunk;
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
  apps.push(async () => { if (app.server?.listening) await app.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  return app;
}
