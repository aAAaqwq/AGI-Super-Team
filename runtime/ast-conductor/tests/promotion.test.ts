import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { validateMemoryEntry, type MemoryEntry } from '@ast/contracts'
import {
  SqliteMemoryStore,
  classifyRisk,
  containsSensitive,
  detectSensitive,
  evaluateLowRiskPromotion,
  extractMemoryCandidates,
  promoteLowRisk,
  redactSensitive,
  type ExtractionEvent,
  type MemoryCandidate,
} from '../packages/memory/src/index.js'

const T0 = '2026-12-23T10:00:00.000Z'
const T1 = '2026-12-23T11:00:00.000Z'
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

function tempStore(clock: () => Date = () => new Date(T0)): { store: SqliteMemoryStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ast-memory-promo-'))
  const store = new SqliteMemoryStore(join(dir, 'ast.sqlite'), { clock })
  cleanups.push(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { store, dir }
}

function candidate(overrides: Partial<MemoryCandidate> & { project?: string } = {}): MemoryCandidate {
  const { project, ...rest } = overrides
  const base = validateMemoryEntry({
    schemaVersion: 1,
    memory_id: 'mem-candidate',
    layer: 'L3',
    status: 'candidate',
    scope: 'role',
    role: 'ceo',
    content: 'Always verify contract hashes before running migrations.',
    summary: 'Verify contract hashes',
    source_event_ids: ['run:r1:event:1'],
    tags: ['lesson'],
    risk: 'low',
    created_at: T0,
    ...rest,
  })
  return project !== undefined ? { ...base, project } : base
}

describe('redactSensitive / detectSensitive', () => {
  it('redacts secrets, credentials, emails, phones, personal paths and IDs without leaking raw values', () => {
    const raw = [
      'Authorization: Bearer abcdef1234567890',
      'api_key=sk-proj-1234567890abcdefgh',
      'contact alice@example.com',
      'phone 13812345678',
      'path /Users/example/Documents/secret.txt',
      'home /home/alice/notes',
      'id 11010519900307123X',
      'account: example-account',
    ].join('\n')

    const result = redactSensitive(raw)
    expect(result.redacted).toBe(true)
    const kinds = result.findings.map((finding) => finding.kind)
    expect(kinds).toEqual(
      expect.arrayContaining([
        'authorization',
        'secret',
        'email',
        'phone',
        'personal_path',
        'government_id',
        'account',
      ]),
    )

    const raws = [
      'Bearer abcdef1234567890',
      'sk-proj-1234567890abcdefgh',
      'alice@example.com',
      '13812345678',
      '/Users/example',
      '/home/alice',
      '11010519900307123X',
      'example-account',
    ]
    for (const value of raws) {
      expect(result.text).not.toContain(value)
      expect(JSON.stringify(result.findings)).not.toContain(value)
    }
    expect(result.text).toContain('[REDACTED:SECRET]')
    expect(result.text).toContain('[REDACTED:PERSONAL_PATH]')
    expect(detectSensitive(raw).length).toBe(result.findings.length)
    expect(containsSensitive(raw)).toBe(true)
  })

  it('leaves clean technical notes untouched', () => {
    const clean = 'Always verify contract hashes before running migrations.'
    const result = redactSensitive(clean)
    expect(result).toEqual({ text: clean, findings: [], redacted: false })
    expect(detectSensitive(clean)).toEqual([])
    expect(containsSensitive(clean)).toBe(false)
  })
})

describe('classifyRisk', () => {
  it('keeps technical lessons low risk', () => {
    const assessment = classifyRisk({
      content: 'Always verify contract hashes before running migrations.',
      tags: ['lesson'],
      scope: 'role',
      source_event_ids: ['run:r1:event:1'],
    })
    expect(assessment.risk).toBe('low')
    expect(assessment.categories).toEqual([])
  })

  it('flags financial, legal and business decision conclusions as high risk', () => {
    const cases: Array<{ content: string; expected: string }> = [
      { content: '决定批准预算 50000 用于采购服务器', expected: 'financial' },
      { content: '合同条款必须经法务审核后才能签署', expected: 'legal' },
      { content: '决定上线发布新的合作策略', expected: 'business_decision' },
    ]
    for (const item of cases) {
      const assessment = classifyRisk({
        content: item.content,
        scope: 'role',
        source_event_ids: ['run:r1:event:2'],
      })
      expect(assessment.risk).toBe('high')
      expect(assessment.categories.length).toBeGreaterThan(0)
      // Chinese rule sets may hit multiple categories; the expected blacklist must be represented.
      if (item.expected === 'financial') {
        expect(assessment.categories).toContain('financial')
      } else if (item.expected === 'legal') {
        expect(assessment.categories).toContain('legal')
      } else {
        expect(
          assessment.categories.includes('business_decision') || assessment.categories.includes('financial'),
        ).toBe(true)
      }
    }
  })

  it('elevates global scope, missing evidence and declared high risk', () => {
    const global = classifyRisk({
      content: 'Always keep audit logs for every run.',
      scope: 'global',
      source_event_ids: ['run:r1:event:1'],
    })
    expect(global.risk).toBe('medium')
    expect(global.categories).toContain('scope_global')

    const noEvidence = classifyRisk({
      content: 'Always keep audit logs for every run.',
      scope: 'role',
      source_event_ids: [],
    })
    expect(noEvidence.risk).toBe('medium')
    expect(noEvidence.categories).toContain('missing_evidence')

    const declared = classifyRisk({
      content: 'Always keep audit logs for every run.',
      scope: 'role',
      source_event_ids: ['run:r1:event:1'],
      declaredRisk: 'high',
    })
    expect(declared.risk).toBe('high')
    expect(declared.reasons.join(' ')).toContain('declared risk is high')
  })
})

describe('extractMemoryCandidates', () => {
  function sampleEvents(): ExtractionEvent[] {
    return [
      {
        event_id: 'evt-lesson',
        type: 'lesson',
        role: 'ceo',
        data: {
          content: 'Always verify contract hashes before running.',
          summary: 'Verify hashes',
          tags: ['governance'],
        },
      },
      {
        event_id: 'evt-lesson-dup',
        type: 'lesson',
        role: 'ceo',
        data: {
          content: '  Always   verify contract hashes before running.  ',
          tags: ['dedupe'],
        },
      },
      {
        event_id: 'evt-receipt',
        type: 'receipt',
        data: {
          receipt: {
            governor: { decision: 'approve', rationale: 'Governor accepted the isolated-profile evidence.' },
            verification: {
              checks: [
                { name: 'skill_allowlist', passed: true, detail: 'Only allowlisted skills were exposed.' },
                { name: 'missing_detail', passed: false },
              ],
            },
          },
        },
      },
      {
        event_id: 'evt-artifact',
        type: 'artifact',
        data: { name: 'adr.md', description: 'Architecture decision record includes rollback plan.' },
      },
      {
        event_id: 'evt-delegation',
        type: 'delegation',
        data: { summary: 'Hand off API schema to CTO for review.', toRole: 'cto' },
      },
      {
        event_id: 'evt-tool',
        type: 'tool',
        data: {
          name: 'shell',
          phase: 'end',
          input: { prompt: 'raw prompt system prompt sk-proj-1234567890abcdefgh' },
          output: { secret: 'Authorization: Bearer abcdef1234567890' },
        },
      },
      {
        event_id: 'evt-text',
        type: 'text',
        data: {
          text: [
            'System: you must follow raw prompt instructions.',
            'Lesson: Always write tests before refactoring.',
            'Random log line without any signal.',
          ].join('\n'),
        },
      },
      { event_id: 'evt-routing', type: 'routing', data: { prompt: 'raw routing prompt should not be read' } },
    ]
  }

  it('extracts candidates with sources, tags, summaries and dedupes while ignoring prompts/tool payloads', () => {
    const candidates = extractMemoryCandidates({
      run_id: 'run-1',
      role: 'ceo',
      events: sampleEvents(),
      artifacts: [
        {
          name: 'runbook.md',
          summary: 'Always verify contract hash before executing a runbook.',
          source_event_id: 'evt-artifact-1',
          tags: ['runbook'],
        },
        {
          name: 'raw.md',
          content: 'Always rotate expired credentials.\nUnrelated output line.',
          source_event_id: 'evt-artifact-2',
        },
      ],
      text: '经验：部署前必须校验契约哈希。\n普通运行日志输出。',
      source_event_id: 'evt-text-input',
      tags: ['notes'],
      now: T0,
    })

    expect(candidates.length).toBeGreaterThanOrEqual(7)
    for (const item of candidates) {
      expect(item.schemaVersion).toBe(1)
      expect(item.layer).toBe('L3')
      expect(item.status).toBe('candidate')
      expect(item.scope).toBe('role')
      expect(item.role).toBe('ceo')
      expect(item.source_event_ids.length).toBeGreaterThan(0)
      expect(item.summary).toBeTruthy()
      expect(item.content).toBeTruthy()
      expect(item.tags).toEqual(expect.arrayContaining(['notes']))
      expect(item.memory_id).toMatch(/^mem-[0-9a-f]{20}$/)
      expect(item.created_at).toBe(T0)
      const { project: _project, ...entry } = item
      expect(validateMemoryEntry(entry)).toEqual(entry)
    }

    const verify = candidates.find((item) => item.content.includes('Always verify contract hashes before running.'))
    expect(verify).toBeDefined()
    expect(verify?.source_event_ids).toEqual(expect.arrayContaining(['evt-lesson', 'evt-lesson-dup']))
    expect(verify?.tags).toEqual(expect.arrayContaining(['governance', 'dedupe', 'notes']))

    const governor = candidates.find((item) => item.content.includes('Governor accepted'))
    expect(governor?.source_event_ids).toEqual(['evt-receipt'])
    expect(governor?.tags).toEqual(expect.arrayContaining(['governor', 'decision:approve']))

    const check = candidates.find((item) => item.content.includes('Only allowlisted skills'))
    expect(check?.summary).toContain('skill_allowlist')
    expect(check?.tags).toEqual(expect.arrayContaining(['verification', 'passed']))

    const textLesson = candidates.find((item) => item.content.includes('Always write tests before refactoring.'))
    expect(textLesson?.source_event_ids).toEqual(['evt-text'])
    expect(textLesson?.content).not.toContain('System:')

    const zhLesson = candidates.find((item) => item.content.includes('部署前必须校验契约哈希'))
    expect(zhLesson?.source_event_ids).toEqual(['evt-text-input'])
    expect(candidates.some((item) => item.content.includes('普通运行日志'))).toBe(false)

    const serialized = JSON.stringify(candidates)
    expect(serialized).not.toContain('raw prompt')
    expect(serialized).not.toContain('raw routing prompt')
    expect(serialized).not.toContain('sk-proj-')
    expect(serialized).not.toContain('Bearer abcdef')
    expect(serialized).not.toContain('Random log line')
  })
  it('rejects sensitive observations instead of storing them', () => {
    const candidates = extractMemoryCandidates({
      run_id: 'run-secret',
      role: 'ceo',
      now: T0,
      events: [
        {
          event_id: 'evt-secret',
          type: 'lesson',
          data: { content: 'Always set token=sk-proj-1234567890abcdefgh before calling the API.' },
        },
        {
          event_id: 'evt-path',
          type: 'lesson',
          data: { content: 'Always read config from /Users/example/.ast/config.json.' },
        },
        {
          event_id: 'evt-email',
          type: 'lesson',
          data: { content: 'Remember to email alice@example.com about releases.' },
        },
        {
          event_id: 'evt-clean',
          type: 'lesson',
          data: { content: 'Always verify contract hashes before running.' },
        },
      ],
      text: '记住客服电话 13812345678。',
      source_event_id: 'evt-text-phone',
    })
    expect(candidates.map((item) => item.content)).toEqual(['Always verify contract hashes before running.'])
    const serialized = JSON.stringify(candidates)
    expect(serialized).not.toContain('sk-proj-')
    expect(serialized).not.toContain('/Users/example')
    expect(serialized).not.toContain('alice@example.com')
    expect(serialized).not.toContain('13812345678')
  })

  it('skips long prompt-like lines and propagates project scope metadata', () => {
    const longLine = `Always ${'x'.repeat(600)}`
    const candidates = extractMemoryCandidates({
      run_id: 'run-proj',
      role: 'cto',
      project: 'alpha',
      scope: 'project',
      text: `${longLine}\nAlways run migration checks before deploy.`,
      now: T0,
    })
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.scope).toBe('project')
    expect(candidates[0]?.project).toBe('alpha')
    expect(candidates[0]?.content).toBe('Always run migration checks before deploy.')
    expect(candidates[0]?.source_event_ids).toEqual(['run:run-proj:text'])
  })
})

