import {
  buildRuntimeManifest,
  loadDefaultPolicy,
  type BuildRuntimeManifestInput,
  type PolicyConfig,
  type RuntimeManifest,
} from '@ast/contracts'

export const SYNTHETIC_COMMIT = 'a'.repeat(40)

export function policyForPreset(preset: 'standard' | 'strict'): PolicyConfig {
  const base = loadDefaultPolicy()
  const selected = base.presets[preset]
  const approvals = [...new Set([...selected.humanApprovalRequired, ...base.absoluteFloor.humanApprovalRequired])]
  return {
    ...base,
    preset,
    humanApprovalRequired: approvals,
    maxDepth: Math.min(selected.maxDepth, base.absoluteFloor.maxDepth),
    maxConcurrentChildren: Math.min(selected.maxConcurrentChildren, base.absoluteFloor.maxConcurrentChildren),
    allowUndeclaredTools: false,
  }
}

/** Minimal AGI-shaped snapshot (4 roles, 1 manager, 1 specialist, 2 skills, 1 kit). */
export function syntheticAgiFiles(): Record<string, string> {
  const teamManifest = {
    $schema: './team-manifest.schema.json',
    schemaVersion: 1,
    inventory: { agentCount: 4, physicalSkillCount: 2, skillEntrypoint: 'SKILL.md', symlinkPolicy: 'forbid' },
    agents: [
      {
        id: 'ceo',
        name: 'CEO',
        path: 'agents/ceo',
        focus: 'Coordinate cross-functional decisions and resource tradeoffs.',
        trigger: 'Use for company-level cross-functional decisions.',
        outputs: ['Decision memo', 'Priority plan'],
        boundary: 'Does not replace specialist domain judgements.',
        doNotUseWhen: 'Single-domain work with a clear owner.',
        skills: { required: ['alpha'], optional: [], harnessSpecific: [], recommendedExternal: [] },
      },
      {
        id: 'cto',
        name: 'CTO',
        path: 'agents/cto',
        focus: 'Own technical strategy, architecture, and platform choices.',
        trigger: 'Use for technical strategy and architecture decisions.',
        outputs: ['Architecture decision', 'Technical plan'],
        boundary: 'Does not decide product scope or budgets.',
        doNotUseWhen: 'Pure implementation with an approved design.',
        skills: { required: [], optional: ['beta'], harnessSpecific: [], recommendedExternal: [] },
      },
      {
        id: 'pe',
        name: 'PE',
        path: 'agents/pe',
        focus: 'Implement approved designs with tests and reviewable changes.',
        trigger: 'Use for cross-module implementation and integration.',
        outputs: ['Working implementation', 'Regression tests'],
        boundary: 'Does not approve scope changes or architecture exceptions.',
        doNotUseWhen: 'Design is not approved yet.',
        skills: { required: ['alpha'], optional: [], harnessSpecific: [], recommendedExternal: [] },
      },
      {
        id: 'governor',
        name: 'Governor',
        path: 'agents/governor',
        focus: 'Independently verify major claims and completion evidence.',
        trigger: 'Use to review release, security, or completion claims.',
        outputs: ['Gate decision', 'Evidence review'],
        boundary: 'Does not author the work being reviewed.',
        doNotUseWhen: 'Routine single-domain execution.',
        skills: { required: [], optional: [], harnessSpecific: [], recommendedExternal: [] },
      },
    ],
    kits: [
      {
        id: 'solo',
        name: 'Solo Kit',
        outcome: 'Deliver a small bounded change with review evidence.',
        entrypoint: 'starter-kits/solo/RUNBOOK.md',
        coordinator: 'ceo',
        reviewers: ['governor'],
        coreAgents: ['ceo', 'pe'],
        agents: ['ceo', 'cto', 'pe', 'governor'],
        outputs: ['Decision memo', 'Review evidence'],
        checks: ['scope-approved'],
      },
    ],
  }

  const hierarchy = {
    $schema: './agent-hierarchy.schema.json',
    schemaVersion: 1,
    coordinator: 'ceo',
    requiredMaxDepth: 2,
    recommendedMaxThreads: 4,
    executionPolicy: 'wave',
    managers: {
      cto: {
        maxConcurrentChildren: 2,
        routingFile: 'config/cto-specialists.json',
        roleRefs: ['pe'],
        subagents: ['leaf-a'],
      },
    },
  }

  const intent = {
    schemaVersion: 1,
    policy: 'Route to the single owning executive unless cross-domain tradeoffs require CEO.',
    routes: [
      { intent: 'technical architecture', primary: 'cto', supporting: ['ceo'], keywords: ['architecture'] },
    ],
    escalation: { primary: 'ceo', when: ['multi-domain tradeoff'], keywords: ['company'] },
    fallback: 'Ask one clarifying question before escalating.',
  }

  const specialistEntry = {
    id: 'leaf-a',
    name: 'Leaf A',
    trigger: 'Use for a narrow specialist review task.',
    doNotUseWhen: 'Work spans multiple specialist domains.',
    requiredInputs: ['input'],
    outputs: ['review'],
    acceptance: ['evidence provided'],
    partners: [],
    boundary: 'Narrow scope only.',
    sourcePath: 'engineering/leaf-a.md',
  }

  const specialists = {
    $schema: './specialist-routing.schema.json',
    schemaVersion: 1,
    parent: 'cto',
    requiredMaxDepth: 2,
    maxConcurrentLeaves: 2,
    source: {
      repository: 'https://github.com/example/agency-agents-zh',
      commit: 'b'.repeat(40),
      license: 'MIT',
      notice: 'Adapted with notice for synthetic test fixture.',
    },
    roleRoutes: [],
    specialists: [specialistEntry],
  }

  const taxonomy = {
    schemaVersion: 2,
    categories: [{ id: 'general', emoji: 'G', title: 'General', description: 'General purpose skills.' }],
    overrides: { alpha: 'general' },
    overrideRationales: { alpha: 'Synthetic override rationale is long enough.' },
    riskLabels: [{ id: 'credentials', title: 'credentials' }],
    riskOverrides: { alpha: ['credentials'] },
  }

  const provenance = {
    schemaVersion: 1,
    scope: 'authored-provenance-evidence-not-runtime-verification',
    entries: [
      {
        skill_id: 'alpha',
        origin_kind: 'project-original',
        review_state: 'reviewed',
        license: { spdx: 'MIT', evidence: 'LICENSE' },
        declared_hints: ['Original synthetic fixture skill.'],
        evidence: ['synthetic fixture'],
      },
    ],
  }

  const files: Record<string, string> = {
    'config/team-manifest.json': JSON.stringify(teamManifest, null, 2),
    'config/agent-hierarchy.json': JSON.stringify(hierarchy, null, 2),
    'config/intent-routing.json': JSON.stringify(intent, null, 2),
    'config/cto-specialists.json': JSON.stringify(specialists, null, 2),
    'config/skill-taxonomy.json': JSON.stringify(taxonomy, null, 2),
    'config/skill-provenance.json': JSON.stringify(provenance, null, 2),
    'skills/alpha/SKILL.md': '---\nname: Alpha Skill\ndescription: Alpha skill description\n---\n\n# Alpha\n\nBody alpha.\n',
    'skills/beta/SKILL.md': '---\nname: beta\ndescription: "Beta quoted description"\n---\n\n# Beta\n\nBody beta.\n',
  }
  for (const role of ['ceo', 'cto', 'pe', 'governor']) {
    files[`agents/${role}/IDENTITY.md`] = `# ${role}\n\nIdentity for ${role}.\n`
  }
  files['starter-kits/solo/RUNBOOK.md'] = '# Solo Kit\n\nRunbook instructions.\n'
  return files
}

