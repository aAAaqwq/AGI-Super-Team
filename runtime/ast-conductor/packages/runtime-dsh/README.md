# `@ast/runtime-dsh`

dsh 执行面载体（T3.1 + T3.2）：`ast-conductor` profile 模板、14 个 canonical 角色 + 92 个 specialist 叶子 agent preset 生成器、以及每个 preset 内的 role-scope 插件行。

- profile：`$DSH_HOME/profiles/ast-conductor`，bundles = `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-sdk-app` + `@deepseek-ai/dsh-sdk-preset` + `@ast/runtime-dsh`（对应 dsh `0.3.0-rc.4`，见 ADR 0001）。
- presets：`presets/ast-<id>.patch.yml`，从 `packages/contracts/generated/runtime-manifest.json` 生成，共 106 个：14 个 canonical 角色（`ast-cco` … `ast-governor`、`ast-pe`）各一个，另为 `manifest.specialists[*].specialists[]` 的 92 个 specialist 各生成一个叶子 preset（persona 来自 manifest 字段、skill 白名单为空、无 `tool-subagent`）。specialist 不进入 `manifest.roles` / `roster`。生成物首行带 `GENERATED — do not edit by hand`。
- 角色隔离：每个 preset 声明自己的 `persona`（身份/focus/trigger/outputs/boundary/do_not_use_when）和 `@ast/runtime-dsh/role-plugin` 插件行（config 带角色 id 与 manifest 技能白名单）；`skill-filesystem` 设 `includeDefaultRoots: false`，不扫描宿主默认技能根。provider/guard 实现留 T3.3/T3.4，当前 `src/role-plugin.mjs` 是无依赖占位。
- 不写 `SKILL.md`，不修改 AGI 源树，不触碰 `web` profile。

## 命令

在 `runtime/ast-conductor/` 下：

```bash
pnpm build:presets                 # 重新生成 packages/runtime-dsh/presets/ast-*.patch.yml
pnpm build:presets --check         # 校验生成物是否最新（缺失/过期 exit 1）
pnpm --filter @ast/runtime-dsh build:presets
pnpm exec tsx scripts/build-presets.ts
pnpm exec vitest run tests/integration/profile.test.ts tests/presets.test.ts
```

## Profile 初始化与诊断

`src/profile.ts` 导出：

- `initProfile({ dshHome, agiRef?, dshBin?, runtimePackageDir? })`：幂等。仅当 `$DSH_HOME/profiles/ast-conductor` 不存在或为空目录时写入模板（`package.json` / `cordis.patch.yml` / `cordis.yml` / `pnpm-workspace.yaml`）并在 profile 的 `node_modules/@ast/runtime-dsh` 建本地链接；已有非空 profile 时**不写任何文件**（`action: 'noop'`），交回 `checkProfile` 诊断。不使用会清空旧 profile 的 `dsh --from-default-profile`。
- `checkProfile({ dshHome, dshBin?, runtimePackageDir? })`：只读。检查 profile 文件、bundles 顺序、`cordis.patch.yml` 顶层数组、bundle 链接、`dsh.bundle.patch` 中声明的 preset 文件是否存在，以及 `dsh` 是否存在/版本是否为 `0.3.0-rc.4`。诊断码见 `PROFILE_DIAGNOSTIC_CODES`。
- `probeDsh({ dshBin?, env? })`：只读执行 `dsh --version`（`dshBin` → `DSH_BIN` → PATH 的 `dsh`）。不安装、不修改 dsh。

profile 模板在 `profiles/ast-conductor/`：`cordis.patch.yml` 顶层是 YAML 数组，默认 `agent-preset-registry.config.default = ast-ceo` 并关闭 `hmr`。

每角色进程用 launch patch 选自己的 preset（`--patch` 层优先级高于 profile 层）：

```ts
import { renderRoleDefaultPatch } from '@ast/runtime-dsh/presets'
writeFileSync('role.patch.yml', renderRoleDefaultPatch('cfo'))
// dsh --profile ast-conductor --patch role.patch.yml
```

## 生成物与 manifest 字段

- dsh 实际读取的 bundle manifest 在 `package.json` 的 `dsh.bundle.patch`（先 `./profiles/bundle.patch.yml`，再按顺序列出的 106 个 `./presets/ast-*.patch.yml`）。新增/删除角色或 specialist 时 `build:presets` 与 `tests/presets.test.ts` 会检查清单一致。
- `dsh-plugin.json` 是 AST 诊断/工具用的插件元数据，不替代 dsh 的 `dsh.bundle.patch` 字段。
- preset 生成格式沿用 ADR 0001 实测的 `@deepseek-ai/dsh-agent-preset` 声明（`- insert: - id: preset-ast-<role>; config: {id, name, description, order, plugins}`）。

## 验证

`tests/integration/profile.test.ts` 在临时 `DSH_HOME` 验证生成/幂等/不覆盖已有条目/不触碰 `web` profile/缺 dsh 或版本不符诊断；找到 `DSH_BIN` 或 `/tmp/dsh-spike/app/node_modules/.bin/dsh`（0.3.0-rc.4）时额外跑真实 `dsh --profile ast-conductor --dump-config`（含 `--patch` 切角色默认 preset），缺失时该组测试 skip 并说明。测试不会访问 `~/.dsh`，不做真实模型调用。
