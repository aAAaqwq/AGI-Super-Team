import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import type { Conductor } from '../../conductor/src/index.js'
import { ApprovalBroker } from '../src/approval/bridge.js'
import { SessionStore, type ChatSession } from '../src/sessions/store.js'
import { displayWidth } from '../src/render/width.js'
import { App } from '../src/ui/App.js'
import { CLEAR_SCREEN_ANSI, clearTerminalScreen, shortSessionId } from '../src/ui/chat-session.js'
import { compactWelcomeLine, mascotFace, welcomeModeLine, welcomeWorkspaceLine } from '../src/ui/Mascot.js'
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
  for (const instance of instances.splice(0)) {
    try {
      instance.unmount()
    } catch {
      // Already exited.
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ast-chat-ux-'))
  tempDirs.push(dir)
  return dir
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
  }
  throw new Error('condition timed out')
}

function idleConductor(): Conductor {
  return {
    chatTurn: () => {
      throw new Error('not used')
    },
    getReceipt: async () => null,
    getAgentSessions: () => ({}),
    closeChat: async () => {},
    shutdown: async () => {},
    memoryReview: async () => ({ implemented: false, candidates: [] }),
  } as unknown as Conductor
}

function sessionWithHistory(store: SessionStore): ChatSession {
  const created = store.create({ mode: 'mock' })
  const saved: ChatSession = {
    ...created,
    id: 'chat-ux-history',
    messages: [
      { id: 'm1', role: 'user', text: '整理技术方案', at: '2026-12-24T00:00:00.000Z' },
      { id: 'm2', role: 'assistant', text: '## 结论\n\n已完成。', at: '2026-12-24T00:00:01.000Z', runId: 'run-0' },
    ],
  }
  store.save(saved)
  return saved
}

describe('welcome labels and terminal clear helpers', () => {
  it('formats short session ids, welcome rows and the narrow one-line welcome', () => {
    const id = 'chat-12345678-1234-1234-1234-123456789abc'
    const short = shortSessionId(id)
    expect(short).toBe('12345678')
    expect(welcomeWorkspaceLine('/Users/daniel/Documents/MyVault', id, '/Users/daniel')).toBe(
      `~/Documents/MyVault · 会话 ${short}`,
    )
    expect(welcomeModeLine({ mode: 'live', model: 'deepseek-flash', agent: 'ceo' })).toBe(
      'live · deepseek-flash · ceo',
    )
    expect(welcomeModeLine({ mode: 'mock', model: 'mock', agent: 'ceo' })).toBe('mock · ceo')
    expect(
      compactWelcomeLine({ mode: 'live', agent: 'ceo', workspace: '/home/alice/work/project', home: '/home/alice' }),
    ).toBe('AST · live · ceo · ~/work/project')

    // Non-UUID fixture ids are shown as-is.
    expect(shortSessionId('chat-initial')).toBe('chat-initial')
    expect(welcomeWorkspaceLine('/tmp/ws', 'chat-initial', '/Users/daniel')).toBe('ws · 会话 chat-initial')
  })

  it('writes the ANSI clear only for TTY streams and otherwise degrades safely', () => {
    const writes: string[] = []
    const tty = { isTTY: true, write: (chunk: string) => writes.push(chunk) }
    expect(clearTerminalScreen(tty)).toBe(true)
    expect(writes).toEqual([CLEAR_SCREEN_ANSI])
    expect(CLEAR_SCREEN_ANSI).toContain('\x1b[2J')
    expect(CLEAR_SCREEN_ANSI).toContain('\x1b[3J')
    expect(CLEAR_SCREEN_ANSI).toContain('\x1b[H')

    const plain = { isTTY: false, write: (chunk: string) => writes.push(chunk) }
    expect(clearTerminalScreen(plain)).toBe(false)
    expect(clearTerminalScreen(undefined)).toBe(false)
    expect(writes).toEqual([CLEAR_SCREEN_ANSI])
  })
})

