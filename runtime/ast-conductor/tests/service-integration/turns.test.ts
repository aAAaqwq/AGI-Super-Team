import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { SessionStore } from '../../packages/conductor/src/sessions/store.js'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import { createConductor } from '../../packages/conductor/src/index.js'
import { MockExecutor } from '../../packages/executors/src/mock.js'
import { openHost } from '../../packages/runtime-service/src/host/owner.js'
import { Workbench } from '../../packages/runtime-service/src/turns/workbench.js'
import { createFakeDshRuntime } from '../helpers/fake-dsh.js'

const manifest = validateRuntimeManifest(JSON.parse(readFileSync(
  join(import.meta.dirname, '../../packages/contracts/generated/runtime-manifest.json'), 'utf8',
)))
const input = { workspaceId: 'default', message: 'Write a proposal' }
const meta = { requestId: 'req', idempotencyKey: 'intent' }
function start(root: string) {
  const host = openHost(root)
  const fake = createFakeDshRuntime()
  const conductor = createConductor({ manifest, workspace: root, runRoot: join(root, 'runs'),
    executor: new MockExecutor({ defaultScript: { text: 'unused' } }),
    chat: { idleTtlMs: 0, dsh: { sessionFactory: fake.factory, initProfile: false,
      modelConfig: { defaultModel: 'demo', baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'FAKE_API_KEY' } } },
  })
  const calls = vi.spyOn(conductor, 'chatTurn')
  const desk = new Workbench(host, conductor, 'demo', manifest)
  return { fake, calls, desk }
}

it('detaches the first observer without cancelling, replays and restores after restart without redispatch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ast-desk-'))
  const { fake, calls, desk } = start(root)
  const gate = Promise.withResolvers<void>()
  const prompts = vi.fn(async () => { await gate.promise; return { text: 'One proposal' } })
  fake.setBehavior('ceo', prompts)
  try {
    const ticket = desk.submit(input, meta)
    const first = desk.stream(ticket.runId, 0)[Symbol.asyncIterator]()
    const head = await first.next()
    if (head.done) throw new Error('Missing start event')
    expect(head.value.type).toBe('turn.started')
    await first.return?.()
    const second = desk.stream(ticket.runId, head.value.seq)
    expect(desk.submit(input, { ...meta, requestId: 'retry' })).toEqual(ticket)
    expect(() => desk.submit({ ...input, message: 'different' }, meta)).toThrow(/CONFLICT/)
    gate.resolve()
    const events = []
    for await (const event of second) events.push(event)
    await desk.wait(ticket.runId)
    expect(events.at(-1)).toMatchObject({ type: 'receipt', receiptStatus: 'pending', status: 'succeeded' })
    expect(events.every(e => e.seq > head.value.seq)).toBe(true)
    expect(desk.snapshot(ticket.runId)).toMatchObject({ text: 'One proposal', status: 'succeeded' })
    expect(desk.list()).toHaveLength(1)
    expect(prompts).toHaveBeenCalledTimes(1)
    expect(calls).toHaveBeenCalledTimes(1)
    await desk.close()
    const next = start(root)
    try {
      expect(next.desk.submit(input, meta)).toEqual(ticket)
      expect(next.calls).not.toHaveBeenCalled()
      expect(next.desk.snapshot(ticket.runId).text).toBe('One proposal')
      expect(() => next.desk.snapshot('not-authorized')).toThrow(/NOT_FOUND/)
    } finally { await next.desk.close() }
  } finally {
    gate.resolve()
    await desk.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('keeps a rejected continuation retryable after repair, but only dispatches once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ast-repair-'))
  const { desk, calls, fake } = start(root)
  const store = new SessionStore(join(root, 'chats'))
  const session = store.save(store.create({ mode: 'live' }))
  const request = { ...input, chatId: session.id }
  const prompt = vi.fn(async () => ({ text: 'Draft' }))
  fake.setBehavior('ceo', prompt)
  try {
    writeFileSync(store.pathFor(session.id), '{broken')
    expect(() => desk.submit(request, meta)).toThrowError(expect.objectContaining({ code: 'AST_SESSION_CORRUPT' }))
    expect(calls).not.toHaveBeenCalled()
    store.save(session)
    const ticket = desk.submit(request, meta)
    await desk.wait(ticket.runId)
    expect(desk.submit(request, meta)).toEqual(ticket)
    expect(calls).toHaveBeenCalledTimes(1)
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(desk.snapshot(ticket.runId)).toMatchObject({ chatId: session.id, text: 'Draft' })
  } finally { await desk.close(); rmSync(root, { recursive: true, force: true }) }
})

it('never repeats a handoff when the conductor fails to return a handle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ast-uncertain-'))
  const { desk, calls } = start(root)
  try {
    calls.mockImplementationOnce(() => { throw new Error('No handle') })
    expect(() => desk.submit(input, meta)).toThrow(/AST_DISPATCH_UNKNOWN/)
    await desk.close()
    const next = start(root)
    try {
      expect(() => next.desk.submit(input, meta)).toThrow(/AST_DISPATCH_UNKNOWN/)
      expect(next.calls).not.toHaveBeenCalled()
    } finally { await next.desk.close() }
  } finally { await desk.close(); rmSync(root, { recursive: true, force: true }) }
})

it('rejects privileged inputs before dispatch, honours cancellation and does not repeat failures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ast-control-'))
  const { desk, calls, fake } = start(root)
  fake.setBehavior('ceo', ({ signal }) => new Promise<never>((_, reject) => {
    signal?.addEventListener('abort', () => reject(new Error('stop')), { once: true })
  }))
  try {
    for (const extra of [{ actor: 'admin' }, { model: 'other' }, { role: 'other' }, { workspaceId: 'other' },
      { chatId: 'arbitrary' }, { tools: ['cua-driver'] }]) {
      expect(() => desk.submit({ ...input, ...extra }, meta)).toThrow()
    }
    expect(calls).not.toHaveBeenCalled()
    const ticket = desk.submit(input, meta)
    desk.cancel(ticket.runId)
    await desk.wait(ticket.runId)
    expect(desk.snapshot(ticket.runId).status).toBe('cancelled')
    expect(desk.submit(input, meta)).toEqual(ticket)
    expect(calls).toHaveBeenCalledTimes(1)
  } finally {
    await desk.close()
    rmSync(root, { recursive: true, force: true })
  }
})
