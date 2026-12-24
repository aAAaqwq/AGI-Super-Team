import { createHash } from 'node:crypto'
import { validateMemoryEntry, type MemoryEntry } from '@ast/contracts'
import { MEMORY_ERROR_CODES, MemoryError } from './errors.js'
import { containsSensitive } from './redact.js'
import { classifyRisk } from './risk.js'
import type { MemoryRisk, MemoryScope } from './store.js'

const MIN_CANDIDATE_CHARS = 3
const MAX_CANDIDATE_CHARS = 500
const SUMMARY_MAX_CHARS = 160
const DEFAULT_MAX_CANDIDATES = 50

const LESSON_CUE_RE =
  /\b(?:lesson|lessons|takeaway|takeaways|rule|rules|always|never|prefer|must|should|remember|principle|guideline)\b|教训|经验|记住|下次|以后|必须|不要|禁止|优先|规则|原则|结论/i

const PROMPT_LIKE_RE =
  /^(?:system|user|assistant|human|prompt)\s*:|\b(?:system prompt|you are an? (?:ai|assistant)|as an ai|ignore (?:all|previous) instructions|you (?:must|should|shall|have to|need to)|your (?:task|role|job) is)\b/i

/**
 * Candidate memory with optional project metadata for scope=project. The
 * `entry` fields are still validated by `MemoryEntrySchema`; `project` is kept
 * out of the strict contract object and stored in a separate SQLite column.
 */
export type MemoryCandidate = MemoryEntry & { project?: string }

export interface ExtractionEvent {
  event_id?: string
  seq?: number
  run_id?: string
  type: string
  at?: string
  role?: string
  task_id?: string
  state?: string
  message?: string
  text?: string
  summary?: string
  tags?: ReadonlyArray<string> | string
  receipt?: unknown
  data?: unknown
  [key: string]: unknown
}

export interface ExtractionArtifact {
  name: string
  description?: string
  summary?: string
  content?: string
  source_event_id?: string
  tags?: ReadonlyArray<string>
}

export interface ExtractMemoryInput {
  run_id?: string
  role?: string
  project?: string
  scope?: MemoryScope
  events?: ReadonlyArray<ExtractionEvent>
  artifacts?: ReadonlyArray<ExtractionArtifact>
  text?: string
  source_event_id?: string
  tags?: ReadonlyArray<string>
  now?: string
  maxCandidates?: number
}

interface Observation {
  content: string
  summary?: string
  tags: string[]
  source_event_id: string
  role?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
}

function normalizeContent(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim()
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(1, max - 1))}…`
}

function normalizeTag(value: string): string {
  return value.trim().replace(/\s+/g, '-').replace(/[\u0000-\u001f]/g, '')
}

function dedupeStrings(values: ReadonlyArray<string>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

function normalizeTags(observationTags: ReadonlyArray<string>, inputTags: ReadonlyArray<string> | undefined): string[] {
  return dedupeStrings(
    [...observationTags, ...(inputTags ?? [])].map(normalizeTag).filter((tag) => tag.length > 0),
  )
}

function normalizeKey(content: string): string {
  return content.toLowerCase().replace(/\s+/g, ' ').trim()
}

function stripBullet(line: string): string {
  return line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim()
}

/**
 * Extract only lesson-bearing lines from free text. Long lines are skipped
 * (they are usually prompt/transcript dumps) and prompt-like directives are
 * excluded so raw prompts never become candidates.
 */
export function extractLessonLines(text: string): string[] {
  if (typeof text !== 'string') return []
  const lines: string[] = []
  const seen = new Set<string>()
  for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
    const stripped = stripBullet(rawLine)
    if (stripped.length < MIN_CANDIDATE_CHARS || stripped.length > MAX_CANDIDATE_CHARS) continue
    if (/^#{1,6}\s/.test(stripped) || /^```/.test(stripped)) continue
    if (PROMPT_LIKE_RE.test(stripped)) continue
    if (!LESSON_CUE_RE.test(stripped)) continue
    const key = normalizeKey(stripped)
    if (seen.has(key)) continue
    seen.add(key)
    lines.push(stripped)
  }
  return lines
}

function resolveEventSourceId(event: ExtractionEvent, index: number, runId: string | undefined): string {
  const explicit = asString(event.event_id) ?? asString(event['id'])
  if (explicit !== undefined) return explicit
  const run = asString(event.run_id) ?? asString(event['runId']) ?? runId
  if (typeof event.seq === 'number' && Number.isFinite(event.seq)) {
    return run !== undefined ? `run:${run}:event:${event.seq}` : `event:${event.seq}`
  }
  return run !== undefined
    ? `run:${run}:event:${event.type}:${index + 1}`
    : `event:${event.type}:${index + 1}`
}

