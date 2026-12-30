# Spec：`ast chat` 默认 CEO 会话 + 角色切换

> 状态：**M0–M4 + specialist preset 全部完成**（2026-12-24，第 7 版状态更新）。<br>
> 已完成：M0（[ADR 0003](adr/0003-ceo-chat-capabilities.md)）、团队认知 §3.3、低置信兜底删除、前端 M4（AC17–19）、M1a 运行层、M1b 控制面、M1c CLI 接线与收口、M2 角色切换（AC14–AC16）、M3 `ast run` 迁移与旧路由/synthesis 清理、specialist preset（§8.6，106 个 preset）。<br>
> live 冒烟已通过（deepseek-flash + dsh 0.3.0-rc.4）：CEO 直答、`ast_delegate` → CTO + Governor 子 run、跨进程 resume 记住暗号、`ast run --json`。<br>
> 仍待做：M2 的手动切换仅离线测试覆盖，未做 CLI 交互式 live 冒烟；specialist 的 skill 白名单为空、persona 仅来自 manifest 字段（不含 AGI 源文件全文）。
> 范围：`ast chat` 的入口角色、多轮上下文、角色切换、团队认知、委派执行链、斜杠命令，以及配套的终端前端改造。`ast run` 的迁移放在 M3。

## 1. 背景：现在出了什么问题

来源：真实会话 `MyVault/.ast/chat-sessions/chat-3bf961ec-….json`（live，`deepseek-v4-flash`，2026-12-24 09:33–09:37）。

| 用户输入 | 模型候选 | confidence | 实际执行 |
|---|---|---|---|
| hi，what can you do？ | ceo | 0.55 | **cco** |
| yes | ceo | 0.2 | **cco** |
| 介绍整个团队 | ceo | 0.58 | **cco** |
| 为什么你只会调coo？你不经过ceo吗？ | ceo + governor | 0.62 | ceo + governor |

看到的症状：置信度长期偏低，执行者总是 cco，回答问非所答。

根因（都已对到代码）：

- **R1 兜底按数组下标选角色。** `router.ts:159` 的 `chooseConservativePrimary` 在低置信时跳过 ceo，再取 `manifest.roles` 里第一个非 ceo/governor 的角色。roster 按字母排序，第一个是 `cco`。
- **R2 同一决策语义出现了三份答案。**
  - `manifest.hierarchy.coordinator = ceo`；
  - 上游 `config/intent-routing.json` 的 `fallback` 写的是"意图不明确时先提出一个澄清问题"；
  - 运行时实际做的是"挑第一个非 CEO 角色"。
- **R3 没有多轮上下文。**
  - `Conductor.startChat`（`api/index.ts:772`）只把这一句 `input.message` 当 goal 往下传；
  - 每个角色会话都使用临时 `DSH_HOME`（`cli/src/commands/run.ts:315`）；
  - `DshExecutor` 的能力声明是 `resume: false`。
- **R4 角色不认识团队，还被强制套交付物模板。**
  - `runtime-dsh/src/plugin.mjs:177` 的 `buildRolePrompt` 关于团队只写了一行 `委派白名单: <裸 id>`，叶子角色只有"(禁止再委派)"；
  - 同一份委派目标在 `plugin.mjs:208-215` 和 `subagent-bridge.ts` 里各算了一遍；
  - 所有输入都被按该角色的 3 件 outputs 作答。
- **R5 入口不是 CEO。** 入口是一个无状态分类器（`routeTask`），却在替 CEO 做派单决定。

## 2. 设计原则（用户确认）

1. **默认 agent 是 CEO。** 简单问题 CEO 自己回答；否则由 CEO 组织协调下级 C-suite 去解决。
2. **可以切换到索引里的任一角色**，直接和它对话。
3. **每个角色都知道整个团队有哪些人、各自负责什么。**
4. **历史窗口跟随 dsh。** AST 不写死轮数或字数。
5. **不硬编码意图规则。** 由模型结合团队名册和 `intent-routing` 参考自己判断。
6. **委派由 conductor 执行（方案 B）。** 只有一套执行、治理和回执链。

## 3. 架构

### 3.1 分层与调用关系

