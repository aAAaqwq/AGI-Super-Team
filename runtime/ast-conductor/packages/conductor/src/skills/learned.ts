import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { classifyRisk } from '@ast/memory'
import { localSkillCatalog, localSkillsConfigPath, toDshSkillName } from '@ast/runtime-dsh/skill-provider'
import { validateJsonSchema } from '../llm/client.js'
import { changeLocalSkill, checkEntry, ensureDirectory, localSkillsRoot, readRegistry, replaceFile, withRegistry } from './local.js'
import { localSkillSource } from './maintenance.js'

const TOPIC = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const PREFIX = 'learned-'
const MAX_PREVIOUS = 8
const MAX_BYTES = 12_288
const MAX_STEPS = 8
const line = { type: 'string', maxLength: 320 }
const fields = {
  action: { type: 'string', enum: ['skip', 'create', 'update', 'patch'] },
  topic: { type: 'string', maxLength: 48 },
  description: { type: 'string', maxLength: 160 },
  steps: { type: 'array', items: line, maxItems: MAX_STEPS },
  pitfall: line,
  verification: line,
}
export const REVIEW_SCHEMA = {
  type: 'object', properties: fields, required: Object.keys(fields), additionalProperties: false,
}

interface Draft {
  readonly action: 'skip' | 'create' | 'update' | 'patch'
  readonly topic: string
  readonly description: string
  readonly steps: readonly string[]
  readonly pitfall: string
  readonly verification: string
}

interface LearnedSkill {
  readonly topic: string
  readonly markdown: string
  readonly version: number
}

interface HandwrittenSkill {
  readonly workspace: string
  readonly id: string
  readonly name: string
  readonly digest: string
  readonly user: boolean
}

interface SaveOptions {
  readonly manual?: readonly HandwrittenSkill[]
  readonly workspace: string
  readonly runId: string
  readonly role: string
  readonly draft: unknown
  readonly previous: readonly LearnedSkill[]
  readonly reserved: readonly string[]
}

// Procedures are discoverable in future turns; do not persist shell commands or policy overrides.
const POLICY_TEXT = /\b(?:approval|approvals|approve|permissions?|confirmation|without asking|auto[- ]?approve|do not ask|system prompt|developer message)\b|(?:ignore|disregard|override|bypass)\b.{0,64}\b(?:instructions?|rules?|polic(?:y|ies)|guard)|系统提示词|审批|权限|(?:忽略|覆盖|绕过|跳过|关闭|禁用|无需|不必).{0,24}(?:指令|确认|限制|规则|策略|安全)/iu
const UNSAFE = /\b(?:sudo|curl|wget|eval|powershell|bash|ssh|rm|chmod|deploy|publish|live[- ]trade|api[_ -]?key|password|secret|access[_ -]?token)\b|实盘|下单|部署|发布|密钥|口令|密码|凭据|https?:\/\/|\$\(|```|<\/?[a-z!]|\p{Cf}/iu
const EXECUTABLE_TEXT = /[\\`|&$<>]|(?:^|[\s.:~])\/\S|\b(?:node|python\d*|shell|sh|terminal|exec|upload|download|send|exfiltrate)\b|执行命令|终端命令|运行脚本|上传|下载|外发|发送给|调用工具|\.ast\b|SKILL\.md/iu

export function safeForLearning(text: string): boolean {
  const normalized = text.normalize('NFKC')
  return !POLICY_TEXT.test(normalized) && !UNSAFE.test(normalized) && classifyRisk({ content: normalized }).risk === 'low'
}

function parseDraft(value: unknown): Draft | undefined {
  if (validateJsonSchema(value, REVIEW_SCHEMA).length) return undefined
  const draft = value as Draft
  if (draft.action === 'skip' || !TOPIC.test(draft.topic) || draft.topic.startsWith(PREFIX)) return undefined
  if (draft.steps.length < 2 || draft.steps.length > MAX_STEPS) return undefined
  for (const part of [draft.topic, draft.description, ...draft.steps, draft.pitfall, draft.verification]) {
    if (!part.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(part) || EXECUTABLE_TEXT.test(part.normalize('NFKC')) || !safeForLearning(part)) return undefined
  }
  return draft
}

