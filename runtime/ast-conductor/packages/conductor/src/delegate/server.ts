import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { taskOutputForWire } from './output.js'
import { astDelegateToolDefinition } from './schema.js'
import {
  delegateToolErrorResult,
  unexpectedDelegateError,
  type DelegateToolResult,
} from './result.js'

/**
 * Minimal MCP Streamable HTTP server for the per-chat `ast_delegate` tool.
 *
 * Zero runtime dependencies beyond Node built-ins (modeled on the verified M0
 * spike protocol shape): POST <path> JSON-RPC for initialize / ping /
 * tools/list / tools/call and empty resource/prompt listings; notifications get
 * 202; GET/DELETE get 405 (no server-initiated SSE stream). dsh-mcp-client first
 * sends `server/discover`, gets -32601 and falls back to legacy `initialize`
 * (ADR 0003 ③).
 *
 * Security: every POST requires `Authorization: Bearer <per-chat token>`, checked
 * in constant time. The token is generated in memory, passed only into the CEO
 * dsh process env by SessionPool, never persisted and never logged.
 */

export interface DelegateToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export interface DelegateToolCallContext {
  readonly requestId?: string | number
  readonly signal?: AbortSignal
}

export type DelegateToolHandler = (
  args: unknown,
  context: DelegateToolCallContext,
) => Promise<DelegateToolResult> | DelegateToolResult

export interface DelegateServerOptions {
  readonly chatId: string
  readonly handler: DelegateToolHandler
  /** Trusted RunStore root. Without it, every output stays inline. */
  readonly runRoot?: string
  readonly token?: string
  readonly host?: string
  readonly port?: number
  readonly path?: string
  readonly tool?: DelegateToolDefinition
  readonly clock?: () => Date
  /** Whitespace keep-alive interval while a slow tools/call response is open. */
  readonly keepAliveMs?: number
}

export interface DelegateHttpRecord {
  readonly method: string
  readonly path: string
  readonly authorized: boolean
  readonly rpcMethods: readonly string[]
  readonly status: number
}

export interface DelegateToolCallRecord {
  readonly name: string
  readonly args: unknown
  readonly isError: boolean
  readonly at: string
}

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PATH = '/mcp'
const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
const SERVER_NAME = 'ast-delegate'
const SERVER_VERSION = '0.1.0'
const MAX_BODY_BYTES = 4 * 1024 * 1024
const DEFAULT_KEEP_ALIVE_MS = 20_000
const INSTRUCTIONS =
  'AST Conductor delegation MCP server. Call ast_delegate to hand specialist work to C-suite roles; answer simple questions directly without delegating.'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function jsonResponse(
  response: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const body = payload === undefined ? '' : JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  response.end(body)
}

function emptyAccepted(response: ServerResponse): void {
  response.writeHead(202, { 'content-length': 0 })
  response.end()
}

function bearerMatches(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== 'string') return false
  const provided = Buffer.from(header, 'utf8')
  const expected = Buffer.from(`Bearer ${token}`, 'utf8')
  return provided.length === expected.length && timingSafeEqual(provided, expected)
}

function jsonRpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

function textContent(text: string): { type: 'text'; text: string } {
  return { type: 'text', text }
}

function structuredForWire({ structured, isError }: DelegateToolResult, runRoot?: string): unknown {
  if (!runRoot || isError || !isRecord(structured)) return structured
  const { ok, passed, status, failure, childRunId, tasks } = structured
  if (ok !== true || passed !== true || status !== 'succeeded' || failure !== null) return structured
  if (typeof childRunId !== 'string' || !Array.isArray(tasks)) return structured
  return {
    ...structured,
    tasks: tasks.map((task: unknown) => isRecord(task) ? taskOutputForWire(task, runRoot, childRunId) : task),
  }
}

function toolResultPayload(result: DelegateToolResult, runRoot?: string): Record<string, unknown> {
  let structuredText: string
  try {
    structuredText = JSON.stringify(structuredForWire(result, runRoot))
  } catch {
    structuredText = JSON.stringify({ ok: false, error: { code: 'AST_SCHEMA_INVALID', message: '结果无法序列化' } })
  }
  return {
    content: [textContent(result.summary), textContent(structuredText)],
    isError: result.isError,
  }
}

async function readBody(request: IncomingMessage): Promise<{ ok: true; text: string } | { ok: false; tooLarge: boolean }> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer)
    size += buffer.byteLength
    if (size > MAX_BODY_BYTES) return { ok: false, tooLarge: true }
    chunks.push(buffer)
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') }
}

export class DelegateServer {
  readonly chatId: string
  readonly host: string
  readonly port: number
  readonly path: string
  readonly url: string
  readonly token: string
  readonly requests: DelegateHttpRecord[] = []
  readonly toolCalls: DelegateToolCallRecord[] = []

