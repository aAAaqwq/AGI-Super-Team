import { z } from 'zod/v4'
import { ReceiptStatusSchema } from './receipt-status.js'
import { SAFE_RELATIVE_PATH_PATTERN, SHA256_HEX_RE } from './hash.js'

/**
 * Contract schemas (Zod is the single source of truth; JSON Schema files under
 * `config/schemas/` are generated from these by `pnpm build:schemas`).
 *
 * Field naming: `schemaVersion` matches AGI configs; cross-field contract fields use
 * snake_case (`contract_hash`, `source_event_ids`, `task_id`, ...) as listed in SPEC.
 */

export const GENERATED_HEADER = 'GENERATED — do not edit by hand; regenerate with `pnpm sync:agi`'

const SAFE_RELATIVE_PATH_RE = new RegExp(SAFE_RELATIVE_PATH_PATTERN)
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const ROLE_ID_RE = /^(?:[a-z0-9]+(?:-[a-z0-9]+)*|(?:local|project):[a-z0-9]+(?:-[a-z0-9]+)*)$/
const SKILL_ID_RE = /^(?:[a-z0-9]+(?:[-_][a-z0-9]+)*|(?:local|project):[a-z0-9]+(?:[-_][a-z0-9]+)*)$/
const NAMESPACED_ID_RE = /^(?:local|project):[a-z0-9]+(?:[-_][a-z0-9]+)*$/
const KIT_ID_RE = /^(?:[a-z0-9]+(?:-[a-z0-9]+)*|(?:local|project):[a-z0-9]+(?:-[a-z0-9]+)*)$/

export const Sha256Schema = z.string().regex(SHA256_HEX_RE, 'must be a lowercase 64-char sha256 hex digest')
export const SafeRelativePathSchema = z
  .string()
  .regex(SAFE_RELATIVE_PATH_RE, 'must be a safe relative POSIX path (no absolute path, ~, .., or backslash)')
export const CanonicalRoleIdSchema = z.string().regex(SLUG_RE, 'must be a canonical kebab-case role id')
export const RoleIdSchema = z.string().regex(ROLE_ID_RE, 'must be a canonical or local:/project: role id')
export const SkillIdSchema = z.string().regex(SKILL_ID_RE, 'must be a canonical or local:/project: skill id')
export const NamespacedIdSchema = z
  .string()
  .regex(NAMESPACED_ID_RE, 'must be namespaced as local:<name> or project:<name>')
export const KitIdSchema = z.string().regex(KIT_ID_RE, 'must be a canonical or local:/project: kit id')
export const SlugSchema = z.string().regex(SLUG_RE, 'must be a kebab-case identifier')
export const IsoDateTimeSchema = z.iso.datetime()

export const FileHashSchema = z.strictObject({
  path: SafeRelativePathSchema,
  sha256: Sha256Schema,
  bytes: z.number().int().min(0),
})

export const OriginSchema = z.enum(['canonical', 'project', 'local'])

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

export const PolicyPresetSchema = z.strictObject({
  humanApprovalRequired: z.array(z.string().min(1)).min(1),
  maxDepth: z.number().int().min(1).max(4),
  maxConcurrentChildren: z.number().int().min(1).max(8),
  allowUndeclaredTools: z.boolean(),
})

export const PolicyAbsoluteFloorSchema = z.strictObject({
  humanApprovalRequired: z.array(z.string().min(1)).min(1),
  maxDepth: z.number().int().min(1).max(4),
  maxConcurrentChildren: z.number().int().min(1).max(8),
  allowUndeclaredTools: z.literal(false),
})

export const PolicyConfigSchema = z.strictObject({
  schemaVersion: z.literal(1),
  preset: z.enum(['standard', 'strict']),
  humanApprovalRequired: z.array(z.string().min(1)).min(1),
  maxDepth: z.number().int().min(1).max(4),
  maxConcurrentChildren: z.number().int().min(1).max(8),
  allowUndeclaredTools: z.boolean(),
  presets: z.strictObject({
    standard: PolicyPresetSchema,
    strict: PolicyPresetSchema,
  }),
  absoluteFloor: PolicyAbsoluteFloorSchema,
})

