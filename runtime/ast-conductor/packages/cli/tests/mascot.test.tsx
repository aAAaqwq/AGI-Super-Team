import { afterEach, describe, expect, it } from 'vitest'
import stringWidth from 'string-width'
import {
  MASCOT_MIN_COLUMNS,
  Mascot,
  buildMascotStatusLine,
  mascotColor,
  mascotFace,
  mascotLines,
  shouldShowMascot,
  type MascotState,
} from '../src/ui/Mascot.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'

const instances: InkTestInstance[] = []
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount()
})

describe('mascot', () => {
  it('has a distinct face per state and hides below 60 columns', () => {
    const states: MascotState[] = ['waiting', 'thinking', 'done', 'error']
    const faces = states.map((state) => mascotFace(state))
    expect(new Set(faces).size).toBe(4)
    for (const state of states) {
      expect(mascotLines(state).join('\n')).toContain(mascotFace(state))
      expect(mascotColor(state)).toMatch(/^(cyan|yellow|green|red)$/)
    }
    expect(MASCOT_MIN_COLUMNS).toBe(60)
    expect(shouldShowMascot(59)).toBe(false)
    expect(shouldShowMascot(60)).toBe(true)
  })

  it('builds the status line with version, model, workspace and role', () => {
    const line = buildMascotStatusLine({
      version: '1.2.3',
      model: 'deepseek-v4-flash',
      workspace: '/home/alice/work/project',
      agent: 'ceo',
      columns: 80,
      home: '/home/alice',
    })
    expect(line).toBe('v1.2.3 · deepseek-v4-flash · ~/work/project · ceo')
    expect(stringWidth(line)).toBeLessThanOrEqual(80)
  })

  it('truncates long workspaces from the left while keeping the role visible', () => {
    const line = buildMascotStatusLine({
      version: '1.2.3',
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
      model: 'deepseek-v4-flash',
      workspace: '/home/alice/project',
      agent: 'ceo',
      home: '/home/alice',
    }
    const instance = renderInk(<Mascot {...base} state="waiting" columns={80} />, { columns: 80 })
    instances.push(instance)
    await settle()
    expect(instance.lastFrame() ?? '').toContain(mascotFace('waiting'))
    expect(instance.lastFrame() ?? '').toContain('v1.2.3 · deepseek-v4-flash · ~/project · ceo')

    instance.rerender(<Mascot {...base} state="thinking" columns={80} />)
    await settle()
    expect(instance.lastFrame() ?? '').toContain(mascotFace('thinking'))
    expect(instance.lastFrame() ?? '').not.toContain(mascotFace('waiting'))

    instance.rerender(<Mascot {...base} state="error" columns={80} />)
    await settle()
    expect(instance.lastFrame() ?? '').toContain(mascotFace('error'))
  })

  it('renders nothing below 60 columns', async () => {
    const instance = renderInk(
      <Mascot
        state="thinking"
        version="1.2.3"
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
  })
})
