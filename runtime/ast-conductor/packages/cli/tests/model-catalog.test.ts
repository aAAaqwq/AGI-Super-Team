import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isChatModelId, loadModelCatalog } from '../src/commands/model-catalog.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function writeConfig(home: string): void {
  mkdirSync(join(home, '.ast'), { recursive: true })
  writeFileSync(
    join(home, '.ast', 'config.json'),
    JSON.stringify({
      models: {
        baseURL: 'https://relay.example/v1',
        apiKeyEnv: 'TEST_KEY',
        defaultModel: 'deepseek-flash',
        roleModels: { cto: 'deepseek-v4-pro' },
      },
    }),
    'utf8',
  )
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('model catalog for /model picker', () => {
  it('puts configured models first, then relay chat models, filtering media/embedding ids', async () => {
    const home = tempDir('ast-model-home-')
    const workspace = tempDir('ast-model-ws-')
    writeConfig(home)
    let seenUrl = ''
    let seenAuth = ''
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url)
      const headers = new Headers(init?.headers)
      seenAuth = headers.get('authorization') ?? ''
      return jsonResponse({
        data: [
          { id: 'deepseek-flash' },
          { id: 'deepseek-v4-pro' },
          { id: 'glm-5.3-flash' },
          { id: 'deepseek-v4.1-flash' },
          { id: 'speech-01-turbo' },
          { id: 'image-01-live' },
          { id: 'MiniMax-H3' },
          { id: 'text-embedding-v4' },
          { id: 'doubao-seedream-5.0-pro' },
        ],
      })
    }) as typeof fetch

    const catalog = await loadModelCatalog({
      cwd: workspace,
      home,
      env: { TEST_KEY: 'secret-value' },
      fetchImpl,
    })

    expect(seenUrl).toBe('https://relay.example/v1/models')
    expect(seenAuth).toBe('Bearer secret-value')
    expect(catalog.defaultModel).toBe('deepseek-flash')
    expect(catalog.warning).toBeUndefined()
    expect(catalog.choices.map((choice) => choice.value)).toEqual([
      null,
      'deepseek-v4-pro',
      'deepseek-v4.1-flash',
      'glm-5.3-flash',
    ])
    expect(catalog.choices[0]?.label).toBe('默认 · deepseek-flash')
  })

  it('falls back to configured models with a warning when the key or relay is unavailable', async () => {
    const home = tempDir('ast-model-home-')
    const workspace = tempDir('ast-model-ws-')
    writeConfig(home)

    let called = false
    const noKey = await loadModelCatalog({
      cwd: workspace,
      home,
      env: {},
      fetchImpl: (async () => {
        called = true
        return jsonResponse({ data: [] })
      }) as typeof fetch,
    })
    expect(called).toBe(false)
    expect(noKey.choices.map((choice) => choice.value)).toEqual([null, 'deepseek-v4-pro'])
    expect(noKey.warning).toContain('TEST_KEY')

    const failed = await loadModelCatalog({
      cwd: workspace,
      home,
      env: { TEST_KEY: 'secret-value' },
      fetchImpl: (async () => new Response('nope', { status: 503 })) as typeof fetch,
    })
    expect(failed.choices.map((choice) => choice.value)).toEqual([null, 'deepseek-v4-pro'])
    expect(failed.warning).toContain('HTTP 503')
    expect(failed.warning).not.toContain('secret-value')

    const down = await loadModelCatalog({
      cwd: workspace,
      home,
      env: { TEST_KEY: 'secret-value' },
      fetchImpl: (async () => {
        throw new Error('offline')
      }) as typeof fetch,
    })
    expect(down.choices.map((choice) => choice.value)).toEqual([null, 'deepseek-v4-pro'])
    expect(down.warning).toContain('获取失败')
  })

  it('keeps real chat ids and rejects obvious media ids', () => {
    expect(isChatModelId('deepseek-v4-flash')).toBe(true)
    expect(isChatModelId('MiniMax-M3')).toBe(true)
    expect(isChatModelId('Qwen3-Omni-Flash')).toBe(true)
    expect(isChatModelId('speech-01-turbo')).toBe(false)
    expect(isChatModelId('image-01-live')).toBe(false)
    expect(isChatModelId('MiniMax-H3-Max')).toBe(false)
    expect(isChatModelId('text-embedding-v4')).toBe(false)
    expect(isChatModelId('doubao-seedream-5.0-pro')).toBe(false)
  })
})
