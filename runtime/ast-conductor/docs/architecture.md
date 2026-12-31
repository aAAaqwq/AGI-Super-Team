# AST Conductor 架构

> 状态：v1 已落地（contracts、conductor、runtime-dsh、executors、memory、CLI、测试，以及 mock 可运行的 canary 与 `verified` 回执推导）。`ast run` 已迁移为一次性 CEO `chatTurn` 会话；旧 `routeTask` / `routePreview` / `router/` / `api/synthesis.ts` 已在 M3 退役。
> 本文描述**实际代码**，不描述未实现能力；未完成项集中在最后一节与各组件备注中。
> 相关决策见 [`docs/adr/0001-dsh-api-spike.md`](./adr/0001-dsh-api-spike.md)、[`docs/adr/0002-openai-compatible-relay.md`](./adr/0002-openai-compatible-relay.md)、[`docs/chat-ceo-default-spec.md`](./chat-ceo-default-spec.md)。

## 1. 范围与定位

AST Conductor 是 AGI-Super-Team 的 Agent-Team 编排运行时：**AST 主导控制面，dsh 作为子进程执行器**。

- 入口角色是 CEO（`manifest.hierarchy.coordinator`）。CEO 会话自行决定直接回答或调用 `ast_delegate`；团队组装、skill 白名单、策略下限、调度、记忆、回执与 CLI 展示全部由 AST Conductor 拥有。旧的模型分类路由已退役。
- `@deepseek-ai/dsh@0.3.0-rc.4` 只是 `ExecutorAdapter` 的默认实现，通过 stdio JSON-RPC 在独立进程中被调用；conductor 不 import dsh 内部。
- AGI-Super-Team 的 `config/*.json` 与 `skills/*/SKILL.md` 是**只读契约源**；运行时在 `packages/contracts/generated/runtime-manifest.json` 保存带 sha256 的编译快照。
- 本目录是 AGI-Super-Team 仓内的独立 workspace 根与独立 CI job；不复制 canonical skills、不放 canonical `SKILL.md`。

## 2. 分层总览

```text
┌──────────────────────────────────────────────────────────────┐
│ 展示面 (Presentation)                                        │
│   packages/cli  (Ink 8 + React 19 终端 UI / 命令)            │
│   apps/web + apps/desktop → packages/runtime-service (Preview)│
└───────────────────────────────┬──────────────────────────────┘
                                │ Client API (Conductor)
┌───────────────────────────────▼──────────────────────────────┐
│ 控制面 (Control Plane) — packages/conductor                  │
│   ChatController (chatTurn) + SessionPool                    │
│   ↓                                                          │
│   DelegateServer (ast_delegate, loopback MCP)                │
│   → TeamAssembler → SkillBinder → PolicyGuard?               │
│   → Scheduler (SessionPoolExecutor) → RunStore / Receipt     │
└───────┬───────────────────────────────────┬──────────────────┘
        │ ExecutorAdapter                   │ MemoryStore / MemoryReview
┌───────▼───────────────────────┐   ┌───────▼──────────────────┐
│ 执行面 (Execution Plane)       │   │ 记忆与证据面              │
│  packages/executors            │   │  packages/memory          │
│   ├─ MockExecutor              │   │   ├─ L3 SQLite WAL+FTS5   │
│   └─ DshExecutor               │   │   ├─ 抽取/脱敏/风险/晋升   │
│  packages/runtime-dsh          │   │   └─ canonical/vault diff │
│   ├─ profile + presets         │   │  packages/conductor/run   │
│   ├─ Cordis host plugin/hooks  │   │   └─ L2 events/receipts   │
│   ├─ role-scoped skill provider│   │  AGI canonical (L1 只读)   │
│   ├─ subagent bridge           │   │  vault/docs (L4 只读/定位) │
│   └─ DshSession JSON-RPC client│   └───────────────────────────┘
└───────────────┬────────────────┘
                │ stdio JSON-RPC（每角色独立 dsh 子进程）
┌───────────────▼──────────────────────────────────────────────┐
│ dsh runtime（Cordis）                                         │
│  dsh-base + dsh-sdk-app + dsh-sdk-preset + @ast/runtime-dsh   │
│  preset ast-<role> / hooks / skill tool / subagent tool       │
└───────────────┬──────────────────────────────────────────────┘
                │ 只读消费（编译时 + 运行时按需读 SKILL.md）
┌───────────────▼──────────────────────────────────────────────┐
│ 契约面 (Contract Plane) — packages/contracts                  │
│  Zod schemas / runtime-manifest / hash / .ast overlay         │
│  只读根：AGI-Super-Team config/*.json + skills/*/SKILL.md      │
└──────────────────────────────────────────────────────────────┘
```

## 3. 依赖方向与硬边界

实际 workspace 依赖（见各 `packages/*/package.json`）：

| 包 | 依赖 | 边界 |
|---|---|---|
| `@ast/contracts` | 仅 `zod` | 零业务依赖：schema、manifest 编译、哈希、overlay 校验；不做路由/调度/IO 副作用。 |
| `@ast/memory` | `@ast/contracts` | 只依赖契约类型；不 import conductor / runtime-dsh / cli；SQLite 驱动走 Node 内置 `node:sqlite`。 |
| `@ast/runtime-dsh` | `@ast/contracts`（运行时 `.mjs` 用 Node 内置模块） | dsh 适配层：profile、presets、provider-config、DshSession、Cordis plugin/hooks、skill provider、subagent bridge；不 import cli/conductor。 |
| `@ast/executors` | `@ast/contracts`、`@ast/runtime-dsh` | `ExecutorAdapter` 接口 + `MockExecutor` + `DshExecutor`；不含业务规则。 |
| `@ast/conductor` | `@ast/contracts`、`@ast/memory`、`@ast/executors` | 控制面；核心入口不直接 import `node:sqlite`（SQLite 接线在可选子路径 `@ast/conductor/memory-sqlite`）。 |
| `@ast/cli` | `@ast/conductor`、`@ast/contracts`、`@ast/executors`、`@ast/runtime-dsh`、`ink`、`react` | 薄客户端 + 依赖装配（选择 mock/dsh、审批桥、run/session 路径）；业务判定留在 contracts/conductor；不直接 import `@ast/memory` 或 `node:sqlite`。 |
| `@ast/runtime-service` | contracts、conductor、executors、runtime-dsh、Fastify | 工作台本机宿主；复用 Conductor，预览模式仅走受限文本通道，不加载上图中的 dsh 工具进程。 |
| `apps/web`、`apps/desktop` | React + Vite、Electron | 桌面端加载同一份 Web，渲染端只依赖 `@ast/contracts/service` 公开契约，不读私有运行数据。见[前端说明](./frontend.md)。 |

