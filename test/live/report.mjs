// The matrix as a table, from $OUT/results.jsonl: the last result of each cell. node report.mjs [--fails]
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const cells = new Map();
for (const line of readFileSync(join(process.env.OUT ?? join(homedir(), '.agent-bridge-live'), 'results.jsonl'), 'utf8').split('\n').filter(Boolean)) { const r = JSON.parse(line); cells.set(`${r.group}|${r.what}`, r); }
const groups = Map.groupBy(cells.values(), (r) => r.group);
if (!process.argv.includes('--fails')) for (const [group, rows] of groups) console.log(`${group}: ${rows.filter((r) => r.ok).length}/${rows.length}`);
for (const r of cells.values()) if (!r.ok) console.log(`FAIL [${r.lane}] ${r.group} | ${r.what} | ${r.evidence.replaceAll('\n', ' ').slice(0, Number(process.env.WIDE ?? 330))}`);
