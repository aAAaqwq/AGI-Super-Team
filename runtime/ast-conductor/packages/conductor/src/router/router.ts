import {
  AST_ERROR_CODES,
  AstError,
  LOW_CONFIDENCE_THRESHOLD,
  RoutingDecisionSchema,
  generateJsonSchema,
  validateRoutingDecision,
  type RoutingDecision,
  type RuntimeManifest,
} from '@ast/contracts'
import {
  LlmClientError,
  type ChatClient,
  type ChatMessage,
  type ValidationResult,
} from '../llm/client.js'
import { buildRouterPrompt } from './prompt.js'

/**
 * Model-driven task router.
 *
 * The model reads the goal and the manifest roster and proposes a routing
 * decision. This module only enforces the contract (valid roster ids, team
 * size limits, CEO escalation rule) and the low-confidence policy; it contains
 * no vertical-scenario or keyword→role routing table.
 */

export const DEFAULT_CONFIDENCE_THRESHOLD = 0.6
export const ROUTING_DECISION_SCHEMA_NAME = 'routing_decision'

const STRUCTURED_CLIENT_ERROR_CODES = new Set([
  'AST_STRUCTURED_PARSE_FAILED',
  'AST_STRUCTURED_INVALID',
  'AST_STRUCTURED_FAILED',
])

export interface RouteTaskInput {
  goal: string
  manifest: RuntimeManifest
  client: ChatClient
  model?: string | undefined
  policyHash?: string | undefined
  confidenceThreshold?: number | undefined
  signal?: AbortSignal | undefined
}

export type CandidateValidation =
  | { ok: true; decision: RoutingDecision }
  | { ok: false; errors: string[] }

export interface CandidateHints {
  intent?: string | undefined
  primary?: string | undefined
  supporting: string[]
  confidence?: number | undefined
}

export interface ConservativeFallbackInput {
  goal: string
  manifest: RuntimeManifest
  candidate?: CandidateHints | undefined
  /** Human-readable reason the fallback triggered (kept short). */
  reason: string
  policyHash?: string | undefined
}

export interface RoutingDecisionJsonSchema {
  [key: string]: unknown
}

/** Routing-decision JSON Schema derived from the contracts source of truth. */
export function routingDecisionJsonSchema(): RoutingDecisionJsonSchema {
  const generated = generateJsonSchema('routing-decision') as Record<string, unknown>
  const schema: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(generated)) {
    // Transport-only metadata is not needed inside response_format.json_schema.
    if (key === '$schema' || key === '$id' || key === 'title' || key === 'description') continue
    schema[key] = value
  }
  return schema
}

function formatZodIssues(issues: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey>; message: string }>): string[] {
  return issues.map((issue) => {
    const path = Array.isArray(issue.path) ? issue.path.map((part) => String(part)).join('.') : ''
    return path.length > 0 ? `${path}: ${issue.message}` : issue.message
  })
}

function validateRoutingShape(value: unknown): ValidationResult<RoutingDecision> {
  const parsed = RoutingDecisionSchema.safeParse(value)
  if (parsed.success) return { ok: true, value: parsed.data }
  const errors = formatZodIssues(parsed.error.issues)
  return { ok: false, errors: errors.length > 0 ? errors : ['routing decision failed schema validation'] }
}

/**
 * Validate a model-produced candidate against both the schema and the manifest
 * roster/team constraints. Low confidence is NOT rejected here: it is handled
 * by the conservative single-role fallback in `routeTask`.
 */
export function validateRoutingCandidate(value: unknown, manifest: RuntimeManifest): CandidateValidation {
  const structural = validateRoutingShape(value)
  if (!structural.ok) return { ok: false, errors: [...structural.errors] }

  const decision = structural.value
  const errors: string[] = []
  const roleIds = new Set(manifest.roles.map((role) => role.id))

  if (!roleIds.has(decision.primary)) {
    errors.push(`primary role "${decision.primary}" is not in the manifest roster`)
  }
  const seen = new Set<string>()
  for (const supporting of decision.supporting) {
    if (!roleIds.has(supporting)) {
      errors.push(`supporting role "${supporting}" is not in the manifest roster`)
    }
    if (seen.has(supporting)) {
      errors.push(`supporting role "${supporting}" is listed more than once`)
    }
    seen.add(supporting)
  }
  if (decision.supporting.includes(decision.primary)) {
    errors.push('supporting roles must not include the primary role')
  }
  if (decision.team_size !== 1 + decision.supporting.length) {
    errors.push(
      `team_size (${decision.team_size}) must equal 1 + supporting.length (${1 + decision.supporting.length})`,
    )
  }
  const maxTeamSize = Math.max(1, Math.min(manifest.hierarchy.recommended_max_threads, manifest.roles.length))
  if (decision.team_size > maxTeamSize) {
    errors.push(`team_size (${decision.team_size}) exceeds the manifest team limit (${maxTeamSize})`)
  }
  if (decision.primary === 'ceo' && (decision.escalation_reason === null || decision.escalation_reason.trim() === '')) {
    errors.push('a CEO-routed decision requires a non-empty escalation_reason')
  }

  return errors.length === 0 ? { ok: true, decision } : { ok: false, errors }
}

