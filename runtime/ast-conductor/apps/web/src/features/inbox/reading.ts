import { hasDeliverable as readable, type RunView } from '@ast/contracts/service'
export { readable }
export function reviewLabel(status: RunView['receiptStatus']) {
  if (status === 'verified') return '已复核'
  return status === 'failed' ? '回执失败' : '尚未复核'
}

export const states = { running: '执行中', succeeded: '可审阅', failed: '未完成', cancelled: '已取消', interrupted: '待核实' }
export const time = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
export const stamp = (run: RunView) => time.format(new Date(run.startedAt))
export const destination = (view: string, run?: RunView) => run ? { view, run: run.runId } : { view }
export const statusLabel = (run: RunView) => run.intent === 'chat' && run.status === 'succeeded' ? '已回复' : states[run.status]

// A thread groups attempts for reading, not for authorization, billing or dispatch.
export function reading(runs: readonly RunView[], view: string, id: string | null, decisionId?: string) {
  const groups = Map.groupBy(runs, run => run.chatId)
  const threads = Array.from(groups.values(), group => ({ latest: group[0]!, first: group.at(-1)!, history: group.toReversed() }))
  const papers = runs.filter(readable)
  const requested = runs.find(r => r.runId === id)
  const missing = id !== null && !requested
  const priority = view === 'today' && decisionId ? runs.find(r => r.runId === decisionId) : undefined
  const fallback = view === 'results' ? papers[0] : priority ?? runs.find(r => r.status === 'running') ?? runs[0]
  const selected = id === null ? fallback : requested
  const thread = threads.find(t => t.latest.chatId === selected?.chatId)
  const related = papers.find(p => p.chatId === selected?.chatId)
  const paper = selected && readable(selected) ? selected : related ?? (view === 'today' && !missing ? papers[0] : undefined)
  return { threads, thread, selected, papers, paper, missing, otherPaper: !!paper && paper.chatId !== selected?.chatId }
}
export type Reading = ReturnType<typeof reading>
