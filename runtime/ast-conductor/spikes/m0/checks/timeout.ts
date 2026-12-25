/**
 * M0 check ④: dsh-mcp-client tool-call timeout default and configurability.
 *
 * Source: default 60,000 ms; `toolCallTimeoutMs` is `z.number().default(...)`
 * with no upper clamp (unlike startup/close timeouts) and is passed to the MCP
 * SDK call timeout. Runtime: the same slow tool fails with a short timeout and
 * succeeds with a minutes-level (180,000 ms) value.
 */

import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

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
import { DELEGATE_TOKEN_ENV, writeCeoMcpPresetPatch, writeProbeAstHostPatch } from './mcp-preset.js'

const SLOW_TOOL_QUALIFIED = 'mcp__ast_delegate__slow_probe'
const SLOW_TOOL_MS = 2500

function sourceFacts(env: ProbeEnv, evidence: string[]): boolean {
  const root = join(env.dsh.root, 'node_modules', '@deepseek-ai', 'dsh-mcp-client')
  const config = readFileSync(join(root, 'src', 'config.ts'), 'utf8')
  const tools = readFileSync(join(root, 'src', 'tools.ts'), 'utf8')
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  const defaultMatch = /DEFAULT_TOOL_CALL_TIMEOUT_MS\s*=\s*([\d_]+)/.exec(config)?.[1] ?? '?'
  const fieldLine = /toolCallTimeoutMs:\s*z\.number\(\)\.default\(([^)]+)\)/.exec(config)?.[0] ?? '(schema line missing)'
  const hasMax = /toolCallTimeoutMs:\s*z\.number\(\)\.min\(/.test(config)
  const passesToSdk = /timeout:\s*opts\.toolCallTimeoutMs/.test(tools)
  const readmeDefault = readme.includes('per-call timeout (default 60 seconds)')
  evidence.push(
    `source: DEFAULT_TOOL_CALL_TIMEOUT_MS=${defaultMatch}; schema="${fieldLine}"; hasMinMaxClamp=${hasMax}; passesToCall(timeout: opts.toolCallTimeoutMs)=${passesToSdk}; README-default-60s=${readmeDefault}`,
  )
  return defaultMatch === '60_000' && !hasMax && passesToSdk && readmeDefault
}

async function runSlowScenario(
  env: ProbeEnv,
  url: string,
  token: string,
  timeoutMs: number,
  tag: string,
): Promise<{ ok: boolean; evidence: string[]; notes: string[] }> {
  const evidence: string[] = []
  const notes: string[] = []
  const ws = newWorkspace(env, `c4-timeout-${tag}`)
  const { patchPath: mockPatch, logFile } = writeMockPluginPatch(env.yaml, ws, {
    mode: 'tool-call',
    toolCall: {
      name: SLOW_TOOL_QUALIFIED,
      arguments: { note: `timeout=${timeoutMs}` },
      whenSystemIncludes: 'AST 角色边界（ceo）',
    },
    afterToolResultText: 'after-slow-tool',
  })
  const presetPatch = writeCeoMcpPresetPatch(env, ws, url, {
    stripSubagent: true,
    timeoutMs,
    name: `ceo-mcp-timeout-${tag}`,
  })
  const hostPatch = writeProbeAstHostPatch(env, ws, ['skill', SLOW_TOOL_QUALIFIED])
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
  const timeoutEffective = new RegExp(`toolCallTimeoutMs:\\s*${timeoutMs}\\b`).test(presetBlock)
  const sessionId = makeSessionId('ceo', `timeout-${tag}`)
  const proc = spawnDshProcess({
    dsh: env.dsh,
    ws,
    patches: [mockPatch, presetPatch, hostPatch],
    env: { [DELEGATE_TOKEN_ENV]: token },
  })
  try {
    await proc.initialize()
    const t0 = Date.now()
    const turn = await proc.prompt(sessionId, '调用 slow_probe', 30_000)
    const elapsedMs = Date.now() - t0
    const requests = readJsonl(logFile).filter((entry) => entry.event === 'request' && entry.sessionId === sessionId)
    const last = requests.at(-1)
    const toolTexts: string[] = last?.toolTexts ?? []
    const toolText = toolTexts.join('\n')
    const toolResultEvents = turn.events.filter((event) => event.type === 'tool/result')
    evidence.push(
      `[${tag}] timeoutMs=${timeoutMs} patchHasValue=${timeoutEffective} elapsedMs=${elapsedMs} toolResultEvents=${toolResultEvents.length} secondRequest=${requests.length >= 2} toolText=${JSON.stringify(toolText.slice(0, 240))}`,
    )
    await proc.shutdown()
    return { ok: timeoutEffective && requests.length >= 2, evidence, notes }
  } finally {
    await proc.close()
  }
}

export async function runTimeoutCheck(env: ProbeEnv): Promise<CheckOutcome> {
  const evidence: string[] = []
  const notes: string[] = []
  let ok = false
  const token = randomBytes(24).toString('hex')
  registerSecret(token)
  const mcp = await startDelegateMcpServer({ token, slowToolMs: SLOW_TOOL_MS })
  try {
    const sourceOk = sourceFacts(env, evidence)
    const failCase = await runSlowScenario(env, mcp.url, token, 1000, 'short-timeout')
    const successCase = await runSlowScenario(env, mcp.url, token, 180_000, 'minutes-timeout')
    evidence.push(...failCase.evidence, ...successCase.evidence)
    const failText = failCase.evidence.join('\n')
    const successText = successCase.evidence.join('\n')
    const failSawTimeout = /timeout|timed out|MCP_TIMEOUT|abort/i.test(failText) && !failText.includes('SLOW_PROBE_DONE')
    const successSawResult = successText.includes('SLOW_PROBE_DONE')
    evidence.push(
      `verdict: short-timeout failed=${failSawTimeout}; 180000ms succeeded=${successSawResult}; serverSlowMs=${SLOW_TOOL_MS}`,
    )
    ok = sourceOk && failCase.ok && successCase.ok && failSawTimeout && successSawResult
    notes.push(
      'minutes-level values are accepted with no clamp; M1 must set toolCallTimeoutMs above sub-run timeoutMs. Default is 60000 ms.',
    )
  } catch (error) {
    notes.push(`error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    ok = false
  } finally {
    await mcp.close()
  }
  return {
    id: '4',
    name: 'MCP tool-call timeout default and minutes-level configuration',
    status: ok ? 'pass' : 'fail',
    evidence,
    notes,
  }
}
