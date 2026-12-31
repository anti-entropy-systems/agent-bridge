import { BridgeError, GROUP, HUMAN } from './core.mjs';
import { say } from './text.mjs';

// These texts are in the context of every session all the time, so each says only what the names do not.
const AGENTS = ['claude', 'codex', 'antigravity'];
const TO = 'Id or name of a session or group, or whom a message is from. "*" is every session: only if your user wants that';
const text = { type: 'string' };
const REPLY_TO = { type: 'string', description: 'Message id; worked out if left out' };

const age = (ms) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  return s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

const state = (s) => (s.status === 'live' ? s.activity : say('ended ago', { age: age(s.endedAt), reason: s.endReason }));

/** `address` is what the caller's own messaging tool takes to reach this session. */
const describe = (s, caller, ...more) => [
  s.id, s.name ?? say('unnamed'), s.agent === GROUP && s.status === 'live' ? null : state(s), s.cwd, s.id === caller && say('you'), ...more,
].filter(Boolean).join('  ');

const addressFor = (core, caller) => {
  const own = caller && core.adapters.get(core.store.session(caller)?.agent);
  return (s) => {
    const address = own && s.status === 'live' && s.id !== caller && own.addressOf?.(s, caller);
    return address && say('address', { address });
  };
};

/** Who dispatched it, and why its task did not get there if that is so. */
export function originOf(core, s) {
  for (const { id } of core.store.lineage(s.lineage)) {
    const by = core.store.parentOf(id, 'dispatched');
    if (by) return { by, problem: core.store.launchOf(id)?.detail ?? null };
  }
  return null;
}

function describeOrigin(core, s) {
  const origin = originOf(core, s);
  return origin && [say('dispatched by', { id: origin.by }), origin.problem && say('task failed', { detail: origin.problem })].filter(Boolean).join('  ');
}

const describeLaunch = (l) => [
  l.agent, l.name ?? say('unnamed'), say(l.state === 'starting' ? 'starting' : 'launch failed', { age: age(l.updatedAt), reason: l.detail }),
  l.cwd, say('dispatched by', { id: l.parent }),
].filter(Boolean).join('  ');

/** Some agents call a tool without having read what it takes, so the error has to say it. */
export function checkFields({ name: tool, inputSchema: { properties, required = [] } }, args) {
  const missing = required.find((name) => args[name] === undefined);
  const unknown = Object.keys(args).find((name) => !Object.hasOwn(properties, name));
  if (!missing && !unknown) return;
  const fields = Object.keys(properties).map((name) => (required.includes(name) ? name : say('optional', { name }))).join(', ');
  const problem = [unknown && say('field unknown', { name: unknown }), missing && say('field missing', { name: missing })].filter(Boolean).join(' ');
  throw new BridgeError(say('wrong fields', { tool, fields, problem }));
}

const needCaller = (caller) => {
  if (!caller) throw new BridgeError(say('no address'));
  return caller;
};

function outcome(m) {
  if (m.to.startsWith(`${HUMAN}:`)) return say('is shown');
  if (m.to.startsWith(`${GROUP}:`) && m.state === 'confirmed') return [say('is with group'), m.detail].filter(Boolean).join(' ');
  return say(`is ${m.state}`, m);
}

const nameOf = (s) => s.name ?? s.id;
const membersOf = (core, s) => (s.agent === GROUP ? say('in it', { names: core.groups.members(s).map(nameOf).join(', ') }) : null);
const describeGroup = (core, g) => say('group now', { id: g.id, count: g.meta.members.length, names: core.groups.members(g).map((s) => `${nameOf(s)}${s.status === 'live' ? '' : ` (${state(s)})`}`).join(', ') });

async function send(core, caller, { to, body, replyTo }) {
  const message = await core.send({ from: needCaller(caller), to, body, replyTo });
  if (message.state === 'failed') throw new BridgeError(outcome(message));
  return message;
}

