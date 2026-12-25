import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, parse, relative, resolve, sep } from 'node:path'
import {
  AST_ERROR_CODES,
  AstError,
  IsoDateTimeSchema,
  type Receipt,
  type ReceiptStatus,
} from '@ast/contracts'
import { validateReceipt, type ConductorReceipt } from './receipt.js'
import {
  assertTransition,
  isRunState,
  replayRun,
  validateRunEvent,
  type RunEvent,
  type RunState,
} from './state.js'

/** Single path segment: no separators, traversal, drive letters, or hidden names. */
const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const FORBIDDEN_ROOT_SEGMENTS = new Set(['.git', '.obsidian'])

export const RUN_STORE_ERROR_CODES = {
  AST_RUN_NOT_FOUND: 'AST_RUN_NOT_FOUND',
} as const
export type RunStoreErrorCode = (typeof RUN_STORE_ERROR_CODES)[keyof typeof RUN_STORE_ERROR_CODES]

export class RunStoreError extends Error {
  readonly code: RunStoreErrorCode

  constructor(code: RunStoreErrorCode, message: string) {
    super(message)
    this.name = 'RunStoreError'
    this.code = code
  }
}

export interface RunStoreOptions {
  clock?: () => Date
}

export interface RunStoreEventInput {
  type?: string
  at?: string
  state?: RunState
  message?: string
  data?: Record<string, unknown>
}

export interface LoadedRun {
  run_id: string
  events: RunEvent[]
  receipt: ConductorReceipt | null
}

export interface RunSnapshot {
  run_id: string
  state: RunState
  events: RunEvent[]
  receipt: ConductorReceipt | null
}

export interface RunSummary {
  run_id: string
  state: RunState
  event_count: number
  receipt_status: ReceiptStatus | null
}

interface RunPaths {
  id: string
  dir: string
  events: string
  receipt: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeRunRoot(runRoot: string): string {
  if (typeof runRoot !== 'string' || runRoot.trim().length === 0) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'runRoot must be a non-empty path')
  }
  const root = resolve(runRoot)
  if (root === parse(root).root) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'runRoot must not be the filesystem root', { runRoot })
  }
  if (root.split(sep).some((segment) => FORBIDDEN_ROOT_SEGMENTS.has(segment))) {
    throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, 'runRoot must not point at protected metadata', {
      runRoot,
    })
  }
  if (existsSync(root)) {
    const stats = lstatSync(root)
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'runRoot must be a real directory', { runRoot })
    }
  }
  return root
}

function assertSafeRunId(runId: string): string {
  if (typeof runId !== 'string' || !SAFE_RUN_ID_RE.test(runId)) {
    throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, `Unsafe run id: ${String(runId)}`, { runId })
  }
  return runId
}

function isWithin(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function assertNotSymlink(target: string, label: string): void {
  try {
    const stats = lstatSync(target)
    if (stats.isSymbolicLink()) {
      throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, `${label} must not be a symbolic link`, {
        path: target,
      })
    }
  } catch (error) {
    if (error instanceof AstError) throw error
    if (isRecord(error) && error['code'] === 'ENOENT') return
    throw error
  }
}