  private readonly server: Server
  private readonly tool: DelegateToolDefinition
  private readonly clock: () => Date
  private readonly handlerImpl: DelegateToolHandler
  private readonly runRoot: string | undefined
  private readonly keepAliveMs: number
  private closed = false
  private readonly inFlight = new Set<Promise<void>>()

  private constructor(
    options: DelegateServerOptions,
    server: Server,
    boundPort: number,
    token: string,
    tool: DelegateToolDefinition,
  ) {
    this.chatId = options.chatId
    this.host = options.host ?? DEFAULT_HOST
    this.port = boundPort
    this.path = options.path ?? DEFAULT_PATH
    this.url = `http://${this.host}:${this.port}${this.path}`
    this.token = token
    this.tool = tool
    this.clock = options.clock ?? (() => new Date())
    this.handlerImpl = options.handler
    this.runRoot = options.runRoot
    this.keepAliveMs =
      typeof options.keepAliveMs === 'number' && Number.isFinite(options.keepAliveMs) && options.keepAliveMs > 0
        ? options.keepAliveMs
        : DEFAULT_KEEP_ALIVE_MS
    this.server = server
  }

  static async start(options: DelegateServerOptions): Promise<DelegateServer> {
    const token = options.token ?? randomBytes(32).toString('hex')
    if (typeof token !== 'string' || token.trim().length === 0) {
      throw new Error('DelegateServer requires a non-empty token')
    }
    const host = options.host ?? DEFAULT_HOST
    const port = options.port ?? 0
    const rawPath = options.path ?? DEFAULT_PATH
    const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
    const tool = options.tool ?? astDelegateToolDefinition()
    const clock = options.clock ?? (() => new Date())

    let instance: DelegateServer | undefined
    const server = createServer((request, response) => {
      if (instance === undefined) {
        jsonResponse(response, 503, { error: 'starting' })
        return
      }
      const task = instance.handleRequest(request, response)
      instance.inFlight.add(task)
      void task.finally(() => instance?.inFlight.delete(task))
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    const address = server.address()
    if (address === null || typeof address === 'string') {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      throw new Error('DelegateServer did not bind to a TCP port')
    }
    instance = new DelegateServer(
      { ...options, host, port, path, token, tool, clock },
      server,
      address.port,
      token,
      tool,
    )
    return instance
  }

  get isClosed(): boolean {
    return this.closed
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await Promise.allSettled([...this.inFlight])
    await new Promise<void>((resolve) => {
      const fallback = setTimeout(resolve, 1_000)
      fallback.unref?.()
      this.server.close(() => {
        clearTimeout(fallback)
        resolve()
      })
      this.server.closeAllConnections?.()
    })
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? 'GET'
    const requestUrl = new URL(request.url ?? '/', `http://${this.host}`)
    if (requestUrl.pathname !== this.path) {
      jsonResponse(response, 404, { error: 'not_found' })
      return
    }
    if (method === 'GET' || method === 'DELETE') {
      jsonResponse(response, 405, { error: 'method_not_allowed' }, { allow: 'POST' })
      return
    }
    if (method !== 'POST') {
      jsonResponse(response, 405, { error: 'method_not_allowed' }, { allow: 'POST' })
      return
    }
    const authorized = bearerMatches(request.headers.authorization, this.token)
    if (!authorized) {
      request.resume()
      this.requests.push({ method, path: requestUrl.pathname, authorized: false, rpcMethods: [], status: 401 })
      jsonResponse(response, 401, jsonRpcError(null, -32001, 'unauthorized'))
      return
    }

    const body = await readBody(request)
    if (!body.ok) {
      this.requests.push({ method, path: requestUrl.pathname, authorized, rpcMethods: [], status: 413 })
      jsonResponse(response, 413, jsonRpcError(null, -32600, 'request body too large'))
      return
    }

    let message: unknown
    try {
      message = JSON.parse(body.text)
    } catch {
      this.requests.push({ method, path: requestUrl.pathname, authorized, rpcMethods: [], status: 400 })
      jsonResponse(response, 400, jsonRpcError(null, -32700, 'parse error'))
      return
    }
    const messages = Array.isArray(message) ? message : [message]
    const rpcMethods: string[] = []
    const responses: unknown[] = []
    let hadRequest = false
    // A tools/call can legitimately run for many minutes (delegated child
    // runs). undici's default fetch headersTimeout is 300s, so send response
    // headers immediately and keep the chunked body alive with whitespace
    // (valid JSON padding) until the real JSON-RPC response is ready.
    const awaitsToolCall = messages.some(
      (entry) =>
        isRecord(entry) &&
        entry['method'] === 'tools/call' &&
        (typeof entry['id'] === 'string' || typeof entry['id'] === 'number'),
    )
    let keepAlive: ReturnType<typeof setInterval> | undefined
    let streamOpen = false
    if (awaitsToolCall) {
      response.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'transfer-encoding': 'chunked',
      })
      response.flushHeaders?.()
      streamOpen = true
      keepAlive = setInterval(() => {
        if (!streamOpen || response.writableEnded) return
        try {
          response.write(' ')
        } catch {
          // Client disconnected; the handler result will be discarded.
        }
      }, this.keepAliveMs)
      keepAlive.unref?.()
    }

    try {
      for (const entry of messages) {
        if (!isRecord(entry)) continue
        const rpcMethod = entry['method']
        if (typeof rpcMethod !== 'string') continue
        rpcMethods.push(rpcMethod)
        const id = entry['id']
        if (typeof id !== 'string' && typeof id !== 'number') continue
        hadRequest = true
        const params = isRecord(entry['params']) ? entry['params'] : {}
        try {
          const handled = await this.handleRpc(rpcMethod, params, id)
          responses.push(handled.response)
        } catch (error) {
          const result = unexpectedDelegateError(error)
          responses.push({
            jsonrpc: '2.0',
            id,
            result: toolResultPayload(result),
          })
        }
      }

      this.requests.push({
        method,
        path: requestUrl.pathname,
        authorized,
        rpcMethods,
        status: hadRequest && responses.length > 0 ? 200 : 202,
      })
      if (!hadRequest || responses.length === 0) {
        if (streamOpen) {
          if (keepAlive !== undefined) clearInterval(keepAlive)
          streamOpen = false
          response.end()
        } else {
          emptyAccepted(response)
        }
        return
      }
      if (streamOpen) {
        if (keepAlive !== undefined) clearInterval(keepAlive)
        streamOpen = false
        response.end(JSON.stringify(responses.length === 1 ? responses[0] : responses))
      } else {
        jsonResponse(response, 200, responses.length === 1 ? responses[0] : responses)
      }
    } finally {
      if (keepAlive !== undefined) clearInterval(keepAlive)
      if (streamOpen && !response.writableEnded) {
        try {
          response.end()
        } catch {
          // Best-effort close.
        }
      }
    }
  }