/** The text for a message to everyone: one line for each session it did not simply reach. */
async function everyone(core, caller, body) {
  const messages = await core.broadcast({ from: needCaller(caller), body });
  const reached = messages.filter((m) => ['sent', 'confirmed'].includes(m.state));
  const rest = messages.filter((m) => !reached.includes(m)).map((m) => `${m.to}  ${core.store.session(m.to).name ?? say('unnamed')}: ${outcome(m)}`);
  return [say('everyone', { reached: reached.length, all: messages.length }), ...rest].join('\n');
}

/** Sessions, and launches that did not become one (yet), as a search means them. */
export function find(core, { query, agent, cwd, dispatched_by: by, include_ended: ended = false, limit = 30 }, caller) {
  const dispatchedBy = by && core.whom(by, caller).lineage;
  const words = (query ?? '').toLowerCase();
  const states = ended || by ? ['starting', 'failed'] : ['starting'];
  return {
    launches: core.store.launches({ states, dispatchedBy, agent, limit })
      .filter((l) => `${l.name} ${l.cwd}`.toLowerCase().includes(words) && l.cwd.toLowerCase().includes((cwd ?? '').toLowerCase())),
    sessions: core.store.search({ query, agent, cwd, dispatchedBy, limit, status: ended ? undefined : 'live' }),
  };
}

/** The tools an agent is shown. One with `agents` exists only for those. `codex-window` is a Codex window on no shared server. */
export const toolsFor = (agent) => tools.filter((t) => !t.agents || t.agents.includes(agent))
  .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

