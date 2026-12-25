# AST Conductor

AGI-Super-Team 的 Agent-Team 编排运行时：**AST 主导控制面，dsh 作为子进程执行器**（stdio JSON-RPC，锁定 `@deepseek-ai/dsh@0.3.0-rc.4`）。

- 控制面（路由、选人、组队、skill 白名单、策略下限、调度、记忆、回执、CLI 展示）全部由 AST Conductor 拥有。
- dsh 只是 `ExecutorAdapter` 的默认实现，按角色运行在独立 profile 子进程中；conductor 不 import dsh 内部。
- 本目录是 AGI-Super-Team 仓内的独立包 / 独立 workspace 根 / 独立 CI job。运行时对 AGI canonical `config/*.json` 与 `skills/*/SKILL.md` **只读消费**。
- 当前状态（2026-12-24）：contracts、conductor、runtime-dsh、executors、memory、CLI 与离线 mock 端到端链路均已落地；结构化 Governor 复核可推导 `verified` 回执，canary（`pnpm canary --mock`）离线跑通；`pnpm build` 产出可 `npm pack` / `npm install -g` 的独立 `ast-conductor` 包。真实 OpenAI 兼容中转 live 已验证 `ast run` 与路由评测（`newapi.hanxai.cn` / `deepseek-v4-flash`），canary live 待测；前端与 `lint` 尚未完成（见下文「边界与已知限制」）。

## 当前状态

| 能力 | 状态 |
|---|---|
| `@ast/contracts`：Zod schemas、runtime-manifest 编译、sha256 哈希、`.ast/` overlay（命名空间、策略只收紧） | 已落地 |
| `@ast/conductor`：模型路由 + 保守回退、团队/ wave 组装、SkillBinder、PolicyGuard、ApprovalGate、调度器、RunStore/回执、OpenAI 兼容 ChatClient、记忆复核 API | 已落地 |
| `@ast/runtime-dsh`：`ast-conductor` profile、14 个 canonical 角色 + 92 个 specialist 叶子 preset（共 106 个）、Cordis host plugin（5 个 hooks）、角色作用域 skill provider、subagent bridge、DshSession JSON-RPC 客户端 | 已落地 |
| `@ast/executors`：`ExecutorAdapter` 接口、MockExecutor、DshExecutor（每角色独立进程、隔离 DSH_HOME） | 已落地 |
| `@ast/memory`：SQLite WAL+FTS5 存储、迁移、候选抽取、脱敏/风险分类、低风险自动晋升、canonical/vault 待审 diff | 已落地 |
| `@ast/cli`：`ast chat`（Ink 8 + React 19）、`ast run`、`config`/`configure`（模型配置向导与子命令）、`doctor`、`sessions`、`receipts`、`memory review`、`skills list`、`version` | 已落地 |
| 真实 dsh + OpenAI 兼容中转 live run | `ast run` 与路由评测（41 条 fixture）已用 `newapi.hanxai.cn` / `deepseek-v4-flash` 验证；canary live **待测**（mock 已跑通） |
| 回执 `verified` 推导 | 已落地：仅当 plan 含 Governor 复核任务、Governor 结构化 `governor.review` 裁决为 approve + `governor-review.json` 产物 + 全部 verification checks 通过时推导 `verified`；否则 `pending`（无 Governor 任务时保持原 pending 形状） |
| canary（`ast-ceo → manager-output → ast-governor → ast-ceo-synthesis`） | mock 离线已跑通（`pnpm canary --mock` 产出 `verified` 回执）；live 未验证 |
| `pnpm build` | 产出独立安装包 `dist-package/`（`ast-conductor` 0.1.0，esbuild 单文件 CLI + 快照 manifest/skills/agents，`npm pack` 16.8 MB） |
| `pnpm lint` | **占位**（显式 exit 1，未实现） |
| Web/Electron 前端（`packages/ui`） | **v1 不做**，仅规划（见 `docs/frontend.md`） |

## 目录结构

