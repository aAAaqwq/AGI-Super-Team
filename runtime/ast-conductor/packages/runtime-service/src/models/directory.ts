import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { z } from 'zod/v4'
import { fetchRelayModelIds } from '@ast/conductor/model-catalog'
import type { ModelCatalog, TurnIntent } from '@ast/contracts/service'
import { ServiceFault } from '../host/owner.js'

export interface SecretStore {
  seal(value: string): Promise<string>
  open(value: string): Promise<string>
}
export interface Provider { readonly baseURL: string; readonly apiKey: string; readonly model: string }
export interface Route { readonly model: string; readonly label: string; readonly provider: () => Promise<Provider> }
// A pooled driver can outlive a turn. Pin the route to the dispatch instead.
export const activeRoute = new AsyncLocalStorage<{
  route: Route | undefined
  intent: TurnIntent
  history: readonly { role: 'user' | 'assistant'; content: string }[]
}>()

const modelId = z.string().trim().regex(/^[-\w.:/]{1,128}$/)
const secret = z.string().trim().min(1).max(4096).regex(/^[\x21-\x7e]+$/)
const address = z.string().trim().max(1024).transform(value => {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(value)) {
    throw new ServiceFault('AST_MODEL_CONFIG_INVALID', 400)
  }
  const path = url.pathname.replace(/\/+$/, '')
  url.pathname = path.endsWith('/v1') ? path : `${path}/v1`
  return url.href
})
const profile = z.strictObject({ id: z.uuid(), name: z.string().trim().min(1).max(64).regex(/^[^\x00-\x1f]+$/),
  baseURL: address, models: z.array(modelId).min(1).max(256) })
const saved = profile.extend({ sealed: z.string().min(1) })
const revision = z.string().min(1).max(64)
const book = z.strictObject({ revision, defaultRef: z.string().nullable(), providers: z.array(saved).max(64) })
const connection = z.strictObject({ id: z.uuid().optional(), baseURL: address, apiKey: secret.optional() })
const action = z.discriminatedUnion('kind', [
  connection.extend({ kind: z.literal('save'), revision, name: profile.shape.name, models: profile.shape.models, selected: modelId }),
  z.strictObject({ kind: z.literal('default'), revision, ref: z.string().max(256) }),
  z.strictObject({ kind: z.literal('delete'), revision, id: z.uuid() }),
])
type Book = z.infer<typeof book>
type Profile = z.infer<typeof saved>
const reference = (id: string, model: string) => `${id}#${model}`

export function validateProvider(provider: Provider): Provider {
  return z.strictObject({ apiKey: secret, baseURL: address, model: modelId }).parse(provider)
}

export class ModelDirectory {
  private state: Book = { revision: 'initial', defaultRef: null, providers: [] }
  private readonly file: string
  private busy = false
  private unreadable = false

  constructor(root: string, private readonly store: SecretStore) {
    this.file = join(root, 'models.json')
    if (!existsSync(this.file)) return
    try {
      const stat = lstatSync(this.file)
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error('Unsafe file')
      this.state = book.parse(JSON.parse(readFileSync(this.file, 'utf8')))
    } catch { this.unreadable = true }
  }

  catalog(): ModelCatalog {
    const { revision, defaultRef, providers } = this.state
    return { revision, defaultRef, choices: providers.flatMap(p => p.models.map(model => ({
      ref: reference(p.id, model), provider: p.name, model,
    }))) }
  }

  settings() {
    if (this.unreadable) throw new ServiceFault('AST_MODEL_STORE', 503)
    return { ...this.catalog(), providers: this.state.providers.map(({ id, name, baseURL, models }) => ({ id, name, baseURL, models: [...models] })) }
  }

  private async unlock(p: Profile) {
    try {
      const bound = z.strictObject({ id: z.literal(p.id), baseURL: z.literal(p.baseURL), apiKey: secret })
      return bound.parse(JSON.parse(await this.store.open(p.sealed))).apiKey
    } catch { throw new ServiceFault('AST_MODEL_CREDENTIAL', 403) }
  }

