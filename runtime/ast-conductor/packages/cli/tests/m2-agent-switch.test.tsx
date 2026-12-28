import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import { createConductor, type Conductor } from '@ast/conductor'
import { RunStore } from '@ast/conductor/run/store'
import { MockExecutor } from '@ast/executors/mock'
import { ApprovalBroker } from '../src/approval/bridge.js'
import { buildChatRuntime, parseChatArgs } from '../src/commands/chat.js'
import { SessionStore, type ChatSession } from '../src/sessions/store.js'
import { App } from '../src/ui/App.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'
import { callAstDelegate, createFakeDshRuntime, type FakeDshRuntime } from '../../../tests/helpers/fake-dsh.js'

const root = resolve(import.meta.dirname, '..', '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(root, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')),
)

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
function footerLine(frame: string): string {
  return (
    frame
      .replace(ANSI_RE, '')
      .split('\n')
      .find((line) => line.includes('shift+tab 切换')) ?? ''
  )
}

const tempDirs: string[] = []
const instances: InkTestInstance[] = []
const conductors: Conductor[] = []
const extraShutdowns: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const instance of instances.splice(0)) {
    try {
      instance.unmount()
    } catch {
      // Already exited through Ink.
    }
  }
  for (const shutdown of extraShutdowns.splice(0)) await shutdown().catch(() => {})
  for (const conductor of conductors.splice(0)) await conductor.shutdown().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix = 'ast-m2-app-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeHarness(runtime: FakeDshRuntime) {
  const workspace = tempDir('ast-m2-ws-')
  const home = tempDir('ast-m2-home-')
  const sessionsRoot = join(workspace, '.ast', 'chat-sessions')
  const runRoot = join(workspace, '.ast', 'runs')
  const store = new SessionStore(sessionsRoot)
  const runStore = new RunStore(runRoot)
  const broker = new ApprovalBroker({ manifest, runStore })
  const conductor = createConductor({
    manifest,
    executor: new MockExecutor({ defaultScript: { text: 'unused' } }),
    runRoot,
    workspace,
    chat: {
      dsh: {
        sessionFactory: runtime.factory,
        initProfile: false,
        approvalHandler: broker.approvalHandler,
      },
      idleTtlMs: 0,
      delegateServer: { port: 0 },
    },
  })
  conductors.push(conductor)
  return { workspace, home, store, runStore, broker, conductor, sessionsRoot }
}

type Harness = ReturnType<typeof makeHarness>

function renderChat(harness: Harness, session: ChatSession, resumed = false): InkTestInstance {
  const instance = renderInk(
    <App
      session={session}
      resumed={resumed}
      mode="mock"
      workspace={harness.workspace}
      configWorkspace={harness.workspace}
      conductor={harness.conductor}
      broker={harness.broker}
      sessionStore={harness.store}
      manifest={manifest}
      model="mock"
      version="1.2.3"
      home={harness.home}
    />,
    { columns: 120, rows: 40 },
  )
  instances.push(instance)
  return instance
}

async function waitForFrame(instance: InkTestInstance, predicate: (frame: string) => boolean, timeoutMs = 8_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let frame = instance.lastFrame() ?? ''
  while (Date.now() < deadline) {
    frame = instance.lastFrame() ?? ''
    if (predicate(frame)) return frame
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
  }
  throw new Error(`frame condition timed out; last frame:\n${instance.lastFrame() ?? ''}`)
}

async function submit(instance: InkTestInstance, text: string): Promise<void> {
  instance.stdin.type(text)
  await settle()
  instance.stdin.type('\r')
  await settle()
}

async function waitForRunFinished(store: SessionStore, sessionId: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const run = store.load(sessionId).session.runs.at(-1)
    if (run !== undefined && run.status !== 'running') return
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
  }
  throw new Error(`run did not finish for ${sessionId}`)
}

