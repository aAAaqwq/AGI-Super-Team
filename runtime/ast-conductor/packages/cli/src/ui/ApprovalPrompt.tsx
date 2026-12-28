import { useState, type ReactElement } from 'react'
import { Box, Text, useInput } from 'ink'
import type { ApprovalPromptResult, ApprovalPromptView } from '@ast/conductor/approval'
import { wrapDisplayLines } from '../render/chat.js'
import { displayWidth } from '../render/width.js'
import { KeyHintParts, type KeyHintPart } from './KeyHint.js'
import { UI_COLORS } from './theme.js'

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

const DEFAULT_WIDTH = 80
const BOX_HORIZONTAL = 4 // border 2 + paddingX 1 each side
const TITLE_MARK = '⚠ '
const REASON_LABEL = '原因：'
/** Approval accepts the same cancel key as the running status line: Esc (and Ctrl-C). */
export const APPROVAL_KEY_PARTS: readonly KeyHintPart[] = [
  { key: 'y', label: '批准本次' },
  { key: 'n', label: '拒绝' },
  { key: 'r', label: '填原因' },
  { key: 'esc', label: '取消' },
]
export const APPROVAL_KEY_HINT = APPROVAL_KEY_PARTS.map((part) => `${part.key} ${part.label}`).join(' · ')
export const APPROVAL_REASON_HINT_PARTS: readonly KeyHintPart[] = [
  { key: 'Enter', label: '提交（留空即拒绝）' },
  { key: 'Esc', label: '取消' },
]
export const APPROVAL_REASON_HINT = APPROVAL_REASON_HINT_PARTS.map((part) => `${part.key} ${part.label}`).join(' · ')
/** Keep the prompt compact on wide terminals instead of drawing a mostly empty border. */
export const APPROVAL_MAX_WIDTH = 66

export function approvalBoxWidth(columns: number): number {
  if (!Number.isFinite(columns) || columns <= 0) return APPROVAL_MAX_WIDTH
  return Math.min(Math.max(1, Math.floor(columns)), APPROVAL_MAX_WIDTH)
}

function joinedWidth(parts: readonly KeyHintPart[]): number {
  return displayWidth(parts.map((part) => `${part.key} ${part.label}`).join(' · '))
}

/**
 * Wraps key hints at ` · ` boundaries so a chord is never split across lines;
 * two-line splits try to balance the halves instead of leaving a narrow orphan.
 */
export function approvalKeyHintRows(maxWidth: number, parts: readonly KeyHintPart[] = APPROVAL_KEY_PARTS): KeyHintPart[][] {
  const budget = Math.max(1, Math.floor(maxWidth))
  if (joinedWidth(parts) <= budget) return [[...parts]]
  let best: { readonly width: number; readonly rows: KeyHintPart[][] } | undefined
  for (let split = 1; split < parts.length; split += 1) {
    const left = parts.slice(0, split)
    const right = parts.slice(split)
    const width = Math.max(joinedWidth(left), joinedWidth(right))
    if (width <= budget && (best === undefined || width < best.width)) {
      best = { width, rows: [[...left], [...right]] }
    }
  }
  if (best !== undefined) return best.rows
  const rows: KeyHintPart[][] = []
  let current: KeyHintPart[] = []
  for (const part of parts) {
    const candidate = [...current, part]
    if (current.length === 0 || joinedWidth(candidate) <= budget) {
      current = candidate
      continue
    }
    rows.push(current)
    current = [part]
  }
  if (current.length > 0) rows.push(current)
  return rows.length > 0 ? rows : [[...parts]]
}

export function approvalKeyHintLines(maxWidth: number, parts: readonly KeyHintPart[] = APPROVAL_KEY_PARTS): string[] {
  const budget = Math.max(1, Math.floor(maxWidth))
  const rows = approvalKeyHintRows(budget, parts)
  const fits = rows.every((row) => joinedWidth(row) <= budget)
  if (fits) return rows.map((row) => row.map((part) => `${part.key} ${part.label}`).join(' · '))
  // Extremely narrow boxes: fall back to plain wrapped text so nothing overflows.
  const lines: string[] = []
  const chunks = wrapDisplayLines(parts.map((part) => `${part.key} ${part.label}`).join(' · '), budget)
  lines.push(...chunks)
  return lines.length > 0 ? lines : [APPROVAL_KEY_HINT]
}

export function approvalTitle(view: Pick<ApprovalPromptView, 'action'>): string {
  return `需要你批准：${view.action}`
}

/**
 * Internal gate reasons (policy text, English defaults, mock script reasons)
 * are translated to operator-facing copy; no `.ast`, policy or tool/category
 * field names reach the prompt.
 */