/** `.ast/config.json` policy block: only tightening knobs are expressible. */
export const PolicyOverlaySchema = z.strictObject({
  preset: z.enum(['standard', 'strict']).optional(),
  humanApprovalRequired: z.array(z.string().min(1)).optional(),
  maxDepth: z.number().int().min(1).max(4).optional(),
  maxConcurrentChildren: z.number().int().min(1).max(8).optional(),
  allowUndeclaredTools: z.boolean().optional(),
})

// ---------------------------------------------------------------------------
// runtime-manifest
// ---------------------------------------------------------------------------

export const RoleSkillsSchema = z.strictObject({
  required: z.array(SkillIdSchema),
  optional: z.array(SkillIdSchema),
  harness_specific: z.array(SkillIdSchema),
  recommended_external: z.array(SkillIdSchema),
})

export const RoleSchema = z.strictObject({
  id: RoleIdSchema,
  name: z.string().min(1),
  path: SafeRelativePathSchema,
  origin: OriginSchema,
  focus: z.string().min(1),
  trigger: z.string().min(1),
  outputs: z.array(z.string().min(1)).min(1),
  boundary: z.string().min(1),
  do_not_use_when: z.string().min(1),
  skills: RoleSkillsSchema,
  source_files: z.array(FileHashSchema).optional(),
})

export const KitSchema = z.strictObject({
  id: KitIdSchema,
  name: z.string().min(1),
  outcome: z.string().min(1),
  entrypoint: SafeRelativePathSchema,
  coordinator: RoleIdSchema,
  reviewers: z.array(RoleIdSchema).min(1),
  core_agents: z.array(RoleIdSchema).min(2),
  agents: z.array(RoleIdSchema).min(3),
  outputs: z.array(z.string().min(1)).min(2),
  checks: z.array(SlugSchema).min(1),
  source_files: z.array(FileHashSchema).optional(),
})

export const ManagerSchema = z.strictObject({
  max_concurrent_children: z.number().int().min(1).max(8),
  routing_file: SafeRelativePathSchema,
  role_refs: z.array(RoleIdSchema),
  /** Allowlist of leaf specialist ids this manager may delegate to. */
  subagents: z.array(SlugSchema).min(1),
})

export const HierarchySchema = z.strictObject({
  coordinator: CanonicalRoleIdSchema,
  max_depth: z.number().int().min(1).max(4),
  recommended_max_threads: z.number().int().min(1).max(64),
  execution_policy: z.literal('wave'),
  managers: z.record(CanonicalRoleIdSchema, ManagerSchema),
})

export const IntentRouteSchema = z.strictObject({
  intent: z.string().min(1),
  primary: RoleIdSchema,
  supporting: z.array(RoleIdSchema),
  keywords: z.array(z.string().min(1)),
})

export const IntentRoutingSchema = z.strictObject({
  policy: z.string().min(1),
  routes: z.array(IntentRouteSchema).min(1),
  escalation: z.strictObject({
    primary: CanonicalRoleIdSchema,
    when: z.array(z.string().min(1)).min(1),
    keywords: z.array(z.string().min(1)).min(1),
  }),
  fallback: z.string().min(1),
})

export const SpecialistEntrySchema = z.strictObject({
  id: SlugSchema,
  name: z.string().min(1),
  trigger: z.string().min(1),
  do_not_use_when: z.string().min(1),
  required_inputs: z.array(z.string().min(1)),
  outputs: z.array(z.string().min(1)),
  acceptance: z.array(z.string().min(1)),
  partners: z.array(SlugSchema),
  boundary: z.string().min(1),
  source_path: SafeRelativePathSchema.optional(),
  source_role: z.string().min(1).optional(),
  adaptation: z.string().min(1).optional(),
})

export const SpecialistGroupSchema = z.strictObject({
  routing_file: SafeRelativePathSchema,
  parent: CanonicalRoleIdSchema,
  required_max_depth: z.number().int().min(1).max(4),
  max_concurrent_leaves: z.number().int().min(1).max(8),
  role_routes: z.array(SpecialistEntrySchema),
  specialists: z.array(SpecialistEntrySchema),
  count: z.number().int().min(0),
})

export const SkillProvenanceSchema = z.strictObject({
  origin_kind: z.enum(['project-original', 'adapted', 'collected', 'unknown']),
  review_state: z.enum(['reviewed', 'unreviewed']),
  spdx: z.string().min(1).optional(),
})

