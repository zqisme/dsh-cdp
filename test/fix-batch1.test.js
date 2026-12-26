// Batch 1 fixes: real defects found in the v0.5.4 sync, fixed rather than left
// as "upstream does it this way". One test per fix.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CdpConnection,
  CdpError,
  FailureKind,
  PageSessions,
  fitJsonToBytes,
  waitFor,
} from '../lib/cdp.js'
import { apply, runCommand } from '../lib/index.js'

const MAX_BYTES = 24_000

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
    if (message.method === 'Target.getTargets') {
      return { targetInfos: [{ type: 'page', targetId: 'T1', url: 'https://example.test/' }] }
    }
    return responder(message)
  }
  const connection = new CdpConnection('ws://x/devtools/browser/fix', {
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

// --- A. wait options spelled as null mean "default", not zero --------------

test('wait treats timeoutMs/pollMs null as the default, not 0', async () => {
  let expression = null
  const connection = {
    async send(method, params) {
      expression = params.expression
      return { result: { value: { ok: true, waitedMs: 0 } } }
    },
  }
  await waitFor(connection, 'S1', { text: 'x', timeoutMs: null, pollMs: null })
  assert.match(expression, /const deadline = started \+ 8000/)
  assert.match(expression, /setTimeout\(r, 100\)/)
})

// --- B. the serialized-byte cap does not mislabel or double-trim ----------

test('fitJsonToBytes can use the caller vocabulary instead of "truncated"', () => {
  const out = fitJsonToBytes({ value: 'x'.repeat(2_000) }, 200, { flag: 'trimmed' })
  assert.equal(out.trimmed, true)
  assert.equal('truncated' in out, false)
  assert.ok(Buffer.byteLength(JSON.stringify(out), 'utf8') <= 200)
})

function consoleSession(result) {
  const connection = {
    async send(method) {
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ type: 'page', targetId: 'T1', url: 'https://example.test/' }] }
      }
      return {}
    },
  }
  const pageSession = {
    sessionId: 'S1',
    connection,
    consoleEntries() {
      return result
    },
    dialogEntries() {
      return []
    },
    pendingDialog() {
      return null
    },
  }
  return {
    maxOutputBytes: MAX_BYTES,
    config: { strictTabs: false },
    ownsTab: () => true,
    beginActivity() {},
    endActivity() {},
    async audit() {},
    async require() {
      return connection
    },
    async page() {
      return pageSession
    },
  }
}

test('a console result that fits the envelope budget is returned untouched', async () => {
  // The console handler's budget is `maxOutputBytes - envelope`, so a result
  // sized to fill it must come back with its text intact and no `truncated`
  // marker. Before the fix the old 16-byte reserve clipped it a second time.
  for (let pad = 23_990; pad > 22_000; pad -= 1) {
    const result = { entries: [{ level: 'log', text: 'y'.repeat(pad) }], total: 1, trimmed: false }
    const out = await runCommand(consoleSession(result), 'console', { tabId: 'T1' })
    if (out.entries[0].text.length !== pad) continue
    assert.equal('truncated' in out, false, 'a fitting response must not gain a truncated marker')
    assert.equal(out.trimmed, false)
    return
  }
  assert.fail('no fitting console payload found')
})

test('an over-budget console capture reports trimmed, not truncated', async () => {
  const { socket, connection, session: pageSession } = await attached()
  for (let i = 0; i < 40; i += 1) {
    socket.event(
      'Runtime.consoleAPICalled',
      { type: 'log', args: [{ type: 'string', value: 'z'.repeat(2_000) }] },
      pageSession.sessionId,
    )
  }
  const cmd = {
    maxOutputBytes: MAX_BYTES,
    config: { strictTabs: false },
    ownsTab: () => true,
    beginActivity() {},
    endActivity() {},
    async audit() {},
    async require() {
      return connection
    },
    async page() {
      return pageSession
    },
  }
  const out = await runCommand(cmd, 'console', { tabId: 'T1' })
  assert.equal(out.trimmed, true)
  assert.equal('truncated' in out, false)
  assert.ok(Buffer.byteLength(JSON.stringify({ ok: true, ...out }), 'utf8') <= MAX_BYTES)
})

// --- C. numeric options reject booleans/strings instead of coercing -------

