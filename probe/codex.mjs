import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, openSync, readSync, readdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os'; import { join } from 'node:path'; import { setTimeout as sleep } from 'node:timers/promises';
const sh = (c, o = {}) => { try { return execFileSync('sh', ['-c', c], { encoding: 'utf8', timeout: 20000, ...o }).trim(); } catch (e) { return `ERR ${e.status} ${e.stdout} ${e.stderr}`; } };
const T = mkdtempSync(join(tmpdir(), 'x-')); process.env.CODEX_HOME = join(T, 'ch'); mkdirSync(process.env.CODEX_HOME);
console.log(sh('command -v codex; ls -la $(command -v codex); codex --version; npm root -g; ls $(npm root -g)/@openai; ls -R $(npm root -g)/@openai/codex-*/vendor $(npm root -g)/@openai/codex/node_modules/@openai/*/vendor 2>/dev/null | head -40'));
const p = spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'inherit'] }); let out = ''; p.stdout.on('data', (d) => { out += d; });
const say = (o) => p.stdin.write(JSON.stringify(o) + '\n'); say({ id: 1, method: 'initialize', params: { clientInfo: { name: 'x', version: '1' }, capabilities: { experimentalApi: true } } }); await sleep(1500); say({ method: 'initialized' });
say({ id: 2, method: 'thread/start', params: { cwd: T } }); await sleep(3000); console.log(out.slice(0, 1500));
const L = join(process.env.CODEX_HOME, 'thread-writer-locks'); console.log('locks', sh(`ls -lai ${L}`));
for (const f of existsSync(L) ? readdirSync(L) : []) { try { const fd = openSync(join(L, f)); console.log(f, 'read', readSync(fd, Buffer.alloc(9))); } catch (e) { console.log(f, e.code); } }
console.log('proc/locks\n' + sh('cat /proc/locks')); console.log('lsof\n' + sh(`time lsof -Fpn +d ${L}`)); console.log('codex pids', sh('pgrep -fl codex')); p.kill();
// terminals
if (process.platform === 'darwin') {
  for (const app of ['Terminal', 'iTerm']) { const m = join(T, app); const f = join(T, `${app}.command`); writeFileSync(f, `#!/bin/sh\nenv > ${m}; tty >> ${m}; ps -o command= -p $PPID >> ${m}\nsleep 2\n`); chmodSync(f, 0o700); console.log(app, sh(`open -a ${app} ${f}`)); await sleep(9000); console.log(existsSync(m) ? readFileSync(m, 'utf8').split('\n').filter((l) => /^(TERM|PATH|HOME|SHELL|\/)/.test(l)).join('\n') : 'DID NOT RUN'); }
  sh(`screencapture -x ${T}/s.png`); console.log(sh('ls /Applications | tr "\\n" " "'));
} else console.log('DISPLAY', process.env.DISPLAY, sh('which xterm gnome-terminal konsole x-terminal-emulator xvfb-run Xvfb'));
setTimeout(() => process.exit(), 500);
