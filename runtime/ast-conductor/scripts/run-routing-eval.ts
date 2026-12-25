import { parseArgs } from 'node:util'
import {
  isAstError,
  type RuntimeManifest,
} from '@ast/contracts'
import {
  createChatClient,
  isLlmClientError,
  type ChatClient,
} from '../packages/conductor/src/llm/client.js'
import {
  DEFAULT_FIXTURES_PATH,
  DEFAULT_MANIFEST_PATH,
  acceptableDelegationPrimaries,
  computeFixtureStats,
  delegationArgsFromModelOutput,
  evaluateDelegateArgs,
  evaluateFixtureWithMockCeo,
  expectsDirectAnswer,
  loadEvalCases,
  loadEvalManifest,
  type DelegationEvaluation,
  type EvalCase,
} from './delegation-eval.js'

/**
 * CEO delegation-decision eval runner.
 *
 * The legacy classifier router is retired. The CEO session now either answers
 * directly or calls `ast_delegate`; this runner evaluates fixture tasks against
 * that decision path (validation + team assembly).
 *
 * Default (no `--live`): offline. Each fixture maps to a deterministic mock CEO
 * decision and is validated through `validateAstDelegateArguments` +
 * `assembleTeam`; no model call and no network.
 *
 * `--live`: asks the configured OpenAI-compatible relay to choose between a
 * direct reply and `ast_delegate` arguments, then validates the chosen team the
 * same way. API keys are never printed.
 */

const API_KEY_ENV = 'RELAYROUTER_API_KEY'
const BASE_URL_ENV = 'RELAYROUTER_BASE_URL'
const MODEL_ENV = 'AST_EVAL_MODEL'

const HELP = `Usage: pnpm routing:eval [--live] [--json] [--model <id>] [--base-url <url>]

Default: offline CEO delegation-decision eval over tests/fixtures/routing/cases.json.
  Every fixture maps to a mock CEO direct answer or ast_delegate call and is
  checked with the real delegation schema + team assembler. No model calls.

With --live: asks the configured OpenAI-compatible relay for each fixture to
  choose a direct reply or ast_delegate arguments, then validates the team.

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
  expected: 'delegate' | 'direct' | 'delegate-or-direct'
  kind: 'delegate' | 'direct' | 'error'
  primary: string | null
  supporting: string[]
  team_size: number | null
  acceptable_primaries: string[]
  primary_match: boolean
  team_size_in_range: boolean
  governor_required: boolean
  errors: string[]
  error: { code: string; message: string } | null
}

function expectedMode(c: EvalCase): CaseResult['expected'] {
  if (expectsDirectAnswer(c)) return 'direct'
  // Simple single-step tasks may be answered directly by the CEO or delegated to
  // one role; both are legal decisions.
  if (c.simple === true) return 'delegate-or-direct'
  return 'delegate'
}

function resultFromEvaluation(
  manifest: RuntimeManifest,
  c: EvalCase,
  evaluation: DelegationEvaluation,
): CaseResult {
  const governorRequired =
    evaluation.plan?.governor_review.required === true ||
    evaluation.plan?.tasks.some((task) => task.task.role === 'governor') === true
  const errors = [...evaluation.errors]
  if (evaluation.kind === 'direct' && expectedMode(c) === 'delegate') {
    errors.push('fixture expects a delegation, but the CEO answered directly')
  }
  if (evaluation.kind === 'delegate' && expectedMode(c) === 'direct') {
    errors.push('fixture expects a direct CEO answer, not a delegation')
  }
  return {
    id: c.id,
    category: c.category,
    expected: expectedMode(c),
    kind: evaluation.kind,
    primary: evaluation.primary ?? evaluation.decision?.primary ?? null,
    supporting: [...(evaluation.supporting ?? evaluation.decision?.supporting ?? [])],
    team_size: evaluation.teamSize ?? evaluation.decision?.team_size ?? null,
    acceptable_primaries: acceptableDelegationPrimaries(c, manifest),
    primary_match: evaluation.primaryMatch ?? evaluation.kind === 'direct',
    team_size_in_range: evaluation.teamSizeInRange ?? evaluation.kind === 'direct',
    governor_required: governorRequired,
    errors,
    error: null,
  }
}

function errorResult(c: EvalCase, info: { code: string; message: string }): CaseResult {
  return {
    id: c.id,
    category: c.category,
    expected: expectedMode(c),
    kind: 'error',
    primary: null,
    supporting: [],
    team_size: null,
    acceptable_primaries: [],
    primary_match: false,
    team_size_in_range: false,
    governor_required: false,
    errors: [info.message],
    error: info,
  }
}

function summarize(results: readonly CaseResult[]): {
  total: number
  ok: number
  ok_rate: number
  errors: number
  delegate_cases: number
  delegated: number
  direct_cases: number
  direct_answers: number
  primary_match: number
  team_size_in_range: number
} {
  const total = results.length
  const ok = results.filter((r) => r.errors.length === 0 && r.kind !== 'error').length
  const delegateCases = results.filter((r) => r.expected === 'delegate').length
  const directCases = results.filter((r) => r.expected === 'direct').length
  return {
    total,
    ok,
    ok_rate: total > 0 ? Number((ok / total).toFixed(4)) : 0,
    errors: results.filter((r) => r.error !== null).length,
    delegate_cases: delegateCases,
    delegated: results.filter((r) => r.kind === 'delegate').length,
    direct_cases: directCases,
    direct_answers: results.filter((r) => r.kind === 'direct').length,
    primary_match: results.filter((r) => r.primary_match).length,
    team_size_in_range: results.filter((r) => r.team_size_in_range).length,
  }
}

function percent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`
}

