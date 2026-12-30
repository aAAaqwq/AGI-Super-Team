import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { AST_ERROR_CODES, AstError, type RuntimeManifest } from '@ast/contracts'
import { DELEGATE_TOKEN_ENV, DEFAULT_DELEGATE_TOOL_CALL_TIMEOUT_MS } from '@ast/runtime-dsh/delegate-mcp'
import { PROFILE_NAME, initProfile } from '@ast/runtime-dsh/profile'
import type { AstModelConfig } from '@ast/runtime-dsh/provider-config'
import type { McpServerConfig } from '@ast/runtime-dsh/mcp-config'
import { listScopedSkillFiles } from '@ast/runtime-dsh/skill-provider'
import { flushEventLoop } from './async.js'
import { isolatedTaskModel, type DelegateModelGuard } from './delegate-routing.js'
import { parseRoleBudgets, roleBudgetStatus, ROLE_BUDGET_EXCEEDED, type RoleBudgets } from './role-budget.js'
import {
  DSH_SESSION_ERROR_CODES,
  DshSession,
  DshSessionError,
  type DshApprovalHandler,
  type DshPromptOptions,
  type DshPromptResult,
  type DshSessionEvent,
  type DshSessionLike,
  type DshSessionOptions,
  type DshSpawnImpl,
} from '@ast/runtime-dsh/session'

/**
 * Chat SessionPool: one persistent dsh process per (chatId, role).
 *
 * M1a gap note: `DshExecutor` is a one-prompt-per-session Scheduler adapter
 * (`promptStarted` is never reset), so multi-turn persistent sessions cannot be
 * driven through it without touching @ast/executors. SessionPool therefore uses
 * the same `@ast/runtime-dsh` `DshSession` client directly with the exact launch
 * options M1a added (persistent dshHome, sessionId, resume, delegateMcp,
 * agentsHome, approvalHandler). Every role still gets its own dsh process:
 * resume restores the recorded preset, while new sessions rely on the process
 * default preset from the role model patch.
 */

const SAFE_CHAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function assertSafeChatId(chatId: string): void {
  if (typeof chatId !== 'string' || !SAFE_CHAT_ID_RE.test(chatId)) {
    throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, `不安全的 chatId：${String(chatId)}`, {
      chatId,
    })
  }
}

export const DEFAULT_IDLE_SESSION_TTL_MS = 10 * 60 * 1000
/** Re-exported single source (runtime-dsh): 24h safety ceiling for one ast_delegate call. */
export const DEFAULT_DELEGATE_TOOL_TIMEOUT_MS = DEFAULT_DELEGATE_TOOL_CALL_TIMEOUT_MS

export interface ChatRoleUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly reasoningTokens: number
  readonly totalTokens: number
  readonly requests: number
  /** Prompt tokens of the most recent model request (input + cache). */
  readonly contextTokens: number
  readonly contextWindow?: number
  readonly provider?: string
  readonly model?: string
}

export interface ChatUsageSnapshot {
  readonly roles: Readonly<Record<string, ChatRoleUsage>>
  readonly totals: ChatRoleUsage
}

const EMPTY_ROLE_USAGE: ChatRoleUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  requests: 0,
  contextTokens: 0,
}

function requestTotal(usage: {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly totalTokens?: number
}): number {
  return (
    usage.totalTokens ??
    usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  )
}

export class ChatRuntimeError extends Error {
  readonly code: string
  readonly details: Readonly<Record<string, unknown>> | undefined

  constructor(code: string, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message)
    this.name = 'ChatRuntimeError'
    this.code = code
    this.details = details
  }
}

export interface ChatDshRuntimeOptions {
  readonly dshBin?: string
  readonly profile?: string
  readonly modelConfig?: AstModelConfig
  readonly runtimePackageDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly approvalHandler?: DshApprovalHandler
  readonly spawnImpl?: DshSpawnImpl
  readonly verifyDsh?: boolean
  readonly requestTimeoutMs?: number
  readonly initializeTimeoutMs?: number
  readonly promptTimeoutMs?: number
  readonly closeTimeoutMs?: number
  readonly killTimeoutMs?: number
  /** Test seam: replace real DshSession construction with a fake driver. */
  readonly sessionFactory?: (options: DshSessionOptions) => DshSessionLike
  /** User-configured MCP servers from ~/.ast/mcp.json + <workspace>/.ast/mcp.json. */
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>
  /** Force/skip profile init (defaults to on for real dsh sessions, off with sessionFactory). */
  readonly initProfile?: boolean
}

export interface DelegateMcpTarget {
  readonly url: string
  readonly token: string
}

export interface SessionPoolOptions {
  readonly manifest: RuntimeManifest
  readonly policyGuard?: DelegateModelGuard | undefined
  readonly dsh?: ChatDshRuntimeOptions | undefined
  readonly defaultWorkspace?: string | undefined
  /** 0 disables idle reclamation. Coordinator sessions are never idle-reclaimed. */
  readonly idleTtlMs?: number | undefined
  readonly coordinatorId?: string | undefined
  /** MCP ast_delegate call ceiling; defaults to DEFAULT_DELEGATE_TOOL_TIMEOUT_MS. */
  readonly toolCallTimeoutMs?: number | undefined
  /** Optional delegated agent (child run) timeout; omitted = no deadline. */
  readonly childRunTimeoutMs?: number | undefined
  readonly delegateTarget?: ((chatId: string) => DelegateMcpTarget | undefined) | undefined
  readonly now?: (() => number) | undefined
}

