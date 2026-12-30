# AST Conductor

AGI-Super-Team 的 Agent-Team 编排运行时：**AST 主导控制面，dsh 作为子进程执行器**（stdio JSON-RPC，锁定 `@deepseek-ai/dsh@0.3.0-rc.4`）。

- 控制面（CEO 默认会话与委派决策、选人组队、skill 白名单、策略下限、调度、记忆、回执、CLI 展示）全部由 AST Conductor 拥有。
- dsh 只是 `ExecutorAdapter` 的默认实现，按角色运行在独立 profile 子进程中；conductor 不 import dsh 内部。
- 本目录是 AGI-Super-Team 仓内的独立包 / 独立 workspace 根 / 独立 CI job。运行时对 AGI canonical `config/*.json` 与 `skills/*/SKILL.md` **只读消费**。
- 当前状态（2026-12-27）：CEO 默认多轮会话（`chatTurn`）、`ast_delegate` MCP 委派、Governor 结构化复核与上游交付物注入、联网搜索 `web_search`/`web_fetch`、MCP 服务器管理与项目本地 skill 均已落地；`ast chat` 已升级为 Claude Code 风格终端前端（底部输入区、快捷键、命令面板、队列追加消息、`/rewind`、`/model`、`/effort`、`/context`、`/cost`、`/monitor` 等）。独立包已发布到 npm：`npm install -g ast-conductor`（当前 `1.0.0`）。`pnpm build` 可离线复现同款安装包。

## 安装与快速开始（npm）

```bash
npm install -g ast-conductor          # npm 包名 ast-conductor，命令名 ast
ast version --json                    # 确认版本（当前 1.0.0）

# 真实模型/对话的前置条件
npm install -g @deepseek-ai/dsh@0.3.0-rc.4   # 锁定版本；Node ^24.22.3 || >=26.13.1
ast config                            # 引导式写入 ~/.ast/config.json（baseURL / apiKeyEnv / defaultModel）
export HANXAI_CN_API_KEY="<your-key>" # apiKeyEnv 指向的环境变量
ast doctor                            # 配置/凭据/dsh/profile 只读诊断
ast chat                              # 进入对话；/help、? 查看全部命令与快捷键
```

离线体验不需要模型密钥与 dsh：`ast chat --mock`。

### 界面预览

首屏（Claude Code 风格：紧凑欢迎块 + 底部横线输入区 + 状态页脚）：

![AST Conductor 首屏](docs/images/cli-welcome.png)

`/help` 命令总览（`/model`、`/effort`、`/context`、`/cost`、`/monitor`、`/rewind`、`/mcp` 等）：

![AST Conductor /help](docs/images/cli-help.png)

会话内即时切换模型与思考强度（下一回合生效，自动复用并 resume dsh 会话）：

![model 与 effort 切换](docs/images/cli-model-effort.png)

快捷键浮层（`?` 打开；`shift+tab` 切审批模式、`ctrl+t` 切角色、`ctrl+o` 展开细节、`ctrl+r` 搜索历史、`ctrl+y` 复制回答）：

![快捷键浮层](docs/images/cli-shortcuts.png)

实时联网搜索（`web_search` 返回来源链接；`web_fetch` 抓取页面正文，均来自 dsh 的 web 工具，免额外 API Key）：

![联网搜索 web_search](docs/images/cli-web-search.png)

MCP 服务器扩展（`ast mcp add` 添加后，模型可直接调用 `mcp__<server>__<tool>`）：

![MCP echo 工具](docs/images/cli-mcp.png)

## 当前状态

