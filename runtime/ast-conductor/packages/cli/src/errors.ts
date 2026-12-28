import { AST_ERROR_CODES, formatAstError, isAstError, type Receipt } from '@ast/contracts'
import { UNEXPECTED_ERROR_CODE } from './render/plain.js'

/**
 * CLI-local error with a stable AST_* code. Contract and conductor codes stay
 * in @ast/contracts; CLI-only environment/session codes live in ./codes.ts.
 */
export class CliError extends Error {
  readonly code: string
  readonly details: Record<string, unknown> | undefined

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'CliError'
    this.code = code
    this.details = details
  }
}

export interface ErrorInfo {
  readonly code: string
  readonly message: string
  readonly runId?: string
  readonly receipt?: Receipt | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Normalizes contract, conductor, run-store and CLI errors into human text + code. */
export function errorInfo(error: unknown): ErrorInfo {
  if (isAstError(error)) {
    const details = error.details
    const runId = typeof details?.['runId'] === 'string' ? details['runId'] : undefined
    const receipt = isRecord(details?.['receipt']) ? (details['receipt'] as unknown as Receipt) : undefined
    return {
      code: error.code,
      message: error.message,
      ...(runId !== undefined ? { runId } : {}),
      ...(receipt !== undefined ? { receipt } : {}),
    }
  }
  if (error instanceof Error) {
    const record = error as Error & { code?: unknown; runId?: unknown; receipt?: unknown }
    const code =
      typeof record.code === 'string' && /^AST_[A-Z0-9_]+$/.test(record.code)
        ? record.code
        : UNEXPECTED_ERROR_CODE
    const message = record.message.trim().length > 0 ? record.message : '运行失败'
    return {
      code,
      message,
      ...(typeof record.runId === 'string' ? { runId: record.runId } : {}),
      ...(record.receipt !== undefined ? { receipt: record.receipt as Receipt | null } : {}),
    }
  }
  return { code: UNEXPECTED_ERROR_CODE, message: String(error) }
}

/** User-facing error shape: human text + stable code (SPEC §5.3). */
export function formatErrorLine(error: unknown): string {
  const info = errorInfo(error)
  if (isAstError(error)) return formatAstError(error)
  return `${info.message} [${info.code}]`
}

export function messageOf(error: unknown, fallback = '运行失败'): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  const text = String(error).trim()
  return text.length > 0 ? text : fallback
}

export interface CliIo {
  writeStdout(text: string): void
  writeStderr(text: string): void
}

export function writeJsonLine(io: CliIo, value: unknown): void {
  io.writeStdout(`${JSON.stringify(value, null, 2)}\n`)
}

/** Human text + AST code on stderr; machine error JSON on stdout when `--json`. */
export function emitCliError(error: unknown, json: boolean, io: CliIo): number {
  const info = errorInfo(error)
  if (json) {
    writeJsonLine(io, {
      ok: false,
      error: {
        code: info.code,
        message: info.message,
        ...(info.runId !== undefined ? { runId: info.runId } : {}),
      },
    })
  } else {
    io.writeStderr(`${info.message} [${info.code}]\n`)
  }
  return 1
}

export function parsePositiveIntOption(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `--${name} 必须是正整数（毫秒）`, {
      option: name,
      value: raw,
    })
  }
  return Number(raw)
}

/** Same as parsePositiveIntOption but accepts 0 (used as an explicit "no limit"). */
export function parseNonNegativeIntOption(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `--${name} 必须是 ≥0 的整数（毫秒；0 表示不限制）`, {
      option: name,
      value: raw,
    })
  }
  return Number(raw)
}

export { AST_ERROR_CODES }
