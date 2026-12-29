import { afterEach, describe, expect, it } from 'vitest'
import { Box, Text } from 'ink'
import type {
  ChatTurnEvent,
  ChatTurnHandle,
  ChatTurnResult,
  Conductor,
} from '@ast/conductor'
import type { ChatItem } from '../src/render/chat.js'
import { displayWidth } from '../src/render/width.js'
import { App, computeFrameHeight, computeChromeRows } from '../src/ui/App.js'
import { EventList, completedTranscriptRows, truncateDisplayTokenAware, wrapUserText } from '../src/ui/EventList.js'
import {
  FOOTER_BUSY_CANCEL_HINT,
  FOOTER_HISTORY_SEARCH_HINT,
  FOOTER_SLASH_MENU_HINT,
} from '../src/ui/Footer.js'
import { ShortcutsOverlay } from '../src/ui/ShortcutsOverlay.js'
import { SlashMenu } from '../src/ui/SlashMenu.js'
import { buildShortcutLines } from '../src/ui/keymap.js'
import { buildSlashMenu, buildSlashMenuLines } from '../src/ui/slash-menu.js'
import { SLASH_COMMANDS } from '../src/commands/chat-commands.js'
import { createInputState, type CompletionConfig } from '../src/ui/input-model.js'
import { UI_COLORS } from '../src/ui/theme.js'
import { mascotFace } from '../src/ui/Mascot.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'
import {
  approvalConductor,
  cleanupVisual,
  makeHarness,
  makeReceipt,
  now,
  plainLines,
  renderApp,
  submit,
  waitForFrame,
} from './helpers/visual-harness.js'
import { ApprovalBroker } from '../src/approval/bridge.js'
import { manifest } from './helpers/visual-harness.js'


afterEach(cleanupVisual)

const instances: InkTestInstance[] = []
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount()
})

interface StyledNode {
  readonly text: string
  readonly color?: string | undefined
  readonly bold?: boolean | undefined
}

/** Walks an unrendered React element tree (test frames carry no ANSI colors). */
function collectStyled(node: unknown, out: StyledNode[] = []): StyledNode[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') return out
  if (Array.isArray(node)) {
    for (const child of node) collectStyled(child, out)
    return out
  }
  if (typeof node !== 'object') return out
  const element = node as {
    readonly type?: unknown
    readonly props?: { readonly children?: unknown; readonly color?: string; readonly bold?: boolean }
  }
  if (typeof element.type === 'function' && element.type !== Text && element.type !== Box) {
    // Project components in the tree (ShortcutRow) are pure props->element; Ink's
    // Text/Box read context and must be inspected as host elements instead.
    if (!element.props) return out
    return collectStyled((element.type as (props: unknown) => unknown)(element.props), out)
  }
  const props = element.props
  if (props === undefined) return out
  if (typeof props.children === 'string') {
    out.push({ text: props.children, color: props.color, bold: props.bold })
  } else if (props.children !== undefined) {
    collectStyled(props.children, out)
  }
  return out
}

