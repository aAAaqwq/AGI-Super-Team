import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  RoutingDecisionSchema,
  isAstError,
  parseRuntimeManifest,
  validateRoutingDecision,
  type RoutingDecision,
  type RuntimeManifest,
} from '@ast/contracts'
import {
  createChatClient,
  isLlmClientError,
  type ChatClient,
} from '../packages/conductor/src/llm/client.js'
import { DEFAULT_CONFIDENCE_THRESHOLD, routeTask } from '../packages/conductor/src/router/router.js'

/**
 * Routing eval runner.
 *
 * Default (no `--live`): dry-run only. Prints fixture statistics and exits 0 —
 * never constructs an LLM client and never makes a network or paid call.
 *
 * `--live`: reads RELAYROUTER_BASE_URL / RELAYROUTER_API_KEY / AST_EVAL_MODEL
 * (or --model / --base-url), builds the real OpenAI-compatible ChatClient,
 * routes every fixture through `routeTask`, and reports per-case results plus
 * aggregate metrics. API keys are never printed.
 */

const scriptDir = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(scriptDir, '..')
const defaultFixturesPath = resolve(packageRoot, 'tests', 'fixtures', 'routing', 'cases.json')
const defaultManifestPath = resolve(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')

const API_KEY_ENV = 'RELAYROUTER_API_KEY'
const BASE_URL_ENV = 'RELAYROUTER_BASE_URL'
const MODEL_ENV = 'AST_EVAL_MODEL'

const ESCALATION_VALUES = [false, 'collaboration', 'ceo', 'governor', 'human-gate'] as const
type Escalation = (typeof ESCALATION_VALUES)[number]

interface EvalCase {
  id: string
  goal: string
  category: string
  expected_primary?: string
  acceptable_primaries: string[]
  team_size_range: [number, number]
  expect_escalation: Escalation
  approval_gate?: string
  simple?: boolean
  notes: string
}

const HELP = `Usage: pnpm routing:eval [--live] [--json] [--model <id>] [--base-url <url>]

Default: dry-run. Prints fixture statistics and exits 0 without calling any model.
With --live: calls the configured OpenAI-compatible relay for every fixture.

Environment for --live:
  ${BASE_URL_ENV}   API root URL (may be overridden with --base-url)
  ${API_KEY_ENV}    API key value (never printed or stored)
  ${MODEL_ENV}      Model id (may be overridden with --model)

Options:
  --live           Run the real model evaluation (network + possibly paid calls)
  --json           Print machine-readable JSON
  --model <id>     Model id override for --live
  --base-url <url> API root URL override for --live
  -h, --help       Show this help`

interface CliOptions {
  live: boolean
  json: boolean
  model?: string | undefined
  baseUrl?: string | undefined
  help: boolean
}

function parseCliArgs(argv: string[]): CliOptions {
  const parsed = parseArgs({
    args: argv,
    options: {
      live: { type: 'boolean' },
      json: { type: 'boolean' },
      model: { type: 'string' },
      'base-url': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  })
  return {
    live: parsed.values.live === true,
    json: parsed.values.json === true,
    model: typeof parsed.values.model === 'string' ? parsed.values.model : undefined,
    baseUrl: typeof parsed.values['base-url'] === 'string' ? parsed.values['base-url'] : undefined,
    help: parsed.values.help === true,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isEvalCase(value: unknown): value is EvalCase {
  if (!isRecord(value)) return false
  if (typeof value['id'] !== 'string' || value['id'].trim() === '') return false
  if (typeof value['goal'] !== 'string' || value['goal'].trim() === '') return false
  if (typeof value['category'] !== 'string' || value['category'].trim() === '') return false
  if (value['expected_primary'] !== undefined && typeof value['expected_primary'] !== 'string') return false
  if (!isStringArray(value['acceptable_primaries']) || value['acceptable_primaries'].length === 0) return false
  const range = value['team_size_range']
  if (!Array.isArray(range) || range.length !== 2 || typeof range[0] !== 'number' || typeof range[1] !== 'number') {
    return false
  }
  if (!(ESCALATION_VALUES as readonly unknown[]).includes(value['expect_escalation'])) return false
  if (value['approval_gate'] !== undefined && typeof value['approval_gate'] !== 'string') return false
  if (value['simple'] !== undefined && typeof value['simple'] !== 'boolean') return false
  return typeof value['notes'] === 'string'
}

function loadCases(path: string): EvalCase[] {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!Array.isArray(parsed)) throw new Error(`${path}: fixture root must be a JSON array`)
  const cases = parsed.filter(isEvalCase)
  if (cases.length !== parsed.length) {
    throw new Error(`${path}: every fixture case must satisfy the eval-case shape`)
  }
  return cases
}

function loadManifest(path: string): RuntimeManifest {
  return parseRuntimeManifest(JSON.parse(readFileSync(path, 'utf8')))
}

function acceptablePrimaries(c: EvalCase): string[] {
  if (c.acceptable_primaries.length > 0) return c.acceptable_primaries
  return c.expected_primary !== undefined ? [c.expected_primary] : []
}

function increment(counter: Record<string, number>, key: string): void {
  counter[key] = (counter[key] ?? 0) + 1
}

function sortedRecord(counter: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(counter).sort(([a], [b]) => a.localeCompare(b)))
}

interface FixtureStats {
  total: number
  by_category: Record<string, number>
  by_expected_primary: Record<string, number>
  roles_covered: string[]
  roles_total: number
  simple_cases: number
  team_size: { min: number; max: number; avg_min: number; avg_max: number }
  escalation: Record<string, number>
}

function computeStats(cases: readonly EvalCase[], manifest: RuntimeManifest): FixtureStats {
  const byCategory: Record<string, number> = {}
  const byPrimary: Record<string, number> = {}
  const byEscalation: Record<string, number> = {}
  const covered = new Set<string>()
  let simpleCases = 0
  let sumMin = 0
  let sumMax = 0
  let minTeam = Number.POSITIVE_INFINITY
  let maxTeam = 0

  for (const c of cases) {
    increment(byCategory, c.category)
    const acceptable = acceptablePrimaries(c)
    const primary = c.expected_primary ?? acceptable[0] ?? 'unknown'
    increment(byPrimary, primary)
    increment(byEscalation, String(c.expect_escalation))
    for (const id of acceptable) covered.add(id)
    if (c.simple === true) simpleCases += 1
    const [min, max] = c.team_size_range
    sumMin += min
    sumMax += max
    minTeam = Math.min(minTeam, min)
    maxTeam = Math.max(maxTeam, max)
  }

  const count = cases.length
  return {
    total: count,
    by_category: sortedRecord(byCategory),
    by_expected_primary: sortedRecord(byPrimary),
    roles_covered: [...covered].sort(),
    roles_total: manifest.roles.length,
    simple_cases: simpleCases,
    team_size: {
      min: count > 0 ? minTeam : 0,
      max: maxTeam,
      avg_min: count > 0 ? Number((sumMin / count).toFixed(2)) : 0,
      avg_max: count > 0 ? Number((sumMax / count).toFixed(2)) : 0,
    },
    escalation: sortedRecord(byEscalation),
  }
}

function redact(text: string, secret: string | undefined): string {
  if (secret === undefined || secret.length === 0) return text
  return text.split(secret).join('[redacted]')
}

function displayEndpoint(raw: string): string {
  try {
    const url = new URL(raw)
    url.username = ''
    url.password = ''
    return `${url.origin}${url.pathname.replace(/\/$/, '')}`
  } catch {
    return '(invalid base URL)'
  }
}

function errorInfo(error: unknown, secret: string | undefined): { code: string; message: string } {
  if (isLlmClientError(error)) return { code: error.code, message: redact(error.message, secret) }
  if (isAstError(error)) return { code: error.code, message: redact(error.message, secret) }
  const message = error instanceof Error ? error.message : String(error)
  return { code: 'AST_EVAL_ERROR', message: redact(message, secret) }
}

interface CaseResult {
  id: string
  category: string
  acceptable_primaries: string[]
  primary: string | null
  supporting: string[]
  team_size: number | null
  confidence: number | null
  escalation_reason: string | null
  assumption: string | null
  schema_valid: boolean
  primary_match: boolean
  team_size_in_range: boolean
  low_confidence_fallback: boolean
  error: { code: string; message: string } | null
}

function evaluateDecision(c: EvalCase, decision: RoutingDecision, manifest: RuntimeManifest): CaseResult {
  let schemaValid = RoutingDecisionSchema.safeParse(decision).success
  if (schemaValid) {
    try {
      validateRoutingDecision(decision, manifest)
    } catch {
      schemaValid = false
    }
  }
  const acceptable = acceptablePrimaries(c)
  const [min, max] = c.team_size_range
  return {
    id: c.id,
    category: c.category,
    acceptable_primaries: acceptable,
    primary: decision.primary,
    supporting: decision.supporting,
    team_size: decision.team_size,
    confidence: decision.confidence,
    escalation_reason: decision.escalation_reason,
    assumption: decision.assumption,
    schema_valid: schemaValid,
    primary_match: acceptable.includes(decision.primary),
    team_size_in_range: decision.team_size >= min && decision.team_size <= max,
    low_confidence_fallback:
      decision.confidence < DEFAULT_CONFIDENCE_THRESHOLD &&
      decision.assumption !== null &&
      decision.team_size === 1,
    error: null,
  }
}

function errorResult(c: EvalCase, info: { code: string; message: string }): CaseResult {
  return {
    id: c.id,
    category: c.category,
    acceptable_primaries: acceptablePrimaries(c),
    primary: null,
    supporting: [],
    team_size: null,
    confidence: null,
    escalation_reason: null,
    assumption: null,
    schema_valid: false,
    primary_match: false,
    team_size_in_range: false,
    low_confidence_fallback: false,
    error: info,
  }
}

interface LiveSummary {
  total: number
  completed: number
  errors: number
  schema_valid_count: number
  schema_valid_rate: number
  primary_match_count: number
  primary_match_rate: number
  team_size_in_range_count: number
  team_size_in_range_rate: number
  avg_team_size: number
  low_confidence_fallback_count: number
}

function summarize(results: readonly CaseResult[]): LiveSummary {
  const total = results.length
  const completed = results.filter((r) => r.error === null).length
  const schemaValid = results.filter((r) => r.schema_valid).length
  const primaryMatch = results.filter((r) => r.primary_match).length
  const teamInRange = results.filter((r) => r.team_size_in_range).length
  const teamSizes = results.map((r) => r.team_size).filter((size): size is number => size !== null)
  const avgTeamSize =
    teamSizes.length > 0 ? Number((teamSizes.reduce((sum, size) => sum + size, 0) / teamSizes.length).toFixed(2)) : 0
  const rate = (numerator: number): number => (total > 0 ? Number((numerator / total).toFixed(4)) : 0)
  return {
    total,
    completed,
    errors: total - completed,
    schema_valid_count: schemaValid,
    schema_valid_rate: rate(schemaValid),
    primary_match_count: primaryMatch,
    primary_match_rate: rate(primaryMatch),
    team_size_in_range_count: teamInRange,
    team_size_in_range_rate: rate(teamInRange),
    avg_team_size: avgTeamSize,
    low_confidence_fallback_count: results.filter((r) => r.low_confidence_fallback).length,
  }
}

function percent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`
}

function printDryRun(stats: FixtureStats, fixturesPath: string): void {
  console.log('AST routing eval — dry-run (no model calls)')
  console.log(`fixtures: ${stats.total} (${fixturesPath})`)
  console.log(`by category: ${Object.entries(stats.by_category).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  console.log(`by expected primary: ${Object.entries(stats.by_expected_primary).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  console.log(`roles covered: ${stats.roles_covered.length}/${stats.roles_total}`)
  console.log(`simple single-step cases: ${stats.simple_cases}`)
  console.log(
    `team_size_range: min=${stats.team_size.min} max=${stats.team_size.max} avg=[${stats.team_size.avg_min}, ${stats.team_size.avg_max}]`,
  )
  console.log(`escalation expectations: ${Object.entries(stats.escalation).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  console.log(
    `hint: pass --live with ${BASE_URL_ENV}, ${API_KEY_ENV}, ${MODEL_ENV} (or --model) to call the real model.`,
  )
}

function printLiveSummary(
  model: string,
  baseURL: string,
  summary: LiveSummary,
  results: readonly CaseResult[],
): void {
  console.log('AST routing eval — live')
  console.log(`model: ${model}`)
  console.log(`endpoint: ${displayEndpoint(baseURL)}`)
  console.log(`api key: ${API_KEY_ENV} (present, value not printed)`)
  console.log('')
  for (const r of results) {
    if (r.error !== null) {
      console.log(`[error] ${r.id} (${r.category}) ${r.error.code}: ${r.error.message}`)
      continue
    }
    const flags = [
      r.primary_match ? 'primary_match' : 'primary_miss',
      r.team_size_in_range ? 'size_ok' : 'size_out_of_range',
      r.low_confidence_fallback ? 'low_conf_fallback' : 'confident',
    ].join(',')
    console.log(
      `[ok] ${r.id} (${r.category}) primary=${r.primary ?? '-'} supporting=[${r.supporting.join(',')}] ` +
        `team=${r.team_size ?? '-'} conf=${r.confidence ?? '-'} ${flags}`,
    )
  }
  console.log('')
  console.log('Summary')
  console.log(`  schema valid: ${summary.schema_valid_count}/${summary.total} (${percent(summary.schema_valid_rate)})`)
  console.log(`  primary match: ${summary.primary_match_count}/${summary.total} (${percent(summary.primary_match_rate)})`)
  console.log(
    `  team_size in range: ${summary.team_size_in_range_count}/${summary.total} (${percent(summary.team_size_in_range_rate)})`,
  )
  console.log(`  avg team_size: ${summary.avg_team_size}`)
  console.log(`  low-confidence fallbacks: ${summary.low_confidence_fallback_count}`)
  console.log(`  errors: ${summary.errors}`)
}

async function runLive(
  cases: readonly EvalCase[],
  manifest: RuntimeManifest,
  options: CliOptions,
): Promise<number> {
  const env = process.env
  const baseURL = options.baseUrl ?? env[BASE_URL_ENV]
  const model = options.model ?? env[MODEL_ENV]
  const missing: string[] = []
  if (baseURL === undefined || baseURL.trim() === '') missing.push(`${BASE_URL_ENV} (or --base-url)`)
  if (env[API_KEY_ENV] === undefined || env[API_KEY_ENV] === '') missing.push(API_KEY_ENV)
  if (model === undefined || model.trim() === '') missing.push(`${MODEL_ENV} (or --model)`)

  if (missing.length > 0 || baseURL === undefined || model === undefined) {
    console.error(`routing eval: missing required configuration for --live: ${missing.join(', ')}`)
    console.error('No network request was made. API key values are never printed.')
    return 2
  }

  const secret = env[API_KEY_ENV]
  let client: ChatClient
  try {
    client = createChatClient({
      baseURL,
      apiKeyEnv: API_KEY_ENV,
      defaultModel: model,
      env,
    })
  } catch (error) {
    const info = errorInfo(error, secret)
    console.error(`routing eval: failed to construct ChatClient (${info.code}): ${info.message}`)
    return 2
  }

  const results: CaseResult[] = []
  for (const c of cases) {
    try {
      const decision = await routeTask({
        goal: c.goal,
        manifest,
        client,
        model,
        policyHash: manifest.sources.policy_hash,
      })
      results.push(evaluateDecision(c, decision, manifest))
    } catch (error) {
      results.push(errorResult(c, errorInfo(error, secret)))
    }
  }

  const summary = summarize(results)
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          mode: 'live',
          fixtures: defaultFixturesPath,
          model,
          endpoint: displayEndpoint(baseURL),
          summary,
          results,
        },
        null,
        2,
      ),
    )
  } else {
    printLiveSummary(model, baseURL, summary, results)
  }

  const allValid = summary.errors === 0 && summary.schema_valid_count === summary.total
  return allValid ? 0 : 1
}

async function main(): Promise<number> {
  const options = parseCliArgs(process.argv.slice(2))
  if (options.help) {
    console.log(HELP)
    return 0
  }

  let cases: EvalCase[]
  let manifest: RuntimeManifest
  try {
    cases = loadCases(defaultFixturesPath)
    manifest = loadManifest(defaultManifestPath)
  } catch (error) {
    console.error(`routing eval: failed to load fixtures/manifest: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }

  const stats = computeStats(cases, manifest)
  if (!options.live) {
    if (options.json) {
      console.log(
        JSON.stringify({ mode: 'dry-run', fixtures: defaultFixturesPath, stats }, null, 2),
      )
    } else {
      printDryRun(stats, defaultFixturesPath)
    }
    return 0
  }

  return runLive(cases, manifest, options)
}

process.exitCode = await main()
