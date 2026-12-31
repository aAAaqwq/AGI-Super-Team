import { useState, type ReactNode } from 'react'
import type { RunView } from '@ast/contracts/service'
import { stamp, type Reading } from './reading'

export function Sheet({ tools, children, foot }: { tools: ReactNode; children: ReactNode; foot?: ReactNode }) {
  return <section className="landscape" aria-label="交付成果">
    <article className="paper"><div className="row">{tools}</div>{children}{foot && <footer>{foot}</footer>}</article>
  </section>
}

function Copy({ run }: { run: RunView }) {
  const [label, setLabel] = useState('复制正文')
  async function copy() {
    try { await navigator.clipboard.writeText(run.text); setLabel('已复制') }
    catch { setLabel('请选择正文复制（C01）') }
  }
  return <button onClick={() => void copy()}>{label}</button>
}

export function Paper({ data, open }: { data: Reading; open(run: RunView): void }) {
  const { selected, paper, otherPaper } = data
  const empty = !selected ? '暂无可审阅的成果' : selected.status === 'running' ? '正在准备正文…' : '本次未生成可审阅的正文'
  if (!paper) return <Sheet tools={<strong>交付草稿</strong>}><p className="empty">{empty}</p></Sheet>
  const another = paper.runId !== selected?.runId
  const title = otherPaper ? '其他会话的成果' : another ? '此前的成果' : '成果正文'
  const review = paper.receiptStatus === 'verified' ? '已复核' : '尚未复核'
  return <Sheet tools={<><strong>{title}</strong><Copy key={paper.runId} run={paper} /></>}
    foot={<><span>{review} · 未外发</span><time>{stamp(paper)}</time></>}>
    {another && <button type="button" className="paper-source" onClick={() => open(paper)}>{paper.goal} ↗</button>}
    <div tabIndex={0} role="region" aria-label="成果正文" className="body-text">{paper.text}</div>
  </Sheet>
}
