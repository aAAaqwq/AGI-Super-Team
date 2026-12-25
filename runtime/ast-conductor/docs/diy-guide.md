# AST Conductor DIY 指南

本指南说明如何在不改核心代码的前提下，用项目 `.ast/` 覆盖与 DIY 插件扩展 AST Conductor。
所有结论以当前代码为准；**未实现的扩展面会明确标注**。

## 1. `.ast/` 目录

使用方项目根目录下：

```text
<project>/
├─ .ast/
│  ├─ config.json                       # 项目配置（必须含 version / contract / execution）
│  ├─ roles/<role-id>/                  # 项目本地角色（至少一个文档；建议 4 个 md + role.json）
│  │  ├─ IDENTITY.md
│  │  ├─ SOUL.md
│  │  ├─ MEMORY.md
│  │  ├─ TOOLS.md
│  │  └─ role.json                      # 可选：结构化角色元数据
│  ├─ skills/<skill-id>/SKILL.md        # 项目本地技能
│  ├─ memory/ast.sqlite                 # L3 记忆库（gitignore，运行时创建）
│  ├─ runs/<run-id>/                    # 回执/事件（gitignore，运行时创建）
│  └─ chat-sessions/                    # 本地聊天会话（可选，gitignore）
└─ ...
```

- 配置文件必须符合 `config/schemas/project-config.schema.json`（`ProjectConfigSchema`）。
- 不允许绝对路径、`~`、盘符、反斜杠、`..` 段、明文密钥。
- `.ast/` 只做**增量声明**与**策略收紧**，不能删除/覆盖 canonical 角色、技能或策略下限。
- 当前运行时不读取 `.ast/overrides/cordis.patch.yml`；`skills.extraRoots` 目前仅作声明字段（实际扫描 `.ast/skills/<id>/SKILL.md`）；`memory.knowledgeRoots` 尚无检索器消费。

## 2. `.ast/config.json`

最小示例：

```json
{
  "version": 1,
  "contract": {
    "source": "agi-super-team",
    "ref": "e1c967ee45499267025726e50fea2d60d32aced5"
  },
  "execution": {
    "executor": "dsh",
    "profile": "ast-conductor",
    "workspace": "."
  }
}
```

字段说明（`ProjectConfigSchema`）：

| 字段 | 必填 | 说明 |
|---|---|---|
| `version` | 是 | 固定 `1`。 |
| `contract.source` | 是 | 小写标识符，例如 `agi-super-team`。 |
| `contract.ref` | 是 | 40–64 位小写十六进制 git commit；必须等于 `runtime-manifest.json` 的 `source.commit`，否则 `AST_CONTRACT_STALE`。 |
| `execution.executor` | 是 | 当前只能是 `dsh`（mock 通过 CLI `--mock`，不走配置）。 |
| `execution.profile` | 是 | dsh profile 名；默认/推荐 `ast-conductor`。 |
| `execution.workspace` | 是 | 相对工作区路径（`.` 或子目录）；用于 run 工作目录与 artifact/相对路径解析。 |
| `kit` | 否 | 覆盖委派团队计划自动匹配的 starter kit；未知 kit → `AST_KIT_INVALID`。 |
| `roles.extra` | 否 | 本地角色目录列表，必须形如 `.ast/roles/<id>`，且目录确实存在；每项对应 `project:<id>`。 |
| `skills.extraRoots` | 否 | 技能附加根声明；当前运行时实际读取 `.ast/skills/<id>/SKILL.md`。 |
| `skills.bindings` | 否 | `角色 id -> 技能 id[]`；可绑定到 canonical 角色或本地角色。 |
| `memory.l3Path` | 否 | L3 SQLite 路径（相对 effective workspace）；`ast memory review` 优先使用。 |
| `memory.knowledgeRoots` | 否 | 未来 L4 检索根；当前无消费方。 |
| `policy` | 否 | 只允许收紧，见 §4。 |
| `models` | 否 | OpenAI 兼容中转配置；与 `~/.ast/config.json` 合并（项目覆盖 home；`AST_CONFIG` 为唯一来源）。 |
| `ui.panels` | 否 | 面板声明占位（`org`/`skills`/`runs`/`memory`/`reviews`/`receipts`）；v1 无前端消费。 |

### `models` 段

```json
{
  "models": {
    "baseURL": "https://<relay-host>/<api-root>",
    "apiKeyEnv": "RELAYROUTER_API_KEY",
    "defaultModel": "<model-id>",
    "roleModels": { "ceo": "<model-id>", "cto": "<model-id>" },
    "timeoutMs": 60000,
    "streamIdleTimeoutMs": 120000
  }
}
```

