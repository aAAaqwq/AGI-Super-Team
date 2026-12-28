import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildChatRuntime, parseChatArgs } from '../src/commands/chat.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

describe('ast chat live memory wiring', () => {
  it('opens the workspace L3 store and exposes it to the conductor', async () => {
    const root = tempDir('ast-chat-mem-root-')
    const workspace = join(root, 'ws')
    const home = join(root, 'home')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(join(home, '.ast'), { recursive: true })
    writeFileSync(
      join(home, '.ast', 'config.json'),
      JSON.stringify({
        models: {
          baseURL: 'https://relay.example/v1',
          apiKeyEnv: 'TEST_API_KEY',
          defaultModel: 'test-model',
        },
      }),
      'utf8',
    )

    const runtime = buildChatRuntime(
      parseChatArgs([
        '--workspace',
        workspace,
        '--runs-dir',
        join(root, 'runs'),
        '--sessions-dir',
        join(root, 'sessions'),
      ]),
      { cwd: root, home, env: { TEST_API_KEY: 'test-key-value' } },
    )
    try {
      const review = await runtime.conductor.memoryReview({ includeDiffs: false })
      expect(review.implemented).toBe(true)
      expect(existsSync(join(workspace, '.ast', 'memory', 'ast.sqlite'))).toBe(true)
    } finally {
      await runtime.conductor.shutdown().catch(() => {})
      runtime.closeMemory()
    }
  })
})
