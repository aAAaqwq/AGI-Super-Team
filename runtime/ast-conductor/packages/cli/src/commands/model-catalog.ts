import { fetchRelayModelIds } from '@ast/conductor/model-catalog'
import { loadEffectiveModelConfig } from './config-inspect.js'
export { isChatModelId } from '@ast/conductor/model-catalog'

export interface ModelChoice {
  /** null = clear the session override and use the configured default. */
  readonly value: string | null
  readonly label: string
  readonly source: 'default' | 'configured' | 'relay'
}

export interface ModelCatalog {
  readonly defaultModel: string | null
  readonly choices: readonly ModelChoice[]
  readonly warning?: string
}

export interface LoadModelCatalogOptions {
  readonly cwd: string
  readonly home: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

export async function loadModelCatalog(options: LoadModelCatalogOptions): Promise<ModelCatalog> {
  const { cwd, home, env, fetchImpl, timeoutMs } = options
  const { models } = loadEffectiveModelConfig({ cwd, home, env: { ...env } })
  if (models === null) return { defaultModel: null, choices: [], warning: '未找到模型配置；运行 ast config 配置' }
  const configured = new Set([models.defaultModel, ...Object.values(models.roleModels ?? {})]
    .map(name => name.trim()).filter(Boolean))
  const choices: ModelChoice[] = [{ value: null, label: `默认 · ${models.defaultModel}`, source: 'default' }]
  for (const name of configured) {
    if (name !== models.defaultModel) choices.push({ value: name, label: name, source: 'configured' })
  }
  const apiKey = env[models.apiKeyEnv]?.trim()
  if (!apiKey) {
    return { defaultModel: models.defaultModel, choices, warning: `未设置 ${models.apiKeyEnv}，仅显示已配置模型` }
  }
  const remote = await fetchRelayModelIds(models.baseURL, apiKey, fetchImpl, timeoutMs)
  for (const id of remote.ids) {
    if (!configured.has(id)) choices.push({ value: id, label: id, source: 'relay' })
  }
  return {
    defaultModel: models.defaultModel,
    choices,
    ...(remote.warning !== undefined ? { warning: remote.warning } : {}),
  }
}
