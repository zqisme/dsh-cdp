// P1 port from upstream v0.5.3: keyboard chords, stricter Origin checks and
// path-containment boundary. Each test pins one item ported in this branch.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CdpConnection, pressKey, typeText } from '../lib/cdp.js'
import { __test as indexTest } from '../lib/index.js'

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

  open() {
    this.readyState = 1
    for (const fn of [...(this.listeners.get('open') ?? [])]) fn()
  }

  send(data) {
    const message = JSON.parse(data)
    this.sent.push(message)
    if (this.responder !== null) {
      const outcome = this.responder(message)
      queueMicrotask(() => {
        for (const fn of [...(this.listeners.get('message') ?? [])]) {
          fn({ data: JSON.stringify({ id: message.id, result: outcome }) })
        }
      })
    }
  }

  close() {
    this.readyState = 3
    for (const fn of [...(this.listeners.get('close') ?? [])]) fn()
  }
}

async function attached() {
  const socket = new FakeSocket()
  socket.responder = () => ({})
  const connection = new CdpConnection('ws://x/devtools/browser/p1', {
    callTimeoutMs: 1000,
    socketFactory: () => socket,
  })
  const pending = connection.open({ timeoutMs: 500 })
  socket.open()
  await pending
  return { socket, connection }
}

// --- keyboard chords --------------------------------------------------------

test('keyboard chords produce shifted text and keep the right modifier bits', async () => {
  const { socket, connection } = await attached()
  const events = () => socket.sent.filter((m) => m.method === 'Input.dispatchKeyEvent').map((m) => m.params)

  await typeText(connection, 'S1', 'A')
  assert.equal(events()[0].key, 'A')
  assert.equal(events()[0].modifiers, 8)
  assert.equal(events()[1].modifiers, 8)

  socket.sent.length = 0
  await pressKey(connection, 'S1', 'Shift+1')
  assert.equal(events()[0].type, 'keyDown')
  assert.equal(events()[0].key, '!')
  assert.equal(events()[0].text, '!')
  assert.equal(events()[0].modifiers, 8)

  socket.sent.length = 0
  await pressKey(connection, 'S1', 'Ctrl+Shift+A')
  assert.equal(events()[0].type, 'rawKeyDown')
  assert.equal(events()[0].key, 'A')
  assert.equal(events()[0].modifiers, 10)

  socket.sent.length = 0
  await pressKey(connection, 'S1', 'Alt+A')
  assert.equal(events()[0].type, 'rawKeyDown')
  assert.equal(events()[0].key, 'a')
  assert.equal(events()[0].modifiers, 1)

  socket.sent.length = 0
  await pressKey(connection, 'S1', 'Shift+Enter')
  assert.equal(events()[0].type, 'keyDown')
  assert.equal(events()[0].key, 'Enter')
  assert.equal(events()[0].text, '\r')
  assert.equal(events()[0].modifiers, 8)
})

test('shifted punctuation maps through the US layout', async () => {
  const { socket, connection } = await attached()
  await pressKey(connection, 'S1', 'Shift+/')
  const down = socket.sent.find((m) => m.method === 'Input.dispatchKeyEvent')
  assert.equal(down.params.key, '?')
  assert.equal(down.params.text, '?')
  assert.equal(down.params.modifiers, 8)
})

// --- stricter Origin checks -------------------------------------------------

test('request source checks reject empty, null and non-http origins', () => {
  const check = indexTest.isTrustedRequester
  assert.equal(check({ headers: { host: '127.0.0.1:3080' } }), true, 'a shell caller sends no Origin')
  assert.equal(
    check({ headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' } }),
    true,
  )
  assert.equal(check({ headers: { host: '127.0.0.1:3080', origin: '' } }), false)
  assert.equal(check({ headers: { host: '127.0.0.1:3080', origin: 'null' } }), false)
  assert.equal(check({ headers: { host: '127.0.0.1:3080', origin: 'ftp://127.0.0.1:3080' } }), false)
  assert.equal(
    check({ headers: { host: 'LocalHost:3080', origin: 'http://localhost:3080' } }),
    true,
    'host comparison is case-insensitive',
  )
})

// --- path containment accepts names starting with two dots ------------------

test('shot and upload containment accept names starting with two dots', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-cdp-dots-'))
  try {
    const root = join(base, 'root')
    const shots = join(root, 'shots')
    await mkdir(root, { recursive: true })
    await mkdir(shots, { recursive: true })
    const session = { shotDir: shots, config: { uploadRoots: [root] } }

    assert.equal(indexTest.resolveShotDir(session, '..shots'), join(shots, '..shots'))
    assert.throws(() => indexTest.resolveShotDir(session, '..'), /escapes the screenshot dir/)
    assert.equal(
      indexTest.resolveUploadPath(session, join(root, '..notes', 'a.txt')),
      join(root, '..notes', 'a.txt'),
    )
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('shot and upload containment still reject symlink escapes', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-cdp-escape-'))
  try {
    const root = join(base, 'root')
    const outside = join(base, 'outside')
    const shots = join(root, 'shots')
    await mkdir(root, { recursive: true })
    await mkdir(outside, { recursive: true })
    await mkdir(shots, { recursive: true })
    await writeFile(join(outside, 'secret.txt'), 'secret')
    await symlink(outside, join(root, 'upload-link'))
    await symlink(outside, join(shots, 'shot-link'))

    const session = { shotDir: shots, config: { uploadRoots: [root] } }
    assert.throws(
      () => indexTest.resolveUploadPath(session, join(root, 'upload-link', 'secret.txt')),
      /outside every allowed upload root/,
    )
    assert.throws(() => indexTest.resolveShotDir(session, 'shot-link'), /escapes the screenshot dir/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
