import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  AST_ERROR_CODES,
  CONTRACT_SCHEMA_NAMES,
  formatAstError,
  generateJsonSchema,
  isAstError,
  parseDiyPlugin,
  parseMemoryEntry,
  parseProjectConfig,
  parseReceipt,
  parseTaskPacket,
  validateDiyPlugin,
  validateMemoryEntry,
  validateProjectConfig,
  validateReceipt,
  validateRoutingDecision,
  validateTaskPacket,
} from '@ast/contracts'
import { buildSyntheticManifest } from './helpers.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

const baseManifest = buildSyntheticManifest()

const validRouting = {
  schemaVersion: 1,
  intent: 'technical architecture',
  primary: 'cto',
  supporting: ['ceo'],
  team_size: 2,
  escalation_reason: null,
  confidence: 0.86,
  assumption: null,
  policy_hash: 'c'.repeat(64),
}

const validTaskPacket = {
  schemaVersion: 1,
  task_id: 'task-1',
  run_id: 'run-1',
  parent_task_id: null,
  role: 'cto',
  depth: 1,
  wave: 0,
  goal: 'Draft the API boundary for the billing module.',
  inputs: [{ kind: 'text', content: 'Existing notes' }],
  allowed_sources: ['docs/spec.md'],
  artifacts: [{ name: 'api-design.md', required: true }],
  boundaries: ['Do not implement code'],
  acceptance: ['Design reviewed by PE'],
  dependencies: [],
  return_format: 'markdown',
  skill_allowlist: ['beta'],
}

const validReceiptBase = {
  schemaVersion: 1,
  receipt_id: 'receipt-1',
  run_id: 'run-1',
  task_id: 'task-1',
  status: 'verified',
  contract_hash: 'd'.repeat(64),
  policy_hash: 'e'.repeat(64),
  skill_refs: [{ skill_id: 'beta', sha256: 'f'.repeat(64) }],
  agents_invoked: ['cto'],
  skills_invoked: [{ skill_id: 'beta', sha256: 'f'.repeat(64) }],
  artifacts: [{ name: 'api-design.md', path: 'out/api-design.md', sha256: '1'.repeat(64) }],
  evidence: [{ kind: 'review', description: 'Architecture review completed' }],
  governor: { decision: 'approve', reviewer: 'governor', rationale: 'Evidence is sufficient' },
  approvals: [{ action: 'publish', granted: true, approver: 'human' }],
  verification: { checks: [{ name: 'review-check', passed: true }], verified_by: 'governor' },
  extension_manifest: [],
  created_at: '2026-12-23T10:00:00.000Z',
  completed_at: '2026-12-23T10:05:00.000Z',
}

const validMemory = {
  schemaVersion: 1,
  memory_id: 'memory-1',
  layer: 'L3',
  status: 'candidate',
  scope: 'project',
  content: 'This project always runs contract tests before typecheck.',
  source_event_ids: ['event-1'],
  risk: 'low',
  created_at: '2026-12-23T10:00:00.000Z',
}

const validProjectConfig = {
  version: 1,
  contract: { source: 'agi-super-team', ref: 'a'.repeat(40) },
  kit: 'content-creator',
  execution: { executor: 'dsh', profile: 'ast-team', workspace: '.' },
  roles: { extra: ['.ast/roles/custom-role'] },
  skills: { extraRoots: ['.ast/skills'], bindings: { cco: ['my-local-skill'] } },
  memory: { l3Path: '.ast/memory/ast.sqlite', knowledgeRoots: ['../MyVault'] },
  policy: { preset: 'strict', humanApprovalRequired: ['publish', 'deploy', 'payment', 'live-trade'] },
  models: {
    baseURL: 'https://relay.example.com/v1',
    apiKeyEnv: 'RELAYROUTER_API_KEY',
    defaultModel: 'routing-model',
    roleModels: { 'ast-ceo': 'ceo-model' },
    timeoutMs: 60000,
  },
  ui: { panels: ['org', 'skills', 'runs', 'memory', 'reviews', 'receipts'] },
}