- `apiKeyEnv` 是环境变量名，**不能写密钥值**；出现 `apiKey`/`secret`/`token` 等明文字段会被拒绝（`AST_CONFIG_PLAINTEXT_SECRET`）。
- 模型解析顺序：请求显式 `model` → `roleModels[role]` → `defaultModel`；不会静默切换模型。
- 同名配置合并规则：`~/.ast/config.json` 先，`<workspace>/.ast/config.json` 后（后者覆盖，`roleModels` 按键合并）；设置 `AST_CONFIG` 时只用该文件。
- 中转配置供 dsh 角色会话与 `pnpm routing:eval --live`（CEO 委派决策评测）使用；`ast run` 已迁移为 CEO `chatTurn`，新会话路径的真实中转 live 与 canary live 仍待用户批准后验证。详见 `docs/adr/0002-openai-compatible-relay.md`。

### 用 `ast config` 管理模型配置

`~/.ast/config.json` 是用户级默认配置；`<workspace>/.ast/config.json` 的 `models` 段可覆盖它。`ast config` 命令套件负责这两处的读写与校验（不另造 dsh profile 配置系统；dsh 版本由 `ast doctor` / `ast config validate` 检查）：

```bash
# 引导式 setup（无子命令等价；非 TTY 会提示改用非交互子命令）
ast config
ast configure

# 非交互读写（全部支持 --json，输出无 ANSI；错误为人话 + AST 码）
ast config file                                    # 打印目标路径，不写文件
ast config list                                    # effective 配置 + 每字段来源（home/project/env/default）
ast config get models.baseURL
ast config get models.roleModels.ceo
ast config set models.baseURL https://newapi.hanxai.cn/v1
ast config set models.apiKeyEnv HANXAI_CN_API_KEY
ast config set models.defaultModel deepseek-v4-flash
ast config set models.roleModels.ceo deepseek-v4-flash
ast config set models.timeoutMs 60000
ast config unset models.roleModels.ceo
ast config patch '{"models":{"defaultModel":"deepseek-v4-flash","roleModels":{"cto":"..."}}}'
ast config patch @model-patch.json
ast config schema                                  # models 的 JSON Schema + 允许键
ast config validate                                # 配置/凭据/dsh 版本校验
```

行为约定：

- 目标文件：默认 `~/.ast/config.json`；`--scope project --workspace <dir>` 写 `<dir>/.ast/config.json`；`AST_CONFIG` 已设置且未显式 `--scope` 时操作该文件并在输出中提示。
- 写入原子性：同目录临时文件 + rename；不修改目标字段以外的内容。
- 校验：`baseURL` 必须为 http(s) API root（不能以 `/chat/completions` 结尾）；`apiKeyEnv` 必须匹配 `^[A-Z][A-Z0-9_]*$`；`roleModels` 的 role 必须是 canonical kebab-case 或 `local:`/`project:` 前缀；`timeoutMs` 1000–600000、`streamIdleTimeoutMs` 1000–3600000；未知键 `AST_CONFIG_UNKNOWN_KEY`，明文字段/值 `AST_CONFIG_PLAINTEXT_SECRET`，写入失败 `AST_CONFIG_WRITE_FAILED`。
- 项目文件是 `ProjectConfig`（含 `version`/`contract`/`execution` 等）时，只改 `models` 段；写入后按 `ProjectConfigSchema` 校验（失败则不写），其他字段原样保留。项目文件也可以是仅含 `models` 的 model-only 文件（与 home 合并）。
- `unset` 对未设置的键/角色幂等成功（`changed:false` 并给出提示）。
- `config validate` 报告：缺失/非法/明文密钥给出 `AST_CONFIG_*` 码；凭据 env 缺失给出 `AST_MISSING_CREDENTIAL`（只显示 present/missing (redacted)）；dsh 缺失/版本不一致给出 `AST_DSH_MISSING` / `AST_DSH_VERSION_MISMATCH`（warn，不阻塞配置校验退出 0）。任何输出都不打印密钥值。

`ast config` 写入的文件格式与上面的 JSON 示例一致；`ast config list --json` 可看到每个字段来自 `home`/`project`/`env`/`default`（如未设置的超时显示默认值与 `default` 来源）。

## 3. 本地角色（`.ast/roles/<id>/`）