export function humanApprovalReason(view: Pick<ApprovalPromptView, 'action' | 'reason' | 'irreversible'>): string {
  const raw = view.reason.trim()
  if (raw.length === 0) return '该操作需要你确认后才会执行。'
  if (/^mock\s*审批\s*[:：]/i.test(raw)) return '演练模式：模拟一次需要你确认的操作。'
  if (/^Approval required for\b/i.test(raw)) return '该操作需要你确认后才会执行。'
  return raw
}

export interface ApprovalPromptProps {
  readonly view: ApprovalPromptView
  readonly onDecision: (result: ApprovalPromptResult) => void
  /** Terminal columns, used to wrap human copy inside the border. */
  readonly width?: number
}

/**
 * Human-in-the-loop prompt for irreversible actions. `y` grants this call only,
 * `n` rejects, `r` collects a rejection reason. Esc and Ctrl-C cancel the
 * pending approval via App (fail-closed). Timeout is enforced by ApprovalGate;
 * when it fires the prompt is unmounted by App.
 */
export function ApprovalPrompt({ view, onDecision, width = DEFAULT_WIDTH }: ApprovalPromptProps): ReactElement {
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
        setReason('')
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

  const boxWidth = approvalBoxWidth(width)
  const contentWidth = Math.max(1, boxWidth - BOX_HORIZONTAL)
  const titleLines = wrapDisplayLines(approvalTitle(view), Math.max(4, contentWidth - displayWidth(TITLE_MARK)))
  const reasonLines = wrapDisplayLines(
    humanApprovalReason(view),
    Math.max(4, contentWidth - displayWidth(REASON_LABEL)),
  )
  const keyBudget = Math.max(4, contentWidth - 4)
  const keyRows = approvalKeyHintRows(keyBudget)
  const keyLines = approvalKeyHintLines(keyBudget)
  const reasonHintBudget = Math.max(4, contentWidth - 2)
  const reasonHintRows = approvalKeyHintRows(reasonHintBudget, APPROVAL_REASON_HINT_PARTS)
  const reasonHintLines = approvalKeyHintLines(reasonHintBudget, APPROVAL_REASON_HINT_PARTS)
  const reasonInput = wrapDisplayLines(`拒绝原因：${reason}`, Math.max(4, contentWidth - 1))
  const coloredKeyRows = keyRows.every((row) => joinedWidth(row) <= keyBudget) && keyRows.length === keyLines.length
  const coloredReasonRows = reasonHintRows.every((row) => joinedWidth(row) <= reasonHintBudget)

  return (
    <Box
      width={boxWidth}
      flexDirection="column"
      borderStyle="round"
      borderColor={UI_COLORS.warn}
      paddingX={1}
      marginTop={1}
      marginBottom={1}
    >
      {titleLines.map((line, index) => (
        <Text key={`title:${index}`} bold color={UI_COLORS.warn}>
          {index === 0 ? `${TITLE_MARK}${line}` : `${' '.repeat(displayWidth(TITLE_MARK))}${line}`}
        </Text>
      ))}
      {reasonLines.map((line, index) => (
        <Text key={`reason:${index}`} color={UI_COLORS.codeText}>
          {index === 0 ? `${REASON_LABEL}${line}` : `${' '.repeat(displayWidth(REASON_LABEL))}${line}`}
        </Text>
      ))}
      {view.role !== undefined ? <Text color={UI_COLORS.secondary}>{`角色：${view.role}`}</Text> : null}
      {mode === 'choice' ? (
        coloredKeyRows ? (
          keyRows.map((row, index) => (
            <Text key={`keys:${index}`}>
              <Text color={UI_COLORS.secondary}>{index === 0 ? '  ' : '    '}</Text>
              <KeyHintParts parts={row} labelColor={UI_COLORS.text} />
            </Text>
          ))
        ) : (
          keyLines.map((line, index) => (
            <Text key={`keys:${index}`} color={UI_COLORS.secondary}>
              {index === 0 ? `  ${line}` : `    ${line}`}
            </Text>
          ))
        )
      ) : (
        <Box flexDirection="column">
          {reasonInput.map((line, index) => (
            <Text key={`input:${index}`} color={UI_COLORS.codeText}>
              {line}
              {index === reasonInput.length - 1 ? '▌' : ''}
            </Text>
          ))}
          {coloredReasonRows ? (
            reasonHintRows.map((row, index) => (
              <Text key={`reason-keys:${index}`}>
                <Text color={UI_COLORS.secondary}>  </Text>
                <KeyHintParts parts={row} labelColor={UI_COLORS.text} />
              </Text>
            ))
          ) : (
            reasonHintLines.map((line, index) => (
              <Text key={`reason-keys:${index}`} color={UI_COLORS.secondary}>
                {`  ${line}`}
              </Text>
            ))
          )}
        </Box>
      )}
    </Box>
  )
}