test('drag.steps and type.delayMs reject non-numbers instead of coercing', async () => {
  const cmd = {
    maxOutputBytes: MAX_BYTES,
    config: { strictTabs: false },
    ownsTab: () => true,
    beginActivity() {},
    endActivity() {},
    async audit() {},
  }
  for (const steps of [true, '5', 1.5, 0]) {
    await assert.rejects(
      runCommand(cmd, 'drag', { fromX: 0, fromY: 0, toX: 5, toY: 5, steps }),
      /drag steps must be an integer from 1 to 200/,
    )
  }
  for (const delayMs of [true, '', '10', -1]) {
    await assert.rejects(
      runCommand(cmd, 'type', { text: 'x', delayMs }),
      /type delayMs must be a finite number from 0 to 5000/,
    )
  }
})

// --- D. drag re-reads the scroll position only when resolution scrolled ---

function dragSession() {
  let scrollReads = 0
  const connection = {
    async send(method, params) {
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ type: 'page', targetId: 'T1', url: 'https://example.test/' }] }
      }
      if (method === 'Runtime.evaluate' && String(params.expression).includes('scrollLeft')) {
        scrollReads += 1
        return { result: { value: { x: 0, y: 0, w: 800, h: 600, nx: 0, ny: 0 } } }
      }
      return {}
    },
  }
  const pageSession = {
    sessionId: 'S1',
    connection,
    addRefs: (nodes) => nodes,
    forgot: false,
    async pointFor() {
      return { x: 10, y: 10, inViewport: true }
    },
    async send() {
      return {}
    },
  }
  const session = {
    maxOutputBytes: MAX_BYTES,
    config: { strictTabs: false },
    ownsTab: () => true,
    beginActivity() {},
    endActivity() {},
    async audit() {},
    async require() {
      return connection
    },
    async page() {
      return pageSession
    },
  }
  return { session, reads: () => scrollReads }
}

test('drag reads the scroll position once when both endpoints are coordinates', async () => {
  const { session, reads } = dragSession()
  await runCommand(session, 'drag', { tabId: 'T1', fromX: 0, fromY: 0, toX: 5, toY: 5 })
  assert.equal(reads(), 1, 'coordinate endpoints need a single scroll reading')
})

test('drag reuses the last scroll reading for selector endpoints', async () => {
  const { session, reads } = dragSession()
  await runCommand(session, 'drag', { tabId: 'T1', fromSelector: '#a', toSelector: '#b' })
  assert.equal(reads(), 3, 'origin, to and from; the final reading is the from one')
})

test('drag shifts a coordinate endpoint by the scroll a selector resolution caused', async () => {
  // `to` is a selector that scrolls the page to 50; `from` is a coordinate given
  // at the starting scroll (0). The press must land at y=50, not y=100.
  const scrolls = [0, 50, 50, 50, 50]
  let index = 0
  const pressed = []
  const connection = {
    async send(method, params) {
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ type: 'page', targetId: 'T1', url: 'https://example.test/' }] }
      }
      if (method === 'Runtime.evaluate' && String(params.expression).includes('scrollLeft')) {
        const y = scrolls[Math.min(index, scrolls.length - 1)]
        index += 1
        return { result: { value: { x: 0, y, w: 800, h: 600, nx: 0, ny: 0 } } }
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') pressed.push(params)
      return {}
    },
  }
  const pageSession = {
    sessionId: 'S1',
    connection,
    async pointFor() {
      return { x: 10, y: 10, inViewport: true }
    },
    async send() {
      return {}
    },
  }
  const session = {
    maxOutputBytes: MAX_BYTES,
    config: { strictTabs: false },
    ownsTab: () => true,
    beginActivity() {},
    endActivity() {},
    async audit() {},
    async require() {
      return connection
    },
    async page() {
      return pageSession
    },
  }
  await runCommand(session, 'drag', { tabId: 'T1', fromX: 100, fromY: 100, toSelector: '#b' })
  assert.equal(pressed.length, 1)
  assert.equal(Math.round(pressed[0].y), 50, 'a coordinate endpoint follows the final scroll position')
})

