import { execFileSync, spawnSync } from 'node:child_process'; import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join } from 'node:path'; import { setTimeout as sleep } from 'node:timers/promises';
const T = mkdtempSync(join(homedir(), '.probe-')); const out = join(T, 'out'); const file = join(T, 'x.command');
const sh = (c, a) => { const r = spawnSync(c, a, { encoding: 'utf8', timeout: 15000 }); return `${r.status ?? r.error?.code} ${(r.stderr + r.stdout).trim().slice(0, 200)}`; };
console.log('ITERM id', sh('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleIdentifier', '/Applications/iTerm.app/Contents/Info.plist']), sh('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleName', '/Applications/iTerm.app/Contents/Info.plist']));
const round = async (name) => { for (const how of [['-a', 'iTerm'], ['-b', 'com.googlecode.iterm2'], ['-a', '/Applications/iTerm.app']]) {
  rmSync(out, { force: true }); writeFileSync(file, `#!/bin/sh\necho "$TERM_PROGRAM" > '${out}'\n`); chmodSync(file, 0o700);
  const r = sh('open', [...how, file]); for (let i = 0; i < 12 && !existsSync(out); i += 1) await sleep(1000);
  console.log('ITERM', name, how.join(' '), '=>', r, '| ran:', existsSync(out) ? readFileSync(out, 'utf8').trim() : 'nothing');
} };
await round('fresh');
console.log('ITERM register', sh('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', '/Applications/iTerm.app']));
await round('registered');
process.exit();