const validDiyPlugin = {
  schemaVersion: 1,
  id: 'local:my-executor',
  kind: 'executor',
  name: 'My Executor',
  version: '1.0.0',
  description: 'A minimal custom executor plugin.',
  entry: 'src/index.ts',
  capabilities: { streaming: true, cancel: true, resume: false, approval: true },
  permissions: { tools: { allow: ['read'], deny: [] }, network: false, filesystem: 'read' },
}

function expectCode(action: () => unknown, code: string): void {
  try {
    action()
  } catch (error) {
    expect(isAstError(error)).toBe(true)
    if (isAstError(error)) {
      expect(error.code).toBe(code)
      expect(formatAstError(error)).toContain(`[${code}]`)
    }
    return
  }
  throw new Error(`Expected error code ${code}, but no error was thrown`)
}

describe('error codes', () => {
  it('exposes all SPEC core codes and contract codes', () => {
    for (const code of [
      'AST_ROUTE_AMBIGUOUS',
      'AST_KIT_INVALID',
      'AST_DEPTH_EXCEEDED',
      'AST_DELEGATION_FORBIDDEN',
      'AST_SKILL_NOT_ALLOWED',
      'AST_SKILL_MISSING',
      'AST_POLICY_DENIED',
      'AST_APPROVAL_REQUIRED',
      'AST_CONTRACT_STALE',
      'AST_RECEIPT_INCOMPLETE',
      'AST_SCHEMA_INVALID',
      'AST_MANIFEST_INVALID',
      'AST_HASH_MISMATCH',
      'AST_OVERLAY_INVALID',
      'AST_NAMESPACE_REQUIRED',
      'AST_DUPLICATE_ID',
      'AST_UNKNOWN_ROLE',
      'AST_ABSOLUTE_PATH_FORBIDDEN',
    ]) {
      expect(Object.values(AST_ERROR_CODES)).toContain(code)
    }
  })
})

describe('JSON Schema files', () => {
  it('has a JSON Schema file for every contract and keeps it in sync with Zod', () => {
    expect(CONTRACT_SCHEMA_NAMES.sort()).toEqual(
      [
        'diy-plugin',
        'memory-entry',
        'project-config',
        'receipt',
        'routing-decision',
        'runtime-manifest',
        'task-packet',
      ].sort(),
    )
    for (const name of CONTRACT_SCHEMA_NAMES) {
      const file = join(packageRoot, 'config', 'schemas', `${name}.schema.json`)
      const onDisk: unknown = JSON.parse(readFileSync(file, 'utf8'))
      expect(onDisk).toEqual(generateJsonSchema(name))
    }
  })
})

describe('routing-decision schema', () => {
  it('accepts a valid decision', () => {
    const decision = validateRoutingDecision(validRouting, baseManifest)
    expect(decision.primary).toBe('cto')
    expect(decision.team_size).toBe(2)
  })

  it('rejects a team_size mismatch with AST_ROUTE_AMBIGUOUS', () => {
    expectCode(
      () => validateRoutingDecision({ ...validRouting, team_size: 3 }, baseManifest),
      AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS,
    )
  })

  it('rejects duplicate or self supporting roles', () => {
    expectCode(
      () => validateRoutingDecision({ ...validRouting, supporting: ['cto'], team_size: 2 }, baseManifest),
      AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS,
    )
    expectCode(
      () =>
        validateRoutingDecision({ ...validRouting, supporting: ['ceo', 'ceo'], team_size: 3 }, baseManifest),
      AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS,
    )
  })

  it('rejects low-confidence multi-role decisions and missing assumptions', () => {
    expectCode(
      () => validateRoutingDecision({ ...validRouting, confidence: 0.2 }, baseManifest),
      AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS,
    )
    expectCode(
      () =>
        validateRoutingDecision(
          { ...validRouting, supporting: [], team_size: 1, confidence: 0.2, assumption: null },
          baseManifest,
        ),
      AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS,
    )
    const fallback = validateRoutingDecision(
      { ...validRouting, supporting: [], team_size: 1, confidence: 0.2, assumption: 'Assume single technical owner' },
      baseManifest,
    )
    expect(fallback.team_size).toBe(1)
  })

  it('requires escalation_reason for CEO routing', () => {
    expectCode(
      () =>
        validateRoutingDecision(
          { ...validRouting, primary: 'ceo', supporting: [], team_size: 1, escalation_reason: null },
          baseManifest,
        ),
      AST_ERROR_CODES.AST_ROUTE_AMBIGUOUS,
    )
    const ceo = validateRoutingDecision(
      { ...validRouting, primary: 'ceo', supporting: [], team_size: 1, escalation_reason: 'Cross-domain tradeoff' },
      baseManifest,
    )
    expect(ceo.primary).toBe('ceo')
  })

  it('rejects unknown roles with AST_UNKNOWN_ROLE and bad shapes with AST_SCHEMA_INVALID', () => {
    expectCode(
      () => validateRoutingDecision({ ...validRouting, primary: 'cfo' }, baseManifest),
      AST_ERROR_CODES.AST_UNKNOWN_ROLE,
    )
    expectCode(
      () => validateRoutingDecision({ ...validRouting, confidence: 2 }, baseManifest),
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
    )
    expectCode(
      () => validateRoutingDecision({ ...validRouting, unexpected: true }, baseManifest),
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
    )
  })
})