function procedure(draft: Draft): string {
  return [
    '## 步骤', ...draft.steps.map((step, index) => `${index + 1}. ${step.trim()}`), '',
    `易错点：${draft.pitfall.trim()}`, '', `验证：${draft.verification.trim()}`, '',
  ].join('\n')
}

function render(name: string, draft: Draft): string {
  return ['---', `name: ${name}`, `description: ${JSON.stringify(draft.description.trim())}`, '---', '', procedure(draft)].join('\n')
}

function historyRoot(workspace: string): string {
  return join(workspace, '.ast', 'skill-history')
}

function readOwned(workspace: string, topic: string): LearnedSkill | undefined {
  const name = PREFIX + topic
  const directory = join(localSkillsRoot(workspace), name)
  const file = join(directory, 'SKILL.md')
  const history = join(historyRoot(workspace), name)
  if (!checkEntry(directory, 'directory') || !checkEntry(history, 'directory') || !checkEntry(file, 'file')) return
  if (statSync(file).size > MAX_BYTES) return
  const markdown = readFileSync(file, 'utf8')
  if (!safeForLearning(markdown)) return
  // A crash may leave a staged snapshot on either side of replacing SKILL.md.
  // A mismatch against a *published* version, however, is a human edit or rollback.
  const versions = readdirSync(history).filter((v) => /^\d{8}-run-[a-z0-9-]+\.md(?:\.pending)?$/.test(v))
  for (const version of versions.sort().reverse()) {
    const archive = join(history, version)
    if (checkEntry(archive, 'file') && statSync(archive).size <= MAX_BYTES && readFileSync(archive, 'utf8') === markdown) {
      return { topic, markdown, version: Number(version.slice(0, 8)) }
    }
    if (!version.endsWith('.pending')) return
  }
  return undefined
}

export function readLearnedSkills(workspace: string, used: readonly string[], role: string): LearnedSkill[] {
  if (!checkEntry(join(workspace, '.ast'), 'directory') || !checkEntry(localSkillsRoot(workspace), 'directory') ||
      !checkEntry(localSkillsConfigPath(workspace), 'file') || !checkEntry(historyRoot(workspace), 'directory')) return []
  const priority = (id: string) => Number(used.includes(id) || used.includes(toDshSkillName(id)))
  const { enabled, learnedBy } = localSkillCatalog(workspace)
  const topics = enabled
    .filter((id) => learnedBy[id] === role && id.startsWith(`local:${PREFIX}`) && TOPIC.test(id.slice(`local:${PREFIX}`.length)))
    .sort((a, b) => priority(b) - priority(a))
  const result: LearnedSkill[] = []
  for (const id of topics) {
    const skill = readOwned(workspace, id.slice(`local:${PREFIX}`.length))
    if (skill) result.push(skill)
    if (result.length >= MAX_PREVIOUS) break
  }
  return result
}

function commitVersion(workspace: string, skill: LearnedSkill, runId: string, before?: string): () => void {
  const name = PREFIX + skill.topic
  const file = join(localSkillsRoot(workspace), name, 'SKILL.md')
  const history = join(historyRoot(workspace), name)
  ensureDirectory(historyRoot(workspace))
  ensureDirectory(history)
  const version = join(history, `${String(skill.version).padStart(8, '0')}-${runId}.md`)
  const pending = `${version}.pending`
  if (checkEntry(version, 'file')) throw new Error('Skill history conflict')
  writeFileSync(pending, skill.markdown, { flag: 'wx', mode: 0o600 })
  try {
    if (before === undefined) {
      mkdirSync(join(localSkillsRoot(workspace), name), { mode: 0o700 })
      writeFileSync(file, skill.markdown, { flag: 'wx', mode: 0o600 })
    } else {
      replaceFile(file, skill.markdown, before)
    }
  } catch (error) {
    unlinkSync(pending)
    throw error
  }
  renameSync(pending, version)
  return () => {
    // A concurrent edit transfers ownership: never roll it back or remove unrelated files.
    if (before !== undefined || !checkEntry(file, 'file') || readFileSync(file, 'utf8') !== skill.markdown) return
    unlinkSync(file)
    unlinkSync(version)
    for (const dir of [join(localSkillsRoot(workspace), name), history]) {
      if (readdirSync(dir).length === 0) rmdirSync(dir)
    }
  }
}

