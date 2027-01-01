// Codex sessions reach each other through the app-server they share: `turn/start` wakes an idle thread and joins a busy one.
// A message goes in as input within the `<codex_delegation>` that marks it as another session's. The server also takes one as a
// `toolOutput`, but in a thread that has talked before, models then mostly answer the last words of the user once more. Windows opened by bin/codex.mjs share the
// server that codex-server.mjs keeps. A plain `codex` window, or one of an editor, runs alone and lets nobody else write to its
// thread, but it takes what is in Codex's own queue (`codex queue`) as soon as it is idle.
// Observed on codex-cli 0.180.0.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cleanEnv } from '../client.mjs';
import { BridgeError, GROUP, HUMAN, NeedsUser, noticeOf } from '../core.mjs';
import { follow } from './codex-record.mjs';
import { CODEX_HOME, Rpc, ensureServer, findCodex, isCurrent, isServing, portOf } from './codex-server.mjs';
import { permitMessages, skipCatalogue, windowArgs } from './codex-window.mjs';
import { endProgram, isRunning } from '../end-program.mjs';
import { checkArgs, checkMode, modeFrom } from '../launch-options.mjs';
import { openTerminal } from '../terminal.mjs';
import { say } from '../text.mjs';

const WINDOW = fileURLToPath(new URL('../../bin/codex.mjs', import.meta.url));
const LOCKS = join(CODEX_HOME, 'thread-writer-locks');
const TICK = 1000;
/** /clear opens the new thread and closes the old one within a few milliseconds; nothing else says that they belong together. */
const SWAP = 150;
/** How long the launcher of a window may take to say which thread it has opened: Codex answers late when several begin at once. */
const REPORT = 4000;
/** A thread that left the server may keep its lock a moment longer, and reading the locks takes half a second on macOS. */
const NAMES = join(CODEX_HOME, 'session_index.jsonl');
/** By then Codex has written down which process a thread is in, if it ever will. */
const LOGGED = 60_000;
const LETTING_GO = 5000;
/** What Codex notes as the origin of threads that the bridge starts without a window. */
const OURS = 'agent_bridge';
const DAY = 86_400_000;
/** How long a message may lie in the queue of a plain window that does nothing. */
const STUCK = 60_000;
/** How long windows get to come back after the server restarted, and how long a message waits for one that has not yet. */
const RETURN = 60_000;
const PATIENCE = 20_000;
/** After this long without a thread, the server is stopped. `codex.emptyMs` in config.json overrides it. */
const EMPTY = 10 * 60_000;
/** A session without a window is unloaded after this long idle. A message loads it again. */
const DOZE = 30 * 60_000;
const MODES = ['read-only', 'workspace-write', 'danger-full-access'];
const RESERVED = /^(--(cd|model|sandbox|ask-for-approval|full-auto|yolo|dangerously-bypass-approvals-and-sandbox)|-[Cmsa])(=|$)|^((-c|--config)=?)?(sandbox_mode|approval_policy|default_permissions|permissions|model_reasoning_effort)\b/;
const AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };

const key = (path) => (process.platform === 'win32' ? path.toLowerCase() : path);
/** After a turn that failed, with an unknown model for example, a thread is in `systemError` and takes the next message as usual. */
const activityOf = (status) => (status?.type === 'active' ? 'busy' : ['idle', 'systemError'].includes(status?.type) ? 'idle' : 'unknown');

/** How Codex names a session in a message. */
const sourceOf = (session) => (session.agent === 'codex' ? session.nativeId : session.id);

/** The form Codex's own send_message_to_thread leaves in a thread. */
export function envelope(source, text) {
  const inert = (s) => s.replace(/<(?=\/?(codex_delegation|source_thread_id|input)>)/g, '&lt;');
  return `<codex_delegation>\n  <source_thread_id>${source}</source_thread_id>\n  <input>${inert(text)}</input>\n</codex_delegation>`;
}

const comesFrom = (item, source) => (item.type === 'userMessage' || (item.type === 'functionCallOutput' && item.kind === 'delegation'))
  && (!source || JSON.stringify(item).includes(`<source_thread_id>${source}</source_thread_id>`));
/** What it said last, after anything it told its user on the way with the tool Codex has for that. */
function lastWords(items) {
  const said = items.filter((item) => item.type === 'agentMessage' && item.text?.trim());
  return said.filter((item) => item.delivery === 'async' || item === said.at(-1)).map((item) => item.text).join('\n\n') || undefined;
}

/** What a turn says to one session. When the message of another came in before the turn was over, that is what it said last before that one. */
export function wordsFor(items, source) {
  const asked = items.findLastIndex((item) => comesFrom(item, source));
  const next = items.findIndex((item, i) => i > asked && comesFrom(item));
  const answers = asked < 0 || next < 0 ? [] : items.slice(asked, next).filter((item) => item.phase === 'final_answer');
  return lastWords(answers) ?? lastWords(items);
}

