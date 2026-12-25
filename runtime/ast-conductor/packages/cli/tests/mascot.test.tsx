import { afterEach, describe, expect, it } from 'vitest'
import stringWidth from 'string-width'
import {
  MASCOT_MIN_COLUMNS,
  Mascot,
  buildMascotStatusLine,
  compactStatusLine,
  mascotColor,
  mascotFace,
  mascotLines,
  shortWorkspacePath,
  shouldShowMascot,
  type MascotState,
} from '../src/ui/Mascot.js'
import { DARK_TERMINAL_BACKGROUND, UI_COLORS, contrastRatio } from '../src/ui/theme.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'

const instances: InkTestInstance[] = []
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount()
})

describe('mascot', () => {
  it('has a distinct face per state and hides the art below 60 columns', () => {
    const states: MascotState[] = ['waiting', 'thinking', 'approval', 'done', 'error']
    const expectedColors: Record<MascotState, string> = {
      waiting: UI_COLORS.accent,
      thinking: UI_COLORS.warn,
      approval: UI_COLORS.warn,
      done: UI_COLORS.success,
      error: UI_COLORS.error,
    }
    const faces = states.map((state) => mascotFace(state))
    expect(new Set(faces).size).toBe(states.length)
    for (const state of states) {
      expect(mascotLines(state).join('\n')).toContain(mascotFace(state))
      expect(mascotColor(state)).toBe(expectedColors[state])
      expect(contrastRatio(mascotColor(state), DARK_TERMINAL_BACKGROUND)).toBeGreaterThanOrEqual(4.5)
    }
    expect(MASCOT_MIN_COLUMNS).toBe(60)
    expect(shouldShowMascot(59)).toBe(false)
    expect(shouldShowMascot(60)).toBe(true)
  })

  it('builds the status line with version, mode, model, short workspace and role', () => {
    const line = buildMascotStatusLine({
      version: '1.2.3',
      mode: 'live',
      model: 'deepseek-v4-flash',
      workspace: '/home/alice/work/project',
      agent: 'ceo',
      columns: 80,
      home: '/home/alice',
    })
    expect(line).toBe('v1.2.3 · live · deepseek-v4-flash · ~/work/project · ceo')
    expect(stringWidth(line)).toBeLessThanOrEqual(80)
  })

  it('drops the 0.0.0 placeholder, dedupes mock/mock and shortens non-home workspaces', () => {
    const mock = buildMascotStatusLine({
      version: '0.0.0',
      mode: 'mock',
      model: 'mock',
      workspace: '/tmp/ast-visual/ws-mock',
      agent: 'ceo',
      columns: 80,
      home: '/Users/daniel',
    })
    expect(mock).toBe('mock · ws-mock · ceo')
    expect(mock).not.toContain('0.0.0')
    expect(mock).not.toContain('/tmp/ast-visual')

    expect(shortWorkspacePath('/home/alice', '/home/alice')).toBe('~')
    expect(shortWorkspacePath('/home/alice/work', '/home/alice')).toBe('~/work')
    expect(shortWorkspacePath('/srv/projects/demo', '/home/alice')).toBe('demo')
  })

  it('truncates long workspaces from the left while keeping the role visible', () => {
    const line = buildMascotStatusLine({
      version: '1.2.3',
      mode: 'live',
      model: 'deepseek-v4-flash',
      workspace: `/home/alice/${'very-long-segment/'.repeat(8)}project`,
      agent: 'cto',
      columns: 60,
      home: '/home/alice',
    })
    expect(stringWidth(line)).toBeLessThanOrEqual(60)
    expect(line).toContain('…')
    expect(line.endsWith(' · cto')).toBe(true)
  })

  it('renders the ASCII art and status line, and swaps the face with state', async () => {
    const base = {
      version: '1.2.3',
      mode: 'live' as const,
      model: 'deepseek-v4-flash',
      workspace: '/home/alice/project',
      agent: 'ceo',
      home: '/home/alice',
    }
    const instance = renderInk(<Mascot {...base} state="waiting" columns={80} />, { columns: 80 })
    instances.push(instance)
    await settle()
    expect(instance.lastFrame() ?? '').toContain(mascotFace('waiting'))
    expect(instance.lastFrame() ?? '').toContain('v1.2.3 · live · deepseek-v4-flash · ~/project · ceo')

    instance.rerender(<Mascot {...base} state="thinking" columns={80} />)
    await settle()
    expect(instance.lastFrame() ?? '').toContain(mascotFace('thinking'))
    expect(instance.lastFrame() ?? '').not.toContain(mascotFace('waiting'))

    instance.rerender(<Mascot {...base} state="approval" columns={80} />)
    await settle()
    expect(instance.lastFrame() ?? '').toContain(mascotFace('approval'))

    instance.rerender(<Mascot {...base} state="error" columns={80} />)
    await settle()
    expect(instance.lastFrame() ?? '').toContain(mascotFace('error'))
  })

  it('collapses to a one-line mode + role status below 60 columns', async () => {
    const instance = renderInk(
      <Mascot
        state="thinking"
        version="1.2.3"
        mode="live"
        model="deepseek-v4-flash"
        workspace="/tmp/project"
        agent="ceo"
        columns={59}
      />,
      { columns: 59 },
    )
    instances.push(instance)
    await settle()
    const frame = instance.lastFrame() ?? ''
    expect(frame).not.toContain('deepseek-v4-flash')
    expect(frame).not.toContain(mascotFace('thinking'))
    expect(frame).not.toContain('╭')
    expect(frame).toContain(compactStatusLine('live', 'ceo'))
    expect(stringWidth(frame)).toBeLessThanOrEqual(59)
  })
})
