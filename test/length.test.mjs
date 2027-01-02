import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { beginning, keep, lengthOf, LIMIT } from '../src/length.mjs';

test('a character of Chinese, Japanese or Korean counts as one, and so does a word or number', () => {
  for (const [text, count] of [
    ['你好，世界！', 4], ['one two  three.', 3], ["store.mjs don't alpha.39 re-run 42", 5], ['跑 npm test 再看', 5], ['日本語テスト', 6], ['한국어', 3], ['', 0], ['……——!?', 0],
  ]) assert.equal(lengthOf(text), count, text);
});

test('paths and addresses do not count', () => {
  for (const path of [
    'K:\\agent\\a.mjs:12', 'C:/x/y.md', '/home/me/a.txt', '~/x/y', './a.mjs', '../b/c.mjs:3:4', 'src/core.mjs:30', '\\\\server\\share\\a', 'https://a.example/b?c=1#d',
    '`C:/我的 文档/计划 一.md`', '"/home/my files/a b.md"', '“D:/资料/说明.md”', '[](./plans/大 计划.md)',
  ]) assert.equal(lengthOf(`看 ${path} 吧`), 2, path);
  assert.equal(lengthOf('看/home/x/a.md好的'), 3);
  assert.equal(lengthOf('[计划](K:/大 计划.md)'), 2);
});

test('what only looks like a path counts', () => {
  assert.equal(lengthOf(`/${'长'.repeat(150)}`), 150);
  assert.equal(lengthOf(`https://${'长'.repeat(150)}`), 151);
  assert.equal(lengthOf(`\`/${'长'.repeat(300)}\``), 300, 'longer than any path');
  assert.equal(lengthOf(`\`/a\n${'长'.repeat(20)}\``), 20, 'no path goes on in the next line');
  assert.equal(lengthOf('"three plain words"'), 3);
});

test('odd texts of great length are counted in no time', () => {
  const start = Date.now();
  for (const piece of ['a', '.', '`/', '"C:/', 'a.', '/', '](/ ']) lengthOf(piece.repeat(200_000));
  assert.ok(Date.now() - start < 5000, `${Date.now() - start} ms`);
});

test('the beginning of a text is as long as it may be', () => {
  const text = `${'长'.repeat(60)} /a/b.md ${'word '.repeat(60)}`;
  assert.equal(lengthOf(beginning(text)), LIMIT);
  assert.ok(text.startsWith(beginning(text)));
  assert.equal(beginning('short'), 'short');
});

test('a full text is kept for 30 days', () => {
  const folder = join(mkdtempSync(join(tmpdir(), 'bridge-keep-')), 'answers');
  const old = keep(folder, 'old');
  const recent = keep(folder, '全文');
  utimesSync(old, new Date(), new Date(Date.now() - 31 * 86_400_000));
  const last = keep(folder, 'new');
  assert.deepEqual(readdirSync(folder).sort(), [recent, last].map((f) => f.slice(folder.length + 1)).sort());
  assert.equal(readFileSync(recent, 'utf8'), '全文');
  rmSync(join(folder, '..'), { recursive: true });
});
