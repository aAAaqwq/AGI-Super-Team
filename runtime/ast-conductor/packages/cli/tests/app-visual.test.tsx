import { afterEach, describe, expect, it } from 'vitest'
import { displayWidth } from '../src/render/width.js'
import { computeActiveRowsBudget } from '../src/ui/App.js'
import { systemInfoLineKind, systemInfoLineStyle } from '../src/ui/EventList.js'
import { Mascot, buildMascotStatusLine, compactStatusLine, mascotFace } from '../src/ui/Mascot.js'
import { formatStartupBanner, shortSessionId } from '../src/ui/chat-session.js'
import { UI_COLORS } from '../src/ui/theme.js'
import { renderInk, settle } from './helpers/ink-harness.js'
import {
  cleanupVisual,
  makeHarness,
  now,
  plainLines,
  renderApp,
  replyConductor,
  stripAnsi,
  submit,
  trackInstance,
  waitForFrame,
} from './helpers/visual-harness.js'

afterEach(cleanupVisual)

describe('slash command widths and echoes', () => {
  it('passes columns to /help and /agent so narrow output wraps instead of overflowing', async () => {
    const harness = makeHarness()
    const conductor = replyConductor('unused')
    const instance = renderApp(harness, conductor, { columns: 46, rows: 60, version: '0.0.0' })
    await settle()

    await submit(instance, '/agent')
    const agentFrame = await waitForFrame(instance, (frame) => frame.includes('当前角色：ceo'))
    const agentLines = plainLines(agentFrame)
    expect(agentLines.some((line) => line.includes('› /agent'))).toBe(true)
    expect(agentFrame).toContain('governor  Governor')
    for (const line of agentLines) expect(displayWidth(line)).toBeLessThanOrEqual(46)
    expect(agentFrame).not.toContain('…')

    await submit(instance, '/help')
    const helpFrame = await waitForFrame(instance, (frame) => frame.includes('可用命令'))
    const helpLines = plainLines(helpFrame)
    expect(helpFrame).toContain('› /help')
    // Narrow help packs commands inline and separates the hint with a blank row.
    const heading = helpLines.findIndex((line) => line.includes('可用命令'))
    const hint = helpLines.findIndex((line) => line.startsWith('提示：'))
    expect(heading).toBeGreaterThanOrEqual(0)
    expect(hint).toBeGreaterThan(heading)
    const helpBlock = helpLines.slice(heading, hint + 1)
    expect(helpBlock.some((line) => /^  \//u.test(line))).toBe(true)
    expect(helpBlock.some((line) => line.startsWith('    '))).toBe(false)
    for (const line of helpLines) expect(displayWidth(line)).toBeLessThanOrEqual(46)
  })

  it('separates the /help heading from command rows and hint rows at 46 columns', async () => {
    const harness = makeHarness({ mode: 'mock' })
    const conductor = replyConductor('unused')
    const instance = renderApp(harness, conductor, {
      columns: 46,
      rows: 20,
      mode: 'mock',
      model: 'mock',
      version: '0.0.0',
    })
    await settle()
    await submit(instance, '/help')
    const frame = await waitForFrame(instance, (text) => text.includes('可用命令'))
    const lines = plainLines(frame)
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(46)

    const heading = lines.find((line) => line.trim() === '可用命令：')
    expect(heading).toBeDefined()
    const commandLines = lines.filter((line) => /^ {2}\//u.test(line))
    expect(commandLines.length).toBeGreaterThan(0)
    for (const line of commandLines) {
      expect(systemInfoLineKind(line)).toBe('command')
      expect(systemInfoLineStyle(line)).toEqual({ color: UI_COLORS.accent, bold: true })
    }
    expect(systemInfoLineKind(heading!)).toBe('normal')
    expect(systemInfoLineStyle(heading!)).toEqual({})
    expect(systemInfoLineStyle(heading!)).not.toEqual(systemInfoLineStyle(commandLines[0]!))

    const hint = lines.find((line) => line.startsWith('提示：'))
    expect(hint).toBeDefined()
    expect(systemInfoLineStyle(hint!)).toEqual({ color: UI_COLORS.secondary })
  })

  it('shows the full /agent index at 100 columns without truncation or star markers', async () => {
    const harness = makeHarness()
    const conductor = replyConductor('unused')
    const instance = renderApp(harness, conductor, { columns: 100, rows: 60 })
    await settle()
    await submit(instance, '/agent')
    const frame = await waitForFrame(instance, (text) => text.includes('当前角色：ceo'))
    expect(frame).toContain('Linus Torvalds')
    expect(frame).toContain('Richard Feynman')
    expect(frame).not.toContain('…')
    expect(frame).not.toMatch(/\* \s*\d+\s+ceo/)
    for (const line of plainLines(frame)) expect(displayWidth(line)).toBeLessThanOrEqual(100)
  })

  it('echoes slash commands before their output and keeps switch copy, prompt and status in sync', async () => {
    const harness = makeHarness()
    const conductor = replyConductor('unused')
    const instance = renderApp(harness, conductor, { columns: 100, rows: 40 })
    await settle()

    await submit(instance, '/help')
    const helpFrame = await waitForFrame(instance, (text) => text.includes('可用命令'))
    const helpLines = plainLines(helpFrame)
    const helpEcho = helpLines.findIndex((line) => line.includes('› /help'))
    const helpOutput = helpLines.findIndex((line) => line.includes('可用命令'))
    expect(helpEcho).toBeGreaterThanOrEqual(0)
    expect(helpOutput).toBeGreaterThan(helpEcho)
    expect(helpLines[helpEcho + 1]).toBe('')

    await submit(instance, '/agent cto')
    const switched = await waitForFrame(instance, (text) => text.includes('已切换到 cto') && text.includes('cto ›'))
    const lines = plainLines(switched)
    const echo = lines.findIndex((line) => line.includes('› /agent cto'))
    const output = lines.findIndex((line) => line.includes('已切换到 cto'))
    expect(echo).toBeGreaterThanOrEqual(0)
    expect(output).toBeGreaterThan(echo)
    // Status line and prompt both moved to cto.
    expect(lines.some((line) => line.includes('· mock · ') && line.endsWith(' · cto'))).toBe(true)
    expect(switched).toContain(mascotFace('waiting'))
    expect(switched).not.toContain('当前角色：cto')
  })

  it('echoes /ask as one command row and still sends only the message to the conductor', async () => {
    const calls: Array<{ readonly agent: string | undefined; readonly message: string }> = []
    const conductor = replyConductor('预算充足', (input) => {
      calls.push({ agent: input.agent, message: input.message })
    })
    const harness = makeHarness()
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32 })
    await settle()

    await submit(instance, '/ask cfo 预算多少')
    const frame = await waitForFrame(instance, (text) => text.includes('预算充足'))
    expect(calls).toEqual([{ agent: 'cfo', message: '预算多少' }])
    expect(frame).toContain('› /ask cfo 预算多少')
    expect(frame).not.toContain('› 预算多少')
  })

  it('echoes unknown commands before their error line', async () => {
    const harness = makeHarness()
    const conductor = replyConductor('unused')
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32 })
    await settle()
    await submit(instance, '/nope')
    const frame = await waitForFrame(instance, (text) => text.includes('AST_UNKNOWN_COMMAND'))
    const lines = plainLines(frame)
    const echo = lines.findIndex((line) => line.includes('› /nope'))
    const error = lines.findIndex((line) => line.includes('未知命令 /nope'))
    expect(echo).toBeGreaterThanOrEqual(0)
    expect(error).toBeGreaterThan(echo)
    expect(lines[error - 1]).toBe('')
  })
})