硬边界：

- **契约单一源**：`contracts` 的 Zod schema 是唯一源，`config/schemas/*.schema.json` 由 `pnpm build:schemas` 生成并参与漂移检查。
- **策略单一源**：默认策略在 `config/policy/default-policy.json`，编译进 manifest 的 `policy`；`.ast/` 只能收紧（见 §10）。
- **dsh 隔离**：只有 `runtime-dsh` 与 `executors/dsh.ts` 接触 dsh 协议/profile；其余包不感知 dsh。
- **不写 canonical**：运行时对 AGI 源树只读；记忆只写项目 `.ast/` 下的 SQLite，canonical/vault 只产出待审 diff。

## 4. 组件地图

```text
runtime/ast-conductor/
├─ package.json                     # workspace 根（private，包管理/脚本入口）
├─ pnpm-workspace.yaml              # packages/*
├─ tsconfig.json                    # strict + exactOptionalPropertyTypes + react-jsx
├─ config/
│  ├─ schemas/                      # 7 个生成式 JSON Schema（schema 漂移校验对象）
│  └─ policy/default-policy.json    # standard/strict 预设 + absoluteFloor
├─ packages/
│  ├─ contracts/src/
│  │  ├─ schema.ts / validate.ts    # Zod schema + 语义校验
│  │  ├─ json-schemas.ts            # Zod -> JSON Schema 导出
│  │  ├─ manifest.ts                # AGI 快照编译为 runtime-manifest
│  │  ├─ hash.ts                    # 文件/树/契约哈希与 canonicalJson
│  │  ├─ overlay.ts                 # .ast/ 覆盖、命名空间、只收紧策略
│  │  ├─ frontmatter.ts             # SKILL.md frontmatter 最小解析
│  │  └─ errors.ts                  # AST_* 契约错误码
│  ├─ contracts/generated/          # runtime-manifest.json（提交、带 GENERATED 头）
│  ├─ conductor/src/
│  │  ├─ chat/{session-pool,chat-controller,delegate-turn,session-pool-executor}.ts # 常驻会话池与回合控制面
│  │  ├─ delegate/{schema,server,result,delegation-bridge}.ts # ast_delegate 校验、MCP server、结果与委派权限适配
│  │  ├─ assembler/assembler.ts     # kit/hierarchy/wave/Governor 复核节点/SkillBinder 调用
│  │  ├─ skills/binder.ts           # 角色 skill 白名单（core/standard/full）
│  │  ├─ policy/{guard,approval}.ts # PolicyGuard（单调收紧）+ ApprovalGate
│  │  ├─ scheduler/scheduler.ts     # wave 调度、并发、超时、取消、清理
│  │  ├─ run/{state,store,receipt}.ts # 状态机、JSONL/回执落盘、回执构建
│  │  ├─ llm/client.ts              # OpenAI 兼容客户端（供委派决策 live 评测/测试；chat 模型调用经 dsh）
│  │  ├─ api/{index,events,memory,memory-sqlite,receipt-verification}.ts # Conductor API、事件、记忆复核与 verified 回执推导
│  │  └─ index.ts                   # 根导出（含 conductor API 与 delegate 契约）
│  ├─ memory/src/
│  │  ├─ store.ts / sqlite.ts       # MemoryStore 接口 + node:sqlite WAL+FTS5
│  │  ├─ migrations.ts              # 版本化 DDL + schema_migrations
│  │  ├─ extract.ts / redact.ts     # 候选抽取、敏感检测与脱敏
│  │  ├─ risk.ts / promotion.ts     # 风险分类、低风险自动晋升
│  │  └─ diff.ts                    # canonical/vault 待审 unified diff（不落盘）
│  ├─ runtime-dsh/
│  │  ├─ profiles/ast-conductor/    # profile 模板
│  │  ├─ presets/ast-*.patch.yml    # 106 个生成式 preset（14 canonical + 92 specialist）
│  │  ├─ src/profile.ts             # initProfile/checkProfile/probeDsh
│  │  ├─ src/presets.ts             # preset 生成 + renderRoleDefaultPatch
│  │  ├─ src/provider-config.ts     # models 配置合并/校验 + pi-ai provider patch
│  │  ├─ src/session.ts             # DshSession 子进程 + JSON-RPC 协议
│  │  ├─ src/plugin.mjs             # Cordis host plugin（hooks/system prompt）
│  │  ├─ src/hooks/{guard,evidence}.mjs
│  │  ├─ src/role-plugin.mjs        # preset scope 内注册角色 skill provider
│  │  ├─ src/skill-provider.mjs/.ts # 按角色白名单提供 SKILL.md（按需读取+校验）
│  │  └─ src/subagent-bridge.ts     # 委派权限/深度/并发推导
│  ├─ executors/src/{adapter,mock,dsh}.ts
│  └─ cli/src/
│     ├─ index.ts                   # ast 命令分发
│     ├─ commands/{chat,run,doctor,sessions,receipts,memory,skills,version}.ts(x)
│     ├─ approval/bridge.ts         # ApprovalBroker + ApprovalScriptedExecutor
│     ├─ sessions/store.ts          # 本地聊天会话
│     ├─ ui/ + render/              # Ink 组件与纯文本/JSON 渲染
│     └─ workspace.ts / config.ts   # manifest/overlay/模型配置加载
├─ scripts/                         # sync-agi / validate-contracts / build-presets / build-schemas / demo / delegation-eval
├─ examples/                        # project-overlay / diy-plugin
├─ tests/                           # contract / routing(CEO 委派决策) / integration / e2e / cli / memory 等
├─ docs/                            # 本文件、diy-guide、memory、frontend、adr、demo
└─ spikes/                          # T0.1/T0.2 探针（离线/mock）
```

