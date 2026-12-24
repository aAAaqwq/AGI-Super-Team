/**
 * AST Conductor host Cordis plugin for dsh.
 *
 * Pure ESM with no external dependencies and no build step: dsh loads this file
 * directly via the `@ast/runtime-dsh/plugin` export in the bundle patch.
 *
 * Responsibilities (SPEC §5.2 Enforce, T3.4):
 *   - system prompt: per-agent scoped `ctx.systemPrompt.section()` (stable role
 *     identity/boundary/skills/memory reference) and `.context()` (dynamic
 *     policy/delegation facts, kept out of the cached system prefix);
 *   - `agent/pre-step`: validate the agent's role and payload; unknown roles
 *     fail loud;
 *   - `tools/pre-execute`: allow/deny/ask guard mirroring contracts policy
 *     (skill whitelist, delegation whitelist, undeclared tools, approval
 *     categories); undecidable/malformed input fails closed;
 *   - `tools/post-execute` and `agent/turn-stopping` (serial, no next): record
 *     evidence only, never rewrite results or block turn shutdown.
 *
 * Role resolution: per-role v1 processes set `agent-preset-registry.default`
 * to `ast-<role>`; at `agent/created` we read the bound preset through
 * `agentPresets.composedPreset(agent.ctx)` (fallback `presetForSession`), strip
 * the `ast-` prefix, and register prompt contributions on `agent.ctx` so each
 * agent scope only sees its own role. `config.role` and `AST_ROLE` remain
 * explicit overrides for per-role plugin rows / launchers.
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPolicyEvaluator } from './hooks/guard.mjs'
import { createEvidenceCollector } from './hooks/evidence.mjs'

export const name = 'ast-host'
export const inject = ['systemPrompt']

const PACKAGE_SRC_DIR = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_MANIFEST_PATH = resolve(
  PACKAGE_SRC_DIR,
  '..',
  '..',
  'contracts',
  'generated',
  'runtime-manifest.json',
)

export const ROLE_SECTION_NAME = 'ast:role-boundary'
export const ROLE_CONTEXT_NAME = 'ast:role-context'
/** Stable identity/boundary block: before first-party tool guidance (order 600-800 window). */
export const ROLE_SECTION_ORDER = 650
/** Dynamic scope facts live in runtime context, after all system sections. */
export const ROLE_CONTEXT_ORDER = 700

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function manifestError(message, cause) {
  const error = new Error(`AST_MANIFEST_INVALID: ${message}`)
  error.code = 'AST_MANIFEST_INVALID'
  if (cause !== undefined) error.cause = cause
  return error
}

function astError(code, message) {
  const error = new Error(`${code}: ${message}`)
  error.code = code
  return error
}

function getService(target, serviceName) {
  if (target === undefined || target === null) return undefined
  // Prefer ctx.get(): Cordis checks inject on property access, but get() is the
  // unchecked lookup used for optional services on host and agent scopes.
  if (typeof target.get === 'function') {
    try {
      const value = target.get(serviceName)
      if (value !== undefined) return value
    } catch {
      // Fall back to direct property (plain test doubles / scoped fallbacks).
    }
  }
  try {
    return target[serviceName]
  } catch {
    return undefined
  }
}

/**
 * Read-only manifest loader. Missing/corrupt files fail loud with
 * `AST_MANIFEST_INVALID`; no default or silent fallback.
 */
export function loadManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  let text
  try {
    text = readFileSync(manifestPath, 'utf8')
  } catch (error) {
    throw manifestError(`cannot read runtime manifest at ${manifestPath}`, error)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw manifestError(`runtime manifest at ${manifestPath} is not valid JSON`, error)
  }
  if (!isRecord(parsed)) throw manifestError(`runtime manifest at ${manifestPath} must be a JSON object`)
  return parsed
}

function manifestRolesById(manifest) {
  const map = new Map()
  if (Array.isArray(manifest?.roles)) {
    for (const role of manifest.roles) {
      if (isRecord(role) && typeof role.id === 'string') map.set(role.id, role)
    }
  }
  return map
}

