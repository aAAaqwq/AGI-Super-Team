import { randomUUID } from 'node:crypto'
import { existsSync, rmSync, rmdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  AST_ERROR_CODES,
  AstError,
  sha256Hex,
  type RoutingDecision,
  type RuntimeManifest,
} from '@ast/contracts'
import {
  createConductor,
  type ChatTurnEvent,
  type ChatTurnResult,
  type Conductor,
} from '@ast/conductor'
import { DshExecutor } from '@ast/executors/dsh'
import { MockExecutor, type MockEventTemplate, type MockScript } from '@ast/executors/mock'
import type { DshSessionLike, DshSessionOptions } from '@ast/runtime-dsh/session'
import { loadAstModelConfig } from '@ast/runtime-dsh/provider-config'
import { redactPersonalPath } from '../config.js'
import { errorInfo } from '../errors.js'
import { DEFAULT_PROFILE_NAME } from '../paths.js'
import { loadWorkspaceContext, resolveRunRoot } from '../workspace.js'
import { createMockChatSessionFactory } from './chat-mock.js'
import {
  buildRunErrorJson,
  buildRunJsonReport,
  renderRunReport,
  type RunMode,
} from '../render/plain.js'

export const RUN_HELP = `Usage: ast run "<goal>" [options]

One-shot run executed as a single CEO chatTurn session: the coordinator answers
directly or delegates via ast_delegate (child runs), then prints the session
turn, delegations, process events and receipt summary.

Options:
  --workspace <dir>   Project workspace (default: current directory)
  --kit <id>          Starter kit id override (default: project config kit)
  --mock              Offline mode: scripted CEO session + MockExecutor (no network, no dsh)
  --json              Machine-readable JSON output (no ANSI)
  --timeout-ms <ms>   Per-turn timeout passed to the CEO session
  --manifest <path>   runtime-manifest path (default: generated/runtime-manifest.json)
  --runs-dir <dir>    Run store root (default: <workspace>/.ast/runs)
  -h, --help          Show this help

Live mode (without --mock) requires model config in ~/.ast/config.json,
<workspace>/.ast/config.json or AST_CONFIG (models.baseURL / apiKeyEnv /
defaultModel), the apiKeyEnv environment variable, and a dsh profile.

The one-shot chat home lives under <workspace>/.ast/dsh-home/run-<uuid>/ and is
removed when the run finishes; ast run never writes to .ast/chat-sessions.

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
  /** Test seam: replace the mock / real dsh session driver with a scripted one. */
  readonly sessionFactory?: (options: DshSessionOptions) => DshSessionLike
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

/**
 * One-shot chat home: SessionPool stores it at `<workspace>/.ast/dsh-home/<chatId>`.
 * Only this run's unique chat dir is removed, then the parent if now empty, so
 * other chats' persistent dsh homes are never touched.
 */
function removeRunDshHome(workspace: string, chatId: string): void {
  const dshHomeRoot = join(resolve(workspace), '.ast', 'dsh-home')
  try {
    rmSync(join(dshHomeRoot, chatId), { recursive: true, force: true })
  } catch {
    // Best-effort cleanup; the directory belongs to this one-shot run only.
  }
  try {
    rmdirSync(dshHomeRoot)
  } catch {
    // Absent or still holds other chats' homes.
  }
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
  let conductor: Conductor | undefined
  let effectiveWorkspace: string | undefined
  let chatId: string | undefined

  const abort = new AbortController()
  const onSignal = (): void => {
    if (!abort.signal.aborted) abort.abort(new Error('运行被用户中断'))
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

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
    const { manifest, projectConfig, kitId } = context
    effectiveWorkspace = context.effectiveWorkspace
    runRoot = resolveRunRoot(context, flags.runsDir)
    const mode: RunMode = flags.mock ? 'mock' : 'live'
    const coordinator = manifest.hierarchy.coordinator
    chatId = `run-${randomUUID()}`

    if (flags.mock) {
      const mockDecision = buildMockDecision(manifest, flags.goal)
      const executor = new MockExecutor({
        id: 'mock',
        scripts: buildMockScripts(manifest, mockDecision),
        defaultScript: { text: '[mock] done' },
      })
      const sessionFactory = deps.sessionFactory ?? createMockChatSessionFactory({ coordinatorId: coordinator })
      conductor = createConductor({
        manifest,
        executor,
        runRoot,
        workspace: effectiveWorkspace,
        chat: {
          dsh: { sessionFactory },
          delegateServer: { port: 0 },
        },
      })
    } else {
      const loadedConfig = loadAstModelConfig({ cwd: context.workspace, home, env, requireCredentials: true })
      const modelConfig = loadedConfig.config
      const profile = projectConfig?.execution.profile ?? DEFAULT_PROFILE_NAME
      const executor = new DshExecutor({ manifest, profile, modelConfig, env })
      conductor = createConductor({
        manifest,
        executor,
        runRoot,
        workspace: effectiveWorkspace,
        model: modelConfig.defaultModel,
        chat: {
          dsh: {
            modelConfig,
            env,
            profile,
            ...(deps.sessionFactory !== undefined ? { sessionFactory: deps.sessionFactory } : {}),
          },
          delegateServer: { port: 0 },
        },
      })
    }

    const handle = conductor.chatTurn({
      chatId,
      agent: coordinator,
      message: flags.goal,
      workspace: effectiveWorkspace,
      signal: abort.signal,
      ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
    })

    const events: ChatTurnEvent[] = []
    for await (const event of handle.events) events.push(event)
    const turn: ChatTurnResult = await handle.result

    const root = resolve(runRoot)
    const receiptPath = resolve(root, turn.runId, 'receipt.json')
    const eventsPath = resolve(root, turn.runId, 'events.jsonl')
    const reportInput = {
      mode,
      workspace: effectiveWorkspace,
      home,
      goal: flags.goal,
      kitId: kitId ?? null,
      turn,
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
  } finally {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    if (conductor !== undefined) {
      try {
        await conductor.shutdown()
      } catch {
        // Shutdown is best-effort; the turn result/error already determined the exit code.
      }
    }
    if (effectiveWorkspace !== undefined && chatId !== undefined) {
      removeRunDshHome(effectiveWorkspace, chatId)
    }
  }
}
