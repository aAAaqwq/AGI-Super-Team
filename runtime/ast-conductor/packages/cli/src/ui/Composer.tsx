import { useEffect, useState, type ReactElement, type ReactNode } from 'react'
import { Box, Text } from 'ink'
import { Footer, type FooterInput } from './Footer.js'
import { UI_COLORS } from './theme.js'

export type RunningPhase = '思考中' | '流式输出' | '等待批准' | '处理中'

export interface RunningStatusParts {
  readonly phase: RunningPhase
  readonly role: string
}

/**
 * Maps the activity string maintained by App to the fixed status-line phases:
 * 思考中 / 流式输出 / 等待批准 / 处理中. Tool and delegation activity counts as
 * 处理中, with the tool's role kept when the string carries one.
 */
export function deriveRunningStatus(activity: string | undefined, fallbackAgent: string): RunningStatusParts {
  if (activity === undefined || activity.trim().length === 0) {
    return { phase: '处理中', role: fallbackAgent }
  }
  const [head, ...restParts] = activity.split(' · ')
  const detail = restParts.join(' · ').trim()
  if (head === '思考中' || head === '流式输出' || head === '等待批准') {
    return { phase: head, role: detail.length > 0 ? detail : fallbackAgent }
  }
  if ((head === '工具' || head === '执行中') && detail.length > 0) {
    const role = detail.split(/\s+/)[0] ?? fallbackAgent
    return { phase: '处理中', role }
  }
  return { phase: '处理中', role: fallbackAgent }
}

export function elapsedSecondsSince(startedAt: number, now = Date.now()): number {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now)) return 0
  return Math.max(0, Math.floor((now - startedAt) / 1000))
}

/** Elapsed time is shown for every active phase except waiting for approval. */
export function phaseShowsElapsed(phase: RunningPhase): boolean {
  return phase !== '等待批准'
}

/** Shared status copy: `✻ 思考中… · ceo · 3s (esc 取消)` / `✻ 等待批准… · ceo (esc 取消)`. */
export function runningStatusPlain(parts: RunningStatusParts, seconds: number, queued = 0): string {
  const elapsed = phaseShowsElapsed(parts.phase) ? ` · ${Math.max(0, Math.floor(seconds))}s` : ''
  const queue = queued > 0 ? ` · 排队 ${queued}` : ''
  return `✻ ${parts.phase}… · ${parts.role}${elapsed}${queue} (esc 取消)`
}

export interface RunningStatusProps {
  readonly phase: RunningPhase
  readonly role: string
  readonly startedAt: number
  readonly queued?: number
}

/**
 * Running status line above the composer rules. The second counter ticks only
 * for thinking/streaming phases; waiting for approval and tool processing stay
 * static so the approval screen never flickers a timer.
 */
export function RunningStatus({ phase, role, startedAt, queued = 0 }: RunningStatusProps): ReactElement {
  const [now, setNow] = useState(() => Date.now())
  const showElapsed = phaseShowsElapsed(phase)
  useEffect(() => {
    if (!showElapsed) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [startedAt, showElapsed])
  const elapsed = showElapsed ? ` · ${elapsedSecondsSince(startedAt, now)}s` : ''
  const queuedText = queued > 0 ? ` · 排队 ${queued}` : ''
  return (
    <Text>
      <Text color={UI_COLORS.brand} bold>
        ✻
      </Text>
      <Text color={UI_COLORS.text}>{` ${phase}…`}</Text>
      <Text color={UI_COLORS.brand}>{` · ${role}`}</Text>
      <Text color={UI_COLORS.secondary}>{`${elapsed}${queuedText} (esc 取消)`}</Text>
    </Text>
  )
}

export interface ComposerProps {
  readonly width: number
  readonly footer: FooterInput
  /** Running status line rendered above the top border. */
  readonly status?: ReactNode
  /** Approval prompt (replaces the input row while pending). */
  readonly approval?: ReactNode
  /** Input area (PromptInput) when no approval prompt is active. */
  readonly children?: ReactNode
}

/**
 * Bottom chrome: optional running status, top rule, input/approval, bottom
 * rule, and footer. Rules span the full terminal width and re-render on resize.
 */
export function Composer({ width, footer, status, approval, children }: ComposerProps): ReactElement {
  const columns = Math.max(1, Math.floor(Number.isFinite(width) && width > 0 ? width : 1))
  const rule = '─'.repeat(columns)
  return (
    <Box flexDirection="column" marginTop={1}>
      {status}
      <Text color={UI_COLORS.border}>{rule}</Text>
      {approval ?? children}
      <Text color={UI_COLORS.border}>{rule}</Text>
      <Footer {...footer} columns={columns} />
    </Box>
  )
}
