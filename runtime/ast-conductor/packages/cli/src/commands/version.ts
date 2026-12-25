import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { DSH_EXPECTED_VERSION, RUNTIME_ROOT } from '../paths.js'
import { emitCliError, writeJsonLine } from '../errors.js'

export const VERSION_HELP = `Usage: ast version [options]

Print CLI/Node version and the pinned dsh version this runtime expects.

Options:
  --json      Machine-readable JSON output (no ANSI)
  -h, --help  Show this help`

export interface VersionIo {
  writeStdout(text: string): void
  writeStderr(text: string): void
}

const defaultIo: VersionIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
}

export function cliVersion(): string {
  try {
    // Dev: RUNTIME_ROOT/package.json (workspace root). Bundled: the generated
    // package.json at the installed package root (dist/ast.mjs).
    const raw = JSON.parse(readFileSync(join(RUNTIME_ROOT, 'package.json'), 'utf8')) as unknown
    if (typeof raw === 'object' && raw !== null && 'version' in raw && typeof raw.version === 'string') {
      return raw.version
    }
  } catch {
    // Fall through to the package default.
  }
  return '0.0.0'
}

export async function runVersion(argv: string[], io: VersionIo = defaultIo): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    })
  } catch (error) {
    return emitCliError(error, argv.includes('--json'), io)
  }
  if (parsed.values.help === true) {
    io.writeStdout(`${VERSION_HELP}\n`)
    return 0
  }
  const version = cliVersion()
  const payload = {
    ok: true as const,
    name: 'ast',
    version,
    node: process.version,
    dshExpectedVersion: DSH_EXPECTED_VERSION,
  }
  if (parsed.values.json === true) {
    writeJsonLine(io, payload)
    return 0
  }
  io.writeStdout(`ast ${payload.version}\nnode ${payload.node}\ndsh expected ${payload.dshExpectedVersion}\n`)
  return 0
}