## 5. 进程模型

### 5.1 单主进程 + 每角色子进程

```text
ast CLI 进程
  ├─ contracts（加载 manifest + .ast 覆盖）
  ├─ conductor（chatTurn 会话池、ast_delegate、组装、调度、状态机、回执）
  ├─ memory（SQLite 本地库；仅 memory 命令/API 使用时打开）
  ├─ RunStore（<runsDir>/<runId>/{events.jsonl,receipt.json}）
  ├─ SessionPool（每个 (chatId, role) 一个常驻 dsh 会话）
  ├─ DelegateServer（127.0.0.1 随机端口 MCP，只挂给 CEO preset）
  └─ ExecutorAdapter（委派子 run 使用 SessionPoolExecutor；独立调用可用 DshExecutor/MockExecutor）
       └─ 需要真实执行时，每个角色一个 dsh 子进程：
          dsh --profile ast-conductor --patch <tmp>/role-<role>.patch.yml
```

- **conductor 在 CLI 进程内**：v1 不引入外部 HTTP server；唯一本地 HTTP 只用于 DelegateServer（回环随机端口 + per-chat bearer token）。接口（`Conductor` / `ExecutorAdapter` / `MemoryStore`）按未来可拆分设计。
- **每角色独立 dsh 进程**（ADR 0001 结论）：dsh SDK JSON-RPC 的 `initialize` / `session/*` 没有 per-session preset 或模型参数，`sdk-preset` 进程内所有新会话共享 registry default。因此每角色一个进程，通过临时 launch patch 设置 `agent-preset-registry.default = ast-<role>` 与 `llm-pi-ai` 模型路由 `ast-relay`。`SessionPool` 复用同一套 launch 参数，每个 `(chatId, role)` 保持常驻会话，退出后可按 `sessionId` resume。
- **会话 home 隔离**：chat / `ast run` 使用 `<effective workspace>/.ast/dsh-home/<chat-id>/`（与 `~/.dsh` 隔离）；`ast chat` 持久保留以支持 `--resume`，`ast run` 在回合结束后删除本次一次性 `chatId` 目录（仅当父目录为空时一并清理）。`DshExecutor` 独立调用仍为每个 session 使用临时 `DSH_HOME`。不触碰 `~/.dsh` 与其他 profile（如 `web`）。
- **委派通道**：`DelegateServer` 只挂在 CEO preset 的 `dsh-mcp-client` 行（工具 `ast_delegate`）；C-suite → 叶子专家走现有 dsh `tool-subagent` 与 `subagent-bridge`，层级深度保持现状。
- **profile 组合**：bundles 顺序固定为 `@deepseek-ai/dsh-base` → `@deepseek-ai/dsh-sdk-app` → `@deepseek-ai/dsh-sdk-preset` → `@ast/runtime-dsh`；模板默认 `default: ast-ceo` 并关闭 `hmr`。角色由 launch patch 切换。
- **协议**（`packages/runtime-dsh/src/session.ts`）：行分隔 JSON-RPC over stdio。
  - client → server：`initialize`（cwd / provider / model / approvalRequests / capabilities）、`session/prompt`、`session/wait`、`shutdown`。
  - notifications：`session.event`、`session.status`、`subagent.started`、`subagent.finished`。
  - server → client request：`approval/request`（回复 `allowed-once` / `rejected` / `cancelled`）；`user-question/ask` 未接 handler 时 fail-closed 返回 `cancelled`。
- **取消语义**：协议没有 cancel 方法。`DshSession.cancel()` 与超时/中止路径通过终止子进程收敛（`SIGTERM` → 超时后 `SIGKILL`），并清理临时目录和 session 资源。
- **权限**：`initialize` 仅在提供 `approvalHandler` 时声明 `approvalRequests: true`；无审批通道时 dsh 的 `ask` 会 fail-closed。

### 5.2 执行面强制边界

`ast-<role>` preset 内包含：