| 能力 | 状态 |
|---|---|
| `@ast/contracts`：Zod schemas、runtime-manifest 编译、sha256 哈希、`.ast/` overlay（命名空间、策略只收紧） | 已落地 |
| `@ast/conductor`：CEO 默认 `chatTurn`（SessionPool 持久/恢复会话）、`ast_delegate` 委派、上游结果注入、Governor 结构化合规复核、团队/波次组装、SkillBinder、PolicyGuard、ApprovalGate、调度器、RunStore/回执、token/上下文用量、OpenAI 兼容 ChatClient、记忆复核 API | 已落地（旧低置信路由/保守回退/综合器已退役） |
| `@ast/runtime-dsh`：`ast-conductor` profile、106 个角色 preset（含 `tool-web`、文件读写/搜索 `tool-fs`/`tool-fs-search`、`tool-bash`/`tool-pwsh`、`tool-jobs` 执行工具与 `governor.review` 工具）、Cordis host plugin、角色作用域 skill provider（含 `ast skills add` 本地 skill）、subagent bridge、免 Key Bing 搜索 provider、MCP 配置与 dsh-mcp-manager patch、DshSession JSON-RPC 客户端（reasoningEffort/usage/context/resume） | 已落地 |
| `@ast/executors`：`ExecutorAdapter` 接口、MockExecutor、DshExecutor（每角色独立进程、隔离 DSH_HOME） | 已落地 |
| `@ast/memory`：SQLite WAL+FTS5 存储、迁移、候选抽取、脱敏/风险分类、低风险自动晋升、canonical/vault 待审 diff | 已落地 |
| `@ast/cli`：`ast chat`（Ink 8 + React 19，Claude Code 风格前端、队列消息、/rewind /model /effort /context /cost /monitor /mcp）、`ast run`、`config`/`configure`、`mcp`、`skills`（list/add/remove 本地 skill）、`doctor`、`sessions`、`receipts`、`memory review`、`version` | 已落地 |
| 真实 dsh + OpenAI 兼容中转 live | `ast chat` 已用 `newapi.hanxai.cn` / `deepseek-flash` 实际验证：CEO 直答、委派、`web_search`/`web_fetch`、MCP 工具调用；`ast run` live 可用；canary live **待测**（mock 已跑通） |
| 回执 `verified` 推导 | 已落地：仅当 plan 含 Governor 复核任务、Governor 结构化 `governor.review` 裁决为 approve + `governor-review.json` 产物 + 全部 verification checks 通过时推导 `verified`；否则 `pending`（无 Governor 任务时保持原 pending 形状） |
| canary（`ast-ceo → manager-output → ast-governor → ast-ceo-synthesis`） | mock 离线已跑通（`pnpm canary --mock` 产出 `verified` 回执）；live 未验证 |
| `pnpm build` | 产出独立安装包 `dist-package/`（`ast-conductor` 1.0.0，esbuild 单文件 CLI + 快照 manifest/skills/agents，`npm pack` 16.8 MB） |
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
- AGI canonical 快照：`packages/contracts/generated/runtime-manifest.json` 当前编译自 AGI commit `7d01b70012eb407d515c2f9440d160e4f905661e`，canonical `contract_hash=d11105e4e784bf2a53547d16cd0d5326aa925963ccd4f494baaedbf85876eb91`（14 roles / 882 skills）。
- 示例 `examples/project-overlay` 叠加后：effective roles 15 / skills 883，`contract_hash=4990bb00262c03a9918f4d492bdd5b8f132d10f794a5d4ab6e652478c99c246b`，`overlay_hash=1c30d40f967d…`。

## 安装与校验

```bash
cd runtime/ast-conductor
export PATH="$HOME/.nvm/versions/node/v26.15.1/bin:$PATH"

pnpm install --frozen-lockfile
pnpm typecheck                    # tsc --noEmit
pnpm validate:contracts           # manifest schema/hash/freshness + schema 漂移 + 默认策略
pnpm build:presets --check        # 106 个生成式 preset（14 canonical + 92 specialist）是否最新
pnpm test                         # Vitest 全部（当前 76 files / 789 tests，含 canary e2e 与 config CLI）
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
| `pnpm pack:cli` | `pnpm build` 后在 `dist-package/` 生成 `ast-conductor-1.0.0.tgz` |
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
npm install -g --prefix /tmp/ast-prefix /tmp/ast-pack-test/ast-conductor-1.0.0.tgz
/tmp/ast-prefix/bin/ast --help
/tmp/ast-prefix/bin/ast doctor --json
```

发布后可直接安装：

