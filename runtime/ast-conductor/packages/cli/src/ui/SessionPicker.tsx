import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import {
  resolveMessageAgent,
  type ChatSession,
  type ChatSessionSummary,
  type SessionStore,
} from '../sessions/store.js'
import type { UserTurn } from '../sessions/turns.js'
import { truncateToWidth } from '../render/width.js'
import { UI_COLORS } from './theme.js'

export type SessionPickerState =
  | {
      readonly kind: 'resume'
      readonly sessions: readonly ChatSessionSummary[]
      readonly index: number
    }
  | {
      readonly kind: 'rewind'
      readonly session: ChatSession
      readonly turns: readonly UserTurn[]
      readonly index: number
    }

export interface SessionPickerLine {
  readonly kind: 'title' | 'option' | 'selected' | 'preview' | 'hint' | 'warn'
  readonly text: string
}

export const SESSION_PICKER_MAX_ROWS = 8
export const SESSION_PICKER_PREVIEW_ROWS = 6
/** Upper bound used by the composer layout; actual output may be shorter. */
export const SESSION_PICKER_ROWS = SESSION_PICKER_MAX_ROWS + SESSION_PICKER_PREVIEW_ROWS + 4

function oneLine(text: string, maxWidth = 120): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  return truncateToWidth(normalized, maxWidth)
}

function fitLines(lines: SessionPickerLine[], columns: number): SessionPickerLine[] {
  const width = Math.max(1, columns)
  return lines.map((line) => ({ ...line, text: truncateToWidth(line.text, width) }))
}

function windowStart(index: number, total: number): number {
  const half = Math.floor(SESSION_PICKER_MAX_ROWS / 2)
  return Math.max(0, Math.min(index - half, total - SESSION_PICKER_MAX_ROWS))
}

function messageLines(session: ChatSession, messages: readonly ChatSession['messages'][number][]): string[] {
  if (messages.length === 0) return ['（空会话）']
  return messages.map((message) => {
    const speaker =
      message.role === 'user' ? '用户' : resolveMessageAgent(session, message) ?? '助手'
    return `${speaker}：${oneLine(message.text)}`
  })
}

export function buildSessionPickerLines(
  state: SessionPickerState,
  store: SessionStore,
  columns: number,
): SessionPickerLine[] {
  if (state.kind === 'resume') {
    const total = state.sessions.length
    const lines: SessionPickerLine[] = [{ kind: 'title', text: `选择会话（${total}）` }]
    const start = windowStart(state.index, total)
    const end = Math.min(total, start + SESSION_PICKER_MAX_ROWS)
    for (let index = start; index < end; index += 1) {
      const summary = state.sessions[index]!
      const selected = index === state.index
      const goal = summary.lastGoal === null ? '无消息' : oneLine(summary.lastGoal, 60)
      lines.push({
        kind: selected ? 'selected' : 'option',
        text: `${selected ? '❯ ' : '  '}${summary.id} · ${summary.messageCount} 条 · ${goal}`,
      })
    }
    if (total > SESSION_PICKER_MAX_ROWS) {
      lines.push({ kind: 'hint', text: `(${state.index + 1}/${total})` })
    }
    lines.push({ kind: 'preview', text: '预览：' })
    const selected = state.sessions[state.index]
    if (selected === undefined) {
      lines.push({ kind: 'warn', text: '没有可恢复的会话。' })
    } else {
      try {
        const session = store.load(selected.id).session
        const recent = session.messages.filter((message) => message.role !== 'system').slice(-SESSION_PICKER_PREVIEW_ROWS)
        lines.push(...messageLines(session, recent).map((text) => ({ kind: 'preview' as const, text })))
      } catch (error) {
        lines.push({ kind: 'warn', text: `预览失败：${error instanceof Error ? error.message : String(error)}` })
      }
    }
    lines.push({ kind: 'hint', text: '↑/↓ 选择 · Enter 恢复 · Esc 取消' })
    return fitLines(lines, columns)
  }

  const total = state.turns.length
  const lines: SessionPickerLine[] = [{ kind: 'title', text: `选择回退轮次（共 ${total} 轮）` }]
  const start = windowStart(state.index, total)
  const end = Math.min(total, start + SESSION_PICKER_MAX_ROWS)
  for (let index = start; index < end; index += 1) {
    const turn = state.turns[index]!
    const selected = index === state.index
    lines.push({
      kind: selected ? 'selected' : 'option',
      text: `${selected ? '❯ ' : '  '}${index + 1}. ${oneLine(turn.text, 90)}`,
    })
  }
  if (total > SESSION_PICKER_MAX_ROWS) {
    lines.push({ kind: 'hint', text: `(${state.index + 1}/${total})` })
  }
  lines.push({ kind: 'preview', text: '预览：' })
  const turn = state.turns[state.index]
  if (turn === undefined) {
    lines.push({ kind: 'warn', text: '没有可回退的对话。' })
  } else {
    let endIndex = turn.index + 1
    while (endIndex < state.session.messages.length && state.session.messages[endIndex]?.role !== 'user') {
      endIndex += 1
    }
    const exchange = state.session.messages.slice(turn.index, endIndex).slice(0, SESSION_PICKER_PREVIEW_ROWS)
    lines.push(...messageLines(state.session, exchange).map((text) => ({ kind: 'preview' as const, text })))
  }
  lines.push({ kind: 'hint', text: '↑/↓ 选择 · Enter 回到该轮之前 · Esc 取消' })
  return fitLines(lines, columns)
}

export function SessionPicker({
  state,
  store,
  columns,
}: {
  readonly state: SessionPickerState
  readonly store: SessionStore
  readonly columns: number
}): ReactElement {
  const lines = buildSessionPickerLines(state, store, columns)
  return (
    <Box flexDirection="column">
      {lines.map((line, index) => (
        <Text
          key={`${line.kind}:${index}:${line.text}`}
          color={
            line.kind === 'title'
              ? UI_COLORS.text
              : line.kind === 'selected'
                ? UI_COLORS.brand
                : line.kind === 'warn'
                  ? UI_COLORS.warn
                  : UI_COLORS.secondary
          }
          bold={line.kind === 'title' || line.kind === 'selected'}
        >
          {line.text}
        </Text>
      ))}
    </Box>
  )
}
