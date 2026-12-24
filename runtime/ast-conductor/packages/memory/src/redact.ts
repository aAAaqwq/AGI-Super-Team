/**
 * Sensitive-data detection and redaction. Findings never carry the raw matched
 * value back to callers, so reports/logs cannot leak the secret they flag.
 */
export type SensitiveKind =
  | 'private_key'
  | 'authorization'
  | 'secret'
  | 'personal_path'
  | 'email'
  | 'account'
  | 'government_id'
  | 'bank_card'
  | 'phone'

export interface SensitiveFinding {
  kind: SensitiveKind
  placeholder: string
  count: number
}

export interface RedactionResult {
  text: string
  findings: SensitiveFinding[]
  redacted: boolean
}

interface RedactionRule {
  kind: SensitiveKind
  placeholder: string
  patterns: ReadonlyArray<RegExp>
}

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g

// Ordered from most specific (keys, PEM blocks) to broad identifiers. Earlier
// replacements mask their payload so later broad patterns cannot partially re-match it.
export const REDACTION_RULES: ReadonlyArray<RedactionRule> = Object.freeze([
  {
    kind: 'private_key',
    placeholder: '[REDACTED:PRIVATE_KEY]',
    patterns: [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g],
  },
  {
    kind: 'authorization',
    placeholder: '[REDACTED:AUTHORIZATION]',
    patterns: [
      /\bAuthorization\s*[:=]\s*(?:Bearer|Basic|Token)?\s*[A-Za-z0-9._~+/=-]{6,}/gi,
      /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    ],
  },
  {
    kind: 'secret',
    placeholder: '[REDACTED:SECRET]',
    patterns: [
      /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g,
      /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
      /\bghp_[A-Za-z0-9]{20,}\b/g,
      /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
      /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|pwd|token)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{8,}['"]?/gi,
      /(?:密钥|秘钥|口令|密码|令牌)\s*[:=：]\s*[^\s，。；;,]+/g,
    ],
  },
  {
    kind: 'personal_path',
    placeholder: '[REDACTED:PERSONAL_PATH]',
    patterns: [
      /\/Users\/[A-Za-z0-9._-]+(?:\/[^\s'"`)]*)?/g,
      /\/home\/[A-Za-z0-9._-]+(?:\/[^\s'"`)]*)?/g,
      /\/(?:root|private\/var\/folders)\/[^\s'"`)]+/g,
      /[A-Za-z]:\\Users\\[^\s'"`)]+/g,
      /~\/[^\s'"`)]+/g,
    ],
  },
  {
    kind: 'email',
    placeholder: '[REDACTED:EMAIL]',
    patterns: [EMAIL_PATTERN],
  },
  {
    kind: 'account',
    placeholder: '[REDACTED:ACCOUNT]',
    patterns: [
      /(?:账号|帐号|账户|用户名|user(?:name)?|account|wechat|微信|qq)\s*[:=：]\s*[A-Za-z0-9_.@-]{2,}/gi,
      /\buser[_-]?id\s*[:=]\s*[A-Za-z0-9_.-]{2,}/gi,
    ],
  },
  {
    kind: 'government_id',
    placeholder: '[REDACTED:GOVERNMENT_ID]',
    patterns: [
      /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
      /\b\d{3}-\d{2}-\d{4}\b/g,
    ],
  },
  {
    kind: 'bank_card',
    placeholder: '[REDACTED:BANK_CARD]',
    patterns: [/(?<!\d)(?:\d[ -]?){15,18}\d(?!\d)/g],
  },
  {
    kind: 'phone',
    placeholder: '[REDACTED:PHONE]',
    patterns: [
      /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g,
      /(?<!\d)(?:\+?1[-\s.]?)?\(?\d{3}\)?[-\s.]\d{3}[-\s.]\d{4}(?!\d)/g,
      /\+\d{1,3}[-\s]?\d{6,14}\b/g,
    ],
  },
])

function countMatches(pattern: RegExp, text: string): number {
  pattern.lastIndex = 0
  let count = 0
  while (pattern.exec(text) !== null) count += 1
  pattern.lastIndex = 0
  return count
}

export function redactSensitive(input: string): RedactionResult {
  if (typeof input !== 'string') {
    throw new TypeError('redactSensitive expects a string')
  }
  let text = input
  const findings: SensitiveFinding[] = []

  for (const rule of REDACTION_RULES) {
    let count = 0
    for (const pattern of rule.patterns) {
      const hits = countMatches(pattern, text)
      if (hits === 0) continue
      count += hits
      pattern.lastIndex = 0
      text = text.replace(pattern, rule.placeholder)
    }
    if (count > 0) findings.push({ kind: rule.kind, placeholder: rule.placeholder, count })
  }

  return { text, findings, redacted: findings.length > 0 }
}

/** Findings only (counts/placeholders); never returns matched raw values. */
export function detectSensitive(input: string): SensitiveFinding[] {
  return redactSensitive(input).findings
}

export function containsSensitive(input: string): boolean {
  return detectSensitive(input).length > 0
}
