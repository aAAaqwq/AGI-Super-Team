import { resolve } from 'node:path'
import {
  AST_ERROR_CODES,
  AstError,
  type RuntimeManifest,
  type TaskPacket,
} from '@ast/contracts'
import { extractMemoryCandidates } from '@ast/memory'
import type { DshSessionEvent } from '@ast/runtime-dsh/session'
import { mergeApprovalsIntoReceipt, type ApprovalGate } from '../policy/approval.js'
import type { PolicyGuard } from '../policy/guard.js'
import type { ConductorMemoryAdapter } from '../api/memory.js'
import type { ConductorEventBus } from '../api/events.js'
import { delegateToolErrorResult, type DelegateToolResult } from '../delegate/result.js'
import { DelegateServer } from '../delegate/server.js'
import { ConductorRunError, createLinkedSignal, createRunId } from '../run/errors.js'
import {
  buildReceipt,
  type ConductorReceipt,
  type ReceiptLineage,
} from '../run/receipt.js'
import { RunRecorder } from '../run/recorder.js'
import type { RunStore } from '../run/store.js'
import { SkillLearning, type SkillLearningOptions } from './skill-learning.js'
import { runDelegateToolCall } from './delegate-turn.js'
import { formatMemoryRecallBlock, projectIdForWorkspace } from './memory-context.js'
import {
  assertSafeChatId,
  ChatRuntimeError,
  SessionPool,
  type ChatDshRuntimeOptions,
  type ChatUsageSnapshot,
} from './session-pool.js'
import {
  errorMessage,
  normalizeChatFailure,
  reasonText,
  turnEvidence,
  waitForChildren,
  type ActiveChatTurn,
  type ChatFailure,
} from './turn-state.js'
import type {
  ChatTurnHandle,
  ChatTurnInput,
  ChatTurnResult,
  DecisionRunResult,
  ExecuteDecisionInput,
} from './types.js'

export interface DelegateServerRuntimeOptions {
  readonly host?: string
  readonly port?: number
  readonly path?: string
}

export interface ConductorChatOptions {
  readonly allowDelegation?: boolean
  readonly approvals?: Pick<ApprovalGate, 'recordsForRun'>
  readonly skillLearning?: SkillLearningOptions
  readonly dsh?: ChatDshRuntimeOptions | undefined
  readonly sessionPool?: SessionPool | undefined
  readonly idleTtlMs?: number | undefined
  readonly toolCallTimeoutMs?: number | undefined
  readonly childRunTimeoutMs?: number | undefined
  readonly now?: (() => number) | undefined
  readonly delegateServer?: DelegateServerRuntimeOptions | undefined
}

export interface ChatControllerOptions {
  readonly policyGuard?: PolicyGuard | undefined
  readonly manifest: RuntimeManifest
  readonly store: RunStore
  readonly bus: ConductorEventBus
  readonly executeDecision: (input: ExecuteDecisionInput) => Promise<DecisionRunResult>
  readonly workspace?: string | undefined
  readonly options?: ConductorChatOptions | undefined
  /** Memory seam for cross-session recall + turn capture; omitted = no memory. */
  readonly memory?: ConductorMemoryAdapter | undefined
}

/**
 * Chat control plane: per-chat SessionPool + DelegateServer, chatTurn lifecycle,
 * parent turn receipts with `children`, and delegation forwarding. Delegation
 * execution and event forwarding live in ./delegate-turn.ts.
 */
export class ChatController {
  private readonly manifest: RuntimeManifest
  private readonly store: RunStore
  private readonly bus: ConductorEventBus
  private readonly executeDecision: (input: ExecuteDecisionInput) => Promise<DecisionRunResult>
  private readonly defaultWorkspace: string
  private readonly options: ConductorChatOptions
  private readonly memory: ConductorMemoryAdapter | undefined
  private readonly learning?: SkillLearning
  private readonly pool: SessionPool
  private readonly delegateServers = new Map<string, DelegateServer>()
  private readonly delegateStarting = new Map<string, Promise<DelegateServer>>()
  private readonly activeTurns = new Map<string, ActiveChatTurn>()
  private readonly turnsByRun = new Map<string, ActiveChatTurn>()
  private readonly knownChats = new Set<string>()
  /** chatId\0role pairs that already received the memory block in this process. */
  private readonly memoryInjected = new Set<string>()

