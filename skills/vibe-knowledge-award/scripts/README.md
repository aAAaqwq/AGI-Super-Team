---
tags:
  - 工作
  - 技能
  - 工具
created: 2026-10-28
---

# 工具 · 钩子 A/B / BPM / 反馈回流

> 三个工具对应三件事：**先选钩子、再对齐音乐、最后把数据写回 skill**。
> 都不是“自动爆款机”，是把第一版的下限抬高。

## 1. 钩子 A/B 渲染器

目录：`scripts/hook_ab/`

```bash
cd scripts/hook_ab
npm install                 # 安装 playwright
node render_ab.cjs --config config.example.json --out output
```

输出：

- `output/A/A_click.mp4`、`B_click.mp4`、`C_click.mp4`：3 条 15 秒，带点击轨。
- `output/*/*_silent.mp4`：静音版，先做静音测试。
- `output/*/*_contact.png`：每条 2 秒一格，快速看结构。
- `output/beat_sheet.csv`：小节/拍/时间。
- `output/subtitle_sheet.csv`：每条字幕落在第几小节第几拍。
- `output/README.md`：三条变体索引。

用法：

1. 改 `config.example.json` 里的 `title`、`bpm`、`variants[].stamp`、`lines`。
2. 先静音看 3 条：第 1 秒会不会停？第 9 秒有没有兑现？
3. 再开 click 轨看字幕是否落在拍上。
4. **只选一条**往下做；不要把 3 条都做成整片。

> `showBeatGrid: true` 是审片用；最终成片设为 `false`。
> 没有 Playwright 时，可设 `PLAYWRIGHT_MODULE=/path/to/playwright`。

## 2. BPM / 小节 / Drop 分析

脚本：`scripts/analyze_bpm.py`（纯 numpy + ffmpeg，不依赖 librosa）

```bash
python3 scripts/analyze_bpm.py song.mp3 --out output/song
```

输出：

- `song.json`：BPM、beat 时间、小节、drop 候选。
- `song.md`：人读版；含“网格起点”提示。
- `song.csv`：`bar,start,end`，可直接贴进剪辑/代码。

注意：

- BPM 是估算；有 rubato/ambient 时以人耳为准。
- 网格从“首个检测到的 downbeat”开始；如果歌从 0s 第一拍起，按报告里的 offset 前移。
- drop 是“RMS 在安静段后突然上升”的候选，不保证是语义 drop；最终以你听到的为准。
- 也可以 `--bpm 96` 强制指定。

## 3. 发布后数据回流

脚本：`scripts/feedback_ingest.py`

```bash
python3 scripts/feedback_ingest.py --input feedback/sample_metrics.json
```

输出：

- `feedback/YYYY-MM-DD_平台_作品.md`：指标、流失段、评论关键词、诊断、下一条实验。
- `feedback/_index.md`：所有作品索引。
- `feedback/lessons.md`：可写回 skill 的候选结论。

输入字段见 `feedback/README.md`。  
**单条样本不改规则；同类 3 条后再合并进 `钩子原型库.md` / `视觉系统构建器.md`。**

## 依赖

- Python 3.10+、numpy、ffmpeg。
- 钩子 A/B：Node 18+、Playwright（`npm install`）。
- 反馈脚本只用标准库；评论关键词用字符 n-gram，不依赖 jieba。
