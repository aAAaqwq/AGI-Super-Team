/**
 * Dedicated dsh profile bootstrap for AST Conductor.
 *
 * The profile lives under `$DSH_HOME/profiles/ast-conductor` and stacks
 * `dsh-base + dsh-sdk-app + dsh-sdk-preset + @ast/runtime-dsh`. It is never
 * created with `dsh --from-default-profile` on an existing profile: that
 * command atomically replaces the whole profile directory (including the
 * user's `cordis.patch.yml`). `initProfile` therefore only initializes a
 * missing or empty directory and never overwrites existing entries; it also
 * never touches any other profile (notably `web`).
 *
 * `checkProfile` is strictly read-only and reports dsh availability/version
 * and profile/preset diagnostics with stable codes.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PRESET_FILE_PATTERN } from './presets.js'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const PROFILE_NAME = 'ast-conductor'
export const RUNTIME_PACKAGE_NAME = '@ast/runtime-dsh'
export const DSH_EXPECTED_VERSION = '0.3.0-rc.4'
export const PROFILE_TEMPLATE_DIR = join(PACKAGE_ROOT, 'profiles', PROFILE_NAME)
export const DEFAULT_RUNTIME_PACKAGE_DIR = PACKAGE_ROOT

export const PROFILE_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-sdk-app',
  '@deepseek-ai/dsh-sdk-preset',
  RUNTIME_PACKAGE_NAME,
] as const

export const PROFILE_DIAGNOSTIC_CODES = {
  AST_DSH_MISSING: 'AST_DSH_MISSING',
  AST_DSH_VERSION_MISMATCH: 'AST_DSH_VERSION_MISMATCH',
  AST_PROFILE_MISSING: 'AST_PROFILE_MISSING',
  AST_PROFILE_INCOMPLETE: 'AST_PROFILE_INCOMPLETE',
  AST_PROFILE_INVALID: 'AST_PROFILE_INVALID',
  AST_PROFILE_BUNDLES_MISMATCH: 'AST_PROFILE_BUNDLES_MISMATCH',
  AST_PROFILE_PATCH_INVALID: 'AST_PROFILE_PATCH_INVALID',
  AST_PROFILE_PRESETS_MISSING: 'AST_PROFILE_PRESETS_MISSING',
} as const

export type ProfileDiagnosticCode = (typeof PROFILE_DIAGNOSTIC_CODES)[keyof typeof PROFILE_DIAGNOSTIC_CODES]

export interface ProfileIssue {
  readonly code: ProfileDiagnosticCode
  readonly severity: 'error' | 'warn'
  readonly message: string
}

export interface DshProbeResult {
  readonly bin: string
  readonly found: boolean
  readonly version: string | null
  readonly expected: string
  readonly ok: boolean
  readonly detail: string
}

export interface ProbeDshOptions {
  readonly dshBin?: string
  readonly env?: NodeJS.ProcessEnv
}

const DSH_VERSION_RE = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/

export function defaultDshBin(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.DSH_BIN?.trim()
  return fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : 'dsh'
}

export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.DSH_HOME?.trim()
  return fromEnv !== undefined && fromEnv.length > 0 ? resolve(fromEnv) : join(homedir(), '.dsh')
}

/** Read-only probe: runs `dsh --version`; never installs, upgrades, or mutates dsh. */
export function probeDsh(options: ProbeDshOptions = {}): DshProbeResult {
  const env = options.env ?? process.env
  const bin = options.dshBin?.trim() || defaultDshBin(env)
  const result = spawnSync(bin, ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
    env,
  })
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code
    const detail =
      code === 'ENOENT'
        ? `未找到 dsh 可执行文件（${bin}）；设置 DSH_BIN 或安装 @deepseek-ai/dsh@${DSH_EXPECTED_VERSION}`
        : `无法执行 dsh（${bin}）：${result.error.message}`
    return { bin, found: false, version: null, expected: DSH_EXPECTED_VERSION, ok: false, detail }
  }
  if (result.status !== 0) {
    return {
      bin,
      found: false,
      version: null,
      expected: DSH_EXPECTED_VERSION,
      ok: false,
      detail: `dsh --version 退出码 ${result.status ?? 'null'}（${bin}）`,
    }
  }
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  const match = DSH_VERSION_RE.exec(output)
  const version = match?.[1] ?? null
  if (version === null) {
    return {
      bin,
      found: true,
      version: null,
      expected: DSH_EXPECTED_VERSION,
      ok: false,
      detail: `dsh --version 未输出可识别的版本号（${bin}）`,
    }
  }
  const ok = version === DSH_EXPECTED_VERSION
  return {
    bin,
    found: true,
    version,
    expected: DSH_EXPECTED_VERSION,
    ok,
    detail: ok
      ? `dsh ${version} 与锁定版本一致`
      : `dsh 版本 ${version} 与锁定版本 ${DSH_EXPECTED_VERSION} 不一致；安装 @deepseek-ai/dsh@${DSH_EXPECTED_VERSION}（本工具不修改 dsh）`,
  }
}

