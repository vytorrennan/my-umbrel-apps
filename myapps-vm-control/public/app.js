'use strict'

const list = document.getElementById('machines')
const notice = document.getElementById('notice')
const template = document.getElementById('machine-template')
const toasts = document.getElementById('toasts')

const cards = new Map() // id -> {element, machine, details, screenLoop}
const busy = new Map() // id -> action
let options = {allowForceStop: true, allowScreen: true}
let loaded = false

const SCREEN_INTERVAL_MS = 4000
const POLL_INTERVAL_MS = 5000

const STATE = {
  running: {label: 'Running', tone: 'ok'},
  stopped: {label: 'Off', tone: 'off'},
  starting: {label: 'Starting', tone: 'busy'},
  stopping: {label: 'Shutting down', tone: 'busy'},
  restarting: {label: 'Restarting', tone: 'busy'},
  installing: {label: 'Installing', tone: 'busy'},
  missing: {label: 'Missing', tone: 'danger'},
}

const BUSY_LABEL = {
  start: 'Starting…',
  stop: 'Shutting down…',
  restart: 'Restarting…',
  'force-stop': 'Powering off…',
}

const DONE_MESSAGE = {
  start: (name) => `${name} is on.`,
  stop: (name) => `${name} is off.`,
  restart: (name) => `${name} restarted.`,
  'force-stop': (name) => `${name} was powered off.`,
}

const CONFIRM = {
  restart: {
    title: 'Restart this machine?',
    text: 'Programs running inside it will close. Save your work first.',
    ok: 'Restart',
  },
  'force-stop': {
    title: 'Force the machine off?',
    text: 'This cuts the power immediately, like pulling the plug. Anything unsaved inside the machine is lost. Use it only when Shut down does not work.',
    ok: 'Force off',
    danger: true,
  },
}

// --- Helpers -------------------------------------------------------------------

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

function toast(message, kind = 'info') {
  const element = document.createElement('div')
  element.className = `toast ${kind}`
  element.textContent = message
  toasts.append(element)
  setTimeout(() => {
    element.classList.add('leaving')
    setTimeout(() => element.remove(), 300)
  }, kind === 'error' ? 7000 : 3500)
}

function showNotice(message) {
  document.getElementById('notice-text').textContent = message || ''
  notice.hidden = !message
}

function confirmAction(action) {
  const config = CONFIRM[action]
  if (!config) return Promise.resolve(true)
  const dialog = document.getElementById('confirm')
  document.getElementById('confirm-title').textContent = config.title
  document.getElementById('confirm-text').textContent = config.text
  const ok = document.getElementById('confirm-ok')
  ok.textContent = config.ok
  ok.classList.toggle('danger', Boolean(config.danger))
  dialog.returnValue = 'cancel'
  ok.onclick = () => dialog.close('ok')
  document.getElementById('confirm-cancel').onclick = () => dialog.close('cancel')
  dialog.showModal()
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), {once: true})
  })
}

async function copyText(text, button) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
    } else {
      // Clipboard API needs HTTPS; fall back for plain-HTTP Umbrel URLs
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.className = 'offscreen'
      document.body.append(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      if (!ok) throw new Error('copy failed')
    }
    button.classList.add('done')
    button.querySelector('use').setAttribute('href', '#i-check')
    button.querySelector('span').textContent = 'Copied'
    setTimeout(() => {
      button.classList.remove('done')
      button.querySelector('use').setAttribute('href', '#i-copy')
      button.querySelector('span').textContent = 'Copy'
    }, 1800)
  } catch {
    toast('Could not copy. Select the text and copy it manually.', 'error')
  }
}

function svgIcon(id) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', 'icon')
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
  use.setAttribute('href', `#${id}`)
  svg.append(use)
  return svg
}

// --- Rendering -----------------------------------------------------------------

function stateInfo(machine) {
  const action = busy.get(machine.id)
  if (action) return {label: BUSY_LABEL[action], tone: 'busy'}
  if (machine.installationState && machine.state !== 'running') {
    const progress = machine.installProgress !== undefined ? ` ${machine.installProgress}%` : ''
    return {label: `Installing${progress}`, tone: 'busy'}
  }
  return STATE[machine.state] || {label: machine.state, tone: 'busy'}
}

function createCard(machine) {
  const element = template.content.firstElementChild.cloneNode(true)
  element.dataset.id = machine.id
  for (const button of element.querySelectorAll('[data-action]')) {
    button.addEventListener('click', () => runAction(machine.id, button.dataset.action))
  }
  const screen = element.querySelector('.screen')
  element.querySelector('.fullscreen').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen()
    else screen.requestFullscreen?.().catch(() => {})
  })
  const entry = {element, machine, details: null, screenTimer: null, screenLoading: false}
  cards.set(machine.id, entry)
  list.append(element)
  return entry
}

