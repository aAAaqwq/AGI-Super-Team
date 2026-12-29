/**
 * Detect an explicit role directive in a plain chat message so naming a role
 * after a directive cue (e.g. `需要cpo…`, `@cpo`, `cpo: …`) routes that turn
 * to the role instead of the current agent. Plain references such as
 * `刚才 cto 说了什么` are not directives and return undefined (the active
 * agent/coordinator decides). Ambiguous multi-role directives also return
 * undefined.
 */
const CUE_BEFORE_RE = /(?:需要|请|让|叫|由|找|用|交给|转给|发给|安排|吩咐|切到|切换到|换成)\s*$/

export function detectRoleMention(text: string, roleIds: readonly string[]): string | undefined {
  const trimmed = text.trimStart()
  const found = new Set<string>()
  for (const role of roleIds) {
    if (role.length === 0) continue
    const escaped = role.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const matcher =
      role.length <= 2
        ? new RegExp(`@${escaped}(?![A-Za-z0-9_@.-])|(?<![A-Za-z0-9_@.-])${escaped.toUpperCase()}(?![A-Za-z0-9_@.-])`)
        : new RegExp(`@?${escaped}(?![A-Za-z0-9_@.-])`, 'gi')
    let match: RegExpExecArray | null
    while ((match = matcher.exec(trimmed)) !== null) {
      const token = match[0]
      const start = match.index
      if (token.startsWith('@')) {
        found.add(role)
        break
      }
      if (start === 0) {
        found.add(role)
        break
      }
      const before = trimmed.slice(0, start)
      if (CUE_BEFORE_RE.test(before)) {
        found.add(role)
        break
      }
      if (token.length === 0) matcher.lastIndex += 1
    }
  }
  if (found.size !== 1) return undefined
  const [candidate] = [...found]
  // A message that names several roles is ambiguous even if only one has a cue.
  const escaped = candidate!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (const role of roleIds) {
    if (role === candidate || role.length === 0) continue
    const pattern = new RegExp(`(?<![A-Za-z0-9_@.-])@?${role.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_@.-])`, 'i')
    if (pattern.test(trimmed)) return undefined
  }
  return candidate
}
