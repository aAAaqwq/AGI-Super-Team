---
tags:
  - 工作
  - 技能
created: 2026-12-07
---

# Prompt Lint · 坏例 → 好例

> 只保留会改变生成结果的句子。每条坏例都标注「为什么错」。
> 本清单查英文执行副本；中文审稿用同一套规则人工过一遍。第 11–15 条专门查连续性、空间、意图、剧本加戏与通用名词。

## 1. 抽象情绪

**坏**：`She looks tired and overwhelmed.`
**错**：模型不知道「tired」该画成什么；它会给一个通用的疲惫表情或姿态。
**好**：`Her shoulders lower; the thumb pauses on the screen; the hand stays still for two beats.`

## 2. 同义词堆叠

**坏**：`cinematic, photorealistic, realistic, premium, high-end, 2K ultra HD`
**错**：多个真实感词互相竞争；模型只取其中一个，其余是噪声。
**好**：`photorealistic, 2K ultra HD`

## 3. 负面词堆

**坏**：`no text, no letters, no numbers, no UI, no icons, no logos, no brand marks, no extra fingers, no deformed hand`
**错**：负面清单越长，模型越容易把被否定的概念画进画面。
**好**：`The monitor is powered off: a uniform black glass surface with soft reflections. The hand has five fingers.`

## 4. 运镜冲突

**坏**：`static camera with a slow push-in and a slight handheld drift`
**错**：三个运镜同时存在，模型只能随机选一个。
**好**：`Static camera. The focus pulls slowly from the cup rim to the tea surface.`

## 5. 屏幕内容

**坏**：`The screen shows a recruitment dashboard with 312 unread messages and candidate cards.`
**错**：生成模型写中文必错；数字和 UI 会变成乱码。
**好**：`The monitor is powered off, uniform black glass with soft reflections.`（UI 由代码轨叠加）

## 6. 动作超时长

**坏**：4 秒镜头里写 `She picks up the phone, dials a number, talks, hangs up, and walks to the window.`
**错**：五个动作在 4 秒内做不完，模型会压缩成抽搐或跳变。
**好**：5 秒只做 `picks up the phone, raises it to the ear, takes one step toward the window.`

## 7. 重复描述

**坏**：每条 prompt 都重写一遍手、桌子、灯、光位，措辞每次略有不同。
**错**：同义词就是漂移源；跨镜手型、色温会跟着措辞变。
**好**：`bible.md` 写一次 `HAND / NIGHT SET / NIGHT LIGHT / SCREEN`，每条逐字复用。

## 8. 让模型演声音

**坏**：`A warm, restrained 32-year-old female voice with a slight smile, speaking slowly.`
**错**：生成模型的人声不可控，音色、语速、笑意都无法稳定复现。
**好**：`overall_soundscape: Quiet room tone, a faint unintelligible warm voice from the phone, no words.`（成片用真实录音替换）

## 9. 4K/8K

**坏**：`4K, 8K, ultra-detailed`
**错**：H3 最高 2K；写 4K/8K 不增加细节，只会让模型堆纹理。
**好**：`2K ultra HD`

## 10. 品牌与真人

**坏**：`A MacBook with the Apple logo, BOSS直聘 interface, looks like Scarlett Johansson.`
**错**：品牌、竞品、真人肖像会带来授权与审核风险，且模型画不准。
**好**：`A plain black laptop with a matte lid, no marks. A generic messaging list, no brand.`

## 11. 连续性断裂

**坏**：上一镜手机在手里，下一镜手已经在键盘上，画面里没有手机，也没有「放下」的交代。
**错**：观众会觉得手机凭空消失，地点和动作都断了。
**好**：下一镜手机已在桌面右下（剪辑省略放下）；或写 `the phone lies on the desk at the lower right, already placed`。

检查：上一镜结束的道具，这一镜还在不在？不在，是否写清「剪辑省略」？

## 12. 空间丢失

**坏**：每个紧特写都只有手和道具，台灯、窗、显示器全不见。
**错**：镜头之间像不同地点，观众不知道是不是同一张桌子。
**好**：每镜至少保留一个定位物——台灯暖光 / 窗景 / 屏幕边缘 / 桌面纹理。

检查：这一镜的画面里，观众凭什么认出是同一个地方？

## 13. 意图不明

**坏**：`She moves her hand on the keyboard.`
**错**：动作发生了，但观众不知道她为什么停、在想什么。
**好**：`The index finger lifts two millimeters, hovers, and settles without pressing — she wants to type, but stops.`

检查：删掉这镜，故事会不会断？这一镜让观众明白了什么？

## 14. 剧本加戏

**坏**：剧本只写「手指滑手机……手停键盘」，提示词却加了「把手机放下」。
**错**：这是新增动作，不是执行补充；会和剧本的节奏、人物状态打架。
**好**：只演剧本有的动作；需要连接时，用「下一镜道具已在画面里」或「剪辑省略」。

检查：这个动作剧本里有吗？没有的话，是「机位/道具状态/剪辑省略」还是「新增剧情」？新增剧情必须标注并让编剧确认。

