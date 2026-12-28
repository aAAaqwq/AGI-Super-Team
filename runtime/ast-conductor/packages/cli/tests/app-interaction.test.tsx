import { afterEach, describe, expect, it } from 'vitest'
import type {
  ChatTurnEvent,
  ChatTurnHandle,
  ChatTurnResult,
  Conductor,
} from '@ast/conductor'
import { ApprovalBroker } from '../src/approval/bridge.js'
import { mascotFace } from '../src/ui/Mascot.js'
import { settle } from './helpers/ink-harness.js'
import {
  approvalConductor,
  cleanupVisual,
  makeHarness,
  manifest,
  makeReceipt,
  now,
  plainLines,
  renderApp,
  replyConductor,
  submit,
  waitForCondition,
  waitForFrame,
} from './helpers/visual-harness.js'

afterEach(cleanupVisual)

function footerLine(frame: string): string {
  const lines = plainLines(frame)
  return (
    lines.find((line) => line.includes('shift+tab 切换')) ??
    lines.find((line) => /^[^ ]{3} (mock|live) · /.test(line)) ??
    ''
  )
}

function footerFace(frame: string): string {
  const line = footerLine(frame)
  const match = /^(\S+?)\s/.exec(line)
  return match?.[1] ?? ''
}

describe('approval state', () => {
  it('shows waiting state (not thinking) while approval is pending and returns to error after reject', async () => {
    const broker = new ApprovalBroker({ manifest })
    const harness = makeHarness({ broker })
    const conductor = approvalConductor(broker, harness.session.id)
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32 })
    await settle()

    await submit(instance, '部署测试')
    const pending = await waitForFrame(instance, (frame) => frame.includes('需要你批准：deploy'))
    expect(pending).toContain('✻ 等待批准… · ceo')
    expect(pending).not.toContain('思考中')
    expect(footerLine(pending)).toContain('ceo')
    expect(footerFace(pending)).toBe(mascotFace('approval'))
    expect(pending).toContain('› 部署测试')
    expect(pending).not.toContain('› 输入任务')
    expect(pending).not.toContain('.ast')
    expect(pending).not.toContain('硬门')
    expect(pending).not.toContain('mock 审批')
    // The approval box replaces the input but keeps the composer rules + footer.
    const pendingLines = plainLines(pending)
    expect(pendingLines.filter((line) => /^─+$/.test(line))).toHaveLength(2)
    // Approval replaces the input and stops advertising unavailable idle shortcuts.
    const approvalFooter = plainLines(pending).find((line) => /^[^ ]{3} (mock|live) · /.test(line)) ?? ''
    expect(approvalFooter).toContain(`${mascotFace('approval')} mock · ceo`)
    expect(approvalFooter).not.toContain('shift+tab')
    expect(approvalFooter).not.toContain('ctrl+y')
    expect(approvalFooter).not.toContain('? 快捷键')

    instance.stdin.type('n')
    await settle()
    const rejected = await waitForFrame(instance, (frame) => frame.includes('AST_POLICY_DENIED'))
    expect(footerFace(rejected)).toBe(mascotFace('error'))
    expect(footerFace(rejected)).not.toBe(mascotFace('approval'))
    expect(rejected).toContain('审批结果：deploy → 已拒绝')
    expect(rejected).not.toContain('硬门')
    expect(rejected).toContain('› 输入任务，/help 查看命令')
    expect(rejected).not.toContain('需要你批准：deploy')
  })

  it('returns to the running state after approving and completes normally', async () => {
    const broker = new ApprovalBroker({ manifest })
    const harness = makeHarness({ broker })
    const conductor = approvalConductor(broker, harness.session.id)
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32 })
    await settle()

    await submit(instance, '部署测试')
    const pending = await waitForFrame(instance, (frame) => frame.includes('需要你批准：deploy'))
    expect(pending).toContain('等待批准… · ceo')

    instance.stdin.type('y')
    await settle()
    const approved = await waitForFrame(instance, (frame) => frame.includes('已批准部署') && footerFace(frame) === mascotFace('done'))
    expect(approved).toContain('审批结果：deploy → 已批准')
    expect(approved).not.toContain('✗ ')
    expect(approved).toContain('› 输入任务，/help 查看命令')
    expect(approved).toMatch(/\s⎿ 回执 receipt-.*… · ceo · \/receipt/)
  })
})

