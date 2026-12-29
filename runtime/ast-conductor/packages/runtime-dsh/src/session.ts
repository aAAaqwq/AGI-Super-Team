/**
 * dsh SDK session client / manager (line-delimited JSON-RPC over stdio).
 *
 * Wire protocol facts (ADR-0001, @deepseek-ai/dsh-sdk-protocol 0.3.0-rc.4):
 *   initialize -> { cwd, approvalRequests?, provider, model, capabilities? }
 *   session/prompt { sessionId, contentBlocks } -> { messageId }
 *   session/wait   { sessionId } -> {}
 *   shutdown       {} -> {}
 *   notifications  session.event / session.status / subagent.started/finished
 *   server request approval/request -> { outcome: 'allowed-once' | 'rejected' | 'cancelled' }
 *
 * There is no protocol-level cancel or per-session preset: every role gets its
 * own dsh process launched with `--profile <profile> --patch <role.patch.yml>`
 * (role default preset + llm-pi-ai route), and cancellation terminates the
 * process. Stdout is protocol-only; diagnostics are collected from stderr and
 * redacted before exposure.
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { RuntimeManifest, TaskPacket } from '@ast/contracts'
import { probeDsh, initProfile } from './profile.js'
import {
  DEFAULT_RELAY_ROUTE,
  buildRoleModelPatch,
  resolveModelForRole,
  secretEnvValues,
  type AstModelConfig,
  type AstModelConfigError,
} from './provider-config.js'
import { presetIdForRole, renderCeoDelegateMcpPatch } from './presets.js'
import { DELEGATE_TOKEN_ENV, type DelegateMcpLaunchOptions } from './delegate-mcp.js'
import { RUNTIME_DHS_LAYOUT, defaultAgiRootForSnapshot } from './package-root.js'
import {
  GOVERNOR_REVIEW_ARTIFACT_NAME,
  GOVERNOR_REVIEW_TOOL_NAME,
  GOVERNOR_REVIEW_WIRE_TOOL_NAME,
} from './subagent-bridge.js'
import { renderMcpServersPatch, type McpServerConfig } from './mcp-config.js'

export const DSH_SESSION_ERROR_CODES = {
  AST_DSH_CONFIG_INVALID: 'AST_DSH_CONFIG_INVALID',
  AST_DSH_MISSING: 'AST_DSH_MISSING',
  AST_DSH_VERSION_MISMATCH: 'AST_DSH_VERSION_MISMATCH',
  AST_DSH_PROFILE_MISSING: 'AST_DSH_PROFILE_MISSING',
  AST_DSH_UNKNOWN_ROLE: 'AST_DSH_UNKNOWN_ROLE',
  AST_DSH_SPAWN_FAILED: 'AST_DSH_SPAWN_FAILED',
  AST_DSH_PROTOCOL_ERROR: 'AST_DSH_PROTOCOL_ERROR',
  AST_DSH_RPC_ERROR: 'AST_DSH_RPC_ERROR',
  AST_DSH_RPC_TIMEOUT: 'AST_DSH_RPC_TIMEOUT',
  AST_DSH_PROCESS_EXITED: 'AST_DSH_PROCESS_EXITED',
  /** `session/resume` failed; never silently create a replacement session. */
  AST_DSH_RESUME_FAILED: 'AST_DSH_RESUME_FAILED',
  AST_DSH_TURN_ERROR: 'AST_DSH_TURN_ERROR',
  AST_DSH_TIMEOUT: 'AST_DSH_TIMEOUT',
  AST_DSH_CANCELLED: 'AST_DSH_CANCELLED',
  AST_DSH_ABORTED: 'AST_DSH_ABORTED',
  AST_DSH_CLOSED: 'AST_DSH_CLOSED',
  AST_DSH_INVALID_STATE: 'AST_DSH_INVALID_STATE',
} as const

export type DshSessionErrorCode = (typeof DSH_SESSION_ERROR_CODES)[keyof typeof DSH_SESSION_ERROR_CODES]

export interface DshSessionErrorOptions {
  readonly details?: Readonly<Record<string, unknown>>
  readonly cause?: unknown
}

export class DshSessionError extends Error {
  readonly code: DshSessionErrorCode
  readonly details: Readonly<Record<string, unknown>> | undefined

  constructor(code: DshSessionErrorCode, message: string, options: DshSessionErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'DshSessionError'
    this.code = code
    this.details = options.details
  }
}

// ---------------------------------------------------------------------------
// Injectable child process surface
// ---------------------------------------------------------------------------

export interface DshWritableLike {
  write(chunk: string): boolean
  on?(event: 'error', listener: (error: Error) => void): unknown
}

export interface DshReadableLike {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
}

export interface DshChildLike {
  readonly stdin: DshWritableLike | null
  readonly stdout: DshReadableLike | null
  readonly stderr: DshReadableLike | null
  readonly pid?: number | undefined
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  kill(signal?: NodeJS.Signals | number): boolean
}

export interface DshSpawnOptions {
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly stdio: readonly ['pipe', 'pipe', 'pipe']
}

export type DshSpawnImpl = (
  command: string,
  args: readonly string[],
  options: DshSpawnOptions,
) => DshChildLike

export type DshApprovalOutcome = 'granted' | 'rejected' | 'cancelled'

export interface DshApprovalRequest {
  readonly sessionId: string
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
}

export interface DshApprovalContext {
  readonly signal: AbortSignal
}

export type DshApprovalHandler = (
  request: DshApprovalRequest,
  context: DshApprovalContext,
) => Promise<DshApprovalOutcome> | DshApprovalOutcome

export interface DshSessionOptions {
  readonly dshBin?: string
  readonly profile: string
  readonly roleId: string
  readonly manifest: RuntimeManifest
  readonly dshHome?: string
  readonly workspace: string
  readonly modelConfig: AstModelConfig
  readonly model?: string
  /** Adapter-owned reasoning effort id passed through `initialize.reasoningEffort`. */
  readonly reasoningEffort?: string
  /** dsh permission preset applied to this session (e.g. read-only / workspace-write / danger-full-access). */
  readonly permissionMode?: string
  /** User-configured MCP servers (rendered into a host mcp-manager launch patch). */
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>
  readonly routeName?: string
  readonly approvalHandler?: DshApprovalHandler
  readonly spawnImpl?: DshSpawnImpl
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly sessionId?: string
  /**
   * Restore an existing persisted session before any `session/prompt`:
   * initialize -> session/resume {sessionId} -> prompt. Requires an explicit
   * `sessionId` and persistent `dshHome`; failure is fail-loud.
   */
  readonly resume?: boolean
  /** Extra `--patch` YAML files appended after the role patch. */
  readonly extraPatchFiles?: readonly string[]
  /** Extra `--patch` YAML texts appended after the role patch (written to temp files). */
  readonly extraPatches?: readonly string[]
  /** Override DSH_AGENTS_HOME; persistent sessions default under `dshHome`. */
  readonly agentsHome?: string
  /**
   * Inject the coordinator-only ast_delegate MCP client row via a launch patch
   * that restates the complete coordinator preset. Requires `AST_DELEGATE_TOKEN`
   * in the child env (referenced, never written to disk).
   */
  readonly delegateMcp?: DelegateMcpLaunchOptions
  readonly requestTimeoutMs?: number
  readonly initializeTimeoutMs?: number
  readonly promptTimeoutMs?: number
  readonly closeTimeoutMs?: number
  readonly killTimeoutMs?: number
  readonly verifyDsh?: boolean
  readonly runtimePackageDir?: string
}

// ---------------------------------------------------------------------------
// Session events (structural mirror of ExecutorEvent payloads)
// ---------------------------------------------------------------------------

export type DshSessionState = 'queued' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled'
export type DshToolPhase = 'start' | 'end' | 'error'

/** Token accounting reported by dsh on each committed assistant message. */
export interface DshTokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly reasoningTokens?: number
}