describe('task-packet schema', () => {
  it('accepts a valid packet and rejects structural errors', () => {
    expect(validateTaskPacket(validTaskPacket, baseManifest).task_id).toBe('task-1')
    expectCode(
      () => parseTaskPacket({ ...validTaskPacket, acceptance: [] }),
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
    )
    expectCode(
      () => validateTaskPacket({ ...validTaskPacket, dependencies: ['task-1'] }, baseManifest),
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
    )
  })

  it('enforces depth, known role, and skill allowlist against the manifest', () => {
    expectCode(
      () => validateTaskPacket({ ...validTaskPacket, depth: 3 }, baseManifest),
      AST_ERROR_CODES.AST_DEPTH_EXCEEDED,
    )
    expectCode(
      () => validateTaskPacket({ ...validTaskPacket, role: 'cfo' }, baseManifest),
      AST_ERROR_CODES.AST_UNKNOWN_ROLE,
    )
    expectCode(
      () => validateTaskPacket({ ...validTaskPacket, skill_allowlist: ['alpha'] }, baseManifest),
      AST_ERROR_CODES.AST_SKILL_NOT_ALLOWED,
    )
    expectCode(
      () => validateTaskPacket({ ...validTaskPacket, skill_allowlist: ['does-not-exist'] }, baseManifest),
      AST_ERROR_CODES.AST_SKILL_MISSING,
    )
  })
})

describe('receipt schema', () => {
  it('accepts verified, pending and failed statuses', () => {
    expect(validateReceipt(validReceiptBase).status).toBe('verified')
    expect(validateReceipt({ ...validReceiptBase, status: 'pending', evidence: [], verification: undefined }).status).toBe(
      'pending',
    )
    expect(
      validateReceipt({
        ...validReceiptBase,
        status: 'failed',
        evidence: [],
        verification: undefined,
        governor: undefined,
        error: { code: 'AST_POLICY_DENIED', message: 'Policy denied the action' },
      }).status,
    ).toBe('failed')
  })

  it('limits status to verified | pending | failed', () => {
    expectCode(
      () => parseReceipt({ ...validReceiptBase, status: 'done' }),
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
    )
  })

  it('rejects incomplete verified and failed receipts with AST_RECEIPT_INCOMPLETE', () => {
    expectCode(
      () => validateReceipt({ ...validReceiptBase, evidence: [] }),
      AST_ERROR_CODES.AST_RECEIPT_INCOMPLETE,
    )
    expectCode(
      () => validateReceipt({ ...validReceiptBase, verification: { checks: [] } }),
      AST_ERROR_CODES.AST_RECEIPT_INCOMPLETE,
    )
    expectCode(
      () =>
        validateReceipt({
          ...validReceiptBase,
          verification: { checks: [{ name: 'tests', passed: false }] },
        }),
      AST_ERROR_CODES.AST_RECEIPT_INCOMPLETE,
    )
    expectCode(
      () =>
        validateReceipt({
          ...validReceiptBase,
          governor: { decision: 'reject' },
        }),
      AST_ERROR_CODES.AST_RECEIPT_INCOMPLETE,
    )
    expectCode(
      () => validateReceipt({ ...validReceiptBase, status: 'failed', error: undefined }),
      AST_ERROR_CODES.AST_RECEIPT_INCOMPLETE,
    )
  })
})

