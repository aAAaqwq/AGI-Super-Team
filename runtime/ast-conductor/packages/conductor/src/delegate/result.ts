import type { ExecutorArtifact } from '@ast/executors'
import { AST_ERROR_CODES } from '@ast/contracts'
import type { DecisionRunResult } from '../chat/types.js'
import type { AstDelegateValidationIssue } from './schema.js'

export interface DelegateToolResult {
  readonly isError: boolean
  readonly summary: string
  readonly structured: unknown
}

export interface AstDelegateTaskOutput {
  readonly taskId: string
  readonly role: string
  readonly status: string
  readonly output: string
  readonly artifacts: readonly ExecutorArtifact[]
  readonly error: { readonly code: string; readonly message: string } | null
}

export interface AstDelegateStructuredResult {
  readonly ok: boolean
  /** False when execution failed or a required Governor review rejected/pended. */
  readonly passed: boolean
  readonly parentRunId: string
  readonly childRunId: string
  readonly status: 'succeeded' | 'failed' | 'cancelled'
  readonly receipt: { readonly receiptId: string; readonly status: string } | null
  readonly primary: string
  readonly supporting: readonly string[]
  readonly agents: readonly string[]
  readonly tasks: readonly AstDelegateTaskOutput[]
  readonly governor: {
    readonly decision: 'approve' | 'reject' | 'pending'
    readonly reviewer?: string
    readonly rationale?: string
  } | null
  readonly failure: { readonly code: string; readonly message: string } | null
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 1)}…`
}

function uniqueRoles(roles: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const role of roles) {
    if (seen.has(role)) continue
    seen.add(role)
    out.push(role)
  }
  return out
}

function governorLabel(decision: 'approve' | 'reject' | 'pending'): string {
  if (decision === 'approve') return '通过'
  if (decision === 'reject') return '拒绝（未通过复核）'
  return '待定（未通过复核）'
}

/**
 * Build the structured JSON payload plus Markdown summary returned by
 * `ast_delegate`. Complete task outputs live in the JSON block; the summary
 * carries role/status/truncated output, Governor conclusion and failure info.
 */
export function buildDelegateToolResult(input: {
  readonly parentRunId: string
  readonly result: DecisionRunResult
}): DelegateToolResult {
  const { parentRunId, result } = input
  const { receipt } = result
  const summaryStatus = result.summary?.status
  const status: AstDelegateStructuredResult['status'] =
    summaryStatus === 'cancelled'
      ? 'cancelled'
      : summaryStatus === 'succeeded' && result.error === undefined && receipt?.status !== 'failed'
        ? 'succeeded'
        : 'failed'

  const tasks: AstDelegateTaskOutput[] = result.tasks.map((task) => ({
    taskId: task.taskId,
    role: task.role,
    status: task.status,
    output: task.text,
    artifacts: task.artifacts.map((artifact) => ({
      name: artifact.name,
      ...(artifact.path !== undefined ? { path: artifact.path } : {}),
      ...(artifact.sha256 !== undefined ? { sha256: artifact.sha256 } : {}),
      ...(artifact.description !== undefined ? { description: artifact.description } : {}),
    })),
    error: task.error === null ? null : { code: task.error.code, message: task.error.message },
  }))

  const firstTaskFailure = result.tasks.find((task) => task.status !== 'succeeded' && task.error !== null)?.error
  const failure =
    result.error !== undefined
      ? { code: result.error.code, message: result.error.message }
      : firstTaskFailure !== undefined && firstTaskFailure !== null
        ? { code: firstTaskFailure.code, message: firstTaskFailure.message }
        : status === 'cancelled'
          ? { code: 'AST_EXECUTOR_CANCELLED', message: '子 run 已取消' }
          : status === 'failed'
            ? { code: 'AST_EXECUTOR_FAILED', message: '子 run 未成功完成' }
            : null

  const rawGovernor = receipt?.governor
  const governor =
    rawGovernor === undefined || rawGovernor.decision === 'not_required'
      ? null
      : {
          decision: rawGovernor.decision,
          ...(rawGovernor.reviewer !== undefined ? { reviewer: rawGovernor.reviewer } : {}),
          ...(rawGovernor.rationale !== undefined ? { rationale: rawGovernor.rationale } : {}),
        }
  const agents = uniqueRoles(
    receipt?.agents_invoked !== undefined && receipt.agents_invoked.length > 0
      ? receipt.agents_invoked
      : tasks.map((task) => task.role),
  )

  const passed = status === 'succeeded' && (governor === null || governor.decision === 'approve')
  const structured: AstDelegateStructuredResult = {
    ok: status === 'succeeded',
    passed,
    parentRunId,
    childRunId: result.runId,
    status,
    receipt:
      receipt !== null
        ? { receiptId: receipt.receipt_id, status: receipt.status }
        : null,
    primary: result.routing.primary,
    supporting: [...result.routing.supporting],
    agents,
    tasks,
    governor,
    failure,
  }

  const lines: string[] = []
  const rolesText =
    result.routing.supporting.length > 0
      ? `${result.routing.primary} + ${result.routing.supporting.join(' + ')}`
      : result.routing.primary
  lines.push(`委派结果：${rolesText}（子 run ${result.runId}）`)
  lines.push(`- 状态：${status}；回执：${receipt?.status ?? 'unknown'}；参与角色：${agents.join(', ') || '(none)'}`)
  if (tasks.length === 0) {
    lines.push('- 任务：无（子 run 在执行前失败）')
  } else {
    lines.push('- 任务：')
    for (const task of tasks) {
      const errorText = task.error !== null ? `；错误：${task.error.message} [${task.error.code}]` : ''
      const shown = task.output.trim().length > 0 ? `：${truncate(task.output.trim().replace(/\s+/g, ' '), 500)}` : ''
      lines.push(`  - ${task.role}（${task.taskId}）· ${task.status}${shown}${errorText}`)
      if (task.artifacts.length > 0) {
        lines.push(`    产物：${task.artifacts.map((artifact) => artifact.name).join(', ')}`)
      }
    }
  }
  if (governor !== null) {
    lines.push(
      `- Governor：${governor.decision} · ${governorLabel(governor.decision)}${
        governor.rationale !== undefined ? ` — ${truncate(governor.rationale, 300)}` : ''
      }`,
    )
  }
  if (failure !== null) {
    lines.push(`- 失败：${failure.message} [${failure.code}]`)
  }
  lines.push('完整文本输出与产物清单见随附 JSON。')

  return {
    isError: status !== 'succeeded',
    summary: lines.join('\n'),
    structured,
  }
}

/** MCP tool error result for validation failures (no child run is created). */
export function delegateValidationErrorResult(
  message: string,
  code: string,
  errors: readonly AstDelegateValidationIssue[] = [],
): DelegateToolResult {
  const lines = [`委派参数无效：${message} [${code}]`]
  for (const issue of errors) {
    const field = issue.field.length > 0 ? `${issue.field}: ` : ''
    lines.push(`- ${field}${issue.message} [${issue.code}]`)
  }
  lines.push('修正参数后可重新调用 ast_delegate；本次未创建子 run。')
  return {
    isError: true,
    summary: lines.join('\n'),
    structured: {
      ok: false,
      error: { code, message },
      errors: errors.map((issue) => ({ ...issue })),
      createdChildRun: false,
    },
  }
}

/** MCP tool error result for runtime precondition failures. */
export function delegateToolErrorResult(code: string, message: string): DelegateToolResult {
  return {
    isError: true,
    summary: `${message} [${code}]`,
    structured: { ok: false, error: { code, message } },
  }
}

export function unexpectedDelegateError(error: unknown): DelegateToolResult {
  const record = typeof error === 'object' && error !== null ? (error as { code?: unknown; message?: unknown }) : undefined
  const rawCode = typeof record?.code === 'string' ? record.code : ''
  const code = /^AST_[A-Z0-9_]+$/.test(rawCode) ? rawCode : AST_ERROR_CODES.AST_SCHEMA_INVALID
  const message =
    typeof record?.message === 'string' && record.message.trim().length > 0
      ? record.message
      : error instanceof Error
        ? error.message
        : 'ast_delegate 执行失败'
  return delegateToolErrorResult(code, message)
}