test('drag reports when two selector endpoints cannot share one scroll position', async () => {
  // `to` always resolves at scroll 0, `from` always scrolls to 100: no single
  // scroll position keeps both valid, so the command must refuse rather than
  // drag from a stale point.
  const scrolls = [0, 0, 100, 0, 100, 0, 100]
  let index = 0
  const connection = {
    async send(method, params) {
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ type: 'page', targetId: 'T1', url: 'https://example.test/' }] }
      }
      if (method === 'Runtime.evaluate' && String(params.expression).includes('scrollLeft')) {
        const y = scrolls[Math.min(index, scrolls.length - 1)]
        index += 1
        return { result: { value: { x: 0, y, w: 800, h: 600, nx: 0, ny: 0 } } }
      }
      return {}
    },
  }
  const pageSession = {
    sessionId: 'S1',
    connection,
    async pointFor() {
      return { x: 10, y: 10, inViewport: true }
    },
    async send() {
      return {}
    },
  }
  const session = {
    maxOutputBytes: MAX_BYTES,
    config: { strictTabs: false },
    ownsTab: () => true,
    beginActivity() {},
    endActivity() {},
    async audit() {},
    async require() {
      return connection
    },
    async page() {
      return pageSession
    },
  }
  await assert.rejects(
    runCommand(session, 'drag', { tabId: 'T1', fromSelector: '#a', toSelector: '#b' }),
    /cannot resolve both endpoints/,
  )
})

// --- E. the client only adopts a same-origin route path -------------------

test('the panel ignores a protocol-relative routePath', async () => {
  const previousWindow = globalThis.window
  const previousFetch = globalThis.fetch
  let loaded = null
  globalThis.window = {
    __ModuleLoader__: {
      load(registration) {
        loaded = registration.factory(() => ({
          useState: () => [null, () => {}],
          useEffect: () => {},
          useLayoutEffect: () => {},
          useCallback: (fn) => fn,
          useRef: () => ({ current: null }),
        }))
      },
    },
  }
  try {
    await import('../lib/client.js?fix-batch1-client')
    loaded.apply({
      effect(fn) {
        fn()
      },
      locale: { register() {} },
      slots: { inject() {}, register() { return () => {} } },
    })
    const calls = []
    globalThis.fetch = async (url) => {
      calls.push(url)
      return { async json() { return { ok: true, routePath: '//evil.example/api' } } }
    }
    await loaded.__test.store.refresh()
    assert.equal(loaded.__test.store.route, loaded.__test.DEFAULT_ROUTE)
    assert.equal(calls.length, 1)
  } finally {
    globalThis.window = previousWindow
    globalThis.fetch = previousFetch
  }
})

// --- F. both routes refuse a foreign origin before disclosing methods -----

test('both routes answer 403 to a cross-site request before the method check', async () => {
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
  apply(ctx, { routePath: '/custom-cdp', autoConnect: false })
  const invoke = async (path, req) => {
    const res = { status: null, body: null, writeHead(s) { this.status = s }, end(b) { this.body = b } }
    await routes.get(path).handler(req, res)
    return { status: res.status, body: JSON.parse(res.body) }
  }
  try {
    const evil = { host: '127.0.0.1:3080', origin: 'http://evil.example' }
    const mainCross = await invoke('/custom-cdp', { method: 'DELETE', url: '/custom-cdp?cmd=status', headers: evil })
    assert.equal(mainCross.status, 403)
    const discoveryCross = await invoke('/api/dsh-cdp', { method: 'DELETE', url: '/api/dsh-cdp', headers: evil })
    assert.equal(discoveryCross.status, 403)
    const sameOriginPut = await invoke('/custom-cdp', {
      method: 'PUT',
      url: '/custom-cdp?cmd=status',
      headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(sameOriginPut.status, 405)
  } finally {
    for (const dispose of disposers) await dispose()
  }
})

// --- G. a dialog dismissed while the answer is in flight is recorded ------

test('answering a dialog the user closed mid-flight records closedByUser', async () => {
  const { socket, session } = await attached()
  socket.event('Page.javascriptDialogOpening', { type: 'confirm', message: 'sure?' }, session.sessionId)
  assert.notEqual(session.pendingDialog(), null)
  socket.responder = (message) => {
    if (message.method === 'Target.attachToTarget') return { sessionId: 'S2' }
    if (message.method === 'Page.handleJavaScriptDialog') {
      // The user dismisses the dialog before the browser replies to our answer.
      socket.event('Page.javascriptDialogClosed', { result: false }, session.sessionId)
      return { error: { code: -1, message: 'dialog already gone' } }
    }
    return {}
  }
  await assert.rejects(
    session.answerPendingDialog({ accept: true }),
    (error) => error instanceof CdpError && /dialog already gone/.test(error.message),
  )
  assert.equal(session.pendingDialog(), null)
  const record = session.dialogEntries()[0]
  assert.equal(record.closedByUser, true)
  assert.equal(record.action, 'dismissed')
})
