const byId = id => document.getElementById(id)
const form = document.querySelector('form')
const warning = document.querySelector('[role=alert]')
const api = window.astSetup
const key = byId('key')
const field = byId('model')
const endpoint = byId('endpoint')
const primary = byId('primary')
const fromComposer = location.hash === '#add'
let state
let current
let pending = false

function node(tag, text, className = '') {
  const element = document.createElement(tag)
  element.textContent = text
  element.className = className
  return element
}
function button(text, task, label = text) {
  const item = node('button', text)
  item.type = 'button'
  item.setAttribute('aria-label', label)
  item.onclick = task
  return item
}
const errors = {
  AST_MODEL_DISCOVERY: '未获取到模型，请手动填写（M04）',
  AST_MODEL_STORE: '无法使用本机安全存储，请检查钥匙串权限（M05）',
  AST_MODEL_CREDENTIAL: '请为该接口重新输入密钥（M01）',
  AST_MODEL_STALE: '配置已更新，请重新打开设置（M06）',
  AST_MODEL_CONFIG_INVALID: '请核对供应商名称、HTTPS 地址和模型 ID（M03）',
}
async function request(task, accept) {
  if (pending) return
  pending = true
  warning.hidden = true
  const enabled = [...document.querySelectorAll('button:enabled, input:enabled, select:enabled')]
  enabled.forEach(item => { item.disabled = true })
  try {
    const { data, error } = await task()
    if (error) throw new Error(error)
    accept(data)
  } catch (err) {
    warning.textContent = errors[err.message] ?? '操作未完成，请重新打开设置（D03）'
    warning.hidden = false
    warning.scrollIntoView({ block: 'nearest' })
  } finally {
    pending = false
    enabled.forEach(item => { item.disabled = false })
  }
}
function change(input) {
  void request(() => api.save({ ...input, revision: state.revision }), manage)
}
function manage(next) {
  state = next
  form.reset()
  form.hidden = true
  byId('done').hidden = false
  byId('manager').hidden = false
  byId('title').textContent = '模型与供应商'
  warning.hidden = true
  const list = byId('providers')
  list.replaceChildren()
  if (!state.providers.length) list.append(node('p', '还没有供应商'))
  for (const provider of state.providers) {
    const group = node('article', '')
    const title = node('div', '', 'line')
    title.append(node('h2', provider.name), button('编辑', () => edit(provider)))
    group.append(title, node('p', provider.baseURL))
    for (const { model, ref } of state.choices.filter(item => item.provider === provider.name)) {
      const row = node('div', '', 'model')
      row.append(node('span', model), ref === state.defaultRef ? node('small', '全局默认') :
        button('设为全局默认', () => change({ kind: 'default', ref }), `将 ${model} 设为全局默认`))
      group.append(row)
    }
    const actions = node('div', '', 'line')
    const remove = button('删除供应商', () => {
      const confirm = button('确认删除', () => change({ kind: 'delete', id: provider.id }))
      confirm.className = 'remove'
      actions.replaceChildren(node('span', '同时移除密钥和模型？'), button('取消', () => manage(state)), confirm)
      confirm.focus()
    })
    remove.className = 'remove'
    actions.append(remove)
    group.append(actions)
    list.append(group)
  }
}
function ids() { return [...new Set(field.value.split(/[,，\s]+/).filter(Boolean))] }
function refresh() {
  const names = ids()
  const value = primary.value
  primary.replaceChildren(...names.map(name => new Option(name, name)))
  if (names.includes(value)) primary.value = value
  byId('preferred').hidden = names.length < 2
  for (const item of byId('found').querySelectorAll('input')) item.checked = names.includes(item.value)
}
function edit(provider) {
  current = provider
  form.reset()
  byId('manager').hidden = true
  byId('done').hidden = true
  form.hidden = false
  warning.hidden = true
  byId('title').textContent = fromComposer ? '添加模型' : provider ? '编辑供应商' : '添加供应商'
  byId('switcher').hidden = !fromComposer || !state.providers.length
  const which = byId('which')
  which.replaceChildren(...state.providers.map(p => new Option(p.name, p.id)), new Option('＋ 新增供应商', ''))
  which.value = provider?.id ?? ''
  byId('name').value = provider?.name ?? ''
  endpoint.value = provider?.baseURL ?? ''
  key.required = !provider
  key.placeholder = provider ? '不更换密钥请留空' : '输入供应商密钥'
  byId('found').hidden = true
  byId('found').replaceChildren()
  field.value = provider?.models.join(', ') ?? ''
  refresh()
  const preferred = state.choices.find(c => c.ref === state.defaultRef && c.provider === provider?.name)
  if (preferred) primary.value = preferred.model
  form.querySelector('[type=submit]').textContent = fromComposer ? '保存并使用' : '保存'
  ;(provider ? field : byId('name')).focus()
}
function connection() {
  return { id: current?.id, baseURL: endpoint.value.trim(), ...(key.value ? { apiKey: key.value.trim() } : {}) }
}
byId('which').onchange = e => edit(state.providers.find(p => p.id === e.target.value))
byId('add').onclick = () => edit()
byId('done').onclick = () => api.done()
byId('back').onclick = () => fromComposer ? api.done() : manage(state)
field.oninput = refresh
endpoint.oninput = () => {
  key.value = ''
  key.required = endpoint.value !== current?.baseURL
  byId('found').hidden = true
}
byId('discover').onclick = () => request(() => api.discover(connection()), models => {
  const found = byId('found')
  found.replaceChildren()
  for (const name of models) {
    const label = node('label', name)
    const check = document.createElement('input')
    check.type = 'checkbox'
    check.value = name
    check.onchange = () => {
      field.value = (check.checked ? [...ids(), name] : ids().filter(id => id !== name)).join(', ')
      refresh()
      if (check.checked) primary.value = name
    }
    label.prepend(check)
    found.append(label)
  }
  found.hidden = false
  refresh()
})
form.onsubmit = event => {
  event.preventDefault()
  const data = { ...connection(), kind: 'save', revision: state.revision,
    name: byId('name').value.trim(), models: ids(), selected: primary.value }
  void request(() => api.save(data), result => {
    key.value = ''
    if (fromComposer) void api.done()
    else manage(result)
  })
}
void request(() => api.settings(), result => {
  state = result
  if (fromComposer) edit(state.providers[0])
  else manage(result)
})
