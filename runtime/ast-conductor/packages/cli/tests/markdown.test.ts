import { describe, expect, it } from 'vitest'
import stringWidth from 'string-width'
import {
  markdownLineWidth,
  markdownLinesToText,
  markdownToText,
  renderMarkdown,
  type MarkdownLine,
} from '../src/render/markdown.js'

function widestLine(lines: readonly MarkdownLine[]): number {
  return lines.reduce((max, line) => Math.max(max, markdownLineWidth(line)), 0)
}

function assertNoOverflow(lines: readonly MarkdownLine[], width: number): void {
  for (const line of lines) {
    const text = line.spans.map((span) => span.text).join('')
    expect(stringWidth(text)).toBeLessThanOrEqual(width)
  }
}

function renderTextLines(source: string, width: number): string[] {
  return renderMarkdown(source, { width }).map((line) => line.spans.map((span) => span.text).join(''))
}

const CLOSING_PUNCTUATION = /[。，、：；！？）】》」』〉〕〗］｝”’…—～％·]/

/**
 * A wrapped cell line that is only one CJK character (optionally followed by
 * closing punctuation, e.g. "销" or "似）") reads as a broken word.
 */
function assertNoSingleCharCellLines(lines: readonly MarkdownLine[]): void {
  for (const line of lines) {
    const text = line.spans.map((span) => span.text).join('')
    if (!text.startsWith('│')) continue
    for (const rawCell of text.slice(1, -1).split('│')) {
      const cell = rawCell.trim()
      if (cell.length === 0) continue
      const fragments = [...cell]
      while (fragments.length > 0 && CLOSING_PUNCTUATION.test(fragments[fragments.length - 1]!)) {
        fragments.pop()
      }
      expect(fragments.length, `orphan cell line: ${JSON.stringify(cell)}`).toBeGreaterThanOrEqual(2)
    }
  }
}

function tableColumnWidths(lines: readonly MarkdownLine[]): number[] {
  const topBorder = lines.map((line) => line.spans.map((span) => span.text).join('')).find((line) => line.startsWith('┌'))
  if (topBorder === undefined) return []
  return topBorder
    .slice(1, -1)
    .split('┬')
    .map((segment) => stringWidth(segment) - 2)
}

const ac19TableSource = [
  '| 角色 | 职责 | 状态 | 备注 |',
  '| :--- | :--- | :---: | ---: |',
  '| ceo | 跨职能总协调，负责简单问题直接回答与团队委派 | ok | 默认入口 |',
  '| cto | 技术战略与架构，API 设计、限流与可观测性方案评审 | running | 需要 Governor 复核 |',
  '| governor | 独立证据复核，检查来源、假设与失败路径 | failed | emoji 😀 也要排好 |',
].join('\n')

