import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import type { ModelChoice } from '../commands/model-catalog.js'
import { UI_COLORS } from './theme.js'

export interface ModelPickerState {
  readonly choices: readonly ModelChoice[]
  readonly index: number
  readonly currentModel: string | undefined
  readonly defaultModel: string | null
  readonly loading: boolean
  readonly warning?: string
}

export interface ModelPickerLine {
  readonly kind: 'title' | 'option' | 'selected' | 'hint' | 'warn'
  readonly text: string
}

export const MODEL_PICKER_MAX_ROWS = 8

export function buildModelPickerLines(state: ModelPickerState): ModelPickerLine[] {
  const currentValue = state.currentModel ?? null
  const currentLabel = state.currentModel ?? state.defaultModel ?? '未设置'
  const lines: ModelPickerLine[] = [{ kind: 'title', text: `选择模型（当前：${currentLabel}）` }]
  if (state.loading) {
    lines.push({ kind: 'hint', text: '正在获取可用模型…' })
    return lines
  }
  if (state.choices.length === 0) {
    lines.push({ kind: 'warn', text: state.warning ?? '没有可用模型；运行 ast config 配置' })
    return lines
  }
  const total = state.choices.length
  const half = Math.floor(MODEL_PICKER_MAX_ROWS / 2)
  const start = Math.max(0, Math.min(state.index - half, total - MODEL_PICKER_MAX_ROWS))
  const end = Math.min(total, start + MODEL_PICKER_MAX_ROWS)
  for (let i = start; i < end; i += 1) {
    const choice = state.choices[i]!
    const selected = i === state.index
    const mark = choice.value === currentValue ? ' ✓' : ''
    lines.push({
      kind: selected ? 'selected' : 'option',
      text: `${selected ? '❯ ' : '  '}${choice.label}${mark}`,
    })
  }
  if (total > MODEL_PICKER_MAX_ROWS) lines.push({ kind: 'hint', text: `(${state.index + 1}/${total})` })
  if (state.warning !== undefined) lines.push({ kind: 'warn', text: state.warning })
  lines.push({ kind: 'hint', text: '↑/↓ 选择 · Enter 确认 · Esc 取消 · 也可直接 /model <名称>' })
  return lines
}

/** `/model` overlay: replaces the prompt inside the composer until Enter/Esc. */
export function ModelPicker({ state }: { readonly state: ModelPickerState }): ReactElement {
  const lines = buildModelPickerLines(state)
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
