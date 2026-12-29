import { DSH_SESSION_ERROR_CODES, DshSessionError, type DshArtifact, type DshPromptOptions, type DshPromptResult, type DshSessionEvent, type DshSessionLike, type DshSessionOptions } from '../../packages/runtime-dsh/src/session.js'

/**
 * In-memory DshSessionLike for tests (no subprocess, no network). It mirrors the
 * M1a DshSession surface: start (initialize/resume), prompt, cancel (terminates),
 * close, and an ordered event queue. CEO test behavior can call the real
 * loopback DelegateServer via MCP tools/call using the launch options' delegateMcp.
 */

export interface FakePromptContext {
  readonly options: DshSessionOptions
  readonly session: FakeDshSession
  readonly input: string
  readonly attempt: number
  readonly emit: (event: DshSessionEvent) => void
  readonly signal: AbortSignal | undefined
}

export type FakePromptResult = { readonly text: string; readonly artifacts?: readonly DshArtifact[] } | void

export type FakePromptHandler = (context: FakePromptContext) => Promise<FakePromptResult> | FakePromptResult

export interface FakeDshRuntime {
  readonly factory: (options: DshSessionOptions) => DshSessionLike
  readonly optionsLog: DshSessionOptions[]
  readonly sessions: FakeDshSession[]
  readonly behaviors: Record<string, FakePromptHandler | undefined>
  readonly historyBySessionId: Map<string, string[]>
  onStart?: ((options: DshSessionOptions) => void | Promise<void>) | undefined
  defaultBehavior?: FakePromptHandler | undefined
  setBehavior(roleId: string, handler: FakePromptHandler | undefined): void
  waitUntil(predicate: () => boolean, timeoutMs?: number): Promise<void>
}

class FakeEventQueue implements AsyncIterable<DshSessionEvent> {
  private readonly items: DshSessionEvent[] = []
  private readonly waiters: Array<(result: IteratorResult<DshSessionEvent>) => void> = []
  private closed = false

  push(item: DshSessionEvent): void {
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

  [Symbol.asyncIterator](): AsyncIterator<DshSessionEvent> {
    return {
      next: (): Promise<IteratorResult<DshSessionEvent>> => {
        const item = this.items.shift()
        if (item !== undefined) return Promise.resolve({ value: item, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((resolve) => {
          this.waiters.push(resolve)
        })
      },
      return: (): Promise<IteratorResult<DshSessionEvent>> => {
        this.close()
        return Promise.resolve({ value: undefined as never, done: true })
      },
    }
  }
}

interface ActivePromptState {
  reject: (error: Error) => void
}

export class FakeDshSession implements DshSessionLike {
  readonly sessionId: string
  readonly roleId: string
  readonly patchPath: string | undefined = undefined
  readonly options: DshSessionOptions
  readonly runtime: FakeDshRuntime & {
    recordPrompt(session: FakeDshSession, input: string): number
  }
  readonly prompts: string[] = []
  readonly steeredInputs: string[] = []
  readonly permissionModes: string[] = []
  readonly workingDirChanges: string[] = []
  workingDirectory: string
  startCount = 0
  closeCount = 0
  cancelCount = 0
  private readonly queue = new FakeEventQueue()
  private started = false
  private closed = false
  private active: ActivePromptState | undefined

  constructor(options: DshSessionOptions, runtime: FakeDshRuntime & { recordPrompt(session: FakeDshSession, input: string): number }) {
    this.options = options
    this.runtime = runtime
    this.sessionId = options.sessionId ?? `fake-${options.roleId}`
    this.roleId = options.roleId
    this.workingDirectory = options.workspace
  }

  get isClosed(): boolean {
    return this.closed
  }

  events(): AsyncIterable<DshSessionEvent> {
    return this.queue
  }

  async start(): Promise<void> {
    if (this.closed) throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session is closed')
    if (this.started) return
    this.startCount += 1
    if (this.runtime.onStart !== undefined) await this.runtime.onStart(this.options)
    this.started = true
    this.queue.push({ type: 'status', state: 'running' })
  }

  async prompt(input: string, options: DshPromptOptions = {}): Promise<DshPromptResult> {
    if (this.closed) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session is closed')
    }
    if (!this.started) await this.start()
    if (this.active !== undefined) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_INVALID_STATE, 'Session already has an active prompt')
    }
    if (options.signal?.aborted === true) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_ABORTED, 'Prompt aborted')
    }
    const attempt = this.runtime.recordPrompt(this, input)
    this.prompts.push(input)

    const behavior = this.runtime.behaviors[this.roleId] ?? this.runtime.defaultBehavior
    const abortError = (): DshSessionError =>
      new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_ABORTED, 'Prompt aborted')
    const rejectOnAbort = (): void => {
      if (this.active !== undefined) {
        this.closed = true
        this.queue.close()
        this.active.reject(abortError())
      }
    }
    options.signal?.addEventListener('abort', rejectOnAbort, { once: true })

    const result = await new Promise<FakePromptResult>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        options.signal?.removeEventListener('abort', rejectOnAbort)
      }
      const settleResolve = (value: FakePromptResult): void => {
        if (settled) return
        settled = true
        cleanup()
        this.active = undefined
        resolve(value)
      }
      const settleReject = (error: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        this.active = undefined
        reject(error)
      }
      this.active = { reject: settleReject }
      if (options.signal?.aborted === true) {
        settleReject(abortError())
        return
      }
      if (behavior === undefined) {
        settleResolve({ text: `[fake:${this.roleId}] ${input}` })
        return
      }
      Promise.resolve()
        .then(() =>
          behavior({
            options: this.options,
            session: this,
            input,
            attempt,
            emit: (event) => {
              this.queue.push(event)
            },
            signal: options.signal,
          }),
        )
        .then(
          (value) => settleResolve(value),
          (error: unknown) => settleReject(error instanceof Error ? error : new Error(String(error))),
        )
    })

    if (this.closed) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session closed')
    }
    this.queue.push({ type: 'status', state: 'completed' })
    return {
      status: 'completed',
      text: result?.text ?? '',
      ...(result?.artifacts !== undefined ? { artifacts: [...result.artifacts] } : {}),
    }
  }

  async steer(input: string): Promise<{ readonly messageId?: string }> {
    if (this.closed) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session is closed')
    }
    if (this.active === undefined) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_INVALID_STATE, 'No active prompt to steer')
    }
    this.steeredInputs.push(input)
    return { messageId: `steer-${this.steeredInputs.length}` }
  }

  async setPermissionMode(preset: string): Promise<void> {
    this.permissionModes.push(preset)
  }

  async getWorkingDirectory(): Promise<string> {
    return this.workingDirectory
  }

  async setWorkingDirectory(path: string): Promise<string> {
    this.workingDirectory = path
    this.workingDirChanges.push(path)
    return path
  }

  async cancel(reason?: string): Promise<void> {
    this.cancelCount += 1
    const active = this.active
    this.active = undefined
    this.closed = true
    this.queue.close()
    active?.reject(new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CANCELLED, reason ?? 'Session cancelled'))
  }

  async close(): Promise<void> {
    this.closeCount += 1
    const active = this.active
    this.active = undefined
    this.closed = true
    this.queue.close()
    active?.reject(new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session closed'))
  }

  /** Simulate an unexpected dsh process exit (no graceful close). */
  simulateExit(): void {
    const active = this.active
    this.active = undefined
    this.closed = true
    this.queue.close()
    active?.reject(
      new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_PROCESS_EXITED,
        'dsh 进程退出（code=1, signal=null）',
        { details: { exitCode: 1, signal: null } },
      ),
    )
  }
}