- 目录名即裸 id，必须匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$`。
- 目录内至少要有一个文档（任意文件名，UTF-8）；每个文件都会以 `.ast/roles/<bare>/<name>` 记录 sha256 与 bytes。
- 推荐 `IDENTITY.md` / `SOUL.md` / `MEMORY.md` / `TOOLS.md`；`role.json` 可选，字段如下（全部可选）：

```json
{
  "name": "Local Echo",
  "focus": "Echo a request with a concise structured recap.",
  "trigger": "Use when a project-local role is needed to echo a request.",
  "outputs": ["Local echo summary"],
  "boundary": "Limited to project-local overlay work; canonical policy still applies.",
  "doNotUseWhen": "Do not use for canonical AGI executive decisions.",
  "skills": {
    "required": [],
    "optional": [],
    "harnessSpecific": [],
    "recommendedExternal": []
  }
}
```

- 缺省回退：`name` 取 `IDENTITY.md` 的第一个 `# 标题`，`focus` 取第一段正文；其余字段有安全默认值（边界默认限定在 overlay 内，不适用于 canonical 工作）。
- 本地角色不遮蔽 canonical 角色；id 会加命名空间前缀。
- `skills` 里引用的 id 必须在有效 manifest 中存在（全量校验，即使当前层不使用）。
- 本地角色不会自动获得 dsh preset（`ast-<role>` 仅从 canonical manifest 生成）；因此当前只能参与 manifest/计划/白名单校验，真实 dsh 执行仍以 canonical `ast-*` preset 为主。

## 4. 本地技能（`.ast/skills/<id>/SKILL.md`）

- 目录名即裸 id，匹配 `^[a-z0-9]+(?:[-_][a-z0-9]+)*$`。
- `SKILL.md` 需有 YAML frontmatter 的 `name` 与 `description`（也支持无 frontmatter 时回退首个标题/段落，但强烈建议显式 frontmatter；description 建议 ≤180 字）。
- 有效 id 为 `<namespace>:<id>`（默认 `project:`），path 为 `.ast/skills/<bare>/SKILL.md`，并记录 sha256/bytes。
- 与 canonical 重名或同路径 → `AST_DUPLICATE_ID`（不遮蔽）。
- 必须通过 `skills.bindings` 显式绑定到角色才能在 `SkillBinder` 的 `skill_allowlist` 中出现；未绑定角色不可见。
- canonical 角色**只能**绑定本地技能；把 canonical 技能额外绑定给 canonical 角色会被 `AST_POLICY_DENIED` 拒绝（不能借 overlay 扩权）。

## 5. 命名空间与策略收紧

### 命名空间

- `.ast/` 默认命名空间 `project`；有效 id 为 `project:<name>`。
- `applyOverlay` / `readOverlayDirectory` 也支持 `namespace: 'local'`（程序化 API / 测试）；此时 id 必须是 `local:<name>`，且 `project:` 前缀会被 `AST_NAMESPACE_REQUIRED` 拒绝。
- 裸 id 自动补当前命名空间；显式前缀必须与当前命名空间一致。
- CLI 当前固定按 `project` 读取 `.ast/`；`local:` 目前只通过 contracts API 使用。
- 本地角色/技能的 `role.json`/`skills` 引用、`skills.bindings` 与 `roles.extra` 必须一致；未知角色 → `AST_UNKNOWN_ROLE`，缺失技能 → `AST_SKILL_MISSING`。

### 策略只收紧（`contracts/overlay.ts`）

| overlay 字段 | 允许 | 拒绝（`AST_POLICY_DENIED`） |
|---|---|---|
| `preset` | `standard → strict` | `strict → standard` |
| `humanApprovalRequired` | 追加类别 | 无法删除 canonical/floor 类别 |
| `maxDepth` | 降低 | 提高 |
| `maxConcurrentChildren` | 降低 | 提高 |
| `allowUndeclaredTools` | 省略或 `false` | `true` |

硬下限（`default-policy.json` 的 `absoluteFloor`）：`publish`、`deploy`、`payment`、`live-trade` 与 `maxDepth=2`、`maxConcurrentChildren=2`、`allowUndeclaredTools=false`。任何 overlay 或插件都不能放宽。

## 6. 示例：`examples/project-overlay`

内容：

