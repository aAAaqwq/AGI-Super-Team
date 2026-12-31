import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router'
import type { RunView } from '@ast/contracts/service'
import type { Client } from '../../transport/client'
import { Compose } from '../conversation/Compose'
import { Room } from './Room'
import { readable } from './reading'

const runsKey = ['runs'] as const

function useRuns(client: Client) {
  const cache = useQueryClient()
  const query = useQuery({ queryKey: runsKey, queryFn: client.list,
    refetchInterval: q => q.state.data?.runs.some(x => x.status === 'running') ? 4000 : 12000,
  })
  const current = query.data?.runs.find(x => x.status === 'running')?.runId
  useEffect(() => {
    if (!current) return
    const controller = new AbortController()
    const refresh = () => { if (!controller.signal.aborted) void cache.invalidateQueries({ queryKey: runsKey }) }
    void client.observe(current, controller.signal).then(refresh, refresh)
    return () => controller.abort()
  }, [client, current, cache])
  return query
}

export function Desk({ client }: { client: Client }) {
  const [, setParams] = useSearchParams()
  const query = useRuns(client)
  const [draft, setDraft] = useState<RunView | 'new' | null>(null)
  const [settingsFailed, setSettingsFailed] = useState(false)
  const [cancelIssue, setCancelIssue] = useState<string>()
  const [accepted, setAccepted] = useState<string>()
  const cancellationUnconfirmed = query.data?.runs.some(run => run.runId === cancelIssue && run.status === 'running')
  const catalog = query.data?.catalog
  const current = draft && draft !== 'new' ? draft : undefined
  const desktop = window.astDesktop
  async function settings() {
    setSettingsFailed(false)
    try { await desktop?.settings(); await query.refetch() }
    catch { setSettingsFailed(true) }
  }
  async function cancel(id: string) {
    setCancelIssue(undefined)
    try { await client.cancel(id) } catch { setCancelIssue(id) }
    await query.refetch()
  }
  async function refreshCancellation() {
    const result = await query.refetch()
    if (!result.isError) setCancelIssue(undefined)
  }
  const alerts = <>
    {settingsFailed && <p role="alert">无法打开模型设置，请重试（D03）</p>}
    {query.isError && <p role="alert">连接已中断（W02） <button onClick={() => void query.refetch()}>重新连接</button></p>}
    {query.data?.auditDegraded && <p role="alert">审计记录写入失败（A01）</p>}
    {query.data?.historyIncomplete && <p role="alert">部分任务记录无法读取（T03）</p>}
    {cancellationUnconfirmed && <p role="alert">取消未确认（T02） <button onClick={() => void refreshCancellation()}>刷新进度</button></p>}
  </>
  const menu = desktop && <details className="account"><summary>我</summary><div className="menu">
    <button onClick={() => void settings()}>模型与供应商</button>
    <button onClick={() => void desktop.linkBrowser()}>连接浏览器</button>
    <button onClick={() => void desktop.revokeWeb()}>断开浏览器</button>
  </div></details>
  return <><Room runs={query.data?.runs ?? []} ready={!!catalog} alerts={alerts} menu={menu} accepted={accepted}
    compose={run => setDraft(run ?? 'new')} cancel={id => void cancel(id)} check={() => void query.refetch()}
    {...(desktop ? { settings: () => void settings() } : {})} />
    {draft && catalog && <Compose client={client} catalog={catalog}
      initial={current && !readable(current) ? current.goal : ''}
      reference={current && readable(current) ? current.text : undefined}
      selection={current?.selection ?? null} refresh={async () => {
        const result = await query.refetch()
        return result.isError ? undefined : result.data?.catalog
      }} chatId={current?.chatId} onDismiss={() => setDraft(null)}
      onAccepted={id => {
        setDraft(null)
        setAccepted(id)
        setParams({ view: 'today', run: id })
        void query.refetch().then(result => {
          if (!result.isError) setAccepted(previous => previous === id ? undefined : previous)
        })
      }} />}
  </>
}
