import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { Client } from '../../transport/client'
import { Room } from './Room'

export function Desk({ client }: { client: Client }) {
  const [accepted, setAccepted] = useState<string>()
  const query = useQuery({ queryKey: ['runs'], queryFn: client.list,
    refetchInterval: q => (accepted && !q.state.data?.runs.some(x => x.runId === accepted)) ||
      q.state.data?.runs.some(x => x.status === 'running') ? 2000 : 12000,
  })
  const [settingsFailed, setSettingsFailed] = useState(false)
  const [cancelIssue, setCancelIssue] = useState<string>()
  const cancellationUnconfirmed = query.data?.runs.some(run => run.runId === cancelIssue && run.status === 'running')
  const catalog = query.data?.catalog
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
  function onAccepted(id: string) {
    setAccepted(id)
    void query.refetch()
  }
  return <Room runs={query.data?.runs ?? []} ready={!!catalog} alerts={alerts} menu={menu} accepted={accepted}
    source={catalog && { catalog, client, onAccepted, refresh: async () => {
      const result = await query.refetch()
      return result.isError ? undefined : result.data?.catalog
    } }} cancel={id => void cancel(id)} check={() => void query.refetch()}
    {...(desktop ? { settings: () => void settings() } : {})} />
}
