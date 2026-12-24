# ADR-0002: OpenAI-compatible relay access for the conductor router

- Status: Accepted（真实中转冒烟部分待批准，见「未决问题」）
- Date: 2026-12-23
- Scope: T0.2 OpenAI 兼容中转 spike
- Related: SPEC §0-4（模型接入）、§2（Tech Stack）、§3（进程与协议模型）；PLAN §3

## Context

AST Conductor 的 Router 需要通过一个 OpenAI 兼容中转完成路由分类（输出可校验的路由 JSON）；后续每个角色经 dsh 执行时，也通过 `dsh-llm-pi-ai` 的自定义 OpenAI 兼容 provider 走同一个中转与同一份配置。

待验证的未知项：

1. `baseURL` 的写法：中转给出的地址可能已带 `/v1`，也可能只是 API root；尾部斜杠是否存在。
2. 鉴权方式与密钥管理：应当只从环境变量/credential seam 读取，不落配置、日志、仓库。
3. 非流式与 SSE 流式响应格式、以及 `response_format`（`json_object` / `json_schema`）的实际形状。
4. 中转的错误形态（400 / 429 / 5xx）与重试策略。
5. 结构化输出是否稳定；不支持 JSON Schema 时的降级方案。
6. 给 `dsh-llm-pi-ai` 生成自定义 provider 配置的字段。

本 spike 交付零依赖探针 `spikes/relay-probe.mjs`：默认模式在本地 `127.0.0.1` 启动 mock OpenAI 兼容服务器验证上述协议；`--live` 仅检查环境变量是否存在并脱敏输出。**本任务不发起任何真实/付费 API 请求**（真实冒烟需用户批准模型名与成本上限，见末节）。

## Decision

### 1. 探针验证结果（mock，2026-12-23）

命令：`node runtime/ast-conductor/spikes/relay-probe.mjs`

结果：**18/18 PASS**（本地 mock，无外部网络请求）。

覆盖项：

- 配置约定：`baseURL` 去尾斜杠；已带 `/v1` 时只生成 `{base}/chat/completions`；未带 `/v1` 时生成 `{base}/v1/chat/completions` → `{base}/chat/completions` 两级候选；完整 `/chat/completions` 作为 `baseURL` 报错拒绝。
- 密钥：`apiKey` 仅按环境变量名 `apiKeyEnv` 读取；打印与客户端序列化只含 `present (redacted)`，不含密钥值。
- 非流式：`POST {base}/v1/chat/completions`，`Authorization: Bearer <env>`，请求体含 `model` / `messages`，响应 `chat.completion` envelope 与 `choices[0].message.content`。
- 已带 `/v1` 的 base 直连，不产生 `/v1/v1`。
- 未带 `/v1` 且 `/v1/chat/completions` 为普通 404 时回退到 `{base}/chat/completions`（候选切换不计入重试）。
- SSE：`data:` 行、跨 chunk 拼接、注释行（`: keep-alive`）、多 delta、`finish_reason`、`usage` 块、`data: [DONE]`。
- `response_format` 请求形状：
  - `json_object`: `{ "type": "json_object" }`
  - `json_schema`: `{ "type": "json_schema", "json_schema": { "name": "...", "strict": true, "schema": {...} } }`
- 严格校验器：拒绝额外字段、缺失必填、类型错误、数值越界、非法枚举。
- 降级链：`json_schema` 被 400 拒绝 → 自动降级 `json_object` 成功；文本 JSON 兜底（剥离代码围栏 + 严格解析 + schema 校验）；非法输出带反馈重试一次后得到合法 JSON。
- 错误形态与重试：400（`invalid_request_error`，含 `param`/`code`，不重试）；429（`rate_limit_error` + `Retry-After`，重试至成功）；500（`server_error`，重试一次）；503 持续失败用尽重试后返回结构化错误；进程内超时（`AST_TIMEOUT`）与外部 `AbortSignal`（`AST_ABORTED`，不重试）均生效。
- `--live` 检查函数仅输出脱敏存在性与 URL 形状布尔量，不含 URL / key 值。

