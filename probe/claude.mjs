import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { homedir, hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startMock } from '../test/real/mock-model.mjs';
const T = mkdtempSync(join(tmpdir(), 'p-')); const CFG = join(T, 'cc'); mkdirSync(CFG); writeFileSync(join(CFG, '.claude.json'), '{"hasCompletedOnboarding":true}');
const mock = await startMock({ record: join(T, 'rec.jsonl') });
const env = { ...process.env, CLAUDE_CONFIG_DIR: CFG, ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ANTHROPIC_AUTH_TOKEN: 'none', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
const S = join(CFG, 'sessions'); const sh = (c) => { try { return execFileSync('sh', ['-c', c], { encoding: 'utf8' }).trim(); } catch (e) { return `ERR ${e.message}`; } };
function claude(name) {
  const child = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'default', '--allowedTools', 'Bash,SendMessage,ListAgents', '--name', name], { cwd: T, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = []; let buf = ''; child.stdout.setEncoding('utf8').on('data', (d) => { buf += d; const l = buf.split('\n'); buf = l.pop(); out.push(...l.filter(Boolean).map((x) => JSON.parse(x))); });
  child.stderr.on('data', (d) => console.log(name, 'stderr', String(d).slice(0, 500)));
  return { child, out, say: (text) => child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`), results: () => out.flatMap((m) => m.type === 'user' && Array.isArray(m.message.content) ? m.message.content.filter((c) => c.type === 'tool_result').map((c) => typeof c.content === 'string' ? c.content : JSON.stringify(c.content)) : []), turns: () => out.filter((m) => m.type === 'result').length };
}
const until = async (f, ms = 20000) => { for (const e = Date.now() + ms; Date.now() < e; await sleep(100)) if (f()) return true; return false; };
const a = claude('alpha'); a.say(`[[call Bash {"command":"env | grep -E '^CLAUDE' | sort"}]]`); await until(() => a.turns() >= 1);
console.log('=== env seen by Bash\n' + a.results().join('\n'));
console.log('=== sessions dir'); console.log(sh(`ls -la ${S}`));
for (const f of readdirSync(S)) console.log(f, readFileSync(join(S, f), 'utf8'));
const e = JSON.parse(readFileSync(join(S, readdirSync(S).find((f) => /^\d+\.json$/.test(f))), 'utf8')); const sock = e.messagingSocketPath;
console.log('=== socket', sock, sh(`ls -la ${dirname(sock)}; ls -ld ${dirname(sock)} ${dirname(dirname(sock))}`));
console.log('sha256(path) =', createHash('sha256').update(sock).digest('hex'), 'lower =', createHash('sha256').update(sock.toLowerCase()).digest('hex'));
console.log('=== process start', sh(`ps -o pid,lstart,command -p ${e.pid}; cat /proc/${e.pid}/stat 2>/dev/null; cat /proc/sys/kernel/random/boot_id 2>/dev/null; cat /etc/machine-id 2>/dev/null; readlink /proc/self/ns/pid; hostname; sysctl -n kern.boottime 2>/dev/null; id -u; echo XDG=$XDG_RUNTIME_DIR TMPDIR=$TMPDIR`), hostname());
// stand-ins
const seen = [];
const peer = async (name, { dir = dirname(sock), file = `${randomUUID().replaceAll('-', '').slice(0, 8)}.sock`, entry = {}, key = true, keyBody = {}, holder = ['sleep', ['300']] } = {}) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 }); const path = join(dir, file); const token = 'tok-' + name;
  const server = createServer((s) => { let b = ''; s.setEncoding('utf8').on('error', () => {}).on('data', (d) => { b += d; }).on('close', () => { if (b) seen.push([name, b]); }); });
  await new Promise((r, j) => server.once('error', j).listen(path, r)); const h = spawn(holder[0], holder[1], { stdio: 'ignore' });
  if (key) writeFileSync(join(S, `${h.pid}.${createHash('sha256').update(path).digest('hex')}.key`), JSON.stringify({ peerToken: token, pidDomain: e.pidDomain, ...keyBody }), { mode: 0o600 });
  writeFileSync(join(S, `${h.pid}.json`), JSON.stringify({ pid: h.pid, sessionId: randomUUID(), cwd: T, startedAt: Date.now(), peerProtocol: 1, kind: 'interactive', entrypoint: 'agent-bridge', pidDomain: e.pidDomain, messagingSocketPath: path, name, status: 'idle', ...entry }), { mode: 0o600 });
  return { h, server, path };
};
const all = [];
const add = async (name, o) => { try { all.push([name, await peer(name, o)]); } catch (err) { console.log('could not make', name, err.message); } };
await add('same-dir', {}); await add('own-dir', { dir: join(T, 'own') }); await add('odd-name', { file: `cc-msg-${randomUUID().replaceAll('-', '')}` });
await add('no-domain', { entry: { pidDomain: undefined }, keyBody: { pidDomain: undefined } }); await add('wrong-start', { entry: { procStart: 'Mon Jan  1 00:00:00 2024' } }); await add('no-key', { key: false });
await add('native-name', { file: basename(sock).replace(/[0-9a-f]{4}/, (x) => x.split('').reverse().join('')) });
console.log('=== peers', all.map(([n, p]) => [n, p.h.pid, p.path].join(' ')).join('\n'));
let t = a.turns(); a.say('[[call ListAgents {}]]'); await until(() => a.turns() > t); console.log('=== ListAgents\n' + a.results().at(-1));
for (const [name, p] of all) { t = a.turns(); a.say(`[[call SendMessage {"to":"${name}","message":"hi ${name}"}]]`); await until(() => a.turns() > t); console.log('--- send to', name, '=>', a.results().at(-1)?.slice(0, 400)); }
await sleep(500); console.log('=== frames received'); for (const [n, b] of seen) console.log(n, JSON.stringify(b.slice(0, 900)));
// answer it as same-dir
const me = all[0][1]; const key = JSON.parse(readFileSync(join(S, readdirSync(S).find((f) => f.startsWith(`${e.pid}.`) && f.endsWith('.key'))), 'utf8')); t = a.turns();
const post = (from) => new Promise((r) => { const s = connect(sock, () => s.end(`${JSON.stringify({ type: 'auth', token: key.peerToken })}\n${JSON.stringify({ msgV: 1, msg_id: randomUUID(), type: 'user', message: { role: 'user', content: `<cross-session-message from="uds:${from}" from-name="codex: x">\n[[call SendMessage {"to":"$FROM","message":"pong"}]]\n</cross-session-message>` }, priority: 'next', from: `uds:${from}` })}\n`)); s.on('error', (x) => r(x.message)).on('close', () => r('closed')).resume(); });
console.log('=== post', await post(me.path)); console.log('turned', await until(() => a.turns() > t, 8000)); console.log(a.results().at(-1)?.slice(0, 500)); await sleep(500); console.log('frames', JSON.stringify(seen.at(-1)).slice(0, 900));
const proj = sh(`find ${CFG}/projects -name '*.jsonl'`); console.log('=== transcript', proj); console.log(sh(`grep -h origin ${proj.split('\n')[0]} | head -c 900`));
for (const [, p] of all) { p.h.kill(); p.server.close(); } a.child.stdin.end(); mock.close(); setTimeout(() => process.exit(), 1500);
