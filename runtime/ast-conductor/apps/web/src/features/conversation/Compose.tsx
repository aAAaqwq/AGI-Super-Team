import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import type { ModelCatalog } from '@ast/contracts/service'
import { ApiError, type Client } from '../../transport/client'
import './compose.css'

interface Common {
  catalog: ModelCatalog
  initial: string
  chatId?: string | undefined
  reference?: string | undefined
  selection: string | null
  onDismiss(): void
}
type Props = Common & ({
  client: Client
  refresh(): Promise<ModelCatalog | undefined>
  onAccepted(id: string): void
} | { saveDraft(message: string, model: string): void; assignment?: import('react').ReactNode })

function pickerError(cause: unknown) {
  if (!(cause instanceof ApiError)) return '未确认接收，请检查连接（W01）'
  const reason = cause.code === 'AST_MODEL_STALE' ? '配置已更新，请重新选择模型' :
    cause.status === 413 ? '内容过长，请分段交办' : cause.status === 422 ? '请选择可用模型' :
    cause.status === 409 ? '请先检查已有任务的进度' : '未确认接收，请检查连接'
  return `${reason}（${cause.id}）`
}

export function Compose(props: Props) {
  const { catalog, initial, chatId, selection, onDismiss } = props
  const dialog = useRef<HTMLDialogElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const key = useRef(crypto.randomUUID())
  const [message, setMessage] = useState(initial)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [choice, setChoice] = useState({ selection, revision: catalog.revision })
  const active = catalog.choices.find(c => c.ref === (choice.selection ?? catalog.defaultRef))
  const changed = choice.revision !== catalog.revision
  const label = !active || changed ? '选择模型' : `${active.provider} · ${active.model}`
  const filtered = catalog.choices.filter(c => `${c.provider} ${c.model}`.toLowerCase().includes(search.trim().toLowerCase()))
  const desktop = 'client' in props && window.astDesktop
  useLayoutEffect(() => {
    const element = dialog.current
    const trigger = document.activeElement
    element?.showModal()
    editor.current?.focus()
    return () => {
      element?.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus()
    }
  }, [])
  function closePicker() {
    setOpen(false)
    setSearch('')
    opener.current?.focus()
  }
  function choose(value: string | null, revision = catalog.revision) {
    if (value !== choice.selection || revision !== choice.revision) key.current = crypto.randomUUID()
    setChoice({ selection: value, revision })
    setError('')
    closePicker()
  }
  async function configure(add: boolean) {
    if (!desktop || !('client' in props)) return
    closePicker()
    setPending(true)
    try {
      const selected = await desktop.settings(add)
      const latest = await props.refresh()
      if (!latest) throw new Error('refresh failed')
      if (add && selected) choose(selected, latest.revision)
      else if (latest.revision !== catalog.revision) choose(choice.selection, latest.revision)
    } catch { setError('无法打开模型设置，请重试（D03）') }
    finally { setPending(false) }
  }
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (pending || open || !message.trim() || changed || !active) return
    if ('saveDraft' in props) { props.saveDraft(message, label); return }
    setPending(true)
    try {
      const ticket = await props.client.submit(message, key.current, choice, chatId)
      props.onAccepted(ticket.runId)
    } catch (cause) {
      setError(pickerError(cause))
      if (cause instanceof ApiError && cause.code === 'AST_MODEL_STALE') {
        try { await props.refresh() } catch { setError('模型列表未更新，请重新连接（W02）') }
      }
    } finally { setPending(false) }
  }
  return <dialog ref={dialog} className="compose" onCancel={event => {
    event.preventDefault()
    if (open) closePicker()
    else if (!pending) onDismiss()
  }} aria-labelledby="compose-title">
    <form onSubmit={submit}>
      <div className="row"><h2 id="compose-title">{chatId ? '继续交办' : '交办任务'}</h2>
        <button type="button" disabled={pending} aria-label="关闭" onClick={onDismiss}>×</button></div>
      {props.reference && <details className="reference"><summary>查看上次正文（不随本次发送）</summary><p tabIndex={0}>{props.reference}</p></details>}
      {'assignment' in props && props.assignment}
      <label htmlFor="message">任务内容</label>
      <textarea ref={editor} id="message" required disabled={pending} rows={6} placeholder="想要什么成果？可以直接粘贴需求。"
        value={message} onFocus={() => { setOpen(false); setSearch('') }}
        onChange={e => { key.current = crypto.randomUUID(); setError(''); setMessage(e.target.value) }} />
      {error && <p role="alert">{error}</p>}
      {!error && changed && <p role="alert">配置已更新，请重新选择模型（M06）</p>}
      {!changed && !active && choice.selection && <p role="alert">原模型不可用，请重新选择（M02）</p>}
      <div className="model-actions">
        <button type="button" ref={opener} disabled={pending} className="selector" aria-expanded={open}
          aria-label={active && !changed ? `选择模型，${label}` : '选择模型'} onClick={() => open ? closePicker() : setOpen(true)}>
          <span>{label}</span><span aria-hidden="true">⌄</span></button>
        <button className="primary" disabled={!message.trim() || pending || !active || changed || open}>{'saveDraft' in props ? '保存示例草稿' : '开始执行'}</button>
        {open && <section className="model-menu" aria-label="选择模型">
          {!!catalog.choices.length && <input autoFocus type="search" aria-label="搜索模型" placeholder="搜索模型" value={search}
            onChange={event => setSearch(event.target.value)} />}
          <div className="model-options">
            {catalog.defaultRef && !search && <button type="button" aria-pressed={choice.selection === null}
              onClick={() => choose(null)}>跟随默认<small>{catalog.choices.find(c => c.ref === catalog.defaultRef)?.model}</small></button>}
            {[...new Set(filtered.map(c => c.provider))].map(provider => <section key={provider}>
              <h3>{provider}</h3>{filtered.filter(c => c.provider === provider).map(c =>
                <button type="button" key={c.ref} aria-pressed={choice.selection === c.ref} onClick={() => choose(c.ref)}>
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
  </dialog>
}
