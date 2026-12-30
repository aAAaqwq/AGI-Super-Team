import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { AST_ERROR_CODES } from '@ast/contracts'
import {
  changeLocalSkill, curateSkills, loadSkillSettings, localSkillsRoot, LOCAL_SKILL_NAME_RE,
  readRegistry, setSkillState,
} from '@ast/conductor'
import { listScopedSkillIds } from '@ast/runtime-dsh/skill-provider'
import { CliError, emitCliError, messageOf, writeJsonLine } from '../errors.js'
import { loadWorkspaceContext } from '../workspace.js'

export const SKILLS_HELP = `Usage: ast skills <list|add|remove|pin|unpin|curate|restore> [options]

  list [--role <id>] [--manifest <path>] [--archived]
  add <dir|SKILL.md> [--name <id>] [--force]
  remove <id>             Delete the selected skill directory
  pin | unpin <id>        Protect a skill from automatic changes or release it
  curate [--apply]        Preview maintenance; --apply deactivates duplicates and inactive skills
  restore <id>            Reactivate and pin an archived skill

Options:
  --scope user|project    ~/.ast/skills or <workspace>/.ast/skills (writes default to project)
  --workspace <dir>       Project workspace (default: current directory)
  --json                  Machine-readable JSON
  -h, --help              Show this help`

export interface SkillsIo {
  writeStdout(text: string): void
  writeStderr(text: string): void
}

export interface SkillsDeps {
  readonly cwd?: string
  readonly home?: string
}

const defaultIo: SkillsIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
}

function invalid(message: string): never {
  throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, message)
}

function parseFlags(sub: string, args: string[]) {
  try {
    return parseArgs({
      args, strict: true, allowPositionals: true,
      options: {
        workspace: { type: 'string' }, scope: { type: 'string' }, json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        ...(sub === 'add' ? { name: { type: 'string' }, force: { type: 'boolean' } } as const : {}),
        ...(sub === 'list' ? { manifest: { type: 'string' }, role: { type: 'string' }, archived: { type: 'boolean' } } as const : {}),
        ...(sub === 'curate' ? { apply: { type: 'boolean' } } as const : {}),
      },
    })
  } catch (error) {
    return invalid(`参数错误：${messageOf(error)}`)
  }
}

type Flags = ReturnType<typeof parseFlags>['values']

