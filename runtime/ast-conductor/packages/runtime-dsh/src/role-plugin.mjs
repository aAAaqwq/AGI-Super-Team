/**
 * AST role Cordis plugin for @ast/runtime-dsh.
 *
 * Mounted as a plugin row inside every generated `ast-<role>` preset, so its
 * `ctx` belongs to that preset's standing scope. It registers a role-filtered
 * skill provider into that scope layer only — `ctx.skills.registerProvider`
 * receives no agent/role at lookup time (ADR 0001 Q4), so scope registration is
 * what keeps role A from ever seeing role B's catalog.
 *
 * Plain ESM with Node-builtin imports only: dsh loads this file directly from
 * the package export without a TypeScript build step. The shared zero-dep core
 * lives in ./skill-provider.mjs (typed re-export: ./skill-provider.ts).
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  SKILL_PROVIDER_ISOLATION,
  SkillProviderError,
  SKILL_ERROR_CODES,
  createRoleSkillProvider,
} from './skill-provider.mjs'

export const name = 'ast-role-plugin'

export const inject = ['skills']

/** Declarative isolation fact for diagnostics/tests; host roots are never read. */
export const skillProviderIsolation = SKILL_PROVIDER_ISOLATION

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  const error = new Error('Skill lookup aborted')
  error.name = 'AbortError'
  return error
}

function assertLive(...signals) {
  for (const signal of signals) {
    if (signal?.aborted) throw abortError(signal)
  }
}

function writeAuditLog(auditLog, event) {
  if (typeof auditLog !== 'string' || auditLog.length === 0) return
  try {
    mkdirSync(dirname(auditLog), { recursive: true })
    appendFileSync(auditLog, `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`, 'utf8')
  } catch (error) {
    // Audit log failures must not hide the skill load, but must stay visible.
    console.error(`[ast-role-plugin] failed to write audit log ${auditLog}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function logLoad(ctx, event) {
  try {
    if (typeof ctx?.logger?.info === 'function') {
      ctx.logger.info(`[ast-role-plugin] skill loaded: ${event.skill_id} (${event.sha256})`)
    }
  } catch {
    // Logging is best-effort; loading already succeeded and was audited above.
  }
}

/**
 * Register this role's skill provider on the current (preset-scoped) context.
 *
 * Config fields (from generated presets):
 *   role, preset, skills.{required,optional,harnessSpecific,recommendedExternal}
 * Optional test/tooling hooks: manifest, manifestPath, agiRoot, projectRoot,
 *   layer, providerName, auditLog, onLoad.
 *
 * @param {Record<string, any>} ctx Cordis context (current preset scope).
 * @param {Record<string, any>} [config] Role scope config from the preset row.
 */
export function apply(ctx, config = {}) {
  if (ctx === null || typeof ctx !== 'object' || ctx.skills === undefined || typeof ctx.skills.registerProvider !== 'function') {
    throw new SkillProviderError(
      SKILL_ERROR_CODES.SCHEMA_INVALID,
      'ast-role-plugin requires a Cordis context exposing ctx.skills.registerProvider',
    )
  }
  if (typeof config.role !== 'string' || config.role.length === 0) {
    throw new SkillProviderError(SKILL_ERROR_CODES.SCHEMA_INVALID, 'ast-role-plugin config.role is required')
  }

  const auditLog = typeof config.auditLog === 'string' ? config.auditLog : undefined
  const userOnLoad = typeof config.onLoad === 'function' ? config.onLoad : undefined
  const provider = createRoleSkillProvider({
    ...(config.manifest !== undefined ? { manifest: config.manifest } : {}),
    ...(config.manifestPath !== undefined ? { manifestPath: config.manifestPath } : {}),
    ...(config.agiRoot !== undefined ? { agiRoot: config.agiRoot } : {}),
    ...(config.projectRoot !== undefined ? { projectRoot: config.projectRoot } : {}),
    ...(config.skills !== undefined ? { skills: config.skills } : {}),
    ...(config.layer !== undefined ? { layer: config.layer } : {}),
    ...(config.providerName !== undefined ? { providerName: config.providerName } : {}),
    ...(config.events !== undefined ? { events: config.events } : {}),
    role: config.role,
    ...(config.preset !== undefined ? { preset: config.preset } : {}),
    onLoad: async (event) => {
      writeAuditLog(auditLog, event)
      logLoad(ctx, event)
      if (userOnLoad !== undefined) await userOnLoad(event)
    },
  })

  // Registration happens synchronously during apply(), on this plugin context's
  // scope layer. dsh disposes it automatically with the preset standing scope.
  ctx.skills.registerProvider((control) => ({
    name: provider.name,
    async list(options = {}) {
      assertLive(options?.signal, control?.signal)
      return provider.list(options)
    },
    async get(candidate, options = {}) {
      assertLive(options?.signal, control?.signal)
      return provider.get(candidate, options)
    },
  }))

  return provider
}
