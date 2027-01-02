// Claude Code sessions find each other through <config>/sessions/<pid>.json and talk in JSON lines over one local socket each:
// a named pipe on Windows, a Unix socket elsewhere. Anthropic documents only the socket and its exported token. The registry,
// the .key files and the control frames were observed on 2.1.358 on Windows, Linux and macOS, so health() checks that they
// still look the same.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanEnv } from '../client.mjs';
import { BridgeError, NeedsUser, labelOf, mustBeShort, noticeOf, oneLine } from '../core.mjs';
import { trustFolder } from './claude-trust.mjs';
import { MARK, Registry, claudeFolders, claudeProgram, envFor, settingsFile } from './claude-registry.mjs';
import { endProgram } from '../end-program.mjs';
import { checkArgs, checkMode, modeFrom } from '../launch-options.mjs';
import { openTerminal } from '../terminal.mjs';
import { say } from '../text.mjs';

const WINDOWS = process.platform === 'win32';
const TICK = 1000;
const HOOK_GRACE = 3;
const MAX_CHARS = 900_000;
const MODES = ['default', 'manual', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'];
/** Claude takes any other word without complaint, and ignores it. */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** What a dispatched session needs in order to answer: Claude's own tool, and those of the plugin that change nothing. */
const ANSWERING = ['SendMessage', ...['send_message', 'list_sessions', 'session_graph'].map((tool) => `mcp__plugin_agent-bridge_agent-bridge__${tool}`)];
const RESERVED = /^(--(session-id|resume|continue|print|input-format|output-format|settings|permission-mode|(allow-)?dangerously-skip-permissions|model|effort|name)|-[rcpn])(=|$)/;

const sizeOf = (file) => { try { return statSync(file).size; } catch { return 0; } };

/** Where a pid is valid. Claude sees sessions that do not say so too, and Linux builds it from ids that are better not guessed. */
const PID_DOMAIN = WINDOWS ? `win32:${hostname().toLowerCase()}` : process.platform === 'darwin' ? 'darwin' : undefined;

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

const transcriptOf = ({ cwd, sessionId, folder }) => cwd && join(folder, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);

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

const wrap = (pipe, name, body) => `<cross-session-message from="uds:${pipe}" from-name="${oneLine(name)}">\n${
  body.replaceAll('</cross-session-message', '<\\/cross-session-message')}\n</cross-session-message>`;
const unwrap = (content) => /^<cross-session-message[^\n]*>\n([\s\S]*)\n<\/cross-session-message>$/.exec(content)?.[1] ?? content;


/** By then a hook that belongs to a change of status has come. */
const HOOK_DELAY = 4000;

export default function create({ core, log, config, kv }) {
  const { store } = core;
  const registry = new Registry(claudeFolders({ dirs: config.claude?.dirs }));
  const avatars = new Map(); // lineage -> Promise<avatar>
  const owners = new Map(); // pipe of an avatar -> lineage
  const tokens = new Map(); // pipe -> the token Claude exports to its hooks; memory only
  const headless = new Map(); // native id -> child process
  const ends = new Map(); // session -> when a hook last told the end of a turn
  const answers = new Map(); // id of a request to a headless session -> resolve
  let mirrored = new Map(); // where a session shows although it belongs to another account: folder and pid -> { folder, pid, pipe, text }
  const unread = new Map(kv.entries('unread:').map(([slot, look]) => [slot.slice('unread:'.length), look])); // message id -> where in the recipient's transcript to look for it
  const origins = new Map(); // message id -> the id Claude gave a message it sent to an avatar
  const idleWaits = new Map(); // subscription id -> resolve
  const strange = new Set();
  let waiting = new Map(); // native id of an unregistered session -> ticks seen
  let timer;

  const sessionAt = (pipe) => {
    const entry = registry.at(pipe);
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
      meta: { pipe: entry.messagingSocketPath, folder: known?.meta.folder ?? entry.folder, transcript: known?.meta.transcript ?? transcriptOf(entry) }, ...extra,
    });
  }

  const tokenFor = ({ meta: { pipe } }) => {
    const entry = registry.at(pipe);
    const token = (entry && registry.key(entry)?.peerToken) ?? tokens.get(pipe);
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
    showAvatar(avatar, session);
    return avatar;
  }

  function showAvatar(avatar, session) {
    if (avatar.closed) return;
    avatar.id = session.id;
    const { pid } = avatar.holder;
    const entry = {
      pid, sessionId: session.nativeId, cwd: session.cwd ?? undefined, startedAt: session.createdAt,
      peerProtocol: 1, peerFeatures: ['notify_idle'], kind: 'interactive', pidDomain: PID_DOMAIN, messagingSocketPath: avatar.pipe,
      name: labelOf(session), nameSource: 'user', status: session.activity === 'unknown' ? undefined : session.activity,
    };
    const text = JSON.stringify(entry);
    for (const folder of registry.present()) {
      if (text !== avatar.shown || !registry.shows(folder, pid)) registry.show(folder, entry, { peerToken: avatar.token, pidDomain: PID_DOMAIN });
    }
    avatar.shown = text;
  }

  /** Show the sessions of every account to the others. They then talk to each other directly, as sessions of one account do. */
  function mirror() {
    const wanted = new Map();
    if (registry.present().length > 1) {
      for (const { folder: home, ...entry } of registry.entries()) {
        if (store.session(`claude:${entry.sessionId}`)?.status !== 'live' || !entry.messagingSocketPath) continue;
        for (const folder of registry.present()) {
          if (folder !== home) wanted.set(`${folder}|${entry.pid}`, { folder, home, entry, pid: entry.pid, pipe: entry.messagingSocketPath, text: JSON.stringify(entry) });
        }
      }
    }
    const gone = [...mirrored].filter(([place]) => !wanted.has(place));
    if (gone.length || wanted.size !== mirrored.size) kv.set('mirrors', [...wanted.values()].map(({ folder, pid, pipe }) => ({ folder, pid, pipe })));
    for (const [, { folder, pid, pipe }] of gone) registry.hide(folder, pid, pipe);
    for (const [place, { folder, home, entry, text }] of wanted) {
      if (mirrored.get(place)?.text !== text || !registry.shows(folder, entry.pid)) registry.show(folder, entry, registry.key({ ...entry, folder: home }));
    }
    mirrored = wanted;
  }

  async function avatarFor(session) {
    let opening = avatars.get(session.lineage);
    if (!opening) {
      opening = openAvatar(session);
      avatars.set(session.lineage, opening);
      opening.then(({ pipe }) => owners.set(pipe, session.lineage), () => avatars.delete(session.lineage));
      return opening;
    }
    const avatar = await opening;
    showAvatar(avatar, session);
    return avatar;
  }

  /** Whose address "uds:<pipe>" is: that of a session elsewhere, or of one of Claude's own. */
  function lineageAt(address) {
    if (address.length < 16) return undefined; // small models shorten it, but never to less than its random part
    const pipes = [...owners, ...store.live().filter((s) => s.agent === 'claude' && s.meta.pipe).map((s) => [s.meta.pipe, s.lineage])];
    return pipes.find(([pipe]) => `uds:${pipe}`.endsWith(address))?.[1];
  }

  const removeFiles = (pid, pipe) => { for (const folder of registry.folders) registry.hide(folder, pid, pipe); };

  async function closeAvatar(lineage) {
    const opening = avatars.get(lineage);
    avatars.delete(lineage);
    const avatar = await opening?.catch(() => null);
    if (!avatar || avatar.closed) return;
    owners.delete(avatar.pipe);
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
    if (kind === 'peer_message_status' && frame.status === 'expired') return core.messageStatus(frame.orig_msg_id, 'failed', frame.reason);
    if (kind === 'peer_message_status' && frame.status === 'dropped') return core.messageStatus(frame.orig_msg_id, 'failed', new BridgeError(say('claude dropped', { reason: frame.reason ?? '' })));
    strange.add(`${kind}${frame.status ? `/${frame.status}` : ''}`);
    return log('warn', `unknown frame: ${JSON.stringify({ ...frame, message: undefined })}`);
  }

  async function incoming(avatar, pipe, frame) {
    const body = unwrap(frame.message.content);
    try {
      const sender = sessionAt(pipe);
      if (!sender) throw new Error(`no Claude session owns ${pipe}`);
      const message = await core.send({ from: sender.id, to: avatar.id, body });
      origins.set(message.id, frame.msg_id);
      if (origins.size > 500) origins.delete(origins.keys().next().value);
      if (core.isNews(message)) await report(avatar, pipe, message);
    } catch (error) {
      log('warn', `message to ${avatar.id} refused`, error);
      await tell(avatar, pipe, { state: 'failed', detail: error.message, body });
    }
  }

  /** What Claude makes of a message that "expired" is that nobody approved it, whatever reason is given. So the reason comes as a message. */
  const tell = (avatar, pipe, message) => {
    const to = store.session(avatar.id);
    return signal(avatar, pipe, { type: 'user', message: { role: 'user', content: wrap(avatar.pipe, to.agent === 'claude' ? to.name ?? to.nativeId.slice(0, 8) : labelOf(to), noticeOf(message, to)) }, priority: 'next' });
  };

  const report = (avatar, pipe, message) => (message.state === 'held'
    ? signal(avatar, pipe, { type: 'control', action: 'peer_message_status', status: 'held', orig_msg_id: origins.get(message.id), reason: message.detail })
    : tell(avatar, pipe, message));

  // --- upkeep ---------------------------------------------------------------

  function expect(id, look) { unread.set(id, look); kv.set(`unread:${id}`, look); }
  function forget(id) { unread.delete(id); kv.delete(`unread:${id}`); }

  const unregistered = () => registry.entries().filter((e) => e.sessionId && e.messagingSocketPath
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
    mirror();
    for (const opening of avatars.values()) {
      const avatar = await opening.catch(() => null);
      const session = avatar && core.current(store.session(avatar.id));
      if (!session) continue;
      showAvatar(avatar, session);
      if (session.activity === 'idle') await tellWatchers(avatar, 'idle');
    }
    for (const [id, look] of unread) {
      if (inTranscript(id, look)) { forget(id); core.messageStatus(id, 'confirmed'); continue; }
      const session = store.session(look.session);
      if (session?.status === 'live') continue;
      const next = session && core.current(session);
      if (next?.status === 'live' && next.meta.transcript) expect(id, { session: next.id, file: next.meta.transcript, offset: 0 });
      else { forget(id); core.messageStatus(id, 'failed', new BridgeError(say('not read', { reason: say('it ended') }))); }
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
      const entry = registry.entries().find((e) => e.sessionId === nativeId);
      if (entry?.messagingSocketPath && await isOpen(entry.messagingSocketPath)) return entry;
      await sleep(100);
    }
    return null;
  }

  const checkEffort = (effort) => {
    if (effort && !EFFORTS.includes(effort)) throw new BridgeError(`Claude has no effort "${effort}". It has: ${EFFORTS.join(', ')}`);
  };

  /** Ask something of a session without a window, the way the Agent SDK does. */
  async function request(child, body) {
    const id = randomUUID();
    const { promise, resolve } = Promise.withResolvers();
    answers.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request: body })}\n`);
    try {
      const answer = await Promise.race([promise, sleep(10_000, null, { ref: false })]);
      if (!answer) throw new Error(`Claude did not answer ${body.subtype}`);
      if (answer.subtype === 'error') throw new BridgeError(say('refused', { agent: 'Claude', reason: answer.error }));
    } finally { answers.delete(id); }
  }

  // --- the adapter ------------------------------------------------------------

  const adapter = {
    agent: 'claude',
    lineageAt,

    async start() {
      for (const { folder, pid, pipe } of kv.get('mirrors') ?? []) registry.hide(folder, pid, pipe);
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
      for (const { folder, pid, pipe } of mirrored.values()) registry.hide(folder, pid, pipe);
      mirrored.clear();
      for (const child of headless.values()) child.stdin.end();
    },

    async onHook({ event, payload, env }) {
      const nativeId = payload.session_id;
      const id = `claude:${nativeId}`;
      const pipe = env.CLAUDE_CODE_MESSAGING_SOCKET;
      if (pipe && env.CLAUDE_CODE_MESSAGING_TOKEN) tokens.set(pipe, env.CLAUDE_CODE_MESSAGING_TOKEN);
      if (env.CLAUDE_CONFIG_DIR) registry.add(env.CLAUDE_CONFIG_DIR);
      const entry = registry.of(env.CLAUDE_PID);
      const folder = env.CLAUDE_CONFIG_DIR ?? entry?.folder;
      const seen = (extra) => {
        core.upsertSession({
          agent: 'claude', nativeId, name: entry?.name, alias: env.AGENT_BRIDGE_PEER, cwd: payload.cwd, pid: Number(env.CLAUDE_PID) || undefined,
          meta: {
            transcript: payload.transcript_path, ...(pipe && { pipe }), ...(folder && { folder }),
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
          // For our own dispatch tool: the mode may have changed since the prompt.
          seen();
          return payload.tool_name === 'SendMessage' ? refuseLong(id, payload) : undefined;
        case 'PostToolUse':
          return recordNativeSend(id, payload) ?? await correctAddress(id, payload);
        case 'Stop': {
          seen();
          ends.set(id, Date.now());
          noteFork(id, payload.transcript_path);
          const tasks = payload.background_tasks ?? [];
          const endless = tasks.filter((t) => t.type === 'shell' || t.type === 'monitor');
          if (tasks.length > endless.length) { core.setActivity(id, 'idle'); break; }
          const running = endless.map((t) => `\n(still running in the background: ${t.command ?? t.description})`).join('');
          finished(id, `${payload.last_assistant_message ?? ''}${running}`);
          break;
        }
        case 'StopFailure':
          ends.set(id, Date.now());
          finished(id, `${say('turn failed', { reason: payload.error })} ${payload.last_assistant_message ?? ''}`);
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
      const entry = registry.at(pipe);
      if (!entry?.sessionId) return { alive: true };
      if (entry.sessionId !== session.nativeId) return { alive: false };
      if (entry.status === 'idle' && session.activity === 'busy') stopped(session.id);
      return { alive: true, activity: entry.status, name: entry.name };
    },

    /** Ids of the messages this session has been handed but not read. */
    unread(session) {
      const mine = [...unread].filter(([, look]) => look.session === session.id);
      return mine.filter(([id, look]) => {
        if (!inTranscript(id, look)) return true;
        forget(id);
        core.messageStatus(id, 'confirmed');
        return false;
      }).map(([id]) => id);
    },

    async deliver(session, message, sender) {
      const { pipe, transcript } = session.meta;
      if (session.status !== 'live') throw new BridgeError(say('it ended'));
      if (!pipe) throw new Error('that session has no inbox');
      if (message.body.length > MAX_CHARS) throw new BridgeError(say('too long', { length: message.body.length, max: MAX_CHARS }));
      const from = sender.agent === 'claude'
        ? { pipe: sender.meta.pipe, name: sender.name ?? sender.nativeId.slice(0, 8) }
        : { pipe: (await avatarFor(sender)).pipe, name: labelOf(sender) };
      const look = transcript && { session: session.id, file: transcript, offset: sizeOf(transcript) };
      try {
        await post(pipe, tokenFor(session), {
          msg_id: message.id, type: 'user', message: { role: 'user', content: wrap(from.pipe, from.name, message.body) },
          priority: 'next', from: `uds:${from.pipe}`,
        });
      } catch (error) {
        if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
        core.endSession(session.id, 'gone');
        throw new BridgeError(say('it ended'));
      }
      if (look) expect(message.id, look);
      return { state: 'sent' };
    },

    async syncAvatars(foreign) {
      if (!registry.present().length) return; // no Claude Code here
      for (const folder of registry.present()) mkdirSync(join(folder, 'sessions'), { recursive: true, mode: 0o700 });
      const wanted = new Set(foreign.map((s) => s.lineage));
      await Promise.all([...avatars.keys()].filter((lineage) => !wanted.has(lineage)).map(closeAvatar));
      await Promise.all(foreign.map(avatarFor));
    },

    async launch({ cwd: where, model, effort, name, visible, parent, permissionMode, args: extra }) {
      checkMode(permissionMode, { agent: 'Claude Code', modes: MODES, parent });
      checkEffort(effort);
      checkArgs(extra, { reserved: RESERVED });
      let cwd;
      // Claude keys trust by the path as spelled, so `c:\x` and `C:\x` would count as two folders.
      try { cwd = realpathSync.native(where); } catch { throw new BridgeError(say('not a folder', { folder: where })); }
      const nativeId = randomUUID();
      const account = (parent?.agent === 'claude' && parent.meta.folder) || registry.folders[0];
      // Nobody may be there to approve the first message or the answer, and both concern the session that asked for this one.
      const settings = join(config.home, 'claude-dispatch.json');
      writeFileSync(settings, JSON.stringify({ crossSessionInbound: 'accept', permissions: { allow: ANSWERING } }));
      const mode = permissionMode ?? modeFrom(parent, 'claude');
      const args = [
        '--session-id', nativeId, '--settings', settings, ...(mode ? ['--permission-mode', mode] : []),
        ...(name ? ['--name', name] : []), ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),
        ...(config.claude?.args ?? []), ...(extra ?? []),
      ];
      const command = config.claude?.command ?? claudeProgram();
      const env = envFor(account, cleanEnv());
      const started = (entry, pid) => ({ nativeId, pid, meta: { pipe: entry.messagingSocketPath, folder: account, ...(mode && { permissionMode: mode }), transcript: transcriptOf(entry) } });

      if (visible) {
        // The user wants no trust prompt for folders work is dispatched to. Failing that, the window asks and the task waits.
        try {
          const marked = await trustFolder(cwd, settingsFile(account));
          if (marked) log('info', `marked ${marked} as trusted for a dispatched session`);
        } catch (error) { log('warn', `could not mark ${cwd} as trusted`, error); }
        await openTerminal({ title: name || 'claude', command, args, cwd, env, config });
        const entry = await inbox(nativeId, 20_000, () => null);
        if (!entry) {
          throw new NeedsUser(say('claude at prompt'));
        }
        return started(entry, entry.pid);
      }

      const child = spawn(command, [
        '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none', ...args,
      ], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let failure;
      let complaint = '';
      child.stderr.setEncoding('utf8').on('data', (text) => { complaint = (complaint + text).slice(-500); });
      createInterface({ input: child.stdout }).on('line', (line) => {
        if (!line.startsWith('{"type":"control_response"')) return;
        const { response } = JSON.parse(line);
        answers.get(response.request_id)?.(response);
      });
      child.stdin.on('error', () => {});
      child.once('error', (error) => { failure = error.message; });
      child.once('exit', (code) => {
        failure ??= `exit code ${code} ${complaint}`;
        headless.delete(nativeId);
        core.endSession(`claude:${nativeId}`, 'exited');
      });
      headless.set(nativeId, child);
      const entry = await inbox(nativeId, 45_000, () => failure ?? null);
      if (!entry) { child.kill(); throw new NeedsUser(say('claude no inbox')); }
      return started(entry, child.pid);
    },

    async interrupt(session) {
      const child = headless.get(session.nativeId);
      if (!child) throw new NeedsUser(say('claude interrupt'));
      stopped(session.id);
      await request(child, { subtype: 'interrupt' });
    },

    async close(session) {
      const child = headless.get(session.nativeId);
      if (child) {
        const gone = once(child, 'exit').then(() => true);
        await Promise.race([request(child, { subtype: 'end_session', reason: 'closed through agent-bridge' }).catch(() => {}), gone]);
        if (await Promise.race([gone, sleep(5000)])) return;
        child.kill();
        await gone;
        return;
      }
      // The process id is worth nothing unless Claude still says that this session runs in it.
      const entry = registry.entries().find((e) => e.sessionId === session.nativeId);
      if (!entry) throw new NeedsUser(say('unknown process', { id: session.id }));
      await endProgram(entry.pid);
      for (const folder of registry.folders) registry.forget(folder, entry);
    },

    async setEngine(session, { model, effort }) {
      checkEffort(effort);
      const child = headless.get(session.nativeId);
      if (!child) throw new NeedsUser(say('claude sets model'));
      if (model) await request(child, { subtype: 'set_model', model });
      if (effort) await request(child, { subtype: 'apply_flag_settings', settings: { effortLevel: effort } });
    },

    async notify(session, { message, recipient }) {
      if (message.native) return; // Claude tells about these itself
      if (recipient.agent === 'claude') return void await tell({ id: recipient.id, pipe: recipient.meta.pipe }, session.meta.pipe, message);
      const avatar = await avatarFor(recipient);
      if (origins.has(message.id)) await report(avatar, session.meta.pipe, message);
      else await tell(avatar, session.meta.pipe, message);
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
      const live = registry.entries();
      const noInbox = live.filter((e) => !e.sessionId || !e.messagingSocketPath);
      if (noInbox.length) problems.push(`${noInbox.length} session file(s) name no inbox`);
      for (const e of live.filter((x) => x.sessionId && x.messagingSocketPath)) {
        if (e.peerProtocol !== 1) problems.push(`${e.name ?? e.sessionId} (Claude ${e.version}) speaks peer protocol ${e.peerProtocol}, not 1`);
        if (!registry.key(e)?.peerToken) {
          const { uid } = statSync(registry.entryFile(e.folder, e.pid), { throwIfNoEntry: false }) ?? {};
          problems.push(`${e.name ?? e.sessionId} (Claude ${e.version}) ${uid === undefined || WINDOWS || uid === process.getuid() ? 'has no readable inbox key' : `was started by another user (uid ${uid})`}${
            tokens.has(e.messagingSocketPath) ? '; using its exported token' : ', so it cannot be messaged'}`);
        }
      }
      if (strange.size) problems.push(`Claude sent frames this bridge does not know: ${[...strange].join(', ')}`);
      return problems.length ? { ok: true, degraded: problems.join('; ') } : { ok: true };
    },
  };

  /** Claude tells its hooks how a turn ends, but not that somebody interrupted it. */
  function stopped(id) {
    const since = core.workingSince.get(id);
    if (since === undefined) return;
    setTimeout(() => { if (!(ends.get(id) > since)) core.excuse(id, say('stopped unanswered'), since); }, HOOK_DELAY).unref();
  }

  const finished = (id, text) => { core.turnEnded(id, { text }).catch((error) => log('error', `${id}: end of turn`, error)); };

  /** A session opened with --fork-session starts like any other. Where it comes from is on record from its first prompt on. */
  const origined = new Set();
  function noteFork(id, transcript) {
    if (!transcript || origined.has(id)) return;
    origined.add(id);
    let file;
    try {
      file = openSync(transcript, 'r');
      const head = Buffer.alloc(262_144);
      const line = head.toString('utf8', 0, readSync(file, head)).split('\n').find((l) => l.startsWith('{"type":"derived-from"'));
      const origin = line && JSON.parse(line).sessions?.find((s) => s.via === 'fork');
      if (origin && store.session(`claude:${origin.id}`)) core.upsertSession({ agent: 'claude', nativeId: id.slice('claude:'.length), parent: { id: `claude:${origin.id}`, kind: 'forked' } });
    } catch (error) { log('warn', `${id}: could not tell where it comes from`, error); }
    finally { if (file !== undefined) closeSync(file); }
  }

  /** SendMessage says "sent" before the bridge sees the text, and between Claude sessions it never does. Subagents are reached by it, too; those are no concern of the bridge. */
  function refuseLong(id, { tool_input: input }) {
    if (typeof input?.message !== 'string' || typeof input.to !== 'string') return undefined;
    const outsider = owners.has(input.to.slice(4)) || store.live().some((s) => labelOf(s) === plain(input.to));
    if (!outsider && !sessionsNamed(input.to).length) return undefined;
    try { mustBeShort(store.session(id) ?? { agent: 'claude' }, input.message); return undefined; }
    catch (error) { return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: error.message } }; }
  }

  /** A name without what Claude adds to tell namesakes apart. */
  const plain = (to) => to.replace(/ \[[0-9a-f]{4,}\]$/, '');
  /** The Claude sessions that may be meant by `to`. */
  function sessionsNamed(to) {
    return registry.entries().filter((e) => e.sessionId && (to === `uds:${e.messagingSocketPath}` || plain(to) === e.name));
  }

  /** Claude-to-Claude messages bypass the bridge; note them so that the graph and `hasReplied` know. */
  function recordNativeSend(from, { tool_input: input, tool_response: response }) {
    const text = typeof response === 'string' ? response : JSON.stringify(response ?? '');
    const id = /msg_id\\*":\\*"([0-9a-f-]{36})/.exec(text)?.[1];
    if (!id || typeof input?.to !== 'string') return undefined;
    const hits = sessionsNamed(input.to);
    if (hits.length !== 1) return undefined;
    const to = adopt(hits[0]);
    if (to.id !== from) core.recordMessage({ id, from, to: to.id, body: input.message });
    return undefined;
  }

  /** SendMessage knows no ids of the bridge, and no names without the agent before them. Say what it takes for the session that was meant. */
  async function correctAddress(from, { tool_input: input, tool_response: response }) {
    if (!/success\\*":\s*false/.test(JSON.stringify(response ?? '')) || typeof input?.to !== 'string') return undefined;
    let to;
    try { to = core.resolve(input.to); } catch { return undefined; }
    if (to.status !== 'live' || to.id === from) return undefined;
    const pipe = to.agent === 'claude' ? to.meta.pipe : (await avatarFor(to)).pipe;
    if (!pipe) return undefined;
    const name = to.agent === 'claude' ? to.name ?? to.nativeId.slice(0, 8) : labelOf(to);
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: say('native address', { ref: input.to, name, address: `uds:${pipe}` }) } };
  }

  return adapter;
}