export type DshSessionEvent =
  | { readonly type: 'usage'; readonly usage: DshTokenUsage }
  | {
      readonly type: 'context'
      readonly contextWindow: number
      readonly provider?: string
      readonly model?: string
    }
  | { readonly type: 'status'; readonly state: DshSessionState; readonly message?: string }
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'tool'
      readonly name: string
      readonly phase: DshToolPhase
      readonly callId?: string
      readonly input?: unknown
      readonly output?: unknown
      readonly error?: string
    }
  | {
      readonly type: 'delegation'
      readonly toRole?: string
      readonly taskId?: string
      readonly summary?: string
      readonly childSessionId?: string
    }
  | {
      readonly type: 'artifact'
      readonly name: string
      readonly path?: string
      readonly sha256?: string
      readonly description?: string
    }
  | {
      readonly type: 'error'
      readonly code: string
      readonly message: string
      readonly retryable?: boolean
      readonly details?: Readonly<Record<string, unknown>>
    }

export interface DshArtifact {
  readonly name: string
  readonly path?: string
  readonly sha256?: string
  readonly description?: string
}

export interface DshPromptOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface DshPromptResult {
  readonly status: 'completed'
  readonly text: string
  readonly messageId?: string
  readonly artifacts?: readonly DshArtifact[]
}

export interface DshSessionLike {
  readonly sessionId: string
  readonly roleId: string
  readonly patchPath: string | undefined
  start(): Promise<void>
  prompt(input: TaskPacket | string, options?: DshPromptOptions): Promise<DshPromptResult>
  cancel(reason?: string): Promise<void>
  close(): Promise<void>
  events(): AsyncIterable<DshSessionEvent>
  /** Queue a follow-up user message into the running turn (dsh queues next-step input). */
  steer?(input: TaskPacket | string): Promise<{ readonly messageId?: string }>
  /** Switch the live session's dsh permission preset via the native /permission command. */
  setPermissionMode?(preset: string): Promise<void>
  /** Read the live dsh session's current working directory. */
  getWorkingDirectory?(): Promise<string>
  /** Change the dsh session's working directory (persisted in its log; updates the sandbox boundary). */
  setWorkingDirectory?(path: string): Promise<string>
}

export interface DshRoleProcessHandle {
  readonly child: DshChildLike
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly tempDir: string
  readonly patchPath: string
  readonly dshHome: string
  readonly profile: string
  readonly presetId: string
  readonly routeName: string
  readonly model: string
  cleanup(): void
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
const DEFAULT_INITIALIZE_TIMEOUT_MS = 20_000
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000
const DEFAULT_KILL_TIMEOUT_MS = 2_000
const STDERR_LIMIT = 64 * 1024
const EXPECTED_SERVER_NAME = 'deepseek-harness-sdk-runtime'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asDshError(error: unknown, fallbackCode: DshSessionErrorCode, fallbackMessage: string): DshSessionError {
  if (error instanceof DshSessionError) return error
  if (error instanceof Error) {
    return new DshSessionError(fallbackCode, error.message || fallbackMessage, { cause: error })
  }
  return new DshSessionError(fallbackCode, typeof error === 'string' ? error : fallbackMessage, { cause: error })
}

function decodeChunk(chunk: Buffer | string): string {
  return typeof chunk === 'string' ? chunk : chunk.toString('utf8')
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join('[redacted]')
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
  out = out.replace(/\b(?:sk|rk|pk|ak)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
  return out
}

function normalizeApprovalOutcome(outcome: unknown): 'allowed-once' | 'rejected' | 'cancelled' {
  if (outcome === 'granted' || outcome === 'grant' || outcome === 'allow' || outcome === 'allowed-once') {
    return 'allowed-once'
  }
  if (outcome === 'cancelled' || outcome === 'cancel') return 'cancelled'
  return 'rejected'
}

function extractTextFromBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const block of blocks) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('')
}

function mapToolName(name: string): string {
  return name === GOVERNOR_REVIEW_WIRE_TOOL_NAME ? GOVERNOR_REVIEW_TOOL_NAME : name
}

