import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { after, before, test } from 'node:test';
import { Core } from '../src/core.mjs';
import { createHttp } from '../src/daemon.mjs';
import { Store } from '../src/store.mjs';

const PAGE = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const SCRIPTS = [...PAGE.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => code);
const TOKEN = 'the-token';
const delivered = [];
let clock = 0;
let core;
let server;
let origin;
let cookie;

/** Like fetch, but it sends the headers a browser would, Host and Origin included. */
const ask = (method, path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const { hostname, port } = new URL(origin);
  const req = request({ method, hostname, port, path, headers: { ...(body && { 'content-type': 'application/json' }), ...headers } }, async (res) => {
    let text = '';
    if (res.headers['content-type'] === 'text/event-stream') return resolve({ status: res.statusCode, headers: res.headers, res });
    for await (const chunk of res) text += chunk;
    return resolve({ status: res.statusCode, headers: res.headers, text });
  });
  req.on('error', reject).end(body && JSON.stringify(body));
});
const fromPage = () => ({ cookie, origin, 'sec-fetch-site': 'same-origin' });
const key = async () => new URL(JSON.parse((await ask('POST', '/dashboard', { headers: { authorization: `Bearer ${TOKEN}` }, body: {} })).text).url).search;

before(async () => {
  core = new Core({ store: new Store(':memory:'), syncDelay: 1e6, now: () => Date.now() + clock });
  for (const agent of ['claude', 'codex']) {
    core.register({
      agent, check: async () => ({ alive: null }), health: async () => ({ ok: true }),
      deliver: async (session, message) => { delivered.push({ to: session.id, body: message.body }); return { state: 'sent' }; },
    });
    core.upsertSession({ agent, nativeId: 'one', name: `${agent} one`, cwd: 'K:/x' });
  }
  server = createHttp({ core, token: TOKEN, version: '1', log: () => {}, onStop: () => {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

test('without a key the page only says which command to run', async () => {
  for (const path of ['/', '/?key=wrong']) {
    const { status, text } = await ask('GET', path);
    assert.equal(status, 401);
    assert.match(text, /agent-bridge dashboard/);
    assert.doesNotMatch(text, /<script/);
  }
});

test('the key is exchanged for a cookie that lasts, and expires itself', async () => {
  const search = await key();
  const { status, headers } = await ask('GET', `/${search}&lang=zh`);
  assert.deepEqual([status, headers.location], [303, '/?lang=zh']);
  assert.match(headers['set-cookie'][0], /; HttpOnly; SameSite=Strict; Max-Age=\d{8}$/);
  cookie = headers['set-cookie'][0].split(';')[0];
  assert.ok(!cookie.includes(TOKEN));
  assert.equal((await ask('GET', '/', { headers: { cookie } })).text, PAGE);
  clock = 11 * 60_000;
  assert.equal((await ask('GET', `/${search}`)).status, 401);
  clock = 0;
});

test('the page may run its own scripts and nothing else', async () => {
  const policy = (await ask('GET', '/', { headers: { cookie } })).headers['content-security-policy'];
  for (const code of SCRIPTS) assert.ok(policy.includes(`'sha256-${createHash('sha256').update(code).digest('base64')}'`));
  assert.match(policy, /default-src 'none'.*frame-ancestors 'none'/);
  assert.doesNotMatch(policy, /script-src[^;]*unsafe/);
});

test('only pages named in the settings may show the dashboard in a frame', async () => {
  const logged = [];
  const policyWith = async (embedOrigins) => {
    const other = createHttp({ core, token: TOKEN, version: '1', embedOrigins, log: (level, text) => logged.push(text) });
    await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
    const { headers } = await fetch(`http://127.0.0.1:${other.address().port}/`);
    other.closeAllConnections(); other.close();
    return /frame-ancestors [^;]*$/.exec(headers.get('content-security-policy'))[0];
  };
  assert.equal(await policyWith(undefined), "frame-ancestors 'none'");
  assert.equal(await policyWith(['http://127.0.0.1:5173', 'http://localhost:5173']), 'frame-ancestors http://127.0.0.1:5173 http://localhost:5173');
  assert.deepEqual(logged, []);
  assert.equal(await policyWith(['*', "http://x.example; script-src *", 'http://127.0.0.1:5173/']), "frame-ancestors 'none'");
  assert.equal(logged.length, 3);
});

test('the address for a browser is on the host it was asked for on', async () => {
  const { port } = new URL(origin);
  const { text } = await ask('POST', '/dashboard', { headers: { authorization: `Bearer ${TOKEN}`, host: `localhost:${port}` }, body: {} });
  assert.ok(JSON.parse(text).url.startsWith(`http://localhost:${port}/?key=`));
});

test('only the page itself gets at the data', async () => {
  const body = { to: 'claude:one', body: 'hi' };
  const post = async (headers) => (await ask('POST', '/api/messages', { headers, body })).status;
  assert.equal(await post({}), 401);
  assert.equal(await post({ ...fromPage(), cookie: `${cookie.split('=')[0]}=wrong` }), 401);
  assert.equal(await post({ ...fromPage(), origin: 'http://evil.example' }), 401);
  assert.equal(await post({ ...fromPage(), origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-site' }), 401);
  assert.equal(await post({ cookie, 'sec-fetch-site': 'same-site' }), 401);
  assert.equal(await post({ ...fromPage(), 'content-type': 'text/plain' }), 401);
  assert.equal(await post({ ...fromPage(), host: 'evil.example' }), 421);
  assert.equal((await ask('GET', '/api/events', { headers: { cookie, origin: 'http://evil.example' } })).status, 401);
  assert.equal((await ask('POST', '/tool', { headers: fromPage(), body: { name: 'list_sessions' } })).status, 401);
  assert.equal((await ask('POST', '/api/dispatch', { headers: fromPage(), body: { agent: 'codex', prompt: 'x' } })).status, 401);
  assert.deepEqual(delivered, []);
});

test('what is written on the page reaches the agent as its user, and the answer reaches the page', async () => {
  const { res } = await ask('GET', '/api/events', { headers: { cookie } });
  let seen = '';
  res.setEncoding('utf8').on('data', (text) => { seen += text; });
  const events = (name) => seen.split('\n\n').filter((e) => e.startsWith(`event: ${name}\n`)).map((e) => JSON.parse(e.slice(e.indexOf('data: ') + 6)));
  const until = async (check) => { for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10)); assert.ok(check()); };
  try {
    await until(() => events('snapshot').length);
    assert.deepEqual(events('snapshot')[0].sessions.map((s) => s.id).sort(), ['claude:one', 'codex:one']);

    const { status, text } = await ask('POST', '/api/messages', { headers: fromPage(), body: { from: 'codex:one', to: 'claude:one', body: 'How far?' } });
    assert.equal(status, 200);
    const [question] = JSON.parse(text).messages;
    assert.deepEqual([question.state, question.from], ['sent', 'human:dashboard']);
    assert.match(delivered[0].body, /^From your user, .*dashboard\.\n\nHow far\?$/);

    await core.send({ from: 'claude:one', to: question.from, body: 'Done.' });
    await until(() => events('message').some((m) => m.body === 'Done.' && m.state === 'confirmed'));
    assert.equal(events('message').find((m) => m.body === 'Done.').reply_to, question.id);

    const before = seen.length;
    core.setActivity('codex:one', 'unknown');
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(seen.length, before, 'a check that changes nothing visible is not sent');

    const everyone = JSON.parse((await ask('POST', '/api/messages', { headers: fromPage(), body: { to: '*', body: 'Stop.' } })).text).messages;
    assert.deepEqual(everyone.map((m) => m.to).sort(), ['claude:one', 'codex:one']);
    const refused = await ask('POST', '/api/messages', { headers: fromPage(), body: { to: 'claude:gone', body: 'x' } });
    assert.deepEqual([refused.status, JSON.parse(refused.text)], [400, { error: 'no session matches "claude:gone"' }]);
  } finally { res.destroy(); }
});

test('the page makes a group chat, writes to it, changes who is in it and closes it', async () => {
  const change = async (body) => {
    const { status, text } = await ask('POST', '/api/groups', { headers: fromPage(), body });
    assert.equal(status, 200, text);
    return JSON.parse(text).group;
  };
  const group = await change({ action: 'create', group: 'team', members: ['claude:one', 'codex:one'] });
  assert.deepEqual([group.id, group.agent, group.members], ['group:team', 'group', ['claude:one', 'codex:one']]);

  const [sent] = JSON.parse((await ask('POST', '/api/messages', { headers: fromPage(), body: { to: group.id, body: 'Hello all.' } })).text).messages;
  assert.deepEqual([sent.from, sent.to, sent.state], ['human:dashboard', group.id, 'confirmed']);
  const copies = core.store.recentMessages(200, 0).filter((m) => m.batch === sent.id);
  assert.deepEqual(copies.map((m) => [m.from, m.to]).sort(), [[group.id, 'claude:one'], [group.id, 'codex:one']], 'the page puts these on the card of the message their batch names');

  assert.deepEqual((await change({ action: 'remove', group: group.id, members: ['codex:one'] })).members, ['claude:one']);
  assert.deepEqual((await change({ action: 'add', group: group.id, members: ['codex:one'] })).members, ['claude:one', 'codex:one']);
  assert.equal((await change({ action: 'close', group: group.id })).live, false);
});

test('the page resumes a paused pair', async () => {
  core.loopGuard = { messages: 1, seconds: 60 };
  const send = () => core.send({ from: 'claude:one', to: 'codex:one', body: 'x' });
  await send();
  const refused = await send();
  assert.equal(refused.state, 'failed');
  assert.match(refused.detail, /tell your user/);
  assert.equal((await ask('POST', '/api/resume', { headers: fromPage(), body: { a: 'codex:one', b: 'claude:one' } })).status, 200);
  assert.equal((await send()).state, 'sent');
});

test('both languages of the page have the same texts, and every text it uses exists', () => {
  const code = SCRIPTS.at(-1);
  const texts = new Function(`${code.slice(code.indexOf('var I18N'), code.indexOf('var KEY_LANG'))}; return I18N;`)();
  const keys = (table) => Object.keys(table).filter((k) => !k.endsWith('.one')).sort();
  assert.deepEqual(keys(texts.zh), keys(texts.en));
  const used = [...PAGE.matchAll(/\bt\('([\w.]+\w)'/g), ...PAGE.matchAll(/data-i18n(?:-\w+)?="([\w.]+)"/g)].map(([, k]) => k);
  assert.deepEqual(used.filter((k) => !(k in texts.en)), []);
  for (const state of ['sending', 'sent', 'confirmed', 'held', 'failed', 'unconfirmed']) assert.ok(texts.zh[`dlv.${state}`]);
  for (const kind of ['dispatched', 'subagent', 'forked', 'continued', 'member']) assert.ok(texts.zh[`rel.${kind}`]);
});