```text
runtime/ast-conductor/
├─ package.json / pnpm-workspace.yaml / tsconfig.json / README.md
├─ config/
│  ├─ schemas/                      # 7 个生成式 JSON Schema（由 Zod 生成）
│  └─ policy/default-policy.json    # standard/strict 预设 + absoluteFloor
├─ packages/
│  ├─ contracts/                    # 契约面：schema / manifest / hash / overlay
│  │  └─ generated/                 # runtime-manifest.json（提交、带 GENERATED 头、被校验）
│  ├─ conductor/                    # 控制面：router / assembler / skills / policy / scheduler / run / llm / api
│  ├─ memory/                       # 记忆面：MemoryStore + SQLite WAL/FTS5 + 抽取/晋升/diff
│  ├─ runtime-dsh/                  # 执行面载体：profile / presets / plugin / hooks / skill provider / session / subagent
│  ├─ executors/                    # ExecutorAdapter + MockExecutor + DshExecutor
│  └─ cli/                          # `ast` 命令（bin 定义在 packages/cli/package.json）
├─ examples/
│  ├─ project-overlay/              # `.ast/` 示例：本地角色 project:local-echo + 本地技能
│  └─ diy-plugin/                   # DIY 插件模板：policy hook / skill provider / executor 说明
├─ scripts/                         # sync-agi / validate-contracts / build-presets / build-schemas / demo / routing-eval
├─ tests/                           # contract / routing / integration / e2e / cli / memory 等
├─ spikes/                          # T0.1 dsh 探针与 T0.2 中转运送探针（离线/mock）
└─ docs/                            # architecture / diy-guide / memory / frontend / adr / demo
```

文档入口：

- [`docs/architecture.md`](./docs/architecture.md)：分层、依赖边界、进程模型、数据流、错误码、生成物与关键决策
- [`docs/diy-guide.md`](./docs/diy-guide.md)：`.ast/` config/roles/skills/overlay、示例、DIY 扩展点、校验命令
- [`docs/memory.md`](./docs/memory.md)：四层记忆、SQLite 表/迁移、状态机、低风险晋升、脱敏/风险、`ast memory review`
- [`docs/frontend.md`](./docs/frontend.md)：v1 边界与未来前端规划（未实现）
- [`docs/demo/ast-run.md`](./docs/demo/ast-run.md)：离线 mock `ast run` 演示（实际输出）
- [`docs/adr/0001-dsh-api-spike.md`](./docs/adr/0001-dsh-api-spike.md)、[`docs/adr/0002-openai-compatible-relay.md`](./docs/adr/0002-openai-compatible-relay.md)

## 运行环境

- Node：`^24.22.3 || >=26.13.1`（对齐 dsh 0.3.0-rc.4；本机用 Node `26.15.1`、CI 同版本验证）。
- pnpm：`11.7.0`（`packageManager` 锁定）。
- AGI canonical 快照：`packages/contracts/generated/runtime-manifest.json` 当前编译自 AGI commit `e1c967ee45499267025726e50fea2d60d32aced5`，canonical `contract_hash=e56a10fef0c10c98007d743a984060c572d2d76902ad571c4c7f807780efe70f`（14 roles / 880 skills）。
- 示例 `examples/project-overlay` 叠加后：effective roles 15 / skills 881，`contract_hash=f5fc33f8fad8fbe0ea5434fbd2387639e54dc37a01184aa80bf0031cb7d6c7fa`，`overlay_hash=9b7d0da4007d…`。

## 安装与校验

```bash
cd runtime/ast-conductor
export PATH="$HOME/.nvm/versions/node/v26.15.1/bin:$PATH"

pnpm install --frozen-lockfile
pnpm typecheck                    # tsc --noEmit
pnpm validate:contracts           # manifest schema/hash/freshness + schema 漂移 + 默认策略
pnpm build:presets --check        # 106 个生成式 preset（14 canonical + 92 specialist）是否最新
pnpm test                         # Vitest 全部（当前 36 files / 428 tests，含 canary e2e 与 config CLI）
```

说明：

- `pnpm validate:contracts` 默认以 AGI 仓库 `HEAD` 编译比对 manifest；若 AGI canonical `config/` 或 `skills/` 有变更，先运行 `pnpm sync:agi --ref <commit>` 并同步 `.ast/config.json` 的 `contract.ref`。
- `pnpm test` 中的真实 dsh 集成用例（profile / hooks / executor / skill-provider-dsh / subagent）在找不到 `DSH_BIN` 或 `/tmp/dsh-spike/app/node_modules/.bin/dsh`（0.3.0-rc.4）时会 skip 并说明；CI 不设置 `DSH_BIN`，只跑 mock/桩与静态断言。
- `pnpm test:contract`（契约测试）、`pnpm test:routing`（路由评测）、`pnpm test:e2e`（`ast run` 端到端，mock）、`pnpm test:cli`（chat/CLI/审批）可按需单跑。