function validateEventInput(input: unknown): RunStoreEventInput {
  if (!isRecord(input)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event input must be an object')
  }
  const result: RunStoreEventInput = {}
  const rawType = input['type']
  if (rawType !== undefined) {
    if (typeof rawType !== 'string' || rawType.trim().length === 0) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event type must be a non-empty string')
    }
    result.type = rawType
  }
  const rawAt = input['at']
  if (rawAt !== undefined) {
    if (typeof rawAt !== 'string' || !IsoDateTimeSchema.safeParse(rawAt).success) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event at must be an ISO timestamp')
    }
    result.at = rawAt
  }
  const rawState = input['state']
  if (rawState !== undefined) {
    if (!isRunState(rawState)) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Unknown run state: ${String(rawState)}`)
    }
    result.state = rawState
  }
  const rawMessage = input['message']
  if (rawMessage !== undefined) {
    if (typeof rawMessage !== 'string') {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event message must be a string')
    }
    result.message = rawMessage
  }
  const rawData = input['data']
  if (rawData !== undefined) {
    if (!isRecord(rawData)) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event data must be an object')
    }
    result.data = rawData
  }
  return result
}

/**
 * Append-only filesystem run store scoped to an explicit runRoot. Events are
 * appended as JSONL (never truncated/rewritten); receipts are written to a temp
 * file in the same directory and atomically renamed over the target.
 */
export class RunStore {
  readonly root: string
  private readonly clock: () => Date

  constructor(runRoot: string, options: RunStoreOptions = {}) {
    this.root = normalizeRunRoot(runRoot)
    this.clock = options.clock ?? (() => new Date())
  }

  runDir(runId: string): string {
    return this.paths(runId).dir
  }

  eventsPath(runId: string): string {
    return this.paths(runId).events
  }

  receiptPath(runId: string): string {
    return this.paths(runId).receipt
  }

  appendEvent(runId: string, input: RunStoreEventInput): RunEvent {
    const paths = this.paths(runId)
    const validatedInput = validateEventInput(input)
    const existing = this.readEvents(runId, paths)
    const last = existing.length > 0 ? existing[existing.length - 1] : undefined
    const currentState: RunState = last?.state ?? 'created'
    let nextState = currentState
    if (validatedInput.state !== undefined) {
      if (validatedInput.state !== currentState) {
        assertTransition(currentState, validatedInput.state, runId)
      }
      nextState = validatedInput.state
    }

    const event: RunEvent = {
      seq: (last?.seq ?? 0) + 1,
      type: validatedInput.type ?? 'event',
      at: validatedInput.at ?? this.clock().toISOString(),
      state: nextState,
      ...(validatedInput.message !== undefined ? { message: validatedInput.message } : {}),
      ...(validatedInput.data !== undefined ? { data: validatedInput.data } : {}),
    }
    this.ensureRunDir(paths)
    assertNotSymlink(paths.events, 'Events file')
    appendFileSync(paths.events, `${JSON.stringify(event)}\n`, { encoding: 'utf8', flag: 'a' })
    return event
  }

  writeReceipt(runId: string, receipt: Receipt): ConductorReceipt {
    const paths = this.paths(runId)
    const validated = validateReceipt(receipt)
    if (validated.run_id !== runId) {
      throw new AstError(
        AST_ERROR_CODES.AST_SCHEMA_INVALID,
        `Receipt run_id ${validated.run_id} does not match run ${runId}`,
      )
    }
    this.ensureRunDir(paths)
    assertNotSymlink(paths.receipt, 'Receipt file')
    const tempPath = resolve(paths.dir, `.receipt.json.${process.pid}.${randomUUID()}.tmp`)
    if (!isWithin(paths.dir, tempPath)) {
      throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, 'Receipt temp path escapes run directory')
    }
    try {
      writeFileSync(tempPath, `${JSON.stringify(validated, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
      renameSync(tempPath, paths.receipt)
    } catch (error) {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath)
      } catch {
        // Best-effort cleanup; the original write/rename error is rethrown below.
      }
      throw error
    }
    return validated
  }

  load(runId: string): LoadedRun {
    const paths = this.paths(runId)
    if (!existsSync(paths.events) && !existsSync(paths.receipt)) {
      throw new RunStoreError(RUN_STORE_ERROR_CODES.AST_RUN_NOT_FOUND, `Run not found: ${runId}`)
    }
    const events = this.readEvents(runId, paths)
    const receipt = this.readReceiptFile(runId, paths)
    return { run_id: runId, events, receipt }
  }

  show(runId: string): RunSnapshot {
    const loaded = this.load(runId)
    const state: RunState = loaded.events.length > 0 ? replayRun(runId, loaded.events).state : 'created'
    return { run_id: runId, state, events: loaded.events, receipt: loaded.receipt }
  }

  list(): RunSummary[] {
    if (!existsSync(this.root)) return []
    const summaries: RunSummary[] = []
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      // Dirent.isDirectory() is false for symlinks, so symlinked run dirs are skipped.
      if (!entry.isDirectory() || !SAFE_RUN_ID_RE.test(entry.name)) continue
      const paths = this.paths(entry.name)
      if (!existsSync(paths.events) && !existsSync(paths.receipt)) continue
      const loaded = this.load(entry.name)
      const state: RunState = loaded.events.length > 0 ? replayRun(entry.name, loaded.events).state : 'created'
      summaries.push({
        run_id: entry.name,
        state,
        event_count: loaded.events.length,
        receipt_status: loaded.receipt?.status ?? null,
      })
    }
    return summaries.sort((a, b) => a.run_id.localeCompare(b.run_id))
  }

  private paths(runId: string): RunPaths {
    const id = assertSafeRunId(runId)
    const dir = resolve(this.root, id)
    if (!isWithin(this.root, dir)) {
      throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, `Run id escapes runRoot: ${runId}`, { runId })
    }
    const events = resolve(dir, 'events.jsonl')
    const receipt = resolve(dir, 'receipt.json')
    if (!isWithin(dir, events) || !isWithin(dir, receipt)) {
      throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, 'Run file path escapes run directory', { runId })
    }
    return { id, dir, events, receipt }
  }

  private ensureRunDir(paths: RunPaths): void {
    assertNotSymlink(paths.dir, 'Run directory')
    mkdirSync(paths.dir, { recursive: true })
    const stats = lstatSync(paths.dir)
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, 'Run directory must be a real directory', {
        path: paths.dir,
      })
    }
  }

  private readEvents(runId: string, paths: RunPaths): RunEvent[] {
    if (!existsSync(paths.events)) return []
    assertNotSymlink(paths.events, 'Events file')
    const raw = readFileSync(paths.events, 'utf8')
    const events: RunEvent[] = []
    for (const line of raw.split(/\r?\n/)) {
      if (line.trim().length === 0) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Corrupt run event JSONL for run ${runId}`)
      }
      events.push(validateRunEvent(parsed, events.length + 1))
    }
    return events
  }

  private readReceiptFile(runId: string, paths: RunPaths): ConductorReceipt | null {
    if (!existsSync(paths.receipt)) return null
    assertNotSymlink(paths.receipt, 'Receipt file')
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(paths.receipt, 'utf8'))
    } catch {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Corrupt receipt JSON for run ${runId}`)
    }
    return validateReceipt(parsed)
  }
}
