import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import {
  createConductor,
  type ChatTurnEvent,
  type Conductor,
} from '../../packages/conductor/src/index.js'
import { MockExecutor } from '../../packages/executors/src/mock.js'
import { createFakeDshRuntime } from '../helpers/fake-dsh.js'

const root = resolve(import.meta.dirname, '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(root, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')),
)

const tempDirs: string[] = []
const conductors: Conductor[] = []
afterEach(async () => {
  for (const conductor of conductors.splice(0)) await conductor.shutdown().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeHarness() {
  const runtime = createFakeDshRuntime()
  const workspace = tempDir('ast-m2-ws-')
  const runRoot = join(tempDir('ast-m2-runs-'), 'runs')
  const conductor = createConductor({
    manifest,
    executor: new MockExecutor({ defaultScript: { text: 'unused' } }),
    runRoot,
    workspace,
    chat: {
      dsh: { modelConfig: { baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'FAKE', defaultModel: 'fake' }, sessionFactory: runtime.factory, initProfile: false },
      idleTtlMs: 0,
      delegateServer: { port: 0 },
    },
  })
  conductors.push(conductor)
  return { conductor, runtime }
}

async function runTurn(
  conductor: Conductor,
  input: Parameters<Conductor['chatTurn']>[0],
): Promise<{ result: Awaited<ReturnType<Conductor['chatTurn']>['result']>; events: ChatTurnEvent[] }> {
  const handle = conductor.chatTurn(input)
  const events: ChatTurnEvent[] = []
  const eventsPromise = (async () => {
    for await (const event of handle.events) events.push(event)
  })()
  const result = await handle.result
  await eventsPromise
  return { result, events }
}

describe('conductor chatTurn handover prefix (M2)', () => {
  it('prepends handover verbatim to the prompt, keeps the event userMessage clean, and does not repeat it on same-role turns', async () => {
    const { conductor, runtime } = makeHarness()
    runtime.setBehavior('ceo', ({ input }) => ({ text: `CEO：${input}` }))
    runtime.setBehavior('cto', ({ input }) => ({ text: `CTO：${input}` }))

    const first = await runTurn(conductor, { chatId: 'chat-handover', message: 'hi，what can you do？' })
    expect(first.result.status).toBe('succeeded')

    const handover = '[交接：以下是角色 cto 尚未看过的可见对话，原样提供，未做摘要或截断]\n\n用户：\nhi，what can you do？\n\nceo：\nCEO：hi，what can you do？\n\n[交接结束；下面是本轮用户消息]'
    const second = await runTurn(conductor, {
      chatId: 'chat-handover',
      agent: 'cto',
      message: '帮我选数据库',
      handover,
      agentSessions: first.result.agentSessions,
    })

    expect(second.result.status).toBe('succeeded')
    expect(second.result.agent).toBe('cto')
    const started = second.events.find((event) => event.type === 'chat.turn.started')
    expect(started).toMatchObject({ agent: 'cto', userMessage: '帮我选数据库' })

    const ctoSession = runtime.sessions.find((session) => session.roleId === 'cto')!
    expect(ctoSession.prompts).toHaveLength(1)
    expect(ctoSession.prompts[0]).toBe(`${handover}\n\n帮我选数据库`)
    expect(runtime.historyBySessionId.get(ctoSession.sessionId)).toEqual([`${handover}\n\n帮我选数据库`])

    // Next CTO turn: no handover is passed, so the dsh history only gains the new message.
    const third = await runTurn(conductor, {
      chatId: 'chat-handover',
      agent: 'cto',
      message: '继续说明',
      agentSessions: second.result.agentSessions,
    })
    expect(third.result.status).toBe('succeeded')
    expect(ctoSession.prompts).toEqual([`${handover}\n\n帮我选数据库`, '继续说明'])
    expect(runtime.historyBySessionId.get(ctoSession.sessionId)).toEqual([
      `${handover}\n\n帮我选数据库`,
      '继续说明',
    ])
    expect(ctoSession.startCount).toBe(1)
  })

  it('leaves existing callers byte-for-byte compatible when handover is omitted or blank', async () => {
    const { conductor, runtime } = makeHarness()
    runtime.setBehavior('ceo', ({ input }) => ({ text: input }))
    const run = (message: string, handover?: string) =>
      runTurn(conductor, {
        chatId: 'chat-compat',
        message,
        ...(handover !== undefined ? { handover } : {}),
      })
    await run('第一句')
    await run('第二句', '')
    await run('第三句', '   \n  ')
    const ceo = runtime.sessions.find((session) => session.roleId === 'ceo')!
    expect(ceo.prompts).toEqual(['第一句', '第二句', '第三句'])
  })
})