```
CLI (Ink)
  │  conductor.chatTurn({ chatId, agent, message })
  ▼
Conductor
  ├─ SessionPool ── 每个 (chatId, role) 一个常驻 dsh 会话（持久 DSH_HOME，可 resume）
  │
  ├─ 回合执行：向 activeAgent 的会话发送 message，转发流式事件
  │
  └─ DelegateServer（MCP，127.0.0.1，只挂给 CEO preset）
        工具 ast_delegate(brief, primary, supporting, intent, assumption)
          │
          ▼
        executeDecision()  ← 由现有 executeRun 拆出，去掉路由头
          ├─ assembleTeam()（现有：组队、按规则自动加入 Governor）
          ├─ enforcePolicy()（现有）
          ├─ Scheduler.runPlan()（现有：波次调度）
          │     └─ 执行器 = SessionPool：委派给 X 时复用 X 的常驻会话
          └─ deriveReceiptVerification() + 写回执（现有）
          │
          ▼
        工具结果返回给 CEO → CEO 综合后回答
```

委派分两层，每层只走一条路径：

| 层 | 路径 | 权限来源 |
|---|---|---|
| CEO → C-suite | **只走** `ast_delegate`（conductor 执行）。CEO preset 关闭 dsh 原生的 `tool-subagent`，避免绕过 conductor | `subagent-bridge.ts`：`evaluateDelegationAllowed` |
| C-suite → 直属叶子专家 | 现有 dsh `subagent`，`agentPreset` 不变 | 同上（bridge 已经为 manager 生成 `tool-subagent`） |

`ast_delegate` 只挂给 CEO，所以 C-suite 不能再向上或横向委派，层级深度保持现状。

### 3.2 会话与上下文（SessionPool）

- **持久 DSH_HOME**：chat 使用 `<workspace>/.ast/dsh-home/<chat-id>/`。它仍然和用户自己的 `~/.dsh` 隔离，只是不再每轮新建。
- **每个角色一个会话**：`ChatSession.agentSessions: Record<RoleId, dshSessionId>`。第一次需要某个角色时创建：可能是用户切换过去，也可能是被 CEO 委派。之后都复用同一个会话：
  - 进程还活着：直接 `session/prompt`；
  - 进程已退出（被取消、空闲回收或重启）：先 `session/resume` 再发送。
