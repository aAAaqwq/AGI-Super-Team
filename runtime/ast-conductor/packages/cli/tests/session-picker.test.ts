import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionStore, type ChatSession } from '../src/sessions/store.js'
import { userTurnMessages } from '../src/sessions/turns.js'
import { displayWidth } from '../src/render/width.js'
import {
  buildSessionPickerLines,
  SESSION_PICKER_ROWS,
  type SessionPickerState,
} from '../src/ui/SessionPicker.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function storeWithSessions(count: number): SessionStore {
  const store = new SessionStore(mkdtempSync(join(tmpdir(), 'ast-session-picker-')))
  tempDirs.push(store.root)
  for (let index = 0; index < count; index += 1) {
    const created = store.create({ mode: 'mock' })
    store.save({
      ...created,
      id: `chat-${index}-${'x'.repeat(90)}`,
      updatedAt: new Date(Date.UTC(2026, 11, 29, 0, 0, index)).toISOString(),
      messages: [
        {
          id: `m-${index}`,
          role: 'user',
          text: `第 ${index} 轮原始问题：${'保留约束与证据路径，'.repeat(20)}`,
          at: new Date(Date.UTC(2026, 11, 29, 0, 0, index)).toISOString(),
        },
      ],
    })
  }
  return store
}

function sessionWithTurns(count: number): ChatSession {
  const root = mkdtempSync(join(tmpdir(), 'ast-rewind-picker-'))
  tempDirs.push(root)
  const created = new SessionStore(root).create({ mode: 'mock' })
  return {
    ...created,
    messages: Array.from({ length: count }, (_, index) => ({
      id: `u-${index}`,
      role: 'user' as const,
      text: `第 ${index + 1} 轮问题：${'不得删除原始记录，'.repeat(20)}`,
      at: new Date(Date.UTC(2026, 11, 29, 0, 0, index)).toISOString(),
    })),
  }
}

describe('session picker layout', () => {
  it('windows long session lists and truncates every rendered line by display width', () => {
    const store = storeWithSessions(12)
    const state: SessionPickerState = { kind: 'resume', sessions: store.list(), index: 10 }
    const lines = buildSessionPickerLines(state, store, 50)
    expect(lines.length).toBeLessThanOrEqual(SESSION_PICKER_ROWS)
    expect(lines.some((line) => line.text.includes('(11/12)'))).toBe(true)
    expect(lines.some((line) => line.kind === 'selected' && line.text.startsWith('❯'))).toBe(true)
    expect(lines.every((line) => displayWidth(line.text) <= 50)).toBe(true)
  })

  it('windows rewind turns and keeps narrow-terminal previews within the row budget', () => {
    const session = sessionWithTurns(10)
    const turns = userTurnMessages(session)
    const emptyRoot = mkdtempSync(join(tmpdir(), 'ast-picker-empty-'))
    tempDirs.push(emptyRoot)
    const state: SessionPickerState = { kind: 'rewind', session, turns, index: 8 }
    const lines = buildSessionPickerLines(state, new SessionStore(emptyRoot), 40)
    expect(lines.length).toBeLessThanOrEqual(SESSION_PICKER_ROWS)
    expect(lines.some((line) => line.text.includes('(9/10)'))).toBe(true)
    expect(lines.every((line) => displayWidth(line.text) <= 40)).toBe(true)
  })
})