function printOfflineSummary(
  cases: readonly EvalCase[],
  manifest: RuntimeManifest,
  results: readonly CaseResult[],
  summary: ReturnType<typeof summarize>,
): void {
  const stats = computeFixtureStats(cases, manifest)
  console.log('AST routing eval — CEO delegation decision (offline, no model calls)')
  console.log(`fixtures: ${stats.total} (${DEFAULT_FIXTURES_PATH})`)
  console.log(`by category: ${Object.entries(stats.by_category).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  console.log(`roles covered: ${stats.roles_covered.length}/${stats.roles_total}`)
  console.log(`simple single-step cases: ${stats.simple_cases}`)
  console.log('')
  for (const r of results) {
    if (r.errors.length > 0) {
      console.log(`[fail] ${r.id} (${r.category}) ${r.errors.join('; ')}`)
      continue
    }
    console.log(
      `[ok] ${r.id} (${r.category}) ${r.kind} ` +
        `${r.kind === 'delegate' ? `primary=${r.primary ?? '-'} supporting=[${r.supporting.join(',')}] team=${r.team_size ?? '-'}` : 'reply'} ` +
        `governor=${r.governor_required ? 'required' : 'not_required'}`,
    )
  }
  console.log('')
  console.log('Summary')
  console.log(`  valid decisions: ${summary.ok}/${summary.total} (${percent(summary.ok_rate)})`)
  console.log(`  delegate fixtures: ${summary.delegate_cases}, delegated: ${summary.delegated}`)
  console.log(`  direct fixtures: ${summary.direct_cases}, direct answers: ${summary.direct_answers}`)
  console.log(`  primary match: ${summary.primary_match}/${summary.total}`)
  console.log(`  team size in range: ${summary.team_size_in_range}/${summary.total}`)
}

const LIVE_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['reply', 'delegate'] },
    reply: { type: 'string' },
    brief: { type: 'string' },
    primary: { type: 'string' },
    supporting: { type: 'array', items: { type: 'string' } },
    intent: { type: ['string', 'null'] },
    assumption: { type: ['string', 'null'] },
  },
  required: ['action'],
  additionalProperties: false,
}

function buildLivePrompt(manifest: RuntimeManifest, goal: string): { system: string; user: string } {
  const maxTeam = Math.min(manifest.hierarchy.recommended_max_threads, manifest.roles.length)
  const roleLines = manifest.roles
    .map(
      (role) =>
        `- ${role.id} | ${role.name} | trigger: ${role.trigger} | boundary: ${role.boundary} | do_not_use_when: ${role.do_not_use_when}`,
    )
    .join('\n')
  const system = [
    'You are the AST CEO coordinator. Decide whether to answer the user directly or delegate via ast_delegate.',
    '- Answer directly for simple questions, ambiguous requests that need clarification, and out-of-scope/unsafe requests.',
    '- Delegate when professional C-suite work is required. Return ast_delegate arguments: brief, primary, supporting, optional intent/assumption.',
    `- primary must be one roster role id and must not be "${manifest.hierarchy.coordinator}". supporting must be distinct, must not include primary or the coordinator, and the total team must be <= ${maxTeam}.`,
    '- supporting roles may only accompany a manager/coordinator primary that can delegate; leaf roles cannot lead a team.',
    '- Return exactly one JSON object: {"action":"reply","reply":"..."} or {"action":"delegate","brief":"...","primary":"...","supporting":[...]}',
    '- No markdown fences, no commentary, no extra fields.',
  ].join('\n')
  const user = [
    '# Task goal',
    goal.trim(),
    '',
    `# Roles (${manifest.roles.length} roles in roster)`,
    'Format: id | name | trigger | boundary | do_not_use_when',
    roleLines,
    '',
    `# Team constraints`,
    `- coordinator (never a delegate target): ${manifest.hierarchy.coordinator}`,
    `- max team size: ${maxTeam}`,
    `- escalation guidance (reference only): ${manifest.intent.policy}`,
  ].join('\n')
  return { system, user }
}