export const tools = [
  {
    name: 'list_sessions',
    description: 'Find Claude Code, Codex and Antigravity sessions and groups. `query` is matched with names, folders, ids and messages. '
      + 'An `address` in the result is for your own built-in messaging tool.',
    inputSchema: {
      type: 'object',
      properties: {
        query: text, agent: { ...text, enum: [...AGENTS, GROUP] }, cwd: text,
        dispatched_by: { ...text, description: 'A session, "me" or "user"; also shows what failed to start' },
        include_ended: { type: 'boolean' }, limit: { type: 'integer', default: 30, minimum: 1, maximum: 200 },
      },
    },
    run(core, args, caller) {
      const { launches, sessions } = find(core, args, caller);
      if (!sessions.length && !launches.length) return say(args.include_ended ? 'none' : 'none live');
      const address = addressFor(core, caller);
      return [...launches.map(describeLaunch), ...sessions.map((s) => describe(s, caller, describeOrigin(core, s), membersOf(core, s), address(s)))].join('\n');
    },
  },
  {
    name: 'session_graph',
    description: 'Who dispatched, forked, messaged or shares a group with whom, around a session (default: you).',
    inputSchema: { type: 'object', properties: { session: text, depth: { type: 'integer', default: 2, minimum: 1, maximum: 6 } } },
    run(core, { session, depth = 2 }, caller) {
      const { nodes, edges } = core.graph(session ?? needCaller(caller), depth);
      const lines = edges.map((e) => `${e.parent} -${e.kind}${e.count ? ` x${e.count}` : ''}-> ${e.child}`);
      return [say('sessions'), ...nodes.map((s) => describe(s, caller, membersOf(core, s))), '', say('relations'), ...(lines.length ? lines : [say('no relations')])].join('\n');
    },
  },
  {
    name: 'dispatch',
    description: 'Start an independent session, not a subagent: it outlives your turn. Its answer arrives as a message; do not poll.',
    inputSchema: {
      type: 'object', required: ['agent', 'prompt'],
      properties: {
        agent: { ...text, enum: AGENTS },
        prompt: { ...text, description: 'The whole task: it knows nothing of this conversation' },
        cwd: { ...text, description: 'Default: yours' },
        model: text, effort: text, name: text,
        permission_mode: { ...text, description: 'Only if your user wants a certain one' },
        args: { type: 'array', items: text, description: 'Further command line arguments for claude or codex' },
        visible: { type: 'boolean', default: true, description: 'In a window the user can watch' },
      },
    },
    async run(core, { permission_mode: permissionMode, ...args }, caller) {
      const { session, message } = await core.dispatch({ ...args, permissionMode, from: needCaller(caller) });
      const started = say('started', { session: session.name ? `${session.id} (${session.name})` : session.id });
      if (message.state === 'failed') throw new BridgeError(say('without task', { started, outcome: outcome(message) }));
      return say('task outcome', { started, outcome: outcome(message) });
    },
  },
  {
    name: 'send_message',
    agents: ['claude', 'antigravity', 'codex-window'],
    description: 'Message a session or group your own built-in messaging does not list.',
    inputSchema: { type: 'object', required: ['to', 'message'], properties: { to: { ...text, description: TO }, message: text, reply_to: REPLY_TO } },
    async run(core, { to, message: body, reply_to: replyTo }, caller) {
      if (to === '*') return everyone(core, caller, body);
      const message = await send(core, caller, { to, body, replyTo });
      return say('message id', { outcome: outcome(message), id: message.id });
    },
  },
  {
    // Codex connected to a shared server has its own list_threads, read_thread and wait_threads, but not this one.
    name: 'send_message_to_thread',
    agents: ['codex'],
    description: 'Message a Codex thread, a Claude Code or Antigravity session, or a group. To answer, use the source_thread_id. '
      + 'Replies arrive as messages; do not poll.',
    inputSchema: { type: 'object', required: ['threadId', 'prompt'], properties: { threadId: { ...text, description: TO }, prompt: text, reply_to: REPLY_TO } },
    async run(core, { threadId, prompt: body, reply_to: replyTo }, caller) {
      if (threadId === '*') return everyone(core, caller, body);
      const message = await send(core, caller, { to: threadId, body, replyTo });
      const result = JSON.stringify({ threadId });
      return ['sent', 'confirmed'].includes(message.state) && !message.detail ? result : `${result}\n${outcome(message)}`;
    },
  },
  {
    name: 'group',
    description: 'Group chats. To speak in one, message "group:<name>" like a session: all others in it get it. '
      + 'You are in what you create. add/remove without members: you join/leave. history: what was said.',
    inputSchema: {
      type: 'object', required: ['action', 'group'],
      properties: {
        action: { ...text, enum: ['create', 'add', 'remove', 'close', 'history'] },
        group: { ...text, description: 'Its name' }, members: { type: 'array', items: text, description: 'Session ids or names' },
        limit: { type: 'integer', default: 20, minimum: 1, maximum: 200 },
      },
    },
    run(core, { action, group, members, limit = 20 }, caller) {
      const { groups, store } = core;
      if (action === 'history') {
        const { id } = groups.find(group);
        const lines = groups.history({ id }, limit).map((m) => `[${age(m.createdAt)}] ${nameOf(core.current(store.session(m.from)))}: ${m.body}`);
        return lines.join('\n') || say('group empty', { id });
      }
      if (!['create', 'add', 'remove', 'close'].includes(action)) throw new BridgeError(say('group action'));
      const by = store.session(needCaller(caller));
      const now = groups[action]({ name: group, group, members, by });
      if (now.status !== 'live') return say('closed', { id: now.id });
      const line = describeGroup(core, now);
      return action === 'create' ? say('group made', { group: line }) : line;
    },
  },
  {
    name: 'interrupt',
    description: 'Stop the current turn of a session.',
    inputSchema: { type: 'object', required: ['session'], properties: { session: text } },
    run: async (core, { session }) => say('interrupted', await core.interrupt(session)),
  },
  {
    name: 'close_session',
    description: 'End a dispatched session and its window, once nobody needs it.',
    inputSchema: { type: 'object', required: ['session'], properties: { session: text } },
    run: async (core, { session }, caller) => say('closed', await core.close(session, { by: needCaller(caller) })),
  },
  {
    name: 'set_model',
    description: 'Change model or effort of a running session.',
    inputSchema: {
      type: 'object', required: ['session'],
      properties: { session: text, model: text, effort: text },
    },
    async run(core, { session, model, effort }) {
      const { id } = await core.setEngine(session, { model, effort });
      return say('model set', { id, engine: [model, effort].filter(Boolean).join(', ') });
    },
  },
];
