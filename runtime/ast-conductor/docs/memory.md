# 记忆系统

AST Conductor 的记忆面分为四层：运行时不修改 AGI canonical `MEMORY.md` 或 vault 文件；所有自动晋升都停留在项目本地 L3，canonical/vault 只生成待审 diff。

实现位置：

- 接口与纯逻辑：`packages/memory/src/{store,migrations,sqlite,extract,redact,risk,promotion,diff,errors}.ts`
- 控制面接线：`packages/conductor/src/api/{memory,memory-sqlite}.ts`
- CLI：`packages/cli/src/commands/memory.ts`

## 1. 四层模型

| 层 | 内容 | 存储 / 访问 | 运行时行为 |
|---|---|---|---|
| **L1 canonical** | AGI `agents/<role>/MEMORY.md` 等规范记忆 | AGI 仓库，只读 | `SqliteMemoryStore.put()` 直接拒绝 L1（`AST_MEMORY_LAYER_READONLY`）；`validateMemoryEntry` 要求 L1 必须 `status=verified`。运行时永不写入；仅作为 diff 目标生成待审补丁。 |
| **L2 事件 / 审计** | run 事件、回执、会话、记忆审计 | RunStore：`<runsDir>/<runId>/events.jsonl` + `receipt.json`；chat sessions：`<workspace>/.ast/chat-sessions/`；SQLite `memory_audit` 表 | 追加式记录，作为 `source_event_ids` 的可追溯依据。RunStore 状态机为 `created → routed → planned → running → review → done | failed`。 |
| **L3 SQLite** | 候选与已验证记忆 | `<workspace>/.ast/memory/ast.sqlite`（或 `.ast/config.json` 的 `memory.l3Path` / `--db`） | 默认自动晋升层。`candidate → verified`（仅 L3）。`extractMemoryCandidates` 默认生成 `layer='L3', status='candidate'`。 |
| **L4 vault / docs** | 外部知识库与项目笔记 | 只读定位（diff 中 `target_kind='vault'` 的相对 `.md` 路径；`memory.knowledgeRoots` 目前仅为声明） | 当前仅支持读取目标文件内容生成 unified diff；**不自动写入**，也尚未实现 RAG 检索器。 |

`memory_entries.layer` 的 schema 枚举为 `L1/L2/L3/L4`，但 store 拒绝 L1 写入；记忆复核服务固定查询 `layer='L3'`。L2 事件/回执不存入 `memory_entries`。

## 2. SQLite 存储

### 2.1 驱动与连接

- 使用 Node 26 内置 `node:sqlite`（`DatabaseSync`），无需外部原生依赖。
- 文件型数据库启用 `PRAGMA journal_mode = WAL`（支持并发读）；每次连接启用 `PRAGMA foreign_keys = ON`。
- 连接超时默认 `5000ms`（`SqliteMemoryStoreOptions.busyTimeoutMs` 可配）。
- 所有写操作在事务中完成（嵌套时使用 savepoint）；条目写入与 FTS 同步在同一事务内。
- `:memory:` 也支持（测试使用）。

### 2.2 迁移

