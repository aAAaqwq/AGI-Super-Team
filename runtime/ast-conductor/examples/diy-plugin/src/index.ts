import {
  AST_ERROR_CODES,
  AstError,
  validateDiyPlugin,
  type DiyPlugin,
} from '@ast/contracts'

/**
 * DIY plugin template for AST Conductor.
 *
 * Contract notes:
 * - Every plugin id is namespaced (`project:<name>` or `local:<name>`); canonical
 *   ids (for example `ceo` or `copy-editing`) are never allowed.
 * - The manifest declares `kind`, `entry`, `capabilities` and `permissions` so
 *   `ast doctor` / receipt `extension_manifest` can audit what an extension does.
 * - A policy hook can only tighten: it may return `deny` or `ask`, never `allow`
 *   in place of canonical policy, and it can never remove human-approval floors.
 * - Skill providers must return namespaced ids with non-empty metadata/body; the
 *   registry still applies manifest allowlists and hash checks.
 * - Executors copied from this template must implement `ExecutorAdapter`
 *   (packages/executors/src/adapter.ts) and fail loud for unsupported capabilities.
 *
 * This template is not auto-loaded by the core runtime. Copy it into a workspace
 * package, declare the manifest, validate it with `validateDiyPlugin`, and wire
 * it explicitly in your extension loader (see README.md).
 */

const NAMESPACED_ID_RE = /^(?:project|local):[a-z0-9]+(?:[-_][a-z0-9]+)*$/

const POLICY_ACTIONS = ['tool', 'skill', 'subagent', 'model', 'file'] as const
export type DiyPolicyAction = (typeof POLICY_ACTIONS)[number]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireNonEmptyString(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `${label}.${key} must be a non-empty string`, { field: key })
  }
  return value
}

// ---------------------------------------------------------------------------
// Plugin manifest (policy hook example)
// ---------------------------------------------------------------------------

export const DIY_PLUGIN_ID = 'project:diy-policy-example' as const

export const DIY_PLUGIN_MANIFEST: DiyPlugin = {
  schemaVersion: 1,
  id: DIY_PLUGIN_ID,
  kind: 'policy',
  name: 'DIY Policy Hook Example',
  version: '0.1.0',
  description: 'Template namespaced policy hook that can only tighten tool/skill decisions.',
  entry: 'src/index.ts',
  capabilities: {
    streaming: false,
    cancel: false,
    resume: false,
    approval: true,
  },
  permissions: {
    tools: { allow: [], deny: [] },
    network: false,
    filesystem: 'none',
  },
}

// ---------------------------------------------------------------------------
// Policy hook skeleton (monotonic tightening only)
// ---------------------------------------------------------------------------

export interface DiyPolicyRule {
  readonly id: string
  readonly action: DiyPolicyAction
  readonly target: string
  readonly decision: 'deny' | 'ask'
  readonly reason: string
}

export interface DiyPolicyRequest {
  readonly role: string
  readonly action: DiyPolicyAction
  readonly target?: string | undefined
}

export interface DiyPolicyDecision {
  readonly decision: 'allow' | 'deny' | 'ask'
  readonly ruleId: string | null
  readonly reason: string
}

export interface DiyPolicyHookConfig {
  readonly rules?: readonly DiyPolicyRule[] | undefined
}

export interface DiyPolicyHook {
  readonly manifest: DiyPlugin
  listRules(): readonly DiyPolicyRule[]
  evaluate(request: DiyPolicyRequest): DiyPolicyDecision
}