describe('mode visibility and startup chrome', () => {
  it('keeps live mode, short workspace and role in the status line after the banner scrolls or clears', async () => {
    const harness = makeHarness({
      mode: 'live',
      sessionId: 'chat-a5d3b840-03a1-4e00-a64d-08e46781d368',
    })
    const conductor = replyConductor('unused')
    const instance = renderApp(harness, conductor, {
      columns: 100,
      rows: 30,
      mode: 'live',
      model: 'deepseek-flash',
      version: '0.0.0',
      workspace: '/tmp/ast-visual/ws-live',
    })
    await settle()
    const initial = instance.lastFrame() ?? ''
    expect(plainLines(initial)[0]).toBe('会话 a5d3b840 · live')
    expect(initial).not.toContain('会话 a5d3b840 · live · /help 查看命令')
    // The prompt row keeps the /help hint; the startup banner no longer repeats it.
    expect(initial).toContain('输入任务，/help 查看命令')
    expect(initial).not.toContain('a5d3b840-03a1')
    expect(initial).not.toContain('v0.0.0')
    expect(initial).toContain('live · deepseek-flash · ws-live · ceo')
    expect(initial).not.toContain('/tmp/ast-visual/ws-live')

    await submit(instance, '/clear')
    const cleared = await waitForFrame(instance, (text) => text.includes('已清屏'))
    expect(cleared).not.toContain('会话 a5d3b840')
    expect(cleared).toContain('live · deepseek-flash · ws-live · ceo')
    expect(cleared).toContain(mascotFace('waiting'))
  })

  it('collapses to a minimal mode + role status below 60 columns and leaves no stray mascot output', async () => {
    const harness = makeHarness({ sessionId: 'chat-a5d3b840-03a1-4e00-a64d-08e46781d368' })
    const conductor = replyConductor('unused')
    const instance = renderApp(harness, conductor, {
      columns: 46,
      rows: 20,
      mode: 'live',
      model: 'deepseek-flash',
      version: '0.0.0',
      workspace: '/tmp/ast-visual/ws-live',
    })
    await settle()
    const initial = plainLines(instance.lastFrame() ?? '')
    for (const line of initial) expect(displayWidth(line)).toBeLessThanOrEqual(46)
    const initialText = initial.join('\n')
    expect(initialText).not.toContain('╭')
    expect(initialText).not.toContain('deepseek-flash')
    expect(initialText).not.toContain('v0.0.0')
    expect(initialText).toContain('live · ceo')
    expect(initialText).toContain('ceo ›')
    expect(initialText).toContain('输入任务，/help 查看命令')
    expect(initial.filter((line) => line.trim().length > 0)).toHaveLength(4)

    await submit(instance, '/clear')
    const cleared = await waitForFrame(instance, (text) => text.includes('已清屏'))
    const clearedLines = plainLines(cleared)
    for (const line of clearedLines) expect(displayWidth(line)).toBeLessThanOrEqual(46)
    const clearedText = clearedLines.join('\n')
    expect(clearedText).not.toContain('╭')
    expect(clearedText).toContain('live · ceo')
    // Confirmation + compact status + prompt + hint; no residual character rows.
    expect(clearedLines.filter((line) => line.trim().length > 0)).toHaveLength(4)
  })

  it('shortens the resume banner id on a resumed first screen', async () => {
    const conductor = replyConductor('unused')
    const harness = makeHarness({ sessionId: 'chat-a5d3b840-03a1-4e00-a64d-08e46781d368' })
    const session = harness.store.save({
      ...harness.session,
      messages: [{ id: 'm1', role: 'user', text: '上一轮任务', at: now() }],
    })
    const instance = renderApp({ ...harness, session }, conductor, {
      columns: 80,
      rows: 30,
      resumed: true,
    })
    await settle()
    const frame = instance.lastFrame() ?? ''
    expect(frame).toContain('已恢复会话 a5d3b840')
    expect(frame).not.toContain('a5d3b840-03a1')
    expect(frame).toContain('上一轮任务')
  })

  it('builds short startup labels for both session ids and workspaces', () => {
    const id = 'chat-a5d3b840-03a1-4e00-a64d-08e46781d368'
    expect(shortSessionId(id)).toBe('a5d3b840')
    expect(formatStartupBanner({ id }, 'live', 100)).toBe('会话 a5d3b840 · live')
    expect(
      buildMascotStatusLine({
        version: '0.0.0',
        mode: 'live',
        model: 'deepseek-flash',
        workspace: '/tmp/ast-visual/ws-live',
        agent: 'ceo',
        columns: 100,
        home: '/Users/daniel',
      }),
    ).toBe('live · deepseek-flash · ws-live · ceo')
    expect(compactStatusLine('live', 'ceo')).toBe('live · ceo')
    const narrowBudget = computeActiveRowsBudget({
      windowRows: 20,
      columns: 46,
      busy: false,
      inputRows: 1,
      hasCompletion: false,
      hasApproval: false,
      showHint: true,
    })
    const wideBudget = computeActiveRowsBudget({
      windowRows: 20,
      columns: 80,
      busy: false,
      inputRows: 1,
      hasCompletion: false,
      hasApproval: false,
      showHint: true,
    })
    // Narrow keeps only the compact status (1 row + margin) instead of the 6-row mascot block.
    expect(narrowBudget).toBe(wideBudget + 4)
  })
})

