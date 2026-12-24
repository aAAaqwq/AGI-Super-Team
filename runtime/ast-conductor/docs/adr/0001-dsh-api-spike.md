# ADR 0001: dsh 0.3.0-rc.4 API spike（T0.1）

- **状态**：已接受（spike 完成，供 Phase A/C 实施引用）
- **日期**：2026-12-23
- **范围**：`@deepseek-ai/dsh@0.3.0-rc.4` 的 profile 启动、SDK JSON-RPC、Cordis hooks、skill provider、subagent preset/capability
- **探针**：`runtime/ast-conductor/spikes/dsh-probe/probe.mjs`（`package.json` 同目录）
- **证据运行**：`DSH_PROBE_APP=/tmp/dsh-spike/app node runtime/ast-conductor/spikes/dsh-probe/probe.mjs` → `91/91 checks passed, 1 warning`，退出码 0

## 1. 结论摘要

| # | 问题 | 结论 |
|---|---|---|
| 1 | 专用 profile 如何创建并 boot | 可行。`dsh --profile <name> --from-default-profile <template>` 创建非内置 profile；`package.json` 的 `dsh.profile.bundles` 是有序 bundle 层，随后是 profile `cordis.patch.yml` → `$DSH_HOME/cordis.patch.yml` → `--patch` → telemetry 开关。要 per-role preset，模板应选 **`sdk-preset`**（不是 `sdk`）。 |
| 2 | SDK JSON-RPC 能否按会话/角色选不同 agent preset | **不能**。协议 `initialize` / `session/*` 都无 preset 参数；`sdk-preset` 每个进程所有新会话都用 registry default，恢复会话用日志记录的 preset。可行退路：① 每角色独立 dsh 进程/profile（或 `--patch` 覆盖 default）；② 单进程 Host 插件在 `agent/created` 调 `ctx.agentPresets.select(agent, role)`（已实测，须在首轮前）；③ subagent `agentPreset`（已实测）；④ hooks/skill 层过滤做纵深防御。 |
| 3 | Cordis hooks 事件名/载荷/deny·ask/注入 system prompt | 五个事件在 0.3.0-rc.4 全部存在并已实测触发。`agent/pre-step`、`system-prompt/assemble`、`tools/pre-execute`、`tools/post-execute` 是 waterfall（必须调用 `next()` 或返回决策短路）；`agent/turn-stopping` 是 serial（无 `next()`）。`pre-execute` 可返回 `allow` / `deny{reason,info?}` / `cancel` / `ask{reason?,displayReason?}`；无审批通道时 `ask` fail-closed 为 `APPROVAL_UNAVAILABLE`。system prompt 用 `ctx.systemPrompt.section()` / `context()`（按 scope 生效），`system-prompt/assemble` 仅做表现层 waterfall。 |
| 4 | 自定义 skill provider 注册与按 agent 过滤 | 可行。`ctx.skills.registerProvider((control) => ({name, list, get}))`，登记进**调用方 ctx 的 scope 层**；读取时合并 global + 查看 scope 链，最近层同名胜出。provider 的 `list(options)` 只收到 `SkillLookupOptions {cwd?, host?, signal?}`，**不含 agent/role**——按角色过滤必须先按角色/预设分 scope 注册（preset 插件行或 `agent.ctx.get('skills')`）。catalog 只含 name/description；正文只在 `skill({name})` 调用时由 provider `get()` 按需读取。 |
| 5 | subagent preset / capability 接口 | 可行。`SubagentCapabilities {agentOptions, agentPreset, outputSchema, depthLimit}`；`spawn` provider 四项全 true（仅 in-process spawn 支持独立 `agentPreset`）。tool 配置支持 `agentPreset` / `allowedAgentPresets`（模型可选 enum）/ `maxDepth`（0 禁止再委派，数值需 provider `depthLimit`）；host 设置 `subagent.maxDepth=1`、`subagent.maxActiveSubagents=8`（每棵树）。实测：allowlist 拒绝 `standard`，叶子 `maxDepth:0` 返回 `subagent depth N exceeds maxDepth 0`。 |

## 2. 版本、环境与证据

### 2.1 版本对照

| 对象 | 版本 / 事实 | 证据 |
|---|---|---|
| 本机全局 `~/.local/bin/dsh` | **0.2.1-rc.3**；`package.json` 无 `engines`；现有 `~/.dsh/profiles/{sdk,rescue,superagent}`（未触碰） | `~/.local/lib/node_modules/@deepseek-ai/dsh/package.json`；`dsh --version` |
| 旧 `sdk` profile | `bundles: [@deepseek-ai/dsh-base, @deepseek-ai/dsh-sdk-app]`；`cordis.patch.yml` 为 `[]` | `~/.dsh/profiles/sdk/{package.json,cordis.patch.yml}` |
| 旧模板集 | 无 `sdk-preset`；`sdk` 模板同 0.3.0 | `~/.local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js` |
| npm 目标版本 | **0.3.0-rc.4**（`dist-tags.latest`）；`next=0.3.0-rc.5`、`alpha=0.4.0-alpha.1` | `npm view @deepseek-ai/dsh dist-tags --json` |
| 0.3.0-rc.4 `engines.node` | **`^24.22.3 \|\| >=26.13.1`** | `npm view @deepseek-ai/dsh@0.3.0-rc.4 engines` |
| 本机 Node | **v24.21.0**（不满足声明范围） | `node -v`；`npm install` 报 `EBADENGINE`，但 CLI boot / probe 全部通过 |
| GitHub master | `apps/cli/package.json` version **0.4.0-alpha.1**；`PROFILE_TEMPLATES` 与 0.3.0-rc.4 相同（`sdk` / `sdk-preset` / `sdk-minimal` / `cua-mcp` 等） | `curl -s https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master/apps/cli/package.json`、`.../packages/util/official-bundles/src/bundles.ts` |

