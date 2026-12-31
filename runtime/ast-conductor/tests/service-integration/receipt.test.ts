import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import { createConductor, type ChatTurnEvent } from '../../packages/conductor/src/index.js'
import { RunStore } from '../../packages/conductor/src/run/store.js'
import { ApprovalBroker } from '../../packages/cli/src/approval/bridge.js'
import { MockExecutor } from '../../packages/executors/src/mock.js'
import { createFakeDshRuntime } from '../helpers/fake-dsh.js'

const manifest = validateRuntimeManifest(JSON.parse(readFileSync(
  join(import.meta.dirname, '../../packages/contracts/generated/runtime-manifest.json'), 'utf8',
)))

async function lastReceipt(source: AsyncIterable<ChatTurnEvent>) {
  let last: ChatTurnEvent | undefined
  for await (const event of source) last = event
  if (last?.type !== 'receipt') throw new Error('Expected receipt')
  return last.receipt
}

it.each(['succeeded', 'failed', 'cancelled'] as const)('includes only the bound approvals in the first %s receipt', async (status) => {
  const root = mkdtempSync(join(tmpdir(), 'ast-approval-'))
  const store = new RunStore(join(root, 'runs'))
  const writes = vi.spyOn(store, 'writeReceipt')
  const broker = new ApprovalBroker({ manifest, runStore: store })
  const runtime = createFakeDshRuntime()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  runtime.setBehavior('ceo', async () => {
    entered.resolve()
    await release.promise
    if (status === 'failed') throw new Error('test failure')
    return { text: 'draft' }
  })
  const conductor = createConductor({ manifest, runStore: store, workspace: root,
    executor: new MockExecutor({ defaultScript: { text: 'unused' } }),
    chat: { approvals: broker.gate, dsh: { initProfile: false, sessionFactory: runtime.factory,
      modelConfig: { baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'FAKE_API_KEY', defaultModel: 'fake' } } },
  })
  try {
    const run = conductor.chatTurn({ chatId: 'chat', message: 'draft' })
    const live = lastReceipt(run.events)
    await entered.promise
    const decision = status === 'succeeded' ? 'granted' : 'rejected'
    await broker.gate.request({ runId: 'other', toolName: 'other-tool' }, () => 'granted')
    await broker.gate.request({ toolName: 'unbound' }, () => 'granted')
    await broker.gate.request({ runId: run.runId, toolName: 'test-action' }, () => decision)
    if (status === 'cancelled') run.cancel('stop')
    release.resolve()
    if (status === 'succeeded') await expect(run.result).resolves.toMatchObject({ status })
    else await expect(run.result).rejects.toMatchObject({ runId: run.runId })
    const receipt = await live
    expect(receipt.approvals).toEqual([expect.objectContaining({ action: 'test-action', granted: status === 'succeeded' })])
    expect(receipt.cancelled === true).toBe(status === 'cancelled')
    expect(await lastReceipt(conductor.turnEvents(run.runId))).toEqual(receipt)
    expect(await conductor.getReceipt(run.runId)).toEqual(receipt)
    expect(await broker.finalizeReceipt(run.runId, receipt)).toEqual(receipt)
    expect(writes).toHaveBeenCalledTimes(1)
  } finally {
    release.resolve()
    await conductor.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})
