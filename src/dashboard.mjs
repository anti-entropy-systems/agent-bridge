// The page at `/` and who may open it. What it sends comes from the user, not from an agent.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

const PAGE = new URL('../web/index.html', import.meta.url);
const KEY_LIFE = 10 * 60_000;
/** All of the API that the page needs; the rest takes the token. */
const FOR_PAGE = new Set(['GET /api/events', 'POST /api/messages', 'POST /api/groups', 'POST /api/resume']);

const same = (a, b) => {
  const [x, y] = [a, b].map((text) => createHash('sha256').update(text ?? '').digest());
  return timingSafeEqual(x, y);
};

const LOCKED = `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>agent-bridge</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:34em;margin:20vh auto;padding:0 1.5em}code{font-size:1.05em;font-weight:600}</style>
<p>This browser has not been let in yet. Run <code>agent-bridge dashboard</code> in a terminal: it opens this page, and after that a bookmark works too.</p>
<p lang="zh">这个浏览器还没有权限。请在终端运行 <code>agent-bridge dashboard</code>：它会打开本页面，之后用书签也能直接进入。</p>`;

/** `embedOrigins` are the pages that may show the dashboard in a frame of theirs, such as "http://127.0.0.1:5173". */
export function createDashboard({ token, embedOrigins = [], now, log }) {
  const pass = createHmac('sha256', token).update('dashboard').digest('hex');
  const keys = new Map(); // key -> when it expires
  const page = readFileSync(PAGE, 'utf8');
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => `'sha256-${createHash('sha256').update(code).digest('base64')}'`);
  const framedBy = [embedOrigins].flat().filter((origin) => {
    if (URL.canParse(origin) && new URL(origin).origin === origin) return true;
    log('warn', `embedOrigins: "${origin}" is ignored, it is not an origin such as http://127.0.0.1:5173`);
    return false;
  });

  const policy = `default-src 'none'; script-src ${scripts.join(' ')}; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; `
    + "base-uri 'none'; form-action 'none'; "
    + `frame-ancestors ${framedBy.join(' ') || "'none'"}`;

  const cookieName = (req) => `agent_bridge_${req.socket.localPort}`; // cookies do not keep ports apart

  const holdsPass = (req) => (req.headers.cookie ?? '').split('; ').some((c) => c.startsWith(`${cookieName(req)}=`) && same(c.split('=')[1], pass));

  const sendPage = (res, status, body, headers) => {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
      'content-security-policy': policy, ...headers,
    });
    res.end(body);
  };

  function open(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const key = url.searchParams.get('key');
    if (key && [...keys].some(([known, until]) => until > now() && same(known, key))) {
      url.searchParams.delete('key');
      return sendPage(res, 303, '', {
        location: `/${url.search}`, 'set-cookie': `${cookieName(req)}=${pass}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${400 * 86_400}`,
      });
    }
    return holdsPass(req) ? sendPage(res, 200, page) : sendPage(res, 401, LOCKED);
  }

  return {
    open,

    /** The address that lets a browser in. It works for a few minutes; the cookie it leaves lasts. */
    address(host) {
      for (const [key, until] of keys) if (until <= now()) keys.delete(key);
      const key = randomBytes(24).toString('hex');
      keys.set(key, now() + KEY_LIFE);
      return `http://${host}/?key=${key}`;
    },

    /** Whether the page itself sent this. SameSite does not tell local ports apart, so the browser's own word on the origin has to. */
    fromPage: (req, route) => FOR_PAGE.has(route) && holdsPass(req)
      && [undefined, `http://${req.headers.host}`].includes(req.headers.origin)
      && [undefined, 'same-origin'].includes(req.headers['sec-fetch-site'])
      && (req.method === 'GET' || /^application\/json\b/.test(req.headers['content-type'] ?? '')),
  };
}
