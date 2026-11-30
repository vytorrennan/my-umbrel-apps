'use strict'

const list = document.getElementById('machines')
const notice = document.getElementById('notice')
const template = document.getElementById('machine-template')
const cards = new Map()
const busy = new Set()
let options = {allowForceStop: true, allowScreen: true}

const STATE_LABELS = {
  running: 'Running',
  stopped: 'Off',
  starting: 'Starting',
  stopping: 'Shutting down',
  restarting: 'Restarting',
  installing: 'Installing',
  missing: 'Missing',
}

async function api(path, init = {}) {
  const response = await fetch(path, {...init, headers: {...init.headers, 'x-vm-control': '1'}})
  if (!response.ok) {
    let message = `Request failed (HTTP ${response.status}).`
    try {
      message = (await response.json()).error || message
    } catch {}
    throw new Error(message)
  }
  return response
}

function showNotice(message) {
  notice.textContent = message || ''
  notice.hidden = !message
}

function stateLabel(machine) {
  if (machine.installationState && machine.state !== 'running') {
    const progress = machine.installProgress !== undefined ? ` ${machine.installProgress}%` : ''
    return `Installing${progress}`
  }
  return STATE_LABELS[machine.state] || machine.state
}

function card(machine) {
  let element = cards.get(machine.id)
  if (element) return element
  element = template.content.firstElementChild.cloneNode(true)
  element.dataset.id = machine.id
  for (const button of element.querySelectorAll('[data-action]')) {
    button.addEventListener('click', () => runAction(machine.id, button.dataset.action, button))
  }
  element.querySelector('.connect').addEventListener('toggle', (event) => {
    if (event.target.open) loadDetails(machine.id)
  })
  element.querySelector('.screen').addEventListener('toggle', (event) => {
    if (event.target.open) loadScreen(machine.id)
  })
  element.querySelector('.refresh').addEventListener('click', () => loadScreen(machine.id))
  cards.set(machine.id, element)
  list.append(element)
  return element
}

function render(machine) {
  const element = card(machine)
  element.dataset.state = machine.state
  element.querySelector('.name').textContent = machine.name
  element.querySelector('.specs').textContent = [
    machine.os,
    machine.memoryGb ? `${machine.memoryGb} GB RAM` : '',
    machine.cores ? `${machine.cores} vCPU${machine.cores === 1 ? '' : 's'}` : '',
    machine.diskSizeGb ? `${machine.diskSizeGb} GB disk` : '',
  ]
    .filter(Boolean)
    .join(' · ')

  const state = element.querySelector('.state')
  state.textContent = busy.has(machine.id) ? 'Working…' : stateLabel(machine)
  state.dataset.state = busy.has(machine.id) ? 'busy' : machine.state

  const error = element.querySelector('.error')
  error.textContent = machine.error || ''
  error.hidden = !machine.error

  const running = machine.state === 'running'
  const stopped = machine.state === 'stopped'
  const working = busy.has(machine.id) || machine.state === 'missing'
  const buttons = {
    start: stopped,
    stop: running,
    restart: running,
    'force-stop': !stopped && options.allowForceStop,
  }
  for (const [action, enabled] of Object.entries(buttons)) {
    const button = element.querySelector(`[data-action="${action}"]`)
    button.disabled = working || !enabled
  }
  element.querySelector('[data-action="force-stop"]').hidden = !options.allowForceStop
  element.querySelector('.screen').hidden = !options.allowScreen
  element.querySelector('.refresh').disabled = !running
  element.querySelector('.screen-note').hidden = running
  if (!running) element.querySelector('.screen img').hidden = true
}

async function refresh() {
  try {
    const data = await (await api('api/machines')).json()
    options = {allowForceStop: data.allowForceStop, allowScreen: data.allowScreen}
    const seen = new Set()
    for (const machine of data.machines) {
      seen.add(machine.id)
      render(machine)
    }
    for (const [id, element] of cards) {
      if (!seen.has(id)) {
        element.remove()
        cards.delete(id)
      }
    }
    showNotice('')
  } catch (error) {
    showNotice(error.message)
  }
}

const CONFIRM = {
  'force-stop': 'Force off cuts the power immediately. Unsaved work inside the machine is lost. Continue?',
  restart: 'Restart this machine? Unsaved work inside it may be lost.',
}

async function runAction(id, action, button) {
  if (CONFIRM[action] && !window.confirm(CONFIRM[action])) return
  busy.add(id)
  button.disabled = true
  await refresh()
  try {
    await api(`api/machines/${encodeURIComponent(id)}/${action}`, {method: 'POST'})
  } catch (error) {
    let message = error.message
    if (action === 'stop' && /time/i.test(message)) {
      message += ' The guest may be ignoring the shutdown request; shut it down from inside, or use Force off.'
    }
    window.alert(message)
  } finally {
    busy.delete(id)
    await refresh()
  }
}

function connectionHtml(details) {
  const host = location.hostname
  const fragment = document.createDocumentFragment()
  const forwards = details.portForwards || []
  if (details.connectHint) {
    const p = document.createElement('p')
    const code = document.createElement('code')
    code.textContent = details.connectHint
    p.append(code)
    fragment.append(p)
  }
  if (forwards.length === 0 && !details.connectHint) {
    const p = document.createElement('p')
    p.textContent =
      'No ports are forwarded to this machine yet, so it cannot be reached from your network. Ask the Umbrel owner to add a port forward (for example to port 3389 for Remote Desktop or 22 for SSH).'
    fragment.append(p)
  } else if (forwards.length > 0) {
    const ul = document.createElement('ul')
    for (const forward of forwards) {
      const li = document.createElement('li')
      const code = document.createElement('code')
      code.textContent = `${host}:${forward.hostPort}`
      li.append(code, ` → machine port ${forward.guestPort} (${forward.protocol.toUpperCase()})${portHint(forward.guestPort)}`)
      ul.append(li)
    }
    fragment.append(ul)
  }
  if (details.username) {
    const p = document.createElement('p')
    p.append('Username: ')
    const code = document.createElement('code')
    code.textContent = details.username
    p.append(code)
    fragment.append(p)
  }
  return fragment
}

function portHint(port) {
  return {22: ' · SSH', 3389: ' · Remote Desktop', 5900: ' · VNC', 80: ' · Web', 443: ' · Web'}[port] || ''
}

async function loadDetails(id) {
  const body = cards.get(id).querySelector('.connect-body')
  body.textContent = 'Loading…'
  try {
    const details = await (await api(`api/machines/${encodeURIComponent(id)}`)).json()
    body.replaceChildren(connectionHtml(details))
  } catch (error) {
    body.textContent = error.message
  }
}

async function loadScreen(id) {
  const element = cards.get(id)
  if (element.dataset.state !== 'running') return
  const img = element.querySelector('.screen img')
  const note = element.querySelector('.screen-note')
  try {
    const blob = await (await api(`api/machines/${encodeURIComponent(id)}/screen`)).blob()
    if (img.src.startsWith('blob:')) URL.revokeObjectURL(img.src)
    img.src = URL.createObjectURL(blob)
    img.hidden = false
    note.hidden = true
  } catch (error) {
    note.textContent = error.message
    note.hidden = false
  }
}

refresh()
setInterval(() => {
  if (!document.hidden) refresh()
}, 5000)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh()
})
