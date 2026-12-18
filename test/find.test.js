// Scoped snapshots, the read-only find command, and the two-pool ref table.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CdpConnection,
  CdpError,
  FIND_REF_LIMIT,
  PageSessions,
  ariaSnapshot,
  findElements,
} from '../lib/cdp.js'
import { runCommand } from '../lib/index.js'

class FakeSocket {
  constructor() {
    this.readyState = 0
    this.sent = []
    this.listeners = new Map()
    this.responder = null
    this.delay = null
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
      const wait = typeof this.delay === 'function' ? this.delay(message) : 0
      const reply = () => this.reply(message.id, outcome ?? {})
      if (wait > 0) setTimeout(reply, wait)
      else queueMicrotask(reply)
    }
  }

  reply(id, result) {
    this.emit('message', { data: JSON.stringify({ id, result }) })
  }

  event(method, params, sessionId) {
    this.emit('message', { data: JSON.stringify({ method, params, sessionId }) })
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
  const connection = new CdpConnection('ws://x/devtools/browser/find', {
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

function commandSession(connection, pageSession) {
  return {
    maxOutputBytes: 24_000,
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

function axNode({ id, role, name = '', backend, parent, children = [], ignored = false, properties }) {
  return {
    nodeId: String(id),
    role: { value: role },
    name: { value: name },
    ignored,
    ...(parent === undefined ? {} : { parentId: String(parent) }),
    ...(children.length === 0 ? {} : { childIds: children.map(String) }),
    ...(backend === undefined ? {} : { backendDOMNodeId: backend }),
    ...(properties === undefined ? {} : { properties }),
  }
}

function findResponder(nodes, probeByBackend = {}) {
  return (message) => {
    if (message.method === 'Accessibility.getFullAXTree') return { nodes }
    if (message.method === 'DOM.resolveNode') {
      return { object: { objectId: `OBJ-${message.params.backendNodeId}` } }
    }
    if (message.method === 'Runtime.callFunctionOn') {
      const id = Number(String(message.params.objectId).replace('OBJ-', ''))
      return {
        result: {
          value: probeByBackend[id] ?? { tag: 'button', visible: true, disabled: false },
        },
      }
    }
    if (message.method === 'Runtime.releaseObject') return {}
    if (message.method === 'Runtime.releaseObjectGroup') return {}
    return {}
  }
}

// --- ref tables: snapshot and find use separate pools ----------------------

test('setRefs and addRefs keep separate pools and share one monotonic counter', async () => {
  const { session, socket } = await makeSession()
  const snapshotted = session.setRefs([
    { role: 'button', name: 'Save', backendDOMNodeId: 101 },
    { role: 'link', name: 'Home', backendDOMNodeId: 102 },
  ])
  assert.deepEqual(snapshotted.map((n) => n.ref), ['e1', 'e2'])

  const added = session.addRefs([
    { role: 'button', name: 'Save', backendDOMNodeId: 101 },
    { role: 'button', name: 'Find me', backendDOMNodeId: 201 },
    { role: 'button', name: 'Find me again', backendDOMNodeId: 201 },
  ])
  assert.equal(added[0].ref, 'e1', 'an existing snapshot node reuses its snapshot ref')
  assert.equal(added[1].ref, 'e3')
  assert.equal(added[2].ref, 'e3', 'the same backend node does not consume two find slots')
  assert.equal(session.backendNodeIdFor('e1'), 101)
  assert.equal(session.backendNodeIdFor('e3'), 201)

  // A new snapshot rebuilds the whole view: both pools are cleared, and the
  // counter continues so old labels can never alias new nodes.
  const fresh = session.setRefs([{ role: 'button', name: 'Fresh', backendDOMNodeId: 301 }])
  assert.equal(fresh[0].ref, 'e4')
  assert.throws(() => session.backendNodeIdFor('e1'), /unknown ref "e1" — take a fresh snapshot/)
  assert.throws(() => session.backendNodeIdFor('e3'), /unknown ref "e3" — take a fresh snapshot/)

  const afterFresh = session.addRefs([{ role: 'button', name: 'Next', backendDOMNodeId: 302 }])
  assert.equal(afterFresh[0].ref, 'e5')

  socket.event('Runtime.executionContextsCleared', {}, session.sessionId)
  assert.throws(() => session.backendNodeIdFor('e4'), /unknown ref "e4"/)
  assert.throws(() => session.backendNodeIdFor('e5'), /unknown ref "e5"/)
})

test('find eviction is FIFO inside the find pool and never evicts snapshot refs', async () => {
  const { session } = await makeSession()
  const snapshot = session.setRefs([{ role: 'button', name: 'Keep', backendDOMNodeId: 1 }])
  assert.equal(snapshot[0].ref, 'e1')

  const nodes = Array.from({ length: FIND_REF_LIMIT + 1 }, (_, index) => ({
    role: 'button',
    name: `Find ${index}`,
    backendDOMNodeId: 1000 + index,
  }))
  const added = session.addRefs(nodes)
  assert.equal(added[0].ref, 'e2')
  assert.equal(added.at(-1).ref, `e${FIND_REF_LIMIT + 2}`)
  assert.equal(session.backendNodeIdFor('e1'), 1, 'snapshot ref survives find eviction')
  assert.equal(session.backendNodeIdFor(added.at(-1).ref), 1000 + FIND_REF_LIMIT)
  assert.throws(
    () => session.backendNodeIdFor(added[0].ref),
    /unknown ref "e2"/,
    'the oldest find ref is the only one evicted',
  )
})

test('addRefs refreshes a reused find ref so it is not evicted first', async () => {
  const { session } = await makeSession()
  const first = session.addRefs(
    Array.from({ length: FIND_REF_LIMIT }, (_, index) => ({
      role: 'button',
      name: `Old ${index}`,
      backendDOMNodeId: 2000 + index,
    })),
  )
  const oldestRef = first[0].ref
  const secondOldestRef = first[1].ref
  const reused = session.addRefs([{ role: 'button', name: 'Old 0', backendDOMNodeId: 2000 }])
  assert.equal(reused[0].ref, oldestRef)
  session.addRefs([{ role: 'button', name: 'New', backendDOMNodeId: 9999 }])
  assert.equal(session.backendNodeIdFor(oldestRef), 2000, 'reused ref was moved to the newest end')
  assert.throws(() => session.backendNodeIdFor(secondOldestRef), /unknown ref/)
})

// --- aria snapshots with container scope -----------------------------------

function ariaResponder({
  nodes,
  selectorBackend = 10,
  selectorFound = true,
  elementCount = 3,
  pruned = undefined,
}) {
  return (message) => {
    if (message.method === 'Accessibility.getFullAXTree') return { nodes }
    if (message.method === 'Runtime.evaluate') {
      const expression = message.params.expression ?? ''
      if (expression.includes('document.title')) {
        return { result: { value: { title: 'Doc', url: 'https://doc.test/', nodes: 77 } } }
      }
      if (expression.includes('document.querySelector')) {
        if (!selectorFound) return { result: { type: 'object', subtype: 'null', value: null } }
        return { result: { type: 'object', objectId: 'OBJ-SEL' } }
      }
    }
    if (message.method === 'DOM.describeNode') {
      if (message.params.depth === -1 && pruned !== undefined) return { node: pruned }
      if (message.params.objectId === 'OBJ-SEL' || message.params.backendNodeId !== undefined) {
        return { node: { backendNodeId: selectorBackend } }
      }
    }
    if (message.method === 'Runtime.callFunctionOn') return { result: { value: elementCount } }
    if (message.method === 'DOM.resolveNode') return { object: { objectId: 'OBJ-REF' } }
    if (message.method === 'Runtime.releaseObject') return {}
    return {}
  }
}

const scopedNodes = [
  axNode({ id: 1, role: 'generic', ignored: true, children: [2, 4] }),
  axNode({ id: 2, role: 'generic', ignored: true, backend: 10, parent: 1, children: [3] }),
  axNode({ id: 3, role: 'button', name: 'Save', backend: 11, parent: 2 }),
  axNode({ id: 4, role: 'button', name: 'Outside', backend: 20, parent: 1 }),
]

test('aria snapshot selector scope includes an ignored container and excludes outside nodes', async () => {
  const released = []
  const { session, socket } = await makeSession((message) => {
    if (message.method === 'Runtime.releaseObject') released.push(message.params.objectId)
    return ariaResponder({ nodes: scopedNodes, selectorBackend: 10, elementCount: 3 })(message)
  })
  const snap = await ariaSnapshot(session, { selector: '#app' })
  assert.match(snap.tree, /- button "Save" \[ref=e1\]/)
  assert.doesNotMatch(snap.tree, /Outside/)
  assert.equal(snap.refs, 1)
  assert.equal(snap.nodes, 3, 'scoped nodes counts elements inside the container')
  assert.equal(snap.truncated, false)
  assert.deepEqual(released, ['OBJ-SEL'], 'the selector object handle is released')
  assert.ok(
    socket.sent.some(
      (m) => m.method === 'Runtime.evaluate' && m.params.expression === 'document.querySelector("#app")',
    ),
    'the selector is passed with JSON.stringify',
  )
  assert.equal(
    socket.sent.some(
      (m) => m.method === 'Runtime.evaluate' && (m.params.expression ?? '').includes('querySelectorAll'),
    ),
    false,
    'a scoped snapshot does not count the whole page',
  )
})

test('aria snapshot ref scope resolves the container without a DOM selector query', async () => {
  const describeCalls = []
  const { session, socket } = await makeSession((message) => {
    if (message.method === 'DOM.describeNode') describeCalls.push(message.params)
    return ariaResponder({ nodes: scopedNodes, selectorBackend: 10, elementCount: 4 })(message)
  })
  session.setRefs([{ role: 'generic', name: '', backendDOMNodeId: 10 }])
  const snap = await ariaSnapshot(session, { ref: 'e1' })
  assert.match(snap.tree, /- button "Save" \[ref=e2\]/)
  assert.doesNotMatch(snap.tree, /Outside/)
  assert.equal(snap.nodes, 4)
  assert.equal(snap.refs, 1)
  assert.equal(describeCalls.length, 0, 'ref scope does not need DOM.describeNode when the AX node exists')
  assert.ok(
    !socket.sent.some(
      (m) => m.method === 'Runtime.evaluate' && m.params.expression.includes('document.querySelector('),
    ),
    'ref scope does not query the DOM for the container',
  )
  assert.ok(socket.sent.some((m) => m.method === 'Runtime.releaseObject' && m.params.objectId === 'OBJ-REF'))
})

test('aria snapshot falls back to DOM descendants when the container was pruned from the AX tree', async () => {
  const pruned = {
    backendNodeId: 500,
    children: [{ backendNodeId: 30, children: [{ backendNodeId: 31 }] }],
    shadowRoots: [{ backendNodeId: 501, children: [{ backendNodeId: 32 }] }],
  }
  const nodesWithShadow = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [10, 12, 20] }),
    axNode({ id: 10, role: 'button', name: 'Deep', backend: 30, parent: 1, children: [11] }),
    axNode({ id: 11, role: 'StaticText', name: 'Deep', backend: 31, parent: 10 }),
    axNode({ id: 12, role: 'button', name: 'Shadow', backend: 32, parent: 1 }),
    axNode({ id: 20, role: 'button', name: 'Outside', backend: 99, parent: 1 }),
  ]
  const { session } = await makeSession((message) =>
    ariaResponder({ nodes: nodesWithShadow, selectorBackend: 500, elementCount: 5, pruned })(message),
  )
  const snap = await ariaSnapshot(session, { selector: '#layout' })
  assert.match(snap.tree, /button "Deep"/)
  assert.match(snap.tree, /button "Shadow"/)
  assert.doesNotMatch(snap.tree, /Outside/)
  assert.equal(snap.refs, 3)
  assert.equal(snap.nodes, 5)
  assert.equal(snap.truncated, false)
})

test('aria snapshot scoped to an empty container returns empty without falling back to the page', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2, 3] }),
    axNode({ id: 2, role: 'generic', ignored: true, backend: 10, parent: 1 }),
    axNode({ id: 3, role: 'button', name: 'Outside', backend: 20, parent: 1 }),
  ]
  const { session } = await makeSession((message) =>
    ariaResponder({ nodes, selectorBackend: 10, elementCount: 1 })(message),
  )
  const snap = await ariaSnapshot(session, { selector: '#empty' })
  assert.equal(snap.tree, '')
  assert.equal(snap.refs, 0)
  assert.equal(snap.nodes, 1)
  assert.equal(snap.truncated, false)
})

