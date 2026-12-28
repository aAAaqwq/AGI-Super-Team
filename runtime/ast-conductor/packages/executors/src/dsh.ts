/**
 * dsh ExecutorAdapter: one dedicated `dsh --profile ast-conductor` process per
 * session/role (ADR-0001: the SDK protocol has no per-session preset or route,
 * so per-role process isolation is the reliable path). Session wire events are
 * mapped to ExecutorEvents; prompt results/artifacts and cancellation/close
 * converge through the DshSession client.
 */

import type { RuntimeManifest, TaskPacket } from '@ast/contracts'
import { PROFILE_NAME } from '@ast/runtime-dsh/profile'
import { loadAstModelConfig, resolveModelForRole, type AstModelConfig } from '@ast/runtime-dsh/provider-config'
import type { DelegateMcpLaunchOptions } from '@ast/runtime-dsh/delegate-mcp'
import {
  DSH_SESSION_ERROR_CODES,
  DshSession,
  DshSessionError,
  type DshApprovalHandler,
  type DshPromptOptions,
  type DshSessionEvent,
  type DshSessionLike,
  type DshSessionOptions,
  type DshSpawnImpl,
} from '@ast/runtime-dsh/session'
import {
  EXECUTOR_ERROR_CODES,
  ExecutorAdapterError,
  type ExecutorAdapter,
  type ExecutorArtifact,
  type ExecutorCapabilities,
  type ExecutorErrorEventPayload,
  type ExecutorEvent,
  type ExecutorEventPayload,
  type ExecutorPromptOptions,
  type ExecutorPromptResult,
  type ExecutorSession,
  type ExecutorSessionInput,
} from './adapter.js'

export type DshSessionFactory = (options: DshSessionOptions) => DshSessionLike

export interface DshExecutorOptions {
  readonly id?: string
  readonly profile?: string
  readonly dshBin?: string
  readonly dshHome?: string
  readonly manifest: RuntimeManifest
  readonly modelConfig?: AstModelConfig
  readonly routeName?: string
  readonly approvalHandler?: DshApprovalHandler
  readonly spawnImpl?: DshSpawnImpl
  readonly sessionFactory?: DshSessionFactory
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Default for sessions that omit `resume`. */
  readonly resume?: boolean
  /** Default extra `--patch` YAML texts combined with per-session extras. */
  readonly extraPatches?: readonly string[]
  /** Default extra `--patch` YAML files combined with per-session extras. */
  readonly extraPatchFiles?: readonly string[]
  readonly agentsHome?: string
  /** Default coordinator-only ast_delegate MCP launch patch options. */
  readonly delegateMcp?: DelegateMcpLaunchOptions
  readonly requestTimeoutMs?: number
  readonly initializeTimeoutMs?: number
  readonly promptTimeoutMs?: number
  readonly closeTimeoutMs?: number
  readonly killTimeoutMs?: number
  readonly verifyDsh?: boolean
  readonly runtimePackageDir?: string
  readonly capabilities?: Partial<ExecutorCapabilities>
}

const DEFAULT_CAPABILITIES: Omit<ExecutorCapabilities, 'approval'> = {
  streaming: true,
  cancel: true,
  resume: true,
  tools: true,
  delegation: true,
  artifacts: true,
}

class ExecutorEventQueue implements AsyncIterable<ExecutorEvent> {
  private readonly items: ExecutorEvent[] = []
  private readonly waiters: Array<(result: IteratorResult<ExecutorEvent>) => void> = []
  private closed = false