describe('memory-entry schema', () => {
  it('accepts candidate and verified entries', () => {
    expect(validateMemoryEntry(validMemory).status).toBe('candidate')
    const verified = validateMemoryEntry({ ...validMemory, status: 'verified', promoted_by: 'governor' })
    expect(verified.status).toBe('verified')
  })

  it('requires source_event_ids and rejects unverified L1 memory', () => {
    expectCode(
      () => parseMemoryEntry({ ...validMemory, source_event_ids: [] }),
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
    )
    expectCode(
      () => validateMemoryEntry({ ...validMemory, layer: 'L1' }),
      AST_ERROR_CODES.AST_POLICY_DENIED,
    )
    expectCode(
      () => validateMemoryEntry({ ...validMemory, status: 'verified', promoted_at: '2026-12-23T10:05:00.000Z' }),
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
    )
  })
})

describe('project-config schema', () => {
  it('accepts the SPEC-shaped config and rejects secrets or absolute paths', () => {
    const config = validateProjectConfig(validProjectConfig)
    expect(config.kit).toBe('content-creator')
    expect(config.memory?.knowledgeRoots).toEqual(['../MyVault'])

    const withSecret = {
      ...validProjectConfig,
      models: { ...validProjectConfig.models, apiKey: 'sk-live-secret' },
    }
    expectCode(() => parseProjectConfig(withSecret), AST_ERROR_CODES.AST_SCHEMA_INVALID)

    const withAbsolute = {
      ...validProjectConfig,
      memory: { l3Path: '.ast/memory/ast.sqlite', knowledgeRoots: ['/Users/daniel/vault'] },
    }
    expectCode(() => parseProjectConfig(withAbsolute), AST_ERROR_CODES.AST_SCHEMA_INVALID)

    const withLiteralEnv = {
      ...validProjectConfig,
      models: { ...validProjectConfig.models, apiKeyEnv: 'sk-123' },
    }
    expectCode(() => parseProjectConfig(withLiteralEnv), AST_ERROR_CODES.AST_SCHEMA_INVALID)

    const duplicateBinding = {
      ...validProjectConfig,
      skills: { extraRoots: ['.ast/skills'], bindings: { cco: ['my-local-skill', 'my-local-skill'] } },
    }
    expectCode(() => validateProjectConfig(duplicateBinding), AST_ERROR_CODES.AST_DUPLICATE_ID)
  })
})

describe('diy-plugin schema', () => {
  it('accepts a namespaced plugin with explicit capabilities', () => {
    expect(validateDiyPlugin(validDiyPlugin).id).toBe('local:my-executor')
    expect(parseDiyPlugin({ ...validDiyPlugin, id: 'project:panel-plugin' }).id).toBe('project:panel-plugin')
  })

  it('requires a namespace, capabilities, and safe entry paths', () => {
    expectCode(
      () => validateDiyPlugin({ ...validDiyPlugin, id: 'my-executor' }),
      AST_ERROR_CODES.AST_NAMESPACE_REQUIRED,
    )
    expectCode(
      () => parseDiyPlugin({ ...validDiyPlugin, id: 'my-executor' }),
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
    )
    const { capabilities: _capabilities, ...withoutCapabilities } = validDiyPlugin
    expectCode(() => parseDiyPlugin(withoutCapabilities), AST_ERROR_CODES.AST_SCHEMA_INVALID)
    expectCode(
      () => parseDiyPlugin({ ...validDiyPlugin, entry: '/abs/path.ts' }),
      AST_ERROR_CODES.AST_SCHEMA_INVALID,
    )
  })
})
