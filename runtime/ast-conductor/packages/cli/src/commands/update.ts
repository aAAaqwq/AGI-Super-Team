import { execFileSync, spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { emitCliError, writeJsonLine } from '../errors.js'
import { cliVersion } from './version.js'

export const UPDATE_HELP = `Usage: ast update [options]

Check the npm registry for a newer ast-conductor release and install it globally.

Options:
  --check     Only check; do not install
  --json      Machine-readable JSON output (no ANSI)
  -h, --help  Show this help`

export interface UpdateIo {
  writeStdout(text: string): void
  writeStderr(text: string): void
}

const defaultIo: UpdateIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
}

export interface UpdateDeps {
  readonly currentVersion?: () => string
  readonly fetchLatest?: () => string | Promise<string>
  readonly install?: (version: string) => { readonly ok: boolean; readonly message?: string }
}

function defaultFetchLatest(): string {
  let out: string
  try {
    out = execFileSync('npm', ['view', 'ast-conductor@latest', 'version'], {
      encoding: 'utf8',
      timeout: 20_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`npm view ast-conductor 失败：${detail}`)
  }
  const lines = out
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^['"]|['"]$/g, ''))
    .filter((line) => line.length > 0)
  const candidate = lines[lines.length - 1] ?? ''
  if (!/^v?\d+\.\d+\.\d+/.test(candidate)) {
    throw new Error(`无法解析 npm 最新版本：${out.slice(0, 120)}`)
  }
  return candidate
}

function defaultInstall(version: string): { readonly ok: boolean; readonly message?: string } {
  const result = spawnSync('npm', ['install', '-g', `ast-conductor@${version}`], { stdio: 'inherit' })
  if (result.error !== undefined) return { ok: false, message: result.error.message }
  if (result.status !== 0) return { ok: false, message: `npm exit ${String(result.status)}` }
  return { ok: true }
}

/** Compare numeric x.y.z versions; non-parsable values compare as unequal strings. */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string): [number, number, number] | null => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim())
    if (match === null) return null
    return [Number(match[1]), Number(match[2]), Number(match[3])]
  }
  const a = parse(left)
  const b = parse(right)
  if (a === null || b === null) return left === right ? 0 : 1
  for (let index = 0; index < 3; index += 1) {
    if (a[index]! > b[index]!) return 1
    if (a[index]! < b[index]!) return -1
  }
  return 0
}

export async function runUpdate(argv: string[], io: UpdateIo = defaultIo, deps: UpdateDeps = {}): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        check: { type: 'boolean' },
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
    io.writeStdout(`${UPDATE_HELP}\n`)
    return 0
  }
  const current = (deps.currentVersion ?? cliVersion)()
  let latest: string
  try {
    latest = (await (deps.fetchLatest ?? defaultFetchLatest)()).trim()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (parsed.values.json === true) {
      writeJsonLine(io, { ok: false, current, error: { code: 'AST_UPDATE_FAILED', message } })
    } else {
      io.writeStderr(`检查更新失败：${message} [AST_UPDATE_FAILED]\n`)
    }
    return 1
  }
  const updateAvailable = compareVersions(latest, current) > 0
  if (parsed.values.json === true) {
    if (parsed.values.check === true || !updateAvailable) {
      writeJsonLine(io, { ok: true, current, latest, updateAvailable, updated: false })
      return 0
    }
  }
  if (parsed.values.check === true) {
    if (parsed.values.json === true) return 0
    io.writeStdout(
      updateAvailable
        ? `当前版本：${current}\n最新版本：${latest}\n发现新版本，运行 ast update 更新。\n`
        : `已是最新版本：${current}\n`,
    )
    return 0
  }
  if (!updateAvailable) {
    if (parsed.values.json === true) {
      writeJsonLine(io, { ok: true, current, latest, updateAvailable, updated: false })
    } else {
      io.writeStdout(`已是最新版本：${current}\n`)
    }
    return 0
  }
  if (parsed.values.json !== true) {
    io.writeStdout(`正在更新 ast-conductor：${current} → ${latest} …\n`)
  }
  const result = (deps.install ?? defaultInstall)(latest)
  if (!result.ok) {
    const detail = result.message ?? '未知错误'
    if (parsed.values.json === true) {
      writeJsonLine(io, { ok: false, current, latest, updated: false, error: { code: 'AST_UPDATE_FAILED', message: detail } })
    } else {
      io.writeStderr(`更新失败：${detail} [AST_UPDATE_FAILED]\n可手动运行：npm install -g ast-conductor@latest\n`)
    }
    return 1
  }
  if (parsed.values.json === true) {
    writeJsonLine(io, { ok: true, current, latest, updateAvailable, updated: true })
  } else {
    io.writeStdout(`已更新到 ${latest}；重新打开 ast 生效。\n`)
  }
  return 0
}