function extractFromReceipt(receipt: unknown, sourceEventId: string, role: string | undefined): Observation[] {
  if (!isRecord(receipt)) return []
  const observations: Observation[] = []
  const governor = isRecord(receipt['governor']) ? receipt['governor'] : undefined
  if (governor !== undefined) {
    const rationale = asString(governor['rationale'])
    const decision = asString(governor['decision']) ?? 'review'
    if (rationale !== undefined) {
      observations.push({
        content: rationale,
        tags: ['receipt', 'governor', `decision:${decision}`],
        source_event_id: sourceEventId,
        ...(role !== undefined ? { role } : {}),
      })
    }
  }
  const verification = isRecord(receipt['verification']) ? receipt['verification'] : undefined
  const checks = verification !== undefined && Array.isArray(verification['checks']) ? verification['checks'] : []
  for (const rawCheck of checks) {
    if (!isRecord(rawCheck)) continue
    const detail = asString(rawCheck['detail'])
    if (detail === undefined) continue
    const name = asString(rawCheck['name']) ?? 'check'
    const passed = rawCheck['passed'] === true
    observations.push({
      content: detail,
      summary: `${name}: ${detail}`,
      tags: ['receipt', 'verification', normalizeTag(name), passed ? 'passed' : 'failed'],
      source_event_id: sourceEventId,
      ...(role !== undefined ? { role } : {}),
    })
  }
  return observations
}

function extractFromEvent(event: ExtractionEvent, index: number, input: ExtractMemoryInput): Observation[] {
  const type = asString(event.type)
  if (type === undefined) return []
  const data = isRecord(event.data) ? event.data : {}
  const sourceEventId = resolveEventSourceId(event, index, input.run_id)
  const eventRole = asString(event.role)
  const role = eventRole ?? input.role

  switch (type) {
    case 'lesson':
    case 'memory.candidate':
    case 'observation': {
      const content =
        asString(data['content']) ?? asString(event['content']) ?? asString(event.message) ?? asString(data['lesson'])
      if (content === undefined) return []
      const summary = asString(data['summary']) ?? asString(event.summary)
      const tags = [...asStringList(data['tags']), ...asStringList(event.tags)]
      return [
        {
          content,
          ...(summary !== undefined ? { summary } : {}),
          tags: tags.length > 0 ? tags : [type],
          source_event_id: sourceEventId,
          ...(role !== undefined ? { role } : {}),
        },
      ]
    }
    case 'receipt': {
      const receipt = data['receipt'] ?? event.receipt
      return extractFromReceipt(receipt, sourceEventId, role)
    }
    case 'artifact': {
      const description = asString(data['description']) ?? asString(event['description'])
      if (description === undefined) return []
      const name = asString(data['name']) ?? asString(event['name'])
      const tags = ['artifact', ...(name !== undefined ? [normalizeTag(name)] : [])]
      return [
        {
          content: description,
          summary: description,
          tags,
          source_event_id: sourceEventId,
          ...(role !== undefined ? { role } : {}),
        },
      ]
    }
    case 'delegation': {
      const summary = asString(data['summary']) ?? asString(event.summary)
      if (summary === undefined) return []
      const toRole = asString(data['toRole']) ?? asString(event['toRole'])
      const tags = ['delegation', ...(toRole !== undefined ? [`to:${toRole}`] : [])]
      return [
        {
          content: summary,
          tags,
          source_event_id: sourceEventId,
          ...(role !== undefined ? { role } : {}),
        },
      ]
    }
    case 'text': {
      const raw = asString(data['text']) ?? asString(event.text) ?? asString(event.message)
      if (raw === undefined) return []
      return extractLessonLines(raw).map((line) => ({
        content: line,
        tags: ['text'],
        source_event_id: sourceEventId,
        ...(role !== undefined ? { role } : {}),
      }))
    }
    default:
      // routing/plan/task.status/tool/error events may embed raw prompts or
      // tool payloads; they are intentionally ignored.
      return []
  }
}

function extractFromArtifacts(artifacts: ReadonlyArray<ExtractionArtifact>, input: ExtractMemoryInput): Observation[] {
  const observations: Observation[] = []
  for (const artifact of artifacts) {
    if (!isRecord(artifact)) continue
    const name = asString(artifact.name) ?? 'artifact'
    const baseTags = ['artifact', normalizeTag(name), ...asStringList(artifact.tags)]
    const sourceEventId =
      asString(artifact.source_event_id) ??
      (input.run_id !== undefined ? `run:${input.run_id}:artifact:${name}` : `artifact:${name}`)
    const role = input.role
    const summary = asString(artifact.summary)
    const description = asString(artifact.description)
    const lead = summary ?? description
    if (lead !== undefined) {
      observations.push({
        content: lead,
        ...(summary !== undefined ? { summary } : {}),
        tags: baseTags,
        source_event_id: sourceEventId,
        ...(role !== undefined ? { role } : {}),
      })
      continue
    }
    const content = asString(artifact.content)
    if (content === undefined) continue
    for (const line of extractLessonLines(content)) {
      observations.push({
        content: line,
        tags: baseTags,
        source_event_id: sourceEventId,
        ...(role !== undefined ? { role } : {}),
      })
    }
  }
  return observations
}

