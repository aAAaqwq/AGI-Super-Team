import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { parseRuntimeManifest, type Receipt } from '@ast/contracts'
import {
  RUN_STATE_ERROR_CODES,
  RunTransitionError,
  assertTransition,
  canTransition,
  createRun,
  isTerminalState,
  reduceRun,
  replayRun,
  transition,
  type RunEvent,
  type RunRecord,
} from '../packages/conductor/src/run/state.js'
import {
  buildReceipt,
  validateReceipt,
  type ReceiptBuildInput,
} from '../packages/conductor/src/run/receipt.js'
import {
  RunStore,
  RunStoreError,
  type RunStoreEventInput,
} from '../packages/conductor/src/run/store.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifestPath = resolve(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const manifest = parseRuntimeManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))

const CONTRACT_HASH = manifest.contract_hash
const POLICY_HASH = 'e'.repeat(64)
const SKILL_HASH = 'f'.repeat(64)
const ARTIFACT_HASH = '1'.repeat(64)

const T0 = '2026-12-23T10:00:00.000Z'
const T1 = '2026-12-23T10:01:00.000Z'
const T2 = '2026-12-23T10:02:00.000Z'
const T3 = '2026-12-23T10:03:00.000Z'
const T4 = '2026-12-23T10:04:00.000Z'
const T5 = '2026-12-23T10:05:00.000Z'

function expectCode(action: () => unknown, code: string): void {
  try {
    action()
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code)
    return
  }
  throw new Error(`Expected error code ${code}, but no error was thrown`)
}

function baseReceiptInput(overrides: Partial<ReceiptBuildInput> = {}): ReceiptBuildInput {
  return {
    run_id: 'run-1',
    task_id: 'task-1',
    status: 'pending',
    contract_hash: CONTRACT_HASH,
    policy_hash: POLICY_HASH,
    receipt_id: 'receipt-1',
    created_at: T0,
    ...overrides,
  }
}

function verifiedReceiptInput(overrides: Partial<ReceiptBuildInput> = {}): ReceiptBuildInput {
  return baseReceiptInput({
    status: 'verified',
    completed_at: T1,
    skill_refs: [{ skill_id: 'architecture-decision', sha256: SKILL_HASH }],
    agents_invoked: ['cto'],
    skills_invoked: [{ skill_id: 'architecture-decision', sha256: SKILL_HASH }],
    artifacts: [{ name: 'design.md', path: 'out/design.md', sha256: ARTIFACT_HASH }],
    evidence: [{ kind: 'review', description: 'Architecture review completed' }],
    governor: { decision: 'approve', reviewer: 'governor', rationale: 'Evidence is sufficient' },
    approvals: [{ action: 'publish', granted: true, approver: 'human' }],
    verification: { checks: [{ name: 'contract-check', passed: true }], verified_by: 'governor' },
    ...overrides,
  })
}