function extractHints(raw: unknown): CandidateHints {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { supporting: [] }
  const record = raw as Record<string, unknown>
  const hints: CandidateHints = { supporting: [] }
  if (typeof record['intent'] === 'string' && record['intent'].trim() !== '') {
    hints.intent = record['intent'].trim()
  }
  if (typeof record['primary'] === 'string') hints.primary = record['primary']
  if (Array.isArray(record['supporting'])) {
    hints.supporting = record['supporting'].filter((item): item is string => typeof item === 'string')
  }
  if (typeof record['confidence'] === 'number' && Number.isFinite(record['confidence'])) {
    hints.confidence = Math.min(1, Math.max(0, record['confidence']))
  }
  return hints
}

function chooseConservativePrimary(candidate: CandidateHints | undefined, manifest: RuntimeManifest): string {
  const roleIds = new Set(manifest.roles.map((role) => role.id))
  const preferred: string[] = []
  if (candidate?.primary !== undefined) preferred.push(candidate.primary)
  if (candidate !== undefined) preferred.push(...candidate.supporting)
  // CEO is only for escalation; a conservative single-role fallback avoids it
  // unless the manifest has no other usable role.
  for (const id of preferred) {
    if (id !== 'ceo' && roleIds.has(id)) return id
  }
  const nonCeo = manifest.roles.find((role) => role.id !== 'ceo' && role.id !== 'governor')
  if (nonCeo !== undefined) return nonCeo.id
  const fallbackNonCeo = manifest.roles.find((role) => role.id !== 'ceo')
  if (fallbackNonCeo !== undefined) return fallbackNonCeo.id
  return manifest.hierarchy.coordinator
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/**
 * Build the most conservative single-role decision:
 * team_size=1, supporting=[], escalation_reason=null, with an explicit
 * assumption so the user can see and override the routing hypothesis.
 */
export function buildConservativeDecision(input: ConservativeFallbackInput): RoutingDecision {
  const { goal, manifest, candidate } = input
  const primary = chooseConservativePrimary(candidate, manifest)
  // Degenerate roster (only ceo): the contract requires an escalation reason.
  const escalationReason = primary === 'ceo' ? 'Only the coordinator role is available as a single-role fallback' : null
  const intent =
    candidate?.intent !== undefined && candidate.intent.trim() !== ''
      ? truncate(candidate.intent.trim(), 200)
      : truncate(`undetermined: ${goal}`, 200)
  const confidence = candidate?.confidence ?? 0
  const assumption = buildAssumption(input, primary)
  return {
    schemaVersion: 1,
    intent,
    primary,
    supporting: [],
    team_size: 1,
    escalation_reason: escalationReason,
    confidence,
    assumption,
    ...(input.policyHash !== undefined ? { policy_hash: input.policyHash } : {}),
  }
}

function buildAssumption(input: ConservativeFallbackInput, primary: string): string {
  const { candidate, reason } = input
  const reasonText = truncate(reason, 240)
  if (candidate !== undefined && (candidate.primary !== undefined || candidate.confidence !== undefined)) {
    const originalPrimary = candidate.primary ?? 'unknown'
    const supporting = candidate.supporting.length > 0 ? candidate.supporting.join(', ') : 'none'
    const confidence = candidate.confidence !== undefined ? String(candidate.confidence) : 'unknown'
    return (
      `${reasonText}；按最保守单角色方案选择 ${primary}（原候选 primary=${originalPrimary}，` +
      `supporting=[${supporting}]，confidence=${confidence}）。可随时改派。`
    )
  }
  return `${reasonText}；按最保守单角色方案回退到 ${primary} 继续执行。可随时改派。`
}

function feedbackMessages(base: ChatMessage[], previous: unknown, errors: readonly string[]): ChatMessage[] {
  let previousText: string
  try {
    previousText = typeof previous === 'string' ? previous : (JSON.stringify(previous) ?? '{}')
  } catch {
    previousText = '{}'
  }
  const errorSummary = truncate(errors.join('; '), 600)
  return [
    ...base,
    { role: 'assistant', content: previousText },
    {
      role: 'user',
      content:
        `Your previous routing decision was rejected by the runtime validator: ${errorSummary}. ` +
        'Reply with only the corrected single JSON object: use role ids from the provided roster only, ' +
        'keep supporting distinct and excluding primary, and set team_size = 1 + supporting.length within the roster limit. ' +
        'No markdown fences, no prose.',
    },
  ]
}

function finalizeCandidate(candidate: RoutingDecision, policyHash: string | undefined): RoutingDecision {
  // Never trust a model-fabricated policy hash; the runtime owns this field.
  const { policy_hash: _modelPolicyHash, ...rest } = candidate
  return policyHash !== undefined ? { ...rest, policy_hash: policyHash } : rest
}

function isStructuredClientError(error: LlmClientError): boolean {
  return STRUCTURED_CLIENT_ERROR_CODES.has(error.code)
}

function abortedError(): LlmClientError {
  return new LlmClientError({
    code: 'AST_ABORTED',
    type: 'aborted',
    message: 'Routing aborted by caller',
    retryable: false,
  })
}

export async function routeTask(input: RouteTaskInput): Promise<RoutingDecision> {
  const goal = typeof input.goal === 'string' ? input.goal.trim() : ''
  if (goal === '') {
    throw new AstError(AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS, 'Routing goal must not be empty')
  }
  const requestedThreshold = input.confidenceThreshold ?? DEFAULT_CONFIDENCE_THRESHOLD
  if (typeof requestedThreshold !== 'number' || !Number.isFinite(requestedThreshold) || requestedThreshold < 0 || requestedThreshold > 1) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'confidenceThreshold must be a number between 0 and 1')
  }
  // The contract itself rejects low-confidence multi-role decisions below 0.5.
  const effectiveThreshold = Math.max(requestedThreshold, LOW_CONFIDENCE_THRESHOLD)
  if (input.policyHash !== undefined && !/^[0-9a-f]{64}$/.test(input.policyHash)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'policyHash must be a lowercase 64-char sha256 hex digest')
  }
  if (input.signal?.aborted === true) throw abortedError()

  const prompt = buildRouterPrompt({ goal, manifest: input.manifest })
  const responseSchema = routingDecisionJsonSchema()
  const baseMessages: ChatMessage[] = [
    { role: 'system', content: prompt.system },
    { role: 'user', content: prompt.user },
  ]

  const invoke = (messages: ChatMessage[]): Promise<RoutingDecision> =>
    input.client.completeStructured<RoutingDecision>({
      ...(input.model !== undefined ? { model: input.model } : {}),
      messages,
      schema: responseSchema,
      schemaName: ROUTING_DECISION_SCHEMA_NAME,
      validate: validateRoutingShape,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    })

  let candidate: RoutingDecision | undefined
  let firstRaw: unknown
  let secondRaw: unknown
  let failureReason = ''

  try {
    const first = await invoke(baseMessages)
    firstRaw = first
    const firstCheck = validateRoutingCandidate(first, input.manifest)
    if (firstCheck.ok) {
      candidate = firstCheck.decision
    } else {
      // Invalid/out-of-roster output: one feedback retry, then fall back conservatively.
      const retryMessages = feedbackMessages(baseMessages, first, firstCheck.errors)
      try {
        const second = await invoke(retryMessages)
        secondRaw = second
        const secondCheck = validateRoutingCandidate(second, input.manifest)
        if (secondCheck.ok) {
          candidate = secondCheck.decision
        } else {
          failureReason = `路由输出两次未通过校验（${secondCheck.errors.join('; ')}）`
        }
      } catch (error) {
        if (error instanceof LlmClientError) {
          if (!isStructuredClientError(error)) throw error
          failureReason = `路由重试结构化输出失败（${error.message}）`
        } else {
          throw error
        }
      }
    }
  } catch (error) {
    if (error instanceof LlmClientError) {
      // Transport/auth/config/abort errors fail loud; only structured-output
      // failures degrade to the conservative single-role fallback.
      if (!isStructuredClientError(error)) throw error
      failureReason = `路由结构化输出失败（${error.message}）`
    } else {
      throw error
    }
  }

  if (candidate === undefined) {
    const hints = extractHints(secondRaw ?? firstRaw)
    const fallback = buildConservativeDecision({
      goal,
      manifest: input.manifest,
      candidate: hints,
      reason: failureReason.length > 0 ? failureReason : '路由输出不可用',
      ...(input.policyHash !== undefined ? { policyHash: input.policyHash } : {}),
    })
    validateRoutingDecision(fallback, input.manifest)
    return fallback
  }

  if (candidate.confidence < effectiveThreshold) {
    const fallback = buildConservativeDecision({
      goal,
      manifest: input.manifest,
      candidate: extractHints(candidate),
      reason: `低置信路由（confidence=${candidate.confidence} < 阈值 ${effectiveThreshold}）`,
      ...(input.policyHash !== undefined ? { policyHash: input.policyHash } : {}),
    })
    validateRoutingDecision(fallback, input.manifest)
    return fallback
  }

  const decision = finalizeCandidate(candidate, input.policyHash)
  validateRoutingDecision(decision, input.manifest)
  return decision
}