### 实际可用脚本（`package.json`）

| 脚本 | 用途 |
|---|---|
| `pnpm typecheck` | TypeScript 严格检查 |
| `pnpm test` / `test:contract` / `test:routing` / `test:e2e` / `test:cli` / `test:canary` | Vitest 测试（全量/契约/路由/端到端/CLI/canary） |
| `pnpm canary` / `pnpm canary --mock` | canary 流程（CEO → manager → Governor → CEO synthesis）；`--mock` 离线，`--live` 需模型配置/凭据与用户批准 |
| `pnpm validate:contracts` | 契约校验（可加 `--ref <git-ref>`、`--agi-root <path>`、`--manifest <path>`） |
| `pnpm sync:agi --ref <git-sha>` | 从 AGI commit 编译只读 `runtime-manifest.json` |
| `pnpm sync:agi --check` | 校验生成的 manifest 是否过期（`AST_CONTRACT_STALE`） |
| `pnpm build:schemas` | 从 Zod 重新生成 `config/schemas/*.schema.json` |
| `pnpm build:presets` / `pnpm build:presets --check` | 生成 / 校验 `packages/runtime-dsh/presets/ast-*.patch.yml` |
| `pnpm routing:eval` | 运行路由评测集（`tests/fixtures/routing/cases.json`） |
| `pnpm demo:ast-run` | 复现离线 mock `ast run` 演示（`--keep` 保留临时目录） |
| `pnpm ast --help` | CLI 入口（`tsx packages/cli/src/index.ts`） |
| `pnpm build` | 构建独立 CLI 包到 `dist-package/`（gitignored；esbuild bundle + 快照 skills/agents + manifest/policy/schemas） |
| `pnpm pack:cli` | `pnpm build` 后在 `dist-package/` 生成 `ast-conductor-0.1.0.tgz` |
| `pnpm lint` | **占位**：打印未实现并 exit 1；CI 不将其计为通过项 |

`ast` 可执行 bin 在开发期定义于 `packages/cli/package.json`（`bin: { "ast": "./src/index.ts" }`，经 tsx 运行），开发期用 `pnpm ast ...`；独立安装包提供 `bin: { "ast": "./dist/ast.mjs" }`（见「安装为独立 CLI」）。

## 安装为独立 CLI（npm 包）

开发期构建与本地 tarball 验证（不实际 publish）：

```bash
export PATH="$HOME/.nvm/versions/node/v26.15.1/bin:$PATH"
cd runtime/ast-conductor

pnpm install --frozen-lockfile
pnpm typecheck && pnpm test
pnpm build                                   # -> dist-package/ (gitignored)
npm pack ./dist-package --pack-destination /tmp/ast-pack-test
npm install -g --prefix /tmp/ast-prefix /tmp/ast-pack-test/ast-conductor-0.1.0.tgz
/tmp/ast-prefix/bin/ast --help
/tmp/ast-prefix/bin/ast doctor --json
```

发布后可直接安装（当前需要先 `npm login`；未登录时 token 会 401）：

```bash
npm install -g ast-conductor
# 或本地 tarball
npm install -g ./ast-conductor-0.1.0.tgz
```

前置条件：

- Node `^24.22.3 || >=26.13.1`。
- dsh `0.3.0-rc.4`（仅 live run/chat 需要）：`npm install -g @deepseek-ai/dsh@0.3.0-rc.4`。
- 模型配置 `~/.ast/config.json`（密钥只放环境变量；不要写进配置）。推荐用引导式配置生成，或直接写文件：

```bash
ast config                      # 引导式 setup；等价于 ast configure
ast config set models.baseURL https://newapi.hanxai.cn/v1
ast config set models.apiKeyEnv HANXAI_CN_API_KEY
ast config set models.defaultModel deepseek-v4-flash
```

```json
{
  "models": {
    "baseURL": "https://newapi.hanxai.cn/v1",
    "apiKeyEnv": "HANXAI_CN_API_KEY",
    "defaultModel": "deepseek-v4-flash"
  }
}
```