> Node 引擎风险：本机 24.21.0 能跑通全部探针，但**不能据此认为受支持**。Phase A 的 `ast doctor` / CI 应检查 `Node >= 24.22.3`（或 `>= 26.13.1`），并在 README 写明；不要用 `--ignore-engines` 作为生产默认。探针把这一项记录为 WARN 而非 FAIL，以便在 24.21.0 上可重复运行。

### 2.2 证据路径

- 包源码/文档（临时安装，未改全局）：`/tmp/dsh-spike/app/node_modules/@deepseek-ai/dsh/`（包内含 `docs/`、`src/`）
  - `docs/subsystems/{core,skills,subagent,system-prompt,tools}.md`、`docs/architecture.md`、`docs/agent-lifecycle.md`
  - `src/profile-boot.ts`、`src/args.ts`
- 0.3.0-rc.4 各子包源码（同样装于 `/tmp/dsh-spike/app/node_modules/@deepseek-ai/`）：
  - `dsh-official-bundles/src/bundles.ts`、`dsh-sdk-app/cordis.patch.yml`、`dsh-sdk-preset/{README.md,cordis.patch.yml,presets/*.patch.yml}`
  - `dsh-sdk-protocol/src/types.ts`、`dsh-sdk-jsonrpc-server/src/server.ts`
  - `dsh-agent/src/runtime-types.ts`、`dsh-tools/src/{events,contracts}.ts`、`dsh-system-prompt/src/index.ts`
  - `dsh-skill/src/index.ts`、`dsh-skill-filesystem/src/index.ts`、`dsh-tool-skill/src/index.ts`
  - `dsh-subagent/src/{types,index}.ts`、`dsh-subagent-spawn-in-process/src/index.ts`、`dsh-tool-subagent/src/{index,preset-selection}.ts`
  - `dsh-llm-pi-ai/README.md`（OpenAI 兼容多路由 provider，`apiKeyEnv` + `baseURL` + `api: openai-completions`；0.3.0-rc.4 存在该包）
- 探针运行输出：`runtime/ast-conductor/spikes/dsh-probe/probe.mjs` 的 91 项断言（含 Q1–Q5 源码断言 + 两轮真实 SDK 进程握手/会话）
- 临时 profile 产物（可复现，探针内生成）：`<tmp>/ast-dsh-probe-*/sdk-home/profiles/ast-conductor/`、`preset-home/profiles/ast-preset/`

探针全程使用独立 `DSH_HOME` / `DSH_AGENTS_HOME` / workspace，使用内嵌 `MockAdapter extends LlmAdapter`（provider `ast-mock`），**无真实 LLM/付费 API、无密钥输出**，不读写 `~/.dsh`。

---

## 3. Q1：专用 profile 创建与 boot

### 3.1 目录与文件

`$DSH_HOME/profiles/<name>/`（0.3.0-rc.4 实测由 `--from-default-profile sdk` 生成）：

- **`package.json`**：`name`（`dsh-profile-<name>`）、`private: true`、`dependencies`（out-of-tree 插件，用 profile 自己的 node_modules/pnpm 安装）、以及 manifest：
  ```json
  {
    "dsh": {
      "profile": {
        "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-sdk-app"]
      }
    }
  }
  ```
  `bundles` 是**有序层列表**。`sdk-preset` 模板为 `[base, sdk-app, sdk-preset]`；`sdk-minimal` 是独立单 bundle `[dsh-sdk-minimal]`。bundle 解析顺序：先 dsh 安装内，再 profile 的 `node_modules`。
- **`cordis.patch.yml`**：用户 patch 层，**顶层 YAML 数组**；每项是按 `id` 定向的 patch（整行 `config` 替换、`disabled`、`insert` 列表；支持 `!!js` 表达式）。注意：**patch 是整段 `config` 替换，不是深合并**，覆盖时需重述要保留的字段。初始内容为注释 + `[]`。
- **`cordis.yml`**：空根数组，加载器需要它作为 include 根；每次 boot 会被重写（不要手改）。
- **`pnpm-workspace.yaml`**：`packages: ['.']`、`nodeLinker: hoisted`、`autoInstallPeers: false`。

### 3.2 创建与 boot 命令

- 内置 profile（`web` / `headless` / `acp` / `sdk` / `sdk-preset` / `sdk-minimal` / `cua-mcp`）首次使用自动初始化。
- 自定义 profile（非内置名，如 `ast-conductor`）：
  ```sh
  dsh --profile ast-conductor --from-default-profile sdk --dump-default-config
  ```
  `--from-default-profile <template>` 会**原子替换整个 profile 目录**（删除旧 patch/deps，只复制模板 bundle 列表）；`ast doctor --init-profile` 必须只在缺失或用户明确 reset 时调用。内置名与 `desktop` 是保留名。
- 也可用 `dsh plugin --profile <name> <pnpm args>` 管理 profile 插件/依赖（初始化 base-backed profile、安装 out-of-tree 插件）。
- boot：`dsh --profile ast-conductor`；检查配置：`--dump-config`（合成树，含各来源注释与 `!!js`）、`--dump-default-config`（不含用户层/`--patch`）、`--dump-config-schema`（JSON Schema，需信任插件）。
- `--patch <file.yml>` 可叠加额外 patch（可重复，按 argv 顺序；位于 profile 用户层之后）。

### 3.3 层优先级（自低到高）

`dsh --profile` 启动时（`dsh/src/profile-boot.ts` 注释与 `dsh/docs/architecture.md`）：

1. `dsh.profile.bundles` 中各 bundle 的 `dsh.bundle.patch`（按列表顺序；一个 bundle 可含多个 patch 文件，按声明顺序）
2. profile 自己的 `$DSH_HOME/profiles/<name>/cordis.patch.yml`
3. 机器级 `$DSH_HOME/cordis.patch.yml`（**高于** profile 层）
4. `--patch <file>`（按 argv 顺序）
5. telemetry 开关层

