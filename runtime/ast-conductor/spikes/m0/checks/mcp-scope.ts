/**
 * M0 check ③: an MCP server mounted only on ast-ceo is discoverable/callable
 * by ast-ceo and invisible to ast-cto in the same dsh process.
 */

import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { startDelegateMcpServer } from '../mcp-server.mjs'
import {
  makeSessionId,
  newWorkspace,
  readJsonl,
  registerSecret,
  spawnDshProcess,
  writeMockPluginPatch,
  type CheckOutcome,
  type ProbeEnv,
} from '../lib.js'
import { DELEGATE_TOKEN_ENV, writeCeoMcpPresetPatch, writeProbeAstHostPatch } from './mcp-preset.js'
import { runLiveCeoMcpScenario } from './ceo-live.js'

function docFacts(env: ProbeEnv, evidence: string[]): { ok: boolean; notes: string[] } {
  const notes: string[] = []
  const managerReadme = readFileSync(
    join(env.dsh.root, 'node_modules', '@deepseek-ai', 'dsh-mcp-manager', 'README.md'),
    'utf8',
  )
  const clientReadme = readFileSync(
    join(env.dsh.root, 'node_modules', '@deepseek-ai', 'dsh-mcp-client', 'README.md'),
    'utf8',
  )
  const presetReadme = readFileSync(
    join(env.dsh.root, 'node_modules', '@deepseek-ai', 'dsh-sdk-preset', 'README.md'),
    'utf8',
  )
  const managerPerPreset = managerReadme.includes('a server belongs to one agent preset rather than the whole Host')
  const managerGlobalOnly = managerReadme.includes('the manager governs the global plane only')
  const hostRowAllPresets = presetReadme.includes('Tools a Host row registers reach the Agents of every preset; an MCP client inserted by a launch patch is such a row.')
  const clientTemplateDoc = clientReadme.includes('${credential:REF}') && clientReadme.includes('headers')
  evidence.push(
    `docs: manager-per-preset-says-use-client=${managerPerPreset}, manager-global-only=${managerGlobalOnly}, host-row-reaches-all-presets=${hostRowAllPresets}, client-credential-template=${clientTemplateDoc}`,
  )
  if (!managerPerPreset || !managerGlobalOnly || !hostRowAllPresets) {
    notes.push('unexpected dsh MCP docs wording; verify per-preset declaration reasoning')
  }
  return { ok: managerPerPreset && managerGlobalOnly && hostRowAllPresets && clientTemplateDoc, notes }
}

async function authNegativeCheck(url: string, evidence: string[]): Promise<boolean> {
  const noAuth = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  const noAuthStatus = noAuth.status
  await noAuth.text()
  const wrongAuth = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  const wrongAuthStatus = wrongAuth.status
  await wrongAuth.text()
  evidence.push(`wire auth: no-header status=${noAuthStatus}, wrong-token status=${wrongAuthStatus}`)
  return noAuthStatus === 401 && wrongAuthStatus === 401
}

