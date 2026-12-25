/**
 * M0 check ⑥: ast-ceo with its native `tool-subagent` row removed still works
 * (conversation + calling the MCP ast_delegate tool).
 *
 * Mock path proves the CEO tool list has no `subagent` and does contain the MCP
 * tool, and that the scripted call round-trips through the MCP server. Live
 * path (shared with check ③) runs one real relay turn on the stripped preset.
 */

import { randomBytes } from 'node:crypto'

import { startDelegateMcpServer } from '../mcp-server.mjs'
import {
  findPresetConfigBlock,
  makeSessionId,
  newWorkspace,
  readJsonl,
  registerSecret,
  runDshSync,
  spawnDshProcess,
  writeMockPluginPatch,
  type CheckOutcome,
  type ProbeEnv,
} from '../lib.js'
import { DELEGATE_TOKEN_ENV, DELEGATE_TOOL_NAME, writeCeoMcpPresetPatch, writeProbeAstHostPatch } from './mcp-preset.js'
import { runLiveCeoMcpScenario } from './ceo-live.js'

async function mockNoSubagent(env: ProbeEnv, evidence: string[], notes: string[]): Promise<boolean> {
  const token = randomBytes(24).toString('hex')
  registerSecret(token)
  const mcp = await startDelegateMcpServer({ token })
  try {
    const ws = newWorkspace(env, 'c6-ceo-no-subagent')
    const { patchPath: mockPatch, logFile } = writeMockPluginPatch(env.yaml, ws, {
      mode: 'tool-call',
      toolCall: {
        name: DELEGATE_TOOL_NAME,
        arguments: { brief: 'mock brief', primary: 'cto' },
        whenSystemIncludes: 'AST 角色边界（ceo）',
      },
      afterToolResultText: 'after-mcp-tool',
    })
    const presetPatch = writeCeoMcpPresetPatch(env, ws, mcp.url, {
      stripSubagent: true,
      timeoutMs: 180_000,
      name: 'ceo-no-subagent-mock',
    })
    const hostPatch = writeProbeAstHostPatch(env, ws, ['skill', DELEGATE_TOOL_NAME])

    const dump = runDshSync(
      env.dsh,
      ['--profile', 'ast-conductor', '--patch', presetPatch, '--patch', hostPatch, '--dump-config'],
      {
        DSH_HOME: ws.dshHome,
        DSH_AGENTS_HOME: ws.agentsHome,
        DSH_TELEMETRY_DISABLED: '1',
        AST_MANIFEST_PATH: ws.manifestPath,
      },
      ws.workspace,
    )
    const presetBlock = findPresetConfigBlock(dump.stdout, 'ast-ceo') ?? ''
    const presetHasSubagent = presetBlock.includes('@deepseek-ai/dsh-tool-subagent')
    const presetHasMcp = presetBlock.includes('@deepseek-ai/dsh-mcp-client')
    evidence.push(
      `[mock] dump preset-ast-ceo has tool-subagent=${presetHasSubagent} has dsh-mcp-client=${presetHasMcp}`,
    )

    const sessionId = makeSessionId('ceo', 'no-subagent')
    const proc = spawnDshProcess({
      dsh: env.dsh,
      ws,
      patches: [mockPatch, presetPatch, hostPatch],
      env: { [DELEGATE_TOKEN_ENV]: token },
    })
    try {
      await proc.initialize()
      const turn = await proc.prompt(sessionId, 'call the delegate tool')
      const requests = readJsonl(logFile).filter((entry) => entry.event === 'request' && entry.sessionId === sessionId)
      const first = requests[0]
      const toolNames: string[] = first?.toolNames ?? []
      const hasSubagent = toolNames.includes('subagent')
      const hasMcp = toolNames.includes(DELEGATE_TOOL_NAME)
      const lastToolTexts: string[] = requests.at(-1)?.toolTexts ?? []
      const sawMarker = lastToolTexts.some((text) => text.includes('MCP_DELEGATE_OK'))
      const serverCalled = mcp.toolCalls.some((call: any) => call.name === 'ast_delegate')
      const reply = turn.assistantTexts.at(-1) ?? ''
      evidence.push(
        `[mock] CEO toolNames=${JSON.stringify(toolNames)} hasSubagent=${hasSubagent} hasMcpTool=${hasMcp}; requests=${requests.length} afterToolTexts=${JSON.stringify(lastToolTexts.map((text) => text.slice(0, 80)))} reply=${JSON.stringify(reply.slice(0, 80))}`,
      )
      evidence.push(
        `[mock] MCP server toolCalls=${JSON.stringify(mcp.toolCalls)} called=${serverCalled} authAllOk=${mcp.requests.every((request: any) => request.authorized)}`,
      )
      await proc.shutdown()
      const ok =
        !presetHasSubagent &&
        presetHasMcp &&
        !hasSubagent &&
        hasMcp &&
        requests.length >= 2 &&
        sawMarker &&
        serverCalled &&
        reply.trim().length > 0
      if (hasSubagent) notes.push('CEO tool list still contains native subagent')
      return ok
    } finally {
      await proc.close()
    }
  } finally {
    await mcp.close()
  }
}

export async function runCeoNoSubagentCheck(env: ProbeEnv): Promise<CheckOutcome> {
  const evidence: string[] = []
  const notes: string[] = []
  let ok = false
  try {
    const mockOk = await mockNoSubagent(env, evidence, notes)
    const live = await runLiveCeoMcpScenario(env)
    evidence.push(...live.evidence)
    notes.push(...live.notes)
    ok = mockOk && live.ok
  } catch (error) {
    notes.push(`error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    ok = false
  }
  return {
    id: '6',
    name: 'CEO works without native tool-subagent (conversation + MCP tool)',
    status: ok ? 'pass' : 'fail',
    evidence,
    notes,
  }
}
