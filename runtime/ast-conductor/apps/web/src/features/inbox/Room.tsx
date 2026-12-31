import { useEffect, useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import type { RunView } from '@ast/contracts/service'
import { destination, readable, reading, stamp, statusLabel, type Reading } from './reading'
import { Compose, createDraft, type Draft, type ComposerSource } from '../conversation/Compose'
import { Progress } from '../conversation/Progress'
import { MemberBrowser } from '../team/MemberBrowser'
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
  source: ComposerSource | undefined
  cancel?(id: string): void
  check?(): void
  settings?(): void
  menu?: ReactNode
  alerts?: ReactNode
  workspace?: Workspace
}
type Move = (view: string, run?: RunView) => void
const tabs = { today: '今日', tasks: '任务', team: '团队', results: '成果' }

function Header({ view, props, run, start }: { view: string; props: Props; run: RunView | undefined; start(): void }) {
  const { workspace, menu, ready } = props
  const items = workspace?.navigation ?? tabs
  return <header className="masthead"><div className="brand"><Link className="wordmark" to="/" aria-label="AST 首页">
    <svg width="30" height="30" viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M16 3 2 27h8l6-10 6 10h8L16 3Zm-7 12 7 12h6l-7-12M9 23h13" stroke="currentColor" strokeWidth="2.4" strokeLinejoin="round" /></svg>AST</Link>
    {workspace?.marker}</div>
    <nav aria-label="主导航">{Object.entries(items).map(([id, title]) => <Link key={id}
      to={{ pathname: '/', search: new URLSearchParams(destination(id, id in tabs ? run : undefined)).toString() }}
      aria-current={id === view ? 'page' : undefined}>{title}</Link>)}</nav>
    <div className="actions"><button className="outlined" disabled={!ready} onClick={start}><span aria-hidden="true">＋ </span>新对话</button>{menu}</div>
  </header>
}

function RunActions({ run, props, retry }: { run: RunView; props: Props; retry(run: RunView): void }) {
  const invalid = run.error === 'AST_MODEL_CREDENTIAL'
  if (run.status === 'succeeded') return null
  return <div className="run-actions">
    {run.status === 'failed' && <p role="alert">{invalid ? '请检查模型密钥（M01）' : '模型没有返回可用结果（M02）'}</p>}
    {run.status === 'interrupted' && <p>执行结果待核实，尚未重新提交。</p>}
    <div className="brief-actions">
      {run.status === 'running' ? props.cancel && <button className="outlined" onClick={() => props.cancel?.(run.runId)}>取消执行</button> :
        run.status === 'interrupted' ? props.check && <button onClick={props.check}>核对状态</button> :
          <button className="outlined" onClick={() => retry(run)}>检查后重试</button>}
      {invalid && props.settings && <button onClick={props.settings}>模型设置</button>}
    </div>
  </div>
}

function ThreadList({ data, workspace, move, compact = false }: {
  data: Reading; workspace: Workspace | undefined; move: Move; compact?: boolean
}) {
  const [filter, setFilter] = useState('')
  const active = data.threads.filter(t => t.latest.status === 'running').length
  const visible = data.threads.filter(t => t.history.some(r => r.goal.toLowerCase().includes(filter.trim().toLowerCase())))
  return <section className={compact ? 'thread-index' : 'progress'} aria-labelledby="list-heading"><div className="row">
    <h2 id="list-heading">{compact ? '任务' : workspace ? '团队进展' : '近期任务'}</h2>
    {!compact && <small>{active} 项执行中　·　{data.papers.length} 份成果</small>}</div>
    {compact && <input type="search" aria-label="搜索对话" placeholder="搜索对话" value={filter} onChange={e => setFilter(e.target.value)} />}
    {!visible.length && <p className="empty">{filter ? '没有匹配的对话' : '还没有任务'}</p>}
    <ul>{visible.map(({ first, latest, history }) => {
      const report = workspace?.reports[latest.runId]
      return <li key={latest.chatId}><button className="task" data-state={latest.status}
        aria-pressed={latest.chatId === data.selected?.chatId} onClick={() => move('tasks', latest)}>
        <span className="mark" aria-hidden="true">{readable(latest) ? '✓' : latest.status === 'running' ? '◷' : '·'}</span>
        <strong>{first.goal}</strong><small>{report?.department ?? `${history.length} 轮`}</small>
        <span>{report?.label ?? statusLabel(latest)}</span><time>{stamp(latest)}</time>
      </button></li>
    })}</ul>
  </section>
}

