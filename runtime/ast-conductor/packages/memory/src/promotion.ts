import { IsoDateTimeSchema, validateMemoryEntry, type MemoryEntry } from '@ast/contracts'
import { MEMORY_ERROR_CODES, MemoryError } from './errors.js'
import type { MemoryCandidate } from './extract.js'
import { containsSensitive } from './redact.js'
import { classifyRisk, maxRisk, type RiskCategory } from './risk.js'
import { requireNonEmptyString, type MemoryRisk, type MemoryStore } from './store.js'

export { classifyRisk, HIGH_RISK_RULES, maxRisk } from './risk.js'
export type { HighRiskRule, RiskAssessment, RiskCategory, RiskClassifyInput } from './risk.js'

export interface LowRiskPromotionContext {
  currentRole?: string
  currentProject?: string
  /** Decision actor recorded in audit/promoted_by. Defaults to `governor:auto`. */
  actor?: string
  now?: string
}

export interface PromotionAssessment {
  eligible: boolean
  risk: MemoryRisk
  reasons: string[]
  categories: RiskCategory[]
}

export interface LowRiskPromotionDecision {
  memory_id: string
  decision: 'promoted' | 'held'
  risk: MemoryRisk
  reasons: string[]
  categories: RiskCategory[]
  stored: boolean
  entry: MemoryEntry | null
}

export interface LowRiskPromotionResult {
  decisions: LowRiskPromotionDecision[]
  promoted: MemoryEntry[]
  held: MemoryEntry[]
}

const DECISION_CATEGORIES: ReadonlySet<RiskCategory> = new Set(['financial', 'legal', 'business_decision'])

