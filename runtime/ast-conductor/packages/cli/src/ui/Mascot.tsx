import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import { redactPersonalPath } from '../config.js'
import { displayWidth, segmentGraphemes } from '../render/width.js'

/**
 * Startup mascot + one-line status header. Hidden on narrow terminals (<60
 * columns) so it never crowds the prompt. The face reflects the chat state:
 * waiting / thinking / done / error.
 */

export const MASCOT_MIN_COLUMNS = 60

export type MascotState = 'waiting' | 'thinking' | 'done' | 'error'

const FACES: Record<MascotState, string> = {
  waiting: '·‿·',
  thinking: '◔_◔',
  done: '^‿^',
  error: '×_×',
}

const COLORS: Record<MascotState, string> = {
  waiting: 'cyan',
  thinking: 'yellow',
  done: 'green',
  error: 'red',
}

export function mascotFace(state: MascotState): string {
  return FACES[state]
}

export function mascotColor(state: MascotState): string {
  return COLORS[state]
}

export function mascotLines(state: MascotState): string[] {
  const face = FACES[state]
  return [
    '       ╭─────╮',
    `       │ ${face} │`,
    '       ╰──┬──╯',
    '         ╱ ╲',
  ]
}

export function shouldShowMascot(columns: number): boolean {
  return Number.isFinite(columns) && columns >= MASCOT_MIN_COLUMNS
}

function truncateLeft(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (displayWidth(text) <= maxWidth) return text
  const segments = segmentGraphemes(text)
  let kept = ''
  let width = 1 // leading ellipsis
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index]!
    if (width + segment.width > maxWidth) break
    kept = segment.text + kept
    width += segment.width
  }
  return `…${kept}`
}

export interface MascotStatusInput {
  readonly version: string
  readonly model: string
  readonly workspace: string
  readonly agent: string
  readonly columns: number
  readonly home?: string | undefined
}

export function buildMascotStatusLine(input: MascotStatusInput): string {
  const workspace = input.home !== undefined ? redactPersonalPath(input.workspace, input.home) : input.workspace
  const prefix = `v${input.version} · ${input.model} · `
  const suffix = ` · ${input.agent}`
  const fixedWidth = displayWidth(prefix) + displayWidth(suffix)
  const availableForWorkspace = Math.max(1, input.columns - fixedWidth)
  const shownWorkspace = truncateLeft(workspace, availableForWorkspace)
  return `${prefix}${shownWorkspace}${suffix}`
}

export interface MascotProps {
  readonly state: MascotState
  readonly version: string
  readonly model: string
  readonly workspace: string
  readonly agent: string
  readonly columns: number
  readonly home?: string | undefined
}

export function Mascot(props: MascotProps): ReactElement | null {
  if (!shouldShowMascot(props.columns)) return null
  const color = mascotColor(props.state)
  const status = buildMascotStatusLine({
    version: props.version,
    model: props.model,
    workspace: props.workspace,
    agent: props.agent,
    columns: props.columns,
    ...(props.home !== undefined ? { home: props.home } : {}),
  })
  return (
    <Box flexDirection="column" marginTop={1}>
      {mascotLines(props.state).map((line, index) => (
        <Text key={index} color={color}>
          {line}
        </Text>
      ))}
      <Text color="gray">{status}</Text>
    </Box>
  )
}
