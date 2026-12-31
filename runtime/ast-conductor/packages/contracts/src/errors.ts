/**
 * Stable AST error codes. Every user-facing failure is human text + one of these codes;
 * stack traces and internal detail stay in logs/receipts (SPEC §5.3, §8).
 */
export const AST_ERROR_CODES = {
  // SPEC §5.3 core codes
  AST_ROUTE_AMBIGUOUS: 'AST_ROUTE_AMBIGUOUS',
  AST_KIT_INVALID: 'AST_KIT_INVALID',
  AST_DEPTH_EXCEEDED: 'AST_DEPTH_EXCEEDED',
  AST_DELEGATION_FORBIDDEN: 'AST_DELEGATION_FORBIDDEN',
  AST_SKILL_NOT_ALLOWED: 'AST_SKILL_NOT_ALLOWED',
  AST_SKILL_MISSING: 'AST_SKILL_MISSING',
  AST_POLICY_DENIED: 'AST_POLICY_DENIED',
  AST_APPROVAL_REQUIRED: 'AST_APPROVAL_REQUIRED',
  AST_CONTRACT_STALE: 'AST_CONTRACT_STALE',
  AST_SESSION_NOT_FOUND: 'AST_SESSION_NOT_FOUND',
  AST_SESSION_CORRUPT: 'AST_SESSION_CORRUPT',
  AST_RECEIPT_INCOMPLETE: 'AST_RECEIPT_INCOMPLETE',
  // Contract / manifest / overlay layer codes
  AST_SCHEMA_INVALID: 'AST_SCHEMA_INVALID',
  AST_MANIFEST_INVALID: 'AST_MANIFEST_INVALID',
  AST_HASH_MISMATCH: 'AST_HASH_MISMATCH',
  AST_OVERLAY_INVALID: 'AST_OVERLAY_INVALID',
  AST_NAMESPACE_REQUIRED: 'AST_NAMESPACE_REQUIRED',
  AST_NAMESPACE_COLLISION: 'AST_NAMESPACE_COLLISION',
  AST_DUPLICATE_ID: 'AST_DUPLICATE_ID',
  AST_UNKNOWN_ROLE: 'AST_UNKNOWN_ROLE',
  AST_ABSOLUTE_PATH_FORBIDDEN: 'AST_ABSOLUTE_PATH_FORBIDDEN',
} as const

export type AstErrorCode = (typeof AST_ERROR_CODES)[keyof typeof AST_ERROR_CODES]

export interface ContractIssue {
  path: string
  message: string
}

export class AstError extends Error {
  readonly code: AstErrorCode
  readonly details: Record<string, unknown> | undefined

  constructor(code: AstErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'AstError'
    this.code = code
    this.details = details
  }

  toJSON(): { code: AstErrorCode; message: string; details?: Record<string, unknown> } {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details }
  }
}

export function isAstError(value: unknown): value is AstError {
  return value instanceof AstError
}

/** Human text + stable code (the only user-facing error shape). */
export function formatAstError(error: AstError): string {
  return `${error.message} [${error.code}]`
}

export function issuesFromZod(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>): ContractIssue[] {
  return issues.map((issue) => ({
    path: issue.path.map((part) => String(part)).join('.'),
    message: issue.message,
  }))
}
