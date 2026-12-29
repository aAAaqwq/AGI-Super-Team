import type { ReactElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatTurnEvent, ChatTurnHandle, ChatTurnResult, Conductor } from '@ast/conductor'
import type { ChatItem } from '../src/render/chat.js'
import { displayWidth } from '../src/render/width.js'
import type { ChatSession } from '../src/sessions/store.js'
import { App, ESC_CLEAR_HINT, computeActiveRowsBudget } from '../src/ui/App.js'
import type { ClipboardFn, ClipboardResult } from '../src/ui/clipboard.js'
import { SLASH_MENU_NO_MATCH } from '../src/ui/slash-menu.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'
import {
  cleanupVisual,
  makeHarness,
  makeReceipt,
  manifest,
  now,
  plainLines,
  trackInstance,
  waitForFrame,
  type AppHarness,
} from './helpers/visual-harness.js'

afterEach(cleanupVisual)

function idleConductor(onShutdown?: () => void): Conductor {
  return {
    chatTurn: () => {
      throw new Error('unexpected chatTurn')
    },
    getReceipt: async () => null,
    getAgentSessions: () => ({}),
    closeChat: async () => {},
    shutdown: async () => {
      onShutdown?.()
    },
    memoryReview: async () => ({ implemented: false, candidates: [] }),
  } as unknown as Conductor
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
      const handle: ChatTurnHandle = {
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
      }
      return handle
    },
    getReceipt: async () => null,
    getAgentSessions: () => ({}),
    closeChat: async () => {},
    shutdown: async () => {},
    memoryReview: async () => ({ implemented: false, candidates: [] }),
  } as unknown as Conductor
  return { conductor, started, cancelReason: () => cancelReason }
}

function renderChat(
  harness: AppHarness,
  session: ChatSession,
  conductor: Conductor,
  options: {
    readonly columns?: number
    readonly rows?: number
    readonly clipboard?: ClipboardFn
  } = {},
): InkTestInstance {
  const element = (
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
    />
  ) as ReactElement
  return trackInstance(renderInk(element, { columns: options.columns ?? 100, rows: options.rows ?? 32 }))
}

function seedSession(harness: AppHarness, messages: ChatSession['messages']): ChatSession {
  const next: ChatSession = { ...harness.session, messages }
  harness.store.save(next)
  return next
}

function captureClipboard(result: ClipboardResult = { ok: true }) {
  const copied: string[] = []
  const clipboard: ClipboardFn = (text) => {
    copied.push(text)
    return result
  }
  return { copied, clipboard }
}

function menuRowLines(frame: string): string[] {
  return plainLines(frame).filter((line) => line.startsWith('▸ ') || line.startsWith('  /'))
}