describe('App resize handling', () => {
  it('clears the terminal and remounts Static on a debounced resize, but not on mount or typing', async () => {
    const workspace = tempDir()
    const home = tempDir()
    const store = new SessionStore(join(workspace, '.ast', 'chat-sessions'))
    const session = sessionWithHistory(store)
    const broker = new ApprovalBroker({ manifest })
    let clearCalls = 0
    const renderCounts = new Map<string, number>()
    const instance = renderInk(
      <App
        session={session}
        resumed={false}
        mode="mock"
        workspace={workspace}
        configWorkspace={workspace}
        conductor={idleConductor()}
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
        }}
      />,
      { columns: 80, rows: 30 },
    )
    instances.push(instance)
    await settle()
    expect(clearCalls).toBe(0)
    expect(renderCounts.get('m2')).toBe(1)
    expect(instance.lastFrame() ?? '').toContain(mascotFace('waiting'))

    // Normal typing must not trigger a clear or Static remount.
    instance.stdin.type('abc')
    await settle()
    expect(clearCalls).toBe(0)
    expect(renderCounts.get('m2')).toBe(1)

    const framesBefore = instance.frames.length
    instance.stdout.resize(50, 20)
    await waitForCondition(() => clearCalls === 1)
    await settle()
    expect(renderCounts.get('m2')).toBe(2)
    expect(instance.frames.slice(framesBefore).some((frame) => frame.includes('整理技术方案'))).toBe(true)
    const narrowFrame = instance.lastFrame() ?? ''
    expect(narrowFrame).toContain('整理技术方案')
    // Narrow terminals collapse the welcome art to one line and keep the
    // status face + mode/role in the compact footer.
    expect(narrowFrame).not.toContain('╭')
    expect(narrowFrame).toContain('AST · mock · ceo · ')
    expect(narrowFrame).toContain(`${mascotFace('waiting')} mock · ceo · shift+tab · ?`)
    expect(narrowFrame).not.toContain('会话 ')
    for (const line of narrowFrame.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n')) {
      expect(displayWidth(line)).toBeLessThanOrEqual(50)
    }

    // A burst of resizes coalesces into one clear + remount at the final size.
    instance.stdout.resize(100, 32)
    instance.stdout.resize(70, 24)
    instance.stdout.resize(120, 40)
    await waitForCondition(() => clearCalls === 2)
    await new Promise((resolveWait) => setTimeout(resolveWait, 180))
    await settle()
    expect(clearCalls).toBe(2)
    expect(renderCounts.get('m2')).toBe(3)
    expect(instance.lastFrame() ?? '').toContain(mascotFace('waiting'))
    expect(instance.lastFrame() ?? '').toContain('╭')

    instance.stdin.type('x')
    await settle()
    expect(clearCalls).toBe(2)
    expect(renderCounts.get('m2')).toBe(3)
  })

  it('writes the real ANSI clear through stdout when the stream is a TTY', async () => {
    const workspace = tempDir()
    const home = tempDir()
    const store = new SessionStore(join(workspace, '.ast', 'chat-sessions'))
    const session = store.save(store.create({ mode: 'mock' }))
    const instance = renderInk(
      <App
        session={session}
        resumed={false}
        mode="mock"
        workspace={workspace}
        configWorkspace={workspace}
        conductor={idleConductor()}
        broker={new ApprovalBroker({ manifest })}
        sessionStore={store}
        manifest={manifest}
        model="mock"
        version="1.2.3"
        home={home}
      />,
      { columns: 80, rows: 30 },
    )
    instances.push(instance)
    await settle()
    instance.stdout.isTTY = true
    instance.stdin.type('/clear')
    await settle()
    instance.stdin.type('\r')
    await settle()
    expect(instance.frames.some((frame) => frame.includes(CLEAR_SCREEN_ANSI))).toBe(true)
    expect(instance.lastFrame() ?? '').toContain('已清屏')
  })
})
