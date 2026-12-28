import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  loadMcpServers,
  normalizeMcpServerEntry,
  renderMcpServersPatch,
} from '../packages/runtime-dsh/src/mcp-config.js'
import { runMcp } from '../packages/cli/src/commands/mcp.js'
import { executeSlashCommand } from '../packages/cli/src/commands/chat-commands.js'
import { validateRuntimeManifest } from '@ast/contracts'
import { readFileSync } from 'node:fs'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ast-mcp-test-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function runMcpCapture(argv: string[], deps: { cwd: string; home: string; env?: Record<string, string> }) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runMcp(argv, { cwd: deps.cwd, home: deps.home, env: deps.env ?? {} }, {
    writeStdout: (text) => stdout.push(text),
    writeStderr: (text) => stderr.push(text),
  })
  return { code, stdout: stdout.join(''), stderr: stderr.join('') }
}

describe('MCP config', () => {
  it('validates stdio/http entries and rejects plaintext secret values', () => {
    expect(normalizeMcpServerEntry('github', { transport: 'stdio', command: 'npx', args: ['-y', 'server'] })).toEqual({
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'server'],
    })
    expect(
      normalizeMcpServerEntry('github', {
        transport: 'stdio',
        command: 'npx',
        env: { GITHUB_TOKEN: '${credential:GITHUB_TOKEN}' },
      }),
    ).toMatchObject({ env: { GITHUB_TOKEN: '${credential:GITHUB_TOKEN}' } })
    expect(() =>
      normalizeMcpServerEntry('github', {
        transport: 'stdio',
        command: 'npx',
        env: { GITHUB_TOKEN: 'raw-secret-value' },
      }),
    ).toThrow(/明文密钥/)
    expect(() => normalizeMcpServerEntry('bad name', { transport: 'stdio', command: 'x' })).toThrow(/服务器名/)
    expect(() => normalizeMcpServerEntry('docs', { transport: 'streamable-http', url: 'ftp://x' })).toThrow(/http/)
  })

  it('merges user and project config files with project overriding, and renders a manager patch', () => {
    const home = tempDir()
    const workspace = tempDir()
    mkdirSync(join(home, '.ast'), { recursive: true })
    mkdirSync(join(workspace, '.ast'), { recursive: true })
    writeFileSync(
      join(home, '.ast', 'mcp.json'),
      JSON.stringify({ servers: { user: { transport: 'stdio', command: 'user-cmd' }, shared: { transport: 'stdio', command: 'a' } } }),
    )
    writeFileSync(
      join(workspace, '.ast', 'mcp.json'),
      JSON.stringify({ servers: { shared: { transport: 'streamable-http', url: 'https://mcp.example.com/mcp' } } }),
    )
    const loaded = loadMcpServers({ workspace, home, env: {} })
    expect(Object.keys(loaded.servers).sort()).toEqual(['shared', 'user'])
    expect(loaded.servers.shared?.transport).toBe('streamable-http')
    expect(loaded.origins.shared).toBe('.ast/mcp.json')
    expect(loaded.origins.user).toBe('~/.ast/mcp.json')
    const patch = renderMcpServersPatch(loaded.servers)
    expect(patch).toContain('id: "mcp-manager"')
    expect(patch).toContain('shared:')
    expect(patch).toContain('https://mcp.example.com/mcp')
  })

  it('adds, lists, and removes a server through ast mcp', async () => {
    const home = tempDir()
    const workspace = tempDir()
    const added = await runMcpCapture(
      ['add', 'fs', '--transport', 'stdio', '--command', 'npx', '--arg=-y', '--arg=@modelcontextprotocol/server-filesystem', '--arg=.', '--json'],
      { cwd: workspace, home },
    )
    expect(added.code, added.stderr).toBe(0)
    expect(JSON.parse(added.stdout)).toMatchObject({ ok: true, name: 'fs', transport: 'stdio', label: '.ast/mcp.json' })
    const listed = await runMcpCapture(['list', '--json'], { cwd: workspace, home })
    expect(JSON.parse(listed.stdout).servers.map((entry: any) => entry.name)).toEqual(['fs'])
    const removed = await runMcpCapture(['remove', 'fs', '--json'], { cwd: workspace, home })
    expect(removed.code, removed.stderr).toBe(0)
    const empty = await runMcpCapture(['list', '--json'], { cwd: workspace, home })
    expect(JSON.parse(empty.stdout).count).toBe(0)
  })

  it('/mcp in chat lists configured servers', async () => {
    const home = tempDir()
    const workspace = tempDir()
    await runMcpCapture(
      ['add', 'echo', '--transport', 'stdio', '--command', 'node', '--arg=/tmp/echo-server.mjs'],
      { cwd: workspace, home },
    )
    const manifest = validateRuntimeManifest(
      JSON.parse(readFileSync(new URL('../packages/contracts/generated/runtime-manifest.json', import.meta.url), 'utf8')),
    )
    const session = {
      schemaVersion: 1 as const,
      id: 'chat-mcp-test',
      createdAt: '2026-12-27T00:00:00.000Z',
      updatedAt: '2026-12-27T00:00:00.000Z',
      mode: 'live' as const,
      messages: [],
      runs: [],
      approvals: [],
      events: [],
    }
    const result = await executeSlashCommand('/mcp', {
      session,
      conductor: { getReceipt: async () => null, memoryReview: async () => ({ implemented: false, candidates: [] }) } as any,
      manifest,
      workspace,
      configWorkspace: workspace,
      home,
      env: {},
    })
    expect(result?.kind).toBe('info')
    expect(result?.text).toContain('MCP 服务器（1）')
    expect(result?.text).toContain('echo · stdio · node /tmp/echo-server.mjs · .ast/mcp.json')
  })
})
