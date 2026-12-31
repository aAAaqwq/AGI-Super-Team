import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { render } from 'ink'
import {
  createChatClient,
  createConductor,
  parseRoleBudgets,
  type RoleBudgets,
  type ModelUsage,
  DEFAULT_IDLE_SESSION_TTL_MS,
  type Conductor,
} from '@ast/conductor'
import { RunStore } from '@ast/conductor/run/store'
import { DshExecutor } from '@ast/executors/dsh'
import { MockExecutor } from '@ast/executors/mock'
import { AST_ERROR_CODES, AstError, type RuntimeManifest } from '@ast/contracts'
import { loadAstModelConfig } from '@ast/runtime-dsh/provider-config'
import { loadMcpServers } from '@ast/runtime-dsh/mcp-config'
import { ApprovalBroker, ApprovalScriptedExecutor, type ScriptedApprovalTrigger } from '../approval/bridge.js'
import { CLI_ERROR_CODES } from '../codes.js'
import {
  CliError,
  errorInfo,
  formatErrorLine,
  messageOf,
  parseNonNegativeIntOption,
  parsePositiveIntOption,
} from '../errors.js'
import { DEFAULT_PROFILE_NAME } from '../paths.js'
import { openWorkspaceMemory } from '../memory-store.js'
import { DEFAULT_DELEGATE_TOOL_TIMEOUT_MS, resolveDelegateTimeouts } from '../delegate-timeouts.js'
import { buildMockDecision, buildMockScripts } from './run.js'
import { loadWorkspaceContext, resolveRunRoot } from '../workspace.js'
import { SessionStore, resolveSessionsRoot, type ChatMode, type ChatSession } from '../sessions/store.js'
import { App } from '../ui/App.js'
import { formatShortcutLines } from '../ui/keymap.js'
import { cliVersion } from './version.js'
import { createMockChatSessionFactory } from './chat-mock.js'

const SHORTCUT_HELP_LINES = formatShortcutLines(100)
  .map((line) => (line.length > 0 ? `  ${line}` : line))
  .join('\n')

export const CHAT_HELP = `Usage: ast chat [options]

Interactive Claude Code-style chat wired to the Conductor API: the CEO (or the
role chosen with --agent) runs a persistent dsh session per chat, streams
output, shows delegation lines, persists the session locally, and prompts for
human approval when an irreversible action asks for it.

Options:
  --workspace <dir>           Project workspace (default: current directory)
  --agent <id>                Starting chat role (default: ceo)
  --kit <id>                  Starter kit id override (default: project config kit)
  --mock                      Offline mode: scripted reply (no network, no dsh)
  --resume [session-id]       Resume a local session; without an id, open the session picker
  --mock-approval <action>    Mock only: request approval for <action> before the primary role runs
                              (comma-separated for multiple actions, e.g. deploy,payment)
  --approval-timeout-ms <ms>  Human approval timeout; timeout cancels as denied (default 300000)
  --delegate-timeout-ms <ms>  Delegated agent (child run) timeout; 0 = no timeout
                              (default: no timeout; env AST_DELEGATE_TIMEOUT_MS / config delegate.timeoutMs)
  --delegate-tool-timeout-ms <ms>
                              MCP ast_delegate call ceiling (default ${DEFAULT_DELEGATE_TOOL_TIMEOUT_MS};
                              env AST_DELEGATE_TOOL_TIMEOUT_MS / config delegate.toolTimeoutMs)
  --timeout-ms <ms>           Per-turn timeout
  --manifest <path>           runtime-manifest path (default: generated/runtime-manifest.json)
  --runs-dir <dir>            Run store root (default: <effective workspace>/.ast/runs)
  --sessions-dir <dir>        Session store root (default: <effective workspace>/.ast/chat-sessions)
  -h, --help                  Show this help

Slash commands inside chat:
  /route /team /monitor /context /cost /skills /memory /receipt
  /clear /new /resume /history /export /cwd [path] /rewind [N] /help /quit
  /model [name] /effort [level] /permission [mode] /config /doctor /mcp
  /agent [id|序号] /ceo /ask <id|序号> <消息> /copy [N] /shortcuts

While a role is working you can keep typing: Enter injects the message into the
running turn when the runtime supports steering; a message that names another role
(e.g. 需要cpo… / @cpo) queues a targeted follow-up turn (or run /model, /effort,
/context, /cost, /monitor immediately).

Keyboard shortcuts (also press ? inside chat, or run /shortcuts):
${SHORTCUT_HELP_LINES}

Live mode (without --mock) requires model config in ~/.ast/config.json,
<workspace>/.ast/config.json or AST_CONFIG (models.baseURL / apiKeyEnv /
defaultModel), the apiKeyEnv environment variable, and a dsh profile. Live
mode never runs unless you omit --mock explicitly. Session files live under
<workspace>/.ast/dsh-home/<chat-id>/ and survive Ctrl-C for --resume.
Ctrl-C cancels the active turn (closing dsh subprocesses) and returns to the
prompt (queued messages still drain); when idle, press Ctrl-C twice to exit (or
press Ctrl-D). Esc cancels the active turn too, and clears a non-empty draft
after a second press.

Examples:
  ast chat --workspace examples/project-overlay --mock
  ast chat --workspace examples/project-overlay --mock --agent cto
  ast chat --workspace examples/project-overlay --mock --mock-approval deploy
  ast chat --workspace examples/project-overlay --mock --resume chat-<id>
  ast chat --workspace examples/project-overlay --mock --resume`