同 id 后写覆盖前写（整个 `config` 替换）。探针 `Q1.profile.dump-layers` 验证合成树出现 `# == @deepseek-ai/dsh-base, patched by @deepseek-ai/dsh-sdk-app`；`Q1.profile.patch-resolves` 验证 profile patch `insert` 的本地插件被解析为 `file:///...`。`sdk-preset` 开启 HMR（`web` 同款），`sdk` 关闭 HMR；需要会话确定性时可在 profile patch 里 `- id: hmr; disabled: true`。

### 3.4 0.2.1-rc.3 vs 0.3.0-rc.4 vs GitHub master

- 0.2.1-rc.3 与 0.3.0-rc.4 的 `sdk` 模板同为 `[dsh-base, dsh-sdk-app]`，`--from-default-profile` 在 0.2.1 已存在。
- 0.3.0-rc.4 新增 `sdk-preset`（preset 注册表 + Web presets）、`sdk-minimal`、`cua-mcp`；新增 `engines.node` 约束；SDK 服务器会在存在 `agentPresets` 服务时按 registry 挂 preset；`--dump-config-schema`、`plugin_manager` 等能力扩展（见 `dsh-official-bundles/src/bundles.ts` 与 `dsh-sdk-preset/README.md`）。
- GitHub master 已是 0.4.0-alpha.1，但 `PROFILE_TEMPLATES` 的 `sdk` / `sdk-preset` 列表与 0.3.0-rc.4 一致；仍应锁精确版本并保持契约测试。

---

## 4. Q2：SDK JSON-RPC 能否按会话/角色选择 agent preset？

### 4.1 结论：协议层不能

`@deepseek-ai/dsh-sdk-protocol` 的线协议（`dsh-sdk-protocol/src/types.ts`，探针 Q2 静态断言）：

- `initialize`：`{ cwd, approvalRequests?, provider, model, reasoningEffort?, maxTokens?, capabilities?: { userQuestions? } }` → `{ serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } }`。**无 preset 字段**。
- `session/prompt`：`{ sessionId, contentBlocks, timeZone? }` → `{ messageId }`。
- `session/query`：`{ sessionId, contentBlocks, timeZone? }` → prompt 回执或 command 结果。
- `session/resume`：只接受 `{ sessionId, permissionMode? }`（未知字段直接报错）。
- `session/wait`：`{ sessionId }`。
- `session/working-directory/get|set`：`{ sessionId, path? }`。
- `shutdown`：`{}`（flush 响应后释放根 runtime，exit 0）。
- 没有 `session/create` 或任何 preset 选择方法；`initialize` 的 `provider`/`model` 也是**进程级**路由（所有 SDK 新建 agent 共用；恢复会话会记录初始化 route）。

行为（`dsh-sdk-jsonrpc-server/src/server.ts:738`）：

```ts
const createdPreset = presets === undefined || resume ? undefined : (await presets.resolve()).id
```

- `sdk` profile：`agent-preset-registry` 被 `dsh-base` 默认 `disabled`，所有 Host 行直接组合成一个 Agent；无 preset 概念。
- `sdk-preset` profile：启用 registry 与 5 个内置声明（`standard`、`chat`、`ptc`、`minimal`、`cordis`）；**所有新会话挂 registry default**（可被 launch/profile patch 的 `agent-preset-registry.config.default` 改变），恢复会话挂日志记录（header/`agent-preset/selected`）的 preset。`dsh-sdk-preset/README.md` 明写：“One default per process — The SDK protocol carries no preset choice; every Session a process creates mounts the registry default.”

### 4.2 可行退路（按推荐顺序）

1. **每角色独立 dsh 进程/会话（首选，契合 SPEC 主导权模型）**
   - 每角色一个 `dsh --profile ast-conductor` 子进程，用 profile patch 或 `--patch` 设 `agent-preset-registry.config.default: ast-<role>`（或每角色独立 `DSH_HOME` + profile）。
   - 探针 Runtime B：`ast-preset` profile 的 patch 设 `default: ast-lead`，新会话直接获得 `LEAD_PERSONA_MARKER`、仅 `lead-only-skill` catalog。
   - 同时获得每角色模型路由隔离（`initialize` 的 provider/model 是进程级）；代价是多进程/资源开销，由 Conductor 调度管理。
2. **单进程按会话 select（已实测的 Host 插件退路）**
   - 在 Host 插件监听 **`agent/created`（serial，会在入队工作前 await）**，按 Conductor 可控制的 `sessionId` 前缀/映射调用：
     ```ts
     const presets = ctx.get('agentPresets')
     const selected = await presets.select(agent, rolePresetId)
     ```
   - 探针 Runtime B：`select-beta-1` 在 `agent/created` 被切到 `ast-leaf` → 首轮 system prompt 为 `LEAF_PERSONA_MARKER`、catalog 仅 `leaf-only-skill`。`select` 要求**尚无 open turn 且未开始过 turn**，否则抛 `agent-preset/locked`；会追加 `agent-preset/selected` 日志并触发 `tools/change`。
   - 注意：这是 Host 插件行为，不是 SDK 协议承诺；若会话是 `session/resume` 且已记录 preset，无需/不可再 select。Conductor 必须用 `sessionId` 前缀或自有 side-channel 传角色，并在失败时 fail loud。
3. **角色 subagent preset**
   - `tool-subagent` 的 `agentPreset`（in-process spawn）让子代理独立挂不同 preset；探针 Runtime B lead→leaf 已证明 persona/skill catalog 独立。适合"主角色带专家子角色"，不解决根会话多角色共用一进程的默认选择。
4. **hooks/skill 层过滤（纵深防御，不替代 preset 组合）**
   - `agent/pre-step` reject/rewrite、`tools/pre-execute` deny/ask、`tools.restrict`、skill provider 按 scope 注册；可在即使未切换 preset 时强制工具/技能边界，但不会改变已组装的工具 schema/system prompt；也不改变 Host 行提供的工具可见性之外的东西。