interface RoleBinding {
  sessionId: string
  /** A task-only route must never become the role's persisted session. */
  readonly isolatedModel?: string
  /** Session id came from persisted agentSessions; resume is required. */
  restored: boolean
  /** At least one prompt started on this binding, so a persisted session exists. */
  prompted: boolean
}

interface ChatState {
  readonly chatId: string
  /** Current working directory for this chat; switchable via /cwd. */
  workspace: string
  /** True after a mid-chat workspace switch so resumed drivers re-apply it. */
  workspaceChanged?: boolean
  readonly dshHome: string
  profileInitialized: boolean
  readonly bindings: Map<string, RoleBinding>
  readonly live: Map<string, PooledRoleSession>
  /** Isolated and normal sessions still serialize work against the same role budget. */
  readonly promptQueues: Map<string, Promise<void>>
}

interface ChatRuntimeConfig {
  readonly model?: string | undefined
  readonly reasoningEffort?: string | undefined
  readonly permissionMode?: string | undefined
}

export interface PooledSessionPromptOptions extends DshPromptOptions {
  /** Per-prompt session-event observer (attached while this prompt runs). */
  readonly onEvent?: (event: DshSessionEvent) => void
}

const DEAD_AFTER_PROMPT_ERROR_CODES: ReadonlySet<string> = new Set([
  DSH_SESSION_ERROR_CODES.AST_DSH_CANCELLED,
  DSH_SESSION_ERROR_CODES.AST_DSH_ABORTED,
  DSH_SESSION_ERROR_CODES.AST_DSH_TIMEOUT,
  DSH_SESSION_ERROR_CODES.AST_DSH_PROCESS_EXITED,
  DSH_SESSION_ERROR_CODES.AST_DSH_PROTOCOL_ERROR,
  DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED,
  DSH_SESSION_ERROR_CODES.AST_DSH_RPC_TIMEOUT,
])

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function abortMessage(reason: unknown, fallback: string): string {
  if (typeof reason === 'string' && reason.length > 0) return reason
  if (reason instanceof Error && reason.message.length > 0) return reason.message
  return fallback
}

function abortedError(reason: unknown, fallback = 'Session prompt aborted'): DshSessionError {
  return new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_ABORTED, abortMessage(reason, fallback))
}

/** dsh freezes both registries at spawn. Only visible skills should trigger a resume. */
function skillCatalogKey(projectRoot: string, role: string, userRoot: string): string {
  const entries: string[] = []
  for (const { id, file } of listScopedSkillFiles(projectRoot, role, userRoot)) {
    try {
      const stat = statSync(file, { bigint: true })
      entries.push(`${id}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`)
    } catch {
      entries.push(`${id}:missing`)
    }
  }
  return `${projectRoot}\u0000${entries.join('\u0000')}`
}

/**
 * One live persistent dsh process for a (chatId, role). Serializes prompts,
 * forwards session events to per-prompt listeners and schedules idle recycling.
 */
export class PooledRoleSession {
  private readonly pool: SessionPool
  private readonly state: ChatState
  private readonly binding: RoleBinding
  private readonly idleTtlMs: number
  private readonly recycleIdle: boolean
  private driver: DshSessionLike | undefined
  private alive = false
  private catalogKey: string | undefined
  private startPromise: Promise<void> | undefined
  private forwarder: Promise<void> | undefined
  private pendingPrompts = 0
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private readonly listeners = new Set<(event: DshSessionEvent) => void>()

  constructor(pool: SessionPool, state: ChatState, role: string, binding: RoleBinding, options: {
    readonly idleTtlMs: number
    readonly recycleIdle: boolean
  }) {
    this.pool = pool
    this.state = state
    this.roleId = role
    this.binding = binding
    this.idleTtlMs = options.idleTtlMs
    this.recycleIdle = options.recycleIdle
  }

  readonly roleId: string

  get sessionId(): string {
    return this.binding.sessionId
  }

  get isolated(): boolean {
    return this.binding.isolatedModel !== undefined
  }

  get liveKey(): string {
    return this.isolated ? `\u0000${this.sessionId}` : this.roleId
  }

  get chatId(): string {
    return this.state.chatId
  }

  get workspace(): string {
    return this.state.workspace
  }

  get dshHome(): string {
    return this.state.dshHome
  }

  isAlive(): boolean {
    return this.alive && this.driver !== undefined
  }

  isBusy(): boolean {
    return this.pendingPrompts > 0
  }

  /** True while the frozen local skill catalog matches the chat workspace. */
  isCatalogCurrent(): boolean {
    return this.catalogKey !== undefined && this.catalogKey === skillCatalogKey(this.state.workspace, this.roleId, this.pool.userRoot)
  }

