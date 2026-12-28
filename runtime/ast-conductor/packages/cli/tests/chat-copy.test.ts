import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type MemoryEntry, type Receipt, type RuntimeManifest } from '@ast/contracts'
import type { Conductor } from '../../conductor/src/index.js'
import {
  COMMAND_GROUPS,
  COMMAND_METADATA,
  SLASH_COMMANDS,
  commandUsage,
  commandsInGroup,
  executeSlashCommand,
  findCommandMetadata,
  formatHelp,
} from '../src/commands/chat-commands.js'
import {
  assistantRepliesNewestFirst,
  copyAssistantReply,
} from '../src/commands/chat-copy.js'
import { CLIPBOARD_UNAVAILABLE_MESSAGE } from '../src/ui/clipboard.js'
import { ACTIONS, formatShortcutLines, shortcutsText } from '../src/ui/keymap.js'
import { displayWidth } from '../src/render/width.js'
import type { ChatSession } from '../src/sessions/store.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(
    readFileSync(join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8'),
  ) as unknown,
)

function fakeConductor(): Pick<Conductor, 'getReceipt' | 'memoryReview'> {
  return {
    memoryReview: async () => ({ implemented: false, candidates: [] as MemoryEntry[] }),
    getReceipt: async (): Promise<Receipt | null> => null,
  }
}

function makeSession(messages: ChatSession['messages']): ChatSession {
  return {
    schemaVersion: 1,
    id: 'chat-copy-test',
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:05.000Z',
    mode: 'mock',
    messages,
    runs: [],
    approvals: [],
    events: [],
  }
}

const session = makeSession([
  { id: 'u1', role: 'user', text: '第一问', at: '2026-12-24T00:00:00.000Z' },
  { id: 'a1', role: 'assistant', text: '## 第一条\n\n原始 Markdown', at: '2026-12-24T00:00:01.000Z' },
  { id: 'u2', role: 'user', text: '第二问', at: '2026-12-24T00:00:02.000Z' },
  { id: 'a-empty', role: 'assistant', text: '   ', at: '2026-12-24T00:00:03.000Z' },
  { id: 'a2', role: 'assistant', text: '第二条回答', at: '2026-12-24T00:00:04.000Z' },
  { id: 's1', role: 'system', text: '系统消息', at: '2026-12-24T00:00:05.000Z' },
])

function context(overrides: Partial<Parameters<typeof executeSlashCommand>[1]> = {}) {
  return {
    session,
    conductor: fakeConductor(),
    manifest,
    ...overrides,
  }
}

describe('COMMAND_METADATA single source', () => {
  it('exports name/args/description/group for every slash command and drives SLASH_COMMANDS', () => {
    expect(SLASH_COMMANDS).toEqual(COMMAND_METADATA.map((entry) => entry.name))
    for (const entry of COMMAND_METADATA) {
      expect(entry.name.startsWith('/')).toBe(true)
      expect(entry.description.length).toBeGreaterThan(0)
      expect(COMMAND_GROUPS).toContain(entry.group)
    }
    expect(new Set(SLASH_COMMANDS).size).toBe(SLASH_COMMANDS.length)
    expect(commandUsage(findCommandMetadata('copy')!)).toBe('/copy [N]')
    expect(findCommandMetadata('/shortcuts')?.group).toBe('帮助')
    const grouped = commandsInGroup()
    expect(grouped.map((entry) => entry.group)).toEqual([...COMMAND_GROUPS])
    expect(grouped.flatMap((entry) => entry.commands.map((command) => command.name)).sort()).toEqual(
      [...SLASH_COMMANDS].sort(),
    )
  })

  it('derives /help rows from metadata and includes the new commands at both widths', async () => {
    const wide = await executeSlashCommand('/help', context({ columns: 100 }))
    expect(wide?.kind).toBe('info')
    for (const entry of COMMAND_METADATA) {
      expect(wide?.text).toContain(entry.name)
    }
    expect(wide?.text).toContain('复制倒数第 N 条回答')
    expect(wide?.text).toContain('查看快捷键')
    expect(wide?.text).toContain('Ctrl-C 取消当前回合')
    expect(wide?.text).not.toContain('直接输入任务')
    expect(wide?.text).not.toContain('/shortcuts 查看快捷键')
    expect(SLASH_COMMANDS as readonly string[]).toContain('/cost')
    expect(SLASH_COMMANDS as readonly string[]).toContain('/context')
    expect(SLASH_COMMANDS as readonly string[]).toContain('/rewind')
    expect(SLASH_COMMANDS as readonly string[]).toContain('/effort')
    expect(wide?.text).toBe(formatHelp(100))

    const narrow = formatHelp(46)
    const narrowLines = narrow.split('\n')
    expect(narrowLines.length).toBeLessThanOrEqual(15)
    for (const line of narrowLines) expect(displayWidth(line)).toBeLessThanOrEqual(46)
    for (const command of SLASH_COMMANDS) expect(narrow).toContain(command)
    expect(narrowLines.some((line) => line.includes('/clear') && line.includes('/new'))).toBe(true)
    expect(narrowLines.some((line) => line.includes('/receipt') && line.includes('/copy'))).toBe(true)
    expect(narrowLines.some((line) => line.includes('/shortcuts'))).toBe(true)
  })
})