> 未验证但值得 Phase A 评估：单进程内对每个 `agent.model` 调用 `model.select()` 做每角色模型选择（`Agent.model` 存在，SDK 服务器恢复路径也用它）；本 spike 未验证其在 `agent/created` 的时序稳定性，v1 建议仍选每角色进程以保证模型/预设隔离。

---

## 5. Q3：Cordis hooks 实际事件、载荷与效果

所有事件均为 `Scoped<...>`，dispatcher 按 **scope 过滤**：在 preset 插件行里以 `ctx.on(...)` 注册 → 只收到该 preset 下 agent 的事件；agent 级可用 `agent.ctx` 注册；Host 插件注册 → 全局。探针在 Host 插件注册，五个事件在两次独立会话中均实际触发（`hook:agent/pre-step` 4 次、`system-prompt/assemble` 4 次、`tools/pre-execute` 8 次、`tools/post-execute` 8 次、`agent/turn-stopping` 2 次，`runtimeA.hooks.*` 全 PASS）。

| 事件 | 模式 | 签名（0.3.0-rc.4 源码） | 载荷 | 返回 / 效果 |
|---|---|---|---|---|
| `agent/created` | serial | `({agent, source, signal?}) => void \| Promise<undefined>` | `source: 'startup' \| 'resume' \| 'clear' \| 'compact'` | 在 Session 创建、Agent 发布/入队前被 await；用于按 agent 注册 scope 资源（探针在此注册 per-agent skill provider 与 `agentPresets.select`）。 |
| `agent/pre-step` | waterfall | `(payload, next) => Promise<PreStepDecision>` | `{ agent, messages: UserMessage[], turn, step, signal, modelSelection }` | `PreStepDecision = { kind:'reject' } \| { kind:'enter', messages: UserMessage[], startsRequestSeries?: true }`。`next()` 委托默认；可改写/删除 batch；首次 enter 被拒或改写为空会关闭本轮且不产生 step；包装监听器应保留 downstream 的 `startsRequestSeries`。 |
| `system-prompt/assemble` | waterfall | `(assembly: PromptPresentation, context: AssembleContext, next) => Promise<PromptPresentation>` | `PromptPresentation { sections, contexts, variables }`；`AssembleContext { session?, scope?, signal? }`（`dsh-agent` 另扩 `agent?`, `modelSelection?`） | 表现层 waterfall；返回 section 文本决定更新，省略已准入 section 会保持原指令，空文本撤回。**推荐的 prompt 注入是 `ctx.systemPrompt.section({name, order, text})` / `ctx.systemPrompt.context(...)`**，而非只改 assembly；`complete` section 会在 waterfall 后被恢复为唯一 prompt。 |
| `tools/pre-execute` | waterfall | `(exec: ToolExecution, next) => Promise<PreToolDecision>` | `exec` 含 `name, arguments, agent?, callId, rootCallId, signal, toolStep?, definition?, token...` | `allow \| deny{reason, info?: ToolErrorInfo} \| cancel \| ask{reason?, displayReason?}`。`next()` 委托（默认 allow）；不能改写参数；`ask` 仅在审批服务返回 `allowed-once` 时执行，否则变成拒绝（`ApprovalError` + `APPROVAL_UNAVAILABLE`/`APPROVAL_REJECTED`/`APPROVAL_CANCELLED`）。之后还有 monotonic `ctx.tools.guard`（只能收紧）。 |
| `tools/post-execute` | waterfall | `(exec, result, next) => Promise<PostToolDecision>` | `result` 归一化后的 `{ isError, content, error?, value? }`（抛出异常的工具也会到达） | `accept{content? \| value?, additionalContexts?}` 或 `block{feedback, info?, additionalContexts?}`；content/value 二选一。 |
| `agent/turn-stopping` | serial | `(payload) => Promise<void> \| void` | `{ agent, turn, signal }` | **无 `next()`**。在本轮无工具/无新 steering、最终 drain 前运行；监听器要阻止关闭只能 `agent.steer(...)` 注入新消息，由数据决定下一轮。反方向提前停止工具循环用工具结果 `concludesTurn`（`exec.concludeTurn()`）。 |

补充：
- 另有 `tools/execute`（around-dispatch wrapper）、`tools/result`（冻结结果观察，不能改）、`agent/request-error`（返回 `{kind:'retry'}` 可重试）、`system-prompt/change`、`skills/change` 等。
- 实测结果：`probe_deny` 返回 `{kind:'deny', reason:'AST_POLICY_DENIED: probe deny', info:{name:'ProbePolicy', code:'AST_POLICY_DENIED'}}` → 模型收到 `Error: AST_POLICY_DENIED: probe deny`，`post-execute` 记录 `error.info.code === 'AST_POLICY_DENIED'`；`probe_ask` 无审批通道 → 模型收到 `requires approval, but no approval channel is available`，`error.info.code === 'APPROVAL_UNAVAILABLE'`；`probe_echo` allow 正常执行。两者都仍进入 `tools/post-execute`（便于采集证据）。
- 要真正“ask 人类”，需在 SDK `initialize` 传 `approvalRequests: true` 并由客户端处理 server→client 的 `approval/request`（返回 `allowed-once`/`rejected`/`cancelled`）；否则默认 fail-closed。Conductor 的审批桥必须实现这一条，或直接 deny 并走自己的审批流程。
- 注入 system prompt：探针同时注册 `ctx.systemPrompt.section({name:'ast:probe', order:700, text:'AST_PROBE_SYSTEM_SECTION'})` 与 `context({name:'ast:probe:context', order:700, text:'AST_PROBE_CONTEXT_MARKER'})`；模型请求的 system message 与 runtime-context 均出现标记（`runtimeA.*.system-prompt-injected` / `prompt-context-injected` PASS）。section 顺序见 `SECTION_ORDERS`（如 `HARNESS_IDENTITY -1000`、`DEPLOYMENT_PERSONA_PREFIX 0`、`PLAN_POLICY 500`、`TEAM_POLICY 600`、`TOOL_SUBAGENT 2800`、`DEPLOYMENT_PERSONA_SUFFIX 10200`），稳定段在前、动态段在后有利 KV cache。动态上下文也可用 `agent.inject()`（进下一个 step，user-role）。