```bash
npm install -g ast-conductor          # 或升级：npm install -g ast-conductor@latest
# 或本地 tarball
npm install -g ./ast-conductor-1.0.0.tgz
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
- `skills/` 与 `agents/`：由 `git archive HEAD skills agents` 提取的干净快照（不含工作区未跟踪/脏文件；882 个 skill 与 manifest sha256 一致）。
- `README.md`、`LICENSE`（MIT）。

说明：

- 打包后 CLI 以包根目录作为 `RUNTIME_ROOT` 与 AGI 快照根（`DEFAULT_AGI_ROOT`）；可用 `AST_AGI_ROOT` 覆盖。`packages/cli/src/paths.ts`、`packages/contracts/src/manifest.ts`、`runtime-dsh` 的 profile/presets/session 均按 dev/打包双模解析路径；dsh 子进程 env 会补 `AST_AGI_ROOT` / `AST_MANIFEST_PATH`。
- `ast doctor` 在打包快照（`agiRoot == RUNTIME_ROOT` 且无 `.git`）识别为 snapshot 模式：只做 manifest schema/hash 自检并标注 `snapshot`，不做与 AGI HEAD 的新鲜度比对；开发仓库行为不变。
- 真实中转 live 已验证 `ast chat`（CEO 直答、委派、`web_search`/`web_fetch`、MCP 工具）与 `ast run`；canary live 待测（`pnpm canary --mock` 已通过）。`ast run` live 仍未接审批桥/PolicyGuard（`ask` fail-closed），`ast chat` live 已接 `ApprovalBroker`。

## 联网搜索、MCP 与本地 Skills

### 联网搜索（`web_search` / `web_fetch`）

每个角色 preset 都挂载 `@deepseek-ai/dsh-tool-web`，guard 允许 `web_search`、`web_fetch`：

- `web_search`：走 AST 自带免 Key 的 Bing 结果 provider（`ast-bing`，RSS 优先、HTML 回退），返回标题/链接/摘要；结果带外部不可信内容标记，模型会给出可引用 URL。若配置了 DeepSeek Key/账号，也可在 `cordis.patch.yml` 把 `web.searchProvider` 切回 `deepseek-search-api` / `deepseek-official`。
- `web_fetch`：走 dsh 的 `http` fetch provider（无需凭据），返回页面正文（自动 HTML→Markdown、截断保护）。
- 以上能力在 `ast chat` 中直接可用；实测 prompt：`用 web_search 查 DeepSeek Harness，给我 3 条来源链接`。

### MCP 服务器（`ast mcp` / `/mcp`）

配置文件：`~/.ast/mcp.json`（`--scope user`）与 `<workspace>/.ast/mcp.json`（`--scope project`，默认；项目覆盖同名条目）。也支持 `AST_MCP_CONFIG` 指向显式文件。

```bash
# stdio 服务器（参数以 --arg= 形式传可避免以 - 开头的值被当作选项）
ast mcp add files --transport stdio --command npx \
  --arg=-y --arg=@modelcontextprotocol/server-filesystem --arg=.

# streamable-http 服务器；密钥用 ${credential:ENV_NAME} 模板，不落明文
ast mcp add docs --transport streamable-http --url https://mcp.example.com/mcp \
  --header 'Authorization=Bearer ${credential:DOCS_TOKEN}'

