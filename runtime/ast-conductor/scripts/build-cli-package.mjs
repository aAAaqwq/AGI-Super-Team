#!/usr/bin/env node
/**
 * Build the standalone installable `ast-conductor` npm package into
 * `dist-package/` (gitignored, reproducible, not committed).
 *
 * Layout:
 *   dist/ast.mjs                                  esbuild bundle of packages/cli/src/index.ts
 *   package.json                                  generated ast-conductor manifest
 *   packages/contracts/generated/runtime-manifest.json
 *   packages/runtime-dsh/{package.json,src/*.mjs,src/hooks/*.mjs,presets/*.patch.yml,profiles/}
 *   config/policy/default-policy.json + config/schemas/*.schema.json
 *   skills/ + agents/                             clean snapshot via `git archive HEAD`
 *   README.md + LICENSE
 *
 * Third-party runtime deps (ink/react/zod) stay external and are declared as
 * exact-version dependencies; every @ast/* package and source module is bundled.
 */

import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const runtimeRoot = resolve(scriptDir, '..')
const agiRoot = resolve(runtimeRoot, '..', '..')
const outDir = join(runtimeRoot, 'dist-package')

const PACKAGE_NAME = 'ast-conductor'
const PACKAGE_VERSION = '0.1.0'
const EXTERNAL_PACKAGES = ['ink', 'react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'zod', 'zod/v4']
const DEPENDENCY_SOURCES = [
  { name: 'ink', pkg: 'packages/cli/package.json' },
  { name: 'react', pkg: 'packages/cli/package.json' },
  { name: 'zod', pkg: 'packages/contracts/package.json' },
]
const FILE_LIST = ['dist', 'packages', 'config', 'skills', 'agents', 'README.md', 'LICENSE']

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function requireExists(path, label) {
  if (!existsSync(path)) throw new Error(`${label} is missing: ${path}`)
}

function copyRelative(relativePath) {
  const src = join(runtimeRoot, relativePath)
  const dest = join(outDir, relativePath)
  requireExists(src, relativePath)
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(src, dest)
}

function dependencyVersions() {
  const versions = {}
  for (const { name, pkg } of DEPENDENCY_SOURCES) {
    const manifest = readJson(join(runtimeRoot, pkg))
    const version = manifest.dependencies?.[name]
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
      throw new Error(`expected an exact ${name} version in ${pkg}, got ${JSON.stringify(version)}`)
    }
    versions[name] = version
  }
  return versions
}

