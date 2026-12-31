import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import type { RunView } from '@ast/contracts/service'
import type { Client } from '../../transport/client'
import { destination, reviewLabel } from '../inbox/reading'
import './receipt.css'
const outcomes = { succeeded: '已完成', cancelled: '已取消', failed: '未完成' }
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })

export function RunReceipt({ run, client }: { run: RunView; client: Client }) {
  const [open, setOpen] = useState(false)
  const ready = run.status !== 'running' && run.status !== 'interrupted'
  const query = useQuery({ queryKey: ['receipt', run.chatId, run.runId],
    queryFn: ({ signal }) => client.receipt(run.chatId, run.runId, signal), enabled: open && ready })
  if (!ready) return <p>{run.status === 'running' ? '执行结束后可查看回执' : '结果待核实，暂无最终回执'}</p>
  const receipt = query.data
  return <div className="run-receipt">
    <button className="text-link" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? '收起回执' : '查看本轮回执'}</button>
    {open && <section role="region" aria-label="执行回执">
      {query.isError ? <p role="alert">回执暂不可用（R01） <button onClick={() => void query.refetch()}>重试</button></p> :
        !receipt ? <p role="status">正在读取回执…</p> : <>
          <h3>{outcomes[receipt.status]}{receipt.status === 'succeeded' && ` · ${reviewLabel(receipt.receiptStatus)}`}</h3>
          <dl>
            <dt>负责人</dt><dd>{receipt.agent ?? '未记录'}</dd>
            <dt>模型</dt><dd>{receipt.modelLabel ?? '未记录'}</dd>
            <dt>开始</dt><dd>{date.format(new Date(receipt.startedAt))}</dd>
            <dt>结束</dt><dd>{receipt.finishedAt ? date.format(new Date(receipt.finishedAt)) : '未记录'}</dd>
            <dt>交付</dt><dd>{receipt.hasBody ? <Link className="text-link" to={{ pathname: '/',
              search: new URLSearchParams(destination('results', run)).toString() }}>正文 1 份</Link> : '无交付正文'}
              {receipt.artifactCount > 0 && <span> · 登记产物 {receipt.artifactCount} 项</span>}</dd>
          </dl>
          <small>执行编号</small><code>{receipt.runId}</code>
        </>}
    </section>}
  </div>
}
