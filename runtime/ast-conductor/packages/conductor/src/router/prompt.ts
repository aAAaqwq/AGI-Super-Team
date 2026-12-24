import type { RuntimeManifest } from '@ast/contracts'

/**
 * Router prompt builder.
 *
 * The roster is generated from the runtime manifest so role names, triggers,
 * boundaries and do_not_use_when descriptions stay single-sourced. There is no
 * vertical-scenario or keyword→role table here: the model reads the task goal
 * and the role descriptions and decides the minimal sufficient team.
 */

export interface RouterPromptInput {
  goal: string
  manifest: RuntimeManifest
  /**
   * Include manifest.intent policy/escalation guidance as optional reference
   * material. Never used as an exhaustive keyword lookup. Default true.
   */
  includeIntentReference?: boolean | undefined
}

export interface RouterPrompt {
  system: string
  user: string
}

function formatRoleLine(role: RuntimeManifest['roles'][number]): string {
  return (
    `- ${role.id} | ${role.name} | ` +
    `trigger: ${role.trigger} | ` +
    `boundary: ${role.boundary} | ` +
    `do_not_use_when: ${role.do_not_use_when}`
  )
}

function formatKitLine(kit: RuntimeManifest['kits'][number]): string {
  return `- ${kit.id} | ${kit.name}: ${kit.outcome} (coordinator=${kit.coordinator}; core_agents=${kit.core_agents.join(', ')})`
}

function buildSystemPrompt(manifest: RuntimeManifest): string {
  const { hierarchy } = manifest
  const maxTeamSize = hierarchy.recommended_max_threads
  const maxConcurrent = manifest.policy.maxConcurrentChildren

  return [
    'You are the AST Conductor router. Read the user goal and select the minimal sufficient team from the AST roster.',
    '',
    'Routing principles:',
    '- Decide from the goal itself and from each role\'s trigger, boundary, and do_not_use_when descriptions. There is no fixed keyword lookup table and no hardcoded vertical-scenario routing; do not match on a single keyword.',
    '- Choose whether to form a team and how many roles are needed based on the actual need and complexity. A single role is the default when sufficient; add supporting roles only when their expertise is actually required.',
    `- primary must be exactly one role id from the roster. supporting must contain distinct roster role ids and must not include primary. team_size must equal 1 + supporting.length and must be between 1 and ${maxTeamSize}.`,
    `- Hierarchy constraints: max_depth=${hierarchy.max_depth}, recommended_max_threads=${maxTeamSize}, max_concurrent_children=${maxConcurrent} per manager, execution_policy=${hierarchy.execution_policy}. Specialists beyond the roster are bound later by the runtime; route to roster role ids only.`,
    '- Escalate to "ceo" only when the task spans two or more C-suite domains requiring tradeoffs, needs company-level resource/priority decisions, has conflicting specialist conclusions to reconcile, or the user explicitly asks for the CEO/company-level team. When primary is "ceo", escalation_reason must be a non-empty string; otherwise set escalation_reason to null.',
    '- Set confidence in [0,1] based on how clearly the goal matches role boundaries. When uncertain, lower confidence and prefer the most conservative single-role plan; do not invent roles or force a team. The runtime will collapse low-confidence multi-role decisions to a conservative single role.',
    '- assumption explains any routing assumption you had to make (especially when the goal is ambiguous or confidence is low); set it to null when no assumption is needed.',
    '- Do not include policy_hash. The runtime adds it when needed.',
    '- Return exactly one JSON object and nothing else: no markdown fences, no commentary, no extra fields.',
  ].join('\n')
}

function buildOutputContract(maxTeamSize: number): string {
  return [
    'Return one JSON object with these fields:',
    '{',
    '  "schemaVersion": 1,',
    '  "intent": "string — concise description of the task intent",',
    '  "primary": "string — exactly one role id from the roster",',
    '  "supporting": ["string — zero or more distinct role ids from the roster, never primary"],',
    `  "team_size": "integer — must equal 1 + supporting.length, between 1 and ${maxTeamSize}",`,
    '  "escalation_reason": "string | null — required when primary is ceo, otherwise null",',
    '  "confidence": "number — routing confidence between 0 and 1",',
    '  "assumption": "string | null — routing assumption if ambiguous or low confidence, otherwise null"',
    '}',
    'Do not add fields outside this contract (policy_hash is added by the runtime).',
  ].join('\n')
}

export function buildRouterPrompt(input: RouterPromptInput): RouterPrompt {
  const { goal, manifest } = input
  const includeIntent = input.includeIntentReference ?? true
  const maxTeamSize = manifest.hierarchy.recommended_max_threads

  const rosterLines = manifest.roles.map(formatRoleLine).join('\n')
  const managerLines = Object.entries(manifest.hierarchy.managers)
    .map(
      ([id, manager]) =>
        `- ${id}: max_concurrent_children=${manager.max_concurrent_children}; ` +
        `specialists=${manager.subagents.length}; role_refs=[${manager.role_refs.join(', ')}]`,
    )
    .join('\n')
  const kitLines = manifest.kits.map(formatKitLine).join('\n')

  const referenceSections: string[] = []
  if (includeIntent) {
    referenceSections.push(
      '## Intent guidance (optional reference only — not a keyword table)',
      `Policy: ${manifest.intent.policy}`,
      'Escalation applies when:',
      ...manifest.intent.escalation.when.map((item) => `- ${item}`),
      'Use role trigger/boundary descriptions and the goal as the primary evidence; treat this section as context, not an exhaustive match list.',
      '',
    )
  }

  const user = [
    '# Task goal',
    goal.trim(),
    '',
    `# Roles (${manifest.roles.length} roles in roster)`,
    'Format: id | name | trigger | boundary | do_not_use_when',
    rosterLines,
    '',
    '# Hierarchy constraints',
    `- coordinator: ${manifest.hierarchy.coordinator}`,
    `- max_depth: ${manifest.hierarchy.max_depth}`,
    `- recommended_max_threads (max team_size): ${maxTeamSize}`,
    `- max_concurrent_children: ${manifest.policy.maxConcurrentChildren}`,
    `- execution_policy: ${manifest.hierarchy.execution_policy}`,
    'Managers:',
    managerLines,
    '',
    '# Kits (optional reference only — do not force a kit match)',
    kitLines,
    '',
    ...referenceSections,
    '# Output JSON contract',
    buildOutputContract(maxTeamSize),
  ].join('\n')

  return {
    system: buildSystemPrompt(manifest),
    user,
  }
}
