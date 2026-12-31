import type { ChatTurnEvent } from '@ast/conductor'
import type {
  PublicError,
  PublicErrorCategory,
  PublicRunEvent,
  PublicRunStatus,
  PublicRunTerminal,
} from '@ast/contracts/service'

const RUN_STATUS = {
  created: 'queued', routed: 'running', planned: 'running', chatting: 'running',
  running: 'running', review: 'running', done: 'succeeded', failed: 'failed',
} as const satisfies Record<ChatTurnEvent['state'], PublicRunStatus>

// Unknown provider strings must never become client-visible identifiers or change the outcome.
const ERROR_CATEGORIES: ReadonlyMap<string, PublicErrorCategory> = new Map([
  ['AST_SCHEMA_INVALID', 'validation'],
  ['AST_MODEL_CREDENTIAL', 'permission'],
  ['AST_MODEL_UNAVAILABLE', 'unavailable'],
  ['AST_POLICY_DENIED', 'permission'],
  ['AST_APPROVAL_REQUIRED', 'approval'],
  ['AST_EXECUTOR_CANCELLED', 'cancelled'],
  ['AST_DSH_CANCELLED', 'cancelled'],
  ['AST_DSH_ABORTED', 'cancelled'],
  ['AST_DSH_TIMEOUT', 'timeout'],
  ['AST_DSH_RPC_TIMEOUT', 'timeout'],
  ['AST_DSH_PROCESS_EXITED', 'unavailable'],
  ['AST_DSH_RESUME_FAILED', 'unavailable'],
  ['AST_DSH_MISSING', 'unavailable'],
  ['AST_DSH_TURN_ERROR', 'execution'],
])

export function projectError({ code }: { readonly code: string }): PublicError {
  const category = ERROR_CATEGORIES.get(code)
  return category ? { category, code } : { category: 'unknown' }
}

export function projectTurnTerminal(event: ChatTurnEvent): PublicRunTerminal | null {
  if (event.type !== 'receipt') return null
  const { receipt, runId, seq } = event
  const succeeded = event.state === 'done' && receipt.status !== 'failed'
  return {
    runId,
    seq,
    status: receipt.cancelled ? 'cancelled' : succeeded ? 'succeeded' : 'failed',
    receiptStatus: receipt.status,
    ...(receipt.parent_run_id === undefined ? {} : { parentRunId: receipt.parent_run_id }),
    ...(receipt.children === undefined ? {} : { children: [...receipt.children] }),
    ...(receipt.error ? { error: projectError(receipt.error) } : {}),
  }
}

function delegation(event: Extract<ChatTurnEvent, { type: 'delegation.started' | 'delegation.finished' }>) {
  return {
    childRunId: event.childRunId,
    fromRole: event.fromRole,
    primary: event.primary,
    supporting: [...event.supporting],
    children: [...event.children],
  }
}

export function projectTurnEvent(event: ChatTurnEvent): PublicRunEvent | null {
  const { runId, seq, at } = event
  const status = RUN_STATUS[event.state]
  const base = { runId, seq, at, status }
  switch (event.type) {
    case 'chat.turn.started':
      return { ...base, type: 'turn.started', chatId: event.chatId, role: event.agent }
    case 'task.status':
      return { ...base, type: event.type, taskId: event.taskId, role: event.role,
        taskStatus: event.status, wave: event.wave, childRunId: event.childRunId }
    case 'text':
      return { ...base, type: event.type, taskId: event.taskId, role: event.role, text: event.text }
    case 'tool':
      return { ...base, type: event.type, taskId: event.taskId, role: event.role,
        name: event.name, phase: event.phase, childRunId: event.childRunId }
    case 'delegation.started':
      return { ...base, type: event.type, ...delegation(event), teamSize: event.teamSize }
    case 'delegation.finished':
      return { ...base, type: event.type, ...delegation(event), childStatus: event.status,
        childReceiptStatus: event.receiptStatus, ...(event.error ? { error: projectError(event.error) } : {}) }
    case 'artifact':
      return { ...base, type: event.type, taskId: event.taskId, role: event.role, name: event.name,
        ...(event.sha256 && /^[a-f0-9]{64}$/i.test(event.sha256) ? { sha256: event.sha256 } : {}) }
    case 'error': {
      const error = projectError(event)
      return { ...base, type: event.type, error, status: error.category === 'cancelled' ? 'cancelled' : status,
        ...(event.taskId ? { taskId: event.taskId } : {}), ...(event.role ? { role: event.role } : {}) }
    }
    case 'receipt': {
      const terminal = projectTurnTerminal(event)
      return terminal && { ...terminal, type: 'receipt', at }
    }
    default:
      return null
  }
}
