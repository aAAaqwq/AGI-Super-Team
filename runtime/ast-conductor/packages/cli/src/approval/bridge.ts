import {
  AST_ERROR_CODES,
  type Receipt,
  type RuntimeManifest,
} from '@ast/contracts'
import {
  ApprovalGate,
  mergeApprovalsIntoReceipt,
  type ApprovalOutcome,
  type ApprovalPromptHandler,
  type ApprovalRecord,
  type ApprovalRequestInput,
} from '@ast/conductor/approval'
import type { RunStore } from '@ast/conductor/run/store'
import {
  ExecutorAdapterError,
  type ExecutorAdapter,
  type ExecutorEvent,
  type ExecutorPromptOptions,
  type ExecutorPromptResult,
  type ExecutorSession,
  type ExecutorSessionInput,
} from '@ast/executors'
import type { DshApprovalHandler } from '@ast/runtime-dsh/session'

/**
 * CLI-side approval wiring:
 * - `ApprovalBroker` adapts the conductor `ApprovalGate` to both the dsh
 *   `approvalRequests` bridge and scripted mock approvals, keeping one record
 *   list per run and merging decisions into the persisted receipt.
 * - `ApprovalScriptedExecutor` asks for approval before a scripted role runs,
 *   so `--mock --mock-approval deploy` exercises the same fail-closed path
 *   offline without a real model/dsh process.
 */

export interface ApprovalBrokerOptions {
  readonly manifest: Pick<RuntimeManifest, 'policy'>
  readonly timeoutMs?: number
  readonly clock?: () => Date
  readonly runStore?: RunStore
}

export type ApprovalDecisionListener = (record: ApprovalRecord) => void

const failClosedPrompt: ApprovalPromptHandler = async () => ({
  granted: false,
  note: '无交互审批通道（fail-closed）',
})

export class ApprovalBroker {
  readonly gate: ApprovalGate
  private promptHandler: ApprovalPromptHandler | undefined
  private activeRunId: string | undefined
  private decisionListener: ApprovalDecisionListener | undefined
  private readonly runStore: RunStore | undefined

  constructor(options: ApprovalBrokerOptions) {
    this.gate = new ApprovalGate({
      manifest: options.manifest,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      onRecord: (record) => {
        try {
          this.decisionListener?.(record)
        } catch {
          // UI listener failures must not alter a recorded decision.
        }
      },
    })
    this.runStore = options.runStore
  }

  get currentRunId(): string | undefined {
    return this.activeRunId
  }

  setPromptHandler(handler: ApprovalPromptHandler | undefined): void {
    this.promptHandler = handler
  }

  setDecisionListener(listener: ApprovalDecisionListener | undefined): void {
    this.decisionListener = listener
  }

  beginRun(runId: string): void {
    this.activeRunId = runId
  }

  endRun(runId: string): void {
    if (this.activeRunId === runId) this.activeRunId = undefined
  }

  /** Used directly as `DshExecutor` `approvalHandler` (approvalRequests bridge). */
  readonly approvalHandler: DshApprovalHandler = async (request, context) => {
    return this.requestApproval(
      {
        sessionId: request.sessionId,
        toolName: request.toolName,
        action: request.toolName,
        ...(request.reason !== undefined ? { reason: request.reason } : {}),
        irreversible: true,
      },
      context.signal,
    )
  }

  async requestApproval(
    input: Omit<ApprovalRequestInput, 'runId'>,
    signal?: AbortSignal,
  ): Promise<ApprovalOutcome> {
    const prompt = this.promptHandler ?? failClosedPrompt
    const request: ApprovalRequestInput = {
      ...input,
      ...(this.activeRunId !== undefined ? { runId: this.activeRunId } : {}),
    }
    return this.gate.request(request, prompt, signal)
  }

  recordsForRun(runId: string): ApprovalRecord[] {
    return this.gate.recordsForRun(runId)
  }

  get allRecords(): ReadonlyArray<ApprovalRecord> {
    return this.gate.allRecords
  }

