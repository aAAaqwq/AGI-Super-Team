import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  AST_ERROR_CODES,
  AstError,
  applyOverlay,
  isAstError,
  loadEffectiveManifest,
  readOverlayDirectory,
  validateProjectConfig,
  validateRuntimeManifest,
  type ProjectConfig,
  type RuntimeManifest,
} from '@ast/contracts'
import { redactPersonalPath } from './config.js'
import { DEFAULT_MANIFEST_PATH } from './paths.js'

export interface WorkspaceManifestResult {
  readonly manifest: RuntimeManifest
  readonly projectConfig: ProjectConfig | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** ProjectConfig documents carry version/contract/execution; model-only files do not. */
export function looksLikeProjectConfig(raw: Record<string, unknown>): boolean {
  return 'version' in raw || 'contract' in raw || 'execution' in raw
}

export function loadManifestFile(manifestPath: string, home: string): RuntimeManifest {
  const display = redactPersonalPath(manifestPath, home)
  if (!existsSync(manifestPath)) {
    throw new AstError(
      AST_ERROR_CODES.AST_MANIFEST_INVALID,
      `未找到 runtime-manifest：${display}；先运行 pnpm sync:agi 生成`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `runtime-manifest 不是合法 JSON：${display}`)
  }
  try {
    return validateRuntimeManifest(parsed)
  } catch (error) {
    if (isAstError(error)) {
      throw new AstError(error.code, `runtime-manifest 校验失败：${error.message}`, error.details)
    }
    throw new AstError(AST_ERROR_CODES.AST_MANIFEST_INVALID, `runtime-manifest 校验失败：${errorMessage(error)}`)
  }
}

/**
 * Apply `<workspace>/.ast/` on top of the canonical manifest. A model-config-only
 * `.ast/config.json` (no project-config fields) is left to the model-config loader
 * and never fed to the ProjectConfig schema.
 */
export function loadWorkspaceManifest(baseManifest: RuntimeManifest, workspace: string): WorkspaceManifestResult {
  const astDir = join(workspace, '.ast')
  const configPath = join(astDir, 'config.json')
  if (!existsSync(configPath)) {
    return { manifest: baseManifest, projectConfig: null }
  }

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch {
    throw new AstError(AST_ERROR_CODES.AST_OVERLAY_INVALID, '.ast/config.json 不是合法 JSON')
  }
  if (!isRecord(raw)) {
    throw new AstError(AST_ERROR_CODES.AST_OVERLAY_INVALID, '.ast/config.json 根节点必须是 JSON 对象')
  }

  if (!looksLikeProjectConfig(raw)) {
    // Model-config-only (or overlay roles/skills without a project config block).
    const overlay = readOverlayDirectory(astDir)
    const { config: _config, ...rest } = overlay
    if (rest.roles !== undefined || rest.skills !== undefined) {
      return { manifest: applyOverlay(baseManifest, rest), projectConfig: null }
    }
    return { manifest: baseManifest, projectConfig: null }
  }

  let projectConfig: ProjectConfig
  try {
    projectConfig = validateProjectConfig(raw)
  } catch (error) {
    if (isAstError(error)) throw error
    throw new AstError(AST_ERROR_CODES.AST_OVERLAY_INVALID, `.ast/config.json 校验失败：${errorMessage(error)}`)
  }
  if (projectConfig.contract.ref !== baseManifest.source.commit) {
    throw new AstError(
      AST_ERROR_CODES.AST_CONTRACT_STALE,
      `项目配置绑定的 AGI commit 与 runtime-manifest 不一致（config=${projectConfig.contract.ref.slice(0, 12)}…，manifest=${baseManifest.source.commit.slice(0, 12)}…）；请运行 pnpm sync:agi 或更新 .ast/config.json 的 contract.ref`,
      { expected: baseManifest.source.commit, actual: projectConfig.contract.ref },
    )
  }
  const manifest = loadEffectiveManifest(baseManifest, astDir)
  return { manifest, projectConfig }
}

export interface WorkspaceContext {
  readonly cwd: string
  readonly home: string
  /** Directory passed via --workspace (resolved). */
  readonly workspace: string
  readonly manifestPath: string
  readonly baseManifest: RuntimeManifest
  readonly manifest: RuntimeManifest
  readonly projectConfig: ProjectConfig | null
  readonly effectiveWorkspace: string
  readonly kitId: string | undefined
}

export interface LoadWorkspaceContextOptions {
  readonly cwd?: string
  readonly home?: string
  readonly workspace?: string | undefined
  readonly manifest?: string | undefined
  readonly kit?: string | undefined
}

/** Loads manifest + workspace overlay/project config with the same semantics as `ast run`. */
export function loadWorkspaceContext(options: LoadWorkspaceContextOptions = {}): WorkspaceContext {
  const cwd = options.cwd ?? process.cwd()
  const home = options.home ?? homedir()
  const workspace = resolve(cwd, options.workspace ?? '.')
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
    throw new AstError(
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
      `workspace 不存在或不是目录：${redactPersonalPath(workspace, home)}`,
    )
  }
  const manifestPath = options.manifest !== undefined ? resolve(cwd, options.manifest) : DEFAULT_MANIFEST_PATH
  const baseManifest = loadManifestFile(manifestPath, home)
  const { manifest, projectConfig } = loadWorkspaceManifest(baseManifest, workspace)
  const effectiveWorkspace =
    projectConfig !== null ? resolve(workspace, projectConfig.execution.workspace) : workspace
  return {
    cwd,
    home,
    workspace,
    manifestPath,
    baseManifest,
    manifest,
    projectConfig,
    effectiveWorkspace,
    kitId: options.kit ?? projectConfig?.kit ?? undefined,
  }
}

/** Run store root: explicit --runs-dir wins, otherwise `<effectiveWorkspace>/.ast/runs`. */
export function resolveRunRoot(context: Pick<WorkspaceContext, 'cwd' | 'effectiveWorkspace'>, runsDir?: string): string {
  return runsDir !== undefined ? resolve(context.cwd, runsDir) : join(context.effectiveWorkspace, '.ast', 'runs')
}
