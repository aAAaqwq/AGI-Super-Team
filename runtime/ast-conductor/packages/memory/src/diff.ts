import { createHash } from 'node:crypto'
import { IsoDateTimeSchema, validateMemoryEntry, type MemoryEntry } from '@ast/contracts'
import { MEMORY_ERROR_CODES, MemoryError } from './errors.js'
import { redactSensitive, type SensitiveFinding } from './redact.js'
import type { MemoryStore } from './store.js'

const DIFF_CONTEXT_LINES = 3

export type DiffTargetKind = 'canonical' | 'vault'

export interface CanonicalDiffInput {
  /** Repository-relative path, e.g. `agents/ceo/MEMORY.md` or `vault/notes/lesson.md`. */
  targetPath: string
  existingContent: string
  memory: MemoryEntry
  now?: string
}

export interface CanonicalDiffProposal {
  proposal_id: string
  target_path: string
  target_kind: DiffTargetKind
  memory_id: string
  unified_diff: string
  proposed_content: string
  base_sha256: string
  proposed_sha256: string
  requires_human_approval: true
  /** Always false: this module never writes the target file. */
  applied: false
  redacted: boolean
  redactions: SensitiveFinding[]
  created_at: string
}

export type DiffDecision = 'approved' | 'rejected'

export interface DiffDecisionInput {
  proposal: Pick<CanonicalDiffProposal, 'proposal_id' | 'memory_id' | 'target_path' | 'target_kind'>
  decision: DiffDecision
  reviewer: string
  reason: string
  store?: MemoryStore
  now?: string
}

export interface DiffDecisionRecord {
  proposal_id: string
  memory_id: string
  target_path: string
  target_kind: DiffTargetKind
  decision: DiffDecision
  reviewer: string
  reason: string
  at: string
  /** Always false: approval records a decision only, never applies the patch. */
  applied: false
  written: false
}

interface DiffOp {
  type: 'equal' | 'delete' | 'insert'
  line: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function classifyTargetPath(rawPath: unknown): { path: string; kind: DiffTargetKind } {
  const path = nonEmpty(rawPath)
  if (path === undefined) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_TARGET_INVALID, 'targetPath must be a non-empty relative path')
  }
  if (/[\u0000-\u001f]/.test(path) || path.includes('\\')) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_TARGET_INVALID, 'targetPath must not contain control characters or backslashes', {
      targetPath: path,
    })
  }
  if (path.startsWith('/') || path.startsWith('~') || /^[A-Za-z]:/.test(path)) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_TARGET_INVALID, 'targetPath must be repository-relative, not absolute/personal', {
      targetPath: path,
    })
  }
  const segments = path.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_TARGET_INVALID, 'targetPath must not contain empty, dot or parent segments', {
      targetPath: path,
    })
  }
  if (!path.endsWith('.md')) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_TARGET_INVALID, 'targetPath must point at a Markdown note', {
      targetPath: path,
    })
  }
  if (/^agents\/[^/]+\/MEMORY\.md$/.test(path)) {
    return { path, kind: 'canonical' }
  }
  if (path.startsWith('agents/')) {
    throw new MemoryError(
      MEMORY_ERROR_CODES.AST_MEMORY_TARGET_INVALID,
      'canonical targets must be agents/<role>/MEMORY.md',
      { targetPath: path },
    )
  }
  return { path, kind: 'vault' }
}

function mergeFindings(groups: ReadonlyArray<ReadonlyArray<SensitiveFinding>>): SensitiveFinding[] {
  const byKind = new Map<string, SensitiveFinding>()
  for (const group of groups) {
    for (const finding of group) {
      const existing = byKind.get(finding.kind)
      if (existing !== undefined) {
        byKind.set(finding.kind, { ...existing, count: existing.count + finding.count })
      } else {
        byKind.set(finding.kind, { ...finding })
      }
    }
  }
  return [...byKind.values()]
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function formatMemoryBlock(
  memory: MemoryEntry,
  kind: DiffTargetKind,
  content: string,
  summary: string | undefined,
  sourceText: string,
  memoryIdText: string,
): string {
  const date = memory.created_at.slice(0, 10)
  const rolePart = memory.role !== undefined ? `｜角色=${memory.role}` : ''
  const risk = memory.risk ?? 'unspecified'
  if (kind === 'canonical') {
    return [
      `- ${date}｜范围=${memory.scope}${rolePart}｜${singleLine(content)}｜证据=${sourceText}｜风险=${risk}｜状态=${memory.status}｜记忆=${memoryIdText}`,
      '',
    ].join('\n')
  }
  const body = content.split('\n').join('\n  ')
  return [
    `## 记忆候选：${singleLine(summary ?? memoryIdText)}`,
    '',
    `- 内容：${body}`,
    `- 状态：${memory.status} / 范围：${memory.scope}${memory.role !== undefined ? ` / 角色：${memory.role}` : ''}`,
    `- 风险：${risk}`,
    `- 来源事件：${sourceText}`,
    `- 记忆 ID：${memoryIdText}`,
    '',
  ].join('\n')
}

function buildProposedContent(existingContent: string, block: string): string {
  if (existingContent.length === 0) return block
  const base = existingContent.endsWith('\n') ? existingContent : `${existingContent}\n`
  return `${base}\n${block}`
}

function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  return body.split('\n')
}