export interface ChatIo {
  writeStdout(text: string): void
  writeStderr(text: string): void
}

const defaultIo: ChatIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
}

export interface ChatDeps {
  readonly cwd?: string
  readonly home?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

interface ChatFlags {
  readonly workspace: string | undefined
  readonly agent: string | undefined
  readonly kit: string | undefined
  readonly mock: boolean
  readonly resume: string | undefined
  readonly resumePicker: boolean
  readonly timeoutMs: number | undefined
  readonly approvalTimeoutMs: number | undefined
  readonly delegateTimeoutMs: number | undefined
  readonly delegateToolTimeoutMs: number | undefined
  readonly manifest: string | undefined
  readonly runsDir: string | undefined
  readonly sessionsDir: string | undefined
  readonly mockApproval: readonly string[]
  readonly help: boolean
}

export function parseChatArgs(argv: string[]): ChatFlags {
  const args = [...argv]
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--resume' && (index + 1 >= args.length || args[index + 1]?.startsWith('-') === true)) {
      args[index] = '--resume-picker'
    }
  }
  const parsed = parseArgs({
    args,
    options: {
      workspace: { type: 'string' },
      agent: { type: 'string' },
      kit: { type: 'string' },
      mock: { type: 'boolean' },
      resume: { type: 'string' },
      'resume-picker': { type: 'boolean' },
      'timeout-ms': { type: 'string' },
      'approval-timeout-ms': { type: 'string' },
      'delegate-timeout-ms': { type: 'string' },
      'delegate-tool-timeout-ms': { type: 'string' },
      manifest: { type: 'string' },
      'runs-dir': { type: 'string' },
      'sessions-dir': { type: 'string' },
      'mock-approval': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  })
  const rawApproval = parsed.values['mock-approval']
  const mockApproval =
    rawApproval === undefined
      ? []
      : rawApproval
          .split(',')
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
  return {
    workspace: parsed.values.workspace,
    agent: parsed.values.agent,
    kit: parsed.values.kit,
    mock: parsed.values.mock === true,
    resume: parsed.values.resume,
    resumePicker: parsed.values['resume-picker'] === true,
    timeoutMs: parsePositiveIntOption('timeout-ms', parsed.values['timeout-ms']),
    approvalTimeoutMs: parsePositiveIntOption('approval-timeout-ms', parsed.values['approval-timeout-ms']),
    delegateTimeoutMs: parseNonNegativeIntOption('delegate-timeout-ms', parsed.values['delegate-timeout-ms']),
    delegateToolTimeoutMs: parsePositiveIntOption(
      'delegate-tool-timeout-ms',
      parsed.values['delegate-tool-timeout-ms'],
    ),
    manifest: parsed.values.manifest,
    runsDir: parsed.values['runs-dir'],
    sessionsDir: parsed.values['sessions-dir'],
    mockApproval,
    help: parsed.values.help === true,
  }
}

export interface ChatRuntime {
  readonly budgets: RoleBudgets
  readonly session: ChatSession
  readonly conductor: Conductor
  readonly broker: ApprovalBroker
  readonly sessionStore: SessionStore
  readonly manifest: RuntimeManifest
  readonly effectiveWorkspace: string
  readonly configWorkspace: string
  readonly kitId: string | undefined
  readonly timeoutMs: number | undefined
  readonly mode: ChatMode
  readonly model: string
  readonly activeAgent: string
  /** Releases the workspace L3 memory SQLite handle opened for this chat. */
  readonly closeMemory: () => void
}

function resolveRoleId(manifest: RuntimeManifest, raw: string, source: string): string {
  const roleId = raw.trim()
  if (roleId.length === 0) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `${source} 不能为空`, { source })
  }
  if (!manifest.roles.some((role) => role.id === roleId)) {
    throw new AstError(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `manifest 中没有角色 ${JSON.stringify(roleId)}`, {
      role: roleId,
      source,
    })
  }
  return roleId
}

