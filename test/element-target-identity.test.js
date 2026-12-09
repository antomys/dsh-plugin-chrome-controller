import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { normalizeText, selectElementTarget, validateTargetDeclaration } from '../extension/element-target.js'
import { SENSITIVE_QUERY_KEY } from '../extension/evaluation-sanitize.js'
import {
  DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshOriginBlocker,
  isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isDshAuthCookieName, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin,
} from '../extension/origin.js'

// Click, hover, and scroll by XPath or text must act on the element that was
// selected, not on whatever sits at its position later. These tests run the
// service worker's page.click / page.mouseMove / page.scroll against a fake page
// and a fake Chrome debugger that resolves remote objects like CDP does.

async function browserWorkerSource() {
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
  return source.slice(0, source.indexOf('chrome.runtime.onInstalled.addListener'))
    .replace(/^import\s[\s\S]*?from\s+'[^']+'\r?\n/gmu, '')
}

class FakeElement {
  constructor(document, { tag = 'button', text = '', rect, interactive = true, value = '' } = {}) {
    this.ownerDocument = document
    this.tagName = tag.toUpperCase()
    this.innerText = text
    this.textContent = text
    this.rect = rect
    this.interactive = interactive
    this.parentElement = null
    this.parentNode = null
    this.children = []
    this.nodeType = 1
    this.disabled = false
    this.value = value
  }

  get isConnected() { return this.ownerDocument.connected.has(this) }
  get previousElementSibling() {
    const siblings = this.parentElement?.children ?? []
    return siblings[siblings.indexOf(this) - 1] ?? null
  }
  getBoundingClientRect() {
    const { x, y, width, height } = this.rect
    return { left: x, top: y, right: x + width, bottom: y + height, width, height }
  }
  getClientRects() { return [this.getBoundingClientRect()] }
  getAttribute() { return null }
  matches(selector) {
    if (selector === ':disabled') return this.disabled === true
    return this.interactive
  }
  closest() { return null }
  contains(other) { return other === this }
  getRootNode() { return this.ownerDocument }
  scrollIntoView() {}
}

/**
 * A page with a body that holds rows. `redraw(row)` replaces a row with a new
 * element of the same text at the same place, as a framework re-render does.
 */
function fakePage(rowCount = 3) {
  const document = { connected: new Set(), nodeType: 9 }
  const body = new FakeElement(document, { tag: 'body', text: '', rect: { x: 0, y: 0, width: 800, height: 600 }, interactive: false })
  const html = new FakeElement(document, { tag: 'html', rect: body.rect, interactive: false })
  body.parentElement = html
  body.parentNode = html
  html.parentNode = document
  document.documentElement = html
  document.body = body
  document.connected.add(html).add(body)
  const addRow = (text, y, at = body.children.length) => {
    const row = new FakeElement(document, { text, rect: { x: 100, y, width: 200, height: 40 } })
    row.parentElement = body
    row.parentNode = body
    body.children.splice(at, 0, row)
    document.connected.add(row)
    return row
  }
  for (let index = 0; index < rowCount; index++) addRow('Download ' + String(index + 1), 50 + index * 60)
  body.innerText = body.children.map(row => row.innerText).join('\n')
  const all = () => [html, body, ...body.children]
  document.querySelectorAll = selector => (selector === '*' ? all() : [])
  document.elementFromPoint = (x, y) => [...body.children].reverse().find(row => {
    const r = row.getBoundingClientRect()
    return x >= r.left && x < r.right && y >= r.top && y < r.bottom
  }) ?? body
  document.evaluate = () => {
    const matched = body.children
    return { snapshotLength: matched.length, snapshotItem: index => matched[index], singleNodeValue: matched[0] ?? null }
  }
  return {
    document,
    body,
    rows: () => body.children,
    redraw(row) {
      const at = body.children.indexOf(row)
      body.children.splice(at, 1)
      document.connected.delete(row)
      return addRow(row.innerText, row.rect.y, at)
    },
    addRow,
    /** Add one control anywhere on the page, returning it. */
    add(options) {
      const element = new FakeElement(document, options)
      element.parentElement = body
      element.parentNode = body
      body.children.push(element)
      document.connected.add(element)
      return element
    },
  }
}

