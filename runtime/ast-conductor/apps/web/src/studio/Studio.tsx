import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import type { RunView } from '@ast/contracts/service'
import { Room, type Workspace } from '../features/inbox/Room'
import { Compose } from '../features/conversation/Compose'
import { Directory, jump, primary, secondary, useDirectory } from './Directory'
import { Letter, Question, ReviewDialog, type Decision, type SigningDialog } from './Signing'
import { catalog, departments, people, runDepartments, runs } from './examples'
import './studio.css'

export function Studio() {
  const [params, setParams] = useSearchParams()
  const view = params.get('view') ?? 'today'
  const book = useDirectory()
  const [audience, chooseAudience] = useState(0)
  const [decisions, setDecisions] = useState<Record<number, Decision>>({})
  const [dialog, show] = useState<SigningDialog>()
  const [previous, setPrevious] = useState(false)
  const [project, setProject] = useState('临时对话')
  const [assignee, setAssignee] = useState('自动组队')
  const [draft, compose] = useState<RunView | 'new'>()
  const current = draft === 'new' ? undefined : draft
  const decision = decisions[audience]
  const selectedRun = params.get('run')
  useEffect(() => { window.scrollTo(0, 0); setPrevious(false) }, [view, selectedRun])
  const signing = {
    decision: <Question audience={audience} decision={decision} show={show} />,
    sheet: <Letter audience={audience} choose={i => { chooseAudience(i); setPrevious(false) }} decision={decision} previous={previous} />,
    label: decision?.returned ? '待修改' : '可审阅',
    review: <div className="version-actions"><button className={previous ? 'primary' : 'text-link'} onClick={() => setPrevious(!previous)}>{previous ? '返回当前版' : '查看上一版'}</button>
      {!previous && !decision?.returned && <button className="primary" onClick={() => show('review')}>查看复核意见</button>}</div>,
  }
  const reports = Object.fromEntries(runs.map(run => {
    const deptId = runDepartments[run.runId]!
    const dept = departments[deptId]!
    const project = book.assigned[run.runId]!
    const progress = <><ol>{people.filter(p => p.dept === deptId).map(person =>
      <li key={person.name}><strong>{person.name}</strong><p>{person.job}</p></li>)}</ol>
      <Link className="index-line" to={jump('projects', project)}>{book.projects[project]} ↗</Link>
      <Link className="text-link" to={jump('knowledge', deptId)}>来源与授权</Link></>
    return [run.runId, { department: dept.name, owner: dept.owner, progress, ...(run.runId === 'letter' ? signing : {}) }]
  }))
  const extra = ['today','tasks','results'].includes(view) ? null : <Directory view={view} book={book} />
  const workspace: Workspace = { name: '示例空间', marker: <span className="sample-badge">示例空间</span>, navigation: primary,
    secondary, reports, priority: 'letter', page: extra }
  const menu = <details key={view} className="account"><summary>我</summary><div className="menu">
    <small>示例空间 · 刷新后重置</small>
    {Object.entries(secondary).map(([key,title]) => <Link to={jump(key, 0)} key={key}>{title}</Link>)}
  </div></details>
  function startDraft(run?: RunView) {
    const projectId = run ? book.assigned[run.runId] : view === 'projects' ? Number(params.get('item')) : undefined
    setProject(projectId === undefined ? '临时对话' : book.projects[projectId] ?? '临时对话')
    setAssignee('自动组队')
    compose(run ?? 'new')
  }
  return <><Room runs={runs} workspace={workspace} ready menu={menu} compose={startDraft} />
    {dialog && !decision?.returned && <ReviewDialog kind={dialog} audience={audience} close={() => show(undefined)}
      decide={value => {
        const next = value === 'returned' ? { choice: decision?.choice, returned: true } : { choice: value, returned: false }
        setDecisions({ ...decisions, [audience]: next })
        show(undefined)
      }} />}
    {draft && <Compose catalog={{ ...catalog, defaultRef: book.defaults }} initial="" chatId={current?.chatId} selection={null}
      assignment={<div className="assignment">
        <label>归属项目<select value={project} onChange={e => setProject(e.target.value)}>
          <option>临时对话</option>{book.projects.map(name => <option key={name}>{name}</option>)}
        </select></label>
        <label>交给谁<select value={assignee} onChange={e => setAssignee(e.target.value)}>
          <option>自动组队</option><optgroup label="指定角色">{people.map(p => <option key={p.name}>{p.name}</option>)}</optgroup>
          {!!book.teams.length && <optgroup label="已保存团队">{book.teams.map(t => <option key={t}>{t}</option>)}</optgroup>}
        </select></label>
      </div>}
      onDismiss={() => compose(undefined)} saveDraft={(title, model) => {
        book.setDrafts([...book.drafts, { title, model, project, assignee }]); compose(undefined); setParams({ view: 'service' })
      }} />}
  </>
}
