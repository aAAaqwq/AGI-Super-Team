import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { AST_ERROR_CODES, loadDefaultPolicy, resolveDefaultPolicyPath } from '@ast/contracts'
import {
  DEFAULT_AGI_ROOT,
  DEFAULT_MANIFEST_PATH,
  DEFAULT_SCHEMA_DIR,
  RUNTIME_ROOT,
  findPackageRoot,
  isSnapshotLayout,
  resolveDefaultAgiRoot,
} from '../../packages/cli/src/paths.js'
import {
  defaultAgiRootForSnapshot,
  findRuntimeDshPackageRoot,
  resolveRuntimeDshLayout,
} from '../../packages/runtime-dsh/src/package-root.js'

const repoRuntimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const realPolicyPath = join(repoRuntimeRoot, 'config', 'policy', 'default-policy.json')
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(prefix = 'ast-paths-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function errorCode(invoke: () => unknown): string | undefined {
  try {
    invoke()
  } catch (error) {
    return (error as { code?: string }).code
  }
  return undefined
}

function makeBundledPackage(): string {
  const pkg = tempRoot('ast-pkg-')
  writeJson(join(pkg, 'package.json'), {
    name: 'ast-conductor',
    version: '0.1.0',
    private: false,
    type: 'module',
    bin: { ast: './dist/ast.mjs' },
  })
  mkdirSync(join(pkg, 'dist'), { recursive: true })
  writeFileSync(join(pkg, 'dist', 'ast.mjs'), '// bundled entry\n', 'utf8')
  mkdirSync(join(pkg, 'skills', 'demo-skill'), { recursive: true })
  writeFileSync(join(pkg, 'skills', 'demo-skill', 'SKILL.md'), '# demo\n', 'utf8')
  writeJson(join(pkg, 'packages', 'runtime-dsh', 'package.json'), {
    name: '@ast/runtime-dsh',
    version: '0.1.0',
    type: 'module',
  })
  mkdirSync(join(pkg, 'config', 'policy'), { recursive: true })
  writeFileSync(join(pkg, 'config', 'policy', 'default-policy.json'), readFileSync(realPolicyPath, 'utf8'), 'utf8')
  return pkg
}

describe('CLI paths resolution (dev + bundled package)', () => {
  it('resolves the workspace runtime root in dev', () => {
    expect(RUNTIME_ROOT).toBe(repoRuntimeRoot)
    expect(findPackageRoot(join(RUNTIME_ROOT, 'packages', 'cli', 'src'))).toBe(RUNTIME_ROOT)
    expect(isSnapshotLayout(RUNTIME_ROOT)).toBe(false)
    expect(DEFAULT_AGI_ROOT).toBe(resolve(RUNTIME_ROOT, '..', '..'))
    expect(DEFAULT_MANIFEST_PATH).toBe(
      join(RUNTIME_ROOT, 'packages', 'contracts', 'generated', 'runtime-manifest.json'),
    )
    expect(existsSync(DEFAULT_MANIFEST_PATH)).toBe(true)
    expect(DEFAULT_SCHEMA_DIR).toBe(join(RUNTIME_ROOT, 'config', 'schemas'))
  })

  it('resolves the package root and snapshot AGI root for a bundled package', () => {
    const pkg = makeBundledPackage()
    const distDir = join(pkg, 'dist')
    expect(findPackageRoot(distDir)).toBe(pkg)
    expect(isSnapshotLayout(pkg)).toBe(true)
    expect(resolveDefaultAgiRoot({}, pkg)).toBe(pkg)
    expect(defaultAgiRootForSnapshot(pkg)).toBe(pkg)

    const layout = resolveRuntimeDshLayout(pathToFileURL(join(distDir, 'ast.mjs')))
    expect(layout).toEqual({
      packageRoot: join(pkg, 'packages', 'runtime-dsh'),
      runtimeRoot: pkg,
      packagedSnapshot: true,
    })
    expect(findRuntimeDshPackageRoot(distDir)).toBe(join(pkg, 'packages', 'runtime-dsh'))
  })

  it('prefers AST_AGI_ROOT over layout inference', () => {
    const custom = join(tempRoot(), 'custom-agi')
    expect(resolveDefaultAgiRoot({ AST_AGI_ROOT: custom }, RUNTIME_ROOT)).toBe(resolve(custom))
    expect(resolveDefaultAgiRoot({ AST_AGI_ROOT: '   ' }, RUNTIME_ROOT)).toBe(resolve(RUNTIME_ROOT, '..', '..'))
  })

  it('resolves the workspace runtime-dsh layout in dev', () => {
    expect(resolveRuntimeDshLayout()).toEqual({
      packageRoot: join(RUNTIME_ROOT, 'packages', 'runtime-dsh'),
      runtimeRoot: RUNTIME_ROOT,
      packagedSnapshot: false,
    })
    expect(findRuntimeDshPackageRoot(join(RUNTIME_ROOT, 'packages', 'runtime-dsh', 'src'))).toBe(
      join(RUNTIME_ROOT, 'packages', 'runtime-dsh'),
    )
  })
})

describe('default policy path resolution', () => {
  it('finds the workspace policy in dev', () => {
    const path = resolveDefaultPolicyPath()
    expect(path).toBe(realPolicyPath)
    expect(loadDefaultPolicy().allowUndeclaredTools).toBe(false)
  })

  it('finds the bundled policy from dist/ast.mjs', () => {
    const pkg = makeBundledPackage()
    const moduleUrl = pathToFileURL(join(pkg, 'dist', 'ast.mjs'))
    expect(resolveDefaultPolicyPath({ moduleUrl, env: {} })).toBe(
      join(pkg, 'config', 'policy', 'default-policy.json'),
    )
  })

  it('honors AST_POLICY_PATH and fails loud when candidates are missing', () => {
    const pkg = makeBundledPackage()
    const custom = join(pkg, 'custom-policy.json')
    writeFileSync(custom, readFileSync(realPolicyPath, 'utf8'), 'utf8')
    expect(resolveDefaultPolicyPath({ moduleUrl: pathToFileURL(join(pkg, 'dist', 'ast.mjs')), env: { AST_POLICY_PATH: custom } })).toBe(custom)

    const missing = join(pkg, 'missing-policy.json')
    expect(
      errorCode(() =>
        resolveDefaultPolicyPath({ moduleUrl: pathToFileURL(join(pkg, 'dist', 'ast.mjs')), env: { AST_POLICY_PATH: missing } }),
      ),
    ).toBe(AST_ERROR_CODES.AST_MANIFEST_INVALID)

    const empty = tempRoot('ast-empty-')
    mkdirSync(join(empty, 'dist'), { recursive: true })
    writeFileSync(join(empty, 'dist', 'ast.mjs'), '// empty\n', 'utf8')
    expect(
      errorCode(() => resolveDefaultPolicyPath({ moduleUrl: pathToFileURL(join(empty, 'dist', 'ast.mjs')), env: {} })),
    ).toBe(AST_ERROR_CODES.AST_MANIFEST_INVALID)
  })
})