### 2. Conductor Router 客户端接口约定

配置文件建议置于 `~/.ast/config.json` 或项目 `.ast/config.json` 的 `models` 段（密钥永不入配置）：

```json
{
  "models": {
    "baseURL": "https://<relay-host>/<api-root>",
    "apiKeyEnv": "RELAYROUTER_API_KEY",
    "defaultModel": "<routing-model-id>",
    "roleModels": {
      "ast-ceo": "<model-id>",
      "ast-cto": "<model-id>",
      "ast-governor": "<model-id>"
    },
    "timeoutMs": 60000,
    "streamIdleTimeoutMs": 120000,
    "retry": {
      "maxRetries": 2,
      "baseDelayMs": 250,
      "maxDelayMs": 4000
    }
  }
}
```

客户端接口（探针中 `createRelayClient` 已实现同等语义，可迁移至 TS 包）：

| 字段 / 能力 | 约定 |
|---|---|
| `baseURL` | 必须是 API root；读取时 `trim` 并去掉所有尾部 `/`。禁止直接传完整 `/chat/completions`。 |
| 路径探测 | 已以 `/v1` 结尾 → 只用 `{base}/v1/chat/completions`；否则候选顺序为 `{base}/v1/chat/completions`、`{base}/chat/completions`。仅当 404 且响应体**不是** OpenAI 错误对象（如 plain `Not Found`）时才切换候选；404 带 `error`（例如 `model_not_found`）是真实 API 错误，不切换。解析成功的 endpoint 在客户端实例内缓存。 |
| `apiKeyEnv` | 只保存环境变量名；每次调用从 env / credential seam 读取。缺失时返回 `AST_MISSING_CREDENTIAL`，不发请求。请求头 `Authorization: Bearer <value>`。任何日志/错误/序列化不得含密钥值；只打印 `present (redacted)` / `absent`。 |
| `defaultModel` / `roleModels` | 请求显式 `model` 优先；否则 `roleModels[role]`；再否则 `defaultModel`。指定模型不存在时直接报错，不静默切换模型（避免成本与路由语义漂移）。 |
| 超时 | `timeoutMs` 为单次请求（含流式读取）总时限，超时中止并标记 `AST_TIMEOUT`（可重试）；流式另设 `streamIdleTimeoutMs` 对应 dsh 的空闲读超时字段，防长推理误杀。 |
| 重试 | 仅对 `429` 与 `5xx`（及网络错误、超时）重试，指数退避 `min(baseDelayMs * 2^(n-1), maxDelayMs)`；若响应带 `Retry-After`（秒）则优先使用并设上限。`400/401/403/404(带错误体)/422` 不重试。`429/5xx` 重试耗尽后返回结构化错误，不自动降级输出模式。 |
| 取消 | 接受外部 `AbortSignal`；中止后在途 `fetch`/流读取立即结束，返回 `AST_ABORTED` 且不再重试。CLI 退出、用户 Ctrl-C、任务取消都通过同一 signal 传播。 |
| 错误对象 | `{ type, code, message, param, httpStatus, retryable }`；保留上游 `error.type/code/param`，并附 conductor 稳定错误码（`AST_TIMEOUT`、`AST_ABORTED`、`AST_NETWORK`、`AST_INVALID_RESPONSE`、`AST_MISSING_CREDENTIAL`、`AST_INVALID_CONFIG`、`AST_STRUCTURED_PARSE_FAILED`、`AST_STRUCTURED_INVALID`、`AST_STRUCTURED_FAILED`）。 |
| 流式 | `stream: true` 时解析 SSE，汇总 `text`、`finishReason`、`usage`、`done`、`chunks`。流中途失败不自动重试（避免重复计费/重复内容）；由上层决定是否重开。 |

### 3. 结构化输出：优先级与严格解析/降级

路由输出优先走 `response_format`（顺序固定、显式记录降级）：

