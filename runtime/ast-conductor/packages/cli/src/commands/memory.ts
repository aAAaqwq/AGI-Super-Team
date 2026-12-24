import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createConductor } from '@ast/conductor'
import type { MemoryReviewOptions } from '@ast/conductor'
import { createSqliteMemoryReviewService, type SqliteMemoryReviewHandle } from '@ast/conductor/memory-sqlite'
import { AST_ERROR_CODES, type RoutingDecision } from '@ast/contracts'
import { MockExecutor } from '@ast/executors/mock'
import { redactPersonalPath } from '../config.js'
import { CliError, emitCliError, messageOf, writeJsonLine } from '../errors.js'
import { formatMemoryReviewLines } from '../render/chat.js'
import { loadWorkspaceContext, resolveRunRoot, type WorkspaceContext } from '../workspace.js'

export const MEMORY_HELP = `Usage: ast memory review [options]

Review L3 candidate memories and canonical/vault diff proposals. Never applies
patches or writes canonical MEMORY.md / vault files.

Default store: <effective workspace>/.ast/memory/ast.sqlite (or project config
memory.l3Path, or --db <path>). A missing store is reported without creating files.

Options:
  --workspace <dir>   Project workspace (default: current directory)
  --manifest <path>   runtime-manifest path (default: generated/runtime-manifest.json)
  --db <path>         SQLite memory store path override
  --status <kind>     candidate (default) | verified | all
  --diff <memory-id>  Print a pure unified diff (never writes)
  --approve <id>      Record an approve decision (requires --reason; never writes)
  --reject <id>       Record a reject decision (requires --reason; never writes)
  --reason <text>     Mandatory review reason for --approve/--reject
  --reviewer <name>   Reviewer identity (default: human:cli)
  --target <path>     Override diff target path (agents/<role>/MEMORY.md or vault path)
  --json              Machine-readable JSON output (no ANSI)
  -h, --help          Show this help`

// CLI-local alias for the memory-layer code (kept out of @ast/contracts).
const AST_MEMORY_NOT_FOUND = 'AST_MEMORY_NOT_FOUND'
const AST_MEMORY_DECISION_INVALID = 'AST_MEMORY_DECISION_INVALID'
const DEFAULT_REVIEWER = 'human:cli'

export interface MemoryIo {
  writeStdout(text: string): void
  writeStderr(text: string): void
}

export interface MemoryDeps {
  readonly cwd?: string
  readonly home?: string
  readonly clock?: () => Date
  /** Test seam for a memory backend; CLI uses the SQLite store when unset. */
  readonly memory?: Parameters<typeof createConductor>[0]['memory']
}

const defaultIo: MemoryIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
}

interface ReviewFlags {
  workspace: string | undefined
  manifest: string | undefined
  db: string | undefined
  status: string | undefined
  diff: string | undefined
  approve: string | undefined
  reject: string | undefined
  reason: string | undefined
  reviewer: string | undefined
  target: string | undefined
  json: boolean
  help: boolean
}

function parseReviewFlags(argv: string[]): ReviewFlags {
  let values: {
    workspace?: string
    manifest?: string
    db?: string
    status?: string
    diff?: string
    approve?: string
    reject?: string
    reason?: string
    reviewer?: string
    target?: string
    json?: boolean
    help?: boolean
  }
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        workspace: { type: 'string' },
        manifest: { type: 'string' },
        db: { type: 'string' },
        status: { type: 'string' },
        diff: { type: 'string' },
        approve: { type: 'string' },
        reject: { type: 'string' },
        reason: { type: 'string' },
        reviewer: { type: 'string' },
        target: { type: 'string' },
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
    db: values.db,
    status: values.status,
    diff: values.diff,
    approve: values.approve,
    reject: values.reject,
    reason: values.reason,
    reviewer: values.reviewer,
    target: values.target,
    json: values.json === true,
    help: values.help === true,
  }
}

type MemoryAction = 'list' | 'diff' | 'approve' | 'reject'