/** What a thread may do in its current turn. Its window can change that at any time, and tells only the thread's own file. */
function modeIn(path) {
  let file;
  try {
    file = openSync(path, 'r');
    let tail = Buffer.alloc(0);
    // A long turn may have written many megabytes since it began.
    for (let at = fstatSync(file).size; at > 0;) {
      const part = Buffer.alloc(Math.min(at, 1_000_000));
      at -= part.length;
      readSync(file, part, 0, part.length, at);
      const text = Buffer.concat([part, tail]);
      const start = text.indexOf(10) + 1;
      if (at && !start) { tail = text; continue; }
      const turn = text.toString('utf8', at ? start : 0).split('\n').findLast((line) => line.includes('"type":"turn_context"'));
      if (turn) return JSON.parse(turn).payload.sandbox_policy?.type;
      tail = text.subarray(0, start);
    }
    return undefined;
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

/**
 * Of threads that are open in terminals, those whose process has opened another one since: thread id -> that other one. Codex's log
 * tells, once it is written, which Codex does about every ten seconds. `known` are the threads it has word of.
 */
function leftBehind(threadIds) {
  const last = new Map();
  const replaced = new Map();
  const known = new Set();
  let db;
  try {
    const [file] = readdirSync(CODEX_HOME).filter((f) => /^logs_\d+\.sqlite$/.test(f)).sort((a, b) => parseInt(b.slice(5), 10) - parseInt(a.slice(5), 10));
    db = new DatabaseSync(join(CODEX_HOME, file), { readOnly: true, timeout: 1000 });
    const holder = db.prepare('SELECT process_uuid AS id FROM logs WHERE thread_id = ? ORDER BY ts DESC, ts_nanos DESC, id DESC LIMIT 1');
    const opened = db.prepare('SELECT min(id) AS at FROM logs WHERE thread_id = ? AND process_uuid = ?');
    const held = threadIds.map((threadId) => ({ threadId, process: holder.get(threadId)?.id })).filter((t) => t.process);
    for (const { threadId } of held) known.add(threadId);
    for (const t of held.map((k) => ({ ...k, ...opened.get(k.threadId, k.process) })).sort((a, b) => a.at - b.at)) {
      const former = last.get(t.process);
      if (former) replaced.set(former, t.threadId);
      last.set(t.process, t.threadId);
    }
  } catch { return { replaced: new Map(), known: new Set() }; } // then both stay listed
  finally { db?.close(); }
  return { replaced, known };
}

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
  /** Threads that plain windows hold: thread id -> { path, news, activity, askers }. */
  const plain = new Map();
  /** Threads that plain windows hold but no longer show: thread id -> what is new in them. */
  const behind = new Map();
  /** What is in the queue of a plain window: client id, which is that of the message -> { threadId, item, notice }. */
  const queued = new Map(kv.entries('queued:').map(([slot, entry]) => [slot.slice('queued:'.length), entry]));
  let searching = null;
  let starting = 0; // threads that the server was asked for and has not named yet
  let unlisted = 0;
  let searched = false;
  const asked = new Set();
  /** New threads not registered yet, in case they turn out to replace another. */
  const arriving = new Map();
  /** New threads registered before anybody said which window they are in. */
  const unplaced = new Set();
  /** Threads somebody holds that are in no window we know of: thread id -> when that was first seen. */
  const sighted = new Map();
  /** What the launchers of windows said about the thread in them: thread id -> { pid, alias }. */
  const windows = new Map();
  /** Windows the bridge opened: tag -> resolve. */
  const awaited = new Map();
  /** Messages handed over but not seen in the thread yet: thread id -> [{ id, turn, at }]. On disk too, for the next start. */
  const unread = new Map();
  for (const [slot, { threadId, ...given }] of kv.entries('handed:')) expect(threadId, { ...given, id: slot.slice('handed:'.length), at: Date.now() });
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
    const atWork = store.live().filter((s) => s.agent === 'codex' && s.activity === 'busy').map((s) => s.nativeId);
    for (const threadId of await loadedIds()) await look(threadId);
    // Also those that are loaded: the server drops a thread at the end of its turn if nobody who is still there has opened it.
    for (const session of dozers()) {
      await wake(session).catch((error) => { log('warn', `could not reopen ${session.id}`, error); if (!loaded.has(session.nativeId)) core.endSession(session.id, 'lost'); });
    }
    // What came to its end while there was no bridge: whoever asked for it has heard nothing yet.
    for (const threadId of new Set([...atWork, ...unread.keys()])) {
      if (loaded.get(threadId)?.activity === 'idle') turnEnded(threadId).catch((error) => log('warn', `turn of ${threadId}`, error));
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

  const outdated = () => { try { return rpc && (rpc.version !== findCodex().version || !isCurrent(config)); } catch { return false; } };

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
    const waiting = core.listeners(idOf(threadId));
    if (!waiting.length && !store.lastTo(idOf(threadId))) return undefined;
    const { data: [turn] } = await rpc.call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'full' });
    if (unread.has(threadId)) await settle(threadId);
    // It answers in its own thread, where a Codex that asked would look for it, and mostly sends nothing.
    const asked = (turn?.items ?? []).flatMap((item) => (item.clientId && store.message(item.clientId)) || []);
    const to = [...new Set([...waiting, ...asked.filter((m) => core.owesWords(m)).map((m) => m.from)])];
    if (!to.length) return undefined;
    if (turn?.error) return core.turnEnded(idOf(threadId), { to, text: say('turn failed', { reason: turn.error.message }) });
    // What it was about to do when it was stopped is no answer.
    const items = turn?.items.filter((item) => turn.status !== 'interrupted' || item.type !== 'agentMessage' || item.phase === 'final_answer');
    let text = (asker) => wordsFor(items, sourceOf(asker));
    if (!turn || !lastWords(items)) {
      text = undefined;
      const did = turn?.items.map((item) => [item.type, item.tool, item.status].filter(Boolean).join(':')).join(', ');
      log('info', `turn of ${threadId} without a final message: ${turn?.status ?? 'no turn'} [${did ?? ''}]`);
      if (turn && turn.status !== 'completed') text = say('silent end as', { agent: 'Codex', status: turn.status });
    }
    return core.turnEnded(idOf(threadId), { to, text });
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
    arrival.timer = setTimeout(function arrive() {
      // The launcher of its window says which one that is, but may be slower than this.
      const known = windows.has(thread.id);
      if (!known && Date.now() - arrival.at < (arrival.replaces.length || hasWindows(thread) ? REPORT : 8 * SWAP)) { arrival.timer = setTimeout(arrive, SWAP); return; }
      arriving.delete(thread.id);
      // Without that, two windows closing or opening at that very moment leave no way to tell which one this is.
      const [previous, another] = arrival.replaces;
      const elsewhere = known && previous && store.session(idOf(previous))?.meta.window;
      register(thread, formerIn(thread.id) ?? (another || arrival.rivals || elsewhere ? undefined : previous));
    }, SWAP);
    arriving.set(thread.id, arrival);
  }

  /** The session that was in a window before this thread. Its launcher tells which window that is, sooner or later than Codex closes the other. */
  function formerIn(threadId) {
    const pid = windows.get(threadId)?.pid;
    const order = [...windows.keys()];
    // After /fork the one it came from stays open, so there may be several. It is the one that was shown last.
    return pid && store.search({ agent: 'codex', limit: 200 })
      .filter((s) => s.meta.window === pid && s.nativeId !== threadId && (s.status === 'live' || (s.endReason !== 'continued' && Date.now() - s.endedAt < 2 * REPORT)))
      .sort((a, b) => order.indexOf(b.nativeId) - order.indexOf(a.nativeId) || b.createdAt - a.createdAt)[0]?.nativeId;
  }

  /** Whether this thread could follow on from another. */
  const hasWindows = (thread) => store.live().some((s) => s.agent === 'codex' && s.meta.window && s.nativeId !== thread.id && key(s.cwd ?? '') === key(thread.cwd ?? ''));

  function closed(threadId) {
    const { cwd } = loaded.get(threadId) ?? {};
    loaded.delete(threadId);
    left.set(threadId, Date.now());
    unplaced.delete(threadId);
    const arrival = arriving.get(threadId);
    if (arrival) { clearTimeout(arrival.timer); arriving.delete(threadId); return; }
    const session = store.session(idOf(threadId));
    if (session?.status !== 'live') return;
    if (session.kind === 'session') {
      const heirs = [...arriving.values()].filter((other) => key(other.thread.cwd) === key(cwd ?? ''));
      for (const heir of heirs) { heir.replaces.push(threadId); heir.rivals ||= heirs.length > 1; }
    }
    setTimeout(function end() {
      if (loaded.has(threadId) || plain.has(threadId)) return;
      // It is not over if one of these goes on with it.
      if ([...arriving.values()].some((other) => other.replaces.includes(threadId))) setTimeout(end, SWAP);
      else core.endSession(session.id, 'closed');
    }, 2 * SWAP);
  }

  function register(thread, continues) {
    if (isHidden(thread) || !loaded.has(thread.id)) return;
    const parent = thread.parentThreadId ? { id: idOf(thread.parentThreadId), kind: 'subagent' }
      : thread.forkedFromId ? { id: idOf(thread.forkedFromId), kind: 'forked' } : undefined;
    const seen = loaded.get(thread.id);
    if (thread.name) seen.name = thread.name;
    const known = store.session(idOf(thread.id));
    const window = windows.get(thread.id);
    // One that counted as the thread of a plain window turns out to be in one of ours.
    if (!parent && (!known || (known.status === 'live' && known.meta.plain))) unplaced.add(thread.id);
    if (window && unplaced.has(thread.id)) continues ??= formerIn(thread.id);
    const late = known && continues && unplaced.has(thread.id);
    if (window || continues) unplaced.delete(thread.id);
    core.upsertSession({
      agent: 'codex', nativeId: thread.id, alias: window?.alias, kind: thread.parentThreadId ? 'subagent' : known?.kind, continues, parent,
      name: seen.name ?? thread.agentNickname ?? undefined, cwd: thread.cwd, activity: seen.activity,
      meta: { ...(known?.meta.plain && { plain: false }), ...(window && { window: window.pid, headless: false }) },
    });
    if (late) core.follow(idOf(thread.id), idOf(continues));
  }

  const findPlain = () => { searching ??= searchPlain().finally(() => { searching = null; }); return searching; };

  async function searchPlain() {
    const locked = await heldNow();
    for (const [threadId, at] of left) if (Date.now() - at > LETTING_GO) left.delete(threadId);
    const held = locked.filter((threadId) => !loaded.has(threadId) && !left.has(threadId));
    // One that a window left behind counts again once something is said in it there.
    const again = new Set();
    for (const [threadId, news] of behind) {
      if (held.includes(threadId) && !news().some((e) => e.type === 'started')) continue;
      behind.delete(threadId);
      again.add(threadId);
    }
    for (const threadId of sighted.keys()) if (!held.includes(threadId)) sighted.delete(threadId);
    const found = new Set();
    const fresh = [];
    let nameless = 0;
    for (const threadId of held.filter((id) => !behind.has(id))) {
      if (plain.has(threadId)) { found.add(threadId); continue; }
      // Only a thread not asked about before is worth starting the server for.
      if (!rpc && asked.has(threadId)) { nameless += 1; continue; }
      asked.add(threadId);
      await connect();
      let thread;
      try { ({ thread } = await rpc.call('thread/read', { threadId })); }
      catch { nameless += 1; continue; } // nothing said in it yet, so nothing about it is on disk
      if (thread.status.type !== 'notLoaded' || isHidden(thread) || thread.parentThreadId) continue;
      if (starting && thread.threadSource === OURS) continue; // the server has it on disk before it says so
      if (searched && thread.source !== 'cli') { // the same for a window of ours; its thread does not say so
        if (!sighted.has(threadId)) sighted.set(threadId, Date.now());
        if (Date.now() - sighted.get(threadId) < REPORT) { asked.delete(threadId); continue; }
      }
      found.add(threadId);
      fresh.push(thread);
    }
    // After /clear, a window keeps the thread it had before open, out of sight. Editors have several in view.
    // It lets go of that after a minute, maybe before anything is said in the new one, which nobody can see until then.
    const unsure = [...plain].filter(([, w]) => w.unsureUntil > Date.now()).map(([id]) => id);
    const letGo = fresh.length || unsure.length ? store.search({ agent: 'codex', limit: 200 }).filter((s) => s.status === 'ended' && s.meta.terminal && !held.includes(s.nativeId) && Date.now() - s.endedAt < DAY).map((s) => s.nativeId) : [];
    const inTerminal = [...fresh.filter((t) => t.source === 'cli').map((t) => t.id), ...[...plain].filter(([, w]) => w.source === 'cli').map(([id]) => id), ...letGo];
    const { replaced, known } = (fresh.length || unsure.length) && inTerminal.length > 1 ? leftBehind(inTerminal) : { replaced: new Map(), known: new Set() };
    // With /resume a window goes back to one it had before. What took its place then is let go of, or left behind in turn.
    for (const [threadId, by] of [...replaced]) {
      if (held.includes(by) && !again.has(threadId)) continue;
      replaced.delete(threadId);
      if (held.includes(by)) replaced.set(by, threadId);
    }
    for (const threadId of replaced.keys()) found.delete(threadId);
    const formerOf = (threadId) => [...replaced].find(([former, by]) => by === threadId && (plain.has(former) || letGo.includes(former)) && former < threadId)?.[0];
    for (const thread of fresh) {
      if (loaded.has(thread.id)) { found.delete(thread.id); continue; } // it was only just being started
      const news = follow(thread.path);
      if (replaced.has(thread.id)) { news(); behind.set(thread.id, news); continue; }
      const unsureUntil = thread.source === 'cli' && !known.has(thread.id) ? Date.now() + LOGGED : 0;
      const window = { path: thread.path, source: thread.source, forked: Boolean(thread.forkedFromId), unsureUntil, news, activity: 'idle', askers: new Set(), since: Date.now() };
      plain.set(thread.id, window);
      const before = !thread.forkedFromId && formerOf(thread.id);
      core.upsertSession({ agent: 'codex', nativeId: thread.id, continues: before || undefined, parent: thread.forkedFromId ? { id: idOf(thread.forkedFromId), kind: 'forked' } : undefined, name: thread.name ?? undefined, cwd: thread.cwd, meta: { plain: true, headless: false, terminal: thread.source === 'cli' } });
      catchUp(thread.id, window);
    }
    for (const threadId of unsure.filter((id) => known.has(id))) {
      const window = plain.get(threadId);
      window.unsureUntil = 0;
      const before = !window.forked && formerOf(threadId);
      if (before) core.follow(idOf(threadId), idOf(before));
    }
    unlisted = nameless;
    searched = true;
    for (const [threadId, window] of [...plain]) {
      if (found.has(threadId)) continue;
      catchUp(threadId, window);
      // Before the session ends: nobody shall see one that is over and a message to it that is still on its way.
      for (const [id, entry] of [...queued]) if (entry.threadId === threadId) await withdraw(id, entry).catch((error) => log('warn', `could not take back ${id}`, error));
      plain.delete(threadId);
      if (replaced.has(threadId)) behind.set(threadId, window.news);
      if (!loaded.has(threadId)) core.endSession(idOf(threadId), 'closed');
    }
    // Whoever opens the thread again some day must not find old mail in it.
    for (const [id, entry] of [...queued]) if (!plain.has(entry.threadId)) await withdraw(id, entry);
  }

  /** Read what a plain window has done since the last look. */
  function catchUp(threadId, window) {
    let events = [];
    try { events = window.news(); }
    // The file of a thread that has just been deleted is gone, and soon the window as well.
    catch (error) { if (error.code !== 'ENOENT') fault = say('codex no record', { version: rpc?.version, reason: error.message }); }
    for (const { type, id, text, stopped } of events) {
      if (type === 'read') {
        const entry = queued.get(id);
        if (!entry) {
          // Read before the bridge was started again. Its sender may still be waiting for the answer.
          const message = store.message(id);
          if (message?.to === idOf(threadId) && core.owesWords(message) && store.unanswered(message.from, message.to).some((q) => q.id === id)) window.askers.add(message.from);
          continue;
        }
        forget(id);
        if (entry.notice) continue;
        core.messageStatus(id, 'confirmed');
        const message = store.message(id);
        if (core.owesWords(message)) window.askers.add(message.from);
        continue;
      }
      window.activity = type === 'started' ? 'busy' : 'idle';
      if (type !== 'ended' || !window.askers.size) continue;
      const to = [...window.askers];
      window.askers.clear();
      core.turnEnded(idOf(threadId), { to, text: stopped ? say('silent end as', { agent: 'Codex', status: stopped }) : text })
        .catch((error) => log('warn', `turn of ${threadId}`, error));
    }
    if (window.shown !== window.activity) { core.setActivity(idOf(threadId), window.activity); window.since = Date.now(); }
    window.shown = window.activity;
    // After Esc, Codex leaves its queue alone until somebody types something.
    if (window.activity === 'busy' || Date.now() - window.since < STUCK) return;
    for (const [id, entry] of queued) {
      if (entry.threadId === threadId && !entry.notice && store.message(id)?.state === 'sent' && Date.now() - store.message(id).createdAt > STUCK) core.messageStatus(id, 'held', say('codex stuck'));
    }
  }

  async function enqueue(threadId, text, { id = randomUUID(), notice = false } = {}) {
    await connect();
    const { queuedSubmission } = await handOver('thread/queue/add', { threadId, clientUserMessageId: id, input: [{ type: 'text', text, text_elements: [] }] });
    const entry = { threadId, item: queuedSubmission.id, notice };
    queued.set(id, entry);
    kv.set(`queued:${id}`, entry);
  }

  const forget = (id) => { queued.delete(id); kv.delete(`queued:${id}`); };

  async function withdraw(id, { threadId, item, notice }) {
    await connect();
    await rpc.call('thread/queue/delete', { threadId, queuedSubmissionId: item });
    forget(id);
    if (!notice) core.messageStatus(id, 'failed', new BridgeError(say('not read', { reason: say('it ended') })));
  }

  /** The server lists a turn before it has begun, and until then there is nothing to interrupt. */
  async function stopTurn(threadId) {
    for (let left = 40; ; left -= 1) {
      const { data: [turn] } = await rpc.call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc' });
      if (turn?.status !== 'inProgress') return;
      try { await rpc.call('turn/interrupt', { threadId, turnId: turn.id }); return; }
      catch (error) { if (!left || !/no active turn/.test(error.message)) throw error; }
      await sleep(250);
    }
  }

  /** The server would go on with a turn whose window is gone. Codex on its own stops then. */
  async function endClosed() {
    for (const session of store.live().filter((s) => s.agent === 'codex' && s.kind === 'session' && s.meta.window && loaded.has(s.nativeId))) {
      if (isRunning(session.meta.window)) continue;
      await stopTurn(session.nativeId);
      if (unread.has(session.nativeId)) await settle(session.nativeId);
      core.endSession(session.id, 'closed');
    }
  }

  /** Codex writes down the names of threads, also those its plain windows give them. */
  let named = 0;
  function rename() {
    if (!plain.size) return;
    let size;
    try { ({ size } = statSync(NAMES)); } catch { return; }
    if (size === named) return;
    named = size;
    const names = new Map();
    for (const line of readFileSync(NAMES, 'utf8').split('\n')) { try { const { id, thread_name: name } = JSON.parse(line); names.set(id, name); } catch { /* half written */ } }
    for (const threadId of plain.keys()) if (names.get(threadId) && isLive(threadId)) core.upsertSession({ agent: 'codex', nativeId: threadId, name: names.get(threadId) });
  }

  async function tick() {
    ticks += 1;
    await connecting; // until then it is not known which threads are whose
    if (!rpc && (dozers().length || unread.size || await isServing(config))) await connect();
    if (rpc) for (const threadId of unread.keys()) await settle(threadId).catch((error) => { giveUp(threadId); throw error; });
    for (const [threadId, window] of plain) catchUp(threadId, window);
    if (rpc) await endClosed();
    if (ticks % 5 === 1 || [...plain.values()].some((w) => w.unsureUntil > Date.now())) { await findPlain(); rename(); }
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
    const params = { threadId, excludeTurns: true };
    skipCatalogue(params, config.codex);
    await rpc.call('thread/resume', params);
    await look(threadId);
  }

  function expect(threadId, given) { unread.set(threadId, [...(unread.get(threadId) ?? []), given]); }

  function giveUp(threadId) {
    for (const { id } of unread.get(threadId) ?? []) kv.delete(`handed:${id}`);
    unread.delete(threadId);
  }

  /** Right after a start, nobody has looked yet for the windows that run on their own. */
  async function isPlain(session) {
    if (session.meta.plain && !searched && !loaded.has(session.nativeId)) await findPlain();
    return plain.has(session.nativeId);
  }

  const reopen = (session) => `node "${WINDOW}" resume ${session.nativeId}`;

  /** Call the server with something for a thread. */
  async function handOver(method, params) {
    try { return await rpc.call(method, params); }
    catch (error) {
      // -32600: this thread cannot take it now. Anything else means the server no longer speaks what this was written for.
      if (error.code === -32600) throw new BridgeError(say('refused', { agent: 'Codex', reason: error.message }));
      fault = say('codex changed', { version: rpc?.version, reason: error.message });
      throw new NeedsUser(fault);
    }
  }

  async function hand(session, source, text, clientUserMessageId) {
    await connect();
    // The server keeps the thread for a while, and would let it work for nobody.
    if (session.status !== 'live' && session.meta.window && !session.meta.headless && !isRunning(session.meta.window)) throw new BridgeError(say('ended', { id: session.id }));
    if (!loaded.has(session.nativeId)) {
      if (session.meta.headless) await wake(session);
      else {
        const until = session.status === 'live' ? Math.min(Date.now() + PATIENCE, returning) : 0;
        while (!loaded.has(session.nativeId) && Date.now() < until) await sleep(200);
        if (!loaded.has(session.nativeId)) {
          if (session.status !== 'live' || Date.now() >= returning) throw new BridgeError(say('ended', { id: session.id }));
          throw new NeedsUser(say('codex reconnecting', { id: session.id, command: reopen(session) }));
        }
      }
    }
    const { turn } = await handOver('turn/start', {
      threadId: session.nativeId, clientUserMessageId, input: [{ type: 'text', text: envelope(source, text), text_elements: [] }],
    });
    return { turn: turn.id };
  }

  /**
   * See which handed-over messages have reached the thread's context. Each belongs to a turn, a new one or the one under way.
   * One that is not there once that turn is over never will be. That the thread is idle says nothing by itself: with much to
   * do, the server takes many seconds until it starts the turn.
   */
  async function settle(threadId) {
    const waiting = unread.get(threadId) ?? [];
    const seen = loaded.get(threadId);
    const quiet = !seen || (seen.activity === 'idle' && Date.now() - seen.since > 2 * TICK);
    // Asked for first: a message that comes in between would otherwise look as if its turn had ended without it.
    const turns = seen && quiet ? (await rpc.call('thread/turns/list', { threadId, limit: 20, sortDirection: 'desc' })).data : [];
    const { data } = await rpc.call('thread/items/list', { threadId, limit: quiet ? 100 : 30, sortDirection: 'desc' });
    const isOver = ({ turn, at }) => {
      if (!seen) return Date.now() - at > 2 * TICK;
      const its = turns.find(({ id }) => id === turn);
      // Ids of turns grow with time: one that is missing is either too old for the list, or not in it yet.
      return its ? its.status !== 'inProgress' : turns.length > 0 && turn < turns.at(-1).id;
    };
    // In the meantime more may have been handed over, and another call of this may have settled some.
    const left = (unread.get(threadId) ?? []).filter((message) => {
      if (!waiting.includes(message)) return true;
      if (data.some(({ item }) => item.clientId === message.id)) {
        fault = null;
        core.messageStatus(message.id, 'confirmed');
      } else if (isOver(message)) {
        core.messageStatus(message.id, 'failed', new BridgeError(say('not read', { reason: say(seen ? 'interrupted before' : 'it ended') })));
      } else return true;
      kv.delete(`handed:${message.id}`);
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

  /** Codex takes any name of a model, and fails with it later. Other providers than its own do not tell what they have. */
  async function checkModel(model, usual) {
    if (!model) return;
    const { model_provider: provider } = usual ?? (await rpc.call('config/read', {})).config;
    if (provider && provider !== 'openai') return;
    const { data } = await rpc.call('model/list', {});
    if (!data.length || data.some((m) => m.id === model || m.model === model)) return;
    throw new BridgeError(say('codex no model', { model, models: data.filter((m) => !m.hidden).map((m) => m.id).join(', ') }));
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
      return await Promise.race([promise, sleep(90_000, null, { ref: false })]);
    } finally { awaited.delete(tag); }
  }

  return {
    agent: 'codex',
    // Told to answer with a tool, larger models find that they may not. What it says last is passed on anyway.
    fromUser: 'codex from user',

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
      if (!isLive(threadId)) await findPlain().catch(() => {});
      for (const since = Date.now(); !isLive(threadId) && sighted.has(threadId) && Date.now() - since < 2 * REPORT; await sleep(TICK / 4)) await findPlain().catch(() => {});
      // A subagent speaks for the session it works in: that one is still there when the answer comes.
      let session = store.session(idOf(threadId));
      while (session?.kind === 'subagent') session = store.session(store.parentOf(session.id, 'subagent'));
      return session?.id ?? null;
    },

    modeOf: ({ nativeId }) => modeIn((loaded.get(nativeId) ?? plain.get(nativeId))?.path),

    async check(session) {
      const seen = loaded.get(session.nativeId);
      if (session.meta.plain && !seen) return { alive: plain.has(session.nativeId) || (searched ? false : null), activity: plain.get(session.nativeId)?.activity };
      if (seen) return { alive: true, activity: seen.activity, name: seen.name ?? undefined };
      return { alive: session.meta.headless || Date.now() < returning ? null : false };
    },

    unread(session) {
      const window = plain.get(session.nativeId);
      if (window) catchUp(session.nativeId, window);
      return [...(unread.get(session.nativeId) ?? []).map(({ id }) => id), ...[...queued].filter(([, q]) => q.threadId === session.nativeId).map(([id]) => id)];
    },

    async deliver(session, message, sender) {
      const name = sender.name || (sender.cwd ? basename(sender.cwd) : null);
      // Larger models want to hear it from their user when just any session gives them work. The one that started this session does so for the user.
      const boss = store.parentOf(session.id, 'dispatched');
      const who = boss && core.current(store.session(boss)).id === sender.id ? 'boss' : sender.agent === 'codex' ? 'codex' : 'other';
      const plainly = say(`from ${who}${name ? ' named' : ''}`, { agent: AGENT_NAMES[sender.agent], name });
      // To an answer, what it says last is passed on to nobody: two that thank each other would never end.
      const from = who === 'boss' ? plainly : say(core.isAnswer(message) ? 'from answerer' : 'from colleague', { from: plainly });
      const source = sourceOf(sender);
      const text = sender.agent === HUMAN || sender.agent === GROUP ? message.body : say('text of session', { from, text: message.body });
      if (await isPlain(session)) {
        await enqueue(session.nativeId, envelope(source, text), message);
        return { state: 'sent' };
      }
      const given = await hand(session, source, text, message.id);
      expect(session.nativeId, { ...given, id: message.id, at: Date.now() });
      kv.set(`handed:${message.id}`, { threadId: session.nativeId, ...given });
      return { state: 'sent' };
    },

    async notify(session, { message, recipient }) {
      const source = sourceOf(recipient);
      const text = noticeOf(message, recipient);
      if (await isPlain(session)) await enqueue(session.nativeId, envelope(source, text), { notice: true });
      else await hand(session, source, text);
    },

    /** What send_message_to_thread takes. */
    addressOf: (session) => session.id,

    /** The launcher of a window reports which thread that window has opened. */
    async onHook({ payload: { threadId, pid }, env: { AGENT_BRIDGE_PEER: alias } }) {
      windows.delete(threadId); // in the order in which they were shown
      windows.set(threadId, { pid, alias });
      if (isLive(threadId) && loaded.has(threadId)) register({ ...loaded.get(threadId), id: threadId });
    },

    async launch({ cwd: folder, model, effort, name, visible, parent, permissionMode: asked, args }) {
      checkMode(asked, { agent: 'Codex', modes: MODES, parent });
      if (!visible && args?.length) throw new BridgeError(say('codex no args'));
      const extra = checkArgs(args, { reserved: RESERVED });
      const plan = windowArgs(extra, '.', []);
      if (!plan || plan.because) throw new BridgeError(say(plan ? 'codex bad args because' : 'codex bad args', { reason: plan?.because }));
      let cwd;
      try { cwd = realpathSync.native(folder); } catch { throw new BridgeError(say('not a folder', { folder })); }
      await connect();
      await trustFolder(cwd);
      const { config: usual } = await rpc.call('config/read', { cwd });
      await checkModel(model, usual);
      const permissionMode = asked ?? modeFrom(parent, 'codex', usual.sandbox_mode);
      let thread;
      if (visible) {
        thread = await openWindow({ cwd, model, effort, name, permissionMode, args: extra });
        if (!thread) throw new NeedsUser(say('codex no session'));
      } else {
        // One that comes too late has nobody any more who knows of it.
        const late = (result) => rpc.call('thread/delete', { threadId: result.thread.id }).catch((error) => log('warn', `could not remove ${result.thread.id}`, error));
        const params = { cwd, model, sandbox: permissionMode, config: effort && { model_reasoning_effort: effort }, threadSource: OURS };
        skipCatalogue(params, config.codex);
        if (config.codex?.mayMessage !== false) permitMessages(params, usual.developer_instructions);
        starting += 1;
        try { ({ thread } = await rpc.call('thread/start', params, { timeout: 100_000, late })); }
        finally { starting -= 1; }
        note(thread); // its first message must not have to wait for the notice of it
      }
      if (name) await rpc.call('thread/name/set', { threadId: thread.id, name });
      return { nativeId: thread.id, cwd: thread.cwd, meta: visible ? {} : { headless: true, plain: false } };
    },

    async interrupt(session) {
      if (!loaded.has(session.nativeId)) throw new NeedsUser(say('codex interrupt', { id: session.id }));
      await stopTurn(session.nativeId);
    },

    async close(session) {
      if (await isPlain(session)) throw new NeedsUser(say('codex close plain', { id: session.id }));
      if (session.meta.headless) {
        await connect();
        if (loaded.has(session.nativeId)) { await this.interrupt(session); await rpc.call('thread/unsubscribe', { threadId: session.nativeId }); }
        // Otherwise a message to it would load it again.
        core.upsertSession({ agent: 'codex', nativeId: session.nativeId, meta: { headless: false } });
        return;
      }
      // While the thread is loaded its window is connected, so the process is still the one that reported it.
      const { window } = session.meta;
      if (!window || !loaded.has(session.nativeId)) throw new NeedsUser(say('unknown process', { id: session.id }));
      await endProgram(window);
    },

    async setEngine(session, { model, effort }) {
      if (await isPlain(session)) throw new NeedsUser(say('codex model plain', { id: session.id }));
      await connect();
      if (!loaded.has(session.nativeId)) {
        if (!session.meta.headless) throw new NeedsUser(say('codex not connected', { id: session.id }));
        await wake(session);
      }
      await checkModel(model);
      try { await rpc.call('thread/settings/update', { threadId: session.nativeId, model, effort }); }
      catch (error) { throw error.code === -32600 ? new BridgeError(say('refused', { agent: 'Codex', reason: error.message })) : error; }
    },

    async health() {
      let installed;
      try { installed = findCodex().version; } catch (error) { return { ok: false, degraded: error.message }; }
      const notes = [];
      if (fault) notes.push(fault);
      if (!rpc && await isServing(config)) notes.push(say('port taken', { port: portOf(config) }));
      if (outdated()) notes.push(rpc.version === installed ? say('codex old settings') : say('codex outdated', { old: rpc.version, new: installed }));
      if (unlisted) notes.push(say('codex silent', { count: unlisted }));
      return { ok: !fault, version: installed, server: rpc?.version ?? 'not running; starts when needed', degraded: notes.join('; ') || undefined };
    },
  };
}