ast mcp list [--json]
ast mcp remove docs
```

- 配置在启动 dsh 时渲染为 `mcp-manager` launch patch，工具以 `mcp__<server>__<tool>` 注册；guard 只放行已配置 server 的 MCP 工具（`ast_delegate` 仍只归 CEO）。
- `env`/`headers` 中疑似密钥字段必须使用 `${credential:NAME}` 模板（值从启动进程环境变量读取），明文密钥会被拒绝写入。
- 会话内 `/mcp` 查看当前配置；修改后下一轮对话生效。实测：`ast mcp add echo ...` 后模型可调用 `mcp__echo__echo`。

### 项目本地 Skill（`ast skills add`）

```bash
ast skills add path/to/my-skill            # 目录需包含 SKILL.md（或直接传 SKILL.md），--name 可指定 id
ast skills add path/to/my-skill --force    # 覆盖已有同名 skill
ast skills list                           # 同时列出角色白名单与本地 skills
ast skills remove my-skill
```

`ast skills add` 默认复制到 `<workspace>/.ast/skills/<id>/`，加 `--scope user` 则复制到 `~/.ast/skills/<id>/`，各自登记到同层 `skills.json`。手动添加的技能按项目 `local:<id>` 和个人 `user:<id>` 区分（dsh 名称分别为 `local-<id>` 和 `user-<id>`）。同名可以共存。仅把文件放进目录不会启用，须从独立来源目录执行 `add`。`ast skills list` 和 `/skills` 会显示已启用技能。

模型和学习配置优先级从低到高：`~/.ast/config.json`（`user`）、`.ast/config.json`（`project`）、`.ast/config.local.json`（`local`，请加入项目的 Git 忽略规则）。设置 `AST_CONFIG` 时只使用该文件。`ast config get learning` 显示生效值及来源。全局自动维护必须由 `~/.ast/config.json` 明确开启，不能通过项目文件或 `AST_CONFIG` 授予。

### `ast chat` 自动复盘

真实聊天默认按会话、工作区和角色累计 **15 次模型迭代**（缺少 usage 时按工具完成数估算）。只累计有工具核对记录的成功回合。回复后，当前模型在后台判断是否有可复用的方法，优先修订同类方法，否则新建或跳过。不会每轮都写，也不要求手动 `ast skills add`。`--mock`、`ast run`、只读、取消和失败回合不触发。

- 复盘使用同一模型配置，**会额外消耗 token**，`/cost` 将后台请求和前台角色分开显示。最多取近期 6 个合格回合的截断问题、回答、核对工具名、用过的 Skill 名及最多 8 条候选索引。只有已用或与任务文字相关的自动技能附正文（合计上限 6,000 个 UTF-16 码元），不附手写技能原文、原始工具参数或返回值。复盘没有执行工具；风险筛查不等于对模型结论的独立验证。
- 自动生成 `.ast/skills/learned-<主题>/SKILL.md`，只向生成它的角色提供。完成登记后的下一轮刷新，无须重启。用 `ast skills list --role pe` 查看 PE 可加载的技能。
- 成功调用过的项目手写技能默认允许复盘更新，限 `SKILL.md` 中的 `AST:LESSON` 经验段，不改原文、脚本、附件及内置库。修改前的版本位于同层 `.ast/skill-history/<id>/`，复制回 `SKILL.md` 可回退正文。`/rewind` 不撤销文件操作。
- 默认首次建立使用记录，之后每 7 天在聊天空闲 120 分钟后或下次符合条件的聊天结束时检查。14 天未用标记为低频，30 天未用归档；只有同作用域、同角色可见性、除名称外正文与元数据相同且无附件的技能才自动合并，保留较常用的一份。归档仅停用登记，保留原目录和附件。无常驻进程，不为整理调用模型。锁定的技能不自动修改、合并或归档。

```bash
ast config set learning.autoEdit false --scope local    # 本项目不自动改手写技能
ast config set learning.userAutoEdit true --scope user # 允许维护个人技能（默认关闭）
ast config set learning.curatorEnabled false           # 关闭周期整理
ast skills pin notes                                   # 解锁用 unpin
ast skills curate                                      # 只预览；加 --apply 执行
ast skills list --archived                             # 个人库加 --scope user
ast skills restore notes                               # 恢复并锁定
AST_TEAM_CONTEXT=compact ast chat                     # 非直属专家只发所属角色和人数，保留直属委派信息
AST_SKILL_REVIEW_INTERVAL=0 ast chat  # 关闭自动复盘
AST_SKILL_REVIEW_INTERVAL=3 ast chat  # 调整触发间隔
NODE_DEBUG=ast-learning ast chat      # 查看复盘结果和 run ID
```

### 多角色用量与预算

- 切换角色时只交接未读消息；原样交接超过 6,000 个 UTF-16 码元时改用本地摘录，附会话 ID 和可见条目序号。摘要可能遗漏细节，做关键决定前按位置核对原始会话。不会删除原文，也不会为摘要额外调用模型。
- 委派时先发稳定的角色约束，后发任务 ID 和目标；重复的长任务说明只发一份。成功且通过检查的专家报告超过 4,096 字节时，先将全文保存到子 run 的 `outputs/<taskId>.md`，核对后再发首尾摘录与 `outputPath`。无法保存、失败、复核拒绝或待定时回传全文。Governor 的复核输入不缩短。
- `/cost` 分列前台、后台复盘及已报总量。缓存读占比 = 缓存读 /（未缓存输入 + 缓存读 + 缓存写），不是打折比例。前缀稳定有助于服务商复用缓存，不保证命中。复盘缺少用量时单列未报次数，不猜费用。
- `AST_SIMPLE_MODEL` 默认未开启；配置后，仅允许明确标注 `complexity: simple` 的单角色、无歧义、无独立复核委派使用一次性模型会话。手选模型、角色模型和授权策略优先；不会把轻量会话替换为常驻会话。
- `AST_ROLE_TOKEN_BUDGETS` 只计该角色在本会话中已报告的前台 Token，恢复会话后延续。默认 `soft` 只提醒；`hard` 在下一次发起任务前检查，不中断进行中的工具，单次任务可能越过额度。后台复盘不占用角色预算。

```bash
AST_ROLE_TOKEN_BUDGETS='{"ceo":80000,"cto":50000}' ast chat
AST_BUDGET_MODE=hard AST_ROLE_TOKEN_BUDGETS='{"cto":50000}' ast chat
AST_SIMPLE_MODEL='<你的中转支持的轻量模型 ID>' ast chat
# 可选：复盘模型每百万 token 的美元单价，下列数值仅为演示，按实际合同替换。
AST_REVIEW_USD_PER_MTOK='{"demo":{"input":1,"cached":0.1,"output":2}}' ast chat
```

## 终端交互与斜杠命令

- 输入框在任务运行中仍可编辑：`Enter` 会在 dsh 支持时把消息注入当前回合（`session/prompt` 下一步读取）；不可注入或消息点名了另一个角色（如 `需要cpo…`、`@cpo`）时排队为定向下一轮（状态行显示 `排队 N`）。`/model`、`/effort`、`/context`、`/cost`、`/monitor` 等只读/即时命令可立即执行。
- `/model [name]` 切换当前会话模型（`/model default` 恢复配置默认）；`/effort [off|low|high|max]` 设置思考强度（`/effort default` 清除）。两者持久化当前会话并在下一回合回收 dsh 进程、以新路由 `session/resume`，保留上下文。
- `/context` 查看各角色最近一次请求的上下文 token / 窗口占比；`/cost` 查看本会话按角色与总计的输入/输出/缓存/推理 token（不臆造费用）。
- `/monitor` 查看运行中回合的代理、耗时、当前活动与排队数；状态行也会显示处理中耗时和排队数。
- `/resume` 打开会话选择器，方向键切换并预览最近消息，Enter 恢复；也仍可直接 `/resume <会话 id>`。
- `/rewind` 打开回退轮次选择器，预览选中轮次的问答，Enter 回到该轮之前；也仍可直接 `/rewind <N>`（截断消息/运行/审批/事件，清空 `agentSessions`/`agentSeen` 并关闭旧 dsh 会话，下回合以剩余可见对话交接重建）；**不回退工作区文件**。
- `/cwd [path]`（别名 `/cd`、`/workspace`）在会话中切换工作区：通过 dsh `session/working-directory/set` 更新所有活跃角色会话并在新角色会话启动时沿用；`dsh-home` 仍锚定在原始会话工作区，切换后可继续 `/resume`；下一回合工具与 sandbox `workspace-write` 边界跟随新目录。
- `ast update [--check] [--json]` 检查 npm 上 `ast-conductor` 最新版本，较新时执行 `npm install -g ast-conductor@latest`（`--check` 只检查不安装）；更新会备份并恢复本机新增的 `agents/`、`skills/` 文件，同路径的上游文件以新包为准。
- 保留：`/agent`、`/ceo`、`/ask`、`/team`、`/route`、`/skills`、`/memory`、`/receipt`、`/copy [N]`、`/clear`、`/new`、`/resume`、`/history`、`/export`、`/config`、`/doctor`、`/shortcuts`、`/help`、`/quit`。
- 委派超时：被委派的子 agent **默认不设超时**（跑到完成或用户 Esc/Ctrl-C 取消）；`--delegate-timeout-ms <ms>` / `AST_DELEGATE_TIMEOUT_MS` / `~/.ast/config.json` 的 `delegate.timeoutMs` 可设子 run 时限（`0` = 不限制）。外层 MCP `ast_delegate` 调用默认安全上限 24 小时，可用 `--delegate-tool-timeout-ms` / `AST_DELEGATE_TOOL_TIMEOUT_MS` / `delegate.toolTimeoutMs` 调整，且必须大于子 run 时限（未显式设置时会自动取更大值）。

## CLI 命令

```text
ast chat [--workspace <dir>] [--kit <id>] [--mock] [--resume [session-id]]
         [--mock-approval <action>] [--approval-timeout-ms <ms>]
         [--delegate-timeout-ms <ms>] [--delegate-tool-timeout-ms <ms>]
         [--timeout-ms <ms>] [--manifest <path>] [--runs-dir <dir>]
         [--sessions-dir <dir>]
