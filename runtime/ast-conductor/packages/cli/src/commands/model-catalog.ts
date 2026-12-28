import { loadEffectiveModelConfig } from './config-inspect.js'

export interface ModelChoice {
  /** null = clear the session override and use the configured default. */
  readonly value: string | null
  readonly label: string
  readonly source: 'default' | 'configured' | 'relay'
}

export interface ModelCatalog {
  readonly defaultModel: string | null
  readonly choices: readonly ModelChoice[]
  /** Why the relay model list is missing/degraded; never contains secrets. */
  readonly warning?: string
}

export interface LoadModelCatalogOptions {
  readonly cwd: string
  readonly home: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

const ROUTE_FETCH_TIMEOUT_MS = 5_000

/**
 * OpenAI-compatible relays list media/embedding models next to chat models.
 * Keep the picker focused on chat-capable ids; configured models are always
 * included regardless of this filter.
 */
const NON_CHAT_MODEL_RE =
  /(^|[-_.])(speech|tts|asr|whisper|audio|image|img|video|embedding|embed|rerank|moderation|music|voice)([-_.\d]|$)|seedream|seedance|hailuo|sora|veo|kling|flux|dall-?e|^image-|^speech-|^text-embedding|minimax-h3/i

export function isChatModelId(id: string): boolean {
  return id.trim().length > 0 && !NON_CHAT_MODEL_RE.test(id)
}

async function fetchRelayModelIds(
  baseURL: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ ids: string[]; warning?: string }> {
  try {
    const response = await fetchImpl(`${baseURL.replace(/\/+$/, '')}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      return { ids: [], warning: `中转 /models 返回 HTTP ${response.status}，仅显示已配置模型` }
    }
    const body: unknown = await response.json()
    const data =
      typeof body === 'object' && body !== null && Array.isArray((body as { data?: unknown }).data)
        ? ((body as { data: unknown[] }).data)
        : []
    const ids: string[] = []
    for (const item of data) {
      if (typeof item !== 'object' || item === null) continue
      const id = (item as { id?: unknown }).id
      if (typeof id === 'string' && id.trim().length > 0) ids.push(id.trim())
    }
    return { ids }
  } catch (error) {
    const reason = error instanceof Error && error.name === 'TimeoutError' ? '超时' : '网络错误'
    return { ids: [], warning: `中转 /models 获取失败（${reason}），仅显示已配置模型` }
  }
}

/** Build the `/model` picker catalog: configured models first, then relay chat models. */
export async function loadModelCatalog(options: LoadModelCatalogOptions): Promise<ModelCatalog> {
  const env = options.env
  const report = loadEffectiveModelConfig({ cwd: options.cwd, home: options.home, env: { ...env } })
  const models = report.models
  if (models === null) {
    return { defaultModel: null, choices: [], warning: '未找到模型配置；运行 ast config 配置' }
  }

  const configured: string[] = []
  const addConfigured = (name: string): void => {
    if (name.trim().length > 0 && !configured.includes(name)) configured.push(name)
  }
  addConfigured(models.defaultModel)
  for (const model of Object.values(models.roleModels ?? {})) addConfigured(model)

  const choices: ModelChoice[] = [
    { value: null, label: `默认 · ${models.defaultModel}`, source: 'default' },
  ]
  for (const name of configured) {
    if (name === models.defaultModel) continue
    choices.push({ value: name, label: name, source: 'configured' })
  }

  const apiKey = env[models.apiKeyEnv]?.trim()
  if (apiKey === undefined || apiKey.length === 0) {
    return { defaultModel: models.defaultModel, choices, warning: `未设置 ${models.apiKeyEnv}，仅显示已配置模型` }
  }
  const remote = await fetchRelayModelIds(
    models.baseURL,
    apiKey,
    options.fetchImpl ?? fetch,
    options.timeoutMs ?? ROUTE_FETCH_TIMEOUT_MS,
  )
  const seen = new Set(configured)
  for (const id of [...new Set(remote.ids)].sort((left, right) => left.localeCompare(right))) {
    if (seen.has(id) || !isChatModelId(id)) continue
    seen.add(id)
    choices.push({ value: id, label: id, source: 'relay' })
  }
  return {
    defaultModel: models.defaultModel,
    choices,
    ...(remote.warning !== undefined ? { warning: remote.warning } : {}),
  }
}