test('aria snapshot rejects selector+ref and a missing container', async () => {
  const { session, socket } = await makeSession((message) =>
    ariaResponder({ nodes: scopedNodes, selectorFound: false })(message),
  )
  await assert.rejects(
    ariaSnapshot(session, { selector: '#app', ref: 'e1' }),
    (error) => error instanceof CdpError && /use either selector or ref, not both/.test(error.message),
  )
  assert.equal(
    socket.sent.some((m) => m.method === 'Accessibility.getFullAXTree'),
    false,
    'invalid scope fails before fetching the tree',
  )
  await assert.rejects(
    ariaSnapshot(session, { selector: '#nope' }),
    (error) => error instanceof CdpError && /no element matches selector #nope/.test(error.message),
  )
})

test('aria snapshot interactive filter keeps controls nested under skipped roles', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2, 3, 4] }),
    axNode({ id: 2, role: 'heading', name: 'Settings', backend: 10, parent: 1, children: [5] }),
    axNode({ id: 5, role: 'button', name: 'Go', backend: 11, parent: 2, children: [6] }),
    axNode({ id: 6, role: 'StaticText', name: 'Go', backend: 12, parent: 5 }),
    axNode({ id: 3, role: 'region', name: '', backend: 13, parent: 1, children: [7] }),
    axNode({ id: 7, role: 'link', name: 'Docs', backend: 14, parent: 3 }),
    axNode({ id: 4, role: 'paragraph', name: '', backend: 15, parent: 1, children: [8] }),
    axNode({ id: 8, role: 'textbox', name: 'Search', backend: 16, parent: 4 }),
  ]
  const { session } = await makeSession((message) =>
    ariaResponder({ nodes, selectorBackend: 1, elementCount: 9 })(message),
  )
  const snap = await ariaSnapshot(session, { interactive: true })
  assert.deepEqual(snap.tree.split('\n'), [
    '- button "Go" [ref=e1]',
    '- link "Docs" [ref=e2]',
    '- textbox "Search" [ref=e3]',
  ])
  assert.equal(snap.refs, 3)
})