- **上下文窗口与存量压缩**由 dsh 管理。AST 只精简进入模型的交接副本和工具回传，不改存档原文。
- **委派复用常驻会话**：普通委派复用对应角色会话。只有显式配置轻量模型且明确标为简单、单角色、无复核的任务可以使用一次性会话；不会替换原角色会话。
- **交接注入**：按角色未读游标提取可见对话。短交接原样发，超长交接发送本地抽取摘要和原文位置；阈值与输出说明见[运行时使用说明](../README.md#多角色用量与预算)。
- **空闲回收**：角色进程空闲超过 `execution.idleSessionTtl`（项目配置，默认 10 分钟）后退出。会话文件保留，下次用到时 resume。CEO 进程在 chat 存续期间不回收。

### 3.3 团队认知：每个角色都知道整个团队和各自职责

**位置**：`buildRolePrompt` 的 stable 段，通过 `ctx.systemPrompt.section` 进入每个角色会话。原来那行"委派白名单: 裸 id"替换为团队段。**不写进 preset persona**，避免出现两份名册。

**内容**（全部从 manifest 生成，AST 不手写任何角色描述）：

| 段 | 来源字段 | 每个角色都看到 |
|---|---|---|
| A. 核心团队（14 个角色） | `roles[]`：`id`、`name`、`focus`、`boundary`、`do_not_use_when` | 全部 14 行 |
| B. 本角色直属专家 | `specialists[<self>].specialists[]`：`id`、`name`、`trigger`、`do_not_use_when` | 只有 manager 有这一段 |
| C. 其他角色的下属专家 | `specialists[<other>].specialists[]`：`name` | 按所属角色分组，只列名称（共 92 个） |
| D. 我能直接调用谁 | `buildRoleDelegationPolicy`（bridge）的 `allowedAgentPresets` | 只有存在可拉起 preset 的条目标 `[可调用]`；CEO 的说明是"通过 ast_delegate 调用" |

**知道 ≠ 能调用**：

- `[可调用]` 标记必须来自 bridge。`plugin.mjs:208-215` 里重复计算委派目标的逻辑要删掉，收敛到 bridge（已实现：共享模块 `delegation-policy.mjs`，TS 侧 `subagent-bridge.ts` 只是类型包装）。
- **92 个 specialist 已接入运行层**：每个 specialist 现在有 `ast-<id>` 叶子 preset（不进入 `manifest.roles` / roster），manager 的 `allowedAgentPresets` 自动包含其直属 specialist；`[可调用]` 仍按 `allowedAgentPresets` 标注，因此 C-suite 可直接拉起直属专家。specialist 自身没有委派权，skill 白名单为空，并在系统提示中看到同一团队段。是否接入后续技能白名单见 §8.6。
- 没有调用权的角色遇到越界问题时，在回答里说明"这件事归 X 负责、原因是什么"，由 CEO 或用户决定是否转交。

**CEO 额外看到的**

- CEO 的协调职责描述：
  - 简单问题自己回答；
  - 意图不明确时先问一个澄清问题；
  - 需要专业能力时用 `ast_delegate` 组织下级，拿到结果后综合作答。
- 附 `manifest.intent`（`policy`、`routes`、`escalation`）作为**参考**，并写明"这是参考，不是关键词表"。
- **不改上游 `config/intent-routing.json`**，不新增任何意图条目。

**其他**：所有角色的 persona 去掉"必须产出 outputs 三件交付物"的强制要求，改为"交付型任务才产出交付物"。是否属于交付型任务由模型判断。

### 3.4 `ast_delegate` 工具契约

- **传输**：conductor 为每个 chat 在 `127.0.0.1` 的随机端口上起一个 MCP `streamable-http` server，用每个 chat 独立的 bearer token 鉴权。token 通过 `${credential:…}` 或环境变量传入，不落盘。
- **挂载方式**：用 dsh-mcp-client 行，只挂在 `ast-ceo` preset 上。
- **入参**：直接从 `RoutingDecisionSchema` 派生（只有一个来源）：
  - `brief`：交给下级的任务说明，由 CEO 撰写，必须写清背景和期望产出；
  - `primary`、`supporting`；
  - `intent`、`assumption`（可选）。
  - `team_size` 由服务端计算；`confidence` 和 `escalation_reason` 不再需要。
- **服务端校验**（不通过时返回工具错误和错误列表，CEO 可以修正后重试）：
  - 角色 id 都在 roster 中，`supporting` 不重复且不包含 `primary`；
  - `primary ≠ ceo`；
  - 团队规模不超过 `recommended_max_threads`；
  - CEO 对每个目标都满足 `evaluateDelegationAllowed`。
- **执行**：`executeDecision({ decision, goal: brief, parentRunId: <本回合 runId> })`，产生一个**子 run**，有自己的 runId 和回执。
- **返回**（结构化 JSON 加 Markdown 摘要）：
  - 每个任务的 `role`、`status`、文本输出、产物引用；已通过的长报告可用首尾摘录和 `outputPath` 引用已落盘的原文，失败、待复核和拒绝结果保留全文；
  - Governor 结论（如果有）；
  - 子 run 的 `runId` 和 `receipt.status`；
  - 失败时附 `AST_*` 编号和人话说明。
- **一个回合里可以调用多次**：例如先问 CRO 拿证据，再交给 CPO 做决策。每次调用都是独立的子 run。

### 3.5 单轮时序

**A. 默认 CEO 回合**

```
用户 → CLI: 输入 message
CLI → Conductor: chatTurn({chatId, agent:'ceo', message})          → 返回 turn runId + 事件流
Conductor → SessionPool: acquire(ceo)                               （没有则创建；进程已退出则 resume）
Conductor → CEO 会话: session/prompt( [交接内容] + message )
CEO 会话 ⇢ Conductor: 流式文本 → 事件 → CLI 渲染
  ├─ 简单问题：CEO 直接回答 → session/wait 结束 → 回合回执(agents=[ceo]) → done
  └─ 需要专业能力：CEO 调用 MCP ast_delegate(...)
        Conductor.DelegateServer: 校验 → executeDecision(子 run)
            事件: delegation.started {children:[cto,…]} → CLI 显示 "CEO → CTO"
            Scheduler 在 SessionPool 的 cto 会话上执行任务（如需复核，自动加入 Governor）
            事件: task.status … → CLI 打勾
            子 run 回执写盘
        → 工具结果返回给 CEO
        CEO 可以继续调用 ast_delegate，或综合后作答
      → session/wait 结束 → 回合回执(agents=[ceo, …子 run 角色], children=[子 runId…]) → done
```

**B. 直连回合（`activeAgent = X`）**

```
chatTurn({agent:X}) → acquire(X) → session/prompt([交接内容] + message)
X 可以按现有方式用 dsh subagent 调用直属专家；X 没有 ast_delegate
→ 回合回执(agents=[X]) → done
```

**C. `/ask X 消息`**：与 B 相同，但不修改 `activeAgent`。

### 3.6 失败、取消与审批

| 情况 | 行为 |
|---|---|
| `ast_delegate` 入参校验失败 | 返回 MCP 工具错误和错误列表，CEO 可以修正后重试；不产生子 run |
| 子 run 中某个任务失败或超时 | 子 run 回执标记 failed；把结构化失败信息（角色、`AST_*` 编号、人话）**作为工具结果正常返回**，由 CEO 决定换人、重试还是如实告知用户。不在 conductor 里自动重试 |
| 需要 Governor 复核但结论是拒绝或待定 | 结论原样写进工具结果和子 run 回执。CEO 必须在回答里说明，界面上标出子 run 未通过 |
| 回合进行中按 Ctrl-C | 先取消正在执行的子 run（scheduler signal），再取消 CEO 会话。dsh 协议没有 cancel 方法，取消就是结束进程（`session.ts:895`）。会话文件保留，下一轮 resume。本回合回执标记 cancelled |
| 角色进程意外退出 | 本回合失败，显示人话加 `AST_DSH_*` 编号。下一轮自动尝试 resume |
| resume 失败 | **fail-loud**：提示"会话无法恢复"，动作是 `/new`。不悄悄新建会话，否则历史会在用户不知情时丢失 |
| 审批 | CEO 会话和所有子任务会话共用 `DshExecutor` 的 `approvalHandler`，走现有 `ApprovalBroker` 和 y/n 交互。审批记录写入对应 run 的回执 |
| MCP 调用超时 | dsh 端 MCP 工具调用的超时必须大于子 run 的 `timeoutMs`，由 SessionPool 在挂载时统一设置（M0 验证是否可以配置） |

### 3.7 组件保留与退役

| 组件 | 处理 | 时间 |
|---|---|---|
| `router/router.ts` 的低置信兜底（`chooseConservativePrimary`、`buildConservativeDecision`） | 删除 | M1 |
| `routeTask`、`router/prompt.ts`、`routePreview`、`confidenceThreshold` | `ast run` 迁移后删除；路由评测改为"CEO 委派决策"评测 | M3 |
| `executeRun` | 拆成 `executeDecision`（保留）加路由头（M3 删除） | M1 |
| `assembleTeam`、`enforcePolicy`、`Scheduler`、`receipt-verification`、`RunStore`、`ApprovalBroker` | **保留**，由 `ast_delegate` 复用 | — |
| `api/synthesis.ts`（`withPrimarySynthesisTask`） | chat 里由 CEO 会话综合，不再使用。M3 确认 `ast run` 也由 CEO 综合后删除，并改写 canary 测试 | M3 |
| `startChat` | 由 `chatTurn` 取代 | M1 |
| `subagent-bridge.ts` | 保留，作为唯一的权限来源。coordinator 不再生成 `tool-subagent`，改为由 `ast_delegate` 引用它 | M1 |
| `plugin.mjs` `buildRolePrompt` | 加入团队段；删除重复计算的委派目标 | M1 |
| `DshExecutor` | 新增：持久 DSH_HOME、resume、SessionPool | M1 |
| `MockExecutor` | 新增：resume 和脚本化 `ast_delegate` 调用，供测试使用 | M1 |
| 新增 `conductor/src/delegate/` | MCP server、工具 schema（从 contracts 派生）、校验 | M1 |

## 4. 角色切换与命令

### 4.1 索引

`/agent` 列出带序号的索引，顺序来自 manifest，CEO 固定排第一：

```
  当前：ceo
  1  ceo       CEO (Elon Musk)      跨职能总协调
  2  cco       CCO (MrBeast)        内容策略与制作
  …
 12  cto       CTO (Jensen Huang)   技术战略与架构
 13  governor  Governor             独立证据复核
 14  pe        PE (Linus Torvalds)  跨模块实现与交付
```

- 合法目标只有一个来源：`manifest.roles`。
- 叶子专家不能直接切换，它们由所属 manager 调用。

### 4.2 命令

| 命令 | 行为 |
|---|---|
| `/agent` | 显示索引和当前角色 |
| `/agent <id\|序号>` | 切换当前对话角色。非法输入时报错并显示索引，`activeAgent` 不变 |
| `/ceo` | 等同于 `/agent ceo` |
| `/ask <id\|序号> <消息>` | 单次直连某个角色，不切换 `activeAgent` |
| `/team` | 显示本回合的委派：子 run、角色、状态、Governor 结论 |

- 角色 id 支持 Tab 补全。
- 输入提示符显示当前角色，例如 `ceo ›`。
- 启动参数 `ast chat --agent <id>` 可以指定初始角色。
- `activeAgent` 随会话持久化，`--resume` 时恢复。
- 切换到其他角色后，该角色认为问题越界时只建议切换，不自动切换。

## 5. 终端前端

| 项 | 内容 |
|---|---|
| 稳定性 | 已完成的消息放进 Ink `<Static>`，只重绘活动区（spinner、流式输出、输入框）。现在每按一个键都会重绘整段对话 |
| 输入框 | 替换 `App.tsx:535` 的手写 `useInput`。支持光标移动、Home/End、Alt 加方向键按词跳、↑↓ 历史、Shift+Enter 或行尾 `\` 换行、整块粘贴、按 `string-width` 处理中文宽度、命令和角色的 Tab 补全 |
| Markdown | 渲染标题、粗体、列表、引用、代码块（带高亮）、表格（按终端宽度折行）。只在 `render/` 层实现 |
| 委派过程 | 根据 `delegation.started` 和 `task.status` 显示 `CEO → CTO、CFO`，完成后打勾或打叉；详细信息放在 `/team` 里 |
| 命令补齐 | `/clear` `/new` `/resume` `/history` `/export` `/model` `/config` `/doctor` `/cost`，原有命令保留 |
| 吉祥物 | 启动时显示 ASCII 形象和状态行（版本 · 模型 · 工作区 · 当前角色），按 等待 / 思考 / 完成 / 出错 换表情；终端窄于 60 列时隐藏 |
| 文案 | 遵守 `ui-copy-contract` |

## 6. 验收标准（AC）

live 用 `deepseek-v4-flash`；mock 用脚本化执行器覆盖同样的路径。

**CEO 入口与委派**

- AC1：新会话输入「hi，what can you do？」→ CEO 直接回答，没有调用 `ast_delegate`，回答中没有交付物模板。
- AC2：「介绍整个团队」→ CEO 直接回答，内容覆盖全部 14 个角色。
- AC3：在 AC1 之后输入「yes」→ 回答承接上一轮，使用同一个 CEO dsh 会话。
- AC4：一个明显需要专业能力的任务（如"设计一个限流 API 并给出接口定义"）→ CEO 调用 `ast_delegate`，并且：
  - 产生子 run，子 run 回执中包含被委派的角色；
  - 回合回执的 `children` 指向该子 run；
  - 最终回答由 CEO 综合给出。
- AC5：`ast_delegate` 入参为 `primary=ceo`、角色不在 roster 或越权 → 返回工具错误，不产生子 run。
- AC6：命中 Governor 规则的委派，子 run 中自动包含 governor 任务（由 assembler 判定）。
- AC7：源码中没有新增意图或关键词到角色的映射，也没有对话轮数、字数窗口常量；低置信兜底已删除。

**团队认知**

- AC-T1：切到任意一个 C-suite 问「介绍整个团队」→ 列出全部 14 个角色，职责与 manifest 中的 `focus`、`boundary` 一致。
- AC-T2：切到 cco，问"帮我选数据库"→ cco 指出归 CTO 负责并说明原因。
- AC-T3（修订）：切到 cto，问"前端组件谁来做"→ 能说出直属的前端开发者；`[可调用]` 只标在 `allowedAgentPresets` 内的目标上（现为 `pe` + cto 全部 22 个直属 specialist，共 23 个），与 `buildRoleDelegationPolicy` 逐项一致。
- AC-T4：快照测试：每个角色的系统提示都包含 A、C 两段，manager 还包含 B 段；`[可调用]` 标记与 `buildRoleDelegationPolicy.allowedAgentPresets` 逐项一致。（已实现：`tests/team-cognition.test.ts`）

**多轮、持久化与失败**

- AC8：退出后 `--resume` → 各角色会话通过 `session/resume` 接上，模型能引用退出前的内容。
- AC9：长对话触发 dsh compact 之后，对话可以继续，不报错。
- AC10：CEO 委派 CTO 之后，用户 `/agent cto` 追问细节 → CTO 能引用自己在委派中做过的工作（同一个会话）。
- AC11：委派过程中按 Ctrl-C → 子 run 和回合都标记 cancelled；下一轮自动 resume，历史还在。
- AC12：子任务失败 → CEO 收到结构化失败信息，并在回答中如实说明；回合本身不崩溃。
- AC13：resume 失败 → 显示人话加编号，并给出 `/new`；不会悄悄新建会话。

**切换**

- AC14：`/agent cto` 或 `/agent 12` → 提示符变为 `cto ›`，下一轮直接由 cto 回答，能引用切换前的可见对话（交接注入）。
- AC15：`/agent xyz` 或 `/agent 99` → 报错并显示索引，`activeAgent` 不变。
- AC16：`/ask cfo 预算多少` → 本轮由 cfo 回答，下一轮恢复为原来的 `activeAgent`。

> AC14–AC16 已由 M2 的 `packages/cli/tests/m2-agent-switch.test.tsx`、`tests/chat-agent-commands.test.ts`、`tests/chat/m2-handover.test.ts` 覆盖。

**前端**

- AC17：连续输入 200 个字符，以及收到 5 KB 的 Markdown 回答时，历史区不重绘（断言 Static 的渲染计数）。
- AC18：中文和 emoji 混排时，光标位置与删除操作都正确。
- AC19：Markdown 表格和代码块在 80 列终端里不溢出。

## 7. 里程碑

| 里程碑 | 内容 | 依赖 |
|---|---|---|
| **M0 spike** ✅ | 已完成，见 [ADR 0003](adr/0003-ceo-chat-capabilities.md) 与 `spikes/m0/`。结论：①③④⑥ pass；② compact 引擎可用但当前 AST profile 未挂载 compaction group，M1 必须加进角色 preset；⑤ 叶子专家经 `buildRolePrompt` 的机制可行，但 specialist 没有 preset，当前会被 `AST_UNKNOWN_ROLE` 拒绝 | 无 |
| **M1a 运行层** ✅ | 已完成（实现见 [ADR 0003](adr/0003-ceo-chat-capabilities.md)「M1a 落地记录」）：持久 DSH_HOME、`sessionId` 持久化、`initialize → session/resume → session/prompt`、resume 失败 fail-loud 提示 `/new`；角色 preset 加 compaction group；CEO preset 移除 `tool-subagent`、launch patch 挂 per-preset `dsh-mcp-client`、守卫放行 MCP 工具、`toolCallTimeoutMs` 分钟级 | M0 |
| **M1b 控制面** ✅ | 已完成：SessionPool（每 `(chatId, role)` 一个常驻 dsh 进程）、`chatTurn`、`executeDecision` 拆分、DelegateServer（回环随机端口 + 每 chat bearer token）与 `ast_delegate`、子 run 回执与 lineage（`parent_run_id`/`children`/`cancelled`）、取消与审批；AC1–AC13 由 `tests/chat/` 覆盖 | M1a |
| **M1c CLI 收口** ✅ | 已完成：团队认知 §3.3（`delegation-policy.mjs` 单一来源、team-cognition 测试）与低置信兜底删除（并行）；`ast chat` 切 `conductor.chatTurn`（默认 ceo、`--agent <id>`）、`ChatSession.activeAgent`/`agentSessions` 持久化与 `--resume` 恢复、`delegation.started/finished` 渲染与 Governor 未通过标记、Ctrl-C 取消/落盘/shutdown、resume 失败人话 + 编号 + `/new`、CLI 侧 `--mock` 会话驱动（不再依赖 MockExecutor 的 chat 路径）；测试见 `packages/cli/tests/{chat-ceo-cli,chat-turn-events,app-chat-turn}.*` | M0/并行 |
| **M2** ✅ | 已完成：`/agent`（id/序号、manifest 索引、CEO 固定第一）、`/ceo`、`/ask`（单次不切换）、`/team`（读 chatTurn 结果 delegations/children）、交接注入（`agentSeen` 进度 + 可选 `chatTurn.handover`，原样不截断）、提示符 `<id> ›`、Tab 补全接入 manifest；`--agent <id>` 已在 M1c 完成。AC14–AC16 已覆盖：`packages/cli/tests/m2-agent-switch.test.tsx`、`tests/chat-agent-commands.test.ts`、`tests/chat/m2-handover.test.ts` | M1 |
| **M3** ✅ | 已完成：`ast run` 改为一次性 CEO `chatTurn` 会话（临时 dsh-home 用后清理）；路由评测改为 CEO 委派决策评测；删除 `routeTask`/`routePreview`/`confidenceThreshold`/`synthesis.ts` 等旧导出；canary 与 `docs/architecture.md` 已同步 | M1 |
| **specialist preset** ✅ | 92 个 specialist 生成 `ast-<id>` 叶子 preset（共 106 个）；不进入 `manifest.roles` / roster。`delegation-policy`、`plugin.mjs` 角色解析/prompt、`guard.mjs` 已知角色与 skill 集合均接受 specialist；manager 的 `tool-subagent` 自动列出并允许直属 specialist，coordinator 仍只到 roster，specialist 自身不可委派。测试见 `tests/presets.test.ts`、`tests/team-cognition.test.ts`、`tests/integration/subagent.test.ts`、`tests/integration/hooks.test.ts` | M1 |
| 仍待定 | `--kit` 在 `ast run` 中暂未透传到 chatTurn；specialist skill 白名单为空、persona 仅 manifest 字段 | — |
| **M4** ✅ | 前端：Static、输入框、Markdown、命令补齐、吉祥物；AC17–AC19 已实现并测试；委派聚合行已接入 `delegation.started/finished`；`/cost` 因上游无 usage 记账返回未实现 | 可以和 M0 并行 |

### M1c 收口说明（2026-12-24）

- CLI 接线：`ast chat` 默认 `activeAgent = manifest.hierarchy.coordinator`（ceo），支持 `--agent <id>`；每轮 `chatTurn` 透传 `agentSessions`，`finally` 统一回写 `ChatSession.agentSessions`；`/new` 分配新 chatId/新 dshHome/空 mapping，`/resume` 沿用原 chatId 与 mapping；resume 失败保留 mapping 并展示人话 + 编号 + `/new`。
- 会话与目录：`ChatSession.activeAgent`、`agentSessions` 为可选字段（旧会话缺失时按 ceo / `{}` 开始）；持久 dshHome 由 SessionPool 落在 `<effective workspace>/.ast/dsh-home/<chat-id>/`。
- 事件与取消：`chat.turn.started` 仅驱动状态；`delegation.started/finished` 折叠为一行（`CEO → CTO、CFO` → `✓ 完成` / `✗ 未通过复核` / 失败或取消）；Ctrl-C 调用 `handle.cancel('用户 Ctrl-C')`、等待事件与落盘后 `await conductor.shutdown()`。
- 测试：`packages/cli/tests/chat-ceo-cli.test.ts`、`chat-turn-events.test.ts`、`app-chat-turn.test.tsx` 覆盖新会话、`--resume`、`/new`、delegation 渲染、resume 失败与 Ctrl-C；`--mock` 使用 `packages/cli/src/commands/chat-mock.ts` 的脚本化 sessionFactory，不访问网络或 dsh。
- 仍待做（M1c 当时视角；M2 已在下一节完成）：
  - M2：`/agent`、`/ceo`、`/ask`、`/team` 明细、交接注入、提示符角色切换（AC14–AC16）。
  - M3：`ast run` 迁移为 CEO 一次性会话，清理路由层。
  - specialist preset 待定（§8.6；当前 `[可调用]` 只覆盖 `allowedAgentPresets`）。
  - 本次未做 live dsh 冒烟（只做离线 mock/测试）；真实 dsh 的 `session/resume` + DelegateServer 联调仍待 live 环境确认。

### M2 完成说明（2026-12-24）

- **角色索引与命令**：`packages/cli/src/commands/agent-index.ts` 从 manifest 生成索引（coordinator 固定第 1，其余按 `manifest.roles` 顺序，显示序号/id/name/focus 并标出当前角色）。`/agent` 显示索引；`/agent <id|序号>` 与 `/ceo` 切换并持久化 `activeAgent`，非法输入报错并附索引且不改变 `activeAgent`；`/ask <id|序号> <消息>` 返回单次 `start-turn` effect，不改 `activeAgent`；`/team` 改为读取 `ChatRunRecord.delegations/children`（来自 chatTurn 结果），不再读取旧 `routing/tasks`。
- **交接注入**：`packages/cli/src/sessions/handover.ts` 计算目标角色尚未看过的可见对话（用户消息 + 各角色最终回答，原样、不截断），以 `ChatSession.agentSeen` 记录每个角色已看到的条目进度；`chatTurn` 新增可选 `handover` 入参，由 conductor 拼到本轮 prompt 前置，未传时行为与 M1 完全兼容。同角色继续对话不重复注入；切回 CEO 会补上 CTO 侧发生的轮次。
- **前端与持久化**：输入提示符显示 `<id> ›`；Tab 补全命令含 `/agent`、`/ceo`、`/ask`，角色 id 来自 manifest 索引；`ChatSession` 持久化 `activeAgent`、`agentSeen`、消息 `agent`、run 的 `agent/children/delegations`，`--resume` 恢复 `activeAgent` 与进度（旧会话的已存在 dsh 会话角色回填为已读完）。
- **测试与缺口**：`pnpm typecheck` 通过；`pnpm vitest run` 55 files / 572 tests 全绿。仍待做：M3 `ast run` 迁移与路由清理、specialist preset 待定（§8.6）、真实 dsh 环境的 M2 live 冒烟。

## 8. 风险与待验证

1. **M0 的 ③ 或 ④ 不通过**：MCP 不能只挂给 CEO，或超时无法拉长到分钟级。备选方案按顺序是：
   - 改用 stdio 形式的 MCP（`ast delegate-bridge` 子命令，通过 unix socket 回连 conductor）；
   - 由 dsh Host 插件注册自定义工具（未验证）。
   
   都不行时，回到这份 spec 重新选型，**不能退回方案 A**。
2. **简单问题的延迟**：CEO 直接回答也要走一次 agent 回合。M0 需要测出常驻会话下首字出现的时间。
3. **工具结果体积**：子 run 的完整输出会进入 CEO 上下文，由 dsh compact 和工具结果裁剪器处理。M0 观察一次多角色委派后 CEO 上下文的增长。
4. **团队段的 token 成本**：估计每个会话的系统提示增加几千 token，放在 stable 段可以命中缓存。太重时先砍 C 段（只保留专家数量），A 段不砍。
5. **进程数量**：最多同时存在 1 个 CEO 进程，加上活跃的角色进程（受 `recommended_max_threads` 约束），空闲的角色进程按 TTL 回收。
6. **M0 遗留的 M1 设计点**（详见 ADR 0003「未决问题」）：
   - 进程拓扑：每个 `(chat, role)` 一个 dsh 进程（新建会话只能使用进程 default preset，resume 才会恢复日志记录 preset）；
   - MCP 行：在 CEO preset 里放 `dsh-mcp-client` 子行，动态 URL 用 launch patch 重述完整 CEO preset 或 `!!js` 环境变量（需在 M1a 选一种并写 ADR）；
   - **specialist preset（已定，2026-12-24）**：92 个 specialist 各生成 `ast-<id>` 叶子 preset（共 106 个），保持 `manifest.roles` / roster 只含 14 个 canonical 角色；运行层的委派策略、角色解析、prompt 与守卫都接受 specialist，manager 可真正用 dsh `subagent` 调用直属专家。仍保留的限制：specialist 的 skill 白名单为空（skill 调用按 `AST_SKILL_NOT_ALLOWED` 拒绝），persona 仅由 manifest 字段生成，不含 AGI 源文件全文。