1. `persona`：角色身份、focus、trigger、outputs、boundary、do_not_use_when。
2. `@ast/runtime-dsh/role-plugin`：在**该 preset 的 Cordis scope** 注册角色 skill provider。`ctx.skills.registerProvider` 的 `list()` 拿不到 agent/role，因此按角色/预设分 scope 注册是隔离手段（ADR 0001 Q4）。
3. `skill-filesystem`：`includeDefaultRoots: false`、`customSkillDirs: []`、`watch: false`；bundle patch 同时禁用 dsh 自带的 `skill-office` / `plugin-recommendations` / `creation-recommendations`，保证 catalog 只含 manifest 白名单。
4. `tool-skill`：按名称加载 skill；正文按需读取并校验 `sha256`（`hash(skill.path + "\0" + content)` 与 manifest 一致）。
5. `tool-subagent`：仅在推导出可委派且有可用 preset 时挂载。协调者（ceo）**不挂载** `tool-subagent`，改为只通过 `ast_delegate`（DelegateServer MCP）委派 C-suite；manager 中当前只有 `ast-cto`（`role_refs: [pe]`）挂载。其余 manager 的目标是 specialist id，当前没有 `ast-<specialist>` preset，所以不挂载；specialist 本身没有 preset。
6. Host 插件 `@ast/runtime-dsh/plugin`（`packages/runtime-dsh/src/plugin.mjs`）：
   - `agent/created`：从绑定的 preset id 解析 canonical role，按 agent scope 注入稳定 `systemPrompt.section`（角色身份/边界/团队认知段 A–D：全部角色、直属专家、其他角色下属专家、`[可调用]` 标记/允许 skill 目录/只读记忆引用）与动态 `systemPrompt.context`（审批类别/委派白名单/已声明工具/深度上限）；未知角色记录证据并 fail loud。团队段与 `delegation-policy.mjs` 单一来源，插件不再重复计算委派目标。
   - CEO preset 额外注入协调职责与 `manifest.intent` 参考（非关键词表），并通过 per-preset `dsh-mcp-client` 挂载 `ast_delegate`（bearer token 由 SessionPool/DelegateServer 注入，不落盘）。
   - `agent/pre-step`：校验 payload 与角色解析，未知角色抛 `AST_UNKNOWN_ROLE`，畸形 payload 抛 `AST_POLICY_DENIED`。
   - `tools/pre-execute`：调用 `createPolicyEvaluator` 做 allow/deny/ask；角色白名单外的 skill → `AST_SKILL_NOT_ALLOWED`；缺失 skill → `AST_SKILL_MISSING`；越权委派 → `AST_DELEGATION_FORBIDDEN`；超深度 → `AST_DEPTH_EXCEEDED`；未声明工具 → `AST_POLICY_DENIED`；审批类别命中 → `ask`（`AST_APPROVAL_REQUIRED`）。评估异常 fail-closed 为 deny。
   - `tools/post-execute` / `agent/turn-stopping`：只记录证据，不修改工具结果、不阻断收尾（失败仅记日志）。
   - Host 插件自身只读加载 `runtime-manifest.json`；缺失或损坏抛 `AST_MANIFEST_INVALID`。

> 注意：`packages/runtime-dsh/src/hooks/guard.mjs` 为了能被 dsh 直接加载（无构建步骤）实现了与 `conductor/src/policy/guard.ts` 对齐的判定语义，两者共享同一份 manifest policy 与错误码。修改策略判定时需同时更新并跑两组测试。

## 6. 一次运行的数据流

入口：`createConductor(deps)`（`packages/conductor/src/api/index.ts`）→ `chatTurn()`（CEO 会话）或 `executeDecision()`（`ast_delegate` 的显式决策执行）。旧 `routePreview` / `run` / `submit` / `startChat` API 已在 M3 退役。

```text
createConductor(deps)
  deps: manifest + executor + (runStore | runRoot)
        + policyGuard? + memory? + workspace? + model? + policyHash? + clock? + chat?

ast chat / ast run / canary:
  chatTurn({ chatId, agent?, message, handover?, workspace?, signal?, timeoutMs?, agentSessions? })
  1. ChatController 创建回合 RunRecorder + 事件流（chat.turn.started）
  2. 若 agent === coordinator（ceo）：启动 per-chat DelegateServer（127.0.0.1 随机端口 + bearer token）
  3. SessionPool.acquire(chatId, agent)：首次创建持久 dsh 会话
     （<workspace>/.ast/dsh-home/<chatId>/）；进程退出后按 sessionId resume
  4. session/prompt（可带角色切换交接内容）→ 流式事件转发给 CLI
  5. CEO 可以：
     a. 直接回答（简单问题 / 澄清 / 越界说明）→ 无子 run
     b. 调用 MCP 工具 ast_delegate({ brief, primary, supporting?, intent?, assumption? })
        - DelegateServer → validateAstDelegateArguments()：
          roster 校验、supporting 去重且不含 primary/ceo、primary != coordinator、
          team_size = 1 + supporting.length <= recommended_max_threads、
          coordinator 对每个目标满足 evaluateDelegationAllowed()
        - 校验失败 → 返回 MCP 工具错误与错误列表，不产生子 run
        - 校验通过 → 发出 delegation.started，执行 child run：
          executeDecision({ decision, goal: brief, parentRunId: 回合 runId })
            ├─ assembleTeam()（组队、按安全信号自动加入 Governor 复核节点）
            ├─ enforcePolicy()（PolicyGuard 可选）
            ├─ Scheduler.runPlan()（SessionPoolExecutor 复用各角色常驻会话）
            └─ deriveReceiptVerification() + 写子 run 回执（parent_run_id / agents / artifacts）
          → 工具结果返回完整任务输出、Governor 结论、子 runId 与回执状态
        → CEO 可多次调用 ast_delegate 或综合后作答
  6. 回合回执：status pending/failed + agents_invoked（ceo + 子 run 角色）+ children[]
     + evidence；记录 to <runsDir>/<runId>/receipt.json 与 events.jsonl
  7. ast run 的 one-shot dsh home 在 shutdown 后清理；ast chat 的会话文件保留供 --resume

executeDecision(input)（ast_delegate 复用；无路由头）
  1. validateRoutingDecision(decision) + policy_hash 绑定校验；发 routing 事件（"Delegated to ..."）
  2. Assemble — assembleTeam()
     - 校验 kit / roster / hierarchy / 深度 / 并发 / 叶子委派限制
     - 生成 TaskPacket，bindSkills(role, layer='standard') 生成 skill_allowlist 与 sha256
     - 按层级与依赖分 wave；按安全信号（发布、资金、法律、安全、重大结论、完成声明、
       manifest 审批类别）判断是否需要 Governor 独立复核；必要时追加 governor_review 任务
  3. EnforcePolicy（可选）— 若注入 PolicyGuard，逐个校验 skill_allowlist
     - deny -> AST_* 错误；ask -> AST_APPROVAL_REQUIRED（严格失败，不静默放行）
  4. Dispatch — Scheduler.runPlan()
     - 同 wave 内并发（受并发上限约束），不同 wave 严格按依赖顺序
     - 每个任务通过 ExecutorAdapter.createSession/prompt/events/close 执行
     - 超时/外部取消会 cancel + close + drain，结果归一为 timed_out/cancelled/failed
     - 事件经 EventForwardingExecutor 转成 ConductorEvent 写入 RunStore 并推给订阅者
  5. Receipt — deriveReceiptVerification() 仅在结构化证据齐全时推导 verified：
     * plan 有可调度的 governor 复核任务（role=governor）
     * Governor task 成功，且同时产出 tool 事件 governor.review(end, verdict)
       与 artifact governor-review.json
     * verdict.decision == 'approve'，checks 非空且全部 passed，
       reviewedArtifacts 均对应其他任务真实产物
     * 所有任务 succeeded；skill 白名单检查通过（allowlist ⊆ 角色 manifest 白名单，
       且实际 skill tool start 调用 ⊆ 该任务 allowlist）
     * human approval floor 未被放宽；plan 的 contract_hash / policy_hash 绑定一致
     - 满足全部条件 → status='verified' + governor{decision,reviewer,rationale}
       + verification{checks, verified_by:'governor'}；否则 status='pending'，
       并记录结构化 Governor 决定/检查（无 Governor 任务时保持原 pending 形状，不伪造字段）
     - reject verdict 记录为 governor.decision='reject' 但保持 pending；失败 task run 写 failed 回执
     - 回执含 contract_hash / policy_hash / skill_refs / agents_invoked / skills_invoked /
       artifacts / evidence / approvals / extension_manifest（+ 子 run lineage）
  6. Memory（独立接口，不在 run 内自动执行）
     - extractMemoryCandidates → 脱敏/风险分类 → promoteLowRisk / 待审
     - memoryReview / proposeDiff / approveDiff / rejectDiff 由 API 或 `ast memory review` 调用
```

