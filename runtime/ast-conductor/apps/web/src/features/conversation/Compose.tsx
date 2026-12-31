import { useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { ModelCatalog, RunView, TurnIntent } from '@ast/contracts/service'
import { ApiError, type Client } from '../../transport/client'
import './compose.css'

export interface Draft {
  key: string
  message: string
  intent: TurnIntent
  selection: string | null
  revision: string
  contextRunId: string | undefined
  project: string
  assignee: string
}
type Update = (change: Partial<Draft>) => void
export interface ComposerSource {
  catalog: ModelCatalog
  client?: Client
  refresh?(): Promise<ModelCatalog | undefined>
  simulate?(draft: Draft, model: string, parent?: RunView): string
  supplement?(run: RunView, message: string): void
  save?(draft: Draft, model: string): void
  assignment?(draft: Draft, update: Update): ReactNode
  project?(run?: RunView): string
  onAccepted?(id: string): void
}
export function createDraft(source: ComposerSource, run?: RunView): Draft {
  return { key: crypto.randomUUID(), message: '', intent: 'chat', selection: run?.selection ?? null,
    revision: source.catalog.revision, contextRunId: run?.contextReady ? run.runId : undefined,
    project: source.project?.(run) ?? '临时对话', assignee: '自动组队' }
}

function pickerError(cause: unknown) {
  if (!(cause instanceof ApiError)) return '未确认接收，请检查连接（W01）'
  const reason = cause.code === 'AST_CONTEXT_UNAVAILABLE' ? '无法引用此前内容，请取消引用后重试' :
    cause.code === 'AST_MODEL_STALE' ? '配置已更新，请重新选择模型' :
    cause.status === 413 ? '内容过长，请分段交办' : cause.status === 422 ? '请选择可用模型' :
    cause.status === 409 ? '请先检查已有任务的进度' : '未确认接收，请检查连接'
  return `${reason}（${cause.id}）`
}

interface Props {
  source: ComposerSource
  run?: RunView | undefined
  active?: RunView | undefined
  draft: Draft
  replace(next: Draft | undefined): void
  accepted(id: string, here: boolean): void
  pending: boolean
  setPending(value: boolean): void
}

export function Compose({ source, run, active, draft, replace, accepted, pending, setPending }: Props) {
  const { catalog, client } = source
  const opener = useRef<HTMLButtonElement>(null)
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const model = catalog.choices.find(c => c.ref === (draft.selection ?? catalog.defaultRef))
  const changed = draft.revision !== catalog.revision
  const label = !model || changed ? '选择模型' : `${model.provider} · ${model.model}`
  const filtered = catalog.choices.filter(c => `${c.provider} ${c.model}`.toLowerCase().includes(search.trim().toLowerCase()))
  const desktop = client && window.astDesktop
  const append = active && run?.runId === active.runId && source.supplement
  const blocked = !!active && !append
  const disabled = pending || open || blocked || !draft.message.trim() || (!append && (changed || !model))
  function update(change: Partial<Draft>) {
    replace({ ...draft, ...change, key: crypto.randomUUID() })
    setError('')
  }
  function closePicker() {
    setOpen(false)
    setSearch('')
    opener.current?.focus()
  }
  function choose(value: string | null, revision = catalog.revision) {
    if (value !== draft.selection || revision !== draft.revision) update({ selection: value, revision })
    closePicker()
  }
  async function configure(add: boolean) {
    if (!desktop || !source.refresh) return
    closePicker()
    setPending(true)
    try {
      const selected = await desktop.settings(add)
      const latest = await source.refresh()
      if (!latest) throw new Error('refresh failed')
      if (add && selected) choose(selected, latest.revision)
    } catch { setError('无法打开模型设置，请重试（D03）') }
    finally { setPending(false) }
  }
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (disabled) return
    if (active && append) { append(active, draft.message); replace(undefined); return }
    const origin = location.hash
    setPending(true)
    try {
      const id = client ? (await client.submit(draft.message, draft.key, draft, run?.chatId)).runId : source.simulate?.(draft, label, run)
      if (!id) throw new Error('missing ticket')
      replace(undefined)
      source.onAccepted?.(id)
      accepted(id, location.hash === origin)
    } catch (cause) {
      setError(pickerError(cause))
      if (cause instanceof ApiError && cause.code === 'AST_MODEL_STALE') {
        try { await source.refresh?.() } catch { setError('模型列表未更新，请重新连接（W02）') }
      }
    } finally { setPending(false) }
  }
  return <form className="compose" aria-label="对话输入" onSubmit={submit} onKeyDown={event => {
    if (event.key === 'Escape' && open) { event.preventDefault(); closePicker() }
  }}>
    <div className="composer-bar">
      {!append && <div role="group" aria-label="发送方式">{(['chat','assignment'] as const).map(mode =>
        <button key={mode} disabled={pending} type="button" aria-pressed={draft.intent === mode}
          onClick={() => update({ intent: mode })}>{mode === 'chat' ? '对话' : '交办'}</button>)}</div>}
      <small>{append ? '补充给当前负责人' : client ? '负责人 · 仅文本' : '示例空间 · 不调用模型'}</small>
    </div>
    {draft.intent === 'assignment' && !append && source.assignment?.(draft, update)}
    {!append && (run?.contextReady || draft.contextRunId) && <label className="context-chip">
      <input type="checkbox" disabled={pending} checked={!!draft.contextRunId}
        onChange={e => update({ contextRunId: e.target.checked ? run?.runId : undefined })} />
      {draft.contextRunId && draft.contextRunId !== run?.runId ? '引用起草时选中的上文' : '带上文 · 最多 6 轮'}</label>}
    <textarea id="message" aria-label="任务内容" required disabled={pending} rows={2}
      placeholder={append ? '补充本轮要求…' : draft.intent === 'chat' ? '和 AST 说点什么…' : '描述目标和期望的成果…'}
      value={draft.message} onFocus={() => { setOpen(false); setSearch('') }}
      onKeyDown={e => {
        if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
        e.preventDefault()
        e.currentTarget.form?.requestSubmit()
      }} onChange={e => update({ message: e.target.value })} />
    {error && <p role="alert">{error}</p>}
    {blocked && <p role="status">已有任务正在执行，结束后可手动发送。</p>}
    {!error && changed && <p role="alert">配置已更新，请重新选择模型（M06）</p>}
    {!changed && !model && draft.selection && <p role="alert">原模型不可用，请重新选择（M02）</p>}
    <div className="model-actions">
      {!append && <button type="button" ref={opener} disabled={pending} className="selector" aria-expanded={open}
        aria-label={model && !changed ? `选择模型，${label}` : '选择模型'} onClick={() => open ? closePicker() : setOpen(true)}>
        <span>{label}</span><span aria-hidden="true">⌄</span></button>}
      {source.save && !append && draft.intent === 'assignment' && <button type="button" disabled={disabled}
        onClick={() => { source.save?.(draft, label); replace(undefined) }}>保存示例草稿</button>}
      <button className="primary" disabled={disabled}>{pending ? '请稍候…' : append ? '补充本轮' : draft.intent === 'chat' ? '发送' : '开始执行'}</button>
      {open && !append && <section className="model-menu" aria-label="选择模型">
        {!!catalog.choices.length && <input autoFocus type="search" aria-label="搜索模型" placeholder="搜索模型" value={search}
          onChange={event => setSearch(event.target.value)} />}
        <div className="model-options">
          {catalog.defaultRef && !search && <button type="button" aria-pressed={draft.selection === null}
            onClick={() => choose(null)}>跟随默认<small>{catalog.choices.find(c => c.ref === catalog.defaultRef)?.model}</small></button>}
          {[...new Set(filtered.map(c => c.provider))].map(provider => <section key={provider}>
            <h3>{provider}</h3>{filtered.filter(c => c.provider === provider).map(c =>
              <button type="button" key={c.ref} aria-pressed={draft.selection === c.ref} onClick={() => choose(c.ref)}>
                <span>{c.model}</span>{c.ref === catalog.defaultRef && <small>默认</small>}
              </button>)}
          </section>)}
          {search && !filtered.length && <p>没有匹配的模型</p>}
        </div>
        {desktop ? <div className="configure">
          <button type="button" onClick={() => void configure(true)}><span aria-hidden="true">＋ </span>添加模型</button>
          <button type="button" onClick={() => void configure(false)}>管理模型</button>
        </div> : !catalog.choices.length && <p>请在桌面端添加模型</p>}
      </section>}
    </div>
  </form>
}
