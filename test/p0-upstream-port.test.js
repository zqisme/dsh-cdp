// P0 port from upstream v0.5.3: reliability fixes that the fork did not have.
// Each test pins one of the items ported in sync/upstream-0.5.4.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CdpConnection,
  CdpError,
  FailureKind,
  PageSessions,
  selectOption,
  waitFor,
} from '../lib/cdp.js'
import { BrowserSession, apply, runCommand, __test as indexTest } from '../lib/index.js'
import { discover } from '../lib/discover.js'

class FakeSocket {
  constructor() {
    this.readyState = 0
    this.sent = []
    this.listeners = new Map()
    this.responder = null
  }

  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  emit(type, event = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
  }

  open() {
    this.readyState = 1
    this.emit('open')
  }

  close() {
    this.readyState = 3
    this.emit('close')
  }

  send(data) {
    const message = JSON.parse(data)
    this.sent.push(message)
    if (this.responder !== null) {
      const outcome = this.responder(message)
      queueMicrotask(() => {
        if (outcome && typeof outcome === 'object' && 'error' in outcome) {
          this.emit('message', { data: JSON.stringify({ id: message.id, error: outcome.error }) })
        } else {
          this.emit('message', { data: JSON.stringify({ id: message.id, result: outcome }) })
        }
      })
    }
  }

  event(method, params, sessionId) {
    this.emit('message', { data: JSON.stringify({ method, params, sessionId }) })
  }
}

async function attached(responder = () => ({})) {
  const socket = new FakeSocket()
  socket.responder = (message) => {
    if (message.method === 'Target.attachToTarget') return { sessionId: 'S1' }
    return responder(message)
  }
  const connection = new CdpConnection('ws://x/devtools/browser/p0', {
    callTimeoutMs: 1000,
    socketFactory: () => socket,
  })
  const pending = connection.open({ timeoutMs: 500 })
  socket.open()
  await pending
  const pages = new PageSessions(connection, { dialogPolicy: 'ignore' })
  const session = await pages.acquire('T1')
  return { socket, connection, pages, session }
}

