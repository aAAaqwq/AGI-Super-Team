import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_NAME = 'ast-conductor'

function readPackageName(dir: string): string | null {
  const packagePath = join(dir, 'package.json')
  if (!existsSync(packagePath)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(packagePath, 'utf8'))
    if (typeof parsed === 'object' && parsed !== null && 'name' in parsed) {
      const name = (parsed as { name?: unknown }).name
      return typeof name === 'string' ? name : null
    }
  } catch {
    // Not a readable package.json; keep walking up.
  }
  return null
}

/**
 * Locate the nearest ancestor directory whose package.json has `name`.
 * Works both in the pnpm workspace (dev: package root is runtime/ast-conductor)
 * and in the bundled distribution (package root holds the generated
 * package.json + dist/ast.mjs).
 */
export function findPackageRoot(startDir: string, name: string = PACKAGE_NAME): string | null {
  let current = resolve(startDir)
  while (true) {
    if (readPackageName(current) === name) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function resolveRuntimeRoot(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  return findPackageRoot(moduleDir) ?? resolve(moduleDir, '..', '..', '..')
}

/** runtime/ast-conductor in dev; the installed package root in the bundled package. */
export const RUNTIME_ROOT = resolveRuntimeRoot()

/**
 * A packaged snapshot root carries skills/ inside the package and has no
 * sibling AGI checkout (`<rt>/../../skills`), unlike the workspace layout.
 */
export function isSnapshotLayout(runtimeRoot: string = RUNTIME_ROOT): boolean {
  return existsSync(resolve(runtimeRoot, 'skills')) && !existsSync(resolve(runtimeRoot, '..', '..', 'skills'))
}

export function resolveDefaultAgiRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
  runtimeRoot: string = RUNTIME_ROOT,
): string {
  const fromEnv = env.AST_AGI_ROOT?.trim()
  if (fromEnv !== undefined && fromEnv.length > 0) return resolve(fromEnv)
  if (isSnapshotLayout(runtimeRoot)) return runtimeRoot
  return resolve(runtimeRoot, '..', '..')
}

export const DEFAULT_AGI_ROOT = resolveDefaultAgiRoot()
export const DEFAULT_MANIFEST_PATH = resolve(
  RUNTIME_ROOT,
  'packages',
  'contracts',
  'generated',
  'runtime-manifest.json',
)
export const DEFAULT_SCHEMA_DIR = resolve(RUNTIME_ROOT, 'config', 'schemas')
export const DEFAULT_PROFILE_NAME = 'ast-conductor'
export const DSH_EXPECTED_VERSION = '0.3.0-rc.4'
export const NODE_REQUIRED_RANGE = '^24.22.3 || >=26.13.1'