export function buildChatRuntime(
  flags: ChatFlags,
  deps: ChatDeps,
): ChatRuntime {
  if (flags.mockApproval.length > 0 && !flags.mock) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '--mock-approval 只能与 --mock 一起使用')
  }
  const cwd = deps.cwd ?? process.cwd()
  const home = deps.home ?? homedir()
  const env = deps.env ?? process.env
  const budgets = parseRoleBudgets(env)
  const context = loadWorkspaceContext({
    cwd,
    home,
    ...(flags.workspace !== undefined ? { workspace: flags.workspace } : {}),
    ...(flags.manifest !== undefined ? { manifest: flags.manifest } : {}),
    ...(flags.kit !== undefined ? { kit: flags.kit } : {}),
  })
  const mode: ChatMode = flags.mock ? 'mock' : 'live'
  const runRoot = resolveRunRoot(context, flags.runsDir)
  const sessionsRoot = resolveSessionsRoot(context.effectiveWorkspace, flags.sessionsDir, cwd)
  const sessionStore = new SessionStore(sessionsRoot)
  const runStore = new RunStore(runRoot)

  let resumedSession: ChatSession | undefined
  if (flags.resume !== undefined) {
    resumedSession = sessionStore.load(flags.resume).session
  }
  const coordinator = context.manifest.hierarchy.coordinator
  const requestedAgent =
    flags.agent !== undefined ? resolveRoleId(context.manifest, flags.agent, '--agent') : undefined
  const resumedAgent =
    requestedAgent === undefined && resumedSession?.activeAgent !== undefined
      ? resolveRoleId(context.manifest, resumedSession.activeAgent, 'session.activeAgent')
      : undefined
  const activeAgent = requestedAgent ?? resumedAgent ?? coordinator

  const broker = new ApprovalBroker({
    manifest: context.manifest,
    ...(flags.approvalTimeoutMs !== undefined ? { timeoutMs: flags.approvalTimeoutMs } : {}),
    runStore,
  })
  const delegateTimeouts = resolveDelegateTimeouts({
    cwd: context.workspace,
    home,
    env,
    ...(flags.delegateTimeoutMs !== undefined ? { flagChildRunTimeoutMs: flags.delegateTimeoutMs } : {}),
    ...(flags.delegateToolTimeoutMs !== undefined ? { flagToolCallTimeoutMs: flags.delegateToolTimeoutMs } : {}),
  })
  const chatDefaults = {
    approvals: broker.gate,
    idleTtlMs: DEFAULT_IDLE_SESSION_TTL_MS,
    toolCallTimeoutMs: delegateTimeouts.toolCallTimeoutMs,
    ...(delegateTimeouts.childRunTimeoutMs !== undefined
      ? { childRunTimeoutMs: delegateTimeouts.childRunTimeoutMs }
      : {}),
  } as const

  let conductor: Conductor
  let model = 'mock'
  let closeMemory = (): void => {}
  if (flags.mock) {
    const templateDecision = buildMockDecision(context.manifest, 'chat')
    const inner = new MockExecutor({
      id: 'mock',
      scripts: buildMockScripts(context.manifest, templateDecision),
      defaultScript: { text: '[mock] done' },
    })
    const executor =
      flags.mockApproval.length > 0
        ? new ApprovalScriptedExecutor(inner, {
            broker,
            triggers: flags.mockApproval.map(
              (action): ScriptedApprovalTrigger => ({
                role: templateDecision.primary,
                action,
                toolName: action,
                reason: `mock 审批：${action}`,
                irreversible: true,
              }),
            ),
          })
        : inner
    conductor = createConductor({
      manifest: context.manifest,
      executor,
      runStore,
      workspace: context.effectiveWorkspace,
      chat: {
        dsh: {
          sessionFactory: createMockChatSessionFactory({
            approvalActions: flags.mockApproval,
            coordinatorId: coordinator,
          }),
          approvalHandler: broker.approvalHandler,
        },
        ...chatDefaults,
      },
    })
  } else {
    const loadedConfig = loadAstModelConfig({
      cwd: context.workspace,
      home,
      env,
      requireCredentials: true,
    })
    const modelConfig = loadedConfig.config
    const skillLearning = {
      home, env, client: createChatClient({ ...modelConfig, env, retry: { maxRetries: 0 } }),
      onUsage: (chatId: string, usage: ModelUsage | null, modelId: string) =>
        sessionStore.recordReview(chatId, usage, modelId, env),
    }
    model = modelConfig.defaultModel
    const mcpServers = loadMcpServers({ workspace: context.effectiveWorkspace, home, env }).servers
    const profile = context.projectConfig?.execution.profile ?? DEFAULT_PROFILE_NAME
    const executor = new DshExecutor({
      manifest: context.manifest,
      profile,
      modelConfig,
      env,
      approvalHandler: broker.approvalHandler,
    })
    const memoryHandle = openWorkspaceMemory(context)
    closeMemory = () => memoryHandle.close()
    conductor = createConductor({
      manifest: context.manifest,
      executor,
      runStore,
      memory: memoryHandle.service,
      workspace: context.effectiveWorkspace,
      model: modelConfig.defaultModel,
      chat: {
        skillLearning,
        dsh: {
          modelConfig,
          env: { ...env, AST_USER_ROOT: home },
          profile,
          approvalHandler: broker.approvalHandler,
          ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
        },
        ...chatDefaults,
      },
    })
  }

  let session: ChatSession
  if (resumedSession === undefined) {
    session = sessionStore.create({ mode, activeAgent })
    if (!flags.resumePicker) sessionStore.save(session)
  } else {
    const normalized: ChatSession = {
      ...resumedSession,
      activeAgent,
      agentSessions: resumedSession.agentSessions ?? {},
    }
    // Persist legacy backfill or an explicit --agent override; same-chat resumes stay untouched.
    session =
      resumedSession.activeAgent !== activeAgent || resumedSession.agentSessions === undefined
        ? sessionStore.save(normalized)
        : normalized
  }

  return {
    budgets,
    session,
    conductor,
    broker,
    sessionStore,
    manifest: context.manifest,
    effectiveWorkspace: context.effectiveWorkspace,
    configWorkspace: context.workspace,
    kitId: context.kitId,
    timeoutMs: flags.timeoutMs,
    mode,
    model,
    activeAgent,
    closeMemory,
  }
}

