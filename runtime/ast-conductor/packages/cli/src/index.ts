#!/usr/bin/env tsx
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runConfig, runConfigure } from './commands/config.js'
import { runDoctor } from './commands/doctor.js'
import { runMemory } from './commands/memory.js'
import { runReceipts } from './commands/receipts.js'
import { runRun } from './commands/run.js'
import { runSessions } from './commands/sessions.js'
import { runSkills } from './commands/skills.js'
import { runMcp } from './commands/mcp.js'
import { runVersion } from './commands/version.js'
import { runUpdate } from './commands/update.js'
import { CLI_ERROR_CODES } from './codes.js'
import { formatErrorLine } from './errors.js'

export const CLI_USAGE = `ast — AST Agent CLI

Usage:
  ast chat [--workspace <dir>] [--kit <id>] [--mock] [--resume [session-id]]
           [--mock-approval <action>] [--approval-timeout-ms <ms>]
           [--timeout-ms <ms>] [--manifest <path>] [--runs-dir <dir>]
           [--sessions-dir <dir>]
  ast sessions list [--workspace <dir>] [--sessions-dir <dir>] [--json]
  ast sessions show <session-id> [--workspace <dir>] [--sessions-dir <dir>] [--json]
  ast run "<goal>" [--workspace <dir>] [--kit <id>] [--mock] [--json]
                   [--timeout-ms <ms>] [--manifest <path>] [--runs-dir <dir>]
  ast receipts show <run-id> [--workspace <dir>] [--runs-dir <dir>] [--json]
  ast memory review [--workspace <dir>] [--manifest <path>] [--json]
  ast skills list|add|remove|pin|unpin|curate|restore ... [--scope user|project] [--json]
  ast mcp list|add|remove ... [--workspace <dir>] [--json]
  ast config [<subcommand>] [--scope user|project|local] [--workspace <dir>] [--json]
  ast configure [--scope user|project] [--workspace <dir>] [--json]
  ast doctor [--json] [--strict] [--init-profile]
  ast update [--check] [--json]
  ast version [--json]
  ast --help

Commands:
  chat       Interactive Ink chat: streaming, delegation lines, slash commands,
             session resume, human approval for irreversible actions
  sessions   List or preview local chat sessions (ast sessions list|show)
  run        One-shot run: CEO chatTurn -> delegations -> receipt
  receipts   Show a persisted run receipt (ast receipts show <run-id>)
  memory     List candidate memories awaiting review (Phase E seam)
  skills     List, add, protect, curate or restore user and project skills
  mcp        List/add/remove MCP servers (~/.ast/mcp.json or .ast/mcp.json)
  config     Model config: guided setup, list/show, get, set, unset, patch, file,
             schema, validate (writes ~/.ast/config.json or project .ast/config.json)
  configure  Guided model config setup (alias: ast config with no subcommand)
  doctor     Read-only check: Node, runtime-manifest, dsh, model config, profile
  update     Check npm for a newer ast-conductor and install it globally
  version    Print CLI/Node versions and pinned dsh version

Run "ast <command> --help" for command options.`

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const first = argv[0]
  if (first === undefined || first === '--help' || first === '-h') {
    process.stdout.write(`${CLI_USAGE}\n`)
    return 0
  }
  if (first === '--version' || first === '-v') {
    return runVersion(argv.slice(1))
  }
  if (first === 'chat') {
    const { runChat } = await import('./commands/chat.js')
    return runChat(argv.slice(1))
  }
  if (first === 'sessions') {
    return runSessions(argv.slice(1))
  }
  if (first === 'run') {
    return runRun(argv.slice(1))
  }
  if (first === 'receipts') {
    return runReceipts(argv.slice(1))
  }
  if (first === 'memory') {
    return runMemory(argv.slice(1))
  }
  if (first === 'skills') {
    return runSkills(argv.slice(1))
  }
  if (first === 'mcp') {
    return runMcp(argv.slice(1))
  }
  if (first === 'config') {
    return runConfig(argv.slice(1))
  }
  if (first === 'configure') {
    return runConfigure(argv.slice(1))
  }
  if (first === 'doctor') {
    return runDoctor(argv.slice(1))
  }
  if (first === 'update') {
    return runUpdate(argv.slice(1))
  }
  if (first === 'version') {
    return runVersion(argv.slice(1))
  }
  process.stderr.write(
    `未知命令：${first} [${CLI_ERROR_CODES.AST_UNKNOWN_COMMAND}]\n运行 ast --help 查看可用命令\n`,
  )
  return 1
}

function isEntrypoint(): boolean {
  const arg = process.argv[1]
  if (arg === undefined) return false
  try {
    return realpathSync(resolve(arg)) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntrypoint()) {
  main().then(
    (code) => {
      process.exitCode = code
    },
    (error: unknown) => {
      process.stderr.write(`${formatErrorLine(error)}\n`)
      process.exitCode = 1
    },
  )
}
