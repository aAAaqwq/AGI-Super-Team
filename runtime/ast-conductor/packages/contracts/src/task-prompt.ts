import type { TaskPacket } from './schema.js'

/** Keep repeatable role instructions ahead of the first per-run identifier for prefix caching. */
export function renderTaskPrompt(task: TaskPacket, includeRun = false): string {
  const lines = [
    `Role: ${task.role}`,
    '', '## Boundaries', ...task.boundaries.map((boundary) => `- ${boundary}`),
    '', '## Acceptance', ...task.acceptance.map((criterion) => `- ${criterion}`),
    '', '## Return format', task.return_format,
  ]
  if (task.skill_allowlist?.length) lines.push('', '## Allowed skills', ...task.skill_allowlist.map((s) => `- ${s}`))
  if (task.allowed_sources.length) lines.push('', '## Allowed sources', ...task.allowed_sources.map((s) => `- ${s}`))
  lines.push('', '## Required artifacts')
  for (const artifact of task.artifacts) {
    const required = artifact.required === true ? ' (required)' : ''
    const description = artifact.description !== undefined ? ` — ${artifact.description}` : ''
    lines.push(`- ${artifact.name}${required}${description}`)
  }
  lines.push('', `# Task ${task.task_id}`)
  if (includeRun) lines.push(`Run: ${task.run_id}`, `Parent: ${task.parent_task_id ?? 'none'}`, `Depth: ${task.depth} | Wave: ${task.wave}`)
  lines.push(`Goal: ${task.goal}`)
  if (task.inputs.length) lines.push('', '## Inputs')
  for (const input of task.inputs) {
    const parts = [`- [${input.kind}]`]
    if (input.ref !== undefined) parts.push(`ref=${input.ref}`)
    if (input.description !== undefined) parts.push(input.description)
    if (input.content !== undefined) {
      // The assembler embeds the original brief in every role's goal. Never abbreviate upstream evidence.
      const inGoal = input.kind === 'text' && input.ref === undefined && input.content.length > 16 && task.goal.includes(input.content)
      parts.push(inGoal ? '(see Goal)' : `\n${input.content}`)
    }
    lines.push(parts.join(' '))
  }
  if (task.dependencies.length) lines.push('', '## Dependencies', ...task.dependencies.map((id) => `- ${id}`))
  return lines.join('\n')
}
