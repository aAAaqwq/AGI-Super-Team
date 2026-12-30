import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { emitCliError, writeJsonLine } from '../errors.js'
import { RUNTIME_ROOT } from '../paths.js'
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
  readonly packageRoot?: string
}

// npm replaces the whole global package directory, so anything the user added
// under the shipped agents/ and skills/ trees would be lost on update.
const USER_ADDITION_ROOTS = ['agents', 'skills'] as const

interface PreserveBackup {
  readonly dir: string
}

function backupUserAdditionRoots(packageRoot: string): PreserveBackup | null {
  const trees = USER_ADDITION_ROOTS.filter((name) => {
    const target = join(packageRoot, name)
    return existsSync(target) && statSync(target).isDirectory()
  })
  if (trees.length === 0) return null
  const dir = mkdtempSync(join(tmpdir(), 'ast-update-preserve-'))
  try {
    for (const name of trees) {
      cpSync(join(packageRoot, name), join(dir, name), { recursive: true, verbatimSymlinks: true })
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
  return { dir }
}

/** Restore files that existed before the update but are absent from the new package snapshot. */
function restoreMissingFiles(backupDir: string, packageRoot: string): string[] {
  const restored: string[] = []
  const walk = (current: string, relative: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const source = join(current, entry.name)
      const rel = relative.length === 0 ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) {
        walk(source, rel)
        continue
      }
      const target = join(packageRoot, rel)
      if (existsSync(target)) continue
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(source, target)
      restored.push(rel)
    }
  }
  walk(backupDir, '')
  return restored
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
  const packageRoot = resolve(deps.packageRoot ?? RUNTIME_ROOT)
  let backup: PreserveBackup | null = null
  try {
    backup = backupUserAdditionRoots(packageRoot)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (parsed.values.json === true) {
      writeJsonLine(io, { ok: false, current, latest, updated: false, error: { code: 'AST_UPDATE_FAILED', message: detail } })
    } else {
      io.writeStderr(`无法备份本机新增的 agents/skills：${detail} [AST_UPDATE_FAILED]\n`)
    }
    return 1
  }
  const result = (deps.install ?? defaultInstall)(latest)
  let restored: string[] = []
  let restoreError: string | null = null
  if (backup !== null) {
    try {
      restored = restoreMissingFiles(backup.dir, packageRoot)
    } catch (error) {
      restoreError = error instanceof Error ? error.message : String(error)
    }
    if (restoreError === null) rmSync(backup.dir, { recursive: true, force: true })
  }
  if (!result.ok || restoreError !== null) {
    const detail = result.ok ? `已更新但恢复新增文件失败：${restoreError}` : (result.message ?? '未知错误')
    if (parsed.values.json === true) {
      writeJsonLine(io, {
        ok: false,
        current,
        latest,
        updated: result.ok,
        error: { code: 'AST_UPDATE_FAILED', message: detail },
      })
    } else {
      io.writeStderr(`更新失败：${detail} [AST_UPDATE_FAILED]\n可手动运行：npm install -g ast-conductor@latest\n`)
      if (restoreError !== null && backup !== null) {
        io.writeStderr(`本机新增的 agents/skills 备份保留在：${backup.dir}\n`)
      }
    }
    return 1
  }
  if (parsed.values.json === true) {
    writeJsonLine(io, { ok: true, current, latest, updateAvailable, updated: true, preserved: restored })
  } else {
    io.writeStdout(
      restored.length > 0
        ? `已更新到 ${latest}；本机新增的 ${restored.length} 个 agents/skills 文件已保留，重新打开 ast 生效。\n`
        : `已更新到 ${latest}；重新打开 ast 生效。\n`,
    )
  }
  return 0
}
