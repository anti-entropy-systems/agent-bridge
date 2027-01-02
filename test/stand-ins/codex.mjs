// Codex as the bridge sees it: an app server, the file a window keeps about its thread, and an npm install to be found.
// All of it is in a throwaway folder. Nothing of an installed Codex is used.
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

// The adapter reads CODEX_HOME when it loads, so it must point away from the real one before that.
export const HOME = mkdtempSync(join(tmpdir(), 'agent-bridge-codex-'));
process.env.CODEX_HOME = join(HOME, 'codex-home');
mkdirSync(process.env.CODEX_HOME);
// An npm install of Codex for the adapter to find, whatever this machine has.
const NPM = join(HOME, 'npm', 'node_modules', '@openai');
for (const [file, text] of [
  ['codex/bin/codex.js', ''], ['codex/package.json', '{"name":"@openai/codex"}'],
  [`codex-${process.platform}-${process.arch}/package.json`, '{"version":"0.180.0"}'], [`codex-${process.platform}-${process.arch}/vendor/native/bin/codex.exe`, ''],
]) { mkdirSync(join(NPM, file, '..'), { recursive: true }); writeFileSync(join(NPM, file), text); }
process.env.PATH = join(HOME, 'npm') + delimiter + process.env.PATH;
const { frames, textFrame } = await import('../../src/adapters/codex-window.mjs');

const servers = [];
export async function cleanUp() {
  for (const close of servers) await close();
  rmSync(HOME, { recursive: true, force: true, maxRetries: 5 });
}

/** A stand-in for `codex app-server`: the handshake, the calls the adapter makes, and notices on demand. */
export async function appServer() {
  const threads = new Map();
  const calls = [];
  const sockets = new Set();
  const fake = {
    threads, calls, queue: new Map(), version: '0.180.0', pid: 1e9, refuse: null,
    notify(method, params) {
      const frame = textFrame(JSON.stringify({ method, params }));
      for (const socket of sockets) socket.write(frame);
    },
    open(id, extra = {}) {
      const thread = { id, cwd: 'C:\\w', name: null, status: { type: 'idle' }, source: 'vscode', threadSource: 'user', ephemeral: false, items: [], turns: [], ...extra };
      threads.set(id, thread);
      return thread;
    },
    start(id, extra) { fake.notify('thread/started', { thread: fake.open(id, extra) }); },
    close(id, how = 'closed') {
      threads.get(id).status = { type: 'notLoaded' };
      fake.notify('thread/status/changed', { threadId: id, status: { type: 'notLoaded' } });
      fake.notify(`thread/${how}`, { threadId: id });
    },
    status(id, type) { threads.get(id).status = { type }; fake.notify('thread/status/changed', { threadId: id, status: { type } }); },
    drop() { for (const socket of sockets) socket.destroy(); },
  };
  /** How a message stands in the thread once it has been read. */
  fake.taken = ({ clientUserMessageId, input }) => ({ type: 'userMessage', clientId: clientUserMessageId, content: input });
  const answer = (method, params) => {
    const thread = threads.get(params.threadId);
    switch (method) {
      case 'initialize': return { userAgent: `agent_bridge/${fake.version} (x)`, codexHome: process.env.CODEX_HOME };
      case 'server/diagnostics': return { process: { id: fake.pid } };
      case 'thread/loaded/list': return { data: [...threads.values()].filter((t) => t.status.type !== 'notLoaded').map((t) => t.id), nextCursor: null };
      case 'thread/read': if (!thread) throw new Error('no such thread'); return { thread };
      case 'thread/resume': if (!thread.items.length) throw new Error('no rollout found'); thread.status = { type: 'idle' }; return { thread };
      case 'thread/start': return { thread: fake.open(`new-${threads.size}`, { cwd: params.cwd, threadSource: params.threadSource, ...(fake.startLag && { status: { type: 'notLoaded' }, path: record('new').path }) }) };
      case 'thread/items/list': return { data: thread.items.map((item) => ({ item })).reverse() };
      case 'thread/turns/list': return { data: params.itemsView ? thread.turns.slice(-1) : [{ id: 't', status: fake.slow || thread.status.type === 'active' ? 'inProgress' : 'interrupted' }] };
      case 'model/list': return { data: [{ id: 'gpt-6-luna', model: 'gpt-6-luna', hidden: false }] };
      case 'turn/start':
        if (fake.refuse) throw Object.assign(new Error('refused'), { code: fake.refuse });
        if (!fake.swallow) thread.items.push(fake.taken(params));
        return { turn: { id: 't' } };
      case 'thread/queue/add': {
        if (fake.refuse) throw Object.assign(new Error('refused'), { code: fake.refuse });
        const queuedSubmission = { id: `q${fake.queue.size}`, ...params };
        fake.queue.set(queuedSubmission.id, queuedSubmission);
        return { queuedSubmission };
      }
      case 'thread/queue/delete': return { deleted: fake.queue.delete(params.queuedSubmissionId) };
      case 'config/read': return { config: { projects: fake.projects ?? {} } };
      default: return {};
    }
  };
  const http = createServer((req, res) => res.end('ok'));
  http.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    fake.auth = req.headers.authorization;
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket)).on('error', () => {});
    socket.on('data', frames((frame) => {
      if (frame.opcode === 8) return socket.destroy();
      const { id, method, params } = JSON.parse(frame.text());
      calls.push({ method, params });
      if (id === undefined) return undefined;
      let body;
      try { body = { id, result: answer(method, params) }; } catch (error) { body = { id, error: { code: error.code ?? -32600, message: error.message } }; }
      const send = () => socket.write(serverFrame(JSON.stringify(body)));
      if (method === 'thread/start' && fake.startLag) return setTimeout(() => { body.result.thread.status = { type: 'idle' }; body = { id, result: body.result }; send(); }, fake.startLag);
      return method === 'thread/items/list' && fake.lag ? setTimeout(send, fake.lag) : send();
    }));
  });
  fake.notify = (method, params) => { for (const socket of sockets) socket.write(serverFrame(JSON.stringify({ method, params }))); };
  await new Promise((done) => http.listen(0, '127.0.0.1', done));
  servers.push(() => { fake.drop(); return new Promise((done) => http.close(done)); });
  fake.port = http.address().port;
  return fake;
}

/** What a server sends: the same frame without the mask. */
export function serverFrame(text) {
  const masked = textFrame(text);
  const at = masked.length - Buffer.byteLength(text);
  const head = Buffer.from(masked.subarray(0, at - 4));
  head[1] &= 0x7f;
  return Buffer.concat([head, masked.subarray(at)]);
}

/** The file a Codex window keeps about its thread. */
export function record(name) {
  const path = join(HOME, `${name}-${Math.random()}.jsonl`);
  const write = (payload) => appendFileSync(path, `${JSON.stringify({ timestamp: 't', type: 'event_msg', payload })}\n`);
  write({ type: 'task_started' });
  return {
    path, write,
    read: ({ clientUserMessageId: id }) => { write({ type: 'task_started' }); write({ type: 'item_completed', item: { type: 'UserMessage', client_id: id } }); },
    end: (text) => write({ type: 'task_complete', last_agent_message: text }),
  };
}
