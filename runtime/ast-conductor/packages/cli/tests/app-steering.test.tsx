import type { ReactElement } from 'react'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatTurnEvent, ChatTurnHandle, ChatTurnResult, Conductor } from '@ast/conductor'
import { App } from '../src/ui/App.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'
import {
  cleanupVisual,
  makeHarness,
  makeReceipt,
  manifest,
  now,
  plainLines,
  renderApp,
  replyConductor,
  submit,
  tempDir,
  trackInstance,
  waitForFrame,
  type AppHarness,
} from './helpers/visual-harness.js'

afterEach(cleanupVisual)

interface SteerTestConductor {
  readonly conductor: Conductor
  readonly calls: Parameters<Conductor['chatTurn']>[0][]
  readonly steered: string[]
  release(): void
}

function steerableConductor(): SteerTestConductor {
  const calls: Parameters<Conductor['chatTurn']>[0][] = []
  const steered: string[] = []
  let releaseGate!: () => void
  const gate = new Promise<void>((resolveGate) => {
    releaseGate = resolveGate
  })
  let turns = 0
  const conductor = {
    chatTurn: (input: Parameters<Conductor['chatTurn']>[0]) => {
      calls.push(input)
      turns += 1
      const agent = input.agent ?? 'ceo'
      const runId = `run-steer-${turns}`
      const receipt = makeReceipt(runId, { status: 'pending', agents: [agent] })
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
        await gate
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
      const result: Promise<ChatTurnResult> = gate.then(() => ({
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
      const handle: ChatTurnHandle = {
        runId,
        events: events(),
        result,
        cancel: () => {},
        steer: async (message: string) => {
          steered.push(message)
          return { messageId: `steer-${steered.length}` }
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
  return { conductor, calls, steered, release: () => releaseGate() }
}

describe('queued input steering', () => {
  it('injects a message typed while busy into the running turn instead of waiting for the queue', async () => {
    const harness = makeHarness()
    const test = steerableConductor()
    const instance = renderApp(harness, test.conductor, { columns: 100, rows: 32 })
    await settle()

    await submit(instance, '主任务')
    await waitForFrame(instance, (frame) => frame.includes('✻ 思考中'))
    await submit(instance, '补充：重点看官网')
    const steeredFrame = await waitForFrame(instance, (frame) => frame.includes('› 补充：重点看官网'))
    expect(test.steered).toEqual(['补充：重点看官网'])
    expect(steeredFrame).not.toContain('排队 1')
    expect(harness.store.load(harness.session.id).session.messages.map((message) => message.text)).toEqual([
      '主任务',
      '补充：重点看官网',
    ])

    test.release()
    await waitForFrame(instance, (frame) => frame.includes('第一轮完成'))
    expect(test.calls).toHaveLength(1)
  })

  it('routes a plain message that names another role to that role, idle and while busy', async () => {
    const harness = makeHarness()
    const calls: Parameters<Conductor['chatTurn']>[0][] = []
    const conductor = replyConductor('ok', (input) => calls.push(input))
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32 })
    await settle()

    await submit(instance, '需要cpo规划产品官网和ui')
    await waitForFrame(instance, (frame) => frame.includes('ok'))
    expect(calls[0]?.agent).toBe('cpo')
  })

  it('queues a different-role mention as a targeted follow-up while a turn is running', async () => {
    const harness = makeHarness()
    const test = steerableConductor()
    const instance = renderApp(harness, test.conductor, { columns: 100, rows: 32 })
    await settle()

    await submit(instance, '主任务')
    await waitForFrame(instance, (frame) => frame.includes('✻ 思考中'))
    await submit(instance, '需要cpo规划官网')
    const queued = await waitForFrame(instance, (frame) => frame.includes('排队 1'))
    expect(queued).toContain('› 需要cpo规划官网')
    expect(test.steered).toEqual([])

    test.release()
    await waitForFrame(instance, (frame) => frame.includes('第一轮完成'))
    await waitForFrame(instance, () => test.calls.length === 2)
    expect(test.calls[1]?.agent).toBe('cpo')
  })
})

describe('approval mode shortcut and effort picker', () => {
  it('cycles approval mode with shift+tab, persists it, and forwards it to the conductor', async () => {
    const harness = makeHarness()
    const setPermissionMode = vi.fn(async () => {})
    const base = replyConductor('ok')
    const conductor = { ...base, setPermissionMode } as unknown as Conductor
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32 })
    await settle()

    instance.stdin.type('\x1b[Z')
    const first = await waitForFrame(instance, (frame) => frame.includes('审批模式：只读'))
    expect(first).toContain('审批:只读')
    expect(harness.store.load(harness.session.id).session.permissionMode).toBe('read-only')
    expect(setPermissionMode).toHaveBeenLastCalledWith(harness.session.id, 'read-only')

    instance.stdin.type('\x1b[Z')
    await waitForFrame(instance, (frame) => frame.includes('审批模式：完全访问'))
    expect(setPermissionMode).toHaveBeenLastCalledWith(harness.session.id, 'danger-full-access')

    instance.stdin.type('\x1b[Z')
    await waitForFrame(instance, (frame) => frame.includes('审批模式：工作区可写'))
    expect(harness.store.load(harness.session.id).session.permissionMode).toBe('workspace-write')
  })

  it('opens an arrow-key effort picker on /effort and applies the choice to the next turn', async () => {
    const harness = makeHarness()
    const calls: Parameters<Conductor['chatTurn']>[0][] = []
    const conductor = replyConductor('ok', (input) => calls.push(input))
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32 })
    await settle()

    await submit(instance, '/effort')
    await waitForFrame(instance, (frame) => frame.includes('选择思考强度'))
    for (let i = 0; i < 3; i += 1) {
      instance.stdin.type('\x1b[B')
      await settle()
    }
    const moved = await waitForFrame(instance, (frame) => frame.includes('❯ high'))
    expect(moved).toContain('选择思考强度')
    instance.stdin.type('\r')
    const applied = await waitForFrame(instance, (frame) => frame.includes('已设置思考强度：high'))
    expect(harness.store.load(harness.session.id).session.effort).toBe('high')
    expect(applied).toContain('effort high')

    await submit(instance, '你好')
    await waitForFrame(instance, (frame) => frame.includes('ok'))
    expect(calls[0]?.reasoningEffort).toBe('high')
  })

  it('switches workspace mid-chat via /cwd and uses it on the next turn', async () => {
    const harness = makeHarness()
    const nextWorkspace = join(tempDir('ast-cwd-'), 'project')
    mkdirSync(nextWorkspace, { recursive: true })
    const setWorkspace = vi.fn(async (_chatId: string, workspace: string) => workspace)
    const calls: Parameters<Conductor['chatTurn']>[0][] = []
    const base = replyConductor('ok', (input) => calls.push(input))
    const conductor = { ...base, setWorkspace } as unknown as Conductor
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32 })
    await settle()

    await submit(instance, `/cwd ${nextWorkspace}`)
    const switched = await waitForFrame(instance, (frame) => frame.includes(`已切换工作区：${nextWorkspace}`))
    expect(switched).toContain('project')
    expect(harness.store.load(harness.session.id).session.workspace).toBe(nextWorkspace)
    expect(setWorkspace).toHaveBeenCalledWith(harness.session.id, nextWorkspace)

    await submit(instance, '你好')
    await waitForFrame(instance, (frame) => frame.includes('ok'))
    expect(calls[0]?.workspace).toBe(nextWorkspace)

    await submit(instance, '/cwd /definitely/not/a/dir')
    const failed = await waitForFrame(instance, (frame) => frame.includes('工作区不存在'))
    expect(failed).toContain('AST_SCHEMA_INVALID')
    expect(harness.store.load(harness.session.id).session.workspace).toBe(nextWorkspace)
  })
})