function parseSkillName(markdown: string): string | undefined {
  if (!markdown.startsWith('---')) return undefined
  const end = markdown.indexOf('\n---', 3)
  if (end === -1) return undefined
  for (const line of markdown.slice(3, end).split(/\r?\n/)) {
    const match = /^\s*name\s*:\s*(.*?)\s*$/.exec(line)
    if (match !== null) {
      const raw = (match[1] ?? '').replace(/^["']|["']$/g, '').trim()
      if (raw.length > 0) return raw
    }
  }
  return undefined
}

function addSkill(workspace: string, source: string, flags: Flags): string {
  if (!existsSync(source)) invalid(`来源路径不存在：${basename(source)}`)
  const directory = statSync(source).isDirectory()
  const skillFile = directory ? join(source, 'SKILL.md') : source
  if (basename(skillFile) !== 'SKILL.md' || !existsSync(skillFile) || !statSync(skillFile).isFile()) {
    invalid('只能添加包含 SKILL.md 的目录或 SKILL.md 文件')
  }
  const raw = (typeof flags.name === 'string' && flags.name.trim()) ||
    (parseSkillName(readFileSync(skillFile, 'utf8')) ?? basename(dirname(skillFile))).toLowerCase()
  const name = raw.replace(/^(?:local|user):/, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!LOCAL_SKILL_NAME_RE.test(name)) invalid(`skill 名称无效：${raw}；用 --name <id> 指定 kebab-case 名称`)
  const destination = join(localSkillsRoot(workspace), name)
  changeLocalSkill(workspace, name, true, () => {
    if (existsSync(destination)) {
      if (!flags.force) invalid(`本地 skill 已存在：${name}；加 --force 覆盖`)
      const from = realpathSync(source)
      const to = realpathSync(destination)
      if (from === to || from.startsWith(to + sep) || to.startsWith(from + sep)) invalid('来源与目标目录重叠，请从独立目录添加 skill')
      rmSync(destination, { recursive: true, force: true })
    }
    if (directory) cpSync(source, destination, { recursive: true })
    else {
      mkdirSync(destination)
      cpSync(source, join(destination, 'SKILL.md'))
    }
    return true
  })
  return name
}

function listSkills(cwd: string, home: string, flags: Flags, io: SkillsIo): number {
  const context = loadWorkspaceContext({ cwd, home, workspace: flags.workspace,
    manifest: typeof flags.manifest === 'string' ? flags.manifest : undefined })
  const manifest = context.manifest
  const role = typeof flags.role === 'string' ? flags.role.trim() : undefined
  const roles = role === undefined ? manifest.roles : manifest.roles.filter((r) => r.id === role)
  if (!roles.length) throw new CliError(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `未知角色：${role}`, { role })
  const localSkills = listScopedSkillIds(context.effectiveWorkspace, role, home).filter((id) =>
    !flags.scope || id.startsWith(flags.scope === 'user' ? 'user:' : 'local:'))
  const roleEntries = roles.map(({ id, name, skills }) => ({ id, name, skills }))
  if (flags.json) {
    writeJsonLine(io, { ok: true, contractHash: manifest.contract_hash, roleCount: manifest.roles.length,
      skillCount: manifest.skills.length, localSkills, filter: { role: role ?? null }, roles: roleEntries })
    return 0
  }
  const lines = [`AST skills · contract ${manifest.contract_hash.slice(0, 12)}… · roles ${manifest.roles.length} · skills ${manifest.skills.length}`]
  for (const item of roleEntries) {
    if (role !== undefined) {
      lines.push(`${item.id} (${item.name})`)
      for (const [bucket, skills] of Object.entries(item.skills)) {
        lines.push(`  ${bucket}: ${skills.length > 0 ? skills.join(', ') : '(none)'}`)
      }
    } else {
      const s = item.skills
      lines.push(`- ${item.id} (${item.name}) · required=${s.required.length} · optional=${s.optional.length} · harness=${s.harness_specific.length} · external=${s.recommended_external.length}`)
    }
  }
  if (localSkills.length > 0) lines.push(`本地 skills（${localSkills.length}）：${localSkills.join(', ')}`)
  io.writeStdout(`${lines.join('\n')}\n`)
  return 0
}

export async function runSkills(argv: string[], deps: SkillsDeps = {}, io: SkillsIo = defaultIo): Promise<number> {
  const [sub, ...args] = argv
  if (!sub || argv.includes('--help') || argv.includes('-h')) {
    io.writeStdout(`${SKILLS_HELP}\n`)
    return 0
  }
  try {
    const { values: flags, positionals } = parseFlags(sub, args)
    if (flags.scope !== undefined && !['user', 'project'].includes(flags.scope)) invalid('--scope 只能是 user 或 project')
    const cwd = deps.cwd ?? process.cwd()
    const home = deps.home ?? homedir()
    const user = flags.scope === 'user'
    const workspace = user ? home : resolve(cwd, flags.workspace ?? '.')
    const prefix = user ? 'user:' : 'local:'
    const display = (id: string) => id.replace(/^local:/, prefix)
    const respond = (data: object, text: string): number => {
      if (flags.json) writeJsonLine(io, { ok: true, ...data })
      else io.writeStdout(`${text}\n`)
      return 0
    }
    if (!['list', 'add', 'remove', 'pin', 'unpin', 'restore', 'curate'].includes(sub)) invalid(`未知 skills 子命令：${sub}`)
    if (positionals.length !== (sub === 'list' || sub === 'curate' ? 0 : 1)) invalid(`运行 ast skills --help 查看 ${sub} 用法`)
    if (sub === 'list') {
      if (!flags.archived) return listSkills(cwd, home, flags, io)
      const records = readRegistry(workspace).maintenance?.records ?? {}
      const archived = Object.entries(records).filter(([, row]) => row.archivedAt !== undefined).map(([id]) => display(id))
      return respond({ archived }, archived.join('\n') || '暂无归档')
    }
    if (!user && existsSync(home) && existsSync(workspace) && realpathSync(workspace) === realpathSync(home)) {
      invalid('用户目录下操作技能请指定 --scope user')
    }
    if (sub === 'curate') {
      const report = curateSkills(workspace, loadSkillSettings(workspace, home, {}), flags.apply === true)
      const merged = report.merged.map(({ from, into }) => ({ from: display(from), into: display(into) }))
      const archived = report.archived.map(display)
      const stale = report.stale.map(display)
      return respond({ applied: !!flags.apply, merged, archived, stale }, [
        `${flags.apply ? '已整理' : '预览'} · 合并 ${merged.length} · 归档 ${archived.length} · 低频 ${stale.length}`,
        ...merged.map(({ from, into }) => `${from} → ${into}`), ...archived.map((id) => `归档 ${id}`), ...stale.map((id) => `低频 ${id}`),
      ].join('\n'))
    }
    const raw = positionals[0]!
    if (sub === 'add') {
      const name = addSkill(workspace, resolve(cwd, raw), flags)
      const path = `${user ? '~/' : ''}.ast/skills/${name}`
      return respond({ id: prefix + name, name, path, workspace }, `已添加本地 skill：${prefix}${name}（${path}）`)
    }
    const name = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw
    if (!LOCAL_SKILL_NAME_RE.test(name)) invalid(`skill 名称或作用域无效：${raw}`)
    const id = prefix + name
    if (sub === 'remove') {
      const destination = join(localSkillsRoot(workspace), name)
      if (!existsSync(destination)) invalid(`本地 skill 不存在：${id}`)
      changeLocalSkill(workspace, name, false, () => {
        rmSync(destination, { recursive: true })
        return true
      })
      return respond({ removed: id, name }, `已移除本地 skill：${id}`)
    }
    if (sub !== 'pin' && sub !== 'unpin' && sub !== 'restore') return invalid('未知技能操作')
    const row = setSkillState(workspace, name, sub)
    return respond({ id, pinned: row.pinned }, `${id} · ${sub === 'restore' ? '已恢复并锁定' : row.pinned ? '已锁定' : '已解锁'}`)
  } catch (error) {
    return emitCliError(error, argv.includes('--json'), io)
  }
}