function fakeChrome(page, { onMouse, onCursor, onCommand, clockSkewMs = 0 } = {}) {
  // A clock that jumps on every read, to exercise the injected scan budget.
  const RealDate = Date
  class SkewedDate extends RealDate {
    static now() { return RealDate.now() + (skew += clockSkewMs) }
  }
  let skew = 0
  const events = []
  const objects = new Map()
  const nodes = new Map()
  let nextId = 1
  const objectWorlds = new Map()
  const remember = (value, contextId) => {
    if (value === null || value === undefined || (typeof value !== 'object' && typeof value !== 'function')) {
      return { value }
    }
    const objectId = 'obj-' + String(nextId++)
    objects.set(objectId, value)
    if (contextId !== undefined) objectWorlds.set(objectId, contextId)
    return { objectId }
  }
  const worldGlobals = () => ({
    // The injected scan reads Date.now(), so the fake clock must live here.
    Date: SkewedDate,
    document: page.document,
    window: { innerWidth: 800, innerHeight: 600 },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' }),
    XPathResult: { ORDERED_NODE_SNAPSHOT_TYPE: 7, FIRST_ORDERED_NODE_TYPE: 9 },
    Element: FakeElement,
    HTMLInputElement: class extends FakeElement {},
    Node: { ELEMENT_NODE: 1 },
    ShadowRoot: class {},
  })
  // The page's main world, whose globals page scripts can patch, and the
  // isolated worlds the extension creates, which share the DOM but not the
  // globals. Contexts are kept per id, like Chrome's execution contexts.
  const pageContext = createContext(worldGlobals())
  const worlds = new Map([[1, pageContext]])
  const calls = []
  const contextFor = id => {
    if (id === undefined) return pageContext
    const world = worlds.get(id)
    if (world === undefined) throw new Error('Cannot find context with specified id')
    return world
  }
  const debuggerApi = {
    async sendCommand(_target, method, params) {
      calls.push({ method, params })
      onCommand?.(method, params)
      switch (method) {
        case 'Page.getFrameTree': return { frameTree: { frame: { id: 'main-frame' } } }
        case 'Page.createIsolatedWorld': {
          const id = 100 + worlds.size
          worlds.set(id, createContext(worldGlobals()))
          return { executionContextId: id }
        }
        case 'Runtime.evaluate': {
          const value = runInContext(params.expression, contextFor(params.contextId))
          return { result: params.returnByValue === false ? remember(value, params.contextId) : { value } }
        }
        case 'Runtime.callFunctionOn': {
          const self = objects.get(params.objectId)
          if (self === undefined) throw new Error('Could not find object with given id')
          const fn = runInContext('(' + params.functionDeclaration + ')', contextFor(objectWorlds.get(params.objectId)))
          const value = fn.apply(self, (params.arguments ?? []).map(arg => arg.value))
          if (params.returnByValue === false) return { result: remember(value) }
          return { result: { value: JSON.parse(JSON.stringify(value ?? null)) } }
        }
        case 'Runtime.releaseObjectGroup': return {}
        case 'DOM.getDocument': return { root: { nodeId: 1 } }
        case 'DOM.requestNode': {
          const nodeId = 100 + nodes.size
          nodes.set(nodeId, objects.get(params.objectId))
          return { nodeId }
        }
        case 'DOM.resolveNode': {
          const node = nodes.get(params.nodeId)
          if (node === undefined) throw new Error('No node with given id found')
          if (params.executionContextId !== undefined) contextFor(params.executionContextId)
          return { object: remember(node, params.executionContextId) }
        }
        case 'DOM.getBoxModel': {
          const r = nodes.get(params.nodeId).getBoundingClientRect()
          return { model: { content: [r.left, r.top, r.right, r.top, r.right, r.bottom, r.left, r.bottom] } }
        }
        case 'Input.dispatchMouseEvent':
          events.push(params.type)
          onMouse?.(params)
          return {}
        default: throw new Error('Unexpected debugger command ' + method)
      }
    },
  }
  return { debuggerApi, events, onCursor, calls, pageContext, worlds }
}