describe('App role switching, handover and prompt (M2 / AC14–AC16)', () => {
  it('AC14: /agent switches the prompt, injects unseen conversation verbatim, and switching back hands the other side to CEO', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    const ceoPrompts: string[] = []
    const ctoPrompts: string[] = []
    runtime.setBehavior('ceo', ({ input }) => {
      ceoPrompts.push(input)
      return { text: ceoPrompts.length === 1 ? 'CEO 回答：我可以协调整个团队' : 'CEO 看到了 cto 那边的对话' }
    })
    runtime.setBehavior('cto', ({ input }) => {
      ctoPrompts.push(input)
      return { text: ctoPrompts.length === 1 ? 'CTO 回答：选 PostgreSQL' : 'CTO 回答：继续说明' }
    })

    const session = harness.store.save(harness.store.create({ mode: 'mock' }))
    const instance = renderChat(harness, session)
    await settle()
    expect(footerLine(instance.lastFrame() ?? '')).toContain('mock · ceo')

    // AC15 first: invalid targets show a short error + usage and leave ceo active.
    await submit(instance, '/agent xyz')
    const invalid = await waitForFrame(instance, (frame) => frame.includes('未知角色：xyz'))
    expect(invalid).toContain('用法：/agent <id|序号>（不带参数查看索引）')
    expect(invalid).not.toContain('CEO (Elon Musk)')
    expect(invalid).not.toContain('12  cto')
    expect(footerLine(invalid)).toContain('mock · ceo')
    await submit(instance, '/agent 99')
    const invalidIndex = await waitForFrame(instance, (frame) => frame.includes('未知角色：99'))
    expect(invalidIndex).toContain('用法：/agent <id|序号>（不带参数查看索引）')
    expect(invalidIndex).not.toContain('CEO (Elon Musk)')
    expect(footerLine(invalidIndex)).toContain('mock · ceo')
    expect(harness.store.load(session.id).session.activeAgent).toBe('ceo')

    await submit(instance, 'hi，what can you do？')
    await waitForFrame(instance, (frame) => frame.includes('CEO 回答：我可以协调整个团队'))
    await waitForRunFinished(harness.store, session.id)
    expect(ceoPrompts).toEqual(['hi，what can you do？'])

    await submit(instance, '/agent cto')
    const switched = await waitForFrame(instance, (frame) => footerLine(frame).includes('mock · cto'))
    expect(switched).toContain('已切换到 cto')
    expect(harness.store.load(session.id).session.activeAgent).toBe('cto')

    await submit(instance, '帮我选数据库')
    await waitForFrame(instance, (frame) => frame.includes('CTO 回答：选 PostgreSQL'))
    await waitForRunFinished(harness.store, session.id)
    expect(ctoPrompts).toHaveLength(1)
    expect(ctoPrompts[0]).toContain('[交接：')
    expect(ctoPrompts[0]).toContain('hi，what can you do？')
    expect(ctoPrompts[0]).toContain('CEO 回答：我可以协调整个团队')
    expect(ctoPrompts[0]).toMatch(/帮我选数据库$/)

    // Same-role continuation: CTO's own dsh session keeps the history, no re-injection.
    await submit(instance, '继续说明')
    await waitForFrame(instance, (frame) => frame.includes('CTO 回答：继续说明'))
    await waitForRunFinished(harness.store, session.id)
    expect(ctoPrompts[1]).toBe('继续说明')

    // Switch back to CEO: CEO receives the turns that happened on CTO's side, once.
    await submit(instance, '/ceo')
    const backToCeo = await waitForFrame(
      instance,
      (frame) => footerLine(frame).includes('mock · ceo') && frame.includes('已切换到 ceo'),
    )
    expect(footerLine(backToCeo)).not.toContain('mock · cto')
    await submit(instance, '刚才 cto 说了什么')
    await waitForFrame(instance, (frame) => frame.includes('CEO 看到了 cto 那边的对话'))
    await waitForRunFinished(harness.store, session.id)
    expect(ceoPrompts).toHaveLength(2)
    expect(ceoPrompts[1]).toContain('[交接：')
    expect(ceoPrompts[1]).toContain('帮我选数据库')
    expect(ceoPrompts[1]).toContain('CTO 回答：选 PostgreSQL')
    expect(ceoPrompts[1]).toContain('继续说明')
    expect(ceoPrompts[1]).toContain('CTO 回答：继续说明')
    expect(ceoPrompts[1]).not.toContain('hi，what can you do？')
    expect(ceoPrompts[1]).not.toContain('CEO 回答：我可以协调整个团队')

    const persisted = harness.store.load(session.id).session
    expect(persisted.activeAgent).toBe('ceo')
    expect(persisted.agentSeen).toMatchObject({ ceo: 8, cto: 6 })
    expect(persisted.messages.map((message) => message.agent)).toEqual([
      undefined,
      'ceo',
      undefined,
      'cto',
      undefined,
      'cto',
      undefined,
      'ceo',
    ])
    expect(persisted.runs.map((run) => run.agent)).toEqual(['ceo', 'cto', 'cto', 'ceo'])
    expect(runtime.sessions.filter((entry) => entry.roleId === 'ceo')).toHaveLength(1)
    expect(runtime.sessions.filter((entry) => entry.roleId === 'cto')).toHaveLength(1)
    expect(runtime.sessions.find((entry) => entry.roleId === 'ceo')?.startCount).toBe(1)
    expect(runtime.sessions.find((entry) => entry.roleId === 'cto')?.startCount).toBe(1)
  })

  it('Tab completes slash commands and manifest role ids in the App input', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    const session = harness.store.save(harness.store.create({ mode: 'mock' }))
    const instance = renderChat(harness, session)
    await settle()

    instance.stdin.type('/age')
    await settle()
    instance.stdin.type('\t')
    await settle()
    // Argument-taking commands complete with a trailing space ready for args;
    // typing `ct` directly must not produce a double space.
    expect(instance.lastFrame() ?? '').toContain('/agent')
    instance.stdin.type('ct')
    await settle()
    instance.stdin.type('\t')
    await settle()
    expect(instance.lastFrame() ?? '').toContain('/agent cto')

    // Clear and confirm /ceo is part of the command set too.
    instance.stdin.type('\u0015')
    await settle()
    instance.stdin.type('/ce')
    await settle()
    instance.stdin.type('\t')
    await settle()
    expect(instance.lastFrame() ?? '').toContain('/ceo')
  })

  it('AC16: /ask runs one turn as the asked role and restores the previous activeAgent on the next turn', async () => {    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    const ceoPrompts: string[] = []
    const cfoPrompts: string[] = []
    runtime.setBehavior('ceo', ({ input }) => {
      ceoPrompts.push(input)
      return { text: ceoPrompts.length === 1 ? 'CEO 回答：先看预算' : 'CEO 承接 cfo 的预算结论' }
    })
    runtime.setBehavior('cfo', ({ input }) => {
      cfoPrompts.push(input)
      return { text: 'CFO 回答：预算充足' }
    })

    const session = harness.store.save(harness.store.create({ mode: 'mock' }))
    const instance = renderChat(harness, session)
    await settle()

    await submit(instance, 'hi')
    await waitForFrame(instance, (frame) => frame.includes('CEO 回答：先看预算'))
    await waitForRunFinished(harness.store, session.id)

    await submit(instance, '/ask cfo 预算多少')
    const asked = await waitForFrame(instance, (frame) => frame.includes('CFO 回答：预算充足'))
    await waitForRunFinished(harness.store, session.id)
    expect(footerLine(asked)).toContain('mock · ceo')
    expect(footerLine(asked)).not.toContain('mock · cfo')
    expect(asked).toContain('› /ask cfo 预算多少')
    expect(asked).toContain('⏺ cfo')
    expect(cfoPrompts).toHaveLength(1)
    expect(cfoPrompts[0]).toContain('[交接：')
    expect(cfoPrompts[0]).toContain('hi')
    expect(cfoPrompts[0]).toContain('CEO 回答：先看预算')
    expect(cfoPrompts[0]).toMatch(/预算多少$/)

    const afterAsk = harness.store.load(session.id).session
    expect(afterAsk.activeAgent).toBe('ceo')
    expect(afterAsk.runs.at(-1)?.agent).toBe('cfo')
    expect(afterAsk.messages.at(-1)).toMatchObject({ role: 'assistant', agent: 'cfo', text: 'CFO 回答：预算充足' })
    expect(afterAsk.agentSeen?.cfo).toBe(4)

    await submit(instance, '那下一步呢')
    await waitForFrame(instance, (frame) => frame.includes('CEO 承接 cfo 的预算结论'))
    await waitForRunFinished(harness.store, session.id)
    expect(ceoPrompts).toHaveLength(2)
    expect(ceoPrompts[1]).toContain('[交接：')
    expect(ceoPrompts[1]).toContain('预算多少')
    expect(ceoPrompts[1]).toContain('CFO 回答：预算充足')
    expect(ceoPrompts[1]).toMatch(/那下一步呢$/)

    const persisted = harness.store.load(session.id).session
    expect(persisted.activeAgent).toBe('ceo')
    expect(persisted.runs.map((run) => run.agent)).toEqual(['ceo', 'cfo', 'ceo'])
    expect(runtime.sessions.filter((entry) => entry.roleId === 'ceo')[0]?.prompts).toEqual(ceoPrompts)
    expect(runtime.sessions.filter((entry) => entry.roleId === 'cfo')[0]?.startCount).toBe(1)
  })

  it('/agent persists activeAgent to the session file and --resume restores it', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    const session = harness.store.save(harness.store.create({ mode: 'mock' }))
    const instance = renderChat(harness, session)
    await settle()
    await submit(instance, '/agent 12')
    await waitForFrame(instance, (frame) => footerLine(frame).includes('mock · cto'))
    expect(harness.store.load(session.id).session.activeAgent).toBe('cto')

    const resumed = buildChatRuntime(
      parseChatArgs([
        '--workspace',
        harness.workspace,
        '--mock',
        '--resume',
        session.id,
        '--sessions-dir',
        harness.sessionsRoot,
        '--runs-dir',
        join(harness.workspace, '.ast', 'runs-resumed'),
      ]),
      { cwd: harness.workspace, home: harness.home, env: {} },
    )
    extraShutdowns.push(() => resumed.conductor.shutdown())
    expect(resumed.activeAgent).toBe('cto')
    expect(resumed.session.activeAgent).toBe('cto')
    expect(resumed.session.agentSeen).toEqual({})
  })

  it('AC14/AC16 workspace: /team renders the latest chatTurn delegations (Governor reject + AST failure) and ignores legacy fields', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    runtime.setBehavior('cto', ({ emit }) => {
      emit({ type: 'artifact', name: 'design.md', path: 'out/design.md' })
      return { text: 'CTO release checklist', artifacts: [{ name: 'design.md', path: 'out/design.md' }] }
    })
    runtime.setBehavior('governor', ({ emit }) => {
      emit({
        type: 'tool',
        name: 'governor.review',
        phase: 'end',
        output: {
          schemaVersion: 1,
          decision: 'reject',
          rationale: '证据不足，不能放行',
          reviewedArtifacts: ['design.md'],
          checks: [{ name: 'evidence', passed: false }],
          evidence: [{ kind: 'file', description: 'design', ref: 'design.md' }],
        },
      })
      emit({ type: 'artifact', name: 'governor-review.json', path: 'governor-review.json' })
      return { text: 'Governor rejected release' }
    })
    runtime.setBehavior('cfo', () => {
      throw new Error('cfo model failed')
    })
    runtime.setBehavior('ceo', async ({ options }) => {
      const first = await callAstDelegate(options, { brief: '写发布上线检查清单', primary: 'cto' })
      const second = await callAstDelegate(options, { brief: '整理预算表', primary: 'cfo' })
      return { text: `CEO 综合：${first.isError ? 'first-error' : 'first-ok'} / ${second.isError ? 'second-error' : 'second-ok'}` }
    })

    const session = harness.store.save(harness.store.create({ mode: 'mock' }))
    const instance = renderChat(harness, session)
    await settle()
    await submit(instance, '帮我完成发布上线检查清单和预算')
    await waitForFrame(instance, (frame) => frame.includes('CEO 综合：first-ok / second-error'))
    await waitForRunFinished(harness.store, session.id)

    await submit(instance, '/team')
    const frame = await waitForFrame(instance, (text) => text.includes('最近一轮委派'))
    expect(frame).toMatch(/角色\s+cto、governor/)
    expect(frame).toMatch(/复核\s+未通过 — 证据不足，不能放行/)
    expect(frame).toMatch(/角色\s+cfo/)
    expect(frame).toMatch(/执行状态\s+失败 · 回执 failed/)
    expect(frame).toMatch(/失败\s+cfo model failed \[AST_EXECUTOR_FAILED\]/)
    expect(frame).not.toContain('task-1-ceo')

    const persisted = harness.store.load(session.id).session
    const run = persisted.runs.at(-1)!
    expect(run.agent).toBe('ceo')
    expect(run.children).toHaveLength(2)
    expect(run.delegations).toHaveLength(2)
    expect(run.delegations?.map((delegation) => delegation.status)).toEqual(['succeeded', 'failed'])
    expect(run.delegations?.[0]?.governor?.decision).toBe('reject')
    expect(run.delegations?.[1]?.error?.code).toBe('AST_EXECUTOR_FAILED')
  })
})
