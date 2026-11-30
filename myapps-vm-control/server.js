'use strict'

// Lets Umbrel members power their assigned virtual machines on and off
// through umbrelOS's MCP endpoint. The MCP token is read from a file on the
// Umbrel host and never leaves this process: the browser only sees the
// operations listed in ACTIONS, for the machines listed in MACHINE_IDS.

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const PORT = Number(process.env.PORT || 8080)
const CONFIG_FILE = process.env.CONFIG_FILE || '/config/config.env'
const DEFAULT_MCP_URL = 'http://10.21.0.1/mcp'
const PROTOCOL_VERSION = '2026-07-28'
const VERSION = process.env.APP_VERSION || 'dev'
const PUBLIC_DIR = path.join(__dirname, 'public')

// Browser-facing action -> MCP tool. Deleting, reconfiguring, and console
// input are left out on purpose.
const ACTIONS = {
  start: 'start_machine',
  stop: 'stop_machine',
  restart: 'restart_machine',
  'force-stop': 'force_stop_machine',
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

// --- Config -----------------------------------------------------------------

// KEY=VALUE lines; blank lines and # comments are ignored. Read on every
// request so edits apply without restarting the app.
function readConfig() {
  let text
  try {
    text = fs.readFileSync(CONFIG_FILE, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new HttpError(503, `Setup needed: the config file is missing on the Umbrel host. See the app's README.`)
    }
    if (error.code === 'EACCES') {
      throw new HttpError(503, 'Setup needed: the app cannot read its config file. Make it owned by user umbrel (uid 1000).')
    }
    throw error
  }

  const values = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const equals = line.indexOf('=')
    if (equals === -1) continue
    const key = line.slice(0, equals).trim()
    let value = line.slice(equals + 1).trim()
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1)
    values[key] = value
  }

  const token = values.UMBREL_MCP_TOKEN || ''
  if (!/^umbrelmcp_[0-9a-f]+_\S+$/.test(token)) {
    throw new HttpError(503, 'Setup needed: UMBREL_MCP_TOKEN in the config file is missing or malformed.')
  }
  const machineIds = (values.MACHINE_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
  if (machineIds.length === 0) {
    throw new HttpError(503, 'Setup needed: list at least one machine in MACHINE_IDS in the config file.')
  }

  return {
    token,
    machineIds,
    url: values.UMBREL_MCP_URL || DEFAULT_MCP_URL,
    allowForceStop: /^(1|true|yes)$/i.test(values.ALLOW_FORCE_STOP || 'true'),
    allowScreen: /^(1|true|yes)$/i.test(values.ALLOW_SCREEN || 'true'),
    connectHint: values.CONNECT_HINT || '',
  }
}

// --- MCP client ---------------------------------------------------------------

function redact(message, config) {
  return String(message).split(config.token).join('<token>')
}

async function mcpPost(config, message, headers = {}, timeoutMs = 30_000) {
  let response
  try {
    response = await fetch(config.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const reason = error.name === 'TimeoutError' ? 'timed out' : redact(error.cause?.message || error.message, config)
    throw new HttpError(502, `Could not reach umbrelOS (${reason}).`)
  }

  if (response.status === 401) {
    throw new HttpError(502, 'umbrelOS rejected the MCP token. Check that AI agents (MCP) is on and the token was not revoked.')
  }
  const text = await response.text()
  if (message.id === undefined) return {headers: response.headers, body: null}
  if (!response.ok && !text) throw new HttpError(502, `umbrelOS answered HTTP ${response.status}.`)

  // Streamable HTTP answers with plain JSON or an SSE stream of JSON-RPC
  // messages; take the one that answers this request.
  const candidates = []
  if ((response.headers.get('content-type') || '').includes('text/event-stream')) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n')
      if (data) candidates.push(data)
    }
  } else {
    candidates.push(text)
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        if (item && item.id === message.id) return {headers: response.headers, body: item}
      }
    } catch {
      // Ignore non-JSON events
    }
  }
  throw new HttpError(502, `Unexpected reply from umbrelOS (HTTP ${response.status}).`)
}

let nextId = 1

// The endpoint is stateless, so each call carries its own handshake
async function callTool(config, name, args, timeoutMs) {
  const init = await mcpPost(config, {
    jsonrpc: '2.0',
    id: nextId++,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: {name: 'umbrel-vm-control', version: VERSION},
    },
  })
  if (init.body.error) throw new HttpError(502, `umbrelOS refused the MCP handshake: ${init.body.error.message}`)

  const sessionHeaders = {'mcp-protocol-version': init.body.result?.protocolVersion || PROTOCOL_VERSION}
  const sessionId = init.headers.get('mcp-session-id')
  if (sessionId) sessionHeaders['mcp-session-id'] = sessionId
  await mcpPost(config, {jsonrpc: '2.0', method: 'notifications/initialized'}, sessionHeaders)

  const reply = await mcpPost(
    config,
    {jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: {name, arguments: args}},
    sessionHeaders,
    timeoutMs,
  )
  if (reply.body.error) throw new HttpError(502, `umbrelOS error: ${reply.body.error.message}`)

  const content = reply.body.result?.content || []
  const text = content.find((item) => item.type === 'text')?.text || ''
  if (reply.body.result?.isError) {
    if (text.includes('[permission-denied]')) {
      throw new HttpError(403, 'umbrelOS has not granted this machine to AI agents. The owner can allow it in Settings → AI agents (MCP).')
    }
    throw new HttpError(502, redact(text.replace(/^\[[\w-]+\]\s*/, '') || `${name} failed.`, config))
  }
  return {text, content}
}

