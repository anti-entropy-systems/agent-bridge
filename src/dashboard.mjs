// The page at `/` and the API behind it. What is sent from there comes from the user, not from an agent.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BridgeError, HUMAN, withoutAdvice } from './core.mjs';

const PAGE = new URL('../web/index.html', import.meta.url);
const LIMITS = { sessions: 500, messages: 200 };
const DAY = 86_400_000;
const KEY_LIFE = 10 * 60_000;
const MAX_BACKLOG = 8 << 20;

const same = (a, b) => {
  const [x, y] = [a, b].map((text) => createHash('sha256').update(text ?? '').digest());
  return timingSafeEqual(x, y);
};

const LOCKED = `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>agent-bridge</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:34em;margin:20vh auto;padding:0 1.5em}code{font-size:1.05em;font-weight:600}</style>
<p>This browser has not been let in yet. Run <code>agent-bridge dashboard</code> in a terminal: it opens this page, and after that a bookmark works too.</p>
<p lang="zh">这个浏览器还没有权限。请在终端运行 <code>agent-bridge dashboard</code>：它会打开本页面，之后用书签也能直接进入。</p>`;

const viewSession = (s) => ({
  id: s.id, agent: s.agent, kind: s.kind, lineage: s.lineage, name: s.name, cwd: s.cwd, pid: s.pid,
  live: s.status === 'live', activity: s.activity, reachable: !s.meta.unreachable,
  createdAt: s.createdAt, activeAt: s.activeAt, endedAt: s.endedAt, endReason: s.endReason,
});

const viewMessage = ({ detail, ...m }) => ({ ...m, detail: withoutAdvice(detail) });

export function createDashboard({ core, token, version }) {
  const { store } = core;
  const pass = createHmac('sha256', token).update('dashboard').digest('hex');
  const keys = new Map(); // key -> when it expires
  const streams = new Set();
  const changed = new Map(); // 'kind id' -> [kind, what changed], sent together shortly after
  const shown = new Map(); // session id -> what the pages were last told about it
  const page = readFileSync(PAGE, 'utf8');
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => `'sha256-${createHash('sha256').update(code).digest('base64')}'`);
  let flushing;

  const policy = `default-src 'none'; script-src ${scripts.join(' ')}; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; `
    + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

  // --- live updates ---------------------------------------------------------

  function write(res, event, data) {
    // A page that has stopped reading reconnects and starts from a new snapshot.
    if (res.writableLength > MAX_BACKLOG) res.destroy();
    else res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  store.onChange = (kind, what) => {
    if (!streams.size) return;
    changed.set(`${kind} ${typeof what === 'string' ? what : JSON.stringify(what)}`, [kind, what]);
    flushing ??= setTimeout(flush, 30);
  };

  function flush() {
    clearTimeout(flushing);
    flushing = null;
    const events = [...changed.values()].map(([kind, what]) => {
      if (kind === 'message') return [kind, viewMessage(store.message(what))];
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
    return { version, at: core.now(), messages: messages.map(viewMessage), sessions: views, edges, paused };
  }

  function stream(req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    write(res, 'snapshot', snapshot());
    streams.add(res);
    const beat = setInterval(() => res.write(': still here\n\n'), 15_000);
    res.on('error', () => {}).on('close', () => { clearInterval(beat); streams.delete(res); });
  }

  // --- access -----------------------------------------------------------------

  const cookieName = (req) => `agent_bridge_${req.socket.localPort}`; // cookies do not keep ports apart

  const holdsPass = (req) => (req.headers.cookie ?? '').split('; ').some((c) => c.startsWith(`${cookieName(req)}=`) && same(c.split('=')[1], pass));

  const sendPage = (res, status, body, headers) => {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', ...headers,
    });
    res.end(body);
  };

  function open(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const key = url.searchParams.get('key');
    if (key && [...keys].some(([known, until]) => until > core.now() && same(known, key))) {
      url.searchParams.delete('key');
      return sendPage(res, 303, '', {
        location: `/${url.search}`, 'set-cookie': `${cookieName(req)}=${pass}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${400 * 86_400}`,
      });
    }
    return holdsPass(req) ? sendPage(res, 200, page, { 'content-security-policy': policy }) : sendPage(res, 401, LOCKED);
  }

  return {
    open,

    /** The address that lets a browser in. It works for a few minutes; the cookie it leaves lasts. */
    address(port) {
      for (const [key, until] of keys) if (until <= core.now()) keys.delete(key);
      const key = randomBytes(24).toString('hex');
      keys.set(key, core.now() + KEY_LIFE);
      return `http://127.0.0.1:${port}/?key=${key}`;
    },

    /** Whether the page itself sent this. SameSite does not tell local ports apart, so the browser's own word on the origin has to. */
    fromPage: (req) => holdsPass(req)
      && [undefined, `http://${req.headers.host}`].includes(req.headers.origin)
      && [undefined, 'same-origin'].includes(req.headers['sec-fetch-site'])
      && (req.method === 'GET' || /^application\/json\b/.test(req.headers['content-type'] ?? '')),

    routes: {
      'GET /api/events': stream,
      async 'POST /api/messages'({ to, body, replyTo }) {
        const { id: from } = core.user();
        const sent = to === '*' ? await core.broadcast({ from, body }) : [await core.send({ from, to, body, replyTo })];
        return { messages: sent.map(viewMessage) };
      },
      'POST /api/resume'({ a, b }) { core.resume(a, b); return {}; },
    },
  };
}
