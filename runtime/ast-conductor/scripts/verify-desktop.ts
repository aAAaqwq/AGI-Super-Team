import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron } from '@playwright/test'

const root = resolve(import.meta.dirname, '..')
const desktop = join(root, 'apps/desktop')
const installed = process.argv[2]
const executablePath = installed ?? join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
assert.ok(existsSync(executablePath), 'Missing Electron binary or installed application')
if (!installed) assert.ok(existsSync(join(desktop, 'dist/main.cjs')), 'Desktop bundle is missing')
const home = mkdtempSync(join(tmpdir(), 'ast-desktop-test-'))
const shots = mkdtempSync(join(tmpdir(), 'ast-desktop-evidence-'))
const app = await _electron.launch({ executablePath, timeout: 25_000,
  args: [...(installed ? [] : [desktop]), `--user-data-dir=${home}`],
  env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'zh_CN.UTF-8' },
})
try {
  const window = await app.firstWindow({ timeout: 12_000 })
  window.setDefaultTimeout(10_000)
  await window.getByRole('heading', { name: '连接模型' }).waitFor()
  await window.screenshot({ path: join(shots, 'setup.png') })
  await window.getByLabel('接口地址').fill('https://example.invalid/v1')
  await window.getByLabel('模型名称').fill('offline-install-check')
  await window.getByLabel('API Key').fill('test-input-not-a-secret')
  await window.getByRole('button', { name: '进入工作台' }).click()
  await window.getByRole('button', { name: '交办任务', exact: true }).waitFor()
  assert.equal(await window.getByText('offline-install-check', { exact: true }).count(), 0)
  assert.equal(await window.locator('.paper footer').count(), 0)
  assert.equal(await window.evaluate("getComputedStyle(document.querySelector('h1')).overflowY"), 'visible')
  await window.setViewportSize({ width: 640, height: 720 })
  await window.screenshot({ path: join(shots, 'desk-narrow.png'), fullPage: true })
  await window.setViewportSize({ width: 1320, height: 860 })
  const origin = new URL(window.url())
  assert.equal(origin.hostname, '127.0.0.1')
  assert.equal(origin.search, '')
  assert.equal((await fetch(`${origin.origin}/api/v1/runs`)).status, 401)
  assert.equal(await window.evaluate('typeof require'), 'undefined')
  assert.equal(await window.evaluate('typeof window.astSetup'), 'undefined')
  await window.screenshot({ path: join(shots, 'desk.png') })
  await window.getByRole('link', { name: '任务', exact: true }).click()
  await window.getByRole('button', { name: '交办任务', exact: true }).click()
  await window.getByLabel('任务内容').fill('仅验证编辑，不调用外部模型')
  await window.keyboard.press('Escape')
  await window.getByRole('link', { name: '成果', exact: true }).click()
  await window.getByRole('heading', { name: '还没有成果。' }).waitFor()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  assert.equal((await fetch(`${origin.origin}/health`)).status, 200)
  console.info(`PASS: ${installed ? 'installed' : 'development'} macOS ARM64 · setup, desktop, isolation, navigation, detach. Evidence: ${shots}`)
} finally {
  await app.close()
  rmSync(home, { recursive: true, force: true })
}
