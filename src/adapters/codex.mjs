// Codex sessions reach each other through the app-server they share: `turn/start` with a `toolOutput` puts a message in a
// thread's context as another session's, wakes an idle thread and joins a busy one. Windows opened by bin/codex.mjs share the
// server that codex-server.mjs keeps; a plain `codex` window runs alone, and Codex lets nobody else write to its thread.
// Observed on codex-cli 0.180.0.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cleanEnv } from '../client.mjs';
import { BridgeError, NeedsUser } from '../core.mjs';
import { CODEX_HOME, Rpc, ensureServer, findCodex, isServing, portOf } from './codex-server.mjs';
import { windowArgs } from './codex-window.mjs';
import { endProgram } from '../end-program.mjs';
import { checkArgs, checkMode } from '../launch-options.mjs';
import { openTerminal } from '../terminal.mjs';

const WINDOW = fileURLToPath(new URL('../../bin/codex.mjs', import.meta.url));
const LOCKS = join(CODEX_HOME, 'thread-writer-locks');
const TICK = 1000;
/** /clear opens the new thread and closes the old one within a few milliseconds; nothing else says that they belong together. */
const SWAP = 150;
/** A thread that left the server may keep its lock a moment longer, and reading the locks takes half a second on macOS. */
const LETTING_GO = 5000;
/** How long windows get to come back after the server restarted, and how long a message waits for one that has not yet. */
const RETURN = 60_000;
const PATIENCE = 20_000;
/** After this long without a thread, the server is stopped. `codex.emptyMs` in config.json overrides it. */
const EMPTY = 10 * 60_000;
/** A session without a window is unloaded after this long idle. A message loads it again. */
const DOZE = 30 * 60_000;
const PLAIN = 'unreachable: not opened through the bridge';
const MODES = ['read-only', 'workspace-write', 'danger-full-access'];
const RESERVED = /^(--(cd|model|sandbox|ask-for-approval|full-auto|yolo|dangerously-bypass-approvals-and-sandbox)|-[Cmsa])(=|$)|^((-c|--config)=?)?(sandbox_mode|approval_policy|default_permissions|permissions|model_reasoning_effort)\b/;
const AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };

const key = (path) => (process.platform === 'win32' ? path.toLowerCase() : path);
const activityOf = (status) => (status?.type === 'active' ? 'busy' : status?.type === 'idle' ? 'idle' : 'unknown');

/** The form Codex's own send_message_to_thread leaves in a thread. */
export function envelope(source, text) {
  const inert = (s) => s.replace(/<(?=\/?(codex_delegation|source_thread_id|input)>)/g, '&lt;');
  return `<codex_delegation>\n  <source_thread_id>${source}</source_thread_id>\n  <input>${inert(text)}</input>\n</codex_delegation>`;
}

/** What a thread may do in its current turn. Its window can change that at any time, and tells only the thread's own file. */
function modeIn(path) {
  let file;
  try {
    file = openSync(path, 'r');
    const { size } = fstatSync(file);
    const tail = Buffer.alloc(Math.min(size, 1_000_000));
    readSync(file, tail, 0, tail.length, size - tail.length);
    const turn = tail.toString('utf8').split('\n').findLast((line) => line.includes('"type":"turn_context"'));
    return turn && JSON.parse(turn).payload.sandbox_policy?.type;
  } catch { return undefined; }
  finally { if (file !== undefined) closeSync(file); }
}

/** Whether a lock file is held, in the way each system lets others see that without disturbing its holder. */
const heldOn = {
  /** Reading a held file fails. */
  async win32() {
    return (path) => {
      let file;
      try { file = openSync(path, 'r'); readSync(file, Buffer.alloc(1)); return false; }
      catch (error) { return error.code === 'EBUSY'; }
      finally { if (file !== undefined) closeSync(file); }
    };
  },
  async linux() {
    const inodes = new Set(readFileSync('/proc/locks', 'utf8').split('\n').map((line) => /FLOCK .* \w+:\w+:(\d+) /.exec(line)?.[1]));
    return (path) => { try { return inodes.has(String(statSync(path).ino)); } catch { return false; } };
  },
  /** Codex keeps the file open for exactly as long as it holds the lock. */
  async darwin() {
    const open = await new Promise((resolve) => { execFile('/usr/sbin/lsof', ['-Fn', '+d', LOCKS], { timeout: 5000 }, (_, out) => resolve(out ?? '')); });
    const names = new Set(open.split('\n').filter((line) => line.startsWith('n')).map((line) => basename(line)));
    return (path) => names.has(basename(path));
  },
};