function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function asNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function parseTokenUsage(raw: unknown): DshTokenUsage | undefined {
  if (!isRecord(raw)) return undefined
  const inputTokens = asNonNegativeNumber(raw.inputTokens)
  const outputTokens = asNonNegativeNumber(raw.outputTokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const totalTokens = asNonNegativeNumber(raw.totalTokens)
  const cacheReadTokens = asNonNegativeNumber(raw.cacheReadTokens)
  const cacheWriteTokens = asNonNegativeNumber(raw.cacheWriteTokens)
  const reasoningTokens = asNonNegativeNumber(raw.reasoningTokens)
  return {
    inputTokens,
    outputTokens,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  }
}

function extractFailureMessage(failure: unknown): string {
  if (typeof failure === 'string' && failure.length > 0) return failure
  if (isRecord(failure)) {
    if (typeof failure.message === 'string' && failure.message.length > 0) return failure.message
    if (typeof failure.code === 'string' && failure.code.length > 0) return failure.code
    try {
      return truncate(JSON.stringify(failure), 500)
    } catch {
      return 'dsh turn failed'
    }
  }
  return 'dsh turn failed'
}

function abortReasonMessage(reason: unknown, fallback: string): string {
  if (typeof reason === 'string' && reason.length > 0) return reason
  if (reason instanceof Error && reason.message.length > 0) return reason.message
  return fallback
}

/** Serialize a TaskPacket into the text block sent through `session/prompt`. */
export function formatTaskPacket(task: TaskPacket): string {
  const lines: string[] = [
    `# Task ${task.task_id}`,
    `Role: ${task.role}`,
    `Run: ${task.run_id}`,
    `Parent: ${task.parent_task_id ?? 'none'}`,
    `Depth: ${task.depth} | Wave: ${task.wave}`,
    '',
    '## Goal',
    task.goal,
  ]
  if (task.inputs.length > 0) {
    lines.push('', '## Inputs')
    for (const input of task.inputs) {
      const parts = [`- [${input.kind}]`]
      if (input.ref !== undefined) parts.push(`ref=${input.ref}`)
      if (input.description !== undefined) parts.push(input.description)
      if (input.content !== undefined) parts.push(`\n${input.content}`)
      lines.push(parts.join(' '))
    }
  }
  if (task.allowed_sources.length > 0) {
    lines.push('', '## Allowed sources', ...task.allowed_sources.map((source) => `- ${source}`))
  }
  lines.push('', '## Required artifacts')
  for (const artifact of task.artifacts) {
    const required = artifact.required === true ? ' (required)' : ''
    const description = artifact.description !== undefined ? ` — ${artifact.description}` : ''
    lines.push(`- ${artifact.name}${required}${description}`)
  }
  lines.push('', '## Boundaries', ...task.boundaries.map((boundary) => `- ${boundary}`))
  lines.push('', '## Acceptance', ...task.acceptance.map((criterion) => `- ${criterion}`))
  if (task.dependencies.length > 0) {
    lines.push('', '## Dependencies', ...task.dependencies.map((dependency) => `- ${dependency}`))
  }
  lines.push('', '## Return format', task.return_format)
  if (task.skill_allowlist !== undefined && task.skill_allowlist.length > 0) {
    lines.push('', '## Allowed skills', ...task.skill_allowlist.map((skill) => `- ${skill}`))
  }
  return lines.join('\n')
}

function findManifestRole(manifest: RuntimeManifest, roleId: string): boolean {
  const roles = (manifest as unknown as { roles?: unknown }).roles
  if (!Array.isArray(roles)) return false
  return roles.some((role) => isRecord(role) && role.id === roleId)
}

function resolveRolePresetId(roleId: string): string {
  try {
    return presetIdForRole(roleId)
  } catch (error) {
    throw new DshSessionError(
      DSH_SESSION_ERROR_CODES.AST_DSH_UNKNOWN_ROLE,
      `未知角色 ${JSON.stringify(roleId)}：无法映射到 ast-<role> preset`,
      { cause: error },
    )
  }
}

function defaultDshBin(options: DshSessionOptions): string {
  const fromOptions = options.dshBin?.trim()
  if (fromOptions !== undefined && fromOptions.length > 0) return fromOptions
  const fromEnv = options.env?.DSH_BIN?.trim() ?? process.env.DSH_BIN?.trim()
  return fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : 'dsh'
}

/**
 * Spawn one role-scoped dsh process. Writes an isolated `--patch` file
 * (role default preset + llm-pi-ai route) into a temp directory, points
 * DSH_HOME / DSH_AGENTS_HOME at isolated paths, and never touches `~/.dsh`.
 * The returned handle's `cleanup()` removes the temp directory.
 */
export function spawnDshRoleProcess(options: DshSessionOptions): DshRoleProcessHandle {
  const workspace = options.workspace.trim()
  if (workspace.length === 0) {
    throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_SPAWN_FAILED, 'workspace 不能为空')
  }
  if (!findManifestRole(options.manifest, options.roleId)) {
    throw new DshSessionError(
      DSH_SESSION_ERROR_CODES.AST_DSH_UNKNOWN_ROLE,
      `manifest 中没有角色 ${JSON.stringify(options.roleId)}`,
    )
  }
  const presetId = resolveRolePresetId(options.roleId)
  const explicitSessionId = options.sessionId?.trim()
  const explicitDshHome = options.dshHome?.trim()
  if (options.resume === true) {
    if (explicitSessionId === undefined || explicitSessionId.length === 0) {
      throw new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
        'resume=true 需要显式传入持久 sessionId',
        { details: { resume: true } },
      )
    }
    if (explicitDshHome === undefined || explicitDshHome.length === 0) {
      throw new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
        'resume=true 需要显式传入持久 dshHome',
        { details: { resume: true, sessionId: explicitSessionId } },
      )
    }
  }
  const routeName = options.routeName ?? DEFAULT_RELAY_ROUTE
  const explicitModel = options.model?.trim()
  const model =
    explicitModel !== undefined && explicitModel.length > 0
      ? explicitModel
      : resolveModelForRole(options.modelConfig, options.roleId)
  if (model.trim().length === 0) {
    throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID, '模型 id 不能为空')
  }

  let patchText: string
  try {
    const modelConfigForPatch =
      explicitModel !== undefined &&
      explicitModel.length > 0 &&
      options.modelConfig.models?.[explicitModel] === undefined
        ? {
            ...options.modelConfig,
            models: { ...(options.modelConfig.models ?? {}), [explicitModel]: {} },
          }
        : options.modelConfig
    patchText = buildRoleModelPatch(options.roleId, modelConfigForPatch, routeName)
  } catch (error) {
    const cause = error as Partial<AstModelConfigError> | undefined
    throw new DshSessionError(
      DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
      error instanceof Error ? error.message : '模型配置无效',
      {
        cause: error,
        ...(typeof cause?.code === 'string' ? { details: { causeCode: cause.code } } : {}),
      },
    )
  }

  const dshBin = defaultDshBin(options)
  const realSpawn = options.spawnImpl === undefined
  const verifyDsh = options.verifyDsh ?? realSpawn
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, ...(options.env ?? {}) }

  const extraPatchFiles: string[] = []
  for (const rawFile of options.extraPatchFiles ?? []) {
    const trimmed = rawFile.trim()
    if (trimmed.length === 0) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID, 'extraPatchFiles 不能为空路径')
    }
    const file = resolve(trimmed)
    if (!existsSync(file)) {
      throw new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
        `extraPatchFiles 不存在：${file}`,
        { details: { extraPatchFile: file } },
      )
    }
    extraPatchFiles.push(file)
  }
  for (const [index, patch] of (options.extraPatches ?? []).entries()) {
    if (typeof patch !== 'string' || patch.trim().length === 0) {
      throw new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
        `extraPatches[${index}] 不能为空`,
        { details: { index } },
      )
    }
  }

  let delegateMcpPatchText: string | undefined
  let delegateEnv: NodeJS.ProcessEnv | undefined
  if (options.delegateMcp !== undefined) {
    if (options.manifest.hierarchy.coordinator !== options.roleId) {
      throw new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
        `delegateMcp 只挂给协调者角色 ${options.manifest.hierarchy.coordinator}，不能用于 ${options.roleId}`,
        { details: { roleId: options.roleId, coordinator: options.manifest.hierarchy.coordinator } },
      )
    }
    delegateEnv = { ...baseEnv, ...(options.delegateMcp.env ?? {}) }
    const tokenValue = delegateEnv[DELEGATE_TOKEN_ENV]
    if (typeof tokenValue !== 'string' || tokenValue.trim().length === 0) {
      throw new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
        `delegateMcp 需要环境变量 ${DELEGATE_TOKEN_ENV}（token 只放在子进程环境，不落盘）`,
        { details: { env: DELEGATE_TOKEN_ENV } },
      )
    }
    try {
      delegateMcpPatchText = renderCeoDelegateMcpPatch(options.manifest, {
        ...(options.delegateMcp.url !== undefined ? { url: options.delegateMcp.url } : {}),
        env: delegateEnv,
        ...(options.delegateMcp.toolCallTimeoutMs !== undefined
          ? { toolCallTimeoutMs: options.delegateMcp.toolCallTimeoutMs }
          : {}),
        ...(options.delegateMcp.childRunTimeoutMs !== undefined
          ? { childRunTimeoutMs: options.delegateMcp.childRunTimeoutMs }
          : {}),
      })
    } catch (error) {
      const causeCode = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : undefined
      throw new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID,
        error instanceof Error ? error.message : 'ast_delegate MCP launch patch 无效',
        {
          cause: error,
          ...(causeCode !== undefined ? { details: { causeCode } } : {}),
        },
      )
    }
  }

  if (verifyDsh) {
    const probed = probeDsh({ dshBin, env: baseEnv })
    if (!probed.found) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_MISSING, probed.detail, {
        details: { dshBin },
      })
    }
    if (!probed.ok) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_VERSION_MISMATCH, probed.detail, {
        details: { dshBin, version: probed.version, expected: probed.expected },
      })
    }
  }

  const tempDir = mkdtempSync(join(tmpdir(), `ast-dsh-${options.roleId}-`))
  const cleanup = (): void => {
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup; a leftover temp dir must never mask session errors.
    }
  }

  try {
    const createdHome = explicitDshHome === undefined || explicitDshHome.length === 0
    const dshHome = createdHome ? join(tempDir, 'dsh-home') : resolve(explicitDshHome)
    const explicitAgentsHome = options.agentsHome?.trim()
    const agentsHome =
      explicitAgentsHome !== undefined && explicitAgentsHome.length > 0
        ? resolve(explicitAgentsHome)
        : createdHome
          ? join(tempDir, 'agents-home')
          : join(dshHome, 'agents-home')
    if (realSpawn) {
      if (createdHome) {
        const initialized = initProfile({
          dshHome,
          dshBin,
          env: baseEnv,
          ...(options.runtimePackageDir !== undefined ? { runtimePackageDir: options.runtimePackageDir } : {}),
        })
        if (!initialized.ok) {
          throw new DshSessionError(
            DSH_SESSION_ERROR_CODES.AST_DSH_PROFILE_MISSING,
            `无法初始化隔离 profile ${options.profile}：${initialized.issues.map((issue) => issue.code).join(', ')}`,
            { details: { issues: initialized.issues.map((issue) => issue.code) } },
          )
        }
      } else if (!existsSync(join(dshHome, 'profiles', options.profile, 'package.json'))) {
        throw new DshSessionError(
          DSH_SESSION_ERROR_CODES.AST_DSH_PROFILE_MISSING,
          `dsh profile ${options.profile} 不存在于 ${dshHome}；先运行 initProfile`,
          { details: { dshHome, profile: options.profile } },
        )
      }
    }
    mkdirSync(agentsHome, { recursive: true })

    const patchPath = join(tempDir, `role-${options.roleId}.patch.yml`)
    writeFileSync(patchPath, patchText, { encoding: 'utf8', mode: 0o600 })
    const patchPaths: string[] = [patchPath]
    if (delegateMcpPatchText !== undefined) {
      const delegatePatchPath = join(tempDir, `delegate-mcp-${options.roleId}.patch.yml`)
      writeFileSync(delegatePatchPath, delegateMcpPatchText, { encoding: 'utf8', mode: 0o600 })
      patchPaths.push(delegatePatchPath)
    }
    const mcpServersPatchText =
      options.mcpServers !== undefined ? renderMcpServersPatch(options.mcpServers) : ''
    if (mcpServersPatchText.trim().length > 0) {
      const mcpPatchPath = join(tempDir, 'mcp-servers.patch.yml')
      writeFileSync(mcpPatchPath, mcpServersPatchText, { encoding: 'utf8', mode: 0o600 })
      patchPaths.push(mcpPatchPath)
    }
    patchPaths.push(...extraPatchFiles)
    for (const [index, patch] of (options.extraPatches ?? []).entries()) {
      const extraPath = join(tempDir, `extra-${index + 1}.patch.yml`)
      writeFileSync(extraPath, patch, { encoding: 'utf8', mode: 0o600 })
      patchPaths.push(extraPath)
    }

    const env: NodeJS.ProcessEnv = {
      ...(delegateEnv ?? baseEnv),
      DSH_HOME: dshHome,
      DSH_AGENTS_HOME: agentsHome,
      DSH_TELEMETRY_DISABLED: '1',
    }
    // dsh plugins resolve AGI skill/manifest files from env; in a packaged
    // snapshot the AGI root is the package root, not a sibling checkout.
    if (env.AST_AGI_ROOT === undefined || env.AST_AGI_ROOT.trim().length === 0) {
      env.AST_AGI_ROOT = defaultAgiRootForSnapshot(RUNTIME_DHS_LAYOUT.runtimeRoot)
    }
    const defaultManifestPath = join(
      RUNTIME_DHS_LAYOUT.runtimeRoot,
      'packages',
      'contracts',
      'generated',
      'runtime-manifest.json',
    )
    if ((env.AST_MANIFEST_PATH === undefined || env.AST_MANIFEST_PATH.trim().length === 0) && existsSync(defaultManifestPath)) {
      env.AST_MANIFEST_PATH = defaultManifestPath
    }
    if (env.AST_PROJECT_ROOT === undefined || env.AST_PROJECT_ROOT.trim().length === 0) {
      env.AST_PROJECT_ROOT = resolve(workspace)
    }
    if (options.mcpServers !== undefined) {
      env.AST_MCP_SERVERS = Object.keys(options.mcpServers).sort().join(',')
    }
    const args = ['--profile', options.profile]
    for (const patch of patchPaths) args.push('--patch', patch)
    let child: DshChildLike
    try {
      child = realSpawn
        ? (nodeSpawn(dshBin, [...args], { cwd: resolve(workspace), env, stdio: ['pipe', 'pipe', 'pipe'] }) as unknown as DshChildLike)
        : (options.spawnImpl as DshSpawnImpl)(dshBin, args, { cwd: resolve(workspace), env, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_SPAWN_FAILED, `无法启动 dsh（${dshBin}）`, {
        cause: error,
        details: { dshBin },
      })
    }

    return {
      child,
      command: dshBin,
      args,
      env,
      tempDir,
      patchPath,
      dshHome,
      profile: options.profile,
      presetId,
      routeName,
      model,
      cleanup,
    }
  } catch (error) {
    cleanup()
    throw error
  }
}

