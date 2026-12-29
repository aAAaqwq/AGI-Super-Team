import { afterEach, describe, expect, it } from 'vitest'
import { Text } from 'ink'
import { Composer, RunningStatus, deriveRunningStatus, elapsedSecondsSince, runningStatusPlain } from '../src/ui/Composer.js'
import {
  FOOTER_BUSY_CANCEL_HINT,
  FOOTER_FULL_MIN_COLUMNS,
  FOOTER_HISTORY_SEARCH_HINT,
  FOOTER_RIGHT_MIN_COLUMNS,
  FOOTER_SLASH_MENU_HINT,
  Footer,
  buildFooterLayout,
  footerPlainText,
  footerRightText,
  type FooterInput,
} from '../src/ui/Footer.js'
import { mascotFace } from '../src/ui/Mascot.js'
import { UI_COLORS } from '../src/ui/theme.js'
import { displayWidth } from '../src/render/width.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'

const instances: InkTestInstance[] = []
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount()
})

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
function plain(frame: string): string {
  return frame.replace(ANSI_RE, '')
}

function footerInput(columns: number, overrides: Partial<FooterInput> = {}): FooterInput {
  return {
    state: 'waiting',
    mode: 'live',
    agent: 'ceo',
    model: 'deepseek-flash',
    workspace: '/Users/daniel/Documents/MyVault',
    home: '/Users/daniel',
    columns,
    ...overrides,
  }
}

