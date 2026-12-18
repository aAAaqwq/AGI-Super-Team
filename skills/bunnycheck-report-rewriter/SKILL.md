---
name: bunnycheck-report-rewriter
description: 解析 BunnyCheck AIGC 检测报告（PDF 红/黑块、概率/字数标记），映射到软著说明书母稿章节段落，生成删除/改写优先级清单并校验改写后事实锚点；用于软件著作权说明书的报告驱动降 AIGC 重写闭环。
---

# BunnyCheck 报告驱动改写

关联：[software-copyright-application](../software-copyright-application/SKILL.md) · [AIGC 检查层次与降检规则](../software-copyright-application/references/aigc-style.md) · [文档版式模板](../software-copyright-application/references/document-design.md)

## 何时用

- 拿到 BunnyCheck（或类似颜色/标注格式的平台）报告，需要对某版本说明书做定向降 AI 重写；
- 需要知道“哪些章节/段落应当删除、哪些应当改写、哪些已验证黑段落必须冻结”；
- 改写后要核对界面原文、路径、数字、提示没有被误改。

**边界**：BunnyCheck 是闭源商业检测器，没有公开专用改写模型。任何本地模型/API（zhv3、Hello-SimpleAI、XYZ）都不能预测 BunnyCheck 分数；本 skill 做的是**报告解析 + 规则驱动改写流程 + 事实锁定 + 官方复测闭环**，不能自动保证通过率或 `<1%`。

## 脚本

`scripts/test_rewriter.py` 为脚本烟雾测试。

依赖：`pymupdf`（`import pymupdf` 或 `fitz`）。

```bash
# 1. 解析报告并映射母稿（生成机器可读 JSON + Markdown 清单）
python3 scripts/parse_bunnycheck_report.py <report.pdf> <母稿.md> -o report_map.json --md report_map.md

# 2. 改写后核对事实锚点（「」原文/反引号/数字/方括号）
python3 scripts/validate_facts.py <旧母稿.md> <新母稿.md> --json fact_diff.json
```

## 工作流（必须按顺序）

1. **确认版本与文件哈希**
   - 先记录报告对应的 PDF 文件名、SHA-256、页数；报告很容易与旧版本混淆（曾出现 79% 对应极短句旧版、56% 对应另一平台说明书的错位）。`report.pdf` 与 `母稿.md` 必须同版本。
   - `parse_bunnycheck_report.py` 输出 `meta`（AI特征值/字符/红块概率分布）与段落 `status`（RED/BLK/PART/UNMATCHED）。
   - 先核对：报告文档全文要能和母稿段落对上；`UNMATCHED` 很多说明抽错版本或 PDF 抽取异常。

2. **先章节处置，再段落改写**
   - `DELETE_OR_MOVE_REVIEW`：全红/高红且非核心章节（适用范围/术语/异常提示汇总/附录/常见任务/机制说明/设置外围），确认不影响核心操作后删除或移入独创性附件。
   - `FROZEN_BLACK`：报告已验证判黑的段落**原文冻结**，不要顺手润色；改版后页数/分块变化可能漂移，需重新取报告。
   - `REWRITE_RED` / `REWRITE_RED_CLAUSES`：只改红段/部分红段；保留该页真实操作主线。

3. **按自然语流改写（不要走极短句模板）**
   - 目标：自然、长短句交错、2–4 句一段；保留与当前屏幕强绑定的操作原因/边界说明。
   - **禁止**：把全文拆成统一超短句/每句一段的电报体（实测某 24 页说明书被 BunnyCheck 判 79%）；不要为了堆锚点把长句改成碎片；不要机械删掉所有“说明/提醒”。
   - 删除：长而空的概述/设计动机/泛化收益/跨章汇总/元说明/模板图注（如「图注：…截图取自本机安装版」，图题留在图目录即可）；用户手册入口章不写命令行/MCP/脚本路径/工具函数名/参数名/布尔值/斜杠命令语法等开发者内容，UI 示例只留用户口令/动作。
   - 保留：`「」` 界面原文、反引号命令/路径、数字/范围/默认值、错误提示原文、状态枚举。
   - 高危参数/规则段（如“批准的边界”“运行参数”“任务状态”）优先拆成短段或参数表，而不是堆长句。

4. **事实锁定**
   ```bash
   python3 scripts/validate_facts.py old.md new.md
   ```
   - 检查 `missing_from_new`：除确认删除的章节外，所有 `「」`、反引号、数字、方括号锚点必须零缺失；
   - `added_in_new` 需人工确认不是新编造的事实（不得新增界面/数值）；
   - 不得加错别字、乱码、同义词洗稿或虚构经历。

5. **重建 PDF / DOCX 并一致性检查**
   - 按 `document-design.md` 用包内生成器重建（两遍目录页码）；检查页数、图数、图目录、缺图、封面、页眉页脚；
   - 同步 `SHA256SUMS`、README、编稿记录、对照表章节引用；提交前最后再重建一次。

6. **官方复测闭环**
   - 上传重建后的 PDF 到 BunnyCheck，保存新报告；把新报告作为下一次 `parse_bunnycheck_report.py` 的输入；
   - 记录每轮：日期/检测器/报告号/PDF SHA、AI 特征值/AI 字符/总字符/红块数、变更章节、事实 diff、剩余风险。
   - 连续 2 轮没有下降趋势就停止“继续拆短句”，改为整篇人工改写/重新评估结构，必要时核实目标阈值是否现实。

## 已知陷阱

- **报告计分口径**：官方“AI 特征值 = 被判 AI 的红块整段字符 / 总字符”；红色块可能标 `1.0%` 仍全额计入，不能把 `1.0%` 当安全。
- **块级不等于段落级**：BunnyCheck 块约 100–425 字，可跨段/跨页合并；同一内容按不同 PDF 分页/排版可能翻红/翻黑。`parse_bunnycheck_report.py` 的 RED/BLK 是段落级近似映射，不是模型内部片段边界。
- **本地模型不可靠**：zhv3 / Hello-SimpleAI / XYZ 与 BunnyCheck 口径、训练域不同且彼此冲突；只能做粗筛，不能作验收。
- **不要为了 <1% 伪造/破坏内容**：任何改写都必须保持事实准确、界面原文一致；最终以官方报告为准。
- **本地 zhv3 只能看趋势**：整份 PDF 的目录点线会被误判（本次全文 45.5%、正文 23.2%）；本地 ONNX INT8 与 InstaBox PyTorch 同分块差约 12 个百分点（0.232 vs 0.350）；删除「图注：」不会改变正文 zhv3 读数（评分清洗已跳过该行）。输出分数必须注明模型形态、分块与去页眉页脚口径。
