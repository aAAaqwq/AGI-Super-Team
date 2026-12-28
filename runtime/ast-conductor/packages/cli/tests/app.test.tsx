import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import type { Conductor } from '../../conductor/src/index.js'
import { ApprovalBroker } from '../src/approval/bridge.js'
import { SessionStore, type ChatSession } from '../src/sessions/store.js'
import { App } from '../src/ui/App.js'
import { mascotFace } from '../src/ui/Mascot.js'
import { renderInk, settle, type InkTestInstance } from './helpers/ink-harness.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(
    readFileSync(join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8'),
  ) as unknown,
)

const tempDirs: string[] = []
const instances: InkTestInstance[] = []
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ast-chat-app-'))
  tempDirs.push(dir)
  return dir
}

function initialSession(store: SessionStore): ChatSession {
  const created = store.create({ mode: 'mock' })
  const saved: ChatSession = {
    ...created,
    id: 'chat-initial',
    messages: [
      { id: 'm1', role: 'user', text: '整理技术方案', at: '2026-12-24T00:00:00.000Z' },
      { id: 'm2', role: 'assistant', text: '## 结论\n\n已完成。', at: '2026-12-24T00:00:01.000Z', runId: 'run-0' },
    ],
  }
  store.save(saved)
  return saved
}

function failingConductor(): Conductor {
  return {
    chatTurn: () => {
      const error = new Error('执行器不可用') as Error & { code?: string }
      error.code = 'AST_SCHEMA_INVALID'
      throw error
    },
    getReceipt: async () => null,
    getAgentSessions: () => ({}),
    memoryReview: async () => ({ implemented: false, candidates: [] }),
  } as unknown as Conductor
}

async function submit(instance: InkTestInstance, text: string): Promise<void> {
  instance.stdin.type(text)
  await settle()
  instance.stdin.type('\r')
  await settle()
}

describe('App wiring (Ink)', () => {
  it('shows the mascot, wires input submit + errors, and handles /help /new /resume /history /clear', async () => {
    const workspace = tempDir()
    const home = tempDir()
    const store = new SessionStore(join(workspace, '.ast', 'chat-sessions'))
    const session = initialSession(store)
    const broker = new ApprovalBroker({ manifest })
    let clearCalls = 0
    const renderCounts = new Map<string, number>()
    const rendered: string[] = []
    const instance = renderInk(
      <App
        session={session}
        resumed={false}
        mode="mock"
        workspace={workspace}
        configWorkspace={workspace}
        conductor={failingConductor()}
        broker={broker}
        sessionStore={store}
        manifest={manifest}
        model="mock"
        version="1.2.3"
        home={home}
        onClearScreen={() => {
          clearCalls += 1
        }}
        onRenderItem={(item) => {
          renderCounts.set(item.id, (renderCounts.get(item.id) ?? 0) + 1)
          rendered.push(item.id)
        }}
      />,
      { columns: 80, rows: 30 },
    )
    instances.push(instance)
    await settle()

    const first = instance.lastFrame() ?? ''
    expect(first).toContain(mascotFace('waiting'))
    expect(first).toContain('AST Conductor')
    expect(first).toContain('● mock · ceo')
    expect(first).toContain('· 会话 chat-initial')
    expect(first).toContain('› 输入任务，/help 查看命令')
    expect(first).not.toContain('--resume')
    expect(first).not.toContain('v1.2.3')
    expect(renderCounts.get('m2')).toBe(1)
    expect(renderCounts.get('m1')).toBe(1)
    expect(renderCounts.get('welcome:chat-initial')).toBe(1)

    // A throwing conductor surfaces human text + AST code and the error face.
    await submit(instance, 'hello')
    const failed = instance.lastFrame() ?? ''
    expect(failed).toContain('执行器不可用')
    expect(failed).toContain('AST_SCHEMA_INVALID')
    expect(failed).toContain(mascotFace('error'))

    await submit(instance, '/help')
    expect(instance.lastFrame() ?? '').toContain('可用命令')
    expect(clearCalls).toBe(0)

    // /new clears the terminal and remounts only the new session's items.
    const beforeNew = rendered.length
    await submit(instance, '/new')
    const afterNew = instance.lastFrame() ?? ''
    expect(afterNew).toContain(mascotFace('waiting'))
    expect(afterNew).toContain('AST Conductor')
    expect(afterNew).toContain('已新建会话')
    expect(clearCalls).toBe(1)
    expect(store.list()).toHaveLength(2)
    expect(rendered.slice(beforeNew).some((id) => id === 'm1' || id === 'm2')).toBe(false)
    expect(renderCounts.get('m2')).toBe(1)

    // /resume clears and re-renders the target session's history at the current width.
    await submit(instance, '/resume chat-initial')
    const resumed = instance.lastFrame() ?? ''
    expect(resumed).toContain('AST Conductor')
    expect(resumed).toContain('已恢复会话 chat-initial')
    expect(resumed).not.toContain('--resume')
    expect(clearCalls).toBe(2)
    expect(renderCounts.get('m1')).toBe(2)
    expect(renderCounts.get('m2')).toBe(2)

    await submit(instance, '/history')
    const history = instance.lastFrame() ?? ''
    expect(history).toContain('历史（2/2 条）')
    expect(history).toContain('整理技术方案')
    expect(clearCalls).toBe(2)

    // /clear wipes both the terminal and transcript; only the confirmation is re-rendered.
    const beforeClear = rendered.length
    await submit(instance, '/clear')
    const cleared = instance.lastFrame() ?? ''
    expect(cleared).toContain('已清屏')
    expect(cleared).not.toContain('AST Conductor')
    expect(clearCalls).toBe(3)
    expect(rendered.slice(beforeClear)).not.toContain('m1')
    expect(rendered.slice(beforeClear)).not.toContain('m2')
    expect(renderCounts.get('m2')).toBe(2)
  })
})
