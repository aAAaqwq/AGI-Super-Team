import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import {
  createConductor,
  type ChatTurnEvent,
  type Conductor,
  type MemoryRecallResult,
} from '../../packages/conductor/src/index.js'
import {
  createMemoryReviewService,
  type ConductorMemoryAdapter,
} from '../../packages/conductor/src/api/memory.js'
import { SqliteMemoryStore } from '../../packages/memory/src/index.js'
import { MockExecutor } from '../../packages/executors/src/mock.js'
import { createFakeDshRuntime } from '../helpers/fake-dsh.js'

const root = resolve(import.meta.dirname, '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(root, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')),
)

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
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

/** Conductor harness that shares one fake-dsh runtime so prompts stay observable. */
function makeRuntimeHarness(workspace: string, runRoot: string, memory: ConductorMemoryAdapter) {
  const runtime = createFakeDshRuntime()
  const conductor = createConductor({
    manifest,
    executor: new MockExecutor({ defaultScript: { text: 'unused' } }),
    runRoot,
    workspace,
    memory,
    chat: {
      dsh: {
        modelConfig: { baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'FAKE', defaultModel: 'fake' },
        sessionFactory: runtime.factory,
        initProfile: false,
      },
      idleTtlMs: 0,
      delegateServer: { port: 0 },
    },
  })
  cleanups.push(() => {
    void conductor.shutdown().catch(() => {})
  })
  return { conductor, runtime }
}

describe('chat cross-session memory', () => {
  it('captures a lesson in one session and injects it into a brand-new session after DB reopen', async () => {
    const root = tempDir('ast-chat-memory-')
    const workspace = join(root, 'ws-demo')
    const runRoot = join(root, 'runs')
    const agiRoot = join(root, 'agi')
    const dbPath = join(workspace, '.ast', 'memory', 'ast.sqlite')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(join(agiRoot, 'agents', 'ceo'), { recursive: true })
    writeFileSync(join(agiRoot, 'agents', 'ceo', 'MEMORY.md'), '# CEO MEMORY\n- 组织规则：先验证再发布。\n', 'utf8')

    const firstRuntime = createFakeDshRuntime()
    firstRuntime.setBehavior('ceo', ({ input }) => ({
      text: input.includes('记住') ? '好的，已记住：项目代号是 Apollo。' : `CEO：${input}`,
    }))
    const firstStore = new SqliteMemoryStore(dbPath)
    const firstService = createMemoryReviewService({ store: firstStore, canonicalMemoryRoot: agiRoot })
    const first = createConductor({
      manifest,
      executor: new MockExecutor({ defaultScript: { text: 'unused' } }),
      runRoot,
      workspace,
      memory: firstService,
      chat: {
        dsh: {
          modelConfig: { baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'FAKE', defaultModel: 'fake' },
          sessionFactory: firstRuntime.factory,
          initProfile: false,
        },
        idleTtlMs: 0,
        delegateServer: { port: 0 },
      },
    })
    cleanups.push(() => {
      void first.shutdown().catch(() => {})
    })

    const turn1 = await runTurn(first, {
      chatId: 'chat-memory-a',
      message: '记住：项目代号是 Apollo，以后方案都叫 Apollo',
    })
    expect(turn1.result.status).toBe('succeeded')
    const verified = firstStore.list({ layer: 'L3', status: 'verified' })
    expect(verified.some((entry) => entry.content.includes('项目代号是 Apollo'))).toBe(true)
    expect(verified.every((entry) => entry.scope === 'project')).toBe(true)
    expect(verified[0]?.source_event_ids.some((id) => id.startsWith('chat:chat-memory-a:run:'))).toBe(true)
    // The capture turn only got read-only canonical memory, not the memory it is about to create.
    const firstPrompt = firstRuntime.sessions[0]?.prompts[0] ?? ''
    expect(firstPrompt).toContain('组织规则：先验证再发布')
    expect(firstPrompt).not.toContain('## 已验证记忆')
    expect(firstPrompt.endsWith('记住：项目代号是 Apollo，以后方案都叫 Apollo')).toBe(true)

    await first.shutdown()
    firstStore.close()

    // Simulate a later process: reopen the same SQLite file and start a new chat.
    const secondStore = new SqliteMemoryStore(dbPath)
    cleanups.push(() => secondStore.close())
    const secondService = createMemoryReviewService({ store: secondStore, canonicalMemoryRoot: agiRoot })
    const { conductor: second, runtime: secondRuntime } = makeRuntimeHarness(workspace, runRoot, secondService)
    secondRuntime.setBehavior('ceo', ({ input }) => ({ text: `CEO：${input}` }))

    const turn2 = await runTurn(second, { chatId: 'chat-memory-b', message: '项目代号是什么？' })
    expect(turn2.result.status).toBe('succeeded')
    const ceoSession = secondRuntime.sessions.find((session) => session.roleId === 'ceo')!
    const prompt = ceoSession.prompts[0] ?? ''
    expect(prompt).toContain('[长期记忆')
    expect(prompt).toContain('项目代号是 Apollo')
    expect(prompt).toContain('组织规则：先验证再发布')
    expect(prompt.endsWith('项目代号是什么？')).toBe(true)

    // Same chat+role on the next turn: the memory is already in session history.
    await runTurn(second, { chatId: 'chat-memory-b', message: '再确认一次' })
    expect(ceoSession.prompts[1]).toBe('再确认一次')
  })

  it('recalls verified project/role memory, skips candidates, and dedupes re-extracted ids', async () => {
    const store = new SqliteMemoryStore(':memory:')
    cleanups.push(() => store.close())
    const service = createMemoryReviewService({ store })

    const captured = await service.promoteLowRisk(
      [
        {
          schemaVersion: 1,
          memory_id: 'mem-project-1',
          layer: 'L3',
          status: 'candidate',
          scope: 'project',
          role: 'ceo',
          content: 'Remember the project codename is Apollo.',
          source_event_ids: ['chat:c1:run:r1:user'],
          tags: ['chat'],
          risk: 'low',
          created_at: '2026-12-28T01:00:00.000Z',
          project: 'ws-demo',
        },
      ],
      { currentRole: 'ceo', currentProject: 'ws-demo', now: '2026-12-28T01:00:00.000Z' },
    )
    expect(captured.promoted).toHaveLength(1)

    // Re-extracting the same deterministic memory id is a no-op, not a state error.
    const again = await service.promoteLowRisk(
      [
        {
          schemaVersion: 1,
          memory_id: 'mem-project-1',
          layer: 'L3',
          status: 'candidate',
          scope: 'project',
          role: 'ceo',
          content: 'Remember the project codename is Apollo.',
          source_event_ids: ['chat:c2:run:r2:user'],
          tags: ['chat'],
          risk: 'low',
          created_at: '2026-12-28T02:00:00.000Z',
          project: 'ws-demo',
        },
      ],
      { currentRole: 'ceo', currentProject: 'ws-demo', now: '2026-12-28T02:00:00.000Z' },
    )
    expect(again.decisions).toEqual([])

    store.put({
      schemaVersion: 1,
      memory_id: 'mem-candidate-1',
      layer: 'L3',
      status: 'candidate',
      scope: 'role',
      role: 'ceo',
      content: 'Candidate only: needs human review.',
      source_event_ids: ['chat:c1:run:r1:user'],
      created_at: '2026-12-28T03:00:00.000Z',
    })

    const recall: MemoryRecallResult = await service.recall({ role: 'ceo', project: 'ws-demo' })
    expect(recall.entries.map((entry) => entry.memory_id)).toEqual(['mem-project-1'])
  })
})