  private async handleRpc(
    method: string,
    params: Record<string, unknown>,
    id: string | number,
  ): Promise<{ response: Record<string, unknown>; toolError?: boolean }> {
    switch (method) {
      case 'initialize': {
        const offered = params['protocolVersion']
        const protocolVersion =
          typeof offered === 'string' && offered.length > 0 ? offered : DEFAULT_PROTOCOL_VERSION
        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
              instructions: INSTRUCTIONS,
            },
          },
        }
      }
      case 'ping':
        return { response: { jsonrpc: '2.0', id, result: {} } }
      case 'tools/list':
        return { response: { jsonrpc: '2.0', id, result: { tools: [this.tool] } } }
      case 'tools/call': {
        const name = params['name']
        if (typeof name !== 'string' || name !== this.tool.name) {
          return {
            response: jsonRpcError(id, -32602, `unknown tool: ${String(name)}`),
            toolError: true,
          }
        }
        const args = params['arguments'] ?? {}
        const result = await this.invokeHandler(args, id)
        this.toolCalls.push({
          name: this.tool.name,
          args,
          isError: result.isError,
          at: this.clock().toISOString(),
        })
        return { response: { jsonrpc: '2.0', id, result: toolResultPayload(result, this.runRoot) }, toolError: result.isError }
      }
      case 'resources/list':
        return { response: { jsonrpc: '2.0', id, result: { resources: [] } } }
      case 'resources/templates/list':
        return { response: { jsonrpc: '2.0', id, result: { resourceTemplates: [] } } }
      case 'prompts/list':
        return { response: { jsonrpc: '2.0', id, result: { prompts: [] } } }
      default:
        // Includes server/discover: dsh-mcp-client falls back to legacy initialize.
        return { response: jsonRpcError(id, -32601, `method not found: ${method}`), toolError: true }
    }
  }

  private async invokeHandler(args: unknown, requestId: string | number): Promise<DelegateToolResult> {
    try {
      const result = await this.handlerImpl(args, { requestId })
      if (
        !isRecord(result) ||
        typeof result.summary !== 'string' ||
        typeof result.isError !== 'boolean'
      ) {
        return delegateToolErrorResult('AST_SCHEMA_INVALID', 'ast_delegate handler 返回了非法结果')
      }
      return result
    } catch (error) {
      return unexpectedDelegateError(error)
    }
  }
}
