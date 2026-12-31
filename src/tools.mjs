import { BridgeError, HUMAN } from './core.mjs';
import { say } from './text.mjs';

const AGENT = { type: 'string', enum: ['claude', 'codex', 'antigravity'] };
const EVERYONE = '"*" is every live session on this machine: each is woken up, so only if the user wants that';
const REPLY_TO = { type: 'string', description: 'Id of the message this answers. Leave it out and it is worked out' };

const age = (ms) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  return s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

const state = (s) => (s.status === 'live' ? s.activity : say('ended ago', { age: age(s.endedAt), reason: s.endReason }));

/** `address` is what the caller's own messaging tool takes to reach this session. */
const describe = (s, caller, ...more) => [
  s.id, s.name ?? say('unnamed'), state(s), s.cwd, s.id === caller && say('you'), ...more,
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

const outcome = (m) => (m.to.startsWith(`${HUMAN}:`) ? say('is shown') : say(`is ${m.state}`, m));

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
  const text = (query ?? '').toLowerCase();
  const states = ended || by ? ['starting', 'failed'] : ['starting'];
  return {
    launches: core.store.launches({ states, dispatchedBy, agent, limit })
      .filter((l) => `${l.name} ${l.cwd}`.toLowerCase().includes(text) && l.cwd.toLowerCase().includes((cwd ?? '').toLowerCase())),
    sessions: core.store.search({ query, agent, cwd, dispatchedBy, limit, status: ended ? undefined : 'live' }),
  };
}

/** The tools an agent is shown. One with `agents` exists only for those. `codex-window` is a Codex window on no shared server. */
export const toolsFor = (agent) => tools.filter((t) => !t.agents || t.agents.includes(agent))
  .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

export const tools = [
  {
    name: 'list_sessions',
    description: 'Find sessions of Claude Code, Codex and Antigravity on this machine, live ones first. '
      + 'An `address` is what your own built-in tool for messaging sessions takes to reach that session. '
      + '`query` matches name, folder, id and the text of messages exchanged through the bridge. '
      + 'Dispatched sessions that are still starting are listed too, and with `dispatched_by` those that failed to start.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' }, agent: AGENT, cwd: { type: 'string', description: 'Part of the folder path' },
        dispatched_by: { type: 'string', description: 'Only what this session dispatched: its id or name, "me" for yourself, "user" for your user' },
        include_ended: { type: 'boolean', default: false }, limit: { type: 'integer', default: 30, minimum: 1, maximum: 200 },
      },
    },
    run(core, args, caller) {
      const { launches, sessions } = find(core, args, caller);
      if (!sessions.length && !launches.length) return say(args.include_ended ? 'none' : 'none live');
      const address = addressFor(core, caller);
      return [...launches.map(describeLaunch), ...sessions.map((s) => describe(s, caller, describeOrigin(core, s), address(s)))].join('\n');
    },
  },
  {
    name: 'session_graph',
    description: 'Show how sessions relate: who dispatched whom, subagents, forks, /clear successors, and who has messaged whom. '
      + 'Starts from this session unless `session` is given.',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Session id, unique id prefix, or name' },
        depth: { type: 'integer', default: 2, minimum: 1, maximum: 6 },
      },
    },
    run(core, { session, depth = 2 }, caller) {
      const { nodes, edges } = core.graph(session ?? needCaller(caller), depth);
      const lines = edges.map((e) => `${e.parent} -${e.kind}${e.count ? ` x${e.count}` : ''}-> ${e.child}`);
      return [say('sessions'), ...nodes.map((s) => describe(s, caller)), '', say('relations'), ...(lines.length ? lines : [say('no relations')])].join('\n');
    },
  },
  {
    name: 'dispatch',
    description: 'Start an independent agent session and give it a task. It is a full session of its own, not a subagent: '
      + 'it keeps running after you finish, and can be messaged like any other session. '
      + 'Its reply, or its final text if it does not reply, arrives as a message from it; do not poll.',
    inputSchema: {
      type: 'object', required: ['agent', 'prompt'],
      properties: {
        agent: AGENT,
        prompt: { type: 'string', description: 'The whole task. The new session knows nothing about this conversation.' },
        cwd: { type: 'string', description: 'Folder to work in; defaults to yours' },
        model: { type: 'string' }, effort: { type: 'string' }, name: { type: 'string' },
        permission_mode: { type: 'string', description: 'What it may do without asking, in the words of that agent. Leave it out unless the user wants a certain one' },
        args: { type: 'array', items: { type: 'string' }, description: 'More arguments for the command line of claude or codex, for what has no field here' },
        visible: { type: 'boolean', default: true, description: 'Open it where the user can watch and take over' },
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
    description: 'Send a message to a session of another agent. Prefer your own built-in way of messaging sessions when the recipient '
      + 'appears there; use this when it does not.',
    inputSchema: {
      type: 'object', required: ['to', 'message'],
      properties: { to: { type: 'string', description: `Session id, unique id prefix, or name. ${EVERYONE}` }, message: { type: 'string' }, reply_to: REPLY_TO },
    },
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
    description: 'Send a follow-up prompt to an existing Codex task, or to a Claude Code or Antigravity session, in the background. '
      + 'To answer a message, use its source_thread_id. A reply arrives as a message; do not poll for it.',
    inputSchema: {
      type: 'object', required: ['threadId', 'prompt'],
      properties: {
        threadId: { type: 'string', description: `A Codex thread id, or a session id such as claude:... or antigravity:... ${EVERYONE}` },
        prompt: { type: 'string' }, reply_to: REPLY_TO,
      },
    },
    async run(core, { threadId, prompt: body, reply_to: replyTo }, caller) {
      if (threadId === '*') return everyone(core, caller, body);
      const message = await send(core, caller, { to: threadId, body, replyTo });
      const result = JSON.stringify({ threadId });
      return ['sent', 'confirmed'].includes(message.state) ? result : `${result}\n${outcome(message)}`;
    },
  },
  {
    name: 'interrupt',
    description: 'Stop what a session is doing now. The session stays open and can be messaged again.',
    inputSchema: { type: 'object', required: ['session'], properties: { session: { type: 'string' } } },
    run: async (core, { session }) => say('interrupted', await core.interrupt(session)),
  },
  {
    name: 'close_session',
    description: 'End a session that was started with dispatch, and its window. Whatever it is doing is lost. Use it once its work is done and nobody needs it any more.',
    inputSchema: { type: 'object', required: ['session'], properties: { session: { type: 'string' } } },
    run: async (core, { session }, caller) => say('closed', await core.close(session, { by: needCaller(caller) })),
  },
  {
    name: 'set_model',
    description: 'Change the model or the reasoning effort a running session goes on with. What it has done so far stays.',
    inputSchema: {
      type: 'object', required: ['session'],
      properties: { session: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' } },
    },
    async run(core, { session, model, effort }) {
      const { id } = await core.setEngine(session, { model, effort });
      return say('model set', { id, engine: [model, effort].filter(Boolean).join(', ') });
    },
  },
];