ast sessions list [--workspace <dir>] [--sessions-dir <dir>] [--json]
ast sessions show <session-id> [--workspace <dir>] [--sessions-dir <dir>] [--json]
ast run "<goal>" [--workspace <dir>] [--kit <id>] [--mock] [--json]
                 [--timeout-ms <ms>] [--manifest <path>] [--runs-dir <dir>]
ast receipts show <run-id> [--workspace <dir>] [--runs-dir <dir>] [--json]
ast memory review [--workspace <dir>] [--manifest <path>] [--json]
ast skills list [--workspace <dir>] [--role <id>] [--json]
ast skills add <dir|SKILL.md> [--name <id>] [--workspace <dir>] [--force] [--json]
ast skills remove <id> [--workspace <dir>] [--json]
ast mcp list|add|remove ... [--workspace <dir>] [--json]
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
pnpm ast chat --workspace examples/project-overlay --mock --resume
pnpm ast sessions list --workspace examples/project-overlay
pnpm ast sessions show <session-id> --workspace examples/project-overlay
pnpm ast receipts show <run-id> --workspace examples/project-overlay

# 模型配置（引导式 / 非交互 / 校验；不打印密钥值）
pnpm ast config
pnpm ast config set models.baseURL https://newapi.hanxai.cn/v1
pnpm ast config set models.roleModels.ceo deepseek-v4-flash
pnpm ast config list --json
pnpm ast config validate --json

