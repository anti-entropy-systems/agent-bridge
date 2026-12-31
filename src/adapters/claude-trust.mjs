// Marks a folder as trusted in Claude Code's own config, the way its "not trusted" message tells people to.
// Every open Claude window writes that file, so this follows the same protocol as they do: hold the
// `<file>.lock` directory, write a temporary file, rename it into place.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const configFile = () => join(process.env.CLAUDE_CONFIG_DIR ?? homedir(), '.claude.json');

const keyOf = (path) => path.replaceAll('\\', '/').replace(/^[a-z]:/, (drive) => drive.toUpperCase());

const ancestors = (path) => {
  const all = [path];
  while (dirname(all.at(-1)) !== all.at(-1)) all.push(dirname(all.at(-1)));
  return all;
};

const retry = async (codes, attempt) => {
  for (let left = 100; ; left -= 1) {
    try { return attempt(); }
    catch (error) { if (!left || !codes.includes(error.code)) throw error; }
    await sleep(50);
  }
};

/** Returns the path newly marked, or null if Claude already trusts the folder. */
export async function trustFolder(folder, file = configFile()) {
  const path = realpathSync.native(folder);
  const repo = ancestors(path).find((p) => existsSync(join(p, '.git')));
  const target = keyOf(repo ?? path);
  // Trust reaches down from a parent folder, but not into a git repository.
  const covering = repo ? [target] : ancestors(path).map(keyOf);
  const trusted = (config) => covering.some((key) => config.projects?.[key]?.hasTrustDialogAccepted === true);
  const read = () => retry(['EBUSY', 'EPERM', 'EACCES'], () => JSON.parse(readFileSync(file, 'utf8')));

  if (trusted(await read())) return null;
  const lock = `${file}.lock`;
  await retry(['EEXIST', 'EPERM'], () => mkdirSync(lock));
  const temporary = `${file}.tmp.${process.pid}.${Date.now().toString(16)}`;
  try {
    const config = await read();
    if (trusted(config)) return null;
    config.projects = { ...config.projects, [target]: { ...config.projects?.[target], hasTrustDialogAccepted: true } };
    writeFileSync(temporary, JSON.stringify(config, null, 2));
    await retry(['EBUSY', 'EPERM', 'EACCES'], () => renameSync(temporary, file));
    return target;
  } finally {
    rmSync(temporary, { force: true });
    rmdirSync(lock);
  }
}
