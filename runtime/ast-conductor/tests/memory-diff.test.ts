import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { validateMemoryEntry, type MemoryEntry } from '@ast/contracts'
import {
  MEMORY_ERROR_CODES,
  SqliteMemoryStore,
  approveCanonicalDiff,
  proposeCanonicalDiff,
  recordDiffDecision,
  rejectCanonicalDiff,
  type CanonicalDiffProposal,
} from '../packages/memory/src/index.js'

const T0 = '2026-12-23T10:00:00.000Z'
const T1 = '2026-12-23T11:00:00.000Z'
const T2 = '2026-12-23T12:00:00.000Z'
const T3 = '2026-12-23T13:00:00.000Z'
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function memory(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return validateMemoryEntry({
    schemaVersion: 1,
    memory_id: 'mem-global-1',
    layer: 'L3',
    status: 'candidate',
    scope: 'global',
    role: 'ceo',
    content: 'Global release budget lesson for cross-team reviews.',
    summary: 'Cross-team release budget lesson',
    source_event_ids: ['run:r9:event:3', 'run:r9:event:4'],
    tags: ['governance', 'global'],
    risk: 'high',
    created_at: T0,
    ...overrides,
  })
}

function fixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ast-memory-diff-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeFixture(dir: string, relativePath: string, content: string): string {
  const filePath = join(dir, relativePath)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
  return filePath
}

function tempStore(): { store: SqliteMemoryStore; dir: string } {
  const dir = fixtureDir()
  const store = new SqliteMemoryStore(join(dir, 'ast.sqlite'), { clock: () => new Date(T1) })
  cleanups.push(() => store.close())
  return { store, dir }
}

function expectErrorCode(action: () => unknown, code: string): void {
  try {
    action()
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code)
    return
  }
  throw new Error(`Expected error code ${code}, but no error was thrown`)
}

