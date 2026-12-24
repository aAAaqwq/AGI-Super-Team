import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  AST_ERROR_CODES,
  parseRuntimeManifest,
  type PolicyConfig,
  type RuntimeManifest,
} from '@ast/contracts'
import {
  PolicyGuard,
  type PolicyDecision,
  type PolicyGuardContext,
  type PolicyRequest,
} from '../packages/conductor/src/policy/guard.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifestPath = resolve(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json')
const manifest: RuntimeManifest = parseRuntimeManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))

const DECLARED_TOOLS = {
  cto: ['read-file', 'write-artifact', 'publish', 'deploy', 'payment', 'live-trade', 'delete', 'credential-access', 'legal-commitment'],
}

function makePolicy(patch: {
  preset?: PolicyConfig['preset']
  humanApprovalRequired?: string[]
  maxDepth?: number
  maxConcurrentChildren?: number
  allowUndeclaredTools?: boolean
  presets?: PolicyConfig['presets']
  absoluteFloor?: PolicyConfig['absoluteFloor']
}): PolicyConfig {
  const base = manifest.policy
  return {
    schemaVersion: 1,
    preset: patch.preset ?? base.preset,
    humanApprovalRequired: [...(patch.humanApprovalRequired ?? base.humanApprovalRequired)],
    maxDepth: patch.maxDepth ?? base.maxDepth,
    maxConcurrentChildren: patch.maxConcurrentChildren ?? base.maxConcurrentChildren,
    allowUndeclaredTools: patch.allowUndeclaredTools ?? base.allowUndeclaredTools,
    presets: patch.presets ?? base.presets,
    absoluteFloor: patch.absoluteFloor ?? base.absoluteFloor,
  }
}

function guardFromPolicy(policy: PolicyConfig, context: Partial<PolicyGuardContext> = {}): PolicyGuard {
  return new PolicyGuard(policy, {
    roles: manifest.roles,
    hierarchy: manifest.hierarchy,
    roster: manifest.roster.ids,
    skills: manifest.skills,
    ...context,
  })
}

function expectCode(decision: PolicyDecision, code: string): void {
  expect(decision.decision).toBe('deny')
  expect(decision.code).toBe(code)
  expect(decision.reason.length).toBeGreaterThan(0)
}

describe('PolicyGuard construction', () => {
  it('constructs from a RuntimeManifest and from manifest.policy + context', () => {
    const fromManifest = new PolicyGuard(manifest, { declaredTools: DECLARED_TOOLS })
    const fromPolicy = guardFromPolicy(manifest.policy, { declaredTools: DECLARED_TOOLS })

    for (const guard of [fromManifest, fromPolicy]) {
      const allow = guard.evaluate({ role: 'cto', action: 'skill', skillId: 'architecture-decision' })
      expect(allow.decision).toBe('allow')
      expect(allow.code).toBeUndefined()
      expect(allow.reason.length).toBeGreaterThan(0)
    }
  })

  it('constructs from manifest.policy with minimal roster context and fails closed on skills', () => {
    const minimal = new PolicyGuard(manifest.policy, {
      roster: manifest.roster.ids,
      declaredTools: { cto: ['publish'] },
    })
    const ask = minimal.evaluate({ role: 'cto', action: 'tool', toolName: 'publish' })
    expect(ask.decision).toBe('ask')
    expect(ask.code).toBe(AST_ERROR_CODES.AST_APPROVAL_REQUIRED)

    // Without role skill declarations, skill requests fail closed instead of allowing.
    const skill = minimal.evaluate({ role: 'cto', action: 'skill', skillId: 'architecture-decision' })
    expectCode(skill, AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED)
  })

  it('rejects a malformed policy configuration at construction', () => {
    expect(() => new PolicyGuard({ schemaVersion: 1 } as unknown as PolicyConfig)).toThrow()
  })

  it('exposes no override/relax API and ignores later policy mutation', () => {
    const mutablePolicy = makePolicy({})
    const guard = guardFromPolicy(mutablePolicy, { declaredTools: DECLARED_TOOLS })
    const runtimeGuard = guard as unknown as Record<string, unknown>
    expect(runtimeGuard['override']).toBeUndefined()
    expect(runtimeGuard['allow']).toBeUndefined()
    expect(runtimeGuard['relax']).toBeUndefined()

    // Policy was copied at construction; adding an approval category afterwards must not affect this guard.
    mutablePolicy.humanApprovalRequired.push('read-file')
    const decision = guard.evaluate({ role: 'cto', action: 'tool', toolName: 'read-file' })
    expect(decision.decision).toBe('allow')
  })
})

