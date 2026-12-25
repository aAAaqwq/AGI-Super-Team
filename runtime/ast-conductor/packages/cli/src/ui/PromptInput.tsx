import { useMemo, type ReactElement } from 'react'
import { Box, Text, useInput, usePaste } from 'ink'
import { displayWidth, segmentGraphemes } from '../render/width.js'
import { inputActionForKey, type CompletionConfig, type InputAction, type InputState } from './input-model.js'
import { layoutInput } from './input-layout.js'

export interface PromptInputProps {
  readonly state: InputState
  readonly onAction: (action: InputAction) => void
  readonly width: number
  readonly completion?: CompletionConfig
  readonly active?: boolean
  readonly busy?: boolean
  readonly maxRows?: number
  readonly prompt?: string
}

function splitFirstGrapheme(text: string): [string, string] {
  const first = segmentGraphemes(text)[0]
  if (first === undefined) return ['', '']
  return [first.text, text.slice(first.end)]
}

function splitLastGrapheme(text: string): [string, string] {
  const segments = segmentGraphemes(text)
  const last = segments[segments.length - 1]
  if (last === undefined) return ['', '']
  return [text.slice(0, last.start), last.text]
}

function PromptRow({
  row,
  cursor,
  prefix,
  maxWidth,
}: {
  readonly row: { readonly text: string; readonly width: number }
  readonly cursor: { readonly active: boolean; readonly offset: number }
  readonly prefix: string
  readonly maxWidth: number
}): ReactElement {
  if (!cursor.active) {
    return (
      <Text>
        <Text color="cyan">{prefix}</Text>
        {row.text}
      </Text>
    )
  }
  const before = row.text.slice(0, cursor.offset)
  const after = row.text.slice(cursor.offset)

  // When the cursor sits at the end of an exactly-full row, highlight the last
  // grapheme instead of appending a block past the terminal width.
  if (after.length === 0 && row.width >= maxWidth && before.length > 0) {
    const [head, tail] = splitLastGrapheme(before)
    return (
      <Text>
        <Text color="cyan">{prefix}</Text>
        {head}
        <Text inverse>{tail}</Text>
      </Text>
    )
  }

  const [cursorGrapheme, rest] = splitFirstGrapheme(after)
  return (
    <Text>
      <Text color="cyan">{prefix}</Text>
      {before}
      <Text inverse>{cursorGrapheme.length > 0 ? cursorGrapheme : ' '}</Text>
      {rest}
    </Text>
  )
}

export function PromptInput({
  state,
  onAction,
  width,
  completion,
  active = true,
  busy = false,
  maxRows,
  prompt = '› ',
}: PromptInputProps): ReactElement {
  useInput(
    (input, key) => {
      const action = inputActionForKey(input, key, completion)
      if (action !== null) onAction(action)
    },
    { isActive: active },
  )
  usePaste(
    (text) => {
      onAction({ type: 'insert', text })
    },
    { isActive: active },
  )

  const promptWidth = displayWidth(prompt)
  const wrapWidth = Math.max(1, width - promptWidth)
  const continuation = ' '.repeat(promptWidth)
  const layout = useMemo(
    () => layoutInput(state.value, state.cursor, wrapWidth, maxRows !== undefined ? { maxRows } : {}),
    [state.value, state.cursor, wrapWidth, maxRows],
  )

  return (
    <Box flexDirection="column">
      {layout.rows.map((row, index) => (
        <PromptRow
          key={index}
          row={row}
          cursor={{
            active: index === layout.cursorRow,
            offset: index === layout.cursorRow ? layout.cursorOffsetInRow : 0,
          }}
          prefix={index === 0 ? prompt : continuation}
          maxWidth={wrapWidth}
        />
      ))}
      {state.value.length === 0 && !busy ? <Text color="gray">输入任务，/help 查看命令</Text> : null}
    </Box>
  )
}
