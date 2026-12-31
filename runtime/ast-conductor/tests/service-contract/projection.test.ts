import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { afterEach, describe, expect, it } from 'vitest'
import * as rootContracts from '@ast/contracts'
import {
  PublicRunEventSchema,
  PublicRunTerminalSchema,
  TurnSubmitBodySchema,
  TurnSubmitMetadataSchema,
} from '@ast/contracts/service'
import { DSH_SESSION_ERROR_CODES, DshSessionError } from '../../packages/runtime-dsh/src/session.js'
import type { AstModelConfig } from '../../packages/runtime-dsh/src/provider-config.js'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'
import { createConductor, type ChatTurnEvent, type Conductor } from '../../packages/conductor/src/index.js'
import { MockExecutor } from '../../packages/executors/src/mock.js'
import { projectTurnEvent, projectTurnTerminal } from '../../packages/runtime-service/src/turns/project-event.js'
import { callAstDelegate, createFakeDshRuntime, type FakeDshRuntime } from '../helpers/fake-dsh.js'

const root = resolve(import.meta.dirname, '..', '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(root, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')),
)

const modelConfig: AstModelConfig = {
  baseURL: 'http://127.0.0.1:9/v1',
  apiKeyEnv: 'FAKE_API_KEY',
  defaultModel: 'fake-model',
}