test('aria snapshot withBoxes bounds concurrent ref resolution', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: Array.from({ length: 12 }, (_, i) => i + 2) }),
    ...Array.from({ length: 12 }, (_, i) =>
      axNode({ id: i + 2, role: 'button', name: `Box ${i}`, backend: 10 + i, parent: 1 }),
    ),
  ]
  let inFlight = 0
  let maxInFlight = 0
  const { session } = await makeSession((message) => {
    if (message.method === 'DOM.resolveNode') {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      return { object: { objectId: `OBJ-${message.params.backendNodeId}` } }
    }
    if (message.method === 'Runtime.callFunctionOn') {
      return { result: { value: { x: 1, y: 2, w: 3, h: 4 } } }
    }
    if (message.method === 'Runtime.releaseObject') {
      inFlight -= 1
      return {}
    }
    return ariaResponder({ nodes })(message)
  })
  const snap = await ariaSnapshot(session, { withBoxes: true })
  assert.equal(snap.refs, 12)
  assert.match(snap.tree, /\{x:1 y:2 w:3 h:4\}/)
  assert.ok(maxInFlight > 1, 'box measurement runs concurrently')
  assert.ok(maxInFlight <= 8, `box measurement is capped at 8 in flight (saw ${maxInFlight})`)
})

test('snapshot interactive without aria fails at the command layer', async () => {
  const { session } = await makeSession()
  await assert.rejects(
    runCommand(commandSession(session.connection, session), 'snapshot', { interactive: true }),
    /interactive:true requires aria:true/,
  )
})

