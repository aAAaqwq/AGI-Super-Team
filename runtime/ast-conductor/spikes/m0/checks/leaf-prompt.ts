/**
 * M0 check ⑤: does a leaf expert invoked by C-suite via dsh `subagent`
 * (agentPreset=ast-…) receive the ast-host `buildRolePrompt` system section
 * (including the team block)?
 *
 * Three cases, all with the mock LLM:
 *   A. canonical leaf ast-pe (present in the manifest): hook fires on child.
 *   B. specialist ast-frontend-developer with today's manifest: role cannot be
 *      resolved; child pre-step fails and no team section is injected.
 *   C. same specialist with a temp manifest that includes the role: hook fires
 *      once the manifest/preset know about the specialist.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  makeSessionId,
  newWorkspace,
  readJsonl,
  spawnDshProcess,
  writeAstHostPatch,
  writeMockPluginPatch,
  writePresetOverridePatch,
  writeHostPatch,
  yamlDump,
  type CheckOutcome,
  type ProbeEnv,
} from '../lib.js'

interface LeafScenarioResult {
  readonly ok: boolean
  readonly childRequested: boolean
  readonly childSystem: string
  readonly childTools: string[]
  readonly rootSystem: string
  readonly parentToolText: string
  readonly evidence: any[]
  readonly sessionId: string
  readonly childSessionId: string | null
}

function customLeafPresetConfig(leafPresetId: string, personaMarker: string): Record<string, any> {
  return {
    id: leafPresetId,
    name: `Probe ${leafPresetId}`,
    description: 'M0 temporary leaf preset',
    order: 999,
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: personaMarker } },
      {
        id: 'skill-filesystem',
        name: '@deepseek-ai/dsh-skill-filesystem',
        config: { includeDefaultRoots: false, customSkillDirs: [], watch: false },
      },
      { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
    ],
  }
}

function addManifestRole(ws: { manifestPath: string }, roleId: string): void {
  const manifest = JSON.parse(readFileSync(ws.manifestPath, 'utf8'))
  const template = manifest.roles.find((role: any) => role.id === 'pe')
  if (template === undefined) throw new Error('manifest template role pe missing')
  const added = {
    ...template,
    id: roleId,
    name: '前端开发者 (M0 temp)',
    focus: '前端组件实现、状态管理、响应式布局与可访问性。',
    trigger: '需要 React、Vue 或现代 Web 前端实现时调用。',
    outputs: ['前端实现方案或代码', '组件状态说明', '前端测试与性能检查'],
    boundary: '只负责前端实现，不替代视觉设计、后端架构或总体交付。',
    do_not_use_when: '任务核心是视觉设计或后端接口架构。',
    origin: 'canonical',
  }
  manifest.roles.push(added)
  if (!manifest.roster.ids.includes(roleId)) manifest.roster.ids.push(roleId)
  writeFileSync(ws.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

async function runLeafScenario(
  env: ProbeEnv,
  tag: string,
  options: { leafPresetId: string; leafPersonaMarker: string; addRoleToManifest: boolean },
): Promise<LeafScenarioResult> {
  const ws = newWorkspace(env, `c5-${tag}`)
  if (options.addRoleToManifest) addManifestRole(ws, options.leafPresetId.replace(/^ast-/, ''))
  const evidenceFile = join(ws.root, 'ast-evidence.jsonl')
  const { patchPath: mockPatch, logFile } = writeMockPluginPatch(env.yaml, ws, {
    mode: 'tool-call',
    toolCall: {
      name: 'subagent',
      arguments: {
        description: `m0 leaf probe ${tag}`,
        prompt: 'leaf work',
        agent_preset: options.leafPresetId,
      },
      whenSystemIncludes: 'AST 角色边界（cto）',
    },
    afterToolResultText: 'parent-after-leaf',
    defaultText: 'leaf-echo',
  })
  const ctoPresetPatch = writePresetOverridePatch(
    env.yaml,
    ws,
    'cto',
    (config) => {
      const row = (config.plugins ?? []).find((plugin: any) => plugin.id === 'tool-subagent')
      if (row === undefined) throw new Error('cto preset has no tool-subagent row')
      row.config = {
        ...(row.config ?? {}),
        agentPreset: options.leafPresetId,
        allowedAgentPresets: [options.leafPresetId],
      }
    },
    `cto-allows-${tag}`,
  )
  const hostPatch = writeAstHostPatch(
    env.yaml,
    ws,
    { declaredTools: ['skill', 'subagent'], evidenceFile },
    `host-${tag}`,
  )
  const defaultCtoPatch = writeHostPatch(
    env.yaml,
    ws,
    [{ id: 'agent-preset-registry', config: { default: 'ast-cto' } }],
    `default-cto-${tag}`,
  )
  const patches = [mockPatch, ctoPresetPatch, hostPatch, defaultCtoPatch]
  if (options.leafPresetId !== 'ast-pe') {
    const presetInsertPath = join(ws.root, `leaf-preset-${tag}.patch.yml`)
    writeFileSync(
      presetInsertPath,
      yamlDump(env.yaml, [
        {
          insert: [
            {
              id: `preset-${options.leafPresetId}`,
              name: '@deepseek-ai/dsh-agent-preset',
              config: customLeafPresetConfig(options.leafPresetId, options.leafPersonaMarker),
            },
          ],
        },
      ]),
      'utf8',
    )
    patches.push(presetInsertPath)
  }

  const sessionId = makeSessionId('cto', `leaf-${tag}`)
  const proc = spawnDshProcess({ dsh: env.dsh, ws, patches })
  try {
    await proc.initialize()
    const turn = await proc.prompt(sessionId, 'ask leaf to do work')
    const requests = readJsonl(logFile).filter((entry) => entry.event === 'request')
    const rootRequest = requests.find((entry) => entry.sessionId === sessionId)
    const childRequests = requests.filter((entry) => entry.sessionId !== sessionId)
    const childRequest =
      childRequests.find((entry) => String(entry.systemText ?? '').includes(options.leafPersonaMarker)) ??
      childRequests.find((entry) => String(entry.systemText ?? '').includes('AST 角色边界（pe）')) ??
      childRequests[0]
    const parentLast = requests.at(-1)
    const parentToolText: string = (parentLast?.toolTexts ?? []).join('\n')
    const evidence = readJsonl(evidenceFile)
    await proc.shutdown()
    return {
      ok: true,
      childRequested: childRequest !== undefined,
      childSystem: childRequest?.systemText ?? '',
      childTools: childRequest?.toolNames ?? [],
      rootSystem: rootRequest?.systemText ?? '',
      parentToolText,
      evidence,
      sessionId,
      childSessionId: childRequest?.sessionId ?? null,
    }
  } finally {
    await proc.close()
  }
}

function hasTeamBlock(systemText: string): boolean {
  return systemText.includes('团队认知') || systemText.includes('核心团队')
}

export async function runLeafPromptCheck(env: ProbeEnv): Promise<CheckOutcome> {
  const evidence: string[] = []
  const notes: string[] = []
  let canonicalOk = false
  let specialistToday: LeafScenarioResult | undefined
  let specialistWithManifest: LeafScenarioResult | undefined
  try {
    const pe = await runLeafScenario(env, 'pe', {
      leafPresetId: 'ast-pe',
      leafPersonaMarker: 'PE (Linus Torvalds)',
      addRoleToManifest: false,
    })
    const peHasBoundary = pe.childSystem.includes('AST 角色边界（pe）')
    const peHasTeam = hasTeamBlock(pe.childSystem)
    const pePromptReg = pe.evidence.find(
      (entry) => entry.type === 'prompt-registered' && entry.role === 'pe',
    )
    evidence.push(
      `[A canonical leaf ast-pe via CTO subagent] childRequested=${pe.childRequested} childSession=${pe.childSessionId} childSystemHasRoleBoundary=${peHasBoundary} childSystemHasTeamBlock=${peHasTeam} promptRegisteredForPe=${pePromptReg !== undefined} childTools=${JSON.stringify(pe.childTools)}`,
    )
    canonicalOk = pe.childRequested && peHasBoundary && peHasTeam && pePromptReg !== undefined

    specialistToday = await runLeafScenario(env, 'fe-current', {
      leafPresetId: 'ast-frontend-developer',
      leafPersonaMarker: 'FRONTEND_DEVELOPER_PERSONA_MARKER',
      addRoleToManifest: false,
    })
    const todayHasBoundary = specialistToday.childSystem.includes('AST 角色边界（frontend-developer）')
    const todayHasTeam = hasTeamBlock(specialistToday.childSystem)
    const unknownErrors = specialistToday.evidence.filter(
      (entry) => entry.type === 'hook-error' && entry.code === 'AST_UNKNOWN_ROLE',
    )
    const firstUnknown = unknownErrors[0]
    evidence.push(
      `[B specialist ast-frontend-developer, stock manifest] childRequested=${specialistToday.childRequested} childSystemHasRoleBoundary=${todayHasBoundary} childSystemHasTeamBlock=${todayHasTeam} AST_UNKNOWN_ROLE hookErrors=${unknownErrors.length} firstError=${JSON.stringify(String(firstUnknown?.message ?? '').slice(0, 120))} parentToolText=${JSON.stringify(specialistToday.parentToolText.slice(0, 200))}`,
    )

    specialistWithManifest = await runLeafScenario(env, 'fe-manifest', {
      leafPresetId: 'ast-frontend-developer',
      leafPersonaMarker: 'FRONTEND_DEVELOPER_PERSONA_MARKER',
      addRoleToManifest: true,
    })
    const withHasBoundary = specialistWithManifest.childSystem.includes('AST 角色边界（frontend-developer）')
    const withHasTeam = hasTeamBlock(specialistWithManifest.childSystem)
    const fePromptReg = specialistWithManifest.evidence.find(
      (entry) => entry.type === 'prompt-registered' && entry.role === 'frontend-developer',
    )
    evidence.push(
      `[C specialist with temp manifest role] childRequested=${specialistWithManifest.childRequested} childSystemHasRoleBoundary=${withHasBoundary} childSystemHasTeamBlock=${withHasTeam} promptRegisteredForFrontend=${fePromptReg !== undefined} childTools=${JSON.stringify(specialistWithManifest.childTools)}`,
    )

    const specialistOk = withHasBoundary && withHasTeam && fePromptReg !== undefined
    const status: CheckOutcome['status'] = canonicalOk && specialistOk && !todayHasBoundary ? 'partial' : canonicalOk && specialistOk ? 'pass' : 'fail'
    notes.push(
      'dsh subagent children do go through Host plugin agent/created + buildRolePrompt (canonical leaf ast-pe proved). Today specialists such as frontend-developer have no manifest role or preset, so M1 must add them to the manifest/role resolution and generate their presets; then the same hook injects the team block.',
    )
    return {
      id: '5',
      name: 'leaf experts invoked via C-suite subagent receive buildRolePrompt/team section',
      status,
      evidence,
      notes,
    }
  } catch (error) {
    notes.push(`error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    return {
      id: '5',
      name: 'leaf experts invoked via C-suite subagent receive buildRolePrompt/team section',
      status: 'fail',
      evidence,
      notes,
    }
  }
}