  /** Start (or resume) the process eagerly so profile/resume failures are loud before prompting. */
  async ensureStarted(): Promise<void> {
    if (this.alive && this.driver !== undefined) return
    if (this.startPromise !== undefined) return this.startPromise
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = undefined
    })
    return this.startPromise
  }

  private async doStart(): Promise<void> {
    const resume = this.binding.restored || this.binding.prompted
    const catalogKey = skillCatalogKey(this.state.workspace, this.roleId, this.pool.userRoot)
    let driver: DshSessionLike
    try {
      driver = this.pool.createDriver(this.state, this.roleId, this.sessionId, resume, this.binding.isolatedModel)
    } catch (error) {
      this.markDead()
      throw error
    }
    this.driver = driver
    this.forwarder = this.forwardDriver(driver)
    try {
      await driver.start()
    } catch (error) {
      if (this.driver === driver) {
        this.alive = false
        this.driver = undefined
      }
      await driver.close().catch(() => {})
      throw error
    }
    if (this.driver !== driver) {
      // Cancelled/closed while starting.
      await driver.close().catch(() => {})
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session was closed while starting')
    }
    this.alive = true
    this.catalogKey = catalogKey
    if (resume && this.state.workspaceChanged === true && driver.setWorkingDirectory !== undefined) {
      try {
        await driver.setWorkingDirectory(this.state.workspace)
      } catch (error) {
        this.markDead()
        throw error
      }
    }
    this.touch()
  }

  private async forwardDriver(driver: DshSessionLike): Promise<void> {
    try {
      for await (const event of driver.events()) {
        this.pool.recordUsage(this.state.chatId, this.roleId, event)
        for (const listener of [...this.listeners]) {
          try {
            listener(event)
          } catch {
            // Listener failures must not break event forwarding.
          }
        }
      }
    } catch {
      // Event stream failure is surfaced through prompt/start errors.
    } finally {
      if (this.driver === driver) {
        this.alive = false
        this.driver = undefined
        this.clearIdleTimer()
        this.pool.notifyClosed(this.state, this)
      }
    }
  }

  /**
   * Queue a prompt on this persistent session callable multiple times per
   * process. Options.signal is forwarded to dsh; aborting it terminates the
   * process (dsh has no cancel RPC) and the next acquire resumes.
   */
  async prompt(
    input: string,
    options: PooledSessionPromptOptions = {},
  ): Promise<DshPromptResult> {
    this.pendingPrompts += 1
    this.clearIdleTimer()
    const queues = this.state.promptQueues
    const previous = queues.get(this.roleId)
    const gate = Promise.withResolvers<void>()
    queues.set(this.roleId, gate.promise)

    const { onEvent, ...dshOptions } = options
    try {
      await previous
      if (isSignalAborted(dshOptions.signal)) {
        throw abortedError(dshOptions.signal?.reason)
      }
      if (this.alive && !this.isCatalogCurrent()) {
        await this.recycleDriver()
        if (isSignalAborted(dshOptions.signal)) {
          throw abortedError(dshOptions.signal?.reason)
        }
      }
      await this.ensureStarted()
      if (isSignalAborted(dshOptions.signal)) {
        throw abortedError(dshOptions.signal?.reason)
      }
      const driver = this.driver
      if (!this.alive || driver === undefined) {
        throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, `Session ${this.sessionId} is not running`)
      }
      // An earlier queued prompt may have crossed the limit since acquire().
      this.pool.assertPromptBudget(this.state.chatId, this.roleId)
      this.binding.prompted = true
      const listener =
        onEvent === undefined
          ? undefined
          : (event: DshSessionEvent): void => {
              onEvent(event)
            }
      if (listener !== undefined) this.listeners.add(listener)
      try {
        return await driver.prompt(input, dshOptions)
      } finally {
        // Always drain reported usage before releasing the next prompt, even without a listener.
        await flushEventLoop()
        if (listener !== undefined) this.listeners.delete(listener)
      }
    } catch (error) {
      if (this.alive) {
        const code = error instanceof DshSessionError ? error.code : undefined
        if (code !== undefined && DEAD_AFTER_PROMPT_ERROR_CODES.has(code)) {
          this.markDead()
        }
      }
      throw error
    } finally {
      gate.resolve()
      if (queues.get(this.roleId) === gate.promise) queues.delete(this.roleId)
      this.pendingPrompts -= 1
      if (this.alive) this.touch()
    }
  }

  /** Queue follow-up input into the running turn on this live session. */
  async steer(input: string): Promise<{ readonly messageId?: string }> {
    const driver = this.driver
    if (!this.alive || driver === undefined) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, `Session ${this.sessionId} is not running`)
    }
    if (driver.steer === undefined) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_INVALID_STATE, 'Session driver does not support steering')
    }
    return await driver.steer(input)
  }

  /** Apply a dsh permission preset to the live driver; no-op when the driver does not support it. */
  async setPermissionMode(preset: string): Promise<void> {
    const driver = this.driver
    if (!this.alive || driver === undefined) return
    if (driver.setPermissionMode === undefined) return
    await driver.setPermissionMode(preset)
  }

  /** Apply a working-directory change to the live driver; no-op when unsupported. */
  async setWorkingDirectory(path: string): Promise<void> {
    const driver = this.driver
    if (!this.alive || driver === undefined) return
    if (driver.setWorkingDirectory === undefined) return
    await driver.setWorkingDirectory(path)
  }

  /** Terminate the dsh process (protocol has no cancel); persisted home is kept. */
  async cancel(reason?: string): Promise<void> {
    this.clearIdleTimer()
    this.alive = false
    const driver = this.driver
    this.driver = undefined
    this.pool.notifyClosed(this.state, this)
    if (driver === undefined) return
    try {
      await driver.cancel(reason)
    } catch {
      // Cancellation is best-effort; the process exit path converges cleanup.
    }
  }

  /** Graceful close (used for idle reclamation and chat shutdown). */
  async close(): Promise<void> {
    this.clearIdleTimer()
    this.alive = false
    const driver = this.driver
    this.driver = undefined
    this.pool.notifyClosed(this.state, this)
    if (driver === undefined) return
    try {
      await driver.close()
    } catch {
      // Best-effort cleanup.
    }
  }

  private markDead(): void {
    this.alive = false
    this.catalogKey = undefined
    this.clearIdleTimer()
    const driver = this.driver
    this.driver = undefined
    this.pool.notifyClosed(this.state, this)
    if (driver !== undefined) void driver.close().catch(() => {})
  }

  /**
   * Close the current driver between turns so the next start resumes the same
   * session with a refreshed skill catalog. The pool's live binding is kept.
   */
  private async recycleDriver(): Promise<void> {
    this.clearIdleTimer()
    this.alive = false
    this.catalogKey = undefined
    const driver = this.driver
    this.driver = undefined
    if (driver === undefined) return
    try {
      await driver.close()
    } catch {
      // Best-effort; ensureStarted spawns a fresh driver on resume.
    }
  }

  /** Refresh the idle deadline after a prompt/acquire. */
  touch(): void {
    this.clearIdleTimer()
    if (!this.recycleIdle || this.idleTtlMs <= 0 || !this.alive) return
    const timer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.pendingPrompts > 0 || !this.alive) return
      void this.close()
    }, this.idleTtlMs)
    timer.unref?.()
    this.idleTimer = timer
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }
}

