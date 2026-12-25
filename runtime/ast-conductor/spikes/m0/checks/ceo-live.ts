/**
 * Shared live scenario for checks ③ and ⑥:
 * ast-ceo has NO native tool-subagent row, has one streamable-http MCP client
 * row pointing at the probe DelegateServer, and runs one real relay turn that
 * must call the MCP tool and answer.
 */

import { randomBytes } from 'node:crypto'
import { join } from 'node:path'

import { startDelegateMcpServer } from '../mcp-server.mjs'
import {
  makeSessionId,
  newWorkspace,
  registerSecret,
  spawnDshProcess,
  writeLiveModelPatch,
  type ProbeEnv,
} from '../lib.js'
import { DELEGATE_TOKEN_ENV, writeCeoMcpPresetPatch, writeProbeAstHostPatch } from './mcp-preset.js'

export interface CeoLiveResult {
  readonly skipped: boolean
  readonly ok: boolean
  readonly evidence: string[]
  readonly notes: string[]
}

function toolText(event: any): string {
  const content = event?.data?.message?.content
  if (!Array.isArray(content)) return ''
  return content.map((block: any) => (block?.type === 'text' ? block.text : '')).join('')
}

export async function runLiveCeoMcpScenario(env: ProbeEnv): Promise<CeoLiveResult> {
  if (env.shared.liveCeo !== undefined) return env.shared.liveCeo as CeoLiveResult
  const evidence: string[] = []
  const notes: string[] = []
  if (!env.live) {
    evidence.push('[live] skipped (run with --live for the real CEO MCP call)')
    const result: CeoLiveResult = { skipped: true, ok: true, evidence, notes }
    env.shared.liveCeo = result
    return result
  }

  const token = randomBytes(24).toString('hex')
  registerSecret(token)
  const mcp = await startDelegateMcpServer({ token })
  let ok = false
  try {
    const ws = newWorkspace(env, 'c-live-ceo-mcp')
    const presetPatch = writeCeoMcpPresetPatch(env, ws, mcp.url, {
      stripSubagent: true,
      timeoutMs: 180_000,
      name: 'ceo-live-mcp-no-subagent',
    })
    const hostPatch = writeProbeAstHostPatch(env, ws, ['skill', 'mcp__ast_delegate__ast_delegate'])
    const modelPatch = writeLiveModelPatch(env.dsh, ws, env.modelConfig, 'ceo')
    const sessionId = makeSessionId('ceo', 'live-mcp')
    const proc = spawnDshProcess({
      dsh: env.dsh,
      ws,
      patches: [modelPatch, presetPatch, hostPatch],
      env: { [DELEGATE_TOKEN_ENV]: token },
    })
    try {
      await proc.initialize({ provider: 'ast-relay', model: env.modelConfig.defaultModel })
      const answer = await proc.prompt(
        sessionId,
        '必须调用名字为 ast_delegate 的工具：brief 写 "m0 live probe"，primary 写 "cto"。拿到工具结果后，用一句话复述结果。',
        180_000,
      )
      const toolCalls = answer.events
        .filter((event) => event.type === 'tool/call')
        .map((event) => event.data?.name)
      const toolResults = answer.events
        .filter((event) => event.type === 'tool/result')
        .map((event) => toolText(event))
      const reply = answer.assistantTexts.at(-1) ?? ''
      const authOk = mcp.requests.length > 0 && mcp.requests.every((request: any) => request.authorized)
      const initializeCount = mcp.requests
        .flatMap((request: any) => request.rpcMethods ?? [])
        .filter((method: string) => method === 'initialize').length
      const called = mcp.toolCalls.some((call: any) => call.name === 'ast_delegate')
      evidence.push(
        `[live] ceo-no-subagent MCP requests=${mcp.requests.length} initCount=${initializeCount} authAllOk=${authOk} methods=${JSON.stringify(mcp.requests.flatMap((request: any) => request.rpcMethods ?? []))}`,
      )
      evidence.push(
        `[live] session tool/call=${JSON.stringify(toolCalls)}; mcp.toolCalls=${JSON.stringify(mcp.toolCalls)}; toolResultHasMarker=${toolResults.some((text) => text.includes('MCP_DELEGATE_OK'))}`,
      )
      evidence.push(`[live] CEO reply=${JSON.stringify(reply.slice(0, 200))}`)
      ok = called && authOk && reply.trim().length > 0
      if (!called) notes.push('live CEO did not call the MCP ast_delegate tool')
      if (!authOk) notes.push('MCP server did not see an authorized header from dsh')
      await proc.shutdown()
    } finally {
      await proc.close()
    }
  } catch (error) {
    notes.push(`live CEO MCP scenario error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    ok = false
  } finally {
    await mcp.close()
  }
  const result: CeoLiveResult = { skipped: false, ok, evidence, notes }
  env.shared.liveCeo = result
  return result
}