describe('PolicyGuard allow / deny', () => {
  const guard = new PolicyGuard(manifest, { declaredTools: DECLARED_TOOLS })

  it('allows skills on the role whitelist and denies skills from other roles', () => {
    expect(guard.evaluate({ role: 'cto', action: 'skill', skillId: 'architecture-decision' }).decision).toBe('allow')
    expect(guard.evaluate({ role: 'cco', action: 'skill', skillId: 'copy-editing' }).decision).toBe('allow')

    const crossRole = guard.evaluate({ role: 'cto', action: 'skill', skillId: 'copy-editing' })
    expectCode(crossRole, AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED)

    const unknownSkill = guard.evaluate({ role: 'cco', action: 'skill', skillId: 'not-a-real-skill' })
    expectCode(unknownSkill, AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED)
  })

  it('denies a role-allowlisted skill that is missing from the manifest skill index', () => {
    // ceo.recommended_external includes planning-with-files, which is not installed in the skill index.
    const missing = guard.evaluate({ role: 'ceo', action: 'skill', skillId: 'planning-with-files' })
    expectCode(missing, AST_ERROR_CODES.AST_SKILL_MISSING)
  })

  it('denies unknown roles', () => {
    const decision = guard.evaluate({ role: 'wizard', action: 'skill', skillId: 'architecture-decision' })
    expectCode(decision, AST_ERROR_CODES.AST_UNKNOWN_ROLE)
  })

  it('enforces subagent delegation allowlists from hierarchy', () => {
    expect(guard.evaluate({ role: 'cto', action: 'subagent', subagentId: 'ai-engineer' }).decision).toBe('allow')
    expect(guard.evaluate({ role: 'cto', action: 'subagent', subagentId: 'pe' }).decision).toBe('allow')
    expect(guard.evaluate({ role: 'ceo', action: 'subagent', subagentId: 'cto' }).decision).toBe('allow')

    const crossManager = guard.evaluate({ role: 'cto', action: 'subagent', subagentId: 'ui-designer' })
    expectCode(crossManager, AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN)

    const leaf = guard.evaluate({ role: 'pe', action: 'subagent', subagentId: 'ai-engineer' })
    expectCode(leaf, AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN)

    const governor = guard.evaluate({ role: 'governor', action: 'subagent', subagentId: 'cto' })
    expectCode(governor, AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN)

    const directLeafFromCoordinator = guard.evaluate({ role: 'ceo', action: 'subagent', subagentId: 'ai-engineer' })
    expectCode(directLeafFromCoordinator, AST_ERROR_CODES.AST_DELEGATION_FORBIDDEN)
  })

  it('rejects depth and concurrency requests beyond limits', () => {
    expect(guard.evaluate({ role: 'cto', action: 'subagent', subagentId: 'ai-engineer', depth: 2 }).decision).toBe('allow')
    const deep = guard.evaluate({ role: 'cto', action: 'subagent', subagentId: 'ai-engineer', depth: 3 })
    expectCode(deep, AST_ERROR_CODES.AST_DEPTH_EXCEEDED)

    const badDepth = guard.evaluate({ role: 'cto', action: 'subagent', subagentId: 'ai-engineer', depth: -1 })
    expectCode(badDepth, AST_ERROR_CODES.AST_POLICY_DENIED)

    expect(
      guard.evaluate({ role: 'cto', action: 'subagent', subagentId: 'ai-engineer', concurrentChildren: 2 }).decision,
    ).toBe('allow')
    const tooConcurrent = guard.evaluate({
      role: 'cto',
      action: 'subagent',
      subagentId: 'ai-engineer',
      concurrentChildren: 3,
    })
    expectCode(tooConcurrent, AST_ERROR_CODES.AST_POLICY_DENIED)

    const tighterGuard = guardFromPolicy(makePolicy({ maxConcurrentChildren: 1 }))
    const tightened = tighterGuard.evaluate({
      role: 'cto',
      action: 'subagent',
      subagentId: 'ai-engineer',
      concurrentChildren: 2,
    })
    expectCode(tightened, AST_ERROR_CODES.AST_POLICY_DENIED)
  })

  it('denies undeclared tools when allowUndeclaredTools is off, scoped per role', () => {
    const undeclared = guard.evaluate({ role: 'cto', action: 'tool', toolName: 'bash' })
    expectCode(undeclared, AST_ERROR_CODES.AST_POLICY_DENIED)

    expect(guard.evaluate({ role: 'cto', action: 'tool', toolName: 'read-file' }).decision).toBe('allow')

    const wrongRole = guard.evaluate({ role: 'cco', action: 'tool', toolName: 'read-file' })
    expectCode(wrongRole, AST_ERROR_CODES.AST_POLICY_DENIED)

    const missingToolName = guard.evaluate({ role: 'cto', action: 'tool' })
    expectCode(missingToolName, AST_ERROR_CODES.AST_POLICY_DENIED)
  })

  it('enforces policy tightening even when a config tries to allow undeclared tools', () => {
    const lax = guardFromPolicy(makePolicy({ allowUndeclaredTools: true }))
    const decision = lax.evaluate({ role: 'cto', action: 'tool', toolName: 'undeclared' })
    expectCode(decision, AST_ERROR_CODES.AST_POLICY_DENIED)
  })

  it('checks safe paths and optional model/path allowlists', () => {
    expect(guard.evaluate({ role: 'cto', action: 'file', path: 'out/design.md' }).decision).toBe('allow')
    const escaped = guard.evaluate({ role: 'cto', action: 'file', path: '../escape.txt' })
    expectCode(escaped, AST_ERROR_CODES.AST_ABSOLUTE_PATH_FORBIDDEN)

    const restricted = guardFromPolicy(makePolicy({}), {
      allowedModels: { cto: ['gpt-5'] },
      allowedPaths: { cto: ['out'] },
    })
    expect(restricted.evaluate({ role: 'cto', action: 'model', model: 'gpt-5' }).decision).toBe('allow')
    expectCode(restricted.evaluate({ role: 'cto', action: 'model', model: 'other' }), AST_ERROR_CODES.AST_POLICY_DENIED)
    expect(restricted.evaluate({ role: 'cto', action: 'file', path: 'out/design.md' }).decision).toBe('allow')
    expectCode(restricted.evaluate({ role: 'cto', action: 'file', path: 'src/main.ts' }), AST_ERROR_CODES.AST_POLICY_DENIED)
  })

  it('fail-closes unknown or malformed requests', () => {
    expectCode(guard.evaluate(null as unknown as PolicyRequest), AST_ERROR_CODES.AST_POLICY_DENIED)
    expectCode(
      guard.evaluate({ role: 'cto', action: 'teleport' } as unknown as PolicyRequest),
      AST_ERROR_CODES.AST_POLICY_DENIED,
    )
    expectCode(
      guard.evaluate({ role: 'cto', action: 'skill' }),
      AST_ERROR_CODES.AST_POLICY_DENIED,
    )
    expectCode(
      guard.evaluate({ role: 'cto', action: 'tool', toolName: 42 } as unknown as PolicyRequest),
      AST_ERROR_CODES.AST_POLICY_DENIED,
    )
  })
})