function plain(frame: string): string {
  return frame.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

function footerLine(frame: string): string {
  return plainLines(frame).find((line) => /^[^ ]{3} (mock|live) · /.test(line)) ?? ''
}

function slowConductor() {
  let turns = 0
  let cancelReason: string | undefined
  let markStarted!: () => void
  const started = new Promise<void>((resolveStarted) => {
    markStarted = resolveStarted
  })
  let releaseCancel!: () => void
  const cancelGate = new Promise<void>((resolveGate) => {
    releaseCancel = resolveGate
  })
  const conductor = {
    chatTurn: (input: Parameters<Conductor['chatTurn']>[0]) => {
      turns += 1
      const runId = `run-slow-${turns}`
      const agent = input.agent ?? 'ceo'
      const receipt = makeReceipt(runId, {
        status: 'failed',
        agents: [agent],
        error: { code: 'AST_EXECUTOR_CANCELLED', message: 'cancelled' },
      })
      let resolveResult!: (result: ChatTurnResult) => void
      const result = new Promise<ChatTurnResult>((resolvePromise) => {
        resolveResult = resolvePromise
      })
      let seq = 0
      async function* events(): AsyncGenerator<ChatTurnEvent> {
        yield {
          runId,
          seq: (seq += 1),
          at: now(seq),
          state: 'chatting',
          type: 'chat.turn.started',
          chatId: input.chatId,
          agent,
          userMessage: input.message,
        }
        markStarted()
        await cancelGate
        yield {
          runId,
          seq: (seq += 1),
          at: now(seq),
          state: 'failed',
          type: 'error',
          code: 'AST_EXECUTOR_CANCELLED',
          message: cancelReason ?? 'cancelled',
        }
        yield { runId, seq: (seq += 1), at: now(seq), state: 'failed', type: 'receipt', receipt, message: 'Receipt failed' }
      }
      return {
        runId,
        events: events(),
        result,
        cancel(reason?: string): void {
          cancelReason = reason
          releaseCancel()
          resolveResult({
            runId,
            chatId: input.chatId,
            agent,
            status: 'cancelled',
            text: '',
            receipt,
            agents: [agent],
            children: [],
            delegations: [],
            agentSessions: {},
          })
        },
      } satisfies ChatTurnHandle
    },
    getReceipt: async () => null,
    getAgentSessions: () => ({}),
    closeChat: async () => {},
    shutdown: async () => {},
    memoryReview: async () => ({ implemented: false, candidates: [] }),
  } as unknown as Conductor
  return { conductor, started, cancelReason: () => cancelReason }
}

function seededApp(
  messages: Array<{ readonly id: string; readonly role: 'user' | 'assistant'; readonly text: string }>,
  options: { readonly columns?: number; readonly rows?: number; readonly clipboard?: (text: string) => { ok: true } | { ok: false; code: 'AST_CLIPBOARD_UNAVAILABLE'; message: string } } = {},
): { readonly instance: InkTestInstance; readonly harness: ReturnType<typeof makeHarness> } {
  const harness = makeHarness({ mode: 'mock' })
  const session = {
    ...harness.session,
    messages: messages.map((message, index) => ({ ...message, at: now(index + 1) })),
  }
  harness.store.save(session)
  const conductor = {
    chatTurn: () => {
      throw new Error('unexpected chatTurn')
    },
    getReceipt: async () => null,
    getAgentSessions: () => ({}),
    closeChat: async () => {},
    shutdown: async () => {},
    memoryReview: async () => ({ implemented: false, candidates: [] }),
  } as unknown as Conductor
  const instance = renderInk(
    <App
      session={session}
      resumed={false}
      mode="mock"
      workspace={harness.workspace}
      configWorkspace={harness.workspace}
      conductor={conductor}
      broker={harness.broker}
      sessionStore={harness.store}
      manifest={manifest}
      model="mock"
      version="1.2.3"
      home={harness.home}
      {...(options.clipboard !== undefined ? { clipboard: options.clipboard } : {})}
    />,
    { columns: options.columns ?? 100, rows: options.rows ?? 30 },
  )
  instances.push(instance)
  return { instance, harness }
}

describe('bottom-anchored composer', () => {
  it('plans the dynamic frame so short transcripts leave the gap before the composer', () => {
    const chrome = computeChromeRows({
      busy: false,
      inputRows: 1,
      hasCompletion: false,
      hasApproval: false,
    })
    expect(chrome).toBe(5)
    expect(computeFrameHeight({ windowRows: 30, completedRows: 4, chromeRows: chrome, busy: false })).toBe(25)
    expect(computeFrameHeight({ windowRows: 20, completedRows: 1, chromeRows: chrome, busy: false })).toBe(18)
    // Old history overflows; frame shrinks to chrome so the composer stays pinned.
    expect(computeFrameHeight({ windowRows: 30, completedRows: 100, chromeRows: chrome, busy: false })).toBe(5)
    // Busy keeps a small active slot even when history fills the screen.
    expect(
      computeFrameHeight({ windowRows: 30, completedRows: 100, chromeRows: 6, busy: true }),
    ).toBe(11)
  })

  it('pins the composer to the bottom of 120x30 and 46x20 screens with the gap above it', async () => {
    // One terminal row is reserved for Ink's trailing newline so the static
    // top never scrolls off; the debug frame carries static + dynamic rows.
    const wideHarness = makeHarness({ mode: 'mock' })
    const wide = renderApp(wideHarness, idleTurns(), { columns: 120, rows: 30, mode: 'mock', model: 'mock' })
    await settle()
    const wideLines = plainLines(wide.lastFrame() ?? '')
    expect(wideLines).toHaveLength(29)
    expect(wideLines[0]).toContain('╭─────╮')
    const wideFooter = wideLines.at(-1) ?? ''
    expect(wideFooter.startsWith(`${mascotFace('waiting')} mock · ceo (shift+tab 审批) · ? 快捷键 · ctrl+y 复制`)).toBe(true)
    expect(wideFooter.endsWith(wideHarness.workspace.split('/').pop() ?? '')).toBe(true)
    expect(wideFooter).not.toMatch(/ {2,}mock · /)
    const wideRuleIndex = wideLines.findIndex((line) => /^─+$/.test(line))
    expect(wideRuleIndex).toBeGreaterThan(15)
    expect(wideLines[wideRuleIndex + 1]).toBe('› 输入任务，/help 查看命令')
    expect(wideLines.filter((line) => line.trim().length > 0)).toHaveLength(8)

    const narrowHarness = makeHarness({ mode: 'mock' })
    const narrow = renderApp(narrowHarness, idleTurns(), { columns: 46, rows: 20, mode: 'mock', model: 'mock' })
    await settle()
    const narrowLines = plainLines(narrow.lastFrame() ?? '')
    expect(narrowLines).toHaveLength(19)
    expect(narrowLines[0]).toBe(`AST · mock · ceo · ${narrowHarness.workspace.split('/').pop()}`)
    expect(narrowLines.at(-1)).toBe(`${mascotFace('waiting')} mock · ceo · shift+tab · ?`)
    expect(narrowLines.filter((line) => line.trim().length > 0)).toHaveLength(5)
    const narrowRuleIndex = narrowLines.findIndex((line) => /^─+$/.test(line))
    expect(narrowRuleIndex).toBeGreaterThan(10)
    for (const line of narrowLines) expect(displayWidth(line)).toBeLessThanOrEqual(46)
  })

  it('keeps the composer pinned and does not duplicate static history when content is long', async () => {
    const longAnswer = Array.from({ length: 80 }, (_, index) => `- 第 ${index + 1} 条要点`).join('\n')
    const { instance } = seededApp(
      [
        { id: 'u1', role: 'user', text: '请给出完整分析' },
        { id: 'a1', role: 'assistant', text: longAnswer },
      ],
      { columns: 80, rows: 20 },
    )
    await settle()
    const lines = plainLines(instance.lastFrame() ?? '')
    expect(lines.at(-1)).toMatch(/^[^ ]{3} mock · ceo \(shift\+tab 审批\)/)
    expect(lines.filter((line) => line === '› 请给出完整分析')).toHaveLength(1)
    expect(lines.filter((line) => line.includes('╭─────╮'))).toHaveLength(1)
    expect(lines.join('\n')).toContain('第 80 条要点')
    expect(lines.join('\n')).toContain('› 输入任务，/help 查看命令')
  })

  it('budgets the active streaming region inside the frame so a long answer never pushes the composer out', async () => {
    const slow = slowConductor()
    const harness = makeHarness({ mode: 'mock' })
    const instance = renderApp(harness, slow.conductor, { columns: 80, rows: 20, mode: 'mock', model: 'mock' })
    await settle()
    await submit(instance, '长回答')
    await slow.started
    const frame = await waitForFrame(instance, (text) => text.includes('✻ 思考中… · ceo'))
    const lines = plainLines(frame)
    expect(lines).toHaveLength(19)
    expect(lines.at(-1)).toContain(`${mascotFace('thinking')} mock · ceo · enter 排队 · ${FOOTER_BUSY_CANCEL_HINT}`)
    expect(lines.some((line) => line.startsWith('✻ 思考中… · ceo · ') && line.endsWith('(esc 取消)'))).toBe(true)
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(80)
    instance.stdin.type('\x1b')
    await waitForFrame(instance, (text) => text.includes('已取消'))
  })
})

function idleTurns(): Conductor {
  return {
    chatTurn: () => {
      throw new Error('unexpected chatTurn')
    },
    getReceipt: async () => null,
    getAgentSessions: () => ({}),
    closeChat: async () => {},
    shutdown: async () => {},
    memoryReview: async () => ({ implemented: false, candidates: [] }),
  } as unknown as Conductor
}

describe('overlay and menu visual hierarchy', () => {
  it('styles the shortcuts overlay title white bold, groups secondary, keys brand bold with aligned close hint', () => {
    const lines = buildShortcutLines(100)
    expect(lines.some((line) => line.kind === 'spacer')).toBe(true)
    const styled = collectStyled(ShortcutsOverlay({ width: 100, lines }))
    expect(styled.some((node) => node.text === '快捷键' && node.color === UI_COLORS.text && node.bold === true)).toBe(true)
    expect(styled.some((node) => node.text === '对话' && node.color === UI_COLORS.secondary && node.bold !== true)).toBe(true)
    expect(styled.some((node) => node.text.startsWith('shift+tab') && node.color === UI_COLORS.brand && node.bold === true)).toBe(true)
    expect(styled.some((node) => node.text === 'esc' && node.color === UI_COLORS.brand && node.bold === true)).toBe(true)
    expect(styled.some((node) => node.text === ' 关闭' && node.color === UI_COLORS.secondary)).toBe(true)
    // Close hint starts in the key-name column, alongside the keys.
    const close = lines.at(-1)
    expect(close?.kind).toBe('hint')
    expect(close?.text).toBe('  esc 关闭')
  })

  it('aligns slash menu descriptions and distinguishes selected (brand bold) from unselected (accent)', () => {
    const config: CompletionConfig = { commands: SLASH_COMMANDS }
    const model = buildSlashMenu(createInputState({ initialValue: '/' }), config)
    const lines = buildSlashMenuLines(model, 0, 80)
    const styled = collectStyled(SlashMenu({ lines }))
    const selectedUsage = styled.find((node) => node.color === UI_COLORS.brand && node.bold === true && node.text.includes('/agent'))
    const unselectedUsage = styled.find((node) => node.color === UI_COLORS.accent && node.text.includes('/ceo'))
    expect(selectedUsage?.text).toContain('/agent [id|序号]')
    expect(unselectedUsage).toBeDefined()
    expect(styled.some((node) => node.color === UI_COLORS.secondary && node.text.includes('切回 CEO'))).toBe(true)
    const columns = lines.map((line) =>
      displayWidth(line.text.slice(0, line.text.indexOf(line.description ?? ''))),
    )
    expect(new Set(columns).size).toBe(1)
  })

  it('shows the slash-menu contextual footer hint while the menu is open and clears it on close', async () => {
    const harness = makeHarness({ mode: 'mock' })
    const instance = renderApp(harness, idleTurns(), { columns: 100, rows: 30, mode: 'mock', model: 'mock' })
    await settle()
    instance.stdin.type('/')
    const opened = await waitForFrame(instance, (text) => text.includes('▸ /agent'))
    expect(plainLines(opened).some((line) => line.includes(FOOTER_SLASH_MENU_HINT))).toBe(true)
    instance.stdin.type('\x1b')
    const closed = await waitForFrame(instance, (text) => text.includes('› /') && !text.includes('▸ /agent'))
    expect(closed).not.toContain(FOOTER_SLASH_MENU_HINT)
    expect(footerLine(closed)).toContain('(shift+tab 审批)')

    const narrowHarness = makeHarness({ mode: 'mock' })
    const narrow = renderApp(narrowHarness, idleTurns(), { columns: 46, rows: 20, mode: 'mock', model: 'mock' })
    await settle()
    narrow.stdin.type('/')
    const narrowFrame = await waitForFrame(narrow, (text) => text.includes('▸ /agent'))
    const hintLine = plainLines(narrowFrame).find((line) => line.includes('↑↓ 选择')) ?? ''
    expect(hintLine).toContain('esc 关闭')
    expect(displayWidth(hintLine)).toBeLessThanOrEqual(46)
  })
})

describe('narrow transcript layout', () => {
  it('hangs wrapped user message continuations two spaces under the first line at 46 columns', async () => {
    const text = '请用一句话介绍这个项目，并说明它解决的核心问题是什么？'
    const wrapped = wrapUserText(text, 46 - 2)
    expect(wrapped.length).toBeGreaterThan(1)
    const items: ChatItem[] = [{ kind: 'user', id: 'u', text, at: now() }]
    const instance = renderInk(<EventList items={items} width={46} />, { columns: 46, rows: 20 })
    instances.push(instance)
    await settle()
    const lines = plainLines(instance.lastFrame() ?? '')
    expect(lines[0]!.startsWith('› ')).toBe(true)
    expect(wrapped[0]).toBe(lines[0]!.slice(2))
    for (let index = 1; index < lines.length; index += 1) {
      const line = lines[index]!
      expect(line.startsWith('  ')).toBe(true)
      expect(line.startsWith('›')).toBe(false)
      expect(line).toBe(`  ${wrapped[index]}`)
      expect(displayWidth(line)).toBeLessThanOrEqual(46)
    }
  })

  it('never truncates a receipt role token into ce… at 46 columns', async () => {
    const longReceipt = makeReceipt('run-narrow-1234', { status: 'pending', agents: ['ceo', 'cto', 'governor'] })
    longReceipt.receipt_id = 'receipt-fbe89be8-1234-4567-89ab-cdef01234567'
    const items: ChatItem[] = [
      {
        kind: 'receipt',
        id: 'r-long',
        runId: 'run-narrow-1234',
        receipt: longReceipt,
        at: now(),
        detail: ['receipt_id: receipt-fbe89be8-1234'],
      },
    ]
    const instance = renderInk(<EventList items={items} width={46} />, { columns: 46, rows: 10 })
    instances.push(instance)
    await settle()
    const line = plainLines(instance.lastFrame() ?? '')[0] ?? ''
    expect(displayWidth(line)).toBeLessThanOrEqual(46)
    expect(line).toContain('回执 receipt-fbe89be8')
    expect(line).not.toContain('ce…')
    expect(line).not.toContain('ct…')
    expect(line).not.toContain('govern…')
    const hasAnyRole = ['ceo', 'cto', 'governor'].some((role) => line.includes(role))
    if (hasAnyRole) expect(line).toContain('ceo、cto、governor')
    expect(line).toContain('(ctrl+o')

    const shortReceipt = makeReceipt('run-short', { status: 'pending', agents: ['ceo', 'cto'] })
    const shortItem: ChatItem = {
      kind: 'receipt',
      id: 'r-short',
      runId: 'run-short',
      receipt: shortReceipt,
      at: now(),
      detail: ['receipt_id: receipt-run-short'],
    }
    const shortInstance = renderInk(<EventList items={[shortItem]} width={46} />, { columns: 46, rows: 10 })
    instances.push(shortInstance)
    await settle()
    const shortLine = plainLines(shortInstance.lastFrame() ?? '')[0] ?? ''
    expect(displayWidth(shortLine)).toBeLessThanOrEqual(46)
    // Roles survive whole; the `/receipt` command field is dropped first.
    expect(shortLine).toContain('ceo、cto')
    expect(shortLine).not.toContain('/receipt')
    expect(shortLine).toContain('回执 receipt-run-short')
  })

  it('backs off a partial ASCII token instead of rendering ce…', () => {
    const cut = truncateDisplayTokenAware('  ⎿ 回执 receipt-x · ceo、cto', 25)
    expect(cut.endsWith('…')).toBe(true)
    expect(cut).not.toMatch(/ce…$/)
    expect(cut).not.toContain('ceo、ct')
    expect(displayWidth(cut)).toBeLessThanOrEqual(25)
  })

  it('shows the (ctrl+o) hint once per expandable block instead of on every child row', async () => {
    const receipt = makeReceipt('run-tree', { status: 'pending', agents: ['ceo', 'cto'] })
    const items: ChatItem[] = [
      { kind: 'process', id: 'top', runId: 'run-tree', role: 'ceo', taskId: 't', text: '⏺ ast_delegate → cto', at: now(1), tone: 'accent', tree: 'top', detail: ['任务：t'] },
      { kind: 'process', id: 'c1', runId: 'run-tree', role: 'cto', taskId: 't', text: '  ⎿ ✓ cto skill · api-design 完成', at: now(2), tone: 'success', tree: 'child', detail: ['任务：t-1'] },
      { kind: 'process', id: 'c2', runId: 'run-tree', role: 'cto', taskId: 't', text: '  ⎿ ✓ cto 完成（2.4s）', at: now(3), tone: 'success', tree: 'child', detail: ['任务：t-2'] },
      { kind: 'receipt', id: 'r', runId: 'run-tree', receipt, at: now(4), detail: ['receipt_id: receipt-run-tree'] },
    ]
    const instance = renderInk(<EventList items={items} width={80} />, { columns: 80, rows: 20 })
    instances.push(instance)
    await settle()
    const lines = plainLines(instance.lastFrame() ?? '')
    expect(lines.filter((line) => line.includes('(ctrl+o')).length).toBe(2)
    expect(lines[0]).toContain('(ctrl+o 展开)')
    expect(lines[1]).not.toContain('(ctrl+o')
    expect(lines[2]).not.toContain('(ctrl+o')
    expect(lines[3]).toContain('(ctrl+o 展开)')
  })
})

describe('approval and contextual footers in App', () => {
  it('uses esc cancel, omits the ticking timer, and drops idle shortcuts while approval is pending', async () => {
    const broker = new ApprovalBroker({ manifest })
    const harness = makeHarness({ broker, mode: 'mock' })
    const instance = renderApp(harness, approvalConductor(broker, harness.session.id), {
      columns: 100,
      rows: 32,
      mode: 'mock',
      model: 'mock',
    })
    await settle()
    await submit(instance, '部署测试')
    const pending = await waitForFrame(instance, (frame) => frame.includes('需要你批准：deploy'))
    expect(pending).toContain('✻ 等待批准… · ceo (esc 取消)')
    expect(pending).not.toMatch(/等待批准[^\n]*\d+s/)
    expect(pending).not.toContain('Ctrl-C 取消')
    const footer = footerLine(pending)
    expect(footer).toContain(`${mascotFace('approval')} mock · ceo`)
    expect(footer).not.toContain('shift+tab')
    expect(footer).not.toContain('ctrl+y')
    expect(footer).not.toContain('? 快捷键')
    // Approval box has symmetric blank rows above and below.
    const lines = plainLines(pending)
    const top = lines.findIndex((line) => line.startsWith('╭'))
    const bottom = lines.findIndex((line) => line.startsWith('╰'))
    expect(lines[top - 1]).toBe('')
    expect(lines[bottom + 1]).toBe('')
    expect(lines[bottom + 2]).toMatch(/^─+$/)

    // Esc while typing a rejection reason still cancels the pending approval.
    instance.stdin.type('r')
    await waitForFrame(instance, (frame) => frame.includes('拒绝原因：'))
    instance.stdin.type('先不要部署')
    await settle()
    instance.stdin.type('\x1b')
    const cancelled = await waitForFrame(
      instance,
      (frame) =>
        !frame.includes('需要你批准：deploy') &&
        frame.includes('› 输入任务，/help 查看命令') &&
        /审批结果|AST_POLICY_DENIED|已取消/.test(frame),
    )
    expect(cancelled).not.toContain('需要你批准：deploy')
    expect(instance.lastFrame() ?? '').not.toContain('拒绝原因：')
  })

  it('shows esc 取消 and no unavailable shortcuts while busy, then restores idle hints', async () => {
    const slow = slowConductor()
    const harness = makeHarness({ mode: 'mock' })
    const instance = renderApp(harness, slow.conductor, { columns: 100, rows: 32, mode: 'mock', model: 'mock' })
    await settle()
    await submit(instance, '慢任务')
    await slow.started
    const running = await waitForFrame(instance, (frame) => frame.includes('✻ 思考中… · ceo'))
    expect(running).toMatch(/✻ 思考中… · ceo · \d+s \(esc 取消\)/)
    const footer = footerLine(running)
    expect(footer).toContain(`${mascotFace('thinking')} mock · ceo · enter 排队 · ${FOOTER_BUSY_CANCEL_HINT}`)
    expect(footer).not.toContain('shift+tab')
    expect(footer).not.toContain('? 快捷键')
    expect(footer).not.toContain('ctrl+y')
    instance.stdin.type('\x1b')
    const idle = await waitForFrame(instance, (frame) => frame.includes('已取消') && !frame.includes('✻ 思考中'))
    expect(footerLine(idle)).toContain('(shift+tab 审批)')
    expect(footerLine(idle)).toContain('? 快捷键')
  })

  it('shows the history-search footer hints and previews without the user › marker', async () => {
    const harness = makeHarness({ mode: 'mock' })
    const session = {
      ...harness.session,
      messages: [
        { id: 'u1', role: 'user' as const, text: '整理 API 限流方案', at: now(1) },
        { id: 'u2', role: 'user' as const, text: '写周报', at: now(2) },
      ],
    }
    harness.store.save(session)
    const instance = renderInk(
      <App
        session={session}
        resumed={false}
        mode="mock"
        workspace={harness.workspace}
        configWorkspace={harness.workspace}
        conductor={idleTurns()}
        broker={harness.broker}
        sessionStore={harness.store}
        manifest={manifest}
        model="mock"
        version="1.2.3"
        home={harness.home}
      />,
      { columns: 80, rows: 30 },
    )
    instances.push(instance)
    await settle()
    instance.stdin.type('\x12')
    const searching = await waitForFrame(instance, (frame) => frame.includes('历史搜索：'))
    expect(searching).toContain('历史搜索： ▏')
    expect(plainLines(searching).some((line) => line.includes(FOOTER_HISTORY_SEARCH_HINT))).toBe(true)
    const lines = plainLines(searching)
    const preview = lines.find((line) => line.includes('1/2')) ?? ''
    expect(preview).toContain('写周报')
    expect(preview).not.toContain('›')
    // The seeded transcript still uses › for the real message.
    expect(lines.some((line) => line === '› 写周报')).toBe(true)
  })

  it('shows Ctrl+Y confirmation as a transient footer toast that clears itself', async () => {
    const { instance } = seededApp(
      [
        { id: 'u1', role: 'user', text: '第一问' },
        { id: 'a1', role: 'assistant', text: '第一回答，共十八字左右' },
      ],
      { columns: 100, rows: 30, clipboard: () => ({ ok: true }) },
    )
    await settle()
    instance.stdin.type('\x19')
    const copied = await waitForFrame(instance, (frame) => frame.includes('已复制到剪贴板'))
    const toastLines = plainLines(copied).filter((line) => line.includes('已复制到剪贴板'))
    expect(toastLines).toHaveLength(1)
    expect(toastLines[0]).toBe(`${mascotFace('waiting')} 已复制到剪贴板（${'第一回答，共十八字左右'.length} 字）`)
    expect(toastLines[0]).not.toContain('第 1 条')
    expect(copied).toContain('› 输入任务，/help 查看命令')
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 2700))
    await settle()
    expect(instance.lastFrame() ?? '').not.toContain('已复制到剪贴板')
  }, 10_000)

  it('keeps Ctrl+Y failure in the footer toast with the actionable message', async () => {
    const { instance } = seededApp(
      [
        { id: 'u1', role: 'user', text: '第一问' },
        { id: 'a1', role: 'assistant', text: '答案' },
      ],
      {
        columns: 100,
        rows: 30,
        clipboard: () => ({
          ok: false,
          code: 'AST_CLIPBOARD_UNAVAILABLE' as const,
          message: '复制失败：未找到剪贴板命令（安装 xclip 或 wl-clipboard 后重试） [AST_CLIPBOARD_UNAVAILABLE]',
        }),
      },
    )
    await settle()
    instance.stdin.type('\x19')
    const failed = await waitForFrame(instance, (frame) => frame.includes('AST_CLIPBOARD_UNAVAILABLE'))
    const line = plainLines(failed).find((item) => item.includes('复制失败')) ?? ''
    expect(line).toContain('安装 xclip 或 wl-clipboard')
    expect(line.startsWith(`${mascotFace('waiting')} 复制失败`)).toBe(true)
  })
})