test('aria snapshot truncated is exact and refs excludes null refs', async () => {
  const twoButtons = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2, 3] }),
    axNode({ id: 2, role: 'button', name: 'One', backend: 10, parent: 1 }),
    axNode({ id: 3, role: 'button', name: 'Two', backend: 11, parent: 1 }),
  ]
  const { session: exactSession } = await makeSession((message) =>
    ariaResponder({ nodes: twoButtons, selectorBackend: 1 })(message),
  )
  const exact = await ariaSnapshot(exactSession, { limit: 2 })
  assert.equal(exact.refs, 2)
  assert.equal(exact.truncated, false, 'a tree that exactly fills limit is complete')

  const threeButtons = [
    ...twoButtons.slice(0, 3),
    axNode({ id: 4, role: 'button', name: 'Three', backend: 12, parent: 1 }),
  ]
  threeButtons[0] = axNode({ id: 1, role: 'generic', ignored: true, children: [2, 3, 4] })
  const { session: cutSession } = await makeSession((message) =>
    ariaResponder({ nodes: threeButtons, selectorBackend: 1 })(message),
  )
  const cut = await ariaSnapshot(cutSession, { limit: 2 })
  assert.equal(cut.refs, 2)
  assert.equal(cut.truncated, true, 'an additional output node is reported as truncated')

  // A ref table that returns null for a row must not inflate the count.
  cutSession.setRefs = (flat) =>
    flat.map((node, index) => ({ ...node, ref: index === 0 ? 'e1' : null }))
  const counted = await ariaSnapshot(cutSession, { limit: 2 })
  assert.equal(counted.refs, 1)
  assert.equal(counted.truncated, true)
})

// --- DOM snapshot scoping through runCommand -------------------------------

test('DOM snapshot supports selector scope and rejects a missing container', async () => {
  const expressions = []
  const { session, connection } = await makeSession((message) => {
    if (message.method === 'Runtime.evaluate') {
      expressions.push(message.params.expression)
      if (message.params.expression.includes('document.querySelector("#main")')) {
        return {
          result: {
            value: {
              title: 'Page',
              url: 'https://page.test/',
              tree: 'div#main\n  button#go',
              truncated: false,
              nodes: 2,
            },
          },
        }
      }
      return { result: { value: null } }
    }
    return {}
  })
  const cmd = commandSession(connection, session)
  const result = await runCommand(cmd, 'snapshot', { tabId: 'T1', selector: '#main' })
  assert.equal(result.mode, 'dom')
  assert.equal(result.nodes, 2)
  assert.equal(result.truncated, false)
  assert.equal(result.tree, 'div#main\n  button#go')
  assert.equal(result.title, 'Page')
  assert.equal(result.url, 'https://page.test/')
  assert.equal(expressions.length, 1, 'scoped DOM snapshot uses one evaluate')
  assert.ok(expressions[0].includes('document.querySelector("#main")'))

  await assert.rejects(
    runCommand(cmd, 'snapshot', { tabId: 'T1', selector: '#nope' }),
    (error) => error instanceof CdpError && /no element matches selector #nope/.test(error.message),
  )
})

