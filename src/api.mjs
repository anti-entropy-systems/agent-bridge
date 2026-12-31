// The HTTP API under /api, for scripts and for the dashboard. docs/http-api.md describes it.
import { BridgeError, GROUP, withoutAdvice } from './core.mjs';
import { say } from './text.mjs';
import { find, originOf } from './tools.mjs';

const LIMITS = { sessions: 500, messages: 200 };
const DAY = 86_400_000;
const MAX_BACKLOG = 8 << 20;
const MAX_WAIT = 60;

/** `members` is there for a group chat only. */
const viewOf = (core) => (s) => ({
  id: s.id, agent: s.agent, kind: s.kind, lineage: s.lineage, name: s.name, cwd: s.cwd, pid: s.pid,
  live: s.status === 'live', activity: s.activity,
  created_at: s.createdAt, active_at: s.activeAt, ended_at: s.endedAt, end_reason: s.endReason,
  ...(s.agent === GROUP && { members: core.groups.members(s).map((m) => m.id) }),
});

const viewMessage = (m) => m && {
  id: m.id, from: m.from, to: m.to, body: m.body, state: m.state, detail: withoutAdvice(m.detail), needs_user: m.needsUser,
  reply_to: m.replyTo, client_msg_id: m.clientId, batch: m.batch, native: m.native, created_at: m.createdAt, updated_at: m.updatedAt,
};

const viewLaunch = (l) => ({
  id: l.id, agent: l.agent, name: l.name, cwd: l.cwd, state: l.state, detail: withoutAdvice(l.detail), dispatched_by: l.parent,
  created_at: l.createdAt, updated_at: l.updatedAt,
});

const viewPair = ({ a, b, pausedAt }) => ({ a, b, paused_at: pausedAt });

const whole = (input, name, fallback, max, min = 1) => {
  if (input[name] === undefined) return fallback;
  const value = Number(input[name]);
  if (!Number.isInteger(value) || value < min || value > max) throw new BridgeError(say('bad number', { name, min, max }));
  return value;
};

export function createApi({ core, version }) {
  const { store } = core;
  const viewSession = viewOf(core);
  const streams = new Set();
  const changed = new Map(); // 'kind id' -> [kind, what changed], sent together shortly after
  const shown = new Map(); // session id -> what the streams were last told about it
  let flushing;

  function write(res, event, data) {
    // A page that has stopped reading reconnects and starts from a new snapshot.
    if (res.writableLength > MAX_BACKLOG) res.destroy();
    else res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  store.listeners.add((kind, what) => {
    if (!streams.size) return;
    changed.set(`${kind} ${typeof what === 'string' ? what : JSON.stringify(what)}`, [kind, what]);
    flushing ??= setTimeout(flush, 30);
  });

  function flush() {
    clearTimeout(flushing);
    flushing = null;
    const events = [...changed.values()].map(([kind, what]) => {
      if (kind === 'message') return [kind, viewMessage(store.message(what))];
      if (kind === 'pair') return [kind, viewPair(what)];
      if (kind !== 'session') return [kind, what];
      const session = viewSession(store.session(what));
      const text = JSON.stringify(session);
      if (shown.get(session.id) === text) return null;
      shown.set(session.id, text);
      return [kind, session];
    }).filter(Boolean);
    changed.clear();
    for (const res of streams) for (const [kind, data] of events) write(res, kind, data);
  }

  function snapshot() {
    flush();
    const messages = store.recentMessages(LIMITS.messages, core.now() - DAY);
    const sessions = new Map(store.recentSessions(LIMITS.sessions, core.now() - 7 * DAY).map((s) => [s.id, s]));
    const paused = store.paused();
    for (const id of [...messages.flatMap((m) => [m.from, m.to]), ...paused.flatMap((p) => [p.a, p.b])]) {
      if (!sessions.has(id)) sessions.set(id, store.session(id));
    }
    const edges = [...sessions.keys()].flatMap((id) => store.edges(id).filter((e) => e.parent === id && sessions.has(e.child)));
    const views = [...sessions.values()].map(viewSession);
    for (const view of views) shown.set(view.id, JSON.stringify(view));
    return { version, at: core.now(), messages: messages.map(viewMessage), sessions: views, edges, paused: paused.map(viewPair) };
  }

  /** Whoever speaks for the user has to say so: an agent that merely forgot the field must not be taken for them. */
  function senderOf(from) {
    if (!from) throw new BridgeError(say('no sender'));
    return core.whom(from);
  }

  /** Each takes the query or the JSON body, and returns the answer unless it writes one itself. */
  return {
    'GET /api/events'(input, res) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      write(res, 'snapshot', snapshot());
      streams.add(res);
      const beat = setInterval(() => res.write(': still here\n\n'), 15_000);
      res.on('error', () => {}).on('close', () => { clearInterval(beat); streams.delete(res); });
    },

    'GET /api/sessions'(input) {
      const { sessions, launches } = find(core, { ...input, include_ended: input.include_ended === 'true', limit: whole(input, 'limit', 30, 500) });
      return {
        sessions: sessions.map((s) => {
          const origin = originOf(core, s);
          return { ...viewSession(s), dispatched_by: origin?.by ?? null, task_problem: origin?.problem ?? null };
        }),
        launches: launches.map(viewLaunch),
      };
    },

    'GET /api/graph'(input) {
      const { nodes, edges } = core.graph(core.whom(input.session).id, whole(input, 'depth', 2, 6));
      return { sessions: nodes.map(viewSession), edges };
    },

    'GET /api/messages'(input) {
      const lineage = input.session && core.whom(input.session).lineage;
      if (input.after) core.message(input.after);
      return { messages: store.messages({ lineage, after: input.after, limit: whole(input, 'limit', 50, 500) }).map(viewMessage) };
    },

    async 'GET /api/answer'(input) {
      const { answer, ended } = await core.answer(input.message, whole(input, 'wait', 0, MAX_WAIT, 0) * 1000);
      return { answer: viewMessage(answer), ended };
    },

    async 'POST /api/messages'({ from, to, body, reply_to: replyTo, client_msg_id: clientId }) {
      const { id } = senderOf(from);
      const sent = to === '*' ? await core.broadcast({ from: id, body, clientId }) : [await core.send({ from: id, to, body, replyTo, clientId })];
      return { messages: sent.map(viewMessage) };
    },

    'POST /api/groups'({ from, action, group, members }) {
      const by = senderOf(from);
      if (!['create', 'add', 'remove', 'close'].includes(action)) throw new BridgeError(say('group action'));
      return { group: viewSession(core.groups[action]({ name: group, group, members, by })) };
    },

    async 'POST /api/dispatch'({ from, permission_mode: permissionMode, ...input }) {
      const { session, message } = await core.dispatch({ ...input, permissionMode, from: senderOf(from).id });
      return { session: viewSession(session), message: viewMessage(message) };
    },

    async 'POST /api/close'({ session }) { return { closed: (await core.close(session, { by: core.user().id })).id }; },

    'POST /api/resume'({ a, b }) { core.resume(a, b); return {}; },
  };
}