  cancelPending(): void {
    this.gate.cancelPending()
  }

  /**
   * Merge this run's approval records into its receipt and persist it. Returns
   * the receipt unchanged when no approval happened for the run.
   */
  async finalizeReceipt(runId: string, receipt: Receipt): Promise<Receipt> {
    const records = this.recordsForRun(runId)
    if (records.length === 0) return receipt
    if (receipt.run_id !== runId) throw new Error('Approval receipt run mismatch')
    const merged = mergeApprovalsIntoReceipt(receipt, records)
    if (merged.approvals.length === receipt.approvals.length) return receipt
    if (this.runStore === undefined) return merged
    return this.runStore.writeReceipt(runId, merged)
  }
}

export interface ScriptedApprovalTrigger {
  readonly role?: string
  readonly action: string
  readonly toolName?: string
  readonly reason?: string
  readonly irreversible?: boolean
}

export interface ApprovalScriptedExecutorOptions {
  readonly broker: ApprovalBroker
  readonly triggers: ReadonlyArray<ScriptedApprovalTrigger>
}

/** Wraps an ExecutorAdapter and requests approval before a matched role's prompt. */
export class ApprovalScriptedExecutor implements ExecutorAdapter {
  readonly id: string
  readonly capabilities: ExecutorAdapter['capabilities']
  private readonly inner: ExecutorAdapter
  private readonly broker: ApprovalBroker
  private readonly triggers: ReadonlyArray<ScriptedApprovalTrigger>
  private readonly usedByRun = new Map<string, Set<number>>()

  constructor(inner: ExecutorAdapter, options: ApprovalScriptedExecutorOptions) {
    this.inner = inner
    this.id = `${inner.id}+approval-scripted`
    this.capabilities = { ...inner.capabilities, approval: true }
    this.broker = options.broker
    this.triggers = options.triggers
  }

  createSession(input: ExecutorSessionInput): Promise<ExecutorSession> {
    return this.inner.createSession(input)
  }

  events(session: ExecutorSession): AsyncIterable<ExecutorEvent> {
    return this.inner.events(session)
  }

  cancel(session: ExecutorSession, reason?: string): Promise<void> {
    return this.inner.cancel(session, reason)
  }

  close(session: ExecutorSession): Promise<void> {
    return this.inner.close(session)
  }

  async prompt(
    session: ExecutorSession,
    text: string,
    options?: ExecutorPromptOptions,
  ): Promise<ExecutorPromptResult> {
    for (const trigger of this.takeTriggers(session.role)) {
      const outcome = await this.broker.requestApproval(
        {
          sessionId: session.id,
          role: session.role,
          action: trigger.action,
          toolName: trigger.toolName ?? trigger.action,
          ...(trigger.reason !== undefined ? { reason: trigger.reason } : {}),
          irreversible: trigger.irreversible ?? true,
        },
        options?.signal,
      )
      if (outcome !== 'granted') {
        const detail =
          outcome === 'cancelled'
            ? '审批超时或取消，按拒绝处理（fail-closed）'
            : `人工拒绝执行：${trigger.action}`
        throw new ExecutorAdapterError(AST_ERROR_CODES.AST_POLICY_DENIED, detail, {
          details: { approvalAction: trigger.action, outcome },
        })
      }
    }
    return this.inner.prompt(session, text, options)
  }

  private takeTriggers(role: string): ScriptedApprovalTrigger[] {
    const runKey = this.broker.currentRunId ?? '(default)'
    let used = this.usedByRun.get(runKey)
    if (used === undefined) {
      used = new Set<number>()
      this.usedByRun.set(runKey, used)
    }
    const selected: ScriptedApprovalTrigger[] = []
    for (let index = 0; index < this.triggers.length; index += 1) {
      if (used.has(index)) continue
      const trigger = this.triggers[index]
      if (trigger === undefined) continue
      if (trigger.role !== undefined && trigger.role !== role) continue
      used.add(index)
      selected.push(trigger)
    }
    return selected
  }
}