const tempDirs: string[] = []
const conductors: Conductor[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeHarness(runtime: FakeDshRuntime): { conductor: Conductor; runRoot: string; workspace: string } {
  const workspace = tempDir('ast-service-ws-')
  const runRoot = join(tempDir('ast-service-runs-'), 'runs')
  const conductor = createConductor({
    manifest,
    executor: new MockExecutor({ defaultScript: { text: 'unused' } }),
    runRoot,
    workspace,
    chat: {
      dsh: { modelConfig, sessionFactory: runtime.factory, initProfile: false },
      idleTtlMs: 0,
      delegateServer: { port: 0 },
    },
  })
  conductors.push(conductor)
  return { conductor, runRoot, workspace }
}

async function collect(source: AsyncIterable<ChatTurnEvent>): Promise<ChatTurnEvent[]> {
  const events: ChatTurnEvent[] = []
  for await (const event of source) events.push(event)
  return events
}

async function runTurn(conductor: Conductor, input: Parameters<Conductor['chatTurn']>[0]): Promise<{
  readonly result: Awaited<ReturnType<Conductor['chatTurn']>['result']>
  readonly events: ChatTurnEvent[]
}> {
  const handle = conductor.chatTurn(input)
  const eventsPromise = collect(handle.events)
  const result = await handle.result
  return { result, events: await eventsPromise }
}

async function runTurnOutcome(conductor: Conductor, input: Parameters<Conductor['chatTurn']>[0]): Promise<
  | { readonly ok: true; readonly result: Awaited<ReturnType<Conductor['chatTurn']>['result']>; readonly events: ChatTurnEvent[] }
  | { readonly ok: false; readonly error: unknown; readonly events: ChatTurnEvent[] }
> {
  const handle = conductor.chatTurn(input)
  const eventsPromise = collect(handle.events)
  const outcome = await handle.result.then(
    (result) => ({ ok: true as const, result }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  return { ...outcome, events: await eventsPromise }
}

function projectAll(events: ReadonlyArray<ChatTurnEvent>) {
  return events.flatMap((event) => {
    const projected = projectTurnEvent(event)
    return projected === null ? [] : [projected]
  })
}

afterEach(async () => {
  try {
    await Promise.all(conductors.splice(0).map((conductor) => conductor.shutdown()))
  } finally {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  }
})

describe('@ast/contracts/service turn.submit', () => {
  it('accepts only the public body fields, preserves message text, and rejects privileged fields', () => {
    const message = '  keep leading/trailing whitespace\nand newlines  '
    const parsed = TurnSubmitBodySchema.parse({
      workspaceId: 'ws-1',
      message,
      chatId: 'chat-1',
      role: 'ceo',
      model: 'fake-model',
    })
    expect(parsed.message).toBe(message)
    expect(TurnSubmitBodySchema.safeParse({ workspaceId: 'ws-1', message }).success).toBe(true)
    expect(TurnSubmitBodySchema.safeParse({ workspaceId: 'ws-1', message: ' \n\t ' }).success).toBe(false)

    for (const forbidden of [
      { clientId: 'spoofed' },
      { actor: 'admin' },
      { projectId: 'other-project' },
      { permissionMode: 'danger-full-access' },
      { workspacePath: '/Users/test-fixture/private-project' },
      { path: '../outside' },
      { requestId: 'req-body' },
      { idempotencyKey: 'idem-body' },
    ]) {
      expect(TurnSubmitBodySchema.safeParse({ workspaceId: 'ws-1', message: 'hello', ...forbidden }).success).toBe(false)
    }
  })

  it('keeps requestId/idempotencyKey in separate strict metadata', () => {
    expect(TurnSubmitMetadataSchema.parse({ requestId: 'req-1', idempotencyKey: 'idem-1' })).toEqual({
      requestId: 'req-1',
      idempotencyKey: 'idem-1',
    })
    const valid = { requestId: 'req-1', idempotencyKey: 'idem-1' }
    for (const invalid of [{}, { requestId: 'req' }, { idempotencyKey: 'key' },
      { ...valid, requestId: ' ' }, { ...valid, idempotencyKey: ' ' }, { ...valid, workspaceId: 'ws' }]) {
      expect(TurnSubmitMetadataSchema.safeParse(invalid).success).toBe(false)
    }
  })
})

describe('public per-run projection', () => {
  it('projects a successful real turn with whitelisting, monotonic seq, and no inferred verified status', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    const secrets = {
      user: 'SECRET_USER_MESSAGE_9f3a',
      toolInput: 'SECRET_TOOL_INPUT_4c1d',
      toolOutput: 'SECRET_TOOL_OUTPUT_7e2b',
      toolError: 'SECRET_TOOL_ERROR_1a2b',
      artifactPath: 'SECRET_ARTIFACT_PATH_3d5e',
      artifactDescription: 'SECRET_ARTIFACT_DESCRIPTION_6f7a',
    }
    runtime.setBehavior('ceo', ({ input, emit }) => {
      emit({
        type: 'tool',
        name: 'shell',
        phase: 'start',
        input: { apiKey: secrets.toolInput, path: '/Users/test-fixture/private/secret.txt' },
        output: secrets.toolOutput,
        error: secrets.toolError,
      })
      emit({
        type: 'artifact',
        name: 'design.md',
        path: `/Users/test-fixture/private/${secrets.artifactPath}.txt`,
        sha256: 'a'.repeat(64),
        description: secrets.artifactDescription,
      })
      emit({ type: 'text', text: 'assistant reply' })
      return { text: 'final answer' }
    })

    const { result, events } = await runTurn(harness.conductor, {
      chatId: 'chat-normal',
      message: `Please help ${secrets.user}`,
    })
    expect(result.status).toBe('succeeded')
    expect(result.receipt.status).toBe('pending')

    const projected = projectAll(events)
    expect(projected.length).toBeGreaterThan(0)
    for (const event of projected) PublicRunEventSchema.parse(event)
    expect(projected.every((event) => event.runId === result.runId)).toBe(true)
    expect(projected.map((event) => event.seq)).toEqual([...projected.map((event) => event.seq)].sort((a, b) => a - b))
    expect(new Set(projected.map((event) => event.seq)).size).toBe(projected.length)

    const started = projected.find((event) => event.type === 'turn.started')
    expect(started).toMatchObject({ chatId: 'chat-normal', role: 'ceo', status: 'running' })
    expect(started).not.toHaveProperty('userMessage')
    expect(started).not.toHaveProperty('message')

    const tool = projected.find((event) => event.type === 'tool')
    expect(tool).toMatchObject({ name: 'shell', phase: 'start', role: 'ceo' })
    expect(tool).not.toHaveProperty('input')
    expect(tool).not.toHaveProperty('output')
    expect(tool).not.toHaveProperty('error')

    const artifact = projected.find((event) => event.type === 'artifact')
    expect(artifact).toMatchObject({ name: 'design.md', sha256: 'a'.repeat(64) })
    expect(artifact).not.toHaveProperty('path')
    expect(artifact).not.toHaveProperty('description')

    const text = projected.find((event) => event.type === 'text')
    expect(text).toMatchObject({ role: 'ceo', text: 'assistant reply' })

    const receiptEvent = events.at(-1)!
    expect(receiptEvent.type).toBe('receipt')
    const terminal = projectTurnTerminal(receiptEvent)
    expect(terminal).not.toBeNull()
    PublicRunTerminalSchema.parse(terminal)
    expect(terminal).toMatchObject({
      runId: result.runId,
      seq: receiptEvent.seq,
      status: 'succeeded',
      receiptStatus: 'pending',
    })
    expect(terminal).not.toHaveProperty('verified')
    if (terminal !== null) expect(terminal.receiptStatus).not.toBe('verified')

    const serialized = JSON.stringify({ projected, terminal })
    for (const secret of Object.values(secrets)) expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain('/Users/test-fixture/private')
  })

  it('projects a real failed turn with a safe error category and no upstream error detail', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    const upstream = 'SECRET_UPSTREAM_ERROR_52ac /private/path/token=abc123'
    runtime.onStart = () => {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_RESUME_FAILED, upstream, {
        details: { secret: 'SECRET_UPSTREAM_DETAIL_88be', stack: 'Error: SECRET_STACK_91df\n    at leak' },
      })
    }

    const outcome = await runTurnOutcome(harness.conductor, { chatId: 'chat-fail', message: 'fail now' })
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.error).toMatchObject({ code: 'AST_DSH_RESUME_FAILED' })

    const projected = projectAll(outcome.events)
    for (const event of projected) PublicRunEventSchema.parse(event)
    const errorEvent = projected.find((event) => event.type === 'error')
    expect(errorEvent).toMatchObject({
      status: 'failed',
      error: { category: 'unavailable', code: 'AST_DSH_RESUME_FAILED' },
    })
    expect(errorEvent).not.toHaveProperty('message')
    expect(errorEvent).not.toHaveProperty('details')

    const receiptEvent = outcome.events.at(-1)!
    expect(receiptEvent.type).toBe('receipt')
    const terminal = projectTurnTerminal(receiptEvent)
    expect(terminal).not.toBeNull()
    PublicRunTerminalSchema.parse(terminal)
    expect(terminal).toMatchObject({
      status: 'failed',
      receiptStatus: 'failed',
      error: { category: 'unavailable', code: 'AST_DSH_RESUME_FAILED' },
    })
    const serialized = JSON.stringify({ projected, terminal })
    expect(serialized).not.toContain('SECRET_UPSTREAM_ERROR')
    expect(serialized).not.toContain('SECRET_UPSTREAM_DETAIL')
    expect(serialized).not.toContain('SECRET_STACK')
    expect(serialized).not.toContain('/private/path')
  })

  it('keeps parent and child run states separate and strips delegation briefs, summaries, and child errors', async () => {
    const runtime = createFakeDshRuntime()
    const harness = makeHarness(runtime)
    const secrets = {
      brief: 'SECRET_BRIEF_2c4e',
      intent: 'SECRET_INTENT_7a1b',
      assumption: 'SECRET_ASSUMPTION_9d3f',
      summary: 'SECRET_SUMMARY_5e6f',
    }
    runtime.setBehavior('cto', ({ emit }) => {
      emit({
        type: 'artifact',
        name: 'design.md',
        path: 'out/private/SECRET_CHILD_PATH.md',
        description: 'SECRET_CHILD_ARTIFACT_DESCRIPTION',
      })
      return { text: `child output ${secrets.summary}` }
    })
    runtime.setBehavior('cpo', ({ emit }) => {
      emit({ type: 'text', text: 'CPO constraints' })
      return { text: 'CPO output' }
    })
    runtime.setBehavior('ceo', async ({ options, emit }) => {
      const args = {
        brief: `Design API ${secrets.brief}`,
        primary: 'cto',
        supporting: ['cpo'],
        intent: secrets.intent,
        assumption: secrets.assumption,
      }
      emit({ type: 'tool', name: 'mcp__ast_delegate__ast_delegate', phase: 'start', input: args })
      const outcome = await callAstDelegate(options, args)
      emit({ type: 'tool', name: 'mcp__ast_delegate__ast_delegate', phase: 'end', output: outcome.content[0] ?? '' })
      emit({ type: 'text', text: 'CEO final answer' })
      return { text: 'CEO final answer' }
    })

    const { result, events } = await runTurn(harness.conductor, {
      chatId: 'chat-delegate',
      message: 'delegate this work',
    })
    expect(result.status).toBe('succeeded')
    expect(result.children).toHaveLength(1)
    const childRunId = result.children[0]!
    expect(childRunId).not.toBe(result.runId)

    const projected = projectAll(events)
    for (const event of projected) PublicRunEventSchema.parse(event)
    expect(projected.every((event) => event.runId === result.runId)).toBe(true)

    const started = projected.find((event) => event.type === 'delegation.started')
    expect(started).toMatchObject({
      runId: result.runId,
      childRunId,
      fromRole: 'ceo',
      primary: 'cto',
      supporting: ['cpo'],
      children: ['cto', 'cpo'],
    })
    expect(started).not.toHaveProperty('brief')
    expect(started).not.toHaveProperty('intent')
    expect(started).not.toHaveProperty('assumption')

    const finished = projected.find((event) => event.type === 'delegation.finished')
    expect(finished).toMatchObject({
      runId: result.runId,
      childRunId,
      status: 'running',
      childStatus: 'succeeded',
      childReceiptStatus: 'pending',
    })
    expect(finished).not.toHaveProperty('governor')
    expect(finished).not.toHaveProperty('summary')

    const childTaskStatuses = projected.filter(
      (event) => event.type === 'task.status' && event.childRunId === childRunId,
    )
    expect(childTaskStatuses.length).toBeGreaterThan(0)
    expect(childTaskStatuses.every((event) => event.runId === result.runId && event.status === 'running')).toBe(true)

    const parentReceipt = events.at(-1)!
    const parentTerminal = projectTurnTerminal(parentReceipt)
    expect(parentTerminal).toMatchObject({
      runId: result.runId,
      status: 'succeeded',
      receiptStatus: 'pending',
    })
    expect(parentTerminal?.runId).not.toBe(childRunId)

    const childEvents = await collect(harness.conductor.events(childRunId))
    const childProjected = projectAll(childEvents)
    for (const event of childProjected) PublicRunEventSchema.parse(event)
    expect(childProjected.every((event) => event.runId === childRunId)).toBe(true)
    const childTerminal = projectTurnTerminal(childEvents.at(-1)!)
    expect(childTerminal).toMatchObject({
      runId: childRunId,
      parentRunId: result.runId,
      status: 'succeeded',
      receiptStatus: 'pending',
    })

    const serialized = JSON.stringify({ projected, parentTerminal, childProjected, childTerminal })
    for (const secret of Object.values(secrets)) expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain('SECRET_CHILD_PATH')
    expect(serialized).not.toContain('SECRET_CHILD_ARTIFACT_DESCRIPTION')
  })

  it('rejects malformed cursors and never reflects arbitrary error codes', () => {
    const raw = { type: 'error', seq: 1, runId: 'run-1', at: '2026-12-30T11:00:00Z',
      state: 'failed', message: 'private', code: 'AST_CANCEL_PRIVATE_TEXT' } as const
    const event = projectTurnEvent(raw)
    expect(event).toMatchObject({ status: 'failed', error: { category: 'unknown' } })
    expect(JSON.stringify(event)).not.toContain('PRIVATE')
    for (const invalid of [{ seq: 0 }, { runId: ' ' }, { at: 'now' }]) {
      expect(PublicRunEventSchema.safeParse({ ...event, ...invalid }).success).toBe(false)
    }
  })

  it('never reports success for a failed receipt even if state disagrees', async () => {
    const runtime = createFakeDshRuntime()
    runtime.setBehavior('ceo', () => ({ text: 'ok' }))
    const { events } = await runTurn(makeHarness(runtime).conductor, { chatId: 'mismatch', message: 'test' })
    const event = events.at(-1)
    if (event?.type !== 'receipt') throw new Error('Missing terminal event')
    const failed = { ...event, receipt: { ...event.receipt, status: 'failed' as const } }
    expect(projectTurnTerminal(failed)?.status).toBe('failed')
    expect(projectTurnEvent(failed)?.status).toBe('failed')
  })

  it('retains real cancellation across replay without exposing its reason', async () => {
    const runtime = createFakeDshRuntime()
    const started = Promise.withResolvers<void>()
    runtime.setBehavior('ceo', ({ signal }) => new Promise<never>((_, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      started.resolve()
    }))
    const { conductor } = makeHarness(runtime)
    const handle = conductor.chatTurn({ chatId: 'cancel', message: 'draft' })
    const live = collect(handle.events)
    const failed = expect(handle.result).rejects.toMatchObject({ code: 'AST_EXECUTOR_CANCELLED' })
    await started.promise
    handle.cancel('PRIVATE_REASON')
    await failed
    const current = projectAll(await live)
    expect(current.at(-1)).toMatchObject({ type: 'receipt', status: 'cancelled', receiptStatus: 'failed' })
    expect(projectAll(await collect(conductor.turnEvents(handle.runId)))).toEqual(current)
    expect(JSON.stringify(current)).not.toContain('PRIVATE_REASON')
  })

  it('safely ignores unsupported events and non-terminal inputs', () => {
    const base = {
      runId: 'run-ignored',
      seq: 1,
      at: '2026-12-30T00:00:00.000Z',
      state: 'running' as const,
    }
    const routing = {
      ...base,
      type: 'routing',
      decision: { goal: 'secret', primary: 'cto', supporting: [], reason: 'SECRET_ROUTING' },
    } as unknown as ChatTurnEvent
    const usage = { ...base, type: 'usage', tokens: 123 } as unknown as ChatTurnEvent

    expect(projectTurnEvent(routing)).toBeNull()
    expect(projectTurnEvent(usage)).toBeNull()
    expect(projectTurnTerminal(routing)).toBeNull()
    expect(projectTurnTerminal(usage)).toBeNull()

    const terminal = {
      ...base,
      state: 'failed' as const,
      type: 'error',
      code: 'AST_EXECUTOR_CANCELLED',
      message: 'SECRET_CANCEL_REASON',
    } as ChatTurnEvent
    const projected = projectTurnEvent(terminal)
    expect(projected).toMatchObject({
      type: 'error',
      status: 'cancelled',
      error: { category: 'cancelled', code: 'AST_EXECUTOR_CANCELLED' },
    })
    expect(JSON.stringify(projected)).not.toContain('SECRET_CANCEL_REASON')
  })
})

