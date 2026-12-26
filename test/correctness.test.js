// Correctness fixes around snapshots and selector targeting:
// - a failed ARIA snapshot must not invalidate the refs it did not replace;
// - `type`/`key` with a selector that matches nothing must fail instead of
//   silently typing into whatever had focus.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CdpConnection, CdpError, PageSessions, ariaSnapshot } from '../lib/cdp.js'
import { runCommand } from '../lib/index.js'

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

  send(data) {
    const message = JSON.parse(data)
    this.sent.push(message)
    if (this.responder !== null) {
      const outcome = this.responder(message)
      queueMicrotask(() => {
        if (outcome && outcome.__error !== undefined) this.replyError(message.id, outcome.__error)
        else this.reply(message.id, outcome ?? {})
      })
    }
  }

  reply(id, result) {
    this.emit('message', { data: JSON.stringify({ id, result }) })
  }

  replyError(id, error) {
    this.emit('message', { data: JSON.stringify({ id, error }) })
  }

  close() {
    this.readyState = 3
    this.emit('close')
  }
}

async function makeSession(responder = () => ({})) {
  const socket = new FakeSocket()
  socket.responder = (message) => {
    if (message.method === 'Target.attachToTarget') return { sessionId: 'SESSION-1' }
    if (message.method === 'Target.getTargets') {
      return { targetInfos: [{ type: 'page', targetId: 'T1', url: 'https://example.test/' }] }
    }
    return responder(message) ?? {}
  }
  const connection = new CdpConnection('ws://x/devtools/browser/correctness', {
    callTimeoutMs: 1000,
    socketFactory: () => socket,
  })
  const pending = connection.open({ timeoutMs: 500 })
  socket.open()
  await pending
  const pages = new PageSessions(connection, { dialogPolicy: 'ignore' })
  const session = await pages.acquire('T1')
  return { socket, connection, session }
}

function commandSession(connection, pageSession, { audit = [] } = {}) {
  return {
    maxOutputBytes: 24_000,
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

function axNode({ id, role, name = '', backend, parent, children = [] }) {
  return {
    nodeId: String(id),
    role: { value: role },
    name: { value: name },
    ignored: false,
    ...(parent === undefined ? {} : { parentId: String(parent) }),
    ...(children.length === 0 ? {} : { childIds: children.map(String) }),
    ...(backend === undefined ? {} : { backendDOMNodeId: backend }),
  }
}

test('a failed aria snapshot leaves the previous refs intact', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', children: [2] }),
    axNode({ id: 2, role: 'button', name: 'Save', backend: 11, parent: 1 }),
  ]
  const { session } = await makeSession((message) => {
    if (message.method === 'Accessibility.getFullAXTree') return { nodes }
    // The page navigated between the tree fetch and the metadata read.
    if (message.method === 'Runtime.evaluate') {
      return { __error: { code: -32000, message: 'Execution context was destroyed, most likely because of a navigation.' } }
    }
    return {}
  })
  session.setRefs([{ role: 'button', name: 'Old', backendDOMNodeId: 101 }])
  session.addRefs([{ role: 'button', name: 'Old find', backendDOMNodeId: 201 }])

  await assert.rejects(ariaSnapshot(session, { limit: 10 }), /Execution context was destroyed/)
  assert.equal(session.backendNodeIdFor('e1'), 101, 'old snapshot ref still resolves')
  assert.equal(session.backendNodeIdFor('e2'), 201, 'old find ref still resolves')
})

test('type and key with an unmatched selector fail before sending input', async () => {
  const { socket, connection, session } = await makeSession((message) => {
    if (message.method === 'Runtime.evaluate') return { result: { type: 'boolean', value: false } }
    return {}
  })
  const cmd = commandSession(connection, session)

  for (const [command, extra] of [
    ['type', { text: 'hello' }],
    ['key', { key: 'Enter' }],
  ]) {
    socket.sent.length = 0
    await assert.rejects(
      runCommand(cmd, command, { tabId: 'T1', selector: '#missing', ...extra }),
      (error) => error instanceof CdpError && /no element matches selector #missing/.test(error.message),
    )
    assert.equal(
      socket.sent.some((m) => m.method === 'Input.dispatchKeyEvent' || m.method === 'Input.insertText'),
      false,
      `${command} sent no input after the failed focus`,
    )
  }
})