function chatArgErrorText(error: unknown): string {
  const message = messageOf(error)
  const unknownOption = /Unknown option '([^']+)'/.exec(message)
  if (unknownOption !== null) {
    return `未知选项：${unknownOption[1] ?? ''} [${AST_ERROR_CODES.AST_SCHEMA_INVALID}]`
  }
  const missingArgument = /Option '([^']+)' argument missing/.exec(message)
  if (missingArgument !== null) {
    return `选项 ${missingArgument[1] ?? ''} 缺少取值 [${AST_ERROR_CODES.AST_SCHEMA_INVALID}]`
  }
  if (/Unexpected argument/.test(message)) {
    return `不支持的参数 [${AST_ERROR_CODES.AST_SCHEMA_INVALID}]`
  }
  return formatErrorLine(error)
}

export async function runChat(argv: string[], deps: ChatDeps = {}, io: ChatIo = defaultIo): Promise<number> {
  let flags: ChatFlags
  try {
    flags = parseChatArgs(argv)
  } catch (error) {
    io.writeStderr(`${chatArgErrorText(error)}\n运行 ast chat --help 查看用法\n`)
    return 1
  }
  if (flags.help) {
    io.writeStdout(`${CHAT_HELP}\n`)
    return 0
  }

  let runtime: ChatRuntime
  try {
    runtime = buildChatRuntime(flags, deps)
  } catch (error) {
    const line = formatErrorLine(error)
    io.writeStderr(`${line}\n`)
    if (errorInfo(error).code === CLI_ERROR_CODES.AST_SESSION_NOT_FOUND) {
      io.writeStderr('去掉 --resume 重新启动，或进入会话后用 /new 新建会话。\n')
    } else if (!flags.mock) {
      io.writeStderr('live 模式需要模型配置；离线演练可加 --mock（不访问网络）。\n')
    }
    return 1
  }

  const shutdown = new AbortController()
  const onSignal = (): void => {
    shutdown.abort(new Error('SIGINT'))
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  const app = render(
    <App
      session={runtime.session}
      budgets={runtime.budgets}
      resumed={flags.resume !== undefined}
      resumePicker={flags.resumePicker}
      mode={runtime.mode}
      model={runtime.model}
      version={cliVersion()}
      home={deps.home ?? homedir()}
      workspace={runtime.effectiveWorkspace}
      configWorkspace={runtime.configWorkspace}
      activeAgent={runtime.activeAgent}
      {...(runtime.kitId !== undefined ? { kitId: runtime.kitId } : {})}
      {...(runtime.timeoutMs !== undefined ? { timeoutMs: runtime.timeoutMs } : {})}
      conductor={runtime.conductor}
      broker={runtime.broker}
      sessionStore={runtime.sessionStore}
      manifest={runtime.manifest}
      shutdownSignal={shutdown.signal}
    />,
    { exitOnCtrlC: false },
  )

  try {
    await app.waitUntilExit()
  } finally {
    shutdown.abort()
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    runtime.closeMemory()
  }
  return 0
}
