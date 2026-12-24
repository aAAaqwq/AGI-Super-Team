/**
 * Memory-layer error codes. Contract/schema validation still raises the shared
 * `AstError` codes from `@ast/contracts`; these codes cover store lifecycle and
 * promotion policy failures that the contract has no code for.
 */
export const MEMORY_ERROR_CODES = {
  AST_MEMORY_INVALID_INPUT: 'AST_MEMORY_INVALID_INPUT',
  AST_MEMORY_NOT_FOUND: 'AST_MEMORY_NOT_FOUND',
  AST_MEMORY_INVALID_STATE: 'AST_MEMORY_INVALID_STATE',
  AST_MEMORY_EXPIRED: 'AST_MEMORY_EXPIRED',
  AST_MEMORY_LAYER_READONLY: 'AST_MEMORY_LAYER_READONLY',
  AST_MEMORY_QUERY_INVALID: 'AST_MEMORY_QUERY_INVALID',
  AST_MEMORY_TARGET_INVALID: 'AST_MEMORY_TARGET_INVALID',
  AST_MEMORY_DECISION_INVALID: 'AST_MEMORY_DECISION_INVALID',
} as const

export type MemoryErrorCode = (typeof MEMORY_ERROR_CODES)[keyof typeof MEMORY_ERROR_CODES]

export class MemoryError extends Error {
  readonly code: MemoryErrorCode
  readonly details: Record<string, unknown> | undefined

  constructor(code: MemoryErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'MemoryError'
    this.code = code
    this.details = details
  }

  toJSON(): { code: MemoryErrorCode; message: string; details?: Record<string, unknown> } {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details }
  }
}