describe('run state machine', () => {
  it('walks the happy path created -> routed -> planned -> running -> review -> done', () => {
    const created = createRun('run-1', { at: T0 })
    expect(created).toMatchObject({ run_id: 'run-1', state: 'created', created_at: T0, updated_at: T0 })
    expect(created.events).toHaveLength(1)
    expect(created.events[0]).toMatchObject({ seq: 1, type: 'run_created', state: 'created', at: T0 })
    expect(isTerminalState(created.state)).toBe(false)

    const routed = transition(created, 'routed', {
      at: T1,
      event: { type: 'routing', message: 'Routed to CTO', data: { primary: 'cto' } },
    })
    expect(routed.state).toBe('routed')
    expect(routed.updated_at).toBe(T1)
    expect(routed.events[1]).toMatchObject({
      seq: 2,
      type: 'routing',
      state: 'routed',
      at: T1,
      message: 'Routed to CTO',
      data: { primary: 'cto' },
    })
    // Immutability: earlier records are untouched.
    expect(created.state).toBe('created')
    expect(created.events).toHaveLength(1)

    const planned = transition(routed, 'planned', { at: T2 })
    const running = transition(planned, 'running', { at: T3 })
    const review = transition(running, 'review', { at: T4 })
    const done = transition(review, 'done', { at: T5 })
    expect(done.state).toBe('done')
    expect(done.created_at).toBe(T0)
    expect(done.updated_at).toBe(T5)
    expect(done.events.map((event) => event.state)).toEqual([
      'created',
      'routed',
      'planned',
      'running',
      'review',
      'done',
    ])
    expect(done.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6])
    expect(isTerminalState(done.state)).toBe(true)
  })

  it('allows failure from an active state and treats failed as terminal', () => {
    const running = transition(transition(transition(createRun('run-2', { at: T0 }), 'routed', { at: T1 }), 'planned', { at: T2 }), 'running', { at: T3 })
    const failed = transition(running, 'failed', { at: T4, event: { type: 'error', message: 'Executor crashed' } })
    expect(failed.state).toBe('failed')
    expect(isTerminalState(failed.state)).toBe(true)
    expect(failed.events[failed.events.length - 1]).toMatchObject({ state: 'failed', message: 'Executor crashed' })
  })

  it('rejects illegal and skipped transitions with AST_RUN_INVALID_TRANSITION', () => {
    const created = createRun('run-3', { at: T0 })
    expect(canTransition('created', 'routed')).toBe(true)
    expect(canTransition('created', 'failed')).toBe(true)
    expect(canTransition('created', 'planned')).toBe(false)
    expect(canTransition('created', 'created')).toBe(false)
    expect(canTransition('done', 'failed')).toBe(false)
    expect(canTransition('failed', 'done')).toBe(false)

    for (const target of ['planned', 'running', 'review', 'done'] as const) {
      expectCode(() => transition(created, target), RUN_STATE_ERROR_CODES.AST_RUN_INVALID_TRANSITION)
    }
    expectCode(() => assertTransition('created', 'done'), RUN_STATE_ERROR_CODES.AST_RUN_INVALID_TRANSITION)

    try {
      transition(created, 'done', { at: T1 })
      throw new Error('expected transition to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(RunTransitionError)
      const transitionError = error as RunTransitionError
      expect(transitionError.code).toBe(RUN_STATE_ERROR_CODES.AST_RUN_INVALID_TRANSITION)
      expect(transitionError.from).toBe('created')
      expect(transitionError.to).toBe('done')
      expect(transitionError.runId).toBe('run-3')
    }

    const done = transition(
      transition(
        transition(
          transition(transition(createRun('run-4', { at: T0 }), 'routed', { at: T1 }), 'planned', { at: T2 }),
          'running',
          { at: T3 },
        ),
        'review',
        { at: T4 },
      ),
      'done',
      { at: T5 },
    )
    expectCode(() => transition(done, 'routed'), RUN_STATE_ERROR_CODES.AST_RUN_INVALID_TRANSITION)
  })

  it('attaches events/timestamps through the reducer', () => {
    const created = createRun('run-5', { at: T0 })
    const withEvent = reduceRun(created, {
      type: 'event',
      at: T1,
      event: { type: 'tool', message: 'Read spec', data: { tool: 'read-file' } },
    })
    expect(withEvent.state).toBe('created')
    expect(withEvent.events).toHaveLength(2)
    expect(withEvent.events[1]).toMatchObject({ seq: 2, type: 'tool', state: 'created', at: T1 })

    const routed = reduceRun(withEvent, { type: 'transition', to: 'routed', at: T2 })
    expect(routed.state).toBe('routed')
    expect(routed.events[2]).toMatchObject({ seq: 3, type: 'state_transition', state: 'routed', at: T2 })
    expect(withEvent.state).toBe('created')
  })

  it('replays events and rejects illegal or gapped logs', () => {
    const doneEvents: RunEvent[] = [
      { seq: 1, type: 'run_created', at: T0, state: 'created' },
      { seq: 2, type: 'routing', at: T1, state: 'routed' },
      { seq: 3, type: 'state_transition', at: T2, state: 'planned' },
      { seq: 4, type: 'state_transition', at: T3, state: 'running' },
      { seq: 5, type: 'state_transition', at: T4, state: 'review' },
      { seq: 6, type: 'state_transition', at: T5, state: 'done' },
    ]
    const replayed: RunRecord = replayRun('run-6', doneEvents)
    expect(replayed.state).toBe('done')
    expect(replayed.created_at).toBe(T0)
    expect(replayed.updated_at).toBe(T5)

    expectCode(
      () =>
        replayRun('run-7', [
          { seq: 1, type: 'run_created', at: T0, state: 'created' },
          { seq: 2, type: 'skip', at: T1, state: 'done' },
        ]),
      RUN_STATE_ERROR_CODES.AST_RUN_INVALID_TRANSITION,
    )
    expectCode(() => replayRun('run-7', [{ seq: 2, type: 'bad-seq', at: T0, state: 'created' }]), 'AST_SCHEMA_INVALID')
    expectCode(() => replayRun('run-7', []), 'AST_SCHEMA_INVALID')
  })
})

