# 文档版式模板（操作层）

> 若所在仓库有品牌/版式规范，以其为准；本文件只讲**怎么复用**脚本与参数，不重复完整视觉定义。
> 参考实现：任选项目内已有的 `build_manual_pdf.py` / `build_originality_pdf.py` / `theme.py` 模板目录。

## 1 复用步骤

1. 复制参考实现的三个脚本到新件的 `工作稿/tools/`：
   - `theme.py`（主题注册表：indigo / rose / green / cinnabar / ink）
   - `build_manual_pdf.py`（说明书排版：封面/目录/图目录/章节扉页/表格/截图）
   - `build_originality_pdf.py`（独创性附件排版：浅色顶部强调条 / 深色标题带）
2. 改 `build_manual_pdf.py` 顶部的 `SOFTWARE / VERSION`（`BASELINE` 仅内部兼容，不渲染到封面）。
3. 母稿用 Markdown 子集：
   - `## 1 章标题`、`### 1.1 小节`；
   - `| 列 | 列 |` 表格（第二行 `|---|`）；
   - `![图 1 图题](https://example.com/fig1.png)`；
   - ` ``` ` 代码块；`- ` / `1. ` 列表；`**粗体**`、`` `行内代码` ``。
4. 字体放到 `工作稿/字体/`：`LXGWWenKai-Regular.ttf`、`LXGWWenKai-Medium.ttf`；缺失时脚本回落到宋体。
5. 生成后用 PDF 渲染逐页检查：封面、目录、图目录、章节扉页、表格、截图、末页。
6. 行内代码或代码块含中文字符时，所用字体必须覆盖 CJK（或按字符回退到 CJK 字体），否则 PDF/Word 中会显示缺字方框；逐页检查时留意 `/switch <会话id>` 这类混排文本。

## 2 生成命令

```bash
PY=python3
# 说明书
$PY 工作稿/tools/build_manual_pdf.py <母稿.md> <输出.pdf> \
    --theme cinnabar --cover light --body kai \
    --name "<软件全称>" --version "<版本>" --baseline "<内部留痕，不渲染>" \
    --runtime "<运行形态>" --cover-brand "<封面大字>" --cover-product "<封面副题>" \
    --cover-layout <classic|centered|banner> \
    --institution "<编制单位全称>" --deposit-date "<YYYY-MM-DD>"
# 独创性附件（同一组参数）
$PY 工作稿/tools/build_originality_pdf.py <附件母稿.md> <输出.pdf> \
    --theme cinnabar --cover light --body kai \
    --name "<软件全称>" --version "<版本>" --baseline "<基线>"
```

- `--theme`：`indigo|rose|green|cinnabar|ink`（默认朱砂）。
- `--cover`：`light`（米白纸感，默认）/ `dark`（墨蓝满版）。
- `--cover-layout`：`classic`（左侧大标题+右上印章）/ `centered`（居中对称）/ `banner`（顶部色带）。同批多件必须各不相同，不能只换色。
- `--body`：`kai`（楷体，默认）/ `serif`（宋体）。
- `--institution`：编制单位全称；`--deposit-date`：交存日期 `YYYY-MM-DD`，最后重生成时更新。

## 2.1 正式文档硬约束：不留工程痕迹（2026-12-15）

- 封面/文档信息表**不得出现**冻结基线、标签、commit 哈希、源程序行号窗口、内部核对表或「草稿/待填」状态；这些只留工作稿与编稿记录。
- **不得出现**「演示数据已脱敏」页脚/水印；**不得使用**英文肩标（`SOFTWARE COPYRIGHT / USER MANUAL`、`TECHNICAL CHARACTERISTICS / ATTACHMENT`）或英文小标（`CONTENTS` / `FIGURES`）。
- 封面必填「编制：<编制单位全称>」+「交存日期：YYYY-MM-DD」。
- 同批各件封面构图不同（如 `classic` / `centered` / `banner`），不能只换主题色。
- 生成器写时间戳：提交前**最后一次重生成** PDF，重算 `SHA256SUMS`，再做五处一致终检与 2–3 种主流检测器自测。
- **用户手册不放写作指令/交存底稿**：删掉「放四张表」「每条都写…」「申请人核对」等写给作者看的话；源程序行号/SHA-256/证明材料/交存位置对照表留在独创性附件或证明材料，不写进用户操作说明书；同一说明内容不在手册与附件两处逐句重复。
- **机制说明避免固定句式**：不要每节都用同一骨架（「代码主要在…」「这样做的意义是…」重复出现），句式需自然变化，降低 AIGC/模板化检出；图注也避免统一机械尾缀（如每张都「；演示数据」），隐私说明统一写在正文一句即可。
- **AIGC 检查与改写**：见 [AIGC 检查层次与降检规则](aigc-style.md)。

## 3 字体与许可

- Word 样式样张：`docs/product/brand/申报文档版式模板.docx`（需安装霞鹜文楷；封面/正文/表格/页脚与 PDF 模板同风格）。
- 霞鹜文楷 LXGW WenKai v1.520，OFL-1.1；`https://github.com/lxgw/LxgwWenKai/releases/tag/v1.520`。
- Songti SC / STHeiti SC：macOS 系统字体，仅本机渲染。
- 字体文件与版式预览用 `.gitignore` 排除，不入库；换机按来源下载后重跑。

## 4 边界

- 版式是呈现层：事实、提示原文、上限、声明与权属以母稿与冻结基线为准。
- 换主题后重算 `SHA256SUMS`；目录/图目录页码逐张回查。
- 正式提交前仍需 AIGC 检测、五处一致、签章、权属/日期核对。
- 不把示例产品的功能、截图或结论移植到新软件。
