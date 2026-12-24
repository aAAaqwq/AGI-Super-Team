import { createHash } from 'node:crypto'
import { AST_ERROR_CODES, AstError } from './errors.js'

/**
 * Deterministic hashing rules (single source of truth for every hash in contracts):
 *
 * - file:     sha256( path_utf8 + 0x00 + content_bytes )
 * - tree:     sha256( concat(sorted by path, path_utf8 + 0x00 + content_bytes + 0x00) )
 * - contract: sha256( canonical_json(manifest without _generated, contract_hash, overlay) )
 * - canonical_json: object keys sorted lexicographically, no whitespace, arrays keep order.
 *
 * Paths are repository-relative POSIX paths. Absolute paths, `~`, drive letters, backslashes,
 * empty segments, `.` and `..` segments are rejected so hashes cannot depend on the host machine.
 */
export const HASH_SCHEME = {
  file: 'sha256(path_utf8 + 0x00 + content_bytes)',
  tree: 'sha256(concat(sorted_by_path(path_utf8 + 0x00 + content_bytes + 0x00)))',
  contract: 'sha256(canonical_json_without_generated_contract_hash_overlay)',
  canonicalJson: 'sorted_object_keys_no_whitespace_arrays_in_order',
} as const

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/

/** Path-safe segment pattern shared with JSON Schema (no leading slash, ~, drive, `.`/`..`, `\`). */
export const SAFE_RELATIVE_PATH_PATTERN =
  '^(?!/)(?!~)(?![A-Za-z]:)(?!.*\\\\)(?!.*(?:^|/)\\.\\.(?:/|$))(?!.*(?:^|/)\\.(?:/|$))[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*$'

const SAFE_RELATIVE_PATH_RE = new RegExp(SAFE_RELATIVE_PATH_PATTERN)

if (!SAFE_RELATIVE_PATH_RE.test('agents/ceo/AGENTS.md') || SAFE_RELATIVE_PATH_RE.test('../escape')) {
  throw new Error('SAFE_RELATIVE_PATH_PATTERN is misconfigured')
}

export type HashInput = string | Uint8Array

function toBytes(input: HashInput): Buffer {
  return typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input)
}

export function normalizeRelativePath(path: string): string {
  if (typeof path !== 'string' || path.length === 0) {
    throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, 'Path must be a non-empty relative path', { path })
  }
  if (/[\u0000-\u001f]/.test(path) || path.includes('\\')) {
    throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, 'Path must not contain control characters or backslashes', { path })
  }
  if (path.startsWith('/') || path.startsWith('~') || /^[A-Za-z]:/.test(path)) {
    throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, `Absolute or home-relative path is forbidden: ${path}`, { path })
  }
  if (path.endsWith('/')) {
    throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, `Path must not end with a slash: ${path}`, { path })
  }
  const segments = path.split('/')
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new AstError(AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN, `Unsafe path segment in: ${path}`, { path })
    }
  }
  return segments.join('/')
}

export function isSafeRelativePath(path: unknown): path is string {
  if (typeof path !== 'string') return false
  try {
    normalizeRelativePath(path)
    return SAFE_RELATIVE_PATH_RE.test(path) && normalizeRelativePath(path) === path
  } catch {
    return false
  }
}

export function sha256Hex(input: HashInput): string {
  return createHash('sha256').update(toBytes(input)).digest('hex')
}

/** Deterministic file hash: path + NUL + content bytes. */
export function hashFileContent(path: string, content: HashInput): string {
  const normalizedPath = normalizeRelativePath(path)
  return createHash('sha256')
    .update(Buffer.from(normalizedPath, 'utf8'))
    .update(Buffer.from([0x00]))
    .update(toBytes(content))
    .digest('hex')
}

export interface TreeEntry {
  path: string
  content: HashInput
}

/** Deterministic tree hash: sorted by path, NUL-terminated records. */
export function hashTree(entries: ReadonlyArray<TreeEntry>): string {
  const normalized = entries.map((entry) => ({
    path: normalizeRelativePath(entry.path),
    content: toBytes(entry.content),
  }))
  const seen = new Set<string>()
  for (const entry of normalized) {
    if (seen.has(entry.path)) {
      throw new AstError(AST_ERROR_CODES.AST_DUPLICATE_ID, `Duplicate path in tree hash: ${entry.path}`, { path: entry.path })
    }
    seen.add(entry.path)
  }
  normalized.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  const hash = createHash('sha256')
  for (const entry of normalized) {
    hash.update(Buffer.from(entry.path, 'utf8'))
    hash.update(Buffer.from([0x00]))
    hash.update(entry.content)
    hash.update(Buffer.from([0x00]))
  }
  return hash.digest('hex')
}

/** Canonical JSON: sorted object keys, no whitespace, arrays in order. Rejects non-JSON values. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  const kind = typeof value
  if (kind === 'string' || kind === 'boolean') return JSON.stringify(value)
  if (kind === 'number') {
    if (!Number.isFinite(value as number)) throw new TypeError('canonicalJson: non-finite number')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  if (kind === 'object') {
    const object = value as Record<string, unknown>
    const keys = Object.keys(object).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    const parts: string[] = []
    for (const key of keys) {
      const child = object[key]
      if (child === undefined) continue
      parts.push(`${JSON.stringify(key)}:${canonicalJson(child)}`)
    }
    return `{${parts.join(',')}}`
  }
  throw new TypeError(`canonicalJson: unsupported value of type ${kind}`)
}

export function hashCanonicalJson(value: unknown): string {
  return sha256Hex(canonicalJson(value))
}

/**
 * Contract hash covers the semantic manifest: everything except generated-file metadata,
 * the hash field itself, and the overlay summary (effective skills/roles/policy are hashed
 * directly; the overlay summary only records provenance of the delta).
 */
export function computeManifestContractHash(manifest: Record<string, unknown>): string {
  const payload: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(manifest)) {
    if (key === '_generated' || key === 'contract_hash' || key === 'overlay') continue
    if (key === 'source' && value !== null && typeof value === 'object') {
      // `source.commit` is provenance, not canonical content: a branch/merge
      // commit must not change the contract identity of the same snapshot.
      const source = { ...(value as Record<string, unknown>) }
      delete source.commit
      payload[key] = source
      continue
    }
    payload[key] = value
  }
  return hashCanonicalJson(payload)
}
