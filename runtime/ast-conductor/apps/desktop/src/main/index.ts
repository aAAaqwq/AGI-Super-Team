import { app, BrowserWindow, clipboard, dialog, ipcMain, session, shell, type IpcMainInvokeEvent } from 'electron'
import { fork, type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const setup = pathToFileURL(join(__dirname, 'index.html')).href
let main: BrowserWindow | undefined
let child: ChildProcess | undefined
let origin: string | undefined
let starting = false
let quitting = false

function authorize(event: IpcMainInvokeEvent, inSetup = false) {
  const frame = event.senderFrame
  if (!main || event.sender !== main.webContents || !frame || frame !== main.webContents.mainFrame) throw new Error('D02')
  const url = new URL(frame.url)
  url.hash = ''
  if (inSetup ? url.href !== setup : !origin || url.origin !== origin || url.pathname !== '/') throw new Error('D02')
}

function show() {
  if (main) { main.show(); main.focus(); return }
  const window = new BrowserWindow({ width: 1320, height: 860, minWidth: 640, minHeight: 600,
    title: 'AST', backgroundColor: '#fbfbf8', show: false,
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true,
      webSecurity: true, preload: join(__dirname, 'preload.cjs') },
  })
  main = window
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.once('ready-to-show', () => window.show())
  window.once('closed', () => { main = undefined })
  void window.loadURL(origin ?? setup)
}

function launch() {
  const data = join(app.getPath('userData'), 'workspace')
  mkdirSync(data, { recursive: true, mode: 0o700 })
  const runtime = app.isPackaged ? join(process.resourcesPath, 'runtime') : join(__dirname, 'runtime')
  const worker = fork(join(runtime, 'service.mjs'), [], { execPath: join(runtime, 'node'),
    cwd: data, execArgv: [], env: { HOME: data, PATH: '/usr/bin:/bin', LANG: 'zh_CN.UTF-8' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: true,
  })
  child = worker
  const disconnected = () => {
    if (worker !== child) return
    child = undefined
    origin = undefined
    if (quitting) app.quit()
    else if (!starting && main) void main.loadURL(setup)
  }
  worker.once('exit', disconnected)
  worker.once('error', disconnected)
  return worker
}

interface Response { kind: string; token?: string; code?: string; origin?: string }
function exchange(worker: ChildProcess, kind: string, expected: string, provider?: unknown) {
  return new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(failed, 15_000)
    function cleanup() {
      clearTimeout(timer)
      worker.off('message', received)
      worker.off('exit', failed)
      worker.off('error', failed)
    }
    function failed() { cleanup(); reject(new Error('D03')) }
    function received(reply: Response) {
      if (reply.kind !== expected) return
      cleanup()
      resolve(reply)
    }
    worker.on('message', received)
    worker.once('exit', failed)
    worker.once('error', failed)
    worker.send({ kind, provider }, err => { if (err) failed() })
  })
}

function register() {
  ipcMain.handle('setup', async (event, provider: unknown) => {
    authorize(event, true)
    if (starting || child || !provider || typeof provider !== 'object') throw new Error('D01')
    let worker: ChildProcess | undefined
    starting = true
    try {
      worker = launch()
      const reply = await exchange(worker, 'setup', 'ready', provider)
      if (!reply.origin || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(reply.origin)) throw new Error('D04')
      origin = reply.origin
      await main?.loadURL(origin)
    } catch {
      worker?.kill('SIGTERM')
      throw new Error('D01')
    } finally { starting = false }
  })
  ipcMain.handle('connect', async event => {
    authorize(event)
    if (!child) throw new Error('D03')
    return (await exchange(child, 'connect', 'connected')).token
  })
  ipcMain.handle('settings', async event => {
    authorize(event)
    if (!main || !child) return
    const result = await dialog.showMessageBox(main, { type: 'question', message: '停止当前任务并重新连接模型？',
      buttons: ['取消', '停止并设置'], defaultId: 0, cancelId: 0 })
    if (result.response === 1) child?.send({ kind: 'stop' })
  })
  ipcMain.handle('pair', async event => {
    authorize(event)
    if (!child || !main || !origin) return
    const result = await dialog.showMessageBox(main, { type: 'question', message: '允许本机浏览器查看和交办任务？',
      detail: '一次性配对码将复制到剪贴板，3 分钟内有效。', buttons: ['取消', '复制并打开浏览器'], defaultId: 0, cancelId: 0 })
    if (result.response !== 1 || !child || !origin) return
    const { code } = await exchange(child, 'pair', 'pairing')
    if (code && origin) { clipboard.writeText(code); await shell.openExternal(origin) }
  })
  ipcMain.handle('revoke', async event => {
    authorize(event)
    if (!child) return
    await exchange(child, 'revoke', 'revoked')
    main?.reload()
  })
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', show)
  app.on('activate', () => { if (app.isReady()) show() })
  app.on('window-all-closed', () => { /* macOS: closing the window only detaches the client. */ })
  app.on('before-quit', event => {
    if (!child) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    const owned = child
    owned.send({ kind: 'stop' })
    setTimeout(() => { if (child === owned) owned.kill('SIGKILL') }, 6500).unref()
  })
  void app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, respond) => respond(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    register()
    show()
  })
}