async function workerFor(page, options = {}) {
  const chrome = fakeChrome(page, options)
  const context = createContext({
    SENSITIVE_QUERY_KEY, normalizeText, selectElementTarget, validateTargetDeclaration,
    AbortController, AbortSignal, URL, performance, setTimeout, clearTimeout,
    DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshOriginBlocker,
    isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isDshAuthCookieName, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin,
    Date: options.clockSkewMs ? class extends Date { static now() { return base + (skew += options.clockSkewMs) } } : Date,
    chrome: {
      storage: { onChanged: { addListener() {} }, local: { async setAccessLevel() {}, async get() { return {} } } },
      tabs: { async get() { return { id: 42, url: 'https://example.com/' } }, async sendMessage() { throw new Error('no overlay') } },
      webNavigation: {
        onCommitted: { addListener() {}, removeListener() {} },
        onHistoryStateUpdated: { addListener() {}, removeListener() {} },
        onReferenceFragmentUpdated: { addListener() {}, removeListener() {} },
      },
      // The cursor overlay animates before the real pointer moves; tests use
      // that moment to change the page while the pointer is on its way.
      scripting: { async executeScript() { chrome.onCursor?.(); throw new Error('no overlay') } },
      debugger: chrome.debuggerApi,
    },
  })
  const run = runInContext(await browserWorkerSource()
    + '\nactiveDebuggerTargets.set(42, { tabId: 42 })\n;executeBrowserOperationNow', context)
  return {
    run: (method, params) => run(method, { tabId: 42, ...params }),
    events: chrome.events,
    calls: chrome.calls,
    pageContext: chrome.pageContext,
  }
}

