import { z } from 'zod/v4'
import {
  DiyPluginSchema,
  MemoryEntrySchema,
  ProjectConfigSchema,
  ReceiptSchema,
  RoutingDecisionSchema,
  RuntimeManifestSchema,
  TaskPacketSchema,
} from './schema.js'

export const CONTRACT_SCHEMA_DEFINITIONS = {
  'runtime-manifest': {
    schema: RuntimeManifestSchema,
    title: 'AST Conductor runtime manifest',
    description:
      'Read-only compiled snapshot of AGI-Super-Team roles, hierarchy, specialists, skills index, kits, policy and hashes.',
  },
  'routing-decision': {
    schema: RoutingDecisionSchema,
    title: 'AST Conductor routing decision',
    description: 'Model-produced routing decision constrained to manifest roster ids and team-size limits.',
  },
  'task-packet': {
    schema: TaskPacketSchema,
    title: 'AST Conductor task packet',
    description: 'A dispatchable unit of work assigned to one role, including inputs, boundaries, acceptance and return format.',
  },
  'receipt': {
    schema: ReceiptSchema,
    title: 'AST Conductor run receipt',
    description: 'Verification receipt for a run or task. Status is limited to verified | pending | failed.',
  },
  'memory-entry': {
    schema: MemoryEntrySchema,
    title: 'AST Conductor memory entry',
    description: 'Layered memory record (L1-L4) with promotion status and source event ids.',
  },
  'project-config': {
    schema: ProjectConfigSchema,
    title: 'AST Conductor project config (.ast/config.json)',
    description: 'Project-level incremental overlay configuration. Cannot contain secrets or absolute paths.',
  },
  'diy-plugin': {
    schema: DiyPluginSchema,
    title: 'AST Conductor DIY plugin manifest',
    description: 'Namespaced (local:/project:) extension declaration with explicit capabilities.',
  },
} as const

export type ContractSchemaName = keyof typeof CONTRACT_SCHEMA_DEFINITIONS

export const CONTRACT_SCHEMA_NAMES = Object.keys(CONTRACT_SCHEMA_DEFINITIONS) as ContractSchemaName[]

export function generateJsonSchema(name: ContractSchemaName): Record<string, unknown> {
  const definition = CONTRACT_SCHEMA_DEFINITIONS[name]
  const generated = z.toJSONSchema(definition.schema, { target: 'draft-2020-12' }) as Record<string, unknown>
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: `https://ast-conductor.local/schemas/${name}.schema.json`,
    title: definition.title,
    description: definition.description,
    ...generated,
  }
}

export function generateJsonSchemas(): Record<ContractSchemaName, Record<string, unknown>> {
  const result = {} as Record<ContractSchemaName, Record<string, unknown>>
  for (const name of CONTRACT_SCHEMA_NAMES) {
    result[name] = generateJsonSchema(name)
  }
  return result
}
