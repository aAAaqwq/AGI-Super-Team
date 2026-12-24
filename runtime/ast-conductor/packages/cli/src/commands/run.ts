import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  AST_ERROR_CODES,
  AstError,
  sha256Hex,
  type RoutingDecision,
  type RuntimeManifest,
} from '@ast/contracts'
import {
  createChatClient,
  createConductor,
  type ChatClient,
  type ConductorEvent,
  type ConductorRouter,
  type RunResult,
} from '@ast/conductor'
import { DshExecutor } from '@ast/executors/dsh'
import { MockExecutor, type MockEventTemplate, type MockScript } from '@ast/executors/mock'
import { loadAstModelConfig, type AstModelConfig } from '@ast/runtime-dsh/provider-config'
import { redactPersonalPath } from '../config.js'
import { errorInfo } from '../errors.js'
import { DEFAULT_PROFILE_NAME } from '../paths.js'
import { loadWorkspaceContext, resolveRunRoot } from '../workspace.js'
import {
  buildRunErrorJson,
  buildRunJsonReport,
  renderRunReport,
  UNEXPECTED_ERROR_CODE,
  type RunMode,
} from '../render/plain.js'

export const RUN_HELP = `Usage: ast run "<goal>" [options]

One-shot end-to-end run: manifest + project config -> route -> plan/skills ->
execute -> receipt on disk. Prints the routing hypothesis, plan, process events
and receipt summary.

Options:
  --workspace <dir>   Project workspace (default: current directory)
  --kit <id>          Starter kit id override (default: project config kit)
  --mock              Offline mode: fixed valid route + MockExecutor (no network, no dsh)
  --json              Machine-readable JSON output (no ANSI)
  --timeout-ms <ms>   Per-run timeout passed to the scheduler
  --manifest <path>   runtime-manifest path (default: generated/runtime-manifest.json)
  --runs-dir <dir>    Run store root (default: <workspace>/.ast/runs)
  -h, --help          Show this help

Live mode (without --mock) requires model config in ~/.ast/config.json,
<workspace>/.ast/config.json or AST_CONFIG (models.baseURL / apiKeyEnv /
defaultModel), the apiKeyEnv environment variable, and a dsh profile.

Examples:
  ast run "梳理内部技术文档结构并给出技术方案" --workspace examples/project-overlay --mock --runs-dir /tmp/ast-runs
  ast run "梳理内部技术文档结构并给出技术方案" --mock --json`

export interface RunIo {
  writeStdout(text: string): void
  writeStderr(text: string): void
}

const defaultIo: RunIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
}

export interface RunDeps {
  readonly cwd?: string
  readonly home?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

interface RunFlags {
  goal: string
  workspace: string | undefined
  kit: string | undefined
  json: boolean
  mock: boolean
  timeoutMs: number | undefined
  manifest: string | undefined
  runsDir: string | undefined
  help: boolean
}

function parseRunArgs(argv: string[]): RunFlags {
  const parsed = parseArgs({
    args: argv,
    options: {
      workspace: { type: 'string' },
      kit: { type: 'string' },
      json: { type: 'boolean' },
      mock: { type: 'boolean' },
      'timeout-ms': { type: 'string' },
      manifest: { type: 'string' },
      'runs-dir': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: true,
  })

  let timeoutMs: number | undefined
  const rawTimeout = parsed.values['timeout-ms']
  if (rawTimeout !== undefined) {
    if (!/^\d+$/.test(rawTimeout) || Number(rawTimeout) <= 0) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '--timeout-ms 必须是正整数（毫秒）', {
        timeoutMs: rawTimeout,
      })
    }
    timeoutMs = Number(rawTimeout)
  }

  return {
    goal: parsed.positionals.join(' ').trim(),
    workspace: parsed.values.workspace,
    kit: parsed.values.kit,
    json: parsed.values.json === true,
    mock: parsed.values.mock === true,
    timeoutMs,
    manifest: parsed.values.manifest,
    runsDir: parsed.values['runs-dir'],
    help: parsed.values.help === true,
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, '-')
}