export function buildInputFromFiles(
  files: Record<string, string>,
  options: { policyPreset?: 'standard' | 'strict'; commit?: string } = {},
): BuildRuntimeManifestInput {
  const configFiles = Object.entries(files)
    .filter(([path]) => /^config\/[^/]+\.json$/.test(path))
    .map(([path, content]) => ({ path, content }))
  const skillFiles = Object.entries(files)
    .map(([path, content]) => {
      const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(path)
      return match?.[1] !== undefined ? { id: match[1], path, content } : undefined
    })
    .filter((entry): entry is { id: string; path: string; content: string } => entry !== undefined)
  const agentFiles = Object.entries(files)
    .map(([path, content]) => {
      const match = /^agents\/([^/]+)\/[^/]+$/.exec(path)
      return match?.[1] !== undefined ? { owner: match[1], path, content } : undefined
    })
    .filter((entry): entry is { owner: string; path: string; content: string } => entry !== undefined)
  const kitFiles = Object.entries(files)
    .map(([path, content]) => {
      const match = /^starter-kits\/([^/]+)\/[^/]+$/.exec(path)
      return match?.[1] !== undefined ? { owner: match[1], path, content } : undefined
    })
    .filter((entry): entry is { owner: string; path: string; content: string } => entry !== undefined)

  return {
    commit: options.commit ?? SYNTHETIC_COMMIT,
    configFiles,
    skillFiles,
    agentFiles,
    kitFiles,
    policy: policyForPreset(options.policyPreset ?? 'standard'),
  }
}

export function buildSyntheticManifest(options: { policyPreset?: 'standard' | 'strict'; files?: Record<string, string> } = {}): RuntimeManifest {
  return buildRuntimeManifest(buildInputFromFiles(options.files ?? syntheticAgiFiles(), options))
}