---

## 6. Q4：自定义 skill provider 的注册、过滤与按需加载

### 6.1 接口（`dsh-skill/src/index.ts`）

```ts
interface SkillProvider {
  readonly name: string
  readonly list: (options: SkillLookupOptions) =>
    Promise<readonly SkillCandidate[] | SkillProviderObservation>
  readonly get: (candidate: SkillCandidate, options: SkillLookupOptions) =>
    Promise<SkillDefinition | undefined>
}
interface SkillLookupOptions { cwd?: string; host?: string; signal?: AbortSignal }
// registry:
registerProvider(create: (control: SkillProviderControl) => SkillProvider): () => void
register(skill: SkillRegistration): () => void   // 单条 runtime skill
```

- 在插件 `apply()` 中**同步**调用 `ctx.skills.registerProvider((control) => provider)`；`control` 提供 `signal`（注册/卸载时 abort）与 `invalidate()`（仅当该注册仍有效时清缓存）。插件卸载/dispose 自动注销并失效缓存。`name` 每层唯一，保留 `runtime`。
- `list()` 返回 `SkillCandidate[]`（含 `name, description, whenToUse?, invocation{modelInvocable,userInvocable}, source, provider, rank, locator, metadata?, resourceBase?`）或 `{candidates, complete}` 不完整观测；`get(candidate, options)` 由获胜 provider 按 `locator` 读取完整 `SkillDefinition { ...summary, content }`。provider 可以延迟到 `list()` 做远程发现；需响应 `options.signal`。
- `source` 是模型可见元数据；局部优先级 rank：`project-dsh 100` < `project-agents 200` < `custom 300` < `user-dsh 400` < `user-agents 500` < `bundled 600`；runtime skill 约 250。**层内**按 rank、provider 顺序、local 顺序决胜；**跨层**最近 scope 层同名直接胜出。

### 6.2 按当前 agent/role 过滤

- **关键限制**：registry 传给 provider 的只有 `SkillLookupOptions {cwd, host, signal}`，**没有 agent/role/scope**（探针 `Q4.source.lookup-no-agent` 校验字段；实测 `optionKeys` 虽能看到 borrowed 对象上的 `scope`，但文档明确 provider 只应读 `SkillLookupOptions`，不要依赖未约定字段）。
- 正确做法是**按 scope 分层注册**：
  1. **Preset 层**：在角色 preset 的 `plugins` 里放一个 provider 插件行（自定义插件或 `dsh-skill-filesystem` 配 `includeDefaultRoots:false` + `customSkillDirs:[该角色目录]`）。注册进入该 preset 的 standing scope；只有该 preset 下的 agent 能看到。探针 Runtime B：lead preset 只配 `lead-skills` → catalog 只有 `lead-only-skill`；leaf preset 只配 `leaf-skills` → 只有 `leaf-only-skill`，且子代理（`agentPreset: ast-leaf`）自动继承。
  2. **Agent 层**：在 `agent/created` 中用 `agent.ctx.get('skills').registerProvider(...)`（注意 `agent.ctx.skills` 直接访问会报 `cannot get property "skills" without inject`；用 `ctx.get('skills')`）。探针 Runtime A：按 `sessionId`（alpha/beta）注册不同 provider，alpha catalog 仅含 `alpha-only-skill` + `global-only-skill`，不含 `beta-only-skill`；beta 相反；两者均 PASS。注册的 provider/disposer 随 agent scope 释放。
  3. **消费者过滤补充**：`dsh-tool-skill` 的 catalog 调用 `ctx.skills.list({ scope: agent, cwd, signal })` 与 `get(name, { scope: agent, ... })`（源码 `scope: agent`），所以按 agent scope 的层自动参与可见性；也可用 `dsh-tool-skill.config.excludedSkills`（按 preset 配精确黑名单）、frontmatter `disable-model-invocation` / `user-invocable`、或在该 preset 不挂 `tool-skill`。
- **重要隔离风险**：`dsh-skill-filesystem` 默认 `includeDefaultRoots:true` 会扫描 `<project>/.dsh/skills`、`<project>/.agents/skills`、`$DSH_HOME/skills`、`~/.agents/skills` 等；`sdk` profile 还会挂 `skill-office` 与 `dsh-doc`。若 AST 要求严格白名单，角色 preset 必须用隔离配置（`includeDefaultRoots:false` + 明确 `customSkillDirs`，或自定义 provider），并且测试/探针设独立 `DSH_AGENTS_HOME`。否则用户本机技能会进入 catalog（探针最初未隔离时 catalog 里出现大量 `~/.agents/skills` 条目）。

### 6.3 按需加载 SKILL.md 正文

- 会话语义（`dsh-tool-skill` + `docs/subsystems/skills.md`）：
  - 首次 `agent/pre-step` 时，agent 可见且有技能时注入一条 durable user-role `<system-reminder>`（source `skill-catalog`），**只含按名排序的 `name` + 规范化的 `description`**（XML 转义，不含正文/路径/source/provider/路由提示）。
  - 后续每个模型 step 前比较可见 catalog；有变化才追加 replacement（包括清空）；catalog 是会话历史（durable session event），不是 World State。
  - `skill({ name })` 工具先校验 kebab-case、从当前 catalog 找 summary、检查 `modelInvocable`，再调用 registry `get(name, {scope: agent,...})`；registry **不缓存完整 definition**，每次调用获胜 provider 的 `get()`（文件系统 provider 每次重读当前 `SKILL.md` 正文）。返回 `<skill_content name="..."><skill_resources>...<skill_instructions>正文</skill_instructions></skill_content>`。
