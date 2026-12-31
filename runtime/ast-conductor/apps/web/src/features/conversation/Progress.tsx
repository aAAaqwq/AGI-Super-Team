import { useEffect, useState } from 'react'
import type { PublicRunEvent, RunView } from '@ast/contracts/service'
import type { Client } from '../../transport/client'
import { RunReceipt } from './RunReceipt'
import { stamp, statusLabel } from '../inbox/reading'

const stages = { running: '执行中', succeeded: '已完成', failed: '未完成', timed_out: '超时', cancelled: '已取消', skipped: '已跳过' }
const phases = { start: '开始', end: '结束', error: '失败' }

function eventLine(event: PublicRunEvent) {
  switch (event.type) {
    case 'turn.started': return `${event.role} · 接手本轮`
    case 'task.status': return `${event.role} · ${stages[event.taskStatus]}`
    case 'delegation.started': return `${event.fromRole} → ${event.primary} · 已分派`
    case 'delegation.finished': return `${event.primary} · ${stages[event.childStatus]}`
    case 'tool': return `${event.role} · ${event.name} · ${phases[event.phase]}`
    case 'artifact': return `${event.role} · ${event.name}`
    case 'error': return '本轮遇到问题'
    case 'text': return null
    case 'receipt': return '已收到本轮回执'
  }
}

export function Progress({ run, client }: { run: RunView; client: Client }) {
  const [events, setEvents] = useState<PublicRunEvent[]>([])
  const [offline, setOffline] = useState(false)
  useEffect(() => {
    if (run.status === 'interrupted') return
    setEvents([])
    const ctl = new AbortController()
    let cursor = 0
    let retry: number | undefined
    async function listen() {
      try {
        await client.observe(run.runId, ctl.signal, event => {
          if (ctl.signal.aborted || event.seq <= cursor) return
          cursor = event.seq
          setOffline(false)
          if (eventLine(event)) setEvents(old => [...old, event].slice(-60))
        }, cursor)
      } catch {
        if (!ctl.signal.aborted) {
          setOffline(true)
          if (run.status === 'running') retry = window.setTimeout(listen, 2500)
        }
      }
    }
    void listen()
    return () => { ctl.abort(); window.clearTimeout(retry) }
  }, [client, run.runId, run.status])
  return <><p className="progress-owner">{run.agent ?? '负责人'} · {statusLabel(run)}</p>
    <small>{run.modelLabel}</small>
    <RunReceipt run={run} client={client} />
    {offline && <p role="status">进度暂不可用（S01）</p>}
    <ol aria-label="本轮事件">{events.map(event => <li key={event.seq}>
      <strong>{eventLine(event)}</strong><time>{stamp({ ...run, startedAt: event.at })}</time>
    </li>)}</ol></>
}
