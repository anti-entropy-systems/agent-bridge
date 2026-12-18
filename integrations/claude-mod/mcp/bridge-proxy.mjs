#!/usr/bin/env node
// Stdio MCP server that Claude Code keeps for the whole session and that forwards every request to the Bridge's
// `/mcp/claude` HTTP endpoint.
//
// Why it exists: Claude Code dials a plugin's HTTP MCP server once. If the Bridge is down then (or restarts later), the
// server is marked failed (ECONNREFUSED) and its tools are gone for the rest of the session, although the Bridge is back
// seconds later. A stdio server never goes away, so the tools stay and each call is one HTTP request:
//   - Bridge up: the request is relayed and the Bridge's answer is returned as it is.
//   - Bridge down: the call returns a tool error ("Bridge unreachable at <url> ..."), the server stays.
//   - Bridge back: the next call just works. The Bridge's MCP endpoint is stateless (no session id, no `initialize`
//     needed; see api.py `stateless_http=True`), so there is nothing to set up again.
//
// Needs Node 18+ (global `fetch`), no packages. The Bridge URL is `AGENT_BRIDGE_URL`, else http://127.0.0.1:7788.
// Tool names stay `mcp__plugin_agent-bridge_agent-bridge__*`: this server is still the plugin's `agent-bridge` entry.
//
// Keep the stdout clean: it carries MCP messages only, one JSON document per line.

import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const BASE = (process.env.AGENT_BRIDGE_URL || 'http://127.0.0.1:7788').replace(/\/+$/, '')
const ENDPOINT = `${BASE}/mcp/claude`
const LATEST_PROTOCOL = '2025-06-18'
const LIST_TIMEOUT_MS = 10_000
const CALL_TIMEOUT_MS = 120_000 // launch_session may wait on the Antigravity App

// What tools/list answers while the Bridge cannot be reached at the moment Claude Code asks, so the tools exist (and
// answer "unreachable") even when the session starts with the Bridge down. tests/test_claude_mod_proxy.py checks the
// names, the arguments and the required ones against the real Bridge. When the Bridge answers, its own list wins.
const FALLBACK_TOOLS = [
  {
    name: 'list_sessions',
    description: 'List the sessions that agents opened for other agents (the launch ledger), newest first: who opened each one, its peer, handle, pid, status and whether it is alive now. (The Bridge is not reachable now; its full description is not available.)',
    inputSchema: {
      type: 'object',
      properties: { opened_by: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null }, runtime: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null } },
    },
  },
  {
    name: 'launch_session',
    description: 'Open a new independent session under the peer name `name`: runtime claude or codex returns an `agent-bridge-session start ...` command to run in your own shell; antigravity (agy) and dsh are opened by the Bridge. `name` must not be an online peer. (The Bridge is not reachable now; its full description is not available.)',
    inputSchema: {
      type: 'object',
      properties: {
        runtime: { type: 'string' }, cwd: { type: 'string' }, name: { type: 'string' }, from_peer: { type: 'string' },
        task: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null },
        model: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null },
        effort: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null },
      },
      required: ['runtime', 'cwd', 'name', 'from_peer'],
    },
  },
]

function pluginVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8')).version || '0'
  } catch {
    return '0'
  }
}

let servedFallback = false // tools/list was answered from FALLBACK_TOOLS and the Bridge has not been heard from since

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function cause(e) {
  const c = e && typeof e === 'object' && 'cause' in e ? e.cause : undefined
  const inner = c && (c.code || c.message)
  if (inner) return String(inner)
  if (e && e.name === 'TimeoutError') return 'timed out'
  return e instanceof Error ? e.message : String(e)
}

function unreachable(why) {
  return `Bridge unreachable at ${ENDPOINT} (${why}). Start the Bridge and call the tool again; no session restart is needed.`
}

function toolError(text) {
  return { isError: true, content: [{ type: 'text', text }] }
}

// The JSON-RPC answer the Bridge gave to `message`, or a thrown Error whose text says why there is none.
async function relay(message, timeoutMs) {
  let response
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    throw new Error(unreachable(cause(e)))
  }
  let text
  try {
    text = await response.text()
  } catch (e) {
    throw new Error(unreachable(cause(e)))
  }
  // json_response is on at the Bridge; an event stream (one `data:` line per message) is read too, in case that changes.
  const data = response.headers.get('content-type')?.includes('text/event-stream')
    ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).pop() ?? ''
    : text
  let answer
  try {
    answer = JSON.parse(data)
  } catch {
    throw new Error(`Bridge at ${ENDPOINT} answered HTTP ${response.status} with something that is not an MCP message: ${text.slice(0, 200)}`)
  }
  if (!answer || typeof answer !== 'object' || (!('result' in answer) && !('error' in answer))) {
    throw new Error(`Bridge at ${ENDPOINT} answered HTTP ${response.status} without a result: ${text.slice(0, 200)}`)
  }
  return answer
}

function heard() {
  if (!servedFallback) return
  servedFallback = false
  send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) // the Bridge's own list replaces the fallback
}

async function handle(message) {
  const { id, method, params } = message
  if (method === undefined || typeof method !== 'string') return // a response to us: this server asks nothing
  const isRequest = id !== undefined && id !== null
  if (!isRequest) return // notifications (initialized, cancelled, ...) need nothing
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : LATEST_PROTOCOL,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'agent-bridge', version: pluginVersion() },
      })
    case 'ping':
      return reply(id, {})
    case 'tools/list': {
      try {
        const answer = await relay({ jsonrpc: '2.0', id: 1, method, params: params ?? {} }, LIST_TIMEOUT_MS)
        servedFallback = false
        return 'error' in answer ? fail(id, answer.error.code ?? -32603, answer.error.message ?? 'Bridge error') : reply(id, answer.result)
      } catch {
        servedFallback = true
        return reply(id, { tools: FALLBACK_TOOLS })
      }
    }
    case 'tools/call': {
      try {
        const answer = await relay({ jsonrpc: '2.0', id: 1, method, params: params ?? {} }, CALL_TIMEOUT_MS)
        heard()
        return 'error' in answer ? reply(id, toolError(answer.error.message ?? 'Bridge error')) : reply(id, answer.result)
      } catch (e) {
        return reply(id, toolError(e instanceof Error ? e.message : String(e)))
      }
    }
    case 'resources/list':
      return reply(id, { resources: [] })
    case 'resources/templates/list':
      return reply(id, { resourceTemplates: [] })
    case 'prompts/list':
      return reply(id, { prompts: [] })
    default:
      return fail(id, -32601, `Method not found: ${method}`)
  }
}

const pending = new Set() // requests in flight: stdin may close before the Bridge has answered the last one
const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return fail(null, -32700, 'Parse error')
  }
  const job = handle(message)
    .catch((e) => {
      if (message && message.id !== undefined && message.id !== null) fail(message.id, -32603, e instanceof Error ? e.message : String(e))
    })
    .finally(() => pending.delete(job))
  pending.add(job)
})
lines.on('close', () => Promise.all(pending).then(() => process.exit(0)))