补充：

- **conductor 事件流**：`chatTurn()` 返回 `{runId, events, result, cancel}`；`events` 是异步迭代器（`ChatTurnEvent`，额外包含 `chat.turn.started` / `delegation.started` / `delegation.finished`），初始包含从 RunStore 重放的事件。`ast chat` 用它做流式展示；`ast run` 收集事件后渲染回合/委派/过程事件报告。
- **CLI 依赖装配**：`ast run` 与 `ast chat` 在 mock/live 分支构造 `MockExecutor` 或 `DshExecutor` 后注入 `createConductor`，并配置 `chat.dsh`（modelConfig / profile / sessionFactory）与 `chat.delegateServer`。`ast chat` live 额外传入 `ApprovalBroker.approvalHandler` 作为审批桥；`ast run` live 尚未注入 approvalHandler/PolicyGuard（边界仍由 manifest、SkillBinder、TaskPacket 校验与 dsh hooks 执行）。
- **canary 流程**：`pnpm canary --mock` 通过脚本化 CEO/CTO/Governor dsh 会话驱动真实 `chatTurn` → `ast_delegate`（loopback MCP）→ 子 run（cto + 自动 Governor）→ CEO 综合，验证 `ast-ceo → manager-output → ast-governor → ast-ceo-synthesis` 与 `verified` 回执。旧 `synthesis.ts`（追加 primary 综合任务）已删除；综合由 CEO 会话本身完成。`ast run --mock` 的 mock 会话不调用 `ast_delegate`，因此其回合回执为 `pending`。
- **Governor 与 verified**：assembler 会在触发条件满足时把 governor_review 任务放入 plan（或使用显式 governor 成员），并让其依赖生产任务；`receipt-verification.ts` 从结构化 Governor 证据（`governor.review` tool end 事件 + `governor-review.json` 产物）与 verification checks 推导 `verified`，否则保持 `pending`。
- **回执验证**：`validateReceipt` 要求 `verified` 必须有至少一条 evidence、非空且全部 passed 的 verification checks、无 error、且 Governor 不是 reject；conductor 的推导只提供满足这些条件的结构化证据，不解析自由文本猜结论。

## 7. 错误码与 fail-loud 语义

面向用户统一为「人话 + `[AST_*]`」；堆栈与诊断细节留在日志/回执/`--json`。未知异常在 CLI 渲染层统一映射为 `AST_SCHEMA_INVALID`（`UNEXPECTED_ERROR_CODE`）。

### 7.1 核心契约与策略错误（`@ast/contracts`）

| 错误码 | 触发场景 |
|---|---|
| `AST_ROUTE_AMBIGUOUS` | 任务 goal 为空（`ast run` / `executeDecision`）；保留自路由契约，旧 routeTask 已退役 |
| `AST_KIT_INVALID` | 未知 kit、kit 未被委派角色覆盖、kit 引用了不存在的角色 |
| `AST_DEPTH_EXCEEDED` | 任务深度超过 manifest/policy 上限 |
| `AST_DELEGATION_FORBIDDEN` | 叶子角色带 supporting、非经理委派、超推荐线程数、依赖成环、wave 超过并发上限 |
| `AST_SKILL_NOT_ALLOWED` | 角色使用白名单外 skill（契约校验 / PolicyGuard / dsh hook） |
| `AST_SKILL_MISSING` | 角色声明或 task packet 引用不存在的 skill |
| `AST_POLICY_DENIED` | 策略拒绝（overlay 放宽、未声明工具、畸形请求等） |
| `AST_APPROVAL_REQUIRED` | 不可逆动作需要人工批准 |
| `AST_CONTRACT_STALE` | manifest 过期、`.ast/config.json` 的 `contract.ref` 与 manifest commit 不一致、policyHash 不匹配 |
| `AST_RECEIPT_INCOMPLETE` | verified 回执缺 evidence/verification/有 failed check/有 error/有 Governor reject；failed 回执缺 error |
| `AST_SCHEMA_INVALID` | schema / 语义校验失败、非法参数 |
| `AST_MANIFEST_INVALID` | manifest 缺失/损坏/哈希不符 |
| `AST_HASH_MISMATCH` | 文件哈希与 manifest 不一致 |
| `AST_OVERLAY_INVALID` | `.ast/` 文件无法解析、角色无文档、skill 路径越界 |
| `AST_NAMESPACE_REQUIRED` | overlay/DIY id 未带 `local:`/`project:`，或用了错误命名空间 |
| `AST_NAMESPACE_COLLISION` | 命名空间冲突（overlay/DIY 校验） |
| `AST_DUPLICATE_ID` | 重复角色/skill/路径/任务 id |
| `AST_UNKNOWN_ROLE` | 角色不在 roster / 未知角色 |
| `AST_ABSOLUTE_PATH_FORBIDDEN` | 绝对路径、`~`、盘符、反斜杠、`..` 等不安全路径 |

