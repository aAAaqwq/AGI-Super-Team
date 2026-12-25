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

describe('AC19: tables and code blocks at 80 columns', () => {
  const longLine = `const payload = "${'x'.repeat(140)}" // ${'注释'.repeat(12)}`
  const tableSource = [
    '| 角色 | 职责 | 状态 | 备注 |',
    '| :--- | :--- | :---: | ---: |',
    '| ceo | 跨职能总协调，负责简单问题直接回答与团队委派 | ok | 默认入口 |',
    '| cto | 技术战略与架构，API 设计、限流与可观测性方案评审 | running | 需要 Governor 复核 |',
    '| governor | 独立证据复核，检查来源、假设与失败路径 | failed | emoji 😀 也要排好 |',
  ].join('\n')

  it('keeps a 4-column table within 80 columns and wraps long cells', () => {
    const lines = renderMarkdown(tableSource, { width: 80 })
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
    const lines = renderMarkdown(tableSource, { width: 20 })
    assertNoOverflow(lines, 20)
    const text = markdownLinesToText(lines)
    expect(text).toContain('角色: ceo')
    expect(text).toContain('状态: running')
  })

  it('keeps a ~5 KB mixed Markdown answer within 80 columns', () => {
    const section = [
      '## 结论',
      '',
      '这是 **重点结论**，包含 `inline` 与中文说明。',
      '',
      tableSource,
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
})