/** Map an `ast-<role>` preset id (or bare role id) to a canonical manifest role. */
export function roleIdFromPreset(presetId, manifest) {
  if (typeof presetId !== 'string') return null
  const trimmed = presetId.trim()
  if (trimmed.length === 0) return null
  const bare = trimmed.startsWith('ast-') ? trimmed.slice(4) : trimmed
  return manifestRolesById(manifest).has(bare) ? bare : null
}

/**
 * Resolve the canonical role for an agent. Pure enough to unit test; `ctx`
 * is only used to read the optional host `agentPresets` service.
 */
export function resolveRole({ agent, ctx, config = {}, manifest, env = process.env }) {
  if (typeof config.role === 'string' && config.role.trim().length > 0) {
    const configured = roleIdFromPreset(config.role, manifest)
    if (configured !== null) return configured
  }
  if (!isRecord(agent)) return null
  const presets = getService(ctx, 'agentPresets')
  const presetCandidates = []
  if (presets !== undefined) {
    if (typeof presets.composedPreset === 'function') {
      try {
        presetCandidates.push(presets.composedPreset(agent.ctx))
      } catch {
        // Fall through to recorded-session lookup.
      }
    }
    if (typeof presets.presetForSession === 'function' && agent.session !== undefined) {
      try {
        presetCandidates.push(presets.presetForSession(agent.session))
      } catch {
        // Fall through to agent fields.
      }
    }
  }
  presetCandidates.push(agent.preset, agent.presetId, agent.options?.preset)
  for (const candidate of presetCandidates) {
    const role = roleIdFromPreset(candidate, manifest)
    if (role !== null) return role
  }
  const envRole = typeof env?.AST_ROLE === 'string' ? env.AST_ROLE.trim() : ''
  if (envRole.length > 0) {
    const role = roleIdFromPreset(envRole, manifest)
    if (role !== null) return role
  }
  if (typeof config.defaultRole === 'string' && config.defaultRole.trim().length > 0) {
    return roleIdFromPreset(config.defaultRole, manifest)
  }
  return null
}

/**
 * Build the stable section (cached system prompt) and dynamic context (runtime
 * user snapshot) text for one role.
 */
export function buildRolePrompt(manifest, roleId, evaluator) {
  const roles = manifestRolesById(manifest)
  const role = roles.get(roleId)
  if (role === undefined) {
    throw astError('AST_UNKNOWN_ROLE', `Unknown role: ${roleId}`)
  }
  const skillSets = isRecord(role.skills) ? role.skills : {}
  const allowedSkills = [
    ...new Set(
      [
        ...(Array.isArray(skillSets.required) ? skillSets.required : []),
        ...(Array.isArray(skillSets.optional) ? skillSets.optional : []),
        ...(Array.isArray(skillSets.harness_specific) ? skillSets.harness_specific : []),
        ...(Array.isArray(skillSets.recommended_external) ? skillSets.recommended_external : []),
      ].filter((value) => typeof value === 'string' && value.length > 0),
    ),
  ]
  const memoryFile = Array.isArray(role.source_files)
    ? role.source_files.find((file) => isRecord(file) && typeof file.path === 'string' && file.path.endsWith('/MEMORY.md'))
    : undefined
  const memoryRef =
    memoryFile === undefined
      ? `agents/${role.id}/MEMORY.md`
      : `${memoryFile.path} (sha256=${memoryFile.sha256})`

  const summary = evaluator?.policySummary ?? {
    humanApprovalRequired: [],
    maxDepth: null,
    maxConcurrentChildren: null,
    declaredTools: [],
  }
  const manager = manifest.hierarchy?.managers?.[roleId]
  const delegationTargets =
    roleId === manifest.hierarchy?.coordinator
      ? (manifest.roster?.ids ?? []).filter((id) => id !== roleId)
      : [
          ...(Array.isArray(manager?.subagents) ? manager.subagents : []),
          ...(Array.isArray(manager?.role_refs) ? manager.role_refs : []),
        ]
  const declaredTools = evaluator?.declaredToolsFor?.(roleId) ?? summary.declaredTools

  const stable = [
    `# AST 角色边界（${role.id}）`,
    `身份: ${role.name}（role: ${role.id}）`,
    `focus: ${role.focus}`,
    `boundary: ${role.boundary}`,
    `do_not_use_when: ${role.do_not_use_when}`,
    `允许 skill 目录（仅这些可加载）: ${allowedSkills.join(', ') || '(无)'}`,
    `记忆引用（只读）: ${memoryRef}；运行时不得修改 AGI canonical MEMORY.md 或 vault 全局知识库，候选记忆只写入项目 .ast/。`,
    '执行约束: 只使用本角色 scope 白名单内的 skill/工具/子代理；未声明项一律拒绝；不可逆动作必须等待人类批准。',
  ].join('\n')

  const dynamic = [
    `AST scope: role=${role.id}`,
    `需人工批准的动作类别: ${summary.humanApprovalRequired.join(', ') || '(无)'}`,
    `委派白名单: ${delegationTargets.join(', ') || '(禁止再委派)'}`,
    `已声明工具: ${declaredTools.join(', ') || '(无)'}`,
    `委派深度上限: ${String(summary.maxDepth)}`,
  ].join('\n')

  return {
    role,
    allowedSkills,
    stable,
    dynamic,
    sectionName: ROLE_SECTION_NAME,
    sectionOrder: ROLE_SECTION_ORDER,
    contextName: ROLE_CONTEXT_NAME,
    contextOrder: ROLE_CONTEXT_ORDER,
  }
}

