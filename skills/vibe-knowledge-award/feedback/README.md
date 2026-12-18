---
tags:
  - 工作
  - 技能
  - 反馈
created: 2026-10-28
---

# 发布反馈回流 · 让下一条更好

> 这个目录把平台数据写回 skill。不是“看完就忘”，而是形成：
> **发布 → 数据 → 诊断 → 下一条实验 → 3 条同类后改规则**。

## 输入

用 JSON 提供一个作品的数据（字段可缺，缺的会跳过）：

```json
{
  "work": "琵琶行·声音设计说明书",
  "platform": "douyin",
  "published_at": "2026-10-30",
  "views": 120000,
  "likes": 8000,
  "comments": 420,
  "shares": 900,
  "favorites": 3000,
  "completion_rate": 0.28,
  "avg_watch_seconds": 50,
  "drop_off_points": [{"second": 12, "note": "钩子结束后"}],
  "comments_text": ["原来大弦小弦是这个意思", "标题有点夸张"]
}
```

- `completion_rate` 用 0–1 的小数；没有就留空。
- `drop_off_points` 是你在后台看到的流失点；没有就留空。
- `comments_text` 只放文本，不要用户名/头像/手机号。

## 运行

```bash
python3 scripts/feedback_ingest.py --input feedback/sample_metrics.json
```

输出：

- `feedback/YYYY-MM-DD_平台_作品.md`：指标、流失段、关键词、诊断、下一条实验。
- `feedback/_index.md`：所有作品的反馈索引。
- `feedback/lessons.md`：可写回 skill 的结论。

## 写回规则（重要）

- **单条样本不改规则**。至少 3 条同类作品出现同一信号，才改 `钩子原型库.md` / `视觉系统构建器.md` / `SKILL.md`。
- 单条只写进 `lessons.md`，作为“待验证假设”。
- 不把播放量当唯一目标；完播、转发、收藏、评论意图分开看。
- 平台指标口径不同，不要跨平台直接比。

## 隐私

- 只保存聚合关键词和脱敏例句。
- 不保存用户名、头像、手机号、订单号、地址等个人信息。