```bash
export HANXAI_CN_API_KEY="<your-key>"
ast version --json
ast config list --json           # effective 配置 + 每字段来源（home/project/env/default）
ast config validate --json       # 配置/凭据/dsh 版本校验
ast doctor --json
ast run "用一句话解释 REST 的核心约束" --mock --json --runs-dir /tmp/ast-runs
ast run "用一句话解释 REST 的核心约束" --json --runs-dir /tmp/ast-runs
ast skills list --json
```

安装包内容（`dist-package/`，约 64 MiB / 5047 文件；tarball 约 16.8 MB / 4993 文件（npm pack 报告））：

- `dist/ast.mjs`：单文件 CLI（第三方 `ink@8.0.0` / `react@19.3.1` / `zod@4.6.7` external 安装；`@ast/*` 全部 bundle）。
- `packages/contracts/generated/runtime-manifest.json`、`config/policy/default-policy.json`、`config/schemas/*.schema.json`。
- `packages/runtime-dsh/`：`package.json`（`./plugin`、`./role-plugin`、`./skill-provider` 指向 `.mjs`）、`src/*.mjs`、`src/hooks/*.mjs`、106 个 `presets/*.patch.yml`、`profiles/`。
- `skills/` 与 `agents/`：由 `git archive HEAD skills agents` 提取的干净快照（不含工作区未跟踪/脏文件；880 个 skill 与 manifest sha256 一致）。
- `README.md`、`LICENSE`（MIT）。

说明：

- 打包后 CLI 以包根目录作为 `RUNTIME_ROOT` 与 AGI 快照根（`DEFAULT_AGI_ROOT`）；可用 `AST_AGI_ROOT` 覆盖。`packages/cli/src/paths.ts`、`packages/contracts/src/manifest.ts`、`runtime-dsh` 的 profile/presets/session 均按 dev/打包双模解析路径；dsh 子进程 env 会补 `AST_AGI_ROOT` / `AST_MANIFEST_PATH`。
- `ast doctor` 在打包快照（`agiRoot == RUNTIME_ROOT` 且无 `.git`）识别为 snapshot 模式：只做 manifest schema/hash 自检并标注 `snapshot`，不做与 AGI HEAD 的新鲜度比对；开发仓库行为不变。
- 真实中转 live 已验证到 `ast run` 与路由评测；canary live 待测（`pnpm canary --mock` 已通过）。`ast run` live 仍未接审批桥/PolicyGuard（`ask` fail-closed），`ast chat` live 已接 `ApprovalBroker`。

## CLI 命令

```text
ast chat [--workspace <dir>] [--kit <id>] [--mock] [--resume <session-id>]
         [--mock-approval <action>] [--approval-timeout-ms <ms>]
         [--timeout-ms <ms>] [--manifest <path>] [--runs-dir <dir>]
         [--sessions-dir <dir>]
ast sessions list [--workspace <dir>] [--sessions-dir <dir>] [--json]
ast run "<goal>" [--workspace <dir>] [--kit <id>] [--mock] [--json]
                 [--timeout-ms <ms>] [--manifest <path>] [--runs-dir <dir>]
ast receipts show <run-id> [--workspace <dir>] [--runs-dir <dir>] [--json]
ast memory review [--workspace <dir>] [--manifest <path>] [--json]
ast skills list [--workspace <dir>] [--role <id>] [--json]
ast config [<subcommand>] [--scope user|project] [--workspace <dir>] [--json]
ast configure [--scope user|project] [--workspace <dir>] [--json]
ast doctor [--workspace <dir>] [--json] [--strict] [--init-profile]
ast version [--json]
ast --help
```

模型配置命令（`ast config` 无子命令或 `ast configure` 进入引导式 setup；非 TTY 时提示改用子命令）：

| 子命令 | 作用 |
|---|---|
| `ast config` / `ast configure` | 引导式提问 baseURL / apiKeyEnv / defaultModel / 角色覆盖 / 超时，确认摘要后写目标文件（空回车保留当前值/默认值） |
| `ast config list` / `show` | 打印 effective 配置（home + project 合并或 `AST_CONFIG`）及每字段来源；`apiKeyEnv` 只显示 present/missing (redacted) |
| `ast config get [key]` | 读取单键或整个 `models`（脱敏）；键含 `models.baseURL/apiKeyEnv/defaultModel/roleModels/roleModels.<role>/timeoutMs/streamIdleTimeoutMs` |
| `ast config set <key> <value>` | 校验并写单键；默认 `~/.ast/config.json`，`--scope project --workspace <dir>` 写项目 `.ast/config.json` |
| `ast config unset <key>` | 删除键或 `roleModels.<role>`；目标文件未设置时幂等成功（`changed:false`） |
| `ast config patch <json\|@file>` | 合并 partial `models`（`roleModels` 按键合并），保留其他字段 |
| `ast config file` | 打印目标文件路径（不写文件） |
| `ast config schema` | 输出 `models` 的 JSON Schema 与允许键列表 |
| `ast config validate` | 校验 effective 配置（缺失/非法/明文密钥/凭据 env 缺失）与 dsh 版本；不打印密钥 |