# 环境/配置诊断（overlay effective、字段来源、diff、模型配置、dsh、profile）
pnpm ast doctor --workspace examples/project-overlay --json

# 技能白名单、本地 skill 与待审记忆
pnpm ast skills list --workspace examples/project-overlay --role ceo --json
pnpm ast skills add ./my-skill --workspace /path/to/workspace
pnpm ast mcp list --json
pnpm ast mcp add echo --transport stdio --command node --arg=/path/to/server.mjs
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

CI：仓库根 `.github/workflows/runtime-ci.yml` 提供独立 `runtime` job（Node 26.15.1 + pnpm 11.7.0，`working-directory: runtime/ast-conductor`）执行上述校验/测试，另有 `agi-guard` job 跑 AGI 既有 `validate:strict` 与 `check:architecture`，确保 `runtime/` 子目录不影响 882 skills 计数与资产/运行时边界。CI 不配置真实模型密钥、不运行 live 模型，也不把 `build`/`lint` 占位当通过项。

## 边界

- **只读消费 AGI canonical**：`config/*.json` 与 `skills/*/SKILL.md` 编译为 `runtime-manifest.json` 并记录 sha256，不复制、不修改 AGI 源树。
- **不在本目录放 canonical `SKILL.md`**：仅 `examples/**/.ast/skills/*/SKILL.md` 作为示例夹具存在，不污染 AGI 882 skills 计数。
- **不 fork dsh**：dsh 作为锁版本子进程运行；默认每 session 临时隔离 `DSH_HOME`/`DSH_AGENTS_HOME`，不读写 `~/.dsh`，不触碰 `web` profile。
- **密钥不落盘**：provider key 仅从环境变量 / credential seam 读取；配置只存 `apiKeyEnv` 名称；日志/错误不输出密钥值。
- **生成物不手改**：`packages/contracts/generated/`、`config/schemas/`、`packages/runtime-dsh/presets/` 由 `scripts/` 重写并参与校验。
- **策略唯一源**：路由/权限/角色规则在 contracts + manifest policy；overlay 与 DIY hook 只能收紧；不写死垂直场景关键词表，不把策略写进 persona 代替执行。
- **记忆安全**：L1 canonical 只读；低风险自动晋升仅限当前角色/项目 L3；敏感内容拒绝入库；canonical/vault 只产出待审 diff，永不自动写。

## 边界与已知限制