test('DOM snapshot supports ref scope through callFunctionOn', async () => {
  const calls = []
  const evaluates = []
  const { session, connection } = await makeSession((message) => {
    if (message.method === 'DOM.resolveNode') return { object: { objectId: 'OBJ-REF' } }
    if (message.method === 'Runtime.callFunctionOn') {
      calls.push(message.params)
      return {
        result: {
          value: {
            title: 'Page',
            url: 'https://page.test/',
            tree: 'section#panel\\n  a.link',
            truncated: true,
            nodes: 2,
          },
        },
      }
    }
    if (message.method === 'Runtime.evaluate') {
      evaluates.push(message.params)
      return { result: { value: {} } }
    }
    return {}
  })
  session.setRefs([{ role: 'region', name: 'Panel', backendDOMNodeId: 30 }])
  const result = await runCommand(commandSession(connection, session), 'snapshot', { tabId: 'T1', ref: 'e1' })
  assert.equal(result.mode, 'dom')
  assert.equal(result.nodes, 2)
  assert.equal(result.truncated, true)
  assert.equal(result.title, 'Page')
  assert.equal(result.url, 'https://page.test/')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].objectId, 'OBJ-REF')
  assert.equal(evaluates.length, 0, 'ref-scoped DOM snapshot does not issue an info evaluate')
})

test('DOM snapshot without scope returns metadata from the outline evaluate', async () => {
  const expressions = []
  const { session, connection } = await makeSession((message) => {
    if (message.method === 'Runtime.evaluate') {
      expressions.push(message.params.expression)
      return {
        result: {
          value: {
            title: 'Page',
            url: 'https://page.test/',
            tree: 'body\n  div',
            truncated: false,
            nodes: 7,
          },
        },
      }
    }
    return {}
  })
  const result = await runCommand(commandSession(connection, session), 'snapshot', { tabId: 'T1' })
  assert.equal(expressions.length, 1, 'whole-page DOM snapshot uses one evaluate')
  assert.ok(expressions[0].includes('document.body'))
  assert.ok(expressions[0].includes("document.querySelectorAll('*').length"))
  assert.equal(result.title, 'Page')
  assert.equal(result.url, 'https://page.test/')
  assert.equal(result.nodes, 7)
  assert.equal(result.tree, 'body\n  div')
})

// --- findElements and cmd=find ---------------------------------------------

test('find matches text with normalization, case-insensitivity, exact, role, and AND', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2, 3, 4] }),
    axNode({ id: 2, role: 'button', name: '  Save   Changes ', backend: 10, parent: 1 }),
    axNode({ id: 3, role: 'link', name: 'Save draft', backend: 11, parent: 1 }),
    axNode({ id: 4, role: 'button', name: 'Discard', backend: 12, parent: 1 }),
  ]
  const { session } = await makeSession(findResponder(nodes, {
    10: { tag: 'button', visible: true, disabled: false },
    11: { tag: 'a', visible: true, disabled: false },
    12: { tag: 'button', visible: true, disabled: false },
  }))

  const partial = await findElements(session, { text: 'SAVE changes' })
  assert.equal(partial.returned, 1)
  assert.equal(partial.matches[0].role, 'button')
  assert.equal(partial.matches[0].tag, 'button')
  assert.equal(partial.matches[0].visible, true)
  assert.equal(partial.matches[0].disabled, false)
  assert.match(partial.matches[0].ref, /^e\d+$/)

  const both = await findElements(session, { text: 'save' })
  assert.equal(both.returned, 2)

  const exact = await findElements(session, { text: ' save changes ', exact: true })
  assert.equal(exact.returned, 1)
  assert.equal(exact.matches[0].name, '  Save   Changes ')
  const exactMiss = await findElements(session, { text: 'save', exact: true })
  assert.equal(exactMiss.returned, 0)

  const byRole = await findElements(session, { role: 'LINK' })
  assert.equal(byRole.returned, 1)
  assert.equal(byRole.matches[0].name, 'Save draft')

  const and = await findElements(session, { text: 'save', role: 'link' })
  assert.equal(and.returned, 1)
  assert.equal(and.matches[0].name, 'Save draft')
  const andNone = await findElements(session, { text: 'Discard', role: 'link' })
  assert.equal(andNone.returned, 0)
  assert.deepEqual(andNone.matches, [])
})