describe('narrow terminal output', () => {
  it('keeps the compact status and prompt inside 46 columns with no mascot or extra rows', async () => {
    const harness = makeHarness({ mode: 'mock' })
    const conductor = replyConductor('unused')
    const instance = renderApp(harness, conductor, {
      columns: 46,
      rows: 20,
      mode: 'mock',
      model: 'mock',
      version: '0.0.0',
      workspace: '/tmp/ast-visual/ws-mock',
    })
    await settle()
    const lines = plainLines(instance.lastFrame() ?? '')
    const nonEmpty = lines.filter((line) => line.trim().length > 0)
    expect(nonEmpty).toHaveLength(4)
    expect(nonEmpty[0]).toContain('会话 ')
    expect(nonEmpty.some((line) => line === 'mock · ceo')).toBe(true)
    expect(nonEmpty.some((line) => line.includes('ceo ›'))).toBe(true)
    expect(nonEmpty.some((line) => line.includes('输入任务，/help 查看命令'))).toBe(true)
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(46)
    expect(lines.join('\n')).not.toContain('╭')
    expect(lines.join('\n')).not.toContain('^‿^')
    expect(lines.join('\n')).not.toContain('·‿·')
  })
})

describe('mascot compact line', () => {
  it('renders mode and role only', async () => {
    const instance = trackInstance(
      renderInk(
        <Mascot state="waiting" version="0.0.0" mode="live" model="deepseek-flash" workspace="/tmp/x" agent="cto" columns={46} />,
        { columns: 46, rows: 10 },
      ),
    )
    await settle()
    expect(stripAnsi(instance.lastFrame() ?? '')).toContain('live · cto')
  })
})
