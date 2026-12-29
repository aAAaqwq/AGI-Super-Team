import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import { AST_REASONING_EFFORT_LEVELS } from '@ast/runtime-dsh/provider-config'
import { UI_COLORS } from './theme.js'

export interface EffortChoice {
  /** null = clear the session override and use the model/config default. */
  readonly value: string | null
  readonly label: string
}

export const EFFORT_CHOICES: readonly EffortChoice[] = [
  { value: null, label: '默认（模型默认）' },
  ...AST_REASONING_EFFORT_LEVELS.map((level) => ({ value: level as string | null, label: level })),
]

export interface EffortPickerState {
  readonly index: number
  readonly current: string | undefined
}

export interface EffortPickerLine {
  readonly kind: 'title' | 'option' | 'selected' | 'hint'
  readonly text: string
}

export function buildEffortPickerLines(state: EffortPickerState): EffortPickerLine[] {
  const currentLabel = state.current ?? '默认（模型默认）'
  const lines: EffortPickerLine[] = [{ kind: 'title', text: `选择思考强度（当前：${currentLabel}）` }]
  EFFORT_CHOICES.forEach((choice, index) => {
    const selected = index === state.index
    const mark = choice.value === (state.current ?? null) ? ' ✓' : ''
    lines.push({
      kind: selected ? 'selected' : 'option',
      text: `${selected ? '❯ ' : '  '}${choice.label}${mark}`,
    })
  })
  lines.push({ kind: 'hint', text: '↑/↓ 选择 · Enter 确认 · Esc 取消 · 也可直接 /effort <level>' })
  return lines
}

export function initialEffortPickerIndex(current: string | undefined): number {
  const index = EFFORT_CHOICES.findIndex((choice) => choice.value === (current ?? null))
  return index >= 0 ? index : 0
}

export function EffortPicker({ state }: { readonly state: EffortPickerState }): ReactElement {
  const lines = buildEffortPickerLines(state)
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
