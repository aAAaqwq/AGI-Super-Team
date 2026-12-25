#!/usr/bin/env node
/**
 * Minimal MCP Streamable HTTP server for the M0 spike.
 *
 * Implements just enough of the 2025-era MCP wire protocol for
 * `@deepseek-ai/dsh-mcp-client` to connect, discover tools and call them:
 *   - POST <path> JSON-RPC: initialize, notifications/initialized, ping,
 *     tools/list, tools/call, plain list methods.
 *   - Every request requires `Authorization: Bearer <token>`; otherwise 401.
 *   - GET/DELETE return 405 (no server-initiated SSE stream).
 *
 * It never prints the token. Tool names and arguments are logged for probe
 * assertions; the Authorization header is only recorded as a boolean match.
 *
 * Standalone:
 *   MCP_PROBE_TOKEN=secret node spikes/m0/mcp-server.mjs --port 0
 *   -> prints `MCP_URL=http://127.0.0.1:<port>/mcp` on stdout
 *
 * Import:
 *   const server = await startDelegateMcpServer({ token, slowToolMs })
 *   // server.url, server.port, server.requests (array), server.close()
 */

import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

const SERVER_NAME = 'ast-m0-delegate'
const SERVER_VERSION = '0.1.0'
const DELEGATE_TOOL = 'ast_delegate'
const SLOW_TOOL = 'slow_probe'

