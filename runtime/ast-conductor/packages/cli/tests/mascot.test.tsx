import { afterEach, describe, expect, it } from 'vitest'
import stringWidth from 'string-width'
import {
  MASCOT_MIN_COLUMNS,
  Mascot,
  WELCOME_TITLE,
  compactWelcomeLine,
  mascotColor,
  mascotFace,
  mascotLines,
  shortWorkspacePath,
  shouldShowMascot,
  welcomeModeLine,
  welcomeWorkspaceLine,
  type MascotState,
} from '../src/ui/Mascot.js'
import { DARK_TERMINAL_BACKGROUND, UI_COLORS, contrastRatio } from '../src/ui/theme.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'

const instances: InkTestInstance[] = []
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount()
})

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
function plain(frame: string): string {
  return frame.replace(ANSI_RE, '')
}

describe('mascot + welcome block', () => {
  it('has a distinct face per state, brand-colored 4-line art, and hides the art below 60 columns', () => {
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
      const lines = mascotLines(state)
      expect(lines).toHaveLength(4)
      expect(lines.join('\n')).toContain(mascotFace(state))
      expect(lines[0]).toContain('╭')
      expect(lines[3]).toBe('   ╱ ╲')
      expect(mascotColor(state)).toBe(expectedColors[state])
      expect(contrastRatio(mascotColor(state), DARK_TERMINAL_BACKGROUND)).toBeGreaterThanOrEqual(4.5)
    }
    expect(MASCOT_MIN_COLUMNS).toBe(60)
    expect(shouldShowMascot(59)).toBe(false)
    expect(shouldShowMascot(60)).toBe(true)
  })

  it('formats the welcome mode/workspace lines and shortens workspace paths', () => {
    expect(welcomeModeLine({ mode: 'live', model: 'deepseek-flash', agent: 'ceo' })).toBe(
      'live · deepseek-flash · ceo',
    )
    expect(welcomeModeLine({ mode: 'mock', model: 'mock', agent: 'ceo' })).toBe('mock · ceo')
    expect(
      welcomeWorkspaceLine('/Users/daniel/Documents/MyVault', 'chat-a5d3b840-03a1-4e00-a64d-08e46781d368', '/Users/daniel'),
    ).toBe('~/Documents/MyVault · 会话 a5d3b840')
    expect(welcomeWorkspaceLine('/tmp/ast-visual/ws-mock', 'chat-initial', '/Users/daniel')).toBe('ws-mock · 会话 chat-initial')
    expect(
      compactWelcomeLine({ mode: 'live', agent: 'ceo', workspace: '/Users/daniel/Documents/MyVault', home: '/Users/daniel' }),
    ).toBe('AST · live · ceo · ~/Documents/MyVault')

    expect(shortWorkspacePath('/home/alice', '/home/alice')).toBe('~')
    expect(shortWorkspacePath('/home/alice/work', '/home/alice')).toBe('~/work')
    expect(shortWorkspacePath('/srv/projects/demo', '/home/alice')).toBe('demo')
  })

  it('renders the compact welcome block: 4-line art + title, mode and workspace rows', async () => {
    const base = {
      version: '1.2.3',
      mode: 'live' as const,
      model: 'deepseek-flash',
      workspace: '/home/alice/project',
      agent: 'ceo',
      sessionId: 'chat-a5d3b840-03a1-4e00-a64d-08e46781d368',
      home: '/home/alice',
    }
    const instance = renderInk(<Mascot {...base} state="waiting" columns={80} />, { columns: 80 })
    instances.push(instance)
    await settle()
    const frame = plain(instance.lastFrame() ?? '')
    expect(frame).toContain(WELCOME_TITLE)
    expect(WELCOME_TITLE).toBe('AST Agent')
    expect(frame).toContain('· by Daniel Li')
    expect(frame).not.toContain('v1.2.3')
    expect(frame).toContain('● live · deepseek-flash · ceo')
    expect(frame).toContain('~/project · 会话 a5d3b840')
    expect(frame).toContain(mascotFace('waiting'))
    expect(frame).toContain('╭─────╮')
    expect(frame).toContain('   ╱ ╲')

    instance.rerender(<Mascot {...base} state="thinking" columns={80} />)
    await settle()
    expect(plain(instance.lastFrame() ?? '')).toContain(mascotFace('thinking'))
    expect(plain(instance.lastFrame() ?? '')).not.toContain(mascotFace('waiting'))

    instance.rerender(<Mascot {...base} state="error" columns={80} />)
    await settle()
    expect(plain(instance.lastFrame() ?? '')).toContain(mascotFace('error'))
  })

  it('collapses to a single AST line below 60 columns with no art and no overflow', async () => {
    const instance = renderInk(
      <Mascot
        state="thinking"
        mode="live"
        model="deepseek-flash"
        workspace="/tmp/project"
        agent="ceo"
        sessionId="chat-a5d3b840-03a1-4e00-a64d-08e46781d368"
        columns={59}
      />,
      { columns: 59 },
    )
    instances.push(instance)
    await settle()
    const frame = plain(instance.lastFrame() ?? '')
    expect(frame).not.toContain('deepseek-flash')
    expect(frame).not.toContain('会话 a5d3b840')
    expect(frame).not.toContain(mascotFace('thinking'))
    expect(frame).not.toContain('╭')
    expect(frame).toContain('AST · live · ceo · project')
    expect(stringWidth(frame)).toBeLessThanOrEqual(59)

    const tiny = renderInk(
      <Mascot state="waiting" mode="live" model="deepseek-flash" workspace="/very/long/workspace" agent="ceo" columns={20} />,
      { columns: 20 },
    )
    instances.push(tiny)
    await settle()
    for (const line of plain(tiny.lastFrame() ?? '').split('\n')) {
      expect(stringWidth(line)).toBeLessThanOrEqual(20)
    }
  })
})
