// Claude Code sessions as the bridge sees them: an entry in the folder of sessions, an inbox and its key. They speak the real
// wire format over real sockets, in a throwaway folder. Nothing of an installed Claude Code is used.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const dir = mkdtempSync(join(tmpdir(), 'bridge-claude-'));
export const SESSIONS = join(dir, 'sessions');
// Without this the bridge would also serve the real ~/.claude. It has to be set before the adapter is loaded.
process.env.AGENT_BRIDGE_CLAUDE_DIRS = dir;
mkdirSync(SESSIONS, { recursive: true });

const opened = [];
export async function cleanUp() {
  for (const claude of opened) await claude.close();
  rmSync(dir, { recursive: true, force: true });
  if (sockets) rmSync(sockets, { recursive: true, force: true });
}

const WINDOWS = process.platform === 'win32';
export const keyOf = (pid, pipe, sessions = SESSIONS) => join(sessions, `${pid}.${createHash('sha256').update(WINDOWS ? pipe.toLowerCase() : pipe).digest('hex')}.key`);
// Short, because the path of a Unix socket has to be.
const sockets = WINDOWS ? null : mkdtempSync('/tmp/bridge-');
export const newSocket = () => (WINDOWS ? `\\\\.\\pipe\\LOCAL\\cc-msg-${randomBytes(16).toString('hex')}` : join(sockets, `${randomBytes(4).toString('hex')}.sock`));
export const entries = (sessions = SESSIONS) => readdirSync(sessions).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(sessions, f), 'utf8')));
export const avatars = () => entries().filter((e) => e.entrypoint === 'agent-bridge');

export const send = (pipe, token, ...frames) => new Promise((resolve, reject) => {
  const socket = connect(pipe, () => socket.end([{ type: 'auth', token }, ...frames].map((f) => `${JSON.stringify(f)}\n`).join('')));
  socket.once('error', reject).once('close', resolve).resume();
});

let nextPid = 5_000_001;
export async function fakeClaude({ name = 'worker', status = 'idle', cwd = 'C:\\work', sessions = SESSIONS } = {}) {
  const pid = nextPid++;
  const pipe = newSocket();
  const token = randomBytes(16).toString('hex');
  const frames = [];
  const server = createServer((socket) => {
    let text = '';
    socket.setEncoding('utf8').on('error', () => {}).on('data', (d) => { text += d; }).on('end', () => {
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
  opened.push(self);
  return self;
}
