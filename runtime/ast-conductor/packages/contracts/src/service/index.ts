import { z } from 'zod/v4'
import { ReceiptStatusSchema as PublicReceiptStatusSchema } from '../receipt-status.js'

const NonBlankStringSchema = z.string().refine((value) => value.trim().length > 0, {
  message: 'must not be blank',
})

const IdentifierSchema = NonBlankStringSchema.max(256)
const SequenceSchema = z.number().int().positive()

const TurnIntentSchema = z.enum(['chat', 'assignment'])
export type TurnIntent = z.infer<typeof TurnIntentSchema>
export const TurnSubmitBodySchema = z.strictObject({
  intent: TurnIntentSchema.optional(),
  contextRunId: IdentifierSchema.optional(),
  workspaceId: IdentifierSchema,
  message: NonBlankStringSchema,
  chatId: IdentifierSchema.optional(),
  role: IdentifierSchema.optional(),
  model: IdentifierSchema.nullable().optional(),
  revision: IdentifierSchema.optional(),
})

export const TurnSubmitMetadataSchema = z.strictObject({
  requestId: IdentifierSchema,
  idempotencyKey: IdentifierSchema,
})

export const PublicRunStatusSchema = z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled'])
export const PublicRunOutcomeStatusSchema = z.enum(['succeeded', 'failed', 'cancelled'])
export { PublicReceiptStatusSchema }
export const PublicTaskStatusSchema = z.enum([
  'running',
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
  'skipped',
])
export const PublicToolPhaseSchema = z.enum(['start', 'end', 'error'])
export const PublicErrorCategorySchema = z.enum([
  'cancelled',
  'validation',
  'permission',
  'approval',
  'timeout',
  'unavailable',
  'execution',
  'internal',
  'unknown',
])

export const PublicErrorSchema = z.strictObject({
  category: PublicErrorCategorySchema,
  code: z.string().regex(/^AST_[A-Z0-9_]+$/).optional(),
})

const PublicRunEventFields = {
  runId: IdentifierSchema,
  seq: SequenceSchema,
  at: z.iso.datetime({ offset: true }),
  status: PublicRunStatusSchema,
}

export const TurnStartedEventSchema = z.strictObject({
  ...PublicRunEventFields,
  type: z.literal('turn.started'),
  chatId: IdentifierSchema,
  role: NonBlankStringSchema,
})

export const TaskStatusEventSchema = z.strictObject({
  ...PublicRunEventFields,
  type: z.literal('task.status'),
  taskId: IdentifierSchema,
  role: NonBlankStringSchema,
  taskStatus: PublicTaskStatusSchema,
  wave: z.number().int().nonnegative().optional(),
  childRunId: IdentifierSchema.optional(),
})

export const TextEventSchema = z.strictObject({
  ...PublicRunEventFields,
  type: z.literal('text'),
  taskId: IdentifierSchema,
  role: NonBlankStringSchema,
  text: z.string(),
})

export const ToolEventSchema = z.strictObject({
  ...PublicRunEventFields,
  type: z.literal('tool'),
  taskId: IdentifierSchema,
  role: NonBlankStringSchema,
  name: NonBlankStringSchema,
  phase: PublicToolPhaseSchema,
  childRunId: IdentifierSchema.optional(),
})

export const DelegationStartedEventSchema = z.strictObject({
  ...PublicRunEventFields,
  type: z.literal('delegation.started'),
  childRunId: IdentifierSchema,
  fromRole: NonBlankStringSchema,
  primary: NonBlankStringSchema,
  supporting: z.array(NonBlankStringSchema),
  children: z.array(NonBlankStringSchema),
  teamSize: z.number().int().nonnegative(),
})

export const DelegationFinishedEventSchema = z.strictObject({
  ...PublicRunEventFields,
  type: z.literal('delegation.finished'),
  childRunId: IdentifierSchema,
  fromRole: NonBlankStringSchema,
  primary: NonBlankStringSchema,
  supporting: z.array(NonBlankStringSchema),
  children: z.array(NonBlankStringSchema),
  childStatus: PublicRunOutcomeStatusSchema,
  childReceiptStatus: PublicReceiptStatusSchema,
  error: PublicErrorSchema.optional(),
})

export const ArtifactEventSchema = z.strictObject({
  ...PublicRunEventFields,
  type: z.literal('artifact'),
  taskId: IdentifierSchema,
  role: NonBlankStringSchema,
  name: NonBlankStringSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
})

