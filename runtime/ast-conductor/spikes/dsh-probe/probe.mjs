#!/usr/bin/env node
/**
 * T0.1 dsh 0.3.0-rc.4 API spike probe.
 *
 * What it proves, all inside an isolated temp DSH_HOME / workspace (never the
 * user's ~/.dsh, never a real model or network call):
 *   1. profile creation from a shipped template + layer order + boot/dump
 *   2. SDK JSON-RPC handshake and whether the wire carries a preset choice
 *   3. Cordis hook events fire with the documented payloads; deny/ask work
 *   4. a custom skill provider can be registered per agent and filters the
 *      model-visible catalog; SKILL.md body loads only on `skill` tool use
 *   5. subagent preset selection, allowed-preset whitelist, depth cap, and the
 *      per-session `agentPresets.select()` fallback in one process
 *
 * Usage:
 *   node probe.mjs [--keep]
 *
 * Environment:
 *   DSH_PROBE_APP   directory containing node_modules/@deepseek-ai/dsh@0.3.0-rc.4
 *                   (default: <os.tmpdir()>/ast-dsh-probe-app; installed on demand)
 *   DSH_PROBE_KEEP  set to 1 to keep the temp run directory on success
 *
 * Zero dependencies outside Node built-ins. The probe itself expects the dsh
 * packages it installs/packs in DSH_PROBE_APP.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';

const DSH_VERSION = '0.3.0-rc.4';
const APP_DIR = process.env.DSH_PROBE_APP || join(tmpdir(), 'ast-dsh-probe-app');
const KEEP = process.argv.includes('--keep') || process.env.DSH_PROBE_KEEP === '1';

const checks = [];
const warnings = [];
function check(id, ok, detail = '') {
  const pass = Boolean(ok);
  checks.push({ id, ok: pass, detail: String(detail).slice(0, 400) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? `  :: ${String(detail).replace(/\s+/g, ' ').slice(0, 240)}` : ''}`);
}
function extractDecl(source, pattern) {
  const m = new RegExp(pattern).exec(source);
  if (!m) return '';
  const rest = source.slice(m.index);
  const end = rest.search(/\n\s*\n|\nexport /);
  return end === -1 ? rest : rest.slice(0, end);
}
function readText(path) { return readFileSync(path, 'utf8'); }
function pkgPath(name, rel = '') { return join(APP_DIR, 'node_modules', '@deepseek-ai', name, rel); }
function extractBlock(source, startPattern) {
  const re = new RegExp(`${startPattern}\\s*\\{`);
  const m = re.exec(source);
  if (!m) return '';
  let depth = 0;
  for (let i = m.index + m[0].length - 1; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') { depth--; if (depth === 0) return source.slice(m.index, i + 1); }
  }
  return '';
}

function ensureDshInstalled() {
  const dshPkg = pkgPath('dsh', 'package.json');
  if (!existsSync(dshPkg)) {
    console.log(`[probe] @deepseek-ai/dsh@${DSH_VERSION} not found in ${APP_DIR}; installing (one-time, ~2 min) ...`);
    mkdirSync(APP_DIR, { recursive: true });
    const r = spawnSync('npm', ['install', `@deepseek-ai/dsh@${DSH_VERSION}`, '--ignore-scripts', '--no-audit', '--no-fund', '--engine-strict=false'], {
      cwd: APP_DIR, encoding: 'utf8', timeout: 600000,
    });
    if (r.status !== 0) throw new Error(`npm install failed: ${r.stderr || r.stdout}`);
  }
  const pkg = JSON.parse(readText(dshPkg));
  if (pkg.version !== DSH_VERSION) {
    throw new Error(`expected @deepseek-ai/dsh@${DSH_VERSION} in ${APP_DIR}, found ${pkg.version}; set DSH_PROBE_APP to a matching install`);
  }
  return { binPath: pkgPath('dsh', 'lib/bin.js'), pkg };
}

// ---------------------------------------------------------------------------
// Probe plugin (written into the temp run dir; not part of the repo)
// ---------------------------------------------------------------------------

// NOTE: this template intentionally avoids backticks and ${} so it can live in
// a plain template literal.
const PLUGIN_SOURCE = `import { appendFileSync } from 'node:fs';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const name = 'ast-dsh-probe';
export const inject = ['skills', 'tools', 'systemPrompt', 'llm', 'subagents'];

function summarizeOptions(options) {
  const textOf = (blocks) => (Array.isArray(blocks) ? blocks : []).map((b) => {
    if (!b || typeof b !== 'object') return '';
    if (b.type === 'text') return b.text;
    if (b.type === 'reasoning') return '[reasoning]';
    if (b.type === 'tool-call') {
      const args = typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments);
      return '[tool-call ' + b.name + ' ' + args + ']';
    }
    return '[' + b.type + ']';
  }).join('\\n');
  return {
    provider: options.provider,
    model: options.model,
    sessionId: options.sessionId === undefined ? null : String(options.sessionId),
    toolNames: (options.tools ?? []).map((t) => t.name),
    messageCount: options.messages.length,
    messages: options.messages.map((m) => ({
      role: m.role,
      sourceKind: m.source?.kind ?? null,
      content: textOf(m.content),
    })),
  };
}

export function apply(ctx, config = {}) {
  const logFile = config.logFile;
  const log = (event, data = {}) => appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), event, ...data }) + '\\n');

  log('plugin-apply', {
    services: {
      skills: Boolean(ctx.skills),
      tools: Boolean(ctx.tools),
      systemPrompt: Boolean(ctx.systemPrompt),
      llm: Boolean(ctx.llm),
      subagents: Boolean(ctx.subagents),
      agentPresets: Boolean(ctx.get('agentPresets')),
    },
  });

  const skillsByRole = {
    alpha: { name: 'alpha-only-skill', description: 'Alpha-only probe skill', body: '# alpha\\nALPHA_SKILL_BODY_MARKER' },
    beta: { name: 'beta-only-skill', description: 'Beta-only probe skill', body: '# beta\\nBETA_SKILL_BODY_MARKER' },
  };
  const roleOf = (id) => (/beta/i.test(String(id)) ? 'beta' : 'alpha');

  const makeProvider = (role) => ({
    name: 'ast-probe-' + role,
    async list(options) {
      log('skill-provider-list', { role, cwd: options.cwd ?? null, optionKeys: Object.keys(options) });
      const s = skillsByRole[role];
      return [{
        name: s.name,
        description: s.description,
        invocation: { modelInvocable: true, userInvocable: false },
        source: 'custom',
        provider: 'ast-probe-' + role,
        rank: 10,
        locator: { role },
        metadata: {},
      }];
    },
    async get(candidate) {
      log('skill-provider-get', { role, requested: candidate.name });
      const s = skillsByRole[candidate.locator?.role ?? role];
      if (!s || s.name !== candidate.name) return undefined;
      return {
        name: s.name,
        description: s.description,
        invocation: { modelInvocable: true, userInvocable: false },
        source: 'custom',
        provider: 'ast-probe-' + role,
        content: s.body,
        metadata: {},
      };
    },
  });

  ctx.skills.registerProvider(() => ({
    name: 'ast-probe-global',
    async list() {
      log('skill-provider-list', { role: 'global' });
      return [{
        name: 'global-only-skill',
        description: 'Global probe skill',
        invocation: { modelInvocable: true, userInvocable: false },
        source: 'custom',
        provider: 'ast-probe-global',
        rank: 20,
        locator: {},
        metadata: {},
      }];
    },
    async get(candidate) {
      if (candidate.name !== 'global-only-skill') return undefined;
      log('skill-provider-get', { role: 'global', requested: candidate.name });
      return {
        name: 'global-only-skill',
        description: 'Global probe skill',
        invocation: { modelInvocable: true, userInvocable: false },
        source: 'custom',
        provider: 'ast-probe-global',
        content: 'GLOBAL_SKILL_BODY_MARKER',
        metadata: {},
      };
    },
  }));
  log('global-skill-provider-registered');

  const registerTool = (name, description, parameters, execute) => ctx.tools.register(defineTool({
    name,
    description,
    parameters,
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute,
  }));
  registerTool('probe_echo', 'Echo a probe string.', { text: { type: 'string', required: true, description: 'text to echo' } }, async (args, exec) => {
    log('tool-execute', { tool: 'probe_echo', agent: String(exec.agent?.id ?? ''), args });
    return 'echo:' + args.text;
  });
  registerTool('probe_deny', 'Probe tool that policy denies.', {}, async () => {
    log('tool-execute', { tool: 'probe_deny', unexpected: true });
    return 'should-not-run';
  });
  registerTool('probe_ask', 'Probe tool that asks for approval.', {}, async () => {
    log('tool-execute', { tool: 'probe_ask', unexpected: true });
    return 'should-not-run';
  });
  log('tools-registered');

  ctx.systemPrompt.section({ name: 'ast:probe', order: 700, text: 'AST_PROBE_SYSTEM_SECTION' });
  ctx.systemPrompt.context({ name: 'ast:probe:context', order: 700, text: 'AST_PROBE_CONTEXT_MARKER' });
  log('system-prompt-registered');

  class MockAdapter extends LlmAdapter {
    async *stream(options) {
      log('llm-request', summarizeOptions(options));
      const hasToolResult = options.messages.some((m) => m.role === 'tool');
      const systemText = options.messages
        .filter((m) => m.role === 'system')
        .map((m) => (m.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('\\n'))
        .join('\\n');
      const presetMode = systemText.includes('LEAD_PERSONA_MARKER') ? 'lead'
        : systemText.includes('LEAF_PERSONA_MARKER') ? 'leaf' : null;
      if (!hasToolResult) {
        const role = roleOf(options.sessionId ?? '');
        const skillName = presetMode === 'lead' ? 'lead-only-skill'
          : presetMode === 'leaf' ? 'leaf-only-skill'
          : skillsByRole[role].name;
        const calls = presetMode === null
          ? [
            { id: 'call_skill', name: 'skill', args: { name: skillName } },
            { id: 'call_echo', name: 'probe_echo', args: { text: 'hello-' + role } },
            { id: 'call_deny', name: 'probe_deny', args: {} },
            { id: 'call_ask', name: 'probe_ask', args: {} },
          ]
          : presetMode === 'lead'
            ? [
              { id: 'call_skill', name: 'skill', args: { name: skillName } },
              { id: 'call_subagent', name: 'subagent', args: { description: 'delegate probe', prompt: 'do leaf work' } },
              { id: 'call_subagent_bad', name: 'subagent', args: { description: 'bad preset probe', prompt: 'should be rejected', agent_preset: 'standard' } },
            ]
            : [
              { id: 'call_skill', name: 'skill', args: { name: skillName } },
              { id: 'call_subagent', name: 'subagent', args: { description: 'delegate probe', prompt: 'do leaf work' } },
            ];
        for (let i = 0; i < calls.length; i++) {
          const call = calls[i];
          const argsJson = JSON.stringify(call.args);
          yield { type: 'block-start', index: i, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: i, id: call.id, name: call.name, argumentsDelta: argsJson };
          yield { type: 'block-end', index: i, block: { type: 'tool-call', id: call.id, name: call.name, arguments: argsJson } };
        }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      const text = presetMode === 'lead' ? 'lead-done'
        : presetMode === 'leaf' ? 'leaf-done'
        : 'probe-done:' + String(options.sessionId ?? '');
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 3 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  const adapterHandle = ctx.llm.registerAdapter(['ast-mock'], new MockAdapter());
  ctx.effect(() => () => { try { adapterHandle.dispose?.(); } catch {} }, 'ast-probe mock adapter');
  log('mock-adapter-registered', { handleKeys: Object.keys(adapterHandle ?? {}) });

  ctx.on('agent/created', async ({ agent, source }) => {
    log('hook:agent/created', { agent: String(agent.id), source });
    const presets = ctx.get('agentPresets');
    if (presets !== undefined && /select-beta/.test(String(agent.id))) {
      try {
        const selected = await presets.select(agent, 'ast-leaf');
        log('agent-preset-select', { agent: String(agent.id), selected });
      } catch (error) {
        log('agent-preset-select-error', { agent: String(agent.id), message: String(error?.stack ?? error) });
      }
    }
    const role = roleOf(agent.id);
    try {
      const agentSkills = agent.ctx.get('skills');
      agentSkills.registerProvider(() => makeProvider(role));
      log('agent-skill-provider-registered', { agent: String(agent.id), role });
    } catch (error) {
      log('agent-skill-provider-error', { agent: String(agent.id), message: String(error?.stack ?? error) });
    }
  });

  ctx.on('agent/pre-step', async (payload, next) => {
    log('hook:agent/pre-step', {
      agent: String(payload.agent.id),
      turn: payload.turn,
      step: payload.step,
      messageCount: payload.messages.length,
      modelSelection: payload.modelSelection,
      payloadKeys: Object.keys(payload),
    });
    return next();
  });

  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    log('hook:system-prompt/assemble', {
      sectionNames: assembly.sections.map((s) => s.name),
      contextCount: assembly.contexts.length,
      contextKeys: Object.keys(context),
      scopePresent: context.scope !== undefined,
      sessionPresent: Boolean(context.session),
    });
    return next();
  });

  ctx.on('tools/pre-execute', async (exec, next) => {
    log('hook:tools/pre-execute', {
      tool: exec.name,
      agent: String(exec.agent?.id ?? ''),
      args: exec.arguments,
      payloadKeys: Object.keys(exec),
    });
    if (exec.name === 'probe_deny') {
      return { kind: 'deny', reason: 'AST_POLICY_DENIED: probe deny', info: { name: 'ProbePolicy', code: 'AST_POLICY_DENIED' } };
    }
    if (exec.name === 'probe_ask') return { kind: 'ask', reason: 'probe ask requires approval' };
    return next();
  });

  ctx.on('tools/post-execute', async (exec, result, next) => {
    log('hook:tools/post-execute', {
      tool: exec.name,
      agent: String(exec.agent?.id ?? ''),
      resultKeys: Object.keys(result ?? {}),
      result,
    });
    return next();
  });

  ctx.on('agent/turn-stopping', (payload) => {
    log('hook:agent/turn-stopping', {
      agent: String(payload.agent.id),
      turn: payload.turn,
      payloadKeys: Object.keys(payload),
    });
  });
}
`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function envFor(home, agentsHome) {
  return {
    ...process.env,
    DSH_HOME: home,
    DSH_AGENTS_HOME: agentsHome,
    DSH_TELEMETRY_DISABLED: '1',
  };
}

function runDshSync(binPath, args, { home, agentsHome, cwd }) {
  const r = spawnSync(process.execPath, [binPath, ...args], {
    cwd, env: envFor(home, agentsHome), encoding: 'utf8', timeout: 60000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function readEvents(file) {
  if (!existsSync(file)) return [];
  return readText(file).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function runSdkScenario({ binPath, profile, home, agentsHome, cwd, prompts }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [binPath, '--profile', profile], {
      cwd, env: envFor(home, agentsHome), stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    let stdoutLines = 0;
    const notifications = [];
    const pending = new Map();
    let nextId = 1;
    const exited = new Promise((res) => child.once('exit', (code, signal) => res({ code, signal })));
    child.stderr.on('data', (d) => { stderr += String(d); });
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      stdoutLines++;
      if (msg.id !== undefined && pending.has(msg.id)) {
        const waiter = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error)));
        else waiter.resolve(msg.result);
      } else if (msg.method) {
        notifications.push(msg.method);
      }
    });
    const rpc = (method, params, timeoutMs = 25000) => new Promise((resolveRpc, rejectRpc) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectRpc(new Error(`timeout waiting for ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve: resolveRpc, reject: rejectRpc, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

    (async () => {
      try {
        const init = await rpc('initialize', { cwd, provider: 'ast-mock', model: 'mock-1' }, 20000);
        const waits = [];
        for (const prompt of prompts) {
          await rpc('session/prompt', {
            sessionId: prompt.sessionId,
            contentBlocks: [{ type: 'text', text: prompt.text }],
          }, 15000);
          waits.push(await rpc('session/wait', { sessionId: prompt.sessionId }, 45000));
        }
        await rpc('shutdown', {}, 10000);
        const exit = await Promise.race([
          exited,
          new Promise((res) => setTimeout(() => res({ code: null, signal: 'timeout' }), 6000)),
        ]);
        if (exit.code === null) { try { child.kill('SIGKILL'); } catch {} }
        resolve({ init, waits, notifications, stderr, stdoutLines, exit });
      } catch (error) {
        try { child.kill('SIGKILL'); } catch {}
        resolve({ error: String(error?.stack ?? error), notifications, stderr, stdoutLines });
      } finally {
        rl.close();
      }
    })();
  });
}

function requestText(req) {
  return req.messages.map((m) => `${m.role}:${m.sourceKind ?? ''}:${m.content}`).join('\n');
}
function catalogText(req) {
  return req.messages.filter((m) => m.sourceKind === 'skill-catalog').map((m) => m.content).join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const { binPath, pkg } = ensureDshInstalled();
  const runRoot = mkdtempSync(join(tmpdir(), 'ast-dsh-probe-'));

  console.log(`[probe] dsh ${DSH_VERSION} at ${APP_DIR}`);
  console.log(`[probe] node ${process.version}, run dir ${runRoot}`);

  // ---- Q1: version, engines, profile creation, layer order ------------------
  check('Q1.version', pkg.version === DSH_VERSION, pkg.version);
  const enginesNode = pkg.engines?.node ?? '(none)';
  check('Q1.engines.recorded', typeof pkg.engines?.node === 'string', `engines.node=${enginesNode}; local node=${process.version}`);
  const [nMajor, nMinor, nPatch] = process.version.replace(/^v/, '').split('.').map(Number);
  const nodeSatisfies = (nMajor === 24 && (nMinor > 22 || (nMinor === 22 && nPatch >= 3)))
    || (nMajor === 26 && (nMinor > 13 || (nMinor === 13 && nPatch >= 1)))
    || nMajor > 26;
  if (nodeSatisfies) {
    check('Q1.engines.satisfied-now', true, `engines.node=${enginesNode}; local node=${process.version}`);
  } else {
    warnings.push(`engines.node=${enginesNode} is not satisfied by local node=${process.version}; 0.3.0-rc.4 still booted in this probe`);
    console.log(`WARN  Q1.engines.satisfied-now  :: engines.node=${enginesNode}; local node=${process.version}`);
  }
  console.log(`[probe] NOTE engines.node=${enginesNode} vs local node=${process.version} (satisfied=${nodeSatisfies})`);

  const bundlesSrc = readText(pkgPath('dsh-official-bundles', 'src/bundles.ts'));
  check('Q1.template.sdk', /sdk:\s*\{\s*bundles:\s*\[\s*'@deepseek-ai\/dsh-base',\s*'@deepseek-ai\/dsh-sdk-app'\s*\]/.test(bundlesSrc));
  check('Q1.template.sdk-preset', /'sdk-preset':\s*\{\s*bundles:\s*\[\s*'@deepseek-ai\/dsh-base',\s*'@deepseek-ai\/dsh-sdk-app',\s*'@deepseek-ai\/dsh-sdk-preset'\s*\]/.test(bundlesSrc));
  const bootSrc = readText(pkgPath('dsh', 'src/profile-boot.ts')).replace(/[\s*]+/g, ' ');
  check('Q1.layer-order', /bundle layers in `dsh\.profile\.bundles` order/.test(bootSrc)
    && /home-level user layer/.test(bootSrc)
    && /--patch` overlays/.test(bootSrc));

  // Isolated SDK-profile home.
  const sdkHome = join(runRoot, 'sdk-home');
  const sdkAgents = join(runRoot, 'agents');
  const sdkWs = join(runRoot, 'sdk-ws');
  const pluginDir = join(runRoot, 'plugin');
  const sdkEvents = join(runRoot, 'sdk-events.jsonl');
  mkdirSync(sdkHome, { recursive: true });
  mkdirSync(sdkAgents, { recursive: true });
  mkdirSync(sdkWs, { recursive: true });
  mkdirSync(pluginDir, { recursive: true });
  symlinkSync(join(APP_DIR, 'node_modules'), join(pluginDir, 'node_modules'), 'dir');
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'ast-dsh-probe-plugin', private: true, type: 'module', main: 'index.mjs' }, null, 2));
  const pluginIndex = join(pluginDir, 'index.mjs');
  writeFileSync(pluginIndex, PLUGIN_SOURCE);

  const created = runDshSync(binPath, ['--profile', 'ast-conductor', '--from-default-profile', 'sdk', '--dump-default-config'], {
    home: sdkHome, agentsHome: sdkAgents, cwd: sdkWs,
  });
  check('Q1.profile.create', created.status === 0 && existsSync(join(sdkHome, 'profiles', 'ast-conductor', 'package.json')), `exit=${created.status} ${created.stderr.slice(0, 120)}`);
  const profileDir = join(sdkHome, 'profiles', 'ast-conductor');
  const profilePkg = JSON.parse(readText(join(profileDir, 'package.json')));
  check('Q1.profile.bundles-order', JSON.stringify(profilePkg.dsh?.profile?.bundles) === JSON.stringify(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app']), JSON.stringify(profilePkg.dsh?.profile?.bundles));
  check('Q1.profile.files', ['package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-workspace.yaml'].every((f) => existsSync(join(profileDir, f))));
  const initialPatch = readText(join(profileDir, 'cordis.patch.yml'));
  check('Q1.profile.initial-patch-empty', /\n\[\]\s*$/.test(initialPatch));
  check('Q1.profile.root-empty', /\n\[\]\s*$/.test(readText(join(profileDir, 'cordis.yml'))));
  check('Q1.profile.dump-layers', created.stdout.includes('# == @deepseek-ai/dsh-base, patched by @deepseek-ai/dsh-sdk-app') && created.stdout.includes('@deepseek-ai/dsh-skill-filesystem'));

  // Add the probe plugin through the profile's own cordis.patch.yml.
  writeFileSync(join(profileDir, 'cordis.patch.yml'), [
    '# T0.1 probe patch layer (isolated profile)',
    '- insert:',
    '    - id: ast-probe',
    `      name: ${pluginIndex}`,
    '      config:',
    `        logFile: ${sdkEvents}`,
    '',
  ].join('\n'));
  const dumped = runDshSync(binPath, ['--profile', 'ast-conductor', '--dump-config'], { home: sdkHome, agentsHome: sdkAgents, cwd: sdkWs });
  check('Q1.profile.patch-resolves', dumped.status === 0 && dumped.stdout.includes('id: ast-probe') && dumped.stdout.includes(`name: file://${pluginIndex}`), `exit=${dumped.status}`);
  check('Q1.profile.dump-scoped', dumped.stdout.includes('@deepseek-ai/dsh-sdk-jsonrpc-server'));

  // Optional comparison with the currently installed global dsh (read-only).
  const localPkgPath = join(homedir(), '.local', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
  if (existsSync(localPkgPath)) {
    const localPkg = JSON.parse(readText(localPkgPath));
    console.log(`[probe] NOTE local ~/.local dsh version=${localPkg.version}, engines=${JSON.stringify(localPkg.engines ?? null)}`);
  }

  // ---- Static API facts ----------------------------------------------------
  const protocolTypes = readText(pkgPath('dsh-sdk-protocol', 'src/types.ts'));
  const initParams = extractBlock(protocolTypes, 'export interface InitializeParams');
  const promptParams = extractBlock(protocolTypes, 'export interface SessionPromptParams');
  const queryParams = extractBlock(protocolTypes, 'export interface SessionQueryParams');
  check('Q2.initialize.no-preset', initParams.length > 0 && !/preset/i.test(initParams), initParams.replace(/\s+/g, ' ').slice(0, 160));
  check('Q2.session-prompt.no-preset', promptParams.length > 0 && !/preset/i.test(promptParams) && !/preset/i.test(queryParams));
  check('Q2.initialize.fields', ['cwd', 'provider', 'model', 'reasoningEffort', 'maxTokens', 'approvalRequests', 'capabilities'].every((f) => initParams.includes(f)));
  const serverSrc = readText(pkgPath('dsh-sdk-jsonrpc-server', 'src/server.ts'));
  check('Q2.server.default-preset', serverSrc.includes('const createdPreset = presets === undefined || resume ? undefined : (await presets.resolve()).id'));
  check('Q2.server.methods', ['initialize', 'session/prompt', 'session/query', 'session/resume', 'session/wait', 'shutdown'].every((m) => serverSrc.includes(`'${m}'`) || serverSrc.includes(`case '${m}'`)));
  const sdkPresetReadme = readText(pkgPath('dsh-sdk-preset', 'README.md'));
  check('Q2.sdk-preset.one-default', sdkPresetReadme.includes('The SDK protocol carries no preset choice; every Session a process creates mounts the registry default') || sdkPresetReadme.includes('SDK protocol carries no preset choice; every Session a process creates mounts the registry default'));

  // Q3 hook source signatures.
  const agentTypes = readText(pkgPath('dsh-agent', 'src/runtime-types.ts'));
  const preStepType = extractDecl(agentTypes, 'export type PreStepDecision');
  check('Q3.source.agent-hooks', agentTypes.includes("'agent/pre-step'") && agentTypes.includes("'agent/turn-stopping'") && agentTypes.includes("'agent/created'"));
  check('Q3.source.pre-step-decision', /kind:\s*'reject'/.test(preStepType) && /kind:\s*'enter'/.test(preStepType) && preStepType.includes('messages: UserMessage[]'));
  const toolEvents = readText(pkgPath('dsh-tools', 'src/events.ts'));
  const toolContracts = readText(pkgPath('dsh-tools', 'src/contracts.ts'));
  const preToolType = extractDecl(toolContracts, 'export type PreToolDecision');
  const postToolType = extractDecl(toolContracts, 'export type PostToolDecision');
  check('Q3.source.tool-hooks', toolEvents.includes("'tools/pre-execute'") && toolEvents.includes("'tools/post-execute'"));
  check('Q3.source.pre-tool-decision', ['allow', 'deny', 'cancel', 'ask'].every((k) => preToolType.includes(`'${k}'`)) && preToolType.includes('info?: ToolErrorInfo'));
  check('Q3.source.post-tool-decision', postToolType.includes("'accept'") && postToolType.includes("'block'") && postToolType.includes('additionalContexts'));
  const sysPromptSrc = readText(pkgPath('dsh-system-prompt', 'src/index.ts'));
  check('Q3.source.system-prompt-hook', sysPromptSrc.includes("'system-prompt/assemble'") && sysPromptSrc.includes('section(section: PromptSection)') && sysPromptSrc.includes('context(context: PromptContext)'));
  const dshArch = readText(pkgPath('dsh', 'docs/architecture.md'));
  check('Q3.docs.turn-stopping-serial', dshArch.includes('`agent/turn-stopping` is serial and has no `next()`'));

  // Q4 skill provider source.
  const skillSrc = readText(pkgPath('dsh-skill', 'src/index.ts'));
  const lookupType = extractBlock(skillSrc, 'export interface SkillLookupOptions');
  const lookupFields = lookupType.replace(/\/\*[\s\S]*?\*\//g, '');
  check('Q4.source.provider-iface', skillSrc.includes('export interface SkillProvider {') && skillSrc.includes('list: (options: SkillLookupOptions)') && skillSrc.includes('get: (candidate: SkillCandidate, options: SkillLookupOptions)'));
  check('Q4.source.register-provider', skillSrc.includes('registerProvider(create: (control: SkillProviderControl) => SkillProvider)'));
  check('Q4.source.lookup-no-agent', lookupFields.includes('cwd?:') && lookupFields.includes('host?:') && lookupFields.includes('signal?:') && !/scope|agent/i.test(lookupFields), 'providers receive SkillLookupOptions (cwd/host/signal) only');
  const toolSkillSrc = readText(pkgPath('dsh-tool-skill', 'src/index.ts'));
  check('Q4.source.catalog-scoped-to-agent', toolSkillSrc.includes('scope: agent'));
  const skillsDoc = readText(pkgPath('dsh', 'docs/subsystems/skills.md'));
  check('Q4.docs.scope-layers', skillsDoc.includes('provider names are unique per layer') && skillsDoc.includes('nearest layer'));

  // Q5 subagent source.
  const subagentTypes = readText(pkgPath('dsh-subagent', 'src/types.ts'));
  const caps = extractBlock(subagentTypes, 'export interface SubagentCapabilities');
  const providerIface = extractBlock(subagentTypes, 'export interface SubagentProvider');
  check('Q5.source.capabilities', ['agentOptions', 'agentPreset', 'outputSchema', 'depthLimit'].every((f) => caps.includes(`${f}: boolean`)));
  check('Q5.source.provider-interface', providerIface.includes('readonly capabilities: SubagentCapabilities'));
  const spawnSrc = readText(pkgPath('dsh-subagent-spawn-in-process', 'src/index.ts'));
  check('Q5.source.spawn-capabilities', /agentPreset:\s*true/.test(spawnSrc) && /depthLimit:\s*true/.test(spawnSrc));
  const subagentSrc = readText(pkgPath('dsh-subagent', 'src/index.ts'));
  check('Q5.source.limits', /maxDepth:.*\.default\(1\)/.test(subagentSrc) && /maxActiveSubagents:.*\.default\(8\)/.test(subagentSrc));
  const toolSubagentSrc = readText(pkgPath('dsh-tool-subagent', 'src/index.ts'));
  check('Q5.source.tool-config', ['agentPreset:', 'allowedAgentPresets:', 'maxDepth:'].every((k) => toolSubagentSrc.includes(k)));
  const presetSel = readText(pkgPath('dsh-tool-subagent', 'src/preset-selection.ts'));
  check('Q5.source.preset-allowlist', presetSel.includes('PRESET_NOT_ALLOWED') && presetSel.includes('PRESET_SELECTION_DISABLED'));

  // ---- Runtime A: sdk profile (hooks, skills, tools) -----------------------
  console.log('\n[probe] runtime A: sdk profile, two role sessions ...');
  const runA = await runSdkScenario({
    binPath, profile: 'ast-conductor', home: sdkHome, agentsHome: sdkAgents, cwd: sdkWs,
    prompts: [
      { sessionId: 'role-alpha-1', text: 'hello alpha' },
      { sessionId: 'role-beta-1', text: 'hello beta' },
    ],
  });
  check('runtimeA.no-error', !runA.error && runA.init?.serverInfo?.name === 'deepseek-harness-sdk-runtime', runA.error ?? JSON.stringify(runA.init?.serverInfo));
  check('runtimeA.clean-exit', runA.exit?.code === 0, JSON.stringify(runA.exit));
  check('runtimeA.notifications', (runA.notifications ?? []).filter((m) => m === 'session.event').length > 0, `count=${(runA.notifications ?? []).length}`);
  const evA = readEvents(sdkEvents);
  const countA = (name) => evA.filter((e) => e.event === name).length;
  const applyA = evA.find((e) => e.event === 'plugin-apply');
  check('runtimeA.plugin-services', applyA?.services?.skills && applyA?.services?.tools && applyA?.services?.systemPrompt && applyA?.services?.llm && applyA?.services?.subagents && applyA?.services?.agentPresets === false, JSON.stringify(applyA?.services));
  check('runtimeA.hooks.pre-step', countA('hook:agent/pre-step') >= 4);
  const preStepA = evA.find((e) => e.event === 'hook:agent/pre-step');
  check('runtimeA.hooks.pre-step-payload', ['agent', 'messages', 'turn', 'step', 'signal', 'modelSelection'].every((k) => preStepA?.payloadKeys?.includes(k)), JSON.stringify(preStepA?.payloadKeys));
  check('runtimeA.hooks.system-prompt', countA('hook:system-prompt/assemble') >= 4);
  const sysHookA = evA.find((e) => e.event === 'hook:system-prompt/assemble');
  check('runtimeA.hooks.system-prompt-payload', sysHookA?.sectionNames?.includes('ast:probe') && sysHookA?.scopePresent === true && sysHookA?.sessionPresent === true);
  check('runtimeA.hooks.tools-pre', countA('hook:tools/pre-execute') === 8);
  check('runtimeA.hooks.tools-post', countA('hook:tools/post-execute') === 8);
  check('runtimeA.hooks.turn-stopping', countA('hook:agent/turn-stopping') >= 2);
  const stopA = evA.find((e) => e.event === 'hook:agent/turn-stopping');
  check('runtimeA.hooks.turn-stopping-payload', ['agent', 'turn', 'signal'].every((k) => stopA?.payloadKeys?.includes(k)), JSON.stringify(stopA?.payloadKeys));
  check('runtimeA.agent-created', ['role-alpha-1', 'role-beta-1'].every((id) => evA.some((e) => e.event === 'hook:agent/created' && e.agent === id)));
  check('runtimeA.agent-skill-provider', ['role-alpha-1', 'role-beta-1'].every((id) => evA.some((e) => e.event === 'agent-skill-provider-registered' && e.agent === id)) && !evA.some((e) => e.event === 'agent-skill-provider-error'));

  for (const [sid, role, other] of [['role-alpha-1', 'alpha', 'beta'], ['role-beta-1', 'beta', 'alpha']]) {
    const reqs = evA.filter((e) => e.event === 'llm-request' && e.sessionId === sid);
    check(`runtimeA.${role}.two-steps`, reqs.length >= 2, `requests=${reqs.length}`);
    const first = reqs[0];
    const second = reqs.find((r) => r.messages.some((m) => m.role === 'tool'));
    const catalog = first ? catalogText(first) : '';
    check(`runtimeA.${role}.catalog-includes-own`, catalog.includes(`${role}-only-skill`) && catalog.includes('global-only-skill'));
    check(`runtimeA.${role}.catalog-excludes-other`, !catalog.includes(`${other}-only-skill`));
    const sysReq = first?.messages.find((m) => m.sourceKind === 'system-prompt');
    const ctxReq = first?.messages.find((m) => m.sourceKind === 'runtime-context');
    check(`runtimeA.${role}.system-prompt-injected`, Boolean(sysReq?.content?.includes('AST_PROBE_SYSTEM_SECTION')));
    check(`runtimeA.${role}.prompt-context-injected`, Boolean(ctxReq?.content?.includes('AST_PROBE_CONTEXT_MARKER')));
    const tools = (second?.messages ?? []).filter((m) => m.role === 'tool').map((m) => m.content).join('\n');
    check(`runtimeA.${role}.skill-body-on-demand`, tools.includes(`<skill_content name="${role}-only-skill">`) && tools.includes(`${role.toUpperCase()}_SKILL_BODY_MARKER`));
    check(`runtimeA.${role}.tool-allow`, tools.includes(`echo:hello-${role}`));
    check(`runtimeA.${role}.tool-deny`, tools.includes('AST_POLICY_DENIED: probe deny'));
    check(`runtimeA.${role}.tool-ask-fails-closed`, tools.includes('requires approval') && tools.includes('no approval channel is available'));
  }
  const getsA = evA.filter((e) => e.event === 'skill-provider-get').map((e) => `${e.role}:${e.requested}`).sort();
  check('runtimeA.skill-load-lazy', JSON.stringify(getsA) === JSON.stringify(['alpha:alpha-only-skill', 'beta:beta-only-skill']), JSON.stringify(getsA));
  const execsA = evA.filter((e) => e.event === 'tool-execute');
  check('runtimeA.tool-execute', execsA.length === 2 && execsA.every((e) => e.tool === 'probe_echo' && !e.unexpected));
  const postDeny = evA.find((e) => e.event === 'hook:tools/post-execute' && e.tool === 'probe_deny');
  const postAsk = evA.find((e) => e.event === 'hook:tools/post-execute' && e.tool === 'probe_ask');
  check('runtimeA.deny-code', postDeny?.result?.error?.info?.code === 'AST_POLICY_DENIED', JSON.stringify(postDeny?.result?.error?.info));
  check('runtimeA.ask-code', postAsk?.result?.error?.info?.code === 'APPROVAL_UNAVAILABLE', JSON.stringify(postAsk?.result?.error?.info));

  // ---- Runtime B: sdk-preset profile (presets, subagent, depth, select) ----
  console.log('\n[probe] runtime B: sdk-preset profile, lead/leaf presets + subagent ...');
  const presetHome = join(runRoot, 'preset-home');
  const presetWs = join(runRoot, 'preset-ws');
  const presetEvents = join(runRoot, 'preset-events.jsonl');
  const leadSkills = join(runRoot, 'lead-skills');
  const leafSkills = join(runRoot, 'leaf-skills');
  mkdirSync(presetHome, { recursive: true });
  mkdirSync(presetWs, { recursive: true });
  mkdirSync(join(leadSkills, 'lead-only'), { recursive: true });
  mkdirSync(join(leafSkills, 'leaf-only'), { recursive: true });
  writeFileSync(join(leadSkills, 'lead-only', 'SKILL.md'), '---\nname: lead-only-skill\ndescription: Lead-only filesystem probe skill\n---\n# lead skill\nLEAD_SKILL_BODY_MARKER\n');
  writeFileSync(join(leafSkills, 'leaf-only', 'SKILL.md'), '---\nname: leaf-only-skill\ndescription: Leaf-only filesystem probe skill\n---\n# leaf skill\nLEAF_SKILL_BODY_MARKER\n');

  const createdB = runDshSync(binPath, ['--profile', 'ast-preset', '--from-default-profile', 'sdk-preset', '--dump-default-config'], {
    home: presetHome, agentsHome: sdkAgents, cwd: presetWs,
  });
  check('Q1.profile.sdk-preset-create', createdB.status === 0 && existsSync(join(presetHome, 'profiles', 'ast-preset', 'package.json')), `exit=${createdB.status}`);
  const presetDir = join(presetHome, 'profiles', 'ast-preset');
  const presetPkg = JSON.parse(readText(join(presetDir, 'package.json')));
  check('Q1.profile.sdk-preset-bundles', JSON.stringify(presetPkg.dsh?.profile?.bundles) === JSON.stringify(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', '@deepseek-ai/dsh-sdk-preset']), JSON.stringify(presetPkg.dsh?.profile?.bundles));

  writeFileSync(join(presetDir, 'cordis.patch.yml'), `# T0.1 probe preset patch (isolated profile)
- id: agent-preset-registry
  config:
    default: ast-lead
- insert:
    - id: ast-probe-host
      name: ${pluginIndex}
      config:
        logFile: ${presetEvents}
    - id: preset-ast-lead
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: ast-lead
        order: 10
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: LEAD_PERSONA_MARKER
          - id: skill-filesystem
            name: '@deepseek-ai/dsh-skill-filesystem'
            config:
              includeDefaultRoots: false
              customSkillDirs:
                - ${leadSkills}
              watch: false
          - id: tool-skill
            name: '@deepseek-ai/dsh-tool-skill'
          - id: tool-subagent
            name: '@deepseek-ai/dsh-tool-subagent'
            config:
              provider: spawn
              toolName: subagent
              agentPreset: ast-leaf
              allowedAgentPresets:
                - ast-leaf
              maxDepth: 1
    - id: preset-ast-leaf
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: ast-leaf
        order: 20
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: LEAF_PERSONA_MARKER
          - id: skill-filesystem
            name: '@deepseek-ai/dsh-skill-filesystem'
            config:
              includeDefaultRoots: false
              customSkillDirs:
                - ${leafSkills}
              watch: false
          - id: tool-skill
            name: '@deepseek-ai/dsh-tool-skill'
          - id: tool-subagent
            name: '@deepseek-ai/dsh-tool-subagent'
            config:
              provider: spawn
              toolName: subagent
              maxDepth: 0
`);
  const runB = await runSdkScenario({
    binPath, profile: 'ast-preset', home: presetHome, agentsHome: sdkAgents, cwd: presetWs,
    prompts: [
      { sessionId: 'role-lead-1', text: 'lead task' },
      { sessionId: 'select-beta-1', text: 'select leaf task' },
    ],
  });
  check('runtimeB.no-error', !runB.error && runB.init?.serverInfo?.name === 'deepseek-harness-sdk-runtime', runB.error ?? '');
  check('runtimeB.clean-exit', runB.exit?.code === 0, JSON.stringify(runB.exit));
  const evB = readEvents(presetEvents);
  const applyB = evB.find((e) => e.event === 'plugin-apply');
  check('runtimeB.agentPresets-service', applyB?.services?.agentPresets === true);
  const leadReqs = evB.filter((e) => e.event === 'llm-request' && e.sessionId === 'role-lead-1');
  const leadFirst = leadReqs[0];
  const leadSys = leadFirst?.messages.find((m) => m.sourceKind === 'system-prompt')?.content ?? '';
  const leadCatalog = leadFirst ? catalogText(leadFirst) : '';
  check('runtimeB.lead-default-preset', leadSys.includes('LEAD_PERSONA_MARKER') && !leadSys.includes('LEAF_PERSONA_MARKER'));
  check('runtimeB.lead-skill-scope', leadCatalog.includes('lead-only-skill') && !leadCatalog.includes('leaf-only-skill'));
  const leadTools = leadReqs.flatMap((r) => r.messages.filter((m) => m.role === 'tool').map((m) => m.content)).join('\n');
  check('runtimeB.lead.skill-body', leadTools.includes('LEAD_SKILL_BODY_MARKER'));
  check('runtimeB.lead.subagent-started', leadTools.includes('started subagent'));
  check('runtimeB.lead.preset-whitelist', leadTools.includes('"agent_preset" must be one of ["ast-leaf"]'), leadTools.match(/"agent_preset"[^\n]*/)?.[0] ?? '');

  const childReqs = evB.filter((e) => e.event === 'llm-request' && e.sessionId !== null && e.sessionId !== 'role-lead-1' && e.sessionId !== 'select-beta-1');
  const firstChild = childReqs[0];
  const childSys = firstChild?.messages.find((m) => m.sourceKind === 'system-prompt')?.content ?? '';
  const childCatalog = firstChild ? catalogText(firstChild) : '';
  const childTools = childReqs.flatMap((r) => r.messages.filter((m) => m.role === 'tool').map((m) => m.content)).join('\n');
  check('runtimeB.child.exists', childReqs.length >= 1, `child requests=${childReqs.length} sessions=${[...new Set(childReqs.map((r) => r.sessionId))].join(',')}`);
  check('runtimeB.child.independent-preset', childSys.includes('LEAF_PERSONA_MARKER') && !childSys.includes('LEAD_PERSONA_MARKER'));
  check('runtimeB.child.skill-scope', childCatalog.includes('leaf-only-skill') && !childCatalog.includes('lead-only-skill'));
  check('runtimeB.child.skill-body', childTools.includes('LEAF_SKILL_BODY_MARKER'));
  check('runtimeB.child.leaf-depth-zero', /exceeds maxDepth 0/.test(childTools), childTools.match(/Error: subagent depth[^\n]*/)?.[0] ?? '');

  const selectReqs = evB.filter((e) => e.event === 'llm-request' && e.sessionId === 'select-beta-1');
  const selectSys = selectReqs[0]?.messages.find((m) => m.sourceKind === 'system-prompt')?.content ?? '';
  const selectCatalog = selectReqs[0] ? catalogText(selectReqs[0]) : '';
  const selectTools = selectReqs.flatMap((r) => r.messages.filter((m) => m.role === 'tool').map((m) => m.content)).join('\n');
  const selectEvent = evB.find((e) => e.event === 'agent-preset-select' && e.agent === 'select-beta-1');
  check('runtimeB.select.fallback', selectEvent?.selected === 'ast-leaf', JSON.stringify(selectEvent));
  check('runtimeB.select.persona-and-skills', selectSys.includes('LEAF_PERSONA_MARKER') && !selectSys.includes('LEAD_PERSONA_MARKER') && selectCatalog.includes('leaf-only-skill') && !selectCatalog.includes('lead-only-skill'));
  check('runtimeB.select.leaf-depth-zero', /exceeds maxDepth 0/.test(selectTools), selectTools.match(/Error: subagent depth[^\n]*/)?.[0] ?? '');

  // ---- Summary -------------------------------------------------------------
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n[probe] ${checks.length - failed.length}/${checks.length} checks passed${warnings.length ? `, ${warnings.length} warning(s)` : ''}.`);
  for (const w of warnings) console.log(`[probe] WARN: ${w}`);
  if (failed.length > 0) {
    console.log('[probe] FAILED:');
    for (const f of failed) console.log(`  - ${f.id}: ${f.detail}`);
  }
  if (KEEP) console.log(`[probe] kept temp dir: ${runRoot}`);
  else rmSync(runRoot, { recursive: true, force: true });
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error('[probe] fatal:', error?.stack ?? error);
  process.exit(2);
});