function resolveAction(flags: ReviewFlags): MemoryAction {
  const actions: MemoryAction[] = []
  if (flags.diff !== undefined) actions.push('diff')
  if (flags.approve !== undefined) actions.push('approve')
  if (flags.reject !== undefined) actions.push('reject')
  if (actions.length > 1) {
    throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '--diff、--approve、--reject 只能指定一个')
  }
  const action = actions[0] ?? 'list'
  if (action === 'diff') {
    if (flags.diff === undefined || flags.diff.trim().length === 0) {
      throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '--diff 需要非空 memory-id')
    }
  }
  if (action === 'approve' || action === 'reject') {
    const id = action === 'approve' ? flags.approve : flags.reject
    if (id === undefined || id.trim().length === 0) {
      throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `--${action} 需要非空 memory-id`)
    }
    if (flags.reason === undefined || flags.reason.trim().length === 0) {
      throw new CliError(AST_MEMORY_DECISION_INVALID, `--${action} 必须提供非空的 --reason`)
    }
    if (flags.reviewer !== undefined && flags.reviewer.trim().length === 0) {
      throw new CliError(AST_MEMORY_DECISION_INVALID, '--reviewer 不能为空')
    }
  }
  return action
}

function resolveStatusFilter(status: string | undefined): NonNullable<MemoryReviewOptions['status']> {
  if (status === undefined) return 'candidate'
  if (status === 'all') return 'all'
  if (status === 'candidate' || status === 'verified') return status
  throw new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, '--status 仅支持 candidate、verified 或 all')
}

function resolveMemoryDbPath(
  context: WorkspaceContext,
  dbFlag: string | undefined,
): { path: string; display: string } {
  if (dbFlag !== undefined) {
    const path = resolve(context.cwd, dbFlag)
    return { path, display: redactPersonalPath(path, context.home) }
  }
  const configured = context.projectConfig?.memory?.l3Path
  if (configured !== undefined) {
    return { path: resolve(context.effectiveWorkspace, configured), display: configured }
  }
  return {
    path: join(context.effectiveWorkspace, '.ast', 'memory', 'ast.sqlite'),
    display: '.ast/memory/ast.sqlite',
  }
}

/** Read-only conductor facade so `ast memory review` exercises the Client API seam. */
export function memoryReviewConductor(context: WorkspaceContext, memory?: MemoryDeps['memory']) {
  const primary = context.manifest.hierarchy.coordinator
  const stubDecision: RoutingDecision = {
    schemaVersion: 1,
    intent: 'memory-review',
    primary,
    supporting: [],
    team_size: 1,
    escalation_reason: null,
    confidence: 1,
    assumption: null,
    policy_hash: context.manifest.sources.policy_hash,
  }
  return createConductor({
    manifest: context.manifest,
    executor: new MockExecutor(),
    runRoot: resolveRunRoot(context),
    router: { route: () => Promise.resolve(stubDecision) },
    ...(memory !== undefined ? { memory } : {}),
  })
}

async function runList(
  conductor: ReturnType<typeof memoryReviewConductor>,
  flags: ReviewFlags,
  io: MemoryIo,
): Promise<number> {
  const status = resolveStatusFilter(flags.status)
  const review = await conductor.memoryReview({ status, includeDiffs: false })
  if (flags.json) {
    writeJsonLine(io, { ok: true, implemented: review.implemented, candidates: review.candidates })
    return 0
  }
  const lines = ['记忆待审（review）', ...formatMemoryReviewLines(review)]
  io.writeStdout(`${lines.join('\n')}\n`)
  return 0
}

async function runDiff(
  conductor: ReturnType<typeof memoryReviewConductor>,
  flags: ReviewFlags,
  io: MemoryIo,
): Promise<number> {
  const memoryId = (flags.diff ?? '').trim()
  const proposal = await conductor.proposeDiff(memoryId, flags.target)
  if (flags.json) {
    writeJsonLine(io, {
      ok: true,
      memoryId,
      applied: false,
      written: false,
      diff: proposal.unified_diff,
      proposal,
    })
    return 0
  }
  if (proposal.unified_diff.length === 0) {
    io.writeStdout('（无 diff 变化；未写入任何文件）\n')
    return 0
  }
  io.writeStdout(proposal.unified_diff.endsWith('\n') ? proposal.unified_diff : `${proposal.unified_diff}\n`)
  return 0
}

