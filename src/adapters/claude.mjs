// Claude Code sessions find each other through <config>/sessions/<pid>.json and talk in JSON lines over one local socket each:
// a named pipe on Windows, a Unix socket elsewhere. Anthropic documents only the socket and its exported token. The registry,
// the .key files and the control frames were observed on 2.1.358 on Windows, Linux and macOS, so health() checks that they
// still look the same.
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { homedir, hostname } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanEnv } from '../client.mjs';
import { BridgeError, NeedsUser } from '../core.mjs';
import { openTerminal } from '../terminal.mjs';
import { trustFolder } from './claude-trust.mjs';

const CLAUDE = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
const SESSIONS = join(CLAUDE, 'sessions');
const WINDOWS = process.platform === 'win32';
/** `entrypoint` of the registry entries any bridge writes, so that no bridge takes an avatar for a Claude session. */
const MARK = 'agent-bridge';
const TICK = 1000;
const HOOK_GRACE = 3;
const MAX_CHARS = 900_000;
const ENDED = 'it has ended; choose a live one from list_sessions, or dispatch a new one';

const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const sizeOf = (file) => { try { return statSync(file).size; } catch { return 0; } };
const entryOf = (pid) => readJson(join(SESSIONS, `${pid}.json`));
const keyFile = (pid, pipe) => join(SESSIONS, `${pid}.${createHash('sha256').update(WINDOWS ? pipe.toLowerCase() : pipe).digest('hex')}.key`);

/** A new address for an avatar. On Unix the folder is what keeps other users out, and a socket's path may not exceed 103 bytes. */
function newPipe(home) {
  if (WINDOWS) return `\\\\.\\pipe\\LOCAL\\cc-msg-${randomBytes(16).toString('hex')}`;
  const name = `${randomBytes(6).toString('hex')}.sock`;
  let folder = join(home, 'claude');
  if (Buffer.byteLength(join(folder, name)) > 103) folder = `/tmp/agent-bridge-${process.getuid()}`;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const { uid, mode } = lstatSync(folder);
  if (uid !== process.getuid() || mode & 0o077) throw new Error(`${folder} is open to other users, so the bridge does not put its sockets there`);
  return join(folder, name);
}

const registry = () => {
  let files = [];
  try { files = readdirSync(SESSIONS); } catch { /* Claude Code has never run here */ }
  return files.filter((f) => /^\d+\.json$/.test(f)).map((f) => readJson(join(SESSIONS, f))).filter((e) => e && e.entrypoint !== MARK);
};
const entryAt = (pipe) => registry().find((e) => e.messagingSocketPath === pipe);

const transcriptOf = ({ cwd, sessionId }) => cwd && join(CLAUDE, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);

/** Whether something listens on a pipe; null when that cannot be told. */
const isOpen = (pipe) => new Promise((resolve) => {
  const socket = connect(pipe, () => { socket.end(); resolve(true); });
  socket.once('error', ({ code }) => resolve(code === 'ENOENT' || code === 'ECONNREFUSED' ? false : null));
});

const post = (pipe, token, frame) => new Promise((resolve, reject) => {
  const socket = connect(pipe, () => socket.end(`${JSON.stringify({ type: 'auth', token })}\n${JSON.stringify({ msgV: 1, ...frame })}\n`));
  socket.setTimeout(5000, () => socket.destroy(new Error('the session is not reading its inbox')));
  socket.once('error', reject).once('close', resolve).resume();
});

