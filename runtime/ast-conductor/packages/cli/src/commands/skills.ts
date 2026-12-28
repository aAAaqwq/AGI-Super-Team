import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { AST_ERROR_CODES } from '@ast/contracts'
import { enabledLocalSkillIds, listLocalSkillIds, localSkillsConfigPath } from '@ast/runtime-dsh/skill-provider'
import { CliError, emitCliError, messageOf, writeJsonLine } from '../errors.js'
import { loadWorkspaceContext } from '../workspace.js'

export const SKILLS_HELP = `Usage: ast skills <list|add|remove> [options]

List roles and their allowed skill whitelists from the effective runtime manifest
(canonical + workspace .ast overlay), and manage project-local skills.

Subcommands:
  list [--workspace <dir>] [--manifest <path>] [--role <id>] [--json]
  add <dir|SKILL.md> [--name <id>] [--workspace <dir>] [--force] [--json]
  remove <id> [--workspace <dir>] [--json]

Local skills live in <workspace>/.ast/skills/<id>/SKILL.md and are available to
every role on the next chat turn.

Options:
  --workspace <dir>  Project workspace (default: current directory)
  --manifest <path>  runtime-manifest path (default: generated/runtime-manifest.json)
  --role <id>        Show the full whitelist for one role
  --force            Overwrite an existing local skill on add
  --json             Machine-readable JSON output (no ANSI)
  -h, --help         Show this help`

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

interface ListFlags {
  workspace: string | undefined
  manifest: string | undefined
  role: string | undefined
  json: boolean
  help: boolean
}

function parseListFlags(argv: string[]): ListFlags {
  let values: { workspace?: string; manifest?: string; role?: string; json?: boolean; help?: boolean }
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        workspace: { type: 'string' },
        manifest: { type: 'string' },
        role: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    })
    values = parsed.values as typeof values
  } catch (error) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `参数错误：${messageOf(error)}`)
  }
  return {
    workspace: values.workspace,
    manifest: values.manifest,
    role: values.role,
    json: values.json === true,
    help: values.help === true,
  }
}

const LOCAL_SKILL_NAME_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/

function localSkillsRoot(workspace: string): string {
  return join(resolve(workspace), '.ast', 'skills')
}

function writeEnabledLocalSkills(workspace: string, ids: readonly string[]): void {
  const path = localSkillsConfigPath(resolve(workspace))
  mkdirSync(dirname(path), { recursive: true })
  const unique = [...new Set(ids)].sort()
  writeFileSync(path, `${JSON.stringify({ enabled: unique }, null, 2)}\n`, 'utf8')
}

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

function runSkillsAdd(
  argv: string[],
  deps: SkillsDeps,
  io: SkillsIo,
): number {
  let parsed: { values: Record<string, unknown>; positionals: string[] }
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        workspace: { type: 'string' },
        name: { type: 'string' },
        force: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: true,
    })
  } catch (error) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `参数错误：${messageOf(error)}`)
  }
  const json = parsed.values.json === true
  if (parsed.values.help === true) {
    io.writeStdout(`${SKILLS_HELP}\n`)
    return 0
  }
  const sourceRaw = parsed.positionals[0]
  if (sourceRaw === undefined || parsed.positionals.length !== 1) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '用法：ast skills add <dir|SKILL.md> [--name <id>] [--force]')
  }
  const cwd = deps.cwd ?? process.cwd()
  const workspace = resolve(cwd, typeof parsed.values.workspace === 'string' ? parsed.values.workspace : '.')
  const source = resolve(cwd, sourceRaw)
  if (!existsSync(source)) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `来源路径不存在：${sourceRaw}`)
  }
  const sourceStat = statSync(source)
  if (sourceStat.isDirectory() && !existsSync(join(source, 'SKILL.md'))) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `目录里没有 SKILL.md：${sourceRaw}`)
  }
  if (!sourceStat.isDirectory() && sourceStat.isFile() && basename(source) !== 'SKILL.md') {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '只能添加包含 SKILL.md 的目录或 SKILL.md 文件')
  }
  const skillFile = sourceStat.isDirectory() ? join(source, 'SKILL.md') : source
  const markdown = readFileSync(skillFile, 'utf8')
  const rawName =
    typeof parsed.values.name === 'string' && parsed.values.name.trim().length > 0
      ? parsed.values.name.trim()
      : (parseSkillName(markdown) ?? basename(sourceStat.isDirectory() ? source : dirname(source))).toLowerCase()
  const name = rawName.replace(/^local:/, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!LOCAL_SKILL_NAME_RE.test(name)) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `skill 名称无效：${rawName}；用 --name <id> 指定 kebab-case 名称`)
  }
  const root = localSkillsRoot(workspace)
  const destination = join(root, name)
  if (existsSync(destination) && parsed.values.force !== true) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `本地 skill 已存在：local:${name}；加 --force 覆盖`)
  }
  mkdirSync(root, { recursive: true })
  if (existsSync(destination)) rmSync(destination, { recursive: true, force: true })
  if (sourceStat.isDirectory()) {
    cpSync(source, destination, { recursive: true })
  } else {
    mkdirSync(destination, { recursive: true })
    cpSync(source, join(destination, 'SKILL.md'))
  }
  const enabled = enabledLocalSkillIds(workspace).filter((id) => id !== `local:${name}`)
  writeEnabledLocalSkills(workspace, [...enabled, `local:${name}`])
  const relative = `.ast/skills/${name}`
  if (json) {
    writeJsonLine(io, { ok: true, id: `local:${name}`, name, path: relative, workspace })
    return 0
  }
  io.writeStdout(`已添加本地 skill：local:${name}（${relative}）；下一轮对话对所有角色可用\n`)
  return 0
}