describe('busy prompt', () => {
  it('ignores Enter while a turn runs, keeps the draft, and matches the spinner phase', async () => {
    let calls = 0
    let markStarted!: () => void
    const started = new Promise<void>((resolveStarted) => {
      markStarted = resolveStarted
    })
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolveGate) => {
      releaseFirst = resolveGate
    })
    const conductor = {
      chatTurn: (input: Parameters<Conductor['chatTurn']>[0]) => {
        calls += 1
        const agent = input.agent ?? 'ceo'
        const runId = `run-busy-${calls}`
        const receipt = makeReceipt(runId, { status: 'pending', agents: [agent] })
        if (calls === 1) {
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
            await firstGate
            yield {
              runId,
              seq: (seq += 1),
              at: now(seq),
              state: 'chatting',
              type: 'text',
              taskId: runId,
              role: agent,
              text: '第一轮完成',
            }
            yield { runId, seq: (seq += 1), at: now(seq), state: 'done', type: 'receipt', receipt }
          }
          const result = firstGate.then<ChatTurnResult>(() => ({
            runId,
            chatId: input.chatId,
            agent,
            status: 'succeeded',
            text: '第一轮完成',
            receipt,
            agents: [agent],
            children: [],
            delegations: [],
            agentSessions: {},
          }))
          return { runId, events: events(), result, cancel: () => {} } satisfies ChatTurnHandle
        }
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
          yield {
            runId,
            seq: (seq += 1),
            at: now(seq),
            state: 'chatting',
            type: 'text',
            taskId: runId,
            role: agent,
            text: '第二轮回复',
          }
          yield { runId, seq: (seq += 1), at: now(seq), state: 'done', type: 'receipt', receipt }
        }
        const result: ChatTurnResult = {
          runId,
          chatId: input.chatId,
          agent,
          status: 'succeeded',
          text: '第二轮回复',
          receipt,
          agents: [agent],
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

    const harness = makeHarness()
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32 })
    await settle()

    await submit(instance, '第一轮')
    await started
    const running = await waitForFrame(instance, (frame) => frame.includes('✻ 思考中… · ceo'))
    expect(running).toMatch(/✻ 思考中… · ceo · \d+s \(esc 取消\)/)
    expect(running).not.toContain('回车暂不可提交')
    expect(footerFace(running)).toBe(mascotFace('thinking'))

    // Type-ahead is allowed; Enter must not submit, clear the draft or emit an error.
    instance.stdin.type('待发送草稿')
    await settle()
    const typed = await waitForFrame(instance, (frame) => frame.includes('待发送草稿'))
    expect(typed).toMatch(/✻ 思考中… · ceo · \d+s \(esc 取消\)/)
    expect(typed).not.toContain('› 输入任务')
    instance.stdin.type('\r')
    await settle()
    const afterEnter = instance.lastFrame() ?? ''
    expect(afterEnter).toContain('待发送草稿')
    expect(afterEnter).toMatch(/✻ 思考中… · ceo · \d+s \(esc 取消\)/)
    expect(afterEnter).not.toContain('当前任务仍在执行')
    expect(calls).toBe(1)

    releaseFirst()
    const done = await waitForFrame(instance, (frame) => frame.includes('第一轮完成') && footerFace(frame) === mascotFace('done'))
    expect(done).toContain('待发送草稿')
    expect(done).not.toContain('✻ ')

    // The preserved draft submits normally once the run is idle.
    instance.stdin.type('\r')
    await waitForCondition(() => calls === 2)
    const second = await waitForFrame(instance, (frame) => frame.includes('第二轮回复'))
    expect(second).toContain('› 待发送草稿')
  })
})