describe('receipt build/validate', () => {
  it('builds a pending receipt with structural defaults and no invented evidence', () => {
    const receipt = buildReceipt(baseReceiptInput())
    expect(receipt.schemaVersion).toBe(1)
    expect(receipt.status).toBe('pending')
    expect(receipt.task_id).toBe('task-1')
    expect(receipt.skill_refs).toEqual([])
    expect(receipt.agents_invoked).toEqual([])
    expect(receipt.skills_invoked).toEqual([])
    expect(receipt.artifacts).toEqual([])
    expect(receipt.evidence).toEqual([])
    expect(receipt.approvals).toEqual([])
    expect(receipt.extension_manifest).toEqual([])
    expect(receipt.governor).toBeUndefined()
    expect(receipt.verification).toBeUndefined()
    expect(receipt.completed_at).toBeUndefined()
    expect(validateReceipt(receipt)).toEqual(receipt)
  })

  it('builds and validates a complete verified receipt', () => {
    const receipt = buildReceipt(verifiedReceiptInput())
    expect(receipt.status).toBe('verified')
    expect(receipt.contract_hash).toBe(CONTRACT_HASH)
    expect(receipt.skills_invoked).toEqual([{ skill_id: 'architecture-decision', sha256: SKILL_HASH }])
    expect(receipt.evidence).toHaveLength(1)
    expect(receipt.verification?.checks[0]?.passed).toBe(true)
    expect(receipt.completed_at).toBe(T1)
    expect(validateReceipt(receipt)).toEqual(receipt)
  })

  it('rejects incomplete verified receipts with AST_RECEIPT_INCOMPLETE', () => {
    expectCode(
      () => buildReceipt(verifiedReceiptInput({ evidence: [] })),
      'AST_RECEIPT_INCOMPLETE',
    )
    expectCode(
      () => {
        const input = verifiedReceiptInput()
        const { verification: _verification, ...withoutVerification } = input
        return buildReceipt(withoutVerification)
      },
      'AST_RECEIPT_INCOMPLETE',
    )
    expectCode(
      () => buildReceipt(verifiedReceiptInput({ verification: { checks: [] } })),
      'AST_RECEIPT_INCOMPLETE',
    )
    expectCode(
      () =>
        buildReceipt(
          verifiedReceiptInput({ verification: { checks: [{ name: 'review', passed: false }] } }),
        ),
      'AST_RECEIPT_INCOMPLETE',
    )
    expectCode(
      () =>
        buildReceipt(
          verifiedReceiptInput({ error: { code: 'AST_POLICY_DENIED', message: 'Not allowed' } }),
        ),
      'AST_RECEIPT_INCOMPLETE',
    )
    expectCode(
      () => buildReceipt(verifiedReceiptInput({ governor: { decision: 'reject', reviewer: 'governor' } })),
      'AST_RECEIPT_INCOMPLETE',
    )
  })

  it('rejects incomplete failed receipts and accepts failed receipts with an error', () => {
    expectCode(
      () => buildReceipt(baseReceiptInput({ status: 'failed' })),
      'AST_RECEIPT_INCOMPLETE',
    )
    const failed = buildReceipt(
      baseReceiptInput({
        status: 'failed',
        completed_at: T1,
        error: { code: 'AST_POLICY_DENIED', message: 'Tool call was not allowed' },
      }),
    )
    expect(failed.status).toBe('failed')
    expect(failed.error).toEqual({ code: 'AST_POLICY_DENIED', message: 'Tool call was not allowed' })

    // Raw object validated too, not only built receipts.
    const raw = {
      ...baseReceiptInput({ status: 'failed' }),
      schemaVersion: 1,
      skill_refs: [],
      agents_invoked: [],
      skills_invoked: [],
      artifacts: [],
      evidence: [],
      approvals: [],
      extension_manifest: [],
    }
    expectCode(() => validateReceipt(raw), 'AST_RECEIPT_INCOMPLETE')
  })

  it('rejects invalid statuses, missing fields, bad hashes and unknown fields strictly', () => {
    const pending = buildReceipt(baseReceiptInput())
    expectCode(
      () => validateReceipt({ ...pending, status: 'done' }),
      'AST_SCHEMA_INVALID',
    )
    expectCode(
      () => validateReceipt({ ...pending, unexpected: true }),
      'AST_SCHEMA_INVALID',
    )
    expectCode(
      () => validateReceipt({ ...pending, contract_hash: 'not-a-hash' }),
      'AST_SCHEMA_INVALID',
    )
    expectCode(
      () => buildReceipt(baseReceiptInput({ status: 'done' as ReceiptBuildInput['status'] })),
      'AST_SCHEMA_INVALID',
    )
    expectCode(
      () =>
        buildReceipt(
          baseReceiptInput({
            status: 'failed',
            error: { code: 'NOT_AST', message: 'bad code' },
          }),
        ),
      'AST_SCHEMA_INVALID',
    )
  })

  it('does not invent evidence or verification for verified status', () => {
    // Building a verified receipt with neither evidence nor checks must throw, not backfill.
    expectCode(
      () =>
        buildReceipt(
          baseReceiptInput({
            status: 'verified',
            agents_invoked: ['cto'],
          }),
        ),
      'AST_RECEIPT_INCOMPLETE',
    )
  })
})