写入均为原子写（同目录临时文件 + rename），拒绝 `apiKey`/`token`/`secret`/`Authorization` 等明文字段；写项目文件时保留 `ProjectConfig` 其他字段并按 `ProjectConfigSchema` 校验；`AST_CONFIG` 已设置且未显式 `--scope` 时操作该文件并给出提示。详见 `docs/diy-guide.md` §2。

常用命令：

```bash
# 离线 mock 端到端（不联网、不启动 dsh）
pnpm ast run "梳理内部技术文档结构并给出技术方案" \
  --workspace examples/project-overlay --mock --runs-dir /tmp/ast-runs

# 机器可读输出（纯 JSON，无 ANSI）
pnpm ast run "梳理内部技术文档结构并给出技术方案" \
  --workspace examples/project-overlay --mock --json --runs-dir /tmp/ast-runs

# Ink 交互聊天（流式、路由假设、斜杠命令 /route /team /skills /memory /receipt /help /quit、会话恢复）
pnpm ast chat --workspace examples/project-overlay --mock
pnpm ast chat --workspace examples/project-overlay --mock --mock-approval deploy
pnpm ast sessions list --workspace examples/project-overlay
pnpm ast receipts show <run-id> --workspace examples/project-overlay

# 模型配置（引导式 / 非交互 / 校验；不打印密钥值）
pnpm ast config
pnpm ast config set models.baseURL https://newapi.hanxai.cn/v1
pnpm ast config set models.roleModels.ceo deepseek-v4-flash
pnpm ast config list --json
pnpm ast config validate --json

# 环境/配置诊断（overlay effective、字段来源、diff、模型配置、dsh、profile）
pnpm ast doctor --workspace examples/project-overlay --json

# 技能白名单与待审记忆
pnpm ast skills list --workspace examples/project-overlay --role ceo --json
pnpm ast memory review --workspace examples/project-overlay
pnpm ast memory review --workspace examples/project-overlay --diff <memory-id>
pnpm ast memory review --workspace examples/project-overlay --approve <memory-id> --reason "…"

# 版本
pnpm ast version --json

# canary 流程（离线 mock；验证 Governor 复核与 verified 回执）
pnpm canary --mock
```

记忆复核的完整选项见 `pnpm ast memory review --help`（`--db`、`--status candidate|verified|all`、`--diff`、`--approve`、`--reject`、`--reason`、`--reviewer`、`--target`、`--json`）。`--approve` / `--reject` **只记录审计，不应用补丁、不写 canonical `MEMORY.md` 或 vault**（`applied:false, written:false`）。详见 `docs/memory.md`。