- 探针证据：`runtimeA.skill-load-lazy` 中 `skill-provider-get` 仅 2 次（`alpha:alpha-only-skill`、`beta:beta-only-skill`），发生在模型调用 `skill` 工具时；`skill-body-on-demand` 验证工具结果含 `ALPHA_SKILL_BODY_MARKER` / `BETA_SKILL_BODY_MARKER`。`runtimeB.lead.skill-body` / `child.skill-body` 验证 preset 目录读取 `LEAD_SKILL_BODY_MARKER` / `LEAF_SKILL_BODY_MARKER`。
- 注意 `risk`：provider 返回 candidate 可在 `list()` 之后失效；`get()` 返回 `undefined` 时工具报 unknown/unavailable；`definition.name` 与 candidate 不一致会拒绝并失效条目。

---

## 7. Q5：subagent preset / capability / 白名单 / 深度 / 并发

### 7.1 接口（`dsh-subagent`）

```ts
interface SubagentCapabilities {
  readonly agentOptions: boolean   // 子代理 route/output-token 覆盖
  readonly agentPreset: boolean    // 独立 preset（仅 in-process spawn，且 inheritsParentContext=false）
  readonly outputSchema: boolean
  readonly depthLimit: boolean     // 能执行 maxDepth
}
interface SubagentStartRequest {
  cwd?: string
  agentPreset?: string
  label?: string
  prompt: ContentBlock[]
  parent: Agent
  signal: AbortSignal
  agentOptions?: AgentOptions
  outputSchema?: ObjectJsonSchema
  maxDepth?: number
}
interface SubagentProvider {
  readonly name: string
  readonly capabilities: SubagentCapabilities
  readonly inheritsParentContext: boolean
  readonly continuable?: boolean
  // start()/resume() 由本地或外部 provider 实现
}
```

- `dsh-subagent-spawn-in-process`（provider 名默认 `spawn`，可配 `providerName`）：`capabilities` 四项全 `true`，`inheritsParentContext=false`，`continuable=true`；child 拥有独立 Session、空对话，继承 cwd/lineage/model 除非 `agentOptions` 覆盖。
- `fork` 与外部 provider 不支持独立 `agentPreset`；声明不支持的 capability 会在 start 时被 manager 拒绝（`UNSUPPORTED_CAPABILITY` 等 `SubagentError` code）；`agentPreset` 在 start 时解析，未知/加载失败直接 errored tool result，不创建子代理；cold resume 挂日志记录 preset。
- 能力校验在 `dsh-subagent/src/index.ts:659-671`：`agentPreset` 要求 `capabilities.agentPreset && !inheritsParentContext`；`maxDepth` 要求 `depthLimit`；`agentOptions` 要求 `agentOptions`；`outputSchema` 要求 `outputSchema`。

### 7.2 工具配置（`dsh-tool-subagent`）

| 字段 | 默认 | 行为 |
|---|---|---|
| `provider` | 必填 | `ctx.subagents` provider 名（如 `spawn`） |
| `toolName` | `subagent` | 模型可见工具名；同一 scope 内唯一 |
| `modelSelection` / `modelDiscovery` | `false` | 暴露子代理 route 字段 / `list_subagent_models`（要求 provider `agentOptions`；路由由 Host `subagent-model-selection-settings` 授权） |
| `agentOptions` | — | 子代理默认 `provider/model/reasoningEffort/maxTokens`；要求 provider `agentOptions` |
| `agentPreset` | — | 默认独立子代理 preset（仅 in-process spawn） |
| `allowedAgentPresets` | — | 非空 preset id 白名单，暴露为模型参数 `agent_preset` 的 enum；若同时设置 `agentPreset` 必须包含它；重复/空 id 加载期报错 |
| `maxDepth` | 省略时读 Host `subagent.maxDepth`（**1**） | 绝对深度上限；`0` 禁止委派；数值要求 provider `depthLimit`；`'provider-managed'` 交给外部 provider。工具在到达上限时**仍可见**，每次 start 检查调用方当前 depth，超限返回 errored result（`DEPTH_EXCEEDED`，如 `subagent depth 2 exceeds maxDepth 0`）。 |

- **白名单**：preset 白名单用 `allowedAgentPresets`（模型 `agent_preset` enum，探针实测传 `standard` 被参数校验拒绝：`"agent_preset" must be one of ["ast-leaf"]`）；模型路由白名单由 Host 的 `subagent-model-selection-settings` 授权（默认未授权任何路由、无默认路由，只有父当前 route），工具还支持 `agentOptions` 静态默认。无 `allowedAgentPresets` 时模型不能覆盖配置的默认。
- **深度与叶子禁止再委派**：
  - 角色层级 ≤2：lead `maxDepth: 1`（只允许直接子级），叶子 `maxDepth: 0`；若需两层委派则 lead `maxDepth: 2`，中层深度 1 的 preset `maxDepth: 0`（或 2 但业务禁止）。
  - 严格叶子：**在 leaf preset 中不挂 `tool-subagent`**，再配 `maxDepth: 0` 与 `tools/pre-execute`（或 `ctx.tools.restrict({deny:['subagent']})`）做纵深防御。探针为验证机制在叶子仍挂了 `subagent` 工具：深度 1 的叶子调用时得到 `Error: subagent depth 2 exceeds maxDepth 0`；`agentPresets.select` 切到叶子的根会话（深度 0）调用得到 `Error: subagent depth 1 exceeds maxDepth 0`。两者均 PASS。
  - 注意 depth 是**绝对**深度：`parentDepth + 1 > maxDepth` 即拒绝，所以 root 的 `maxDepth:1` 限制到直接子级。