describe('error state', () => {
  it('leaves the success face as soon as a command errors and keeps it through read-only commands until cleared', async () => {
    const conductor = replyConductor('好的')
    const harness = makeHarness()
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32 })
    await settle()

    await submit(instance, '你好')
    const success = await waitForFrame(instance, (frame) => frame.includes('好的') && footerFace(frame) === mascotFace('done'))
    expect(success).toContain('回执 receipt-run-reply-1')
    expect(success).toContain('⏺ ceo')

    await submit(instance, '/agent xyz')
    const failed = await waitForFrame(instance, (frame) => frame.includes('AST_UNKNOWN_ROLE'))
    expect(footerFace(failed)).toBe(mascotFace('error'))
    expect(footerFace(failed)).not.toBe(mascotFace('done'))
    expect(failed).toContain('› /agent xyz')
    const lines = plainLines(failed)
    const errorLine = lines.findIndex((line) => line.includes('未知角色：xyz'))
    expect(errorLine).toBeGreaterThan(0)
    expect(lines[errorLine - 1]).toBe('')
    expect(lines[errorLine]).toMatch(/^✗ /)
    expect(lines[errorLine]).toContain('[AST_UNKNOWN_ROLE]')
    // The error block is the last transcript item; only blank rows (the
    // bottom-anchoring spacer + composer gap) sit between it and the top rule.
    const nextRule = lines.findIndex((line, index) => index > errorLine && /^─+$/.test(line))
    expect(nextRule).toBeGreaterThan(errorLine)
    for (const line of lines.slice(errorLine + 1, nextRule)) expect(line).toBe('')
    expect(lines[nextRule - 1]).toBe('')

    await submit(instance, '/help')
    const stillFailed = await waitForFrame(instance, (frame) => frame.includes('可用命令'))
    expect(footerFace(stillFailed)).toBe(mascotFace('error'))
    expect(footerFace(stillFailed)).not.toBe(mascotFace('waiting'))
    expect(footerFace(stillFailed)).not.toBe(mascotFace('done'))

    await submit(instance, '/clear')
    const cleared = await waitForFrame(instance, (frame) => frame.includes('已清屏'))
    expect(footerFace(cleared)).toBe(mascotFace('waiting'))
    expect(footerFace(cleared)).not.toBe(mascotFace('error'))
    expect(cleared).not.toContain('AST Conductor')
  })

  it('keeps the done face across read-only slash commands and resets on error or clear', async () => {
    const conductor = replyConductor('好的')
    const harness = makeHarness()
    const instance = renderApp(harness, conductor, { columns: 100, rows: 36 })
    await settle()

    await submit(instance, '你好')
    await waitForFrame(instance, (frame) => frame.includes('好的') && footerFace(frame) === mascotFace('done'))

    await submit(instance, '/team')
    const team = await waitForFrame(instance, (frame) => frame.includes('尚未发生委派'))
    expect(footerFace(team)).toBe(mascotFace('done'))
    expect(footerFace(team)).not.toBe(mascotFace('waiting'))

    await submit(instance, '/agent')
    const agent = await waitForFrame(instance, (frame) => frame.includes('当前角色：ceo'))
    expect(footerFace(agent)).toBe(mascotFace('done'))
    expect(footerFace(agent)).not.toBe(mascotFace('waiting'))

    await submit(instance, '/agent cto')
    const switched = await waitForFrame(
      instance,
      (frame) => frame.includes('已切换到 cto') && footerLine(frame).includes('mock · cto'),
    )
    expect(footerFace(switched)).toBe(mascotFace('done'))
    expect(footerFace(switched)).not.toBe(mascotFace('waiting'))

    await submit(instance, '/help')
    const help = await waitForFrame(instance, (frame) => frame.includes('可用命令'))
    expect(footerFace(help)).toBe(mascotFace('done'))
    expect(footerFace(help)).not.toBe(mascotFace('waiting'))

    // An erroring slash command flips to the error face, which read-only commands keep.
    await submit(instance, '/agent xyz')
    const failed = await waitForFrame(instance, (frame) => frame.includes('AST_UNKNOWN_ROLE'))
    expect(footerFace(failed)).toBe(mascotFace('error'))
    expect(footerFace(failed)).not.toBe(mascotFace('done'))
    await submit(instance, '/team')
    const stillFailed = await waitForFrame(
      instance,
      (frame) => plainLines(frame).filter((line) => line.includes('› /team')).length >= 2,
    )
    expect(footerFace(stillFailed)).toBe(mascotFace('error'))
    expect(footerFace(stillFailed)).not.toBe(mascotFace('done'))

    await submit(instance, '/clear')
    const cleared = await waitForFrame(instance, (frame) => frame.includes('已清屏'))
    expect(footerFace(cleared)).toBe(mascotFace('waiting'))
    expect(footerFace(cleared)).not.toBe(mascotFace('error'))
  })
})
