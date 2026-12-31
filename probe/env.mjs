import { existsSync, readFileSync, mkdtempSync } from 'node:fs'; import { join } from 'node:path'; import { setTimeout as sleep } from 'node:timers/promises'; import { homedir } from 'node:os';
import { openTerminal } from '../src/terminal.mjs'; import { cleanEnv } from '../src/client.mjs';
const T = mkdtempSync(join(homedir(), '.probe-')); const out = join(T, 'sizes');
const code = `const e=process.env,s=Object.entries(e).map(([k,v])=>[v.length,k]).sort((a,b)=>b[0]-a[0]);require('fs').writeFileSync(${JSON.stringify(out)},JSON.stringify({count:s.length,bytes:s.reduce((n,[l,k])=>n+l+k.length+2,0),longest:s.slice(0,8),stack:require('child_process').execSync('ulimit -s; ulimit -Hs; getconf ARG_MAX',{shell:'/bin/sh'}).toString()}))`;
const show = (n) => console.log(n, existsSync(out) ? readFileSync(out, 'utf8') : 'nothing');
await openTerminal({ title: 't', command: process.execPath, args: ['-e', code], cwd: T, env: cleanEnv(), config: { home: T, terminal: ['xterm', '-l', '-lf', join(T, 'log'), '-e'] } });
await sleep(1500); show('WINDOW');
const own = Object.entries(process.env).map(([k, v]) => [v.length, k]).sort((a, b) => b[0] - a[0]); console.log('OWN', own.length, own.reduce((n, [l, k]) => n + l + k.length + 2, 0), JSON.stringify(own.slice(0, 8)));
process.exit();