function computeOps(oldLines: ReadonlyArray<string>, newLines: ReadonlyArray<string>): DiffOp[] {
  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const ops: DiffOp[] = []
  for (let i = 0; i < prefix; i += 1) ops.push({ type: 'equal', line: oldLines[i]! })

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix)
  const newMid = newLines.slice(prefix, newLines.length - suffix)
  const n = oldMid.length
  const m = newMid.length

  if (n * m > 4_000_000) {
    for (const line of oldMid) ops.push({ type: 'delete', line })
    for (const line of newMid) ops.push({ type: 'insert', line })
  } else {
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i -= 1) {
      const current = dp[i]!
      const next = dp[i + 1]!
      for (let j = m - 1; j >= 0; j -= 1) {
        if (oldMid[i] === newMid[j]) current[j] = next[j + 1]! + 1
        else current[j] = Math.max(next[j]!, current[j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (oldMid[i] === newMid[j]) {
        ops.push({ type: 'equal', line: oldMid[i]! })
        i += 1
        j += 1
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        ops.push({ type: 'delete', line: oldMid[i]! })
        i += 1
      } else {
        ops.push({ type: 'insert', line: newMid[j]! })
        j += 1
      }
    }
    while (i < n) {
      ops.push({ type: 'delete', line: oldMid[i]! })
      i += 1
    }
    while (j < m) {
      ops.push({ type: 'insert', line: newMid[j]! })
      j += 1
    }
  }

  for (let k = 0; k < suffix; k += 1) ops.push({ type: 'equal', line: oldLines[oldLines.length - suffix + k]! })
  return ops
}

function buildUnifiedDiff(targetPath: string, oldLines: ReadonlyArray<string>, newLines: ReadonlyArray<string>): string {
  const ops = computeOps(oldLines, newLines)
  const changeIndices: number[] = []
  ops.forEach((op, index) => {
    if (op.type !== 'equal') changeIndices.push(index)
  })
  if (changeIndices.length === 0) return ''

  const groups: Array<[number, number]> = []
  let groupStart = changeIndices[0]!
  let groupEnd = changeIndices[0]!
  for (let k = 1; k < changeIndices.length; k += 1) {
    const index = changeIndices[k]!
    if (index - groupEnd <= DIFF_CONTEXT_LINES * 2 + 1) {
      groupEnd = index
    } else {
      groups.push([groupStart, groupEnd])
      groupStart = index
      groupEnd = index
    }
  }
  groups.push([groupStart, groupEnd])

  const oldBefore: number[] = new Array(ops.length + 1)
  const newBefore: number[] = new Array(ops.length + 1)
  oldBefore[0] = 1
  newBefore[0] = 1
  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i]!
    let oldPosition = oldBefore[i]!
    let newPosition = newBefore[i]!
    if (op.type === 'equal') {
      oldPosition += 1
      newPosition += 1
    } else if (op.type === 'delete') {
      oldPosition += 1
    } else {
      newPosition += 1
    }
    oldBefore[i + 1] = oldPosition
    newBefore[i + 1] = newPosition
  }

  const lines: string[] = [
    `diff --git a/${targetPath} b/${targetPath}`,
    `--- a/${targetPath}`,
    `+++ b/${targetPath}`,
  ]

  for (const [start, end] of groups) {
    const hunkStart = Math.max(0, start - DIFF_CONTEXT_LINES)
    const hunkEnd = Math.min(ops.length, end + DIFF_CONTEXT_LINES + 1)
    let oldCount = 0
    let newCount = 0
    for (let i = hunkStart; i < hunkEnd; i += 1) {
      const op = ops[i]!
      if (op.type !== 'insert') oldCount += 1
      if (op.type !== 'delete') newCount += 1
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldBefore[hunkStart]! - 1) : oldBefore[hunkStart]!
    const newStart = newCount === 0 ? Math.max(0, newBefore[hunkStart]! - 1) : newBefore[hunkStart]!
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (let i = hunkStart; i < hunkEnd; i += 1) {
      const op = ops[i]!
      if (op.type === 'equal') lines.push(` ${op.line}`)
      else if (op.type === 'delete') lines.push(`-${op.line}`)
      else lines.push(`+${op.line}`)
    }
  }

  return `${lines.join('\n')}\n`
}

/**
 * Generate a reviewable unified diff for a canonical `agents/<role>/MEMORY.md`
 * or vault note. Reads nothing from disk and writes nothing: callers supply
 * existingContent and receive text only. Sensitive values in the memory are
 * redacted before they enter the diff.
 */