  constructor(options: ChatControllerOptions) {
    this.manifest = options.manifest
    this.store = options.store
    this.bus = options.bus
    this.executeDecision = options.executeDecision
    this.defaultWorkspace = options.workspace ?? process.cwd()
    this.options = options.options ?? {}
    this.memory = options.memory
    if (this.options.skillLearning) this.learning = new SkillLearning(this.options.skillLearning, this.manifest)
    this.pool =
      this.options.sessionPool ??
      new SessionPool({
        policyGuard: options.policyGuard,
        manifest: this.manifest,
        dsh: this.options.dsh,
        defaultWorkspace: this.defaultWorkspace,
        idleTtlMs: this.options.idleTtlMs,
        toolCallTimeoutMs: this.options.toolCallTimeoutMs,
        childRunTimeoutMs: this.options.childRunTimeoutMs,
        now: this.options.now,
        delegateTarget: (chatId) => this.delegateTargetFor(chatId),
      })
  }

  isActiveRun(runId: string): boolean {
    return this.turnsByRun.has(runId)
  }

  getAgentSessions(chatId: string): Record<string, string> {
    return this.pool.agentSessions(chatId)
  }

  restoreAgentSessions(chatId: string, agentSessions: Readonly<Record<string, string>>): void {
    this.pool.restoreAgentSessions(chatId, agentSessions)
  }

  getChatUsage(chatId: string): ChatUsageSnapshot {
    return this.pool.usage(chatId)
  }

  /** Change the chat's dsh permission preset; applies live and to future role sessions. */
  async setPermissionMode(chatId: string, preset: string): Promise<void> {
    assertSafeChatId(chatId)
    if (preset.trim() === 'read-only') this.learning?.reset(chatId)
    await this.pool.setPermissionMode(chatId, preset)
  }

  /** Switch the chat's working directory; applies to live role sessions and the active turn. */
  async setWorkspace(chatId: string, workspace: string): Promise<string> {
    assertSafeChatId(chatId)
    this.learning?.reset(chatId)
    const resolved = await this.pool.setWorkspace(chatId, workspace)
    const turn = this.activeTurns.get(chatId)
    if (turn !== undefined) turn.workspace = resolved
    return resolved
  }

  /** Drop a chat's live processes and session bindings (conversation rewind). */
  async resetChat(chatId: string): Promise<void> {
    this.learning?.reset(chatId)
    const turn = this.activeTurns.get(chatId)
    if (turn !== undefined) {
      this.cancelTurn(turn.runId, 'chat rewind')
      if (turn.completion !== undefined) await turn.completion.catch(() => {})
    }
    const server = this.delegateServers.get(chatId)
    this.delegateServers.delete(chatId)
    if (server !== undefined) await server.close().catch(() => {})
    await this.pool.resetChat(chatId)
    this.knownChats.delete(chatId)
    this.clearMemoryInjection(chatId)
  }