describe('static row measurement', () => {
  it('matches completedTranscriptRows to the rows EventList <Static> actually prints', async () => {
    const receipt = makeReceipt('run-measure', { status: 'pending', agents: ['ceo', 'cto'] })
    const items: ChatItem[] = [
      { kind: 'welcome', id: 'w', at: now(0), state: 'waiting', mode: 'mock', model: 'mock', agent: 'ceo', workspace: '/tmp/ws', sessionId: 'chat-12345678-1234-1234-1234-123456789abc' },
      { kind: 'user', id: 'u', text: '请用一句话介绍这个项目，并说明它解决的核心问题是什么？', at: now(1) },
      { kind: 'assistant', id: 'a', runId: 'run-measure', taskId: 'run-measure', role: 'ceo', text: '## 结论\n\n- 要点一\n- 要点二', at: now(2), streaming: false },
      { kind: 'system', id: 's', text: '可用命令：\n  /help        帮助', at: now(3), tone: 'info' },
      { kind: 'error', id: 'e', runId: 'run-measure', code: 'AST_SCHEMA_INVALID', message: '执行器不可用', at: now(4) },
      { kind: 'receipt', id: 'r', runId: 'run-measure', receipt, at: now(5), detail: ['receipt_id: receipt-run-measure'] },
    ]
    for (const width of [46, 80]) {
      const measured = completedTranscriptRows(items, false, undefined, width, false)
      const instance = renderInk(<EventList items={items} width={width} />, { columns: width, rows: 40 })
      instances.push(instance)
      await settle()
      const printed = plainLines(instance.lastFrame() ?? '')
      expect(measured, `width ${width}`).toBe(printed.length)
    }
  })
})
