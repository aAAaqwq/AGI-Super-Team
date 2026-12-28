import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type MemoryEntry, type Receipt, type RuntimeManifest } from '@ast/contracts'
import type { Conductor } from '../../conductor/src/index.js'
import { CLI_ERROR_CODES } from '../src/codes.js'
import { executeSlashCommand, SLASH_COMMANDS } from '../src/commands/chat-commands.js'
import { formatSessionMarkdown } from '../src/render/chat.js'
import { DSH_EXPECTED_VERSION } from '../src/paths.js'
import { SessionStore, type ChatSession } from '../src/sessions/store.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(
    readFileSync(join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8'),
  ) as unknown,
)

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ast-chat-m4-'))
  tempDirs.push(dir)
  return dir
}

function fakeConductor(): Pick<Conductor, 'getReceipt' | 'memoryReview'> {
  return {
    memoryReview: async () => ({ implemented: false, candidates: [] as MemoryEntry[] }),
    getReceipt: async (): Promise<Receipt | null> => null,
  }
}

function makeSession(overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    schemaVersion: 1,
    id: 'chat-m4-test',
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:05.000Z',
    mode: 'mock',
    messages: [
      { id: 'm1', role: 'user', text: '整理技术方案', at: '2026-12-24T00:00:00.000Z' },
      { id: 'm2', role: 'assistant', text: '## 结论\n\n已完成。', at: '2026-12-24T00:00:04.000Z', runId: 'run-1' },
    ],
    runs: [],
    approvals: [],
    events: [],
    ...overrides,
  }
}

function writeConfig(home: string): void {
  const astDir = join(home, '.ast')
  mkdirSync(astDir, { recursive: true })
  writeFileSync(
    join(astDir, 'config.json'),
    JSON.stringify(
      {
        models: {
          baseURL: 'https://relay.example/v1',
          apiKeyEnv: 'TEST_API_KEY',
          defaultModel: 'deepseek-v4-flash',
          roleModels: { cto: 'deepseek-v4-pro' },
        },
      },
      null,
      2,
    ),
    'utf8',
  )
}

const env = { TEST_API_KEY: 'super-secret-value' }

function context(overrides: Partial<Parameters<typeof executeSlashCommand>[1]> = {}) {
  return {
    session: makeSession(),
    conductor: fakeConductor(),
    manifest,
    ...overrides,
  }
}

