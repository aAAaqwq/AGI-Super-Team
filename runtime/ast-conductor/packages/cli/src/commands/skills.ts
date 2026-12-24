import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { AST_ERROR_CODES } from '@ast/contracts'
import { CliError, emitCliError, messageOf, writeJsonLine } from '../errors.js'
import { loadWorkspaceContext } from '../workspace.js'

export const SKILLS_HELP = `Usage: ast skills list [options]

List roles and their allowed skill whitelists from the effective runtime manifest
(canonical + workspace .ast overlay).

Options:
  --workspace <dir>  Project workspace (default: current directory)
  --manifest <path>  runtime-manifest path (default: generated/runtime-manifest.json)
  --role <id>        Show the full whitelist for one role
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
  if (sub !== 'list') {
    return emitCliError(
      new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `未知 skills 子命令：${sub}；运行 ast skills list --help 查看用法`),
      argv.includes('--json'),
      io,
    )
  }
  let json = argv.includes('--json')
  try {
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
    io.writeStdout(`${lines.join('\n')}\n`)
    return 0
  } catch (error) {
    return emitCliError(error, json, io)
  }
}