### 7.2 控制面 / 执行 / 调度

| 来源 | 错误码 |
|---|---|
| `executors/adapter.ts` | `AST_EXECUTOR_FAILED`、`AST_EXECUTOR_CANCELLED`、`AST_EXECUTOR_TIMEOUT`、`AST_EXECUTOR_SESSION_FAILED`、`AST_EXECUTOR_SESSION_CLOSED`、`AST_EXECUTOR_INVALID_SESSION`、`AST_EXECUTOR_INVALID_STATE`、`AST_EXECUTOR_EVENT_STREAM_FAILED`、`AST_EXECUTOR_CANCEL_FAILED`、`AST_EXECUTOR_CLEANUP_TIMEOUT` |
| `scheduler/scheduler.ts` | `AST_SCHEDULER_INVALID_PLAN`、`AST_SCHEDULER_DEPENDENCY_CYCLE`、`AST_SCHEDULER_DEPENDENCY_FAILED`（以及上列 executor 错误码） |
| `run/state.ts` / `run/store.ts` | `AST_RUN_INVALID_TRANSITION`、`AST_RUN_NOT_FOUND` |
| `llm/client.ts` | `AST_INVALID_CONFIG`、`AST_MISSING_CREDENTIAL`、`AST_NETWORK`、`AST_TIMEOUT`、`AST_ABORTED`、`AST_HTTP_ERROR`、`AST_INVALID_RESPONSE`、`AST_STRUCTURED_PARSE_FAILED`、`AST_STRUCTURED_INVALID`、`AST_STRUCTURED_FAILED` |
| `runtime-dsh/session.ts` | `AST_DSH_CONFIG_INVALID`、`AST_DSH_MISSING`、`AST_DSH_VERSION_MISMATCH`、`AST_DSH_PROFILE_MISSING`、`AST_DSH_UNKNOWN_ROLE`、`AST_DSH_SPAWN_FAILED`、`AST_DSH_PROTOCOL_ERROR`、`AST_DSH_RPC_ERROR`、`AST_DSH_RPC_TIMEOUT`、`AST_DSH_PROCESS_EXITED`、`AST_DSH_TURN_ERROR`、`AST_DSH_TIMEOUT`、`AST_DSH_CANCELLED`、`AST_DSH_ABORTED`、`AST_DSH_CLOSED`、`AST_DSH_INVALID_STATE` |
| `runtime-dsh/profile.ts` | `AST_PROFILE_MISSING`、`AST_PROFILE_INCOMPLETE`、`AST_PROFILE_INVALID`、`AST_PROFILE_BUNDLES_MISMATCH`、`AST_PROFILE_PATCH_INVALID`、`AST_PROFILE_PRESETS_MISSING`（以及 dsh 缺失/版本不符） |
| `runtime-dsh/provider-config.ts` | `AST_CONFIG_MISSING`、`AST_CONFIG_INVALID`、`AST_CONFIG_PLAINTEXT_SECRET`、`AST_MISSING_CREDENTIAL` |
| `runtime-dsh/skill-provider.mjs` | 复用 `AST_UNKNOWN_ROLE`、`AST_SKILL_NOT_ALLOWED`、`AST_SKILL_MISSING`、`AST_HASH_MISMATCH`、`AST_SCHEMA_INVALID`、`AST_MANIFEST_INVALID`、`AST_ABSOLUTE_PATH_FORBIDDEN`、`AST_NAMESPACE_COLLISION` |

### 7.3 记忆与 CLI 诊断

| 来源 | 错误码 |
|---|---|
| `memory/errors.ts` | `AST_MEMORY_INVALID_INPUT`、`AST_MEMORY_NOT_FOUND`、`AST_MEMORY_INVALID_STATE`、`AST_MEMORY_EXPIRED`、`AST_MEMORY_LAYER_READONLY`、`AST_MEMORY_QUERY_INVALID`、`AST_MEMORY_TARGET_INVALID`、`AST_MEMORY_DECISION_INVALID` |
| `cli/codes.ts` | `AST_NODE_UNSUPPORTED`、`AST_UNKNOWN_COMMAND`、`AST_NOT_IMPLEMENTED`、`AST_SESSION_NOT_FOUND`、`AST_SESSION_CORRUPT`、`AST_RUN_NOT_FOUND`（以及复用的 config/dsh/profile 码） |

### Fail-loud 约定

- 缺 manifest / manifest 损坏 / 合约或 policy 不匹配 → 拒绝启动，不静默降级。
- 角色白名单、深度、并发、委派、工具声明校验失败 → 拒绝并给出稳定 AST 码。
- dsh profile 不完整、dsh 缺失或版本不是 `0.3.0-rc.4`（真实执行模式）→ 拒绝。
- 审批通道缺失或 malformed → 拒绝（`ask` 不视为允许；`ApprovalGate` 只有显式 `granted: true`/`granted` 才通过）。
- 记忆库损坏行、非法状态转换、过期/撤销条目晋升 → 抛错而非跳过。
- 生成物缺失或过期 → `validate:contracts` / `build:presets --check` 非零退出，报告 `AST_CONTRACT_STALE` 等码。
- 不静默降级：委派参数、角色 roster、深度、并发、技能白名单与审批校验失败一律返回稳定 AST 码；CEO 直接回答或不委派是会话决策，不是运行时兜底改写。

