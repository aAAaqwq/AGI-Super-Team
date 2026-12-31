import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { completeText, createConductor, isLlmClientError, type FetchLike } from '@ast/conductor'
import type { RuntimeManifest } from '@ast/contracts'
import { DshExecutor } from '@ast/executors/dsh'
import type { DshSessionLike, DshSessionOptions } from '@ast/runtime-dsh/session'
import { openHost, ServiceFault } from './host/owner.js'
import { Workbench } from './turns/workbench.js'

export interface Provider {
  readonly apiKey: string
  readonly model: string
  readonly baseURL: string
}

interface Options {
  readonly root: string
  readonly manifest: RuntimeManifest
  readonly provider: Provider
  readonly fetch?: FetchLike
}

export function validateProvider(provider: Provider): Provider {
  const url = new URL(provider.baseURL)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !/^[-\w.:/]{1,128}$/.test(provider.model) || !provider.apiKey.trim() || /[\r\n]/.test(provider.apiKey)) {
    throw new ServiceFault('AST_MODEL_CONFIG_INVALID', 400)
  }
  const path = url.pathname.replace(/\/+$/, '')
  url.pathname = path.endsWith('/v1') ? path : `${path}/v1`
  return { model: provider.model, apiKey: provider.apiKey, baseURL: url.href }
}

// A text-only session reuses Conductor's transport without loading a desktop-capable tool preset.
function textSession(options: DshSessionOptions, provider: Provider, transport: FetchLike): DshSessionLike {
  const events = new PassThrough({ objectMode: true })
  const stop = new AbortController()
  return {
    sessionId: options.sessionId ?? randomUUID(), roleId: options.roleId, patchPath: undefined,
    async start() {
      if (options.mcpServers || options.delegateMcp || options.approvalHandler) throw new ServiceFault('AST_POLICY_DENIED', 403)
    },
    events: () => events,
    async cancel() { stop.abort(); events.end() },
    async close() { stop.abort(); events.end() },
    async prompt(input, settings) {
      if (typeof input !== 'string' || Buffer.byteLength(input) > 24_576) throw new ServiceFault('AST_POLICY_DENIED', 403)
      const signal = settings?.signal ? AbortSignal.any([settings.signal, stop.signal]) : stop.signal
      try {
        const text = await completeText({ baseURL: provider.baseURL, defaultModel: provider.model,
          apiKeyEnv: 'AST_MODEL_KEY', env: { AST_MODEL_KEY: provider.apiKey }, fetch: transport, timeoutMs: 60_000 }, {
          signal, maxTokens: 2048, messages: [
            { role: 'system', content: '你是 AST 工作台的任务负责人。只返回可审阅的文本成果。你没有工具，不能声称已操作设备、发送、发布或通过独立复核。' },
            { role: 'user', content: input },
          ],
          onUsage: usage => { if (usage) events.write({ type: 'usage', usage }) },
        })
        if (!text.trim()) throw new ServiceFault('AST_MODEL_UNAVAILABLE', 502)
        events.write({ type: 'text', text })
        return { status: 'completed', text }
      } catch (error) {
        const denied = isLlmClientError(error) && (error.httpStatus === 401 || error.httpStatus === 403)
        throw new ServiceFault(denied ? 'AST_MODEL_CREDENTIAL' : 'AST_MODEL_UNAVAILABLE', 502)
      }
    },
  }
}

export function openLocal(input: Options): Workbench {
  const provider = validateProvider(input.provider)
  const host = openHost(input.root)
  try {
    const transport: FetchLike = input.fetch ?? ((url, init) => fetch(url, { ...init, redirect: 'error' }))
    const sessionFactory = (options: DshSessionOptions) => textSession(options, provider, transport)
    const { manifest } = input
    const modelConfig = { baseURL: provider.baseURL, apiKeyEnv: 'AST_MODEL_KEY', defaultModel: provider.model }
    const conductor = createConductor({
      manifest, workspace: host.root, runRoot: join(host.root, 'runs'), model: provider.model,
      executor: new DshExecutor({ manifest, modelConfig, sessionFactory }),
      chat: { allowDelegation: false, dsh: { sessionFactory, initProfile: false, modelConfig } },
    })
    return new Workbench(host, conductor, provider.model, manifest.hierarchy.coordinator)
  } catch (error) {
    host.close()
    throw error
  }
}
