---
name: obsidian-kb-curator
description: 审计并整理本地 Obsidian 知识库：发现孤立节点、断链与重复笔记，修复索引、分类与图谱颜色，提高人与 AI 的可导航性。适用于清理知识图谱、补索引、修孤儿笔记或给大仓库分类。
---

# Obsidian KB Curator

## 何时使用

- 知识图谱出现大量孤立节点、断链、重复笔记。
- 需要给一个 Obsidian 库做结构审计、索引修复、颜色分类。
- 需要判断哪些内容该保留、归档或删除。

## 工作流

1. **只读审计**：运行 `scripts/audit_kb.py`，先拿到指标和问题清单，不改任何文件。
2. **解释指标**：至少报告孤立节点、无标签笔记、重复内容、未解析链接、首页/MOC 可达率。
3. **分类修复**：
   - 归档类孤立节点：从归档 README 生成全量索引并链接。
   - 技能类孤立节点：从技能库 README 生成全量索引并链接。
   - 顶层散落笔记：从 `首页.md` 或对应分区 README 挂入口。
   - 重复目录：先用内容哈希确认完全相同，再删除嵌套副本。
   - 备份文件：打包进 `06-归档`，不要留在图谱里。
4. **颜色分类**：用 `scripts/apply_graph_colors.py` 写入 `.obsidian/graph.json`。优先用 `path:` 查询，避免给每篇笔记加标签。
5. **复核**：再次运行审计，确认孤立节点和断链下降；把前后指标写进报告。
6. **删除纪律**：删除前必须列出路径和理由；批量删除先备份或打包；未经确认不删正文。

## 目标阈值

| 指标 | 目标 |
|---|---|
| 未解析双链 | 0 |
| 重复内容组 | 0（归档中的刻意副本除外，需标注） |
| 首页/MOC 三跳可达率 | ≥ 80% |
| 非归档孤立节点 | < 5% |
| 导航/索引笔记无标签 | 0 |

## 命令

```bash
python3 .claude/skills/obsidian-kb-curator/scripts/audit_kb.py
python3 .claude/skills/obsidian-kb-curator/scripts/fix_indexes.py
python3 .claude/skills/obsidian-kb-curator/scripts/tag_by_folder.py --dry-run
python3 .claude/skills/obsidian-kb-curator/scripts/tag_by_folder.py
python3 .claude/skills/obsidian-kb-curator/scripts/apply_graph_colors.py
python3 .claude/skills/obsidian-kb-curator/scripts/audit_kb.py   # 复核
```

## 规则

- 先审计、后修改；每次修改后可回滚。
- 不把过程稿、缓存、日志写进知识库；临时产物放 `90-Hermes工作区/tmp/`。
- 同一主题只保留一个权威文档；副本必须标明来源。
- 颜色分组要覆盖所有顶层目录和关键标签，避免“默认色 = 未分类”的错觉。
- 报告写入 `04-知识库/_图谱审计.md`，作为下一次整理的基线。

- `scripts/test_audit_kb.py`：脚本烟雾测试。