function render(machine) {
  const entry = cards.get(machine.id) || createCard(machine)
  const previousState = entry.machine.state
  entry.machine = machine
  const {element} = entry

  element.querySelector('.name').textContent = machine.name
  const os = element.querySelector('.os')
  os.textContent = machine.os || ''
  os.hidden = !machine.os

  setSpec(element, '.spec-cpu', machine.cores ? `${machine.cores} vCPU${machine.cores === 1 ? '' : 's'}` : '')
  setSpec(element, '.spec-memory', machine.memoryGb ? `${machine.memoryGb} GB RAM` : '')
  setSpec(element, '.spec-disk', machine.diskSizeGb ? `${machine.diskSizeGb} GB disk` : '')

  const info = stateInfo(machine)
  const status = element.querySelector('.status')
  status.dataset.tone = info.tone
  status.querySelector('.status-text').textContent = info.label

  const error = element.querySelector('.error')
  error.textContent = machine.error || ''
  error.hidden = !machine.error

  renderActions(entry)
  renderScreen(entry)

  if (!entry.details || previousState !== machine.state) loadDetails(entry)
}

function setSpec(element, selector, text) {
  const item = element.querySelector(selector)
  item.querySelector('span').textContent = text
  item.hidden = !text
}

function renderActions(entry) {
  const {element, machine} = entry
  const action = busy.get(machine.id)
  const running = machine.state === 'running'
  const stopped = machine.state === 'stopped'
  const transitional = !running && !stopped && machine.state !== 'missing'

  const visible = {
    start: stopped,
    stop: running,
    restart: running,
    'force-stop': options.allowForceStop && (running || transitional),
  }
  for (const [name, show] of Object.entries(visible)) {
    const button = element.querySelector(`[data-action="${name}"]`)
    // Keep the pressed button visible while its request is in flight
    button.hidden = !(show || action === name)
    button.disabled = Boolean(action)
    const pending = action === name
    const label = button.querySelector('span:not(.spinner)')
    label.dataset.idle ??= label.textContent
    label.textContent = pending ? BUSY_LABEL[name] : label.dataset.idle
    const icon = button.querySelector('.icon, .spinner')
    if (pending && !button.querySelector('.spinner')) {
      const spinner = document.createElement('span')
      spinner.className = 'spinner'
      icon.replaceWith(spinner)
    } else if (!pending && button.querySelector('.spinner')) {
      const id = {start: 'i-play', stop: 'i-power', restart: 'i-restart', 'force-stop': 'i-bolt'}[name]
      button.querySelector('.spinner').replaceWith(svgIcon(id))
    }
  }
}

// --- Screen --------------------------------------------------------------------

function renderScreen(entry) {
  const {element, machine} = entry
  const screen = element.querySelector('.screen')
  const img = screen.querySelector('img')
  const text = screen.querySelector('.screen-empty-text')
  const action = busy.get(machine.id)
  const running = machine.state === 'running'
  const canShow = options.allowScreen && running

  let mode
  if (action || !['running', 'stopped', 'missing'].includes(machine.state)) {
    mode = 'busy'
    text.textContent = action ? BUSY_LABEL[action] : stateInfo(machine).label + '…'
  } else if (canShow && !img.hidden) {
    mode = 'live'
  } else if (canShow) {
    mode = 'off'
    text.textContent = 'Connecting to screen…'
  } else {
    mode = 'off'
    text.textContent = running ? 'Machine is running' : machine.state === 'missing' ? 'Machine not found' : 'Machine is off'
    img.hidden = true
  }
  screen.dataset.mode = mode
  screen.querySelector('.live-badge').hidden = mode !== 'live'
  screen.querySelector('.fullscreen').hidden = mode !== 'live'
  img.alt = `Screen of ${machine.name}`

  if (canShow && !action) startScreenLoop(entry)
  else stopScreenLoop(entry)
}

