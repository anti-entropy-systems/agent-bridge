import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

process.env.AGENT_BRIDGE_HOME = mkdtempSync(join(tmpdir(), 'bridge-client-'));
const asked = [];
const server = createServer((req, res) => {
  asked.push(req.method);
  if (asked.filter((m) => m === req.method).length === 1) return req.socket.destroy();
  return res.end('{"ok":true}');
});
await once(server.listen(0, '127.0.0.1'), 'listening');
process.env.AGENT_BRIDGE_PORT = String(server.address().port);
const { call } = await import('../src/client.mjs');
after(() => { server.close(); server.closeAllConnections(); rmSync(process.env.AGENT_BRIDGE_HOME, { recursive: true }); });

test('a question cut off by a bridge that is going away is asked again; what changes something is not', async () => {
  assert.deepEqual(await call('GET', '/health'), { ok: true });
  await assert.rejects(call('POST', '/tool', {}), /fetch failed/);
  assert.deepEqual(asked, ['GET', 'GET', 'POST']);
});
