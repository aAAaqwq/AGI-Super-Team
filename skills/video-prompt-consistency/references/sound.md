---
tags:
  - 工作
  - 技能
created: 2026-12-07
---

# 声音层 · 音色、音效、音乐

> 生成模型负责画面和现场声；品牌片的人声与音乐后期做。不要让模型「演一个声音」。

## 一、画外音（后期）

| 项 | 写法 |
|---|---|
| 年龄 / 性别 | 30–35 岁，中文女声 |
| 音色 | 温柔、克制、贴近麦克风；不甜、不播音腔 |
| 语速 | 偏慢；约 3 字/秒；句间留气口 |
| 句尾 | 下沉，不上扬；陈述句不变成疑问句 |
| 情绪 | 像跟朋友说话；不煽情、不卖惨 |
| 字数 | 90 秒片约 100 字；纯读约 33 秒，留环境声 |

**坏**：`温暖治愈的女声，充满感情地讲述。`
**好**：`30–35 岁女声，偏慢，句尾下沉，像跟朋友说话。`

## 二、现场声（生成或后期）

| 材质 | 声音 | 用法 |
|---|---|---|
| 键盘 | 单次轻 tick | 手停键盘时一下，不连续打字 |
| 鼠标 | 一次 soft click | 点击动作落点 |
| 台灯 | crisp switch click | 关灯瞬间，之后近静 |
| 瓷器 | soft ceramic tap | 咖啡杯落桌 |
| 手机 | soft vibration buzz | 候选人回复到达 |
| 椅子 | faint chair creak | 人离开 |
| 脚步 | soft footsteps on hard floor | 走向窗边 |
| 城市 | low city hum, distant siren | 夜戏底噪 |
| 晨 | distant birds, quiet room tone | 晨戏底噪 |

## 三、音乐（后期）

| 段落 | BPM | 配器 | 禁止 |
|---|---:|---|---|
| 夜 | 72–80 | 环境声 + 极简钢琴 + 低频脉冲 | 煽情弦乐、鼓点 |
| 夜班 | 60 | 远处心跳般的低频 | 旋律抢戏 |
| 晨 | 90–100 | 鸟叫、瓷器、轻钢琴 | 广告式上扬 |
| 落版 | — | 干净「叮」+ 收束 | 重复口号 |

- 一条 90 秒连续床；不要分段拼接。
- 关键落点 8–15 次/30 秒；VO 出现时音乐自动 duck。
- 音乐先有 temp，再按 animatic 锁点；最终替换不改节奏。

## 四、生成 prompt 里的声音

只写现场声，不写人声表演、不写音乐：

```text
overall_soundscape: Quiet room tone, one soft mouse click, a low air-conditioner hum.
non_diegetic_music: N/A
```

需要手机里有人声时：

```text
overall_soundscape: ... a faint unintelligible voice after the phone reaches the ear.
```

成片用真实录音替换；不要让 H3 生成品牌旁白。
