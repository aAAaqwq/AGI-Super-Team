import type { ReactElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  ChatTurnEvent,
  ChatTurnHandle,
  ChatTurnResult,
  Conductor,
} from '@ast/conductor'
import { buildRoleIndex } from '../src/commands/agent-index.js'
import type { ChatItem } from '../src/render/chat.js'
import type { ChatSession } from '../src/sessions/store.js'
import { App, CLEAR_SCREEN_NOTICE, CTRL_C_EXIT_HINT, ESC_CLEAR_HINT } from '../src/ui/App.js'
import { CLIPBOARD_UNAVAILABLE_MESSAGE, type ClipboardFn, type ClipboardResult } from '../src/ui/clipboard.js'
import { displayWidth } from '../src/render/width.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'
import {
  approvalConductor,
  cleanupVisual,
  makeHarness,
  makeReceipt,
  manifest,
  now,
  plainLines,
  replyConductor,
  stripAnsi,
  submit,
  trackInstance,
  waitForCondition,
  waitForFrame,
  type AppHarness,
} from './helpers/visual-harness.js'

afterEach(cleanupVisual)

function framePlain(instance: InkTestInstance): string {
  return stripAnsi(instance.lastFrame() ?? '')
}

function footerLine(frame: string): string {
  return plainLines(frame).find((line) => line.includes('shift+tab 切换')) ?? ''
}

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
  let shutdownCalls = 0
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
      const receipt = makeReceipt(runId, { status: 'failed', agents: [agent], error: { code: 'AST_EXECUTOR_CANCELLED', message: 'cancelled' } })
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
    shutdown: async () => {
      shutdownCalls += 1
    },
    memoryReview: async () => ({ implemented: false, candidates: [] }),
  } as unknown as Conductor
  return {
    conductor,
    started,
    cancelReason: () => cancelReason,
    shutdownCalls: () => shutdownCalls,
  }
}

function toolConductor(): Conductor {
  let calls = 0
  return {
    chatTurn: (input: Parameters<Conductor['chatTurn']>[0]) => {
      calls += 1
      const runId = `run-tool-${calls}`
      const receipt = makeReceipt(runId, { status: 'pending', agents: ['ceo'] })
      let seq = 0
      async function* events(): AsyncGenerator<ChatTurnEvent> {
        yield {
          runId,
          seq: (seq += 1),
          at: now(seq),
          state: 'chatting',
          type: 'chat.turn.started',
          chatId: input.chatId,
          agent: 'ceo',
          userMessage: input.message,
        }
        yield {
          runId,
          seq: (seq += 1),
          at: now(seq),
          state: 'chatting',
          type: 'tool',
          taskId: runId,
          role: 'ceo',
          name: 'bash',
          phase: 'start',
          input: { command: 'ls -la' },
        }
        yield {
          runId,
          seq: (seq += 1),
          at: now(seq),
          state: 'chatting',
          type: 'tool',
          taskId: runId,
          role: 'ceo',
          name: 'bash',
          phase: 'end',
          output: { stdout: 'a.txt' },
        }
        yield {
          runId,
          seq: (seq += 1),
          at: now(seq),
          state: 'chatting',
          type: 'text',
          taskId: runId,
          role: 'ceo',
          text: '好了',
        }
        yield { runId, seq: (seq += 1), at: now(seq), state: 'done', type: 'receipt', receipt }
      }
      const result: ChatTurnResult = {
        runId,
        chatId: input.chatId,
        agent: 'ceo',
        status: 'succeeded',
        text: '好了',
        receipt,
        agents: ['ceo'],
        children: [],
        delegations: [],
        agentSessions: {},
      }
      return { runId, events: events(), result: Promise.resolve(result), cancel: () => {} } satisfies ChatTurnHandle
    },
    getReceipt: async () => null,
    getAgentSessions: () => ({}),
    closeChat: async () => {},
    shutdown: async () => {},
    memoryReview: async () => ({ implemented: false, candidates: [] }),
  } as unknown as Conductor
}