function auditTarget(toolName, args, evaluator) {
  const summary = evaluator.policySummary
  if (summary.skillTools.includes(toolName) && isRecord(args)) {
    return typeof args.name === 'string' ? args.name : typeof args.skill === 'string' ? args.skill : undefined
  }
  if (summary.subagentTools.includes(toolName) && isRecord(args)) {
    const raw =
      typeof args.agent_preset === 'string'
        ? args.agent_preset
        : typeof args.agentPreset === 'string'
          ? args.agentPreset
          : typeof args.target === 'string'
            ? args.target
            : undefined
    return raw === undefined ? undefined : raw.startsWith('ast-') ? raw.slice(4) : raw
  }
  return undefined
}

function denyResult(code, message) {
  const reason = `${code}: ${message}`
  return { kind: 'deny', reason, info: { name: 'AstPolicyGuard', code } }
}

/**
 * Build testable hook handlers without touching a real Cordis context.
 */
export function createAstHooks({ manifest, config = {}, ctx, env = process.env, collector, clock } = {}) {
  if (!isRecord(manifest)) throw manifestError('createAstHooks requires a manifest object')
  const evaluator = createPolicyEvaluator(manifest, {
    ...(config.declaredTools !== undefined ? { declaredTools: config.declaredTools } : {}),
    ...(config.skillTools !== undefined ? { skillTools: config.skillTools } : {}),
    ...(config.subagentTools !== undefined ? { subagentTools: config.subagentTools } : {}),
    ...(config.policyPreset !== undefined ? { policyPreset: config.policyPreset } : {}),
    ...(config.extraApprovalRequired !== undefined ? { extraApprovalRequired: config.extraApprovalRequired } : {}),
  })
  const evidence =
    collector ??
    createEvidenceCollector({
      ...(config.evidenceFile !== undefined ? { file: config.evidenceFile } : {}),
      ...(config.onAudit !== undefined ? { onEvent: config.onAudit } : {}),
      ...(clock !== undefined ? { now: clock } : {}),
    })
  const roleByAgentId = new Map()

  function rememberRole(agent, role) {
    if (isRecord(agent) && typeof agent.id === 'string' && role !== null) {
      roleByAgentId.set(agent.id, role)
    }
  }

  function roleFor(agent) {
    if (!isRecord(agent)) return null
    const cached = typeof agent.id === 'string' ? roleByAgentId.get(agent.id) : undefined
    if (cached !== undefined) return cached
    const resolved = resolveRole({ agent, ctx, config, manifest, env })
    rememberRole(agent, resolved)
    return resolved
  }

  function registerAgentPrompt(agent, role) {
    const promptCtx = agent?.ctx ?? ctx
    const systemPrompt = getService(promptCtx, 'systemPrompt') ?? getService(ctx, 'systemPrompt')
    if (systemPrompt === undefined || typeof systemPrompt.section !== 'function') {
      evidence.recordHookError({
        hook: 'agent/created',
        agentId: agent?.id,
        role,
        code: 'AST_PROMPT_UNAVAILABLE',
        message: 'systemPrompt service is unavailable',
      })
      return
    }
    const prompt = buildRolePrompt(manifest, role, evaluator)
    systemPrompt.section({
      name: prompt.sectionName,
      order: prompt.sectionOrder,
      text: prompt.stable,
      interpolate: false,
    })
    if (typeof systemPrompt.context === 'function') {
      systemPrompt.context({
        name: prompt.contextName,
        order: prompt.contextOrder,
        text: prompt.dynamic,
        interpolate: false,
      })
    }
    evidence.recordPromptRegistered({
      agentId: agent?.id,
      role,
      sectionName: prompt.sectionName,
      contextName: prompt.contextName,
      skillCount: prompt.allowedSkills.length,
    })
  }

  function onAgentCreated(payload) {
    const agent = payload?.agent
    if (!isRecord(agent)) return
    const role = roleFor(agent)
    if (role === null) {
      evidence.recordHookError({
        hook: 'agent/created',
        agentId: agent.id,
        code: 'AST_UNKNOWN_ROLE',
        message: 'agent preset does not map to a canonical AST role',
      })
      return
    }
    registerAgentPrompt(agent, role)
  }

  async function onPreStep(payload, next) {
    if (!isRecord(payload) || !isRecord(payload.agent)) {
      evidence.recordHookError({
        hook: 'agent/pre-step',
        code: 'AST_POLICY_DENIED',
        message: 'malformed pre-step payload',
      })
      throw astError('AST_POLICY_DENIED', 'malformed agent/pre-step payload')
    }
    const role = roleFor(payload.agent)
    if (role === null) {
      evidence.recordHookError({
        hook: 'agent/pre-step',
        agentId: payload.agent.id,
        code: 'AST_UNKNOWN_ROLE',
        message: 'cannot resolve canonical AST role for agent',
      })
      throw astError('AST_UNKNOWN_ROLE', `cannot resolve canonical AST role for agent ${String(payload.agent.id)}`)
    }
    if (!Array.isArray(payload.messages)) {
      evidence.recordHookError({
        hook: 'agent/pre-step',
        agentId: payload.agent.id,
        role,
        code: 'AST_POLICY_DENIED',
        message: 'pre-step messages must be an array',
      })
      throw astError('AST_POLICY_DENIED', 'agent/pre-step payload.messages must be an array')
    }
    return next()
  }

  async function onPreExecute(exec, next) {
    const agent = exec?.agent
    const role = roleFor(agent)
    const toolName = isRecord(exec) ? exec.name : undefined
    const callId = isRecord(exec) ? exec.callId : undefined
    const args = isRecord(exec) ? (exec.arguments === undefined ? {} : exec.arguments) : {}

    if (role === null) {
      const message = `cannot resolve canonical AST role for agent ${String(agent?.id ?? '(none)')}`
      evidence.recordToolDecision({
        agentId: agent?.id,
        role: null,
        toolName,
        callId,
        decision: 'deny',
        code: 'AST_UNKNOWN_ROLE',
        reason: `AST_UNKNOWN_ROLE: ${message}`,
      })
      return denyResult('AST_UNKNOWN_ROLE', message)
    }

    let decision
    try {
      decision = evaluator.evaluateToolCall({
        role,
        toolName,
        args,
        ...(exec?.depth !== undefined ? { depth: exec.depth } : {}),
      })
    } catch (error) {
      const message = `policy evaluation failed: ${error instanceof Error ? error.message : String(error)}`
      evidence.recordToolDecision({
        agentId: agent?.id,
        role,
        toolName,
        callId,
        decision: 'deny',
        code: 'AST_POLICY_DENIED',
        reason: `AST_POLICY_DENIED: ${message}`,
      })
      evidence.recordHookError({
        hook: 'tools/pre-execute',
        agentId: agent?.id,
        role,
        code: 'AST_POLICY_DENIED',
        message,
      })
      return denyResult('AST_POLICY_DENIED', message)
    }

    const target = auditTarget(toolName, args, evaluator)
    evidence.recordToolDecision({
      agentId: agent?.id,
      role,
      toolName,
      callId,
      decision: decision.decision,
      ...(decision.code === undefined ? {} : { code: decision.code }),
      ...(decision.reason === undefined ? {} : { reason: decision.reason }),
      ...(target === undefined ? {} : { target }),
    })

    if (decision.decision === 'deny') {
      return {
        kind: 'deny',
        reason: decision.reason,
        info: decision.info ?? { name: 'AstPolicyGuard', code: decision.code ?? 'AST_POLICY_DENIED' },
      }
    }
    if (decision.decision === 'ask') {
      // dsh executes `ask` only through its approval channel; without one it
      // fails closed as APPROVAL_UNAVAILABLE / APPROVAL_REJECTED (ADR 0001 Q3).
      return {
        kind: 'ask',
        reason: decision.reason,
        displayReason: decision.displayReason ?? decision.reason,
      }
    }
    return next()
  }

  async function onPostExecute(exec, result, next) {
    try {
      const agent = exec?.agent
      const role = roleFor(agent)
      evidence.recordToolResult({
        agentId: agent?.id,
        role,
        toolName: exec?.name,
        callId: exec?.callId,
        result,
      })
    } catch (error) {
      // Evidence is observational: never rewrite or fail the tool result.
      try {
        getService(ctx, 'logger')?.warn?.(`ast-host: post-execute evidence failed: ${String(error)}`)
      } catch {
        // Logger failures are ignored too.
      }
    }
    return next()
  }

  async function onTurnStopping(payload) {
    try {
      const agent = payload?.agent
      const role = roleFor(agent)
      evidence.recordTurnStopping({
        agentId: agent?.id,
        role,
        turn: payload?.turn,
      })
    } catch (error) {
      try {
        getService(ctx, 'logger')?.warn?.(`ast-host: turn-stopping evidence failed: ${String(error)}`)
      } catch {
        // Turn stopping is serial with no next(): never block shutdown.
      }
    }
  }

  return {
    evaluator,
    evidence,
    onAgentCreated,
    onPreStep,
    onPreExecute,
    onPostExecute,
    onTurnStopping,
    roleFor,
  }
}

