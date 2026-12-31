import type { RuntimeManifest } from '@ast/contracts'

export interface RoleIndexEntry {
  readonly index: number
  readonly id: string
  readonly name: string
  readonly focus: string
}

// Numeric CLI targets depend on this exact ordering, not alphabetical order.
export function buildRoleIndex(manifest: RuntimeManifest): readonly RoleIndexEntry[] {
  const coordinatorId = manifest.hierarchy.coordinator
  const coordinator = manifest.roles.find((role) => role.id === coordinatorId)
  const ordered =
    coordinator !== undefined
      ? [coordinator, ...manifest.roles.filter((role) => role.id !== coordinatorId)]
      : [...manifest.roles]
  return ordered.map((role, position) => ({
    index: position + 1,
    id: role.id,
    name: role.name,
    focus: role.focus,
  }))
}