## 8. 生成物与只读边界

### 生成物（不得手改）

| 文件 | 生成器 | 校验 |
|---|---|---|
| `packages/contracts/generated/runtime-manifest.json` | `pnpm sync:agi --ref <git-sha>` | `pnpm validate:contracts`（schema、contract_hash、与 AGI 快照 freshness） |
| `config/schemas/*.schema.json`（7 个） | `pnpm build:schemas` | `pnpm validate:contracts`（与 Zod 生成结果逐字节比较） |
| `packages/runtime-dsh/presets/ast-*.patch.yml`（106 个：14 canonical + 92 specialist） | `pnpm build:presets` | `pnpm build:presets --check`（缺失/过期/多余文件） |

- 生成物带 `GENERATED — do not edit by hand` 头；`packages/contracts/generated/` 故意不加入 `.gitignore`。
- `contract_hash = sha256(canonical_json(manifest 去掉 _generated / contract_hash / overlay))`；canonical JSON 键排序、无空白、数组保序。
- `runtime-manifest` 从 git commit 读取 AGI 的 `config/*.json` 与 `skills/*/SKILL.md`，不读工作树；文件哈希为 `sha256(path_utf8 + 0x00 + content_bytes)`。
- effective manifest（叠加 `.ast/`）会重新计算 `contract_hash`；canonical manifest 的 `contract_hash` 不变，`overlay.base_contract_hash` 保留基准。

### 只读边界

- **AGI canonical 只读**：不修改 `config/*.json`、`skills/*/SKILL.md`、`agents/*/MEMORY.md`。
- **不在 runtime 放 canonical `SKILL.md`**：仅 `examples/**/.ast/skills/*/SKILL.md` 作为示例夹具存在（AGI `validate_repository.py` 的 runtime 边界检查允许该路径）；不影响 canonical 883 skills 计数。
- **不 fork dsh**：dsh 以锁版本子进程运行；运行时只通过 `runtime-dsh` 适配层接触其协议。
- **不触碰宿主 dsh**：chat / `ast run` 使用 `<effective workspace>/.ast/dsh-home/<chat-id>/`（含 `agents-home`）与临时/隔离 profile，不读写 `~/.dsh`；`ast run` 回合后清理本次一次性 `chatId` 目录，`ast chat` 持久保留以支持 resume。
- **密钥不落盘**：模型配置只保存 `apiKeyEnv` 环境变量名；拒绝 `apiKey` 等明文字段（`AST_CONFIG_PLAINTEXT_SECRET`）；日志/错误只打印 `present (redacted)` / `missing`；配置里的 `baseURL` 展示时去除凭据/query/hash。
- **项目运行时状态 gitignored**：`runtime/ast-conductor/.gitignore` 排除 `.ast/memory/`、`.ast/runs/`、SQLite 文件、`.env*`、`node_modules/` 等。

## 9. `.ast/` 覆盖（架构视角）

- `.ast/config.json` 经 `ProjectConfigSchema` 校验；`contract.ref` 必须与 manifest 的 AGI commit 一致，否则 `AST_CONTRACT_STALE`。
- 本地角色从 `.ast/roles/<id>/` 读取（至少一个文档；角色元数据可来自 `role.json`，否则回退 `IDENTITY.md` 标题/段落与默认值），有效 id 为 `<namespace>:<id>`（默认 `project:`）。
- 本地技能从 `.ast/skills/<id>/SKILL.md` 读取，有效 id 为 `<namespace>:<id>`；记录 sha256/bytes；不遮蔽 canonical（重名/重路径报 `AST_DUPLICATE_ID`）。
- 绑定：`skills.bindings[role]` 可把本地技能绑定到角色；canonical 角色**不能**被扩到 canonical 技能（`AST_POLICY_DENIED`），只能绑定本地技能。
- 策略只收紧：preset 只能 standard→strict；审批列表只增不减；`maxDepth`/`maxConcurrentChildren` 只能降；`allowUndeclaredTools` 不能为 true；放宽一律 `AST_POLICY_DENIED`。
- `ast doctor --workspace <dir>` 输出 effective 配置：overlay 状态、overlay_hash、canonical/effective contract_hash、team 计数、每个字段的 `source`（`.ast` / `canonical` / `default`）、diff、拒绝原因；不输出密钥或绝对路径。
- 当前未实现：`.ast/overrides/cordis.patch.yml` 不被读取；`skills.extraRoots` 目前只作为声明字段，实际只扫描 `.ast/skills/<id>/SKILL.md`；`memory.knowledgeRoots` 尚无检索器消费。详见 `docs/diy-guide.md`。

## 10. 关键设计决策

1. **AST 主导 + dsh 子进程执行器**（ADR 0001 / PLAN §3.1）：主导权、故障与资源隔离、可替换执行器、纯逻辑可 mock 测试。
2. **每角色独立 dsh 进程 + `sdk-preset` 模板**：绕开 SDK 无 per-session preset/model 的限制；launch patch 设置 default preset 与 `ast-relay` 模型路由。
3. **角色级隔离靠 harness，不靠 persona**：scoped skill provider（`includeDefaultRoots: false` + 全局 provider 关闭）、`tools/pre-execute` guard、per-agent systemPrompt section/context、subagent allowlist/depth，形成纵深防御。
4. **Cordis hooks 语义**：五个 hook 已按 ADR 0001 验证；`pre-execute` 的 `ask` 依赖 dsh approval channel，缺失 fail-closed；`post-execute` / `turn-stopping` 仅采证。
5. **Subagent 桥**：`subagent-bridge.ts` / `delegation-policy.mjs` 从 manifest 推导 coordinator/manager/leaf/governor/specialist 的委派目标、可用 preset、最大深度与并发；preset 生成与运行时 `assertDelegationAllowed` 共用同一规则。specialist 现有叶子 preset，所有 manager 均挂载 `tool-subagent`（allowed 列表含 `role_refs` 与直属 specialist）；CEO 仍走 `ast_delegate`。
6. **审批桥**：`ApprovalGate`（conductor）与 CLI `ApprovalBroker` 适配两种来源：
   - live `ast chat`：`DshExecutor({approvalHandler})` 接收 dsh `approval/request` → 终端 `ApprovalPrompt` → `allowed-once`/`rejected`/`cancelled`；
   - `--mock --mock-approval`：`ApprovalScriptedExecutor` 在角色执行前触发同样的 gate。
   审批类别取 policy ∪ 当前 preset ∪ absoluteFloor，硬门（publish/deploy/payment/live-trade）不可被 overlay 删除；超时/取消/无交互通道一律按拒绝收敛；审批记录合并进回执 `approvals`。
