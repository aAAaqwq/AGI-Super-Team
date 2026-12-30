import type {
  Receipt,
  RoutingDecision,
  TaskPacket,
} from '@ast/contracts'
import type { ExecutorAdapter, ExecutorArtifact, ExecutorErrorInfo } from '@ast/executors'
import type { RunPlan } from '../assembler/assembler.js'
import type { ChatTurnEvent, ConductorEvent } from '../api/events.js'
import type { ConductorReceipt, ReceiptGovernor } from '../run/receipt.js'
import type { RunSummary as SchedulerRunSummary, TaskExecutionStatus } from '../scheduler/scheduler.js'
import type { ChatUsageSnapshot } from './session-pool.js'

/** Per-task outcome exposed by executeDecision and ast_delegate tool results. */
export interface DecisionTaskOutcome {
  readonly taskId: string
  readonly role: TaskPacket['role']
  readonly status: TaskExecutionStatus
  readonly wave: number
  readonly text: string
  readonly artifacts: readonly ExecutorArtifact[]
  readonly sessionId: string | null
  readonly error: ExecutorErrorInfo | null
}

export interface ExecuteDecisionInput {
  /** Explicit decision (from the CEO's ast_delegate call); no model routing happens. */
  readonly decision: RoutingDecision
  /** Task brief for the team. */
  readonly goal: string
  readonly parentRunId?: string
  /** Caller-supplied run id (used for live parent event forwarding); generated when omitted. */
  readonly runId?: string
  readonly kitId?: string
  readonly workspace?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  /** Executor override (e.g. the chat SessionPool adapter); defaults to conductor executor. */
  readonly executor?: ExecutorAdapter
  /** Observer for child-run events (delegation forwarding into the parent turn). */
  readonly onEvent?: (event: ConductorEvent) => void
}

export interface DecisionRunResult {
  readonly runId: string
  readonly routing: RoutingDecision
  readonly parentRunId?: string
  readonly plan?: RunPlan
  readonly summary?: SchedulerRunSummary
  readonly receipt: ConductorReceipt | null
  readonly tasks: readonly DecisionTaskOutcome[]
  readonly children: readonly string[]
  readonly error?: {
    readonly code: string
    readonly message: string
    readonly details?: Readonly<Record<string, unknown>>
  }
}

/** Per-chat map persisted by the CLI as `ChatSession.agentSessions`. */
export type ChatAgentSessions = Readonly<Record<string, string>>

export interface ChatTurnInput {
  readonly chatId: string
  /** Role to talk to; defaults to the manifest coordinator (ceo). */
  readonly agent?: string
  readonly message: string
  /** Visible conversation projection to prepend on role switch. */
  readonly handover?: string
  /** The persisted foreground counters seed a newly opened pool exactly once. */
  readonly priorUsage?: ChatUsageSnapshot
  readonly workspace?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  /** Persisted role -> dsh sessionId mapping restored from the chat session file. */
  readonly agentSessions?: ChatAgentSessions
  /** Per-chat model override (absent = configured default/roleModels). */
  readonly model?: string
  /** Per-chat reasoning effort override (absent = adapter default). */
  readonly reasoningEffort?: string
  /** Per-chat dsh permission preset (absent = dsh default workspace-write). */
  readonly permissionMode?: string
}

export interface ChatTurnDelegation {
  readonly childRunId: string
  readonly status: 'succeeded' | 'failed' | 'cancelled'
  readonly receiptStatus: Receipt['status']
  readonly primary: string
  readonly supporting: readonly string[]
  readonly roles: readonly string[]
  readonly governor: ReceiptGovernor | null
  readonly error: { readonly code: string; readonly message: string } | null
}

export interface ChatTurnResult {
  readonly runId: string
  readonly chatId: string
  readonly agent: string
  readonly status: 'succeeded' | 'failed' | 'cancelled'
  readonly text: string
  readonly receipt: ConductorReceipt
  readonly agents: readonly string[]
  readonly children: readonly string[]
  readonly delegations: readonly ChatTurnDelegation[]
  readonly agentSessions: ChatAgentSessions
  /** In-memory per-role token usage snapshot at turn completion. */
  readonly usage?: ChatUsageSnapshot
}

export interface ChatTurnHandle {
  readonly runId: string
  readonly events: AsyncIterable<ChatTurnEvent>
  readonly result: Promise<ChatTurnResult>
  cancel(reason?: string): void
  /** Queue a follow-up message into this running turn; dsh claims it at the next step. */
  steer?(message: string): Promise<{ readonly messageId?: string }>
}
