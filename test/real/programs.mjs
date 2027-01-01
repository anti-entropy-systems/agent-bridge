// The real Claude Code and Codex the tests in this folder run with: fixed versions, downloaded into a folder of their own.
// What is installed on this computer is neither used nor changed. `npm run test:real` runs this first.
import { execFileSync } from 'node:child_process';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSIONS = { '@anthropic-ai/claude-code': process.env.CLAUDE_VERSION ?? '2.1.358', '@openai/codex': process.env.CODEX_VERSION ?? '0.180.0' };
const wanted = Object.entries(VERSIONS).map(([name, version]) => `${name}@${version}`);
const folder = join(import.meta.dirname, '.programs', wanted.map((p) => p.replace(/^.*\//, '')).join('_'));

/** PATH with these programs before all others. */
export function pathWithPrograms() {
  if (!existsSync(folder)) throw new Error('the programs for these tests are not there yet: use `npm run test:real`');
  return [process.platform === 'win32' ? folder : join(folder, 'bin'), process.env.PATH].join(delimiter);
}

/** The first start of a large program takes long, above all where each new file is searched for viruses. It is not to be taken for a fault. */
function download() {
  if (existsSync(folder)) return;
  const partial = `${folder}.partial`;
  for (let tries = 1; ; tries += 1) {
    rmSync(partial, { recursive: true, force: true });
    // Large downloads, which npm now and then leaves incomplete.
    try { execFileSync(`npm install -g --prefix "${partial}" --allow-scripts=@anthropic-ai/claude-code ${wanted.join(' ')}`, { shell: true, stdio: 'inherit' }); break; } catch (error) { if (tries === 3) throw error; }
  }
  renameSync(partial, folder);
  for (const name of ['claude', 'codex']) execFileSync(`${name} --version`, { shell: true, stdio: 'inherit', env: { ...process.env, PATH: pathWithPrograms() } });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) download();
