import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Conductor } from '@ast/conductor'
import {
  cleanupVisual,
  makeHarness,
  renderApp,
  replyConductor,
  submit,
  waitForFrame,
} from './helpers/visual-harness.js'
import { settle } from './helpers/ink-harness.js'

afterEach(cleanupVisual)

const KEY_ENV = 'AST_MODEL_PICKER_TEST_UNSET_KEY'

function writeWorkspaceConfig(workspace: string): void {
  mkdirSync(join(workspace, '.ast'), { recursive: true })
  writeFileSync(
    join(workspace, '.ast', 'config.json'),
    JSON.stringify({
      models: {
        baseURL: 'https://relay.example/v1',
        apiKeyEnv: KEY_ENV,
        defaultModel: 'model-a',
        roleModels: { cto: 'model-b' },
      },
    }),
    'utf8',
  )
}

describe('/model interactive picker', () => {
  it('opens a picker, selects another configured model with arrows + Enter, and persists it', async () => {
    const harness = makeHarness()
    writeWorkspaceConfig(harness.workspace)
    delete process.env[KEY_ENV]
    const calls: Parameters<Conductor['chatTurn']>[0][] = []
    const conductor = replyConductor('ok', (input) => {
      calls.push(input)
    })
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32, model: 'model-a' })

    await submit(instance, '/model')
    const opened = await waitForFrame(
      instance,
      (frame) => frame.includes('选择模型') && frame.includes('model-b'),
    )
    expect(opened).toContain('默认 · model-a')
    expect(opened).toContain('❯ 默认 · model-a')

    instance.stdin.type('\x1b[B')
    await settle()
    const moved = await waitForFrame(instance, (frame) => frame.includes('❯ model-b'))
    expect(moved).toContain('❯ model-b')

    instance.stdin.type('\r')
    const applied = await waitForFrame(instance, (frame) => frame.includes('已切换当前会话模型：model-b'))
    expect(applied).toContain('model-b')
    expect(harness.store.load(harness.session.id).session.model).toBe('model-b')

    await submit(instance, '你好')
    await waitForFrame(instance, (frame) => frame.includes('ok'))
    expect(calls[0]?.model).toBe('model-b')
  })

  it('cancels with Esc without changing the session model', async () => {
    const harness = makeHarness()
    writeWorkspaceConfig(harness.workspace)
    delete process.env[KEY_ENV]
    const conductor = replyConductor('ok')
    const instance = renderApp(harness, conductor, { columns: 100, rows: 32, model: 'model-a' })

    await submit(instance, '/model')
    await waitForFrame(instance, (frame) => frame.includes('选择模型'))
    instance.stdin.type('\x1b')
    await settle()
    const closed = await waitForFrame(instance, (frame) => !frame.includes('选择模型'))
    expect(closed).not.toContain('选择模型')
    expect(harness.store.load(harness.session.id).session.model).toBeUndefined()
  })
})