- **真实中转 live 状态**：`ast chat` 已用 `newapi.hanxai.cn` / `deepseek-flash` 验证 CEO 直答、委派、`web_search`/`web_fetch` 与 MCP 工具调用；`ast run` live 可用；canary live 待测。`ast run` / `ast chat` 不带 `--mock` 需要模型配置（`~/.ast/config.json`、`<workspace>/.ast/config.json` 或 `AST_CONFIG` 的 `models.baseURL/apiKeyEnv/defaultModel`）、对应环境变量与 dsh 0.3.0-rc.4；真实调用涉及模型成本（见 ADR 0002）。
- **`ast run` live 未接审批桥与 PolicyGuard**：live `ast run` 直接构造 `DshExecutor`（无 `approvalHandler`，`ask` 会 fail-closed），也未向 conductor 注入 `PolicyGuard`；策略下限仍由 manifest、SkillBinder、TaskPacket 校验与 dsh hooks 执行。`ast chat` live 已通过 `ApprovalBroker` 接审批桥；`--mock --mock-approval` 可离线演练审批门。
- **回执状态**：成功路径默认 `pending`；仅当 plan 含可调度 Governor 复核任务且满足结构化 approve 裁决、产物、全部 verification checks（task 成功、skill 白名单、审批下限、契约绑定）时才为 `verified`。真实 Governor 会话已提供专属 `governor.review` 工具（仅 governor 作用域注册），依赖任务会把上游任务输出与产物名注入 prompt；工具成功结束会自动记录 `governor-review.json` 产物事件。演示 `ast run --mock`（ceo+cto，无 Governor 任务）仍为 `pending`；`pnpm canary --mock` 走四阶段流程产出 `verified`。`validateReceipt` 会拒绝不完整的 `verified`。
- **dsh 版本**：当前锁定 `0.3.0-rc.4`；本机若只有其他版本，`ast doctor` / `ast config validate` 报 `AST_DSH_VERSION_MISMATCH`（config validate 记为 warn，不阻止配置本身成功），真实执行会被拒绝（不会自动安装或修改 dsh）。`ast doctor --init-profile` 参数保留但未实现（不写文件）；真实 dsh session 会在临时隔离 `DSH_HOME` 内自动 `initProfile`。
- **specialist preset 边界**：92 个 specialist 现有 `ast-<id>` 叶子 preset，manager 可通过 `tool-subagent` 拉起直属 specialist；但 specialist 的 skill 白名单为空（`ast-role` 四列表均为空，skill 调用按 `AST_SKILL_NOT_ALLOWED` 拒绝），persona 仅来自 manifest 字段（不含 AGI 源文件全文），且不能继续委派。specialist 仍不进入 `manifest.roles` / `roster`（团队段 A 段保持 14 个 canonical 角色）。
- **`.ast/` 部分字段未消费**：`.ast/overrides/cordis.patch.yml` 不被读取；`skills.extraRoots` 仅声明（实际扫描 `.ast/skills/<id>/SKILL.md`）；`memory.knowledgeRoots` / L4 检索器未实现；`ui.panels` 仅占位。
- **本地角色无 dsh preset**：`.ast/roles` 角色可进入 manifest/计划/白名单与 mock 链路，但不能作为独立 `ast-<role>` dsh preset 进程执行。
- **`ast run`/`ast chat` 不会自动抽取记忆**：候选抽取与晋升需通过 `@ast/memory` API / `promoteLowRisk` 显式调用；`ast memory review` 负责审阅与审计。
- **构建 / lint / npm 发布**：`pnpm build` 生成 `dist-package/`；GitHub Actions 在推送 `ast-v<version>` tag 时自动测试、打包并 `npm publish --provenance`（npm 新版本 staged publishing 需在 npmjs.com 批准后进入 `latest`）；当前线上最新为 `1.0.0`。`pnpm lint` 仍是 exit 1 占位。
- **联网搜索**：默认 `ast-bing` 为免 Key 的 Bing RSS/HTML 抓取；结果摘要可能受引擎限流或无结果影响，需要更高稳定性时可在 profile patch 改 `web.searchProvider` 为 DeepSeek 搜索并提供凭据。`web_fetch` 为匿名 HTTP，不支持需要 JS/登录的页面与 PDF。
- **MCP / 本地 skill**：MCP 工具与本地 skill 对所有角色可用（用户显式配置即授权）；MCP 服务器生命周期由每次 dsh 进程启动加载，配置变更下一轮对话生效；本地 skill 目前只加载 `SKILL.md` 主体，复制整个目录但引用资源按现有 skill-provider 规则处理。
- **前端**：v1 无 Web/Electron/Tauri；仅保留 `docs/frontend.md` 规划。