export const SkillIndexEntrySchema = z.strictObject({
  id: SkillIdSchema,
  name: z.string().min(1),
  description: z.string().min(1),
  path: SafeRelativePathSchema,
  sha256: Sha256Schema,
  bytes: z.number().int().min(0),
  origin: OriginSchema,
  provenance: SkillProvenanceSchema.optional(),
  risk_labels: z.array(z.string().min(1)).optional(),
  category_override: z.string().min(1).optional(),
})

export const TaxonomySummarySchema = z.strictObject({
  schema_version: z.number().int().min(1),
  categories: z.array(
    z.strictObject({
      id: SlugSchema,
      title: z.string().min(1),
      description: z.string().min(1),
    }),
  ),
  risk_labels: z.array(z.strictObject({ id: SlugSchema, title: z.string().min(1) })),
  overrides: z.record(SkillIdSchema, z.string().min(1)),
  risk_overrides: z.record(SkillIdSchema, z.array(z.string().min(1))),
})

export const ManifestSourceSchema = z.strictObject({
  repo: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{40}$/, 'must be a full 40-char git commit sha'),
})

export const GeneratedMetadataSchema = z.strictObject({
  header: z.literal(GENERATED_HEADER),
  generator: z.literal('ast-conductor/sync-agi'),
  schemaVersion: z.literal(1),
})

export const ManifestInventorySchema = z.strictObject({
  roles: z.number().int().min(1),
  skills: z.number().int().min(1),
  managers: z.number().int().min(1),
  specialists: z.number().int().min(0),
  kits: z.number().int().min(1),
})

export const ManifestRosterSchema = z.strictObject({
  count: z.number().int().min(1),
  coordinator: CanonicalRoleIdSchema,
  ids: z.array(RoleIdSchema).min(1),
})

export const ManifestSourcesSchema = z.strictObject({
  config_files: z.array(FileHashSchema).min(1),
  skills_hash: Sha256Schema,
  policy_hash: Sha256Schema,
})

export const OverlaySummarySchema = z.strictObject({
  namespace: z.enum(['project', 'local']),
  base_contract_hash: Sha256Schema,
  base_skill_count: z.number().int().min(0),
  added_roles: z.array(NamespacedIdSchema),
  added_skills: z.array(NamespacedIdSchema),
  policy: z.strictObject({
    preset_before: z.enum(['standard', 'strict']),
    preset_after: z.enum(['standard', 'strict']),
    approvals_before: z.array(z.string().min(1)),
    approvals_after: z.array(z.string().min(1)),
    approvals_added: z.array(z.string().min(1)),
  }),
})

export const RuntimeManifestSchema = z.strictObject({
  _generated: GeneratedMetadataSchema,
  schemaVersion: z.literal(1),
  contract: z.literal('runtime-manifest'),
  source: ManifestSourceSchema,
  contract_hash: Sha256Schema,
  inventory: ManifestInventorySchema,
  roster: ManifestRosterSchema,
  roles: z.array(RoleSchema).min(1),
  hierarchy: HierarchySchema,
  intent: IntentRoutingSchema,
  specialists: z.record(CanonicalRoleIdSchema, SpecialistGroupSchema),
  skills: z.array(SkillIndexEntrySchema).min(1),
  kits: z.array(KitSchema).min(1),
  taxonomy: TaxonomySummarySchema,
  policy: PolicyConfigSchema,
  sources: ManifestSourcesSchema,
  overlay: OverlaySummarySchema.optional(),
})

// ---------------------------------------------------------------------------
// routing-decision
// ---------------------------------------------------------------------------

export const RoutingDecisionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  intent: z.string().min(1),
  primary: RoleIdSchema,
  supporting: z.array(RoleIdSchema),
  team_size: z.number().int().min(1).max(64),
  escalation_reason: z.string().min(1).nullable(),
  confidence: z.number().min(0).max(1),
  assumption: z.string().min(1).nullable(),
  policy_hash: Sha256Schema.optional(),
})

// ---------------------------------------------------------------------------
// task-packet
// ---------------------------------------------------------------------------

