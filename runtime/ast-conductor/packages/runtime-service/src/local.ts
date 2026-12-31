import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { completeText, createConductor, isLlmClientError, type FetchLike } from '@ast/conductor'
import type { RuntimeManifest } from '@ast/contracts'
import { DshExecutor } from '@ast/executors/dsh'
import type { DshSessionLike, DshSessionOptions } from '@ast/runtime-dsh/session'
import { openHost, ServiceFault } from './host/owner.js'
import { Workbench } from './turns/workbench.js'

import { activeRoute, validateProvider, type ModelDirectory, type Provider } from './models/directory.js'
export { validateProvider, type Provider } from './models/directory.js'

type Options = {
  readonly root: string
  readonly manifest: RuntimeManifest
  readonly fetch?: FetchLike
} & ({ provider: Provider; models?: never } | { models: ModelDirectory; provider?: never })

// A text-only session reuses Conductor's transport without loading a desktop-capable tool preset.
function textSession(options: DshSessionOptions, fixed: Provider | undefined, transport: FetchLike): DshSessionLike {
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
      const turn = activeRoute.getStore()
      const provider = fixed ?? await turn?.route?.provider()
      if (!provider) throw new ServiceFault('AST_MODEL_UNAVAILABLE', 422)
      try {
        const text = await completeText({ baseURL: provider.baseURL, defaultModel: provider.model,
          apiKeyEnv: 'AST_MODEL_KEY', env: { AST_MODEL_KEY: provider.apiKey }, fetch: transport, timeoutMs: 60_000 }, {
          signal, maxTokens: 2048, messages: [
            { role: 'system', content: (turn?.intent === 'assignment' ? '你是 AST 任务负责人。按用户目标交付可审阅的文本成果。' : '你是 AST 对话助手。直接回答问题，必要时先澄清。') +
              '仅限文本。没有工具或其他成员，不能声称已委派、操作设备、发送、发布或通过独立复核。' },
            ...(turn?.history ?? []),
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
  const provider = input.provider && validateProvider(input.provider)
  const host = openHost(input.root)
  try {
    const transport: FetchLike = input.fetch ?? ((url, init) => fetch(url, { ...init, redirect: 'error' }))
    const sessionFactory = (options: DshSessionOptions) => textSession(options, provider, transport)
    const { manifest, models } = input
    // The text session resolves managed credentials per turn; the dsh transport is never enabled.
    const modelConfig = { baseURL: provider?.baseURL ?? 'https://unused.invalid/v1', apiKeyEnv: 'AST_MODEL_KEY',
      defaultModel: provider?.model ?? 'managed' }
    const conductor = createConductor({
      manifest, workspace: host.root, runRoot: join(host.root, 'runs'), model: modelConfig.defaultModel,
      executor: new DshExecutor({ manifest, modelConfig, sessionFactory }),
      chat: { allowDelegation: false, dsh: { sessionFactory, initProfile: false, modelConfig } },
    })
    return new Workbench(host, conductor, modelConfig.defaultModel, manifest.hierarchy.coordinator, models)
  } catch (error) {
    host.close()
    throw error
  }
}