interface ViewProps { data: Reading; props: Props; move: Move; editor: ReactNode; retry(run: RunView): void }
function Today({ data, props, move, editor, retry }: ViewProps) {
  const { selected, paper } = data
  const { workspace, ready } = props
  const report = selected && workspace?.reports[selected.runId]
  const special = paper && workspace?.reports[paper.runId]?.sheet
  return <><div className="spread"><section className="brief">
    {report?.decision ?? <><div className="byline" data-state={selected?.status}>
      <strong>{selected ? report?.label ?? statusLabel(selected) : workspace?.name ?? '个人工作空间'}</strong>
      {report && <span>{report.department}</span>}{selected && <time>{stamp(selected)}</time>}</div>
      <h1>{selected?.goal ?? (!ready ? '正在连接…' : <>今天，<br />想聊点什么？</>)}</h1>
      {selected && <><RunActions run={selected} props={props} retry={retry} />
        <button className="text-link details-link" onClick={() => move('tasks', selected)}>查看对话与进展</button></>}
    </>}
  </section>{editor}{special && !data.otherPaper ? special : <Paper data={data} open={run => move('results', run)} />}</div>
    {ready && <ThreadList data={data} workspace={workspace} move={move} />}</>
}

function Conversation({ data, props, move, editor, retry }: ViewProps) {
  const [expanded, setExpanded] = useState(true)
  const { selected, thread } = data
  const report = selected && props.workspace?.reports[selected.runId]
  const current = thread?.latest
  useEffect(() => {
    if (!selected || !current || selected.runId !== current.runId) return
    const messages = document.querySelector('.transcript .messages')
    if (messages) messages.scrollTop = messages.scrollHeight
  }, [selected?.runId, current?.runId])
  return <div className="conversation-layout" data-expanded={expanded && !!selected}>
    <ThreadList data={data} workspace={props.workspace} move={move} compact />
    {!selected || !thread ? <section className="transcript new-thread" aria-label="主对话"><h1>新对话</h1>{editor}</section> : <>
    <section className="transcript" aria-label="主对话">
      <div className="row"><small>{report?.owner ?? selected.agent ?? '任务负责人'} · {thread.history.length} 轮</small>
        <button className="text-link" aria-expanded={expanded} aria-controls="progress-panel" onClick={() => setExpanded(!expanded)}>{expanded ? '收起进展' : '展开进展'}</button></div>
      <div className="messages" aria-label="消息记录" role="region" tabIndex={0}>
      <h1>{thread.first.goal}</h1>
      {thread.history.map((run, i) => <article key={run.runId} className="turn" aria-current={selected.runId === run.runId ? 'true' : undefined}>
        <div className="row"><button className="turn-index" aria-pressed={selected.runId === run.runId} onClick={() => move('tasks', run)}>第 {i + 1} 轮 · {statusLabel(run)}</button><time>{stamp(run)}</time></div>
        {i > 0 && <p className="request">{run.goal}</p>}
        {run.text && <p className="answer">{run.text}</p>}
        {readable(run) && <button className="text-link" onClick={() => move('results', run)}>打开成果 <span aria-hidden="true">↗</span></button>}
      </article>)}</div>
      <RunActions run={current?.status === 'running' ? current : selected} props={props} retry={retry} />
      {editor}
    </section>
    <aside id="progress-panel" className="progress-panel" hidden={!expanded}><h2>执行进展</h2>
      {report?.progress ?? (props.source?.client && <Progress key={selected.runId} client={props.source.client} run={selected} />)}
    </aside></>}
  </div>
}