describe('proposeCanonicalDiff (T6.3)', () => {
  it('generates a reviewable unified diff for canonical MEMORY.md without touching the file', () => {
    const dir = fixtureDir()
    const targetPath = 'agents/ceo/MEMORY.md'
    const existingContent = '# MEMORY.md — CEO 长期记忆\n\n## 稳定方法\n\n- 已有原则。\n'
    const filePath = writeFixture(dir, targetPath, existingContent)
    const beforeBytes = readFileSync(filePath)
    const beforeEntries = readdirSync(join(dir, 'agents', 'ceo')).sort()

    const entry = memory()
    const proposal = proposeCanonicalDiff({
      targetPath,
      existingContent,
      memory: entry,
      now: T1,
    })

    expect(proposal.target_kind).toBe('canonical')
    expect(proposal.target_path).toBe(targetPath)
    expect(proposal.memory_id).toBe(entry.memory_id)
    expect(proposal.requires_human_approval).toBe(true)
    expect(proposal.applied).toBe(false)
    expect(proposal.created_at).toBe(T1)
    expect(proposal.base_sha256).toBe(sha256(existingContent))
    expect(proposal.proposed_sha256).toBe(sha256(proposal.proposed_content))
    expect(proposal.redacted).toBe(false)
    expect(proposal.unified_diff.startsWith(`diff --git a/${targetPath} b/${targetPath}\n`)).toBe(true)
    expect(proposal.unified_diff).toContain(`--- a/${targetPath}`)
    expect(proposal.unified_diff).toContain(`+++ b/${targetPath}`)
    expect(proposal.unified_diff).toMatch(/@@ -\d+,\d+ \+\d+,\d+ @@/)
    expect(proposal.unified_diff).toContain('+')
    expect(proposal.unified_diff).toContain(entry.content)
    expect(proposal.unified_diff).toContain('run:r9:event:3')
    expect(proposal.unified_diff).toContain('run:r9:event:4')
    expect(proposal.proposed_content.startsWith(existingContent)).toBe(true)
    expect(proposal.proposed_content).toContain(entry.content)

    // Appending diff: '+' lines (minus the +++ header) reconstruct the appended block.
    const addedLines = proposal.unified_diff
      .split('\n')
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .map((line) => line.slice(1))
    expect(addedLines.length).toBeGreaterThan(0)
    expect(existingContent + `${addedLines.join('\n')}\n`).toBe(proposal.proposed_content)

    // Deterministic proposal id + no filesystem write.
    const again = proposeCanonicalDiff({ targetPath, existingContent, memory: entry, now: T1 })
    expect(again.proposal_id).toBe(proposal.proposal_id)
    expect(readFileSync(filePath).equals(beforeBytes)).toBe(true)
    expect(readdirSync(join(dir, 'agents', 'ceo')).sort()).toEqual(beforeEntries)
  })

  it('generates a vault note diff and leaves the vault file bytes unchanged', () => {
    const dir = fixtureDir()
    const targetPath = 'vault/notes/lessons.md'
    const existingContent = '# Lessons\n\n- Existing local note.\n'
    const filePath = writeFixture(dir, targetPath, existingContent)
    const beforeBytes = readFileSync(filePath)
    const beforeEntries = readdirSync(join(dir, 'vault', 'notes')).sort()

    const entry = memory({
      memory_id: 'mem-vault-1',
      scope: 'project',
      role: 'cto',
      content: 'Run migration checks before deploy.',
      summary: 'Migration checks before deploy',
      source_event_ids: ['run:r2:event:7'],
      risk: 'medium',
    })
    const proposal = proposeCanonicalDiff({ targetPath, existingContent, memory: entry, now: T1 })

    expect(proposal.target_kind).toBe('vault')
    expect(proposal.unified_diff).toContain(`--- a/${targetPath}`)
    expect(proposal.proposed_content).toContain('## 记忆候选：Migration checks before deploy')
    expect(proposal.proposed_content).toContain('Run migration checks before deploy.')
    expect(proposal.proposed_content).toContain('run:r2:event:7')
    expect(proposal.proposed_content).toContain('mem-vault-1')
    expect(readFileSync(filePath).equals(beforeBytes)).toBe(true)
    expect(readdirSync(join(dir, 'vault', 'notes')).sort()).toEqual(beforeEntries)
  })

  it('allows unicode vault note paths and redacts secrets before building the diff', () => {
    const dir = fixtureDir()
    const targetPath = '04-知识库/工程/经验.md'
    const existingContent = '# 经验\n'
    const filePath = writeFixture(dir, targetPath, existingContent)
    const beforeBytes = readFileSync(filePath)

    const entry = memory({
      memory_id: 'mem-redacted',
      content: 'Always rotate api_key=sk-proj-1234567890abcdefgh before deploying.',
      summary: 'Rotate key token=sk-proj-1234567890abcdefgh',
      source_event_ids: ['run:r3:event:1'],
      risk: 'high',
    })
    const proposal = proposeCanonicalDiff({ targetPath, existingContent, memory: entry, now: T1 })
    expect(proposal.target_kind).toBe('vault')
    expect(proposal.redacted).toBe(true)
    expect(proposal.redactions.map((item) => item.kind)).toContain('secret')
    expect(proposal.proposed_content).not.toContain('sk-proj-')
    expect(proposal.unified_diff).not.toContain('sk-proj-')
    expect(proposal.proposed_content).toContain('[REDACTED:SECRET]')
    expect(readFileSync(filePath).equals(beforeBytes)).toBe(true)
  })

  it('rejects absolute, traversal and non-MEMORY canonical target paths', () => {
    const existingContent = '# note\n'
    const entry = memory()
    const badPaths = [
      '',
      '/Users/example/MEMORY.md',
      '../escape.md',
      'agents/../escape.md',
      'agents/ceo/SOUL.md',
      'agents/ceo/notes.md',
      'notes/file.txt',
      'C:\\Users\\daniel\\MEMORY.md',
      'vault//empty.md',
    ]
    for (const targetPath of badPaths) {
      expectErrorCode(
        () => proposeCanonicalDiff({ targetPath, existingContent, memory: entry, now: T1 }),
        MEMORY_ERROR_CODES.AST_MEMORY_TARGET_INVALID,
      )
    }
  })

  it('never modifies the real AGI canonical MEMORY.md when proposing a high-risk global write', () => {
    const canonicalPath = resolve(packageRoot, '..', '..', 'agents', 'ceo', 'MEMORY.md')
    if (!existsSync(canonicalPath)) return
    const existingContent = readFileSync(canonicalPath, 'utf8')
    const beforeBytes = readFileSync(canonicalPath)
    const beforeStat = readdirSync(dirname(canonicalPath)).sort()

    const proposal = proposeCanonicalDiff({
      targetPath: 'agents/ceo/MEMORY.md',
      existingContent,
      memory: memory({ memory_id: 'mem-real-canonical', risk: 'high' }),
      now: T1,
    })
    expect(proposal.target_kind).toBe('canonical')
    expect(proposal.applied).toBe(false)
    expect(proposal.unified_diff).toContain('mem-real-canonical')
    expect(readFileSync(canonicalPath).equals(beforeBytes)).toBe(true)
    expect(readdirSync(dirname(canonicalPath)).sort()).toEqual(beforeStat)
  })
})