- **并发**：Host `dsh-subagent` 服务配置 `maxActiveSubagents` 默认 **8**（每棵顶层 parent 的树共享；root 不占槽；starting/resident/stopping/external 都计数，cold resume 预留槽，释放后归还）；`ctx.subagents.capacityOf(caller)` 返回 `{running, limit}`；`maxActiveSubagents` 是 Host 级 volatile 设置（`subagent` 行，非 `tool-subagent` 字段），降低上限不终止已有子代理，只拒绝新 admission。**per-role 并发上限**不在 preset 内单独配置：若 Conductor 要按角色限制，需在调度层配额 + 每角色独立 dsh 进程/树，或每角色独立 profile 设置不同的 `maxActiveSubagents`（同一进程内所有 preset 共用一个 Host 服务值）。
- **继承/恢复**：child 默认继承父当前 preset 版本（不选 `agentPreset` 时）；显式 `agentPreset` 挂当前可用 revision（与父同名也独立挂载）；cold resume 用记录 preset 投影/header，不读创建者当前组合。子代理完成会以通知消息（`subagent-settled`）唤醒父 agent 新 turn；`session/wait` 会等待 managed descendants 完成（探针 Runtime B 依赖此特性）。

---

## 8. 与 SPEC / PLAN 假设不符之处与修订建议

1. **SPEC §0/PLAN §3 的 `sdk` 模板 → 应改为 `sdk-preset`（需要 per-role preset 时）**
   - 事实：0.3.0-rc.4 的 `sdk` profile 禁用 `agent-preset-registry`，Host 行直接组合；preset 必须通过 `sdk-preset`（bundle 层 `[dsh-base, dsh-sdk-app, dsh-sdk-preset]`）或自定义 profile 显式启用 registry + `@deepseek-ai/dsh-agent-preset` 声明。
   - 建议：`ast doctor --init-profile` 默认用 `--from-default-profile sdk-preset`，或把 `bundles` 设为 `[base, sdk-app, sdk-preset]` 并在 profile patch 注册 `ast-*` preset；若首版不做 per-role preset 才保留 `sdk`。注意 `sdk-preset` 默认 HMR 开启，可加 `- id: hmr; disabled: true` 固定组合。
2. **PLAN §3“SDK 能否按会话/角色选择不同 agent preset”风险 R2 → 已定论：协议不支持**
   - 修订：v1 执行器采用**每角色/每任务色 dsh 子进程**（每进程 profile/patch 设 `agent-preset-registry.default`），Conductor 在 `initialize` 同时指定该角色模型路由；备选单进程方案用 Host 插件 `agent/created` 调 `agentPresets.select(agent, role)`（需把 role 编码进 Conductor 控制的 sessionId；已实测可行但依赖非协议行为，放 feature flag / 契约测试）。
   - `PLAN §3` 图示里 "dsh 运行在独立 profile：`ast-conductor`（不碰 web profile）" 保留；补充"profile 模板 sdk-preset"与 "每角色子进程或单进程 + select 插件"。
3. **system prompt 注入点**
   - 事实：`system-prompt/assemble` 是表现层 waterfall；完整 section（`complete:true`）会在 waterfall 后被恢复为唯一 prompt；省略已准入 section 不会撤回旧文本。推荐用 `ctx.systemPrompt.section()` / `context()` 在角色 scope 注册（稳定段在前），而非在 assemble 里临时拼字符串。
   - 修订：`runtime-dsh` 的身份/边界/允许 skill 目录/记忆引用用 `section()`（role 级固定文本） + `context()`（动态快照）；`agent/pre-step` 只做消息允许/拒绝；不要靠 `assemble` 改工具列表（工具声明 provider-owned）。
4. **“每角色独立 skill provider 过滤”**
   - 事实：provider 的 `list/get` 不接收 agent/role；过滤必须靠 scope 分层。单全局 provider + 读 agent 不可行。
   - 修订：`runtime-dsh` 的 skill provider 作为 **preset 子行** 挂到每个角色 preset（或 `agent/created` 对 `agent.ctx.get('skills')` 注册），或每角色 preset 配 `skill-filesystem includeDefaultRoots:false + customSkillDirs`；`dsh-tool-skill` 的 `excludedSkills` 可做精确黑名单。务必隔离默认根，否则 `~/.agents/skills`/`~/.dsh/skills` 泄漏进 catalog（已在探针中观测）。
5. **“每角色可配不同模型”**
   - 事实：SDK `initialize` 的 `provider/model` 是进程级；`session/prompt|query|resume` 无模型字段；`dsh-llm-pi-ai` 可在同一 Host 声明多个 OpenAI 兼容路由（`apiKeyEnv`/`baseURL`/`api: openai-completions`），但 SDK 线协议没有 per-session route。per-role 模型映射用**每角色进程**最稳；subagent 可用 `agentOptions` / `modelSelection`（受 Host 路由授权约束）。
   - 修订：PLAN §3 模型配置写明 "Conductor 为每个角色进程选择 initialize provider/model"；dsh `dsh-llm-pi-ai` 路由在 profile patch 里声明，key 只走 env/credential（`apiKeyEnv` 引用）。
6. **Node 版本**
   - 事实：0.3.0-rc.4 `engines.node = ^24.22.3 || >=26.13.1`，本机 v24.21.0；探针在 24.21.0 可跑通但这是偏离支持范围。
   - 修订：`ast doctor`/CI/README 要求 Node ≥ 24.22.3（或 ≥26.13.1）；`package.json` engines 与锁文件注明；升级前跑契约+探针。
