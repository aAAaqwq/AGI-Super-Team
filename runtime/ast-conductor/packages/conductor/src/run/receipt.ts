import { randomUUID } from 'node:crypto'
import {
  AST_ERROR_CODES,
  AstError,
  validateReceipt as validateContractReceipt,
  type Receipt,
} from '@ast/contracts'

export type ReceiptStatus = Receipt['status']
export type ReceiptSkillRef = Receipt['skill_refs'][number]
export type ReceiptArtifact = Receipt['artifacts'][number]
export type ReceiptEvidence = Receipt['evidence'][number]
export type ReceiptVerification = NonNullable<Receipt['verification']>
export type ReceiptApproval = Receipt['approvals'][number]
export type ReceiptGovernor = NonNullable<Receipt['governor']>
export type ReceiptErrorDetail = NonNullable<Receipt['error']>
export type ReceiptExtension = Receipt['extension_manifest'][number]

/**
 * Conductor-owned lineage metadata attached to chat/delegation receipts.
 *
 * `@ast/contracts` keeps the Receipt schema strict (no extra properties), so
 * these fields are validated here as optional conductor metadata while every
 * contract field still goes through `validateContractReceipt`. They are absent
 * on `ast run` receipts, which stay byte-compatible with the contract shape.
 */
export interface ReceiptLineage {
  /** Set on a delegation child run receipt: the parent chat-turn run id. */
  readonly parent_run_id?: string
  /** Set on a parent chat-turn receipt: delegation child run ids in call order. */
  readonly children?: readonly string[]
  /** Set on a cancelled turn/child receipt (ReceiptStatus has no cancelled value). */
  readonly cancelled?: boolean
}

export type ConductorReceipt = Receipt & ReceiptLineage

interface LineageFields {
  parent_run_id?: string
  children?: string[]
  cancelled?: boolean
}

function extractLineage(input: Record<string, unknown>): LineageFields {
  const lineage: LineageFields = {}
  if (Object.prototype.hasOwnProperty.call(input, 'parent_run_id')) {
    const value = input['parent_run_id']
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Receipt parent_run_id must be a non-empty string')
    }
    lineage.parent_run_id = value
  }
  if (Object.prototype.hasOwnProperty.call(input, 'children')) {
    const value = input['children']
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Receipt children must be an array of non-empty run ids')
    }
    lineage.children = [...(value as string[])]
  }
  if (Object.prototype.hasOwnProperty.call(input, 'cancelled')) {
    const value = input['cancelled']
    if (typeof value !== 'boolean') {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Receipt cancelled must be a boolean')
    }
    lineage.cancelled = value
  }
  return lineage
}

/**
 * Build input for a receipt. Missing collections default to empty arrays; evidence,
 * verification checks, governor decisions and approvals are never invented here —
 * a `verified` status without supplied evidence/checks is rejected by validateReceipt.
 */
export interface ReceiptBuildInput extends ReceiptLineage {
  receipt_id?: string
  run_id: string
  task_id?: string | null
  status: ReceiptStatus
  contract_hash: string
  policy_hash: string
  manifest_hash?: string
  skill_refs?: ReadonlyArray<ReceiptSkillRef>
  agents_invoked?: ReadonlyArray<string>
  skills_invoked?: ReadonlyArray<ReceiptSkillRef>
  artifacts?: ReadonlyArray<ReceiptArtifact>
  evidence?: ReadonlyArray<ReceiptEvidence>
  governor?: ReceiptGovernor
  approvals?: ReadonlyArray<ReceiptApproval>
  verification?: ReceiptVerification
  error?: ReceiptErrorDetail
  extension_manifest?: ReadonlyArray<ReceiptExtension>
  created_at?: string
  completed_at?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function buildReceipt(input: ReceiptBuildInput): ConductorReceipt {
  const raw: unknown = input
  if (!isRecord(raw)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'Receipt input must be an object')
  }
  const draft: Record<string, unknown> = {
    schemaVersion: 1,
    receipt_id: input.receipt_id ?? `receipt-${randomUUID()}`,
    run_id: input.run_id,
    task_id: input.task_id ?? null,
    status: input.status,
    contract_hash: input.contract_hash,
    policy_hash: input.policy_hash,
    skill_refs: [...(input.skill_refs ?? [])],
    agents_invoked: [...(input.agents_invoked ?? [])],
    skills_invoked: [...(input.skills_invoked ?? [])],
    artifacts: [...(input.artifacts ?? [])],
    evidence: [...(input.evidence ?? [])],
    approvals: [...(input.approvals ?? [])],
    extension_manifest: [...(input.extension_manifest ?? [])],
    created_at: input.created_at ?? new Date().toISOString(),
  }
  if (input.manifest_hash !== undefined) draft['manifest_hash'] = input.manifest_hash
  if (input.governor !== undefined) draft['governor'] = input.governor
  if (input.verification !== undefined) draft['verification'] = input.verification
  if (input.error !== undefined) draft['error'] = input.error
  if (input.completed_at !== undefined) draft['completed_at'] = input.completed_at
  if (input.parent_run_id !== undefined) draft['parent_run_id'] = input.parent_run_id
  if (input.children !== undefined) draft['children'] = [...input.children]
  if (input.cancelled !== undefined) draft['cancelled'] = input.cancelled
  return validateReceipt(draft)
}

/**
 * Strict contract schema + semantic validation, plus conductor lineage metadata.
 * Delegates to the contracts validator so schema strictness and completeness rules
 * stay single-sourced (ReceiptSchema, AST_RECEIPT_INCOMPLETE for missing
 * verification/evidence/error).
 */
export function validateReceipt(input: unknown): ConductorReceipt {
  if (!isRecord(input)) {
    // Let the contract validator produce its canonical error shape.
    return validateContractReceipt(input)
  }
  const lineage = extractLineage(input)
  const { parent_run_id: _parent, children: _children, cancelled: _cancelled, ...contractOnly } = input
  const validated = validateContractReceipt(contractOnly)
  if (
    lineage.parent_run_id === undefined &&
    lineage.children === undefined &&
    lineage.cancelled === undefined
  ) {
    return validated
  }
  return {
    ...validated,
    ...(lineage.parent_run_id !== undefined ? { parent_run_id: lineage.parent_run_id } : {}),
    ...(lineage.children !== undefined ? { children: lineage.children } : {}),
    ...(lineage.cancelled !== undefined ? { cancelled: lineage.cancelled } : {}),
  }
}