1. **`json_schema`**（首选）：发送 `{ type: "json_schema", json_schema: { name, strict: true, schema } }`。契约由 contracts 包的 JSON Schema 作为单一事实源。
2. **`json_object`**：当 `json_schema` 被中转以 400/422 拒绝（如 `unsupported_response_format`）时降级。提示词中必须显式要求输出 JSON（OpenAI 兼容端对 `json_object` 常要求提示含 JSON 指示；同时可降低空内容概率）。
3. **`text_json`**：当 `json_object` 也被 400/422 拒绝时，不发送 `response_format`，追加系统/用户指令要求「只输出一个符合给定 JSON Schema 的对象，无 markdown、无解释」，然后严格解析。

**严格解析**（不信任模型输出）：

- `content` 必须整体是单个 JSON object/array；允许剥离**完整包裹**的 ` ```json ... ``` ` 围栏；拒绝前后夹带散文、多对象拼接。
- `JSON.parse` 后进行 schema 严格校验（`required`、`additionalProperties: false`、`type`、`items`、`minimum/maximum`、`enum`）。
- 解析或校验失败：把「上一次输出 + 具体错误原因」追加回消息，要求只返回修正后的 JSON，重试 `maxParseRetries`（默认 1）。仅文本兜底模式做解析重试；`json_schema` 模式若输出仍不合规，同样可按重试策略修正或降级下一模式。
- 仅当错误是中转对输出格式的 400/422 拒绝时才降级下一模式；鉴权、配额/限流耗尽、超时、5xx 不降级，直接失败。
- 降级链全部失败返回 `AST_STRUCTURED_FAILED`（或最后一次具体解析/校验错误），由上级按「最保守单角色」策略处理并记录到审计事件，不猜测路由。

### 4. `dsh-llm-pi-ai` 自定义 OpenAI 兼容 provider 字段建议

依据本地安装的 `@deepseek-ai/dsh-llm-pi-ai` 类型与 README（观测版本 **0.2.1-rc.3**；项目锁定目标为 **`@deepseek-ai/dsh@0.3.0-rc.4`**，下表中标注「待验证」的项需在 T0.1/T1 集成时复核）：

| 字段 | 建议值 / 语义 | 状态 |
|---|---|---|
| `providers.<route>` | 路由名，建议 `ast-relay`（小写连字符；README 说明手写路由名需符合 `[a-z-]` 语法）。dict key 即 route。 | 已从类型/README 确认 |
| `apiKeyEnv` | `RELAYROUTER_API_KEY`；经 credential seam 按请求解析，缺失报 `MISSING_CREDENTIAL`；配置内不写密钥。 | 已确认（0.2.1-rc.3） |
| `api` | `openai-completions`（手写 route 必须声明协议）。 | 已确认（README 示例）；0.3.0-rc.4 枚举值待验证 |
| `baseURL` | 中转 API root。**pi-ai 将配置的 `baseURL` 原样用于模型请求**（不替用户补 `/v1`），而 discovery 用 `GET {baseURL}/models`；因此交给 dsh 的 baseURL 很可能需要带 `/v1`（与 conductor 客户端的候选探测不同：生成配置时应先探测并固化为确切值）。 | 部分确认；真实中转 URL 形态待验证 |
| `models` | 手写 route 必填且非空；`[{ id, name?, contextWindow?, maxTokens?, input? }]`。`id` 即请求模型名。 | 已确认（类型） |
| `models[].reasoningEfforts` | 可选；设 `false` 声明非推理模型；或 `{ "high": "high" }` 映射档位。 | 已确认（类型） |
| `compat` | 可选；常见需要：`supportsDeveloperRole: false`（保持 `system` 角色）、`supportsUsageInStreaming: true`、`supportsStore: false` 等。中转不识别时 pi-ai 默认按 OpenAI 本身处理，易与实际网关不符，必要时按冒烟结果设置。 | 字段已确认；取值待真实中转验证 |
| `timeoutMs` | HTTP/provider 超时，建议与 conductor `timeoutMs` 对齐（如 60000）。 | 已确认（类型） |
| `streamIdleTimeoutMs` | 流式读空闲超时，默认 300000；可按角色长任务配置。 | 已确认（类型） |
| `retryPolicy` | 省略为 normal + 5 次重试；建议 `{ mode: "normal", maxRetries: 3 }` 与 conductor 重试/成本上限一致（注意：router 与 dsh 两层都会重试，需避免叠加放大，建议 dsh 侧更少）。 | `mode`/`maxRetries` 见 README 示例；完整 `RetryPolicyConfig` 字段（退避/错误码分类）待验证 |
| `displayName` | `AST Relay`（界面标签）。 | 已确认 |