describe('assistant reply copy helper', () => {
  it('selects non-empty assistant answers newest-first and copies the raw text', () => {
    expect(assistantRepliesNewestFirst(session)).toEqual(['第二条回答', '## 第一条\n\n原始 Markdown'])

    const copied: string[] = []
    const clipboard = (text: string) => {
      copied.push(text)
      return { ok: true as const }
    }
    const first = copyAssistantReply(session, 1, clipboard)
    expect(first).toEqual({ ok: true, index: 1, chars: 5, message: '已复制到剪贴板（第 1 条，5 字）' })

    const second = copyAssistantReply(session, 2, clipboard)
    expect(second.ok).toBe(true)
    if (second.ok) {
      expect(second.chars).toBe('## 第一条\n\n原始 Markdown'.length)
      expect(second.message).toBe(`已复制到剪贴板（第 2 条，${'## 第一条\n\n原始 Markdown'.length} 字）`)
    }
    expect(copied).toEqual(['第二条回答', '## 第一条\n\n原始 Markdown'])

    const outOfRange = copyAssistantReply(session, 3, clipboard)
    expect(outOfRange.ok).toBe(false)
    if (!outOfRange.ok) expect(outOfRange.message).toContain('当前共 2 条')
    expect(copied).toHaveLength(2)
  })

  it('reports empty history and clipboard failures with actionable messages', () => {
    const empty = copyAssistantReply(makeSession([]), 1, () => ({ ok: true }))
    expect(empty.ok).toBe(false)
    if (!empty.ok) expect(empty.message).toContain('还没有可复制的回答')

    const failed = copyAssistantReply(session, 1, () => ({
      ok: false,
      code: 'AST_CLIPBOARD_UNAVAILABLE',
      message: CLIPBOARD_UNAVAILABLE_MESSAGE,
    }))
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.code).toBe('AST_CLIPBOARD_UNAVAILABLE')
      expect(failed.message).toBe(CLIPBOARD_UNAVAILABLE_MESSAGE)
    }
  })
})

describe('/copy and /shortcuts commands', () => {
  it('/copy [N] copies the Nth-latest assistant answer and reports the confirmation', async () => {
    const copied: string[] = []
    const clipboard = (text: string) => {
      copied.push(text)
      return { ok: true as const }
    }
    const latest = await executeSlashCommand('/copy', context({ clipboard }))
    expect(latest?.kind).toBe('info')
    expect(latest?.text).toBe('已复制到剪贴板（第 1 条，5 字）')
    const second = await executeSlashCommand('/copy 2', context({ clipboard }))
    expect(second?.kind).toBe('info')
    expect(second?.text).toMatch(/^已复制到剪贴板（第 2 条，\d+ 字）$/)
    expect(copied).toEqual(['第二条回答', '## 第一条\n\n原始 Markdown'])
  })

  it('/copy rejects invalid N with usage and reports missing replies or clipboard failure', async () => {
    const clipboard = () => ({ ok: true as const })
    for (const args of ['0', '-1', 'abc', '1.5', '1 2']) {
      const result = await executeSlashCommand(`/copy ${args}`, context({ clipboard }))
      expect(result?.kind).toBe('error')
      expect(result?.text).toContain('用法：/copy [N]')
    }
    const outOfRange = await executeSlashCommand('/copy 9', context({ clipboard }))
    expect(outOfRange?.kind).toBe('error')
    expect(outOfRange?.text).toContain('没有第 9 条回答')

    const none = await executeSlashCommand('/copy', context({ session: makeSession([]), clipboard }))
    expect(none?.kind).toBe('error')
    expect(none?.text).toContain('还没有可复制的回答')

    const unavailable = await executeSlashCommand(
      '/copy',
      context({
        clipboard: () => ({
          ok: false,
          code: 'AST_CLIPBOARD_UNAVAILABLE',
          message: CLIPBOARD_UNAVAILABLE_MESSAGE,
        }),
      }),
    )
    expect(unavailable?.kind).toBe('error')
    expect(unavailable?.text).toContain('AST_CLIPBOARD_UNAVAILABLE')
    expect(unavailable?.text).toContain('安装 xclip 或 wl-clipboard')
  })

  it('/shortcuts prints the same keymap table as the ? overlay', async () => {
    const result = await executeSlashCommand('/shortcuts', context({ columns: 100 }))
    expect(result?.kind).toBe('info')
    expect(result?.text).toBe(shortcutsText(100))
    expect(result?.text).toContain('快捷键')
    for (const action of ACTIONS) {
      expect(result?.text).toContain(action.keys[0]!)
      expect(result?.text).toContain(action.description)
    }
    const narrow = await executeSlashCommand('/shortcuts', context({ columns: 46 }))
    expect(narrow?.text).toBe(formatShortcutLines(46).join('\n'))
    for (const line of narrow?.text.split('\n') ?? []) {
      expect(displayWidth(line)).toBeLessThanOrEqual(46)
    }
  })
})