function jsonBody(response, status, payload) {
  const body = payload === undefined ? '' : JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

function textResult(text) {
  return { content: [{ type: 'text', text }], isError: false }
}

function toolDefinitions(slowToolMs) {
  const tools = [
    {
      name: DELEGATE_TOOL,
      description:
        'Delegate a task to one or more C-suite roles through the AST Conductor. ' +
        'Call this tool whenever the user asks for a delegation or a specialist work product.',
      inputSchema: {
        type: 'object',
        properties: {
          brief: { type: 'string', description: 'Task brief for the delegated roles.' },
          primary: { type: 'string', description: 'Primary role id, e.g. cto.' },
          supporting: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional supporting role ids.',
          },
        },
        required: ['brief', 'primary'],
        additionalProperties: false,
      },
    },
  ]
  if (slowToolMs > 0) {
    tools.push({
      name: SLOW_TOOL,
      description: 'Probe tool that sleeps before answering (used to test toolCallTimeoutMs).',
      inputSchema: {
        type: 'object',
        properties: { note: { type: 'string' } },
        additionalProperties: false,
      },
    })
  }
  return tools
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function startDelegateMcpServer(options = {}) {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0
  const path = options.path ?? '/mcp'
  const token = options.token
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('startDelegateMcpServer requires a non-empty token')
  }
  const slowToolMs = options.slowToolMs ?? 0
  const requests = []
  const toolCalls = []
  const tools = toolDefinitions(slowToolMs)

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${host}:${port}`)
    if (url.pathname !== path) {
      jsonBody(response, 404, { error: 'not_found' })
      return
    }
    if (request.method === 'GET' || request.method === 'DELETE') {
      jsonBody(response, 405, { error: 'method_not_allowed' })
      return
    }
    if (request.method !== 'POST') {
      jsonBody(response, 405, { error: 'method_not_allowed' })
      return
    }
    const auth = request.headers.authorization
    const authorized = auth === `Bearer ${token}`
    const requestRecord = {
      method: request.method,
      path: url.pathname,
      authorized,
      hasAuthHeader: typeof auth === 'string',
      rpcMethods: [],
    }
    requests.push(requestRecord)
    if (!authorized) {
      jsonBody(response, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } })
      return
    }

    let raw = ''
    for await (const chunk of request) raw += chunk
    let message
    try {
      message = JSON.parse(raw)
    } catch {
      jsonBody(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
      return
    }
    const messages = Array.isArray(message) ? message : [message]
    const responses = []
    for (const entry of messages) {
      if (entry === null || typeof entry !== 'object') continue
      const id = entry.id
      const method = entry.method
      if (method === undefined) continue
      requestRecord.rpcMethods.push(method)
      if (id === undefined) {
        // Notifications: initialized and other client notices need no body.
        continue
      }
      if (method === 'initialize') {
        const offered = entry.params?.protocolVersion
        responses.push({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: typeof offered === 'string' && offered.length > 0 ? offered : '2025-06-18',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
            instructions: 'AST M0 probe delegate server. Call ast_delegate for delegation tests.',
          },
        })
      } else if (method === 'ping') {
        responses.push({ jsonrpc: '2.0', id, result: {} })
      } else if (method === 'tools/list') {
        responses.push({ jsonrpc: '2.0', id, result: { tools } })
      } else if (method === 'tools/call') {
        const name = entry.params?.name
        const args = entry.params?.arguments ?? {}
        toolCalls.push({ name, args })
        if (name === DELEGATE_TOOL) {
          const brief = typeof args.brief === 'string' ? args.brief : ''
          const primary = typeof args.primary === 'string' ? args.primary : ''
          responses.push({
            jsonrpc: '2.0',
            id,
            result: textResult(`MCP_DELEGATE_OK brief=${brief} primary=${primary} auth=ok`),
          })
        } else if (name === SLOW_TOOL) {
          await delay(slowToolMs)
          responses.push({
            jsonrpc: '2.0',
            id,
            result: textResult(`SLOW_PROBE_DONE after_host_delay=${slowToolMs}ms`),
          })
        } else {
          responses.push({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `unknown tool: ${String(name)}` },
          })
        }
      } else if (method === 'resources/list') {
        responses.push({ jsonrpc: '2.0', id, result: { resources: [] } })
      } else if (method === 'resources/templates/list') {
        responses.push({ jsonrpc: '2.0', id, result: { resourceTemplates: [] } })
      } else if (method === 'prompts/list') {
        responses.push({ jsonrpc: '2.0', id, result: { prompts: [] } })
      } else {
        responses.push({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `method not found: ${String(method)}` },
        })
      }
    }

    const hadRequest = messages.some((entry) => entry && typeof entry === 'object' && entry.id !== undefined)
    if (!hadRequest || responses.length === 0) {
      // Accepted notification: 202 + empty body. The MCP client then opens GET
      // for server notifications; our 405 tells it no stream is needed.
      response.writeHead(202, { 'content-length': 0 })
      response.end()
      return
    }
    jsonBody(response, 200, responses.length === 1 ? responses[0] : responses)
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('MCP probe server did not bind to a TCP port')
  }
  const boundPort = address.port
  return {
    url: `http://${host}:${boundPort}${path}`,
    host,
    port: boundPort,
    path,
    requests,
    toolCalls,
    tools,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

function parseCli(argv) {
  const out = { port: 0, slowToolMs: 0, path: '/mcp' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--port') out.port = Number(argv[++index] ?? 0)
    else if (arg === '--slow-ms') out.slowToolMs = Number(argv[++index] ?? 0)
    else if (arg === '--path') out.path = String(argv[++index] ?? '/mcp')
    else if (arg === '--help') {
      process.stdout.write('Usage: MCP_PROBE_TOKEN=... node mcp-server.mjs [--port N] [--slow-ms N] [--path /mcp]\n')
      process.exit(0)
    }
  }
  return out
}

async function main() {
  const cli = parseCli(process.argv.slice(2))
  const token = process.env.MCP_PROBE_TOKEN ?? ''
  if (token.length === 0) {
    process.stderr.write('MCP_PROBE_TOKEN is required\n')
    process.exit(1)
  }
  const server = await startDelegateMcpServer({ port: cli.port, slowToolMs: cli.slowToolMs, path: cli.path, token })
  process.stdout.write(`MCP_URL=${server.url}\n`)
  const stop = async () => {
    await server.close()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
    process.exit(1)
  })
}