export function proposeCanonicalDiff(input: CanonicalDiffInput): CanonicalDiffProposal {
  if (!isRecord(input)) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'diff input must be an object')
  }
  const target = classifyTargetPath(input.targetPath)
  if (typeof input.existingContent !== 'string') {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'existingContent must be a string')
  }
  const memory = validateMemoryEntry(input.memory)
  const now = input.now ?? new Date().toISOString()
  if (!IsoDateTimeSchema.safeParse(now).success) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'now must be an ISO timestamp', { now })
  }

  const contentRedaction = redactSensitive(memory.content)
  const summaryRedaction = memory.summary !== undefined ? redactSensitive(memory.summary) : undefined
  const sourceRedaction = redactSensitive(memory.source_event_ids.join(', '))
  const memoryIdRedaction = redactSensitive(memory.memory_id)
  const redactions = mergeFindings([
    contentRedaction.findings,
    ...(summaryRedaction !== undefined ? [summaryRedaction.findings] : []),
    sourceRedaction.findings,
    memoryIdRedaction.findings,
  ])
  const block = formatMemoryBlock(
    memory,
    target.kind,
    contentRedaction.text,
    summaryRedaction?.text,
    sourceRedaction.text,
    memoryIdRedaction.text,
  )
  const proposedContent = buildProposedContent(input.existingContent, block)
  const unifiedDiff = buildUnifiedDiff(target.path, splitLines(input.existingContent), splitLines(proposedContent))
  const proposalId = `diff-${sha256(`${target.path}\u0000${memory.memory_id}\u0000${proposedContent}`).slice(0, 16)}`

  return {
    proposal_id: proposalId,
    target_path: target.path,
    target_kind: target.kind,
    memory_id: memory.memory_id,
    unified_diff: unifiedDiff,
    proposed_content: proposedContent,
    base_sha256: sha256(input.existingContent),
    proposed_sha256: sha256(proposedContent),
    requires_human_approval: true,
    applied: false,
    redacted: redactions.length > 0,
    redactions,
    created_at: now,
  }
}

/**
 * Record a human approve/reject decision with a mandatory reason. Never applies
 * the patch or writes the target file; audit is persisted only when a store is
 * supplied.
 */
export function recordDiffDecision(input: DiffDecisionInput): DiffDecisionRecord {
  if (!isRecord(input)) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID, 'diff decision input must be an object')
  }
  const proposal = input.proposal
  if (!isRecord(proposal)) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID, 'proposal is required')
  }
  const proposalId = nonEmpty(proposal.proposal_id)
  const memoryId = nonEmpty(proposal.memory_id)
  const targetPath = nonEmpty(proposal.target_path)
  const targetKind = proposal.target_kind
  if (proposalId === undefined || memoryId === undefined || targetPath === undefined) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID, 'proposal must include proposal_id, memory_id and target_path')
  }
  if (targetKind !== 'canonical' && targetKind !== 'vault') {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID, 'proposal target_kind must be canonical or vault')
  }
  const classified = classifyTargetPath(targetPath)
  if (classified.kind !== targetKind) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID, 'proposal target_kind does not match target_path', {
      targetPath,
      targetKind,
      expected: classified.kind,
    })
  }
  if (input.decision !== 'approved' && input.decision !== 'rejected') {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID, 'decision must be approved or rejected')
  }
  const reviewer = nonEmpty(input.reviewer)
  if (reviewer === undefined) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID, 'reviewer is required')
  }
  const reason = nonEmpty(input.reason)
  if (reason === undefined) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID, 'reason is required for approve/reject decisions')
  }
  const now = input.now ?? new Date().toISOString()
  if (!IsoDateTimeSchema.safeParse(now).success) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID, 'now must be an ISO timestamp', { now })
  }

  const record: DiffDecisionRecord = {
    proposal_id: proposalId,
    memory_id: memoryId,
    target_path: classified.path,
    target_kind: classified.kind,
    decision: input.decision,
    reviewer,
    reason,
    at: now,
    applied: false,
    written: false,
  }

  if (input.store !== undefined) {
    input.store.recordAudit({
      memory_id: memoryId,
      action: input.decision === 'approved' ? 'diff_approved' : 'diff_rejected',
      actor: reviewer,
      reason,
      at: now,
      details: {
        proposal_id: proposalId,
        target_path: classified.path,
        target_kind: classified.kind,
        decision: input.decision,
        applied: false,
        written: false,
      },
    })
  }

  return record
}

export function approveCanonicalDiff(
  input: Omit<DiffDecisionInput, 'decision'>,
): DiffDecisionRecord {
  return recordDiffDecision({ ...input, decision: 'approved' })
}

export function rejectCanonicalDiff(
  input: Omit<DiffDecisionInput, 'decision'>,
): DiffDecisionRecord {
  return recordDiffDecision({ ...input, decision: 'rejected' })
}
