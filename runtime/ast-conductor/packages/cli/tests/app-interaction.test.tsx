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

describe('approval state', () => {
  it('shows waiting state (not thinking) while approval is pending and returns to error after reject', async () => {
    const broker = new ApprovalBroker({ manifest })
    const harness = makeHarness({ broker })
    const conductor = approvalConductor(broker, harness.session.id)
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32 })
    await settle()

    await submit(instance, '部署测试')
    const pending = await waitForFrame(instance, (frame) => frame.includes('需要你批准：deploy'))
    expect(pending).toContain('等待批准 · ceo')
    expect(pending).not.toContain('思考中')
    expect(pending).toContain(mascotFace('approval'))
    expect(pending).toContain('› 部署测试')
    expect(pending).not.toContain('ceo ›')
    expect(pending).not.toContain('.ast')
    expect(pending).not.toContain('硬门')
    expect(pending).not.toContain('mock 审批')

    instance.stdin.type('n')
    await settle()
    const rejected = await waitForFrame(instance, (frame) => frame.includes('AST_POLICY_DENIED'))
    expect(rejected).toContain(mascotFace('error'))
    expect(rejected).not.toContain(mascotFace('approval'))
    expect(rejected).toContain('审批结果：deploy → 已拒绝')
    expect(rejected).not.toContain('硬门')
    expect(rejected).toContain('ceo ›')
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
    expect(pending).toContain('等待批准 · ceo')

    instance.stdin.type('y')
    await settle()
    const approved = await waitForFrame(instance, (frame) => frame.includes('已批准部署') && frame.includes(mascotFace('done')))
    expect(approved).toContain('审批结果：deploy → 已批准')
    expect(approved).not.toContain(mascotFace('error'))
    expect(approved).toContain('ceo ›')
    expect(approved).toMatch(/回执 receipt-.*… · agents: ceo · 详情 \/receipt/)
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
    const running = await waitForFrame(instance, (frame) => frame.includes('思考中 · ceo'))
    expect(running).toContain('思考中 · 回车暂不可提交 · Ctrl-C 取消')

    // Type-ahead is allowed; Enter must not submit, clear the draft or emit an error.
    instance.stdin.type('待发送草稿')
    await settle()
    const typed = await waitForFrame(instance, (frame) => frame.includes('待发送草稿'))
    expect(typed).toContain('思考中 · 回车暂不可提交 · Ctrl-C 取消')
    instance.stdin.type('\r')
    await settle()
    const afterEnter = instance.lastFrame() ?? ''
    expect(afterEnter).toContain('待发送草稿')
    expect(afterEnter).toContain('思考中 · 回车暂不可提交 · Ctrl-C 取消')
    expect(afterEnter).not.toContain('当前任务仍在执行')
    expect(calls).toBe(1)

    releaseFirst()
    const done = await waitForFrame(instance, (frame) => frame.includes('第一轮完成') && frame.includes(mascotFace('done')))
    expect(done).toContain('待发送草稿')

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
    const success = await waitForFrame(instance, (frame) => frame.includes('好的') && frame.includes(mascotFace('done')))
    expect(success).toContain('回执 receipt-run-reply-1')

    await submit(instance, '/agent xyz')
    const failed = await waitForFrame(instance, (frame) => frame.includes('AST_UNKNOWN_ROLE'))
    expect(failed).toContain(mascotFace('error'))
    expect(failed).not.toContain(mascotFace('done'))
    expect(failed).toContain('› /agent xyz')
    const lines = plainLines(failed)
    const errorLine = lines.findIndex((line) => line.includes('未知角色：xyz'))
    expect(errorLine).toBeGreaterThan(0)
    expect(lines[errorLine - 1]).toBe('')
    expect(lines[errorLine + 1]).toBe('')
    expect(lines[errorLine]).toContain('[AST_UNKNOWN_ROLE]')

    await submit(instance, '/help')
    const stillFailed = await waitForFrame(instance, (frame) => frame.includes('可用命令'))
    expect(stillFailed).toContain(mascotFace('error'))
    expect(stillFailed).not.toContain(mascotFace('waiting'))
    expect(stillFailed).not.toContain(mascotFace('done'))

    await submit(instance, '/clear')
    const cleared = await waitForFrame(instance, (frame) => frame.includes('已清屏'))
    expect(cleared).toContain(mascotFace('waiting'))
    expect(cleared).not.toContain(mascotFace('error'))
  })

  it('keeps the done face across read-only slash commands and resets on error or clear', async () => {
    const conductor = replyConductor('好的')
    const harness = makeHarness()
    const instance = renderApp(harness, conductor, { columns: 100, rows: 36 })
    await settle()

    await submit(instance, '你好')
    await waitForFrame(instance, (frame) => frame.includes('好的') && frame.includes(mascotFace('done')))

    await submit(instance, '/team')
    const team = await waitForFrame(instance, (frame) => frame.includes('尚未发生委派'))
    expect(team).toContain(mascotFace('done'))
    expect(team).not.toContain(mascotFace('waiting'))

    await submit(instance, '/agent')
    const agent = await waitForFrame(instance, (frame) => frame.includes('当前角色：ceo'))
    expect(agent).toContain(mascotFace('done'))
    expect(agent).not.toContain(mascotFace('waiting'))

    await submit(instance, '/agent cto')
    const switched = await waitForFrame(instance, (frame) => frame.includes('已切换到 cto') && frame.includes('cto ›'))
    expect(switched).toContain(mascotFace('done'))
    expect(switched).not.toContain(mascotFace('waiting'))

    await submit(instance, '/help')
    const help = await waitForFrame(instance, (frame) => frame.includes('可用命令'))
    expect(help).toContain(mascotFace('done'))
    expect(help).not.toContain(mascotFace('waiting'))

    // An erroring slash command flips to the error face, which read-only commands keep.
    await submit(instance, '/agent xyz')
    const failed = await waitForFrame(instance, (frame) => frame.includes('AST_UNKNOWN_ROLE'))
    expect(failed).toContain(mascotFace('error'))
    expect(failed).not.toContain(mascotFace('done'))
    await submit(instance, '/team')
    const stillFailed = await waitForFrame(
      instance,
      (frame) => plainLines(frame).filter((line) => line.includes('› /team')).length >= 2,
    )
    expect(stillFailed).toContain(mascotFace('error'))
    expect(stillFailed).not.toContain(mascotFace('done'))

    await submit(instance, '/clear')
    const cleared = await waitForFrame(instance, (frame) => frame.includes('已清屏'))
    expect(cleared).toContain(mascotFace('waiting'))
    expect(cleared).not.toContain(mascotFace('error'))
  })
})