test('type and key reject an invalid selector instead of falling back to focus', async () => {
  const { socket, connection, session } = await makeSession((message) => {
    if (message.method === 'Runtime.evaluate') {
      return { __error: { code: -32000, message: 'SyntaxError' } }
    }
    return {}
  })
  const cmd = commandSession(connection, session)
  for (const [command, extra] of [
    ['type', { text: 'hello' }],
    ['key', { key: 'Enter' }],
  ]) {
    socket.sent.length = 0
    await assert.rejects(runCommand(cmd, command, { tabId: 'T1', selector: '[', ...extra }), Error)
    assert.equal(
      socket.sent.some((m) => m.method === 'Input.dispatchKeyEvent' || m.method === 'Input.insertText'),
      false,
      `${command} sent no input for an invalid selector`,
    )
  }
})

test('eval leaves a value within budget unchanged (no truncated/rawBytes fields)', async () => {
  // The route adds its `{ok:true,...}` envelope, so the command budget is
  // maxOutputBytes minus that overhead; 20 000 bytes stays clear of both caps.
  const text = 'x'.repeat(20_000)
  const { connection, session } = await makeSession((message) => {
    if (message.method === 'Runtime.evaluate') return { result: { value: text } }
    return {}
  })
  const result = await runCommand(commandSession(connection, session), 'eval', {
    tabId: 'T1',
    expression: '1',
  })
  assert.equal(result.kind, 'value')
  assert.equal(result.value, text)
  assert.equal('truncated' in result, false)
  assert.equal('rawBytes' in result, false)
})

test('eval marks a value over budget with truncated and rawBytes', async () => {
  // Multi-byte characters must be counted as UTF-8 bytes, not UTF-16 units.
  const text = '汉'.repeat(10_000)
  const { connection, session } = await makeSession((message) => {
    if (message.method === 'Runtime.evaluate') return { result: { value: text } }
    return {}
  })
  const result = await runCommand(commandSession(connection, session), 'eval', {
    tabId: 'T1',
    expression: '1',
  })
  assert.equal(result.kind, 'value')
  assert.equal(result.truncated, true)
  assert.equal(result.rawBytes, 30_000)
  // The command clips to maxOutputBytes, then the global JSON cap trims the
  // serialized envelope; either marker means the value was cut.
  assert.ok(Buffer.byteLength(JSON.stringify({ ok: true, ...result }), 'utf8') <= 24_000)
  assert.equal(/…(\[truncated\])?$/.test(result.value), true)
})

test('audit records bytesOut and eval truncation without logging values', async () => {
  const text = 'y'.repeat(30_000)
  const audit = []
  const { connection, session } = await makeSession((message) => {
    if (message.method === 'Runtime.evaluate') return { result: { value: text } }
    return {}
  })
  const cmd = commandSession(connection, session, { audit })
  const result = await runCommand(cmd, 'eval', { tabId: 'T1', expression: '1' })
  assert.equal(audit.length, 1)
  assert.equal(audit[0].truncated, true)
  assert.equal(audit[0].rawBytes, 30_000)
  assert.equal(audit[0].bytesOut, Buffer.byteLength(JSON.stringify({ ok: true, ...result }), 'utf8'))
  assert.equal(JSON.stringify(audit[0]).includes('yyyy'), false, 'audit carries no value text')
})

test('audit on a failed command keeps ok:false and omits response fields', async () => {
  const audit = []
  const { connection, session } = await makeSession((message) => {
    if (message.method === 'Runtime.evaluate') {
      return { __error: { code: -32000, message: 'boom' } }
    }
    return {}
  })
  const cmd = commandSession(connection, session, { audit })
  await assert.rejects(runCommand(cmd, 'eval', { tabId: 'T1', expression: '1' }), /boom/)
  assert.equal(audit.length, 1)
  assert.equal(audit[0].ok, false)
  assert.equal('bytesOut' in audit[0], false)
  assert.equal('truncated' in audit[0], false)
  assert.equal('rawBytes' in audit[0], false)
})