function startScreenLoop(entry) {
  if (entry.screenTimer !== null || entry.screenLoading) return
  const tick = async () => {
    entry.screenTimer = null
    if (document.hidden || entry.machine.state !== 'running' || busy.has(entry.machine.id)) return
    entry.screenLoading = true
    const img = entry.element.querySelector('.screen img')
    try {
      const blob = await (await api(`api/machines/${encodeURIComponent(entry.machine.id)}/screen`)).blob()
      const url = URL.createObjectURL(blob)
      await new Promise((resolve) => {
        const next = new Image()
        next.onload = next.onerror = resolve
        next.src = url
      })
      const old = img.src
      img.src = url
      img.hidden = false
      if (old.startsWith('blob:')) URL.revokeObjectURL(old)
    } catch {
      // Keep the last frame; the next tick retries
    } finally {
      entry.screenLoading = false
    }
    // Schedule before re-rendering so renderScreen doesn't start a second loop
    if (entry.machine.state === 'running' && !busy.has(entry.machine.id)) {
      entry.screenTimer = setTimeout(tick, SCREEN_INTERVAL_MS)
    }
    renderScreen(entry)
  }
  entry.screenTimer = setTimeout(tick, 0)
}

function stopScreenLoop(entry) {
  if (entry.screenTimer !== null) clearTimeout(entry.screenTimer)
  entry.screenTimer = null
}

// --- Connect -------------------------------------------------------------------

async function loadDetails(entry) {
  try {
    const details = await (await api(`api/machines/${encodeURIComponent(entry.machine.id)}`)).json()
    entry.details = details
    renderConnect(entry)
  } catch (error) {
    if (!entry.details) {
      const box = entry.element.querySelector('.connect-list')
      box.replaceChildren(Object.assign(document.createElement('p'), {className: 'muted', textContent: error.message}))
    }
  }
}

function connectRow(icon, value, note) {
  const row = document.createElement('div')
  row.className = 'connect-row'
  const code = document.createElement('code')
  code.textContent = value
  if (note) code.append(Object.assign(document.createElement('small'), {textContent: note}))
  const copy = document.createElement('button')
  copy.type = 'button'
  copy.className = 'copy'
  copy.append(svgIcon('i-copy'), Object.assign(document.createElement('span'), {textContent: 'Copy'}))
  copy.addEventListener('click', () => copyText(value, copy))
  row.append(svgIcon(icon), code, copy)
  return row
}

const PORT_NAMES = {22: 'SSH', 3389: 'Remote Desktop', 5900: 'VNC', 80: 'Web', 443: 'Web'}

function renderConnect(entry) {
  const {details} = entry
  const box = entry.element.querySelector('.connect-list')
  const rows = []
  if (details.connectHint) rows.push(connectRow('i-terminal', details.connectHint))
  for (const forward of details.portForwards || []) {
    const name = PORT_NAMES[forward.guestPort]
    rows.push(
      connectRow(
        'i-plug',
        `${location.hostname}:${forward.hostPort}`,
        `${name ? `${name} · ` : ''}machine port ${forward.guestPort}/${forward.protocol}`,
      ),
    )
  }
  if (rows.length === 0) {
    rows.push(
      Object.assign(document.createElement('p'), {
        className: 'muted',
        textContent: 'No connection details yet. Ask the Umbrel owner how to reach this machine.',
      }),
    )
  }
  box.replaceChildren(...rows)
}

// --- Data ----------------------------------------------------------------------

async function refresh() {
  try {
    const data = await (await api('api/machines')).json()
    options = {allowForceStop: data.allowForceStop, allowScreen: data.allowScreen}
    if (!loaded) {
      list.replaceChildren()
      loaded = true
    }
    const seen = new Set()
    for (const machine of data.machines) {
      seen.add(machine.id)
      render(machine)
    }
    for (const [id, entry] of cards) {
      if (!seen.has(id)) {
        stopScreenLoop(entry)
        entry.element.remove()
        cards.delete(id)
      }
    }
    showNotice('')
  } catch (error) {
    showNotice(error.message)
    if (!loaded) list.replaceChildren()
  }
}

async function runAction(id, action) {
  const entry = cards.get(id)
  if (!entry || busy.has(id)) return
  if (!(await confirmAction(action))) return
  busy.set(id, action)
  render(entry.machine)
  try {
    const machine = await (await api(`api/machines/${encodeURIComponent(id)}/${action}`, {method: 'POST'})).json()
    busy.delete(id)
    render({...entry.machine, ...machine})
    toast(DONE_MESSAGE[action](entry.machine.name))
  } catch (error) {
    busy.delete(id)
    let message = error.message
    if (action === 'stop' && /time/i.test(message)) {
      message += ' The machine may be ignoring the request. Shut it down from inside, or use Force off.'
    }
    toast(message, 'error')
    render(entry.machine)
  }
  refresh()
}

refresh()
setInterval(() => {
  if (!document.hidden) refresh()
}, POLL_INTERVAL_MS)
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return
  refresh()
  for (const entry of cards.values()) renderScreen(entry)
})