7. **回执 `verified` 推导**：已实现（`packages/conductor/src/api/receipt-verification.ts`）。只认结构化治理证据：Governor 任务成功 + `governor.review` tool end 裁决 + `governor-review.json` 产物 + approve + 全部 verification checks（任务成功、skill 白名单、审批下限、契约绑定）。不足/拒绝一律保持 `pending`（reject 会写入 governor 决定）；无 Governor 任务时保持原 `pending` 形状。canary（`pnpm canary --mock`，T7.4）以 `chatTurn` + `ast_delegate` 覆盖 approve/reject/缺证据/缺产物/失败检查/子任务失败/越权 skill 等路径；`ast run --mock` 的脚本会话不委派，因此其回合回执为 `pending`。
8. **CEO 会话决策 + `ast_delegate` 单一执行路径**：入口是 CEO 会话，简单问题直接回答，需要专业能力时调用 `ast_delegate`。`router/router.ts`、`router/prompt.ts` 与低置信保守兜底已退役；不写死关键词→角色表。`ast_delegate` 入参从 `RoutingDecisionSchema` 派生，由 `validateAstDelegateArguments` 在服务端校验 roster、去重、primary != ceo、团队上限与 `evaluateDelegationAllowed`，校验通过后再组装和执行子 run；`policy_hash` 由运行时写入。
9. **OpenAI 兼容中转**：dsh `llm-pi-ai` 与 `conductor/llm/client.ts`（用于 `pnpm routing:eval --live` 的 CEO 委派决策评测）共用同一份 `models` 配置（`~/.ast/config.json` / `<workspace>/.ast/config.json` / `AST_CONFIG`，后者优先）；baseURL 去尾斜杠并探测 `/v1/chat/completions` 回退；结构化输出按 `json_schema → json_object → text_json` 显式降级；仅 429/5xx/网络/超时重试。新 CEO 会话路径的真实中转 live 验证仍待用户批准后执行。
10. **记忆四层与安全**：L1 canonical 只读；L2 事件/回执 JSONL；L3 SQLite WAL+FTS5（`node:sqlite`）；L4 vault 只读定位。候选从事件/产物抽取，敏感内容拒绝入库，低风险才自动 `candidate → verified`（仅 L3），canonical/vault 只生成待审 diff 且决策仅写审计，永不落盘。
11. **策略判定不漂移**：`config/policy/default-policy.json` → manifest → conductor 的 `PolicyGuard` / `ApprovalGate` 与 dsh 的 `guard.mjs` 共用同一 manifest policy 字段与错误码；overlay 只收紧逻辑只在 `contracts/overlay.ts` 一处。
12. **CLI 技术栈**：Ink 8 + React 19 做 `ast chat` 流式交互；纯文本/JSON 渲染分离，`--json` 无 ANSI；`ast run` 可脚本化。

## 11. 已知边界与未完成项

- `pnpm build` 构建 CLI，`pnpm build:workbench` 单独构建工作台；`pnpm lint` 仍为占位（exit 1）。
- 真实 OpenAI 兼容中转 live run（新 CEO `chatTurn` 会话 / canary live）未验证；需用户批准模型与成本上限。当前证据均为 mock/本地探针。
- `ast run` live 路径未注入 `PolicyGuard` 且未构造 approvalHandler；策略下限仍由 manifest、SkillBinder、TaskPacket 校验与 dsh hooks 执行，但 conductor 层的提前校验与审批桥仅在 `ast chat` live / 测试路径具备。
- 回执 `verified` 推导已实现（依赖结构化 Governor 证据与全部 verification checks）；但 canary 的真实中转 live 路径未验证；`ast run` / canary mock 路径已覆盖（CEO `chatTurn` → `ast_delegate` → Governor 复核 → 子 run `verified` 回执）。
- `ast doctor --init-profile` 为保留参数（未实现、不写文件）；真实 dsh session 会在 per-chat / 临时隔离 `DSH_HOME` 内自动 `initProfile`。
- `ast doctor` 只读检查；若 `~/.dsh` 不存在或 dsh 版本不符会给出警告/错误，不自动安装或改 profile。
- 工作台仅为本机文本预览，不等同于 CLI 的 dsh 执行能力，也不是经过公证的正式安装包。
- `.ast/overrides/cordis.patch.yml`、`skills.extraRoots` 扫描、`memory.knowledgeRoots` / L4 检索器尚未实现。
- specialist（92 个）已生成 `ast-<id>` 叶子 preset，可由所属 manager 通过 `tool-subagent` 调用，并在 `buildRolePrompt` 中看到团队段；其 skill 白名单为空，persona 仅来自 manifest 字段（不含 AGI 源文件全文），且仍不进入 `manifest.roles` / `roster`。
- dsh 0.3.0-rc.4 是 developer preview；升级需重跑契约/集成测试并更新 ADR 与 `DSH_EXPECTED_VERSION`。
