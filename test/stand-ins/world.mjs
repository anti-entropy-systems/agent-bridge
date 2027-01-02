// The whole bridge, with its real adapters, tools and HTTP interface, between simulated agents: no program of an agent is
// started, no model is asked, and everything is in throwaway folders.
//
// What comes in to a simulated session may hold orders, which it carries out one after the other as its turn:
//   [[call tell {"to": address, "text": …}]]  write to a session in the way its kind does; without `to`, to whom the input is from
//   [[call hold {}]]                          stay busy until `release`
//   [[call TOOL {…}]]                         use a tool of the bridge
//   [[say …]]                                 its last words; otherwise it says nothing
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { avatars, cleanUp as endClaude, entries, fakeClaude, keyOf, send } from './claude.mjs';
import { appServer, cleanUp as endCodex, record } from './codex.mjs';
import { cleanUp as endAntigravity, fakeApp, IDLE, NEVER, RUNNING, stamp } from './antigravity.mjs';
import { ordersIn } from '../real/mock-model.mjs';
import { Core } from '../../src/core.mjs';
import { createHttp } from '../../src/daemon.mjs';
import { Store } from '../../src/store.mjs';
import { speak } from '../../src/text.mjs';

const create = Object.fromEntries(await Promise.all(['claude', 'codex', 'antigravity'].map(async (agent) => [agent, (await import(`../../src/adapters/${agent}.mjs`)).default])));
const TOKEN = 'the-token';

export const order = (name, input = {}) => `[[call ${name} ${JSON.stringify(input)}]]`;
export const tell = (text, to) => order('tell', { text, to });

export async function until(what, probe, timeout = 8000) {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(10)) { const hit = await probe(); if (hit) return hit; }
  throw new Error(`never happened: ${typeof what === 'function' ? what() : what}`);
}