describe('footer layout by terminal width', () => {
  it('renders full info at >= 100 columns with the right half aligned to the edge', async () => {
    expect(FOOTER_FULL_MIN_COLUMNS).toBe(100)
    const at120 = footerInput(120)
    const line = footerPlainText(at120)
    expect(displayWidth(line)).toBe(120)
    expect(line).toContain(`${mascotFace('waiting')} live · ceo`)
    expect(line).toContain('(shift+tab 审批)')
    expect(line).toContain('? 快捷键')
    expect(line).toContain('ctrl+y 复制')
    expect(line.endsWith('deepseek-flash · ~/Documents/MyVault')).toBe(true)
    expect(line.indexOf('deepseek-flash')).toBeGreaterThan(line.indexOf('ctrl+y'))

    const layout = buildFooterLayout(at120)
    expect(layout.kind).toBe('full')
    expect(layout.gap).toBeGreaterThan(2)
    expect(layout.right?.map((segment) => segment.text).join('')).toBe('deepseek-flash · ~/Documents/MyVault')
    expect(layout.left[0]).toEqual({ text: mascotFace('waiting'), color: UI_COLORS.accent })
    expect(layout.left.some((segment) => segment.color === UI_COLORS.brand)).toBe(true)
    expect(layout.right?.[0]?.color).toBe(UI_COLORS.secondary)

    const instance = renderInk(<Footer {...at120} />, { columns: 120, rows: 4 })
    instances.push(instance)
    await settle()
    const lines = plain(instance.lastFrame() ?? '').split('\n')
    expect(lines).toHaveLength(1)
    expect(displayWidth(lines[0]!)).toBe(120)
    expect(lines[0]).toContain('ctrl+y 复制')
    expect(lines[0]).toContain('deepseek-flash · ~/Documents/MyVault')
  })

  it('drops ctrl+y below 100 columns and omits the right half at 80 columns or narrower', () => {
    const at100 = footerPlainText(footerInput(100))
    expect(displayWidth(at100)).toBe(100)
    expect(at100).toContain('ctrl+y 复制')
    expect(at100).toContain('deepseek-flash · ~/Documents/MyVault')

    const at99Layout = buildFooterLayout(footerInput(99))
    expect(at99Layout.kind).toBe('medium')
    expect(at99Layout.left.map((segment) => segment.text).join('')).not.toContain('ctrl+y')
    expect(at99Layout.right).toBeDefined()
    const at99 = footerPlainText(footerInput(99))
    expect(displayWidth(at99)).toBe(99)
    expect(at99).toContain('shift+tab 审批')
    expect(at99).toContain('deepseek-flash')

    for (const columns of [80, 70, 60]) {
      const layout = buildFooterLayout(footerInput(columns))
      expect(layout.kind).toBe('medium')
      expect(layout.right).toBeUndefined()
      const text = footerPlainText(footerInput(columns))
      expect(text).not.toContain('ctrl+y')
      expect(text).not.toContain('deepseek-flash')
      expect(text).toContain('shift+tab 审批')
      expect(text).toContain('? 快捷键')
      expect(displayWidth(text)).toBeLessThanOrEqual(columns)
    }
    expect(FOOTER_RIGHT_MIN_COLUMNS).toBe(81)
  })

  it('keeps shift+tab discoverable in the compact footer when it fits, then degrades to ?', async () => {
    for (const columns of [59, 46, 40]) {
      const layout = buildFooterLayout(footerInput(columns))
      expect(layout.kind).toBe('compact')
      expect(layout.right).toBeUndefined()
      expect(footerPlainText(footerInput(columns))).toBe(
        `${mascotFace('waiting')} live · ceo · shift+tab · ?`,
      )
    }
    // Too narrow for shift+tab: drop it and keep `?`.
    for (const columns of [29, 20]) {
      expect(footerPlainText(footerInput(columns))).toBe(`${mascotFace('waiting')} live · ceo · ?`)
    }
    const instance = renderInk(<Footer {...footerInput(46)} />, { columns: 46, rows: 4 })
    instances.push(instance)
    await settle()
    const frame = plain(instance.lastFrame() ?? '')
    expect(frame).toBe(`${mascotFace('waiting')} live · ceo · shift+tab · ?`)
    expect(displayWidth(frame)).toBeLessThanOrEqual(46)
  })

  it('switches hints by context and drops unavailable idle shortcuts while busy or approving', () => {
    const busy = footerPlainText(footerInput(120, { context: 'busy' }))
    expect(busy).toContain(`${mascotFace('waiting')} live · ceo · enter 排队 · ${FOOTER_BUSY_CANCEL_HINT}`)
    expect(busy).not.toContain('shift+tab')
    expect(busy).not.toContain('ctrl+y')
    expect(busy).not.toContain('? 快捷键')
    expect(busy).toContain('deepseek-flash · ~/Documents/MyVault')

    const approval = footerPlainText(footerInput(120, { state: 'approval', context: 'approval' }))
    expect(approval).toContain(`${mascotFace('approval')} live · ceo`)
    expect(approval).not.toContain('shift+tab')
    expect(approval).not.toContain('esc 取消')
    expect(approval).not.toContain('ctrl+y')

    const menu = footerPlainText(footerInput(120, { context: 'slash-menu' }))
    expect(menu).toContain(FOOTER_SLASH_MENU_HINT)
    expect(displayWidth(menu)).toBeLessThanOrEqual(120)

    const search = footerPlainText(footerInput(120, { context: 'history-search' }))
    expect(search).toContain(FOOTER_HISTORY_SEARCH_HINT)
    expect(displayWidth(search)).toBeLessThanOrEqual(120)

    // Narrow contextual hints still never overflow.
    for (const context of ['busy', 'approval', 'slash-menu', 'history-search'] as const) {
      for (const columns of [46, 40, 20, 10]) {
        expect(displayWidth(footerPlainText(footerInput(columns, { context })))).toBeLessThanOrEqual(columns)
      }
    }
  })

  it('folds a mock model into the workspace on the right instead of repeating mock · ws', () => {
    expect(
      footerRightText({
        mode: 'mock',
        model: 'mock',
        workspace: '/tmp/ws-mock1',
        home: '/tmp',
      }),
    ).toBe('~/ws-mock1')
    expect(
      footerRightText({
        mode: 'live',
        model: 'deepseek-flash',
        workspace: '/tmp/ws-live',
        home: '/tmp',
      }),
    ).toBe('deepseek-flash · ~/ws-live')
    const mock = footerPlainText(footerInput(120, { mode: 'mock', model: 'mock' }))
    expect(mock.endsWith('ws-mock')).toBe(false)
    expect(mock.trimEnd().endsWith('MyVault')).toBe(true)
    expect(mock).not.toContain('mock · ~/Documents')
  })

  it('truncates long model/workspace/agent values without overflowing any width', () => {
    const long = {
      agent: 'very-long-agent-name',
      model: 'very-long-model-name-that-keeps-going',
      workspace: `/srv/${'long-segment/'.repeat(8)}project`,
      home: '/home/alice',
    }
    for (const columns of [120, 100, 99, 81, 80, 60, 59, 46, 20, 10, 5, 1]) {
      const text = footerPlainText(footerInput(columns, long))
      expect(displayWidth(text)).toBeLessThanOrEqual(columns)
    }
    const at46 = footerPlainText(footerInput(46, long))
    expect(at46).toContain(`${mascotFace('waiting')} live`)
    expect(at46).toContain('?')
  })

  it('replaces the regular hints with a transient notice and truncates it without overflow', () => {
    const notice = { text: '再按一次 Ctrl+C 退出（或 Ctrl+D）', tone: 'warn' as const }
    const at120 = footerPlainText(footerInput(120, { notice }))
    expect(at120).toContain(notice.text)
    expect(at120).not.toContain('shift+tab 审批')
    expect(displayWidth(at120)).toBeLessThanOrEqual(120)

    const at46 = footerPlainText(footerInput(46, { notice }))
    expect(at46).toContain(notice.text)
    expect(displayWidth(at46)).toBeLessThanOrEqual(46)

    for (const columns of [20, 10, 5, 1]) {
      const line = footerPlainText(footerInput(columns, { notice }))
      expect(displayWidth(line)).toBeLessThanOrEqual(columns)
    }

    const error = footerPlainText(footerInput(100, { notice: { text: '复制失败', tone: 'error' } }))
    expect(buildFooterLayout(footerInput(100, { notice: { text: '复制失败', tone: 'error' } })).left.at(-1)?.color).toBe(
      UI_COLORS.error,
    )
    expect(error).toContain('复制失败')
  })
})