export const TaskInputSchema = z.strictObject({
  kind: z.enum(['file', 'text', 'artifact', 'memory', 'reference']),
  ref: z.string().min(1).optional(),
  content: z.string().optional(),
  description: z.string().min(1).optional(),
})

export const TaskArtifactSchema = z.strictObject({
  name: z.string().min(1),
  description: z.string().min(1).optional(),
  required: z.boolean().optional(),
})

export const TaskPacketSchema = z.strictObject({
  schemaVersion: z.literal(1),
  task_id: z.string().min(1),
  run_id: z.string().min(1),
  parent_task_id: z.string().min(1).nullable(),
  role: RoleIdSchema,
  depth: z.number().int().min(0).max(8),
  wave: z.number().int().min(0),
  goal: z.string().min(1),
  inputs: z.array(TaskInputSchema),
  allowed_sources: z.array(z.string().min(1)),
  artifacts: z.array(TaskArtifactSchema).min(1),
  boundaries: z.array(z.string().min(1)).min(1),
  acceptance: z.array(z.string().min(1)).min(1),
  dependencies: z.array(z.string().min(1)),
  return_format: z.string().min(1),
  skill_allowlist: z.array(SkillIdSchema).optional(),
})

// ---------------------------------------------------------------------------
// receipt
// ---------------------------------------------------------------------------

export { ReceiptStatusSchema }

export const ReceiptSkillRefSchema = z.strictObject({
  skill_id: SkillIdSchema,
  sha256: Sha256Schema,
})

export const ReceiptArtifactSchema = z.strictObject({
  name: z.string().min(1),
  path: SafeRelativePathSchema.optional(),
  sha256: Sha256Schema.optional(),
  description: z.string().min(1).optional(),
})

export const ReceiptEvidenceSchema = z.strictObject({
  kind: z.enum(['command', 'file', 'url', 'test', 'review', 'observation', 'other']),
  description: z.string().min(1),
  ref: z.string().min(1).optional(),
})

export const ReceiptVerificationCheckSchema = z.strictObject({
  name: z.string().min(1),
  passed: z.boolean(),
  detail: z.string().min(1).optional(),
})

export const ReceiptApprovalSchema = z.strictObject({
  action: z.string().min(1),
  granted: z.boolean(),
  approver: z.string().min(1).optional(),
  at: IsoDateTimeSchema.optional(),
})

export const ReceiptErrorSchema = z.strictObject({
  code: z.string().regex(/^AST_[A-Z0-9_]+$/, 'must be an AST_* error code'),
  message: z.string().min(1),
})

export const ReceiptExtensionSchema = z.strictObject({
  id: NamespacedIdSchema,
  kind: z.enum(['executor', 'skill_provider', 'policy', 'ui_panel', 'cli_command', 'memory_backend', 'retriever']),
  version: z.string().min(1),
  sha256: Sha256Schema.optional(),
})

export const ReceiptSchema = z.strictObject({
  schemaVersion: z.literal(1),
  receipt_id: z.string().min(1),
  run_id: z.string().min(1),
  task_id: z.string().min(1).nullable(),
  status: ReceiptStatusSchema,
  contract_hash: Sha256Schema,
  policy_hash: Sha256Schema,
  manifest_hash: Sha256Schema.optional(),
  skill_refs: z.array(ReceiptSkillRefSchema),
  agents_invoked: z.array(RoleIdSchema),
  skills_invoked: z.array(ReceiptSkillRefSchema),
  artifacts: z.array(ReceiptArtifactSchema),
  evidence: z.array(ReceiptEvidenceSchema),
  governor: z
    .strictObject({
      decision: z.enum(['approve', 'reject', 'pending', 'not_required']),
      reviewer: RoleIdSchema.optional(),
      rationale: z.string().min(1).optional(),
    })
    .optional(),
  approvals: z.array(ReceiptApprovalSchema),
  verification: z
    .strictObject({
      checks: z.array(ReceiptVerificationCheckSchema),
      verified_by: RoleIdSchema.optional(),
    })
    .optional(),
  error: ReceiptErrorSchema.optional(),
  extension_manifest: z.array(ReceiptExtensionSchema),
  created_at: IsoDateTimeSchema,
  completed_at: IsoDateTimeSchema.optional(),
})

// ---------------------------------------------------------------------------
// memory-entry
// ---------------------------------------------------------------------------

