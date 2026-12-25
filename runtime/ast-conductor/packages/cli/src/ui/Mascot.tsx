import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import { displayWidth, segmentGraphemes } from '../render/width.js'
import { UI_COLORS } from './theme.js'

/**
 * Startup mascot + one-line status header. Below 60 columns the art and full
 * status collapse to a single `mode · role` line so mode and role stay visible.
 * The face reflects the chat state: waiting / thinking / approval / done / error.
 */

export const MASCOT_MIN_COLUMNS = 60

export type MascotState = 'waiting' | 'thinking' | 'approval' | 'done' | 'error'

type ChatModeLabel = 'mock' | 'live'

const FACES: Record<MascotState, string> = {
  waiting: '·‿·',
  thinking: '◔_◔',
  approval: '?_?',
  done: '^‿^',
  error: '×_×',
}

const COLORS: Record<MascotState, string> = {
  waiting: UI_COLORS.accent,
  thinking: UI_COLORS.warn,
  approval: UI_COLORS.warn,
  done: UI_COLORS.success,
  error: UI_COLORS.error,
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

/**
 * `~` for paths under home, otherwise the basename: status lines stay short
 * and portable instead of echoing the whole absolute workspace path.
 */
export function shortWorkspacePath(workspace: string, home?: string | undefined): string {
  const trimmed = workspace.length > 1 ? workspace.replace(/[\\/]+$/, '') : workspace
  if (home !== undefined && home.length > 0) {
    const normalizedHome = home.length > 1 ? home.replace(/[\\/]+$/, '') : home
    if (trimmed === normalizedHome) return '~'
    if (trimmed.startsWith(`${normalizedHome}/`) || trimmed.startsWith(`${normalizedHome}\\`)) {
      return `~${trimmed.slice(normalizedHome.length)}`
    }
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    const segments = trimmed.split(/[\\/]/).filter((segment) => segment.length > 0)
    return segments[segments.length - 1] ?? trimmed
  }
  return trimmed
}

export interface MascotStatusInput {
  readonly version: string
  readonly mode: ChatModeLabel
  readonly model: string
  readonly workspace: string
  readonly agent: string
  readonly columns: number
  readonly home?: string | undefined
}

export function compactStatusLine(mode: ChatModeLabel, agent: string): string {
  return `${mode} · ${agent}`
}

export function buildMascotStatusLine(input: MascotStatusInput): string {
  const parts: string[] = []
  const version = input.version.trim()
  if (version.length > 0 && version !== '0.0.0') parts.push(`v${version}`)
  parts.push(input.mode)
  // Mock sessions report the model as `mock`; avoid `mock · mock`.
  if (input.model.length > 0 && input.model !== input.mode) parts.push(input.model)
  const base = parts.join(' · ')
  const suffix = ` · ${input.agent}`
  const prefix = `${base} · `
  if (displayWidth(prefix) + 1 + displayWidth(suffix) > input.columns) {
    return truncateLeft(`${base}${suffix}`, input.columns)
  }
  const workspace = shortWorkspacePath(input.workspace, input.home)
  const availableForWorkspace = Math.max(1, input.columns - displayWidth(prefix) - displayWidth(suffix))
  const shownWorkspace = truncateLeft(workspace, availableForWorkspace)
  return `${prefix}${shownWorkspace}${suffix}`
}

export interface MascotProps {
  readonly state: MascotState
  readonly version: string
  readonly mode: ChatModeLabel
  readonly model: string
  readonly workspace: string
  readonly agent: string
  readonly columns: number
  readonly home?: string | undefined
}

export function Mascot(props: MascotProps): ReactElement | null {
  if (!shouldShowMascot(props.columns)) {
    if (!(props.columns > 0)) return null
    const compact = compactStatusLine(props.mode, props.agent)
    if (displayWidth(compact) > props.columns) {
      return (
        <Box marginTop={1}>
          <Text color={UI_COLORS.secondary}>{truncateLeft(compact, props.columns)}</Text>
        </Box>
      )
    }
    return (
      <Box marginTop={1}>
        <Text>
          <Text color={UI_COLORS.accent}>{props.mode}</Text>
          <Text color={UI_COLORS.secondary}>{` · ${props.agent}`}</Text>
        </Text>
      </Box>
    )
  }
  const color = mascotColor(props.state)
  const status = buildMascotStatusLine({
    version: props.version,
    mode: props.mode,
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
      <Text color={UI_COLORS.secondary}>{status}</Text>
    </Box>
  )
}
