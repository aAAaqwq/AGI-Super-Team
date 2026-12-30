import type { Receipt, RuntimeManifest, TaskPacket } from '@ast/contracts'
import type { ConductorEvent } from '../api/events.js'
import {
  buildDelegateToolResult,
  delegateToolErrorResult,
  delegateValidationErrorResult,
  unexpectedDelegateError,
  type AstDelegateStructuredResult,
  type DelegateToolResult,
} from '../delegate/result.js'
import { validateAstDelegateArguments } from '../delegate/schema.js'
import { createRunId } from '../run/errors.js'
import type { ReceiptGovernor } from '../run/receipt.js'
import type { SessionPool } from './session-pool.js'
import { SessionPoolExecutor } from './session-pool-executor.js'
import {
  asReceiptStatus,
  normalizeChatFailure,
  normalizeGovernor,
  uniqueStrings,
  waitForChildren,
  type ActiveChatTurn,
} from './turn-state.js'
import type { ChatTurnDelegation, DecisionRunResult, ExecuteDecisionInput } from './types.js'

export interface DelegateTurnDeps {
  readonly manifest: RuntimeManifest
  readonly pool: SessionPool
  readonly chatId: string
  readonly executeDecision: (input: ExecuteDecisionInput) => Promise<DecisionRunResult>
}

export async function runDelegateToolCall(
  deps: DelegateTurnDeps,
  turn: ActiveChatTurn,
  rawArgs: unknown,
): Promise<DelegateToolResult> {
  const coordinator = deps.manifest.hierarchy.coordinator
  if (turn.agent !== coordinator) {
    return delegateToolErrorResult(
      'AST_DELEGATION_FORBIDDEN',
      `ast_delegate 只供协调者 ${coordinator} 使用（当前角色 ${turn.agent}）`,
    )
  }
  if (turn.cancelled || turn.linked.signal.aborted) {
    return delegateToolErrorResult('AST_EXECUTOR_CANCELLED', '回合已取消，本次委派未执行')
  }

  const validation = validateAstDelegateArguments(deps.manifest, rawArgs)
  if (!validation.ok) {
    return delegateValidationErrorResult(validation.message, validation.code, validation.errors)
  }
  const { args, decision, teamSize } = validation
  const childRunId = createRunId()
  const childController = new AbortController()
  const onTurnAbort = (): void => {
    if (!childController.signal.aborted) {
      childController.abort(new Error(turn.cancelReason ?? 'Chat turn cancelled'))
    }
  }
  turn.linked.signal.addEventListener('abort', onTurnAbort, { once: true })
  if (turn.linked.signal.aborted) onTurnAbort()

  try {
    turn.recorder.emit((base) => ({
      ...base,
      type: 'delegation.started',
      childRunId,
      fromRole: turn.agent as TaskPacket['role'],
      primary: args.primary as TaskPacket['role'],
      supporting: [...args.supporting] as TaskPacket['role'][],
      children: [args.primary, ...args.supporting] as TaskPacket['role'][],
      brief: args.brief,
      intent: args.intent ?? decision.intent,
      assumption: args.assumption,
      teamSize,
    }))
  } catch (error) {
    turn.linked.signal.removeEventListener('abort', onTurnAbort)
    return unexpectedDelegateError(error)
  }

  turn.children.push(childRunId)
  for (const role of [args.primary, ...args.supporting]) turn.agents.add(role)

  const executor = new SessionPoolExecutor({
    pool: deps.pool,
    chatId: deps.chatId,
    workspace: turn.workspace,
  })
  const execution = deps.executeDecision({
    runId: childRunId,
    decision,
    goal: args.brief,
    parentRunId: turn.runId,
    workspace: turn.workspace,
    signal: childController.signal,
    ...(deps.pool.delegateMcpTimeouts.childRunTimeoutMs !== undefined
      ? { timeoutMs: deps.pool.delegateMcpTimeouts.childRunTimeoutMs }
      : {}),
    executor,
    onEvent: (event) => {
      if (event.type === 'plan') executor.observePlan(event.plan, args.complexity)
      forwardChildEvent(turn, childRunId, event)
    },
  })

  const tracked = (async (): Promise<DelegateToolResult> => {
    try {
      const result = await execution
      return recordDelegationResult(turn, childRunId, args.primary, args.supporting, result)
    } catch (error) {
      const failure = normalizeChatFailure(error)
      const roles = uniqueStrings([args.primary, ...args.supporting])
      emitDelegationFinished(turn, {
        childRunId,
        primary: args.primary,
        supporting: args.supporting,
        roles,
        status: 'failed',
        receiptStatus: 'failed',
        governor: null,
        error: { code: failure.code, message: failure.message },
        summary: `${failure.message} [${failure.code}]`,
      })
      return unexpectedDelegateError(error)
    }
  })()
  turn.childRuns.set(childRunId, {
    controller: childController,
    promise: tracked.then(
      () => undefined,
      () => undefined,
    ),
  })
  try {
    return await tracked
  } finally {
    turn.childRuns.delete(childRunId)
    turn.linked.signal.removeEventListener('abort', onTurnAbort)
  }
}