  chatTurn(input: ChatTurnInput): ChatTurnHandle {
    assertSafeChatId(input.chatId)
    const agent = input.agent?.trim().length ? input.agent.trim() : this.manifest.hierarchy.coordinator
    if (!this.manifest.roles.some((candidate) => candidate.id === agent)) {
      throw new AstError(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `manifest 中没有角色 ${JSON.stringify(agent)}`, { role: agent })
    }
    if (typeof input.message !== 'string' || input.message.trim().length === 0) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'chat 消息不能为空', { field: 'message' })
    }
    if (this.activeTurns.has(input.chatId)) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `chat ${input.chatId} 已有进行中的回合`, {
        chatId: input.chatId,
      })
    }
    const workspace = resolve(
      input.workspace !== undefined && input.workspace.trim().length > 0
        ? input.workspace
        : this.defaultWorkspace,
    )
    const linked = createLinkedSignal(undefined)
    const runId = createRunId()
    const events = this.bus.streamTurn(runId)
    const recorder = new RunRecorder(runId, this.store, this.bus)
    const turn: ActiveChatTurn = {
      runId,
      chatId: input.chatId,
      agent,
      workspace,
      recorder,
      linked,
      children: [],
      childRuns: new Map(),
      agents: new Set([agent]),
      delegations: new Map(),
      session: undefined,
      cancelled: false,
      cancelReason: undefined,
      terminal: false,
      settled: false,
    }
    this.activeTurns.set(input.chatId, turn)
    this.turnsByRun.set(runId, turn)
    this.knownChats.add(input.chatId)

    let externalListener: (() => void) | undefined
    if (input.signal !== undefined) {
      const onAbort = (): void => this.cancelTurn(runId, reasonText(input.signal?.reason))
      if (input.signal.aborted) onAbort()
      else {
        externalListener = onAbort
        input.signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    const result = this.executeTurn(runId, input, agent, turn).finally(() => {
      turn.settled = true
      this.turnsByRun.delete(runId)
      if (this.activeTurns.get(input.chatId) === turn) this.activeTurns.delete(input.chatId)
      linked.dispose()
      if (externalListener !== undefined) input.signal?.removeEventListener('abort', externalListener)
    })
    // result is the primary error channel; avoid unhandled rejections for event-only consumers.
    void result.catch(() => {})
    turn.completion = result

    return {
      runId,
      events,
      result,
      cancel: (reason?: string): void => this.cancelTurn(runId, reason),
      steer: (message: string): Promise<{ readonly messageId?: string }> => this.steerTurn(runId, message),
    }
  }

  async closeChat(chatId: string): Promise<void> {
    const turn = this.activeTurns.get(chatId)
    if (turn !== undefined) {
      this.cancelTurn(turn.runId, 'chat closed')
      if (turn.completion !== undefined) await turn.completion.catch(() => {})
    }
    const server = this.delegateServers.get(chatId)
    this.delegateServers.delete(chatId)
    if (server !== undefined) await server.close().catch(() => {})
    await Promise.all([this.pool.closeChat(chatId), this.learning?.drain(chatId)])
    this.knownChats.delete(chatId)
    this.clearMemoryInjection(chatId)
  }

  async shutdown(): Promise<void> {
    const chats = new Set<string>([...this.knownChats, ...this.activeTurns.keys(), ...this.delegateServers.keys()])
    const activeTurns = [...this.turnsByRun.values()]
    for (const turn of activeTurns) this.cancelTurn(turn.runId, 'shutdown')
    await Promise.allSettled(
      activeTurns.map((turn) => Promise.resolve(turn.completion ?? Promise.resolve()).catch(() => {})),
    )
    await Promise.allSettled([...chats].map((chatId) => this.closeChat(chatId)))
    await Promise.allSettled([...this.delegateStarting.values()])
    await this.pool.shutdown()
  }

  // -------------------------------------------------------------------------
  // Turn execution
  // -------------------------------------------------------------------------

  private async steerTurn(runId: string, message: string): Promise<{ readonly messageId?: string }> {
    const turn = this.turnsByRun.get(runId)
    if (turn === undefined || turn.settled || turn.cancelled) {
      throw new ChatRuntimeError('AST_TURN_NOT_ACTIVE', '当前回合已结束，无法追加消息')
    }
    if (typeof message !== 'string' || message.trim().length === 0) {
      throw new ChatRuntimeError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '追加消息不能为空')
    }
    const session = turn.session
    if (session === undefined) {
      throw new ChatRuntimeError('AST_TURN_NOT_ACTIVE', '当前回合尚未建立模型会话，无法追加消息')
    }
    return await session.steer(message)
  }

  private cancelTurn(runId: string, reason?: string): void {
    const turn = this.turnsByRun.get(runId)
    if (turn === undefined || turn.settled || turn.cancelled) return
    turn.cancelled = true
    turn.cancelReason = reasonText(reason, 'Chat turn cancelled')
    // Cancel in-flight child runs first (scheduler signal), then the active session.
    for (const child of turn.childRuns.values()) {
      if (!child.controller.signal.aborted) child.controller.abort(new Error(turn.cancelReason))
    }
    turn.linked.cancel(turn.cancelReason)
    const session = turn.session
    if (session !== undefined) {
      void session.cancel(turn.cancelReason).catch(() => {})
    }
  }

  private async executeTurn(
    runId: string,
    input: ChatTurnInput,
    agent: string,
    turn: ActiveChatTurn,
  ): Promise<ChatTurnResult> {
    const { recorder, linked } = turn
    try {
      if (input.priorUsage !== undefined) this.pool.restoreUsage(input.chatId, input.priorUsage)
      if (input.agentSessions !== undefined) {
        this.pool.restoreAgentSessions(input.chatId, input.agentSessions)
      }
      if (typeof input.permissionMode === 'string' && input.permissionMode.trim().length > 0) {
        await this.setPermissionMode(input.chatId, input.permissionMode.trim())
        this.throwIfCancelled(turn)
      }
      await this.pool.configureChat(input.chatId, {
        model: input.model,
        reasoningEffort: input.reasoningEffort,
      })
      this.throwIfCancelled(turn)
      recorder.emit(
        (base) => ({
          ...base,
          type: 'chat.turn.started',
          chatId: input.chatId,
          agent: agent as TaskPacket['role'],
          userMessage: input.message,
        }),
        'chatting',
      )
      this.throwIfCancelled(turn)

      if (agent === this.manifest.hierarchy.coordinator && this.options.allowDelegation !== false) {
        await this.ensureDelegateServer(input.chatId)
        this.throwIfCancelled(turn)
      }

      const session = await this.pool.acquire(input.chatId, agent, {
        workspace: turn.workspace,
        signal: linked.signal,
      })
      turn.session = session
      turn.workspace = session.workspace
      if (linked.signal.aborted) {
        await session.cancel(turn.cancelReason ?? 'Chat turn cancelled').catch(() => {})
      }
      this.throwIfCancelled(turn)

      const learning = this.pool.permissionMode(input.chatId) === 'read-only'
        ? undefined : this.learning?.begin(input, session.workspace, agent)
      const message = input.message.trim()
      const memoryBlock = await this.memoryBlockFor(turn, agent)
      const handover = typeof input.handover === 'string' ? input.handover : ''
      const parts = [memoryBlock, handover.trimEnd(), message].filter((part) => part.length > 0)
      const prompt = parts.join('\n\n')
      let streamedText = ''
      const promptResult = await session.prompt(prompt, {
        signal: linked.signal,
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        onEvent: (event) => {
          learning?.observe(event)
          this.emitSessionEvent(turn, event, (text) => {
            streamedText += text
          })
        },
      })
      await waitForChildren(turn)
      this.throwIfCancelled(turn)

      const text = promptResult.text.trim().length > 0 ? promptResult.text : streamedText
      await this.captureTurnMemory(turn, message, text)
      this.throwIfCancelled(turn)
      const result = this.completeSuccess(turn, text)
      learning?.finish(result)
      return result
    } catch (error) {
      if (turn.terminal) throw error
      const cancelled =
        linked.signal.aborted || (error instanceof ChatRuntimeError && error.code === 'AST_EXECUTOR_CANCELLED')
      const abortReason = cancelled ? turn.cancelReason ?? 'Chat turn cancelled' : errorMessage(error)
      for (const child of turn.childRuns.values()) {
        if (!child.controller.signal.aborted) child.controller.abort(new Error(abortReason))
      }
      await waitForChildren(turn)
      const failure: ChatFailure = cancelled
        ? { code: 'AST_EXECUTOR_CANCELLED', message: turn.cancelReason ?? errorMessage(error, 'Chat turn cancelled') }
        : normalizeChatFailure(error)
      this.completeFailure(turn, failure, cancelled)
    }
  }

  private throwIfCancelled(turn: ActiveChatTurn): void {
    if (turn.linked.signal.aborted) {
      throw new ChatRuntimeError('AST_EXECUTOR_CANCELLED', turn.cancelReason ?? 'Chat turn cancelled')
    }
  }

  private emitSessionEvent(
    turn: ActiveChatTurn,
    event: DshSessionEvent,
    onText: (text: string) => void,
  ): void {
    const { recorder, runId, agent } = turn
    switch (event.type) {
      case 'text':
        onText(event.text)
        recorder.emit((base) => ({
          ...base,
          type: 'text',
          taskId: runId,
          role: agent as TaskPacket['role'],
          text: event.text,
        }))
        return
      case 'tool':
        recorder.emit((base) => ({
          ...base,
          type: 'tool',
          taskId: runId,
          role: agent as TaskPacket['role'],
          name: event.name,
          phase: event.phase,
          ...(event.input !== undefined ? { input: event.input } : {}),
          ...(event.output !== undefined ? { output: event.output } : {}),
          ...(event.error !== undefined ? { error: event.error } : {}),
        }))
        return
      case 'delegation':
        recorder.emit((base) => ({
          ...base,
          type: 'delegation',
          taskId: runId,
          role: agent as TaskPacket['role'],
          toRole: (event.toRole !== undefined && event.toRole.length > 0 ? event.toRole : 'subagent') as TaskPacket['role'],
          ...(event.taskId !== undefined ? { targetTaskId: event.taskId } : {}),
          ...(event.summary !== undefined ? { summary: event.summary } : {}),
        }))
        return
      case 'artifact':
        recorder.emit((base) => ({
          ...base,
          type: 'artifact',
          taskId: runId,
          role: agent as TaskPacket['role'],
          name: event.name,
          ...(event.path !== undefined ? { path: event.path } : {}),
          ...(event.sha256 !== undefined ? { sha256: event.sha256 } : {}),
          ...(event.description !== undefined ? { description: event.description } : {}),
        }))
        return
      case 'usage':
      case 'context':
      case 'status':
      case 'error':
        // Usage/context are recorded centrally by SessionPool; status is UI only;
        // terminal failures are recorded once from the thrown error.
        return
    }
  }

  private clearMemoryInjection(chatId: string): void {
    const prefix = `${chatId}\u0000`
    for (const key of this.memoryInjected) {
      if (key.startsWith(prefix)) this.memoryInjected.delete(key)
    }
  }

  /** Inject verified project/role memory (and L1 canonical memory) once per chat+role. */
  private async memoryBlockFor(turn: ActiveChatTurn, agent: string): Promise<string> {
    const memory = this.memory
    if (memory?.recall === undefined) return ''
    const key = `${turn.chatId}\u0000${agent}`
    if (this.memoryInjected.has(key)) return ''
    try {
      const recalled = await memory.recall({ role: agent, project: projectIdForWorkspace(turn.workspace) })
      const block = formatMemoryRecallBlock(recalled)
      if (block.length === 0) return ''
      this.memoryInjected.add(key)
      return block
    } catch {
      // Memory is optional context; a broken store must not abort the user's turn.
      return ''
    }
  }

  /** Extract lesson-bearing lines from the turn and auto-promote low-risk ones to L3. */
  private async captureTurnMemory(
    turn: ActiveChatTurn,
    userMessage: string,
    assistantText: string,
  ): Promise<void> {
    const memory = this.memory
    if (memory?.promoteLowRisk === undefined) return
    const project = projectIdForWorkspace(turn.workspace)
    const now = new Date().toISOString()
    const sourceBase = `chat:${turn.chatId}:run:${turn.runId}`
    try {
      const candidates = extractMemoryCandidates({
        events: [
          { event_id: `${sourceBase}:user`, type: 'text', text: userMessage, role: turn.agent },
          ...(assistantText.trim().length > 0
            ? [{ event_id: `${sourceBase}:assistant`, type: 'text', text: assistantText, role: turn.agent }]
            : []),
        ],
        role: turn.agent,
        project,
        scope: 'project',
        tags: ['chat'],
        now,
      })
      if (candidates.length === 0) return
      await memory.promoteLowRisk(candidates, { currentRole: turn.agent, currentProject: project, now })
    } catch {
      // Never fail a completed turn because memory capture failed.
    }
  }

  // The terminal event is append-only; a later CLI write cannot fix live or replayed receipts.
  private writeFinalReceipt(receipt: ConductorReceipt): ConductorReceipt {
    const records = this.options.approvals?.recordsForRun(receipt.run_id) ?? []
    return this.store.writeReceipt(receipt.run_id, mergeApprovalsIntoReceipt(receipt, records))
  }

  private completeSuccess(turn: ActiveChatTurn, text: string): ChatTurnResult {
    const agents = [...turn.agents]
    const children = [...turn.children]
    const delegations = [...turn.delegations.values()]
    const receipt = buildReceipt({
      run_id: turn.runId,
      task_id: null,
      status: 'pending',
      contract_hash: this.manifest.contract_hash,
      policy_hash: this.manifest.sources.policy_hash,
      agents_invoked: agents,
      children,
      evidence: turnEvidence(turn),
      completed_at: new Date().toISOString(),
    })
    const written = this.writeFinalReceipt(receipt)
    turn.terminal = true
    turn.settled = true
    turn.recorder.emit(
      (base) => ({
        ...base,
        type: 'receipt',
        receipt: written,
        message: `Receipt ${written.receipt_id} (${written.status})`,
      }),
      'done',
    )
    return {
      runId: turn.runId,
      chatId: turn.chatId,
      agent: turn.agent,
      status: 'succeeded',
      text,
      receipt: written,
      agents,
      children,
      delegations,
      agentSessions: this.pool.agentSessions(turn.chatId),
      usage: this.pool.usage(turn.chatId),
    }
  }

  private completeFailure(turn: ActiveChatTurn, failure: ChatFailure, cancelled: boolean): never {
    turn.terminal = true
    turn.settled = true
    const agents = [...turn.agents]
    const children = [...turn.children]
    const delegations = [...turn.delegations.values()]
    const lineage: ReceiptLineage = {
      children,
      ...(cancelled ? { cancelled: true } : {}),
    }
    let written: ConductorReceipt | undefined
    try {
      const receipt = buildReceipt({
        run_id: turn.runId,
        task_id: null,
        status: 'failed',
        contract_hash: this.manifest.contract_hash,
        policy_hash: this.manifest.sources.policy_hash,
        error: { code: failure.code, message: failure.message },
        agents_invoked: agents,
        evidence: turnEvidence(turn),
        ...lineage,
        completed_at: new Date().toISOString(),
      })
      const receiptWritten = this.writeFinalReceipt(receipt)
      written = receiptWritten
      try {
        turn.recorder.emit(
          (base) => ({
            ...base,
            type: 'error',
            code: failure.code,
            message: failure.message,
            ...(failure.details !== undefined ? { details: failure.details } : {}),
          }),
          turn.recorder.currentState === 'failed' ? undefined : 'failed',
        )
      } catch {
        // Best-effort error event; the failed receipt still closes the stream.
      }
      turn.recorder.emit(
        (base) => ({
          ...base,
          type: 'receipt',
          receipt: receiptWritten,
          message: `Receipt ${receiptWritten.receipt_id} (${receiptWritten.status})`,
        }),
        turn.recorder.currentState === 'failed' ? undefined : 'failed',
      )
    } catch {
      // If the store is unavailable, still surface the failure and close live subscribers.
      this.bus.closeRun(turn.runId)
    }

    const details: Record<string, unknown> = {
      ...(failure.details ?? {}),
      ...(cancelled ? { cancelled: true } : {}),
      runId: turn.runId,
      agent: turn.agent,
      agentSessions: this.pool.agentSessions(turn.chatId),
      children,
      delegations,
      ...(written !== undefined ? { receipt: written } : {}),
    }
    throw new ConductorRunError({
      code: failure.code,
      message: failure.message,
      details,
      runId: turn.runId,
      receipt: written ?? null,
    })
  }

  // -------------------------------------------------------------------------
  // Delegation server
  // -------------------------------------------------------------------------

  private delegateTargetFor(chatId: string): { url: string; token: string } | undefined {
    const server = this.delegateServers.get(chatId)
    if (server === undefined || server.isClosed) return undefined
    return { url: server.url, token: server.token }
  }

  private async ensureDelegateServer(chatId: string): Promise<DelegateServer> {
    const existing = this.delegateServers.get(chatId)
    if (existing !== undefined && !existing.isClosed) return existing
    const pending = this.delegateStarting.get(chatId)
    if (pending !== undefined) return pending
    const serverOptions = this.options.delegateServer
    const promise = DelegateServer.start({
      chatId,
      runRoot: this.store.root,
      handler: (args) => this.handleDelegateCall(chatId, args),
      ...(serverOptions?.host !== undefined ? { host: serverOptions.host } : {}),
      ...(serverOptions?.port !== undefined ? { port: serverOptions.port } : {}),
      ...(serverOptions?.path !== undefined ? { path: serverOptions.path } : {}),
    }).then((server) => {
      this.delegateServers.set(chatId, server)
      this.delegateStarting.delete(chatId)
      return server
    })
    this.delegateStarting.set(chatId, promise)
    try {
      return await promise
    } catch (error) {
      this.delegateStarting.delete(chatId)
      throw error
    }
  }

  private async handleDelegateCall(chatId: string, rawArgs: unknown): Promise<DelegateToolResult> {
    const turn = this.activeTurns.get(chatId)
    if (turn === undefined || turn.terminal) {
      return delegateToolErrorResult(AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN, '当前没有进行中的 CEO 回合，无法委派')
    }
    return runDelegateToolCall(
      {
        manifest: this.manifest,
        pool: this.pool,
        chatId,
        executeDecision: this.executeDecision,
      },
      turn,
      rawArgs,
    )
  }
}