export const MemoryEntrySchema = z.strictObject({
  schemaVersion: z.literal(1),
  memory_id: z.string().min(1),
  layer: z.enum(['L1', 'L2', 'L3', 'L4']),
  status: z.enum(['candidate', 'verified']),
  scope: z.enum(['role', 'project', 'global']),
  role: RoleIdSchema.optional(),
  content: z.string().min(1),
  summary: z.string().min(1).optional(),
  source_event_ids: z.array(z.string().min(1)).min(1),
  tags: z.array(z.string().min(1)).optional(),
  risk: z.enum(['low', 'medium', 'high']).optional(),
  created_at: IsoDateTimeSchema,
  promoted_by: z.string().min(1).optional(),
  promoted_at: IsoDateTimeSchema.optional(),
})

// ---------------------------------------------------------------------------
// project-config (.ast/config.json)
// ---------------------------------------------------------------------------

const RelativeFsPathSchema = z
  .string()
  .regex(/^(?!\/)(?!~)(?![A-Za-z]:)(?!.*\\\\)[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/, 'must be a relative path')

const HttpUrlSchema = z.string().regex(/^https?:\/\/[^\s]+$/, 'must be an http(s) URL')

const ProjectRolePathSchema = z
  .string()
  .regex(/^\.ast\/roles\/[a-z0-9]+(?:-[a-z0-9]+)*$/, 'must be a relative .ast/roles/<id> path')

export const LEARNING_CONFIG_FIELDS = [
  'reviewInterval',
  'autoEdit',
  'userAutoEdit',
  'curatorEnabled',
  'intervalDays',
  'staleDays',
  'archiveDays',
  'idleMinutes',
] as const

export type LearningConfigField = (typeof LEARNING_CONFIG_FIELDS)[number]

const LEARNING_COMMON_FIELDS = {
  reviewInterval: z.number().int().min(0).optional(),
  autoEdit: z.boolean().optional(),
  curatorEnabled: z.boolean().optional(),
  intervalDays: z.number().int().min(1).optional(),
  staleDays: z.number().int().min(1).optional(),
  archiveDays: z.number().int().min(1).optional(),
  idleMinutes: z.number().int().min(0).optional(),
}

/**
 * `learning` block overlay: every field is optional per config file and merged
 * by precedence. `userAutoEdit` is only valid in the user config file; project
 * configs use {@link ProjectLearningConfigSchema} and cannot grant it.
 */
export const LearningConfigSchema = z.strictObject({
  ...LEARNING_COMMON_FIELDS,
  userAutoEdit: z.boolean().optional(),
})

/** Project/local learning overlay: `userAutoEdit` is not expressible here. */
export const ProjectLearningConfigSchema = z.strictObject(LEARNING_COMMON_FIELDS)

export const ProjectConfigSchema = z.strictObject({
  version: z.literal(1),
  contract: z.strictObject({
    source: z.string().regex(/^[a-z0-9-]+$/, 'must be a lowercase identifier'),
    ref: z.string().regex(/^[0-9a-f]{40,64}$/, 'must be a pinned git commit sha'),
  }),
  kit: KitIdSchema.optional(),
  execution: z.strictObject({
    executor: z.literal('dsh'),
    profile: z.string().min(1),
    workspace: RelativeFsPathSchema,
  }),
  roles: z
    .strictObject({
      extra: z.array(ProjectRolePathSchema),
    })
    .optional(),
  skills: z
    .strictObject({
      extraRoots: z.array(SafeRelativePathSchema),
      bindings: z.record(RoleIdSchema, z.array(SkillIdSchema)),
    })
    .optional(),
  memory: z
    .strictObject({
      l3Path: SafeRelativePathSchema,
      knowledgeRoots: z.array(RelativeFsPathSchema),
    })
    .optional(),
  policy: PolicyOverlaySchema.optional(),
  learning: ProjectLearningConfigSchema.optional(),
  models: z
    .strictObject({
      baseURL: HttpUrlSchema,
      apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'must be an environment variable name, never a key'),
      defaultModel: z.string().min(1),
      roleModels: z.record(RoleIdSchema, z.string().min(1)).optional(),
      timeoutMs: z.number().int().min(1000).max(600000).optional(),
      streamIdleTimeoutMs: z.number().int().min(1000).max(3600000).optional(),
    })
    .optional(),
  ui: z
    .strictObject({
      panels: z.array(z.enum(['org', 'skills', 'runs', 'memory', 'reviews', 'receipts'])),
    })
    .optional(),
})