  push(item: ExecutorEvent): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ value: item, done: false })
    else this.items.push(item)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()
      waiter?.({ value: undefined as never, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<ExecutorEvent> {
    return {
      next: (): Promise<IteratorResult<ExecutorEvent>> => {
        const item = this.items.shift()
        if (item !== undefined) return Promise.resolve({ value: item, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((resolveNext) => {
          this.waiters.push(resolveNext)
        })
      },
      return: (): Promise<IteratorResult<ExecutorEvent>> => {
        this.close()
        return Promise.resolve({ value: undefined as never, done: true })
      },
    }
  }
}

interface DshExecutorSessionState {
  readonly dsh: DshSessionLike
  readonly session: ExecutorSession
  readonly task: TaskPacket
  readonly role: TaskPacket['role']
  readonly queue: ExecutorEventQueue
  nextSequence: number
  promptStarted: boolean
  closed: boolean
  closePromise: Promise<void> | undefined
  forwarder: Promise<void> | undefined
}

function mapSessionEvent(event: DshSessionEvent): ExecutorEventPayload | undefined {
  switch (event.type) {
    case 'status':
      return {
        type: 'status',
        state: event.state,
        ...(event.message !== undefined ? { message: event.message } : {}),
      }
    case 'text':
      return { type: 'text', text: event.text }
    case 'tool':
      return {
        type: 'tool',
        name: event.name,
        phase: event.phase,
        ...(event.input !== undefined ? { input: event.input } : {}),
        ...(event.output !== undefined ? { output: event.output } : {}),
        ...(event.error !== undefined ? { error: event.error } : {}),
      }
    case 'delegation':
      return {
        type: 'delegation',
        toRole: event.toRole !== undefined && event.toRole.length > 0 ? event.toRole : 'subagent',
        ...(event.taskId !== undefined ? { taskId: event.taskId } : {}),
        ...(event.summary !== undefined ? { summary: event.summary } : {}),
      }
    case 'artifact':
      return {
        type: 'artifact',
        name: event.name,
        ...(event.path !== undefined ? { path: event.path } : {}),
        ...(event.sha256 !== undefined ? { sha256: event.sha256 } : {}),
        ...(event.description !== undefined ? { description: event.description } : {}),
      }
    case 'error':
      return {
        type: 'error',
        code: event.code,
        message: event.message,
        ...(event.retryable !== undefined ? { retryable: event.retryable } : {}),
        ...(event.details !== undefined ? { details: event.details } : {}),
      }
    case 'usage':
    case 'context':
      return undefined
  }
}

function mapDshError(error: unknown): ExecutorAdapterError {
  if (error instanceof DshSessionError) {
    let mapped: string
    switch (error.code) {
      case DSH_SESSION_ERROR_CODES.AST_DSH_CANCELLED:
      case DSH_SESSION_ERROR_CODES.AST_DSH_ABORTED:
        mapped = EXECUTOR_ERROR_CODES.CANCELLED
        break
      case DSH_SESSION_ERROR_CODES.AST_DSH_TIMEOUT:
        mapped = EXECUTOR_ERROR_CODES.TIMEOUT
        break
      case DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED:
        mapped = EXECUTOR_ERROR_CODES.SESSION_CLOSED
        break
      case DSH_SESSION_ERROR_CODES.AST_DSH_PROTOCOL_ERROR:
        mapped = EXECUTOR_ERROR_CODES.EVENT_STREAM_FAILED
        break
      case DSH_SESSION_ERROR_CODES.AST_DSH_INVALID_STATE:
        mapped = EXECUTOR_ERROR_CODES.INVALID_STATE
        break
      case DSH_SESSION_ERROR_CODES.AST_DSH_RESUME_FAILED:
        mapped = EXECUTOR_ERROR_CODES.RESUME_FAILED
        break
      case DSH_SESSION_ERROR_CODES.AST_DSH_TURN_ERROR:
      case DSH_SESSION_ERROR_CODES.AST_DSH_PROCESS_EXITED:
      default:
        mapped = EXECUTOR_ERROR_CODES.FAILED
        break
    }
    return new ExecutorAdapterError(mapped, error.message, {
      details: {
        dshCode: error.code,
        ...(error.details !== undefined ? { dshDetails: error.details } : {}),
      },
      cause: error,
    })
  }
  if (error instanceof ExecutorAdapterError) return error
  if (error instanceof Error) {
    return new ExecutorAdapterError(EXECUTOR_ERROR_CODES.FAILED, error.message, { cause: error })
  }
  return new ExecutorAdapterError(EXECUTOR_ERROR_CODES.FAILED, typeof error === 'string' ? error : 'Unknown dsh executor error')
}

export class DshExecutor implements ExecutorAdapter {
  readonly id: string
  readonly capabilities: ExecutorCapabilities

  private readonly options: DshExecutorOptions
  private readonly sessionFactory: DshSessionFactory
  private readonly sessions = new Map<string, DshExecutorSessionState>()

  constructor(options: DshExecutorOptions) {
    this.options = options
    this.id = options.id ?? 'dsh'
    this.sessionFactory = options.sessionFactory ?? ((sessionOptions) => new DshSession(sessionOptions))
    this.capabilities = {
      ...DEFAULT_CAPABILITIES,
      approval: options.approvalHandler !== undefined,
      ...options.capabilities,
    }
  }

  async createSession(input: ExecutorSessionInput): Promise<ExecutorSession> {
    const workspace = input.workspace.trim()
    if (workspace.length === 0) {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.INVALID_SESSION, 'workspace 不能为空')
    }
    const modelConfig = this.resolveModelConfig(workspace)
    const explicitModel = input.model?.trim()
    const model =
      explicitModel !== undefined && explicitModel.length > 0
        ? explicitModel
        : resolveModelForRole(modelConfig, input.role)
    if (model.trim().length === 0) {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.SESSION_FAILED, '模型 id 不能为空')
    }

    const dshHome = input.dshHome ?? this.options.dshHome
    const resume = input.resume ?? this.options.resume
    const agentsHome = input.agentsHome ?? this.options.agentsHome
    const delegateMcp = input.delegateMcp ?? this.options.delegateMcp
    const extraPatches = [...(this.options.extraPatches ?? []), ...(input.extraPatches ?? [])]
    const extraPatchFiles = [...(this.options.extraPatchFiles ?? []), ...(input.extraPatchFiles ?? [])]

    const sessionOptions: DshSessionOptions = {
      profile: this.options.profile ?? PROFILE_NAME,
      roleId: input.role,
      manifest: this.options.manifest,
      workspace,
      modelConfig,
      model,
      ...(this.options.dshBin !== undefined ? { dshBin: this.options.dshBin } : {}),
      ...(dshHome !== undefined ? { dshHome } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(resume !== undefined ? { resume } : {}),
      ...(extraPatches.length > 0 ? { extraPatches } : {}),
      ...(extraPatchFiles.length > 0 ? { extraPatchFiles } : {}),
      ...(agentsHome !== undefined ? { agentsHome } : {}),
      ...(delegateMcp !== undefined ? { delegateMcp } : {}),
      ...(this.options.routeName !== undefined ? { routeName: this.options.routeName } : {}),
      ...(this.options.approvalHandler !== undefined ? { approvalHandler: this.options.approvalHandler } : {}),
      ...(this.options.spawnImpl !== undefined ? { spawnImpl: this.options.spawnImpl } : {}),
      ...(this.options.env !== undefined ? { env: this.options.env } : {}),
      ...(this.options.requestTimeoutMs !== undefined ? { requestTimeoutMs: this.options.requestTimeoutMs } : {}),
      ...(this.options.initializeTimeoutMs !== undefined ? { initializeTimeoutMs: this.options.initializeTimeoutMs } : {}),
      ...(this.options.promptTimeoutMs !== undefined ? { promptTimeoutMs: this.options.promptTimeoutMs } : {}),
      ...(this.options.closeTimeoutMs !== undefined ? { closeTimeoutMs: this.options.closeTimeoutMs } : {}),
      ...(this.options.killTimeoutMs !== undefined ? { killTimeoutMs: this.options.killTimeoutMs } : {}),
      ...(this.options.verifyDsh !== undefined ? { verifyDsh: this.options.verifyDsh } : {}),
      ...(this.options.runtimePackageDir !== undefined ? { runtimePackageDir: this.options.runtimePackageDir } : {}),
    }

    let dsh: DshSessionLike
    try {
      dsh = this.sessionFactory(sessionOptions)
    } catch (error) {
      throw mapDshError(error)
    }
    if (typeof dsh.sessionId !== 'string' || dsh.sessionId.length === 0) {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.SESSION_FAILED, 'dsh session factory returned an empty sessionId')
    }
    if (this.sessions.has(dsh.sessionId)) {
      throw new ExecutorAdapterError(
        EXECUTOR_ERROR_CODES.INVALID_SESSION,
        `Duplicate dsh session id: ${dsh.sessionId}`,
      )
    }

    const session: ExecutorSession = {
      id: dsh.sessionId,
      taskId: input.task.task_id,
      role: input.role,
      createdAt: new Date().toISOString(),
    }
    const state: DshExecutorSessionState = {
      dsh,
      session,
      task: input.task,
      role: input.role,
      queue: new ExecutorEventQueue(),
      nextSequence: 1,
      promptStarted: false,
      closed: false,
      closePromise: undefined,
      forwarder: undefined,
    }
    this.sessions.set(session.id, state)
    state.forwarder = this.forwardSessionEvents(state)
    return session
  }

  async prompt(
    session: ExecutorSession,
    text: string,
    options: ExecutorPromptOptions = {},
  ): Promise<ExecutorPromptResult> {
    const state = this.requireState(session)
    if (state.closed) {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.SESSION_CLOSED, `Session ${session.id} is closed`)
    }
    if (state.promptStarted) {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.INVALID_STATE, `Session ${session.id} already has a prompt`)
    }
    state.promptStarted = true

    const promptInput: string | TaskPacket = text.trim().length > 0 ? text : state.task
    const timeoutMs = options.timeoutMs ?? this.options.promptTimeoutMs
    const dshOptions: DshPromptOptions = {
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    }

    try {
      await state.dsh.start()
      const result = await state.dsh.prompt(promptInput, dshOptions)
      const artifacts: ExecutorArtifact[] | undefined =
        result.artifacts !== undefined && result.artifacts.length > 0
          ? result.artifacts.map((artifact) => ({
              name: artifact.name,
              ...(artifact.path !== undefined ? { path: artifact.path } : {}),
              ...(artifact.sha256 !== undefined ? { sha256: artifact.sha256 } : {}),
              ...(artifact.description !== undefined ? { description: artifact.description } : {}),
            }))
          : undefined
      return {
        status: 'completed',
        text: result.text,
        ...(artifacts !== undefined ? { artifacts } : {}),
      }
    } catch (error) {
      throw mapDshError(error)
    }
  }

  async cancel(session: ExecutorSession, reason?: string): Promise<void> {
    const state = this.requireState(session)
    if (state.closed) return
    try {
      await state.dsh.cancel(reason)
    } catch (error) {
      throw new ExecutorAdapterError(
        EXECUTOR_ERROR_CODES.CANCEL_FAILED,
        error instanceof Error ? error.message : 'Failed to cancel dsh session',
        { cause: error },
      )
    }
  }

  events(session: ExecutorSession): AsyncIterable<ExecutorEvent> {
    const state = this.requireState(session)
    return state.queue
  }

  async close(session: ExecutorSession): Promise<void> {
    const state = this.requireState(session)
    if (state.closePromise !== undefined) return state.closePromise
    state.closed = true
    state.closePromise = (async () => {
      try {
        await state.dsh.close()
      } finally {
        // Let the forwarder drain events buffered before close, then end the stream.
        await state.forwarder?.catch(() => {})
        state.queue.close()
      }
    })()
    return state.closePromise
  }

  private resolveModelConfig(workspace: string): AstModelConfig {
    if (this.options.modelConfig !== undefined) return this.options.modelConfig
    try {
      return loadAstModelConfig({
        cwd: workspace,
        ...(this.options.env !== undefined ? { env: this.options.env } : {}),
        requireCredentials: true,
      }).config
    } catch (error) {
      const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : undefined
      throw new ExecutorAdapterError(
        EXECUTOR_ERROR_CODES.SESSION_FAILED,
        error instanceof Error ? error.message : '无法加载模型配置',
        {
          cause: error,
          ...(code !== undefined ? { details: { configCode: code } } : {}),
        },
      )
    }
  }

  private requireState(session: ExecutorSession): DshExecutorSessionState {
    const state = this.sessions.get(session.id)
    if (state === undefined) {
      throw new ExecutorAdapterError(EXECUTOR_ERROR_CODES.INVALID_SESSION, `Unknown dsh session: ${session.id}`)
    }
    return state
  }

  private async forwardSessionEvents(state: DshExecutorSessionState): Promise<void> {
    try {
      for await (const event of state.dsh.events()) {
        const payload = mapSessionEvent(event)
        if (payload === undefined) continue
        const envelope: ExecutorEvent = {
          ...payload,
          sessionId: state.session.id,
          taskId: state.session.taskId,
          sequence: state.nextSequence,
          timestamp: new Date().toISOString(),
        } as ExecutorEvent
        state.nextSequence += 1
        state.queue.push(envelope)
      }
    } catch (error) {
      if (!state.closed) {
        const payload: ExecutorErrorEventPayload = {
          type: 'error',
          code: EXECUTOR_ERROR_CODES.EVENT_STREAM_FAILED,
          message: error instanceof Error ? error.message : 'dsh event stream failed',
        }
        const envelope: ExecutorEvent = {
          ...payload,
          sessionId: state.session.id,
          taskId: state.session.taskId,
          sequence: state.nextSequence,
          timestamp: new Date().toISOString(),
        }
        state.nextSequence += 1
        state.queue.push(envelope)
      }
    } finally {
      state.queue.close()
    }
  }
}
