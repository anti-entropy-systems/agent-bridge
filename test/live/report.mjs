// The matrix as a table, from $OUT/results.jsonl. A cell that ran several times counts as failed if it failed once.
// node report.mjs [--fails | --cells]: only the failures, or every cell by name
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const cells = new Map();
for (const line of readFileSync(join(process.env.OUT ?? join(homedir(), '.agent-bridge-live'), 'results.jsonl'), 'utf8').split('\n').filter(Boolean)) {
  const r = JSON.parse(line);
  const key = `${r.group}|${r.what}`;
  if (cells.get(key)?.ok !== false) cells.set(key, r);
}
const groups = Map.groupBy(cells.values(), (r) => r.group);
if (!process.argv.includes('--fails')) for (const [group, rows] of groups) console.log(`${group}: ${rows.filter((r) => r.ok).length}/${rows.length}`);
if (process.argv.includes('--cells')) for (const [group, rows] of groups) console.log(`\n## ${group}\n${rows.map((r) => `- ${r.ok ? '✓' : '✗'} ${r.what}`).join('\n')}`);
for (const r of cells.values()) if (!r.ok) console.log(`FAIL [${r.lane}] ${r.group} | ${r.what} | ${r.evidence.replaceAll('\n', ' ').slice(0, Number(process.env.WIDE ?? 330))}`);