async function callToolJson(config, name, args, timeoutMs) {
  const {text} = await callTool(config, name, args, timeoutMs)
  return JSON.parse(text)
}

// --- Machine views ------------------------------------------------------------

function summary(machine) {
  return {
    id: machine.id,
    name: machine.name,
    os: [machine.os?.name, machine.os?.version].filter(Boolean).join(' · '),
    state: machine.state,
    installationState: machine.installationState,
    installProgress: machine.installProgress,
    error: machine.error,
    cores: machine.cores,
    memoryGb: machine.memoryGb,
    diskSizeGb: machine.diskSizeGb,
  }
}

async function listMachines(config) {
  const all = await callToolJson(config, 'list_machines', {})
  const byId = new Map(all.map((machine) => [machine.id, machine]))
  return config.machineIds.map((id) =>
    byId.has(id) ? summary(byId.get(id)) : {id, name: id, state: 'missing', error: 'This machine no longer exists.'},
  )
}

function assertAllowed(config, id) {
  if (!config.machineIds.includes(id)) throw new HttpError(404, 'Unknown machine.')
}

// --- HTTP ---------------------------------------------------------------------

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
}

function send(response, status, body, contentType = 'application/json; charset=utf-8') {
  response.writeHead(status, {...SECURITY_HEADERS, 'content-type': contentType, 'cache-control': 'no-store'})
  response.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
}

// Requires a custom header and a same-origin fetch so another site cannot
// drive the actions with the viewer's Umbrel session (CSRF).
function assertSameOriginAction(request) {
  if (request.headers['x-vm-control'] !== '1') throw new HttpError(403, 'Forbidden.')
  const site = request.headers['sec-fetch-site']
  if (site && site !== 'same-origin') throw new HttpError(403, 'Forbidden.')
}

async function route(request, response) {
  const url = new URL(request.url, 'http://localhost')
  const parts = url.pathname.split('/').filter(Boolean)

  if (request.method === 'GET' && url.pathname === '/healthz') return send(response, 200, {ok: true})

  if (request.method === 'GET' && STATIC_FILES[url.pathname]) {
    const [file, type] = STATIC_FILES[url.pathname]
    return send(response, 200, fs.readFileSync(path.join(PUBLIC_DIR, file)), type)
  }

  if (parts[0] !== 'api') throw new HttpError(404, 'Not found.')
  const config = readConfig()

  // GET /api/machines
  if (request.method === 'GET' && parts.length === 2 && parts[1] === 'machines') {
    return send(response, 200, {
      machines: await listMachines(config),
      allowForceStop: config.allowForceStop,
      allowScreen: config.allowScreen,
    })
  }

  if (parts[1] !== 'machines' || !parts[2]) throw new HttpError(404, 'Not found.')
  const id = decodeURIComponent(parts[2])
  assertAllowed(config, id)

  // GET /api/machines/:id — connection details
  if (request.method === 'GET' && parts.length === 3) {
    const details = await callToolJson(config, 'get_machine_details', {machineId: id})
    return send(response, 200, {
      ...summary(details),
      username: details.username,
      connectHint: config.connectHint,
      portForwards: (details.portForwards || []).map(({protocol, hostPort, guestPort}) => ({protocol, hostPort, guestPort})),
    })
  }

  // GET /api/machines/:id/screen — read-only screenshot
  if (request.method === 'GET' && parts.length === 4 && parts[3] === 'screen') {
    if (!config.allowScreen) throw new HttpError(403, 'Screen preview is turned off.')
    const {content} = await callTool(config, 'get_machine_screenshot', {machineId: id}, 30_000).catch((error) => {
      if (error.status === 502 && error.message === 'get_machine_screenshot failed.') {
        throw new HttpError(409, 'The screen is only available while the machine is running.')
      }
      throw error
    })
    const image = content.find((item) => item.type === 'image')
    if (!image) throw new HttpError(502, 'umbrelOS returned no screenshot.')
    return send(response, 200, Buffer.from(image.data, 'base64'), image.mimeType || 'image/jpeg')
  }

  // POST /api/machines/:id/:action
  if (request.method === 'POST' && parts.length === 4 && Object.hasOwn(ACTIONS, parts[3])) {
    assertSameOriginAction(request)
    const action = parts[3]
    if (action === 'force-stop' && !config.allowForceStop) throw new HttpError(403, 'Force off is turned off.')
    console.log(`${new Date().toISOString()} ${action} ${id}`)
    // A graceful shutdown waits for the guest, so allow it time
    const result = await callToolJson(config, ACTIONS[action], {machineId: id}, 240_000)
    return send(response, 200, summary(result))
  }

  throw new HttpError(404, 'Not found.')
}

const server = http.createServer((request, response) => {
  route(request, response).catch((error) => {
    const status = error instanceof HttpError ? error.status : 500
    if (status >= 500 && !(error instanceof HttpError)) console.error(error)
    send(response, status, {error: error instanceof HttpError ? error.message : 'Internal error.'})
  })
})

server.requestTimeout = 300_000
server.listen(PORT, () => console.log(`VM Control ${VERSION} listening on ${PORT}, config ${CONFIG_FILE}`))

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)))
}
