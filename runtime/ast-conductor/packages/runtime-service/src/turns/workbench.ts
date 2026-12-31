import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { visibleHistory } from './history.js'
import { hashCanonicalJson } from '@ast/contracts'
import { TurnSubmitBodySchema, TurnSubmitMetadataSchema, type PublicRunEvent } from '@ast/contracts/service'
import type { ChatTurnHandle, ChatTurnResult, Conductor } from '@ast/conductor'
import { SessionStore, type ChatSession, type ChatRunRecord } from '@ast/conductor/sessions'
import { ServiceFault, type Host } from '../host/owner.js'
import { projectReceipt } from './receipt.js'
import { projectError, projectTurnEvent } from './project-event.js'
import { activeRoute, type ModelDirectory } from '../models/directory.js'

const WORKSPACE = 'default'
const OWNER = 'local'
const MAX_MESSAGE_BYTES = 16_384

type Active = { readonly handle: ChatTurnHandle; readonly done: Promise<void> }

export class Workbench {
  private readonly fixedScope = randomUUID()
  private readonly sessions: SessionStore
  private active: Active | undefined
  private stopping = false
  private faulted = false

  constructor(private readonly host: Host, private readonly conductor: Conductor,
    private readonly model: string, private readonly coordinator: string, private readonly models?: ModelDirectory) {
    this.sessions = new SessionStore(join(host.root, 'chats'))
  }

  catalog() {
    return this.models?.catalog() ?? { revision: 'fixed', defaultRef: this.model,
      choices: [{ ref: this.model, provider: 'AST', model: this.model }] }
  }

  private scope(selection: string | null) {
    if (!this.models) return this.fixedScope
    const { revision, defaultRef } = this.models.catalog()
    return hashCanonicalJson([revision, selection ?? defaultRef, this.coordinator])
  }

  submit(raw: unknown, metadata: unknown) {
    if (this.stopping || this.faulted) throw new ServiceFault('AST_SERVICE_UNAVAILABLE', 503)
    const input = TurnSubmitBodySchema.parse(raw)
    const { idempotencyKey } = TurnSubmitMetadataSchema.parse(metadata)
    if (input.workspaceId !== WORKSPACE || (!this.models && input.model && input.model !== this.model) ||
      (input.role && input.role !== this.coordinator)) throw new ServiceFault('AST_POLICY_DENIED', 403)
    if (Buffer.byteLength(input.message) > MAX_MESSAGE_BYTES) throw new ServiceFault('AST_MESSAGE_TOO_LONG', 413)
    const intent = { principal: OWNER, workspaceId: WORKSPACE, key: idempotencyKey, digest: hashCanonicalJson(input) }
    // A changed default must not turn a replay into a new dispatch.
    const prior = this.host.previous(intent)
    if (prior?.kind === 'existing') return { runId: prior.runId, chatId: prior.chatId }
    if (prior) throw new ServiceFault('AST_DISPATCH_UNKNOWN', 409)
    if (input.chatId && !this.sessions.exists(input.chatId)) throw new ServiceFault('AST_SESSION_NOT_FOUND', 404)
    const session = input.chatId ? this.sessions.load(input.chatId).session : this.sessions.create({ mode: 'live' })
    const selection = input.model === undefined ? session.model ?? null : input.model
    const route = this.models?.resolve(selection, input.revision)
    const mode = input.intent ?? 'assignment'
    const contextScope = this.scope(selection)
    const history = visibleHistory(session, input.contextRunId, contextScope)
    const claim = this.host.claim(intent, !!this.active)
    if (claim.kind !== 'new') throw new ServiceFault('AST_DISPATCH_UNKNOWN', 409)
    const launch = () => this.conductor.chatTurn({ chatId: session.id, message: input.message,
      agent: this.coordinator, model: route?.model ?? this.model, agentSessions: session.agentSessions ?? {}, timeoutMs: 90_000 })
    let handle: ChatTurnHandle
    try {
      handle = activeRoute.run({ route, history, intent: mode }, launch)
    } catch {
      // Once handed off, the absence of a handle is not proof that execution never started.
      throw new ServiceFault('AST_DISPATCH_UNKNOWN', 409)
    }
    const run: ChatRunRecord = { runId: handle.runId, goal: input.message, status: 'running',
      intent: mode, contextScope, ...(input.contextRunId ? { contextRunId: input.contextRunId } : {}),
      modelLabel: route?.label ?? this.model, startedAt: new Date().toISOString(), mode: session.mode, agent: this.coordinator }
    try {
      this.host.attach(claim.id, session.id, handle.runId)
      const { model: _old, ...base } = session
      const started = this.sessions.save({ ...base, ...(selection ? { model: selection } : {}), updatedAt: run.startedAt, runs: [...session.runs, run],
        messages: [...session.messages, { id: claim.id, role: 'user', text: input.message, at: run.startedAt, runId: run.runId }] })
      this.active = { handle, done: this.settle(handle, started, run) }
      return { runId: run.runId, chatId: session.id }
    } catch (error) {
      this.faulted = true
      handle.cancel('Admission failed')
      throw error
    }
  }