const until = async (predicate, timeoutMs = 3000) => {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not reached in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

// --- multi-select validates every value before mutating ----------------------

test('multi-select rejects missing options without mutating the selection', async () => {
  const options = [
    { value: 'a', label: 'A', selected: true },
    { value: 'b', label: 'B', selected: false },
  ]
  let events = 0
  const select = {
    tagName: 'SELECT',
    multiple: true,
    options,
    value: '',
    dispatchEvent: () => {
      events += 1
    },
  }
  const connection = {
    async send(method, params) {
      assert.equal(method, 'Runtime.evaluate')
      const value = new Function('document', 'Event', `return ${params.expression}`)(
        { querySelector: () => select },
        class FakeEvent {},
      )
      return { result: { value } }
    },
  }
  await assert.rejects(
    selectOption(connection, 'S1', { selector: '#s', values: ['a', 'nope'] }),
    (error) => error instanceof CdpError && /no option matching/.test(error.message) && error.missing?.[0] === 'nope',
  )
  assert.equal(options[0].selected, true)
  assert.equal(events, 0)
})

// --- dialog closed by the user clears the pending record ---------------------

test('javascriptDialogClosed clears a pending dialog', async () => {
  const { socket, session } = await attached()
  socket.event('Page.javascriptDialogOpening', { type: 'confirm', message: 'sure?' }, session.sessionId)
  assert.notEqual(session.pendingDialog(), null)
  socket.event('Page.javascriptDialogClosed', { result: false }, session.sessionId)
  assert.equal(session.pendingDialog(), null)
  assert.equal(session.dialogEntries()[0].closedByUser, true)

  // A failed answer keeps the pending record for a retry.
  socket.event('Page.javascriptDialogOpening', { type: 'confirm', message: 'again?' }, session.sessionId)
  socket.responder = (message) => {
    if (message.method === 'Target.attachToTarget') return { sessionId: 'S2' }
    if (message.method === 'Page.handleJavaScriptDialog') {
      return { error: { code: -1, message: 'dialog already gone' } }
    }
    return {}
  }
  await assert.rejects(session.answerPendingDialog({ accept: true }), /dialog already gone/)
  assert.notEqual(session.pendingDialog(), null)
})

// --- waitForOpen refuses a socket that closed before adoption ---------------

test('waitForOpen refuses a socket that closed before the next approval poll', async () => {
  const socket = new FakeSocket()
  const connection = new CdpConnection('ws://x/devtools/browser/closed', { socketFactory: () => socket })
  await assert.rejects(
    connection.open({ timeoutMs: 5 }),
    (error) => error instanceof CdpError && error.kind === FailureKind.AwaitingApproval,
  )
  socket.open()
  await new Promise((resolve) => setImmediate(resolve))
  socket.close()
  await new Promise((resolve) => setImmediate(resolve))
  await assert.rejects(
    connection.waitForOpen({ timeoutMs: 20 }),
    (error) => error instanceof CdpError && error.kind === FailureKind.Unreachable,
  )
  let notified = 0
  connection.onClose(() => {
    notified += 1
  })
  assert.equal(notified, 1)
})

test('waitForOpen refuses a socket that closes while the wait is pending', async () => {
  const socket = new FakeSocket()
  const connection = new CdpConnection('ws://x/devtools/browser/pending', { socketFactory: () => socket })
  await assert.rejects(
    connection.open({ timeoutMs: 5 }),
    (error) => error instanceof CdpError && error.kind === FailureKind.AwaitingApproval,
  )
  const waiting = connection.waitForOpen({ timeoutMs: 500 })
  socket.open()
  socket.close()
  await assert.rejects(
    waiting,
    (error) => error instanceof CdpError && error.kind === FailureKind.Unreachable,
  )
})

// --- wait gone requires the document to leave loading, pollMs is clamped -----

test('wait selector gone requires the document to leave loading and clamps pollMs', async () => {
  let expression = null
  const connection = {
    async send(method, params) {
      expression = params.expression
      return { result: { value: { ok: true, waitedMs: 0 } } }
    },
  }
  await waitFor(connection, 'S1', { selector: '#spinner', gone: true, timeoutMs: 100, pollMs: 1e9 })
  assert.match(expression, /readyState !== 'loading'/)
  assert.match(expression, /setTimeout\(r, 1000\)/)
})

// --- parameter caps ----------------------------------------------------------

test('settleMs is finite and bounded', () => {
  assert.equal(indexTest.resolveSettleMs(undefined), 400)
  assert.equal(indexTest.resolveSettleMs(250), 250)
  assert.throws(() => indexTest.resolveSettleMs(Infinity), /settleMs/)
  assert.throws(() => indexTest.resolveSettleMs(-1), /settleMs/)
  assert.throws(() => indexTest.resolveSettleMs(20_000), /settleMs/)
})

test('drag steps, type delayMs and assert waits are bounded', async () => {
  const cmd = {
    maxOutputBytes: 24_000,
    config: { strictTabs: false },
    ownsTab: () => true,
    beginActivity() {},
    endActivity() {},
    async audit() {},
  }
  await assert.rejects(
    runCommand(cmd, 'drag', { fromX: 0, fromY: 0, toX: 10, toY: 10, steps: 201 }),
    /drag steps must be an integer from 1 to 200/,
  )
  await assert.rejects(
    runCommand(cmd, 'drag', { fromX: 0, fromY: 0, toX: 10, toY: 10, steps: 1.5 }),
    /drag steps must be an integer/,
  )
  await assert.rejects(
    runCommand(cmd, 'type', { text: 'x', delayMs: 5001 }),
    /type delayMs must be a finite number from 0 to 5000/,
  )
  await assert.rejects(
    runCommand(cmd, 'assert', { checks: [{ type: 'js', expression: 'true', waitMs: 5001 }] }),
    /assert waitMs must be a finite number from 0 to 5000/,
  )
  await assert.rejects(
    runCommand(cmd, 'assert', {
      checks: Array.from({ length: 7 }, () => ({ type: 'js', expression: 'true', waitMs: 5000 })),
    }),
    /assert total wait across checks must be at most 30000ms/,
  )
})

// --- a pinned dataDir does not fall back to probing extra HTTP ports --------

test('an explicit dataDir does not probe other HTTP debug ports', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cdp-pinned-'))
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end('{"webSocketDebuggerUrl":"ws://127.0.0.1/devtools/browser/other"}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const originalFetch = globalThis.fetch
  let fetches = 0
  globalThis.fetch = async (...args) => {
    fetches += 1
    return originalFetch(...args)
  }
  try {
    const { candidates } = await discover({
      explicitDataDir: dir,
      ports: [port],
      includeHttp: true,
      platform: 'linux',
      env: {},
    })
    assert.equal(candidates.length, 0)
    assert.equal(fetches, 0)
  } finally {
    globalThis.fetch = originalFetch
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

// --- disconnect cancels an in-flight handshake -------------------------------

test('disconnect cancels an in-flight handshake and keeps ownership cleared', async () => {
  const sockets = []
  class StubSocket extends FakeSocket {
    constructor() {
      super()
      sockets.push(this)
    }
  }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cdp-cancel-'))
  const server = createServer((req, res) => {
    res.statusCode = 404
    res.end('not found')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await writeFile(join(dir, 'DevToolsActivePort'), `${server.address().port}\n/devtools/browser/fake\n`)
    const previous = globalThis.WebSocket
    globalThis.WebSocket = StubSocket
    const session = new BrowserSession(
      {},
      { dataDir: dir, ports: [], autoConnect: false, idleDisconnectMs: 0 },
    )
    try {
      const connecting = session.connect()
      await until(() => sockets.length === 1)
      await session.disconnect()
      assert.equal(session.state, 'disconnected')
      assert.equal(sockets[0].readyState, 3)
      sockets[0].open()
      await new Promise((resolve) => setTimeout(resolve, 25))
      assert.equal(session.state, 'disconnected')
      await connecting.catch(() => {})
    } finally {
      await session.dispose().catch(() => {})
      globalThis.WebSocket = previous
    }
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

// --- route accepts GET/POST only and JSON bodies -----------------------------

test('HTTP route enforces method and content type', async () => {
  const routes = new Map()
  const disposers = []
  const ctx = {
    get: (name) => (name === 'connection' ? { admit: () => ({ peer: { id: 'peer' } }) } : undefined),
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    inject(names, callback) {
      if (names.includes('connection.authentication')) {
        callback({ effect: ctx.effect, get: ctx.get })
      }
    },
    logger: { warn() {} },
  }
  apply(ctx, { autoConnect: false })
  const invoke = async (path, req, body = '') => {
    const res = {
      status: null,
      body: null,
      writeHead(status) {
        this.status = status
      },
      end(body) {
        this.body = body
      },
    }
    const request = {
      ...req,
      async *[Symbol.asyncIterator]() {
        if (body !== '') yield Buffer.from(body)
      },
    }
    await routes.get(path).handler(request, res)
    return { status: res.status, body: JSON.parse(res.body) }
  }
  try {
    const getStop = await invoke('/api/dsh-cdp', {
      method: 'GET',
      url: '/api/dsh-cdp?cmd=stop',
      headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(getStop.status, 405)

    const status = await invoke('/api/dsh-cdp', {
      method: 'GET',
      url: '/api/dsh-cdp?cmd=status',
      headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(status.status, 200)

    const plain = await invoke('/api/dsh-cdp', {
      method: 'POST',
      url: '/api/dsh-cdp?cmd=status',
      headers: { host: '127.0.0.1:3080', 'content-type': 'text/plain' },
    })
    assert.equal(plain.status, 415)

    const put = await invoke('/api/dsh-cdp', {
      method: 'PUT',
      url: '/api/dsh-cdp?cmd=status',
      headers: { host: '127.0.0.1:3080' },
    })
    assert.equal(put.status, 405)

    const getTabs = await invoke('/api/dsh-cdp', {
      method: 'GET',
      url: '/api/dsh-cdp?cmd=tabs',
      headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(getTabs.status, 405)

    const getBrowsers = await invoke('/api/dsh-cdp', {
      method: 'GET',
      url: '/api/dsh-cdp?cmd=browsers',
      headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(getBrowsers.status, 200)

    const jsonCharset = await invoke('/api/dsh-cdp', {
      method: 'POST',
      url: '/api/dsh-cdp?cmd=status',
      headers: { host: '127.0.0.1:3080', 'content-type': 'application/json; charset=utf-8' },
    }, '{}')
    assert.equal(jsonCharset.status, 200)
  } finally {
    for (const dispose of disposers) await dispose()
  }
})