async function runDecision(
  conductor: ReturnType<typeof memoryReviewConductor>,
  action: 'approve' | 'reject',
  flags: ReviewFlags,
  io: MemoryIo,
): Promise<number> {
  const memoryId = ((action === 'approve' ? flags.approve : flags.reject) ?? '').trim()
  const input = {
    reviewer: flags.reviewer === undefined ? DEFAULT_REVIEWER : flags.reviewer.trim(),
    reason: (flags.reason ?? '').trim(),
    ...(flags.target !== undefined ? { targetPath: flags.target } : {}),
  }
  const result =
    action === 'approve'
      ? await conductor.approveDiff(memoryId, input)
      : await conductor.rejectDiff(memoryId, input)
  if (flags.json) {
    writeJsonLine(io, {
      ok: true,
      memoryId,
      action: action === 'approve' ? 'approved' : 'rejected',
      applied: false,
      written: false,
      diff: result.diff,
      proposal: result.proposal,
      decision: result.decision,
      audit: result.audit,
    })
    return 0
  }
  const label = action === 'approve' ? '已批准' : '已拒绝'
  const lines = [
    `${label}记忆 diff（仅记录审计；未应用、未写入）`,
    `memory_id: ${memoryId}`,
    `proposal_id: ${result.decision.proposal_id}`,
    `target_path: ${result.decision.target_path}`,
    `applied: false`,
    `written: false`,
    `reviewer: ${result.decision.reviewer}`,
    `reason: ${result.decision.reason}`,
    `audit: ${result.audit !== null ? `${result.audit.action}#${result.audit.audit_id}` : '(none)'}`,
  ]
  if (result.proposal.unified_diff.length > 0) lines.push('diff:', result.proposal.unified_diff.trimEnd())
  io.writeStdout(`${lines.join('\n')}\n`)
  return 0
}

export async function runMemory(
  argv: string[],
  deps: MemoryDeps = {},
  io: MemoryIo = defaultIo,
): Promise<number> {
  const sub = argv[0]
  if (sub === undefined || sub === '--help' || sub === '-h') {
    io.writeStdout(`${MEMORY_HELP}\n`)
    return 0
  }
  if (sub !== 'review') {
    return emitCliError(
      new CliError(AST_ERROR_CODES.AST_SCHEMA_INVALID, `未知 memory 子命令：${sub}；运行 ast memory review --help 查看用法`),
      argv.includes('--json'),
      io,
    )
  }
  let json = argv.includes('--json')
  try {
    const flags = parseReviewFlags(argv.slice(1))
    json = flags.json
    if (flags.help) {
      io.writeStdout(`${MEMORY_HELP}\n`)
      return 0
    }
    const action = resolveAction(flags)
    const cwd = deps.cwd ?? process.cwd()
    const home = deps.home ?? homedir()
    const context = loadWorkspaceContext({
      cwd,
      home,
      ...(flags.workspace !== undefined ? { workspace: flags.workspace } : {}),
      ...(flags.manifest !== undefined ? { manifest: flags.manifest } : {}),
    })
    const db = resolveMemoryDbPath(context, flags.db)
    const injected = deps.memory
    if (injected === undefined && !existsSync(db.path)) {
      if (action === 'list') {
        if (flags.json) {
          writeJsonLine(io, { ok: true, implemented: false, candidates: [] })
        } else {
          io.writeStdout(`记忆库尚未创建：${db.display}\n待审候选记忆：0\n`)
        }
        return 0
      }
      throw new CliError(AST_MEMORY_NOT_FOUND, `记忆库不存在：${db.display}`, { path: db.display })
    }

    let handle: SqliteMemoryReviewHandle | undefined
    try {
      const memory =
        injected ??
        (() => {
          handle = createSqliteMemoryReviewService({
            dbPath: db.path,
            targetRoot: context.effectiveWorkspace,
            ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
          })
          return handle.service
        })()
      const conductor = memoryReviewConductor(context, memory)
      if (action === 'list') return await runList(conductor, flags, io)
      if (action === 'diff') return await runDiff(conductor, flags, io)
      return await runDecision(conductor, action, flags, io)
    } finally {
      handle?.close()
    }
  } catch (error) {
    return emitCliError(error, json, io)
  }
}
