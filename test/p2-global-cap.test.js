// P2 port from upstream v0.5.4: the global serialized-byte cap.
// The command handlers clip known fields, but JSON escaping can expand a
// string by up to 6x — control characters, quotes, backslashes. These tests
// pin the two places that measure the final serialized size.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, runCommand } from '../lib/index.js'

const MAX_BYTES = 24_000

function commandSession(value, { audit = [] } = {}) {
  const connection = {
    async send(method) {
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ type: 'page', targetId: 'T1', url: 'https://example.test/' }] }
      }
      if (method === 'Runtime.evaluate') return { result: { value } }
      return {}
    },
  }
  const pageSession = { connection, sessionId: 'S1' }
  return {
    maxOutputBytes: MAX_BYTES,
    config: { strictTabs: false },
    ownsTab: () => true,
    beginActivity() {},
    endActivity() {},
    async audit(entry) {
      audit.push(entry)
    },
    async require() {
      return connection
    },
    async page() {
      return pageSession
    },
  }
}

test('runCommand caps an eval result whose JSON escaping expands it past the budget', async () => {
  const audit = []
  // 30 000 control characters are 30 000 raw bytes (under the 24 000 command
  // cap once clipped) but 180 000 bytes as a JSON string. Only the serialized
  // measurement catches this.
  const text = '\u0001'.repeat(30_000)
  const result = await runCommand(commandSession(text, { audit }), 'eval', {
    tabId: 'T1',
    expression: '1',
  })
  assert.equal(result.truncated, true)
  assert.equal(result.rawBytes, 30_000)
  assert.ok(
    Buffer.byteLength(JSON.stringify({ ok: true, ...result }), 'utf8') <= MAX_BYTES,
    'the route envelope must stay inside maxOutputBytes',
  )
  assert.equal(audit.length, 1)
  assert.ok(audit[0].bytesOut <= MAX_BYTES, 'audit measures the response actually sent')
})

test('the HTTP route caps its error envelope even for an oversized message', async () => {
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
  try {
    const body = JSON.stringify({ cmd: 'x'.repeat(30_000) })
    const res = {
      status: null,
      body: null,
      writeHead(status) {
        this.status = status
      },
      end(payload) {
        this.body = payload
      },
    }
    await routes.get('/api/dsh-cdp').handler(
      {
        method: 'POST',
        url: '/api/dsh-cdp',
        headers: { host: '127.0.0.1:3080', 'content-type': 'application/json' },
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(body)
        },
      },
      res,
    )
    assert.ok(
      Buffer.byteLength(res.body, 'utf8') <= MAX_BYTES,
      'the route must not emit an oversized error envelope',
    )
    const parsed = JSON.parse(res.body)
    assert.equal(parsed.ok, false)
    assert.equal(parsed.truncated, true)
  } finally {
    for (const dispose of disposers) await dispose()
  }
})
