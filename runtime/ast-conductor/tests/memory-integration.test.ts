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
import { validateMemoryEntry, validateRuntimeManifest, type MemoryEntry, type RoutingDecision, type RuntimeManifest } from '@ast/contracts'
import {
  MEMORY_ERROR_CODES,
  SqliteMemoryStore,
  extractMemoryCandidates,
  proposeCanonicalDiff,
  type MemoryCandidate,
} from '../packages/memory/src/index.js'
import { createConductor } from '../packages/conductor/src/index.js'
import { createMemoryReviewService } from '../packages/conductor/src/api/memory.js'
import { createSqliteMemoryReviewService } from '../packages/conductor/src/api/memory-sqlite.js'
import { MockExecutor } from '../packages/executors/src/mock.js'
import { runMemory } from '../packages/cli/src/commands/memory.js'

const T0 = '2026-12-23T10:00:00.000Z'
const T1 = '2026-12-23T11:00:00.000Z'
const T2 = '2026-12-23T12:00:00.000Z'
const ANSI_RE = /\u001b\[/
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifestPath = resolve(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const manifest: RuntimeManifest = validateRuntimeManifest(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown)

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

function tempFixture(): { root: string; workspace: string; home: string; runRoot: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'ast-memory-integration-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const home = join(root, 'home')
  const runRoot = join(root, 'runs')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(workspace, '.ast', 'memory'), { recursive: true })
  return {
    root,
    workspace,
    home,
    runRoot,
    dbPath: join(workspace, '.ast', 'memory', 'ast.sqlite'),
  }
}

function stubDecision(): RoutingDecision {
  return {
    schemaVersion: 1,
    intent: 'memory-review',
    primary: manifest.hierarchy.coordinator,
    supporting: [],
    team_size: 1,
    escalation_reason: null,
    confidence: 1,
    assumption: null,
    policy_hash: manifest.sources.policy_hash,
  }
}

function makeConductor(
  runRoot: string,
  memory?: Parameters<typeof createConductor>[0]['memory'],
): ReturnType<typeof createConductor> {
  return createConductor({
    manifest,
    executor: new MockExecutor(),
    runRoot,
    router: { route: async () => stubDecision() },
    ...(memory !== undefined ? { memory } : {}),
  })
}

function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return validateMemoryEntry({
    schemaVersion: 1,
    memory_id: 'mem-base',
    layer: 'L3',
    status: 'candidate',
    scope: 'role',
    role: 'cto',
    content: 'Always verify contract hashes before running migrations.',
    summary: 'Verify contract hashes',
    source_event_ids: ['run:r1:event:1'],
    tags: ['lesson'],
    risk: 'low',
    created_at: T0,
    ...overrides,
  })
}