describe('slash menu (AC13)', () => {
  it('opens on / with at most six rows, moves highlight with ↑/↓ without walking history, and Esc closes before arming clear', async () => {
    const harness = makeHarness()
    const session = seedSession(harness, [
      { id: 'u1', role: 'user', text: '历史上一条消息', at: now(1) },
    ])
    const instance = renderChat(harness, session, idleConductor(), { columns: 80, rows: 32 })
    await settle()

    instance.stdin.type('/')
    const opened = await waitForFrame(instance, (frame) => frame.includes('▸ /agent'))
    expect(menuRowLines(opened)).toHaveLength(6)
    expect(opened).toContain('▸ /agent [id|序号]')
    expect(opened).toContain('查看角色索引')
    expect(opened).toContain('/skills')
    expect(opened).not.toContain('/memory')
    const lines = plainLines(opened)
    const menuIndex = lines.findIndex((line) => line.includes('▸ /agent'))
    const inputIndex = lines.findIndex((line) => line.startsWith('› /'))
    expect(menuIndex).toBeGreaterThanOrEqual(0)
    expect(menuIndex).toBeLessThan(inputIndex)

    // ↓ / ↑ move the highlight; the input stays `/` and history is untouched.
    instance.stdin.type('\x1b[B')
    const down = await waitForFrame(instance, (frame) => frame.includes('▸ /ceo') && !frame.includes('▸ /agent'))
    expect(down).toContain('› /')
    // Only the committed transcript row carries the old message; the prompt
    // still holds `/`, so ↑/↓ did not walk input history.
    expect(plainLines(down).filter((line) => line === '› 历史上一条消息')).toHaveLength(1)
    expect(down).not.toContain(ESC_CLEAR_HINT)
    instance.stdin.type('\x1b[A')
    await waitForFrame(instance, (frame) => frame.includes('▸ /agent') && !frame.includes('▸ /ceo'))

    // Esc closes the menu and keeps the draft; the next Esc arms the M2 clear hint.
    instance.stdin.type('\x1b')
    const closed = await waitForFrame(
      instance,
      (frame) => !frame.includes('▸ /agent') && !frame.includes('查看角色索引') && frame.includes('› /'),
    )
    expect(closed).not.toContain(ESC_CLEAR_HINT)

    // Editing re-opens the menu for the new prefix.
    instance.stdin.type('a')
    const reopened = await waitForFrame(instance, (frame) => frame.includes('› /a') && frame.includes('▸ /agent'))
    expect(reopened).toContain('/ask')

    instance.stdin.type('\x1b')
    await waitForFrame(instance, (frame) => !frame.includes('▸ /agent') && frame.includes('› /a'))
    instance.stdin.type('\x1b')
    await waitForFrame(instance, (frame) => frame.includes(ESC_CLEAR_HINT) && frame.includes('› /a'))
    instance.stdin.type('\x1b')
    await waitForFrame(
      instance,
      (frame) =>
        frame.includes('› 输入任务，/help 查看命令') &&
        !frame.includes('› /a') &&
        !frame.includes(ESC_CLEAR_HINT),
    )
  })

  it('Tab completes no-arg commands as /cmd and cycles, while arg commands get /cmd plus a space', async () => {
    const harness = makeHarness()
    const instance = renderChat(harness, harness.session, idleConductor(), { columns: 80, rows: 32 })
    await settle()

    instance.stdin.type('/s')
    const filtered = await waitForFrame(
      instance,
      (frame) => frame.includes('▸ /skills') && frame.includes('/shortcuts'),
    )
    expect(filtered).toContain('查看技能加载')
    expect(filtered).toContain('查看快捷键')

    instance.stdin.type('\t')
    const first = await waitForFrame(
      instance,
      (frame) => frame.includes('› /skills') && frame.includes('▸ /skills') && frame.includes('/shortcuts'),
    )
    expect(plainLines(first).filter((line) => line.includes('▸'))).toHaveLength(1)
    instance.stdin.type('\t')
    await waitForFrame(
      instance,
      (frame) => frame.includes('› /shortcuts') && frame.includes('▸ /shortcuts') && !frame.includes('▸ /skills'),
    )
    instance.stdin.type('\r')
    const shortcuts = await waitForFrame(
      instance,
      (frame) => frame.includes('› /shortcuts') && frame.includes('esc 关闭') && frame.includes('切换角色（ceo'),
    )
    expect(shortcuts).toContain('搜索输入历史')

    // Argument-taking command: Tab leaves `/agent ` ready for the argument.
    instance.stdin.type('/ag')
    await waitForFrame(instance, (frame) => frame.includes('▸ /agent'))
    instance.stdin.type('\t')
    const completed = await waitForFrame(
      instance,
      (frame) =>
        frame.includes('› /agent') &&
        !frame.includes('▸ /agent') &&
        !frame.includes('查看角色索引、切换角色'),
    )
    expect(completed).toContain('› /agent')
    instance.stdin.type('cto')
    const typed = await waitForFrame(instance, (frame) => frame.includes('› /agent cto'))
    expect(typed).not.toContain('› /agent  cto')
    instance.stdin.type('\r')
    const switched = await waitForFrame(
      instance,
      (frame) => frame.includes('已切换到 cto') && frame.includes('mock · cto'),
    )
    expect(switched).toContain('› /agent cto')
  })

  it('Enter executes no-arg commands immediately, completes arg-command prefixes, and runs exact arg commands', async () => {
    const harness = makeHarness()
    const session = seedSession(harness, [
      { id: 'u1', role: 'user', text: '第一问', at: now(1) },
      { id: 'a1', role: 'assistant', text: '第一回答', at: now(2) },
      { id: 'u2', role: 'user', text: '第二问', at: now(3) },
      { id: 'a2', role: 'assistant', text: '第二回答', at: now(4) },
    ])
    const { copied, clipboard } = captureClipboard()
    const instance = renderChat(harness, session, idleConductor(), { columns: 80, rows: 36, clipboard })
    await settle()

    // No-arg command: a prefix highlight executes the highlighted command.
    instance.stdin.type('/he')
    await waitForFrame(instance, (frame) => frame.includes('▸ /help'))
    instance.stdin.type('\r')
    const help = await waitForFrame(
      instance,
      (frame) => frame.includes('› /help') && frame.includes('可用命令'),
    )
    expect(plainLines(help).some((line) => line === '› /he')).toBe(false)

    // Arg command typed as a prefix: Enter completes to `/copy ` and waits.
    instance.stdin.type('/cop')
    await waitForFrame(instance, (frame) => frame.includes('▸ /copy [N]'))
    instance.stdin.type('\r')
    const prefixCompleted = await waitForFrame(
      instance,
      (frame) =>
        frame.includes('› /copy') &&
        !frame.includes('▸ /copy') &&
        !frame.includes('› /cop '),
    )
    expect(prefixCompleted).not.toContain('已复制到剪贴板')
    expect(copied).toEqual([])
    instance.stdin.type('2')
    const withArg = await waitForFrame(instance, (frame) => frame.includes('› /copy 2'))
    expect(withArg).not.toContain('› /copy  2')
    instance.stdin.type('\r')
    await waitForFrame(instance, (frame) => frame.includes('已复制到剪贴板（第 2 条，4 字）'))
    expect(copied).toEqual(['第一回答'])

    // Exact arg command: Enter executes it with the command's defaults (`/copy` → N=1).
    instance.stdin.type('/copy')
    await waitForFrame(instance, (frame) => frame.includes('▸ /copy [N]'))
    instance.stdin.type('\r')
    await waitForFrame(instance, (frame) => frame.includes('已复制到剪贴板（第 1 条，4 字）'))
    expect(copied).toEqual(['第一回答', '第二回答'])
  })

  it('Enter on an arrow-highlighted argument command completes it instead of running another command', async () => {
    const harness = makeHarness()
    const session = seedSession(harness, [
      { id: 'a1', role: 'assistant', text: '更早回答', at: now(1) },
      { id: 'a2', role: 'assistant', text: '最近回答', at: now(2) },
    ])
    const { copied, clipboard } = captureClipboard()
    const instance = renderChat(harness, session, idleConductor(), { columns: 80, rows: 36, clipboard })
    await settle()

    instance.stdin.type('/c')
    await waitForFrame(instance, (frame) => frame.includes('▸ /ceo') && frame.includes('/copy'))
    instance.stdin.type('\x1b[B')
    await waitForFrame(instance, (frame) => frame.includes('▸ /context') && !frame.includes('▸ /ceo'))
    instance.stdin.type('\x1b[B')
    await waitForFrame(instance, (frame) => frame.includes('▸ /cost') && !frame.includes('▸ /context'))
    instance.stdin.type('\x1b[B')
    await waitForFrame(instance, (frame) => frame.includes('▸ /copy') && !frame.includes('▸ /cost'))
    instance.stdin.type('\r')
    const completed = await waitForFrame(
      instance,
      (frame) => frame.includes('› /copy') && !frame.includes('▸ /copy') && !frame.includes('已切换到'),
    )
    expect(completed).toContain('› /copy')
    instance.stdin.type('2')
    await waitForFrame(instance, (frame) => frame.includes('› /copy 2'))
    instance.stdin.type('\r')
    await waitForFrame(instance, (frame) => frame.includes('已复制到剪贴板（第 2 条'))
    expect(copied).toEqual(['更早回答'])
    const footer = plainLines(instance.lastFrame() ?? '').find((line) => line.includes('shift+tab 审批')) ?? ''
    expect(footer).toContain('mock · ceo')
  })

  it('Esc after a Tab completion closes the menu and its pinned candidate hint without arming clear', async () => {
    const harness = makeHarness()
    const instance = renderChat(harness, harness.session, idleConductor(), { columns: 80, rows: 32 })
    await settle()

    instance.stdin.type('/s')
    await waitForFrame(instance, (frame) => frame.includes('▸ /skills'))
    instance.stdin.type('\t')
    await waitForFrame(
      instance,
      (frame) => frame.includes('› /skills') && frame.includes('▸ /skills') && frame.includes('/shortcuts'),
    )
    instance.stdin.type('\x1b')
    const closed = await waitForFrame(
      instance,
      (frame) =>
        !frame.includes('▸ /skills') &&
        !frame.includes('/shortcuts') &&
        frame.includes('› /skills') &&
        !frame.includes(ESC_CLEAR_HINT),
    )
    expect(closed).toContain('› /skills')
    // Next Esc follows the M2 double-press clear rule.
    instance.stdin.type('\x1b')
    await waitForFrame(instance, (frame) => frame.includes(ESC_CLEAR_HINT) && frame.includes('› /skills'))
    instance.stdin.type('\x1b')
    await waitForFrame(instance, (frame) => frame.includes('› 输入任务，/help 查看命令'))
  })

  it('shows a no-match row, falls back to the inline hint on Tab, and submits unknown commands on Enter', async () => {
    const harness = makeHarness()
    const instance = renderChat(harness, harness.session, idleConductor(), { columns: 80, rows: 32 })
    await settle()

    instance.stdin.type('/zz')
    const empty = await waitForFrame(instance, (frame) => frame.includes(SLASH_MENU_NO_MATCH))
    expect(empty).toContain('› /zz')
    expect(empty).not.toContain('无匹配命令/角色')
    expect(empty).not.toContain('▸')

    instance.stdin.type('\t')
    const hinted = await waitForFrame(instance, (frame) => frame.includes('无匹配命令/角色'))
    expect(hinted).toContain('› /zz')
    expect(hinted).not.toContain('▸')

    instance.stdin.type('x')
    const edited = await waitForFrame(
      instance,
      (frame) => frame.includes('› /zzx') && !frame.includes('无匹配命令/角色'),
    )
    expect(edited).toContain(SLASH_MENU_NO_MATCH)

    instance.stdin.type('\r')
    const submitted = await waitForFrame(instance, (frame) => frame.includes('AST_UNKNOWN_COMMAND'))
    expect(submitted).toContain('› /zzx')
    expect(submitted).toContain('未知命令 /zzx')
  })

  it('keeps menu rows inside 46 and 80 columns and never opens for args, multiline, or pasted blocks', async () => {
    const narrowHarness = makeHarness()
    const narrow = renderChat(narrowHarness, narrowHarness.session, idleConductor(), { columns: 46, rows: 20 })
    await settle()
    narrow.stdin.type('/')
    const narrowFrame = await waitForFrame(narrow, (frame) => frame.includes('▸ /agent'))
    for (const line of plainLines(narrowFrame)) expect(displayWidth(line)).toBeLessThanOrEqual(46)
    expect(menuRowLines(narrowFrame)).toHaveLength(6)
    expect(plainLines(narrowFrame).filter((line) => line.includes('▸'))).toHaveLength(1)

    const wideHarness = makeHarness()
    const wide = renderChat(wideHarness, wideHarness.session, idleConductor(), { columns: 80, rows: 30 })
    await settle()
    wide.stdin.type('/')
    const wideFrame = await waitForFrame(wide, (frame) => frame.includes('▸ /agent'))
    for (const line of plainLines(wideFrame)) expect(displayWidth(line)).toBeLessThanOrEqual(80)

    // Whitespace/args close the menu.
    wide.stdin.type('\x15')
    await settle()
    wide.stdin.type('/agent c')
    const withArgs = await waitForFrame(wide, (frame) => frame.includes('› /agent c'))
    expect(withArgs).not.toContain('▸')
    expect(withArgs).not.toContain('查看角色索引、切换角色')

    // Multiline drafts (Alt+Enter) never keep the menu open.
    wide.stdin.type('\x15')
    await settle()
    wide.stdin.type('/ag')
    await waitForFrame(wide, (frame) => frame.includes('▸ /agent'))
    wide.stdin.type('\x1b\r')
    const multiline = await waitForFrame(wide, (frame) => !frame.includes('▸ /agent') && frame.includes('/ag'))
    expect(multiline).not.toContain('查看角色索引、切换角色')
    wide.stdin.type('more')
    await settle()
    expect(wide.lastFrame() ?? '').not.toContain('▸ /agent')

    // Pasted blocks (with a space or newline) do not trigger the menu.
    wide.stdin.type('\x15')
    await settle()
    wide.stdin.type('\u001B[200~/copy 2\u001B[201~')
    const pasted = await waitForFrame(wide, (frame) => frame.includes('/copy 2') && frame.includes('› /copy'))
    expect(pasted).not.toContain('▸ /copy')
    wide.stdin.type('\x15')
    await settle()
    wide.stdin.type('\u001B[200~/ag\nmore\u001B[201~')
    const pastedMultiline = await waitForFrame(
      wide,
      (frame) => frame.includes('/ag') && frame.includes('more') && !frame.includes('▸ /agent'),
    )
    expect(pastedMultiline).not.toContain('查看角色索引、切换角色')
  })

  it('keeps the ? / history-search priority, cancels a running turn on Esc before closing the menu, and budgets rows', async () => {
    const harness = makeHarness()
    const instance = renderChat(harness, harness.session, idleConductor(), { columns: 80, rows: 32 })
    await settle()

    instance.stdin.type('/ag')
    await waitForFrame(instance, (frame) => frame.includes('▸ /agent'))
    // ? is typed into the command token instead of opening the shortcuts overlay.
    instance.stdin.type('?')
    const question = await waitForFrame(
      instance,
      (frame) => frame.includes('› /ag?') && !frame.includes('打开/关闭快捷键'),
    )
    expect(question).not.toContain('▸ /agent')

    // Ctrl+R takes over the composer above the menu, then Esc returns to it.
    instance.stdin.type('\x15')
    await settle()
    instance.stdin.type('/ag')
    await waitForFrame(instance, (frame) => frame.includes('▸ /agent'))
    instance.stdin.type('\x12')
    const searching = await waitForFrame(
      instance,
      (frame) => frame.includes('历史搜索：') && !frame.includes('▸ /agent'),
    )
    expect(searching).toContain('历史搜索：')
    instance.stdin.type('\x1b')
    await waitForFrame(
      instance,
      (frame) => !frame.includes('历史搜索：') && frame.includes('▸ /agent') && frame.includes('› /ag'),
    )

    // While a turn runs, Esc cancels the turn first; the next Esc closes the menu.
    const busyHarness = makeHarness()
    const slow = slowConductor()
    const busy = renderChat(busyHarness, busyHarness.session, slow.conductor, { columns: 100, rows: 32 })
    await settle()
    busy.stdin.type('慢任务')
    await settle()
    busy.stdin.type('\r')
    await slow.started
    await waitForFrame(busy, (frame) => frame.includes('✻ 思考中'))
    busy.stdin.type('/he')
    await waitForFrame(busy, (frame) => frame.includes('▸ /help') && frame.includes('✻ 思考中'))
    busy.stdin.type('\r')
    await settle()
    const stillBusy = busy.lastFrame() ?? ''
    expect(stillBusy).toContain('› /he')
    expect(stillBusy).not.toContain('可用命令')
    expect(stillBusy).toContain('✻ 思考中')
    busy.stdin.type('\x1b')
    const cancelled = await waitForFrame(
      busy,
      (frame) => frame.includes('已取消') && frame.includes('▸ /help') && !frame.includes('✻ 思考中'),
    )
    expect(cancelled).toContain('› /he')
    expect(slow.cancelReason()).toBe('用户中断（Esc）')
    busy.stdin.type('\x1b')
    const closed = await waitForFrame(
      busy,
      (frame) => !frame.includes('▸ /help') && frame.includes('› /he') && !frame.includes(ESC_CLEAR_HINT),
    )
    expect(closed).not.toContain(ESC_CLEAR_HINT)

    const base = { windowRows: 30, columns: 80, busy: false, inputRows: 1, hasCompletion: false, hasApproval: false }
    const plainBudget = computeActiveRowsBudget(base)
    expect(computeActiveRowsBudget({ ...base, menuRows: 6 })).toBe(plainBudget - 6)
    expect(computeActiveRowsBudget({ ...base, menuRows: 1 })).toBe(plainBudget - 1)
    expect(computeActiveRowsBudget({ ...base, menuRows: 6, hasCompletion: true })).toBe(plainBudget - 7)
  })
})
