// How long a message may be. An agent has to say the essential; everything else belongs in a file, and the message names its path.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const LIMIT = 100;
const KEPT = 30 * 86_400_000;

// A path in quotes, backticks or a link may hold spaces and any letters. A bare one is ASCII, or all that follows a slash in Chinese would be one.
const START = String.raw`(?:[A-Za-z]:[\\/]|~?[\\/]|\.{1,2}[\\/])(?=\S)`;
const QUOTES = ['``', '""', "''", '“”', '‘’', '「」', '『』', '()'];
const quoted = QUOTES.map(([open, close]) => String.raw`${open === '(' ? String.raw`(?<=\])\(<?` : open}${START}[^${close}\n]{0,257}${close === ')' ? String.raw`\)` : close}`);
const PATHS = new RegExp([
  ...quoted,
  String.raw`(?<![A-Za-z])[a-z][a-z0-9+.\-]{1,15}:\/\/[\x21\x23-\x26\x28-\x3b\x3d\x3f-\x5f\x61-\x7e]+`, // ASCII without space, quotes and < >
  String.raw`(?<![\w~])(?:[A-Za-z]:)?[\w.~@+$%\-]{0,260}[\\/][\w.~@+$%#=:\\/\-]+`,
].join('|'), 'g');

const CJK = String.raw`[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}ー]`;
const LETTERS = String.raw`[[\p{L}\p{N}\p{M}_]--${CJK}]+`;
const WORDS = new RegExp(String.raw`${CJK}|${LETTERS}(?:[.'’\-]${LETTERS})*`, 'gv');

/** One for each Chinese, Japanese or Korean character and each word or number of other scripts, and none for paths and addresses. */
const wordsIn = (text) => text.replace(PATHS, (path) => ' '.repeat(path.length)).matchAll(WORDS);

export function lengthOf(text) {
  let count = 0;
  for (const _ of wordsIn(text)) count += 1;
  return count;
}

/** The beginning of a text, up to the limit. */
export function beginning(text) {
  let count = 0;
  for (const { index } of wordsIn(text)) if ((count += 1) > LIMIT) return text.slice(0, index).trimEnd();
  return text;
}

/** Full texts of last words that were too long to pass on. Nobody is told when one has been read, so they go by their age. */
export function forgetOld(folder) {
  let names;
  try { names = readdirSync(folder); } catch { return; }
  for (const name of names) {
    const file = join(folder, name);
    try { if (Date.now() - statSync(file).mtimeMs > KEPT) rmSync(file); } catch { /* somebody has it open */ }
  }
}

export function keep(folder, text) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  forgetOld(folder);
  const file = join(folder, `${randomUUID()}.md`);
  writeFileSync(file, text, { mode: 0o600 });
  return file;
}
