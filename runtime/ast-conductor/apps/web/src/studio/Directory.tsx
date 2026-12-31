import { useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import { departments, people, runs, runDepartments, sources, catalog } from './examples'
import { Overlay } from './Signing'

const abilities = [
  { title: '商机筛选', kind: 'Skill', state: '可调用', scope: '读取指定需求摘录，草拟匹配意见。' },
  { title: '提案撰写', kind: 'Skill', state: '可调用', scope: '生成草稿，不发送邮件。' },
  { title: '选题策划', kind: 'Skill', state: '可调用', scope: '只使用已授权的选题资料。' },
  { title: '脚本撰写', kind: 'Skill', state: '可调用', scope: '只输出文稿，不发布作品。' },
  { title: '知识库检索', kind: 'MCP', state: '缺少依赖', scope: '未连接知识库服务。' },
  { title: '电脑操作', kind: 'cua-driver', state: '未授权', scope: '限指定窗口；不能操作审批或授权界面。' },
]
export const primary = { today: '今日', projects: '项目', team: '团队', knowledge: '知识库', tasks: '任务', results: '成果' }
export const secondary = { abilities: '能力中心', departments: '事业部', control: '电脑操作', service: '服务与通知', models: '模型设置' }
const views = { ...primary, ...secondary }
export function useDirectory() {
  const [projects, setProjects] = useState<string[]>(departments.map(d => d.project))
  const [assigned, setAssigned] = useState<Record<string, number>>(runDepartments)
  const [bindings, setBindings] = useState<readonly (readonly string[])[]>(people.map(person => person.skills))
  const [access, setAccess] = useState(sources.map(() => true))
  const [paused, setPaused] = useState(departments.map(() => false))
  const [defaults, setDefaults] = useState(catalog.defaultRef)
  const [follow, setFollow] = useState('待核实匹配')
  const [teams, setTeams] = useState<string[]>([])
  const [taken, setTaken] = useState(false)
  const [read, setRead] = useState(false)
  const [drafts, setDrafts] = useState<{ title: string; model: string; assignee: string; project: string }[]>([])
  return { projects, setProjects, assigned, setAssigned, bindings, setBindings, access, setAccess, paused, setPaused,
    defaults, setDefaults, follow, setFollow, teams, setTeams, taken, setTaken, read, setRead, drafts, setDrafts }
}
type Book = ReturnType<typeof useDirectory>

export function jump(view: string, index: number) { return `/?view=${view}&item=${index}` }
function Register({ title, entries, index, children, action, view }: {
  title: string; entries: readonly string[]; index: number; children: ReactNode; action?: ReactNode; view: string
}) {
  return <><div className="page-heading"><h1>{title}</h1>{action}</div>
    <div className="register"><nav aria-label={`${title}列表`}>{entries.map((entry, i) =>
      <Link to={jump(view, i)} key={entry} aria-current={index === i ? 'page' : undefined}>{entry}<span aria-hidden="true">↗</span></Link>)}</nav>
      <section className="folio"><h2>{entries[index]}</h2>{children}</section></div></>
}

function FollowUp({ book, index }: { book: Book; index: number }) {
  const [open, setOpen] = useState(false)
  const sales = index === 0
  const close = () => setOpen(false)
  const label = sales ? '更新跟进' : '查看复盘'
  return <><div className="index-line"><strong>{sales ? book.follow : '第 04 期 · 内容复盘'}</strong>
    <button className="outlined" onClick={() => setOpen(true)}>{label}</button></div>
    {open && <Overlay title={label} close={close}>
      {sales ? <><p>跟进状态仅记录内部判断，不会发送邮件。</p>
        {['待核实匹配','等待补充需求','准备提案','暂缓跟进'].map(value => <button key={value} className="index-line"
          aria-pressed={value === book.follow} onClick={() => { book.setFollow(value); close() }}>{value}{book.follow === value && <span>✓</span>}</button>)}</> :
        <><p>{book.access[index] ? sources[1].text : '复盘来源已撤权。'}</p>
          <h3>下轮调整</h3><p>首镜直接展示询价单的处理结果，第二镜再解释团队分工。重点对比前五秒留存。</p>
          <Link className="text-link" to="/?view=results&run=video">打开分镜草案</Link></>}
    </Overlay>}
  </>
}

function Projects({ book, index }: { book: Book; index: number }) {
  const [, setParams] = useSearchParams()
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [editing, setEditing] = useState(false)
  const dept = departments[index]
  const items = runs.filter(r => book.assigned[r.runId] === index)
  const duplicate = book.projects.includes(name.trim())
  return <Register entries={book.projects} view="projects" title="项目" index={index}
    action={<button className="outlined" onClick={() => setAdding(true)}>新建项目</button>}>
    <p className="meta">{dept ? `${dept.name} · ${dept.owner}` : '个人项目 · 主动建议'}</p>
    {dept && <><p>{dept.goal}</p><h3>交付与跟进</h3><p>{dept.outcome}</p><p>{dept.risk}</p>
      <FollowUp key={index} index={index} book={book} />
      <Link className="text-link" to={jump('knowledge', index)}>核对来源 · {dept.source}</Link></>}
    <h3>项目任务</h3>
    {!items.length && <p className="meta">尚未归入任务</p>}
    {items.map(item => <Link className="index-line" key={item.runId} to={`/?view=tasks&run=${item.runId}`}>{item.goal}<span>→</span></Link>)}
    <button className="outlined" onClick={() => setEditing(true)}>归入任务</button>
    {editing && <Overlay title="选择要归入的任务" close={() => setEditing(false)}>
      {runs.map(run => <button className="index-line" key={run.runId} disabled={book.assigned[run.runId] === index}
        onClick={() => { book.setAssigned({ ...book.assigned, [run.runId]: index }); setEditing(false) }}>
        {run.goal}<small>{book.assigned[run.runId] === index ? '已归入' : '移至此项目'}</small></button>)}
    </Overlay>}
    {adding && <Overlay title="新建项目" close={() => setAdding(false)}>
      <form onSubmit={event => {
        event.preventDefault()
        if (!name.trim() || duplicate) return
        book.setProjects([...book.projects, name.trim()]); setAdding(false); setName('')
        setParams({ view: 'projects', item: String(book.projects.length) })
      }}><label>项目名称<input required maxLength={60} value={name} onChange={e => setName(e.target.value)} /></label>
        {duplicate && <p role="alert">项目已存在，请更换名称（J01）</p>}
        <button disabled={!name.trim() || duplicate} className="primary">创建项目</button></form>
    </Overlay>}
  </Register>
}

function Team({ book, index }: { book: Book; index: number }) {
  const person = people[index]!
  const [members, setMembers] = useState<string[]>([])
  const name = members.join('、')
  return <Register view="team" title="团队" entries={people.map(p => p.name)} index={index}>
    <p className="meta">{departments[person.dept].name}</p><p>{person.job}</p>
    <h3>已绑定能力</h3>
    {book.bindings[index]!.map(skill => <Link key={skill} className="index-line" to={jump('abilities', abilities.findIndex(a => a.title === skill))}>{skill} <span>→</span></Link>)}
    <Link className="text-link" to={jump('abilities', 0)}>管理成员能力</Link>
    <h3>组建团队</h3><div className="members">{people.map(p => <label key={p.name}>
      <input type="checkbox" checked={members.includes(p.name)} onChange={e => setMembers(e.target.checked
        ? [...members,p.name] : members.filter(v => v !== p.name))} />{p.name}</label>)}</div>
    <button className="outlined" disabled={!name || book.teams.includes(name)} onClick={() => book.setTeams([...book.teams, name])}>保存团队</button>
    {book.teams.map(team => <button className="index-line" key={team} onClick={() => setMembers(team.split('、'))}>{team}<small>复用组合</small></button>)}
  </Register>
}

function Bindings({ book, index }: { book: Book; index: number }) {
  const [confirm, setConfirm] = useState<number>()
  const skill = abilities[index]!
  const blocked = skill.state !== '可调用'
  const bound = (i: number) => book.bindings[i]!.includes(skill.title)
  function change(i: number) {
    const current = book.bindings[i]!
    book.setBindings(book.bindings.map((v,j) => j !== i ? v : bound(i) ? current.filter(s => s !== skill.title) : [...current,skill.title]))
    setConfirm(undefined)
  }
  return <Register view="abilities" title="能力中心" index={index} entries={abilities.map(s => s.title)}>
    <p className="meta">{skill.kind} · 已收录 · {blocked ? skill.state : '依赖可用'}</p><p>{skill.scope}</p>
    <h3>成员绑定</h3>{people.map((p,i) => <div className="index-line" key={p.name}>
      <Link to={jump('team',i)}>{p.name}</Link>{blocked ? <small>{skill.state}</small> :
        <button className="text-link" onClick={() => setConfirm(i)}>{bound(i) ? '已绑定 · 解除' : '未绑定 · 绑定'}</button>}</div>)}
    {skill.kind === 'cua-driver' && <Link className="text-link" to="/?view=control">查看操作范围</Link>}
    {confirm !== undefined && <Overlay title="核对绑定" close={() => setConfirm(undefined)}>
      <p>{people[confirm]!.name} · {skill.title}</p><p>{skill.scope}</p>
      <button className="primary" onClick={() => change(confirm)}>{bound(confirm) ? '确认解除' : '确认绑定'}</button></Overlay>}
  </Register>
}

export function Directory({ book, view }: { book: Book; view: string }) {
  const [params] = useSearchParams()
  const item = Number(params.get('item'))
  const valid = (length: number) => Number.isInteger(item) && item >= 0 && item < length ? item : 0
  if (view === 'projects') return <Projects book={book} index={valid(book.projects.length)} />
  if (view === 'team') return <Team book={book} index={valid(people.length)} />
  if (view === 'abilities') return <Bindings key={item} book={book} index={valid(abilities.length)} />
  if (view === 'knowledge') {
    const index = valid(sources.length)
    const source = sources[index]!
    return <Register view={view} title={views[view]} index={index} entries={sources.map(s => s.title)}>
      <p className="meta">{source.type}</p><p>{book.access[index] ? source.text : '本次演练已撤销访问。'}</p>
      <h3>访问范围</h3><p>{source.role} · {source.scope}</p>
      <button className="outlined" onClick={() => book.setAccess(book.access.map((v,i) => i === index ? !v : v))}>{book.access[index] ? '撤销示例授权' : '恢复示例授权'}</button>
    </Register>
  }
  if (view === 'departments') {
    const index = valid(departments.length)
    const dept = departments[index]!
    return <Register view={view} title={views[view]} index={index} entries={departments.map(d => d.name)}>
      <p className="meta">{dept.owner} · {book.paused[index] ? '已暂停' : '计划中'}</p><p>{dept.goal}</p>
      <h3>经营计划</h3><p>{dept.cadence} · {dept.project}</p>
      <p>本月示例预算 ¥{dept.budget}，已用 ¥{dept.used}，剩余 ¥{dept.budget - dept.used}。</p>
      <div className="brief-actions"><button className="outlined" onClick={() => book.setPaused(book.paused.map((v,i) => i === index ? !v : v))}>{book.paused[index] ? '恢复计划' : '暂停计划'}</button>
        <Link to={jump('projects',index)} className="text-link">查看项目</Link></div>
    </Register>
  }
  if (view === 'models') return <Register view={view} title={views[view]} index={0} entries={['示例模型']}>
    <p className="meta">仅本次演练 · 不接收密钥</p>{catalog.choices.map(c => <div key={c.ref} className="index-line">{c.model}
      {book.defaults === c.ref ? <small>全局默认</small> : <button className="text-link" onClick={() => book.setDefaults(c.ref)}>设为默认</button>}</div>)}</Register>
  if (view === 'control') return <Register view={view} title={views[view]} index={0} entries={['隔离编辑器 · 草稿 A']}>
    <p className="meta">接管演练 · 无设备连接</p><h3>{book.taken ? '已接管' : '等待人工接管'}</h3>
    <p>{book.taken ? '已停止后续输入。最后一步仍需核对。' : '仅草稿 A 在示例范围内。草稿 B 不可访问。'}</p>
    <button className="primary" onClick={() => book.setTaken(!book.taken)}>{book.taken ? '重置演练' : '演练接管'}</button></Register>
  return <Register view="service" title="服务与通知" index={0} entries={['示例空间']}>
    <p className="meta">离线演练 · 无真实服务连接</p><h3>通知</h3>
    <Link className="index-line" to="/?view=results&run=video">短视频选题已就绪 <small>{book.read ? '已读' : '未读'}</small></Link>
    <button className="text-link" disabled={book.read} onClick={() => book.setRead(true)}>{book.read ? '已全部阅读' : '全部标为已读'}</button>
    <h3>交办草稿</h3>{book.drafts.length ? book.drafts.map((d,i) => <div key={i} className="index-line"><span>{d.title}</span><small>{d.project} · {d.assignee} · {d.model}</small></div>) : <p>暂无草稿</p>}
  </Register>
}