describe('Markdown renderer styles', () => {
  it('renders headings, bold, inline code, lists, quotes and highlighted code blocks', () => {
    const source = [
      '# 标题一',
      '',
      '这是 **粗体** 和 `inline code` 以及 *斜体*。',
      '',
      '- 第一项',
      '2. 第二项',
      '',
      '> 引用内容',
      '',
      '```ts',
      'const answer = 42 // 注释',
      'const label = "你好"',
      '```',
    ].join('\n')
    const lines = renderMarkdown(source, { width: 80 })
    const text = markdownLinesToText(lines)

    expect(text).toContain('标题一')
    expect(text).toContain('这是 粗体 和 inline code 以及 斜体。')
    expect(text).toContain('• 第一项')
    expect(text).toContain('2. 第二项')
    expect(text).toContain('│ 引用内容')
    expect(text).toContain('const answer = 42 // 注释')
    expect(text).toContain('const label = "你好"')

    const spans = lines.flatMap((line) => line.spans)
    expect(spans.find((span) => span.text === '标题一')?.styles).toContain('heading1')
    expect(spans.find((span) => span.text.includes('粗体'))?.styles).toContain('bold')
    expect(spans.find((span) => span.text === 'inline code')?.styles).toContain('inlineCode')
    expect(spans.find((span) => span.text.includes('斜体'))?.styles).toContain('italic')
    expect(spans.find((span) => span.styles.includes('listBullet'))?.text).toContain('•')
    expect(spans.find((span) => span.text.includes('引用内容'))?.styles).toContain('quote')
    expect(spans.find((span) => span.text === 'const')?.styles).toContain('codeKeyword')
    expect(spans.find((span) => span.text === '42')?.styles).toContain('codeNumber')
    expect(spans.find((span) => span.text.includes('注释'))?.styles).toContain('codeComment')
    expect(spans.find((span) => span.text === '"你好"')?.styles).toContain('codeString')
  })

  it('wraps prose on spaces and hard-wraps long unbroken text without splitting graphemes', () => {
    const lines = renderMarkdown('alpha beta gamma 😀😀😀 delta', { width: 12 })
    expect(widestLine(lines)).toBeLessThanOrEqual(12)
    expect(markdownLinesToText(lines)).toContain('😀')
    assertNoOverflow(lines, 12)
  })

  it('renders nested CJK list items within narrow widths', () => {
    const lines = renderMarkdown('- 中文列表项需要折行处理😀\n  - 嵌套项', { width: 14 })
    assertNoOverflow(lines, 14)
    expect(markdownLinesToText(lines)).toContain('中文列表项')
  })
})

describe('CJK-aware prose wrapping', () => {
  const chineseParagraph =
    '团队需要先把目标和边界讲清楚，再拆解任务、分配角色、约定交付标准与验收方式，最后汇总证据并说明哪些结论仍然需要验证。'.repeat(4)

  it.each([100, 80])('fills %i-column lines for long Chinese prose without spaces', (width) => {
    const lines = renderMarkdown(chineseParagraph, { width })
    assertNoOverflow(lines, width)
    expect(lines.length).toBeGreaterThanOrEqual(3)

    const widths = lines.map(markdownLineWidth)
    for (const lineWidth of widths.slice(0, -1)) {
      expect(lineWidth).toBeGreaterThanOrEqual(width * 0.9)
    }
    expect(widths[widths.length - 1]).toBeLessThanOrEqual(width)
    expect(markdownLinesToText(lines).replace(/\n/g, '')).toBe(chineseParagraph)
  })

  it.each([100, 80])('fills %i-column mixed CJK/Latin lines without splitting words', (width) => {
    const source =
      '你好。我是 AST 团队里的 CEO 角色（Elon Musk），负责跨职能决策与综合，不负责替各专业负责人做他们领域内的最终判断。简单说，我主要做三件事：当议题同时涉及两个以上 C-suite 领域、需要在资源、预算、范围和进度之间取舍，或多个专业结论冲突时，由我汇总判断，输出可追溯的理由和取舍结论。'
    const rendered = renderMarkdown(source, { width })
    const lines = rendered.map((line) => line.spans.map((span) => span.text).join(''))
    assertNoOverflow(rendered, width)

    expect(lines[0]).toContain('Elon Musk')
    for (const word of ['AST', 'CEO', 'Elon Musk', 'C-suite']) {
      expect(lines.some((line) => line.includes(word))).toBe(true)
    }
    for (const line of lines.slice(0, -1)) {
      expect(stringWidth(line)).toBeGreaterThanOrEqual(width * 0.8)
    }
    expect(lines.join('').replace(/\s/g, '')).toBe(source.replace(/\s/g, ''))
  })

  it('moves a Latin word that still fits on the next line instead of splitting it', () => {
    const lines = renderTextLines('中文中文中文中文TypeScript后续说明', 20)
    expect(lines).toEqual(['中文中文中文中文', 'TypeScript后续说明'])
  })

  it('retreats to the Latin word boundary when closing punctuation forces a kinsoku break', () => {
    expect(renderTextLines('高（万级 QPS）', 13)).toEqual(['高（万级', 'QPS）'])
  })

  it('hard-splits only a word that is itself wider than the line', () => {
    const source = '前文 Supercalifragilisticexpialidocious 后文'
    const rendered = renderMarkdown(source, { width: 12 })
    assertNoOverflow(rendered, 12)
    const lines = rendered.map((line) => line.spans.map((span) => span.text).join(''))
    expect(lines.length).toBeGreaterThan(1)
    expect(lines.join('').replace(/\s/g, '')).toBe(source.replace(/\s/g, ''))
  })

  it('applies CJK-aware wrapping to inline code and link spans', () => {
    const source = `开篇说明 ${'中'.repeat(60)} 以及 \`inline-token\` 和 [链接](https://example.com) 的说明。`
    const rendered = renderMarkdown(source, { width: 100 })
    assertNoOverflow(rendered, 100)
    expect(markdownLineWidth(rendered[0]!)).toBeGreaterThanOrEqual(90)

    const text = rendered.map((line) => line.spans.map((span) => span.text).join('')).join('\n')
    expect(text).toContain('inline-token')
    expect(text).toContain('(https://example.com)')
    const spans = rendered.flatMap((line) => line.spans)
    expect(spans.find((span) => span.text === 'inline-token')?.styles).toContain('inlineCode')
    expect(spans.find((span) => span.text.includes('https://example.com'))?.styles).toContain('link')
  })

  it('keeps a long mixed Chinese paragraph free of punctuation at line edges', () => {
    const source =
      '已委派 CTO 完成评审（子任务 run-4b4ed890，状态 succeeded）。以下是 3 条要点，来自 CTO 的架构评审结论：按“租户/API Key 为主体 + 接口分级 + 权重反映成本”做两级限流。固定窗口只用于日/月粗粒度配额；IP 维度仅作未认证流量兜底，理由是（1）平均速率与突发；（2）NAT/CGNAT 后的正常用户会误伤。'
    const rendered = renderMarkdown(source, { width: 80 })
    assertNoOverflow(rendered, 80)
    const lines = rendered.map((line) => line.spans.map((span) => span.text).join(''))
    for (const line of lines) {
      expect(line).not.toMatch(/^[。，、：；！？）】》」』〉…—]/)
      expect(line).not.toMatch(/[（【《「『〈]$/)
    }
    expect(lines.join('')).toBe(source)
  })
})

