import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron, type ElectronApplication, type Page } from '@playwright/test'

const root = resolve(import.meta.dirname, '..')
const desktop = join(root, 'apps/desktop')
const installed = process.argv[2]
const executablePath = installed ?? join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
assert.ok(existsSync(executablePath), 'Missing Electron binary or installed application')
if (!installed) assert.ok(existsSync(join(desktop, 'dist/main.cjs')), 'Desktop bundle is missing')
const home = mkdtempSync(join(tmpdir(), 'ast-desktop-test-'))
const shots = mkdtempSync(join(tmpdir(), 'ast-desktop-evidence-'))
const marker = randomUUID()
const launch = () => _electron.launch({ executablePath, timeout: 25_000,
  args: [...(installed ? [] : [desktop]), `--user-data-dir=${home}`],
  // Keep the macOS login Keychain reachable; only the app's data directory is temporary.
  env: { TMPDIR: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'zh_CN.UTF-8' },
})
const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
async function start(app: ElectronApplication) {
  const page = await app.firstWindow({ timeout: 12_000 })
  assert.equal(realpathSync(await app.evaluate(({ app }) => app.getPath('userData'))), realpathSync(home))
  page.setDefaultTimeout(10_000)
  await button(page, '新对话').waitFor()
  const origin = new URL(page.url())
  assert.equal(origin.hostname, '127.0.0.1')
  assert.equal(origin.search, '')
  assert.equal((await fetch(`${origin.origin}/api/v1/runs`)).status, 401)
  assert.equal(await page.evaluate('typeof require'), 'undefined')
  assert.equal(await page.evaluate('typeof window.astSetup'), 'undefined')
  return page
}

async function openSettings(app: ElectronApplication, page: Page, label: string) {
  const opened = app.waitForEvent('window', { timeout: 10_000 })
  await button(page, label).click()
  const settings = await opened
  settings.setDefaultTimeout(12_000)
  assert.equal(new URL(settings.url()).protocol, 'file:')
  return settings
}

async function configure(app: ElectronApplication) {
  const page = await start(app)
  assert.equal(await page.locator('.paper footer').count(), 0)
  assert.equal(await page.evaluate("getComputedStyle(document.querySelector('h1')).overflowY"), 'visible')
  await page.setViewportSize({ width: 640, height: 720 })
  await page.screenshot({ path: join(shots, 'desk-narrow.png'), fullPage: true })
  await page.setViewportSize({ width: 1320, height: 860 })
  await page.screenshot({ path: join(shots, 'desk.png') })
  await page.getByRole('link', { name: '任务', exact: true }).click()
  assert.match(new URL(page.url()).hash, /view=tasks/)
  assert.equal(new URL(page.url()).search, '')
  await button(page, '新对话').click()
  await page.getByLabel('任务内容').fill('仅验证编辑，不调用外部模型')
  await button(page, '选择模型').click()
  const settings = await openSettings(app, page, '添加模型')
  await settings.getByLabel('供应商名称').fill('Offline Studio')
  await settings.getByLabel('接口地址').fill('https://example.invalid/v1')
  await settings.getByLabel('模型 ID').fill('offline-a, offline-b')
  await settings.getByLabel('首选模型').selectOption({ label: 'offline-b' })
  await settings.screenshot({ path: join(shots, 'setup.png') })
  const protection = await app.evaluate(async ({ app, safeStorage }) => {
    if (!['AST Workbench', 'ast-desktop'].includes(app.getName())) throw new Error('Unexpected app identity')
    if (app.commandLine.hasSwitch('use-mock-keychain')) return 'mock'
    return await safeStorage.isAsyncEncryptionAvailable() ? 'ready' : 'unavailable'
  })
  assert.equal(protection, 'ready')
  await settings.getByLabel('API Key').fill(marker)
  assert.ok(await settings.getByLabel('供应商名称').inputValue() === 'Offline Studio', 'Test form changed')
  assert.ok(await settings.getByLabel('API Key').inputValue() === marker, 'Test input changed')
  await button(settings, '保存并使用').click()
  const selected = page.getByRole('button', { name: /选择模型.*offline-b/ })
  const status = await Promise.race([
    selected.waitFor({ timeout: 32_000 }).then(() => 'saved'),
    settings.getByRole('alert').waitFor({ timeout: 32_000 }).then(() => settings.getByRole('alert').innerText())
      .catch(() => selected.waitFor().then(() => 'saved')),
  ])
  assert.equal(status, 'saved')
  assert.equal(await page.getByLabel('任务内容').inputValue(), '仅验证编辑，不调用外部模型')
  await page.getByRole('button', { name: /选择模型.*offline-b/ }).click()
  await page.getByText('offline-a', { exact: true }).waitFor()
  await page.screenshot({ path: join(shots, 'picker.png') })
  await page.keyboard.press('Escape')
  assert.equal(await page.getByLabel('任务内容').inputValue(), '仅验证编辑，不调用外部模型')
  assert.equal(await page.getByRole('dialog').count(), 0)
  await page.getByRole('link', { name: '成果', exact: true }).click()
  await page.getByRole('heading', { name: '还没有成果。' }).waitFor()
  const origin = new URL(page.url()).origin
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  assert.equal((await fetch(`${origin}/health`)).status, 200)
}

async function restore(app: ElectronApplication) {
  const page = await start(app)
  const path = join(home, 'workspace', 'models.json')
  const raw = readFileSync(path, 'utf8')
  assert.equal(raw.includes(marker), false)
  const sealed = JSON.parse(raw).providers[0].sealed as string
  const recovered = await app.evaluate(async ({ safeStorage }, { sealed, marker }) => {
    const value = await safeStorage.decryptStringAsync(Buffer.from(sealed, 'base64'))
    return JSON.parse(value.result).apiKey === marker
  }, { sealed, marker })
  assert.ok(recovered)
  await button(page, '新对话').click()
  await page.getByRole('button', { name: /选择模型.*offline-b/ }).click()
  const manager = await openSettings(app, page, '管理模型')
  await manager.getByText('Offline Studio', { exact: true }).waitFor()
  await manager.screenshot({ path: join(shots, 'providers.png') })
  await button(manager, '将 offline-a 设为全局默认').click()
  await button(manager, '将 offline-b 设为全局默认').waitFor()
  await button(manager, '删除供应商').click()
  await button(manager, '确认删除').click()
  await manager.getByText('还没有供应商', { exact: true }).waitFor()
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).providers, [])
}

try {
  for (const step of [configure, restore]) {
    const app = await launch()
    try { await step(app) } catch (error) {
      for (const [i, p] of app.windows().entries()) {
        if (!p.isClosed()) await p.screenshot({ path: join(shots, `failure-${i}.png`), mask: [p.locator('input[type=password]')] })
      }
      console.error('Evidence:', shots)
      throw error
    } finally { await app.close() }
  }
  console.info(`PASS: ${installed ? 'installed' : 'development'} macOS ARM64 · direct launch, add, draft, keychain restart, default, delete, detach. Evidence: ${shots}`)
} finally { rmSync(home, { recursive: true, force: true }) }
