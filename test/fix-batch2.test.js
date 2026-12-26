// Batch 2: the adoption race in #markConnected. A socket that dies while
// `onClose` is being registered must not look Connected (which would schedule a
// reconnect while #connectOnce also moves on to the next candidate).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CdpConnection } from '../lib/cdp.js'
import { BrowserSession } from '../lib/index.js'

const sockets = []

class FakeWebSocket {
  constructor() {
    this.readyState = 0
    this.listeners = new Map()
    sockets.push(this)
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  #emit(type, event = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
  }
  send(data) {
    const message = JSON.parse(data)
    queueMicrotask(() => {
      this.#emit('message', { data: JSON.stringify({ id: message.id, result: { targetInfos: [] } }) })
    })
  }
  open() {
    this.readyState = 1
    this.#emit('open')
  }
  close() {
    this.readyState = 3
    this.#emit('close')
  }
}

async function withServer(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cdp-adopt-'))
  const server = createServer((req, res) => {
    res.statusCode = 404
    res.end('not found')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  await writeFile(join(dir, 'DevToolsActivePort'), `${server.address().port}\n/devtools/browser/fake\n`)
  const previous = globalThis.WebSocket
  globalThis.WebSocket = FakeWebSocket
  sockets.length = 0
  try {
    await run(dir)
  } finally {
    globalThis.WebSocket = previous
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
}

test('a socket that dies during onClose registration is never adopted', async () => {
  await withServer(async (dir) => {
    const originalOnClose = CdpConnection.prototype.onClose
    const originalClose = CdpConnection.prototype.close
    CdpConnection.prototype.onClose = function (fn) {
      const off = originalOnClose.call(this, fn)
      // Simulate the socket dying exactly while the loss handler is registered:
      // the connection is gone before #markConnected can commit Connected.
      originalClose.call(this)
      fn()
      return off
    }
    const session = new BrowserSession({}, { dataDir: dir, ports: [], autoConnect: false, idleDisconnectMs: 0 })
    try {
      const connecting = session.connect()
      while (sockets.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
      sockets[0].open()
      // connect() resolves after the candidate loop gives up; what matters is
      // that the dead socket never became the adopted connection.
      await connecting
      assert.equal(session.state, 'error')
      assert.equal(session.snapshot().connected, false)
      assert.equal(session.snapshot().endpoint, null)
    } finally {
      CdpConnection.prototype.onClose = originalOnClose
      CdpConnection.prototype.close = originalClose
      await session.dispose().catch(() => {})
    }

    // The failed adoption must not leave the session stuck: a fresh attempt
    // with a healthy socket connects normally.
    const healthy = new BrowserSession({}, { dataDir: dir, ports: [], autoConnect: false, idleDisconnectMs: 0 })
    try {
      const before = sockets.length
      const connecting = healthy.connect()
      while (sockets.length <= before) await new Promise((resolve) => setTimeout(resolve, 5))
      sockets[sockets.length - 1].open()
      await connecting
      assert.equal(healthy.state, 'connected')
      assert.notEqual(healthy.snapshot().endpoint, null)
    } finally {
      await healthy.dispose().catch(() => {})
    }
  })
})

test('an adopted connection that drops later still goes to disconnected', async () => {
  await withServer(async (dir) => {
    const session = new BrowserSession({}, { dataDir: dir, ports: [], autoConnect: false, idleDisconnectMs: 0 })
    try {
      const connecting = session.connect()
      while (sockets.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
      sockets[0].open()
      await connecting
      assert.equal(session.state, 'connected')
      sockets[0].close()
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(session.state, 'disconnected')
      assert.equal(session.snapshot().endpoint, null)
    } finally {
      await session.dispose().catch(() => {})
    }
  })
})
