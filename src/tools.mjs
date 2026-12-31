import { BridgeError } from './core.mjs';

const AGENT = { type: 'string', enum: ['claude', 'codex', 'antigravity'] };

const age = (ms) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  return s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

const state = (s) => (s.status === 'live' ? s.activity : `ended ${age(s.endedAt)} ago (${s.endReason})`);

/** `address` is what the caller's own messaging tool takes to reach this session. */
export const describe = (s, caller, address) =>
  `${s.id}  ${s.name ?? '(unnamed)'}  ${state(s)}  ${s.cwd ?? ''}${s.id === caller ? '  <- you' : ''}${address ? `  address: ${address}` : ''}`.trimEnd();

const addressFor = (core, caller) => {
  const own = caller && core.adapters.get(core.store.session(caller)?.agent);
  return (s) => (own && s.status === 'live' && s.id !== caller ? own.addressOf?.(s, caller) : undefined);
};

const needCaller = (caller) => {
  if (!caller) throw new BridgeError('this session is not registered with the bridge, so it has no address to send from');
  return caller;
};

const outcome = (m) => ({
  sent: 'Handed to the recipient\'s own message channel.',
  confirmed: 'Delivered: the recipient has it in context.',
  held: `Not delivered yet, held on the recipient's side: ${m.detail}`,
  failed: `NOT delivered: ${m.detail}`,
}[m.state] ?? `${m.state}: ${m.detail ?? ''}`);

async function send(core, caller, to, body) {
  const message = await core.send({ from: needCaller(caller), to, body });
  if (message.state === 'failed') throw new BridgeError(outcome(message));
  return message;
}

/** The tools an agent is shown. One with `agents` exists only for those. */
export const toolsFor = (agent) => tools.filter((t) => !t.agents || t.agents.includes(agent))
  .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

export const tools = [
  {
    name: 'list_sessions',
    description: 'Find sessions of Claude Code, Codex and Antigravity on this machine, live ones first. '
      + 'An `address` is what your own built-in tool for messaging sessions takes to reach that session. '
      + '`query` matches name, folder, id and the text of messages exchanged through the bridge.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' }, agent: AGENT, cwd: { type: 'string', description: 'Part of the folder path' },
        include_ended: { type: 'boolean', default: false }, limit: { type: 'integer', default: 30, minimum: 1, maximum: 200 },
      },
    },
    run(core, { query, agent, cwd, include_ended: ended = false, limit = 30 }, caller) {
      const found = core.store.search({ query, agent, cwd, limit, status: ended ? undefined : 'live' });
      if (!found.length) return ended ? 'No session matches.' : 'No live session matches. Set include_ended to search ended ones.';
      const address = addressFor(core, caller);
      return found.map((s) => describe(s, caller, address(s))).join('\n');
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
      return `Sessions:\n${nodes.map((s) => describe(s, caller)).join('\n')}\n\nRelations:\n${lines.join('\n') || '(none)'}`;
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
        visible: { type: 'boolean', default: true, description: 'Open it where the user can watch and take over' },
      },
    },
    async run(core, args, caller) {
      const { session, message } = await core.dispatch({ ...args, from: needCaller(caller) });
      const started = `Started ${session.id}${session.name ? ` (${session.name})` : ''}`;
      if (message.state === 'failed') throw new BridgeError(`${started}, but without its task. ${outcome(message)}`);
      return `${started}. Task: ${outcome(message)}`;
    },
  },
  {
    name: 'send_message',
    agents: ['claude', 'antigravity'],
    description: 'Send a message to a session of another agent. Prefer your own built-in way of messaging sessions when the recipient '
      + 'appears there; use this when it does not.',
    inputSchema: {
      type: 'object', required: ['to', 'message'],
      properties: { to: { type: 'string', description: 'Session id, unique id prefix, or name' }, message: { type: 'string' } },
    },
    async run(core, { to, message }, caller) {
      return outcome(await send(core, caller, to, message));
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
        threadId: { type: 'string', description: 'A Codex thread id, or a session id such as claude:... or antigravity:...' },
        prompt: { type: 'string' },
      },
    },
    async run(core, { threadId, prompt }, caller) {
      const message = await send(core, caller, threadId, prompt);
      const result = JSON.stringify({ threadId });
      return ['sent', 'confirmed'].includes(message.state) ? result : `${result}\n${outcome(message)}`;
    },
  },
  {
    name: 'interrupt',
    description: 'Stop what a session is doing now. The session stays open and can be messaged again.',
    inputSchema: { type: 'object', required: ['session'], properties: { session: { type: 'string' } } },
    async run(core, { session }) {
      return `Interrupted ${(await core.interrupt(session)).id}.`;
    },
  },
];