  private async settle(handle: ChatTurnHandle, session: ChatSession, run: ChatRunRecord) {
    try {
      const result: ChatTurnResult | null = await handle.result.catch(() => null)
      const receipt = result?.receipt ?? await this.conductor.getReceipt(handle.runId)
      if (!receipt) throw new ServiceFault('AST_DISPATCH_UNKNOWN', 409)
      const at = receipt.completed_at ?? new Date().toISOString()
      const finished: ChatRunRecord = {
        ...run, finishedAt: at, receiptId: receipt.receipt_id, receiptStatus: receipt.status,
        status: receipt.cancelled ? 'cancelled' : result?.status ?? 'failed',
        ...(result ? { assistantText: result.text, children: result.children } : {}),
        ...(receipt.error ? { error: { code: receipt.error.code, message: '执行未完成' } } : {}),
      }
      const messages = result ? [...session.messages, { role: 'assistant' as const, text: result.text,
        runId: run.runId, id: receipt.receipt_id, at, agent: result.agent }] : session.messages
      this.sessions.save({ ...session, messages, updatedAt: at, runs: [...session.runs.slice(0, -1), finished],
        ...(result ? { agentSessions: result.agentSessions } : {}), ...(result?.usage ? { usage: result.usage } : {}) })
    } catch {
      this.faulted = true
    } finally {
      this.active = undefined
    }
  }

  async wait(id?: string) {
    const active = this.active
    if (active && (id === undefined || active.handle.runId === id)) await active.done
    if (this.faulted) throw new ServiceFault('AST_DISPATCH_UNKNOWN', 409)
  }

  cancel(id: string) {
    if (this.active?.handle.runId !== id) throw new ServiceFault('AST_RUN_NOT_FOUND', 404)
    this.active.handle.cancel('Cancelled')
  }

  private view(session: ChatSession, run: ChatRunRecord) {
    const stale = run.status === 'running' && this.active?.handle.runId !== run.runId
    return { chatId: session.id, selection: session.model ?? null, modelLabel: run.modelLabel,
      agent: run.agent, intent: run.intent, contextReady: run.status === 'succeeded' && !!run.assistantText &&
        run.contextScope === this.scope(session.model ?? null),
      runId: run.runId, goal: run.goal, status: stale ? 'interrupted' as const : run.status,
      startedAt: run.startedAt, receiptStatus: run.receiptStatus ?? null,
      error: run.error && projectError(run.error).code, text: run.assistantText ?? '' }
  }

  list(onCorrupt?: () => void) {
    return Array.from(this.sessions.readSessions(onCorrupt), session =>
      session.runs.map(run => this.view(session, run)))
      .flat().sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }

  private admittedRun(id: string) {
    const chatId = this.host.chatFor(OWNER, WORKSPACE, id)
    const { session } = this.sessions.load(chatId)
    const run = session.runs.find(item => item.runId === id)
    if (!run) throw new ServiceFault('AST_DISPATCH_UNKNOWN', 409)
    return { session, run }
  }

  snapshot(id: string) {
    const { session, run } = this.admittedRun(id)
    return this.view(session, run)
  }

  async receipt(id: string) {
    const { session, run } = this.admittedRun(id)
    if (!run.receiptId) throw new ServiceFault('AST_RECEIPT_UNAVAILABLE', 409)
    return projectReceipt(this.view(session, run), run.receiptId, await this.conductor.getReceipt(id))
  }

  async *stream(id: string, cursor: number): AsyncGenerator<PublicRunEvent, void> {
    if (this.snapshot(id).status === 'interrupted') throw new ServiceFault('AST_DISPATCH_UNKNOWN', 409)
    for await (const event of this.conductor.turnEvents(id)) {
      if (event.seq <= cursor) continue
      if (event.type === 'receipt') await this.wait(id)
      const view = projectTurnEvent(event)
      if (view) yield view
    }
  }

  async close() {
    if (this.stopping) return
    this.stopping = true
    const active = this.active
    active?.handle.cancel('Service stopping')
    await active?.done
    await this.conductor.shutdown()
    this.host.close()
  }
}