describe('PolicyGuard irreversible actions (ask)', () => {
  const guard = new PolicyGuard(manifest, { declaredTools: DECLARED_TOOLS })

  it('returns ask for configured approval actions', () => {
    for (const toolName of ['publish', 'deploy', 'payment', 'live-trade']) {
      const decision = guard.evaluate({ role: 'cto', action: 'tool', toolName })
      expect(decision.decision).toBe('ask')
      expect(decision.code).toBe(AST_ERROR_CODES.AST_APPROVAL_REQUIRED)
      expect(decision.reason).toContain(toolName)
    }

    const viaTarget = guard.evaluate({ role: 'cto', action: 'tool', toolName: 'read-file', target: 'publish' })
    expect(viaTarget.decision).toBe('ask')
    expect(viaTarget.code).toBe(AST_ERROR_CODES.AST_APPROVAL_REQUIRED)

    const viaDelimiter = guard.evaluate({ role: 'cto', action: 'tool', toolName: 'deploy-production' })
    // deploy-production is undeclared, so deny wins over the approval match.
    expectCode(viaDelimiter, AST_ERROR_CODES.AST_POLICY_DENIED)

    const declaredDelimited = new PolicyGuard(manifest, {
      declaredTools: { cto: ['payment.create', 'read-file'] },
    })
    const ask = declaredDelimited.evaluate({ role: 'cto', action: 'tool', toolName: 'payment.create' })
    expect(ask.decision).toBe('ask')
    expect(ask.code).toBe(AST_ERROR_CODES.AST_APPROVAL_REQUIRED)

    const explicit = guard.evaluate({ role: 'cto', action: 'tool', toolName: 'read-file', irreversible: true })
    expect(explicit.decision).toBe('ask')
    expect(explicit.code).toBe(AST_ERROR_CODES.AST_APPROVAL_REQUIRED)
  })

  it('denies before asking when the action is unauthorized', () => {
    const undeclared = new PolicyGuard(manifest)
    const decision = undeclared.evaluate({ role: 'cto', action: 'tool', toolName: 'publish' })
    expectCode(decision, AST_ERROR_CODES.AST_POLICY_DENIED)

    const forbiddenSkill = guard.evaluate({ role: 'cto', action: 'skill', skillId: 'copy-editing', target: 'publish' })
    expectCode(forbiddenSkill, AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED)
  })

  it('honors configured categories beyond the default list (no single hardcoded lexicon)', () => {
    const configured = guardFromPolicy(
      makePolicy({
        humanApprovalRequired: ['publish', 'deploy', 'payment', 'live-trade', 'delete', 'credential-access', 'legal-commitment'],
      }),
      { declaredTools: DECLARED_TOOLS },
    )
    for (const toolName of ['delete', 'credential-access', 'legal-commitment']) {
      const decision = configured.evaluate({ role: 'cto', action: 'tool', toolName })
      expect(decision.decision).toBe('ask')
      expect(decision.code).toBe(AST_ERROR_CODES.AST_APPROVAL_REQUIRED)
    }

    const unlisted = guardFromPolicy(
      makePolicy({
        humanApprovalRequired: ['publish'],
        presets: {
          standard: { humanApprovalRequired: ['publish'], maxDepth: 2, maxConcurrentChildren: 2, allowUndeclaredTools: false },
          strict: { humanApprovalRequired: ['publish'], maxDepth: 2, maxConcurrentChildren: 1, allowUndeclaredTools: false },
        },
        absoluteFloor: { humanApprovalRequired: ['publish'], maxDepth: 2, maxConcurrentChildren: 2, allowUndeclaredTools: false },
      }),
      { declaredTools: DECLARED_TOOLS },
    )
    // delete is not configured in this policy -> treated as an ordinary declared tool.
    expect(unlisted.evaluate({ role: 'cto', action: 'tool', toolName: 'delete' }).decision).toBe('allow')
  })

  it('always enforces the absoluteFloor approval list', () => {
    const floored = guardFromPolicy(
      makePolicy({
        preset: 'standard',
        humanApprovalRequired: ['publish'],
        presets: {
          standard: { humanApprovalRequired: ['publish'], maxDepth: 2, maxConcurrentChildren: 2, allowUndeclaredTools: false },
          strict: { humanApprovalRequired: ['publish'], maxDepth: 2, maxConcurrentChildren: 1, allowUndeclaredTools: false },
        },
        absoluteFloor: {
          humanApprovalRequired: ['publish', 'live-trade'],
          maxDepth: 2,
          maxConcurrentChildren: 2,
          allowUndeclaredTools: false,
        },
      }),
      { declaredTools: DECLARED_TOOLS },
    )
    const decision = floored.evaluate({ role: 'cto', action: 'tool', toolName: 'live-trade' })
    expect(decision.decision).toBe('ask')
    expect(decision.code).toBe(AST_ERROR_CODES.AST_APPROVAL_REQUIRED)
  })
})