const oneLine = (text) => text.replace(/[\s"<>&]+/g, ' ').trim();
const wrap = (pipe, name, body) => `<cross-session-message from="uds:${pipe}" from-name="${oneLine(name)}">\n${
  body.replaceAll('</cross-session-message', '<\\/cross-session-message')}\n</cross-session-message>`;
const unwrap = (content) => /^<cross-session-message[^\n]*>\n([\s\S]*)\n<\/cross-session-message>$/.exec(content)?.[1] ?? content;

/** Where a pid is valid. Claude sees sessions that do not say so too, and Linux builds it from ids that are better not guessed. */
const PID_DOMAIN = WINDOWS ? `win32:${hostname().toLowerCase()}` : process.platform === 'darwin' ? 'darwin' : undefined;

const avatarName = (s) => `${s.agent}: ${oneLine(s.name || `${s.cwd ? basename(s.cwd) : 'session'} ${s.nativeId.slice(0, 8)}`)}`;

export default function create({ core, log, config, kv }) {
  const { store } = core;
  const avatars = new Map(); // lineage -> Promise<avatar>
  const tokens = new Map(); // pipe -> the token Claude exports to its hooks; memory only
  const headless = new Map(); // native id -> child process
  const unread = new Map(); // message id -> where in the recipient's transcript to look for it
  const origins = new Map(); // message id -> the id Claude gave a message it sent to an avatar
  const idleWaits = new Map(); // subscription id -> resolve
  const strange = new Set();
  let waiting = new Map(); // native id of an unregistered session -> ticks seen
  let timer;

  const sessionAt = (pipe) => {
    const entry = entryAt(pipe);
    if (entry?.sessionId) return adopt(entry);
    return store.live().find((s) => s.agent === 'claude' && s.meta.pipe === pipe);
  };

  /** The session last seen in the window that owns `pipe`, other than `nativeId`. */
  const formerlyAt = (pipe, nativeId) => store.search({ agent: 'claude', limit: 500 })
    .find((s) => s.meta.pipe === pipe && s.nativeId !== nativeId);

  function adopt(entry, extra) {
    const known = store.session(`claude:${entry.sessionId}`);
    return core.upsertSession({
      agent: 'claude', nativeId: entry.sessionId, name: entry.name, cwd: entry.cwd, pid: entry.pid, activity: entry.status,
      meta: { pipe: entry.messagingSocketPath, transcript: known?.meta.transcript ?? transcriptOf(entry) }, ...extra,
    });
  }

  const tokenFor = ({ pid, meta: { pipe } }) => {
    const token = readJson(keyFile(pid, pipe))?.peerToken ?? tokens.get(pipe);
    if (!token) throw new Error('found no key for that session\'s inbox; its .key file is missing or has changed format');
    return token;
  };

  // --- avatars ------------------------------------------------------------

  async function openAvatar(session) {
    const slot = `avatar:${session.lineage}`;
    const avatar = { lineage: session.lineage, id: session.id, token: randomBytes(16).toString('hex'), watchers: [] };
    const listen = async (pipe) => {
      // A bridge that was killed leaves its sockets behind as files, and a file in the way cannot be listened on.
      if (!WINDOWS && await isOpen(pipe) === false) rmSync(pipe, { force: true });
      const server = createServer((socket) => receive(avatar, socket));
      server.listen(pipe);
      await once(server, 'listening');
      Object.assign(avatar, { server, pipe });
    };
    // Reusing the address keeps the `from` of older messages answerable after a restart.
    try { await listen(kv.get(slot)?.pipe ?? newPipe(config.home)); } catch { await listen(newPipe(config.home)); }

    // The registry allows one session per process. This one waits on stdin, so it ends whenever the bridge does.
    const holder = spawn(WINDOWS ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'sort.exe') : 'cat', [], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    try { await once(holder, 'spawn'); } catch (error) { avatar.server.close(); throw error; }
    holder.stdin.on('error', () => {});
    holder.once('exit', () => {
      if (avatar.closed) return;
      log('warn', `placeholder of ${avatar.id} ended; replacing it`);
      closeAvatar(avatar.lineage).then(() => core.scheduleSync());
    });
    avatar.holder = holder;
    kv.set(slot, { pipe: avatar.pipe, pid: holder.pid });
    writeFileSync(keyFile(holder.pid, avatar.pipe), JSON.stringify({ peerToken: avatar.token, pidDomain: PID_DOMAIN }), { mode: 0o600 });
    showAvatar(avatar, session);
    return avatar;
  }

  function showAvatar(avatar, session) {
    if (avatar.closed) return;
    avatar.id = session.id;
    const { pid } = avatar.holder;
    const file = join(SESSIONS, `${pid}.json`);
    const text = JSON.stringify({
      pid, sessionId: session.nativeId, cwd: session.cwd ?? undefined, startedAt: session.createdAt,
      peerProtocol: 1, peerFeatures: ['notify_idle'], kind: 'interactive', entrypoint: MARK,
      pidDomain: PID_DOMAIN, messagingSocketPath: avatar.pipe,
      name: avatarName(session), nameSource: 'user', status: session.activity === 'unknown' ? undefined : session.activity,
    });
    if (text === avatar.shown && existsSync(file)) return;
    writeFileSync(file, text);
    avatar.shown = text;
  }

  async function avatarFor(session) {
    let opening = avatars.get(session.lineage);
    if (!opening) {
      opening = openAvatar(session);
      avatars.set(session.lineage, opening);
      opening.catch(() => avatars.delete(session.lineage));
      return opening;
    }
    const avatar = await opening;
    showAvatar(avatar, session);
    return avatar;
  }

  const removeFiles = (pid, pipe) => {
    if (entryOf(pid)?.messagingSocketPath === pipe) rmSync(join(SESSIONS, `${pid}.json`), { force: true });
    rmSync(keyFile(pid, pipe), { force: true });
  };

  async function closeAvatar(lineage) {
    const opening = avatars.get(lineage);
    avatars.delete(lineage);
    const avatar = await opening?.catch(() => null);
    if (!avatar || avatar.closed) return;
    await tellWatchers(avatar, 'exited');
    avatar.closed = true;
    removeFiles(avatar.holder.pid, avatar.pipe);
    avatar.server.close();
    avatar.holder.kill();
  }

  /** Post something other than a message to a Claude session, as an avatar. */
  const signal = async (avatar, pipe, frame) => {
    const target = sessionAt(pipe);
    if (!target) throw new Error('the session it is for is gone');
    await post(pipe, tokenFor(target), { msg_id: randomUUID(), from: `uds:${avatar.pipe}`, ...frame });
  };

  async function tellWatchers(avatar, state) {
    await Promise.all(avatar.watchers.splice(0).map(({ pipe, msgId }) => signal(avatar, pipe, {
      type: 'control', action: 'peer_idle_notice', orig_msg_id: msgId, state, finished_at: Date.now(),
    }).catch((error) => log('warn', `idle notice for ${avatar.id} not sent`, error))));
  }

  // --- what Claude sends to an avatar ----------------------------------------

  function receive(avatar, socket) {
    let buffer = '';
    let trusted = false;
    socket.setEncoding('utf8').on('error', () => {}).on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 8 * MAX_CHARS) return socket.destroy();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        let frame;
        try { frame = JSON.parse(line); } catch { return socket.destroy(); }
        if (!trusted && !WINDOWS && frame.type !== 'auth') trusted = true; // Claude relies on the folder's rights here and sends no key
        if (!trusted) {
          const given = Buffer.from(String(frame.token ?? ''));
          const expected = Buffer.from(avatar.token);
          trusted = frame.type === 'auth' && given.length === expected.length && timingSafeEqual(given, expected);
          if (!trusted) return socket.destroy();
        } else if (frame.type !== 'auth') handle(avatar, frame).catch((error) => log('error', `frame for ${avatar.id}`, error));
      }
      return undefined;
    });
  }

  async function handle(avatar, frame) {
    const pipe = typeof frame.from === 'string' && frame.from.startsWith('uds:') ? frame.from.slice(4) : null;
    const kind = frame.type === 'control' ? frame.action : frame.type;
    if (kind === 'user' && pipe && typeof frame.message?.content === 'string') return incoming(avatar, pipe, frame);
    if (kind === 'notify_when_idle' && pipe) return void avatar.watchers.push({ pipe, msgId: frame.msg_id });
    if (kind === 'peer_idle_notice') return idleWaits.get(frame.orig_msg_id)?.(frame.state);
    if (kind === 'peer_message_status' && frame.status === 'held') return core.messageStatus(frame.orig_msg_id, 'held', frame.reason);
    if (kind === 'peer_message_status' && ['expired', 'dropped'].includes(frame.status)) return core.messageStatus(frame.orig_msg_id, 'failed', frame.reason);
    strange.add(`${kind}${frame.status ? `/${frame.status}` : ''}`);
    return log('warn', `unknown frame: ${JSON.stringify({ ...frame, message: undefined })}`);
  }

  async function incoming(avatar, pipe, frame) {
    const refuse = (reason) => signal(avatar, pipe, {
      type: 'control', action: 'peer_message_status', status: 'expired', orig_msg_id: frame.msg_id, reason,
    });
    try {
      const sender = sessionAt(pipe);
      if (!sender) throw new Error(`no Claude session owns ${pipe}`);
      const message = await core.send({ from: sender.id, to: avatar.id, body: unwrap(frame.message.content) });
      origins.set(message.id, frame.msg_id);
      if (origins.size > 500) origins.delete(origins.keys().next().value);
      if (['held', 'failed'].includes(message.state)) await report(avatar, pipe, message);
    } catch (error) {
      log('warn', `message to ${avatar.id} refused`, error);
      await refuse(error.message);
    }
  }

  const report = (avatar, pipe, message) => signal(avatar, pipe, {
    type: 'control', action: 'peer_message_status', status: message.state === 'failed' ? 'expired' : 'held',
    orig_msg_id: origins.get(message.id), reason: message.detail,
  });

  // --- upkeep ---------------------------------------------------------------

  const unregistered = () => registry().filter((e) => e.sessionId && e.messagingSocketPath
    && store.session(`claude:${e.sessionId}`)?.status !== 'live');

  async function discover(entry) {
    if (await isOpen(entry.messagingSocketPath) !== true) return;
    const former = store.live().find((s) => s.agent === 'claude' && s.meta.pipe === entry.messagingSocketPath && s.nativeId !== entry.sessionId);
    adopt(entry, { continues: former?.nativeId });
  }

  /** Sessions without our hooks, such as those in safe mode. Ones with hooks get a few ticks to report how they began. */
  async function scan() {
    const now = new Map();
    await Promise.all(unregistered().map(async (entry) => {
      const ticks = (waiting.get(entry.sessionId) ?? 0) + 1;
      if (ticks > HOOK_GRACE) await discover(entry); else now.set(entry.sessionId, ticks);
    }));
    waiting = now;
  }

  async function tick() {
    await scan();
    for (const opening of avatars.values()) {
      const avatar = await opening.catch(() => null);
      const session = avatar && core.current(store.session(avatar.id));
      if (!session) continue;
      showAvatar(avatar, session);
      if (session.activity === 'idle') await tellWatchers(avatar, 'idle');
    }
    for (const [id, look] of unread) {
      if (inTranscript(id, look)) { unread.delete(id); core.messageStatus(id, 'confirmed'); continue; }
      const session = store.session(look.session);
      if (session?.status === 'live') continue;
      const next = session && core.current(session);
      if (next?.status === 'live' && next.meta.transcript) unread.set(id, { session: next.id, file: next.meta.transcript, offset: 0 });
      else { unread.delete(id); core.messageStatus(id, 'failed', new BridgeError(`the recipient did not read it: ${ENDED}`)); }
    }
  }

  /**
   * A message is in Claude's context once the transcript has it as a prompt (idle) or as an attachment (mid-turn).
   * A `queue-operation` record only says it arrived.
   */
  function inTranscript(id, look) {
    let fd;
    try { fd = openSync(look.file, 'r'); } catch { return false; }
    try {
      const { size } = fstatSync(fd);
      if (size <= look.offset) return false;
      const chunk = Buffer.alloc(size - look.offset);
      const text = chunk.toString('utf8', 0, readSync(fd, chunk, 0, chunk.length, look.offset));
      const end = text.lastIndexOf('\n') + 1;
      look.offset += Buffer.byteLength(text.slice(0, end));
      return text.slice(0, end).split('\n').some((line) => {
        if (!line.includes(id)) return false;
        const record = JSON.parse(line);
        return (record.origin ?? record.attachment?.origin)?.msg_id === id;
      });
    } finally { closeSync(fd); }
  }

  // --- launch ---------------------------------------------------------------

  /** The registry entry of a session once it takes messages, or null if it does not within `timeout`. */
  async function inbox(nativeId, timeout, failed) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const reason = failed();
      if (reason) throw new NeedsUser(`Claude did not start: ${reason}`);
      const entry = registry().find((e) => e.sessionId === nativeId);
      if (entry?.messagingSocketPath && await isOpen(entry.messagingSocketPath)) return entry;
      await sleep(100);
    }
    return null;
  }

  // --- the adapter ------------------------------------------------------------

  const adapter = {
    agent: 'claude',

    async start() {
      for (const [slot, { pid, pipe }] of kv.entries('avatar:')) {
        if (pid) removeFiles(pid, pipe);
        kv.set(slot, { pipe });
      }
      await Promise.all(unregistered().map(discover));
      const loop = async () => {
        try { await tick(); } catch (error) { log('error', 'upkeep failed', error); }
        if (timer !== null) timer = setTimeout(loop, config.claude?.tick ?? TICK).unref();
      };
      timer = setTimeout(loop, config.claude?.tick ?? TICK).unref();
    },

    async stop() {
      clearTimeout(timer);
      timer = null;
      await Promise.all([...avatars.keys()].map(closeAvatar));
      for (const child of headless.values()) child.stdin.end();
    },

    async onHook({ event, payload, env }) {
      const nativeId = payload.session_id;
      const id = `claude:${nativeId}`;
      const pipe = env.CLAUDE_CODE_MESSAGING_SOCKET;
      if (pipe && env.CLAUDE_CODE_MESSAGING_TOKEN) tokens.set(pipe, env.CLAUDE_CODE_MESSAGING_TOKEN);
      const entry = entryOf(env.CLAUDE_PID);
      const seen = (extra) => {
        core.upsertSession({
          agent: 'claude', nativeId, name: entry?.name, cwd: payload.cwd, pid: Number(env.CLAUDE_PID) || undefined,
          meta: {
            transcript: payload.transcript_path, ...(pipe && { pipe }),
            ...(payload.permission_mode && { permissionMode: payload.permission_mode }),
          },
          ...extra,
        });
      };

      switch (event) {
        case 'SessionStart': {
          const former = pipe && formerlyAt(pipe, nativeId);
          const cleared = payload.source === 'clear';
          seen({
            activity: entry?.status,
            continues: cleared ? former?.nativeId : undefined,
            parent: payload.source === 'fork' && former ? { id: former.id, kind: 'forked' } : undefined,
          });
          if (former && !cleared) core.endSession(former.id, payload.source);
          break;
        }
        case 'SessionEnd':
          // After /clear the successor's SessionStart ends this one, which keeps its address alive in between.
          if (payload.reason !== 'clear') core.endSession(id, payload.reason);
          break;
        case 'UserPromptSubmit':
          seen({ activity: 'busy' });
          break;
        case 'SubagentStart':
          if (!payload.agent_type) break;
          seen();
          core.upsertSession({
            agent: 'claude', nativeId: payload.agent_id, kind: 'subagent', name: payload.agent_type, cwd: payload.cwd,
            activity: 'busy', parent: { id, kind: 'subagent' },
          });
          break;
        case 'SubagentStop':
          // Claude also reports helpers of its own here, which never had a start.
          core.endSession(`claude:${payload.agent_id}`, 'finished');
          break;
        case 'PreToolUse':
          // Only for our own dispatch tool: the mode may have changed since the prompt.
          seen();
          break;
        case 'PostToolUse':
          recordNativeSend(id, payload);
          break;
        case 'Stop': {
          seen();
          const tasks = payload.background_tasks ?? [];
          const endless = tasks.filter((t) => t.type === 'shell' || t.type === 'monitor');
          if (tasks.length > endless.length) { core.setActivity(id, 'idle'); break; }
          const running = endless.map((t) => `\n(still running in the background: ${t.command ?? t.description})`).join('');
          finished(id, `${payload.last_assistant_message ?? ''}${running}`);
          break;
        }
        case 'StopFailure':
          finished(id, `(the turn failed: ${payload.error}) ${payload.last_assistant_message ?? ''}`);
          break;
        default:
      }
    },

    async identify({ env }) {
      const pipe = env.CLAUDE_CODE_MESSAGING_SOCKET;
      return (pipe && sessionAt(pipe)?.id) || null;
    },

    async check(session) {
      const { pipe } = session.meta;
      if (!pipe) return { alive: null };
      const open = await isOpen(pipe);
      if (!open) return { alive: open };
      const entry = entryAt(pipe);
      if (!entry?.sessionId) return { alive: true };
      if (entry.sessionId !== session.nativeId) return { alive: false };
      return { alive: true, activity: entry.status, name: entry.name };
    },

    async deliver(session, message, sender) {
      const { pipe, transcript } = session.meta;
      if (session.status !== 'live') throw new BridgeError(ENDED);
      if (!pipe) throw new Error('that session has no inbox');
      if (message.body.length > MAX_CHARS) throw new BridgeError(`the message is ${message.body.length} characters; Claude takes about ${MAX_CHARS}`);
      const from = sender.agent === 'claude'
        ? { pipe: sender.meta.pipe, name: sender.name ?? sender.nativeId.slice(0, 8) }
        : { pipe: (await avatarFor(sender)).pipe, name: avatarName(sender) };
      const look = transcript && { session: session.id, file: transcript, offset: sizeOf(transcript) };
      try {
        await post(pipe, tokenFor(session), {
          msg_id: message.id, type: 'user', message: { role: 'user', content: wrap(from.pipe, from.name, message.body) },
          priority: 'next', from: `uds:${from.pipe}`,
        });
      } catch (error) {
        if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
        core.endSession(session.id, 'gone');
        throw new BridgeError(ENDED);
      }
      if (look) unread.set(message.id, look);
      return { state: 'sent' };
    },

    async syncAvatars(foreign) {
      if (!existsSync(CLAUDE)) return; // no Claude Code here
      mkdirSync(SESSIONS, { recursive: true, mode: 0o700 });
      const wanted = new Set(foreign.map((s) => s.lineage));
      await Promise.all([...avatars.keys()].filter((lineage) => !wanted.has(lineage)).map(closeAvatar));
      await Promise.all(foreign.map(avatarFor));
    },

    async launch({ cwd: folder, model, effort, name, visible, parent }) {
      // Claude keys trust by the path as spelled, so `c:\x` and `C:\x` would count as two folders.
      const cwd = realpathSync.native(folder);
      const nativeId = randomUUID();
      // Nobody may be there to approve the first message, and it comes from the session that asked for this one.
      const settings = join(config.home, 'claude-dispatch.json');
      writeFileSync(settings, '{"crossSessionInbound":"accept"}');
      // Never more rights than the session that asked. Without its mode, the one that asks for everything.
      const mode = parent?.meta.permissionMode ?? 'default';
      const args = [
        '--session-id', nativeId, '--settings', settings, '--permission-mode', mode,
        ...(name ? ['--name', name] : []), ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),
        ...(config.claude?.args ?? []),
      ];
      const command = config.claude?.command ?? 'claude';
      const options = { cwd, env: cleanEnv(), windowsHide: true };

      if (visible) {
        // The user wants no trust prompt for folders work is dispatched to. Failing that, the window asks and the task waits.
        try {
          const marked = await trustFolder(cwd);
          if (marked) log('info', `marked ${marked} as trusted for a dispatched session`);
        } catch (error) { log('warn', `could not mark ${cwd} as trusted`, error); }
        await openTerminal({ title: name || 'claude', command, args, cwd, config });
        const entry = await inbox(nativeId, 20_000, () => null);
        if (!entry) {
          throw new NeedsUser('the new Claude window opened but is waiting at a prompt, so it did not get its task. '
            + 'Once the prompt is answered, the session shows up in list_sessions and the task can be sent to it');
        }
        return { nativeId, pid: entry.pid, meta: { pipe: entry.messagingSocketPath, transcript: transcriptOf(entry) } };
      }

      const child = spawn(command, [
        '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none', ...args,
      ], { ...options, stdio: ['pipe', 'ignore', 'pipe'] });
      let failure;
      let complaint = '';
      child.stderr.setEncoding('utf8').on('data', (text) => { complaint = (complaint + text).slice(-500); });
      child.stdin.on('error', () => {});
      child.once('error', (error) => { failure = error.message; });
      child.once('exit', (code) => {
        failure ??= `exit code ${code} ${complaint}`;
        headless.delete(nativeId);
        core.endSession(`claude:${nativeId}`, 'exited');
      });
      headless.set(nativeId, child);
      const entry = await inbox(nativeId, 45_000, () => failure ?? null);
      if (!entry) { child.kill(); throw new NeedsUser('Claude was started but opened no inbox'); }
      return { nativeId, pid: child.pid, meta: { pipe: entry.messagingSocketPath, transcript: transcriptOf(entry) } };
    },

    async interrupt(session) {
      const child = headless.get(session.nativeId);
      if (!child) throw new NeedsUser('only its own window can interrupt that Claude session: press Esc there. The bridge can interrupt just the ones it started without a window');
      child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } })}\n`);
    },

    async notify(session, { message, recipient }) {
      if (recipient.agent === 'claude') return;
      const avatar = await avatarFor(recipient);
      if (origins.has(message.id)) return void await report(avatar, session.meta.pipe, message);
      const text = `[agent-bridge] Your message to ${recipient.id} is ${message.state}: ${message.detail ?? 'no reason given'}\nIt began: ${message.body.slice(0, 200)}`;
      await signal(avatar, session.meta.pipe, {
        type: 'user', message: { role: 'user', content: wrap(avatar.pipe, avatarName(recipient), text) }, priority: 'next',
      });
    },

    /** Ask a Claude session, as `watcher`, to say when it is next idle. Costs it no turn. Resolves with 'idle' or how it ended. */
    async watchIdle(session, watcher) {
      const avatar = await avatarFor(watcher);
      const id = randomUUID();
      const { promise, resolve } = Promise.withResolvers();
      idleWaits.set(id, resolve);
      promise.then(() => idleWaits.delete(id));
      await signal(avatar, session.meta.pipe, { msg_id: id, type: 'control', action: 'notify_when_idle' });
      return promise;
    },

    async health() {
      const problems = [];
      const live = registry();
      const noInbox = live.filter((e) => !e.sessionId || !e.messagingSocketPath);
      if (noInbox.length) problems.push(`${noInbox.length} session file(s) name no inbox`);
      for (const e of live.filter((x) => x.sessionId && x.messagingSocketPath)) {
        if (e.peerProtocol !== 1) problems.push(`${e.name ?? e.sessionId} (Claude ${e.version}) speaks peer protocol ${e.peerProtocol}, not 1`);
        if (!readJson(keyFile(e.pid, e.messagingSocketPath))?.peerToken) {
          problems.push(`${e.name ?? e.sessionId} (Claude ${e.version}) has no readable inbox key${tokens.has(e.messagingSocketPath) ? '; using its exported token' : ', so it cannot be messaged'}`);
        }
      }
      if (strange.size) problems.push(`Claude sent frames this bridge does not know: ${[...strange].join(', ')}`);
      return problems.length ? { ok: true, degraded: problems.join('; ') } : { ok: true };
    },
  };

  const finished = (id, text) => { core.turnEnded(id, { text }).catch((error) => log('error', `${id}: end of turn`, error)); };

  /** Claude-to-Claude messages bypass the bridge; note them so that the graph and `hasReplied` know. */
  function recordNativeSend(from, { tool_input: input, tool_response: response }) {
    const text = typeof response === 'string' ? response : JSON.stringify(response ?? '');
    const id = /msg_id\\*":\\*"([0-9a-f-]{36})/.exec(text)?.[1];
    if (!id || typeof input?.to !== 'string') return;
    const hits = registry().filter((e) => e.sessionId && (input.to === `uds:${e.messagingSocketPath}` || input.to === e.name));
    if (hits.length !== 1) return;
    const to = adopt(hits[0]);
    if (to.id !== from) core.recordMessage({ id, from, to: to.id, body: input.message });
  }

  return adapter;
}