describe('M4 slash commands', () => {
  it('lists new commands in /help and keeps the original ones', async () => {
    const result = await executeSlashCommand('/help', context())
    expect(result?.kind).toBe('info')
    for (const command of ['/route', '/team', '/skills', '/memory', '/receipt', '/help', '/quit']) {
      expect(result?.text).toContain(command)
    }
    for (const command of ['/clear', '/new', '/resume', '/history', '/export', '/model', '/config', '/doctor']) {
      expect(result?.text).toContain(command)
      expect(SLASH_COMMANDS as readonly string[]).toContain(command)
    }
    expect(result?.text).not.toContain('/cost')
    expect(SLASH_COMMANDS as readonly string[]).not.toContain('/cost')
  })

  it('/clear returns the clear effect and keeps session persistence intact', async () => {
    const result = await executeSlashCommand('/clear', context())
    expect(result?.effect).toEqual({ kind: 'clear' })
    expect(result?.text).toContain('已清屏')
    expect(result?.text).toContain('/new')
  })

  it('/new creates and saves a session, clears the screen and switches to it', async () => {
    const base = tempDir()
    const store = new SessionStore(join(base, 'sessions'))
    const current = makeSession({ id: 'chat-previous' })
    const result = await executeSlashCommand('/new', context({ session: current, sessionStore: store, mode: 'live' }))
    expect(result?.effect?.kind).toBe('switch-session')
    const effect = result?.effect
    if (effect?.kind !== 'switch-session') throw new Error('expected switch-session effect')
    expect(effect.resumed).toBe(false)
    expect(effect.clear).toBe(true)
    expect(effect.session.id).toMatch(/^chat-/)
    expect(effect.session.mode).toBe('live')
    expect(result?.text).toContain(`已新建会话 ${effect.session.id}`)
    expect(result?.text).toContain('旧会话已释放')
    expect(result?.text).toContain('/resume')
    expect(store.exists(effect.session.id)).toBe(true)
    expect(store.load(effect.session.id).session.id).toBe(effect.session.id)
  })

  it('/resume lists sessions, loads by id and reports missing ids', async () => {
    const base = tempDir()
    const store = new SessionStore(join(base, 'sessions'))
    store.save(makeSession({ id: 'chat-a', updatedAt: '2026-12-24T00:01:00.000Z' }))
    store.save(makeSession({ id: 'chat-b', updatedAt: '2026-12-24T00:02:00.000Z' }))
    const ctx = context({ sessionStore: store })

    const listed = await executeSlashCommand('/resume', ctx)
    expect(listed?.kind).toBe('info')
    expect(listed?.text).toContain('chat-a')
    expect(listed?.text).toContain('chat-b')
    expect(listed?.text).toContain('/resume <会话 id>')

    const loaded = await executeSlashCommand('/resume chat-b', ctx)
    expect(loaded?.effect?.kind).toBe('switch-session')
    const effect = loaded?.effect
    if (effect?.kind !== 'switch-session') throw new Error('expected switch-session effect')
    expect(effect.session.id).toBe('chat-b')
    expect(effect.resumed).toBe(true)
    expect(effect.clear).toBe(true)
    expect(loaded?.text).toBe('已恢复会话 chat-b')

    const missing = await executeSlashCommand('/resume chat-nope', ctx)
    expect(missing?.kind).toBe('error')
    expect(missing?.text).toContain(CLI_ERROR_CODES.AST_SESSION_NOT_FOUND)
    expect(missing?.text).toContain('/new')
    expect(missing?.text).not.toMatch(/\n\s+at /)

    const unsupported = await executeSlashCommand('/resume chat-a', context())
    expect(unsupported?.kind).toBe('error')
    expect(unsupported?.text).toContain(CLI_ERROR_CODES.AST_NOT_IMPLEMENTED)
  })

  it('/history shows the latest messages and validates its count argument', async () => {
    const messages = Array.from({ length: 12 }, (_, index) => ({
      id: `m${index + 1}`,
      role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `消息 ${index + 1}`,
      at: `2026-12-24T00:${String(index).padStart(2, '0')}:00.000Z`,
    }))
    const session = makeSession({ messages })
    const all = await executeSlashCommand('/history', context({ session }))
    expect(all?.kind).toBe('info')
    expect(all?.text).toContain('10/12')
    expect(all?.text).toContain('消息 12')
    expect(all?.text).not.toContain('消息 2\n')

    const two = await executeSlashCommand('/history 2', context({ session }))
    expect(two?.text).toContain('2/12')
    expect(two?.text).toContain('消息 11')
    expect(two?.text).toContain('消息 12')

    const invalid = await executeSlashCommand('/history zero', context({ session }))
    expect(invalid?.kind).toBe('error')
    expect(invalid?.text).toContain('AST_SCHEMA_INVALID')

    const empty = await executeSlashCommand('/history', context({ session: makeSession({ messages: [] }) }))
    expect(empty?.text).toContain('当前会话没有消息')
  })

  it('/export writes the session Markdown to default and custom paths', async () => {
    const workspace = tempDir()
    const home = tempDir()
    const session = makeSession({ id: 'chat-export' })
    const ctx = context({ session, workspace, home })
    const result = await executeSlashCommand('/export', ctx)
    expect(result?.kind).toBe('info')
    const defaultPath = join(workspace, '.ast', 'exports', 'chat-export.md')
    expect(existsSync(defaultPath)).toBe(true)
    const content = readFileSync(defaultPath, 'utf8')
    expect(content).toContain('# 会话 chat-export')
    expect(content).toContain('整理技术方案')
    expect(content).toContain('## 助手')
    expect(result?.text).toContain('chat-export.md')
    expect(result?.text).toContain('2 条消息')
    expect(formatSessionMarkdown(session, '2026-12-24T01:00:00.000Z')).toContain('导出时间：2026-12-24T01:00:00.000Z')

    const custom = await executeSlashCommand('/export out/custom.md', ctx)
    expect(custom?.kind).toBe('info')
    expect(existsSync(join(workspace, 'out', 'custom.md'))).toBe(true)
  })

  it('/export refuses to overwrite an existing file and keeps its contents intact', async () => {
    const workspace = tempDir()
    const home = tempDir()
    const session = makeSession({ id: 'chat-export-guard' })
    const ctx = context({ session, workspace, home })

    const existing = join(workspace, 'existing.md')
    writeFileSync(existing, 'KEEP-ME', 'utf8')
    const refused = await executeSlashCommand('/export existing.md', ctx)
    expect(refused?.kind).toBe('error')
    expect(refused?.text).toContain('目标文件已存在')
    expect(refused?.text).toContain('existing.md')
    expect(refused?.text).toContain(CLI_ERROR_CODES.AST_EXPORT_FAILED)
    expect(refused?.text).toContain('换一个导出路径')
    expect(refused?.text).toContain('删除该文件后重试')
    expect(refused?.text).not.toContain('覆盖')
    expect(readFileSync(existing, 'utf8')).toBe('KEEP-ME')

    const firstDefault = await executeSlashCommand('/export', ctx)
    expect(firstDefault?.kind).toBe('info')
    const defaultPath = join(workspace, '.ast', 'exports', 'chat-export-guard.md')
    const firstContent = readFileSync(defaultPath, 'utf8')
    const secondDefault = await executeSlashCommand('/export', ctx)
    expect(secondDefault?.kind).toBe('error')
    expect(secondDefault?.text).toContain('目标文件已存在')
    expect(readFileSync(defaultPath, 'utf8')).toBe(firstContent)
  })

  it('/export explains directory, non-directory parent and permission failures accurately', async () => {
    const workspace = tempDir()
    const home = tempDir()
    const ctx = context({ session: makeSession({ id: 'chat-export-errors' }), workspace, home })

    mkdirSync(join(workspace, 'blocked'), { recursive: true })
    const directoryTarget = await executeSlashCommand('/export blocked', ctx)
    expect(directoryTarget?.kind).toBe('error')
    expect(directoryTarget?.text).toContain(CLI_ERROR_CODES.AST_EXPORT_FAILED)
    expect(directoryTarget?.text).toContain('目标是一个目录')
    expect(directoryTarget?.text).toContain('换一个导出路径')
    expect(directoryTarget?.text).not.toMatch(/EISDIR|EEXIST|EACCES|ENOENT/)
    expect(directoryTarget?.text).not.toContain('删除该文件')

    writeFileSync(join(workspace, 'taken-file'), 'x', 'utf8')
    const fileParent = await executeSlashCommand('/export taken-file/out.md', ctx)
    expect(fileParent?.kind).toBe('error')
    expect(fileParent?.text).toContain('上级路径不是目录')
    expect(fileParent?.text).toContain(CLI_ERROR_CODES.AST_EXPORT_FAILED)
    expect(fileParent?.text).not.toContain('EEXIST')
    expect(fileParent?.text).not.toContain('删除该文件')
  })

  it('/model shows effective models and writes defaultModel for the next start', async () => {
    const workspace = tempDir()
    const home = tempDir()
    writeConfig(home)

    const shown = await executeSlashCommand('/model', context({ workspace, home, env, model: 'deepseek-v4-flash' }))
    expect(shown?.kind).toBe('info')
    expect(shown?.text).toContain('当前模型：deepseek-v4-flash')
    expect(shown?.text).toContain('roleModels：cto=deepseek-v4-pro')
    expect(shown?.text).toContain('apiKeyEnv：TEST_API_KEY（present (redacted)）')
    expect(shown?.text).not.toContain('super-secret-value')

    const updated = await executeSlashCommand('/model deepseek-v5', context({ workspace, home, env }))
    expect(updated?.kind).toBe('info')
    expect(updated?.text).toContain('defaultModel = deepseek-v5')
    expect(updated?.text).toContain('下次启动生效')
    const saved = JSON.parse(readFileSync(join(home, '.ast', 'config.json'), 'utf8')) as {
      models: { defaultModel: string }
    }
    expect(saved.models.defaultModel).toBe('deepseek-v5')

    const missing = await executeSlashCommand('/model', context({ workspace, home: tempDir(), env: {} }))
    expect(missing?.kind).toBe('error')
    expect(missing?.text).toContain('ast config')
  })

  it('/config shows effective config with sources and an edit hint', async () => {
    const workspace = tempDir()
    const home = tempDir()
    const missing = await executeSlashCommand('/config', context({ workspace, home, env: {} }))
    expect(missing?.kind).toBe('info')
    expect(missing?.text).toContain('未找到模型配置')
    expect(missing?.text).toContain('ast config')

    writeConfig(home)
    const shown = await executeSlashCommand('/config', context({ workspace, home, env }))
    expect(shown?.kind).toBe('info')
    expect(shown?.text).toContain('baseURL: https://relay.example/v1')
    expect(shown?.text).toContain('defaultModel: deepseek-v4-flash')
    expect(shown?.text).toContain('apiKeyEnv: TEST_API_KEY (source: home；present (redacted))')
    expect(shown?.text).toContain('修改：ast config set <key> <value>')
    expect(shown?.text).not.toContain('super-secret-value')
  })

  it('/doctor runs read-only checks with injected environment probes', async () => {
    const workspace = tempDir()
    const home = tempDir()
    writeConfig(home)
    const result = await executeSlashCommand(
      '/doctor',
      context({
        workspace,
        home,
        env,
        doctorDeps: {
          probeDsh: () => ({ found: true, version: DSH_EXPECTED_VERSION }),
          checkManifest: () => ({
            fresh: true,
            expectedText: '',
            expectedHash: manifest.contract_hash,
            existingHash: manifest.contract_hash,
          }),
        },
      }),
    )
    expect(result?.kind).toBe('info')
    expect(result?.text).toContain('AST doctor')
    expect(result?.text).toContain('结果：0 个错误')
    expect(result?.text).toContain('模型配置')
    expect(result?.text).not.toContain('T3.1')
    expect(result?.text).not.toContain('只读检查')
  })

  it('/cost stays callable with an honest not-implemented message though it is hidden from help/menu', async () => {
    const result = await executeSlashCommand('/cost', context())
    expect(result?.kind).toBe('info')
    expect(result?.text).toContain('不记录 token 用量与费用')
    expect(result?.text).toContain(CLI_ERROR_CODES.AST_NOT_IMPLEMENTED)
    const help = await executeSlashCommand('/help', context())
    expect(help?.text).not.toContain('/cost')
  })
})
