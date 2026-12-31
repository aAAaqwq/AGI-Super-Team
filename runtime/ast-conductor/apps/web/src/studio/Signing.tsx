import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { Link } from 'react-router'
import { Sheet } from '../features/inbox/Paper'
import { letters, departments } from './examples'

export function Overlay({ close, title, children }: { close(): void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  return <dialog className="studio-modal" ref={ref} aria-labelledby="modal-title" onCancel={close}>
    <div className="row"><h2 id="modal-title">{title}</h2><button aria-label="关闭" onClick={close}>×</button></div>{children}
  </dialog>
}

export type Decision = { choice: 'sample' | 'meeting' | undefined; returned: boolean }
export type SigningDialog = 'review' | 'compare'
export function decisionLabel(value: Decision | undefined) {
  if (value?.returned) return '已退回修改'
  if (value?.choice === 'meeting') return '已选演示版'
  return value?.choice === 'sample' ? '已选样例版' : '待你决定'
}
interface Props {
  audience: number
  decision: Decision | undefined
  show(name: SigningDialog): void
}
export function Question({ audience, decision, show }: Props) {
  return <><div className="byline"><strong>{decisionLabel(decision)}</strong>
    <span>{departments[0].name}</span><time>09:10</time></div>
    {decision?.returned ? <><h1>等待修改稿</h1><p className="recommendation">{letters[audience]!.name} · 草稿 v2 已退回，未发送。</p>
      <div className="brief-actions"><Link className="primary" to="/?view=tasks&run=letter">查看任务</Link></div></> : <>
    <h1>先发样例，<br />还是直接约演示？</h1>
    <p className="recommendation">{decision ? `${letters[audience]!.name}的草稿仍未发送。` :
      <>三封邮件都已复核。团队建议<strong>先问对方是否想看样例</strong>，等收到回复再约时间。</>}</p>
    <div className="brief-actions"><button className="primary" onClick={() => show('compare')}>{decision ? '重新审阅' : '审阅两种结尾'} <span aria-hidden="true">→</span></button>
      <button className="text-link" onClick={() => show('review')}>查看复核意见</button></div></>}</>
}

export function Letter({ audience, choose, decision, previous }: Omit<Props, 'show'> & { choose(i: number): void; previous: boolean }) {
  const letter = letters[audience]!
  const ending = previous ? 'When would be a good time to connect?' : decision?.choice === 'meeting' ? letter.meeting : letter.sample
  return <Sheet tools={<><div className="audiences" role="group" aria-label="跟进对象">{letters.map((v,i) =>
    <button key={v.name} aria-pressed={i === audience} onClick={() => choose(i)}>{v.name}</button>)}</div>
    <small>0{audience + 1} / 03</small></>}
    foot={<><span>{previous ? '历史版本' : decision?.returned ? '待修改' : '已复核'}　·　未发送</span><span>{previous ? '草稿 v1' : '草稿 v2'}</span></>}>
    <div className="letter-copy" lang="en"><small>To　{letter.to}</small><h2>{letter.subject}</h2><p>Hi there,</p><p>{letter.body}</p><p>{ending}</p></div>
  </Sheet>
}

export function ReviewDialog({ audience, kind, close, decide }: {
  audience: number; kind: SigningDialog; close(): void; decide(value: 'sample' | 'meeting' | 'returned'): void
}) {
  const letter = letters[audience]!
  return <Overlay title={kind === 'review' ? '复核依据' : '审阅两种结尾'} close={close}>
    <p className="meta">{letter.name} · {letter.subject} · 草稿 v2</p>
    {kind === 'review' ? <><h3>独立复核 · 两种结尾均可采用</h3>
      <p>首封联系没有对方的会议意向。先征求许可，比直接要求预约更容易回复。</p>
      <p>已核对：未包含客户原信、报价或附件；没有承诺交付日期。</p>
      <div className="brief-actions"><button className="outlined" onClick={() => decide('returned')}>退回修改</button></div></> : <>
      <h3>先发样例</h3><p lang="en">{letter.sample}</p><h3>直接约演示</h3><p lang="en">{letter.meeting}</p>
      <div className="brief-actions"><button className="primary" onClick={() => decide('sample')}>选用样例版</button>
        <button className="outlined" onClick={() => decide('meeting')}>选用演示版</button></div></>}
  </Overlay>
}