- `.ast/config.json`：`contract.ref` 绑定 manifest commit；`execution.executor=dsh`、`profile=ast-conductor`；`roles.extra=[".ast/roles/local-echo"]`；`skills.bindings` 把 `project:local-echo-skill` 绑定给 `ceo` 与 `project:local-echo`。
- `.ast/roles/local-echo/`：`IDENTITY.md` / `SOUL.md` / `MEMORY.md` / `TOOLS.md` / `role.json`。
- `.ast/skills/local-echo-skill/SKILL.md`：合规本地技能（frontmatter `name`/`description`）。

在 `runtime/ast-conductor/` 下逐步验证：

```bash
export PATH="$HOME/.nvm/versions/node/v26.15.1/bin:$PATH"

# 1) 只读检查 effective 配置（expected: applied；roles 14→15；skills 880→881）
pnpm ast doctor --workspace examples/project-overlay --json

# 2) 查看有效角色与技能白名单（ceo 的 optional 含 project:local-echo-skill）
pnpm ast skills list --workspace examples/project-overlay --role ceo --json
pnpm ast skills list --workspace examples/project-overlay --json

# 3) 离线 mock 端到端（不联网、不启动 dsh）
pnpm ast run "梳理内部技术文档结构并给出技术方案" \
  --workspace examples/project-overlay --mock --runs-dir /tmp/ast-runs

# 4) 复现可重复 demo（临时工作区，自动清理）
pnpm demo:ast-run
```

预期要点（当前 manifest：AGI commit `e1c967ee45499267025726e50fea2d60d32aced5`）：

- canonical：roles 14 / skills 880，`contract_hash=e56a10fef0c1…`。
- effective（project overlay）：roles 15 / skills 881，`contract_hash=f5fc33f8fad8…`，`overlay_hash=9b7d0da4007d…`。
- ceo 白名单 15（14 canonical + 1 本地），cto 14；demo 回执 `skills_invoked=28`。
- `ast doctor` 可能因缺少模型配置或 dsh 版本/`~/.dsh` profile 返回非零退出或警告；overlay 检查本身应为 `ok`。

## 7. 示例：`examples/diy-plugin`

该目录是**模板**，不会自动加载：

- `package.json`：示例包元数据（`@ast/diy-plugin-example`，依赖 `@ast/contracts`）。
- `src/index.ts`：
  - `DIY_PLUGIN_MANIFEST` / `createDiyPolicyHook`：命名空间 policy hook，规则只能 `deny` 或 `ask`，拒绝 `allow`；`validateDiyPolicyRules` 校验命名空间、重复 id、动作集合。
  - `DIY_SKILL_PROVIDER_MANIFEST` / `createDiySkillProvider`：静态命名空间 skill provider 骨架（`list`/`load`），校验 id 命名空间、描述 ≤180、重复 id。
  - `ExecutorAdapter` 说明：实现 `packages/executors/src/adapter.ts` 的 `capabilities/createSession/prompt/cancel/events/close`；不支持的能力 fail loud。
- `README.md`：复制、声明 manifest、保持策略只收紧、显式接入 loader 的步骤。

契约与安全护栏：

- 插件 id 必须为 `project:<name>` / `local:<name>`；canonical id 会被 `AST_NAMESPACE_REQUIRED` 拒绝。
- `DiyPluginSchema` 的 `kind`：`executor` / `skill_provider` / `policy` / `ui_panel` / `cli_command` / `memory_backend` / `retriever`；需声明 `capabilities`（streaming/cancel/resume/approval）与 `permissions`（tools.allow/deny、network、filesystem）。
- `validateDiyPlugin()` 在接入前校验 manifest；诊断/receipt `extension_manifest` 应记录 `{id, kind, version, sha256}`。
- 策略插件不能删除人工批准下限，不能允许未声明工具；skill provider 仍受 manifest 白名单与 sha256 校验约束；密钥不进 manifest/config。
- 当前 `packages/cli` 尚未实现通用的 DIY 插件自动发现/加载器；使用模板需在自有入口显式 import 并校验（参考 `tests/integration/diy.test.ts`）。

## 8. DIY 扩展点一览

