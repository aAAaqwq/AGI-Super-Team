/**
 * Minimal, dependency-free parser for the YAML frontmatter subset used by AGI `SKILL.md`
 * files (top-level `name` / `description` scalars: plain, quoted, and `|`/`>` block forms).
 * Files without frontmatter fall back to the first heading and first prose paragraph.
 */
export interface SkillFrontmatter {
  name?: string
  description?: string
}

export interface SkillSummary {
  name: string
  description: string
  hasFrontmatter: boolean
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function splitFrontmatter(text: string): { frontmatter: string[] | null; body: string[] } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  if (lines.length > 1 && lines[0]?.trim() === '---') {
    for (let index = 1; index < lines.length; index += 1) {
      const line = lines[index]?.trim()
      if (line === '---' || line === '...') {
        return { frontmatter: lines.slice(1, index), body: lines.slice(index + 1) }
      }
    }
  }
  return { frontmatter: null, body: lines }
}

function dedentBlock(lines: string[]): string[] {
  const nonEmpty = lines.filter((line) => line.trim().length > 0)
  if (nonEmpty.length === 0) return []
  let indent = Number.POSITIVE_INFINITY
  for (const line of nonEmpty) {
    const match = /^(\s*)/.exec(line)
    indent = Math.min(indent, match?.[1]?.length ?? 0)
  }
  return lines.map((line) => line.slice(Math.min(indent, line.length)))
}

function decodeDoubleQuoted(raw: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'string' ? parsed : undefined
  } catch {
    return undefined
  }
}

function decodeSingleQuoted(raw: string): string {
  return raw.slice(1, -1).replace(/''/g, "'")
}

function isBlockScalar(value: string): boolean {
  return /^[|>][+-]?$/.test(value)
}

function collectValue(
  lines: string[],
  keyIndex: number,
  rawFirstValue: string,
): { value: string; nextIndex: number } {
  const first = rawFirstValue.trim()
  const start = keyIndex + 1

  if (isBlockScalar(first)) {
    const style = first[0] === '>' ? 'folded' : 'literal'
    const chomp = first.endsWith('-') ? 'strip' : first.endsWith('+') ? 'keep' : 'clip'
    const collected: string[] = []
    let index = start
    while (index < lines.length) {
      const line = lines[index] ?? ''
      if (line.trim().length === 0) {
        collected.push('')
        index += 1
        continue
      }
      if (!/^\s/.test(line)) break
      collected.push(line)
      index += 1
    }
    const dedented = dedentBlock(collected)
    let value: string
    if (style === 'literal') {
      value = dedented.join('\n')
    } else {
      const paragraphs: string[] = []
      let current: string[] = []
      for (const line of dedented) {
        if (line.trim().length === 0) {
          if (current.length > 0) paragraphs.push(current.join(' '))
          current = []
        } else {
          current.push(line.trim())
        }
      }
      if (current.length > 0) paragraphs.push(current.join(' '))
      value = paragraphs.join('\n')
    }
    if (chomp === 'strip') value = value.replace(/\n+$/g, '')
    else if (chomp === 'clip') value = value.replace(/\n+$/g, '')
    return { value, nextIndex: index }
  }

  if (first.startsWith('"')) {
    // Quoted scalar (single or multi-line); join continuation lines until closing quote.
    let buffer = first
    let index = start
    while (!/^"(?:[^"\\]|\\.)*"$/.test(buffer) && index < lines.length) {
      buffer += `\n${lines[index] ?? ''}`
      index += 1
    }
    const decoded = decodeDoubleQuoted(buffer)
    if (decoded !== undefined) return { value: decoded, nextIndex: index }
    return { value: buffer.replace(/^"|"$/g, ''), nextIndex: index }
  }

  if (first.startsWith("'")) {
    let buffer = first
    let index = start
    while (!/^'(?:[^']|'')*'$/.test(buffer) && index < lines.length) {
      buffer += `\n${lines[index] ?? ''}`
      index += 1
    }
    if (/^'(?:[^']|'')*'$/.test(buffer)) return { value: decodeSingleQuoted(buffer), nextIndex: index }
    return { value: buffer.slice(1, -1), nextIndex: index }
  }

  // Plain scalar, possibly continued on indented lines.
  const continuation: string[] = [first]
  let index = start
  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (line.trim().length === 0) break
    if (!/^\s/.test(line)) break
    continuation.push(line.trim())
    index += 1
  }
  return { value: continuation.join(' ').trim(), nextIndex: index }
}

export function parseSkillFrontmatter(raw: string): SkillFrontmatter {
  const { frontmatter } = splitFrontmatter(stripBom(raw))
  if (frontmatter === null) return {}
  const result: SkillFrontmatter = {}
  for (let index = 0; index < frontmatter.length; index += 1) {
    const line = frontmatter[index] ?? ''
    const match = /^([A-Za-z0-9_-]+):(.*)$/.exec(line)
    if (!match) continue
    const key = match[1]
    if (key !== 'name' && key !== 'description') continue
    const { value, nextIndex } = collectValue(frontmatter, index, match[2] ?? '')
    index = nextIndex - 1
    const cleaned = collapseWhitespace(value)
    if (cleaned.length > 0) {
      if (key === 'name' && result.name === undefined) result.name = cleaned
      if (key === 'description' && result.description === undefined) result.description = cleaned
    }
  }
  return result
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractBodyFallback(body: string[], fallbackId: string): { name: string; description: string } {
  let heading: string | undefined
  let paragraph: string | undefined
  let current: string[] = []
  let fence = false

  const flush = (): void => {
    if (paragraph === undefined && current.length > 0) {
      paragraph = stripInlineMarkdown(current.join(' '))
    }
    current = []
  }

  for (const rawLine of body) {
    const line = rawLine.trim()
    if (line.startsWith('```')) {
      fence = !fence
      continue
    }
    if (fence) continue
    if (line.length === 0) {
      flush()
      continue
    }
    if (/^#{1,6}\s/.test(line)) {
      flush()
      if (heading === undefined && /^#\s/.test(line)) {
        heading = stripInlineMarkdown(line.replace(/^#\s+/, ''))
      }
      continue
    }
    if (/^[-*_]{3,}$/.test(line)) {
      flush()
      continue
    }
    if (line.startsWith('|') || line.startsWith('<')) {
      flush()
      continue
    }
    if (paragraph !== undefined) continue
    current.push(line.replace(/^>\s?/, ''))
  }
  flush()

  const name = heading && heading.length > 0 ? heading : fallbackId
  const description = paragraph && paragraph.length > 0 ? paragraph : `${name} skill`
  return { name, description }
}

function isMeaningfulScalar(value: string | undefined): value is string {
  return value !== undefined && value.length > 1 && !/^[|>][+-]?$/.test(value)
}

export function summarizeSkill(raw: string, fallbackId: string): SkillSummary {
  const text = stripBom(raw)
  const { frontmatter, body } = splitFrontmatter(text)
  const parsed = parseSkillFrontmatter(text)
  if (frontmatter !== null && (isMeaningfulScalar(parsed.name) || isMeaningfulScalar(parsed.description))) {
    const fallback = extractBodyFallback(body, fallbackId)
    return {
      name: isMeaningfulScalar(parsed.name) ? parsed.name : fallback.name,
      description: isMeaningfulScalar(parsed.description) ? parsed.description : fallback.description,
      hasFrontmatter: true,
    }
  }
  return { ...extractBodyFallback(body, fallbackId), hasFrontmatter: frontmatter !== null }
}