describe('Chinese punctuation kinsoku', () => {
  it.each([
    ['一二三四五：六七', '五：六七'],
    ['一二三四五。六七', '五。六七'],
    ['一二三四五，六七', '五，六七'],
  ])('keeps closing punctuation off the line start for %s', (source, tail) => {
    const lines = renderTextLines(source, 10)
    expect(lines).toEqual(['一二三四', tail])
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(10)
  })

  it.each([
    ['一二三四（五六七', '（五六七'],
    ['一二三四「五六七', '「五六七'],
  ])('keeps opening punctuation off the line end for %s', (source, tail) => {
    const lines = renderTextLines(source, 10)
    expect(lines).toEqual(['一二三四', tail])
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(10)
  })

  it('retreats only one grapheme when a run of closing punctuation must move', () => {
    const lines = renderTextLines('一二三四五）。六七', 10)
    expect(lines).toEqual(['一二三四', '五）。六七'])
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(10)
  })
})

describe('fenced code wrapping', () => {
  const pythonLine =
    'elapsed = time.monotonic() - last; tokens = min(cap, tokens + elapsed * rate); last = time.monotonic()  # 按流逝时间补充令牌，上限为容量'
  const pythonSource = [
    '```python',
    pythonLine,
    'allowed = tokens >= 1; tokens -= 1 if allowed else 0  # 至少 1 枚令牌则放行并扣减',
    '```',
  ].join('\n')

  function countOccurrences(lines: readonly string[], needle: string): number {
    return lines.reduce((total, line) => total + line.split(needle).length - 1, 0)
  }

  it.each([100, 60])('keeps identifiers and calls intact at %i columns', (width) => {
    const rendered = renderMarkdown(pythonSource, { width })
    assertNoOverflow(rendered, width)
    const lines = rendered.map((line) => line.spans.map((span) => span.text).join(''))

    expect(countOccurrences(lines, 'time.monotonic()')).toBe(2)
    expect(countOccurrences(lines, 'tokens')).toBe(4)
    expect(countOccurrences(lines, 'allowed')).toBe(2)
    expect(lines.join('\n')).not.toMatch(/time\.monoton\s*\n\s*ic/)
  })

  it('breaks a long code line at a space before falling back to punctuation', () => {
    const rendered = renderMarkdown(pythonSource, { width: 60 })
    const lines = rendered.map((line) => line.spans.map((span) => span.text).join(''))
    expect(lines[0]).toBe('  elapsed = time.monotonic() - last; tokens = min(cap,')
    expect(lines[1]).toBe('  tokens + elapsed * rate); last = time.monotonic()  #')
    expect(lines[2]).toBe('  按流逝时间补充令牌，上限为容量')
  })

  it('moves a code word that does not fit instead of splitting it', () => {
    const lines = renderTextLines(['```', 'x = abcdefghij', '```'].join('\n'), 14)
    expect(lines).toEqual(['  x =', '  abcdefghij'])
  })

  it('hard-cuts a code word only when the word itself exceeds the column width', () => {
    const source = ['```', 'x = abcdefghij', '```'].join('\n')
    const rendered = renderMarkdown(source, { width: 10 })
    assertNoOverflow(rendered, 10)
    expect(renderTextLines(source, 10)).toEqual(['  x = abcd', '  efghij'])
  })

  it('breaks code lines at semicolons and commas without splitting identifiers', () => {
    expect(renderTextLines(['```', 'foo=1;bar=2;baz=3', '```'].join('\n'), 12)).toEqual([
      '  foo=1;',
      '  bar=2;',
      '  baz=3',
    ])
    expect(renderTextLines(['```', 'alpha,beta,gamma', '```'].join('\n'), 17)).toEqual([
      '  alpha,beta,',
      '  gamma',
    ])
  })
})