function extractFromText(input: ExtractMemoryInput): Observation[] {
  if (typeof input.text !== 'string') return []
  const baseSource =
    asString(input.source_event_id) ?? (input.run_id !== undefined ? `run:${input.run_id}:text` : 'input:text')
  return extractLessonLines(input.text).map((line) => ({
    content: line,
    tags: ['text'],
    source_event_id: baseSource,
    ...(input.role !== undefined ? { role: input.role } : {}),
  }))
}

function candidateHash(scope: MemoryScope, role: string | undefined, project: string | undefined, content: string): string {
  return createHash('sha256')
    .update(JSON.stringify([scope, role ?? null, project ?? null, normalizeKey(content)]))
    .digest('hex')
    .slice(0, 20)
}

function buildCandidateCandidate(
  observation: Observation,
  scope: MemoryScope,
  role: string | undefined,
  project: string | undefined,
  tags: string[],
  content: string,
  summary: string,
  now: string,
): MemoryCandidate {
  const risk: MemoryRisk = classifyRisk({
    content,
    summary,
    tags,
    scope,
    source_event_ids: [observation.source_event_id],
  }).risk
  const entry = validateMemoryEntry({
    schemaVersion: 1,
    memory_id: `mem-${candidateHash(scope, role, project, content)}`,
    layer: 'L3',
    status: 'candidate',
    scope,
    ...(role !== undefined ? { role } : {}),
    content,
    summary,
    source_event_ids: [observation.source_event_id],
    ...(tags.length > 0 ? { tags } : {}),
    risk,
    created_at: now,
  })
  return project !== undefined ? { ...entry, project } : entry
}

/**
 * Extract deduplicated L3 candidates from run events, artifacts and notes.
 * Sensitive observations are rejected outright (never stored redacted); raw
 * tool inputs / routing prompts are never read. Duplicate content merges its
 * source_event_ids so traceability is preserved.
 */
export function extractMemoryCandidates(input: ExtractMemoryInput = {}): MemoryCandidate[] {
  const rawInput: unknown = input
  if (!isRecord(rawInput)) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'extraction input must be an object')
  }
  const observations: Observation[] = []
  ;(input.events ?? []).forEach((event, index) => {
    observations.push(...extractFromEvent(event, index, input))
  })
  observations.push(...extractFromArtifacts(input.artifacts ?? [], input))
  observations.push(...extractFromText(input))

  const scope: MemoryScope =
    input.scope ?? (input.project !== undefined && input.role === undefined ? 'project' : 'role')
  const now = input.now ?? new Date().toISOString()
  const tagsInput = input.tags
  const map = new Map<string, MemoryCandidate>()

  for (const observation of observations) {
    const content = normalizeContent(observation.content)
    if (content.length < MIN_CANDIDATE_CHARS || content.length > MAX_CANDIDATE_CHARS) continue
    const summaryRaw = observation.summary !== undefined ? normalizeContent(observation.summary) : content
    if (summaryRaw.length === 0) continue
    const summary = truncate(summaryRaw, SUMMARY_MAX_CHARS)
    const tags = normalizeTags(observation.tags, tagsInput)
    const role = asString(input.role) ?? asString(observation.role)
    const project = scope === 'project' ? asString(input.project) : undefined
    const sourceEventId = asString(observation.source_event_id)
    if (sourceEventId === undefined) continue

    const sensitiveProbe = [
      content,
      summary,
      tags.join(' '),
      sourceEventId,
      role ?? '',
      project ?? '',
    ].join('\n')
    if (containsSensitive(sensitiveProbe)) continue

    const key = [scope, role ?? '', project ?? '', normalizeKey(content)].join('\u0000')
    const existing = map.get(key)
    if (existing !== undefined) {
      const mergedSources = dedupeStrings([...existing.source_event_ids, sourceEventId])
      const mergedTags = dedupeStrings([...(existing.tags ?? []), ...tags])
      map.set(key, { ...existing, source_event_ids: mergedSources, tags: mergedTags })
      continue
    }

    map.set(
      key,
      buildCandidateCandidate(observation, scope, role, project, tags, content, summary, now),
    )
  }

  const maxCandidates = input.maxCandidates ?? DEFAULT_MAX_CANDIDATES
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1) {
    throw new MemoryError(MEMORY_ERROR_CODES.AST_MEMORY_INVALID_INPUT, 'maxCandidates must be a positive integer', {
      maxCandidates,
    })
  }

  const finalized: MemoryCandidate[] = []
  for (const candidate of map.values()) {
    const { project, ...base } = candidate
    const assessment = classifyRisk({
      content: base.content,
      ...(base.summary !== undefined ? { summary: base.summary } : {}),
      ...(base.tags !== undefined ? { tags: base.tags } : {}),
      scope: base.scope,
      source_event_ids: base.source_event_ids,
      ...(base.risk !== undefined ? { declaredRisk: base.risk } : {}),
    })
    const risk: MemoryRisk = assessment.risk
    const validated = validateMemoryEntry({ ...base, risk })
    finalized.push(project !== undefined ? { ...validated, project } : validated)
  }
  return finalized.slice(0, maxCandidates)
}
