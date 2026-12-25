import type { MarkdownSpan, MarkdownStyle } from './markdown-types.js'
import { mergeSpans } from './markdown-inline.js'

/**
 * Lightweight, line-local syntax highlighting for fenced code blocks. It is
 * intentionally small: comments, strings, numbers and keywords for the
 * languages LLMs actually emit, with a plain fallback for anything else.
 */

type LanguageFamily = 'js' | 'python' | 'bash' | 'json' | 'generic'

const KEYWORDS: Record<LanguageFamily, ReadonlySet<string>> = {
  js: new Set([
    'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'switch', 'case', 'break',
    'continue', 'import', 'export', 'from', 'default', 'class', 'extends', 'new', 'this', 'async', 'await',
    'try', 'catch', 'finally', 'throw', 'typeof', 'instanceof', 'in', 'of', 'interface', 'type', 'enum',
    'implements', 'readonly', 'public', 'private', 'protected', 'static', 'void', 'null', 'undefined',
    'true', 'false',
  ]),
  python: new Set([
    'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'in', 'not', 'and', 'or', 'is', 'None',
    'True', 'False', 'import', 'from', 'as', 'with', 'try', 'except', 'finally', 'raise', 'lambda', 'yield',
    'async', 'await', 'pass', 'break', 'continue', 'global', 'nonlocal', 'assert',
  ]),
  bash: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'do', 'done', 'case', 'esac', 'function', 'in',
    'export', 'local', 'readonly', 'return', 'set', 'unset', 'echo', 'cd', 'source',
  ]),
  json: new Set(['true', 'false', 'null']),
  generic: new Set(),
}

const FAMILY_RE = /^[A-Za-z_$][\w$]*/

export function languageFamily(lang: string | undefined): LanguageFamily {
  const normalized = (lang ?? '').trim().toLowerCase()
  if (['ts', 'tsx', 'typescript', 'js', 'jsx', 'javascript', 'mjs', 'cjs'].includes(normalized)) return 'js'
  if (['py', 'python'].includes(normalized)) return 'python'
  if (['sh', 'bash', 'zsh', 'shell'].includes(normalized)) return 'bash'
  if (['json', 'jsonc'].includes(normalized)) return 'json'
  return 'generic'
}

interface RawToken {
  readonly text: string
  readonly style: MarkdownStyle | null
}

function tokenizeCodeLine(line: string, family: LanguageFamily): RawToken[] {
  const tokens: RawToken[] = []
  const keywords = KEYWORDS[family]
  const lineComment =
    family === 'python' || family === 'bash' ? '#' : family === 'js' ? '//' : null
  let index = 0
  while (index < line.length) {
    const rest = line.slice(index)
    if (lineComment !== null && rest.startsWith(lineComment)) {
      tokens.push({ text: rest, style: 'codeComment' })
      break
    }
    if (family === 'js' && rest.startsWith('/*')) {
      const close = rest.indexOf('*/', 2)
      const end = close === -1 ? rest.length : close + 2
      tokens.push({ text: rest.slice(0, end), style: 'codeComment' })
      index += end
      continue
    }
    const char = line[index] as string
    if (char === '"' || char === "'" || (char === '`' && family === 'js')) {
      let quoteIndex = index + 1
      let closed = false
      while (quoteIndex < line.length) {
        if (line[quoteIndex] === '\\') {
          quoteIndex += 2
          continue
        }
        if (line[quoteIndex] === char) {
          quoteIndex += 1
          closed = true
          break
        }
        quoteIndex += 1
      }
      const end = closed ? quoteIndex : line.length
      tokens.push({ text: line.slice(index, end), style: 'codeString' })
      index = end
      continue
    }
    const numberMatch = /^(?:0x[0-9A-Fa-f]+|\d+(?:\.\d+)?)/.exec(rest)
    if (numberMatch !== null && (index === 0 || !/[A-Za-z_$]/.test(line[index - 1] as string))) {
      tokens.push({ text: numberMatch[0], style: 'codeNumber' })
      index += numberMatch[0].length
      continue
    }
    const wordMatch = FAMILY_RE.exec(rest)
    if (wordMatch !== null) {
      const word = wordMatch[0]
      tokens.push({ text: word, style: keywords.has(word) ? 'codeKeyword' : null })
      index += word.length
      continue
    }
    // Punctuation and whitespace: merge until the next interesting token.
    let end = index + 1
    while (end < line.length && !/[A-Za-z_$'"`\d#/\-]/.test(line[end] as string)) end += 1
    tokens.push({ text: line.slice(index, end), style: null })
    index = end
  }
  return tokens
}

export function highlightCodeLine(line: string, lang: string | undefined): MarkdownSpan[] {
  const family = languageFamily(lang)
  const spans: MarkdownSpan[] = tokenizeCodeLine(line, family).map((token) => ({
    text: token.text,
    styles: token.style === null ? ['codeBlock'] : [token.style],
  }))
  const merged = mergeSpans(spans)
  return merged.length > 0 ? merged : [{ text: '', styles: ['codeBlock'] }]
}
