import { basename, resolve } from 'node:path'
import type { MemoryEntry } from '@ast/contracts'
import type { MemoryRecallResult } from '../api/memory.js'

/** Prompt budget for the injected memory block; keeps long-running chats cheap. */
export const MEMORY_BLOCK_MAX_CHARS = 6_000
const CANONICAL_MAX_CHARS = 3_000
const ENTRY_MAX_CHARS = 600

/**
 * Stable, non-personal project id for scope=project memories. The SQLite file
 * itself already lives under the workspace, so the basename only labels rows
 * and must never contain absolute paths (which would be rejected as sensitive).
 */
export function projectIdForWorkspace(workspace: string): string {
  const base = basename(resolve(workspace))
    .replace(/[\u0000-\u001f]/g, '')
    .trim()
  return base.length > 0 ? base.slice(0, 120) : 'workspace'
}

function clip(text: string, max: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, Math.max(1, max - 1))}…`
}

function entryLine(entry: MemoryEntry, remaining: number): string | null {
  const date = entry.created_at.slice(0, 10)
  const scope = entry.scope === 'project' ? 'project' : entry.scope === 'role' ? `role:${entry.role ?? '?'}` : entry.scope
  const line = `- [${date} · ${scope}] ${entry.content.replace(/\s+/g, ' ').trim()}`
  if (remaining <= 40) return null
  return clip(line, Math.min(ENTRY_MAX_CHARS, remaining))
}

/**
 * Format recalled memory for prepending to a fresh chat turn. Returns '' when
 * there is nothing to inject so existing prompts stay byte-for-byte identical.
 */
export function formatMemoryRecallBlock(recall: MemoryRecallResult): string {
  const lines: string[] = ['[长期记忆：来自角色规范记忆与已验证的项目记忆，供本轮参考；无需复述这段说明]']
  let used = lines[0]!.length

  const canonical = recall.canonical?.trim() ?? ''
  if (canonical.length > 0) {
    const clipped = clip(canonical, Math.min(CANONICAL_MAX_CHARS, Math.max(0, MEMORY_BLOCK_MAX_CHARS - used)))
    lines.push('', '## 角色规范记忆（只读）', clipped)
    used += clipped.length + 20
  }

  const entries = recall.entries.filter((entry) => entry.content.trim().length > 0)
  if (entries.length > 0) {
    lines.push('', '## 已验证记忆（新→旧）')
    for (const entry of entries) {
      const line = entryLine(entry, MEMORY_BLOCK_MAX_CHARS - used)
      if (line === null) break
      lines.push(line)
      used += line.length + 1
    }
  }

  const hasContent = canonical.length > 0 || entries.length > 0
  if (!hasContent) return ''
  lines.push('', '[长期记忆结束]')
  return lines.join('\n')
}