describe('XPath and text targets keep the selected element', () => {
  it('clicks the selected row when nothing changes', async () => {
    const page = fakePage()
    const worker = await workerFor(page)
    const result = await worker.run('page.click', { text: 'Download 2' })
    assert.equal(result.clicked, true)
    assert.equal(result.index, 0)
    assert.deepEqual([result.x, result.y], [200, 130])
    assert.deepEqual(worker.events, ['mouseMoved', 'mousePressed', 'mouseReleased'])
  })

  it('refuses to press a row redrawn into the same position after the pointer moved', async () => {
    const page = fakePage()
    let redrawn
    const worker = await workerFor(page, {
      onMouse(event) {
        if (event.type === 'mouseMoved' && redrawn === undefined) redrawn = page.redraw(page.rows()[1])
      },
    })
    await assert.rejects(worker.run('page.click', { text: 'Download 2' }), /Stale target: .*no longer in the document/u)
    assert.ok(redrawn, 'the row was redrawn')
    assert.equal(page.document.elementFromPoint(200, 130), redrawn, 'the replacement sits at the click point')
    assert.deepEqual(worker.events, ['mouseMoved'], 'no press reached the replacement')
  })

  it('reports a stale target when the selected node is removed before it is measured', async () => {
    const page = fakePage()
    const worker = await workerFor(page)
    // Remove the chosen row right after the page search returns its candidates.
    const search = page.document.querySelectorAll
    page.document.querySelectorAll = selector => {
      const found = search(selector)
      if (selector === '*') queueMicrotask(() => page.redraw(page.rows()[1]))
      return found
    }
    await assert.rejects(worker.run('page.click', { text: 'Download 2' }), /Stale target: .*no longer in the document/u)
    assert.deepEqual(worker.events, [])
  })

  it('refuses to press when a new row is inserted over the selected one, which stays in the document', async () => {
    const page = fakePage()
    const worker = await workerFor(page, { onCursor: () => page.addRow('Download 2', 110) })
    await assert.rejects(worker.run('page.click', { text: 'Download 2' }), /Stale target: .*another element is now at its click point/u)
    // Checked before the real pointer moves: the new row gets no hover either.
    assert.deepEqual(worker.events, [])
  })

  it('refuses to press after the page navigated to a new document', async () => {
    const page = fakePage()
    const worker = await workerFor(page, {
      // A navigation replaces the document: every node of the old one is gone.
      onCursor: () => { for (const row of [...page.rows()]) page.document.connected.delete(row) },
    })
    await assert.rejects(worker.run('page.click', { text: 'Download 1' }), /Stale target: .*no longer in the document/u)
    assert.deepEqual(worker.events, [])
  })

  it('resolves and checks the target in an isolated world, so page scripts cannot steer it', async () => {
    const page = fakePage()
    const worker = await workerFor(page)
    // A hostile page patches the globals of its own world: its getComputedStyle
    // reports every row as hidden. An isolated world has its own globals, so
    // the scan still sees the real rows. (In Chrome the JS wrappers of DOM
    // objects are per world too; this fake shares the DOM objects themselves,
    // so it only models the globals.)
    runInContext(`
      getComputedStyle = () => ({ display: 'none', visibility: 'hidden', opacity: '0', pointerEvents: 'none' })
    `, worker.pageContext)
    const result = await worker.run('page.click', { text: 'Download 2' })
    assert.equal(result.clicked, true)
    // Every evaluation and node call ran with an isolated-world context id.
    const scan = worker.calls.find(call => call.method === 'Runtime.evaluate' && /collectTargetCandidates|function collect/.test(call.params.expression))
      ?? worker.calls.find(call => call.method === 'Runtime.evaluate')
    assert.ok(Number.isInteger(scan.params.contextId), 'the scan runs in an isolated world')
    assert.ok(Number.isInteger(scan.params.timeout), 'the scan has a Chrome-side timeout')
    const resolves = worker.calls.filter(call => call.method === 'DOM.resolveNode')
    assert.ok(resolves.length > 0)
    assert.ok(resolves.every(call => Number.isInteger(call.params.executionContextId)), 'node calls use the same world')
  })

  it('reports a stale target, not a raw CDP error, when the page navigates mid-resolution', async () => {
    for (const failing of ['DOM.requestNode', 'DOM.getDocument', 'Runtime.callFunctionOn']) {
      const page = fakePage()
      let armed = true
      const worker = await workerFor(page, {
        onCommand(method) {
          if (armed && method === failing) {
            armed = false
            throw new Error(method === 'Runtime.callFunctionOn' ? 'Cannot find context with specified id' : 'No node with given id found')
          }
        },
      })
      await assert.rejects(worker.run('page.click', { text: 'Download 2' }), /Stale target: .*page changed while the target was being resolved/u, failing)
      assert.deepEqual(worker.events, [], failing)
    }
  })

  it('releases the wrapper of every node it inspects', async () => {
    const page = fakePage()
    const worker = await workerFor(page)
    await worker.run('page.click', { text: 'Download 2' })
    const groups = worker.calls.filter(call => call.method === 'DOM.resolveNode').map(call => call.params.objectGroup)
    assert.ok(groups.length > 0 && groups.every(group => typeof group === 'string'))
    const released = new Set(worker.calls.filter(call => call.method === 'Runtime.releaseObjectGroup').map(call => call.params.objectGroup))
    assert.ok(groups.every(group => released.has(group)), 'every node group is released')
  })

  it('refuses to hover a row redrawn while the cursor travelled to it', async () => {
    const page = fakePage()
    const worker = await workerFor(page, { onCursor: () => page.redraw(page.rows()[2]) })
    await assert.rejects(worker.run('page.mouseMove', { text: 'Download 3' }), /Stale target: .*no longer in the document/u)
    assert.deepEqual(worker.events, [], 'the replacement received no pointer event')
  })

  it('scrolls to the selected node and reports its fresh position', async () => {
    const page = fakePage()
    const worker = await workerFor(page)
    const result = await worker.run('page.scroll', { xpath: '//button', index: 2 })
    assert.equal(result.scrolled, true)
    assert.deepEqual([result.x, result.y], [200, 190])
    assert.equal(result.index, 2)
  })
})

const base = Date.now()
let skew = 0

