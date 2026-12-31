import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { MemberDirectory } from '@ast/contracts/service'
import type { Client } from '../../transport/client'
import './members.css'

type Member = MemberDirectory[number]
const explanation = {
  text: '当前负责人 · 可发起文本对话',
  'needs-model': '尚未配置模型，请在桌面端添加',
  'coordinator-only': '当前仅负责人可接收消息',
  specialist: '仅可由上级分派，当前未开放委派',
} satisfies Record<Member['availability'], string>
const groups = { all: '全部', role: '角色', specialist: '专家' }
const keyOf = (item: Member) => JSON.stringify([item.parent, item.id])

export function MemberBrowser({ client }: { client: Client }) {
  const directory = useQuery({ queryKey: ['members'], queryFn: ({ signal }) => client.members(signal) })
  if (directory.isError) return <section role="alert">无法读取成员目录（T04）
    <button className="text-link" onClick={() => void directory.refetch()}>重新加载</button></section>
  if (!directory.data) return <p role="status">正在读取成员…</p>
  return <Directory items={directory.data} />
}

function Directory({ items }: { items: MemberDirectory }) {
  const [search, setSearch] = useState('')
  const [group, setGroup] = useState<keyof typeof groups>('all')
  const [choice, setChoice] = useState('')
  const needle = search.trim().replace(/^@/, '').toLowerCase()
  const matches = items.filter(item =>
    (group === 'all' || (item.parent ? 'specialist' : 'role') === group) &&
    `${item.id} ${item.name} ${item.focus}`.toLowerCase().includes(needle))
  const selected = matches.find(item => keyOf(item) === choice) ?? matches[0]
  return <section className="member-browser" aria-label="团队成员">
    <div className="member-title"><h1>团队</h1><small>{items.filter(item => !item.parent).length} 个角色 · {items.filter(item => item.parent).length} 位专家</small></div>
    <div className="member-layout"><section className="member-index" aria-label="成员目录">
      <input type="search" aria-label="搜索成员" placeholder="按姓名、@角色或职责查找" value={search} onChange={e => setSearch(e.target.value)} />
      <div className="member-groups" role="group" aria-label="成员类型">
        {(Object.keys(groups) as (keyof typeof groups)[]).map(id => <button key={id}
          aria-pressed={group === id} onClick={() => setGroup(id)}>{groups[id]}</button>)}
        <small role="status">{matches.length} 项</small>
      </div>
      <ul>{matches.map(item => <li key={keyOf(item)}><button aria-pressed={item === selected} onClick={() => setChoice(keyOf(item))}>
        <strong>{item.name}</strong><small>@{item.id}</small></button></li>)}</ul>
    </section>
    {selected ? <article className="member-page" aria-live="polite">
      <p>{selected.parent ? `直属专家 · @${selected.parent}` : '组织角色'}</p>
      <h2>{selected.name}</h2><small>@{selected.id}</small>
      <p className="member-focus">{selected.focus}</p>
      <div className="member-access"><strong>当前可用性</strong><p>{explanation[selected.availability]}</p></div>
    </article> : <div className="member-page"><h2>没有匹配的成员</h2>
      <button className="text-link" onClick={() => { setSearch(''); setGroup('all') }}>查看全部成员</button></div>}
    </div>
  </section>
}
