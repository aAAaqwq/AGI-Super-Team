import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, expect, type Browser, type Page } from '@playwright/test'
import { AxeBuilder } from '@axe-core/playwright'
import { startManagedPreview } from './managed-preview.js'
const shots = mkdtempSync(join(tmpdir(), 'ast-ui-evidence-'))
const calls: string[] = []
const finish = Promise.withResolvers<void>()
const { home, origin: url, desk, access, stop } = await startManagedPreview(undefined, async (_url, request) => {
  const input = JSON.parse(request.body).messages.at(-1).content as string
  calls.push(input)
  if (input.endsWith('等待取消')) {
    return new Promise<never>((_, reject) => {
      if (request.signal.aborted) reject(new Error('cancelled'))
      else request.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
    })
  }
  if (input.endsWith('失效凭据')) return { status: 401, ok: false, headers: { get: () => null }, text: async () => 'private' }
  if (input.endsWith('故障样例')) return { status: 503, ok: false, headers: { get: () => null }, text: async () => 'private' }
  await finish.promise
  return { status: 200, ok: true, headers: { get: () => null }, text: async () => JSON.stringify({
    choices: [{ message: { content: '提案初稿\n先向客户提供一份样例。\n<svg onload="alert(1)">' } }],
    usage: { prompt_tokens: 19, completion_tokens: 21 },
  }) }
})
let browser: Browser | undefined
const errors: string[] = []
async function pair(page: Page, url: string) {
  page.on('pageerror', err => errors.push(err.message))
  page.on('dialog', async dialog => { errors.push(dialog.type()); await dialog.dismiss() })
  page.setDefaultTimeout(8000)
  await page.goto(url)
  await page.getByLabel('配对码').fill(access.beginPairing())
  await page.getByRole('button', { name: '连接工作台' }).click()
  await page.getByRole('button', { name: '新对话', exact: true }).waitFor()
}
async function checkActions(page: Page) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const message = page.getByLabel('任务内容')
  const send = async (text: string, fresh = true) => {
    if (fresh) {
      await button('新对话').click()
      await page.waitForURL(/new=1/)
    }
    await button('交办').click()
    await message.fill(text)
    await button('开始执行').click()
  }
  const initial = desk.list()[0]!
  await button('查看对话与进展').click()
  await page.getByRole('region', { name: '主对话' }).waitFor()
  await expect(page.getByText(/接手本轮/)).toBeVisible()
  await expect(page.getByRole('button', { name: '打开成果', exact: true })).toHaveCount(1)
  await expect(page.getByRole('checkbox', { name: /带上文/ })).toBeChecked()
  const receipt = page.getByRole('region', { name: '执行回执' })
  await button('查看本轮回执').click()
  await expect(receipt).toContainText('尚未复核')
  await expect(receipt).toContainText('offline-test')
  await expect(receipt).toContainText(initial.runId)
  await expect(receipt).toContainText('正文 1 份')
  await expect(receipt).not.toContainText('已复核')
  await expect(receipt).not.toContainText('先向客户')
  for (const width of [320, 375, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 })
    assert.equal(await page.evaluate('document.documentElement.scrollWidth > innerWidth'), false)
    if (width === 320 || width === 1440) await page.screenshot({ path: join(shots, `receipt-${width}.png`), fullPage: true })
  }
  assert.deepEqual((await new AxeBuilder({ page }).withTags(['wcag2a','wcag2aa','wcag21aa']).analyze()).violations.map(v => v.id), [])
  await send('等待取消', false)
  await expect(receipt).toHaveCount(0)
  await button('取消执行').waitFor()
  assert.equal(desk.list()[0]!.chatId, initial.chatId)
  await message.fill('另一条指令')
  await expect(button('发送')).toBeDisabled()
  await page.getByRole('status').filter({ hasText: '已有任务' }).waitFor()
  assert.equal(calls.length, 2)
  await expect(message).toHaveValue('另一条指令')
  await page.route('**/cancel', route => route.abort(), { times: 1 })
  await button('取消执行').click()
  await page.getByRole('alert').filter({ hasText: 'T02' }).waitFor()
  await button('刷新进度').click()
  await expect(page.getByText(/T02/)).toHaveCount(0)
  await button('取消执行').click()
  await page.getByText('已取消', { exact: true }).first().waitFor()
  await button('查看本轮回执').click()
  await expect(receipt).toContainText('已取消')
  await expect(receipt).not.toContainText('回执失败')
  await expect(receipt).not.toContainText(initial.runId)
  await expect(receipt).not.toContainText('正文 1 份')
  await page.getByRole('button', { name: /第 1 轮/ }).click()
  await expect(receipt).toHaveCount(0)
  await button('查看本轮回执').click()
  await expect(receipt).toContainText(initial.runId)
  await page.getByRole('button', { name: /第 2 轮/ }).click()
  await expect(receipt).toHaveCount(0)
  await page.getByRole('link', { name: '成果', exact: true }).click()
  await page.getByRole('region', { name: '成果记录' }).waitFor()
  await page.getByText('此前的成果', { exact: true }).waitFor()
  await page.getByRole('link', { name: '今日', exact: true }).click()
  await page.getByRole('region', { name: '近期任务' }).waitFor()
  assert.equal(desk.list()[0]!.status, 'cancelled')
  await page.getByRole('region', { name: '成果正文' }).waitFor()
  assert.equal(await page.locator('.task').count(), 1, 'Group turns from the same conversation')
  await page.getByRole('region', { name: '近期任务' }).getByRole('button', { name: /整理一份拓客提案/ }).click()
  await page.getByRole('region', { name: '主对话' }).waitFor()
  assert.equal(await page.getByRole('region', { name: '主对话' }).getByText('等待取消', { exact: true }).count(), 1)
  await page.getByRole('button', { name: '收起进展' }).click()
  await page.getByRole('button', { name: '展开进展' }).click()
  await page.getByRole('link', { name: '今日', exact: true }).click()
  await page.getByRole('region', { name: '成果正文' }).waitFor()
  await send('a'.repeat(17000))
  await page.getByRole('alert').filter({ hasText: '内容过长' }).waitFor()
  await page.keyboard.press('Escape')
  await send('失效凭据')
  await page.getByRole('alert').filter({ hasText: 'M01' }).waitFor()
  const previous = desk.list()[0]!
  await button('查看本轮回执').click()
  await expect(receipt).toContainText(previous.runId)
  await send('故障样例')
  await page.getByRole('alert').filter({ hasText: 'M02' }).waitFor()
  assert.notEqual(desk.list()[0]!.chatId, previous.chatId)
  await expect(receipt).toHaveCount(0)
  await button('查看本轮回执').click()
  await expect(receipt).toContainText(desk.list()[0]!.runId)
  await expect(receipt).not.toContainText(previous.runId)
  await page.getByRole('link', { name: '今日', exact: true }).click()
  await page.getByRole('region', { name: '成果正文' }).waitFor()
  await page.getByRole('link', { name: '成果', exact: true }).click()
  await page.getByRole('region', { name: '成果记录' }).waitFor()
  await page.getByRole('region', { name: '成果正文' }).waitFor()
  assert.equal(await page.locator('.task').count(), 1)
  assert.equal(calls.length, 4)
  const held = Promise.withResolvers<void>()
  const arrived = Promise.withResolvers<void>()
  await page.route('**/api/v1/turns', async route => {
    arrived.resolve()
    await held.promise
    await route.abort()
  }, { times: 1 })
  await send('测试等待服务确认')
  await arrived.promise
  try {
    await expect(message).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(message).toHaveValue('测试等待服务确认')
    await expect(page.locator('.compose button[type=submit], .compose .primary')).toBeDisabled()
  } finally { held.resolve() }
  await page.getByRole('alert').filter({ hasText: '未确认接收' }).waitFor()
  await expect(message).toHaveValue('测试等待服务确认')
  await page.addInitScript({ content: "window.astDesktop = { connect: async () => 'expired' }" })
  const [denial] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/v1/runs')),
    page.reload(),
  ])
  assert.equal(await page.evaluate('typeof window.astDesktop'), 'object')
  assert.equal(denial.status(), 401)
  await button('重新连接').waitFor().catch(async error => {
    throw new Error(`Reconnect missing on ${await page.locator('body').innerText()}`, { cause: error })
  })
}