export const ErrorEventSchema = z.strictObject({
  ...PublicRunEventFields,
  type: z.literal('error'),
  taskId: IdentifierSchema.optional(),
  role: NonBlankStringSchema.optional(),
  error: PublicErrorSchema,
})

const PublicReceiptFields = {
  receiptStatus: PublicReceiptStatusSchema,
  parentRunId: IdentifierSchema.optional(),
  children: z.array(IdentifierSchema).optional(),
  error: PublicErrorSchema.optional(),
}

export const ReceiptEventSchema = z.strictObject({
  ...PublicRunEventFields,
  type: z.literal('receipt'),
  ...PublicReceiptFields,
})

export const PublicRunEventSchema = z.discriminatedUnion('type', [
  TurnStartedEventSchema,
  TaskStatusEventSchema,
  TextEventSchema,
  ToolEventSchema,
  DelegationStartedEventSchema,
  DelegationFinishedEventSchema,
  ArtifactEventSchema,
  ErrorEventSchema,
  ReceiptEventSchema,
])

export const PublicRunTerminalSchema = z.strictObject({
  runId: IdentifierSchema,
  seq: SequenceSchema,
  status: PublicRunOutcomeStatusSchema,
  ...PublicReceiptFields,
})

export const RunTicketSchema = z.strictObject({ runId: IdentifierSchema, chatId: IdentifierSchema })
export const RunViewSchema = RunTicketSchema.extend({
  intent: TurnIntentSchema.optional(), agent: IdentifierSchema.optional(), contextReady: z.boolean().optional(),
  goal: z.string(), startedAt: z.iso.datetime({ offset: true }),
  status: z.enum(['running', 'succeeded', 'failed', 'cancelled', 'interrupted']),
  receiptStatus: PublicReceiptStatusSchema.nullable(), text: z.string(), error: IdentifierSchema.optional(),
  selection: IdentifierSchema.nullable(), modelLabel: IdentifierSchema.optional(),
})
export function hasDeliverable(run: RunView) {
  return run.status === 'succeeded' && !!run.text.trim() && run.intent !== 'chat'
}

export const RunReceiptViewSchema = RunViewSchema.pick({
  runId: true, chatId: true, agent: true, modelLabel: true, startedAt: true,
}).extend({
  status: PublicRunOutcomeStatusSchema,
  receiptStatus: PublicReceiptStatusSchema,
  finishedAt: z.iso.datetime({ offset: true }).nullable(),
  hasBody: z.boolean(),
  artifactCount: z.number().int().nonnegative(),
})
export type RunReceiptView = z.infer<typeof RunReceiptViewSchema>

export const ModelCatalogSchema = z.strictObject({
  revision: IdentifierSchema, defaultRef: IdentifierSchema.nullable(),
  choices: z.array(z.strictObject({ ref: IdentifierSchema, provider: IdentifierSchema, model: IdentifierSchema })),
})
export type ModelCatalog = z.infer<typeof ModelCatalogSchema>
export const RunsSchema = z.strictObject({
  runs: z.array(RunViewSchema), catalog: ModelCatalogSchema, auditDegraded: z.boolean(), historyIncomplete: z.boolean(),
})
export const PairResultSchema = z.strictObject({ id: IdentifierSchema, token: IdentifierSchema })
export type RunView = z.infer<typeof RunViewSchema>
export type TurnSubmitBody = z.infer<typeof TurnSubmitBodySchema>
export type TurnSubmitMetadata = z.infer<typeof TurnSubmitMetadataSchema>
export type PublicRunStatus = z.infer<typeof PublicRunStatusSchema>
export type PublicRunOutcomeStatus = z.infer<typeof PublicRunOutcomeStatusSchema>
export type PublicReceiptStatus = z.infer<typeof PublicReceiptStatusSchema>
export type PublicTaskStatus = z.infer<typeof PublicTaskStatusSchema>
export type PublicToolPhase = z.infer<typeof PublicToolPhaseSchema>
export type PublicErrorCategory = z.infer<typeof PublicErrorCategorySchema>
export type PublicError = z.infer<typeof PublicErrorSchema>
export type PublicRunEvent = z.infer<typeof PublicRunEventSchema>
export type PublicRunTerminal = z.infer<typeof PublicRunTerminalSchema>