describe('composer chrome', () => {
  it('wraps input or approval between full-width rules and keeps the footer', async () => {
    const footer = footerInput(60)
    const instance = renderInk(
      <Composer width={60} footer={footer} status={<Text>STATUS</Text>}>
        <Text>INPUT</Text>
      </Composer>,
      { columns: 60, rows: 10 },
    )
    instances.push(instance)
    await settle()
    const lines = plain(instance.lastFrame() ?? '').split('\n')
    expect(lines[0]).toBe('')
    expect(lines[1]).toBe('STATUS')
    expect(lines[2]).toBe('─'.repeat(60))
    expect(lines[3]).toBe('INPUT')
    expect(lines[4]).toBe('─'.repeat(60))
    expect(lines[5]).toBe(`${mascotFace('waiting')} live · ceo (shift+tab 审批) · ? 快捷键`)
    expect(lines).toHaveLength(6)

    instance.rerender(
      <Composer width={60} footer={footer} approval={<Text>APPROVAL</Text>}>
        <Text>INPUT</Text>
      </Composer>,
    )
    await settle()
    const approvalLines = plain(instance.lastFrame() ?? '').split('\n')
    expect(approvalLines).toEqual([
      '',
      '─'.repeat(60),
      'APPROVAL',
      '─'.repeat(60),
      `${mascotFace('waiting')} live · ceo (shift+tab 审批) · ? 快捷键`,
    ])
  })

  it('maps activity strings to the four running phases', () => {
    expect(deriveRunningStatus('思考中 · ceo', 'ceo')).toEqual({ phase: '思考中', role: 'ceo' })
    expect(deriveRunningStatus('流式输出 · cto', 'ceo')).toEqual({ phase: '流式输出', role: 'cto' })
    expect(deriveRunningStatus('等待批准 · cfo', 'ceo')).toEqual({ phase: '等待批准', role: 'cfo' })
    expect(deriveRunningStatus('工具 · ceo skill', 'ceo')).toEqual({ phase: '处理中', role: 'ceo' })
    expect(deriveRunningStatus('执行中 · cto', 'ceo')).toEqual({ phase: '处理中', role: 'cto' })
    expect(deriveRunningStatus('委派 · CEO → CTO', 'ceo')).toEqual({ phase: '处理中', role: 'ceo' })
    expect(deriveRunningStatus('规划团队', 'ceo')).toEqual({ phase: '处理中', role: 'ceo' })
    expect(deriveRunningStatus(undefined, 'cfo')).toEqual({ phase: '处理中', role: 'cfo' })
  })

  it('renders the running status line and ticks its second counter', async () => {
    expect(elapsedSecondsSince(1000, 3500)).toBe(2)
    expect(elapsedSecondsSince(5000, 1000)).toBe(0)
    expect(runningStatusPlain({ phase: '流式输出', role: 'cto' }, 4)).toBe('✻ 流式输出… · cto · 4s (esc 取消)')
    expect(runningStatusPlain({ phase: '等待批准', role: 'ceo' }, 4)).toBe('✻ 等待批准… · ceo (esc 取消)')
    expect(runningStatusPlain({ phase: '处理中', role: 'ceo' }, 4)).toBe('✻ 处理中… · ceo · 4s (esc 取消)')
    expect(runningStatusPlain({ phase: '处理中', role: 'ceo' }, 4, 2)).toBe('✻ 处理中… · ceo · 4s · 排队 2 (esc 取消)')

    const startedAt = Date.now()
    const instance = renderInk(
      <RunningStatus phase="思考中" role="ceo" startedAt={startedAt} />,
      { columns: 60, rows: 4 },
    )
    instances.push(instance)
    await settle()
    expect(plain(instance.lastFrame() ?? '')).toBe('✻ 思考中… · ceo · 0s (esc 取消)')

    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 1100))
    await settle()
    const after = plain(instance.lastFrame() ?? '')
    expect(after).toBe('✻ 思考中… · ceo · 1s (esc 取消)')
    expect(displayWidth(after)).toBeLessThanOrEqual(60)
  })

  it('omits the ticking timer while waiting for approval', async () => {
    const startedAt = Date.now() - 5000
    const instance = renderInk(<RunningStatus phase="等待批准" role="ceo" startedAt={startedAt} />, {
      columns: 60,
      rows: 4,
    })
    instances.push(instance)
    await settle()
    const frame = plain(instance.lastFrame() ?? '')
    expect(frame).toBe('✻ 等待批准… · ceo (esc 取消)')
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 1100))
    await settle()
    expect(plain(instance.lastFrame() ?? '')).toBe('✻ 等待批准… · ceo (esc 取消)')
  })
})
