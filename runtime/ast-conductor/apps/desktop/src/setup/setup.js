const form = document.querySelector('form')
const button = document.querySelector('button')
const warning = document.querySelector('[role=alert]')
form.addEventListener('submit', async event => {
  event.preventDefault()
  if (button.disabled) return
  button.disabled = true
  warning.hidden = true
  const key = document.getElementById('key')
  try {
    await window.astSetup.save({ baseURL: document.getElementById('endpoint').value.trim(),
      model: document.getElementById('model').value.trim(), apiKey: key.value.trim() })
  } catch {
    warning.hidden = false
  } finally {
    key.value = ''
    button.disabled = false
  }
})