function writePackageJson(rootPackage, dependencies) {
  const payload = {
    name: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    description:
      rootPackage.description ?? 'AST Conductor — AGI-Super-Team agent-team control plane with a dsh subprocess executor',
    private: false,
    license: 'MIT',
    type: 'module',
    bin: { ast: './dist/ast.mjs' },
    engines: { node: rootPackage.engines?.node ?? '^24.22.3 || >=26.13.1' },
    repository: {
      type: 'git',
      url: 'git+https://github.com/aAAaqwq/AGI-Super-Team.git',
      directory: 'runtime/ast-conductor',
    },
    homepage: 'https://github.com/aAAaqwq/AGI-Super-Team/tree/main/runtime/ast-conductor#readme',
    bugs: { url: 'https://github.com/aAAaqwq/AGI-Super-Team/issues' },
    dependencies,
    files: FILE_LIST,
    scripts: {},
  }
  writeFileSync(join(outDir, 'package.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

function copyRuntimeDsh() {
  const srcRoot = join(runtimeRoot, 'packages', 'runtime-dsh')
  const destRoot = join(outDir, 'packages', 'runtime-dsh')
  const sourcePackage = readJson(join(srcRoot, 'package.json'))
  const packaged = {
    name: sourcePackage.name,
    version: PACKAGE_VERSION,
    description: sourcePackage.description,
    license: sourcePackage.license ?? 'MIT',
    type: 'module',
    // dsh resolves these subpaths directly; TS-only exports are omitted because
    // the TS modules are bundled into dist/ast.mjs and not shipped as source.
    exports: {
      './plugin': './src/plugin.mjs',
      './role-plugin': './src/role-plugin.mjs',
      './skill-provider': './src/skill-provider.mjs',
      './package.json': './package.json',
    },
    dsh: sourcePackage.dsh,
    engines: sourcePackage.engines,
  }
  mkdirSync(join(destRoot, 'src', 'hooks'), { recursive: true })
  writeFileSync(join(destRoot, 'package.json'), `${JSON.stringify(packaged, null, 2)}\n`, 'utf8')

  for (const entry of readdirSync(join(srcRoot, 'src'), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.mjs')) {
      copyFileSync(join(srcRoot, 'src', entry.name), join(destRoot, 'src', entry.name))
    }
  }
  for (const entry of readdirSync(join(srcRoot, 'src', 'hooks'), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.mjs')) {
      copyFileSync(join(srcRoot, 'src', 'hooks', entry.name), join(destRoot, 'src', 'hooks', entry.name))
    }
  }
  mkdirSync(join(destRoot, 'presets'), { recursive: true })
  const presetFiles = readdirSync(join(srcRoot, 'presets')).filter((name) => name.endsWith('.patch.yml')).sort()
  if (presetFiles.length === 0) throw new Error('no role presets found in packages/runtime-dsh/presets')
  for (const name of presetFiles) {
    copyFileSync(join(srcRoot, 'presets', name), join(destRoot, 'presets', name))
  }
  cpSync(join(srcRoot, 'profiles'), join(destRoot, 'profiles'), { recursive: true })

  for (const entry of [
    'src/plugin.mjs',
    'src/role-plugin.mjs',
    'src/skill-provider.mjs',
    'src/hooks/guard.mjs',
    'src/hooks/evidence.mjs',
    'profiles/bundle.patch.yml',
    'profiles/ast-conductor/package.json',
    'profiles/ast-conductor/cordis.patch.yml',
  ]) {
    requireExists(join(destRoot, entry), `packaged runtime-dsh ${entry}`)
  }
  return presetFiles.length
}

function extractCleanSkillsAndAgents() {
  const tempDir = mkdtempSync(join(tmpdir(), 'ast-cli-archive-'))
  const tarPath = join(tempDir, 'snapshot.tar')
  try {
    const archive = spawnSync(
      'git',
      ['-C', agiRoot, 'archive', '--format=tar', '-o', tarPath, 'HEAD', 'skills', 'agents'],
      { encoding: 'utf8' },
    )
    if (archive.error !== undefined) throw new Error(`git archive failed: ${archive.error.message}`)
    if (archive.status !== 0) {
      throw new Error(`git archive HEAD skills agents failed (${archive.status}): ${archive.stderr ?? ''}`)
    }
    const extract = spawnSync('tar', ['-xf', tarPath, '-C', outDir], { encoding: 'utf8' })
    if (extract.error !== undefined) throw new Error(`tar extract failed: ${extract.error.message}`)
    if (extract.status !== 0) {
      throw new Error(`tar extract failed (${extract.status}): ${extract.stderr ?? ''}`)
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

function hashSkillFile(relativePath) {
  const content = readFileSync(join(outDir, relativePath))
  return createHash('sha256')
    .update(Buffer.from(relativePath, 'utf8'))
    .update(Buffer.from([0x00]))
    .update(content)
    .digest('hex')
}

function verifySkills(manifest) {
  const skillDirs = readdirSync(join(outDir, 'skills'), { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && existsSync(join(outDir, 'skills', entry.name, 'SKILL.md')),
  )
  if (skillDirs.length !== manifest.inventory.skills) {
    throw new Error(
      `skills snapshot count ${skillDirs.length} != manifest inventory ${manifest.inventory.skills}; run pnpm sync:agi`,
    )
  }
  const sampleNames = new Set()
  for (const skill of [manifest.skills[0], manifest.skills[manifest.skills.length - 1]]) {
    if (skill !== undefined) sampleNames.add(skill.id)
  }
  const samples = []
  for (const skill of manifest.skills) {
    if (!sampleNames.has(skill.id)) continue
    const actual = hashSkillFile(skill.path)
    if (actual !== skill.sha256) {
      throw new Error(`skill sha256 mismatch for ${skill.id}: manifest=${skill.sha256} actual=${actual}`)
    }
    samples.push(`${skill.id}@${actual.slice(0, 12)}`)
  }
  return { count: skillDirs.length, samples }
}

function packageReadme(manifest) {
  return `# ast-conductor

AST Conductor 独立 CLI 包（命令：\`ast\`）：AGI-Super-Team 的 Agent-Team 控制面，dsh 作为子进程执行器。

## 前置条件

- Node.js \`^24.22.3 || >=26.13.1\`
- dsh \`0.3.0-rc.4\`（仅 live 执行需要；\`--mock\` 与 \`ast doctor\` 不启动 dsh）

  \`\`\`bash
  npm install -g @deepseek-ai/dsh@0.3.0-rc.4
  \`\`\`

## 安装

\`\`\`bash
npm install -g ast-conductor
# 本地 tarball：
# npm install -g ./ast-conductor-${PACKAGE_VERSION}.tgz
\`\`\`

## 配置模型（\`~/.ast/config.json\`）

密钥只放在环境变量里，配置只记录环境变量名（\`apiKeyEnv\`）：

\`\`\`json
{
  "models": {
    "baseURL": "https://newapi.hanxai.cn/v1",
    "apiKeyEnv": "HANXAI_CN_API_KEY",
    "defaultModel": "deepseek-v4-flash"
  }
}
\`\`\`

\`\`\`bash
export HANXAI_CN_API_KEY="<your-key>"
\`\`\`

\`<workspace>/.ast/config.json\` 可覆盖 \`~/.ast/config.json\`；设置 \`AST_CONFIG\` 时只使用该文件。不要把密钥写进配置文件。

\`\`\`bash
ast config                      # 引导式 setup（= ast configure）
ast config set models.baseURL https://newapi.hanxai.cn/v1
ast config set models.apiKeyEnv HANXAI_CN_API_KEY
ast config set models.defaultModel deepseek-v4-flash
ast config list --json          # effective 配置 + 字段来源（home/project/env/default）
ast config validate --json      # 配置 / 凭据 env（present/missing redacted）/ dsh 版本
ast config schema --json        # models JSON Schema 与允许键
\`\`\`

写入为原子写、保留目标文件其他字段、拒绝明文密钥字段；项目文件为 ProjectConfig 时按 \`ProjectConfigSchema\` 校验。完整子命令：\`list\`、\`get\`、\`set\`、\`unset\`、\`patch\`、\`file\`、\`schema\`、\`validate\`（见 \`ast config --help\`）。

## 快速开始

\`\`\`bash
ast --help
ast version --json
ast config list --json
ast config validate --json
ast doctor --json
ast skills list --json

# 离线 mock（不联网、不启动 dsh）
ast run "用一句话解释 REST 的核心约束" --mock --json --runs-dir /tmp/ast-runs

# live（需要 dsh 0.3.0-rc.4、模型配置与环境变量）
ast run "用一句话解释 REST 的核心约束" --json --runs-dir /tmp/ast-runs
ast chat
\`\`\`

## 包内容

- \`dist/ast.mjs\`：单文件 CLI（\`ink\` / \`react\` / \`zod\` 作为外部精确版本依赖安装）
- \`packages/contracts/generated/runtime-manifest.json\`：AGI 快照 manifest（contract_hash=\`${manifest.contract_hash.slice(0, 12)}…\`，${manifest.inventory.roles} roles / ${manifest.inventory.skills} skills）
- \`config/policy/default-policy.json\`、\`config/schemas/*.schema.json\`
- \`packages/runtime-dsh/\`：dsh profile 模板、106 个 preset（14 canonical + 92 specialist）、Cordis host plugin、hooks 与 skill provider
- \`skills/\`、\`agents/\`：来自 git 干净树的 AGI 快照（与 manifest sha256 一致）
- \`README.md\`、\`LICENSE\`（MIT）

## 诊断与快照模式

安装包自带 AGI 快照，没有 git 元数据；\`ast doctor\` 识别 snapshot 模式，只做 manifest schema/hash 自检，不做与 HEAD 的新鲜度比对，并在结果中标注 \`snapshot\`。需要指向外部 AGI checkout 时设置 \`AST_AGI_ROOT\`。

## 状态与已知限制

- 真实 OpenAI 兼容中转 live 已验证 \`ast run\` 与路由评测（\`newapi.hanxai.cn\` / \`deepseek-v4-flash\`）；canary live 待测（mock 已跑通）。
- \`ast run\` live 未接审批桥与 PolicyGuard（\`ask\` 按 fail-closed 处理）；\`ast chat\` live 已接 \`ApprovalBroker\`。策略下限由 manifest、SkillBinder 与 dsh hooks 执行。
- \`ast doctor --init-profile\` 参数保留但未实现；真实 dsh session 会在临时隔离的 \`DSH_HOME\` 中自动初始化 profile。
`
}

function collectStats(root) {
  let files = 0
  let bytes = 0
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        files += 1
        bytes += statSync(full).size
      }
    }
  }
  walk(root)
  return { files, bytes }
}

async function main() {
  requireExists(join(agiRoot, 'skills'), 'AGI skills/ (run from an AGI checkout)')
  const rootPackage = readJson(join(runtimeRoot, 'package.json'))
  const dependencies = dependencyVersions()

  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(join(outDir, 'dist'), { recursive: true })

  await build({
    absWorkingDir: runtimeRoot,
    entryPoints: [join(runtimeRoot, 'packages', 'cli', 'src', 'index.ts')],
    outfile: join(outDir, 'dist', 'ast.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    jsx: 'automatic',
    external: EXTERNAL_PACKAGES,
    legalComments: 'none',
    logLevel: 'warning',
    charset: 'utf8',
  })
  // The dev entrypoint starts with `#!/usr/bin/env tsx`; strip any source
  // shebang(s) and install the node shebang exactly once.
  const entryPath = join(outDir, 'dist', 'ast.mjs')
  const bundledSource = readFileSync(entryPath, 'utf8').replace(/^(?:#!.*\n)+/, '')
  writeFileSync(entryPath, `#!/usr/bin/env node\n${bundledSource}`, 'utf8')
  chmodSync(entryPath, 0o755)

  writePackageJson(rootPackage, dependencies)

  copyRelative('packages/contracts/generated/runtime-manifest.json')
  const manifest = readJson(join(outDir, 'packages', 'contracts', 'generated', 'runtime-manifest.json'))
  copyRelative('config/policy/default-policy.json')
  for (const name of readdirSync(join(runtimeRoot, 'config', 'schemas')).filter((file) => file.endsWith('.schema.json')).sort()) {
    copyRelative(join('config', 'schemas', name))
  }
  const presetCount = copyRuntimeDsh()
  requireExists(join(agiRoot, 'LICENSE'), 'AGI root LICENSE')
  copyFileSync(join(agiRoot, 'LICENSE'), join(outDir, 'LICENSE'))
  writeFileSync(join(outDir, 'README.md'), packageReadme(manifest), 'utf8')

  extractCleanSkillsAndAgents()
  const skills = verifySkills(manifest)

  const stats = collectStats(outDir)
  const bundleBytes = statSync(join(outDir, 'dist', 'ast.mjs')).size
  const mib = (value) => `${(value / (1024 * 1024)).toFixed(2)} MiB`
  console.log(`ast-conductor package built: ${outDir}`)
  console.log(`  version:    ${PACKAGE_VERSION} (${PACKAGE_NAME})`)
  console.log(`  files:      ${stats.files}`)
  console.log(`  size:       ${mib(stats.bytes)} (${stats.bytes} bytes)`)
  console.log(`  entry:      dist/ast.mjs (${(bundleBytes / 1024).toFixed(1)} KiB, external: ${Object.keys(dependencies).join(', ')})`)
  console.log(`  manifest:   contract_hash=${manifest.contract_hash} (${manifest.inventory.roles} roles / ${manifest.inventory.skills} skills)`)
  console.log(`  skills:     ${skills.count} dirs; sha256 samples ok: ${skills.samples.join(', ')}`)
  console.log(`  runtime-dsh: ${presetCount} presets + profile template + plugin/hooks`)
  console.log(`  deps:       ${Object.entries(dependencies).map(([name, version]) => `${name}@${version}`).join(', ')}`)
}

main().catch((error) => {
  console.error(`ast-conductor build failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
