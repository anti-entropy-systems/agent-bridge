import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lacksElevation, loadConfig, loadToken, logger } from './config.mjs';
import { BridgeError, Core, explain, withoutAdvice } from './core.mjs';
import { createDashboard } from './dashboard.mjs';
import { Store } from './store.mjs';
import { tools } from './tools.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const REAP_EVERY = 10_000;
const AGENTS = ['claude', 'codex', 'antigravity'];

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

const reply = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

export function createHttp({ core, token, log, version, onStop }) {
  const dashboard = createDashboard({ core, token, version });
  const expected = Buffer.from(`Bearer ${token}`);
  const authorized = (req) => {
    const given = Buffer.from(req.headers.authorization ?? '');
    return !req.headers.origin && given.length === expected.length && timingSafeEqual(given, expected);
  };

  return createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    const { localPort: port } = req.socket;
    let forAgent = false;
    try {
      // Another name would mean a web site that points its own name at this computer.
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return reply(res, 421, { error: 'wrong host' });
      for (const adapter of core.adapters.values()) {
        const route = adapter.routes?.[`${req.method} ${path}`];
        if (route) return await route(req, res);
      }
      if (req.method === 'GET' && path === '/') return dashboard.open(req, res);
      const action = dashboard.routes[`${req.method} ${path}`];
      if (!authorized(req) && !(action && dashboard.fromPage(req))) return reply(res, 401, { error: 'unauthorized' });
      if (action) return req.method === 'GET' ? action(req, res) : reply(res, 200, await action(await readBody(req)));
      if (req.method === 'POST' && path === '/dashboard') return reply(res, 200, { url: dashboard.address(port) });
      if (req.method === 'GET' && path === '/health') {
        const agents = {};
        for (const a of core.adapters.values()) {
          try { agents[a.agent] = await a.health(); } catch (error) { agents[a.agent] = { ok: false, degraded: error.message }; }
        }
        return reply(res, 200, { ok: true, version, pid: process.pid, agents });
      }
      if (req.method === 'POST' && path === '/stop') {
        reply(res, 200, { ok: true });
        return onStop?.();
      }
      if (req.method === 'POST' && path === '/hook') {
        const { agent, ...hook } = await readBody(req);
        return reply(res, 200, { output: (await core.adapter(agent).onHook(hook)) ?? null });
      }
      if (req.method === 'POST' && path === '/tool') {
        const { agent, asUser, name, args = {}, env = {}, meta = {} } = await readBody(req);
        forAgent = Boolean(agent);
        const tool = tools.find((t) => t.name === name);
        if (!tool) throw new BridgeError(`unknown tool "${name}"`);
        const caller = agent ? await core.adapter(agent).identify({ env, meta }) : asUser ? core.user().id : null;
        const text = await tool.run(core, args, caller);
        return reply(res, 200, { text: forAgent ? text : withoutAdvice(text) });
      }
      return reply(res, 404, { error: `no route ${req.method} ${path}` });
    } catch (error) {
      if (!(error instanceof BridgeError)) log('error', `${req.method} ${path}`, error);
      if (!res.headersSent) reply(res, error instanceof BridgeError ? 400 : 500, { error: forAgent ? explain(error) : withoutAdvice(error.message) });
      else res.destroy();
    }
  });
}

export async function main() {
  const config = loadConfig();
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
  const core = new Core({ store, log, loopGuard: config.loopGuard });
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
  http = createHttp({ core, token, log, version: VERSION, onStop: () => stop('requested') });
  log('info', `listening on 127.0.0.1:${config.port}, pid ${process.pid}`);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, () => stop(signal));
  process.on('uncaughtException', (error) => log('error', 'uncaught', error));
  process.on('unhandledRejection', (error) => log('error', 'unhandled rejection', error));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
