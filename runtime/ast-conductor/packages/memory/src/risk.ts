import { detectSensitive } from './redact.js'
import type { MemoryLayer, MemoryRisk, MemoryScope } from './store.js'

export type RiskCategory =
  | 'financial'
  | 'legal'
  | 'business_decision'
  | 'scope_global'
  | 'missing_evidence'
  | 'sensitive'

export interface RiskAssessment {
  risk: MemoryRisk
  reasons: string[]
  categories: RiskCategory[]
}

export interface RiskClassifyInput {
  content: string
  summary?: string
  tags?: ReadonlyArray<string>
  scope?: MemoryScope
  source_event_ids?: ReadonlyArray<string>
  declaredRisk?: MemoryRisk
}

export interface HighRiskRule {
  category: Exclude<RiskCategory, 'scope_global' | 'missing_evidence' | 'sensitive'>
  reason: string
  pattern: RegExp
}

/**
 * Explicit blacklist for financial / legal / business-decision content. Any hit
 * forces risk=high and blocks automatic promotion. Patterns mirror AGENTS
 * MEMORY.md's "禁止记录" and "记忆准入" boundaries.
 */
export const HIGH_RISK_RULES: ReadonlyArray<HighRiskRule> = Object.freeze([
  {
    category: 'financial',
    reason: 'financial or budget content requires human review',
    pattern:
      /\b(?:budget|budgets|financial|finance|invest|investment|investments|payment|payments|invoice|invoices|pricing|revenue|profit|salary|salaries|payroll|expense|expenses|funding|valuation|purchase|procurement|roi)\b/i,
  },
  {
    category: 'financial',
    reason: 'financial or budget content requires human review',
    pattern: /财务|预算|投资|付款|支付|采购|报销|收入|利润|定价|成本|薪资|工资|融资|估值/,
  },
  {
    category: 'legal',
    reason: 'legal or contractual content requires human review',
    pattern: /\b(?:legal|lawsuit|litigation|compliance|liability|regulation|regulatory|attorney|lawyer|court|settlement|nda)\b/i,
  },
  {
    category: 'legal',
    reason: 'legal or contractual content requires human review',
    pattern: /法律|合同|合规|诉讼|条款|责任|律师|监管|仲裁|知识产权/,
  },
  {
    category: 'business_decision',
    reason: 'business decision conclusion requires human review',
    pattern:
      /\b(?:business decision|strategic decision|go[- ]live|partnership|acquisition|merger|layoff|layoffs|hiring decision|firing decision)\b|(?:sign|signed|signing)\s+(?:the\s+)?(?:contract|agreement)|(?:approve|approved|approving)\s+(?:the\s+)?(?:budget|contract|launch|hire|hiring|layoff|investment|partnership|acquisition|pricing)|(?:decide|decided|deciding)\s+(?:to\s+)?(?:launch|hire|fire|acquire|invest|buy|sell|partner|sign)/i,
  },
  {
    category: 'business_decision',
    reason: 'business decision conclusion requires human review',
    pattern:
      /业务决策|业务结论|战略决策|经营决策|决定(?:批准|采购|投资|上线|发布|合作|收购|招聘|解雇|签署|采用|取消|定价|裁员)|批准(?:预算|合同|采购|投资|发布|上线|合作|收购|招聘)|否决|裁员|并购|收购|签署合同|签订合同/,
  },
])

const RISK_RANK: Readonly<Record<MemoryRisk, number>> = Object.freeze({ low: 0, medium: 1, high: 2 })

export function maxRisk(a: MemoryRisk, b: MemoryRisk): MemoryRisk {
  return RISK_RANK[a] >= RISK_RANK[b] ? a : b
}

function pushUnique<T>(items: T[], value: T): void {
  if (!items.includes(value)) items.push(value)
}

export function classifyRisk(input: RiskClassifyInput): RiskAssessment {
  let risk: MemoryRisk = 'low'
  const reasons: string[] = []
  const categories: RiskCategory[] = []

  const combined = [input.content, input.summary ?? '', ...(input.tags ?? [])].join('\n')

  if (detectSensitive(combined).length > 0) {
    risk = 'high'
    pushUnique(reasons, 'sensitive content requires human review')
    pushUnique(categories, 'sensitive')
  }

  for (const rule of HIGH_RISK_RULES) {
    if (!rule.pattern.test(combined)) continue
    risk = 'high'
    pushUnique(reasons, rule.reason)
    pushUnique(categories, rule.category)
  }

  if (input.scope === 'global') {
    risk = maxRisk(risk, 'medium')
    pushUnique(reasons, 'global scope requires human review')
    pushUnique(categories, 'scope_global')
  }

  if (
    input.source_event_ids !== undefined &&
    (input.source_event_ids.length === 0 || input.source_event_ids.some((id) => id.trim().length === 0))
  ) {
    risk = maxRisk(risk, 'medium')
    pushUnique(reasons, 'missing locatable source_event_ids evidence')
    pushUnique(categories, 'missing_evidence')
  }

  if (input.declaredRisk !== undefined) {
    const declared = input.declaredRisk
    if (RISK_RANK[declared] > RISK_RANK[risk]) {
      risk = declared
    }
    if (declared !== 'low') {
      pushUnique(reasons, `declared risk is ${declared}`)
    }
  }

  return { risk, reasons, categories }
}

/** Layer-aware guard used by callers that only want L3 promotion candidates. */
export function isL3Candidate(layer: MemoryLayer, status: 'candidate' | 'verified'): boolean {
  return layer === 'L3' && status === 'candidate'
}