function dshIssueOf(probe: DshProbeResult): ProfileIssue | null {
  if (!probe.found) {
    return {
      code: PROFILE_DIAGNOSTIC_CODES.AST_DSH_MISSING,
      severity: 'error',
      message: probe.detail,
    }
  }
  if (!probe.ok) {
    return {
      code: PROFILE_DIAGNOSTIC_CODES.AST_DSH_VERSION_MISMATCH,
      severity: 'error',
      message: probe.detail,
    }
  }
  return null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isYamlTopLevelArray(text: string): boolean {
  const withoutBom = text.replace(/^﻿/, '')
  for (const line of withoutBom.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    return trimmed === '-' || trimmed.startsWith('- ') || trimmed.startsWith('[')
  }
  return false
}

export interface ProfileCheckOptions {
  readonly dshHome: string
  readonly dshBin?: string
  readonly env?: NodeJS.ProcessEnv
  readonly runtimePackageDir?: string
  readonly expectedBundles?: readonly string[]
}

export interface ProfileCheckResult {
  readonly ok: boolean
  readonly readOnly: true
  readonly profileDir: string
  readonly profileExists: boolean
  readonly packageJsonExists: boolean
  readonly bundles: readonly string[] | null
  readonly expectedBundles: readonly string[]
  readonly patchPath: string
  readonly patchExists: boolean
  readonly patchTopLevelArray: boolean
  readonly bundleLinkExists: boolean
  readonly runtimePackageDir: string
  readonly presetFiles: readonly string[]
  readonly missingBundlePatches: readonly string[]
  readonly dsh: DshProbeResult
  readonly issues: readonly ProfileIssue[]
}

function readBundlesFromPackage(packagePath: string): { bundles: string[] | null; issue?: ProfileIssue } {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(packagePath, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      bundles: null,
      issue: {
        code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_INVALID,
        severity: 'error',
        message: `profile package.json 无法解析：${message}`,
      },
    }
  }
  if (!isRecord(parsed)) {
    return {
      bundles: null,
      issue: {
        code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_INVALID,
        severity: 'error',
        message: 'profile package.json 必须是 JSON 对象',
      },
    }
  }
  const dsh = parsed.dsh
  const profile = isRecord(dsh) ? dsh.profile : undefined
  const bundles = isRecord(profile) ? profile.bundles : undefined
  if (!Array.isArray(bundles) || !bundles.every((item) => typeof item === 'string')) {
    return {
      bundles: null,
      issue: {
        code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_BUNDLES_MISMATCH,
        severity: 'error',
        message: 'profile package.json 缺少 dsh.profile.bundles 字符串数组',
      },
    }
  }
  return { bundles }
}

function sameOrderedStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function checkRuntimeBundle(runtimePackageDir: string): {
  presetFiles: string[]
  missingBundlePatches: string[]
  issues: ProfileIssue[]
} {
  const issues: ProfileIssue[] = []
  const manifestPath = join(runtimePackageDir, 'package.json')
  let patches: string[] = []
  if (!existsSync(manifestPath)) {
    issues.push({
      code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_PRESETS_MISSING,
      severity: 'error',
      message: `runtime bundle 包缺少 package.json：${manifestPath}`,
    })
  } else {
    try {
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const dsh = isRecord(parsed) ? parsed.dsh : undefined
      const bundle = isRecord(dsh) ? dsh.bundle : undefined
      const rawPatch = isRecord(bundle) ? bundle.patch : undefined
      if (typeof rawPatch === 'string') patches = [rawPatch]
      else if (Array.isArray(rawPatch) && rawPatch.every((item) => typeof item === 'string')) patches = rawPatch
      else {
        issues.push({
          code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_PRESETS_MISSING,
          severity: 'error',
          message: 'runtime bundle package.json 缺少 dsh.bundle.patch 路径列表',
        })
      }
    } catch (error) {
      issues.push({
        code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_PRESETS_MISSING,
        severity: 'error',
        message: `runtime bundle package.json 无法解析：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  const missingBundlePatches: string[] = []
  for (const patch of patches) {
    if (!existsSync(join(runtimePackageDir, patch))) missingBundlePatches.push(patch)
  }
  if (missingBundlePatches.length > 0) {
    issues.push({
      code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_PRESETS_MISSING,
      severity: 'error',
      message: `runtime bundle 声明的 patch 文件缺失：${missingBundlePatches.join(', ')}；运行 pnpm build:presets`,
    })
  }
  const presetsDir = join(runtimePackageDir, 'presets')
  const presetFiles = existsSync(presetsDir)
    ? readdirSync(presetsDir).filter((filename) => PRESET_FILE_PATTERN.test(filename)).sort()
    : []
  if (presetFiles.length === 0) {
    issues.push({
      code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_PRESETS_MISSING,
      severity: 'error',
      message: `未找到生成的角色 preset（${presetsDir}/ast-*.patch.yml）；运行 pnpm build:presets`,
    })
  }
  return { presetFiles, missingBundlePatches, issues }
}

/** Read-only profile diagnostic. Never creates or modifies any file. */
export function checkProfile(options: ProfileCheckOptions): ProfileCheckResult {
  const env = options.env ?? process.env
  const profileDir = join(resolve(options.dshHome), 'profiles', PROFILE_NAME)
  const expectedBundles = options.expectedBundles ?? PROFILE_BUNDLES
  const runtimePackageDir = resolve(options.runtimePackageDir ?? DEFAULT_RUNTIME_PACKAGE_DIR)
  const issues: ProfileIssue[] = []

  const profileExists = existsSync(profileDir) && statSync(profileDir).isDirectory()
  let packageJsonExists = false
  let bundles: readonly string[] | null = null
  let patchExists = false
  let patchTopLevelArray = false
  let bundleLinkExists = false

  if (!profileExists) {
    issues.push({
      code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_MISSING,
      severity: 'error',
      message: `profile ${PROFILE_NAME} 未初始化（${profileDir} 不存在）；运行 initProfile`,
    })
  } else {
    const packagePath = join(profileDir, 'package.json')
    packageJsonExists = existsSync(packagePath)
    if (!packageJsonExists) {
      issues.push({
        code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_INCOMPLETE,
        severity: 'error',
        message: `profile 目录存在但缺少 package.json（${packagePath}）`,
      })
    } else {
      const parsed = readBundlesFromPackage(packagePath)
      bundles = parsed.bundles
      if (parsed.issue !== undefined) issues.push(parsed.issue)
      if (bundles !== null && !sameOrderedStrings(bundles, expectedBundles)) {
        issues.push({
          code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_BUNDLES_MISMATCH,
          severity: 'error',
          message: `profile bundles 与期望不一致：actual=${JSON.stringify(bundles)} expected=${JSON.stringify(expectedBundles)}`,
        })
      }
    }

    const patchPath = join(profileDir, 'cordis.patch.yml')
    patchExists = existsSync(patchPath)
    if (!patchExists) {
      issues.push({
        code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_INCOMPLETE,
        severity: 'error',
        message: `profile 缺少 cordis.patch.yml（${patchPath}）`,
      })
    } else {
      patchTopLevelArray = isYamlTopLevelArray(readFileSync(patchPath, 'utf8'))
      if (!patchTopLevelArray) {
        issues.push({
          code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_PATCH_INVALID,
          severity: 'error',
          message: 'cordis.patch.yml 顶层必须是 YAML 数组（[] 或 - 开头的补丁条目）',
        })
      }
    }

    const bundleLink = join(profileDir, 'node_modules', '@ast', 'runtime-dsh')
    bundleLinkExists = existsSync(join(bundleLink, 'package.json'))
    if (!bundleLinkExists) {
      issues.push({
        code: PROFILE_DIAGNOSTIC_CODES.AST_PROFILE_INCOMPLETE,
        severity: 'error',
        message: `profile 缺少 ${RUNTIME_PACKAGE_NAME} bundle 依赖（${bundleLink}）；重新初始化或通过 dsh plugin 安装`,
      })
    }
  }

  const bundleCheck = checkRuntimeBundle(runtimePackageDir)
  issues.push(...bundleCheck.issues)

  const dsh = probeDsh({ ...(options.dshBin !== undefined ? { dshBin: options.dshBin } : {}), env })
  const dshIssue = dshIssueOf(dsh)
  if (dshIssue !== null) issues.push(dshIssue)

  const patchPath = join(profileDir, 'cordis.patch.yml')
  return {
    ok: issues.every((issue) => issue.severity !== 'error'),
    readOnly: true,
    profileDir,
    profileExists,
    packageJsonExists,
    bundles,
    expectedBundles,
    patchPath,
    patchExists,
    patchTopLevelArray,
    bundleLinkExists,
    runtimePackageDir,
    presetFiles: bundleCheck.presetFiles,
    missingBundlePatches: bundleCheck.missingBundlePatches,
    dsh,
    issues,
  }
}

export interface InitProfileOptions {
  readonly dshHome: string
  readonly agiRef?: string
  readonly dshBin?: string
  readonly env?: NodeJS.ProcessEnv
  readonly runtimePackageDir?: string
  readonly templateDir?: string
}

export interface InitProfileResult {
  readonly ok: boolean
  readonly action: 'initialized' | 'noop'
  readonly profileDir: string
  readonly createdFiles: readonly string[]
  readonly dsh: DshProbeResult
  readonly issues: readonly ProfileIssue[]
  readonly check: ProfileCheckResult
}

const PROFILE_ROOT_CONFIG = `# dsh profile root — an empty entry list. The tree is composed as patches:
# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any
# --patch overlays. Edit cordis.patch.yml, not this file.
[]
`

const PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
`

function profileEntries(profileDir: string): string[] {
  if (!existsSync(profileDir)) return []
  if (!statSync(profileDir).isDirectory()) return ['<not-a-directory>']
  return readdirSync(profileDir)
}

function readTemplate(templateDir: string): { packageJson: Record<string, unknown>; patch: string } {
  const packagePath = join(templateDir, 'package.json')
  const patchPath = join(templateDir, 'cordis.patch.yml')
  if (!existsSync(packagePath)) throw new Error(`profile template package.json missing: ${packagePath}`)
  if (!existsSync(patchPath)) throw new Error(`profile template cordis.patch.yml missing: ${patchPath}`)
  const parsed: unknown = JSON.parse(readFileSync(packagePath, 'utf8'))
  if (!isRecord(parsed)) throw new Error(`profile template package.json must be a JSON object: ${packagePath}`)
  const bundles = readBundlesFromPackage(packagePath)
  if (bundles.issue !== undefined || bundles.bundles === null) {
    throw new Error(`profile template package.json is invalid: ${bundles.issue?.message ?? 'missing bundles'}`)
  }
  if (!sameOrderedStrings(bundles.bundles, PROFILE_BUNDLES)) {
    throw new Error(
      `profile template bundles drift from runtime expectation: actual=${JSON.stringify(bundles.bundles)} expected=${JSON.stringify(PROFILE_BUNDLES)}`,
    )
  }
  const patch = readFileSync(patchPath, 'utf8')
  if (!isYamlTopLevelArray(patch)) {
    throw new Error(`profile template cordis.patch.yml must have a top-level YAML array: ${patchPath}`)
  }
  return { packageJson: parsed, patch }
}

/**
 * Idempotent profile initializer.
 *
 * - Missing or empty `$DSH_HOME/profiles/ast-conductor` -> write template files
 *   and link `@ast/runtime-dsh` into the profile's `node_modules`.
 * - Any existing non-empty profile -> no writes at all; validate via
 *   `checkProfile` and return `action: 'noop'` (existing entries are preserved).
 * - Never calls `dsh --from-default-profile` and never touches other profiles.
 */
export function initProfile(options: InitProfileOptions): InitProfileResult {
  const env = options.env ?? process.env
  const dshHome = resolve(options.dshHome)
  const profileDir = join(dshHome, 'profiles', PROFILE_NAME)
  const runtimePackageDir = resolve(options.runtimePackageDir ?? DEFAULT_RUNTIME_PACKAGE_DIR)
  const templateDir = resolve(options.templateDir ?? PROFILE_TEMPLATE_DIR)
  const createdFiles: string[] = []

  const entries = profileEntries(profileDir)
  if (entries.length > 0) {
    const check = checkProfile({
      dshHome,
      ...(options.dshBin !== undefined ? { dshBin: options.dshBin } : {}),
      env,
      runtimePackageDir,
    })
    return {
      ok: check.ok,
      action: 'noop',
      profileDir,
      createdFiles,
      dsh: check.dsh,
      issues: check.issues,
      check,
    }
  }

  const template = readTemplate(templateDir)
  mkdirSync(profileDir, { recursive: true })

  const templateDependencies = isRecord(template.packageJson.dependencies) ? template.packageJson.dependencies : {}
  const profilePackage: Record<string, unknown> = {
    ...template.packageJson,
    name: typeof template.packageJson.name === 'string' ? template.packageJson.name : `dsh-profile-${PROFILE_NAME}`,
    private: true,
    dependencies: {
      ...templateDependencies,
      [RUNTIME_PACKAGE_NAME]: `file:${runtimePackageDir}`,
    },
  }
  if (options.agiRef !== undefined) {
    profilePackage.ast = { runtime: RUNTIME_PACKAGE_NAME, agiRef: options.agiRef }
  }

  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify(profilePackage, null, 2)}\n`, 'utf8')
  createdFiles.push('package.json')
  writeFileSync(join(profileDir, 'cordis.patch.yml'), template.patch, 'utf8')
  createdFiles.push('cordis.patch.yml')
  writeFileSync(join(profileDir, 'cordis.yml'), PROFILE_ROOT_CONFIG, 'utf8')
  createdFiles.push('cordis.yml')
  writeFileSync(join(profileDir, 'pnpm-workspace.yaml'), PROFILE_PNPM_WORKSPACE, 'utf8')
  createdFiles.push('pnpm-workspace.yaml')

  const scopeDir = join(profileDir, 'node_modules', '@ast')
  mkdirSync(scopeDir, { recursive: true })
  const linkPath = join(scopeDir, 'runtime-dsh')
  if (!lstatSyncSafe(linkPath)) {
    symlinkSync(runtimePackageDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    createdFiles.push('node_modules/@ast/runtime-dsh')
  }

  const check = checkProfile({
    dshHome,
    ...(options.dshBin !== undefined ? { dshBin: options.dshBin } : {}),
    env,
    runtimePackageDir,
  })
  return {
    ok: check.ok,
    action: 'initialized',
    profileDir,
    createdFiles,
    dsh: check.dsh,
    issues: check.issues,
    check,
  }
}

function lstatSyncSafe(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}