test('find folds StaticText up to a semantic ancestor and deduplicates nodes', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2, 4, 6] }),
    axNode({ id: 2, role: 'button', name: 'Place order', backend: 10, parent: 1, children: [3] }),
    axNode({ id: 3, role: 'StaticText', name: 'Submit', backend: 11, parent: 2 }),
    axNode({ id: 4, role: 'button', name: 'Submit now', backend: 12, parent: 1, children: [5] }),
    axNode({ id: 5, role: 'StaticText', name: 'Submit', backend: 13, parent: 4 }),
    axNode({ id: 6, role: 'button', name: 'Exact Match', backend: 14, parent: 1, children: [7] }),
    axNode({ id: 7, role: 'StaticText', name: 'Exact Match', backend: 15, parent: 6 }),
  ]
  const { session } = await makeSession(findResponder(nodes, {
    10: { tag: 'button', visible: true, disabled: false },
    12: { tag: 'button', visible: true, disabled: false },
    14: { tag: 'button', visible: true, disabled: false },
  }))

  const result = await findElements(session, { text: 'Submit' })
  assert.equal(result.returned, 2, 'StaticText folds to its button and deduplicates')
  assert.deepEqual(result.matches.map((m) => m.name), ['Place order', 'Submit now'])
  assert.equal(result.matches[0].matchedText, 'Submit')
  assert.equal(result.matches[0].role, 'button')
  assert.equal(result.matches[1].matchedText, undefined, 'no matchedText when the ancestor name equals the text')

  const withRole = await findElements(session, { text: 'Submit', role: 'button' })
  assert.equal(withRole.returned, 2)
  const wrongRole = await findElements(session, { text: 'Submit', role: 'link' })
  assert.equal(wrongRole.returned, 0)

  const sameName = await findElements(session, { text: 'Exact Match' })
  assert.equal(sameName.returned, 1)
  assert.equal(sameName.matches[0].name, 'Exact Match')
  assert.equal(sameName.matches[0].matchedText, undefined)
})

test('find folds StaticText past inline wrappers to reach an interactive or requested-role ancestor', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2] }),
    axNode({ id: 2, role: 'button', name: 'Confirm', backend: 10, parent: 1, children: [3] }),
    axNode({ id: 3, role: 'strong', name: '', backend: 11, parent: 2, children: [4] }),
    axNode({ id: 4, role: 'StaticText', name: 'Proceed', backend: 12, parent: 3 }),
  ]
  const { session } = await makeSession(findResponder(nodes, {
    10: { tag: 'button', visible: true, disabled: false },
    11: { tag: 'strong', visible: true, disabled: false },
  }))

  const byText = await findElements(session, { text: 'Proceed' })
  assert.equal(byText.returned, 1)
  assert.equal(byText.matches[0].role, 'button')
  assert.equal(byText.matches[0].name, 'Confirm')
  assert.equal(byText.matches[0].matchedText, 'Proceed')

  const byRole = await findElements(session, { text: 'Proceed', role: 'button' })
  assert.equal(byRole.returned, 1)
  assert.equal(byRole.matches[0].role, 'button')
})

test('find applies visibleOnly before slicing to limit', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2, 3, 4] }),
    axNode({ id: 2, role: 'button', name: 'Item Hidden', backend: 10, parent: 1 }),
    axNode({ id: 3, role: 'button', name: 'Item One', backend: 11, parent: 1 }),
    axNode({ id: 4, role: 'button', name: 'Item Two', backend: 12, parent: 1 }),
  ]
  const probe = {
    10: { tag: 'button', visible: false, disabled: false },
    11: { tag: 'button', visible: true, disabled: false },
    12: { tag: 'button', visible: true, disabled: false },
  }
  const { session } = await makeSession(findResponder(nodes, probe))
  const visible = await findElements(session, { text: 'Item', limit: 1 })
  assert.equal(visible.returned, 1)
  assert.equal(visible.matches[0].name, 'Item One')
  assert.equal(visible.total, 2)
  assert.equal(visible.truncated, true)

  const all = await findElements(session, { text: 'Item', limit: 1, visibleOnly: false })
  assert.equal(all.returned, 1)
  assert.equal(all.matches[0].name, 'Item Hidden')
  assert.equal(all.matches[0].visible, false)
  assert.equal(all.total, 3)
  assert.equal(all.truncated, true)
})

test('find supports selector and ref container scopes', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2, 4] }),
    axNode({ id: 2, role: 'region', name: 'Sidebar', backend: 20, parent: 1, children: [3] }),
    axNode({ id: 3, role: 'button', name: 'Inside', backend: 21, parent: 2 }),
    axNode({ id: 4, role: 'button', name: 'Inside outside', backend: 22, parent: 1 }),
  ]
  const { session } = await makeSession((message) => {
    if (message.method === 'Runtime.evaluate') return { result: { objectId: 'OBJ-SEL' } }
    if (message.method === 'DOM.describeNode') return { node: { backendNodeId: 20 } }
    return findResponder(nodes, {
      21: { tag: 'button', visible: true, disabled: false },
      22: { tag: 'button', visible: true, disabled: false },
    })(message)
  })
  const scoped = await findElements(session, { text: 'Inside', selector: 'aside' })
  assert.equal(scoped.returned, 1)
  assert.equal(scoped.matches[0].name, 'Inside')

  const [container] = session.setRefs([{ role: 'region', name: 'Sidebar', backendDOMNodeId: 20 }])
  const byRef = await findElements(session, { text: 'Inside', ref: container.ref })
  assert.equal(byRef.returned, 1)
  assert.equal(byRef.matches[0].name, 'Inside')
  assert.equal(session.backendNodeIdFor(container.ref), 20, 'find keeps the snapshot ref intact')
})

