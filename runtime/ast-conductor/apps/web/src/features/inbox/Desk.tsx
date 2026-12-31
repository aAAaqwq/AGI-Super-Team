import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router'
import type { RunView } from '@ast/contracts/service'
import type { Client } from '../../transport/client'
import { Compose } from '../conversation/Compose'
import './desk.css'

const states = { running: '执行中', succeeded: '可审阅', failed: '未完成', cancelled: '已取消', interrupted: '待核实' }
const tabs = { today: '今日', tasks: '任务', results: '成果' }
const time = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const runsKey = ['runs'] as const

function Header({ compose }: { compose(): void }) {
  const [params] = useSearchParams()
  const tab = params.get('view') || 'today'
  return <header><Link className="wordmark" to="/" aria-label="AST 首页">
    <svg width="30" height="30" viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M16 3 2 27h8l6-10 6 10h8L16 3Zm-7 12 7 12h6l-7-12M9 23h13" stroke="currentColor" strokeWidth="2.4" strokeLinejoin="round" /></svg>AST</Link>
    <nav aria-label="主导航">{Object.entries(tabs).map(([id, title]) => <Link key={id} to={`/?view=${id}`}
      aria-current={id === tab ? 'page' : undefined}>{title}</Link>)}</nav>
    <div className="actions"><button className="outlined" onClick={compose}><span aria-hidden="true">＋ </span>交办任务</button>
      {window.astDesktop && <details><summary>我</summary><div className="menu">
        <button onClick={() => window.astDesktop?.settings()}>模型设置</button>
        <button onClick={() => window.astDesktop?.linkBrowser()}>连接浏览器</button>
        <button onClick={() => window.astDesktop?.revokeWeb()}>断开浏览器</button>
      </div></details>}
    </div>
  </header>
}

function Result({ run }: { run?: RunView | undefined }) {
  const [copy, setCopy] = useState('复制正文')
  const text = run?.text || ''
  useEffect(() => { setCopy('复制正文') }, [run?.runId])
  async function copyText() {
    try { await navigator.clipboard.writeText(text); setCopy('已复制') }
    catch { setCopy('请选择正文复制（C01）') }
  }
  return <section className="landscape" aria-label="交付成果">
    <article className="paper">
      <div className="row"><strong>{text ? '成果正文' : '交付草稿'}</strong>
        {text && <button onClick={copyText}>{copy}</button>}</div>
      {text ? <div tabIndex={0} role="region" aria-label="成果正文" className="body-text">{text}</div>
        : <p className="empty">{run?.status === 'running' ? '正在准备正文…' : '暂无可审阅的成果'}</p>}
      {text && <footer>{run?.receiptStatus === 'verified' ? '已复核' : '尚未复核'}<span>未外发</span></footer>}
    </article>
  </section>
}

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
  const [params, setParams] = useSearchParams()
  const query = useRuns(client)
  const [draft, setDraft] = useState<Pick<RunView, 'chatId' | 'goal'> | 'new' | null>(null)
  const [failure, setFailure] = useState(false)
  const tab = params.get('view') ?? 'today'
  const today = new Date().toDateString()
  const rows = (query.data?.runs ?? []).filter(run => {
    if (tab === 'results') return run.status === 'succeeded'
    if (tab === 'today') return run.status === 'running' || new Date(run.startedAt).toDateString() === today
    return true
  })
  const selected = rows.find(run => run.runId === params.get('run')) ?? rows[0]
  const label = selected ? states[selected.status] : '个人工作空间'
  const model = query.data?.model ?? ''
  const invalidKey = selected?.error === 'AST_MODEL_CREDENTIAL'
  const choose = (id: string) => setParams({ view: tab, run: id })
  async function cancel(id: string) {
    setFailure(false)
    try { await client.cancel(id); await query.refetch() } catch { setFailure(true) }
  }
  return <><Header compose={() => setDraft('new')} />
    <main className="desk">
      {query.isError && <p role="alert">连接已中断（W02） <button onClick={() => void query.refetch()}>重新连接</button></p>}
      {query.data?.auditDegraded && <p role="alert">审计记录写入失败（A01）</p>}
      {query.data?.historyIncomplete && <p role="alert">部分任务记录无法读取（T03）</p>}
      <div className="spread"><section className="brief">
        <div className="byline"><strong>{label}</strong>{selected && <time>{time.format(new Date(selected.startedAt))}</time>}</div>
        <h1>{selected?.goal ?? (query.isPending ? '正在连接…' : tab === 'results' ? '还没有成果。' : <>今天，<br />想交办什么？</>)}</h1>
        {selected?.status === 'failed' && <p role="alert">{invalidKey ? '请检查模型密钥（M01）' : '模型没有返回可用结果（M02）'}</p>}
        {selected?.status === 'interrupted' && <p>执行结果待核实，尚未重新提交。</p>}
        {failure && <p role="alert">取消未确认，请刷新进度（T02）</p>}
        {query.data && <div className="brief-actions">
          {!selected ? <button className="primary" onClick={() => setDraft('new')}>开始第一件事 <span aria-hidden="true">→</span></button> :
            selected.status === 'running' ? <button className="outlined" onClick={() => void cancel(selected.runId)}>取消执行</button> :
            selected.status === 'interrupted' ? <button onClick={() => void query.refetch()}>核对状态</button> :
            <button className="primary" onClick={() => setDraft({ chatId: selected.chatId, goal: selected.text ? '' : selected.goal })}>
              {selected.text ? '继续交办' : '检查后重试'} <span aria-hidden="true">→</span></button>}
          {invalidKey && window.astDesktop && <button onClick={() => window.astDesktop?.settings()}>模型设置</button>}
        </div>}
      </section><Result run={selected} /></div>
      <section className="progress" aria-labelledby="list-heading"><div className="row">
        <h2 id="list-heading">{tab === 'results' ? '成果记录' : '任务进展'}</h2><small>个人工作空间</small></div>
        {!rows.length && query.data && <p className="empty">{tab === 'results' ? '暂无交付记录' : '还没有任务'}</p>}
        <ul>{rows.map(run => <li key={run.runId}>
          <button className="task" aria-pressed={selected?.runId === run.runId} onClick={() => choose(run.runId)}>
            <span className="mark" aria-hidden="true">{run.text ? '✓' : run.status === 'running' ? '◷' : '·'}</span>
            <strong>{run.goal}</strong><span>{states[run.status]}</span><time>{time.format(new Date(run.startedAt))}</time>
          </button></li>)}</ul>
      </section>
    </main>
    {draft && <Compose client={client} model={model} initial={draft === 'new' ? '' : draft.goal}
      chatId={draft === 'new' ? undefined : draft.chatId} onDismiss={() => setDraft(null)}
      onAccepted={id => { setDraft(null); setParams({ view: 'today', run: id }); void query.refetch() }} />}
  </>
}
