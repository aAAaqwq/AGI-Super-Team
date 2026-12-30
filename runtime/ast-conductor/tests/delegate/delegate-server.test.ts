import { readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import { DelegateServer } from '../../packages/conductor/src/delegate/server.js'
import {
  AST_DELEGATE_TOOL_NAME,
  astDelegateToolDefinition,
  validateAstDelegateArguments,
} from '../../packages/conductor/src/delegate/schema.js'
import type { DelegateToolResult } from '../../packages/conductor/src/delegate/result.js'

const root = resolve(import.meta.dirname, '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(root, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')),
)

const servers: DelegateServer[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
})

async function startServer(
  handler: (args: unknown) => Promise<DelegateToolResult> | DelegateToolResult,
): Promise<{ server: DelegateServer; token: string }> {
  const server = await DelegateServer.start({ chatId: 'chat-test', handler, port: 0 })
  servers.push(server)
  return { server, token: server.token }
}

async function rpc(
  server: DelegateServer,
  token: string | undefined,
  body: unknown,
  options: { method?: string; path?: string } = {},
): Promise<{ status: number; text: string; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token !== undefined) headers.authorization = `Bearer ${token}`
  const response = await fetch(`${server.url}${options.path === undefined ? '' : `?x=${options.path}`}`, {
    method: options.method ?? 'POST',
    headers,
    ...(options.method === 'GET' || options.method === 'DELETE' ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let json: any
  try {
    json = text.length > 0 ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  return { status: response.status, text, json }
}

describe('DelegateServer MCP streamable-http endpoint', () => {
  it('requires the per-chat bearer token and rejects GET/DELETE', async () => {
    const { server, token } = await startServer(() => ({ isError: false, summary: 'ok', structured: { ok: true } }))

    expect((await rpc(server, undefined, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401)
    expect((await rpc(server, 'wrong-token', { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401)
    expect((await rpc(server, token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200)

    const get = await rpc(server, token, undefined, { method: 'GET' })
    expect(get.status).toBe(405)
    const del = await rpc(server, token, undefined, { method: 'DELETE' })
    expect(del.status).toBe(405)

    expect(server.token).toMatch(/^[0-9a-f]{64}$/)
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(server.requests.some((record) => record.authorized === false && record.status === 401)).toBe(true)
  })

  it('speaks the legacy initialize handshake and lets dsh fall back from server/discover', async () => {
    const { server, token } = await startServer(() => ({ isError: false, summary: 'ok', structured: {} }))

    const init = await rpc(server, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    })
    expect(init.status).toBe(200)
    expect(init.json.result).toMatchObject({
      protocolVersion: '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'ast-delegate', version: '0.1.0' },
    })
    expect(init.json.result.instructions).toContain('ast_delegate')

    const discover = await rpc(server, token, { jsonrpc: '2.0', id: 2, method: 'server/discover', params: {} })
    expect(discover.status).toBe(200)
    expect(discover.json.error).toMatchObject({ code: -32601 })

    const notification = await rpc(server, token, { jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(notification.status).toBe(202)
    expect(notification.text).toBe('')
  })

  it('lists ast_delegate with a trimmed input schema derived from RoutingDecisionSchema', async () => {
    const { server, token } = await startServer(() => ({ isError: false, summary: 'ok', structured: {} }))
    const list = await rpc(server, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const tool = list.json.result.tools[0]
    expect(tool.name).toBe(AST_DELEGATE_TOOL_NAME)
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(['assumption', 'brief', 'complexity', 'intent', 'primary', 'supporting'])
    expect(tool.inputSchema.properties.complexity.enum).toEqual(['simple', 'standard', 'complex'])
    expect(tool.inputSchema.required).toEqual(['brief', 'primary'])
    expect(tool.inputSchema.additionalProperties).toBe(false)
    for (const forbidden of ['team_size', 'confidence', 'escalation_reason', 'policy_hash', 'schemaVersion']) {
      expect(tool.inputSchema.properties[forbidden]).toBeUndefined()
    }
    const definition = astDelegateToolDefinition()
    expect(definition.inputSchema).toEqual(tool.inputSchema)
    // Derived from the contracts routing-decision schema (role id pattern preserved).
    expect(tool.inputSchema.properties.primary.pattern).toBeTypeOf('string')
    expect(tool.inputSchema.properties.supporting.items.pattern).toBe(tool.inputSchema.properties.primary.pattern)
  })

  it('executes tools/call and returns markdown summary plus structured JSON blocks', async () => {
    const calls: unknown[] = []
    const { server, token } = await startServer((args) => {
      calls.push(args)
      return {
        isError: false,
        summary: '## 委派结果\n- 状态：succeeded',
        structured: { ok: true, echo: args },
      }
    })

    const response = await rpc(server, token, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: AST_DELEGATE_TOOL_NAME, arguments: { brief: 'hi', primary: 'cto' } },
    })
    expect(response.status).toBe(200)
    expect(response.json.result.isError).toBe(false)
    expect(response.json.result.content).toHaveLength(2)
    expect(response.json.result.content[0]).toEqual({ type: 'text', text: '## 委派结果\n- 状态：succeeded' })
    expect(JSON.parse(response.json.result.content[1].text)).toEqual({
      ok: true,
      echo: { brief: 'hi', primary: 'cto' },
    })
    expect(calls).toEqual([{ brief: 'hi', primary: 'cto' }])
    expect(server.toolCalls).toHaveLength(1)
    expect(server.toolCalls[0]).toMatchObject({ name: 'ast_delegate', isError: false })
    expect(response.text).not.toContain(token)
  })

  it('preserves tool errors for validation failures and handler exceptions', async () => {
    const { server, token } = await startServer(() => {
      const error = new Error('越权委派') as Error & { code: string }
      error.code = 'AST_DELEGATION_FORBIDDEN'
      throw error
    })
    const thrown = await rpc(server, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ast_delegate', arguments: { brief: 'x', primary: 'cto' } },
    })
    expect(thrown.json.result.isError).toBe(true)
    expect(JSON.parse(thrown.json.result.content[1].text)).toMatchObject({
      ok: false,
      error: { code: 'AST_DELEGATION_FORBIDDEN', message: '越权委派' },
    })

    const unknown = await rpc(server, token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'other_tool', arguments: {} },
    })
    expect(unknown.json.error).toMatchObject({ code: -32602 })

    const resources = await rpc(server, token, { jsonrpc: '2.0', id: 3, method: 'resources/list' })
    expect(resources.json.result).toEqual({ resources: [] })
    const prompts = await rpc(server, token, { jsonrpc: '2.0', id: 4, method: 'prompts/list' })
    expect(prompts.json.result).toEqual({ prompts: [] })
  })

  it('handles JSON-RPC batches with notifications and requests', async () => {
    const { server, token } = await startServer((args) => ({
      isError: false,
      summary: 'batch ok',
      structured: { ok: true, args },
    }))
    const batch = await rpc(server, token, [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ast_delegate', arguments: { brief: 'b', primary: 'cfo' } } },
    ])
    expect(batch.status).toBe(200)
    expect(Array.isArray(batch.json)).toBe(true)
    expect(batch.json).toHaveLength(2)
    expect(batch.json[0]).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
    expect(batch.json[1].result.isError).toBe(false)
  })
})

describe('validateAstDelegateArguments', () => {
  it('derives a contract RoutingDecision with server-computed team_size', () => {
    const result = validateAstDelegateArguments(manifest, {
      brief: '设计限流 API 并给出接口定义',
      primary: 'cto',
      supporting: ['cpo'],
      intent: 'api design',
      assumption: '按 REST 设计',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.teamSize).toBe(2)
    expect(result.decision).toEqual({
      schemaVersion: 1,
      intent: 'api design',
      primary: 'cto',
      supporting: ['cpo'],
      team_size: 2,
      escalation_reason: null,
      confidence: 1,
      assumption: '按 REST 设计',
      policy_hash: manifest.sources.policy_hash,
    })
  })

  it('defaults supporting/intent/assumption when omitted', () => {
    const result = validateAstDelegateArguments(manifest, { brief: '整理文档', primary: 'cto' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.decision.supporting).toEqual([])
    expect(result.decision.team_size).toBe(1)
    expect(result.decision.assumption).toBeNull()
    expect(result.decision.intent).toContain('整理文档')
  })

  it('rejects ceo primary, unknown roles and ceo supporting with AST_* codes', () => {
    const ceo = validateAstDelegateArguments(manifest, { brief: 'x', primary: 'ceo' })
    expect(ceo.ok).toBe(false)
    if (!ceo.ok) {
      expect(ceo.errors.some((issue) => issue.code === 'AST_DELEGATION_FORBIDDEN')).toBe(true)
    }

    const unknown = validateAstDelegateArguments(manifest, { brief: 'x', primary: 'wizard' })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.code).toBe('AST_UNKNOWN_ROLE')

    const specialist = validateAstDelegateArguments(manifest, { brief: 'x', primary: 'cto', supporting: ['frontend-developer'] })
    expect(specialist.ok).toBe(false)
    if (!specialist.ok) expect(specialist.errors.some((issue) => issue.code === 'AST_UNKNOWN_ROLE')).toBe(true)

    const ceoSupporting = validateAstDelegateArguments(manifest, { brief: 'x', primary: 'cto', supporting: ['ceo'] })
    expect(ceoSupporting.ok).toBe(false)
    if (!ceoSupporting.ok) expect(ceoSupporting.code).toBe('AST_DELEGATION_FORBIDDEN')
  })

  it('rejects duplicate supporting, supporting containing primary, and oversized teams', () => {
    const duplicate = validateAstDelegateArguments(manifest, {
      brief: 'x',
      primary: 'cto',
      supporting: ['cfo', 'cfo'],
    })
    expect(duplicate.ok).toBe(false)
    if (!duplicate.ok) expect(duplicate.errors.some((issue) => issue.message.includes('重复'))).toBe(true)

    const selfSupport = validateAstDelegateArguments(manifest, {
      brief: 'x',
      primary: 'cto',
      supporting: ['cto'],
    })
    expect(selfSupport.ok).toBe(false)
    if (!selfSupport.ok) expect(selfSupport.code).toBe('AST_DELEGATION_FORBIDDEN')

    const max = manifest.hierarchy.recommended_max_threads
    const others = manifest.roles
      .map((role) => role.id)
      .filter((id) => id !== 'ceo' && id !== 'cto')
      .slice(0, max)
    const oversized = validateAstDelegateArguments(manifest, {
      brief: 'x',
      primary: 'cto',
      supporting: others,
    })
    expect(oversized.ok).toBe(false)
    if (!oversized.ok) {
      expect(oversized.errors.some((issue) => issue.message.includes('recommended_max_threads'))).toBe(true)
    }
  })

  it('rejects unsupported fields (team_size/confidence/escalation_reason) and bad shapes', () => {
    for (const field of ['team_size', 'confidence', 'escalation_reason']) {
      const result = validateAstDelegateArguments(manifest, { brief: 'x', primary: 'cto', [field]: 1 })
      expect(result.ok, field).toBe(false)
      if (!result.ok) {
        expect(result.code).toBe('AST_SCHEMA_INVALID')
        expect(result.errors.some((issue) => issue.field === field)).toBe(true)
      }
    }
    expect(validateAstDelegateArguments(manifest, null).ok).toBe(false)
    expect(validateAstDelegateArguments(manifest, { brief: '   ', primary: 'cto' }).ok).toBe(false)
    expect(validateAstDelegateArguments(manifest, { brief: 'x', primary: 'cto', supporting: 'cfo' }).ok).toBe(false)
    expect(validateAstDelegateArguments(manifest, { brief: 'x', primary: 'cto', intent: '' }).ok).toBe(false)
    expect(validateAstDelegateArguments(manifest, { brief: 'x', primary: 'cto', assumption: '' }).ok).toBe(false)
  })

  it('sends headers immediately and keeps a slow tools/call body alive', async () => {
    let release!: () => void
    let releasedAt = 0
    const gate = new Promise<void>((resolve) => {
      release = () => {
        releasedAt = Date.now()
        resolve()
      }
    })
    const server = await DelegateServer.start({
      chatId: 'chat-slow',
      port: 0,
      keepAliveMs: 15,
      handler: async () => {
        await gate
        return { isError: false, summary: 'late result', structured: { ok: true } }
      },
    })
    servers.push(server)

    const outcome = await new Promise<{ headersAt: number; body: string; chunks: string[] }>((resolve, reject) => {
      const req = httpRequest(
        server.url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${server.token}`,
          },
        },
        (res) => {
          const headersAt = Date.now()
          let body = ''
          const chunks: string[] = []
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => {
            chunks.push(chunk)
            body += chunk
          })
          res.on('end', () => resolve({ headersAt, body, chunks }))
        },
      )
      req.on('error', reject)
      req.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: AST_DELEGATE_TOOL_NAME, arguments: { brief: 'x', primary: 'cto' } },
        }),
      )
      setTimeout(release, 120)
    })

    expect(releasedAt).toBeGreaterThan(0)
    expect(outcome.headersAt).toBeLessThan(releasedAt)
    expect(outcome.chunks.length).toBeGreaterThan(1)
    const parsed = JSON.parse(outcome.body) as { result?: { content?: unknown[]; isError?: boolean } }
    expect(parsed.result?.isError).toBe(false)
    expect(JSON.stringify(parsed)).toContain('late result')
  })
})
