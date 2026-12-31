import { buildRoleIndex } from '@ast/conductor'
import type { RuntimeManifest } from '@ast/contracts'
import { MemberDirectorySchema, type MemberDirectory } from '@ast/contracts/service'

// A name in the manifest is not a grant. The submit gate uses this same predicate.
export function canAddress(role: string, coordinator: string) {
  return role === coordinator
}

export function memberDirectory(manifest: RuntimeManifest, hasModel: boolean): MemberDirectory {
  const coordinator = manifest.hierarchy.coordinator
  const roles = buildRoleIndex(manifest).map(({ id, name, focus }) => ({
    id, name, focus, parent: null,
    availability: canAddress(id, coordinator) ? (hasModel ? 'text' : 'needs-model') : 'coordinator-only',
  }))
  const specialists = Object.values(manifest.specialists ?? {}).flatMap(group =>
    group.specialists.map(({ id, name, trigger }) => ({
      id, name, focus: trigger, parent: group.parent, availability: 'specialist',
    })))
  return MemberDirectorySchema.parse([...roles, ...specialists])
}
