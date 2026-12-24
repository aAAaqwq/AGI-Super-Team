import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const RUNTIME_DHS_PACKAGE_NAME = '@ast/runtime-dsh'

function readPackageName(dir: string): string | null {
  const packagePath = join(dir, 'package.json')
  if (!existsSync(packagePath)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(packagePath, 'utf8'))
    const name = typeof parsed === 'object' && parsed !== null ? (parsed as { name?: unknown }).name : undefined
    return typeof name === 'string' ? name : null
  } catch {
    return null
  }
}

/**
 * Find the @ast/runtime-dsh package directory from a source file or from the
 * bundled CLI. Walk up until either the current directory is the package
 * (dev: packages/runtime-dsh) or it contains packages/runtime-dsh (bundle:
 * the installed ast-conductor package root).
 */
export function findRuntimeDshPackageRoot(startDir: string): string | null {
  let current = resolve(startDir)
  while (true) {
    if (readPackageName(current) === RUNTIME_DHS_PACKAGE_NAME) return current
    const nested = join(current, 'packages', 'runtime-dsh')
    if (readPackageName(nested) === RUNTIME_DHS_PACKAGE_NAME) return nested
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

export interface RuntimeDshLayout {
  readonly packageRoot: string
  /** runtime/ast-conductor in dev; the installed package root in a packaged snapshot. */
  readonly runtimeRoot: string
  /** True when runtimeRoot itself carries skills/ (packaged snapshot). */
  readonly packagedSnapshot: boolean
}

export function resolveRuntimeDshLayout(moduleUrl: string | URL = import.meta.url): RuntimeDshLayout {
  const moduleDir = dirname(fileURLToPath(moduleUrl))
  const packageRoot = findRuntimeDshPackageRoot(moduleDir) ?? resolve(moduleDir, '..')
  const runtimeRoot = resolve(packageRoot, '..', '..')
  const packagedSnapshot = existsSync(join(runtimeRoot, 'skills'))
  return { packageRoot, runtimeRoot, packagedSnapshot }
}

/** AGI root consumed by dsh plugins: package root for snapshots, repo root in dev. */
export function defaultAgiRootForSnapshot(runtimeRoot: string): string {
  return existsSync(join(runtimeRoot, 'skills')) ? runtimeRoot : resolve(runtimeRoot, '..', '..')
}

export const RUNTIME_DHS_LAYOUT = resolveRuntimeDshLayout()
export const RUNTIME_DHS_PACKAGE_ROOT = RUNTIME_DHS_LAYOUT.packageRoot