function pushUnique<T>(items: T[], value: T): void {
  if (!items.includes(value)) items.push(value)
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Pure low-risk gate. All criteria must hold:
 * L3 candidate; locatable source_event_ids; no sensitive data; risk=low with no
 * financial/legal/business-decision conclusion; scope role/project (never global);
 * role/project matches the current context. Revocability is enforced by the store.
 */
export function evaluateLowRiskPromotion(
  candidate: MemoryCandidate | MemoryEntry,
  context: LowRiskPromotionContext,
): PromotionAssessment {
  const reasons: string[] = []
  const categories: RiskCategory[] = []
  const project = nonEmpty((candidate as MemoryCandidate).project)
  const currentProject = nonEmpty(context.currentProject)
  const scope = candidate.scope

  if (candidate.layer !== 'L3') {
    pushUnique(reasons, `layer ${candidate.layer} is not promotable (only L3)`)
  }
  if (candidate.status !== 'candidate') {
    pushUnique(reasons, `status is ${candidate.status}, not candidate`)
  }

  const sources = Array.isArray(candidate.source_event_ids) ? candidate.source_event_ids : []
  if (sources.length === 0 || sources.some((id) => typeof id !== 'string' || id.trim().length === 0)) {
    pushUnique(reasons, 'missing locatable source_event_ids evidence')
    pushUnique(categories, 'missing_evidence')
  }

  const sensitiveProbe = [
    candidate.content,
    candidate.summary ?? '',
    ...(candidate.tags ?? []),
    candidate.role ?? '',
    project ?? '',
  ].join('\n')
  const sensitive = containsSensitive(sensitiveProbe)

  const riskAssessment = classifyRisk({
    content: candidate.content,
    ...(candidate.summary !== undefined ? { summary: candidate.summary } : {}),
    ...(candidate.tags !== undefined ? { tags: candidate.tags } : {}),
    scope: candidate.scope,
    source_event_ids: sources,
    ...(candidate.risk !== undefined ? { declaredRisk: candidate.risk } : {}),
  })

  for (const reason of riskAssessment.reasons) pushUnique(reasons, reason)
  for (const category of riskAssessment.categories) pushUnique(categories, category)

  if (sensitive) {
    pushUnique(reasons, 'sensitive content must not be auto-promoted')
    pushUnique(categories, 'sensitive')
  }

  if (riskAssessment.categories.some((category) => DECISION_CATEGORIES.has(category))) {
    pushUnique(reasons, 'financial/legal/business decision conclusions require human review')
  }

  let risk: MemoryRisk = riskAssessment.risk
  if (sensitive) risk = 'high'

  if (project !== undefined && currentProject !== undefined && project !== currentProject) {
    pushUnique(reasons, `cross-project scope: ${project} != current project ${currentProject}`)
  }

  if (scope === 'global') {
    pushUnique(reasons, 'global scope requires human review')
    pushUnique(categories, 'scope_global')
    risk = maxRisk(risk, 'medium')
  } else if (scope === 'role') {
    const currentRole = nonEmpty(context.currentRole)
    const candidateRole = nonEmpty(candidate.role)
    if (currentRole === undefined) pushUnique(reasons, 'current role context is required for role-scoped memories')
    if (candidateRole === undefined) pushUnique(reasons, 'role-scoped memory is missing role')
    else if (currentRole !== undefined && candidateRole !== currentRole) {
      pushUnique(reasons, `role scope mismatch: ${candidateRole} != current role ${currentRole}`)
    }
  } else if (scope === 'project') {
    if (currentProject === undefined) {
      pushUnique(reasons, 'current project context is required for project-scoped memories')
    }
    if (project === undefined) {
      pushUnique(reasons, 'project-scoped memory is missing project')
    }
  } else {
    pushUnique(reasons, `unknown scope: ${String(scope)}`)
  }

  if (risk !== 'low') pushUnique(reasons, `risk ${risk} requires human review`)

  return {
    eligible: reasons.length === 0 && risk === 'low',
    risk,
    reasons,
    categories,
  }
}

/**
 * Persist candidates and auto-promote only the low-risk ones as
 * `governor:auto` (L3 candidate -> L3 verified). Everything else stays
 * `candidate` with an audit record; sensitive candidates are dropped without
 * being stored. Never touches canonical MEMORY.md or vault files.
 */
export function promoteLowRisk(
  store: MemoryStore,
  candidates: ReadonlyArray<MemoryCandidate>,
  context: LowRiskPromotionContext = {},
): LowRiskPromotionResult {
  if (typeof store !== 'object' || store === null) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'MemoryStore is required')
  }
  const actor = context.actor !== undefined ? requireNonEmptyString(context.actor, 'actor') : 'governor:auto'
  if (context.now !== undefined && !IsoDateTimeSchema.safeParse(context.now).success) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'now must be an ISO timestamp', {
      now: context.now,
    })
  }
  const now = context.now ?? new Date().toISOString()

  const decisions: LowRiskPromotionDecision[] = []
  const promoted: MemoryEntry[] = []
  const held: MemoryEntry[] = []

  for (const rawCandidate of candidates) {
    if (typeof rawCandidate !== 'object' || rawCandidate === null || Array.isArray(rawCandidate)) {
      throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'candidate must be an object')
    }
    const { project: rawProject, ...entryFields } = rawCandidate as MemoryCandidate
    const project = nonEmpty(rawProject)
    const entry = validateMemoryEntry(entryFields)
    if (entry.status !== 'candidate') {
      throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'promoteLowRisk expects candidate entries', {
        memoryId: entry.memory_id,
        status: entry.status,
      })
    }

    const sensitiveProbe = [
      entry.content,
      entry.summary ?? '',
      ...(entry.tags ?? []),
      entry.role ?? '',
      project ?? '',
    ].join('\n')
    if (containsSensitive(sensitiveProbe)) {
      const reason = 'sensitive content rejected before storage; candidate held'
      const auditAt = nonEmpty(now) ?? new Date().toISOString()
      store.recordAudit({
        memory_id: entry.memory_id,
        action: 'promotion_held',
        actor,
        reason,
        at: auditAt,
        details: { stored: false, risk: 'high', categories: ['sensitive'] },
      })
      decisions.push({
        memory_id: entry.memory_id,
        decision: 'held',
        risk: 'high',
        reasons: [reason],
        categories: ['sensitive'],
        stored: false,
        entry: null,
      })
      continue
    }

    const classified = classifyRisk({
      content: entry.content,
      ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
      ...(entry.tags !== undefined ? { tags: entry.tags } : {}),
      scope: entry.scope,
      source_event_ids: entry.source_event_ids,
      ...(entry.risk !== undefined ? { declaredRisk: entry.risk } : {}),
    })
    const entryWithRisk: MemoryEntry = {
      ...entry,
      risk: classified.risk,
    }

    const stored = store.put(
      entryWithRisk,
      project !== undefined ? { project } : undefined,
    )
    const candidateForGate: MemoryCandidate = project !== undefined ? { ...stored, project } : stored
    const assessment = evaluateLowRiskPromotion(candidateForGate, context)

    if (assessment.eligible) {
      const auditReason = `low-risk auto promotion: scope=${stored.scope}, evidence=${stored.source_event_ids.join(',')}`
      const verified = store.promote(stored.memory_id, { promoted_by: actor, reason: auditReason })
      decisions.push({
        memory_id: stored.memory_id,
        decision: 'promoted',
        risk: assessment.risk,
        reasons: ['low-risk criteria satisfied'],
        categories: [],
        stored: true,
        entry: verified,
      })
      promoted.push(verified)
      continue
    }

    const holdReason = assessment.reasons.join('; ') || 'held for human review'
    store.recordAudit({
      memory_id: stored.memory_id,
      action: 'promotion_held',
      actor,
      reason: holdReason,
      at: nonEmpty(now) ?? new Date().toISOString(),
      details: {
        stored: true,
        risk: assessment.risk,
        reasons: assessment.reasons,
        categories: assessment.categories,
      },
    })
    decisions.push({
      memory_id: stored.memory_id,
      decision: 'held',
      risk: assessment.risk,
      reasons: assessment.reasons,
      categories: assessment.categories,
      stored: true,
      entry: stored,
    })
    held.push(stored)
  }

  return { decisions, promoted, held }
}