describe('AC19: tables and code blocks at 80 columns', () => {
  const longLine = `const payload = "${'x'.repeat(140)}" // ${'注释'.repeat(12)}`

  it('keeps a 4-column table within 80 columns and wraps long cells', () => {
    const lines = renderMarkdown(ac19TableSource, { width: 80 })
    assertNoOverflow(lines, 80)
    const text = markdownLinesToText(lines)
    expect(text).toContain('┌')
    expect(text).toContain('┼')
    expect(text).toContain('└')
    expect(text).toContain('跨职能总协调')
    expect(text).toContain('emoji 😀 也要排好')
    expect(lines.length).toBeGreaterThan(8)
  })

  it('wraps a long fenced code block without overflowing 80 columns', () => {
    const source = ['```nginx-placeholder', 'server { listen 80; }', longLine, '```'].join('\n')
    const lines = renderMarkdown(source, { width: 80 })
    assertNoOverflow(lines, 80)
    const text = markdownLinesToText(lines)
    expect(text).toContain('server { listen 80; }')
    expect(text).toContain('const payload')
    expect(text).toContain('注释')
  })

  it('falls back to stacked cells when the terminal is too narrow for columns', () => {
    const lines = renderMarkdown(ac19TableSource, { width: 20 })
    assertNoOverflow(lines, 20)
    const text = markdownLinesToText(lines)
    expect(text).toContain('角色：ceo')
    expect(text).toContain('状态：running')
  })

  it('keeps a ~5 KB mixed Markdown answer within 80 columns', () => {
    const section = [
      '## 结论',
      '',
      '这是 **重点结论**，包含 `inline` 与中文说明。',
      '',
      ac19TableSource,
      '',
      '```ts',
      longLine,
      'export function run() { return 1 }',
      '```',
      '',
      '- 行动项一',
      '- 行动项二',
      '',
    ].join('\n')
    const source = Array.from({ length: 20 }, (_, index) => `${section}第 ${index + 1} 段。\n`).join('\n')
    expect(source.length).toBeGreaterThan(4800)
    const lines = renderMarkdown(source, { width: 80 })
    assertNoOverflow(lines, 80)
    expect(markdownToText(source, { width: 80 })).toContain('结论')
  })
})