export function buildMockDecision(manifest: RuntimeManifest, goal: string): RoutingDecision {
  const roleIds = new Set(manifest.roles.map((role) => role.id))
  const firstRole = manifest.roster.ids[0] ?? manifest.roles[0]?.id ?? manifest.hierarchy.coordinator
  const primary = roleIds.has('ceo') ? 'ceo' : firstRole
  const supporting = primary !== 'cto' && roleIds.has('cto') ? ['cto'] : []
  return {
    schemaVersion: 1,
    intent: truncate(`mock: ${goal}`, 200),
    primary,
    supporting,
    team_size: 1 + supporting.length,
    escalation_reason: primary === 'ceo' ? 'mock 路由：跨职能技术方案需要协调技术执行与交付视角' : null,
    confidence: 0.86,
    assumption: `mock 路由假设：使用 ${[primary, ...supporting].join(' + ')} 验证最小端到端链路`,
    policy_hash: manifest.sources.policy_hash,
  }
}

function firstAllowedSkill(role: RuntimeManifest['roles'][number]): string | undefined {
  return (
    role.skills.required[0] ??
    role.skills.optional[0] ??
    role.skills.harness_specific[0] ??
    role.skills.recommended_external[0]
  )
}

export function buildMockScripts(manifest: RuntimeManifest, decision: RoutingDecision): Record<string, MockScript> {
  const skillSha = new Map(manifest.skills.map((skill) => [skill.id, skill.sha256]))
  const scripts: Record<string, MockScript> = {}
  for (const role of manifest.roles) {
    const skillId = firstAllowedSkill(role)
    const events: MockEventTemplate[] = []
    if (skillId !== undefined) {
      const sha = skillSha.get(skillId)
      events.push({ type: 'tool', name: 'skill', phase: 'start', input: { skill_id: skillId } })
      events.push({
        type: 'tool',
        name: 'skill',
        phase: 'end',
        output: { loaded: true, ...(sha !== undefined ? { sha256: sha } : {}) },
      })
    }
    events.push({
      type: 'text',
      text: `[mock] ${role.id} 已按允许的 skills 完成分析，输出「${role.outputs[0] ?? '任务结果'}」`,
    })
    if (role.id === decision.primary && decision.supporting.length > 0) {
      events.push({
        type: 'delegation',
        toRole: decision.supporting[0] as string,
        summary: '按任务包向协作角色分派子任务',
      })
    }
    const artifactName = role.outputs[0] ?? `${role.id}-deliverable`
    events.push({
      type: 'artifact',
      name: artifactName,
      path: `out/${safeSegment(role.id)}-deliverable.md`,
      sha256: sha256Hex(`${role.id}\u0000${skillId ?? ''}`),
      description: `mock 产物：${artifactName}`,
    })
    scripts[role.id] = { events, text: `[mock] ${role.id} done` }
  }
  return scripts
}

// ---------------------------------------------------------------------------
// Error formatting
// ---------------------------------------------------------------------------

function emitError(error: unknown, json: boolean, io: RunIo, home: string, runRoot: string | undefined): number {
  const info = errorInfo(error)
  let receiptPath: string | undefined
  if (info.runId !== undefined && runRoot !== undefined) {
    const candidate = resolve(runRoot, info.runId, 'receipt.json')
    if (existsSync(candidate)) receiptPath = redactPersonalPath(candidate, home)
  }
  if (json) {
    io.writeStdout(
      `${JSON.stringify(
        buildRunErrorJson(info.code, info.message, {
          ...(info.runId !== undefined ? { runId: info.runId } : {}),
          ...(info.receipt !== undefined ? { receipt: info.receipt } : {}),
          ...(receiptPath !== undefined ? { receiptPath } : {}),
        }),
        null,
        2,
      )}\n`,
    )
  } else {
    io.writeStderr(`运行失败：${info.message} [${info.code}]\n`)
    if (info.runId !== undefined) io.writeStderr(`runId：${info.runId}\n`)
    if (receiptPath !== undefined) io.writeStderr(`receipt：${receiptPath}\n`)
  }
  return 1
}

// ---------------------------------------------------------------------------
// Dependency construction
// ---------------------------------------------------------------------------

export function buildLiveChatClient(modelConfig: AstModelConfig, env: Readonly<Record<string, string | undefined>>): ChatClient {
  return createChatClient({
    baseURL: modelConfig.baseURL,
    apiKeyEnv: modelConfig.apiKeyEnv,
    defaultModel: modelConfig.defaultModel,
    ...(modelConfig.roleModels !== undefined ? { roleModels: { ...modelConfig.roleModels } } : {}),
    ...(modelConfig.timeoutMs !== undefined ? { timeoutMs: modelConfig.timeoutMs } : {}),
    env,
  })
}

