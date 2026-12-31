import { spawn } from 'node:child_process'; import { appendFileSync } from 'node:fs';
const { Rpc, ensureServer, findCodex, serverToken } = await import('../src/adapters/codex-server.mjs'); const { startRelay, useEnvironment, windowArgs } = await import('../src/adapters/codex-window.mjs'); const { loadConfig } = await import('../src/config.mjs');
const [mode, out] = process.argv.slice(2); const note = (x) => appendFileSync(out, `${JSON.stringify(x)}\n`); const config = loadConfig();
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CODEX_THREAD_ID|AGENT_BRIDGE_CODEX_TOKEN)$/i.test(k)));
const sizes = (v, d = 0) => (v && typeof v === 'object' && d < 3 ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, JSON.stringify(x)?.length > 300 || d < 1 ? sizes(x, d + 1) : JSON.stringify(x)?.length])) : JSON.stringify(v)?.length);
const relay = await startRelay({ target: () => ensureServer(config), edit(r) {
  if (mode === 'env' || mode === 'nosnap') useEnvironment(r, env); if (mode === 'half') useEnvironment(r, Object.fromEntries(Object.entries(env).filter(([k], i) => i % 4 === 0 || k === 'PATH'))); if (mode === 'nosnap') r.params.config['features.shell_snapshot'] = false; if (mode === 'small') useEnvironment(r, { PATH: env.PATH, HOME: env.HOME }); if (mode === 'inherit') r.params.config = { ...r.params.config, 'shell_environment_policy.inherit': 'none' };
  note({ method: r.method, length: JSON.stringify(r).length, config: Object.keys(r.params.config ?? {}), sizes: sizes({ ...r.params, config: undefined }) }); }, opened: (id) => note({ opened: id }) });
process.env.T = serverToken(config).token;
const { args } = windowArgs(['-s', 'danger-full-access'], process.cwd(), ['--remote', `ws://127.0.0.1:${relay.port}`, '--remote-auth-token-env', 'T']);
spawn(process.execPath, [findCodex().launcher, ...args], { stdio: 'inherit' });