function runSkillsRemove(argv: string[], deps: SkillsDeps, io: SkillsIo): number {
  let parsed: { values: Record<string, unknown>; positionals: string[] }
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        workspace: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: true,
    })
  } catch (error) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `参数错误：${messageOf(error)}`)
  }
  const json = parsed.values.json === true
  if (parsed.values.help === true) {
    io.writeStdout(`${SKILLS_HELP}\n`)
    return 0
  }
  const raw = parsed.positionals[0]
  if (raw === undefined || parsed.positionals.length !== 1) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '用法：ast skills remove <name>')
  }
  const name = raw.replace(/^local:/, '')
  if (!LOCAL_SKILL_NAME_RE.test(name)) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `skill 名称无效：${raw}`)
  }
  const cwd = deps.cwd ?? process.cwd()
  const workspace = resolve(cwd, typeof parsed.values.workspace === 'string' ? parsed.values.workspace : '.')
  const destination = join(localSkillsRoot(workspace), name)
  if (!existsSync(destination)) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `本地 skill 不存在：local:${name}`)
  }
  rmSync(destination, { recursive: true, force: true })
  writeEnabledLocalSkills(
    workspace,
    enabledLocalSkillIds(workspace).filter((id) => id !== `local:${name}`),
  )
  if (json) {
    writeJsonLine(io, { ok: true, removed: `local:${name}`, name })
    return 0
  }
  io.writeStdout(`已移除本地 skill：local:${name}\n`)
  return 0
}

export async function runSkills(
  argv: string[],
  deps: SkillsDeps = {},
  io: SkillsIo = defaultIo,
): Promise<number> {
  const sub = argv[0]
  if (sub === undefined || sub === '--help' || sub === '-h') {
    io.writeStdout(`${SKILLS_HELP}\n`)
    return 0
  }
  const jsonFlag = argv.includes('--json')
  try {
    if (sub === 'add') return runSkillsAdd(argv.slice(1), deps, io)
    if (sub === 'remove') return runSkillsRemove(argv.slice(1), deps, io)
    if (sub !== 'list') {
      return emitCliError(
        new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `未知 skills 子命令：${sub}；运行 ast skills --help 查看用法`),
        jsonFlag,
        io,
      )
    }
    let json = argv.includes('--json')
    const flags = parseListFlags(argv.slice(1))
    json = flags.json
    if (flags.help) {
      io.writeStdout(`${SKILLS_HELP}\n`)
      return 0
    }
    const cwd = deps.cwd ?? process.cwd()
    const home = deps.home ?? homedir()
    const context = loadWorkspaceContext({
      cwd,
      home,
      ...(flags.workspace !== undefined ? { workspace: flags.workspace } : {}),
      ...(flags.manifest !== undefined ? { manifest: flags.manifest } : {}),
    })
    const manifest = context.manifest
    const localSkills = listLocalSkillIds(context.effectiveWorkspace)
    let roles = manifest.roles
    if (flags.role !== undefined) {
      const wanted = flags.role.trim()
      roles = manifest.roles.filter((role) => role.id === wanted)
      if (roles.length === 0) {
        throw new CliError(AST_ERROR_CODES.AST_UNKNOWN_ROLE, `未知角色：${wanted}`, { role: wanted })
      }
    }
    const roleEntries = roles.map((role) => ({
      id: role.id,
      name: role.name,
      skills: {
        required: [...role.skills.required],
        optional: [...role.skills.optional],
        harness_specific: [...role.skills.harness_specific],
        recommended_external: [...role.skills.recommended_external],
      },
    }))
    if (flags.json) {
      writeJsonLine(io, {
        ok: true,
        contractHash: manifest.contract_hash,
        roleCount: manifest.roles.length,
        skillCount: manifest.skills.length,
        localSkills,
        filter: { role: flags.role ?? null },
        roles: roleEntries,
      })
      return 0
    }
    const lines: string[] = [
      `AST skills · contract ${manifest.contract_hash.slice(0, 12)}… · roles ${manifest.roles.length} · skills ${manifest.skills.length}`,
    ]
    if (flags.role !== undefined) {
      for (const role of roleEntries) {
        lines.push(`${role.id} (${role.name})`)
        for (const [bucket, skills] of Object.entries(role.skills)) {
          lines.push(`  ${bucket}: ${skills.length > 0 ? skills.join(', ') : '(none)'}`)
        }
      }
    } else {
      for (const role of roleEntries) {
        lines.push(
          `- ${role.id} (${role.name}) · required=${role.skills.required.length} · optional=${role.skills.optional.length} · harness=${role.skills.harness_specific.length} · external=${role.skills.recommended_external.length}`,
        )
      }
    }
    if (localSkills.length > 0) {
      lines.push(`本地 skills（${localSkills.length}，所有角色可用）：${localSkills.join(', ')}`)
    }
    io.writeStdout(`${lines.join('\n')}\n`)
    return 0
  } catch (error) {
    return emitCliError(error, jsonFlag, io)
  }
}
