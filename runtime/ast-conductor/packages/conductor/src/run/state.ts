import { AST_ERROR_CODES, AstError, IsoDateTimeSchema } from '@ast/contracts'

export const RUN_STATES = ['created', 'routed', 'planned', 'chatting', 'running', 'review', 'done', 'failed'] as const
export type RunState = (typeof RUN_STATES)[number]

/**
 * Forward-only state machine. Any active state may fail; terminal states have no exits.
 * No stage skipping: each phase transition must be explicit.
 * `chatting` is the chat-turn path (no route/plan); it can only finish or fail.
 */
export const RUN_TRANSITIONS: Readonly<Record<RunState, ReadonlyArray<RunState>>> = Object.freeze({
  created: Object.freeze(['routed', 'chatting', 'failed'] as const),
  routed: Object.freeze(['planned', 'failed'] as const),
  planned: Object.freeze(['running', 'failed'] as const),
  chatting: Object.freeze(['done', 'failed'] as const),
  running: Object.freeze(['review', 'failed'] as const),
  review: Object.freeze(['done', 'failed'] as const),
  done: Object.freeze([] as const),
  failed: Object.freeze([] as const),
})

export const RUN_STATE_ERROR_CODES = {
  AST_RUN_INVALID_TRANSITION: 'AST_RUN_INVALID_TRANSITION',
} as const
export type RunStateErrorCode = (typeof RUN_STATE_ERROR_CODES)[keyof typeof RUN_STATE_ERROR_CODES]

export class RunTransitionError extends Error {
  readonly code: RunStateErrorCode
  readonly from: RunState
  readonly to: RunState
  readonly runId: string | undefined

  constructor(from: RunState, to: RunState, options: { runId?: string; message?: string } = {}) {
    super(
      options.message ??
        `Illegal run transition ${from} -> ${to}${options.runId !== undefined ? ` for run ${options.runId}` : ''}`,
    )
    this.name = 'RunTransitionError'
    this.code = RUN_STATE_ERROR_CODES.AST_RUN_INVALID_TRANSITION
    this.from = from
    this.to = to
    this.runId = options.runId
  }
}

export interface RunEvent {
  seq: number
  type: string
  at: string
  state: RunState
  message?: string
  data?: Record<string, unknown>
}

export interface RunEventInput {
  type?: string
  at?: string
  message?: string
  data?: Record<string, unknown>
}

export interface RunRecord {
  run_id: string
  state: RunState
  created_at: string
  updated_at: string
  events: ReadonlyArray<RunEvent>
}

export interface CreateRunOptions {
  at?: string
}

export interface TransitionOptions {
  at?: string
  event?: RunEventInput
}

export type RunAction =
  | { type: 'transition'; to: RunState; at?: string; event?: RunEventInput }
  | { type: 'event'; event: RunEventInput; at?: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isRunState(value: unknown): value is RunState {
  return typeof value === 'string' && (RUN_STATES as ReadonlyArray<string>).includes(value)
}

export function isTerminalState(state: RunState): boolean {
  return state === 'done' || state === 'failed'
}

export function canTransition(from: RunState, to: RunState): boolean {
  if (!isRunState(from) || !isRunState(to)) return false
  return RUN_TRANSITIONS[from].includes(to)
}

function resolveTimestamp(at: string | undefined): string {
  if (at === undefined) return new Date().toISOString()
  if (typeof at !== 'string' || !IsoDateTimeSchema.safeParse(at).success) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Invalid ISO timestamp', { at })
  }
  return at
}

function assertRunId(runId: string): string {
  if (typeof runId !== 'string' || runId.trim().length === 0) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'run_id must be a non-empty string', { runId })
  }
  return runId
}

export function assertTransition(from: RunState, to: RunState, runId?: string): void {
  if (!isRunState(from)) {
    throw new RunTransitionError(from, to, {
      ...(runId !== undefined ? { runId } : {}),
      message: `Unknown current run state: ${String(from)}`,
    })
  }
  if (!isRunState(to)) {
    throw new RunTransitionError(from, to, {
      ...(runId !== undefined ? { runId } : {}),
      message: `Unknown target run state: ${String(to)}`,
    })
  }
  if (!canTransition(from, to)) {
    throw new RunTransitionError(from, to, runId !== undefined ? { runId } : {})
  }
}