export function forwardChildEvent(turn: ActiveChatTurn, childRunId: string, event: ConductorEvent): void {
  if (event.type === 'task.status') {
    turn.agents.add(event.role)
    try {
      turn.recorder.emit((base) => ({
        ...base,
        type: 'task.status',
        taskId: event.taskId,
        role: event.role,
        status: event.status,
        ...(event.wave !== undefined ? { wave: event.wave } : {}),
        ...(event.sessionId !== undefined ? { sessionId: event.sessionId } : {}),
        ...(event.error !== undefined ? { error: event.error } : {}),
        childRunId,
      }))
    } catch {
      // Parent turn may be shutting down; child events are best-effort.
    }
    return
  }
  if (event.type === 'tool') {
    try {
      turn.recorder.emit((base) => ({
        ...base,
        type: 'tool',
        taskId: event.taskId,
        role: event.role,
        name: event.name,
        phase: event.phase,
        ...(event.input !== undefined ? { input: event.input } : {}),
        ...(event.output !== undefined ? { output: event.output } : {}),
        ...(event.error !== undefined ? { error: event.error } : {}),
        childRunId,
      }))
    } catch {
      // Best-effort parent visibility.
    }
  }
}

export function recordDelegationResult(
  turn: ActiveChatTurn,
  childRunId: string,
  primary: string,
  supporting: readonly string[],
  result: DecisionRunResult,
): DelegateToolResult {
  const toolResult = buildDelegateToolResult({ parentRunId: turn.runId, result })
  const structured = toolResult.structured as AstDelegateStructuredResult
  const roles = uniqueStrings([
    structured.primary,
    ...structured.supporting,
    ...structured.agents,
    ...structured.tasks.map((task) => task.role),
  ])
  for (const role of roles) turn.agents.add(role)
  const status = structured.status
  const receiptStatus = asReceiptStatus(structured.receipt?.status ?? 'failed')
  const governor = normalizeGovernor(structured.governor)
  const error = structured.failure
  const summary =
    status === 'succeeded'
      ? `子 run ${childRunId} 完成（回执 ${receiptStatus}）`
      : `${error?.message ?? '子 run 未成功'} [${error?.code ?? 'AST_EXECUTOR_FAILED'}]`
  emitDelegationFinished(turn, {
    childRunId,
    primary,
    supporting,
    roles,
    status,
    receiptStatus,
    governor,
    error,
    summary,
  })
  return toolResult
}

export function emitDelegationFinished(
  turn: ActiveChatTurn,
  data: {
    readonly childRunId: string
    readonly primary: string
    readonly supporting: readonly string[]
    readonly roles: readonly string[]
    readonly status: 'succeeded' | 'failed' | 'cancelled'
    readonly receiptStatus: Receipt['status']
    readonly governor: ReceiptGovernor | null
    readonly error: { readonly code: string; readonly message: string } | null
    readonly summary: string
  },
): void {
  const delegation: ChatTurnDelegation = {
    childRunId: data.childRunId,
    status: data.status,
    receiptStatus: data.receiptStatus,
    primary: data.primary,
    supporting: [...data.supporting],
    roles: [...data.roles],
    governor: data.governor,
    error: data.error,
  }
  turn.delegations.set(data.childRunId, delegation)
  try {
    turn.recorder.emit((base) => ({
      ...base,
      type: 'delegation.finished',
      childRunId: data.childRunId,
      fromRole: turn.agent as TaskPacket['role'],
      primary: data.primary as TaskPacket['role'],
      supporting: [...data.supporting] as TaskPacket['role'][],
      children: [...data.roles] as TaskPacket['role'][],
      status: data.status,
      receiptStatus: data.receiptStatus,
      governor: data.governor,
      error: data.error,
      summary: data.summary,
    }))
  } catch {
    // Parent turn may already be terminal; delegation record is still kept for the receipt.
  }
}

export { waitForChildren }