| 扩展点 | 接口 / 文件 | 当前状态 | 约束 |
|---|---|---|---|
| 角色 | `.ast/roles/<id>/` + `role.json`；`RoleSchema` | 已实现 overlay | 命名空间；至少一个文档；skills 必须存在；不遮蔽 canonical；无本地 dsh preset。 |
| 技能 | `.ast/skills/<id>/SKILL.md`；`SkillIndexEntrySchema` | 已实现 overlay | 命名空间；仅绑定角色可见；sha256 记录；不遮蔽 canonical。 |
| Kit | `config/team-manifest.json` / manifest `kits`；`KitIdSchema` 支持 `project:`/`local:` | manifest 支持命名空间；overlay 不能新增 kit | 只能选择 manifest 已有 kit；新增 kit 需改 canonical/未来扩展。 |
| Model 路由 | `.ast/config.json` `models`；`provider-config.ts` | 已实现配置与 patch 生成 | 仅 env 名存密钥；无静默模型切换；路由评测已改为 CEO 委派决策（`pnpm routing:eval`）；真实中转 live 待在新会话路径复测。 |
| Policy / Hook | `PolicyOverlaySchema`；`PolicyGuard`；`diy-plugin` policy hook | overlay 与 hook 模板已实现；dsh host hooks 已实现 | 只能收紧；hard floor 不可放宽；hook 只能 deny/ask。 |
| Skill Provider | `role-plugin.mjs` + `skill-provider.mjs`；`DiySkillProvider` 模板 | 内置角色 provider 已实现；DIY provider 仅模板 | 命名空间；manifest 白名单与 hash 仍生效；需显式加载。 |
| Executor | `ExecutorAdapter`（`packages/executors/src/adapter.ts`）；`DshExecutor` / `MockExecutor` | 接口 + dsh/mock 已实现；ACP/Claude Code/Codex 等未实现 | 必须声明 capabilities；不支持能力 fail loud；子进程/协议隔离。 |
| 记忆后端 | `MemoryStore`（`packages/memory/src/store.ts`） | SQLite 默认实现；可替换接口 | 支持 source_event_ids/status/scope；L1 只读；不自动写 canonical/vault。 |
| 知识检索 (L4) | `Retriever`（SPEC 规划） | **未实现** | 计划只读且返回路径引用。 |
| CLI 命令 | `packages/cli/src/index.ts`；`diy-plugin` `cli_command` kind | 内置命令已实现；插件命令未实现 | 薄客户端；业务逻辑回到 conductor。 |
| UI 面板 | `packages/ui`（SPEC 规划）；`ui.panels` 占位 | **未实现**，v1 不做 | 见 `docs/frontend.md`；未来只能通过 Conductor API 读写。 |
| 记忆路径 | `.ast/config.json` `memory.l3Path` | 已实现（CLI） | 相对 effective workspace；不写 canonical/vault。 |

## 9. 校验命令

安装为独立 CLI 后可直接使用（`npm install -g ./ast-conductor-0.1.0.tgz` 或发布后 `npm install -g ast-conductor`）：

```bash
ast --help
ast config --help
ast config list --json                  # effective 模型配置 + 字段来源
ast config validate --json              # 配置/凭据/dsh 版本校验
ast doctor --json                       # 打包快照自动识别 snapshot 模式
ast skills list --json
ast run "<goal>" --mock --json --runs-dir /tmp/ast-runs
```

开发仓库内（`runtime/ast-conductor/`）：

```bash
export PATH="$HOME/.nvm/versions/node/v26.15.1/bin:$PATH"

pnpm ast doctor --workspace <project>            # 人读报告：overlay/effective/字段来源/diff
pnpm ast doctor --workspace <project> --json     # 机器可读；无密钥/绝对路径
pnpm ast doctor --workspace <project> --strict   # 警告也非零退出
pnpm ast config list --workspace <project> --json
pnpm ast config validate --workspace <project> --json
pnpm validate:contracts                          # manifest schema/hash/freshness + schema 漂移 + 默认策略
pnpm build:presets --check                       # 14 个生成式 preset 是否最新
pnpm typecheck
pnpm test
```

补充：

- `pnpm validate:contracts` 默认以当前 AGI 仓库 `HEAD` 编译比对 manifest；若 AGI canonical `config/` 或 `skills/` 有变更，需先 `pnpm sync:agi --ref <commit>` 并同步 `.ast/config.json` 的 `contract.ref`。
- `pnpm build:presets` 会从 manifest 重写 `packages/runtime-dsh/presets/ast-*.patch.yml`；不要手改生成物。
- `pnpm build` 生成独立安装包 `dist-package/`（可 `npm pack ./dist-package` / `npm install -g`）；`pnpm lint` 当前仍是占位（exit 1），不要把它当校验通过项。
- 示例初始化可从 `examples/project-overlay` 复制 `.ast/` 后修改；先跑 `ast doctor --workspace <project> --json` 确认 `overlay.status == "applied"` 再执行 run。