test('find returns an empty result for no match, and errors for missing scope or target', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2] }),
    axNode({ id: 2, role: 'button', name: 'Save', backend: 10, parent: 1 }),
  ]
  const { session } = await makeSession((message) => {
    if (message.method === 'Runtime.evaluate') return { result: { subtype: 'null', type: 'object' } }
    return findResponder(nodes, { 10: { tag: 'button', visible: true, disabled: false } })(message)
  })
  await assert.rejects(
    findElements(session, {}),
    (error) => error instanceof CdpError && /find requires text and\/or role/.test(error.message),
  )
  await assert.rejects(
    findElements(session, { text: 'x', selector: '#a', ref: 'e1' }),
    (error) => error instanceof CdpError && /use either selector or ref, not both/.test(error.message),
  )
  await assert.rejects(
    findElements(session, { text: 'x', selector: '#missing' }),
    (error) => error instanceof CdpError && /no element matches selector #missing/.test(error.message),
  )
  const none = await findElements(session, { text: 'Nothing here' })
  assert.deepEqual(none, { total: 0, returned: 0, truncated: false, matches: [] })
})

test('find reports boxes, disabled state, and releases one object group per find', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2, 3] }),
    axNode({
      id: 2,
      role: 'button',
      name: 'Save',
      backend: 10,
      parent: 1,
      properties: [{ name: 'disabled', value: { type: 'boolean', value: true } }],
    }),
    axNode({ id: 3, role: 'button', name: 'Cancel', backend: 11, parent: 1 }),
  ]
  const resolved = []
  const releasedGroups = []
  const { session, socket } = await makeSession((message) => {
    if (message.method === 'DOM.resolveNode') resolved.push(message.params)
    if (message.method === 'Runtime.releaseObjectGroup') releasedGroups.push(message.params.objectGroup)
    if (message.method === 'Runtime.callFunctionOn') {
      const id = Number(String(message.params.objectId).replace('OBJ-', ''))
      return {
        result: {
          value:
            id === 10
              ? { tag: 'button', visible: true, disabled: false, box: { x: 10, y: 20, w: 100, h: 30 } }
              : { tag: 'button', visible: true, disabled: true, box: { x: 11, y: 21, w: 101, h: 31 } },
        },
      }
    }
    return findResponder(nodes)(message)
  })
  const result = await findElements(session, { text: 'Save', boxes: true, withBoxes: true, limit: 0 })
  assert.equal(result.returned, 1, 'limit 0 is clamped to 1')
  assert.deepEqual(result.matches[0].box, { x: 10, y: 20, w: 100, h: 30 })
  assert.equal(result.matches[0].disabled, true, 'AX disabled wins over the DOM fallback')

  const second = await findElements(session, { role: 'button', withBoxes: true })
  assert.equal(second.returned, 2)
  assert.equal(second.matches[0].disabled, true)
  assert.equal(second.matches[1].disabled, true, 'DOM aria-disabled/disabled fallback is used')
  assert.deepEqual(second.matches[1].box, { x: 11, y: 21, w: 101, h: 31 })
  assert.equal(resolved.length, 3, 'one resolve per probed candidate')
  const groups = new Set(resolved.map((params) => params.objectGroup))
  assert.equal(groups.size, 2, 'each find uses its own object group')
  assert.ok([...groups].every((group) => typeof group === 'string' && /^dsh-cdp-find-\d+$/.test(group)))
  assert.deepEqual(
    releasedGroups.slice().sort(),
    [...groups].sort(),
    'each group is released once after probing',
  )
  assert.equal(
    socket.sent.some((m) => m.method === 'Runtime.releaseObject'),
    false,
    'individual probe objects are not released one by one',
  )
})

test('find releases its probe object group even when a probe throws', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2, 3] }),
    axNode({ id: 2, role: 'button', name: 'Alive', backend: 10, parent: 1 }),
    axNode({ id: 3, role: 'button', name: 'Broken', backend: 11, parent: 1 }),
  ]
  const resolvedGroups = []
  const releasedGroups = []
  const { session } = await makeSession((message) => {
    if (message.method === 'Accessibility.getFullAXTree') return { nodes }
    if (message.method === 'DOM.resolveNode') {
      resolvedGroups.push(message.params.objectGroup)
      if (message.params.backendNodeId === 11) throw new Error('simulated resolve failure')
      return { object: { objectId: `OBJ-${message.params.backendNodeId}` } }
    }
    if (message.method === 'Runtime.callFunctionOn') {
      return { result: { value: { tag: 'button', visible: true, disabled: false } } }
    }
    if (message.method === 'Runtime.releaseObjectGroup') {
      releasedGroups.push(message.params.objectGroup)
      return {}
    }
    return {}
  })
  const result = await findElements(session, { role: 'button' })
  assert.equal(result.returned, 1)
  assert.equal(result.matches[0].name, 'Alive')
  assert.equal(releasedGroups.length, 1)
  assert.ok(resolvedGroups.length >= 1)
  assert.ok(resolvedGroups.every((group) => group === releasedGroups[0]))
})

