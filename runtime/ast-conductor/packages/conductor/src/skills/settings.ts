import { existsSync, readFileSync } from 'node:fs'
import { CONFIG_SOURCE_LABELS, configFiles } from '@ast/runtime-dsh/provider-config'
import {
  LEARNING_CONFIG_FIELDS,
  LearningConfigSchema,
  issuesFromZod,
  type LearningConfig,
} from '@ast/contracts'

/**
 * Shared resolver for skill learning/maintenance settings.
 *
 * Precedence (later wins):
 *   1. `~/.ast/config.json` (user)
 *   2. `<workspace>/.ast/config.json` (project)
 *   3. `<workspace>/.ast/config.local.json` (private project overlay)
 * `AST_CONFIG` replaces the file list (explicit override) and is never treated
 * as user config. `AST_SKILL_REVIEW_INTERVAL` overrides `reviewInterval` last.
 *
 * `userAutoEdit` is only ever read from the user config file: project/local and
 * AST_CONFIG cannot grant global skill auto-editing. Invalid learning blocks
 * fail closed instead of falling back to defaults.
 */

export interface SkillSettings {
  readonly reviewInterval: number
  readonly autoEdit: boolean
  readonly userAutoEdit: boolean
  readonly curatorEnabled: boolean
  readonly intervalDays: number
  readonly staleDays: number
  readonly archiveDays: number
  readonly idleMinutes: number
}

export type SkillSettingsSource = 'user' | 'project' | 'local' | 'env' | 'default'

export interface SkillSettingsReport {
  readonly settings: SkillSettings
  readonly fieldSources: Record<keyof SkillSettings, SkillSettingsSource>
  readonly sources: Array<Exclude<SkillSettingsSource, 'default'>>
  readonly displayPaths: string[]
}

export type SkillSettingsScope = 'user' | 'project' | 'local'

export interface LoadSkillSettingsOptions {
  readonly workspace: string
  readonly home: string
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Restrict resolution to one file scope, ignoring AST_CONFIG and other layers. */
  readonly scope?: SkillSettingsScope
}

export class SkillSettingsError extends Error {
  readonly source: Exclude<SkillSettingsSource, 'default'> | undefined

  constructor(message: string, source?: Exclude<SkillSettingsSource, 'default'>) {
    super(message)
    this.name = 'SkillSettingsError'
    this.source = source
  }
}

const SOURCE_LABELS = {
  user: CONFIG_SOURCE_LABELS.home,
  project: CONFIG_SOURCE_LABELS.project,
  local: CONFIG_SOURCE_LABELS.local,
  env: CONFIG_SOURCE_LABELS.env,
} as const

type FileSource = keyof typeof SOURCE_LABELS

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalid(label: string, source: FileSource, detail: string): never {
  throw new SkillSettingsError(`learning 配置无效（${label}）：${detail}`, source)
}

function readLearningBlock(path: string, source: FileSource): LearningConfig | undefined {
  const label = SOURCE_LABELS[source]
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new SkillSettingsError(
      `无法读取配置文件：${label}（${error instanceof Error ? error.message : String(error)}）`,
      source,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new SkillSettingsError(`配置文件不是合法 JSON：${label}`, source)
  }
  if (!isRecord(parsed)) throw new SkillSettingsError(`配置根节点必须是 JSON 对象：${label}`, source)
  if (!('learning' in parsed)) return undefined
  const raw = parsed.learning
  if (!isRecord(raw)) invalid(label, source, 'learning 必须是 JSON 对象')
  const result = LearningConfigSchema.safeParse(raw)
  if (!result.success) {
    const detail = issuesFromZod(result.error.issues)
      .map((issue) => (issue.path.length > 0 ? `${issue.path}: ${issue.message}` : issue.message))
      .join('; ')
    invalid(label, source, detail)
  }
  return result.data
}

function parseEnvInterval(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new SkillSettingsError('AST_SKILL_REVIEW_INTERVAL 必须是非负整数（0 表示关闭）')
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value)) {
    throw new SkillSettingsError('AST_SKILL_REVIEW_INTERVAL 超出安全整数范围')
  }
  return value
}

export function loadSkillSettingsReport(options: LoadSkillSettingsOptions): SkillSettingsReport {
  const { workspace, home } = options
  const env = options.env ?? process.env
  const explicit = env.AST_CONFIG?.trim()

  const candidates = configFiles(workspace, home, options.scope ? undefined : explicit)
    .map(({ path, source }) => ({ path, source: source === 'home' ? 'user' as const : source }))
    .filter(({ source }) => options.scope === undefined || options.scope === source)

  const values = {
    reviewInterval: 15,
    autoEdit: true,
    userAutoEdit: false,
    curatorEnabled: true,
    intervalDays: 7,
    staleDays: 14,
    archiveDays: 30,
    idleMinutes: 120,
  }
  const fieldSources: Record<keyof SkillSettings, SkillSettingsSource> = {
    reviewInterval: 'default',
    autoEdit: 'default',
    userAutoEdit: 'default',
    curatorEnabled: 'default',
    intervalDays: 'default',
    staleDays: 'default',
    archiveDays: 'default',
    idleMinutes: 'default',
  }
  const sources: Array<Exclude<SkillSettingsSource, 'default'>> = []
  const displayPaths: string[] = []

  for (const candidate of candidates) {
    if (!existsSync(candidate.path)) {
      if (candidate.source === 'env') {
        throw new SkillSettingsError(`AST_CONFIG 指向的配置文件不存在：${explicit}`, 'env')
      }
      continue
    }
    const block = readLearningBlock(candidate.path, candidate.source)
    sources.push(candidate.source)
    displayPaths.push(SOURCE_LABELS[candidate.source])
    if (block === undefined) continue
    for (const field of LEARNING_CONFIG_FIELDS) {
      if (field === 'userAutoEdit' && candidate.source !== 'user') continue
      const value = block[field]
      if (value === undefined) continue
      ;(values as Record<string, unknown>)[field] = value
      fieldSources[field] = candidate.source
    }
  }

  const envInterval = parseEnvInterval(env.AST_SKILL_REVIEW_INTERVAL)
  if (envInterval !== undefined) {
    values.reviewInterval = envInterval
    fieldSources.reviewInterval = 'env'
  }

  return { settings: values, fieldSources, sources, displayPaths }
}

export function loadSkillSettings(
  workspace: string,
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): SkillSettings {
  return loadSkillSettingsReport({ workspace, home, env }).settings
}