describe('table column width allocation', () => {
  const sixColumnChineseTable = [
    '| 维度 | 固定窗口 | 滑动窗口日志 | 滑动窗口计数 | 令牌桶 | 漏桶 |',
    '|---|---|---|---|---|---|',
    '| 突发流量处理 | 中（跨边界双倍突发） | 中（按精确时间戳可控） | 中（加权平滑近似） | **高**（burst 可参数化） | 低（恒定速率平滑输出） |',
    '| 精度 | 低（窗口边界误差） | **高**（精确） | 高（近似，误差可接受） | 高（速率与突发分控） | 中（只约束平均速率） |',
    '| 内存 / 存储开销 | 低（1 个计数） | **高**（每请求一条记录） | 中（每 key 保留 N 桶） | 低（token 数 + 时间戳） | 低（水位 + 上次刷新时间） |',
    '| 分布式实现复杂度 | 低（两个简单计数） | 高（存储增长快、清理成本高） | **中**（多桶原子更新与过期） | 中（需原子读改写） | 中（同令牌桶，需原子更新与租约） |',
    '| 典型适用场景 | 内部粗粒度配额兜底 | 少量高价值账号的精确审计型限流 | 中等规模 API 配额 | **默认：通用 API / 开放平台入口** | 保护慢下游、严格平稳出流 |',
  ].join('\n')

  const eightColumnTable = [
    '| 模块 | 负责人 | 状态 | 截止时间 | 风险 | 依赖 | 验收 | 备注 |',
    '|---|---|---|---|---|---|---|---|',
    '| 网关限流 | cto | 进行中 | 周五 | 中 | 存储集群 | 压测通过 | 需要复核 |',
    '| 计费对账 | cfo | 待启动 | 下周三 | 高 | 网关限流 | 对账零差异 | 等待预算 |',
  ].join('\n')

  it('renders a 6-column Chinese table readably at 100 columns', () => {
    const lines = renderMarkdown(sixColumnChineseTable, { width: 100 })
    const text = markdownLinesToText(lines)

    assertNoOverflow(lines, 100)
    expect(widestLine(lines)).toBeLessThanOrEqual(100)
    expect(text).toContain('┌')
    assertNoSingleCharCellLines(lines)

    // Every column keeps a readable floor instead of collapsing to a couple of cells.
    const widths = tableColumnWidths(lines)
    expect(widths).toHaveLength(6)
    for (const columnWidth of widths) expect(columnWidth).toBeGreaterThanOrEqual(12)

    // Headers stay on one line; words split only at CJK boundaries without lone tails.
    for (const header of ['维度', '固定窗口', '滑动窗口日志', '滑动窗口计数', '令牌桶', '漏桶']) {
      expect(text).toContain(header)
    }
    expect(text).toContain('近似）')
    expect(text).toContain('计数）')
    expect(text).toContain('成本高）')
    expect(text).toContain('租约）')
    expect(text).toContain('开销')

    // Header separator plus a rule between every pair of body rows.
    expect(lines.filter((line) => line.spans.map((span) => span.text).join('').startsWith('├'))).toHaveLength(5)
  })

  it('degrades a 6-column table to field cards at 80 columns instead of squeezing cells', () => {
    const lines = renderMarkdown(sixColumnChineseTable, { width: 80 })
    const text = markdownLinesToText(lines)

    assertNoOverflow(lines, 80)
    expect(text).not.toContain('┌')
    expect(text).not.toContain('│')
    expect(text).toContain('维度：突发流量处理')
    expect(text).toContain('滑动窗口日志：中（按精确时间戳可控）')
    expect(text).toContain('漏桶：保护慢下游、严格平稳出流')
  })

  it('falls back to per-row cards when an 8-column table cannot meet the column floor', () => {
    const lines = renderMarkdown(eightColumnTable, { width: 80 })
    const text = markdownLinesToText(lines)

    assertNoOverflow(lines, 80)
    expect(text).not.toContain('┌')
    expect(text).not.toContain('│')
    expect(text).toContain('模块：网关限流')
    expect(text).toContain('负责人：cto')
    expect(text).toContain('备注：需要复核')
    expect(text).toContain('\n\n模块：计费对账')
    expect(text).toContain('验收：对账零差异')
  })

  it('balances the card summary row and keeps full-width labels on a wide fallback table', () => {
    const rateLimitTable = [
      '| 方案 | 突发流量处理 | 精度 / 边界效应 | 单 key 存储成本 | 实现复杂度 | 多实例下的准确性 | 适用场景 | 推荐倾向 |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      '| 固定窗口计数 | 跨边界双倍突发 | 窗口边界误差 | O(1) | 低 | 本地≈N×limit | 内部接口兜底 | 仅作兜底 |',
    ].join('\n')
    const lines = renderMarkdown(rateLimitTable, { width: 100 })
    assertNoOverflow(lines, 100)
    const texts = renderTextLines(rateLimitTable, 100)
    expect(texts.join('\n')).not.toContain('┌')
    expect(texts.join('\n')).not.toContain('│')
    // 109-cell summary row splits evenly at field boundaries; continuation indented.
    expect(texts.slice(0, 2)).toEqual([
      '方案 · 突发流量处理 · 精度 / 边界效应 · 单 key 存储成本',
      '  实现复杂度 · 多实例下的准确性 · 适用场景 · 推荐倾向',
    ])
    expect(stringWidth(texts[0]!)).toBeLessThanOrEqual(100)
    expect(stringWidth(texts[1]!)).toBeLessThanOrEqual(100)
    expect(texts).toContain('方案：固定窗口计数')
    expect(texts).toContain('推荐倾向：仅作兜底')
    expect(texts.join('\n')).not.toContain('方案: ')
  })
})

