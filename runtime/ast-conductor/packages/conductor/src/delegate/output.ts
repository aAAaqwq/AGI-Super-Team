import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { GOVERNOR_ROLE_ID } from '../assembler/assembler.js'
import { RunStore } from '../run/store.js'

const INLINE_BYTES = 4096
const HEAD_CHARS = 768
const TAIL_CHARS = 384

function outputDirectory(runRoot: string, childRunId: string): string | undefined {
  if (!isAbsolute(runRoot)) return undefined
  const child = new RunStore(runRoot).runDir(childRunId)
  // macOS exposes its system temp roots through /var and /tmp aliases.
  const expected = process.platform === 'darwin' && /^\/(var|tmp)\//.test(child) ? `/private${child}` : child
  if (realpathSync.native(child) !== expected) return undefined
  const dir = join(child, 'outputs')
  const entry = lstatSync(dir, { throwIfNoEntry: false })
  if (entry === undefined) mkdirSync(dir, { mode: 0o700 })
  else if (!entry.isDirectory()) return undefined
  return dir
}

function storeOutput(file: string, bytes: Buffer): boolean {
  // Never overwrite a prior result or follow a link, even for a retry.
  const entry = lstatSync(file, { throwIfNoEntry: false })
  if (entry === undefined) writeFileSync(file, bytes, { mode: 0o600, flag: 'wx', flush: true })
  else if (!entry.isFile()) return false
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.size !== bytes.length) return false
    const current = lstatSync(file)
    return opened.ino === current.ino && opened.dev === current.dev && readFileSync(fd).equals(bytes)
  } finally {
    closeSync(fd)
  }
}

function preview(text: string): string {
  const head = text.slice(0, HEAD_CHARS)
  const tail = text.slice(-TAIL_CHARS)
  return `${head.isWellFormed() ? head : head.slice(0, -1)}\n…\n${tail.isWellFormed() ? tail : tail.slice(1)}`
}

export function taskOutputForWire(
  task: Record<string, unknown>, runRoot: string, childRunId: string,
): Record<string, unknown> {
  const { output, taskId, role, status, error } = task
  if (role === GOVERNOR_ROLE_ID || status !== 'succeeded' || error !== null) return task
  if (typeof output !== 'string' || Buffer.byteLength(output) <= INLINE_BYTES || !output.isWellFormed()) return task
  // Only a single conductor-generated identifier may name the file, never an artifact path.
  if (typeof taskId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(taskId)) return task
  try {
    const dir = outputDirectory(runRoot, childRunId)
    if (dir === undefined) return task
    const outputPath = join(dir, `${taskId}.md`)
    const bytes = Buffer.from(output)
    if (!storeOutput(outputPath, bytes)) return task
    return { ...task, output: preview(output), outputTruncated: true, outputPath, outputBytes: bytes.length }
  } catch {
    // Storage is optional; an inaccessible run must never turn a result into a tool error or lose text.
    return task
  }
}
