import { app, BrowserWindow, clipboard, dialog, ipcMain, safeStorage, session, shell, type IpcMainInvokeEvent } from 'electron'
import { fork, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const setup = pathToFileURL(join(__dirname, 'index.html')).href
let main: BrowserWindow | undefined
let settings: BrowserWindow | undefined
let child: ChildProcess | undefined
let origin: string | undefined
let quitting = false
let selected: string | null = null

function authorize(event: IpcMainInvokeEvent, inSetup = false) {
  const owner = inSetup ? settings : main
  const frame = event.senderFrame
  if (!owner || event.sender !== owner.webContents || !frame || frame !== owner.webContents.mainFrame) throw new Error('D02')
  const url = new URL(frame.url)
  url.hash = ''
  if (inSetup ? url.href !== setup : !origin || url.href !== `${origin}/`) throw new Error('D02')
}

function createWindow(parent?: BrowserWindow) {
  const size = parent ? { parent, modal: true, width: 640, height: 770, minWidth: 480 } : { width: 1320, height: 860, minWidth: 640 }
  const window = new BrowserWindow({ ...size, minHeight: 560, title: 'AST', backgroundColor: '#fbfbf8', show: false,
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true,
      webSecurity: true, preload: join(__dirname, 'preload.cjs') },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.once('ready-to-show', () => window.show())
  return window
}

function show() {
  if (main) { main.show(); main.focus(); return }
  if (!origin) return
  const window = createWindow()
  main = window
  window.once('closed', () => { main = undefined })
  void window.loadURL(origin).catch(fatal)
}

function showSettings(add: boolean) {
  if (settings || !main) throw new Error('D02')
  const window = createWindow(main)
  settings = window
  selected = null
  return new Promise<string | null>((resolve, reject) => {
    window.once('closed', () => {
      settings = undefined
      resolve(selected)
      selected = null
    })
    void window.loadURL(add ? `${setup}#add` : setup).catch(() => {
      reject(new Error('D01'))
      if (!window.isDestroyed()) window.close()
    })
  })
}

type Message = { kind: string; id: string; data?: unknown; error?: string }
async function protect(worker: ChildProcess, message: Message) {
  let data: string | undefined
  try {
    if (typeof message.data !== 'string' || process.platform !== 'darwin' || !await safeStorage.isAsyncEncryptionAvailable()) {
      throw new Error('D05')
    }
    if (message.kind === 'seal') data = (await safeStorage.encryptStringAsync(message.data)).toString('base64')
    else data = (await safeStorage.decryptStringAsync(Buffer.from(message.data, 'base64'))).result
  } catch {
    // No cleartext fallback when Keychain is locked or access was declined.
    data = undefined
  }
  if (worker === child && worker.connected) worker.send({ kind: 'vault-result', id: message.id, data }, err => { if (err && !quitting) fatal() })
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
  worker.on('message', (message: Message) => {
    if (message.kind === 'seal' || message.kind === 'open') void protect(worker, message)
  })
  const disconnected = () => {
    if (worker !== child) return
    child = undefined
    origin = undefined
    if (quitting) app.quit()
    else fatal()
  }
  worker.once('exit', disconnected)
  worker.once('error', disconnected)
}

function exchange(kind: string, data?: unknown) {
  const worker = child
  if (!worker?.connected) throw new Error('D03')
  const id = randomUUID()
  return new Promise<Message>((resolve, reject) => {
    const timer = setTimeout(failed, 30_000)
    function cleanup() {
      clearTimeout(timer)
      worker?.off('message', received)
      worker?.off('exit', failed)
      worker?.off('error', failed)
    }
    function failed() { cleanup(); reject(new Error('D03')) }
    function received(reply: Message) {
      if (reply.kind !== 'reply' || reply.id !== id) return
      cleanup()
      resolve(reply)
    }
    worker.on('message', received)
    worker.once('exit', failed)
    worker.once('error', failed)
    worker.send({ kind, data, id }, err => { if (err) failed() })
  })
}

function register() {
  ipcMain.handle('show-settings', (event, add: unknown) => {
    authorize(event)
    return showSettings(add === true)
  })
  for (const kind of ['settings', 'manage', 'discover']) {
    ipcMain.handle(kind, async (event, data: unknown) => {
      authorize(event, true)
      const reply = await exchange(kind, data)
      authorize(event, true)
      if (kind === 'manage' && reply.data && typeof reply.data === 'object' && 'selected' in reply.data) {
        selected = typeof reply.data.selected === 'string' ? reply.data.selected : null
      }
      return { data: reply.data, error: reply.error }
    })
  }
  ipcMain.handle('done', event => { authorize(event, true); settings?.close() })
  ipcMain.handle('connect', async event => {
    authorize(event)
    const { data } = await exchange('connect')
    if (typeof data !== 'string') throw new Error('D03')
    return data
  })
  ipcMain.handle('pair', async event => {
    authorize(event)
    if (!child || !main || !origin) return
    const result = await dialog.showMessageBox(main, { type: 'question', message: '允许本机浏览器查看和交办任务？',
      detail: '一次性配对码将复制到剪贴板，3 分钟内有效。', buttons: ['取消', '复制并打开浏览器'], defaultId: 0, cancelId: 0 })
    if (result.response !== 1 || !child || !origin) return
    const { data } = await exchange('pair')
    if (typeof data === 'string' && origin) { clipboard.writeText(data); await shell.openExternal(origin) }
  })
  ipcMain.handle('revoke', async event => {
    authorize(event)
    await exchange('revoke')
    main?.reload()
  })
}

function fatal() {
  if (quitting) return
  dialog.showErrorBox('AST Workbench', '工作台服务无法连接，请重新启动应用（D03）')
  app.quit()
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
    if (owned.connected) owned.send({ kind: 'stop' })
    setTimeout(() => { if (child === owned) owned.kill('SIGKILL') }, 6500).unref()
  })
  void app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, respond) => respond(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    register()
    launch()
    const { data } = await exchange('start')
    if (typeof data !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(data)) throw new Error('D04')
    origin = data
    show()
  }).catch(fatal)
}