describe('XPath and text scans that hit a limit', () => {
  it('matches a submit input by its value, which has no inner text', async () => {
    const page = fakePage(0)
    const submit = page.add({ tag: 'input', text: '', rect: { x: 100, y: 50, width: 200, height: 40 }, value: 'Download invoice' })
    submit.type = 'submit'
    const worker = await workerFor(page)
    const result = await worker.run('page.click', { text: 'Download invoice' })
    assert.equal(result.clicked, true)
    assert.deepEqual([Math.round(result.x), Math.round(result.y)], [200, 70])
  })

  it('hovers a disabled control but never clicks it', async () => {
    const page = fakePage(0)
    const control = page.add({ tag: 'button', text: 'Send', rect: { x: 100, y: 50, width: 120, height: 40 } })
    control.disabled = true
    const worker = await workerFor(page)
    await assert.rejects(worker.run('page.click', { text: 'Send' }), /The selected element is disabled/u)
    const hovered = await worker.run('page.mouseMove', { text: 'Send' })
    assert.equal(hovered.moved, true)
    assert.deepEqual([Math.round(hovered.x), Math.round(hovered.y)], [160, 70])
  })

  it('stops a scan that runs out of time and asks for a narrower target', async () => {
    const page = fakePage()
    const worker = await workerFor(page, { clockSkewMs: 5_000 })
    await assert.rejects(worker.run('page.click', { text: 'Download 1' }),
      /reached its time limit \(750 ms\) after checking \d+ element\(s\).*scoped to the part of the page.*CSS selector/u)
    assert.deepEqual(worker.events, [])
  })

  it('asks for a narrower target instead of trusting a partial visible list', async () => {
    const page = fakePage(0)
    for (let index = 0; index < 205; index++) page.addRow('Item ' + String(index), 10 + index)
    const worker = await workerFor(page)
    await assert.rejects(worker.run('page.click', { xpath: '//button', index: 0 }), /reached the visible-candidate limit \(200\) after checking 201 element\(s\) and finding 201 match\(es\).*narrower XPath/u)
    assert.deepEqual(worker.events, [])
  })

  it('does not report a complete XPath list as truncated because of trailing non-element nodes', async () => {
    const page = fakePage(3)
    // The XPath also returns text nodes; they are skipped before any limit.
    const original = page.document.evaluate
    page.document.evaluate = (...args) => {
      const result = original(...args)
      const items = [...Array.from({ length: result.snapshotLength }, (_, i) => result.snapshotItem(i)), { nodeType: 3 }, { nodeType: 8 }]
      return { snapshotLength: items.length, snapshotItem: i => items[i] }
    }
    const worker = await workerFor(page)
    const result = await worker.run('page.click', { xpath: '//button', index: 1 })
    assert.equal(result.clicked, true)
    assert.equal(result.index, 1)
  })

  it('explains each kind of truncation from the ranking module', () => {
    const candidates = [{ visible: true, xpath: '/html[1]/body[1]/button[1]', bounds: {} }]
    assert.throws(() => selectElementTarget(candidates, { matchCount: 10_000, scanned: 10_000, truncated: true, truncatedBy: 'matches', limit: 10_000 }),
      /reached the match limit \(10000\) after checking 10000 element\(s\) and finding 10000 match\(es\).*narrower XPath/u)
    // A page too large to scan: a narrower text cannot help, so the error says
    // so, and it reports the elements checked separately from the matches.
    assert.throws(() => selectElementTarget(candidates, { text: 'Pay', matchCount: 1, scanned: 50_000, truncated: true, truncatedBy: 'scan', limit: 50_000 }),
      /reached the element limit \(50000\) after checking 50000 element\(s\) and finding 1 match\(es\).*XPath scoped to the part of the page.*CSS selector/u)
    assert.throws(() => selectElementTarget(candidates, { text: 'Pay', matchCount: 400, scanned: 900, truncated: true, truncatedBy: 'candidates', limit: 200 }),
      /reached the visible-candidate limit \(200\).*longer, more specific text or an XPath/u)
    assert.equal(selectElementTarget(candidates, { matchCount: 1 }).index, 0)
  })
})