async function mockSameProcessIsolation(env: ProbeEnv, evidence: string[], notes: string[]): Promise<boolean> {
  const token = randomBytes(24).toString('hex')
  registerSecret(token)
  const mcp = await startDelegateMcpServer({ token })
  try {
    const authOk = await authNegativeCheck(mcp.url, evidence)
    const ws = newWorkspace(env, 'c3-mcp-scope')
    const { patchPath: mockPatch, logFile } = writeMockPluginPatch(env.yaml, ws, {
      mode: 'tool-call',
      toolCall: {
        name: 'subagent',
        arguments: {
          description: 'm0 mcp scope probe',
          prompt: 'report your tool list',
          agent_preset: 'ast-cto',
        },
        whenSystemIncludes: 'AST 角色边界（ceo）',
      },
      afterToolResultText: 'parent-after-subagent',
      defaultText: 'child-echo',
    })
    const presetPatch = writeCeoMcpPresetPatch(env, ws, mcp.url, {
      stripSubagent: false,
      timeoutMs: 180_000,
      name: 'ceo-mcp-scope-mock',
    })
    const hostPatch = writeProbeAstHostPatch(env, ws, ['skill', 'subagent', 'mcp__ast_delegate__ast_delegate'])
    const sessionId = makeSessionId('ceo', 'scope')
    const proc = spawnDshProcess({
      dsh: env.dsh,
      ws,
      patches: [mockPatch, presetPatch, hostPatch],
      env: { [DELEGATE_TOKEN_ENV]: token },
    })
    let ok = false
    try {
      await proc.initialize()
      const turn = await proc.prompt(sessionId, 'delegate to cto and report')
      const requests = readJsonl(logFile).filter((entry) => entry.event === 'request')
      const ceoRequests = requests.filter((entry) => entry.sessionId === sessionId)
      const ceoFirst = ceoRequests[0]
      const childRequests = requests.filter(
        (entry) =>
          entry.sessionId !== sessionId &&
          (String(entry.systemText ?? '').includes('AST 角色边界（cto）') ||
            String(entry.systemText ?? '').includes('CTO (Jensen Huang)')),
      )
      const childFirst = childRequests[0]
      const ceoTools: string[] = ceoFirst?.toolNames ?? []
      const childTools: string[] = childFirst?.toolNames ?? []
      const ceoHasMcp = ceoTools.includes('mcp__ast_delegate__ast_delegate')
      const childHasMcp = childTools.some((name) => name.startsWith('mcp__'))
      const childHasSubagent = childTools.includes('subagent')
      const dshRequests = mcp.requests.filter((request: any) => (request.rpcMethods ?? []).length > 0)
      const initCount = dshRequests
        .flatMap((request: any) => request.rpcMethods ?? [])
        .filter((method: string) => method === 'initialize').length
      const authAllOk = dshRequests.length > 0 && dshRequests.every((request: any) => request.authorized)
      evidence.push(
        `[mock] same process CEO request: sessions=[${requests.map((entry) => entry.sessionId).join(',')}] ceoTools=${JSON.stringify(ceoTools)}`,
      )
      evidence.push(
        `[mock] child CTO request found=${childFirst !== undefined} childSession=${childFirst?.sessionId ?? '(none)'} childTools=${JSON.stringify(childTools)} childHasMcp=${childHasMcp} childHasSubagent=${childHasSubagent}`,
      )
      evidence.push(
        `[mock] MCP server dshRequests=${dshRequests.length} initCount=${initCount} authAllOk=${authAllOk} toolCalls=${JSON.stringify(mcp.toolCalls)}; turnToolEvents=${JSON.stringify(turn.events.filter((event) => event.type === 'tool/call').map((event) => event.data?.name))}`,
      )
      ok =
        authOk &&
        ceoHasMcp &&
        childFirst !== undefined &&
        !childHasMcp &&
        childHasSubagent &&
        initCount === 1 &&
        authAllOk
      if (!ceoHasMcp) notes.push('CEO preset did not expose the MCP tool')
      if (childHasMcp || childFirst === undefined) notes.push('CTO child preset saw MCP tools or was not observed')
      if (initCount !== 1) notes.push(`expected exactly one MCP client connection in one process, saw ${initCount}`)
      await proc.shutdown()
    } finally {
      await proc.close()
    }
    return ok
  } finally {
    await mcp.close()
  }
}

export async function runMcpScopeCheck(env: ProbeEnv): Promise<CheckOutcome> {
  const evidence: string[] = []
  const notes: string[] = []
  let ok = false
  try {
    const facts = docFacts(env, evidence)
    notes.push(...facts.notes)
    const isolation = await mockSameProcessIsolation(env, evidence, notes)
    const live = await runLiveCeoMcpScenario(env)
    evidence.push(...live.evidence)
    notes.push(...live.notes)
    ok = facts.ok && isolation && live.ok
  } catch (error) {
    notes.push(`error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    ok = false
  }
  return {
    id: '3',
    name: 'MCP server scoped to ast-ceo only (streamable-http + bearer token)',
    status: ok ? 'pass' : 'fail',
    evidence,
    notes,
  }
}