  async discover(raw: unknown, transport: typeof fetch = fetch) {
    const { baseURL, id, apiKey } = connection.parse(raw)
    const current = this.state.providers.find(p => p.id === id)
    const key = apiKey ?? (current?.baseURL === baseURL ? await this.unlock(current) : null)
    if (!key) throw new ServiceFault('AST_MODEL_CREDENTIAL', 403)
    const { ids } = await fetchRelayModelIds(baseURL, key, transport)
    const choices = ids.filter(id => modelId.safeParse(id).success)
    if (!choices.length) throw new ServiceFault('AST_MODEL_DISCOVERY', 502)
    return choices
  }

  private async update(input: Extract<z.infer<typeof action>, { kind: 'save' }>) {
    const { baseURL, name, apiKey, models, selected } = input
    const before = this.state.providers.find(p => p.id === input.id)
    if ((input.id && !before) || !models.includes(selected) || this.state.providers.some(p =>
      p.id !== input.id && p.name.toLowerCase() === name.toLowerCase())) throw new ServiceFault('AST_MODEL_CONFIG_INVALID', 400)
    // A changed endpoint is a new destination, even when it serves identically named models.
    const id = before?.baseURL === baseURL ? before.id : randomUUID()
    if (!apiKey && before?.baseURL !== baseURL) throw new ServiceFault('AST_MODEL_CREDENTIAL', 403)
    if (apiKey && [name, baseURL, ...models].some(v => v.includes(apiKey))) throw new ServiceFault('AST_MODEL_CONFIG_INVALID', 400)
    const sealed = apiKey ? await this.store.seal(JSON.stringify({ id, baseURL, apiKey })) : before?.sealed
    if (!sealed) throw new ServiceFault('AST_MODEL_CREDENTIAL', 403)
    const next = { id, name, baseURL, models: [...new Set(models)], sealed }
    const providers = before ? this.state.providers.map(p => p.id === before.id ? next : p) : [...this.state.providers, next]
    const ref = reference(id, selected)
    const previous = this.state.defaultRef
    const removed = before && previous?.startsWith(`${before.id}#`) && !models.some(m => reference(id, m) === previous)
    const defaultRef = !this.state.providers.length ? ref : removed ? null : previous
    return { providers, defaultRef, selected: ref }
  }

  async manage(raw: unknown) {
    const input = action.parse(raw)
    if (this.unreadable) throw new ServiceFault('AST_MODEL_STORE', 503)
    if (this.busy || this.state.revision !== input.revision) throw new ServiceFault('AST_MODEL_STALE', 409)
    this.busy = true
    try {
      const change = await this.change(input)
      const snapshot = book.parse({ revision: randomUUID(), defaultRef: change.defaultRef, providers: change.providers })
      const tmp = `${this.file}.${snapshot.revision}.tmp`
      try {
        writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600, flag: 'wx', flush: true })
        renameSync(tmp, this.file)
      } finally { rmSync(tmp, { force: true }) }
      this.state = snapshot
      return { ...this.settings(), selected: change.selected }
    } finally { this.busy = false }
  }

  private async change(input: z.infer<typeof action>) {
    if (input.kind === 'save') return this.update(input)
    const { providers, defaultRef } = this.state
    if (input.kind === 'delete') {
      if (!providers.some(p => p.id === input.id)) throw new ServiceFault('AST_MODEL_CONFIG_INVALID', 400)
      return { providers: providers.filter(p => p.id !== input.id), selected: null,
        defaultRef: defaultRef?.startsWith(`${input.id}#`) ? null : defaultRef }
    }
    if (!this.catalog().choices.some(c => c.ref === input.ref)) throw new ServiceFault('AST_MODEL_CONFIG_INVALID', 400)
    return { providers, defaultRef: input.ref, selected: null }
  }

  resolve(selection: string | null, version: string | undefined): Route {
    if (version !== this.state.revision) throw new ServiceFault('AST_MODEL_STALE', 409)
    const ref = selection ?? this.state.defaultRef
    const match = this.catalog().choices.find(c => c.ref === ref)
    const p = this.state.providers.find(p => p.models.some(model => reference(p.id, model) === ref))
    if (!match || !p) throw new ServiceFault('AST_MODEL_UNAVAILABLE', 422)
    return { model: match.model, label: `${p.name} · ${match.model}`,
      provider: async () => ({ model: match.model, baseURL: p.baseURL, apiKey: await this.unlock(p) }) }
  }
}
