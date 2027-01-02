import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi } from './api.mjs';
import { lacksElevation, loadConfig, loadToken, logger } from './config.mjs';
import { BridgeError, Core, explain, withoutAdvice } from './core.mjs';
import { createDashboard } from './dashboard.mjs';
import { createMcp, VERSION } from './mcp.mjs';
import { Store } from './store.mjs';
import { languageOf, say, speak } from './text.mjs';
import { checkFields, tools } from './tools.mjs';

const REAP_EVERY = 10_000;
const AGENTS = ['claude', 'codex', 'antigravity'];

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* reported below */ }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BridgeError(say('not json'));
  return body;
}

const reply = (res, status, body) => {
  // A connection kept for the next call would be a dead one after a restart, and that call would fail.
  res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
  // Closed before the request is read to its end, a connection is reset, and the answer lost.
  const end = () => res.end(JSON.stringify(body));
  if (res.req.complete) end(); else res.req.on('end', end).resume();
};

export function createHttp({ core, token, log, version, embedOrigins, onStop }) {
  const api = createApi({ core, version });
  const dashboard = createDashboard({ token, embedOrigins, log, now: core.now });
  const expected = Buffer.from(`Bearer ${token}`);
  const authorized = (req) => {
    const given = Buffer.from(req.headers.authorization ?? '');
    return !req.headers.origin && given.length === expected.length && timingSafeEqual(given, expected);
  };

  /** What a tool answers. Only an agent is told what to do about an error; `caller` is the session it acts for, if any. */
  async function run(name, args = {}, { caller, forAgent }) {
    const tool = tools.find((t) => t.name === name);
    try {
      if (!tool) throw new BridgeError(say('unknown tool', { name }));
      checkFields(tool, args);
      const text = await tool.run(core, args, await caller());
      return forAgent ? text : withoutAdvice(text);
    } catch (error) {
      if (!(error instanceof BridgeError)) log('error', `tool ${name}`, error);
      throw new BridgeError(forAgent ? explain(error) : withoutAdvice(error.message));
    }
  }

  return createServer(async (req, res) => {
    const { pathname: path, searchParams } = new URL(req.url, 'http://localhost');
    const { localPort: port } = req.socket;
    const route = `${req.method} ${path}`;
    try {
      // Another name would mean a web site that points its own name at this computer.
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return reply(res, 421, { error: 'wrong host' });
      for (const adapter of core.adapters.values()) {
        const own = adapter.routes?.[route];
        if (own) return await own(req, res);
      }
      if (route === 'GET /') return dashboard.open(req, res);
      const byToken = authorized(req);
      if (!byToken && !dashboard.fromPage(req, route)) return reply(res, 401, { error: 'unauthorized' });
      if (Object.hasOwn(api, route)) {
        const input = req.method === 'GET' ? Object.fromEntries(searchParams) : await readBody(req);
        if (!byToken && req.method === 'POST') input.from = 'user'; // the page is the user's
        const answer = await api[route](input, res);
        return answer && reply(res, 200, answer);
      }
      if (route === 'POST /dashboard') return reply(res, 200, { url: dashboard.address(req.headers.host) });
      if (route === 'GET /health') {
        const agents = {};
        for (const a of core.adapters.values()) {
          try { agents[a.agent] = await a.health(); } catch (error) { agents[a.agent] = { ok: false, degraded: error.message }; }
        }
        return reply(res, 200, { ok: true, version, pid: process.pid, agents });
      }
      if (route === 'POST /stop') {
        req.socket.once('close', () => onStop?.()); // once the answer is out
        return reply(res, 200, { ok: true });
      }
      if (route === 'POST /hook') {
        const { agent, ...hook } = await readBody(req);
        return reply(res, 200, { output: (await core.adapter(agent).onHook(hook)) ?? null });
      }
      if (route === 'POST /tool') {
        const { agent, asUser, name, args, env = {}, meta = {} } = await readBody(req);
        const caller = () => (agent ? core.adapter(agent).identify({ env, meta }) : asUser ? core.user().id : null);
        return reply(res, 200, { text: await run(name, args, { caller, forAgent: Boolean(agent) }) });
      }
      if (route === 'POST /mcp') {
        const session = searchParams.get('session');
        const caller = session ? core.whom(session) : null;
        const answer = createMcp({
          agent: core.adapters.has(caller?.agent) ? caller.agent : 'claude',
          run: (name, args) => run(name, args, { caller: () => caller?.id, forAgent: true }),
        });
        const response = await answer(await readBody(req));
        return response ? reply(res, 200, response) : res.writeHead(202).end();
      }
      if (path === '/mcp') return reply(res, 405, { error: 'POST only' });
      return reply(res, 404, { error: `no route ${route}` });
    } catch (error) {
      if (!(error instanceof BridgeError)) log('error', route, error);
      if (!res.headersSent) reply(res, error instanceof BridgeError ? 400 : 500, { error: error.message });
      else res.destroy();
    }
  });
}

export async function main() {
  const config = loadConfig();
  speak(languageOf(config));
  const log = logger('daemon');
  const token = loadToken();
  if (lacksElevation(config)) {
    log('error', 'not started: no administrator rights');
    process.exit(1);
  }

  // Listening comes first: the port is the lock that keeps the machine to one daemon.
  let http = null;
  const gate = createServer((req, res) => (http ? http.emit('request', req, res) : reply(res, 503, { error: 'starting' })));
  gate.requestTimeout = 0;
  await new Promise((resolve, reject) => gate.once('error', reject).listen(config.port, '127.0.0.1', resolve))
    .catch((error) => { if (error.code === 'EADDRINUSE') process.exit(0); throw error; });

  const store = new Store(join(config.home, 'bridge.db'));
  const core = new Core({ store, log, loopGuard: config.loopGuard, answers: join(config.home, 'answers') });
  for (const agent of config.adapters ?? AGENTS) {
    try {
      const { default: create } = await import(`./adapters/${agent}.mjs`);
      core.register(create({ core, config, kv: store.kv(agent), log: (level, text, error) => log(level, `${agent}: ${text}`, error) }));
    } catch (error) { log('error', `${agent}: adapter not loaded`, error); }
  }
  await core.start();
  const reaper = setInterval(() => core.reap(), REAP_EVERY);

  let stopping = false;
  const stop = async (why) => {
    if (stopping) return;
    stopping = true;
    log('info', `stopping: ${why}`);
    clearInterval(reaper);
    await core.stop();
    store.close();
    process.exit(0);
  };
  http = createHttp({ core, token, log, version: VERSION, embedOrigins: config.embedOrigins, onStop: () => stop('requested') });
  log('info', `listening on 127.0.0.1:${config.port}, pid ${process.pid}`);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, () => stop(signal));
  process.on('uncaughtException', (error) => log('error', 'uncaught', error));
  process.on('unhandledRejection', (error) => log('error', 'unhandled rejection', error));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
