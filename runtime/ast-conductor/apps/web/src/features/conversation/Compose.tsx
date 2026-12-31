import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ApiError, type Client } from '../../transport/client'

interface Props {
  client: Client
  model: string
  initial: string
  chatId?: string | undefined
  onDismiss(): void
  onAccepted(id: string): void
}

export function Compose({ client, model, initial, chatId, onDismiss, onAccepted }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const key = useRef(crypto.randomUUID())
  const [message, setMessage] = useState(initial)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (pending || !message.trim()) return
    setPending(true)
    try {
      const ticket = await client.submit(message, key.current, chatId)
      onAccepted(ticket.runId)
    } catch (cause) {
      const id = cause instanceof ApiError ? cause.id : 'W01'
      const reason = cause instanceof ApiError && cause.status === 413 ? '内容过长，请分段交办' :
        cause instanceof ApiError && cause.status === 409 ? '请先检查已有任务的进度' : '未确认接收，请检查连接'
      setError(`${reason}（${id}）`)
      setPending(false)
    }
  }
  return <dialog ref={dialog} onCancel={event => pending ? event.preventDefault() : onDismiss()} aria-labelledby="compose-title">
    <form onSubmit={submit}>
      <div className="row"><h2 id="compose-title">{chatId ? '继续交办' : '交办任务'}</h2>
        <button type="button" disabled={pending} aria-label="关闭" onClick={onDismiss}>×</button></div>
      <label htmlFor="message">任务内容</label>
      <textarea id="message" autoFocus required disabled={pending} rows={7} placeholder="想要什么成果？可以直接粘贴需求。"
        value={message} onChange={e => { key.current = crypto.randomUUID(); setError(''); setMessage(e.target.value) }} />
      {error && <p role="alert">{error}</p>}
      <div className="row"><small>发送至 {model}</small><button className="primary" disabled={!message.trim() || pending}>开始执行</button></div>
    </form>
  </dialog>
}
