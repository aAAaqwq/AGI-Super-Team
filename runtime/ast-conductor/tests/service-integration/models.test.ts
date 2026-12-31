import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import type { FetchLike } from '../../packages/conductor/src/index.js'
import { ModelDirectory } from '../../packages/runtime-service/src/models/directory.js'
import { openLocal } from '../../packages/runtime-service/src/local.js'

const manifest = validateRuntimeManifest(JSON.parse(readFileSync(join(import.meta.dirname,
  '../../packages/contracts/generated/runtime-manifest.json'), 'utf8')))
const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ast-catalog-'))
  homes.push(root)
  const values = new Map<string, string>()
  const store = {
    seal: vi.fn(async (value: string) => { const ref = randomUUID(); values.set(ref, value); return ref }),
    open: vi.fn(async (ref: string) => { const v = values.get(ref); if (!v) throw new Error('locked'); return v }),
  }
  const directory = new ModelDirectory(root, store)
  return { root, store, directory }
}
const key = randomUUID()
const provider = { name: 'Studio', baseURL: 'https://studio.invalid', apiKey: key, models: ['alpha', 'beta'], selected: 'alpha' }
const save = (directory: ModelDirectory, data: object) => directory.manage({ kind: 'save', revision: directory.catalog().revision, ...data })
const meta = () => ({ requestId: randomUUID(), idempotencyKey: randomUUID() })
const goal = { workspaceId: 'default', message: 'draft a public outline' }

it('stores one protected credential per provider, restores it, and never sends it to a new endpoint', async () => {
  const { root, store, directory } = fixture()
  expect(directory.catalog().choices).toEqual([])
  const result = await save(directory, provider)
  const catalog = directory.catalog()
  expect(catalog.choices.map(c => c.model)).toEqual(['alpha', 'beta'])
  expect(catalog.defaultRef).toBe(result.selected)
  expect(store.seal).toHaveBeenCalledTimes(1)
  const file = join(root, 'models.json')
  expect(statSync(file).mode & 0o777).toBe(0o600)
  for (const text of [readFileSync(file, 'utf8'), JSON.stringify(catalog), JSON.stringify(directory.settings())]) {
    expect(text).not.toContain(key)
  }
  expect(JSON.stringify(catalog)).not.toContain('studio.invalid')
  const next = new ModelDirectory(root, store)
  expect(next.catalog()).toEqual(catalog)
  const record = next.settings().providers[0]!
  await expect(save(next, { ...record, baseURL: 'https://other.invalid/v1', selected: 'alpha' })).rejects.toThrow()
  await save(next, { ...record, selected: 'beta', models: ['alpha', 'beta', 'gamma'] })
  expect(store.seal).toHaveBeenCalledTimes(1)
  expect(next.catalog().defaultRef).toBe(result.selected)
  await expect(next.manage({ kind: 'delete', revision: catalog.revision, id: record.id })).rejects.toThrow()
  await next.manage({ kind: 'delete', revision: next.catalog().revision, id: record.id })
  expect(new ModelDirectory(root, store).catalog().choices).toHaveLength(0)
  expect(readFileSync(file, 'utf8')).not.toContain(record.id)
})

it('refuses invalid or inaccessible credentials without overwriting the last good record', async () => {
  const { root, store, directory } = fixture()
  for (const baseURL of ['http://host.invalid','https://a:b@host.invalid','https://host.invalid/?key=q']) {
    await expect(save(directory, { ...provider, baseURL })).rejects.toThrow()
  }
  store.seal.mockRejectedValueOnce(new Error('locked'))
  await expect(save(directory, provider)).rejects.toThrow()
  expect(directory.catalog().choices).toHaveLength(0)
  await save(directory, provider)
  const file = join(root, 'models.json')
  writeFileSync(file, readFileSync(file, 'utf8').replace('studio.invalid','other.invalid'))
  const next = new ModelDirectory(root, store)
  const fetch = vi.fn<typeof globalThis.fetch>()
  await expect(next.discover({ id: next.settings().providers[0]!.id, baseURL: 'https://other.invalid' }, fetch)).rejects.toThrow()
  expect(fetch).not.toHaveBeenCalled()
})

