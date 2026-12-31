import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createClient, pair } from './transport/client'
import { Desk } from './features/inbox/Desk'
import './styles/base.css'

declare global {
  interface Window {
    astDesktop?: {
      connect(): Promise<string>
      linkBrowser(): Promise<void>
      settings(add?: boolean): Promise<string | null>
      revokeWeb(): Promise<void>
    }
  }
}

function Connection() {
  const [token, setToken] = useState('')
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState(!!window.astDesktop)
  const cache = useMemo(() => new QueryClient({ defaultOptions: {
    queries: { retry: false }, mutations: { retry: false },
  } }), [])
  const client = useMemo(() => createClient(token, () => {
    setToken(''); setFailed(true); cache.clear()
  }), [cache, token])
  useEffect(() => {
    window.astDesktop?.connect().then(setToken).catch(() => setFailed(true)).finally(() => setPending(false))
  }, [])
  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const code = String(new FormData(event.currentTarget).get('code') ?? '').trim()
    setPending(true)
    try { setToken(await pair(code)) } catch { setFailed(true) } finally { setPending(false) }
  }
  if (token) return <QueryClientProvider client={cache}><Desk client={client} /></QueryClientProvider>
  return <main className="connect"><div className="letter">
    <strong className="wordmark">AST</strong><h1>连接本机工作台</h1>
    {window.astDesktop ? failed ? <><p>连接已失效（P02）</p>
      <button className="primary" onClick={() => location.reload()}>重新连接</button></> : <p>正在连接…</p> :
      <form onSubmit={connect}>
        <label htmlFor="code">配对码</label>
        <input id="code" name="code" required type="password" autoComplete="off" placeholder="在桌面端选择「连接浏览器」获取" />
        {failed && <p role="alert">配对失败，请重新获取配对码（P01）</p>}
        <button className="primary" disabled={pending}>连接工作台</button>
      </form>}
  </div></main>
}

createRoot(document.getElementById('root')!).render(<HashRouter><Connection /></HashRouter>)