`MIGRATIONS` 定义版本化 DDL；每个 migration 在独立事务中执行一次，并在 `schema_migrations` 记账：

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
```

当前最新 `LATEST_SCHEMA_VERSION = 1`（`name = memory_entries_fts_audit`）。打开数据库时 `applyMigrations` 执行未应用迁移并设置 `PRAGMA user_version`；未达到最新版本则抛 `AST_MEMORY_INVALID_STATE`。（v1 的 `memory_audit` 已含 `diff_approved` / `diff_rejected`，因此 diff 决策无需额外迁移。）

### 2.3 表结构（migration v1）

```sql
CREATE TABLE memory_entries (
  memory_id TEXT PRIMARY KEY NOT NULL,
  layer TEXT NOT NULL CHECK (layer IN ('L1', 'L2', 'L3', 'L4')),
  status TEXT NOT NULL CHECK (status IN ('candidate', 'verified')),
  scope TEXT NOT NULL CHECK (scope IN ('role', 'project', 'global')),
  role TEXT,
  project TEXT,
  content TEXT NOT NULL,
  summary TEXT,
  source_event_ids TEXT NOT NULL,       -- JSON string[]
  tags TEXT,                            -- JSON string[] | NULL
  risk TEXT CHECK (risk IS NULL OR risk IN ('low', 'medium', 'high')),
  created_at TEXT NOT NULL,
  promoted_by TEXT,
  promoted_at TEXT,
  expires_at TEXT,
  revoked_at TEXT,
  revoked_by TEXT,
  revoke_reason TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_memory_entries_scope_role ON memory_entries (scope, role);
CREATE INDEX idx_memory_entries_scope_project ON memory_entries (scope, project);
CREATE INDEX idx_memory_entries_status ON memory_entries (status);
CREATE INDEX idx_memory_entries_created_at ON memory_entries (created_at DESC);

CREATE VIRTUAL TABLE memory_entries_fts USING fts5 (
  memory_id UNINDEXED,
  summary,
  content,
  tags,
  tokenize = 'unicode61'
);

CREATE TABLE memory_audit (
  audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (
    action IN ('promoted', 'revoked', 'promotion_held', 'diff_approved', 'diff_rejected')
  ),
  actor TEXT NOT NULL,
  reason TEXT,
  at TEXT NOT NULL,
  details TEXT                         -- JSON object | NULL
);

CREATE INDEX idx_memory_audit_memory_id ON memory_audit (memory_id, audit_id);
```

说明：

- `project` 列独立于严格的 `MemoryEntry` 契约对象；`MemoryCandidate = MemoryEntry & { project?: string }`，按 `options.project` 写入。
- `source_event_ids`、`tags` 以 JSON 文本存储；损坏行读取时抛 `AST_MEMORY_INVALID_STATE`。
- 契约校验（`validateMemoryEntry`）要求 `source_event_ids` 非空、`memory_id` 非空、ISO 时间；`promoted_at` 必须伴随 `promoted_by`。

### 2.4 FTS5 与检索

- `unicode61` tokenizer 不能直接按整段中文匹配，因此写入与查询前对 CJK 字符做空格化预处理（每个 CJK 字符成为独立 token）；查询按字母数字/CJK 分词，CJK 连续段逐字引用匹配。
- 查询：

```sql
SELECT memory_entries.*
FROM memory_entries_fts
JOIN memory_entries ON memory_entries.memory_id = memory_entries_fts.memory_id
WHERE memory_entries_fts MATCH ? AND <filters...>
ORDER BY bm25(memory_entries_fts, 0.0, 3.0, 1.0, 2.0) ASC,
         memory_entries.created_at DESC,
         memory_entries.memory_id ASC
LIMIT ?
```

`bm25` 列权重：`memory_id=0`、`summary=3`、`content=1`、`tags=2`。

- `get(memoryId, {includeExpired?, includeRevoked?})`：默认隐藏已过期（`expires_at <= now`）与已撤销（`revoked_at IS NOT NULL`）。
- `search(query)`：要求非空 `text`（否则 `AST_MEMORY_QUERY_INVALID`）；支持 scope/role/project/status/layer/risk/tags/limit/includeExpired/includeRevoked 过滤。
- `list(query)`：默认 limit 1000；同样支持过滤与隐藏规则。
- `revoke()`：软撤销，写入 `revoked_at/revoked_by/revoke_reason` 并保留 FTS 行（只有显式 `includeRevoked` 时可检索），同时追加 `revoked` 审计。
- `put()`：拒绝 L1；拒绝修改已撤销条目；禁止通过 `put` 直接改变 `status`（`candidate ↔ verified` 必须走 `promote()`/`revoke()`）；`promote()` 要求当前为 `candidate`、未撤销、未过期。
- `recordAudit` / `listAudit(memoryId?)`：审计事件包含 `audit_id, memory_id, action, actor, reason?, at, details?`。

## 3. 生命周期状态机

```text
                 put(candidate)                   promote(promoted_by, reason)
  (none) ───────────────────────────► candidate ───────────────────────────► verified
                                           │                                     │
                                           │ revoke(revoked_by, reason)          │ revoke(...)
                                           ▼                                     ▼
                                       (revoked_at set, hidden by default; status unchanged)
```

- 允许写入的 L3 状态只有 `candidate` 与 `verified`；直接 `put` 不能做状态迁移。
- `promote` 失败条件：条目不存在（`AST_MEMORY_NOT_FOUND`）、已撤销/非 candidate（`AST_MEMORY_INVALID_STATE`）、已过期（`AST_MEMORY_EXPIRED`）、`promoted_by`/`reason` 为空（`AST_MEMORY_INVALID_INPUT`）。
- `revoke` 可撤销 candidate 或 verified；重复撤销报 `AST_MEMORY_INVALID_STATE`。
- 晋升写入 `promoted_by`、`promoted_at` 与 `promoted` 审计；撤销保留原始 `status` 但隐藏。
- 所有状态转换可追溯 `source_event_ids` 与 `memory_audit`；过期条目可被 `expires_at` 自动隐藏（`MemoryPutOptions.expires_at`）。

## 4. 候选抽取、脱敏与风险

### 4.1 抽取（`extract.ts`）

`extractMemoryCandidates({ events?, artifacts?, text?, role?, project?, scope?, tags?, run_id?, source_event_id?, now?, maxCandidates? })` → `MemoryCandidate[]`：

- 仅接受含教训线索的内容（lesson/takeaway/rule/always/never/prefer/must/should/remember/principle/guideline，或中文 教训/经验/记住/下次/以后/必须/不要/禁止/优先/规则/原则/结论）。
- 事件类型：
  - 读取 `lesson` / `memory.candidate` / `observation` / `artifact` / `delegation` / `text`；
  - `receipt`：抽取 Governor `rationale` 与 verification checks 的 detail；
  - 明确忽略 `routing` / `plan` / `task.status` / `tool` / `error`，避免原始 prompt/tool payload 入库。
- 文本行过滤：长度 3–500 字符；跳过标题、代码围栏与 prompt-like 指令（`system:`、`you are an AI`、`ignore previous instructions` 等）。
- 敏感探测：content/summary/tags/source_event_id/role/project 任一命中敏感规则 → **直接丢弃**（不脱敏后入库）。
- 去重键：`scope + role + project + 规范化 content`；重复内容合并 `source_event_ids`，保留可追溯性。
- 默认 scope：显式 `scope` 优先；有 `project` 且无 `role` 时为 `project`，否则 `role`。
- 输出 `layer='L3'`, `status='candidate'`, `memory_id='mem-<sha256(scope,role,project,content)>前20位'`，并带 `risk` 与 `source_event_ids`。

> `ast chat`（live）会在每轮成功后自动把本轮用户消息与助手输出交给 `extractMemoryCandidates` + `promoteLowRisk`（scope=project，project 为 workspace 目录名）；`ast run` / `conductor.run()` 仍不会自动调用抽取，候选写入由调用方显式使用 `extractMemoryCandidates` + `promoteLowRisk` / `ConductorMemoryAdapter` 完成。

### 4.2 脱敏（`redact.ts`）

`REDACTION_RULES` 覆盖并只返回计数/占位符（不回传原始值）：

| kind | 占位符 | 示例 |
|---|---|---|
| `private_key` | `[REDACTED:PRIVATE_KEY]` | PEM 私钥块 |
| `authorization` | `[REDACTED:AUTHORIZATION]` | `Authorization: Bearer ...` |
| `secret` | `[REDACTED:SECRET]` | `sk-*`、`AKIA*`、`ghp_*`、GitHub PAT、Slack token、JWT、`api_key=`、中英文密钥/密码/令牌赋值 |
| `personal_path` | `[REDACTED:PERSONAL_PATH]` | `/Users/...`、`/home/...`、`/root/...`、`C:\Users\...`、`~/...` |
| `email` | `[REDACTED:EMAIL]` | 邮箱 |
| `account` | `[REDACTED:ACCOUNT]` | 账号/用户名/微信/QQ/user_id |
| `government_id` | `[REDACTED:GOVERNMENT_ID]` | 中国身份证、美国 SSN |
| `bank_card` | `[REDACTED:BANK_CARD]` | 15–19 位卡号 |
| `phone` | `[REDACTED:PHONE]` | 中国大陆手机号、北美号码、国际号码 |

`detectSensitive` / `containsSensitive` 只做判定；`redactSensitive` 返回脱敏文本与 findings。规则按从具体到宽泛排序，避免后续宽规则二次命中已替换占位符。

### 4.3 风险分类（`risk.ts`）

`classifyRisk({content, summary?, tags?, scope?, source_event_ids?, declaredRisk?})`：

- 敏感命中 → `high`（`sensitive`）。
- 黑名单规则命中 → `high`：
  - **financial**：budget/financial/invest/payment/invoice/pricing/revenue/profit/salary/expense/funding/valuation/roi 及中文 财务/预算/投资/付款/支付/采购/报销/收入/利润/定价/成本/薪资/融资/估值 等；
  - **legal**：legal/lawsuit/litigation/compliance/liability/regulation/attorney/court/settlement/ndа 及中文 法律/合同/合规/诉讼/条款/责任/律师/监管/仲裁/知识产权；
  - **business_decision**：business/strategic decision、go-live、partnership、acquisition、layoff、approve/decide/sign + 对象，或中文 业务决策/战略决策/决定批准/批准预算/否决/裁员/并购/签署合同 等。
- `scope='global'` → 至少 `medium`（`scope_global`）。
- `source_event_ids` 为空或含空白 → 至少 `medium`（`missing_evidence`）。
- `declaredRisk` 只会抬高等级，不会降低。
- 返回 `{risk, reasons, categories}`。

## 5. 低风险自动晋升

`promoteLowRisk(store, candidates, context)`（`promotion.ts`；`context`：`currentRole?`、`currentProject?`、`actor?` 默认 `governor:auto`、`now?`）流程：

1. 校验每个候选为合法 `MemoryEntry` 且 `status='candidate'`；否则 `AST_MEMORY_INVALID_INPUT`。
2. **敏感候选**：content/summary/tags/role/project 命中敏感规则 → **不入库**，写入 `promotion_held` 审计（`details.stored=false, risk='high', categories=['sensitive']`），结果 `stored=false, entry=null`。
3. 通过初筛的候选先 `store.put()`（记录风险），再做 `evaluateLowRiskPromotion`。
4. 满足全部条件才自动 `store.promote(..., promoted_by=actor)`，审计 reason 记录 `scope` 与 `evidence`，结果 `decision='promoted'`。
5. 否则保持 `candidate`，写 `promotion_held` 审计（记录 `risk`, `reasons`, `categories`, `stored=true`），结果 `decision='held'`。

`evaluateLowRiskPromotion` 的**全部条件**（缺一不可）：

- `layer === 'L3'`；
- `status === 'candidate'`；
- `source_event_ids` 非空且每个 id 非空可定位；
- 不含敏感内容（`containsSensitive` 为 false）；
- `risk === 'low'`：不命中 financial / legal / business_decision 黑名单，`scope !== 'global'`，declared risk 不高于 low；分类结果无 `sensitive` / `scope_global` / `missing_evidence`；
- `scope` 为 `role` 或 `project`（**global 永不自动晋升**）：
  - `role`：必须提供 `currentRole`，候选 `role` 必须存在且等于 `currentRole`；
  - `project`：必须提供 `currentProject`，候选须带 `project`，且两者相等（禁止跨项目）；
- 命中任一条件失败 → `eligible=false`，`held`。

**永不自动写**：`promoteLowRisk` 只操作 L3 SQLite（`candidate → verified`），不会创建/修改 AGI canonical `MEMORY.md` 或任何 vault 文件；所有自动晋升都可通过 `revoke()` 撤销并保留审计。

## 6. canonical / vault 待审 diff

`diff.ts` + `conductor/api/memory.ts`：

- `proposeCanonicalDiff({targetPath, existingContent, memory, now?})` 是纯文本函数（不读盘、不写盘）：
  - `targetPath` 必须为安全相对 Markdown 路径（以 `.md` 结尾；无绝对路径/`~`/盘符/反斜杠/`.`/`..`）；
  - `agents/<role>/MEMORY.md` → `target_kind='canonical'`；其他相对 `.md` → `target_kind='vault'`；`agents/` 下非 `MEMORY.md` 拒绝；
  - 将候选记忆格式化为 canonical 列表项或 vault 笔记块（记忆内容与 `source_event_ids` 先经 `redactSensitive` 脱敏），追加到现有内容末尾，生成 unified diff（3 行上下文）；
  - 返回 `proposal_id`、`unified_diff`、`proposed_content`、`base_sha256`、`proposed_sha256`、`requires_human_approval: true`、`applied: false`、`redacted`、`redactions`、`created_at`。
- `approveCanonicalDiff` / `rejectCanonicalDiff`（经 `recordDiffDecision`）：
  - 必填 `reviewer` 与 `reason`（否则 `AST_MEMORY_DECISION_INVALID`）；
  - 校验 proposal 的 `target_kind` 与 `target_path` 匹配；
  - 只在提供 `store` 时写入 `diff_approved` / `diff_rejected` 审计（含 `proposal_id/target_path/target_kind/decision/applied:false/written:false`）；
  - 返回 `DiffDecisionRecord` 固定 `applied: false, written: false`。

`createMemoryReviewService({store, targetRoot?, clock?, readExisting?})` 把这些能力接到 Conductor API；`createSqliteMemoryReviewService({dbPath, targetRoot?, ...})` 是 `@ast/conductor/memory-sqlite` 的 SQLite 组合入口。读取现有 canonical/vault 目标时只读，路径越界返回空内容。

## 7. `ast memory review` 用法

```bash
# 默认库：<effective workspace>/.ast/memory/ast.sqlite（或 config memory.l3Path / --db）
pnpm ast memory review [--workspace <dir>] [--manifest <path>] [--db <path>] [--status candidate|verified|all] [--json]

# 1) 列表（默认只列 L3 candidate；不创建的库会提示 0 条）
pnpm ast memory review --workspace <project>
pnpm ast memory review --workspace <project> --status all --json

# 2) 打印待审 unified diff（纯文本；不写任何文件）
pnpm ast memory review --workspace <project> --diff <memory-id>
pnpm ast memory review --workspace <project> --diff <memory-id> --target agents/ceo/MEMORY.md --json

# 3) 批准 / 拒绝（必须带 --reason；仅记录审计，applied=false, written=false）
pnpm ast memory review --workspace <project> --approve <memory-id> --reason "复核通过，证据充分"
pnpm ast memory review --workspace <project> --reject <memory-id> --reason "缺少可复核证据" --reviewer human:alice

# 4) 指定库路径或目标路径
pnpm ast memory review --workspace <project> --db .ast/memory/other.sqlite --status all
```

行为细节：

- `--diff` / `--approve` / `--reject` 互斥；`--approve`/`--reject` 缺 `--reason` → `AST_MEMORY_DECISION_INVALID`。
- 默认 reviewer 为 `human:cli`；`--reviewer` 不能为空。
- 默认 diff 目标：`memory.role` 存在时 `agents/<role>/MEMORY.md`；否则 `vault/notes/memory-review.md`；`--target` 可覆盖（仍受安全路径与后缀校验）。
- 列表默认过滤 `layer='L3'`；`--status candidate`（默认）/`verified`/`all`。
- 库不存在时：`list` 返回 `implemented:false, candidates:[]`（人读提示库尚未创建），不创建文件；`--diff`/`--approve`/`--reject` 报 `AST_MEMORY_NOT_FOUND`。
- 所有操作只读文件或追加 SQLite 审计；不会生成补丁文件、不会应用 diff、不会写 canonical `MEMORY.md` 或 vault。
- `--json` 输出无 ANSI；人读输出在 `--diff` 无变化时提示“无 diff 变化；未写入任何文件”。

## 8. Chat 运行时接线（跨会话记忆）

`ast chat` live 模式在启动时打开 `<effectiveWorkspace>/.ast/memory/ast.sqlite`（与 `ast memory review` 同一路径，见 `packages/cli/src/memory-store.ts`），并把 SQLite 记忆服务注入 conductor：

- **召回/注入**：每个新 chat 的某角色第一回合，在 prompt 最前面注入一个 `[长期记忆 …]` 块：`agents/<role>/MEMORY.md`（L1 只读，`canonicalMemoryRoot`）+ 该角色/该项目的 L3 `verified` 记忆（新→旧，最多 20 条，总预算 6000 字符）。同一 chat+role 在当前进程内不重复注入；`/new`、`/rewind` 或新进程会重新注入。没有记忆时 prompt 与原样逐字节一致。
- **捕获**：每轮成功后，从用户消息与助手最终输出中按 4.1 规则抽取候选（`source_event_ids = chat:<chatId>:run:<runId>:{user|assistant}`），经 `promoteLowRisk` 写入 L3：低风险自动 `verified`，其余保留 `candidate` 待 `/memory` 或 `ast memory review` 审核。相同 `memory_id` 重复抽取会被跳过（幂等，不报状态迁移错误）。
- **查看**：`/memory` 同时列出 `长期记忆`（verified）与 `待审候选记忆`（candidate），不计算 diff。
- **边界**：召回限当前 chat 的顶层角色；CEO 通过 `ast_delegate` 委派的子任务不单独注入记忆。`ast chat --mock` 不接记忆。`ast run` 未接线。

## 9. 错误码

| 错误码 | 场景 |
|---|---|
| `AST_MEMORY_INVALID_INPUT` | 参数/候选/审计输入非法，缺 store，`promoteLowRisk` 传非 candidate 等 |
| `AST_MEMORY_NOT_FOUND` | memory_id 或记忆库不存在 |
| `AST_MEMORY_INVALID_STATE` | 非法状态迁移、撤销后修改/晋升、重复撤销、损坏行 |
| `AST_MEMORY_EXPIRED` | 过期条目晋升 |
| `AST_MEMORY_LAYER_READONLY` | 尝试写 L1 canonical |
| `AST_MEMORY_QUERY_INVALID` | search text 为空 |
| `AST_MEMORY_TARGET_INVALID` | diff 目标路径非法/非 Markdown/canonical 路径形态不对 |
| `AST_MEMORY_DECISION_INVALID` | approve/reject 缺 reviewer/reason、proposal 字段不匹配、决策非法 |

契约/schema 校验错误仍使用 `@ast/contracts` 的 `AST_SCHEMA_INVALID` 等码；`MemoryReview` 的 `--diff/--approve` 相关 CLI 参数错误使用 `AST_SCHEMA_INVALID` 或上述记忆错误码。