function Results({ data, props, move }: ViewProps) {
  if (!data.papers.length) return <section className="no-items"><h1>{props.ready ? '还没有成果。' : '正在连接…'}</h1><Link to="/?view=tasks">查看对话</Link></section>
  const paper = data.paper ?? data.papers[0]!
  const report = data.paper ? props.workspace?.reports[paper.runId] : undefined
  return <><div className="page-heading"><h1>成果</h1><small>{data.papers.length} 份正文</small></div>
    {!data.paper && <p role="status">所选对话暂无成果，以下是其他对话的交付。</p>}
    <div className="result-layout"><section aria-label="成果记录"><ul>{data.papers.map(run =>
      <li key={run.runId}><button className="task" aria-pressed={paper.runId === run.runId} onClick={() => move('results', run)}>
        <strong>{run.goal}</strong><time>{stamp(run)}</time></button></li>)}</ul>
      {report?.review}
      <div className="brief-actions"><button className={report?.review ? 'text-link' : 'outlined'} onClick={() => move('tasks', data.selected)}>回到对话</button>
        {data.paper && <button className="text-link" onClick={() => move('tasks', paper)}>继续讨论这份成果</button>}</div></section>
      {report?.sheet ?? <Paper data={data.paper ? data : { ...data, paper, otherPaper: true }} open={run => move('results', run)} />}
    </div></>
}

export function Room(props: Props) {
  const [params, setParams] = useSearchParams()
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map())
  const [pending, setPending] = useState(false)
  const [elsewhere, setElsewhere] = useState<string>()
  const view = params.get('view') || 'today'
  const run = params.get('run')
  const { workspace, source } = props
  const items = reading(props.runs, view, run, workspace?.priority)
  const empty = view === 'tasks' && params.has('new')
  const data = empty ? { ...items, selected: undefined, thread: undefined } : items
  const target = view === 'tasks' ? data.selected : undefined
  const key = target?.chatId ?? ''
  const draft = drafts.get(key) ?? (source && createDraft(source, target))
  const move: Move = (page, item) => setParams(destination(page, item))
  function store(id: string, value: Draft | undefined) {
    setDrafts(before => {
      const next = new Map(before)
      if (value) next.set(id, value)
      else next.delete(id)
      return next
    })
  }
  function start() {
    if (!drafts.has('') && source) store('', createDraft(source))
    setParams({ view: 'tasks', new: '1' })
    requestAnimationFrame(() => document.getElementById('message')?.focus())
  }
  function retry(item: RunView) {
    if (source && !drafts.get(item.chatId)?.message) store(item.chatId, { ...createDraft(source, item),
      intent: item.intent ?? 'assignment', message: item.goal })
    move('tasks', item)
  }
  useEffect(() => {
    if (view === 'tasks' && empty) document.getElementById('message')?.focus()
  }, [empty, view])
  const active = workspace ? (data.thread?.latest.status === 'running' ? data.thread.latest : undefined) : props.runs.find(r => r.status === 'running')
  const editor = source && draft && <Compose key={key} source={source} draft={draft} run={target} active={active}
    replace={value => store(key, value)} pending={pending} setPending={setPending}
    accepted={(id, here) => here ? setParams({ view: 'tasks', run: id }) : setElsewhere(id)} />
  const shared = { data, props, move, editor, retry }
  return <><Header view={view} props={props} start={start} run={workspace?.page ? undefined : data.selected} />
    <main className="desk">{props.alerts}
      {elsewhere && elsewhere !== run && <Link className="text-link" to={`/?view=tasks&run=${encodeURIComponent(elsewhere)}`}
        onClick={() => setElsewhere(undefined)}>查看刚受理的对话</Link>}
      {data.missing && run === props.accepted ? <section className="no-items" role="status"><h1>正在读取任务…</h1></section> :
        props.ready && data.missing ? <section className="no-items"><h1>找不到该记录</h1><Link to="/">返回今日</Link></section> :
        view === 'team' && !workspace ? (source?.client ? <MemberBrowser client={source.client} /> : <p role="status">正在连接…</p>) :
        view === 'tasks' ? <Conversation {...shared} /> : view === 'results' ? <Results {...shared} /> :
          workspace?.page ?? <Today {...shared} />}
      {workspace && <nav className="workspace-tools" aria-label="工作空间管理">{Object.entries(workspace.secondary).map(([id, text]) =>
        <Link key={id} to={`/?view=${id}`} aria-current={view === id ? 'page' : undefined}>{text}</Link>)}</nav>}
    </main></>
}
