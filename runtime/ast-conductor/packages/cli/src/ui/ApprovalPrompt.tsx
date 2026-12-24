import { useState, type ReactElement } from 'react'
import { Box, Text, useInput } from 'ink'
import type { ApprovalPromptResult, ApprovalPromptView } from '@ast/conductor/approval'

export type ApprovalChoiceAction =
  | { readonly kind: 'ignore' }
  | { readonly kind: 'grant' }
  | { readonly kind: 'reject' }
  | { readonly kind: 'enter-reason' }

/** Pure key mapping for the approval prompt (choice mode), testable without a TTY. */
export function interpretApprovalChoiceKey(input: string, ctrl = false): ApprovalChoiceAction {
  if (ctrl) return { kind: 'ignore' }
  const ch = input.trim().toLowerCase()
  if (ch === 'y') return { kind: 'grant' }
  if (ch === 'n') return { kind: 'reject' }
  if (ch === 'r') return { kind: 'enter-reason' }
  return { kind: 'ignore' }
}

export interface ApprovalPromptProps {
  readonly view: ApprovalPromptView
  readonly onDecision: (result: ApprovalPromptResult) => void
}

/**
 * Human-in-the-loop prompt for irreversible actions. `y` grants this call only,
 * `n` rejects, `r` collects a rejection reason. Ctrl-C is handled by App
 * (cancels the pending approval as fail-closed). Timeout is enforced by
 * ApprovalGate; when it fires the prompt is unmounted by App.
 */
export function ApprovalPrompt({ view, onDecision }: ApprovalPromptProps): ReactElement {
  const [mode, setMode] = useState<'choice' | 'reason'>('choice')
  const [reason, setReason] = useState('')

  useInput((input, key) => {
    if (key.ctrl && input === 'c') return
    if (mode === 'reason') {
      if (key.return) {
        const note = reason.trim()
        onDecision({ granted: false, note: note.length > 0 ? note : '用户拒绝' })
        return
      }
      if (key.escape) {
        setMode('choice')
        return
      }
      if (key.backspace || key.delete) {
        setReason((previous) => previous.slice(0, -1))
        return
      }
      if (!key.ctrl && !key.meta && input.length > 0) {
        setReason((previous) => previous + input)
      }
      return
    }
    const action = interpretApprovalChoiceKey(input, key.ctrl)
    if (action.kind === 'grant') onDecision({ granted: true })
    else if (action.kind === 'reject') onDecision({ granted: false, note: '用户拒绝' })
    else if (action.kind === 'enter-reason') setMode('reason')
  })

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={view.hardGate ? 'red' : 'yellow'} paddingX={1} marginTop={1}>
      <Text bold color={view.hardGate ? 'red' : 'yellow'}>
        {`⚠ 需要人工批准 · ${view.hardGate ? '硬门（不可由 .ast 放宽）' : '审批'}`}
      </Text>
      <Text>{`动作：${view.action} · 工具：${view.toolName}${view.category !== null ? ` · 类别：${view.category}` : ''}`}</Text>
      <Text>{`原因：${view.reason}`}</Text>
      {view.role !== undefined ? <Text color="gray">{`角色：${view.role}`}</Text> : null}
      {mode === 'choice' ? (
        <Text color="cyan">按 y 批准本次 · n 拒绝 · r 填写拒绝原因</Text>
      ) : (
        <Box flexDirection="column">
          <Text>{`拒绝原因：${reason}▌`}</Text>
          <Text color="gray">Enter 提交（留空按“用户拒绝”）· Esc 返回</Text>
        </Box>
      )}
    </Box>
  )
}
