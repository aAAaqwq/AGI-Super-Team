import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type RoutingDecision, type RuntimeManifest } from '@ast/contracts'
import { createConductor, type ConductorEvent } from '../../packages/conductor/src/index.js'
import { MockExecutor } from '../../packages/executors/src/mock.js'
import { readFileSync } from 'node:fs'

const root = resolve(import.meta.dirname, '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(root, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')),
)

const tempDirs: string[] = []

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ast-execute-decision-'))
  tempDirs.push(dir)
  return join(dir, 'runs')
}

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ast-execute-decision-ws-'))
  tempDirs.push(dir)
  return dir
}

function decision(overrides: Partial<RoutingDecision> = {}): RoutingDecision {
  return {
    schemaVersion: 1,
    intent: 'internal technical documentation',
    primary: 'cto',
    supporting: [],
    team_size: 1,
    escalation_reason: null,
    confidence: 0.92,
    assumption: null,
    policy_hash: manifest.sources.policy_hash,
    ...overrides,
  }
}

async function collect(source: AsyncIterable<ConductorEvent>): Promise<ConductorEvent[]> {
  const events: ConductorEvent[] = []
  for await (const event of source) events.push(event)
  return events
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Conductor.executeDecision', () => {
  it('executes an explicit decision without routing and returns per-task full outputs and artifacts', async () => {
    const artifactSha = 'a'.repeat(64)
    const executor = new MockExecutor({
      defaultScript: {
        events: [
          { type: 'text', text: 'full working notes for the task' },
          { type: 'artifact', name: 'design.md', path: 'out/design.md', sha256: artifactSha },
        ],
        text: 'final task output',
      },
    })
    const conductor = createConductor({
      manifest,
      executor,
      runRoot: makeRoot(),
      workspace: workspace(),
    })

    const result = await conductor.executeDecision({
      decision: decision({ primary: 'cto', supporting: ['pe'], team_size: 2 }),
      goal: '整理内部技术文档',
    })

    expect(result.runId).toMatch(/^run-/)
    expect(result.routing).toMatchObject({ primary: 'cto', supporting: ['pe'], team_size: 2 })
    expect(result.children).toEqual([])
    expect(result.parentRunId).toBeUndefined()
    expect(result.summary?.status).toBe('succeeded')
    expect(result.receipt?.status).toBe('pending')
    expect(result.receipt?.agents_invoked).toEqual(expect.arrayContaining(['cto', 'pe']))
    expect(result.receipt?.parent_run_id).toBeUndefined()
    expect(result.error).toBeUndefined()
    expect(result.tasks).toHaveLength(2)
    for (const task of result.tasks) {
      expect(task.status).toBe('succeeded')
      expect(task.text).toBe('final task output')
    }
    const ctoTask = result.tasks.find((task) => task.role === 'cto')
    expect(ctoTask?.artifacts).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'design.md', path: 'out/design.md', sha256: artifactSha })]),
    )

    const events = await collect(conductor.events(result.runId))
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['routing', 'plan', 'task.status', 'text', 'artifact', 'receipt']),
    )
    const routing = events.find((event) => event.type === 'routing')
    expect(routing).toMatchObject({ message: expect.stringContaining('Delegated to cto') })
    expect(events[events.length - 1]).toMatchObject({ type: 'receipt', state: 'done' })
  })

  it('records parent_run_id on child receipts and forwards events to an observer', async () => {
    const executor = new MockExecutor({ defaultScript: { events: [{ type: 'text', text: 'child output' }], text: 'child output' } })
    const conductor = createConductor({
      manifest,
      executor,
      runRoot: makeRoot(),
      workspace: workspace(),
    })
    const seen: ConductorEvent[] = []

    const result = await conductor.executeDecision({
      runId: 'run-child-fixed',
      decision: decision(),
      goal: '实现接口',
      parentRunId: 'run-parent-turn',
      onEvent: (event) => seen.push(event),
    })

    expect(result.runId).toBe('run-child-fixed')
    expect(result.parentRunId).toBe('run-parent-turn')
    expect(result.receipt?.parent_run_id).toBe('run-parent-turn')
    expect((await conductor.getReceipt(result.runId))?.parent_run_id).toBe('run-parent-turn')
    expect(seen.map((event) => event.type)).toEqual(
      expect.arrayContaining(['routing', 'plan', 'task.status', 'text', 'receipt']),
    )
    const storedRouting = (await collect(conductor.events(result.runId))).find((event) => event.type === 'routing')
    expect(storedRouting).toMatchObject({ parentRunId: 'run-parent-turn' })
  })

  it('auto-adds Governor via assembler review triggers for risky briefs', async () => {
    const executor = new MockExecutor({ defaultScript: { text: 'deliverable' } })
    const conductor = createConductor({
      manifest,
      executor,
      runRoot: makeRoot(),
      workspace: workspace(),
    })

    const result = await conductor.executeDecision({
      decision: decision({ primary: 'cto' }),
      goal: '写发布上线检查清单并完成交付',
    })

    expect(result.plan?.governor_review.required).toBe(true)
    expect(result.plan?.governor_review.added).toBe(true)
    expect(result.tasks.map((task) => task.role)).toEqual(expect.arrayContaining(['cto', 'governor']))
    expect(result.receipt?.agents_invoked).toEqual(expect.arrayContaining(['cto', 'governor']))
    expect(result.summary?.status).toBe('succeeded')
    expect(result.receipt?.status).toBe('pending')
  })

  it('returns structured failure results instead of throwing for failed tasks', async () => {
    const executor = new MockExecutor({
      scripts: {
        cto: { error: { code: 'AST_EXECUTOR_FAILED', message: 'cto crashed' } },
      },
    })
    const conductor = createConductor({
      manifest,
      executor,
      runRoot: makeRoot(),
      workspace: workspace(),
    })

    const result = await conductor.executeDecision({
      decision: decision(),
      goal: '整理文档',
      parentRunId: 'run-parent',
    })

    expect(result.summary?.status).toBe('failed')
    expect(result.receipt?.status).toBe('failed')
    expect(result.receipt?.error).toEqual({ code: 'AST_EXECUTOR_FAILED', message: 'cto crashed' })
    expect(result.receipt?.parent_run_id).toBe('run-parent')
    expect(result.error).toMatchObject({ code: 'AST_EXECUTOR_FAILED', message: 'cto crashed' })
    expect(result.tasks[0]).toMatchObject({
      role: 'cto',
      status: 'failed',
      error: { code: 'AST_EXECUTOR_FAILED', message: 'cto crashed' },
    })

    const events = await collect(conductor.events(result.runId))
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'error', code: 'AST_EXECUTOR_FAILED', state: 'failed' }),
    )
    expect(events[events.length - 1]).toMatchObject({ type: 'receipt', state: 'failed' })
  })

  it('records a failed receipt on pre-scheduler validation errors without throwing', async () => {
    const executor = new MockExecutor({ defaultScript: { text: 'unused' } })
    const conductor = createConductor({
      manifest,
      executor,
      runRoot: makeRoot(),
      workspace: workspace(),
    })

    const invalidDecision = decision({ primary: 'wizard' })
    const result = await conductor.executeDecision({ decision: invalidDecision, goal: '整理文档' })
    expect(result.receipt?.status).toBe('failed')
    expect(result.error?.code).toBe('AST_UNKNOWN_ROLE')
    expect(result.tasks).toEqual([])
    expect(result.summary).toBeUndefined()

    await expect(conductor.executeDecision({ decision: invalidDecision, goal: '   ' })).rejects.toMatchObject({
      code: 'AST_SCHEMA_INVALID',
    })
  })

  it('accepts an executor override and keeps decision results contract-pure with children=[]', async () => {
    const defaultExecutor = new MockExecutor({ defaultScript: { text: 'default' } })
    const overrideExecutor = new MockExecutor({ defaultScript: { text: 'override' } })
    const conductor = createConductor({
      manifest,
      executor: defaultExecutor,
      runRoot: makeRoot(),
      workspace: workspace(),
    })

    const decisionResult = await conductor.executeDecision({
      decision: decision(),
      goal: '整理文档',
      executor: overrideExecutor,
    })
    expect(decisionResult.tasks[0]?.text).toBe('override')
    expect(overrideExecutor.stats.sessionsCreated).toBe(1)
    expect(defaultExecutor.stats.sessionsCreated).toBe(0)
    expect(decisionResult.children).toEqual([])
    expect(decisionResult.receipt).not.toHaveProperty('children')
    expect(decisionResult.receipt).not.toHaveProperty('parent_run_id')
    expect(decisionResult.receipt).not.toHaveProperty('cancelled')
  })
})