async function evaluateLiveCase(
  manifest: RuntimeManifest,
  client: ChatClient,
  model: string,
  c: EvalCase,
  secret: string | undefined,
): Promise<CaseResult> {
  try {
    const prompt = buildLivePrompt(manifest, c.goal)
    const raw = await client.completeStructured<Record<string, unknown>>({
      model,
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      schema: LIVE_RESPONSE_SCHEMA,
      schemaName: 'ceo_delegation_decision',
    })
    const action = raw['action']
    if (action === 'reply') {
      const reply = typeof raw['reply'] === 'string' ? raw['reply'].trim() : ''
      if (reply.length === 0) {
        return errorResult(c, { code: 'AST_SCHEMA_INVALID', message: 'reply action requires a non-empty reply' })
      }
      return resultFromEvaluation(manifest, c, { ok: expectsDirectAnswer(c) || c.simple === true, kind: 'direct', errors: [] })
    }
    if (action === 'delegate') {
      const args = delegationArgsFromModelOutput(raw)
      if (args === undefined) {
        return errorResult(c, { code: 'AST_SCHEMA_INVALID', message: 'delegate action requires string brief and primary' })
      }
      return resultFromEvaluation(manifest, c, evaluateDelegateArgs(manifest, c, args))
    }
    return errorResult(c, { code: 'AST_SCHEMA_INVALID', message: `unsupported action: ${String(action)}` })
  } catch (error) {
    return errorResult(c, errorInfo(error, secret))
  }
}

function printLiveSummary(
  model: string,
  baseURL: string,
  results: readonly CaseResult[],
  summary: ReturnType<typeof summarize>,
): void {
  console.log('AST routing eval — CEO delegation decision (live)')
  console.log(`model: ${model}`)
  console.log(`endpoint: ${displayEndpoint(baseURL)}`)
  console.log(`api key: ${API_KEY_ENV} (present, value not printed)`)
  console.log('')
  for (const r of results) {
    if (r.kind === 'error') {
      console.log(`[error] ${r.id} (${r.category}) ${r.error?.code ?? 'AST_EVAL_ERROR'}: ${r.error?.message ?? ''}`)
      continue
    }
    const flags = [
      r.errors.length === 0 ? 'ok' : 'mismatch',
      r.primary_match ? 'primary_match' : 'primary_miss',
      r.team_size_in_range ? 'size_ok' : 'size_out_of_range',
      r.governor_required ? 'governor' : 'no_governor',
    ].join(',')
    console.log(
      `[${r.errors.length === 0 ? 'ok' : 'fail'}] ${r.id} (${r.category}) ${r.kind} ` +
        `primary=${r.primary ?? '-'} supporting=[${r.supporting.join(',')}] team=${r.team_size ?? '-'} ${flags}`,
    )
    if (r.errors.length > 0) console.log(`    ${r.errors.join('; ')}`)
  }
  console.log('')
  console.log('Summary')
  console.log(`  valid decisions: ${summary.ok}/${summary.total} (${percent(summary.ok_rate)})`)
  console.log(`  delegate fixtures: ${summary.delegate_cases}, delegated: ${summary.delegated}`)
  console.log(`  direct fixtures: ${summary.direct_cases}, direct answers: ${summary.direct_answers}`)
  console.log(`  primary match: ${summary.primary_match}/${summary.total}`)
  console.log(`  team size in range: ${summary.team_size_in_range}/${summary.total}`)
  console.log(`  errors: ${summary.errors}`)
}

async function runOffline(
  cases: readonly EvalCase[],
  manifest: RuntimeManifest,
  options: CliOptions,
): Promise<number> {
  const results = cases.map((c) => resultFromEvaluation(manifest, c, evaluateFixtureWithMockCeo(manifest, c)))
  const summary = summarize(results)
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          mode: 'offline',
          fixtures: DEFAULT_FIXTURES_PATH,
          stats: computeFixtureStats(cases, manifest),
          summary,
          results,
        },
        null,
        2,
      ),
    )
  } else {
    printOfflineSummary(cases, manifest, results, summary)
  }
  return summary.ok === summary.total ? 0 : 1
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
    results.push(await evaluateLiveCase(manifest, client, model, c, secret))
  }
  const summary = summarize(results)
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          mode: 'live',
          fixtures: DEFAULT_FIXTURES_PATH,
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
    printLiveSummary(model, baseURL, results, summary)
  }
  return summary.ok === summary.total ? 0 : 1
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
    cases = loadEvalCases()
    manifest = loadEvalManifest()
  } catch (error) {
    console.error(`routing eval: failed to load fixtures/manifest: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }

  return options.live ? runLive(cases, manifest, options) : runOffline(cases, manifest, options)
}

process.exitCode = await main()
