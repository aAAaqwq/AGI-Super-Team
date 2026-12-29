import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import { displayWidth, segmentGraphemes } from '../render/width.js'
import {
  shortSessionId,
  shortWorkspacePath,
  type ChatMascotState,
} from '../render/chat.js'
import { UI_COLORS } from './theme.js'

/**
 * Welcome block shown at the top of a new or resumed session (part of the
 * transcript <Static> so it scrolls away). Wide terminals get a compact
 * 4-line brand-colored mascot beside three text rows; below 60 columns the art
 * collapses to one `AST · mode · role · workspace` line.
 *
 * The status face still reflects chat state (waiting / thinking / approval /
 * done / error) and is reused by the footer on every terminal width.
 */

export const MASCOT_MIN_COLUMNS = 60
export const WELCOME_TITLE = 'AST Agent'

export type MascotState = ChatMascotState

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
  return [' ╭─────╮', ` │ ${face} │`, ' ╰──┬──╯', '   ╱ ╲']
}

export function shouldShowMascot(columns: number): boolean {
  return Number.isFinite(columns) && columns >= MASCOT_MIN_COLUMNS
}

function truncateRight(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (displayWidth(text) <= maxWidth) return text
  if (maxWidth === 1) return '…'
  const budget = maxWidth - 1
  let kept = ''
  let width = 0
  for (const segment of segmentGraphemes(text)) {
    if (width + segment.width > budget) break
    kept += segment.text
    width += segment.width
  }
  return `${kept}…`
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

export { shortWorkspacePath }

/** `live · deepseek-flash · ceo`; duplicate mock model is folded to `mock · ceo`. */
export function welcomeModeLine(input: { readonly mode: ChatModeLabel; readonly model: string; readonly agent: string }): string {
  const parts: string[] = [input.mode]
  if (input.model.length > 0 && input.model !== input.mode) parts.push(input.model)
  parts.push(input.agent)
  return parts.join(' · ')
}

export function welcomeWorkspaceLine(workspace: string, sessionId?: string | undefined, home?: string | undefined): string {
  const short = shortWorkspacePath(workspace, home)
  if (sessionId === undefined || sessionId.length === 0) return short
  return `${short} · 会话 ${shortSessionId(sessionId)}`
}

export function compactWelcomeLine(input: {
  readonly mode: ChatModeLabel
  readonly agent: string
  readonly workspace: string
  readonly home?: string | undefined
}): string {
  return `AST · ${input.mode} · ${input.agent} · ${shortWorkspacePath(input.workspace, input.home)}`
}

// ---------------------------------------------------------------------------
// Legacy status-line helpers kept as compatibility exports for older callers.
// The redesigned chrome renders the welcome block and footer instead.
// ---------------------------------------------------------------------------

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

export interface WelcomeProps {
  readonly state: MascotState
  readonly mode: ChatModeLabel
  readonly model: string
  readonly agent: string
  readonly workspace: string
  readonly sessionId?: string | undefined
  readonly columns: number
  readonly home?: string | undefined
  /** Deprecated: version is no longer rendered in the welcome block. */
  readonly version?: string | undefined
}

/** @deprecated old name kept so existing imports keep type-checking. */
export type MascotProps = WelcomeProps

/**
 * Welcome block component. `Mascot` is the historical name kept for callers and
 * tests; `Welcome` is the clearer alias for new code.
 */
export function Mascot(props: WelcomeProps): ReactElement | null {
  if (!(props.columns > 0)) return null
  if (!shouldShowMascot(props.columns)) {
    const fullLine = compactWelcomeLine(props)
    const prefix = 'AST'
    if (props.columns <= displayWidth(prefix)) {
      return <Text color={UI_COLORS.secondary}>{truncateRight(fullLine, props.columns)}</Text>
    }
    const rest = truncateRight(
      ` · ${props.mode} · ${props.agent} · ${shortWorkspacePath(props.workspace, props.home)}`,
      props.columns - displayWidth(prefix),
    )
    return (
      <Text>
        <Text bold color={UI_COLORS.brand}>
          {prefix}
        </Text>
        <Text color={UI_COLORS.secondary}>{rest}</Text>
      </Text>
    )
  }
  // Art column is 8 cells wide + 2 gap; text rows get the remaining width.
  const textWidth = Math.max(1, props.columns - 10)
  const modeBudget = Math.max(1, textWidth - 2)
  const modeText = truncateRight(welcomeModeLine(props), modeBudget)
  const workspaceLine = truncateRight(
    welcomeWorkspaceLine(props.workspace, props.sessionId, props.home),
    textWidth,
  )
  return (
    <Box flexDirection="row">
      <Box flexDirection="column" marginRight={2}>
        {mascotLines(props.state).map((line, index) => (
          <Text key={index} color={UI_COLORS.brand}>
            {line}
          </Text>
        ))}
      </Box>
      <Box flexDirection="column">
        <Text>
          <Text bold color={UI_COLORS.text}>
            {truncateRight(WELCOME_TITLE, textWidth)}
          </Text>
          {displayWidth(WELCOME_TITLE) + displayWidth(' · by Daniel Li') <= textWidth ? (
            <Text color={UI_COLORS.secondary}> · by Daniel Li</Text>
          ) : null}
        </Text>
        <Text>
          <Text color={UI_COLORS.brand}>●</Text>
          <Text color={UI_COLORS.secondary}>{` ${modeText}`}</Text>
        </Text>
        <Text color={UI_COLORS.secondary}>{workspaceLine}</Text>
      </Box>
    </Box>
  )
}

export const Welcome = Mascot