// ---------------------------------------------------------------------------
// diy-plugin
// ---------------------------------------------------------------------------

export const DiyPluginSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: NamespacedIdSchema,
  kind: z.enum(['executor', 'skill_provider', 'policy', 'ui_panel', 'cli_command', 'memory_backend', 'retriever']),
  name: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'must be a semver version'),
  description: z.string().min(1),
  entry: SafeRelativePathSchema,
  capabilities: z.strictObject({
    streaming: z.boolean(),
    cancel: z.boolean(),
    resume: z.boolean(),
    approval: z.boolean(),
  }),
  permissions: z
    .strictObject({
      tools: z
        .strictObject({
          allow: z.array(z.string().min(1)),
          deny: z.array(z.string().min(1)),
        })
        .optional(),
      network: z.boolean().optional(),
      filesystem: z.enum(['none', 'read', 'read-write']).optional(),
    })
    .optional(),
})

// ---------------------------------------------------------------------------
// Exported types
// ---------------------------------------------------------------------------

export type FileHash = z.infer<typeof FileHashSchema>
export type Origin = z.infer<typeof OriginSchema>
export type PolicyPreset = z.infer<typeof PolicyPresetSchema>
export type PolicyConfig = z.infer<typeof PolicyConfigSchema>
export type PolicyOverlay = z.infer<typeof PolicyOverlaySchema>
export type RoleSkills = z.infer<typeof RoleSkillsSchema>
export type Role = z.infer<typeof RoleSchema>
export type Kit = z.infer<typeof KitSchema>
export type Manager = z.infer<typeof ManagerSchema>
export type Hierarchy = z.infer<typeof HierarchySchema>
export type IntentRoute = z.infer<typeof IntentRouteSchema>
export type IntentRouting = z.infer<typeof IntentRoutingSchema>
export type SpecialistEntry = z.infer<typeof SpecialistEntrySchema>
export type SpecialistGroup = z.infer<typeof SpecialistGroupSchema>
export type SkillProvenance = z.infer<typeof SkillProvenanceSchema>
export type SkillIndexEntry = z.infer<typeof SkillIndexEntrySchema>
export type TaxonomySummary = z.infer<typeof TaxonomySummarySchema>
export type ManifestSource = z.infer<typeof ManifestSourceSchema>
export type GeneratedMetadata = z.infer<typeof GeneratedMetadataSchema>
export type ManifestInventory = z.infer<typeof ManifestInventorySchema>
export type ManifestRoster = z.infer<typeof ManifestRosterSchema>
export type ManifestSources = z.infer<typeof ManifestSourcesSchema>
export type OverlaySummary = z.infer<typeof OverlaySummarySchema>
export type RuntimeManifest = z.infer<typeof RuntimeManifestSchema>
export type RoutingDecision = z.infer<typeof RoutingDecisionSchema>
export type TaskInput = z.infer<typeof TaskInputSchema>
export type TaskArtifact = z.infer<typeof TaskArtifactSchema>
export type TaskPacket = z.infer<typeof TaskPacketSchema>
export type ReceiptStatus = z.infer<typeof ReceiptStatusSchema>
export type ReceiptSkillRef = z.infer<typeof ReceiptSkillRefSchema>
export type ReceiptArtifact = z.infer<typeof ReceiptArtifactSchema>
export type ReceiptEvidence = z.infer<typeof ReceiptEvidenceSchema>
export type ReceiptVerificationCheck = z.infer<typeof ReceiptVerificationCheckSchema>
export type ReceiptApproval = z.infer<typeof ReceiptApprovalSchema>
export type ReceiptError = z.infer<typeof ReceiptErrorSchema>
export type ReceiptExtension = z.infer<typeof ReceiptExtensionSchema>
export type Receipt = z.infer<typeof ReceiptSchema>
export type MemoryEntry = z.infer<typeof MemoryEntrySchema>
export type LearningConfig = z.infer<typeof LearningConfigSchema>
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>
export type DiyPlugin = z.infer<typeof DiyPluginSchema>