test('find probes in concurrent batches and keeps original candidate order', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2, 3, 4] }),
    axNode({ id: 2, role: 'button', name: 'First', backend: 10, parent: 1 }),
    axNode({ id: 3, role: 'button', name: 'Second', backend: 11, parent: 1 }),
    axNode({ id: 4, role: 'button', name: 'Third', backend: 12, parent: 1 }),
  ]
  const { session, socket } = await makeSession(findResponder(nodes))
  socket.delay = (message) => {
    if (message.method === 'Runtime.callFunctionOn') {
      const id = Number(String(message.params.objectId).replace('OBJ-', ''))
      return id === 10 ? 30 : id === 11 ? 15 : 0
    }
    return 0
  }
  const result = await findElements(session, { role: 'button' })
  assert.deepEqual(result.matches.map((match) => match.name), ['First', 'Second', 'Third'])
  const probeCalls = socket.sent
    .filter((m) => m.method === 'DOM.resolveNode' || m.method === 'Runtime.callFunctionOn')
    .map((m) => m.method)
  assert.deepEqual(
    probeCalls.slice(0, 3),
    ['DOM.resolveNode', 'DOM.resolveNode', 'DOM.resolveNode'],
    'the first batch resolves all candidates before awaiting any reply',
  )
})

test('find stops probing early once a truncated window has cap + 1 matches', async () => {
  const indexes = Array.from({ length: 60 }, (_, i) => i)
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: indexes.map((i) => i + 2) }),
    ...indexes.map((i) => axNode({ id: i + 2, role: 'button', name: `Button ${i}`, backend: 1000 + i, parent: 1 })),
  ]
  const { session, socket } = await makeSession(findResponder(nodes))
  const result = await findElements(session, { role: 'button', limit: 3 })
  const resolved = socket.sent.filter((m) => m.method === 'DOM.resolveNode')
  assert.equal(result.returned, 3)
  assert.equal(result.truncated, true)
  assert.deepEqual(result.matches.map((match) => match.name), ['Button 0', 'Button 1', 'Button 2'])
  assert.ok(resolved.length < 40, `stopped before the full probe window (resolved ${resolved.length})`)
  assert.ok(resolved.length <= 8, 'only the first concurrent batch was probed')
  assert.equal(socket.sent.filter((m) => m.method === 'Runtime.releaseObjectGroup').length, 1)
})

test('cmd=find returns the matches and an empty result without error', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2] }),
    axNode({ id: 2, role: 'button', name: 'Save', backend: 10, parent: 1 }),
  ]
  const { session, connection } = await makeSession(findResponder(nodes, {
    10: { tag: 'button', visible: true, disabled: false, box: { x: 1, y: 2, w: 3, h: 4 } },
  }))
  const cmd = commandSession(connection, session)
  const found = await runCommand(cmd, 'find', { tabId: 'T1', text: 'Save', boxes: true })
  assert.equal(found.total, 1)
  assert.equal(found.returned, 1)
  assert.equal(found.truncated, false)
  assert.deepEqual(found.matches[0].box, { x: 1, y: 2, w: 3, h: 4 })
  assert.ok(found.matches[0].ref)

  const empty = await runCommand(cmd, 'find', { tabId: 'T1', text: 'Missing' })
  assert.deepEqual(empty, { total: 0, returned: 0, truncated: false, matches: [] })
})

test('find trims oversized output and marks it truncated', async () => {
  const nodes = [
    axNode({ id: 1, role: 'generic', ignored: true, children: [2, 3] }),
    axNode({ id: 2, role: 'button', name: `Long ${'x'.repeat(500)}`, backend: 10, parent: 1 }),
    axNode({ id: 3, role: 'button', name: `Long ${'y'.repeat(500)}`, backend: 11, parent: 1 }),
  ]
  const { session } = await makeSession(findResponder(nodes, {
    10: { tag: 'button', visible: true, disabled: false },
    11: { tag: 'button', visible: true, disabled: false },
  }))
  const result = await findElements(session, { text: 'Long', maxBytes: 220 })
  assert.equal(result.truncated, true)
  assert.ok(result.matches.length <= 1)
  assert.ok(Buffer.byteLength(JSON.stringify(result.matches), 'utf8') <= 220)
})