生成配置时的模型映射：`defaultModel` 作为未映射角色的模型；`roleModels[role]` 仅覆盖指定角色。`models` 列表应至少包含所有被 `defaultModel`/`roleModels` 引用的模型 id，避免 dsh 侧 `UNKNOWN_MODEL`。路由模型（router）与角色执行模型可同 route、不同 id；不因角色映射自动放宽 provider 权限。

建议生成的片段（占位符由真实冒烟结果填入）：

```yaml
- name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      ast-relay:
        displayName: AST Relay
        apiKeyEnv: RELAYROUTER_API_KEY
        api: openai-completions
        baseURL: https://<relay-host>/v1   # 探测后固化为确切值；待验证
        timeoutMs: 60000
        streamIdleTimeoutMs: 120000
        compat:
          supportsDeveloperRole: false
        models:
          - id: <routing-model-id>         # 待用户提供可用模型清单
            name: AST Router Model
            contextWindow: <int>           # 待验证
            maxTokens: <int>               # 待验证
          - id: <role-model-id>
            name: AST Role Model
            contextWindow: <int>
            maxTokens: <int>
        retryPolicy:
          mode: normal
          maxRetries: 3
```

## Consequences

- 正向：baseURL 两种写法与探测顺序、密钥读取方式、SSE 与错误/重试行为均有可重复运行的探针证据；路由结构化输出具备明确的「json_schema → json_object → 文本 JSON」降级链与严格校验。
- 成本/安全：密钥仅存环境变量名，日志只输出脱敏存在性；真实冒烟保持关闭，避免未经批准的真实调用与费用。
- 风险：mock 证明了协议实现，不证明某一家中转的实际兼容性（字段支持、限流窗口、SSE 细节、模型清单均可能不同）；`dsh-llm-pi-ai` 字段基于 0.2.1-rc.3 观测，0.3.0-rc.4 需在 T0.1/T1 复核。
- 重试叠加：conductor router 与 dsh provider 各自重试，若都按默认 5 次会放大限流与费用；要求两层配置显式统一上限（建议 dsh 侧 ≤3，router 侧 ≤2）。

## 未决问题（需用户或后续任务解决）

1. **真实中转 URL 形态**：需要用户提供实际 `RELAYROUTER_BASE_URL` 的路径形态（是否已带 `/v1`、是否带额外前缀、是否有 trailing slash）。`--live` 只报告脱敏存在性与候选数量，不记录值。
2. **可用模型清单**：默认模型与各角色模型 id、上下文窗口/最大输出、是否支持推理档位、是否支持 `response_format` 的 `json_schema` 与 `strict: true`，均需真实中转确认。
3. **真实冒烟待批准**：按约束本 spike 未发起任何真实/付费调用，因此 TASKS 中「真实请求返回可解析的路由 JSON」尚未取得真实证据。需用户明确批准：①模型名；②单次/总成本上限；③允许使用真实 key；④允许发起的最小请求集（建议：1 次非流式文本 + 1 次 `json_schema` + 1 次流式，失败时最多 1 次降级）。批准后可用同一探针扩展 `--live --model <name>` 执行并记录输出。
4. **dsh 0.3.0-rc.4 字段漂移**：`api` 取值、`retryPolicy` 完整结构、`baseURL` 是否需要 `/v1` 由 T0.1/T1 集成实测确认。
5. **中转限流/错误约定**：429 的 `Retry-After` 是否返回秒数、5xx 分类、`error` 对象是否总是 OpenAI 形状（含 `param`/`code`），需真实冒烟确认；若返回非标准形状，客户端将回退为 `http_error` 类型并按状态码重试。