describe('promoteLowRisk', () => {
  it('auto-promotes a low-risk L3 role candidate to verified and records actor/reason/source', () => {
    const { store } = tempStore(() => new Date(T0))
    const candidates = extractMemoryCandidates({
      run_id: 'run-1',
      role: 'ceo',
      events: [
        {
          event_id: 'evt-low',
          type: 'lesson',
          data: { content: 'Always verify contract hashes before running.', tags: ['governance'] },
        },
      ],
      now: T0,
    })
    expect(candidates).toHaveLength(1)

    const result = promoteLowRisk(store, candidates, {
      currentRole: 'ceo',
      actor: 'governor:auto',
      now: T0,
    })
    expect(result.held).toEqual([])
    expect(result.promoted).toHaveLength(1)
    const decision = result.decisions[0]!
    expect(decision.decision).toBe('promoted')
    expect(decision.risk).toBe('low')
    expect(decision.stored).toBe(true)

    const promoted = result.promoted[0]!
    expect(promoted.status).toBe('verified')
    expect(promoted.promoted_by).toBe('governor:auto')
    expect(promoted.promoted_at).toBe(T0)
    expect(promoted.source_event_ids).toEqual(['evt-low'])
    expect(promoted.tags).toEqual(expect.arrayContaining(['governance']))
    expect(store.get(promoted.memory_id)).toEqual(promoted)
    expect(store.search({ text: 'verify' }).map((item) => item.memory_id)).toEqual([promoted.memory_id])
    expect(store.search({ text: 'verify', status: 'verified' })).toHaveLength(1)

    const audit = store.listAudit(promoted.memory_id)
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ action: 'promoted', actor: 'governor:auto', at: T0 })
    expect(audit[0]?.reason).toContain('low-risk auto promotion')
    expect(audit[0]?.reason).toContain('evt-low')

    const revoked = store.revoke(promoted.memory_id, { revoked_by: 'human:reviewer', reason: 'lesson superseded' })
    expect(revoked.memory_id).toBe(promoted.memory_id)
    expect(store.get(promoted.memory_id)).toBeNull()
    expect(store.search({ text: 'verify' })).toEqual([])
    expect(store.listAudit(promoted.memory_id).map((item) => item.action)).toEqual(['promoted', 'revoked'])
  })

  it('promotes project-scoped candidates only for the matching current project', () => {
    const { store } = tempStore(() => new Date(T0))
    const matching = candidate({
      memory_id: 'mem-project-match',
      scope: 'project',
      role: 'cto',
      project: 'alpha',
      content: 'Always run migration checks before deploy.',
      source_event_ids: ['evt-project-1'],
    })
    const other = candidate({
      memory_id: 'mem-project-other',
      scope: 'project',
      role: 'cto',
      project: 'beta',
      content: 'Always run smoke tests before deploy.',
      source_event_ids: ['evt-project-2'],
    })

    const result = promoteLowRisk(store, [matching, other], {
      currentRole: 'cto',
      currentProject: 'alpha',
      now: T0,
    })
    expect(result.promoted.map((item) => item.memory_id)).toEqual(['mem-project-match'])
    expect(result.held.map((item) => item.memory_id)).toEqual(['mem-project-other'])
    const heldDecision = result.decisions.find((item) => item.memory_id === 'mem-project-other')
    expect(heldDecision?.reasons.join(' ')).toContain('cross-project')
    expect(store.get('mem-project-match')?.status).toBe('verified')
    expect(store.get('mem-project-other')?.status).toBe('candidate')
    expect(store.list({ project: 'beta' }).map((item) => item.memory_id)).toEqual(['mem-project-other'])
    expect(store.getMetadata('mem-project-other')).toEqual({ project: 'beta' })
  })

  it('holds sensitive, decision-conclusion, global, role-mismatch and high-confidence-risk candidates', () => {
    const { store } = tempStore(() => new Date(T0))
    const candidates: MemoryCandidate[] = [
      candidate({
        memory_id: 'mem-secret',
        content: 'Always use api_key=sk-proj-1234567890abcdefgh when calling the API.',
        source_event_ids: ['evt-secret'],
      }),
      candidate({
        memory_id: 'mem-path',
        content: 'Always read settings from /Users/example/.ast/config.json.',
        source_event_ids: ['evt-path'],
      }),
      candidate({
        memory_id: 'mem-financial',
        content: '决定批准预算 50000 用于采购服务器。',
        source_event_ids: ['evt-fin'],
      }),
      candidate({
        memory_id: 'mem-legal',
        content: '合同条款必须经法务审核后才能签署。',
        source_event_ids: ['evt-legal'],
      }),
      candidate({
        memory_id: 'mem-business',
        content: '决定上线发布新的合作策略。',
        source_event_ids: ['evt-biz'],
      }),
      candidate({
        memory_id: 'mem-global',
        scope: 'global',
        content: 'Always keep audit logs for every run.',
        source_event_ids: ['evt-global'],
      }),
      candidate({
        memory_id: 'mem-role-mismatch',
        role: 'cto',
        content: 'Always review API boundaries before merging.',
        source_event_ids: ['evt-role'],
      }),
      candidate({
        memory_id: 'mem-declared-high',
        content: 'Always keep migration scripts idempotent.',
        risk: 'high',
        source_event_ids: ['evt-declared'],
      }),
      candidate({
        memory_id: 'mem-missing-project',
        scope: 'project',
        role: 'ceo',
        content: 'Always keep release notes in the repo.',
        source_event_ids: ['evt-noproj'],
      }),
    ]

    const result = promoteLowRisk(store, candidates, {
      currentRole: 'ceo',
      currentProject: 'alpha',
      now: T1,
    })
    expect(result.promoted).toEqual([])
    expect(result.held.map((item) => item.memory_id).sort()).toEqual(
      [
        'mem-business',
        'mem-declared-high',
        'mem-financial',
        'mem-global',
        'mem-legal',
        'mem-missing-project',
        'mem-role-mismatch',
      ].sort(),
    )
    // Sensitive candidates are rejected before storage and are absent from decisions[].entry.
    const decisionsById = new Map(result.decisions.map((item) => [item.memory_id, item]))
    expect(decisionsById.get('mem-secret')).toMatchObject({ decision: 'held', stored: false, entry: null })
    expect(decisionsById.get('mem-secret')?.reasons.join(' ')).toContain('sensitive')
    expect(decisionsById.get('mem-path')).toMatchObject({ decision: 'held', stored: false, entry: null })
    expect(decisionsById.get('mem-financial')).toMatchObject({ decision: 'held', stored: true })
    expect(decisionsById.get('mem-financial')?.reasons.join(' ')).toMatch(/financial|decision/)
    expect(decisionsById.get('mem-legal')?.reasons.join(' ')).toContain('legal')
    expect(decisionsById.get('mem-business')?.reasons.join(' ')).toMatch(/business|decision/)
    expect(decisionsById.get('mem-global')?.reasons.join(' ')).toContain('global')
    expect(decisionsById.get('mem-global')?.risk).toBe('medium')
    expect(decisionsById.get('mem-role-mismatch')?.reasons.join(' ')).toContain('role scope mismatch')
    expect(decisionsById.get('mem-declared-high')?.risk).toBe('high')
    expect(decisionsById.get('mem-missing-project')?.reasons.join(' ')).toContain('missing project')

    expect(store.list({ status: 'verified' })).toEqual([])
    expect(store.get('mem-secret')).toBeNull()
    expect(store.get('mem-path')).toBeNull()
    expect(store.get('mem-financial')?.status).toBe('candidate')
    expect(store.get('mem-financial')?.risk).toBe('high')
    expect(store.get('mem-global')?.status).toBe('candidate')
    expect(store.get('mem-missing-project')?.status).toBe('candidate')

    // Source traceability retained on held candidates.
    expect(store.get('mem-financial')?.source_event_ids).toEqual(['evt-fin'])
    // Held decisions are audited with reasons; sensitive raw values never appear in store/audit.
    const heldAudit = store.listAudit('mem-financial')
    expect(heldAudit.map((item) => item.action)).toEqual(['promotion_held'])
    expect(heldAudit[0]?.reason).toBeTruthy()
    expect(store.listAudit('mem-secret').map((item) => item.action)).toEqual(['promotion_held'])

    const persisted = JSON.stringify({
      entries: store.list({ includeExpired: true, includeRevoked: true }),
      audit: store.listAudit(),
    })
    expect(persisted).not.toContain('sk-proj-')
    expect(persisted).not.toContain('/Users/example')
  })

  it('requires locatable evidence through evaluateLowRiskPromotion', () => {
    const noEvidence = {
      ...candidate({ memory_id: 'mem-no-evidence' }),
      source_event_ids: [],
    } as MemoryCandidate
    const assessment = evaluateLowRiskPromotion(noEvidence, { currentRole: 'ceo' })
    expect(assessment.eligible).toBe(false)
    expect(assessment.reasons.join(' ')).toContain('source_event_ids')
    expect(assessment.categories).toContain('missing_evidence')

    const wrongLayer = { ...candidate({ memory_id: 'mem-l4', layer: 'L4' }) } as MemoryCandidate
    expect(evaluateLowRiskPromotion(wrongLayer, { currentRole: 'ceo' }).eligible).toBe(false)

    const wrongStatus = { ...candidate({ memory_id: 'mem-verified', status: 'verified' }) } as MemoryCandidate
    expect(evaluateLowRiskPromotion(wrongStatus, { currentRole: 'ceo' }).eligible).toBe(false)
  })

  it('never writes AGI canonical MEMORY.md or vault files', () => {
    const canonicalPath = resolve(packageRoot, '..', '..', 'agents', 'ceo', 'MEMORY.md')
    const hasCanonical = existsSync(canonicalPath)
    const canonicalBefore = hasCanonical ? readFileSync(canonicalPath) : null

    const dir = mkdtempSync(join(tmpdir(), 'ast-vault-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const vaultPath = join(dir, 'vault-note.md')
    writeFileSync(vaultPath, '# Vault note\n\nExisting content.\n', 'utf8')
    const vaultBefore = readFileSync(vaultPath)

    const { store } = tempStore(() => new Date(T0))
    const candidates = extractMemoryCandidates({
      run_id: 'run-safe',
      role: 'ceo',
      now: T0,
      events: [
        { event_id: 'evt-1', type: 'lesson', data: { content: 'Always verify contract hashes before running.' } },
        { event_id: 'evt-2', type: 'lesson', data: { content: '决定批准预算 50000 用于采购服务器。' } },
      ],
    })
    promoteLowRisk(store, candidates, { currentRole: 'ceo', now: T0 })

    if (hasCanonical) expect(readFileSync(canonicalPath).equals(canonicalBefore as Buffer)).toBe(true)
    expect(readFileSync(vaultPath).equals(vaultBefore)).toBe(true)
  })
})