## 15. 通用名词

**坏**：`a glass cup` / `a black phone` / `a laptop`
**错**：模型会重新设计物件；跨镜对不上。
**好**：`the same thin-walled straight glass, narrow clear rim` / `the same matte black phone, rounded corners, no logo` / `the same open matte black laptop, screen off`

## 16. 入画方向穿过障碍物

**坏**：`The hand comes from the right to the lamp base.`（右侧正好是显示器）
**错**：模型把手臂画到显示器背后，或让手臂从屏幕里穿出来；观众立刻出戏。
**好**：`The hand enters from the front edge of the desk; the forearm stays in front of the monitor and never passes behind the screen.`

检查：入画那一侧有什么？手臂在障碍物的前面还是后面？只要入画侧有显示器、隔板、杯子，就必须写清「在……前方」。

## 17. 悬浮手

**坏**：画面里只有一只手，手腕在画面边缘被切断，或手臂从屏幕背后伸出来。
**错**：观众先看到「一只手」，而不是「一个人在做动作」；越看越诡异。
**好**：同一位人物出镜的中景：肩、背、手臂、手连着；手在画面里有来处，人物背面/侧后方、不露脸。
**升级条件**：连续两次手部特写出现悬浮手、断腕或穿模，就停止修手，改人物中景 + 人物锚点 + 场景锚点。

检查：这只手从哪来？肩膀在不在画面里？如果连续两次修不好，就不要继续修手。

## 18. 动作写太细

**坏**：`Her right hand rests palm-down on the base, the back of the hand facing the camera, the index finger presses the button, the wrist stays straight...`
**错**：模型被一堆微姿态约束拽偏，手型反而更差；中景里根本看不清这些细节。
**好**：`She reaches to the lamp with her right hand and turns it off; the warm light fades out.`

检查：这是中景/全景的人体动作吗？是就写到「人 + 动作 + 结果」，不写手指和手腕。只有手部特写、且动作本身就是手指时，才写指/腕。

## 19. 下一镜屏幕状态污染本镜

**坏**：`[CONTINUITY] ... the next shot is the same monitor lighting up.`
**错**：模型会在本镜就把显示器点亮，甚至生成 Windows 桌面、图标、可读 UI。
**好**：`[CONTINUITY] ... this shot ends on the dark room.` + `The monitor stays black for the entire shot: no UI, no text, no icons.`

检查：本镜 prompt 里有没有写下一镜屏幕会亮、会跑流程？有就删掉，改成「本镜保持黑屏」。A04/A12 都踩过这个坑。

检查：「same」后面有没有具体特征？没有特征，模型不知道「same」指什么。

## 20. 过度细节

**坏**：`Her palm faces down, the back of the hand faces the camera, the index finger presses the button, the wrist stays straight, the thumb rests on the left side, the nails are short...`
**错**：模型顾此失彼，手型、道具、光位总有一个会漂；中景里这些细节本来也看不清。
**好**：`She reaches to the lamp with her right hand and turns it off; the warm light fades out.`

检查：每层只留 1–2 个决定动作/身份/连续性的细节；总细节 ≤7。超过就删，先删不影响动作和交接的。手部动作优先整手抓/握/拉；指尖捏小按钮/小旋钮最容易画歪。

## 21. 负面约束缺失或过长

**坏**：没有任何排除项，或 `no text, no UI, no icons, no logos, no fingers, no jewelry, no watch, no ring...`
**错**：前者模型会加手指/文字/Logo；后者否定词太多，模型只盯着被否定的东西，正向画面反而丢了。
**好**：每层 0–1 条，全局 `[NEGATIVE]` ≤3 条；能正面描述就正面描述（`uniform black glass` 优于 `no text, no UI`）。

检查：最危险的 1–3 个排除项写了吗？是否能用正面描述替代？有没有把下一镜的屏幕状态写进本镜？

## 提交前 10 秒检查

- [ ] 每句都能指出改变的画面元素或声音
- [ ] 只有一个真实感词
- [ ] 负面词 ≤ 3
- [ ] 每层 0–1 条负面约束；全局 `[NEGATIVE]` ≤3 条
- [ ] 每层 1–2 个决定画面的细节；总细节 ≤7
- [ ] 没有把手指/手腕微姿态写进中景动作
- [ ] 没有把下一镜的屏幕状态写进本镜
- [ ] 只有一个运镜
- [ ] 屏幕关闭或出画
- [ ] 动作在 4–5 秒内做得完
- [ ] 锚点句与上一条逐字一致
- [ ] 没有品牌、真人、4K/8K
- [ ] `non_diegetic_music: N/A`
- [ ] 上一镜的道具这一镜还在原位，或写清「剪辑省略」
- [ ] 每镜至少一个定位物
- [ ] 每个动作都有「观众要看见什么」
- [ ] 没有剧本里不存在的动作
- [ ] 通用名词已换成具体特征
- [ ] 读一遍，删掉所有形容词后画面仍然成立