export function validateRunEvent(value: unknown, expectedSeq?: number): RunEvent {
  if (!isRecord(value)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event must be a JSON object')
  }
  const seq = value['seq']
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event seq must be a positive integer')
  }
  if (expectedSeq !== undefined && seq !== expectedSeq) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Run event seq ${seq} does not match expected ${expectedSeq}`)
  }
  const type = value['type']
  if (typeof type !== 'string' || type.trim().length === 0) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event type must be a non-empty string')
  }
  const at = value['at']
  if (typeof at !== 'string' || !IsoDateTimeSchema.safeParse(at).success) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event at must be an ISO timestamp')
  }
  const state = value['state']
  if (!isRunState(state)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Unknown run event state: ${String(state)}`)
  }
  const message = value['message']
  if (message !== undefined && typeof message !== 'string') {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event message must be a string')
  }
  const data = value['data']
  if (data !== undefined && !isRecord(data)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event data must be an object')
  }
  return {
    seq,
    type,
    at,
    state,
    ...(message !== undefined ? { message } : {}),
    ...(data !== undefined ? { data } : {}),
  }
}

function buildEvent(
  seq: number,
  state: RunState,
  input: RunEventInput | undefined,
  atOverride: string | undefined,
  defaultType: string,
): RunEvent {
  const timestamp = resolveTimestamp(atOverride ?? input?.at)
  const type = input?.type === undefined ? defaultType : input.type
  if (typeof type !== 'string' || type.trim().length === 0) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event type must be a non-empty string')
  }
  const message = input?.message
  if (message !== undefined && typeof message !== 'string') {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event message must be a string')
  }
  const data = input?.data
  if (data !== undefined && !isRecord(data)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run event data must be an object')
  }
  return {
    seq,
    type,
    at: timestamp,
    state,
    ...(message !== undefined ? { message } : {}),
    ...(data !== undefined ? { data } : {}),
  }
}

export function createRun(runId: string, options: CreateRunOptions = {}): RunRecord {
  const id = assertRunId(runId)
  const at = resolveTimestamp(options.at)
  const event: RunEvent = { seq: 1, type: 'run_created', at, state: 'created' }
  return {
    run_id: id,
    state: 'created',
    created_at: at,
    updated_at: at,
    events: [event],
  }
}

export function appendRunEvent(
  run: RunRecord,
  input: RunEventInput = {},
  options: { at?: string } = {},
): RunRecord {
  const lastSeq = run.events.length > 0 ? run.events[run.events.length - 1]?.seq ?? 0 : 0
  const event = buildEvent(lastSeq + 1, run.state, input, options.at, 'event')
  return {
    ...run,
    updated_at: event.at,
    events: [...run.events, event],
  }
}

export function transition(run: RunRecord, to: RunState, options: TransitionOptions = {}): RunRecord {
  assertTransition(run.state, to, run.run_id)
  const lastSeq = run.events.length > 0 ? run.events[run.events.length - 1]?.seq ?? 0 : 0
  const event = buildEvent(
    lastSeq + 1,
    to,
    options.event,
    options.at ?? options.event?.at,
    'state_transition',
  )
  return {
    ...run,
    state: to,
    updated_at: event.at,
    events: [...run.events, event],
  }
}

export function reduceRun(run: RunRecord, action: RunAction): RunRecord {
  if (!isRecord(action)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Run action must be an object')
  }
  if (action.type === 'transition') {
    return transition(run, action.to, {
      ...(action.at !== undefined ? { at: action.at } : {}),
      ...(action.event !== undefined ? { event: action.event } : {}),
    })
  }
  if (action.type === 'event') {
    return appendRunEvent(run, action.event, action.at !== undefined ? { at: action.at } : {})
  }
  throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Unknown run action: ${String(action['type'])}`)
}

/** Rebuild a run record from its append-only event log, validating the state path. */
export function replayRun(runId: string, events: ReadonlyArray<RunEvent>): RunRecord {
  const id = assertRunId(runId)
  if (!Array.isArray(events) || events.length === 0) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Cannot replay a run with no events', { runId })
  }
  let state: RunState = 'created'
  const validated: RunEvent[] = []
  for (let index = 0; index < events.length; index += 1) {
    const event = validateRunEvent(events[index], index + 1)
    if (event.state !== state) {
      assertTransition(state, event.state, id)
      state = event.state
    }
    validated.push(event)
  }
  const first = validated[0]
  const last = validated[validated.length - 1]
  if (first === undefined || last === undefined) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Cannot replay a run with no events', { runId })
  }
  return {
    run_id: id,
    state,
    created_at: first.at,
    updated_at: last.at,
    events: validated,
  }
}
