/**
 * AST web search provider over Bing's public RSS/HTML results (no API key).
 *
 * Registered into dsh's `ctx.web` as `ast-bing` so `@deepseek-ai/dsh-tool-web`
 * exposes `web_search`/`web_fetch` to AST role presets even when no DeepSeek
 * account/key is configured. External result text is untrusted; tool-web wraps
 * it with that notice before it reaches the model.
 */

export const name = 'ast-web-search-bing'
export const inject = ['web']

export const PROVIDER_ID = 'ast-bing'
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

function decodeXml(text) {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity) => {
      const lower = String(entity).toLowerCase()
      if (lower.startsWith('#x')) return String.fromCodePoint(Number.parseInt(lower.slice(2), 16))
      if (lower.startsWith('#')) return String.fromCodePoint(Number.parseInt(lower.slice(1), 10))
      switch (lower) {
        case 'amp':
          return '&'
        case 'lt':
          return '<'
        case 'gt':
          return '>'
        case 'quot':
          return '"'
        case 'apos':
          return "'"
        case 'nbsp':
          return ' '
        default:
          return match
      }
    })
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function tagValue(block, tag) {
  const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block)
  return match === null ? '' : decodeXml(match[1])
}

export function parseBingRss(xml, maxResults = 10) {
  const sources = []
  const seen = new Set()
  for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    if (sources.length >= maxResults) break
    const block = match[1] ?? ''
    const url = tagValue(block, 'link')
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue
    seen.add(url)
    const title = tagValue(block, 'title') || undefined
    const snippet = tagValue(block, 'description') || undefined
    sources.push({
      url,
      ...(title !== undefined ? { title } : {}),
      ...(snippet !== undefined ? { snippet, summary: snippet } : {}),
    })
  }
  return sources
}

function decodeBingUrl(raw) {
  if (!raw.startsWith('https://www.bing.com/ck/a')) return raw
  try {
    const encoded = new URL(raw).searchParams.get('u')
    if (encoded === null) return raw
    if (encoded.startsWith('a1')) {
      const base64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/')
      const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
      return Buffer.from(padded, 'base64').toString('utf8')
    }
  } catch {
    // Fall through to the original link.
  }
  return raw
}

export function parseBingHtml(html, maxResults = 10) {
  const sources = []
  const seen = new Set()
  for (const match of html.matchAll(/<li class="b_algo"[\s\S]*?<\/li>/gi)) {
    if (sources.length >= maxResults) break
    const block = match[0]
    const heading = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
    if (heading === null) continue
    const url = decodeBingUrl(decodeXml(heading[1] ?? ''))
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue
    seen.add(url)
    const title = decodeXml(heading[2] ?? '')
    const paragraph = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block)
    const snippet = paragraph === null ? undefined : decodeXml(paragraph[1] ?? '')
    sources.push({
      url,
      ...(title.length > 0 ? { title } : {}),
      ...(snippet !== undefined && snippet.length > 0 ? { snippet, summary: snippet } : {}),
    })
  }
  return sources
}

function abortSignalFor(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (signal === undefined) return timeout
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal
}

export class BingHtmlSearchProvider {
  constructor(options = {}) {
    this.id = options.id ?? PROVIDER_ID
    this.title = options.title ?? 'Bing (web)'
    this.description = {
      en: 'Free keyless web search via Bing results; snippets only, may be rate-limited.',
      zh: '免 Key 的 Bing 网页搜索；仅返回摘要，可能被限流。',
    }
    this.timeoutMs = options.timeoutMs ?? 20_000
    this.maxResults = options.maxResults ?? 10
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT
  }

  available() {
    return true
  }

  async search(request, signal) {
    const query = typeof request?.query === 'string' ? request.query.trim() : ''
    if (query.length === 0) return { sources: [], truncated: false }
    const limit = Math.max(1, Math.min(50, Number(request?.maxResults ?? this.maxResults) || this.maxResults))
    const effectiveSignal = abortSignalFor(signal, this.timeoutMs)
    const headers = {
      'user-agent': this.userAgent,
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    }
    const rssUrl = new URL('https://www.bing.com/search')
    rssUrl.searchParams.set('format', 'rss')
    rssUrl.searchParams.set('q', query)
    rssUrl.searchParams.set('count', String(limit))
    const rssResponse = await fetch(rssUrl, { headers, signal: effectiveSignal })
    if (!rssResponse.ok) throw new Error(`web search failed: Bing RSS HTTP ${rssResponse.status}`)
    let sources = parseBingRss(await rssResponse.text(), limit)
    if (sources.length === 0) {
      const htmlUrl = new URL('https://www.bing.com/search')
      htmlUrl.searchParams.set('q', query)
      htmlUrl.searchParams.set('setlang', 'zh-CN')
      const htmlResponse = await fetch(htmlUrl, { headers, signal: effectiveSignal })
      if (!htmlResponse.ok) throw new Error(`web search failed: Bing HTTP ${htmlResponse.status}`)
      sources = parseBingHtml(await htmlResponse.text(), limit)
    }
    return { sources, truncated: false }
  }
}

export function apply(ctx, config = {}) {
  if (ctx === null || typeof ctx !== 'object' || ctx.web === undefined || typeof ctx.web.registerSearchProvider !== 'function') {
    throw new Error('ast-web-search requires a Cordis context exposing ctx.web.registerSearchProvider')
  }
  ctx.web.registerSearchProvider(new BingHtmlSearchProvider(config))
}