function writeFixture(dir: string, relativePath: string, content: string): { path: string; bytes: Buffer } {
  const path = join(dir, relativePath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
  return { path, bytes: readFileSync(path) }
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function captureIo(): {
  io: { writeStdout(text: string): void; writeStderr(text: string): void }
  stdout(): string
  stderr(): string
} {
  let out = ''
  let err = ''
  return {
    io: {
      writeStdout: (text) => {
        out += text
      },
      writeStderr: (text) => {
        err += text
      },
    },
    stdout: () => out,
    stderr: () => err,
  }
}

describe('conductor memoryReview + diff review API (T6.3 integration)', () => {
  it('keeps implemented:false and rejects review calls when no adapter is injected', async () => {
    const fixture = tempFixture()
    const conductor = makeConductor(fixture.runRoot)

    await expect(conductor.memoryReview()).resolves.toEqual({ implemented: false, candidates: [] })
    await expect(conductor.proposeDiff('mem-1')).rejects.toMatchObject({
      code: MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE,
    })
    await expect(
      conductor.approveDiff('mem-1', { reviewer: 'human', reason: 'reviewed' }),
    ).rejects.toMatchObject({ code: MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE })
    await expect(conductor.promoteLowRisk([])).rejects.toMatchObject({
      code: MEMORY_ERROR_CODES.AST_MEMORY_INVALID_STATE,
    })
  })

  it('reads real sqlite candidates, lists filters, and returns pure pending diff proposals', async () => {
    const fixture = tempFixture()
    const canonical = writeFixture(fixture.workspace, 'agents/cto/MEMORY.md', '# MEMORY.md — CTO\n\n- Existing rule.\n')
    const vault = writeFixture(fixture.workspace, 'vault/notes/lessons.md', '# Lessons\n\n- Existing note.\n')
    const canonicalDirBefore = readdirSync(dirname(canonical.path)).sort()
    const vaultDirBefore = readdirSync(dirname(vault.path)).sort()

    const handle = createSqliteMemoryReviewService({
      dbPath: fixture.dbPath,
      targetRoot: fixture.workspace,
      clock: () => new Date(T1),
    })
    cleanups.push(() => handle.close())
    handle.store.put(entry({ memory_id: 'mem-cand-cto' }))
    handle.store.put(
      entry({
        memory_id: 'mem-cand-ceo',
        role: 'ceo',
        content: 'Legal contract review requires explicit approval.',
        summary: 'Legal contract review',
        risk: 'high',
        source_event_ids: ['run:r2:event:1'],
      }),
    )
    handle.store.put(
      entry({
        memory_id: 'mem-verified-cto',
        status: 'verified',
        promoted_by: 'human:cto',
        promoted_at: T1,
        content: 'Always keep migrations reversible.',
        summary: 'Keep migrations reversible',
        risk: 'low',
        source_event_ids: ['run:r3:event:1'],
      }),
    )

    const conductor = makeConductor(fixture.runRoot, handle.service)
    const review = await conductor.memoryReview()

    expect(review.implemented).toBe(true)
    expect(review.candidates.map((item) => item.memory_id).sort()).toEqual([
      'mem-cand-ceo',
      'mem-cand-cto',
      'mem-verified-cto',
    ])
    expect(review.diffs).toHaveLength(3)
    const ctoDiff = review.diffs?.find((proposal) => proposal.memory_id === 'mem-cand-cto')
    expect(ctoDiff).toMatchObject({
      target_path: 'agents/cto/MEMORY.md',
      target_kind: 'canonical',
      requires_human_approval: true,
      applied: false,
    })
    expect(ctoDiff?.unified_diff).toContain('diff --git a/agents/cto/MEMORY.md b/agents/cto/MEMORY.md')
    expect(ctoDiff?.unified_diff).toContain('+')
    expect(ctoDiff?.unified_diff).toContain('Always verify contract hashes before running migrations.')
    expect(ctoDiff?.base_sha256).toBe(sha256(readFileSync(canonical.path, 'utf8')))

    // Filtering by status/role/scope; includeDiffs:false skips pure proposals.
    const onlyCtoCandidates = await conductor.memoryReview({ status: 'candidate', role: 'cto', includeDiffs: false })
    expect(onlyCtoCandidates).toEqual({
      implemented: true,
      candidates: [expect.objectContaining({ memory_id: 'mem-cand-cto' })],
      diffs: [],
    })
    const verifiedOnly = await conductor.memoryReview({ status: 'verified', includeDiffs: false })
    expect(verifiedOnly.candidates.map((item) => item.memory_id)).toEqual(['mem-verified-cto'])
    const allStatus = await conductor.listCandidates({ status: 'all', scope: 'role' })
    expect(allStatus).toHaveLength(3)
    await expect(handle.service.listReviewCandidates({ status: 'verified' })).resolves.toHaveLength(1)

    // Read-only: neither files nor directory entries changed.
    expect(readFileSync(canonical.path).equals(canonical.bytes)).toBe(true)
    expect(readFileSync(vault.path).equals(vault.bytes)).toBe(true)
    expect(readdirSync(dirname(canonical.path)).sort()).toEqual(canonicalDirBefore)
    expect(readdirSync(dirname(vault.path)).sort()).toEqual(vaultDirBefore)
  })

  it('proposes diffs without writing and records approve/reject decisions with audit only', async () => {
    const fixture = tempFixture()
    const canonical = writeFixture(fixture.workspace, 'agents/ceo/MEMORY.md', '# MEMORY.md — CEO\n\n- Existing rule.\n')
    const vault = writeFixture(fixture.workspace, 'vault/notes/lessons.md', '# Lessons\n\n- Existing note.\n')
    const canonicalDirBefore = readdirSync(dirname(canonical.path)).sort()
    const vaultDirBefore = readdirSync(dirname(vault.path)).sort()

    const handle = createSqliteMemoryReviewService({
      dbPath: fixture.dbPath,
      targetRoot: fixture.workspace,
      clock: () => new Date(T1),
    })
    cleanups.push(() => handle.close())
    const canonicalMemory = entry({
      memory_id: 'mem-canonical',
      role: 'ceo',
      content: 'Legal contract review requires explicit approval.',
      summary: 'Legal contract review',
      risk: 'high',
    })
    const vaultMemory = entry({
      memory_id: 'mem-vault',
      role: 'ceo',
      content: 'Always keep rollback notes beside release plans.',
      summary: 'Rollback notes',
      risk: 'medium',
      source_event_ids: ['run:r4:event:2'],
    })
    handle.store.put(canonicalMemory)
    handle.store.put(vaultMemory)
    const conductor = makeConductor(fixture.runRoot, handle.service)

    const defaultProposal = await conductor.proposeDiff('mem-canonical')
    expect(defaultProposal.target_path).toBe('agents/ceo/MEMORY.md')
    expect(defaultProposal.target_kind).toBe('canonical')
    expect(defaultProposal.applied).toBe(false)
    expect(defaultProposal.unified_diff).toContain('diff --git a/agents/ceo/MEMORY.md b/agents/ceo/MEMORY.md')
    expect(defaultProposal.proposed_content.startsWith('# MEMORY.md — CEO\n\n- Existing rule.\n')).toBe(true)
    expect(readFileSync(canonical.path).equals(canonical.bytes)).toBe(true)

    const vaultProposal = await conductor.proposeDiff('mem-vault', 'vault/notes/lessons.md')
    expect(vaultProposal.target_path).toBe('vault/notes/lessons.md')
    expect(vaultProposal.target_kind).toBe('vault')
    expect(vaultProposal.applied).toBe(false)
    expect(vaultProposal.unified_diff).toContain('--- a/vault/notes/lessons.md')
    expect(vaultProposal.unified_diff).toContain('+## 记忆候选：Rollback notes')

    // Equality with the pure module output (same inputs, fixed clock).
    expect(
      proposeCanonicalDiff({
        targetPath: 'vault/notes/lessons.md',
        existingContent: readFileSync(vault.path, 'utf8'),
        memory: vaultMemory,
        now: T1,
      }).proposal_id,
    ).toBe(vaultProposal.proposal_id)

    const approved = await conductor.approveDiff('mem-canonical', {
      reviewer: 'human:ceo',
      reason: 'Evidence and scope verified by human reviewer.',
      targetPath: 'agents/ceo/MEMORY.md',
    })
    expect(approved).toMatchObject({
      applied: false,
      written: false,
      decision: {
        memory_id: 'mem-canonical',
        decision: 'approved',
        reviewer: 'human:ceo',
        reason: 'Evidence and scope verified by human reviewer.',
        applied: false,
        written: false,
      },
    })
    expect(approved.audit).toMatchObject({
      action: 'diff_approved',
      actor: 'human:ceo',
      reason: 'Evidence and scope verified by human reviewer.',
    })
    expect(approved.proposal.target_path).toBe('agents/ceo/MEMORY.md')

    const rejected = await conductor.rejectDiff('mem-vault', {
      reviewer: 'human:reviewer',
      reason: 'Duplicate of an existing vault note.',
      targetPath: 'vault/notes/lessons.md',
    })
    expect(rejected).toMatchObject({
      applied: false,
      written: false,
      decision: {
        memory_id: 'mem-vault',
        decision: 'rejected',
        reviewer: 'human:reviewer',
        reason: 'Duplicate of an existing vault note.',
        applied: false,
        written: false,
      },
    })
    expect(rejected.audit).toMatchObject({ action: 'diff_rejected', actor: 'human:reviewer' })

    // Audit persisted in sqlite; files untouched throughout.
    expect(handle.store.listAudit('mem-canonical').map((item) => item.action)).toEqual(['diff_approved'])
    expect(handle.store.listAudit('mem-vault').map((item) => item.action)).toEqual(['diff_rejected'])
    expect(readFileSync(canonical.path).equals(canonical.bytes)).toBe(true)
    expect(readFileSync(vault.path).equals(vault.bytes)).toBe(true)
    expect(readdirSync(dirname(canonical.path)).sort()).toEqual(canonicalDirBefore)
    expect(readdirSync(dirname(vault.path)).sort()).toEqual(vaultDirBefore)

    // Missing reason / unknown id fail with stable memory codes and no audit writes.
    const auditsBefore = handle.store.listAudit().length
    await expect(
      conductor.approveDiff('mem-canonical', { reviewer: 'human:ceo', reason: '   ' }),
    ).rejects.toMatchObject({ code: MEMORY_ERROR_CODES.AST_MEMORY_DECISION_INVALID })
    await expect(
      conductor.rejectDiff('mem-missing', { reviewer: 'human:ceo', reason: 'no such entry' }),
    ).rejects.toMatchObject({ code: MEMORY_ERROR_CODES.AST_MEMORY_NOT_FOUND })
    expect(handle.store.listAudit().length).toBe(auditsBefore)
    expect(readFileSync(canonical.path).equals(canonical.bytes)).toBe(true)
  })

  it('keeps low-risk promotion consistent with the candidate flow (role/project L3 verified only)', async () => {
    const fixture = tempFixture()
    const canonical = writeFixture(fixture.workspace, 'agents/ceo/MEMORY.md', '# MEMORY.md — CEO\n')
    const vault = writeFixture(fixture.workspace, 'vault/notes/lessons.md', '# Lessons\n')
    const handle = createSqliteMemoryReviewService({
      dbPath: fixture.dbPath,
      targetRoot: fixture.workspace,
      clock: () => new Date(T1),
    })
    cleanups.push(() => handle.close())
    const conductor = makeConductor(fixture.runRoot, handle.service)

    const extractedRole = extractMemoryCandidates({
      role: 'cto',
      events: [
        {
          event_id: 'evt-role',
          type: 'lesson',
          data: { content: 'Always verify contract hashes before running migrations.' },
        },
      ],
      now: T0,
    })
    const extractedProject = extractMemoryCandidates({
      scope: 'project',
      project: 'proj-a',
      events: [
        {
          event_id: 'evt-project',
          type: 'lesson',
          data: { content: 'Always run project smoke tests before tagging.' },
        },
      ],
      now: T0,
    })
    const highGlobal: MemoryCandidate = {
      ...entry({
        memory_id: 'mem-high-global',
        scope: 'global',
        role: 'ceo',
        content: 'Legal contract review requires explicit approval.',
        summary: 'Legal contract review',
        risk: 'high',
        source_event_ids: ['evt-global'],
      }),
    }

    expect(extractedRole).toHaveLength(1)
    expect(extractedProject).toHaveLength(1)
    const promotion = await conductor.promoteLowRisk(
      [...extractedRole, ...extractedProject, highGlobal],
      { currentRole: 'cto', currentProject: 'proj-a', actor: 'governor:auto', now: T1 },
    )

    const roleDecision = promotion.decisions.find((item) => item.memory_id === extractedRole[0]!.memory_id)
    expect(roleDecision).toMatchObject({ decision: 'promoted', risk: 'low', stored: true })
    expect(roleDecision?.entry).toMatchObject({
      layer: 'L3',
      status: 'verified',
      scope: 'role',
      role: 'cto',
      promoted_by: 'governor:auto',
    })
    const projectDecision = promotion.decisions.find((item) => item.memory_id === extractedProject[0]!.memory_id)
    expect(projectDecision).toMatchObject({ decision: 'promoted', risk: 'low', stored: true })
    expect(projectDecision?.entry).toMatchObject({ layer: 'L3', status: 'verified', scope: 'project' })
    const globalDecision = promotion.decisions.find((item) => item.memory_id === 'mem-high-global')
    expect(globalDecision).toMatchObject({ decision: 'held', risk: 'high', stored: true })
    expect(promotion.promoted).toHaveLength(2)
    expect(promotion.held).toHaveLength(1)

    // Candidate flow reflects the same decisions without touching canonical/vault.
    const verified = await conductor.listCandidates({ status: 'verified' })
    expect(verified.map((item) => item.memory_id).sort()).toEqual(
      [extractedRole[0]!.memory_id, extractedProject[0]!.memory_id].sort(),
    )
    const awaiting = await conductor.listCandidates({ status: 'candidate' })
    expect(awaiting.map((item) => item.memory_id)).toEqual(['mem-high-global'])
    expect(handle.store.listAudit('mem-high-global').map((item) => item.action)).toEqual(['promotion_held'])
    expect(handle.store.listAudit(extractedRole[0]!.memory_id).map((item) => item.action)).toEqual(['promoted'])

    // Candidate-scoped filters continue to work for promoted/held entries.
    const roleOnly = await conductor.memoryReview({ status: 'all', role: 'cto', includeDiffs: false })
    expect(roleOnly.candidates.map((item) => item.memory_id)).toEqual([extractedRole[0]!.memory_id])

    expect(readFileSync(canonical.path).equals(canonical.bytes)).toBe(true)
    expect(readFileSync(vault.path).equals(vault.bytes)).toBe(true)
  })

  it('createMemoryReviewService accepts pure MemoryStore + readExisting seam and never writes', async () => {
    const fixture = tempFixture()
    const store = new SqliteMemoryStore(fixture.dbPath, { clock: () => new Date(T1) })
    cleanups.push(() => store.close())
    store.put(entry({ memory_id: 'mem-seam', role: 'ceo' }))
    const service = createMemoryReviewService({
      store,
      clock: () => new Date(T1),
      readExisting: () => '# Existing\n',
    })
    expect(await service.listCandidates()).toHaveLength(1)
    const proposal = await service.proposeDiff('mem-seam')
    expect(proposal.base_sha256).toBe(sha256('# Existing\n'))
    expect(proposal.unified_diff).toContain('--- a/agents/ceo/MEMORY.md')
    expect(proposal.unified_diff).toContain('+++ b/agents/ceo/MEMORY.md')
    expect(proposal.proposed_content.startsWith('# Existing\n')).toBe(true)
    expect(proposal.applied).toBe(false)
  })
})

describe('ast memory review CLI integration', () => {
  function setupCliFixture(): {
    root: string
    workspace: string
    home: string
    dbPath: string
    canonicalPath: string
    canonicalBytes: Buffer
    vaultPath: string
    vaultBytes: Buffer
  } {
    const fixture = tempFixture()
    const canonical = writeFixture(
      fixture.workspace,
      'agents/ceo/MEMORY.md',
      '# MEMORY.md — CEO\n\n- Existing rule.\n',
    )
    const vault = writeFixture(fixture.workspace, 'vault/notes/lessons.md', '# Lessons\n\n- Existing note.\n')
    const store = new SqliteMemoryStore(fixture.dbPath, { clock: () => new Date(T1) })
    store.put(
      entry({
        memory_id: 'mem-cli-1',
        role: 'ceo',
        content: 'Legal contract review requires explicit approval.',
        summary: 'Legal contract review',
        risk: 'high',
        source_event_ids: ['run:cli:event:1'],
      }),
    )
    store.put(
      entry({
        memory_id: 'mem-cli-2',
        role: 'ceo',
        content: 'Release budget sign-off requires finance review.',
        summary: 'Budget sign-off',
        risk: 'high',
        source_event_ids: ['run:cli:event:2'],
      }),
    )
    store.put(
      entry({
        memory_id: 'mem-cli-verified',
        role: 'ceo',
        status: 'verified',
        promoted_by: 'human:ceo',
        promoted_at: T1,
        content: 'Always keep release notes concise.',
        summary: 'Concise release notes',
        risk: 'low',
        source_event_ids: ['run:cli:event:3'],
      }),
    )
    store.close()
    return {
      root: fixture.root,
      workspace: fixture.workspace,
      home: fixture.home,
      dbPath: fixture.dbPath,
      canonicalPath: canonical.path,
      canonicalBytes: canonical.bytes,
      vaultPath: vault.path,
      vaultBytes: vault.bytes,
    }
  }

  it('reports a missing store without creating files', async () => {
    const fixture = tempFixture()
    const emptyWorkspace = join(fixture.root, 'empty-workspace')
    mkdirSync(emptyWorkspace, { recursive: true })

    const plain = captureIo()
    expect(
      await runMemory(['review', '--workspace', emptyWorkspace], { cwd: fixture.root, home: fixture.home }, plain.io),
    ).toBe(0)
    expect(plain.stderr()).toBe('')
    expect(plain.stdout()).not.toMatch(ANSI_RE)
    expect(plain.stdout()).toContain('记忆库尚未创建')
    expect(plain.stdout()).toContain('.ast/memory/ast.sqlite')
    expect(existsSync(join(emptyWorkspace, '.ast', 'memory', 'ast.sqlite'))).toBe(false)

    const json = captureIo()
    expect(
      await runMemory(
        ['review', '--workspace', emptyWorkspace, '--json'],
        { cwd: fixture.root, home: fixture.home },
        json.io,
      ),
    ).toBe(0)
    expect(json.stderr()).toBe('')
    expect(json.stdout()).not.toMatch(ANSI_RE)
    expect(JSON.parse(json.stdout())).toEqual({ ok: true, implemented: false, candidates: [] })
  })

  it('lists candidates in plain and JSON output without ANSI and supports --status', async () => {
    const fixture = setupCliFixture()

    const plain = captureIo()
    expect(
      await runMemory(['review', '--workspace', fixture.workspace], { cwd: fixture.root, home: fixture.home }, plain.io),
    ).toBe(0)
    expect(plain.stderr()).toBe('')
    expect(plain.stdout()).not.toMatch(ANSI_RE)
    expect(plain.stdout()).toContain('待审候选记忆：2')
    expect(plain.stdout()).toContain('mem-cli-1')
    expect(plain.stdout()).toContain('mem-cli-2')
    expect(plain.stdout()).not.toContain('mem-cli-verified')

    const json = captureIo()
    expect(
      await runMemory(
        ['review', '--workspace', fixture.workspace, '--json'],
        { cwd: fixture.root, home: fixture.home },
        json.io,
      ),
    ).toBe(0)
    expect(json.stderr()).toBe('')
    expect(json.stdout()).not.toMatch(ANSI_RE)
    const parsed = JSON.parse(json.stdout()) as {
      ok: boolean
      implemented: boolean
      candidates: MemoryEntry[]
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.implemented).toBe(true)
    expect(parsed.candidates.map((item) => item.memory_id).sort()).toEqual(['mem-cli-1', 'mem-cli-2'])

    const allJson = captureIo()
    expect(
      await runMemory(
        ['review', '--workspace', fixture.workspace, '--status', 'all', '--json'],
        { cwd: fixture.root, home: fixture.home },
        allJson.io,
      ),
    ).toBe(0)
    const allParsed = JSON.parse(allJson.stdout()) as { candidates: MemoryEntry[] }
    expect(allParsed.candidates.map((item) => item.memory_id).sort()).toEqual([
      'mem-cli-1',
      'mem-cli-2',
      'mem-cli-verified',
    ])

    const verifiedJson = captureIo()
    expect(
      await runMemory(
        ['review', '--workspace', fixture.workspace, '--status', 'verified', '--json'],
        { cwd: fixture.root, home: fixture.home },
        verifiedJson.io,
      ),
    ).toBe(0)
    const verifiedParsed = JSON.parse(verifiedJson.stdout()) as { candidates: MemoryEntry[] }
    expect(verifiedParsed.candidates.map((item) => item.memory_id)).toEqual(['mem-cli-verified'])
  })

  it('prints unified diff for --diff without writing files, in plain and JSON modes', async () => {
    const fixture = setupCliFixture()
    const canonicalDirBefore = readdirSync(dirname(fixture.canonicalPath)).sort()

    const plain = captureIo()
    expect(
      await runMemory(
        ['review', '--workspace', fixture.workspace, '--diff', 'mem-cli-1'],
        { cwd: fixture.root, home: fixture.home },
        plain.io,
      ),
    ).toBe(0)
    expect(plain.stderr()).toBe('')
    expect(plain.stdout()).not.toMatch(ANSI_RE)
    expect(plain.stdout()).toContain('diff --git a/agents/ceo/MEMORY.md b/agents/ceo/MEMORY.md')
    expect(plain.stdout()).toContain('--- a/agents/ceo/MEMORY.md')
    expect(plain.stdout()).toContain('+++ b/agents/ceo/MEMORY.md')
    expect(plain.stdout()).toContain('+')
    expect(plain.stdout()).toContain('Legal contract review requires explicit approval.')
    expect(readFileSync(fixture.canonicalPath).equals(fixture.canonicalBytes)).toBe(true)
    expect(readdirSync(dirname(fixture.canonicalPath)).sort()).toEqual(canonicalDirBefore)

    const json = captureIo()
    expect(
      await runMemory(
        [
          'review',
          '--workspace',
          fixture.workspace,
          '--diff',
          'mem-cli-1',
          '--target',
          'vault/notes/lessons.md',
          '--json',
        ],
        { cwd: fixture.root, home: fixture.home },
        json.io,
      ),
    ).toBe(0)
    expect(json.stderr()).toBe('')
    expect(json.stdout()).not.toMatch(ANSI_RE)
    const parsed = JSON.parse(json.stdout()) as {
      ok: boolean
      memoryId: string
      applied: boolean
      written: boolean
      diff: string
      proposal: { target_path: string; target_kind: string; applied: boolean }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.memoryId).toBe('mem-cli-1')
    expect(parsed.applied).toBe(false)
    expect(parsed.written).toBe(false)
    expect(parsed.diff).toContain('--- a/vault/notes/lessons.md')
    expect(parsed.proposal.target_kind).toBe('vault')
    expect(parsed.proposal.applied).toBe(false)
    expect(readFileSync(fixture.vaultPath).equals(fixture.vaultBytes)).toBe(true)
  })

  it('fails --approve with a stable code when --reason is missing and records no audit', async () => {
    const fixture = setupCliFixture()
    const auditCountBefore = (() => {
      const store = new SqliteMemoryStore(fixture.dbPath)
      const count = store.listAudit().length
      store.close()
      return count
    })()

    const plain = captureIo()
    expect(
      await runMemory(
        ['review', '--workspace', fixture.workspace, '--approve', 'mem-cli-1'],
        { cwd: fixture.root, home: fixture.home },
        plain.io,
      ),
    ).toBe(1)
    expect(plain.stdout()).toBe('')
    expect(plain.stderr()).toContain('AST_MEMORY_DECISION_INVALID')

    const json = captureIo()
    expect(
      await runMemory(
        ['review', '--workspace', fixture.workspace, '--approve', 'mem-cli-1', '--json'],
        { cwd: fixture.root, home: fixture.home },
        json.io,
      ),
    ).toBe(1)
    expect(json.stdout()).not.toMatch(ANSI_RE)
    const parsed = JSON.parse(json.stdout()) as { ok: boolean; error: { code: string } }
    expect(parsed.ok).toBe(false)
    expect(parsed.error.code).toBe('AST_MEMORY_DECISION_INVALID')

    const whitespace = captureIo()
    expect(
      await runMemory(
        ['review', '--workspace', fixture.workspace, '--reject', 'mem-cli-2', '--reason', '   '],
        { cwd: fixture.root, home: fixture.home },
        whitespace.io,
      ),
    ).toBe(1)
    expect(whitespace.stderr()).toContain('AST_MEMORY_DECISION_INVALID')

    const store = new SqliteMemoryStore(fixture.dbPath)
    expect(store.listAudit().length).toBe(auditCountBefore)
    store.close()
    expect(readFileSync(fixture.canonicalPath).equals(fixture.canonicalBytes)).toBe(true)
    expect(readFileSync(fixture.vaultPath).equals(fixture.vaultBytes)).toBe(true)
  })

  it('records approve/reject decisions as audit only and leaves canonical/vault bytes unchanged', async () => {
    const fixture = setupCliFixture()
    const canonicalDirBefore = readdirSync(dirname(fixture.canonicalPath)).sort()

    const approvePlain = captureIo()
    expect(
      await runMemory(
        [
          'review',
          '--workspace',
          fixture.workspace,
          '--approve',
          'mem-cli-1',
          '--reason',
          'Checked evidence and scope.',
          '--reviewer',
          'human:reviewer',
        ],
        { cwd: fixture.root, home: fixture.home },
        approvePlain.io,
      ),
    ).toBe(0)
    expect(approvePlain.stderr()).toBe('')
    expect(approvePlain.stdout()).not.toMatch(ANSI_RE)
    expect(approvePlain.stdout()).toContain('applied: false')
    expect(approvePlain.stdout()).toContain('written: false')
    expect(approvePlain.stdout()).toContain('human:reviewer')
    expect(approvePlain.stdout()).toContain('Checked evidence and scope.')
    expect(approvePlain.stdout()).toContain('diff_approved')
    expect(approvePlain.stdout()).toContain('diff --git a/agents/ceo/MEMORY.md')

    const rejectJson = captureIo()
    expect(
      await runMemory(
        [
          'review',
          '--workspace',
          fixture.workspace,
          '--reject',
          'mem-cli-2',
          '--reason',
          'Duplicate of an existing note.',
          '--json',
        ],
        { cwd: fixture.root, home: fixture.home },
        rejectJson.io,
      ),
    ).toBe(0)
    expect(rejectJson.stderr()).toBe('')
    expect(rejectJson.stdout()).not.toMatch(ANSI_RE)
    const parsed = JSON.parse(rejectJson.stdout()) as {
      ok: boolean
      memoryId: string
      action: string
      applied: boolean
      written: boolean
      diff: string
      decision: { decision: string; reviewer: string; reason: string; applied: boolean; written: boolean }
      audit: { action: string; actor: string; reason: string; audit_id: number }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.memoryId).toBe('mem-cli-2')
    expect(parsed.action).toBe('rejected')
    expect(parsed.applied).toBe(false)
    expect(parsed.written).toBe(false)
    expect(parsed.diff).toContain('diff --git a/agents/ceo/MEMORY.md')
    expect(parsed.decision).toMatchObject({
      decision: 'rejected',
      reviewer: 'human:cli',
      reason: 'Duplicate of an existing note.',
      applied: false,
      written: false,
    })
    expect(parsed.audit).toMatchObject({
      action: 'diff_rejected',
      actor: 'human:cli',
      reason: 'Duplicate of an existing note.',
    })
    expect(typeof parsed.audit.audit_id).toBe('number')

    // Files unchanged and audit persisted in the real sqlite store.
    expect(readFileSync(fixture.canonicalPath).equals(fixture.canonicalBytes)).toBe(true)
    expect(readFileSync(fixture.vaultPath).equals(fixture.vaultBytes)).toBe(true)
    expect(readdirSync(dirname(fixture.canonicalPath)).sort()).toEqual(canonicalDirBefore)

    const store = new SqliteMemoryStore(fixture.dbPath)
    const audits1 = store.listAudit('mem-cli-1')
    const audits2 = store.listAudit('mem-cli-2')
    store.close()
    expect(audits1).toHaveLength(1)
    expect(audits1[0]).toMatchObject({
      action: 'diff_approved',
      actor: 'human:reviewer',
      reason: 'Checked evidence and scope.',
    })
    expect(audits2).toHaveLength(1)
    expect(audits2[0]).toMatchObject({
      action: 'diff_rejected',
      actor: 'human:cli',
      reason: 'Duplicate of an existing note.',
    })
  })

  it('rejects unsafe target paths and missing memory ids with stable codes', async () => {
    const fixture = setupCliFixture()

    const traversal = captureIo()
    expect(
      await runMemory(
        ['review', '--workspace', fixture.workspace, '--diff', 'mem-cli-1', '--target', '../escape.md'],
        { cwd: fixture.root, home: fixture.home },
        traversal.io,
      ),
    ).toBe(1)
    expect(traversal.stderr()).toContain(MEMORY_ERROR_CODES.AST_MEMORY_TARGET_INVALID)

    const missing = captureIo()
    expect(
      await runMemory(
        ['review', '--workspace', fixture.workspace, '--diff', 'mem-does-not-exist', '--json'],
        { cwd: fixture.root, home: fixture.home },
        missing.io,
      ),
    ).toBe(1)
    expect(missing.stdout()).not.toMatch(ANSI_RE)
    expect(
      (JSON.parse(missing.stdout()) as { error: { code: string } }).error.code,
    ).toBe(MEMORY_ERROR_CODES.AST_MEMORY_NOT_FOUND)

    const conflicting = captureIo()
    expect(
      await runMemory(
        [
          'review',
          '--workspace',
          fixture.workspace,
          '--diff',
          'mem-cli-1',
          '--approve',
          'mem-cli-2',
          '--reason',
          'x',
        ],
        { cwd: fixture.root, home: fixture.home },
        conflicting.io,
      ),
    ).toBe(1)
    expect(conflicting.stderr()).toContain('AST_SCHEMA_INVALID')
    expect(readFileSync(fixture.canonicalPath).equals(fixture.canonicalBytes)).toBe(true)
  })
})