7. **`agent/turn-stopping` 语义**
   - 事实：serial、无 `next()`；监听器不能返回决策阻止关闭；只能 `agent.steer()` 续跑；提前停止需工具 `concludeTurn()`。它适合采集证据/回执，不适合作为“拒绝收尾”的拦截点（拒绝应放在 `tools/pre-execute` / `agent/pre-step`）。
   - 修订：PLAN §5.2 Enforce 第 6 条将 `agent/turn-stopping` 定位为证据收集/回传；工具循环早停用 `concludeTurn`。
8. **`ast doctor --init-profile` 幂等性**
   - 事实：`--from-default-profile` 会替换整个 profile 目录并删除已有 patch/deps；只能在初始化或显式 reset 时使用。日常校验应读 `package.json`/dump 而不重写。
   - 修订：`ast doctor --init-profile` 默认仅在目录不存在时创建；已存在时校验不覆盖（`--reset-profile` 才替换）。
9. **approval 桥**
   - 事实：`ask` 无审批通道时 fail-closed `APPROVAL_UNAVAILABLE`；human approval 需 SDK `initialize.approvalRequests:true` + server→client `approval/request` 响应。Conductor 若要做“不可逆动作人工批准门”，必须实现审批桥，否则用 deny 走自有审批（可能中断当前调用）。
   - 修订：PLAN §5.2/风险 R9 补充 approval bridge 实现项；测试覆盖 granted/rejected/unavailable 三态。

---

## 9. 遗留风险与后续验证

1. **dev preview 漂移**：0.3.0-rc.4 是 `latest`，但 `next` 已是 0.3.0-rc.5、master 0.4.0-alpha.1。锁死精确版本 + 探针/契约测试作为升级门；升级前重跑本探针与集成测试。
2. **Node 引擎不匹配**：只在 v24.21.0 上实测；v24.22.3+ 行为按声明应更稳，但 CI/本地须切到支持版本后再作为发布证据。
3. **单进程 `agentPresets.select` 退路**：实测有效但依赖 `agent/created` serial 时序、`sessionId` 映射与非协议 API；若 dsh 调整创建顺序/锁定规则可能失效，必须契约测试覆盖，不能当唯一隔离手段。
4. **默认 skill 根泄漏**：未隔离 `includeDefaultRoots` 时用户 `~/.agents/skills`、`~/.dsh/skills` 会进 catalog；生产 profile 需显式隔离并测试 catalog 只含白名单。
5. **HMR**：`sdk-preset` 默认热重载；修改 preset/patch 会 composer 新会话，若改到 agent loop 依赖会中断在途会话（README 明确）。建议运行 profile 关闭 HMR 或由 Conductor 控制重启。
6. **审批与外部副作用**：探针只验证 fail-closed；未验证 `approvalRequests` 桥的 UI/超时/取消路径；Phase C 需要单独集成测试。
7. **插件加载与依赖解析**：探针用绝对路径 insert + 临时 symlink `node_modules`；生产包应由 `dsh plugin` 安装到 profile（package.json deps）或 bundle 声明依赖，避免依赖本机路径。`runtime-dsh` 打包形态需在 T1.x 验证。
8. **并发限制粒度**：`maxActiveSubagents` 是 Host 服务级（每树），不是 preset 配置；跨角色全局并发由 Conductor Scheduler 控制，不能指望 dsh 按角色限流。
9. **模型路由未接真实中转**：本 spike 用 mock adapter 验证 seam；`dsh-llm-pi-ai` 的 baseURL/鉴权/JSON schema 行为属 T0.2，勿从本 ADR 推断已通。

---

## 10. 对 TASKS / PLAN 的最小改动清单

- `PLAN.md §3`：模板由 `sdk` 改为 `sdk-preset`；进程模型补“每角色进程（default preset + initialize 模型路由）”；备选“单进程 `agentPresets.select` Host 插件（feature flag）”。
- `PLAN.md §3` 角色 preset 行：`ast-ceo / ast-cto / ...` 作为 `@deepseek-ai/dsh-agent-preset` 声明写入 profile patch（或 bundle），每个 preset 包含 `persona`、按需工具、`skill-filesystem`（隔离根）或自定义 provider 插件、`tool-skill`、`tool-subagent`（`agentPreset`/`allowedAgentPresets`/`maxDepth`）。
- `PLAN.md §5 R2`：状态改为“已验证不可按会话协议选择；退路每角色进程 / 单进程 select / subagent preset / hooks 过滤”。
- `SPEC.md §5.2` 第 6 条：`system-prompt/assemble` 改写为“`ctx.systemPrompt.section()/context()` 注入 + `system-prompt/assemble` 观测”；`agent/turn-stopping` 改为证据收集；明确 `ask` 需审批桥否则 fail-closed。
- `TASKS.md` 后续任务（T1.x / T3.x）：增加 Node `>=24.22.3` 检查、profile 初始化幂等、skill 根隔离、approval bridge、preset 切换/回退契约测试。
- `ast doctor --init-profile`：默认用 `sdk-preset` 模板或自定义 bundle `[dsh-base, dsh-sdk-app, dsh-sdk-preset]`，不覆盖已有 profile/patch。

---

## 11. 复现方式

```sh
# 复用已有 0.3.0-rc.4 安装（本机探针使用的临时安装）
DSH_PROBE_APP=/tmp/dsh-spike/app \
  node runtime/ast-conductor/spikes/dsh-probe/probe.mjs

# 或全新环境：首次自动 npm install 到 <tmpdir>/ast-dsh-probe-app（约 2 分钟）
node runtime/ast-conductor/spikes/dsh-probe/probe.mjs

# 保留临时 DSH_HOME/profile 产物用于检查
DSH_PROBE_KEEP=1 node runtime/ast-conductor/spikes/dsh-probe/probe.mjs
```

预期：`91/91 checks passed`；在 Node v24.21.0 上出现 1 条 engines WARN（不阻塞）；退出码 0。若在支持范围内的 Node（≥24.22.3）运行则无该 WARN。探针不访问 `~/.dsh`、不发真实模型请求、不打印密钥。