/** Validate namespaced rules; `allow` is rejected because DIY policy may only tighten. */
export function validateDiyPolicyRules(input: unknown): readonly DiyPolicyRule[] {
  if (!Array.isArray(input)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'DIY policy rules must be an array')
  }
  const seen = new Set<string>()
  const rules: DiyPolicyRule[] = []
  for (const [index, raw] of input.entries()) {
    if (!isRecord(raw)) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `DIY policy rule[${index}] must be an object`)
    }
    const id = requireNonEmptyString(raw, 'id', `rules[${index}]`)
    if (!NAMESPACED_ID_RE.test(id)) {
      throw new AstError(
        AST_ERROR_CODES.AST_NAMESPACE_REQUIRED,
        `DIY policy rule id must be namespaced as project:<name> or local:<name>: ${id}`,
        { id },
      )
    }
    if (seen.has(id)) {
      throw new AstError(AST_ERROR_CODES.AST_DUPLICATE_ID, `Duplicate DIY policy rule id: ${id}`, { id })
    }
    seen.add(id)
    const action = requireNonEmptyString(raw, 'action', `rules[${index}]`)
    if (!(POLICY_ACTIONS as readonly string[]).includes(action)) {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Unknown DIY policy action: ${action}`, { action })
    }
    const target = requireNonEmptyString(raw, 'target', `rules[${index}]`)
    const decision = requireNonEmptyString(raw, 'decision', `rules[${index}]`)
    if (decision === 'allow') {
      throw new AstError(AST_ERROR_CODES.AST_POLICY_DENIED, 'DIY policy rules cannot allow; only deny or ask', {
        rule: id,
      })
    }
    if (decision !== 'deny' && decision !== 'ask') {
      throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `DIY policy decision must be deny or ask: ${decision}`, {
        rule: id,
      })
    }
    const reason = requireNonEmptyString(raw, 'reason', `rules[${index}]`)
    rules.push({
      id,
      action: action as DiyPolicyAction,
      target,
      decision,
      reason,
    })
  }
  return rules
}

export function createDiyPolicyHook(config: DiyPolicyHookConfig = {}): DiyPolicyHook {
  validateDiyPlugin(DIY_PLUGIN_MANIFEST)
  const rawConfig: unknown = config
  if (!isRecord(rawConfig)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'DIY policy hook config must be an object')
  }
  const rules = validateDiyPolicyRules(rawConfig.rules ?? [])
  const frozenRules = rules.map((rule) => Object.freeze({ ...rule }))
  return {
    manifest: DIY_PLUGIN_MANIFEST,
    listRules: () => frozenRules,
    evaluate(request: DiyPolicyRequest): DiyPolicyDecision {
      if (!isRecord(request) || typeof request.role !== 'string' || request.role.trim().length === 0) {
        throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'DIY policy request requires a role')
      }
      if (!(POLICY_ACTIONS as readonly string[]).includes(request.action)) {
        throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `Unknown DIY policy action: ${String(request.action)}`)
      }
      let askRule: DiyPolicyRule | null = null
      for (const rule of frozenRules) {
        if (rule.action !== request.action) continue
        if (rule.target !== '*' && rule.target !== request.target) continue
        if (rule.decision === 'deny') {
          return { decision: 'deny', ruleId: rule.id, reason: rule.reason }
        }
        if (askRule === null) askRule = rule
      }
      if (askRule !== null) {
        return { decision: 'ask', ruleId: askRule.id, reason: askRule.reason }
      }
      return {
        decision: 'allow',
        ruleId: null,
        reason: 'No DIY tightening rule matched; canonical policy still applies.',
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Skill provider skeleton (namespaced candidates + explicit load)
// ---------------------------------------------------------------------------

export const DIY_SKILL_PROVIDER_MANIFEST: DiyPlugin = {
  schemaVersion: 1,
  id: 'project:diy-static-skills',
  kind: 'skill_provider',
  name: 'DIY Static Skill Provider Example',
  version: '0.1.0',
  description: 'Template namespaced skill provider that serves static project-local skills.',
  entry: 'src/index.ts',
  capabilities: {
    streaming: false,
    cancel: false,
    resume: false,
    approval: false,
  },
  permissions: {
    tools: { allow: [], deny: [] },
    network: false,
    filesystem: 'none',
  },
}

export interface DiySkillCandidate {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly content: string
}

export interface DiySkillProvider {
  readonly manifest: DiyPlugin
  list(): Promise<readonly DiySkillCandidate[]>
  load(id: string): Promise<DiySkillCandidate>
}

function validateDiySkillCandidate(raw: unknown, index: number): DiySkillCandidate {
  if (!isRecord(raw)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `DIY skill[${index}] must be an object`)
  }
  const id = requireNonEmptyString(raw, 'id', `skills[${index}]`)
  if (!NAMESPACED_ID_RE.test(id)) {
    throw new AstError(
      AST_ERROR_CODES.AST_NAMESPACE_REQUIRED,
      `DIY skill id must be namespaced as project:<name> or local:<name>: ${id}`,
      { id },
    )
  }
  const name = requireNonEmptyString(raw, 'name', `skills[${index}]`)
  const description = requireNonEmptyString(raw, 'description', `skills[${index}]`)
  const content = requireNonEmptyString(raw, 'content', `skills[${index}]`)
  if (description.length > 180) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `DIY skill description must be <= 180 chars: ${id}`, { id })
  }
  return { id, name, description, content }
}

export function createDiySkillProvider(skills: readonly DiySkillCandidate[]): DiySkillProvider {
  validateDiyPlugin(DIY_SKILL_PROVIDER_MANIFEST)
  if (!Array.isArray(skills)) {
    throw new AstError(AST_ERROR_CODES.AST_SCHEMA_INVALID, 'DIY skill provider requires an array of candidates')
  }
  const validated = skills.map((skill, index) => validateDiySkillCandidate(skill, index))
  const seen = new Set<string>()
  for (const skill of validated) {
    if (seen.has(skill.id)) {
      throw new AstError(AST_ERROR_CODES.AST_DUPLICATE_ID, `Duplicate DIY skill id: ${skill.id}`, { skill: skill.id })
    }
    seen.add(skill.id)
  }
  const catalog = validated.map((skill) => Object.freeze({ ...skill }))
  return {
    manifest: DIY_SKILL_PROVIDER_MANIFEST,
    list: async () => catalog,
    load: async (id: string) => {
      const found = catalog.find((skill) => skill.id === id)
      if (found === undefined) {
        throw new AstError(AST_ERROR_CODES.AST_SKILL_MISSING, `DIY skill not found: ${id}`, { skill: id })
      }
      return { ...found }
    },
  }
}