async function verify() {
  try {
    browser = await chromium.launch({ ...(process.env.AST_TEST_BROWSER ? { executablePath: process.env.AST_TEST_BROWSER } : {}) })
    const first = await browser.newContext({ viewport: { width: 1440, height: 960 } })
    const second = await browser.newContext({ reducedMotion: 'reduce' })
    const a = await first.newPage()
    const b = await second.newPage()
    const delayed = Promise.withResolvers<void>()
    const arrived = Promise.withResolvers<void>()
    await a.route('**/api/v1/runs', async route => {
      arrived.resolve()
      await delayed.promise
      await route.continue()
    }, { times: 1 })
    await a.goto(url)
    await expect(a.getByText(/受管验收 · 模拟模型/)).toBeVisible()
    await a.route('**/api/v1/pair', route => route.abort(), { times: 1 })
    await a.getByLabel('配对码').fill('unusable')
    await a.getByRole('button', { name: '连接工作台' }).click()
    await expect(a.getByRole('alert')).toContainText('无法连接本机服务')
    await a.getByRole('button', { name: '连接工作台' }).click()
    await expect(a.getByRole('alert')).toContainText('重新获取配对码')
    await pair(a, url)
    await arrived.promise
    try { assert.ok(await a.getByRole('button', { name: '新对话', exact: true }).isDisabled(), 'Do not accept clicks until the model catalog loads') }
    finally { delayed.resolve() }
    const message = a.getByLabel('任务内容')
    await expect(message).toBeVisible()
    await expect(a.getByRole('dialog')).toHaveCount(0)
    await expect(a.getByRole('button', { name: '对话', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await a.screenshot({ path: join(shots, 'empty.png'), fullPage: true })
    await message.fill('整理一份拓客提案')
    await message.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    assert.equal(calls.length, 0)
    await a.getByRole('button', { name: '交办', exact: true }).click()
    const picker = a.getByRole('button', { name: /选择模型.*offline-test/ })
    await picker.click()
    assert.equal(await a.getByRole('button', { name: '添加模型' }).count(), 0)
    await a.getByPlaceholder('搜索模型').fill('offline')
    await a.getByText('offline-test', { exact: true }).click()
    assert.equal(await a.getByLabel('任务内容').inputValue(), '整理一份拓客提案')
    const releaseList = Promise.withResolvers<void>()
    await a.route('**/api/v1/runs', async route => {
      await releaseList.promise
      const response = await route.fetch()
      const snapshot = await response.json()
      await route.fulfill({ response, json: { ...snapshot, runs: [] } })
    }, { times: 1 })
    await a.getByRole('button', { name: '开始执行' }).click()
    try {
      await a.waitForURL(/run=/)
      await expect(a.getByRole('heading', { name: '正在读取任务…' })).toBeVisible()
      assert.equal(await a.getByText('找不到该记录').count(), 0)
    } finally { releaseList.resolve() }
    await a.getByText('执行中', { exact: true }).first().waitFor()
    await pair(b, url)
    await b.getByText('执行中', { exact: true }).first().waitFor()
    await first.close()
    finish.resolve()
    await b.getByText(/先向客户提供一份样例/).first().waitFor()
    assert.equal(calls.length, 1)
    assert.equal(desk.list().length, 1)
    assert.equal(await b.locator('svg[onload]').count(), 0)
    assert.equal(await b.getByText('已复核', { exact: true }).count(), 0)
    for (const width of [320, 375, 768, 1024, 1440, 1920]) {
      await b.setViewportSize({ width, height: 900 })
      await b.evaluate('document.fonts.ready')
      assert.equal(await b.evaluate('document.documentElement.scrollWidth > innerWidth'), false, `overflow: ${width}`)
      await b.screenshot({ path: join(shots, `result-${width}.png`), fullPage: true })
    }
    const report = await new AxeBuilder({ page: b }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()
    assert.deepEqual(report.violations.map(x => [x.id, x.nodes.map(n => n.target)]), [])
    await checkActions(b)
    writeFileSync(join(home, 'chats', 'chat-damaged.json'), '{broken')
    const recovery = await second.newPage()
    await pair(recovery, url)
    await recovery.getByRole('alert').filter({ hasText: 'T03' }).waitFor()
    await recovery.getByRole('link', { name: '成果', exact: true }).click()
    await recovery.getByRole('region', { name: '成果记录' }).waitFor()
    await recovery.getByRole('region', { name: '成果正文' }).waitFor()
    assert.equal(await recovery.locator('.task').count(), 1)
    assert.equal(calls.length, 4)
    await recovery.screenshot({ path: join(shots, 'partial-history.png'), fullPage: true })
    await stop()
    await expect(recovery.getByText(/连接已中断/)).toBeVisible({ timeout: 18_000 })
    await expect(recovery.getByText('示例空间', { exact: true })).toHaveCount(0)
    await expect(recovery.getByText(/受管验收 · 模拟模型/)).toBeVisible()
    assert.deepEqual(errors, [])
    console.info('PASS: paired browser contexts, one dispatch on reconnect, cancellation, conflicts, switching, errors, 6 widths, axe and no Studio fallback; evidence:', shots)
  } finally {
    finish.resolve()
    await browser?.close()
  }
}
try { await verify() } finally { await stop() }