describe('orphan tail backfill for prose and bullets', () => {
  it('pulls a word down when a wrapped prose tail is only a few cells', () => {
    const source = `${'测'.repeat(9)}代价）。`
    const lines = renderTextLines(source, 20)
    expect(lines).toEqual(['测'.repeat(9), '代价）。'])
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(20)
    expect(lines.join('')).toBe(source)
  })

  it('backfills a Chinese bullet tail like "价）。" from the hanging-indent line above', () => {
    const source = `- ${'测'.repeat(9)}代价）。`
    const lines = renderTextLines(source, 22)
    expect(lines).toEqual([`• ${'测'.repeat(9)}`, '  代价）。'])
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(22)
    expect(lines.join('').replace(/\s/g, '')).toBe(`• ${'测'.repeat(9)}代价）。`.replace(/\s/g, ''))
  })

  it('leaves tails longer than the small-tail budget untouched', () => {
    const lines = renderTextLines(`${'测'.repeat(9)}代价）。」`, 20)
    expect(lines).toEqual([`${'测'.repeat(9)}代`, '价）。」'])
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(20)
  })
})

describe('AC19 snapshots', () => {
  it('matches the rendered table and code block snapshot at 80 columns', () => {
    const source = [
      '## 交付摘要',
      '',
      '| 角色 | 任务 | 状态 |',
      '| :--- | :--- | :---: |',
      '| ceo | 整理并汇总团队方案 | done |',
      '| cto | 设计限流 API 与接口定义 | running |',
      '',
      '```ts',
      'const limit = 100 as const',
      'export function allow(user: string): boolean { return user.length > 0 }',
      '```',
    ].join('\n')
    const lines = renderMarkdown(source, { width: 80 })
    assertNoOverflow(lines, 80)
    expect(markdownLinesToText(lines)).toMatchSnapshot()
  })

  it('matches the rendered 4-column table snapshot at 80 columns', () => {
    const lines = renderMarkdown(ac19TableSource, { width: 80 })
    assertNoOverflow(lines, 80)
    expect(markdownLinesToText(lines)).toMatchSnapshot()
  })
})
