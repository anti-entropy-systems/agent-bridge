import { spawn } from 'node:child_process'; import { appendFileSync, existsSync, readFileSync, statSync, readdirSync } from 'node:fs'; import { join } from 'node:path';
import { at, cleanUp, heard, order, PORT, until } from '../test/real/setup.mjs';
const { Rpc, ensureServer } = await import('../src/adapters/codex-server.mjs'); const config = { home: at('bridge'), port: PORT }; appendFileSync(at('codex', 'config.toml'), `\n[projects.${JSON.stringify(at('work'))}]\ntrust_level = "trusted"\n`); await ensureServer(config); const rpc = await Rpc.open(config);
let n = 0;
for (const mode of ['none', 'small', 'half', 'env', 'nosnap']) {
  const out = at(`out-${mode}`); const x = spawn('xterm', ['-e', process.execPath, join(import.meta.dirname, 'shim.mjs'), mode, out], { cwd: at('work'), stdio: 'ignore' });
  const lines = () => (existsSync(out) ? readFileSync(out, 'utf8').trim().split('\n').map(JSON.parse) : []); const { opened } = await until('open', () => lines().find((l) => l.opened));
  
  await new Promise((r) => setTimeout(r, 4000)); const word = `W${n += 1}W`; await rpc.call('turn/start', { threadId: opened, input: [], toolOutput: { kind: 'delegation', namespace: 'codex_tui', name: 'send_message_to_thread', output: order('exec_command', { cmd: `echo ${word}-ran; env | wc -c; echo own $(wc -c < /proc/$$/cmdline) parent $(wc -c < /proc/$PPID/cmdline)` }) } });
  const line = await heard('codex', word, `"exec_command"`, 'function_call_output', 'call_id'); const outs = JSON.parse(line).body.input.filter((i) => i.type === 'function_call_output'); console.log(mode, '=>', JSON.stringify(outs.at(-1).output).slice(0, 300));
  x.kill();
}
rpc.close(); await cleanUp(); process.exit();