function renderChat(
  harness: AppHarness,
  session: ChatSession,
  conductor: Conductor,
  options: {
    readonly columns?: number
    readonly rows?: number
    readonly clipboard?: ClipboardFn
    readonly onClearScreen?: () => void
    readonly onRenderItem?: (item: ChatItem) => void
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
      {...(options.onClearScreen !== undefined ? { onClearScreen: options.onClearScreen } : {})}
      {...(options.onRenderItem !== undefined ? { onRenderItem: options.onRenderItem } : {})}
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

describe('? shortcuts overlay (AC6)', () => {
  it('opens on ? with an empty idle draft, closes on ? or Esc, and renders keymap rows without overflow', async () => {
    const harness = makeHarness()
    const instance = renderChat(harness, harness.session, idleConductor(), { columns: 100, rows: 32 })
    await settle()
    expect(framePlain(instance)).toContain('› 输入任务，/help 查看命令')
    const before = instance.frames.length

    instance.stdin.type('?')
    const opened = await waitForFrame(instance, (frame) => frame.includes('快捷键') && frame.includes('界面'))
    expect(opened).toContain('界面')
    expect(opened).toContain('对话')
    expect(opened).toContain('输入')
    expect(opened).not.toContain('[对话]')
    expect(opened).toContain('打开/关闭快捷键')
    expect(opened).not.toContain('本浮层')
    expect(opened).toContain('shift+tab')
    expect(opened).toContain('ctrl+o')
    expect(opened).toContain('ctrl+r')
    expect(opened).toContain('ctrl+y')
    expect(opened).toContain('ctrl+l')
    expect(opened).toContain('ctrl+c')
    expect(opened).toContain('ctrl+d')
    expect(opened).toContain('alt+enter')
    expect(opened).toContain('esc 关闭')
    expect(opened).not.toContain('› 输入任务，/help 查看命令')
    expect(instance.frames.length).toBeGreaterThan(before)

    instance.stdin.type('\x1b')
    const closed = await waitForFrame(
      instance,
      (frame) => frame.includes('› 输入任务，/help 查看命令') && !frame.includes('界面'),
    )
    expect(closed).toContain('› 输入任务，/help 查看命令')

    instance.stdin.type('?')
    await waitForFrame(instance, (frame) => frame.includes('界面'))
    instance.stdin.type('?')
    await waitForFrame(instance, (frame) => frame.includes('› 输入任务，/help 查看命令') && !frame.includes('界面'))

    // With a non-empty draft, ? inserts the character instead of opening the overlay.
    instance.stdin.type('a')
    await settle()
    instance.stdin.type('?')
    const typed = await waitForFrame(instance, (frame) => frame.includes('› a?') && !frame.includes('界面'))
    expect(typed).toContain('› a?')

    // `/shortcuts` prints the same keymap table as command output.
    instance.stdin.type('\x15')
    await settle()
    await submit(instance, '/shortcuts')
    const command = await waitForFrame(instance, (frame) => frame.includes('esc 关闭'))
    expect(command).toContain('快捷键')
    expect(command).toContain('shift+tab')
    expect(command).toContain('搜索输入历史')
  })

  it('fits inside a 46-column terminal', async () => {
    const harness = makeHarness()
    const instance = renderChat(harness, harness.session, idleConductor(), { columns: 46, rows: 20 })
    await settle()
    instance.stdin.type('?')
    const frame = await waitForFrame(instance, (text) => text.includes('快捷键') && text.includes('esc 关闭'))
    for (const line of plainLines(frame)) {
      expect(displayWidth(line)).toBeLessThanOrEqual(46)
    }
    expect(frame).toContain('alt+enter')
    expect(frame).toContain('补全')
  })

  it('does not open while a turn runs; ? stays type-ahead input', async () => {
    const harness = makeHarness()
    const slow = slowConductor()
    const instance = renderChat(harness, harness.session, slow.conductor, { columns: 100, rows: 32 })
    await settle()
    await submit(instance, '慢任务')
    await slow.started
    await waitForFrame(instance, (frame) => frame.includes('✻ 思考中'))
    instance.stdin.type('?')
    const typed = await waitForFrame(instance, (frame) => frame.includes('› ?') && !frame.includes('界面'))
    expect(typed).toContain('› ?')
    expect(typed).toContain('✻ 思考中')
    instance.stdin.type('\x1b')
    await waitForFrame(instance, (frame) => frame.includes('已取消'))
  })
})

describe('Shift+Tab role cycling (AC7)', () => {
  it('cycles manifest roles, persists activeAgent, clears the draft, and leaves Tab completion intact', async () => {
    const roles = buildRoleIndex(manifest).map((entry) => entry.id)
    expect(roles[0]).toBe('ceo')
    expect(roles.length).toBeGreaterThan(2)
    const harness = makeHarness()
    const instance = renderChat(harness, harness.session, idleConductor(), { columns: 100, rows: 40 })
    await settle()
    expect(footerLine(framePlain(instance))).toContain('mock · ceo')

    // tmux/xterm back-tab sequence.
    instance.stdin.type('\x1b[Z')
    const first = await waitForFrame(
      instance,
      (frame) => footerLine(frame).includes(`mock · ${roles[1]}`) && frame.includes(`已切换到 ${roles[1]}`),
    )
    expect(first).toContain(`已切换到 ${roles[1]}`)
    expect(harness.store.load(harness.session.id).session.activeAgent).toBe(roles[1])

    // Kitty Shift+Tab; the draft is cleared like a submitted /agent command.
    instance.stdin.type('draft')
    await settle()
    instance.stdin.type('\x1b[9;2u')
    const second = await waitForFrame(
      instance,
      (frame) => footerLine(frame).includes(`mock · ${roles[2]}`) && frame.includes('› 输入任务，/help 查看命令'),
    )
    expect(second).not.toContain('› draft')
    expect(harness.store.load(harness.session.id).session.activeAgent).toBe(roles[2])

    for (let index = 2; index < roles.length; index += 1) {
      const next = roles[(index + 1) % roles.length] as string
      instance.stdin.type('\x1b[9;2u')
      await waitForFrame(instance, (frame) => footerLine(frame).includes(`mock · ${next}`))
    }
    expect(harness.store.load(harness.session.id).session.activeAgent).toBe('ceo')

    // Tab completion still works after switching roles.
    instance.stdin.type('/age')
    await settle()
    instance.stdin.type('\t')
    await waitForFrame(instance, (frame) => frame.includes('/agent'))
    instance.stdin.type('\x15')
    await settle()
    instance.stdin.type('/cop')
    await settle()
    instance.stdin.type('\t')
    await waitForFrame(instance, (frame) => frame.includes('/copy'))
  })
})

describe('Ctrl+O transcript expansion (AC8)', () => {
  it('expands folded tool and receipt details, then collapses them again', async () => {
    const harness = makeHarness()
    let clearCalls = 0
    let renderCalls = 0
    const instance = renderChat(harness, harness.session, toolConductor(), {
      columns: 100,
      rows: 40,
      onClearScreen: () => {
        clearCalls += 1
      },
      onRenderItem: () => {
        renderCalls += 1
      },
    })
    await settle()
    await submit(instance, '运行 ls')
    const collapsed = await waitForFrame(
      instance,
      (frame) => frame.includes('好了') && frame.includes('(ctrl+o 展开)'),
    )
    expect(collapsed).toContain('ceo bash')
    expect(collapsed).not.toContain('参数：')
    expect(collapsed).not.toContain('receipt_id:')
    const rendersBefore = renderCalls

    instance.stdin.type('\x0f')
    const expanded = await waitForFrame(
      instance,
      (frame) =>
        frame.includes('(ctrl+o 收起)') &&
        frame.includes('参数：{"command":"ls -la"}') &&
        frame.includes('输出：{"stdout":"a.txt"}'),
    )
    expect(expanded).toContain('receipt_id: receipt-run-tool-1')
    expect(expanded).not.toContain('(ctrl+o 展开)')
    // Even when the block header scrolls off in long histories, the footer keeps
    // the current Ctrl+O affordance visible right after toggling.
    expect(plainLines(expanded).some((line) => line.includes('已展开细节 · ctrl+o 收起'))).toBe(true)
    expect(clearCalls).toBe(1)
    expect(renderCalls).toBeGreaterThan(rendersBefore)

    instance.stdin.type('\x0f')
    const recollapsed = await waitForFrame(
      instance,
      (frame) => frame.includes('(ctrl+o 展开)') && !frame.includes('(ctrl+o 收起)') && !frame.includes('参数：'),
    )
    expect(recollapsed).not.toContain('receipt_id:')
    expect(plainLines(recollapsed).some((line) => line.includes('已收起细节 · ctrl+o 展开'))).toBe(true)
    expect(clearCalls).toBe(2)
  })
})

describe('Ctrl+R history search (AC9)', () => {
  const messages: ChatSession['messages'] = [
    { id: 'u1', role: 'user', text: '整理 API 限流方案', at: now(1) },
    { id: 'a1', role: 'assistant', text: '好的', at: now(2) },
    { id: 'u2', role: 'user', text: '写周报', at: now(3) },
    { id: 'u3', role: 'user', text: '审查 API 限流设计', at: now(4) },
  ]

  it('filters newest-first, cycles older matches with Ctrl+R, accepts with Enter and cancels with Esc', async () => {
    const harness = makeHarness()
    const session = seedSession(harness, messages)
    let calls = 0
    const conductor = replyConductor('不应提交', () => {
      calls += 1
    })
    const instance = renderChat(harness, session, conductor, { columns: 80, rows: 32 })
    await settle()

    instance.stdin.type('draft')
    await settle()
    instance.stdin.type('\x12')
    const opened = await waitForFrame(instance, (frame) => frame.includes('历史搜索：'))
    expect(opened).toContain('历史搜索： ▏')
    expect(opened).toContain('1/3  审查 API 限流设计')
    expect(opened).not.toContain('› draft')

    instance.stdin.type('api')
    const filtered = await waitForFrame(instance, (frame) => frame.includes('历史搜索：api ▏'))
    expect(filtered).toContain('1/2  审查 API 限流设计')
    expect(filtered).not.toContain('1/3  ')
    // Only the transcript user message keeps `›`; the preview uses a ratio prefix.
    expect(plainLines(filtered).filter((line) => line === '› 审查 API 限流设计')).toHaveLength(1)

    instance.stdin.type('\x12')
    const older = await waitForFrame(instance, (frame) => frame.includes('2/2  整理 API 限流方案'))

    // Esc cancels and restores the untouched draft.
    instance.stdin.type('\x1b')
    const cancelled = await waitForFrame(
      instance,
      (frame) => !frame.includes('历史搜索：') && frame.includes('› draft'),
    )
    expect(cancelled).toContain('› draft')
    expect(calls).toBe(0)

    // Enter accepts the current match into the input without submitting it.
    instance.stdin.type('\x12')
    await waitForFrame(instance, (frame) => frame.includes('历史搜索：'))
    instance.stdin.type('api')
    await waitForFrame(instance, (frame) => frame.includes('历史搜索：api ▏'))
    instance.stdin.type('\x12')
    await waitForFrame(instance, (frame) => frame.includes('2/2  整理 API 限流方案'))
    instance.stdin.type('\r')
    const accepted = await waitForFrame(
      instance,
      (frame) =>
        !frame.includes('历史搜索：') &&
        plainLines(frame).filter((line) => line === '› 整理 API 限流方案').length >= 2,
    )
    expect(accepted).not.toContain('› draft')
    expect(calls).toBe(0)

    // Ordinary ↑ history still walks submitted history from the accepted input.
    instance.stdin.type('\x1b[A')
    await waitForFrame(
      instance,
      (frame) => plainLines(frame).filter((line) => line === '› 审查 API 限流设计').length >= 2,
    )
  })
})

describe('Ctrl+Y and /copy (AC10)', () => {
  const messages: ChatSession['messages'] = [
    { id: 'u1', role: 'user', text: '第一问', at: now(1) },
    { id: 'a1', role: 'assistant', text: '第一回答', at: now(2) },
    { id: 'u2', role: 'user', text: '第二问', at: now(3) },
    { id: 'a2', role: 'assistant', text: '第二回答 **加粗**', at: now(4) },
  ]
  const latest = '第二回答 **加粗**'
  const older = '第一回答'

  it('copies the latest answer with Ctrl+Y and the Nth-latest with /copy N', async () => {
    const harness = makeHarness()
    const session = seedSession(harness, messages)
    const { copied, clipboard } = captureClipboard()
    let calls = 0
    const instance = renderChat(harness, session, replyConductor('不应提交', () => {
      calls += 1
    }), { columns: 100, rows: 36, clipboard })
    await settle()

    instance.stdin.type('\x19')
    const first = await waitForFrame(instance, (frame) =>
      frame.includes(`已复制到剪贴板（${latest.length} 字）`),
    )
    expect(first).toContain(`已复制到剪贴板（${latest.length} 字）`)
    expect(first).not.toContain('第 1 条')
    expect(copied).toEqual([latest])
    expect(calls).toBe(0)

    await submit(instance, '/copy 2')
    await waitForFrame(instance, (frame) => frame.includes(`已复制到剪贴板（第 2 条，${older.length} 字）`))
    expect(copied).toEqual([latest, older])

    await submit(instance, '/copy 0')
    const invalid = await waitForFrame(instance, (frame) => frame.includes('用法：/copy [N]'))
    expect(invalid).toContain('用法：/copy [N]')
    expect(copied).toEqual([latest, older])

    await submit(instance, '/copy 9')
    await waitForFrame(instance, (frame) => frame.includes('没有第 9 条回答（当前共 2 条）'))
    expect(copied).toEqual([latest, older])
  })

  it('shows an actionable failure without leaking the answer, and reports when nothing is copyable', async () => {
    const harness = makeHarness()
    const session = seedSession(harness, messages)
    const copied: string[] = []
    const clipboard: ClipboardFn = (text) => {
      copied.push(text)
      return { ok: false, code: 'AST_CLIPBOARD_UNAVAILABLE', message: CLIPBOARD_UNAVAILABLE_MESSAGE }
    }
    const instance = renderChat(harness, session, idleConductor(), { columns: 100, rows: 36, clipboard })
    await settle()
    instance.stdin.type('\x19')
    const failed = await waitForFrame(instance, (frame) => frame.includes('AST_CLIPBOARD_UNAVAILABLE'))
    const failureLine = plainLines(failed).find((line) => line.includes('复制失败')) ?? ''
    expect(failureLine).toContain('安装 xclip 或 wl-clipboard')
    expect(failureLine).not.toContain(latest)
    expect(copied).toEqual([latest])

    const emptyHarness = makeHarness()
    const emptyInstance = renderChat(emptyHarness, emptyHarness.session, idleConductor(), { columns: 100, rows: 32 })
    await settle()
    emptyInstance.stdin.type('\x19')
    await waitForFrame(emptyInstance, (frame) => frame.includes('还没有可复制的回答'))
  })
})

describe('Esc, Ctrl+C, Ctrl+D and Ctrl+L (AC11)', () => {
  it('Esc clears a non-empty draft only on the second press and is a no-op when empty', async () => {
    const harness = makeHarness()
    const instance = renderChat(harness, harness.session, idleConductor(), { columns: 100, rows: 32 })
    await settle()

    // Idle + empty: no hint and no change. Wait for Ink's 20ms lone-ESC flush
    // before sending text, otherwise ESC + 'a' is parsed as alt+a.
    instance.stdin.type('\x1b')
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 60))
    await settle()
    expect(framePlain(instance)).not.toContain(ESC_CLEAR_HINT)
    expect(framePlain(instance)).toContain('› 输入任务，/help 查看命令')

    instance.stdin.type('abc')
    await waitForFrame(instance, (frame) => frame.includes('› abc'))
    instance.stdin.type('\x1b')
    const armed = await waitForFrame(instance, (frame) => frame.includes(ESC_CLEAR_HINT))
    expect(armed).toContain('› abc')
    expect(armed).toContain(ESC_CLEAR_HINT)

    instance.stdin.type('\x1b')
    const cleared = await waitForFrame(
      instance,
      (frame) => frame.includes('› 输入任务，/help 查看命令') && !frame.includes(ESC_CLEAR_HINT) && !frame.includes('› abc'),
    )
    expect(cleared).toContain('› 输入任务，/help 查看命令')
  })

  it('Esc during a running turn cancels it with the Esc reason and does not exit', async () => {
    const harness = makeHarness()
    const slow = slowConductor()
    const instance = renderChat(harness, harness.session, slow.conductor, { columns: 100, rows: 32 })
    await settle()
    await submit(instance, '慢任务')
    await slow.started
    await waitForFrame(instance, (frame) => frame.includes('✻ 思考中'))

    instance.stdin.type('\x1b')
    const cancelled = await waitForFrame(instance, (frame) => frame.includes('已取消') && !frame.includes('✻ 思考中'))
    expect(cancelled).toContain('已取消')
    expect(slow.cancelReason()).toBe('用户中断（Esc）')
    expect(slow.shutdownCalls()).toBe(0)
    expect(harness.store.load(harness.session.id).session.runs.at(-1)?.status).toBe('cancelled')
  })

  it('Esc during a pending approval cancels fail-closed and returns to the prompt', async () => {
    const harness = makeHarness()
    const conductor = approvalConductor(harness.broker, harness.session.id)
    const instance = renderChat(harness, harness.session, conductor, { columns: 100, rows: 32 })
    await settle()
    await submit(instance, '部署测试')
    await waitForFrame(instance, (frame) => frame.includes('需要你批准：deploy'))

    instance.stdin.type('\x1b')
    const done = await waitForFrame(
      instance,
      (frame) =>
        !frame.includes('需要你批准：deploy') &&
        frame.includes('› 输入任务，/help 查看命令') &&
        (frame.includes('AST_POLICY_DENIED') || frame.includes('已取消') || frame.includes('审批结果')),
    )
    expect(done).not.toContain('需要你批准：deploy')
    expect(done).toMatch(/审批结果|AST_POLICY_DENIED|已取消/)
  })

  it('idle Ctrl+C requires a second press within 2s; Ctrl+D exits immediately; Ctrl+D is ignored while busy', async () => {
    const harness = makeHarness()
    let shutdowns = 0
    const instance = renderChat(harness, harness.session, idleConductor(() => {
      shutdowns += 1
    }), { columns: 100, rows: 32 })
    await settle()
    instance.stdin.type('\x03')
    const armed = await waitForFrame(instance, (frame) => frame.includes(CTRL_C_EXIT_HINT))
    expect(armed).toContain(CTRL_C_EXIT_HINT)
    expect(shutdowns).toBe(0)
    instance.stdin.type('\x03')
    await waitForCondition(() => shutdowns >= 1)
    expect(shutdowns).toBeGreaterThanOrEqual(1)

    // Ctrl+D exits immediately when idle.
    const dHarness = makeHarness()
    let dShutdowns = 0
    const dInstance = renderChat(dHarness, dHarness.session, idleConductor(() => {
      dShutdowns += 1
    }), { columns: 100, rows: 32 })
    await settle()
    dInstance.stdin.type('\x04')
    await waitForCondition(() => dShutdowns >= 1)
    expect(dShutdowns).toBeGreaterThanOrEqual(1)

    // Ctrl+D does nothing while a turn runs.
    const busyHarness = makeHarness()
    const slow = slowConductor()
    const busy = renderChat(busyHarness, busyHarness.session, slow.conductor, { columns: 100, rows: 32 })
    await settle()
    await submit(busy, '慢任务')
    await slow.started
    await waitForFrame(busy, (frame) => frame.includes('✻ 思考中'))
    busy.stdin.type('\x04')
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 60))
    await settle()
    expect(slow.shutdownCalls()).toBe(0)
    expect(slow.cancelReason()).toBeUndefined()
    expect(framePlain(busy)).toContain('✻ 思考中')
    // Clean up the active turn.
    busy.stdin.type('\x1b')
    await waitForFrame(busy, (frame) => frame.includes('已取消'))
  })

  it('expires the idle Ctrl+C arm after 2s so the next press only re-arms', async () => {
    const harness = makeHarness()
    let shutdowns = 0
    const instance = renderChat(harness, harness.session, idleConductor(() => {
      shutdowns += 1
    }), { columns: 100, rows: 32 })
    await settle()
    instance.stdin.type('\x03')
    await waitForFrame(instance, (frame) => frame.includes(CTRL_C_EXIT_HINT))
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 2100))
    await waitForFrame(instance, (frame) => !frame.includes(CTRL_C_EXIT_HINT))

    instance.stdin.type('\x03')
    await waitForFrame(instance, (frame) => frame.includes(CTRL_C_EXIT_HINT))
    expect(shutdowns).toBe(0)
    instance.stdin.type('\x03')
    await waitForCondition(() => shutdowns >= 1)
    expect(shutdowns).toBeGreaterThanOrEqual(1)
  }, 10_000)

  it('Ctrl+L clears the screen and transcript like /clear while keeping the draft and session history', async () => {
    const harness = makeHarness()
    const session = seedSession(harness, [
      { id: 'u1', role: 'user', text: '整理技术方案', at: now(1) },
      { id: 'a1', role: 'assistant', text: '已经整理好', at: now(2) },
    ])
    let clearCalls = 0
    const instance = renderChat(harness, session, idleConductor(), {
      columns: 100,
      rows: 32,
      onClearScreen: () => {
        clearCalls += 1
      },
    })
    await settle()
    await waitForFrame(instance, (frame) => frame.includes('› 整理技术方案'))
    instance.stdin.type('draft')
    await settle()

    instance.stdin.type('\x0c')
    const cleared = await waitForFrame(instance, (frame) => frame.includes(CLEAR_SCREEN_NOTICE))
    expect(clearCalls).toBe(1)
    expect(cleared).not.toContain('AST Conductor')
    expect(cleared).not.toContain('› 整理技术方案')
    expect(cleared).not.toContain('已经整理好')
    expect(cleared).toContain('› draft')
    expect(harness.store.load(session.id).session.messages).toHaveLength(2)
  })
})