export async function createWorld({ loopGuard } = {}) {
  speak('en');
  const home = mkdtempSync(join(tmpdir(), 'bridge-world-'));
  const store = new Store(':memory:');
  const server = await appServer();
  const app = fakeApp();
  app.wakes = false; // the conversations here read their mail by themselves
  await app.open();
  const people = new Map(); // id of a session -> how it behaves
  const logs = [];
  const world = { store, server, app, logs, people, inbox: [], home };

  // --- the bridge -----------------------------------------------------------

  let http;
  let reaper;
  world.start = async () => {
    const core = new Core({ store, syncDelay: 0, answers: join(home, 'answers'), ...(loopGuard && { loopGuard }) });
    const config = {
      home, port: 1, claude: { tick: 50 }, codex: { port: server.port, emptyMs: 1e9 }, antigravity: { data: app.data, projects: app.projects, tick: 20 },
    };
    for (const agent of ['claude', 'codex', 'antigravity']) {
      const adapter = create[agent]({
        core, config, kv: store.kv(agent), log: (level, text, error) => logs.push(`${level} ${agent}: ${text} ${error?.stack ?? ''}`),
        held: async () => [...people.values()].filter((p) => p.kind === 'codex plain').map((p) => p.nativeId),
      });
      // Only the start of the program is left out. What it is started with has tests of its own.
      if (agent === 'claude') adapter.launch = async ({ cwd, name }) => { const p = await world.open('claude', name, { cwd }); return { nativeId: p.nativeId, pid: p.claude.pid, meta: { pipe: p.claude.pipe, transcript: p.claude.transcript } }; };
      core.register(adapter);
    }
    await core.start();
    reaper = setInterval(() => core.reap(), 500); // the daemon does it every ten seconds
    http = createHttp({ core, token: TOKEN, version: '1', log: (...line) => logs.push(line.join(' ')), onStop: () => {} });
    await new Promise((done) => http.listen(0, '127.0.0.1', done));
    world.core = core;
    world.origin = `http://127.0.0.1:${http.address().port}`;
  };
  world.stop = async () => { clearInterval(reaper); http.closeAllConnections(); await new Promise((done) => http.close(done)); await world.core.stop(); };
  world.api = async (method, path, body) => {
    const res = await fetch(`${world.origin}${path}`, { method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${TOKEN}` } });
    const answer = await res.json();
    if (!res.ok) throw new Error(answer.error);
    return answer;
  };

  // --- the sessions ---------------------------------------------------------

  /** One input of a session, as a turn of its own. */
  async function turn(person, { from, text, form }) {
    const entry = { to: person.id, from, text, form, at: Date.now() };
    world.inbox.push(entry);
    let words = '';
    for (const { say, call, input } of ordersIn(text)) {
      if (say !== undefined) words = say;
      else if (call === 'hold') await new Promise((done) => { person.release = done; });
      else if (call === 'tell') await person.tell(input.to ?? from, input.text);
      else (person.results ??= []).push(await person.use(call, input));
    }
    // No model answers before the bridge is done with handing over what it answers.
    if (person.says) { words = person.says; person.says = undefined; }
    await until('the message is handed over', () => !store.messagesIn('sending').some((m) => m.to === person.id));
    return words;
  }
  /** What a tool answers this session: its text, or what went wrong. */
  const toolFor = (person, agent, identity) => async (name, args) => {
    try { return (await world.api('POST', '/tool', { agent, name, args, ...identity() })).text; } catch (error) { return `ERROR ${error.message}`; }
  };

  const windows = [];
  const kinds = {
    async claude(name, { cwd = home } = {}) {
      const claude = await fakeClaude({ name, cwd });
      const hook = (event, payload) => claude.hook(world.core.adapters.get('claude'), event, payload);
      const person = { nativeId: claude.sessionId, agent: 'claude', claude };
      let read = 0;
      return Object.assign(person, {
        arrive: () => hook('SessionStart', { source: 'startup' }),
        next() { while (read < claude.frames.length) { const frame = claude.frames[read++]; if (frame.type === 'user') return frame; } return null; },
        async take(frame) {
          const { content } = frame.message;
          claude.write({ status: 'busy' });
          await hook('UserPromptSubmit');
          appendFileSync(claude.transcript, `${JSON.stringify({ type: 'user', origin: { kind: 'peer', msg_id: frame.msg_id }, message: frame.message })}\n`);
          const words = await turn(person, { from: /from="(uds:[^"]+)"/.exec(content)?.[1], text: content, form: content });
          claude.write({ status: 'idle' });
          await hook('Stop', { last_assistant_message: words });
        },
        /** SendMessage: straight into the inbox at that address, be it a session or an avatar. */
        async tell(to, text, { hooked = true } = {}) {
          const before = hooked && await hook('PreToolUse', { tool_name: 'SendMessage', tool_input: { to, message: text } });
          if (before?.hookSpecificOutput?.permissionDecision === 'deny') throw new Error(before.hookSpecificOutput.permissionDecisionReason);
          const pipe = to.replace(/^uds:/, '');
          const entry = entries().find((e) => e.messagingSocketPath === pipe);
          if (!entry) throw new Error(`Claude knows nobody at ${to}`);
          const id = randomUUID();
          await send(pipe, JSON.parse(readFileSync(keyOf(entry.pid, pipe), 'utf8')).peerToken, {
            msgV: 1, msg_id: id, type: 'user', from: `uds:${claude.pipe}`,
            message: { role: 'user', content: `<cross-session-message from="uds:${claude.pipe}" from-name="${name}">\n${text}\n</cross-session-message>` },
          });
          await hook('PostToolUse', { tool_name: 'SendMessage', tool_input: { to, message: text }, tool_response: [{ type: 'text', text: JSON.stringify({ success: true, msg_id: id }) }] });
        },
        use: toolFor(person, 'claude', () => ({ env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe } })),
        async leave() { await hook('SessionEnd', { reason: 'prompt_input_exit' }); await claude.close(); },
      });
    },

    /** On the shared server: in a window of its own, or without one. */
    async codex(name, { nativeId, cwd = home, window } = {}) {
      const person = { nativeId: nativeId ?? randomUUID(), agent: 'codex' };
      const inputs = [];
      return Object.assign(person, {
        async arrive() {
          if (nativeId) return;
          server.start(person.nativeId, { cwd, name });
          if (window) await world.core.adapters.get('codex').onHook({ event: 'window', payload: { threadId: person.nativeId, pid: window }, env: {} });
        },
        inputs, next: () => inputs.shift(),
        async take({ input, clientUserMessageId }) {
          const thread = server.threads.get(person.nativeId);
          server.status(person.nativeId, 'active');
          const { text } = input[0];
          const words = await turn(person, { from: /<source_thread_id>([^<]+)</.exec(text)?.[1], text, form: text });
          const items = [server.taken({ clientUserMessageId, input }), ...(words ? [{ type: 'agentMessage', phase: 'final_answer', text: words }] : [])];
          thread.items.push(...items.slice(1));
          thread.turns.push({ id: 't', status: 'completed', items });
          server.status(person.nativeId, 'idle');
        },
        async tell(to, text) { const said = await person.use('send_message_to_thread', { threadId: to, prompt: text }); if (said.startsWith('ERROR')) throw new Error(said); },
        use: toolFor(person, 'codex', () => ({ meta: { threadId: person.nativeId } })),
        leave: async () => server.close(person.nativeId),
      });
    },

    /** Opened without the launcher: what it gets waits in Codex's queue, and only its file tells what it does. */
    async 'codex plain'(name, { cwd = home } = {}) {
      const person = { nativeId: randomUUID(), agent: 'codex' };
      const file = record(person.nativeId);
      file.end('');
      return Object.assign(person, {
        async arrive() { server.open(person.nativeId, { cwd, name, status: { type: 'notLoaded' }, path: file.path }); },
        next() { const item = [...server.queue.values()].find((q) => q.threadId === person.nativeId); if (item) server.queue.delete(item.id); return item; },
        async take(item) {
          file.read(item);
          const { text } = item.input[0];
          file.end(await turn(person, { from: /<source_thread_id>([^<]+)</.exec(text)?.[1], text, form: text }));
        },
        async tell(to, text) { const said = await person.use('send_message', { to, message: text }); if (said.startsWith('ERROR')) throw new Error(said); },
        use: toolFor(person, 'codex', () => ({ meta: { threadId: person.nativeId } })),
        leave: async () => {},
      });
    },

    async antigravity(name, { nativeId, project = 'p1' } = {}) {
      const person = { nativeId: nativeId ?? app.add({ title: name, project }), agent: 'antigravity' };
      const seen = new Set();
      return Object.assign(person, {
        async arrive() {},
        /** One the bridge has just made reads nothing before it is told to run. */
        next: () => app.state(person.nativeId).updateTime && app.mail(person.nativeId).sort((a, b) => a.timestamp.localeCompare(b.timestamp)).find((m) => !seen.has(m.id)),
        async take(mail) {
          seen.add(mail.id);
          app.set(person.nativeId, { status: RUNNING, last_modified_time: stamp() });
          app.read(person.nativeId, [...seen]);
          const words = await turn(person, { from: mail.sender, text: mail.content, form: mail });
          app.turn(person.nativeId, words);
          app.set(person.nativeId, { status: IDLE, last_modified_time: stamp() });
        },
        /** Its own tool reaches the conversations of its project, where others have their avatars. */
        async tell(to, text) { if (!app.conversations.has(to)) throw new Error(`Antigravity knows no conversation ${to}`); app.post(to, person.nativeId, text); },
        use: toolFor(person, 'antigravity', () => ({ meta: { 'antigravity.google/conversation_id': person.nativeId } })),
        async leave() { app.archive(person.nativeId); app.set(person.nativeId, { status: IDLE, last_modified_time: stamp() }); },
      });
    },
  };
  /** A process stands for the window, so that closing that ends the session as it does in earnest. */
  kinds['codex window'] = async (name, options) => {
    const window = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    windows.push(window);
    return Object.assign(await kinds.codex(name, { ...options, window: window.pid }), { window, leave: async () => { window.kill(); } });
  };

  /** Open a session and wait until the bridge knows it. */
  world.open = async (kind, name, options) => {
    const person = await kinds[kind](name, options);
    Object.assign(person, { kind, name, id: `${person.agent}:${person.nativeId}`, work: Promise.resolve() });
    people.set(person.id, person);
    await person.arrive();
    await until(() => `${kind} ${name} registers\n${logs.slice(-5).join('\n')}`, () => store.session(person.id)?.status === 'live', 12_000);
    return person;
  };
  world.close = async (person) => { gone.add(person.id); people.delete(person.id); await person.leave(); };

  // --- time goes by ---------------------------------------------------------

  let calls = 0;
  let over = false;
  const errors = [];
  const turning = new Set();
  const gone = new Set();
  const living = (async () => {
    for (; !over; await sleep(5)) {
      for (const { method, params } of server.calls.slice(calls)) {
        calls += 1;
        if (method !== 'turn/start') continue;
        // One the bridge has opened by itself.
        if (gone.has(`codex:${params.threadId}`)) continue;
        if (!people.has(`codex:${params.threadId}`)) { const p = await kinds.codex('', { nativeId: params.threadId }); people.set(`codex:${params.threadId}`, Object.assign(p, { kind: 'codex', name: '', id: `codex:${params.threadId}` })); }
        people.get(`codex:${params.threadId}`).inputs?.push(params);
      }
      for (const { id, tags } of app.conversations.values()) {
        if (!tags?.includes('agent-bridge') && !gone.has(`antigravity:${id}`) && !people.has(`antigravity:${id}`) && app.state(id).updateTime) people.set(`antigravity:${id}`, Object.assign(await kinds.antigravity('', { nativeId: id }), { kind: 'antigravity', name: '', id: `antigravity:${id}` }));
      }
      for (const person of people.values()) {
        if (turning.has(person)) continue;
        const input = person.next();
        if (!input) continue;
        turning.add(person);
        person.take(input).catch((error) => errors.push(`${person.id}: ${error.stack}`)).finally(() => turning.delete(person));
      }
    }
  })();

  // --- looking at it --------------------------------------------------------

  /** What has come in to a session that holds these words. */
  world.got = (person, word) => world.inbox.filter((m) => m.to === person.id && m.text.includes(word));
  world.fromUser = async (person, body) => (await world.api('POST', '/api/messages', { from: 'user', to: person.id, body })).messages[0];
  /** What the user has been told by a session. */
  world.toUser = (person, word) => store.recentMessages(500, 0).filter((m) => m.from === person.id && m.to.startsWith('human:') && m.body.includes(word));
  /** The address under which `from` can write to `to` with its own tool, looked up as an agent does. */
  world.addressFor = async (from, to) => {
    // Claude looks at its own list of sessions, where the bridge shows all others.
    if (from.agent === 'claude') return `uds:${(await until(`${to.id} in the list of Claude`, () => entries().find((e) => e.sessionId === to.nativeId))).messagingSocketPath}`;
    const line = (await from.use('list_sessions', { query: to.nativeId })).split('\n').find((l) => l.startsWith(to.id));
    if (!line) throw new Error(`${from.kind} does not see ${to.kind}: ${JSON.stringify(store.session(to.id))}`);
    return /address: (\S+)/.exec(line)?.[1] ?? to.id;
  };
  world.quiet = () => until('everybody has finished', () => !turning.size);
  world.check = () => { if (errors.length) throw new Error(errors.join('\n')); };
  world.end = async () => {
    over = true;
    await living;
    for (const window of windows) window.kill();
    await world.stop();
    await Promise.all([endClaude(), endCodex(), endAntigravity()]);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  };
  await world.start();
  return world;
}
export { avatars };