## 测试与验证

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm validate:contracts
pnpm build:presets --check
pnpm test
pnpm canary --mock
pnpm demo:ast-run
```

CI：仓库根 `.github/workflows/runtime-ci.yml` 提供独立 `runtime` job（Node 26.15.1 + pnpm 11.7.0，`working-directory: runtime/ast-conductor`）执行上述校验/测试，另有 `agi-guard` job 跑 AGI 既有 `validate:strict` 与 `check:architecture`，确保 `runtime/` 子目录不影响 880 skills 计数与资产/运行时边界。CI 不配置真实模型密钥、不运行 live 模型，也不把 `build`/`lint` 占位当通过项。

## 边界

- **只读消费 AGI canonical**：`config/*.json` 与 `skills/*/SKILL.md` 编译为 `runtime-manifest.json` 并记录 sha256，不复制、不修改 AGI 源树。
- **不在本目录放 canonical `SKILL.md`**：仅 `examples/**/.ast/skills/*/SKILL.md` 作为示例夹具存在，不污染 AGI 880 skills 计数。
- **不 fork dsh**：dsh 作为锁版本子进程运行；默认每 session 临时隔离 `DSH_HOME`/`DSH_AGENTS_HOME`，不读写 `~/.dsh`，不触碰 `web` profile。
- **密钥不落盘**：provider key 仅从环境变量 / credential seam 读取；配置只存 `apiKeyEnv` 名称；日志/错误不输出密钥值。
- **生成物不手改**：`packages/contracts/generated/`、`config/schemas/`、`packages/runtime-dsh/presets/` 由 `scripts/` 重写并参与校验。
- **策略唯一源**：路由/权限/角色规则在 contracts + manifest policy；overlay 与 DIY hook 只能收紧；不写死垂直场景关键词表，不把策略写进 persona 代替执行。
- **记忆安全**：L1 canonical 只读；低风险自动晋升仅限当前角色/项目 L3；敏感内容拒绝入库；canonical/vault 只产出待审 diff，永不自动写。

## 边界与已知限制

- **真实中转 live 状态**：`ast run` 与路由评测已用 `newapi.hanxai.cn` / `deepseek-v4-flash` 验证；canary live 待测。`ast run` / `ast chat` 不带 `--mock` 需要模型配置（`~/.ast/config.json`、`<workspace>/.ast/config.json` 或 `AST_CONFIG` 的 `models.baseURL/apiKeyEnv/defaultModel`）、对应环境变量与 dsh 0.3.0-rc.4；真实调用涉及模型成本（见 ADR 0002）。
- **`ast run` live 未接审批桥与 PolicyGuard**：live `ast run` 直接构造 `DshExecutor`（无 `approvalHandler`，`ask` 会 fail-closed），也未向 conductor 注入 `PolicyGuard`；策略下限仍由 manifest、SkillBinder、TaskPacket 校验与 dsh hooks 执行。`ast chat` live 已通过 `ApprovalBroker` 接审批桥；`--mock --mock-approval` 可离线演练审批门。
- **回执状态**：成功路径默认 `pending`；仅当 plan 含可调度 Governor 复核任务且满足结构化 approve 裁决、产物、全部 verification checks（task 成功、skill 白名单、审批下限、契约绑定）时才为 `verified`。演示 `ast run --mock`（ceo+cto，无 Governor 任务）仍为 `pending`；`pnpm canary --mock` 走四阶段流程产出 `verified`。`validateReceipt` 会拒绝不完整的 `verified`。
- **dsh 版本**：当前锁定 `0.3.0-rc.4`；本机若只有其他版本，`ast doctor` / `ast config validate` 报 `AST_DSH_VERSION_MISMATCH`（config validate 记为 warn，不阻止配置本身成功），真实执行会被拒绝（不会自动安装或修改 dsh）。`ast doctor --init-profile` 参数保留但未实现（不写文件）；真实 dsh session 会在临时隔离 `DSH_HOME` 内自动 `initProfile`。
- **specialist preset 边界**：92 个 specialist 现有 `ast-<id>` 叶子 preset，manager 可通过 `tool-subagent` 拉起直属 specialist；但 specialist 的 skill 白名单为空（`ast-role` 四列表均为空，skill 调用按 `AST_SKILL_NOT_ALLOWED` 拒绝），persona 仅来自 manifest 字段（不含 AGI 源文件全文），且不能继续委派。specialist 仍不进入 `manifest.roles` / `roster`（团队段 A 段保持 14 个 canonical 角色）。
- **`.ast/` 部分字段未消费**：`.ast/overrides/cordis.patch.yml` 不被读取；`skills.extraRoots` 仅声明（实际扫描 `.ast/skills/<id>/SKILL.md`）；`memory.knowledgeRoots` / L4 检索器未实现；`ui.panels` 仅占位。
- **本地角色无 dsh preset**：`.ast/roles` 角色可进入 manifest/计划/白名单与 mock 链路，但不能作为独立 `ast-<role>` dsh preset 进程执行。
- **`ast run`/`ast chat` 不会自动抽取记忆**：候选抽取与晋升需通过 `@ast/memory` API / `promoteLowRisk` 显式调用；`ast memory review` 负责审阅与审计。
- **构建 / lint**：`pnpm build` 已实现（生成 `dist-package/`，可 `npm pack` / `npm install -g`；`npm publish` 仍需登录 npm，当前 token 会 401）；`pnpm lint` 仍是 exit 1 占位。
- **前端**：v1 无 Web/Electron/Tauri；仅保留 `docs/frontend.md` 规划。
