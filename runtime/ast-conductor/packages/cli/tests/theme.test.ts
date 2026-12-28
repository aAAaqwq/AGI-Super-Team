import { describe, expect, it } from 'vitest'
import { STYLE_PROPS } from '../src/ui/Markdown.js'
import {
  ALT_DARK_TERMINAL_BACKGROUND,
  DARK_TERMINAL_BACKGROUND,
  PROCESS_COLORS,
  SYSTEM_COLORS,
  UI_COLORS,
  contrastRatio,
  relativeLuminance,
} from '../src/ui/theme.js'

describe('terminal color tokens', () => {
  it('keeps every readable text token at WCAG AA (>= 4.5:1) on the real dark Terminal backgrounds', () => {
    const tokens = [
      'brand',
      'text',
      'secondary',
      'error',
      'warn',
      'success',
      'accent',
      'subheading',
      'link',
      'code',
      'codeKeyword',
      'codeText',
    ] as const
    // Real Terminal.app dark profiles: #2A2E3A (seen in screenshots) and #232733.
    expect(DARK_TERMINAL_BACKGROUND).toBe('#2A2E3A')
    expect(ALT_DARK_TERMINAL_BACKGROUND).toBe('#232733')
    for (const background of [DARK_TERMINAL_BACKGROUND, ALT_DARK_TERMINAL_BACKGROUND, '#1e1e1e', '#000000']) {
      for (const token of tokens) {
        const color = UI_COLORS[token]
        expect(contrastRatio(color, background), `${token} on ${background}`).toBeGreaterThanOrEqual(4.5)
      }
    }
    // Brand used to fall short on #2A2E3A at normal weight; guard the brightened value.
    expect(contrastRatio(UI_COLORS.brand, DARK_TERMINAL_BACKGROUND)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(UI_COLORS.brand, ALT_DARK_TERMINAL_BACKGROUND)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(UI_COLORS.secondary, DARK_TERMINAL_BACKGROUND)).toBeGreaterThan(5)
    expect(contrastRatio(UI_COLORS.error, DARK_TERMINAL_BACKGROUND)).toBeGreaterThan(4.5)
  })

  it('defines the brightened brand and visible border tokens', () => {
    expect(UI_COLORS.brand).toBe('#E59373')
    expect(UI_COLORS.border).toBe('#7A8794')
    expect(UI_COLORS.text).toBe('#E6E6E6')
    // Non-text rules/table borders must clear WCAG 3:1 on the real backgrounds.
    for (const background of [DARK_TERMINAL_BACKGROUND, ALT_DARK_TERMINAL_BACKGROUND]) {
      expect(contrastRatio(UI_COLORS.border, background)).toBeGreaterThanOrEqual(3)
    }
  })

  it('computes relative luminance for the sRGB endpoints', () => {
    expect(relativeLuminance('#000000')).toBe(0)
    expect(relativeLuminance('#ffffff')).toBeCloseTo(1, 5)
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 5)
  })

  it('maps ChatTone semantics for process rows and system output', () => {
    expect(PROCESS_COLORS).toEqual({
      info: UI_COLORS.secondary,
      accent: UI_COLORS.accent,
      success: UI_COLORS.success,
      warn: UI_COLORS.warn,
      error: UI_COLORS.error,
    })
    expect(SYSTEM_COLORS.info).toBeUndefined()
    expect(SYSTEM_COLORS.error).toBe(UI_COLORS.error)
    expect(SYSTEM_COLORS.warn).toBe(UI_COLORS.warn)
    expect(SYSTEM_COLORS.success).toBe(UI_COLORS.success)
    expect(SYSTEM_COLORS.accent).toBe(UI_COLORS.accent)
  })

  it('routes Markdown quotes, table notes and code blocks through readable tokens', () => {
    expect(STYLE_PROPS.quote).toEqual({ color: UI_COLORS.secondary, italic: true })
    expect(STYLE_PROPS.codeBlock).toEqual({ color: UI_COLORS.codeText })
    expect(STYLE_PROPS.codeComment).toEqual({ color: UI_COLORS.secondary, italic: true })
    expect(STYLE_PROPS.tableHeader).toEqual({ bold: true, color: UI_COLORS.accent })
    expect(STYLE_PROPS.tableBorder).toEqual({ color: UI_COLORS.border })
    expect(STYLE_PROPS.heading3.color).toBe(UI_COLORS.subheading)
    expect(STYLE_PROPS.codeKeyword.color).toBe(UI_COLORS.codeKeyword)
    expect(STYLE_PROPS.inlineCode.color).toBe(UI_COLORS.code)
    expect(JSON.stringify(STYLE_PROPS)).not.toContain('"gray"')
    expect(JSON.stringify(STYLE_PROPS)).not.toContain('"blue"')
  })
})
