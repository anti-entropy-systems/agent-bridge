import { execFileSync } from 'node:child_process';
import { at, cleanUp, heard, order, PORT } from '../test/real/setup.mjs';
const { Rpc, ensureServer } = await import('../src/adapters/codex-server.mjs');
const config = { home: at('bridge'), port: PORT }; await ensureServer(config); const rpc = await Rpc.open(config);
const all = process.env; const size = (e) => Object.entries(e).reduce((n, [k, v]) => n + k.length + v.length + 2, 0);
console.log('variables', Object.keys(all).length, 'bytes', size(all), 'longest', Object.entries(all).map(([k, v]) => [v.length, k]).sort((a, b) => b[0] - a[0]).slice(0, 6).join(' | '));
try { console.log('stack', execFileSync('sh', ['-c', 'ulimit -s; ulimit -Hs; getconf ARG_MAX'], { encoding: 'utf8' }).replaceAll('\n', ' ')); } catch {}
const names = Object.keys(all); const pick = (ks) => Object.fromEntries(ks.map((k) => [k, all[k]]));
const variants = { none: null, tiny: { PATH: all.PATH, HOME: all.HOME }, full: { ...all }, 'first half': pick(names.slice(0, names.length / 2)), 'second half': pick(names.slice(names.length / 2)), 'inherit all, no set': 'inherit' };
let n = 0;
for (const [name, env] of Object.entries(variants)) for (const sandbox of ['danger-full-access', 'workspace-write']) {
  const word = `V${n += 1}V`; const cfg = env === 'inherit' ? { 'shell_environment_policy.inherit': 'all' } : env ? { 'shell_environment_policy.inherit': 'none', 'shell_environment_policy.set': env } : {};
  const { thread } = await rpc.call('thread/start', { cwd: at('work'), sandbox, config: cfg });
  await rpc.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: `${order('exec_command', { cmd: `echo ${word}-ran; env | wc -c` })}` }] });
  const line = await heard('codex', word, 'function_call_output'); const out = JSON.parse(line).body.input.findLast((i) => i.type === 'function_call_output').output;
  console.log(name, '/', sandbox, '=>', JSON.stringify(out).slice(0, 260));
}
rpc.close(); await cleanUp(); process.exit();
