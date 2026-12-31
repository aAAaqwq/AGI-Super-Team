import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { validateRuntimeManifest } from '@ast/contracts'
import type { FetchLike } from '../../packages/conductor/src/index.js'
import { openLocal } from '../../packages/runtime-service/src/local.js'
import { ModelDirectory } from '../../packages/runtime-service/src/models/directory.js'
import { messagesTransport } from '../../packages/runtime-service/src/models/messages.js'

const manifest = validateRuntimeManifest(JSON.parse(readFileSync(join(import.meta.dirname,
  '../../packages/contracts/generated/runtime-manifest.json'), 'utf8')))
const meta = () => ({ requestId: randomUUID(), idempotencyKey: randomUUID() })
const goal = { message: '记住代号：枫叶', workspaceId: 'default', intent: 'chat' }
const reply = (body: unknown, status = 200) => ({ ok: status === 200, status, headers: { get: () => null }, text: async () => JSON.stringify(body) })

it('limits history to the requested successful turn, conversation and destination across restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ast-dialog-'))
  const keys = new Map<string, string>()
  const models = new ModelDirectory(root, {
    seal: async value => { const id = randomUUID(); keys.set(id, value); return id },
    open: async id => keys.get(id)!,
  })
  const save = (name: string) => models.manage({ kind: 'save', revision: models.catalog().revision, name,
    models: ['alpha'], selected: 'alpha', baseURL: `https://${name}.invalid`, apiKey: randomUUID() })
  const a = await save('one')
  const b = await save('two')
  const revision = models.catalog().revision
  const request = { ...goal, model: a.selected, revision }
  const fetch = vi.fn<FetchLike>(async () => reply({ choices: [{ message: { content: '已记下。' } }] }))
  const open = () => openLocal({ root, manifest, models, fetch })
  let desk = open()
  try {
    const first = desk.submit(request, meta())
    await desk.wait(first.runId)
    await desk.close()
    desk = open()
    const next = { ...request, intent: 'assignment', message: '代号是什么？', chatId: first.chatId, contextRunId: first.runId }
    for (const invalid of [{ ...next, model: b.selected }, { ...next, chatId: undefined }, { ...next, contextRunId: 'unknown' },
      { ...next, intent: 'steer' }, { ...next, role: 'other' }, { ...next, team: 'other' }]) {
      expect(() => desk.submit(invalid, meta())).toThrow()
    }
    expect(fetch).toHaveBeenCalledTimes(1)
    const key = meta()
    const second = desk.submit(next, key)
    await desk.wait(second.runId)
    expect(desk.submit(next, key)).toEqual(second)
    expect(desk.snapshot(second.runId)).toMatchObject({ intent: 'assignment', agent: manifest.hierarchy.coordinator })
    const messages = JSON.parse(fetch.mock.calls[1]![1].body).messages
    expect(messages.map((v: { role: string }) => v.role)).toEqual(['system','user','assistant','user'])
    expect(messages[1].content).toBe(goal.message)
    const third = desk.submit({ ...request, chatId: first.chatId, message: '不带上文' }, meta())
    await desk.wait(third.runId)
    expect(fetch.mock.calls[2]![1].body).not.toContain('枫叶')
    const continued = desk.submit({ ...next, contextRunId: third.runId }, meta())
    await desk.wait(continued.runId)
    expect(fetch.mock.calls[3]![1].body).not.toContain('枫叶')
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(desk.snapshot(first.runId).contextReady).toBe(true)
    await models.manage({ kind: 'delete', revision, id: models.settings().providers[0]!.id })
    expect(desk.snapshot(first.runId).contextReady).toBe(false)
  } finally { await desk.close(); rmSync(root, { recursive: true, force: true }) }
})

it('uses only text blocks from a native Messages response and does not leak the provider credential', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ast-native-'))
  const apiKey = randomUUID()
  const native = vi.fn<FetchLike>(async () => reply({ content: [{ type: 'thinking', thinking: 'internal' },
    { type: 'text', text: `answer ${apiKey}` }], usage: { input_tokens: 4, output_tokens: 6 } }))
  const desk = openLocal({ root, manifest, provider: { apiKey, baseURL: 'https://relay.invalid/v1', model: 'alpha' },
    fetch: messagesTransport(native) })
  try {
    const turn = desk.submit(goal, meta())
    await desk.wait(turn.runId)
    expect(desk.snapshot(turn.runId).text).toBe('answer [redacted]')
    const [url, init] = native.mock.calls[0]!
    expect(url).toBe('https://relay.invalid/v1/messages')
    expect(init.headers.authorization === `Bearer ${apiKey}`).toBe(true)
    expect(JSON.parse(init.body)).toMatchObject({ model: 'alpha', system: expect.any(String), messages: [{ role: 'user', content: goal.message }] })
    expect(JSON.stringify(desk.list())).not.toContain(apiKey)
    expect(native).toHaveBeenCalledTimes(1)
  } finally { await desk.close(); rmSync(root, { recursive: true, force: true }) }
})

it('does not retry failures or accept tool requests as text-only delivery', async () => {
  const upstream = vi.fn<FetchLike>().mockResolvedValueOnce(reply({error: 'private'},401))
    .mockResolvedValueOnce(reply({content:[{type:'tool_use'}]}))
  const send = messagesTransport(upstream)
  const init = { method: 'POST', signal: new AbortController().signal, headers: {},
    body: JSON.stringify({ model: 'one', max_tokens: 128, messages: [{role:'system',content:'s'},{role:'user',content:'a'}] }) }
  const url = 'https://relay.invalid/v1/chat/completions'
  expect((await send(url,init)).status).toBe(401)
  await expect(send(url, init)).rejects.toThrow()
  expect(upstream).toHaveBeenCalledTimes(2)
})
