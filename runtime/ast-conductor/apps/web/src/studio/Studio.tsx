import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import type { RunView } from '@ast/contracts/service'
import { Room, type Workspace } from '../features/inbox/Room'
import type { Draft, ComposerSource } from '../features/conversation/Compose'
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
  const [samples, setSamples] = useState<RunView[]>(runs)
  const [notes, setNotes] = useState<Record<string, string[]>>({})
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
  function simulate(draft: Draft, model: string, parent?: RunView) {
    const runId = crypto.randomUUID()
    const chat = draft.intent === 'chat'
    const item: RunView = { runId, chatId: parent?.chatId ?? crypto.randomUUID(), startedAt: new Date().toISOString(),
      goal: draft.message, intent: draft.intent, agent: chat ? '负责人' : draft.assignee,
      modelLabel: model, selection: draft.selection, status: chat ? 'succeeded' : 'running', receiptStatus: null,
      text: chat ? '示例回复：先明确交付目标，再决定是否交给团队处理。' : '' }
    setSamples(old => [item, ...old])
    const project = book.projects.indexOf(draft.project)
    if (project >= 0) book.setAssigned({ ...book.assigned, [runId]: project })
    return runId
  }
  function finish(id: string, cancelled: boolean) {
    setSamples(old => old.map(r => r.runId !== id || r.status !== 'running' ? r : { ...r,
      status: cancelled ? 'cancelled' : 'succeeded', text: cancelled ? '' : '示例草稿：整理需求，核对来源，准备下一轮跟进。' }))
  }
  const examples = Object.fromEntries(samples.filter(r => !reports[r.runId] || r.status === 'running' || notes[r.runId]).map(r => [r.runId, {
    department: book.projects[book.assigned[r.runId] ?? -1] ?? '临时对话', owner: r.agent ?? reports[r.runId]?.owner ?? '负责人',
    progress: <>{reports[r.runId]?.progress}<p>协作演练 · {r.agent ?? reports[r.runId]?.owner}</p><ol><li>示例已受理</li>
      {(notes[r.runId] ?? []).map((text, i) => <li key={i}>补充：{text}</li>)}</ol>
      {r.status === 'running' && <button className="outlined" onClick={() => finish(r.runId, false)}>演练完成</button>}</>,
  }]))
  const source: ComposerSource = {
    catalog: { ...catalog, defaultRef: book.defaults }, simulate,
    supplement: (run, message) => setNotes(old => ({ ...old, [run.runId]: [...(old[run.runId] ?? []),message] })),
    project: run => book.projects[run ? book.assigned[run.runId] ?? -1 : view === 'projects' ? Number(params.get('item')) : -1] ?? '临时对话',
    save: ({ message: title, project, assignee }, model) => {
      book.setDrafts([...book.drafts, { title, model, project, assignee }]); setParams({ view: 'service' })
    },
    assignment: (draft, update) => <div className="assignment">
      <label>归属项目<select value={draft.project} onChange={e => update({ project: e.target.value })}>
        <option>临时对话</option>{book.projects.map(name => <option key={name}>{name}</option>)}
      </select></label>
      <label>交给谁<select value={draft.assignee} onChange={e => update({ assignee: e.target.value })}>
        <option>自动组队</option><optgroup label="指定角色">{people.map(p => <option key={p.name}>{p.name}</option>)}</optgroup>
        {!!book.teams.length && <optgroup label="已保存团队">{book.teams.map(t => <option key={t}>{t}</option>)}</optgroup>}
      </select></label>
    </div>,
  }
  return <><Room runs={samples} workspace={{ ...workspace, reports: { ...reports, ...examples } }} ready menu={menu} source={source}
    cancel={id => finish(id, true)} />
    {dialog && !decision?.returned && <ReviewDialog kind={dialog} audience={audience} close={() => show(undefined)}
      decide={value => {
        const next = value === 'returned' ? { choice: decision?.choice, returned: true } : { choice: value, returned: false }
        setDecisions({ ...decisions, [audience]: next })
        show(undefined)
      }} />}
  </>
}