export class SessionPool {
  readonly manifest: RuntimeManifest
  readonly userRoot: string
  private readonly dsh: ChatDshRuntimeOptions | undefined
  private readonly defaultWorkspace: string
  private readonly idleTtlMs: number
  private readonly coordinatorId: string
  private readonly toolCallTimeoutMs: number
  private readonly childRunTimeoutMs: number | undefined
  private readonly delegateTarget: ((chatId: string) => DelegateMcpTarget | undefined) | undefined
  private readonly now: () => number
  private readonly states = new Map<string, ChatState>()
  private readonly pendingRestores = new Map<string, Record<string, string>>()
  private readonly acquiring = new Map<string, Promise<PooledRoleSession>>()
  private readonly pendingWorkspaces = new Map<string, string>()
  private readonly chatConfigs = new Map<string, ChatRuntimeConfig>()
  private readonly chatUsage = new Map<string, Map<string, ChatRoleUsage>>()
  private readonly budgets: RoleBudgets
  private readonly simpleModel: string | undefined
  private readonly policyGuard: DelegateModelGuard | undefined
  private closed = false

  constructor(options: SessionPoolOptions) {
    this.manifest = options.manifest
    this.dsh = options.dsh
    this.policyGuard = options.policyGuard
    const env = { ...process.env, ...options.dsh?.env }
    this.budgets = parseRoleBudgets(env)
    this.simpleModel = env.AST_SIMPLE_MODEL?.trim()
    // dsh's isolated HOME cannot locate personal skills; pin the host home across /cwd.
    const userRoot = options.dsh?.env?.AST_USER_ROOT
    this.userRoot = userRoot && isAbsolute(userRoot) ? userRoot : homedir()
    this.defaultWorkspace = options.defaultWorkspace ?? process.cwd()
    const idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_SESSION_TTL_MS
    if (!Number.isFinite(idleTtlMs) || idleTtlMs < 0) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'idleTtlMs must be a non-negative finite number', {
        idleTtlMs,
      })
    }
    this.idleTtlMs = idleTtlMs
    this.coordinatorId = options.coordinatorId ?? this.manifest.hierarchy.coordinator
    this.toolCallTimeoutMs = options.toolCallTimeoutMs ?? DEFAULT_DELEGATE_TOOL_TIMEOUT_MS
    // undefined = no child-run deadline: delegated agents run until done or the user cancels.
    this.childRunTimeoutMs = options.childRunTimeoutMs
    const validTimeout = (value: number): boolean => Number.isInteger(value) && value > 0
    if (!validTimeout(this.toolCallTimeoutMs)) {
      throw new ChatRuntimeError(DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID, 'toolCallTimeoutMs 必须是正整数（毫秒）')
    }
    if (this.childRunTimeoutMs !== undefined) {
      if (!validTimeout(this.childRunTimeoutMs)) {
        throw new ChatRuntimeError(DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID, 'childRunTimeoutMs 必须是正整数（毫秒）')
      }
      if (this.toolCallTimeoutMs <= this.childRunTimeoutMs) {
        throw new ChatRuntimeError(
          DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
          `ast_delegate toolCallTimeoutMs (${this.toolCallTimeoutMs}ms) 必须大于子 run timeoutMs (${this.childRunTimeoutMs}ms)`,
        )
      }
    }
    this.delegateTarget = options.delegateTarget
    this.now = options.now ?? (() => Date.now())
  }

  get idleSessionTtlMs(): number {
    return this.idleTtlMs
  }

  get delegateMcpTimeouts(): { readonly toolCallTimeoutMs: number; readonly childRunTimeoutMs: number | undefined } {
    return { toolCallTimeoutMs: this.toolCallTimeoutMs, childRunTimeoutMs: this.childRunTimeoutMs }
  }

  get approvalEnabled(): boolean {
    return this.dsh?.approvalHandler !== undefined
  }

  /** Stored dsh permission preset for the chat (including presets set before acquire). */
  permissionMode(chatId: string): string | undefined {
    this.assertChatId(chatId)
    return this.chatConfigs.get(chatId)?.permissionMode
  }

  /** Current per-role dsh session ids for a chat (persist as ChatSession.agentSessions). */
  agentSessions(chatId: string): Record<string, string> {
    this.assertChatId(chatId)
    const out: Record<string, string> = { ...(this.pendingRestores.get(chatId) ?? {}) }
    const state = this.states.get(chatId)
    if (state !== undefined) {
      for (const [role, binding] of state.bindings) out[role] = binding.sessionId
    }
    return out
  }

  restoreAgentSessions(chatId: string, sessions: Readonly<Record<string, string>>): void {
    this.assertChatId(chatId)
    if (typeof sessions !== 'object' || sessions === null || Array.isArray(sessions)) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'agentSessions must be a role -> sessionId object')
    }
    const knownRoles = new Set(this.manifest.roles.map((role) => role.id))
    const clean: Record<string, string> = {}
    for (const [role, sessionId] of Object.entries(sessions)) {
      if (!knownRoles.has(role)) continue
      if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
        throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `agentSessions[${role}] must be a non-empty sessionId`, {
          role,
        })
      }
      clean[role] = sessionId.trim()
    }
    const merged = { ...(this.pendingRestores.get(chatId) ?? {}), ...clean }
    this.pendingRestores.set(chatId, merged)
    const state = this.states.get(chatId)
    if (state !== undefined) this.applyRestores(state, clean)
  }

  /**
   * Apply per-chat model/effort overrides. Changing either recycles live dsh
   * processes while keeping persisted session ids so the next acquire resumes
   * with the new route (dsh records the initialized route on session/resume).
   */
  async configureChat(
    chatId: string,
    config: { readonly model?: string | undefined; readonly reasoningEffort?: string | undefined },
  ): Promise<void> {
    this.assertChatId(chatId)
    const normalize = (value: string | undefined): string | undefined => {
      if (typeof value !== 'string') return undefined
      const trimmed = value.trim()
      return trimmed.length > 0 ? trimmed : undefined
    }
    const previous = this.chatConfigs.get(chatId)
    const next: ChatRuntimeConfig = {
      model: normalize(config.model),
      reasoningEffort: normalize(config.reasoningEffort),
      ...(previous?.permissionMode !== undefined ? { permissionMode: previous.permissionMode } : {}),
    }
    this.chatConfigs.set(chatId, next)
    if (previous?.model === next.model && previous?.reasoningEffort === next.reasoningEffort) return
    const state = this.states.get(chatId)
    if (state === undefined) return
    const live = [...state.live.values()]
    state.live.clear()
    await Promise.allSettled(live.map((session) => session.close()))
  }

  /**
   * Store the chat's dsh permission preset and apply it to live role sessions
   * via the native `/permission` command (no process recycling, so a running
   * turn keeps its work). Future sessions read the stored preset on spawn.
   */
  async setPermissionMode(chatId: string, preset: string): Promise<void> {
    this.assertChatId(chatId)
    const name = preset.trim()
    if (name.length === 0) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'permissionMode must not be empty')
    }
    const previous = this.chatConfigs.get(chatId)
    this.chatConfigs.set(chatId, { ...(previous ?? {}), permissionMode: name })
    if (previous?.permissionMode === name) return
    const state = this.states.get(chatId)
    if (state === undefined) return
    let failure: unknown
    for (const session of [...state.live.values()]) {
      try {
        await session.setPermissionMode(name)
      } catch (error) {
        if (failure === undefined) failure = error
      }
    }
    if (failure !== undefined) {
      throw failure instanceof Error ? failure : new Error(String(failure))
    }
  }

  /**
   * Switch the chat's working directory mid-conversation. Live role sessions
   * receive dsh `session/working-directory/set`; future/resumed sessions spawn
   * with the new cwd while the chat dsh-home stays anchored to the original
   * workspace so persisted agent sessions remain resumable.
   */
  async setWorkspace(chatId: string, workspace: string): Promise<string> {
    this.assertChatId(chatId)
    const raw = workspace.trim()
    if (raw.length === 0) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'workspace must not be empty')
    }
    const requested = resolve(raw)
    if (!existsSync(requested) || !statSync(requested).isDirectory()) {
      throw new ChatRuntimeError(
        DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
        `工作区不存在或不是目录：${requested}`,
        { workspace: requested },
      )
    }
    const state = this.states.get(chatId)
    if (state === undefined) {
      this.pendingWorkspaces.set(chatId, requested)
      return requested
    }
    if (state.workspace === requested) return requested
    state.workspace = requested
    state.workspaceChanged = true
    let failure: unknown
    for (const session of [...state.live.values()]) {
      try {
        await session.setWorkingDirectory(requested)
      } catch (error) {
        if (failure === undefined) failure = error
      }
    }
    if (failure !== undefined) throw failure instanceof Error ? failure : new Error(String(failure))
    return requested
  }

  /** Persisted foreground counters seed a cold pool; later snapshots already include these requests. */
  restoreUsage(chatId: string, snapshot: ChatUsageSnapshot): void {
    this.assertChatId(chatId)
    if (this.chatUsage.has(chatId)) return
    this.chatUsage.set(chatId, new Map(Object.entries(snapshot.roles).map(([role, usage]) => [role, { ...usage }])))
  }

  assertPromptBudget(chatId: string, role: string): void {
    const used = this.chatUsage.get(chatId)?.get(role)?.totalTokens ?? 0
    const status = roleBudgetStatus(role, used, this.budgets)
    if (!status?.blocked) return
    throw new ChatRuntimeError(
      ROLE_BUDGET_EXCEEDED,
      `${role} 已用完本会话的 Token 预算（${used}/${status.limit}），请调整预算或新建会话。`,
      status,
    )
  }

  recordUsage(chatId: string, role: string, event: DshSessionEvent): void {
    if (event.type === 'usage') {
      const map = this.chatUsage.get(chatId) ?? new Map<string, ChatRoleUsage>()
      this.chatUsage.set(chatId, map)
      const current = map.get(role) ?? EMPTY_ROLE_USAGE
      const usage = event.usage
      const cacheReadTokens = usage.cacheReadTokens ?? 0
      const cacheWriteTokens = usage.cacheWriteTokens ?? 0
      map.set(role, {
        ...current,
        inputTokens: current.inputTokens + usage.inputTokens,
        outputTokens: current.outputTokens + usage.outputTokens,
        cacheReadTokens: current.cacheReadTokens + cacheReadTokens,
        cacheWriteTokens: current.cacheWriteTokens + cacheWriteTokens,
        reasoningTokens: current.reasoningTokens + (usage.reasoningTokens ?? 0),
        totalTokens: current.totalTokens + requestTotal(usage),
        requests: current.requests + 1,
        contextTokens: usage.inputTokens + cacheReadTokens + cacheWriteTokens,
      })
      return
    }
    if (event.type === 'context') {
      const map = this.chatUsage.get(chatId) ?? new Map<string, ChatRoleUsage>()
      this.chatUsage.set(chatId, map)
      const current = map.get(role) ?? EMPTY_ROLE_USAGE
      map.set(role, {
        ...current,
        contextWindow: event.contextWindow,
        ...(event.provider !== undefined ? { provider: event.provider } : {}),
        ...(event.model !== undefined ? { model: event.model } : {}),
      })
    }
  }

  /** Current per-role and total token usage for a chat (in-memory for this process). */
  usage(chatId: string): ChatUsageSnapshot {
    this.assertChatId(chatId)
    const map = this.chatUsage.get(chatId)
    const roles: Record<string, ChatRoleUsage> = {}
    const totals = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      requests: 0,
      contextTokens: 0,
    }
    if (map !== undefined) {
      for (const [role, usage] of [...map.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        roles[role] = usage
        totals.inputTokens += usage.inputTokens
        totals.outputTokens += usage.outputTokens
        totals.cacheReadTokens += usage.cacheReadTokens
        totals.cacheWriteTokens += usage.cacheWriteTokens
        totals.reasoningTokens += usage.reasoningTokens
        totals.totalTokens += usage.totalTokens
        totals.requests += usage.requests
        totals.contextTokens += usage.contextTokens
      }
    }
    return { roles, totals }
  }

  /** Drop a chat's in-memory bindings and live processes so the next turn starts fresh (rewind). */
  async resetChat(chatId: string): Promise<void> {
    this.assertChatId(chatId)
    const state = this.states.get(chatId)
    this.states.delete(chatId)
    this.pendingRestores.delete(chatId)
    this.pendingWorkspaces.delete(chatId)
    this.chatUsage.delete(chatId)
    if (state === undefined) return
    const live = [...state.live.values()]
    state.live.clear()
    await Promise.allSettled(live.map((session) => session.close()))
  }

  private applyRestores(state: ChatState, sessions: Readonly<Record<string, string>>): void {
    for (const [role, sessionId] of Object.entries(sessions)) {
      const live = state.live.get(role)
      const binding = state.bindings.get(role)
      if (live !== undefined && live.isAlive()) continue
      if (binding !== undefined && binding.sessionId === sessionId && (binding.restored || binding.prompted)) continue
      state.bindings.set(role, { sessionId, restored: true, prompted: false })
    }
  }

  getSessionId(chatId: string, role: string): string | undefined {
    return this.states.get(chatId)?.bindings.get(role)?.sessionId
  }

  /**
   * Acquire the persistent session for (chatId, role): reuse live process,
   * otherwise spawn (new binding) or resume (persisted/restored/previously used).
   * Resume failure propagates loud (AST_DSH_RESUME_FAILED with /new guidance).
   */
  async acquire(
    chatId: string,
    role: string,
    options: {
      readonly workspace?: string | undefined
      readonly signal?: AbortSignal | undefined
      readonly simpleTask?: { readonly schedulerModel: string | undefined }
    } = {},
  ): Promise<PooledRoleSession> {
    if (this.closed) {
      throw new ChatRuntimeError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'SessionPool 已关闭')
    }
    if (!this.manifest.roles.some((candidate) => candidate.id === role)) {
      throw new AstError(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `manifest 中没有角色 ${JSON.stringify(role)}`, { role })
    }
    if (isSignalAborted(options.signal)) {
      throw new ChatRuntimeError('AST_EXECUTOR_CANCELLED', abortMessage(options.signal?.reason, 'Session acquire cancelled'))
    }
    this.assertPromptBudget(chatId, role)
    const state = this.ensureChatState(chatId, options.workspace)
    if (options.simpleTask !== undefined) {
      const isolatedModel = isolatedTaskModel({
        role,
        simpleModel: this.simpleModel,
        config: this.dsh?.modelConfig,
        chatModel: this.chatConfigs.get(chatId)?.model,
        schedulerModel: options.simpleTask.schedulerModel,
        policyGuard: this.policyGuard,
      })
      if (isolatedModel !== undefined) return this.acquireNewSession(state, role, options, isolatedModel)
    }
    const key = `${chatId}\u0000${role}`
    const pendingAcquire = this.acquiring.get(key)
    if (pendingAcquire !== undefined) return pendingAcquire
    const existing = state.live.get(role)
    if (existing !== undefined && existing.isAlive()) {
      if (existing.isCatalogCurrent()) {
        existing.touch()
        return existing
      }
      // Never terminate a process with an active prompt; defer the recycle.
      if (existing.isBusy()) {
        existing.touch()
        return existing
      }
    }
    const promise = this.recycleAndAcquire(state, role, existing, options).finally(() => {
      if (this.acquiring.get(key) === promise) this.acquiring.delete(key)
    })
    this.acquiring.set(key, promise)
    return promise
  }

  private async recycleAndAcquire(
    state: ChatState,
    role: string,
    existing: PooledRoleSession | undefined,
    options: { readonly workspace?: string | undefined; readonly signal?: AbortSignal | undefined },
  ): Promise<PooledRoleSession> {
    if (existing !== undefined) {
      if (state.live.get(role) === existing) state.live.delete(role)
      if (existing.isAlive()) await existing.close()
    }
    return this.acquireNewSession(state, role, options)
  }

  private async acquireNewSession(
    state: ChatState,
    role: string,
    options: { readonly workspace?: string | undefined; readonly signal?: AbortSignal | undefined },
    isolatedModel?: string,
  ): Promise<PooledRoleSession> {
    let binding = isolatedModel === undefined ? state.bindings.get(role) : undefined
    if (binding === undefined) {
      binding = {
        sessionId: `ast-${role}-${randomUUID()}`, restored: false, prompted: false,
        ...(isolatedModel !== undefined ? { isolatedModel } : {}),
      }
      if (isolatedModel === undefined) state.bindings.set(role, binding)
    }
    await this.ensureProfile(state)
    const session = new PooledRoleSession(this, state, role, binding, {
      idleTtlMs: this.idleTtlMs,
      recycleIdle: role !== this.coordinatorId,
    })
    try {
      await session.ensureStarted()
    } catch (error) {
      if (
        isSignalAborted(options.signal) &&
        !(error instanceof DshSessionError && error.code === DSH_SESSION_ERROR_CODES.AST_DSH_RESUME_FAILED)
      ) {
        await session.cancel(abortMessage(options.signal?.reason, 'Session acquire cancelled')).catch(() => {})
        throw new ChatRuntimeError('AST_EXECUTOR_CANCELLED', abortMessage(options.signal?.reason, 'Session acquire cancelled'))
      }
      throw error
    }
    if (isSignalAborted(options.signal)) {
      await session.cancel(abortMessage(options.signal?.reason, 'Session acquire cancelled')).catch(() => {})
      throw new ChatRuntimeError('AST_EXECUTOR_CANCELLED', abortMessage(options.signal?.reason, 'Session acquire cancelled'))
    }
    state.live.set(session.liveKey, session)
    session.touch()
    return session
  }

  /** Called by PooledRoleSession when a driver exits/cancels/closes. */
  notifyClosed(state: ChatState, session: PooledRoleSession): void {
    if (state.live.get(session.liveKey) === session) state.live.delete(session.liveKey)
  }

  /** Create the DshSession (or injected test driver) for a pooled role process. */
  createDriver(state: ChatState, role: string, sessionId: string, resume: boolean, isolatedModel?: string): DshSessionLike {
    const dsh = this.dsh
    if (dsh === undefined) {
      throw new ChatRuntimeError(
        DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
        'chat 需要 dsh 运行时配置（至少提供 modelConfig 或 sessionFactory）',
      )
    }
    const target = role === this.coordinatorId ? this.delegateTarget?.(state.chatId) : undefined
    // Always pin the project root to the chat workspace so /cwd moves the
    // skill/guard discovery root on resume instead of reusing a stale env.
    const env: Record<string, string | undefined> = {
      ...(dsh.env ?? {}),
      AST_PROJECT_ROOT: state.workspace,
      AST_USER_ROOT: this.userRoot,
    }
    if (target !== undefined) env[DELEGATE_TOKEN_ENV] = target.token
    const delegateMcp =
      target === undefined
        ? undefined
        : {
            url: target.url,
            toolCallTimeoutMs: this.toolCallTimeoutMs,
            ...(this.childRunTimeoutMs !== undefined ? { childRunTimeoutMs: this.childRunTimeoutMs } : {}),
            env: { [DELEGATE_TOKEN_ENV]: target.token },
          }
    const chatConfig = this.chatConfigs.get(state.chatId)
    const model = chatConfig?.model ?? isolatedModel
    const options: DshSessionOptions = {
      profile: dsh.profile ?? PROFILE_NAME,
      roleId: role,
      manifest: this.manifest,
      dshHome: state.dshHome,
      workspace: state.workspace,
      modelConfig: dsh.modelConfig as AstModelConfig,
      ...(model !== undefined ? { model } : {}),
      ...(chatConfig?.reasoningEffort !== undefined ? { reasoningEffort: chatConfig.reasoningEffort } : {}),
      ...(chatConfig?.permissionMode !== undefined ? { permissionMode: chatConfig.permissionMode } : {}),
      sessionId,
      resume,
      agentsHome: join(state.dshHome, 'agents-home', role),
      env,
      ...(dsh.dshBin !== undefined ? { dshBin: dsh.dshBin } : {}),
      ...(dsh.runtimePackageDir !== undefined ? { runtimePackageDir: dsh.runtimePackageDir } : {}),
      ...(dsh.approvalHandler !== undefined ? { approvalHandler: dsh.approvalHandler } : {}),
      ...(dsh.spawnImpl !== undefined ? { spawnImpl: dsh.spawnImpl } : {}),
      ...(dsh.verifyDsh !== undefined ? { verifyDsh: dsh.verifyDsh } : {}),
      ...(dsh.requestTimeoutMs !== undefined ? { requestTimeoutMs: dsh.requestTimeoutMs } : {}),
      ...(dsh.initializeTimeoutMs !== undefined ? { initializeTimeoutMs: dsh.initializeTimeoutMs } : {}),
      ...(dsh.promptTimeoutMs !== undefined ? { promptTimeoutMs: dsh.promptTimeoutMs } : {}),
      ...(dsh.closeTimeoutMs !== undefined ? { closeTimeoutMs: dsh.closeTimeoutMs } : {}),
      ...(dsh.killTimeoutMs !== undefined ? { killTimeoutMs: dsh.killTimeoutMs } : {}),
      ...(dsh.mcpServers !== undefined ? { mcpServers: dsh.mcpServers } : {}),
      ...(delegateMcp !== undefined ? { delegateMcp } : {}),
    }
    if (dsh.sessionFactory !== undefined) return dsh.sessionFactory(options)
    if (dsh.modelConfig === undefined) {
      throw new ChatRuntimeError(
        DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
        'chat 需要 dsh.modelConfig（使用真实 dsh 时）',
      )
    }
    return new DshSession(options)
  }

  /** Close live processes for one chat; persisted bindings/homes are kept for resume. */
  async closeChat(chatId: string): Promise<void> {
    this.assertChatId(chatId)
    const state = this.states.get(chatId)
    if (state === undefined) return
    const live = [...state.live.values()]
    state.live.clear()
    await Promise.allSettled(live.map((session) => session.close()))
  }

  /** Close every live session (call on CLI exit). */
  async shutdown(): Promise<void> {
    this.closed = true
    const chats = [...this.states.keys()]
    await Promise.allSettled(chats.map((chatId) => this.closeChat(chatId)))
  }

  private ensureChatState(chatId: string, workspace: string | undefined): ChatState {
    this.assertChatId(chatId)
    const requested = resolve(workspace?.trim().length ? workspace : this.defaultWorkspace)
    const existing = this.states.get(chatId)
    if (existing !== undefined) {
      if (workspace !== undefined && requested !== existing.workspace) {
        throw new ChatRuntimeError(
          DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
          `chat ${chatId} 的 workspace 必须保持稳定（已有 ${existing.workspace}，收到 ${requested}）`,
          { chatId, existingWorkspace: existing.workspace, requestedWorkspace: requested },
        )
      }
      return existing
    }
    const pendingWorkspace = this.pendingWorkspaces.get(chatId)
    const initialWorkspace = pendingWorkspace ?? requested
    this.pendingWorkspaces.delete(chatId)
    // dsh-home stays anchored to the conductor workspace (where the session
    // file lives) so switching /cwd never strands persisted agent sessions.
    const dshHome = join(resolve(this.defaultWorkspace), '.ast', 'dsh-home', chatId)
    mkdirSync(dshHome, { recursive: true })
    const state: ChatState = {
      chatId,
      workspace: initialWorkspace,
      ...(initialWorkspace !== resolve(this.defaultWorkspace) ? { workspaceChanged: true } : {}),
      dshHome,
      profileInitialized: false,
      bindings: new Map(),
      live: new Map(),
      promptQueues: new Map(),
    }
    this.states.set(chatId, state)
    const pending = this.pendingRestores.get(chatId)
    if (pending !== undefined) this.applyRestores(state, pending)
    return state
  }

  private async ensureProfile(state: ChatState): Promise<void> {
    if (state.profileInitialized) return
    const dsh = this.dsh
    if (dsh === undefined) {
      throw new ChatRuntimeError(
        DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
        'chat 需要 dsh 运行时配置（至少提供 modelConfig 或 sessionFactory）',
      )
    }
    const skipInit = dsh.sessionFactory !== undefined && dsh.initProfile !== true
    if (skipInit) {
      state.profileInitialized = true
      return
    }
    const result = initProfile({
      dshHome: state.dshHome,
      ...(dsh.dshBin !== undefined ? { dshBin: dsh.dshBin } : {}),
      ...(dsh.runtimePackageDir !== undefined ? { runtimePackageDir: dsh.runtimePackageDir } : {}),
      ...(dsh.env !== undefined ? { env: { ...process.env, ...dsh.env } } : {}),
    })
    if (!result.ok) {
      const code =
        result.issues.find((item) => item.code.startsWith('AST_DSH_'))?.code ??
        'AST_DSH_PROFILE_MISSING'
      const detail = result.issues.map((item) => `${item.code}:${item.message}`).join('; ')
      throw new ChatRuntimeError(code, `无法初始化 chat dsh profile：${detail || code}`, {
        dshHome: state.dshHome,
        issues: result.issues.map((item) => item.code),
      })
    }
    state.profileInitialized = true
  }

  private assertChatId(chatId: string): void {
    assertSafeChatId(chatId)
  }
}
