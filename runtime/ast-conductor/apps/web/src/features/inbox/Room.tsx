import { useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import type { RunView } from '@ast/contracts/service'
import { destination, readable, reading, stamp, states, type Reading } from './reading'
import { Paper } from './Paper'
import './desk.css'
import './reading.css'

interface Report {
  department: string
  owner: string
  progress: ReactNode
  decision?: ReactNode
  sheet?: ReactNode
  review?: ReactNode
  label?: string
}
export interface Workspace {
  name: string
  marker: ReactNode
  navigation: Record<string, string>
  secondary: Record<string, string>
  reports: Record<string, Report>
  priority: string | undefined
  page: ReactNode
}
interface Props {
  runs: readonly RunView[]
  ready: boolean
  accepted?: string | undefined
  compose(run?: RunView): void
  cancel?(id: string): void
  check?(): void
  settings?(): void
  menu?: ReactNode
  alerts?: ReactNode
  workspace?: Workspace
}
type Move = (view: string, run?: RunView) => void
const tabs = { today: '今日', tasks: '任务', results: '成果' }

function Header({ view, props, run }: { view: string; props: Props; run: RunView | undefined }) {
  const { workspace, menu, ready, compose } = props
  const items = workspace?.navigation ?? tabs
  return <header className="masthead"><div className="brand"><Link className="wordmark" to="/" aria-label="AST 首页">
    <svg width="30" height="30" viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M16 3 2 27h8l6-10 6 10h8L16 3Zm-7 12 7 12h6l-7-12M9 23h13" stroke="currentColor" strokeWidth="2.4" strokeLinejoin="round" /></svg>AST</Link>
    {workspace?.marker}</div>
    <nav aria-label="主导航">{Object.entries(items).map(([id, title]) => <Link key={id}
      to={{ pathname: '/', search: new URLSearchParams(destination(id, id in tabs ? run : undefined)).toString() }}
      aria-current={id === view ? 'page' : undefined}>{title}</Link>)}</nav>
    <div className="actions"><button className="outlined" disabled={!ready} onClick={() => compose()}><span aria-hidden="true">＋ </span>交办任务</button>{menu}</div>
  </header>
}

function RunActions({ run, props }: { run: RunView; props: Props }) {
  const invalid = run.error === 'AST_MODEL_CREDENTIAL'
  return <div className="run-actions">
    {run.status === 'failed' && <p role="alert">{invalid ? '请检查模型密钥（M01）' : '模型没有返回可用结果（M02）'}</p>}
    {run.status === 'interrupted' && <p>执行结果待核实，尚未重新提交。</p>}
    <div className="brief-actions">
      {run.status === 'running' ? props.cancel && <button className="outlined" onClick={() => props.cancel?.(run.runId)}>取消执行</button> :
        run.status === 'interrupted' ? props.check && <button onClick={props.check}>核对状态</button> :
          <button className="primary" onClick={() => props.compose(run)}>{readable(run) ? '继续交办' : '检查后重试'} <span aria-hidden="true">→</span></button>}
      {invalid && props.settings && <button onClick={props.settings}>模型设置</button>}
      {run.modelLabel && <small>{run.modelLabel}</small>}
    </div>
  </div>
}

function ThreadList({ data, workspace, move, compact = false }: {
  data: Reading; workspace: Workspace | undefined; move: Move; compact?: boolean
}) {
  const active = data.threads.filter(t => t.latest.status === 'running').length
  return <section className={compact ? 'thread-index' : 'progress'} aria-labelledby="list-heading"><div className="row">
    <h2 id="list-heading">{compact ? '任务' : workspace ? '团队进展' : '近期任务'}</h2>
    {!compact && <small>{active} 项执行中　·　{data.threads.filter(t => readable(t.latest)).length} 项可查看</small>}</div>
    {!data.threads.length && <p className="empty">还没有任务</p>}
    <ul>{data.threads.map(({ first, latest, history }) => {
      const report = workspace?.reports[latest.runId]
      return <li key={latest.chatId}><button className="task" data-state={latest.status}
        aria-pressed={latest.chatId === data.selected?.chatId} onClick={() => move('tasks', latest)}>
        <span className="mark" aria-hidden="true">{readable(latest) ? '✓' : latest.status === 'running' ? '◷' : '·'}</span>
        <strong>{first.goal}</strong><small>{report?.department ?? `${history.length} 轮`}</small>
        <span>{report?.label ?? states[latest.status]}</span><time>{stamp(latest)}</time>
      </button></li>
    })}</ul>
  </section>
}

interface ViewProps { data: Reading; props: Props; move: Move }
function Today({ data, props, move }: ViewProps) {
  const { selected, paper } = data
  const { workspace, ready } = props
  const report = selected && workspace?.reports[selected.runId]
  const special = paper && workspace?.reports[paper.runId]?.sheet
  return <><div className="spread"><section className="brief">
    {report?.decision ?? <><div className="byline" data-state={selected?.status}>
      <strong>{selected ? report?.label ?? states[selected.status] : workspace?.name ?? '个人工作空间'}</strong>
      {report && <span>{report.department}</span>}{selected && <time>{stamp(selected)}</time>}</div>
      <h1>{selected?.goal ?? (!ready ? '正在连接…' : <>今天，<br />想交办什么？</>)}</h1>
      {selected ? <><RunActions run={selected} props={props} />
        <button className="text-link details-link" onClick={() => move('tasks', selected)}>查看对话与进展</button></> :
        ready && <div className="brief-actions"><button className="primary" onClick={() => props.compose()}>开始第一件事 <span aria-hidden="true">→</span></button></div>}
    </>}
  </section>{special && !data.otherPaper ? special : <Paper data={data} open={run => move('results', run)} />}</div>
    {ready && <ThreadList data={data} workspace={workspace} move={move} />}</>
}

function Conversation({ data, props, move }: ViewProps) {
  const [expanded, setExpanded] = useState(true)
  const { selected, thread } = data
  if (!selected || !thread) return <NoItems title="还没有任务" props={props} />
  const report = props.workspace?.reports[selected.runId]
  return <div className="conversation-layout" data-expanded={expanded}>
    <ThreadList data={data} workspace={props.workspace} move={move} compact />
    <section className="transcript" aria-label="主对话">
      <div className="row"><small>{report?.owner ?? '任务负责人'} · {thread.history.length} 轮</small>
        <button className="text-link" aria-expanded={expanded} aria-controls="progress-panel" onClick={() => setExpanded(!expanded)}>{expanded ? '收起进展' : '展开进展'}</button></div>
      <h1>{thread.first.goal}</h1>
      {thread.history.map((run, i) => <article key={run.runId} className="turn" aria-current={selected.runId === run.runId ? 'true' : undefined}>
        <div className="row"><button className="turn-index" aria-pressed={selected.runId === run.runId} onClick={() => move('tasks', run)}>第 {i + 1} 轮 · {states[run.status]}</button><time>{stamp(run)}</time></div>
        {i > 0 && <p className="request">{run.goal}</p>}
        {run.text && <p className="answer">{run.text}</p>}
        {readable(run) && <button className="text-link" onClick={() => move('results', run)}>打开成果 ↗</button>}
      </article>)}
      <RunActions run={selected} props={props} />
    </section>
    <aside id="progress-panel" className="progress-panel" hidden={!expanded}><h2>执行进展</h2>
      {report?.progress ?? <ol>{thread.history.map(run => <li key={run.runId}><strong>{states[run.status]}</strong>
        <time>{stamp(run)}</time><p>{run.modelLabel}</p></li>)}</ol>}
    </aside>
  </div>
}

function NoItems({ title, props }: { title: string; props: Props }) {
  return <section className="no-items"><h1>{props.ready ? title : '正在连接…'}</h1>
    {props.ready && <button className="primary" onClick={() => props.compose()}>开始第一件事</button>}</section>
}

function Results({ data, props, move }: ViewProps) {
  if (!data.papers.length) return <NoItems title="还没有成果。" props={props} />
  const paper = data.paper ?? data.papers[0]!
  const report = data.paper ? props.workspace?.reports[paper.runId] : undefined
  return <><div className="page-heading"><h1>成果</h1><small>{data.papers.length} 份正文</small></div>
    {!data.paper && <p role="status">所选对话暂无成果，以下是其他对话的交付。</p>}
    <div className="result-layout"><section aria-label="成果记录"><ul>{data.papers.map(run =>
      <li key={run.runId}><button className="task" aria-pressed={paper.runId === run.runId} onClick={() => move('results', run)}>
        <strong>{run.goal}</strong><time>{stamp(run)}</time></button></li>)}</ul>
      {report?.review}
      <div className="brief-actions"><button className={report?.review ? 'text-link' : 'outlined'} onClick={() => move('tasks', data.selected)}>回到对话</button>
        {data.paper && <button className="text-link" onClick={() => props.compose(paper)}>继续交办</button>}</div></section>
      {report?.sheet ?? <Paper data={data.paper ? data : { ...data, paper, otherPaper: true }} open={run => move('results', run)} />}
    </div></>
}

export function Room(props: Props) {
  const [params, setParams] = useSearchParams()
  const view = params.get('view') || 'today'
  const run = params.get('run')
  const data = reading(props.runs, view, run, props.workspace?.priority)
  const move: Move = (page, item) => setParams(destination(page, item))
  const shared = { data, props, move }
  const workspace = props.workspace
  return <><Header view={view} props={props} run={workspace?.page ? undefined : data.selected} />
    <main className="desk">{props.alerts}
      {data.missing && run === props.accepted ? <section className="no-items" role="status"><h1>正在读取任务…</h1></section> :
        props.ready && data.missing ? <section className="no-items"><h1>找不到该记录</h1><Link to="/">返回今日</Link></section> :
        view === 'tasks' ? <Conversation {...shared} /> : view === 'results' ? <Results {...shared} /> :
          workspace?.page ?? <Today {...shared} />}
      {workspace && <nav className="workspace-tools" aria-label="工作空间管理">{Object.entries(workspace.secondary).map(([key, text]) =>
        <Link key={key} to={`/?view=${key}`} aria-current={view === key ? 'page' : undefined}>{text}</Link>)}</nav>}
    </main></>
}
