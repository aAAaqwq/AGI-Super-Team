/**
 * Approval/permission modes exposed by the chat TUI, mapped 1:1 to dsh's
 * native permission presets (dsh-base `dsh-permission-presets`). The first
 * entry is dsh's own default for fresh sessions.
 */
export interface PermissionModeChoice {
  readonly id: string
  readonly label: string
  readonly hint: string
}

export const PERMISSION_MODES: readonly PermissionModeChoice[] = [
  { id: 'workspace-write', label: '工作区可写', hint: '默认 · 越界操作逐次确认' },
  { id: 'read-only', label: '只读', hint: '不能修改文件' },
  { id: 'danger-full-access', label: '完全访问', hint: '不再确认 · 谨慎使用' },
]

export const DEFAULT_PERMISSION_MODE = 'workspace-write'

export function normalizePermissionMode(mode: string | undefined): string {
  const trimmed = mode?.trim()
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : DEFAULT_PERMISSION_MODE
}

export function permissionModeChoice(mode: string | undefined): PermissionModeChoice {
  const id = normalizePermissionMode(mode)
  return PERMISSION_MODES.find((entry) => entry.id === id) ?? { id, label: id, hint: '' }
}

export function nextPermissionMode(mode: string | undefined): string {
  const current = normalizePermissionMode(mode)
  const index = PERMISSION_MODES.findIndex((entry) => entry.id === current)
  if (index === -1) return PERMISSION_MODES[0]!.id
  return PERMISSION_MODES[(index + 1) % PERMISSION_MODES.length]!.id
}