describe('canonical/vault review decisions', () => {
  function setup(): {
    store: SqliteMemoryStore
    dir: string
    canonicalPath: string
    canonicalBytes: Buffer
    vaultPath: string
    vaultBytes: Buffer
    canonicalProposal: CanonicalDiffProposal
    vaultProposal: CanonicalDiffProposal
  } {
    const { store, dir } = tempStore()
    const canonicalPath = join(dir, 'agents', 'ceo', 'MEMORY.md')
    const vaultPath = join(dir, 'vault', 'notes', 'memory.md')
    const canonicalContent = '# MEMORY.md\n\n- Existing canonical bullet.\n'
    const vaultContent = '# Notes\n\n- Existing vault bullet.\n'
    for (const [path, content] of [
      [canonicalPath, canonicalContent],
      [vaultPath, vaultContent],
    ] as const) {
      const parent = dirname(path)
      mkdirSync(parent, { recursive: true })
      writeFileSync(path, content, 'utf8')
    }
    const canonicalBytes = readFileSync(canonicalPath)
    const vaultBytes = readFileSync(vaultPath)
    const canonicalProposal = proposeCanonicalDiff({
      targetPath: 'agents/ceo/MEMORY.md',
      existingContent: canonicalContent,
      memory: memory({ memory_id: 'mem-canonical-review' }),
      now: T1,
    })
    const vaultProposal = proposeCanonicalDiff({
      targetPath: 'vault/notes/memory.md',
      existingContent: vaultContent,
      memory: memory({
        memory_id: 'mem-vault-review',
        scope: 'project',
        role: 'ceo',
        content: 'Run migration checks before deploy.',
        summary: 'Migration checks',
        source_event_ids: ['run:r4:event:2'],
        risk: 'medium',
      }),
      now: T1,
    })
    return {
      store,
      dir,
      canonicalPath,
      canonicalBytes,
      vaultPath,
      vaultBytes,
      canonicalProposal,
      vaultProposal,
    }
  }

  it('records approved decisions with reviewer/reason and never writes the target or memory store', () => {
    const s = setup()
    const record = approveCanonicalDiff({
      proposal: s.canonicalProposal,
      reviewer: 'human:ceo',
      reason: 'Evidence and scope verified by human reviewer.',
      store: s.store,
      now: T2,
    })
    expect(record).toMatchObject({
      proposal_id: s.canonicalProposal.proposal_id,
      memory_id: 'mem-canonical-review',
      target_path: 'agents/ceo/MEMORY.md',
      target_kind: 'canonical',
      decision: 'approved',
      reviewer: 'human:ceo',
      reason: 'Evidence and scope verified by human reviewer.',
      at: T2,
      applied: false,
      written: false,
    })
    expect(readFileSync(s.canonicalPath).equals(s.canonicalBytes)).toBe(true)
    expect(s.store.list({ includeRevoked: true, includeExpired: true })).toEqual([])

    const audit = s.store.listAudit('mem-canonical-review')
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      action: 'diff_approved',
      actor: 'human:ceo',
      reason: 'Evidence and scope verified by human reviewer.',
      at: T2,
    })
    expect(audit[0]?.details).toMatchObject({
      proposal_id: s.canonicalProposal.proposal_id,
      target_path: 'agents/ceo/MEMORY.md',
      target_kind: 'canonical',
      decision: 'approved',
      applied: false,
      written: false,
    })
  })

  it('records rejected decisions with a mandatory reason and leaves files untouched', () => {
    const s = setup()
    const record = rejectCanonicalDiff({
      proposal: s.vaultProposal,
      reviewer: 'human:reviewer',
      reason: 'Duplicate of an existing vault note.',
      store: s.store,
      now: T3,
    })
    expect(record.decision).toBe('rejected')
    expect(record.reason).toBe('Duplicate of an existing vault note.')
    expect(record.applied).toBe(false)
    expect(record.written).toBe(false)
    expect(readFileSync(s.vaultPath).equals(s.vaultBytes)).toBe(true)

    const audit = s.store.listAudit('mem-vault-review')
    expect(audit.map((item) => item.action)).toEqual(['diff_rejected'])
    expect(audit[0]).toMatchObject({
      actor: 'human:reviewer',
      reason: 'Duplicate of an existing vault note.',
      at: T3,
    })

    expectErrorCode(
      () =>
        recordDiffDecision({
          proposal: s.vaultProposal,
          decision: 'rejected',
          reviewer: 'human:reviewer',
          reason: '   ',
        }),
      MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID,
    )
    expectErrorCode(
      () =>
        recordDiffDecision({
          proposal: s.vaultProposal,
          decision: 'approved',
          reviewer: '',
          reason: 'looks fine',
        }),
      MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID,
    )
    expectErrorCode(
      () =>
        recordDiffDecision({
          proposal: s.vaultProposal,
          decision: 'maybe' as unknown as 'approved',
          reviewer: 'human:reviewer',
          reason: 'looks fine',
        }),
      MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID,
    )
    expectErrorCode(
      () =>
        recordDiffDecision({
          proposal: { ...s.vaultProposal, target_kind: 'canonical' },
          decision: 'approved',
          reviewer: 'human',
          reason: 'wrong kind',
        }),
      MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID,
    )
  })
})