/** Threads some process holds open. */
async function heldThreads() {
  let files = [];
  try { files = readdirSync(LOCKS).filter((f) => /^[\da-f-]{36}\.lock$/.test(f)); } catch { /* Codex has never run here */ }
  if (!files.length) return [];
  const held = await (heldOn[process.platform] ?? heldOn.linux)();
  return files.filter((f) => held(join(LOCKS, f))).map((f) => f.slice(0, -5));
}

export default function create({ core, log, config, kv, held: heldNow = heldThreads }) {
  const { store } = core;
  const idOf = (threadId) => `codex:${threadId}`;
  /** Threads the server has loaded: thread id -> { activity, name, cwd, since }. */
  const loaded = new Map();
  /** When threads left the server: thread id -> time. */
  const left = new Map();
  /** Threads that plain windows hold. */
  let plain = new Set();
  let unlisted = 0;
  let searched = false;
  const asked = new Set();
  /** New threads not registered yet, in case they turn out to replace another. */
  const arriving = new Map();
  /** What the launchers of windows said about the thread in them: thread id -> { pid, alias }. */
  const windows = new Map();
  /** Windows the bridge opened: tag -> resolve. */
  const awaited = new Map();
  /** Messages handed over but not seen in the thread yet: thread id -> [{ id, output }]. */
  const unread = new Map();
  let rpc = null;
  let connecting = null;
  /** Until then, a session the server does not have may only be reconnecting. */
  let returning = Date.now() + RETURN;
  let emptySince = null;
  let fault = null;
  let timer;
  let ticking = false;
  let trouble = null;
  let ticks = 0;
  let stopped = false;

  const isLive = (threadId) => store.session(idOf(threadId))?.status === 'live';
  const dozers = () => store.live().filter((s) => s.agent === 'codex' && s.meta.headless);

  // --- the server ---------------------------------------------------------

  /** A connection to the server, which is started if it is not running. */
  function connect() {
    if (rpc) return Promise.resolve(rpc);
    connecting ??= open().finally(() => { connecting = null; });
    return connecting;
  }

  async function open() {
    await ensureServer(config);
    const fresh = await Rpc.open(config, { onNotice, onClose });
    rpc = fresh;
    emptySince = null;
    const { process: server } = await rpc.call('server/diagnostics');
    returning = kv.get('server') === server.id ? 0 : Date.now() + RETURN;
    kv.set('server', server.id);
    for (const threadId of await loadedIds()) await look(threadId);
    for (const session of dozers()) {
      if (!loaded.has(session.nativeId)) await wake(session).catch((error) => { log('warn', `could not reopen ${session.id}`, error); core.endSession(session.id, 'lost'); });
    }
    return rpc;
  }

  function onClose() {
    rpc = null;
    returning = Date.now() + RETURN;
    loaded.clear();
    for (const { timer: wait } of arriving.values()) clearTimeout(wait);
    arriving.clear();
    if (!stopped) log('warn', 'lost the shared Codex server');
  }

  async function loadedIds() {
    const ids = [];
    let cursor;
    do {
      const page = await rpc.call('thread/loaded/list', { cursor });
      ids.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return ids;
  }

  /** Nothing uses the server: no thread is open. A window still at a menu reconnects, and its launcher starts a new server. */
  async function retireServer() {
    const { process: server } = await rpc.call('server/diagnostics');
    if ((await loadedIds()).length) return;
    log('info', `stopping the shared Codex server (${server.id}): no session is open`);
    process.kill(server.id);
  }

  const outdated = () => { try { return rpc && rpc.version !== findCodex().version; } catch { return false; } };

  // --- sessions -----------------------------------------------------------

  function onNotice(method, params) {
    const threadId = params.threadId ?? params.thread?.id;
    if (method === 'thread/started') started(params.thread);
    // A thread that is deleted or archived while open is unloaded without a word about closing.
    else if (/^thread\/(closed|deleted|archived)$/.test(method)) closed(threadId);
    else if (method === 'thread/name/updated') {
      const seen = loaded.get(threadId);
      if (seen) seen.name = params.threadName;
      if (isLive(threadId)) register({ ...seen, id: threadId });
    }
    else if (method === 'thread/status/changed' && params.status.type !== 'notLoaded') {
      const seen = loaded.get(threadId);
      if (seen) changed(threadId, seen, activityOf(params.status));
      // A reopened thread is announced by its status alone.
      else if (!arriving.has(threadId)) look(threadId).catch((error) => log('warn', `could not read thread ${threadId}`, error));
    }
  }

  function changed(threadId, seen, activity) {
    const finished = seen.activity === 'busy' && activity === 'idle';
    seen.activity = activity;
    seen.since = Date.now();
    if (!isLive(threadId)) return;
    core.setActivity(idOf(threadId), activity);
    if (finished) turnEnded(threadId).catch((error) => log('warn', `turn of ${threadId}`, error));
  }

  async function turnEnded(threadId) {
    if (!store.parentOf(idOf(threadId), 'dispatched')) return;
    const { data: [turn] } = await rpc.call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'full' });
    const text = turn?.error ? `(the turn failed: ${turn.error.message})` : turn?.items.findLast((item) => item.type === 'agentMessage')?.text;
    await core.turnEnded(idOf(threadId), { text });
  }

  const look = async (threadId) => {
    const { thread } = await rpc.call('thread/read', { threadId });
    if (thread.status.type !== 'notLoaded') { note(thread); register(thread); }
    return thread;
  };

  const note = (thread) => {
    loaded.set(thread.id, { activity: activityOf(thread.status), name: thread.name, cwd: thread.cwd, since: Date.now(), hidden: isHidden(thread), path: thread.path });
  };

  /** Threads Codex opens for itself, such as the one that names a session. */
  const isHidden = (thread) => thread.ephemeral || (typeof thread.source === 'object' && !thread.source.subAgent?.thread_spawn);

  function started(thread) {
    note(thread);
    if (isHidden(thread)) return;
    awaited.get(thread.threadSource)?.(thread);
    if (thread.parentThreadId || thread.forkedFromId || awaited.has(thread.threadSource)) return register(thread);
    const arrival = { thread, at: Date.now(), replaces: [] };
    arrival.timer = setTimeout(() => {
      arriving.delete(thread.id);
      // Two windows closing at that very moment leave no way to tell which one this is.
      const [previous, another] = arrival.replaces;
      register(thread, another ? undefined : previous);
    }, SWAP);
    arriving.set(thread.id, arrival);
  }

  function closed(threadId) {
    const { cwd } = loaded.get(threadId) ?? {};
    loaded.delete(threadId);
    left.set(threadId, Date.now());
    const arrival = arriving.get(threadId);
    if (arrival) { clearTimeout(arrival.timer); arriving.delete(threadId); return; }
    const session = store.session(idOf(threadId));
    if (session?.status !== 'live') return;
    if (session.kind === 'session') {
      for (const other of arriving.values()) if (key(other.thread.cwd) === key(cwd ?? '')) other.replaces.push(threadId);
    }
    setTimeout(() => { if (!loaded.has(threadId) && !plain.has(threadId)) core.endSession(session.id, 'closed'); }, 2 * SWAP);
  }

  function register(thread, continues) {
    if (isHidden(thread) || !loaded.has(thread.id)) return;
    const parent = thread.parentThreadId ? { id: idOf(thread.parentThreadId), kind: 'subagent' }
      : thread.forkedFromId ? { id: idOf(thread.forkedFromId), kind: 'forked' } : undefined;
    const seen = loaded.get(thread.id);
    if (thread.name) seen.name = thread.name;
    const known = store.session(idOf(thread.id));
    const window = windows.get(thread.id);
    core.upsertSession({
      agent: 'codex', nativeId: thread.id, alias: window?.alias, kind: thread.parentThreadId ? 'subagent' : known?.kind, continues, parent,
      name: seen.name ?? thread.agentNickname ?? undefined, cwd: thread.cwd, activity: seen.activity,
      meta: { ...(known?.meta.unreachable && { unreachable: false }), ...(window && { window: window.pid, headless: false }) },
    });
  }

  /** Plain windows. Codex tells nobody whether they are busy, so they are listed as unreachable and nothing more. */
  async function findPlain() {
    const locked = await heldNow();
    for (const [threadId, at] of left) if (Date.now() - at > LETTING_GO) left.delete(threadId);
    const held = locked.filter((threadId) => !loaded.has(threadId) && !left.has(threadId));
    const found = new Set();
    let nameless = 0;
    for (const threadId of held) {
      if (plain.has(threadId)) { found.add(threadId); continue; }
      // Only a thread not asked about before is worth starting the server for.
      if (!rpc && asked.has(threadId)) { nameless += 1; continue; }
      asked.add(threadId);
      await connect();
      let thread;
      try { ({ thread } = await rpc.call('thread/read', { threadId })); }
      catch { nameless += 1; continue; } // nothing said in it yet, so nothing about it is on disk
      if (thread.status.type !== 'notLoaded' || isHidden(thread) || thread.parentThreadId) continue;
      found.add(threadId);
      core.upsertSession({ agent: 'codex', nativeId: threadId, name: thread.name ?? undefined, cwd: thread.cwd, activity: PLAIN, meta: { unreachable: true } });
    }
    const gone = [...plain].filter((threadId) => !found.has(threadId) && !loaded.has(threadId));
    plain = found;
    unlisted = nameless;
    searched = true;
    for (const threadId of gone) core.endSession(idOf(threadId), 'closed');
  }

  async function tick() {
    ticks += 1;
    if (!rpc && (dozers().length || await isServing(config))) await connect();
    if (rpc) for (const threadId of unread.keys()) await settle(threadId).catch((error) => { unread.delete(threadId); throw error; });
    if (ticks % 5 === 0) await findPlain();
    if (!rpc || ticks % 10) return;
    for (const session of dozers()) {
      const seen = loaded.get(session.nativeId);
      if (seen?.activity !== 'idle' || Date.now() - seen.since < DOZE) continue;
      core.endSession(session.id, 'idle');
      await rpc.call('thread/unsubscribe', { threadId: session.nativeId });
    }
    if (loaded.size) { emptySince = null; return; }
    emptySince ??= Date.now();
    if (Date.now() - emptySince > (outdated() ? 3 * TICK : config.codex?.emptyMs ?? EMPTY)) await retireServer();
  }

  // --- messages -----------------------------------------------------------

  async function wake(session) {
    const { nativeId: threadId } = session;
    await rpc.call('thread/resume', { threadId, excludeTurns: true });
    await look(threadId);
  }

  const reopen = (session) => `node "${WINDOW}" resume ${session.nativeId}`;

  async function hand(session, source, text) {
    if (session.meta.unreachable) {
      throw new NeedsUser(`${session.id} is a Codex window opened without the bridge, and Codex lets no other process write to it. To make it reachable, the user has to close that window and reopen it with: ${reopen(session)}`);
    }
    await connect();
    if (!loaded.has(session.nativeId)) {
      if (session.meta.headless) await wake(session);
      else {
        const until = session.status === 'live' ? Math.min(Date.now() + PATIENCE, returning) : 0;
        while (!loaded.has(session.nativeId) && Date.now() < until) await sleep(200);
        if (!loaded.has(session.nativeId)) {
          if (session.status !== 'live' || Date.now() >= returning) throw new BridgeError(`${session.id} has ended`);
          throw new NeedsUser(`the window of ${session.id} has not reconnected to the shared Codex server. The user should look at it, or reopen it with: ${reopen(session)}`);
        }
      }
    }
    const output = envelope(source, text);
    try {
      await rpc.call('turn/start', {
        threadId: session.nativeId, input: [],
        toolOutput: { kind: 'delegation', namespace: 'codex_tui', name: 'send_message_to_thread', output },
      });
    } catch (error) {
      // -32600: this thread cannot take it now. Anything else means the server no longer speaks what this was written for.
      if (error.code === -32600) throw new BridgeError(`Codex refused the message: ${error.message}`);
      fault = `Codex ${rpc?.version ?? ''} did not accept a message (${error.message}); agent-bridge probably has to be updated for this version`;
      throw new NeedsUser(fault);
    }
    return output;
  }

  /** See which handed-over messages have reached the thread's context. One that is not there once its turn is over never will be. */
  async function settle(threadId) {
    const waiting = unread.get(threadId);
    const seen = loaded.get(threadId);
    const over = !seen || (seen.activity === 'idle' && Date.now() - seen.since > 2 * TICK);
    const { data } = await rpc.call('thread/items/list', { threadId, limit: over ? 100 : 30, sortDirection: 'desc' });
    const left = waiting.filter((message) => {
      const item = data.map((entry) => entry.item).find((i) => JSON.stringify(i).includes(JSON.stringify(message.output)));
      if (item) {
        const native = item.type === 'functionCallOutput' && item.kind === 'delegation';
        fault = native ? null : `Codex recorded a message as ${item.type}, not as one from another session`;
        core.messageStatus(message.id, 'confirmed');
      } else if (over && Date.now() - message.at > 2 * TICK) {
        core.messageStatus(message.id, 'failed', new BridgeError(seen
          ? 'its turn was interrupted before Codex read the message. Send it again if it still matters' : 'it ended before Codex read the message'));
      } else return true;
      return false;
    });
    if (left.length) unread.set(threadId, left);
    else unread.delete(threadId);
  }

  // --- launch -------------------------------------------------------------

  /** Mark a folder trusted in Codex's own config, through Codex. A folder that has a setting either way keeps it. */
  async function trustFolder(cwd) {
    let repo = cwd;
    while (!existsSync(join(repo, '.git')) && dirname(repo) !== repo) repo = dirname(repo);
    const { config: current } = await rpc.call('config/read', { cwd });
    const decided = Object.entries(current.projects ?? {}).filter(([, project]) => project.trust_level).map(([path]) => key(path));
    if (decided.includes(key(cwd)) || decided.includes(key(repo))) return;
    await rpc.call('config/value/write', { keyPath: `projects.${JSON.stringify(cwd)}.trust_level`, value: 'trusted', mergeStrategy: 'upsert' });
    log('info', `marked ${cwd} as trusted for a dispatched session`);
  }

  async function openWindow({ cwd, model, effort, name, permissionMode, args: extra }) {
    const launch = randomUUID();
    const { promise, resolve } = Promise.withResolvers();
    const tag = `agent_bridge_${launch}`;
    awaited.set(tag, resolve);
    const args = [
      WINDOW, '--bridge-launch', launch, ...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort='${effort}'`] : []),
      ...(permissionMode ? ['-s', permissionMode] : []), ...extra,
    ];
    try {
      await openTerminal({ title: name || 'codex', command: process.execPath, args, cwd, env: cleanEnv(), config });
      return await Promise.race([promise, sleep(45_000, null, { ref: false })]);
    } finally { awaited.delete(tag); }
  }

  return {
    agent: 'codex',

    async start() {
      timer = setInterval(async () => {
        if (ticking) return;
        ticking = true;
        try { await tick(); trouble = null; } catch (error) {
          if (error.message !== trouble) log('warn', 'periodic check failed', error);
          trouble = error.message;
        } finally { ticking = false; }
      }, TICK);
      if (await isServing(config)) await connect();
    },

    /** The server stays: open windows depend on it. */
    async stop() {
      stopped = true;
      clearInterval(timer);
      rpc?.close();
    },

    async identify({ meta }) {
      const threadId = meta.threadId ?? meta['x-codex-turn-metadata']?.thread_id;
      if (!threadId) return null;
      if (!isLive(threadId) && rpc) await look(threadId).catch(() => {});
      // A subagent speaks for the session it works in: that one is still there when the answer comes.
      let session = store.session(idOf(threadId));
      while (session?.kind === 'subagent') session = store.session(store.parentOf(session.id, 'subagent'));
      const permissionMode = modeIn(loaded.get(threadId)?.path);
      if (session && permissionMode && permissionMode !== session.meta.permissionMode) core.upsertSession({ agent: 'codex', nativeId: session.nativeId, meta: { permissionMode } });
      return session?.id ?? null;
    },

    async check(session) {
      if (session.meta.unreachable) return { alive: plain.has(session.nativeId) || (searched ? false : null), activity: PLAIN };
      const seen = loaded.get(session.nativeId);
      if (seen) return { alive: true, activity: seen.activity, name: seen.name ?? undefined };
      return { alive: session.meta.headless || Date.now() < returning ? null : false };
    },

    async deliver(session, message, sender) {
      const who = sender.agent === 'codex' ? 'another Codex session' : `a ${AGENT_NAMES[sender.agent]} session`;
      const label = sender.name || (sender.cwd ? basename(sender.cwd) : null);
      const output = await hand(session, sender.agent === 'codex' ? sender.nativeId : sender.id,
        `From ${who}${label ? ` (${label})` : ''}, not from your user:\n\n${message.body}`);
      unread.set(session.nativeId, [...(unread.get(session.nativeId) ?? []), { id: message.id, output, at: Date.now() }]);
      return { state: 'sent' };
    },

    async notify(session, { message, recipient }) {
      await hand(session, recipient.agent === 'codex' ? recipient.nativeId : recipient.id,
        `[agent-bridge] Your message to ${recipient.id} is ${message.state}: ${message.detail ?? 'no reason given'}\nIt began: ${message.body.slice(0, 200)}`);
    },

    /** What send_message_to_thread takes. */
    addressOf: (session) => (session.meta.unreachable ? undefined : session.id),

    /** The launcher of a window reports which thread that window has opened. */
    async onHook({ payload: { threadId, pid }, env: { AGENT_BRIDGE_PEER: alias } }) {
      windows.set(threadId, { pid, alias });
      if (isLive(threadId) && loaded.has(threadId)) register({ ...loaded.get(threadId), id: threadId });
    },

    async launch({ cwd: folder, model, effort, name, visible, parent, permissionMode, args }) {
      checkMode(permissionMode, { agent: 'Codex', modes: MODES, parent });
      if (!visible && args?.length) throw new BridgeError('args cannot be given here: a Codex session without a window has no command line. Leave visible out to open a window');
      const extra = checkArgs(args, { reserved: RESERVED });
      const plan = windowArgs(extra, '.', []);
      if (!plan || plan.because) throw new BridgeError(`these args do not start a new session the bridge can reach${plan ? `: ${plan.because}` : ''}`);
      let cwd;
      try { cwd = realpathSync.native(folder); } catch { throw new BridgeError(`there is no folder ${folder}`); }
      await connect();
      await trustFolder(cwd);
      let thread;
      if (visible) {
        thread = await openWindow({ cwd, model, effort, name, permissionMode, args: extra });
        if (!thread) throw new NeedsUser('a Codex window was opened, but no session started in it. The user should see what that window says');
      } else {
        ({ thread } = await rpc.call('thread/start', { cwd, model, sandbox: permissionMode, config: effort && { model_reasoning_effort: effort }, threadSource: 'agent_bridge' }));
        note(thread); // its first message must not have to wait for the notice of it
      }
      if (name) await rpc.call('thread/name/set', { threadId: thread.id, name });
      return { nativeId: thread.id, cwd: thread.cwd, meta: visible ? {} : { headless: true } };
    },

    async interrupt(session) {
      if (!loaded.has(session.nativeId)) throw new NeedsUser(`the bridge cannot interrupt ${session.id}: it is not on the shared Codex server. The user can press Esc in its window`);
      const { data: [turn] } = await rpc.call('thread/turns/list', { threadId: session.nativeId, limit: 1, sortDirection: 'desc' });
      if (turn?.status === 'inProgress') await rpc.call('turn/interrupt', { threadId: session.nativeId, turnId: turn.id });
    },

    async close(session) {
      if (session.meta.unreachable) throw new NeedsUser(`${session.id} is a Codex window opened without the bridge, so it has to be closed by hand`);
      if (session.meta.headless) {
        await connect();
        if (loaded.has(session.nativeId)) { await this.interrupt(session); await rpc.call('thread/unsubscribe', { threadId: session.nativeId }); }
        // Otherwise a message to it would load it again.
        core.upsertSession({ agent: 'codex', nativeId: session.nativeId, meta: { headless: false } });
        return;
      }
      // While the thread is loaded its window is connected, so the process is still the one that reported it.
      const { window } = session.meta;
      if (!window || !loaded.has(session.nativeId)) throw new NeedsUser(`the bridge does not know which process shows ${session.id}, so its window has to be closed by hand`);
      await endProgram(window);
    },

    async setEngine(session, { model, effort }) {
      if (session.meta.unreachable) throw new NeedsUser(`${session.id} is a Codex window opened without the bridge. Its model and effort can only be changed in it, with /model`);
      await connect();
      if (!loaded.has(session.nativeId)) {
        if (!session.meta.headless) throw new NeedsUser(`the window of ${session.id} is not connected to the shared Codex server`);
        await wake(session);
      }
      try { await rpc.call('thread/settings/update', { threadId: session.nativeId, model, effort }); }
      catch (error) { throw error.code === -32600 ? new BridgeError(`Codex refused: ${error.message}`) : error; }
    },

    async health() {
      let installed;
      try { installed = findCodex().version; } catch (error) { return { ok: false, degraded: error.message }; }
      const notes = [];
      if (fault) notes.push(fault);
      if (!rpc && await isServing(config)) notes.push(`port ${portOf(config)} answers, but not as the bridge's Codex server`);
      if (outdated()) notes.push(`the shared server still runs ${rpc.version}; ${installed} takes over once every Codex window is closed`);
      if (plain.size + unlisted) notes.push(`${plain.size + unlisted} Codex session(s) opened without the bridge cannot be messaged`);
      return { ok: !fault, version: installed, server: rpc?.version ?? 'not running; starts when needed', degraded: notes.join('; ') || undefined };
    },
  };
}