export function createFakeDshRuntime(initial: {
  readonly behaviors?: Record<string, FakePromptHandler>
  readonly defaultBehavior?: FakePromptHandler
  readonly onStart?: (options: DshSessionOptions) => void | Promise<void>
} = {}): FakeDshRuntime {
  const optionsLog: DshSessionOptions[] = []
  const sessions: FakeDshSession[] = []
  const behaviors: Record<string, FakePromptHandler | undefined> = { ...(initial.behaviors ?? {}) }
  const historyBySessionId = new Map<string, string[]>()
  const attemptsBySessionId = new Map<string, number>()

  const runtime: FakeDshRuntime & { recordPrompt(session: FakeDshSession, input: string): number } = {
    optionsLog,
    sessions,
    behaviors,
    historyBySessionId,
    onStart: initial.onStart,
    defaultBehavior: initial.defaultBehavior,
    setBehavior(roleId, handler) {
      behaviors[roleId] = handler
    },
    recordPrompt(session, input) {
      const history = historyBySessionId.get(session.sessionId) ?? []
      history.push(input)
      historyBySessionId.set(session.sessionId, history)
      const attempt = (attemptsBySessionId.get(session.sessionId) ?? 0) + 1
      attemptsBySessionId.set(session.sessionId, attempt)
      return attempt
    },
    async waitUntil(predicate, timeoutMs = 3_000) {
      const deadline = Date.now() + timeoutMs
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    },
    factory(options: DshSessionOptions): DshSessionLike {
      optionsLog.push(options)
      const session = new FakeDshSession(options, runtime)
      sessions.push(session)
      return session
    },
  }
  return runtime
}

export interface McpToolCallOutcome {
  readonly status: number
  readonly isError: boolean
  readonly content: string[]
  readonly structured: any
  readonly raw: any
}

/**
 * Simulate dsh-mcp-client calling ast_delegate over loopback HTTP using the
 * CEO launch options (delegateMcp URL + credential env). Never logs the token.
 */
export async function callAstDelegate(options: DshSessionOptions, args: unknown): Promise<McpToolCallOutcome> {
  const mcp = options.delegateMcp
  if (mcp === undefined || mcp.url === undefined || mcp.url.trim().length === 0) {
    throw new Error('CEO session options have no delegateMcp url')
  }
  const token = options.env?.AST_DELEGATE_TOKEN ?? mcp.env?.AST_DELEGATE_TOKEN
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('CEO session options have no AST_DELEGATE_TOKEN env')
  }
  const response = await fetch(mcp.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ast_delegate', arguments: args },
    }),
  })
  const raw = (await response.json()) as {
    result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean }
    error?: unknown
  }
  const content = (raw.result?.content ?? [])
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text.length > 0)
  let structured: any
  try {
    structured = content.length > 1 ? JSON.parse(content[content.length - 1] ?? '{}') : undefined
  } catch {
    structured = undefined
  }
  return {
    status: response.status,
    isError: raw.result?.isError === true,
    content,
    structured,
    raw,
  }
}
