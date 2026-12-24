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
 * Build input for a receipt. Missing collections default to empty arrays; evidence,
 * verification checks, governor decisions and approvals are never invented here —
 * a `verified` status without supplied evidence/checks is rejected by validateReceipt.
 */
export interface ReceiptBuildInput {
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

export function buildReceipt(input: ReceiptBuildInput): Receipt {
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
  return validateReceipt(draft)
}

/**
 * Strict schema + semantic validation. Delegates to the contracts validator so
 * schema strictness and completeness rules stay single-sourced (ReceiptSchema,
 * AST_RECEIPT_INCOMPLETE for missing verification/evidence/error).
 */
export function validateReceipt(input: unknown): Receipt {
  return validateContractReceipt(input)
}
