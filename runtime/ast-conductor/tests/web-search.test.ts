import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { validateRuntimeManifest, type RuntimeManifest } from '@ast/contracts'

const webModule: Record<string, any> = await import(
  new URL('../packages/runtime-dsh/src/web-search-bing.mjs', import.meta.url).href
)
const guardModule: Record<string, any> = await import(
  new URL('../packages/runtime-dsh/src/hooks/guard.mjs', import.meta.url).href
)
const pluginModule: Record<string, any> = await import(
  new URL('../packages/runtime-dsh/src/plugin.mjs', import.meta.url).href
)
const { parseBingRss, parseBingHtml, BingHtmlSearchProvider, apply } = webModule as {
  parseBingRss: (xml: string, maxResults?: number) => Array<Record<string, string>>
  parseBingHtml: (html: string, maxResults?: number) => Array<Record<string, string>>
  BingHtmlSearchProvider: new (options?: Record<string, unknown>) => any
  apply: (ctx: unknown, config?: Record<string, unknown>) => void
}
const { createPolicyEvaluator } = guardModule as {
  createPolicyEvaluator: (manifest: any, options?: Record<string, any>) => any
}
const { buildRolePrompt } = pluginModule as {
  buildRolePrompt: (manifest: any, roleId: string, evaluator: any) => any
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest: RuntimeManifest = validateRuntimeManifest(
  JSON.parse(readFileSync(join(root, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8')) as unknown,
)

describe('keyless Bing web search provider', () => {
  it('parses RSS results into WebSearchSource entries and dedupes/limits them', () => {
    const xml = `<rss><channel>
      <item><title>DeepSeek &amp; Harness</title><link>https://example.com/a</link><description>&lt;b&gt;hello&lt;/b&gt; world</description></item>
      <item><title>Duplicate</title><link>https://example.com/a</link><description>dup</description></item>
      <item><title>Second</title><link>https://example.com/b</link><description>second snippet</description></item>
    </channel></rss>`
    expect(parseBingRss(xml, 10)).toEqual([
      {
        url: 'https://example.com/a',
        title: 'DeepSeek & Harness',
        snippet: 'hello world',
        summary: 'hello world',
      },
      { url: 'https://example.com/b', title: 'Second', snippet: 'second snippet', summary: 'second snippet' },
    ])
    expect(parseBingRss(xml, 1)).toHaveLength(1)
  })

  it('parses HTML result blocks and decodes Bing redirect links', () => {
    const target = Buffer.from('https://example.com/page', 'utf8').toString('base64url')
    const html = `<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1${target}">Example <strong>Page</strong></a></h2><p class="b_lineclamp2">Snippet text</p></li>`
    expect(parseBingHtml(html, 5)).toEqual([
      { url: 'https://example.com/page', title: 'Example Page', snippet: 'Snippet text', summary: 'Snippet text' },
    ])
  })

  it('registers as a ctx.web search provider with a stable id', () => {
    const registered: unknown[] = []
    apply({ web: { registerSearchProvider(provider: unknown) { registered.push(provider); return () => {} } } }, {})
    expect(registered).toHaveLength(1)
    const provider = registered[0] as InstanceType<typeof BingHtmlSearchProvider>
    expect(provider.id).toBe('ast-bing')
    expect(provider.available()).toBe(true)
  })

  it('allows web_search/web_fetch for roles and lists them in the role prompt', () => {
    const evaluator = createPolicyEvaluator(manifest, {
      declaredTools: ['skill', 'subagent', 'web_search', 'web_fetch'],
    })
    for (const toolName of ['web_search', 'web_fetch']) {
      expect(evaluator.evaluateToolCall({ role: 'governor', toolName, args: {} }).decision).toBe('allow')
      expect(evaluator.evaluateToolCall({ role: 'cto', toolName, args: {} }).decision).toBe('allow')
    }
    expect(evaluator.evaluateToolCall({ role: 'ceo', toolName: 'web_search', args: {} }).decision).toBe('allow')
    expect(evaluator.evaluateToolCall({ role: 'governor', toolName: 'unknown_tool', args: {} }).decision).toBe('deny')
    const prompt = buildRolePrompt(manifest, 'governor', evaluator)
    expect(prompt.dynamic).toContain('web_search')
    expect(prompt.dynamic).toContain('web_fetch')
  })
})