// ---------------------------------------------------------------------------
// Event queue and RPC bookkeeping
// ---------------------------------------------------------------------------

class DshEventQueue implements AsyncIterable<DshSessionEvent> {
  private readonly items: DshSessionEvent[] = []
  private readonly waiters: Array<(result: IteratorResult<DshSessionEvent>) => void> = []
  private closed = false

  push(item: DshSessionEvent): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ value: item, done: false })
    else this.items.push(item)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()
      waiter?.({ value: undefined as never, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<DshSessionEvent> {
    return {
      next: (): Promise<IteratorResult<DshSessionEvent>> => {
        const item = this.items.shift()
        if (item !== undefined) return Promise.resolve({ value: item, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((resolveNext) => {
          this.waiters.push(resolveNext)
        })
      },
      return: (): Promise<IteratorResult<DshSessionEvent>> => {
        this.close()
        return Promise.resolve({ value: undefined as never, done: true })
      },
    }
  }
}

interface PendingRpc {
  readonly method: string
  resolve(value: unknown): void
  reject(error: Error): void
}

interface ActivePrompt {
  lastText: string
  readonly artifacts: DshArtifact[]
  messageId: string | undefined
  turn: 'completed' | 'cancelled' | 'failed' | undefined
  turnError: DshSessionError | undefined
  settled: boolean
  resolve(result: DshPromptResult): void
  reject(error: DshSessionError): void
  cleanup(): void
}

type InternalState = 'idle' | 'starting' | 'ready' | 'prompting' | 'cancelling' | 'closing' | 'closed' | 'failed'

// ---------------------------------------------------------------------------
// DshSession
// ---------------------------------------------------------------------------

export class DshSession implements DshSessionLike {
  readonly roleId: string
  readonly sessionId: string
  readonly routeName: string
  readonly model: string

  private readonly options: DshSessionOptions
  private readonly approvalHandler: DshApprovalHandler | undefined
  private readonly queue = new DshEventQueue()
  private readonly pending = new Map<string, PendingRpc>()
  private readonly callNames = new Map<string, string>()
  private readonly childPresets = new Map<string, string>()
  private readonly childStarted = new Set<string>()
  private readonly exitWaiters = new Set<(exited: boolean) => void>()
  private readonly approvalAbort = new AbortController()
  private readonly requestTimeoutMs: number
  private readonly initializeTimeoutMs: number
  private readonly closeTimeoutMs: number
  private readonly killTimeoutMs: number
  private readonly secretValues: string[]

  private handle: DshRoleProcessHandle | undefined
  private child: DshChildLike | undefined
  private startedPromise: Promise<void> | undefined
  private closePromise: Promise<void> | undefined
  private state: InternalState = 'idle'
  private initialized = false
  private exited = false
  private nextId = 1
  private stdoutBuffer = ''
  private stderrBuffer = ''
  private promptActive: ActivePrompt | undefined
  private failure: DshSessionError | undefined
  private cancelledReason: string | undefined
  private lastStatus: DshSessionState | undefined
  private readonly permissionMode: string | undefined

  constructor(options: DshSessionOptions) {
    this.options = options
    this.roleId = options.roleId
    this.routeName = options.routeName ?? DEFAULT_RELAY_ROUTE
    const explicitModel = options.model?.trim()
    this.model =
      explicitModel !== undefined && explicitModel.length > 0
        ? explicitModel
        : resolveModelForRole(options.modelConfig, options.roleId)
    const providedId = options.sessionId?.trim()
    this.sessionId =
      providedId !== undefined && providedId.length > 0
        ? providedId
        : `ast-${options.roleId}-${randomUUID()}`
    this.approvalHandler = options.approvalHandler
    const permissionMode = options.permissionMode?.trim()
    this.permissionMode = permissionMode !== undefined && permissionMode.length > 0 ? permissionMode : undefined
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.initializeTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS
    this.closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS
    this.killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS
    const env = { ...process.env, ...(options.env ?? {}) }
    this.secretValues = secretEnvValues(options.modelConfig, env)
  }

  get patchPath(): string | undefined {
    return this.handle?.patchPath
  }

  get dshHome(): string | undefined {
    return this.handle?.dshHome
  }

  get currentState(): InternalState {
    return this.state
  }

  /** Collected child stderr with secrets redacted; never printed to stdout/stderr. */
  get stderr(): string {
    return redactSecrets(this.stderrBuffer, this.secretValues)
  }

  events(): AsyncIterable<DshSessionEvent> {
    return this.queue
  }

  start(): Promise<void> {
    if (this.startedPromise !== undefined) return this.startedPromise
    if (this.state === 'closing' || this.state === 'closed') {
      return Promise.reject(new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session is closed'))
    }
    this.startedPromise = this.doStart()
    return this.startedPromise
  }

  private async doStart(): Promise<void> {
    this.state = 'starting'
    this.emit({ type: 'status', state: 'queued' })
    let handle: DshRoleProcessHandle
    try {
      handle = spawnDshRoleProcess(this.options)
    } catch (error) {
      const err = asDshError(error, DSH_SESSION_ERROR_CODES.AST_DSH_SPAWN_FAILED, 'Failed to spawn dsh')
      this.recordFailure(err)
      throw err
    }
    this.handle = handle
    this.child = handle.child
    this.attachChild(handle.child)

    try {
      const result = await this.request(
        'initialize',
        {
          cwd: resolve(this.options.workspace),
          provider: this.routeName,
          model: this.model,
          ...(typeof this.options.reasoningEffort === 'string' && this.options.reasoningEffort.trim().length > 0
            ? { reasoningEffort: this.options.reasoningEffort.trim() }
            : {}),
          approvalRequests: this.approvalHandler !== undefined,
          capabilities: { userQuestions: false },
        },
        this.initializeTimeoutMs,
      )
      if (!isRecord(result) || !isRecord(result.serverInfo) || typeof result.serverInfo.name !== 'string') {
        throw new DshSessionError(
          DSH_SESSION_ERROR_CODES.AST_DSH_PROTOCOL_ERROR,
          'initialize 响应缺少 serverInfo',
        )
      }
      if (result.serverInfo.name !== EXPECTED_SERVER_NAME) {
        throw new DshSessionError(
          DSH_SESSION_ERROR_CODES.AST_DSH_PROTOCOL_ERROR,
          `initialize 返回未知 serverInfo.name: ${JSON.stringify(result.serverInfo.name)}`,
        )
      }
      this.initialized = true
      if (this.options.resume === true) {
        await this.resumeSession()
      } else if (this.permissionMode !== undefined && this.permissionMode !== 'workspace-write') {
        await this.queryNativeCommand(`/permission ${this.permissionMode}`)
      }
      this.state = 'ready'
      this.emitStatus('running')
    } catch (error) {
      const err = asDshError(error, DSH_SESSION_ERROR_CODES.AST_DSH_SPAWN_FAILED, 'dsh initialize failed')
      this.recordFailure(err)
      throw err
    }
  }

  /**
   * Restore a persisted session. dsh requires an explicit `session/resume`
   * before `session/prompt` on a new process; any failure is fail-loud and
   * never falls back to creating a replacement session.
   */
  private async resumeSession(): Promise<void> {
    try {
      await this.request(
        'session/resume',
        {
          sessionId: this.sessionId,
          ...(this.permissionMode !== undefined ? { permissionMode: this.permissionMode } : {}),
        },
        this.requestTimeoutMs,
      )
    } catch (error) {
      const cause = error instanceof DshSessionError ? error : undefined
      const causeCode = cause?.code
      const rpcCode =
        cause?.details !== undefined && typeof cause.details.rpcCode === 'number'
          ? cause.details.rpcCode
          : undefined
      const upstreamMessage =
        cause?.message ?? (error instanceof Error ? error.message : String(error))
      throw new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_RESUME_FAILED,
        `会话无法恢复（session=${this.sessionId}）：${upstreamMessage}；请使用 /new 新建会话`,
        {
          cause: error,
          details: {
            sessionId: this.sessionId,
            resume: true,
            ...(causeCode !== undefined ? { causeCode } : {}),
            ...(rpcCode !== undefined ? { rpcCode } : {}),
          },
        },
      )
    }
  }

  async prompt(input: TaskPacket | string, options: DshPromptOptions = {}): Promise<DshPromptResult> {
    if (this.promptActive !== undefined) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_INVALID_STATE, 'Session already has an active prompt')
    }
    if (this.state === 'closing' || this.state === 'closed') {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session is closed')
    }
    if (this.state === 'failed' && this.failure !== undefined) throw this.failure
    await this.start()
    if (this.state !== 'ready' || !this.initialized) {
      throw new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_INVALID_STATE,
        `Session is not ready to prompt (state=${this.state})`,
      )
    }
    if (options.signal?.aborted === true) {
      throw new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_ABORTED,
        abortReasonMessage(options.signal.reason, 'Prompt aborted'),
      )
    }
    const text = typeof input === 'string' ? input : formatTaskPacket(input)
    if (text.trim().length === 0) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_INVALID_STATE, 'Prompt text must not be empty')
    }
    this.state = 'prompting'
    this.emitStatus('running')

    return await new Promise<DshPromptResult>((resolveResult, rejectResult) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeoutMs = options.timeoutMs ?? this.options.promptTimeoutMs
      const active: ActivePrompt = {
        lastText: '',
        artifacts: [],
        messageId: undefined,
        turn: undefined,
        turnError: undefined,
        settled: false,
        resolve: (result) => {
          if (active.settled) return
          active.settled = true
          active.cleanup()
          this.promptActive = undefined
          resolveResult(result)
        },
        reject: (error) => {
          if (active.settled) return
          active.settled = true
          active.cleanup()
          this.promptActive = undefined
          rejectResult(error)
        },
        cleanup: () => {
          if (timer !== undefined) clearTimeout(timer)
          options.signal?.removeEventListener('abort', onAbort)
        },
      }
      const onAbort = (): void => {
        const error = new DshSessionError(
          DSH_SESSION_ERROR_CODES.AST_DSH_ABORTED,
          abortReasonMessage(options.signal?.reason, 'Prompt aborted'),
        )
        this.emitStatus('cancelled', error.message)
        active.reject(error)
        this.state = 'closed'
        this.queue.close()
        void this.terminateChild()
      }
      this.promptActive = active
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs !== undefined && timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          const error = new DshSessionError(
            DSH_SESSION_ERROR_CODES.AST_DSH_TIMEOUT,
            `dsh prompt timed out after ${timeoutMs}ms`,
            { details: { timeoutMs } },
          )
          this.emitError(error)
          this.emitStatus('failed', error.message)
          active.reject(error)
          this.recordFailureState(error)
          void this.terminateChild()
        }, timeoutMs)
      }

      void this.runPromptTurn(active, text)
    })
  }

  private async queryNativeCommand(text: string): Promise<unknown> {
    return await this.request(
      'session/query',
      {
        sessionId: this.sessionId,
        contentBlocks: [{ type: 'text', text }],
      },
      this.requestTimeoutMs,
    )
  }

  /**
   * Queue a follow-up user message into the running turn. dsh's
   * `session/prompt` accepts durable next-step input while a turn is active;
   * the agent claims it at the next step/tool boundary.
   */
  async steer(input: TaskPacket | string): Promise<{ readonly messageId?: string }> {
    if (this.promptActive === undefined) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_INVALID_STATE, 'No active prompt to steer')
    }
    const text = typeof input === 'string' ? input : formatTaskPacket(input)
    if (text.trim().length === 0) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_INVALID_STATE, 'Steer text must not be empty')
    }
    const result = await this.request(
      'session/prompt',
      { sessionId: this.sessionId, contentBlocks: [{ type: 'text', text }] },
      this.requestTimeoutMs,
    )
    const messageId = isRecord(result) && typeof result.messageId === 'string' ? result.messageId : undefined
    return messageId !== undefined ? { messageId } : {}
  }

  /** Switch the live session permission preset through dsh's native `/permission` command. */
  async setPermissionMode(preset: string): Promise<void> {
    const name = preset.trim()
    if (name.length === 0) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID, 'Permission preset must not be empty')
    }
    if (this.state === 'closing' || this.state === 'closed') {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session is closed')
    }
    await this.start()
    const result = await this.queryNativeCommand(`/permission ${name}`)
    if (!isRecord(result) || result.kind !== 'command') {
      throw new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_PROTOCOL_ERROR,
        `dsh 未识别 /permission ${name} 命令`,
      )
    }
  }

  private parseWorkingDirectoryResult(result: unknown, method: string): string {
    if (!isRecord(result) || typeof result.cwd !== 'string' || result.cwd.trim().length === 0) {
      throw new DshSessionError(
        DSH_SESSION_ERROR_CODES.AST_DSH_PROTOCOL_ERROR,
        `dsh ${method} 响应缺少 cwd`,
      )
    }
    return result.cwd
  }

  /** Read the session's current working directory through the SDK protocol. */
  async getWorkingDirectory(): Promise<string> {
    if (this.state === 'closing' || this.state === 'closed') {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session is closed')
    }
    await this.start()
    const result = await this.request(
      'session/working-directory/get',
      { sessionId: this.sessionId },
      this.requestTimeoutMs,
    )
    return this.parseWorkingDirectoryResult(result, 'session/working-directory/get')
  }

  /** Switch the session working directory; existing processes keep their own cwd. */
  async setWorkingDirectory(path: string): Promise<string> {
    const target = path.trim()
    if (target.length === 0) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CONFIG_INVALID, 'Working directory must not be empty')
    }
    if (this.state === 'closing' || this.state === 'closed') {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session is closed')
    }
    await this.start()
    const result = await this.request(
      'session/working-directory/set',
      { sessionId: this.sessionId, path: resolve(target) },
      this.requestTimeoutMs,
    )
    return this.parseWorkingDirectoryResult(result, 'session/working-directory/set')
  }

  private async runPromptTurn(active: ActivePrompt, text: string): Promise<void> {
    try {
      const promptResult = await this.request('session/prompt', {
        sessionId: this.sessionId,
        contentBlocks: [{ type: 'text', text }],
      }, this.requestTimeoutMs)
      if (isRecord(promptResult) && typeof promptResult.messageId === 'string') {
        active.messageId = promptResult.messageId
      }
      if (active.settled) return
      await this.request('session/wait', { sessionId: this.sessionId })
      if (active.settled) return
      this.settlePrompt(active)
    } catch (error) {
      if (active.settled) return
      const err = asDshError(error, DSH_SESSION_ERROR_CODES.AST_DSH_RPC_ERROR, 'dsh prompt failed')
      if (err.code !== DSH_SESSION_ERROR_CODES.AST_DSH_CANCELLED && err.code !== DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED) {
        this.emitError(err)
        this.emitStatus('failed', err.message)
      }
      active.reject(err)
      if (this.state === 'prompting') this.state = 'ready'
      if (
        err.code === DSH_SESSION_ERROR_CODES.AST_DSH_RPC_TIMEOUT ||
        err.code === DSH_SESSION_ERROR_CODES.AST_DSH_PROTOCOL_ERROR ||
        err.code === DSH_SESSION_ERROR_CODES.AST_DSH_PROCESS_EXITED
      ) {
        this.recordFailureState(err)
        void this.terminateChild()
      }
    }
  }

  private settlePrompt(active: ActivePrompt): void {
    if (active.settled) return
    if (active.turn === 'failed') {
      const error = active.turnError ?? new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_TURN_ERROR, 'dsh turn failed')
      this.emitStatus('failed', error.message)
      active.reject(error)
      this.state = 'ready'
      return
    }
    if (active.turn === 'cancelled') {
      const error = active.turnError ?? new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CANCELLED, 'dsh turn cancelled')
      this.emitStatus('cancelled', error.message)
      active.reject(error)
      this.state = 'ready'
      return
    }
    this.emitStatus('completed')
    this.state = 'ready'
    active.resolve({
      status: 'completed',
      text: active.lastText,
      ...(active.messageId !== undefined ? { messageId: active.messageId } : {}),
      ...(active.artifacts.length > 0 ? { artifacts: [...active.artifacts] } : {}),
    })
  }

  /** Idempotent cancellation. The SDK protocol has no cancel method, so the role process is terminated. */
  async cancel(reason?: string): Promise<void> {
    if (this.state === 'closed') return
    if (this.closePromise !== undefined) {
      await this.closePromise
      return
    }
    this.state = 'cancelling'
    const message = reason !== undefined && reason.length > 0 ? reason : 'Session cancelled'
    this.cancelledReason = message
    this.approvalAbort.abort(new Error(message))
    const error = new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CANCELLED, message)
    this.emitStatus('cancelled', message)
    const active = this.promptActive
    if (active !== undefined) active.reject(error)
    this.rejectPending(error)
    await this.terminateChild()
    this.state = 'closed'
    this.queue.close()
    this.cleanup()
  }

  /** Idempotent graceful close: shutdown RPC, wait for exit, kill fallback, cleanup temp files. */
  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise
    this.closePromise = this.doClose()
    return this.closePromise
  }

  private async doClose(): Promise<void> {
    if (this.state === 'closed' || this.state === 'cancelling') {
      if (this.state === 'cancelling') {
        // cancel() owns termination; wait for it if it is still running.
        await this.terminateChild()
      }
      this.queue.close()
      this.cleanup()
      return
    }
    this.state = 'closing'
    this.approvalAbort.abort(new Error('Session closing'))
    const active = this.promptActive
    if (active !== undefined) {
      const error = new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session closed')
      active.reject(error)
    }
    if (this.initialized && !this.exited && this.child !== undefined) {
      try {
        await this.request('shutdown', {}, this.closeTimeoutMs)
      } catch {
        // Process may exit before flushing; kill fallback below still converges.
      }
    }
    await this.terminateChild()
    this.rejectPending(new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'Session closed'))
    this.state = 'closed'
    this.queue.close()
    this.cleanup()
  }

  // -------------------------------------------------------------------------
  // Child process plumbing
  // -------------------------------------------------------------------------

  private attachChild(child: DshChildLike): void {
    child.stdout?.on('data', (chunk) => this.onStdout(chunk))
    child.stderr?.on('data', (chunk) => this.onStderr(chunk))
    child.on('error', (error) => this.onChildError(error))
    child.on('exit', (code, signal) => this.onChildExit(code, signal))
  }

  private onStdout(chunk: Buffer | string): void {
    this.stdoutBuffer += decodeChunk(chunk)
    let newlineIndex = this.stdoutBuffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex)
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1)
      this.handleStdoutLine(line)
      newlineIndex = this.stdoutBuffer.indexOf('\n')
    }
  }

  private onStderr(chunk: Buffer | string): void {
    this.stderrBuffer += decodeChunk(chunk)
    if (this.stderrBuffer.length > STDERR_LIMIT) {
      this.stderrBuffer = this.stderrBuffer.slice(this.stderrBuffer.length - STDERR_LIMIT)
    }
  }

  private handleStdoutLine(rawLine: string): void {
    if (this.state === 'failed' || this.state === 'closed') return
    const line = rawLine.replace(/\r$/, '')
    if (line.trim().length === 0) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      this.protocolError(`dsh stdout 出现非 JSON-RPC 行: ${truncate(redactSecrets(line, this.secretValues), 200)}`)
      return
    }
    if (!isRecord(parsed)) {
      this.protocolError('dsh stdout JSON-RPC 消息必须是对象')
      return
    }
    if ('jsonrpc' in parsed && parsed.jsonrpc !== '2.0') {
      this.protocolError(`dsh stdout JSON-RPC 版本非法: ${JSON.stringify(parsed.jsonrpc)}`)
      return
    }
    const hasId = 'id' in parsed && parsed.id !== undefined
    const method = typeof parsed.method === 'string' ? parsed.method : undefined
    if (hasId && method !== undefined) {
      void this.handleServerRequest(parsed.id as string | number, method, parsed.params)
      return
    }
    if (hasId && method === undefined) {
      this.handleResponse(parsed.id, parsed)
      return
    }
    if (method !== undefined) {
      this.handleNotification(method, parsed.params)
      return
    }
    this.protocolError('dsh stdout JSON-RPC 消息缺少 id 与 method')
  }

  private handleResponse(id: unknown, message: Record<string, unknown>): void {
    const key = String(id)
    const pending = this.pending.get(key)
    if (pending === undefined) return
    this.pending.delete(key)
    if (isRecord(message.error)) {
      const errorMessage = typeof message.error.message === 'string' ? message.error.message : 'JSON-RPC error'
      pending.reject(
        new DshSessionError(
          DSH_SESSION_ERROR_CODES.AST_DSH_RPC_ERROR,
          redactSecrets(`dsh ${pending.method} 失败: ${errorMessage}`, this.secretValues),
          {
            details: {
              method: pending.method,
              ...(typeof message.error.code === 'number' ? { rpcCode: message.error.code } : {}),
            },
          },
        ),
      )
      return
    }
    pending.resolve(message.result)
  }

  private async handleServerRequest(id: string | number, method: string, rawParams: unknown): Promise<void> {
    const params = isRecord(rawParams) ? rawParams : {}
    try {
      if (method === 'approval/request') {
        const request: DshApprovalRequest = {
          sessionId: typeof params.sessionId === 'string' ? params.sessionId : this.sessionId,
          toolName: typeof params.toolName === 'string' ? params.toolName : 'tool',
          ...(typeof params.callId === 'string' ? { callId: params.callId } : {}),
          ...(typeof params.reason === 'string' ? { reason: params.reason } : {}),
        }
        let outcome: 'allowed-once' | 'rejected' | 'cancelled' = 'rejected'
        if (this.approvalHandler !== undefined && !this.approvalAbort.signal.aborted) {
          this.emitStatus('waiting_approval', `approval requested for ${request.toolName}`)
          try {
            const decision = await this.approvalHandler(request, { signal: this.approvalAbort.signal })
            outcome = normalizeApprovalOutcome(decision)
          } catch {
            outcome = 'rejected'
          }
          if (this.approvalAbort.signal.aborted) outcome = 'cancelled'
          if (!this.exited && this.state !== 'closed' && this.state !== 'cancelling') {
            this.emitStatus('running')
          }
        }
        this.sendJson({ jsonrpc: '2.0', id, result: { outcome } })
        return
      }
      if (method === 'user-question/ask') {
        // Never claim user answers without an explicit handler: dismissal is fail-closed.
        this.sendJson({ jsonrpc: '2.0', id, result: { cancelled: true } })
        return
      }
      this.sendJson({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      })
    } catch {
      try {
        this.sendJson({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: 'Internal error' },
        })
      } catch {
        // Child stdin is gone; exit handling converges the session.
      }
    }
  }

  private handleNotification(method: string, rawParams: unknown): void {
    if (!isRecord(rawParams)) return
    if (method === 'session.event') {
      const sessionId = rawParams.sessionId
      const event = rawParams.event
      if (typeof sessionId !== 'string' || !isRecord(event)) return
      if (sessionId !== this.sessionId) {
        this.trackChildEvent(sessionId, event)
        return
      }
      this.handleSessionEvent(event)
      return
    }
    if (method === 'session.status') {
      if (rawParams.sessionId === this.sessionId && rawParams.status === 'running') {
        this.emitStatus('running')
      }
      return
    }
    if (method === 'subagent.started') {
      if (rawParams.parentSessionId === this.sessionId && typeof rawParams.childSessionId === 'string') {
        this.childStarted.add(rawParams.childSessionId)
      }
      return
    }
    if (method === 'subagent.finished') {
      const childSessionId = typeof rawParams.childSessionId === 'string' ? rawParams.childSessionId : undefined
      const isChild =
        (typeof rawParams.parentSessionId === 'string' && rawParams.parentSessionId === this.sessionId) ||
        (childSessionId !== undefined && this.childStarted.has(childSessionId))
      if (!isChild || childSessionId === undefined) return
      const preset = this.childPresets.get(childSessionId)
      const toRole = preset !== undefined ? preset.replace(/^ast-/, '') : undefined
      const summary = extractTextFromBlocks(rawParams.lastAssistantMessage)
      this.emit({
        type: 'delegation',
        ...(toRole !== undefined && toRole.length > 0 ? { toRole } : {}),
        taskId: childSessionId,
        childSessionId,
        ...(summary.length > 0 ? { summary } : {}),
      })
      this.childStarted.delete(childSessionId)
      return
    }
  }

  private trackChildEvent(sessionId: string, event: Record<string, unknown>): void {
    if (event.type === 'agent-preset/selected' && isRecord(event.data) && typeof event.data.agentPreset === 'string') {
      this.childPresets.set(sessionId, event.data.agentPreset)
    }
  }

  private handleSessionEvent(event: Record<string, unknown>): void {
    const type = event.type
    const data = isRecord(event.data) ? event.data : {}
    switch (type) {
      case 'assistant/message': {
        const usage = parseTokenUsage(data.usage)
        if (usage !== undefined) this.emit({ type: 'usage', usage })
        const message = isRecord(data.message) ? data.message : {}
        const text = extractTextFromBlocks(message.content)
        if (text.length > 0) {
          const active = this.promptActive
          if (active !== undefined) active.lastText = text
          this.emit({ type: 'text', text })
        }
        return
      }
      case 'request/context': {
        if (typeof data.contextWindow !== 'number' || !Number.isFinite(data.contextWindow) || data.contextWindow <= 0) {
          return
        }
        this.emit({
          type: 'context',
          contextWindow: data.contextWindow,
          ...(typeof data.provider === 'string' && data.provider.length > 0 ? { provider: data.provider } : {}),
          ...(typeof data.model === 'string' && data.model.length > 0 ? { model: data.model } : {}),
        })
        return
      }
      case 'tool/call': {
        const callId = typeof data.callId === 'string' ? data.callId : undefined
        const name = mapToolName(typeof data.name === 'string' ? data.name : 'tool')
        if (callId !== undefined) this.callNames.set(callId, name)
        this.emit({
          type: 'tool',
          name,
          phase: 'start',
          ...(callId !== undefined ? { callId } : {}),
          input: parseArguments(data.arguments),
        })
        return
      }
      case 'tool/result': {
        const message = isRecord(data.message) ? data.message : {}
        const callId = typeof message.toolCallId === 'string' ? message.toolCallId : undefined
        const name = mapToolName(
          (callId !== undefined ? this.callNames.get(callId) : undefined) ??
            (typeof data.name === 'string' ? data.name : 'tool'),
        )
        const output = extractTextFromBlocks(message.content)
        const isError = message.isError === true
        if (isError) {
          const errorInfo = isRecord(data.error) ? data.error : {}
          const errorText =
            (typeof errorInfo.reason === 'string' && errorInfo.reason.length > 0
              ? errorInfo.reason
              : typeof errorInfo.code === 'string' && errorInfo.code.length > 0
                ? errorInfo.code
                : output || 'tool failed')
          this.emit({
            type: 'tool',
            name,
            phase: 'error',
            ...(callId !== undefined ? { callId } : {}),
            ...(output.length > 0 ? { output } : {}),
            error: errorText,
          })
        } else {
          let toolOutput: unknown = output
          if (name === GOVERNOR_REVIEW_TOOL_NAME) {
            try {
              const parsed = JSON.parse(output) as unknown
              if (typeof parsed === 'object' && parsed !== null) toolOutput = parsed
            } catch {
              // Keep the raw text; receipt verification will report an invalid verdict.
            }
          }
          this.emit({
            type: 'tool',
            name,
            phase: 'end',
            ...(callId !== undefined ? { callId } : {}),
            output: toolOutput,
          })
          if (name === GOVERNOR_REVIEW_TOOL_NAME) {
            const artifact: DshArtifact = {
              name: GOVERNOR_REVIEW_ARTIFACT_NAME,
              description: 'Governor 结构化复核记录',
            }
            this.promptActive?.artifacts.push(artifact)
            this.emit({ type: 'artifact', ...artifact })
          }
        }
        if (callId !== undefined) this.callNames.delete(callId)
        return
      }
      case 'deliverables/presented': {
        if (!Array.isArray(data.files)) return
        const active = this.promptActive
        for (const rawFile of data.files) {
          if (!isRecord(rawFile) || typeof rawFile.path !== 'string') continue
          const artifact: DshArtifact = {
            name: basename(rawFile.path),
            path: rawFile.path,
            ...(typeof rawFile.description === 'string' ? { description: rawFile.description } : {}),
          }
          active?.artifacts.push(artifact)
          this.emit({ type: 'artifact', ...artifact })
        }
        return
      }
      case 'turn/end': {
        const reason = isRecord(data.reason) ? data.reason : {}
        const kind = typeof reason.kind === 'string' ? reason.kind : 'completed'
        const active = this.promptActive
        if (kind === 'completed' || kind === 'max-tokens') {
          if (active !== undefined) active.turn = 'completed'
          return
        }
        if (kind === 'aborted') {
          const message = this.cancelledReason ?? 'dsh turn aborted'
          if (active !== undefined) {
            active.turn = 'cancelled'
            active.turnError = new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CANCELLED, message)
          }
          return
        }
        const failure = reason.error
        const message = extractFailureMessage(failure)
        const upstreamCode = isRecord(failure) && typeof failure.code === 'string' ? failure.code : undefined
        const error = new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_TURN_ERROR, message, {
          ...(upstreamCode !== undefined ? { details: { upstreamCode } } : {}),
        })
        if (active !== undefined) {
          active.turn = 'failed'
          active.turnError = error
        }
        this.emitError(error)
        return
      }
      default:
        return
    }
  }

  private protocolError(message: string): void {
    const error = new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_PROTOCOL_ERROR, message)
    this.emitError(error)
    this.emitStatus('failed', message)
    const active = this.promptActive
    if (active !== undefined) active.reject(error)
    this.rejectPending(error)
    this.recordFailureState(error)
    void this.terminateChild()
  }

  private onChildError(error: Error): void {
    if (this.exited) return
    const errno = (error as NodeJS.ErrnoException).code
    const code = errno === 'ENOENT' ? DSH_SESSION_ERROR_CODES.AST_DSH_MISSING : DSH_SESSION_ERROR_CODES.AST_DSH_SPAWN_FAILED
    const message =
      errno === 'ENOENT'
        ? `未找到 dsh 可执行文件（${this.handle?.command ?? 'dsh'}）`
        : `dsh 进程错误: ${error.message}`
    const sessionError = new DshSessionError(code, message, { cause: error })
    this.rejectPending(sessionError)
    if (this.state === 'failed' || this.state === 'closed' || this.state === 'closing' || this.state === 'cancelling') {
      return
    }
    const active = this.promptActive
    if (active !== undefined) active.reject(sessionError)
    this.emitError(sessionError)
    this.emitStatus('failed', sessionError.message)
    this.recordFailureState(sessionError)
  }

  private onChildExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return
    this.exited = true
    for (const waiter of [...this.exitWaiters]) waiter(true)
    this.exitWaiters.clear()
    if (this.stdoutBuffer.trim().length > 0) {
      const remainder = this.stdoutBuffer
      this.stdoutBuffer = ''
      this.handleStdoutLine(remainder)
    }
    const wasClosing = this.state === 'closing' || this.state === 'closed' || this.state === 'cancelling'
    const exitError = new DshSessionError(
      DSH_SESSION_ERROR_CODES.AST_DSH_PROCESS_EXITED,
      `dsh 进程退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`,
      {
        details: {
          exitCode: code,
          signal,
          stderr: truncate(redactSecrets(this.stderrBuffer, this.secretValues), 1000),
        },
      },
    )
    this.rejectPending(exitError)
    if (wasClosing || this.state === 'failed') {
      this.cleanup()
      return
    }
    const active = this.promptActive
    if (active !== undefined) active.reject(exitError)
    this.emitError(exitError)
    this.emitStatus('failed', exitError.message)
    this.recordFailureState(exitError)
  }

  private recordFailureState(error: DshSessionError): void {
    if (this.state === 'failed') return
    this.state = 'failed'
    this.failure = error
    this.queue.close()
    this.cleanup()
  }

  private recordFailure(error: DshSessionError): void {
    if (this.state !== 'failed') {
      this.state = 'failed'
      this.failure = error
      this.emitError(error)
      this.emitStatus('failed', error.message)
      this.rejectPending(error)
      this.queue.close()
      this.cleanup()
    }
    void this.terminateChild()
  }

  // -------------------------------------------------------------------------
  // RPC helpers
  // -------------------------------------------------------------------------

  private request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const child = this.child
    if (child === undefined || child.stdin === null || this.exited) {
      return Promise.reject(
        new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, `dsh stdin unavailable for ${method}`),
      )
    }
    const id = this.nextId
    this.nextId += 1
    const key = String(id)
    return new Promise<unknown>((resolveResult, rejectResult) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const pending: PendingRpc = {
        method,
        resolve: (value) => {
          if (timer !== undefined) clearTimeout(timer)
          this.pending.delete(key)
          resolveResult(value)
        },
        reject: (error) => {
          if (timer !== undefined) clearTimeout(timer)
          this.pending.delete(key)
          rejectResult(error)
        },
      }
      this.pending.set(key, pending)
      if (timeoutMs !== undefined && timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          pending.reject(
            new DshSessionError(
              DSH_SESSION_ERROR_CODES.AST_DSH_RPC_TIMEOUT,
              `dsh ${method} 超时（${timeoutMs}ms）`,
              { details: { method, timeoutMs } },
            ),
          )
        }, timeoutMs)
      }
      try {
        this.sendJson({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        pending.reject(asDshError(error, DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, `无法发送 ${method}`))
      }
    })
  }

  private sendJson(message: unknown): void {
    const child = this.child
    if (child === undefined || child.stdin === null || this.exited) {
      throw new DshSessionError(DSH_SESSION_ERROR_CODES.AST_DSH_CLOSED, 'dsh stdin 不可用')
    }
    child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private rejectPending(error: DshSessionError): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) entry.reject(error)
  }

  // -------------------------------------------------------------------------
  // Process termination and events
  // -------------------------------------------------------------------------

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true)
    return new Promise<boolean>((resolveWait) => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (exited: boolean): void => {
        if (done) return
        done = true
        if (timer !== undefined) clearTimeout(timer)
        this.exitWaiters.delete(finish)
        resolveWait(exited)
      }
      timer = setTimeout(() => finish(false), Math.max(1, timeoutMs))
      this.exitWaiters.add(finish)
    })
  }

  private async terminateChild(): Promise<void> {
    const child = this.child
    if (child === undefined || this.exited) {
      this.cleanup()
      return
    }
    try {
      child.kill('SIGTERM')
    } catch {
      // Ignore; exit handler or fallback below still converges.
    }
    const exited = await this.waitForExit(this.killTimeoutMs)
    if (!exited) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore.
      }
      await this.waitForExit(Math.min(this.killTimeoutMs, 500))
    }
    this.cleanup()
  }

  private cleanup(): void {
    this.handle?.cleanup()
  }

  private emit(event: DshSessionEvent): void {
    this.queue.push(event)
  }

  private emitError(error: DshSessionError): void {
    this.emit({
      type: 'error',
      code: error.code,
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    })
  }

  private emitStatus(state: DshSessionState, message?: string): void {
    if (state === 'running' && this.lastStatus === 'running') return
    this.lastStatus = state
    this.emit({
      type: 'status',
      state,
      ...(message !== undefined ? { message } : {}),
    })
  }
}