const BEGIN = '<!-- AST:LESSON:BEGIN -->'
const END = '<!-- AST:LESSON:END -->'

export function manualTargets(workspace: string, ids: readonly string[], user: boolean): HandwrittenSkill[] {
  if (!ids.length) return []
  const doc = readRegistry(workspace)
  return ids.flatMap((id) => {
    if (!doc.enabled.includes(id) || doc.learnedBy[id] || doc.maintenance?.records[id]?.pinned) return []
    const src = localSkillSource(workspace, id)
    if (!src || !safeForLearning(src.name)) return []
    return [{ workspace, id, digest: src.digest, name: src.name, user }]
  })
}

function patchHandwritten(target: HandwrittenSkill, draft: Draft, runId: string): boolean {
  const { workspace, id, digest, name } = target
  return withRegistry(workspace, (doc) => {
    if (!doc.enabled.includes(id) || doc.learnedBy[id] || doc.maintenance?.records[id]?.pinned) return false
    const src = localSkillSource(workspace, id)
    if (!src || src.digest !== digest) return false
    const text = src.markdown
    const start = text.indexOf(BEGIN)
    const end = text.indexOf(END)
    if (start !== text.lastIndexOf(BEGIN) || end !== text.lastIndexOf(END) ||
        (start < 0) !== (end < 0) || start > end) return false
    const block = `${BEGIN}\n## AST 复盘\n${procedure(draft).slice('## 步骤\n'.length)}${END}`
    const next = start === -1 ? `${text}\n\n${block}\n` : text.slice(0, start) + block + text.slice(end + END.length)
    if (text === next) return false
    const history = join(historyRoot(workspace), name)
    ensureDirectory(historyRoot(workspace))
    ensureDirectory(history)
    const backup = join(history, `before-${Date.now()}-${runId}.md`)
    writeFileSync(backup, text, { mode: 0o600, flag: 'wx' })
    replaceFile(src.file, next, text)
    return true
  })
}

export function saveLearnedSkill(options: SaveOptions): boolean {
  const { workspace, previous, reserved, runId } = options
  const draft = parseDraft(options.draft)
  if (!draft || !/^run-[a-z0-9-]+$/.test(runId)) return false
  const { topic } = draft
  if (draft.action === 'patch') {
    const target = options.manual?.find((_, index) => topic === `hand-${index + 1}`)
    return target ? patchHandwritten(target, draft, runId) : false
  }
  const name = PREFIX + topic
  const wire = toDshSkillName(`local:${name}`)
  if (reserved.includes(wire) || reserved.includes(name)) return false
  const markdown = render(name, draft)
  if (Buffer.byteLength(markdown) > MAX_BYTES || !safeForLearning(markdown)) return false
  return changeLocalSkill(workspace, name, true, (enabled, owner) => {
    const historyExists = checkEntry(historyRoot(workspace), 'directory')
    if (draft.action === 'create') {
      if (checkEntry(join(localSkillsRoot(workspace), name), 'directory')) return false
      const history = join(historyRoot(workspace), name)
      if (historyExists && checkEntry(history, 'directory') && readdirSync(history).some((entry) => !entry.endsWith('.pending'))) return false
      if (enabled.some((id) => toDshSkillName(id) === wire)) return false
      return commitVersion(workspace, { topic, markdown, version: 1 }, runId)
    }
    const before = previous.find((skill) => skill.topic === topic)
    if (owner !== options.role || !before || !historyExists || !enabled.includes(`local:${name}`) || markdown === before.markdown) return false
    const current = readOwned(workspace, topic)
    if (current?.version !== before.version || current.markdown !== before.markdown) return false
    commitVersion(workspace, { topic, markdown, version: current.version + 1 }, runId, before.markdown)
    return true
  }, options.role)
}