describe('RunStore append-only filesystem store', () => {
  const tempDirs: string[] = []

  function makeStoreRoot(): { base: string; root: string } {
    const base = mkdtempSync(join(tmpdir(), 'ast-run-store-'))
    tempDirs.push(base)
    return { base, root: join(base, 'runs') }
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('appends events as JSONL without overwriting, and loads/replays them', () => {
    const { root } = makeStoreRoot()
    const store = new RunStore(root, { clock: () => new Date(T0) })

    const first = store.appendEvent('run-a', { type: 'run_created', state: 'created' })
    expect(first).toEqual({ seq: 1, type: 'run_created', at: T0, state: 'created' })

    const second = store.appendEvent('run-a', {
      type: 'routing',
      state: 'routed',
      message: 'Routed to CTO',
      data: { primary: 'cto' },
    })
    expect(second).toMatchObject({ seq: 2, type: 'routing', state: 'routed', message: 'Routed to CTO' })

    const rawAfterTwo = readFileSync(store.eventsPath('run-a'), 'utf8')
    expect(rawAfterTwo.trim().split('\n')).toHaveLength(2)

    const third = store.appendEvent('run-a', { type: 'tool', at: T1, data: { tool: 'read-file' } })
    expect(third).toMatchObject({ seq: 3, type: 'tool', state: 'routed', at: T1 })

    const rawAfterThree = readFileSync(store.eventsPath('run-a'), 'utf8')
    expect(rawAfterThree.startsWith(rawAfterTwo)).toBe(true)
    expect(rawAfterThree.trim().split('\n')).toHaveLength(3)

    // Reopen from disk: events survive and state is reconstructed via the state machine.
    const reloaded = new RunStore(root)
    const loaded = reloaded.load('run-a')
    expect(loaded.events).toHaveLength(3)
    expect(loaded.events.map((event) => event.seq)).toEqual([1, 2, 3])
    expect(loaded.receipt).toBeNull()

    const shown = reloaded.show('run-a')
    expect(shown.state).toBe('routed')
    expect(shown.events).toHaveLength(3)
    expect(reloaded.list()).toEqual([
      { run_id: 'run-a', state: 'routed', event_count: 3, receipt_status: null },
    ])
  })

  it('rejects illegal state transitions on append and leaves the event log untouched', () => {
    const { root } = makeStoreRoot()
    const store = new RunStore(root)
    store.appendEvent('run-illegal', { type: 'run_created', state: 'created' })
    const before = readFileSync(store.eventsPath('run-illegal'), 'utf8')

    expectCode(
      () => store.appendEvent('run-illegal', { type: 'bad', state: 'done' }),
      RUN_STATE_ERROR_CODES.AST_RUN_INVALID_TRANSITION,
    )
    expect(readFileSync(store.eventsPath('run-illegal'), 'utf8')).toBe(before)

    const freshStore = new RunStore(join(root, '..', 'runs-2'))
    expectCode(
      () => freshStore.appendEvent('run-fresh', { type: 'bad', state: 'done' }),
      RUN_STATE_ERROR_CODES.AST_RUN_INVALID_TRANSITION,
    )
    expect(existsSync(freshStore.eventsPath('run-fresh'))).toBe(false)
  })

  it('writes receipts atomically, replaces them, validates before persisting, and rejects mismatches', () => {
    const { root } = makeStoreRoot()
    const store = new RunStore(root)
    store.appendEvent('run-r', { type: 'run_created', state: 'created' })

    const pending = buildReceipt(baseReceiptInput({ run_id: 'run-r', receipt_id: 'receipt-r' }))
    const written = store.writeReceipt('run-r', pending)
    expect(written).toEqual(pending)
    expect(store.load('run-r').receipt).toEqual(pending)
    expect(store.list()).toEqual([
      { run_id: 'run-r', state: 'created', event_count: 1, receipt_status: 'pending' },
    ])
    expect(readdirSync(store.runDir('run-r')).filter((name) => name.endsWith('.tmp'))).toEqual([])

    const verified = buildReceipt(
      verifiedReceiptInput({ run_id: 'run-r', receipt_id: 'receipt-r' }),
    )
    store.writeReceipt('run-r', verified)
    const updated = store.load('run-r')
    expect(updated.receipt?.status).toBe('verified')
    expect(updated.receipt?.evidence).toHaveLength(1)
    expect(readdirSync(store.runDir('run-r')).filter((name) => name.endsWith('.tmp'))).toEqual([])
    expect(store.show('run-r').receipt?.status).toBe('verified')

    // Invalid receipts are rejected before touching the persisted receipt.
    const invalidRaw = { ...verified, status: 'verified', evidence: [] } as unknown as Receipt
    expectCode(() => store.writeReceipt('run-r', invalidRaw), 'AST_RECEIPT_INCOMPLETE')
    expect(store.load('run-r').receipt?.evidence).toHaveLength(1)

    const otherRunReceipt = buildReceipt(baseReceiptInput({ run_id: 'run-other' }))
    expectCode(() => store.writeReceipt('run-r', otherRunReceipt), 'AST_SCHEMA_INVALID')
  })

  it('supports receipt-only runs in load/show/list and reports missing runs', () => {
    const { root } = makeStoreRoot()
    const store = new RunStore(root)
    const receipt = buildReceipt(baseReceiptInput({ run_id: 'run-zombie' }))
    store.writeReceipt('run-zombie', receipt)

    expect(store.load('run-zombie').events).toEqual([])
    expect(store.show('run-zombie')).toMatchObject({ run_id: 'run-zombie', state: 'created' })
    expect(store.list()).toEqual([
      { run_id: 'run-zombie', state: 'created', event_count: 0, receipt_status: 'pending' },
    ])

    expectCode(() => store.load('does-not-exist'), 'AST_RUN_NOT_FOUND')
    expectCode(() => store.show('does-not-exist'), 'AST_RUN_NOT_FOUND')
    let missingError: unknown
    try {
      store.load('does-not-exist')
    } catch (error) {
      missingError = error
    }
    expect(missingError).toBeInstanceOf(RunStoreError)
  })

  it('keeps multiple runs isolated and lists them deterministically', () => {
    const { root } = makeStoreRoot()
    const store = new RunStore(root)
    store.appendEvent('run-b', { type: 'run_created', state: 'created' })
    store.appendEvent('run-b', { type: 'routing', state: 'routed' })
    store.appendEvent('run-a', { type: 'run_created', state: 'created' })
    const summaryB: RunStoreEventInput = { type: 'tool' }
    store.appendEvent('run-b', summaryB)

    const summaries = store.list()
    expect(summaries.map((entry) => entry.run_id)).toEqual(['run-a', 'run-b'])
    expect(summaries[0]).toMatchObject({ run_id: 'run-a', state: 'created', event_count: 1 })
    expect(summaries[1]).toMatchObject({ run_id: 'run-b', state: 'routed', event_count: 3 })
    expect(store.show('run-a').events).toHaveLength(1)
    expect(store.show('run-b').events).toHaveLength(3)
  })

  it('rejects path traversal / unsafe run ids and never creates files outside runRoot', () => {
    const { base, root } = makeStoreRoot()
    const store = new RunStore(root)
    const receipt = buildReceipt(baseReceiptInput({ run_id: 'run-safe' }))

    const badIds = ['../escape', 'a/b', 'a\\b', '/etc/passwd', '..', '.', '', 'C:evil', 'run with space', 'run\nid']
    for (const badId of badIds) {
      expectCode(() => store.appendEvent(badId, { type: 'x' }), 'AST_ABSOLUTE_PATH_FORBIDDEN')
      expectCode(() => store.writeReceipt(badId, receipt), 'AST_ABSOLUTE_PATH_FORBIDDEN')
      expectCode(() => store.runDir(badId), 'AST_ABSOLUTE_PATH_FORBIDDEN')
      expectCode(() => store.eventsPath(badId), 'AST_ABSOLUTE_PATH_FORBIDDEN')
      expectCode(() => store.receiptPath(badId), 'AST_ABSOLUTE_PATH_FORBIDDEN')
    }

    store.appendEvent('run-safe', { type: 'run_created', state: 'created' })
    store.writeReceipt('run-safe', receipt)
    expect(existsSync(join(base, 'escape'))).toBe(false)
    expect(readdirSync(base)).toEqual(['runs'])
    expect(readdirSync(root)).toEqual(['run-safe'])
  })

  it('rejects protected runRoot locations such as .git metadata', () => {
    const { base } = makeStoreRoot()
    expectCode(() => new RunStore(join(base, '.git')), 'AST_ABSOLUTE_PATH_FORBIDDEN')
    expectCode(() => new RunStore(join(base, '.obsidian')), 'AST_ABSOLUTE_PATH_FORBIDDEN')
  })
})