// ---------------------------------------------------------------------------
// Command entry
// ---------------------------------------------------------------------------

export async function runRun(argv: string[], deps: RunDeps = {}, io: RunIo = defaultIo): Promise<number> {
  let flags: RunFlags
  try {
    flags = parseRunArgs(argv)
  } catch (error) {
    const info = errorInfo(error)
    if (argv.includes('--json')) {
      io.writeStdout(`${JSON.stringify(buildRunErrorJson(info.code, info.message), null, 2)}\n`)
    } else {
      io.writeStderr(`${info.message} [${info.code}]\n运行 ast run --help 查看用法\n`)
    }
    return 1
  }

  if (flags.help) {
    io.writeStdout(`${RUN_HELP}\n`)
    return 0
  }

  const cwd = deps.cwd ?? process.cwd()
  const home = deps.home ?? homedir()
  const env = deps.env ?? process.env
  let runRoot: string | undefined

  try {
    if (flags.goal.length === 0) {
      throw new AstError(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, '缺少任务目标；用法：ast run "<goal>"')
    }

    const context = loadWorkspaceContext({
      cwd,
      home,
      ...(flags.workspace !== undefined ? { workspace: flags.workspace } : {}),
      ...(flags.manifest !== undefined ? { manifest: flags.manifest } : {}),
      ...(flags.kit !== undefined ? { kit: flags.kit } : {}),
    })
    const { manifest, projectConfig, effectiveWorkspace, kitId } = context
    runRoot = resolveRunRoot(context, flags.runsDir)
    const mode: RunMode = flags.mock ? 'mock' : 'live'

    let executor: MockExecutor | DshExecutor
    let router: ConductorRouter | undefined
    let llm: ChatClient | undefined
    let modelConfig: AstModelConfig | undefined

    if (flags.mock) {
      const mockDecision = buildMockDecision(manifest, flags.goal)
      router = { route: () => Promise.resolve(mockDecision) }
      executor = new MockExecutor({
        id: 'mock',
        scripts: buildMockScripts(manifest, mockDecision),
        defaultScript: { text: '[mock] done' },
      })
    } else {
      const loadedConfig = loadAstModelConfig({ cwd: context.workspace, home, env, requireCredentials: true })
      modelConfig = loadedConfig.config
      llm = buildLiveChatClient(modelConfig, env)
      executor = new DshExecutor({
        manifest,
        profile: projectConfig?.execution.profile ?? DEFAULT_PROFILE_NAME,
        modelConfig,
        env,
        // dshHome is omitted on purpose: each role session creates its own
        // temporary isolated DSH_HOME, so the user's ~/.dsh is never touched.
      })
    }

    const conductor = createConductor({
      manifest,
      executor,
      runRoot,
      workspace: effectiveWorkspace,
      ...(flags.mock ? { router } : { llm }),
      ...(modelConfig !== undefined ? { model: modelConfig.defaultModel } : {}),
    })

    const handle = conductor.submit({
      goal: flags.goal,
      workspace: effectiveWorkspace,
      ...(kitId !== undefined ? { kitId } : {}),
      ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
    })

    const events: ConductorEvent[] = []
    for await (const event of handle.events) events.push(event)
    const result: RunResult = await handle.result

    const root = resolve(runRoot)
    const receiptPath = resolve(root, result.runId, 'receipt.json')
    const eventsPath = resolve(root, result.runId, 'events.jsonl')
    const reportInput = {
      mode,
      workspace: effectiveWorkspace,
      home,
      goal: flags.goal,
      kitId: kitId ?? null,
      runId: result.runId,
      result,
      events,
      receiptPath,
      eventsPath,
    }
    if (flags.json) {
      io.writeStdout(`${JSON.stringify(buildRunJsonReport(reportInput), null, 2)}\n`)
    } else {
      io.writeStdout(`${renderRunReport(reportInput)}\n`)
    }
    return 0
  } catch (error) {
    return emitError(error, flags.json, io, home, runRoot)
  }
}