/** Bind hook handlers to a Cordis context (or a fake with the same shape). */
export function registerAstHooks(ctx, hooks) {
  if (typeof ctx?.on !== 'function') throw astError('AST_POLICY_DENIED', 'host context does not expose ctx.on()')
  ctx.on('agent/created', (payload) => hooks.onAgentCreated(payload))
  ctx.on('agent/pre-step', (payload, next) => hooks.onPreStep(payload, next))
  ctx.on('tools/pre-execute', (exec, next) => hooks.onPreExecute(exec, next))
  ctx.on('tools/post-execute', (exec, result, next) => hooks.onPostExecute(exec, result, next))
  ctx.on('agent/turn-stopping', (payload) => hooks.onTurnStopping(payload))
  return hooks
}

/**
 * Cordis plugin entrypoint.
 */
export function apply(ctx, config = {}) {
  const env = config.env ?? process.env
  const configuredPath = typeof config.manifestPath === 'string' && config.manifestPath.trim().length > 0
    ? config.manifestPath.trim()
    : undefined
  const envPath = typeof env.AST_MANIFEST_PATH === 'string' && env.AST_MANIFEST_PATH.trim().length > 0
    ? env.AST_MANIFEST_PATH.trim()
    : undefined
  const manifestPath = resolve(configuredPath ?? envPath ?? DEFAULT_MANIFEST_PATH)
  const manifest = loadManifest(manifestPath)
  const hooks = createAstHooks({ manifest, config, ctx, env })
  return registerAstHooks(ctx, hooks)
}