it('only discovers models on explicit request, filters outputs, and keeps manual entry after errors', async () => {
  const { directory } = fixture()
  const request = { baseURL: provider.baseURL, apiKey: key }
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ data: ['alpha','alpha','tts-1',key,'bad id','beta'].map(id => ({ id })) }))
  expect(await directory.discover(request, fetch)).toEqual(['alpha', 'beta'])
  expect(fetch).toHaveBeenCalledWith('https://studio.invalid/v1/models', expect.objectContaining({ redirect: 'error' }))
  fetch.mockResolvedValueOnce(new Response('upstream', { status: 503 }))
  await expect(directory.discover(request, fetch)).rejects.toThrow()
  await save(directory, provider)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('pins a running request through rotation and fails closed on removal, unavailable storage and malformed files', async () => {
  const { root, directory, store } = fixture()
  const saved = await save(directory, provider)
  const row = saved.providers[0]!
  const request = { ...goal, revision: saved.revision, model: saved.selected }
  const gate = Promise.withResolvers<void>()
  const fake = vi.fn<FetchLike>(async () => {
    await gate.promise
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ choices: [{ message: { content: 'draft' } }] }) }
  })
  const desk = openLocal({ root, manifest, models: directory, fetch: fake })
  try {
    const ticket = desk.submit(request, meta())
    const updated = await save(directory, { ...row, selected: 'alpha', baseURL: 'https://second.invalid', apiKey: randomUUID() })
    gate.resolve()
    await desk.wait(ticket.runId)
    expect(fake.mock.calls[0]?.[0]).toBe('https://studio.invalid/v1/chat/completions')
    expect(new Headers(fake.mock.calls[0]![1].headers).get('authorization')).toBe(`Bearer ${key}`)
    store.open.mockRejectedValueOnce(new Error('locked'))
    const two = desk.submit({ ...request, revision: updated.revision, model: updated.selected }, meta())
    await desk.wait(two.runId)
    expect(desk.snapshot(two.runId)).toMatchObject({ status: 'failed', error: 'AST_MODEL_CREDENTIAL' })
    await directory.manage({ kind: 'delete', id: updated.providers[0]!.id, revision: updated.revision })
    expect(() => desk.submit({ ...request, revision: directory.catalog().revision }, meta())).toThrow(/UNAVAILABLE/)
    expect(fake).toHaveBeenCalledTimes(1)
    expect(desk.snapshot(ticket.runId).text).toBe('draft')
    const file = join(root, 'models.json')
    writeFileSync(file, '{broken')
    const broken = new ModelDirectory(root, store)
    expect(() => broken.settings()).toThrow(/STORE/)
    await expect(save(broken, provider)).rejects.toThrow(/STORE/)
    expect(readFileSync(file, 'utf8')).toBe('{broken')
    expect(updated.selected).not.toBe(saved.selected)
  } finally { gate.resolve(); await desk.close() }
})

it('routes identical ids by provider, remembers only explicit chat choices and replays without resending', async () => {
  const { root, directory, store } = fixture()
  const calls: { url: string; model: string; auth: string | null }[] = []
  const transport: FetchLike = async (url, init) => {
    calls.push({ url: String(url), model: JSON.parse(init.body).model, auth: new Headers(init.headers).get('authorization') })
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ choices: [{ message: { content: 'draft' } }] }) }
  }
  const open = (models: ModelDirectory) => openLocal({ root, manifest, models, fetch: transport })
  const desk = open(directory)
  const retry = meta()
  const other = randomUUID()
  try {
    expect(desk.list()).toEqual([])
    expect(() => desk.submit(goal, retry)).toThrow()
    const a = await save(directory, provider)
    const b = await save(directory, { ...provider, apiKey: other, name: 'Other', baseURL: 'https://other.invalid' })
    const revision = directory.catalog().revision
    const request = { ...goal, model: b.selected, revision }
    expect(() => desk.submit({ ...goal, model: 'bogus', revision }, retry)).toThrow()
    const one = desk.submit(request, retry)
    await desk.wait(one.runId)
    expect(calls).toEqual([{ url: 'https://other.invalid/v1/chat/completions', model: 'alpha', auth: `Bearer ${other}` }])
    const two = desk.submit({ ...goal, revision, model: null }, meta())
    await desk.wait(two.runId)
    expect(calls[1]?.auth).toBe(`Bearer ${key}`)
    const beta = directory.catalog().choices.find(c => c.provider === 'Studio' && c.model === 'beta')!.ref
    await directory.manage({ kind: 'default', revision, ref: beta })
    expect(desk.submit(request, retry)).toEqual(one)
    expect(() => desk.submit({ ...request, model: a.selected }, retry)).toThrow(/CONFLICT/)
    expect(() => desk.submit(request, meta())).toThrow(/STALE/)
    await desk.close()
    const restored = new ModelDirectory(root, store)
    const again = open(restored)
    try {
      const rev = restored.catalog().revision
      expect(again.snapshot(one.runId).selection).toBe(b.selected)
      expect(again.snapshot(two.runId).selection).toBeNull()
      for (const choice of [{ chatId: one.chatId }, { chatId: two.chatId }, { chatId: one.chatId, model: null }, {}]) {
        const t = again.submit({ ...goal, ...choice, revision: rev }, meta())
        await again.wait(t.runId)
      }
      expect(calls.map(c => c.model)).toEqual(['alpha', 'alpha', 'alpha', 'beta', 'beta', 'beta'])
      expect(calls[2]?.auth).toBe(`Bearer ${other}`)
      expect(again.snapshot(one.runId)).toMatchObject({ selection: null, modelLabel: 'Other · alpha' })
      expect(JSON.stringify(again.list())).not.toContain(other)
    } finally { await again.close() }
  } finally { await desk.close() }
})