describe('browser-safe service subpath and legacy root entry', () => {
  it('bundles @ast/contracts/service for the browser without Node polyfills or root schemas', async () => {
    const result = await build({
      stdin: {
        contents: "export * from '@ast/contracts/service'",
        resolveDir: root,
        sourcefile: 'service-browser-entry.ts',
        loader: 'ts',
      },
      bundle: true,
      platform: 'browser',
      format: 'esm',
      write: false,
      metafile: true,
      logLevel: 'silent',
    })
    expect(result.outputFiles).toHaveLength(1)
    const code = result.outputFiles[0]!.text
    expect(code).not.toContain('node:')
    const inputs = Object.keys(result.metafile.inputs)
    expect(inputs.some((path) => path.includes('packages/contracts/src/service/index.ts'))).toBe(true)
    expect(inputs.some((path) => path.endsWith('packages/contracts/src/index.ts'))).toBe(false)
    expect(inputs.some((path) => path.endsWith('packages/contracts/src/schema.ts'))).toBe(false)
    expect(inputs.some((path) => path.startsWith('node:'))).toBe(false)

    const imported = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
    expect(imported.TurnSubmitBodySchema.parse({ workspaceId: 'ws-browser', message: 'hello' })).toEqual({
      workspaceId: 'ws-browser',
      message: 'hello',
    })
    expect(imported.PublicRunEventSchema.safeParse({ type: 'text', runId: 'r' }).success).toBe(false)
  })

  it('keeps the legacy root entry available', () => {
    expect(typeof rootContracts.validateRuntimeManifest).toBe('function')
    expect(typeof rootContracts.ReceiptSchema.safeParse).toBe('function')
  })
})
