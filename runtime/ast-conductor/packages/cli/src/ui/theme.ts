import type { ChatTone } from '../render/chat.js'

/**
 * Dark-terminal color tokens. Terminal.app's ANSI gray/red/blue land near
 * 1.9–3.1:1 on its dark profile; these values clear WCAG AA (4.5:1) and the
 * nearest xterm-256 fallback stays readable when truecolor is unavailable.
 */
export const UI_COLORS = {
  /**
   * Claude Code-like warm brand: welcome mascot, user prompt, mode hints.
   * Brightened from #D97757 so normal-weight brand text clears 4.5:1 on a real
   * Terminal.app dark background (#2A2E3A), not only ANSI #1e1e1e.
   */
  brand: '#E59373',
  text: '#E6E6E6',
  secondary: '#93A4B5',
  /** Non-text rules/table borders must stay >= 3:1 on the real dark background. */
  border: '#7A8794',
  error: '#FF6B6B',
  warn: '#FFD166',
  success: '#5CD68A',
  accent: '#5FD7E0',
  subheading: '#7AA2F7',
  link: '#7AA2F7',
  code: '#E5C07B',
  codeKeyword: '#D7A6F0',
  codeText: '#D8DEE9',
} as const

export type UiColorToken = keyof typeof UI_COLORS

/**
 * Representative dark Terminal.app background and the darker alternate
 * profile observed on user setups; contrast tests clear both.
 */
export const DARK_TERMINAL_BACKGROUND = '#2A2E3A'
export const ALT_DARK_TERMINAL_BACKGROUND = '#232733'

/** Process/activity rows: neutral track stays secondary; accent highlights delegation flow. */
export const PROCESS_COLORS: Record<ChatTone, string> = {
  info: UI_COLORS.secondary,
  accent: UI_COLORS.accent,
  success: UI_COLORS.success,
  warn: UI_COLORS.warn,
  error: UI_COLORS.error,
}

/** `info` keeps the terminal's default bright foreground so command output stays calm. */
export const SYSTEM_COLORS: Record<ChatTone, string | undefined> = {
  info: undefined,
  accent: UI_COLORS.accent,
  success: UI_COLORS.success,
  warn: UI_COLORS.warn,
  error: UI_COLORS.error,
}

function linearChannel(value: number): number {
  const channel = value / 255
  return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
}

export function relativeLuminance(hex: string): number {
  const red = linearChannel(Number.parseInt(hex.slice(1, 3), 16))
  const green = linearChannel(Number.parseInt(hex.slice(3, 5), 16))
  const blue = linearChannel(Number.parseInt(hex.slice(5, 7), 16))
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

export function contrastRatio(foreground: string, background: string): number {
  const first = relativeLuminance(foreground)
  const second = relativeLuminance(background)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}
