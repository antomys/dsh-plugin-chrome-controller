import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { matchesAccept, requireAcceptList, selectDownloadCandidate } from '../extension/download-capture.js'

/** One recorded capture candidate, as the extension's four sources describe it. */
function candidate(overrides = {}) {
  return {
    via: 'response',
    url: 'https://shop.test/invoices/42.pdf',
    contentType: 'application/pdf',
    bytes: 2_048,
    observedAt: 100,
    ...overrides,
  }
}

describe('matchesAccept', () => {
  it('accepts any file by default, but never HTML, JSON, or JavaScript', () => {
    assert.equal(matchesAccept(candidate(), undefined), true)
    assert.equal(matchesAccept(candidate({ contentType: 'application/zip' }), []), true)
    // An unknown type is not rejected: most downloads are octet-stream or untyped.
    assert.equal(matchesAccept(candidate({ contentType: '' }), undefined), true)
    for (const contentType of [
      'text/html',
      'text/html; charset=utf-8',
      'application/xhtml+xml',
      'application/json',
      'application/problem+json',
      'text/javascript',
      'application/javascript',
      'application/x-javascript',
    ]) {
      assert.equal(matchesAccept(candidate({ contentType }), undefined), false, contentType)
    }
  })

  it('matches a MIME type as a prefix, ignoring parameters', () => {
    assert.equal(matchesAccept(candidate({ contentType: 'application/pdf; charset=binary' }), ['application/pdf']), true)
    assert.equal(matchesAccept(candidate({ contentType: 'application/zip' }), ['application/']), true)
    assert.equal(matchesAccept(candidate({ contentType: 'image/png' }), ['application/pdf']), false)
  })

  it('matches an extension at the end of the URL file name, case-insensitively', () => {
    assert.equal(matchesAccept(candidate({ contentType: '', url: 'https://shop.test/a/Invoice.ZIP?token=x' }), ['.zip']), true)
    assert.equal(matchesAccept(candidate({ contentType: '', url: 'https://shop.test/a/invoice.pdf' }), ['.zip']), false)
    // A blob: URL's last path segment is a random UUID, not a file name.
    assert.equal(matchesAccept(candidate({ contentType: 'application/octet-stream', url: 'blob:https://shop.test/3f1c2b7e' }), ['.pdf']), false)
  })

  it('needs a known content type to accept by MIME only', () => {
    assert.equal(matchesAccept(candidate({ contentType: '' }), ['application/pdf']), false)
    assert.equal(matchesAccept(candidate({ contentType: '' }), ['.zip']), false)
  })

  it('rejects anything that is not a candidate object', () => {
    assert.equal(matchesAccept(undefined, undefined), false)
    assert.equal(matchesAccept(null, undefined), false)
  })
})

describe('requireAcceptList', () => {
  it('accepts every entry form matchesAccept understands', () => {
    assert.deepEqual(requireAcceptList([' application/pdf ', 'application/', '.zip', 'zip']), ['application/pdf', 'application/', '.zip', 'zip'])
    // Each accepted form also matches what it should.
    assert.equal(matchesAccept({ contentType: 'application/zip' }, ['application/']), true)
    assert.equal(matchesAccept({ url: 'https://shop.test/a.zip' }, ['zip']), true)
  })

  it('rejects anything else, and bounds the list', () => {
    for (const bad of ['', '  ', 'html page', 'a/b c', '.toolongextension12345', 'x'.repeat(101), 42]) {
      assert.throws(() => requireAcceptList([bad]), /accept entries must be MIME types or extensions/u, String(bad))
    }
    assert.throws(() => requireAcceptList([]), /accept must contain 1 to 10/u)
    assert.throws(() => requireAcceptList(Array(11).fill('.pdf')), /accept must contain 1 to 10/u)
  })

})

describe('selectDownloadCandidate', () => {
  it('picks the first acceptable file by observation time, skipping HTML and JSON', () => {
    const html = candidate({ via: 'window-open', contentType: 'text/html', url: 'https://shop.test/login', observedAt: 10 })
    const json = candidate({ via: 'response', contentType: 'application/json', url: 'https://shop.test/api', observedAt: 20 })
    const pdf = candidate({ observedAt: 300 })
    const zip = candidate({ via: 'download', contentType: 'application/zip', url: 'https://shop.test/all.zip', observedAt: 400 })
    const { selected, also } = selectDownloadCandidate([html, json, pdf, zip])
    assert.equal(selected, pdf)
    assert.deepEqual(also, [{ via: 'download', contentType: 'application/zip', bytes: 2_048 }])
  })

  it('keeps the recorded order for candidates observed at the same time', () => {
    const anchor = candidate({ via: 'blob-anchor', url: 'https://shop.test/invoice.pdf', observedAt: 50 })
    const download = candidate({ via: 'download', url: 'https://shop.test/invoice.pdf', observedAt: 50 })
    const { selected, also } = selectDownloadCandidate([anchor, download])
    assert.equal(selected, anchor)
    // The download repeats the anchor's URL, so it is the same file.
    assert.deepEqual(also, [])
  })

  it('honours the accept list and reports the rest as also without bytes when unknown', () => {
    const pdf = candidate({ observedAt: 10 })
    const zip = candidate({ via: 'download', contentType: 'application/zip', url: 'https://shop.test/all.zip', observedAt: 20 })
    const image = candidate({ via: 'response', contentType: 'image/png', url: 'https://shop.test/logo.png', observedAt: 30 })
    const onlyZip = selectDownloadCandidate([pdf, zip, image], { accept: ['.zip'] })
    assert.equal(onlyZip.selected, zip)
    assert.deepEqual(onlyZip.also, [])
    const everythingButPdf = selectDownloadCandidate([pdf, zip, image], { accept: ['application/zip', 'image/png'] })
    assert.equal(everythingButPdf.selected, zip)
    assert.deepEqual(everythingButPdf.also, [{ via: 'response', contentType: 'image/png', bytes: 2_048 }])
    const windowOpen = selectDownloadCandidate([
      candidate({ via: 'window-open', contentType: '', url: 'https://docs.test/getDoc?id=42', bytes: undefined, observedAt: 5 }),
    ])
    assert.equal(windowOpen.selected?.via, 'window-open')
    assert.deepEqual(windowOpen.also, [])
  })

  it('reports each file once and caps the list at maxAlso', () => {
    const first = candidate({ observedAt: 10 })
    const duplicates = Array.from({ length: 5 }, (_, index) => candidate({
      via: 'download', url: 'https://shop.test/invoices/42.pdf', observedAt: 20 + index,
    }))
    const extras = Array.from({ length: 3 }, (_, index) => candidate({
      via: 'response', contentType: 'image/png', url: 'https://shop.test/' + String(index) + '.png', observedAt: 30 + index,
    }))
    const choice = selectDownloadCandidate([first, ...duplicates, ...extras], { maxAlso: 2 })
    assert.equal(choice.selected, first)
    assert.deepEqual(choice.also, [
      { via: 'response', contentType: 'image/png', bytes: 2_048 },
      { via: 'response', contentType: 'image/png', bytes: 2_048 },
    ])
  })

  it('returns no selected candidate when nothing is acceptable', () => {
    const html = candidate({ contentType: 'text/html', observedAt: 10 })
    assert.deepEqual(selectDownloadCandidate([html]), { selected: undefined, also: [] })
    assert.deepEqual(selectDownloadCandidate(undefined), { selected: undefined, also: [] })
  })
})

// background.js cannot be imported (the service worker registers Chrome
// listeners at load), so its injected spy functions are extracted and run with
// stubbed page globals. This exercises the MAIN-world recording and restore
// without Chrome.
const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')

function extractFunction(name) {
  const found = new RegExp('^function ' + name + '\\([\\s\\S]*?\\r?\\n\\}\\r?\\n', 'mu').exec(source)
  assert.ok(found, name + ' is present in background.js')
  return found[0]
}

function loadCaptureSpy() {
  let nextBlob = 0
  const url = { createObjectURL: () => 'blob:https://shop.test/' + String(++nextBlob) }
  class Blob {
    constructor(type = '', size = 0) {
      this.type = type
      this.size = size
    }
  }
  class HTMLAnchorElement {
    click() { this.clicked = true }
  }
  class FakeXhr {
    constructor() {
      this.listeners = {}
      this.responseURL = ''
      this.response = undefined
    }
    addEventListener(type, listener) { this.listeners[type] = listener }
    getResponseHeader() { return 'application/pdf' }
    send() {}
    emitLoad() { this.listeners.load?.() }
  }
  const page = {}
  const pageFetch = async () => ({
    ok: true,
    type: 'basic',
    url: 'https://shop.test/invoice.pdf',
    headers: { get: name => (name === 'content-type' ? 'application/pdf' : null) },
    clone: () => ({ arrayBuffer: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer }),
  })
  page.fetch = pageFetch
  page.XMLHttpRequest = FakeXhr
  const body = [
    extractFunction('installCaptureDownloadSpy'),
    extractFunction('readCaptureDownloadSpy'),
    extractFunction('readCaptureDownloadResponseBytes'),
    extractFunction('uninstallCaptureDownloadSpy'),
    'return { installCaptureDownloadSpy, readCaptureDownloadSpy, readCaptureDownloadResponseBytes, uninstallCaptureDownloadSpy }',
  ].join('\n')
  const api = new Function('URL', 'HTMLAnchorElement', 'Blob', 'globalThis', body)(url, HTMLAnchorElement, Blob, page)
  return { ...api, url, HTMLAnchorElement, Blob, page, pageFetch, FakeXhr }
}

function downloadAnchor(HTMLAnchorElement, href, download = 'invoice.pdf') {
  const anchor = new HTMLAnchorElement()
  anchor.href = href
  anchor.download = download
  anchor.hasAttribute = name => name === 'download' && download !== null
  anchor.getAttribute = name => (name === 'download' ? download : null)
  return anchor
}

describe('capture download spy', () => {
  it('records blob URLs the page creates, with type and size', () => {
    const spy = loadCaptureSpy()
    spy.installCaptureDownloadSpy()
    const blobUrl = spy.url.createObjectURL(new spy.Blob('application/pdf', 1_024))
    assert.equal(blobUrl, 'blob:https://shop.test/1')
    assert.deepEqual(spy.readCaptureDownloadSpy().blobs.map(({ url, type, size }) => ({ url, type, size })), [
      { url: 'blob:https://shop.test/1', type: 'application/pdf', size: 1_024 },
    ])
    spy.uninstallCaptureDownloadSpy()
    assert.equal(spy.readCaptureDownloadSpy().active, false)
  })

  it('records download links the page clicks with .click(), and still runs the page click', () => {
    const spy = loadCaptureSpy()
    spy.installCaptureDownloadSpy()
    const anchor = downloadAnchor(spy.HTMLAnchorElement, 'https://shop.test/invoice.pdf')
    anchor.click()
    assert.equal(anchor.clicked, true)
    const plain = new spy.HTMLAnchorElement()
    plain.href = 'https://shop.test/other'
    plain.hasAttribute = () => false
    plain.getAttribute = () => null
    plain.click()
    const state = spy.readCaptureDownloadSpy()
    assert.equal(state.anchors.length, 1)
    assert.equal(state.anchors[0].href, 'https://shop.test/invoice.pdf')
    spy.uninstallCaptureDownloadSpy()
  })

  it('records fetched response bodies and returns the selected response bytes', async () => {
    const spy = loadCaptureSpy()
    const originalFetch = spy.page.fetch
    spy.installCaptureDownloadSpy()
    const response = await spy.page.fetch('https://shop.test/invoice.pdf')
    assert.equal(response.ok, true)
    // The body is read asynchronously from the response clone.
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(spy.readCaptureDownloadSpy().responses.map(({ url, type, size }) => ({ url, type, size })), [
      { url: 'https://shop.test/invoice.pdf', type: 'application/pdf', size: 4 },
    ])
    assert.deepEqual(spy.readCaptureDownloadResponseBytes('https://shop.test/invoice.pdf'), {
      base64: 'JVBERg==',
      bytes: 4,
      contentType: 'application/pdf',
    })
    assert.notEqual(spy.page.fetch, originalFetch)
    spy.uninstallCaptureDownloadSpy()
    assert.equal(spy.page.fetch, originalFetch)
    assert.deepEqual(spy.readCaptureDownloadResponseBytes('https://shop.test/invoice.pdf'), { error: 'unavailable' })
  })

  it('caps the total response bytes the page keeps, like the debugger source', async () => {
    const spy = loadCaptureSpy()
    const chunk = new Uint8Array(8 * 1024 * 1024)
    chunk.set([0x25, 0x50, 0x44, 0x46]) // %PDF
    spy.page.fetch = async () => ({
      ok: true,
      type: 'basic',
      url: 'https://shop.test/big.pdf',
      headers: { get: () => 'application/pdf' },
      clone: () => ({ arrayBuffer: async () => chunk.buffer }),
    })
    spy.installCaptureDownloadSpy()
    for (let index = 0; index < 3; index++) await spy.page.fetch('https://shop.test/big.pdf', {})
    await new Promise(resolve => setTimeout(resolve, 0))
    const responses = spy.readCaptureDownloadSpy().responses
    // 8 MB + 8 MB fits the 20 MB budget; the third 8 MB body is not retained.
    assert.equal(responses.length, 2)
    assert.equal(responses.reduce((total, record) => total + record.size, 0), 16 * 1024 * 1024)
    spy.uninstallCaptureDownloadSpy()
  })

  it('records XHR response bodies, and ignores HTML/JSON responses', async () => {
    const spy = loadCaptureSpy()
    spy.installCaptureDownloadSpy()
    const xhr = new spy.page.XMLHttpRequest()
    xhr.responseURL = 'https://shop.test/statement.pdf'
    xhr.response = new Uint8Array([1, 2, 3]).buffer
    xhr.send()
    xhr.emitLoad()
    assert.deepEqual(spy.readCaptureDownloadSpy().responses.map(({ url, size }) => ({ url, size })), [
      { url: 'https://shop.test/statement.pdf', size: 3 },
    ])
    assert.equal(spy.readCaptureDownloadResponseBytes('https://shop.test/statement.pdf').bytes, 3)
    spy.uninstallCaptureDownloadSpy()

    const htmlSpy = loadCaptureSpy()
    htmlSpy.page.fetch = async () => ({
      ok: true,
      type: 'basic',
      url: 'https://shop.test/page.html',
      headers: { get: () => 'text/html; charset=utf-8' },
      clone: () => ({ arrayBuffer: async () => new Uint8Array([60, 104, 116, 109, 108, 62]).buffer }),
    })
    htmlSpy.installCaptureDownloadSpy()
    await htmlSpy.page.fetch('https://shop.test/page.html')
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(htmlSpy.readCaptureDownloadSpy().responses, [])
    htmlSpy.uninstallCaptureDownloadSpy()
  })

  it('restores both originals and is safe to install twice', () => {
    const spy = loadCaptureSpy()
    const originalCreate = spy.url.createObjectURL
    const originalClick = spy.HTMLAnchorElement.prototype.click
    spy.installCaptureDownloadSpy()
    spy.installCaptureDownloadSpy()
    spy.url.createObjectURL(new spy.Blob('application/pdf', 10))
    // The second install resets the recorded list instead of nesting wrappers.
    assert.equal(spy.readCaptureDownloadSpy().blobs.length, 1)
    spy.uninstallCaptureDownloadSpy()
    assert.equal(spy.url.createObjectURL, originalCreate)
    assert.equal(spy.HTMLAnchorElement.prototype.click, originalClick)
    assert.equal(spy.page.__dshCaptureDownloadSpy, undefined)
    assert.deepEqual(spy.uninstallCaptureDownloadSpy(), { removed: false })
  })
})

describe('capture download wiring', () => {
  it('validates accept with the one rule the plugin also uses', () => {
    assert.match(source, /function requireCaptureAccept\(value\) \{\r?\n  if \(value === undefined\) return undefined\r?\n  return requireAcceptList\(value\)/u)
  })

  it('registers page.captureDownload and imports the selection module', () => {
    assert.match(source, /from '\.\/download-capture\.js'/u)
    assert.match(source, /case 'page\.captureDownload':/u)
    assert.match(source, /^async function captureDownload\(/mu)
  })

  it('arms the four sources and disarms them in a finally', () => {
    for (const marker of [
      "chrome.downloads.onCreated.addListener(state.onDownloadCreated)",
      'chrome.tabs.onCreated?.addListener(state.onTabCreated)',
      'chrome.tabs.onUpdated?.addListener(state.onTabUpdated)',
      'runInFrame(state.tabId, 0, installCaptureDownloadSpy, [], \'MAIN\')',
      'runInFrame(state.tabId, 0, readCaptureDownloadSpy, [], \'MAIN\')',
      'runInFrame(state.tabId, 0, uninstallCaptureDownloadSpy, [], \'MAIN\')',
      "await debuggerCommand(target, 'Network.enable'",
      "await debuggerCommand(target, 'Page.enable')",
      'await disarmCaptureDownloadSources(state)',
    ]) {
      assert.ok(source.includes(marker), marker)
    }
  })
})

// The capture orchestration cannot run against Chrome here, but its functions
// are plain ESM in the service worker. Extract them and run them with a fake
// chrome namespace, a fake debugger command channel, and stubbed scripting
// calls: this exercises the four sources being armed before the click, the
// first-file selection, and the finally that disarms and cleans up.
const CAPTURE_FUNCTION_NAMES = [
  'installCaptureDownloadSpy', 'readCaptureDownloadSpy', 'uninstallCaptureDownloadSpy',
  'encodeBase64Bytes', 'base64ByteLength', 'requireCaptureAccept',
  'captureCandidateUrl', 'captureSourceOrigin', 'captureSuggestedFileName', 'networkResponseContentType',
  'networkResponseDisposition', 'captureOwnsDownload', 'captureOwnsTab', 'capturePopupUrl', 'takeCaptureClaim', 'addCaptureClaim',
  'captureClaimKey', 'discardChromeDownload', 'readCaptureCleanups', 'writeCaptureCleanups',
  'withCaptureCleanups', 'recordCaptureCleanup', 'settleCaptureCleanup', 'expireCaptureCleanups',
  'resumeChromeDownload', 'chromeDownloadBytes', 'closeCaptureDownloadTab', 'recordCaptureDownloadCandidate', 'createCaptureDownloadState',
  'confirmCaptureDownloads', 'confirmCaptureTab', 'claimCaptureDownload', 'settleCaptureDownloads',
  'markAmbiguousCaptureDownloads', 'holdCaptureDownloads', 'finishCaptureDownload',
  'loadCaptureDownloadResponseBody', 'armCaptureDownloadSources', 'disarmCaptureDownloadSources',
  'collectCaptureDownloadBlobs', 'collectCaptureDownloadBlob', 'collectCaptureDownloadResponse', 'readCaptureDownloadResponseBytes', 'collectCaptureDownloadTabs',
  'collectCaptureDownloadCandidates', 'chooseCapturedDownload',
  'capturedDownloadResult', 'captureDownload',
]

// The constants the capture code uses, read from background.js itself, so a
// change to a shipped value is seen by these tests instead of being restated
// here. Only the polling interval and spy read throttle are overridden: they
// change how often the loop looks, not what it decides.
const SHIPPED_CAPTURE_CONSTANTS = [
  'DEFAULT_CAPTURE_DOWNLOAD_TIMEOUT_MS', 'MAX_CAPTURE_DOWNLOAD_TIMEOUT_MS', 'CAPTURE_DOWNLOAD_POLL_MS',
  'CAPTURE_DOWNLOAD_SPY_READ_MS',
  'MAX_CAPTURE_DOWNLOAD_CANDIDATES', 'MAX_CAPTURE_DOWNLOAD_RESPONSE_BODIES', 'MAX_CAPTURE_DOWNLOAD_NETWORK_BYTES',
  'MAX_CAPTURE_DOWNLOAD_ALSO', 'MAX_FETCH_FILE_BYTES', 'CAPTURE_DOWNLOAD_CLEANUP_WAIT_MS', 'CAPTURE_DOWNLOAD_TAIL_MS',
  'CAPTURE_CLEANUP_KEY', 'CAPTURE_CLEANUP_ALARM',
]
const TIMING_OVERRIDES = { CAPTURE_DOWNLOAD_POLL_MS: '20', CAPTURE_DOWNLOAD_SPY_READ_MS: '0' }

function shippedConstant(name) {
  const found = new RegExp('^const ' + name + ' = ([^\\r\\n]+)', 'mu').exec(source)
  assert.ok(found, name + ' is declared in background.js')
  return found[1]
}

const CAPTURE_CONSTANTS = SHIPPED_CAPTURE_CONSTANTS.map(name =>
  'const ' + name + ' = ' + (TIMING_OVERRIDES[name] ?? shippedConstant(name)))
// Module-level state the extracted functions share.
CAPTURE_CONSTANTS.push('let captureCleanupChain = Promise.resolve()')

function extractCaptureFunction(name) {
  // \r?\n so a checkout with CRLF line endings still extracts the function.
  const found = new RegExp('^(?:async )?function ' + name + '\\([\\s\\S]*?\\r?\\n\\}\\r?\\n', 'mu').exec(source)
  assert.ok(found, name + ' is present in background.js')
  return found[0]
}

/** Evaluate the capture orchestration with injected Chrome stubs. */
function loadCaptureDownload({ chrome, debuggerCommand, runInFrame, dispatchClick, byteBudget }) {
  const constants = byteBudget === undefined
    ? CAPTURE_CONSTANTS
    // A tiny budget, so a budget test does not have to move 20 MiB around.
    : CAPTURE_CONSTANTS.map(line => line.startsWith('const MAX_CAPTURE_DOWNLOAD_NETWORK_BYTES')
      ? 'const MAX_CAPTURE_DOWNLOAD_NETWORK_BYTES = ' + String(byteBudget) : line)
  const body = [
    ...constants,
    ...CAPTURE_FUNCTION_NAMES.map(extractCaptureFunction),
    'return { captureDownload, finishCaptureDownload, expireCaptureCleanups }',
  ].join('\n')
  return new Function(
    'chrome', 'withDebugger', 'requireTabId', 'requireClickTarget', 'resolveClickPoint',
    'visualCursorMove', 'dispatchClickAt', 'runInFrame', 'isRecord', 'delay', 'debuggerCommand',
    'matchesAccept', 'selectDownloadCandidate', 'requireAcceptList', 'fetchFileAsBase64', body,
  )(
    chrome,
    async (_tabId, operation) => operation({ tabId: 7 }),
    value => value,
    () => 'selector',
    async () => ({ x: 10, y: 20, elementResult: {} }),
    async () => {},
    dispatchClick,
    runInFrame,
    value => typeof value === 'object' && value !== null && !Array.isArray(value),
    ms => new Promise(resolve => setTimeout(resolve, ms)),
    debuggerCommand,
    matchesAccept,
    selectDownloadCandidate,
    requireAcceptList,
    // The real injection is never run here: runInFrame recognizes this marker name.
    async function fetchFileAsBase64() { return undefined },
  )
}

/** A fake chrome namespace plus the scripting and CDP stubs the capture calls. */
function createCaptureEnvironment({ click = () => {}, tab = { id: 7, url: 'https://shop.test/page' }, byteBudget } = {}) {
  const listeners = { downloads: new Set(), tabs: new Set(), tabUpdates: new Set(), debugger: new Set() }
  const calls = { cancelled: [], erased: [], paused: [], resumed: [], removedFiles: [], removedTabs: [], commands: [], responseBodies: [] }
  const openedTabs = new Map()
  const environment = {
    calls,
    listeners,
    blobs: [],
    blobPayload: () => undefined,
    spyUninstalled: false,
    byteBudget,
  }
  const session = new Map()
  const alarms = new Map()
  environment.session = session
  environment.alarms = alarms
  const chrome = {
    storage: {
      session: {
        async get(key) {
          // A slow store widens the read-modify-write window, so an
          // unserialized writer would lose a concurrent update.
          if (environment.slowSession) await new Promise(resolve => setTimeout(resolve, 5))
          return session.has(key) ? { [key]: structuredClone(session.get(key)) } : {}
        },
        async set(values) {
          if (environment.slowSession) await new Promise(resolve => setTimeout(resolve, 5))
          for (const [key, value] of Object.entries(values)) session.set(key, structuredClone(value))
        },
        async remove(key) { session.delete(key) },
      },
    },
    alarms: {
      async create(name, info) { alarms.set(name, info) },
      async clear(name) { return alarms.delete(name) },
    },
    downloads: {
      onCreated: {
        addListener(listener) { listeners.downloads.add(listener) },
        removeListener(listener) { listeners.downloads.delete(listener) },
      },
      async cancel(id) { calls.cancelled.push(id) },
      async erase({ id }) { calls.erased.push(id) },
      async search({ id }) {
        return [{ id, totalBytes: environment.downloadSizes?.[id] ?? 0, state: environment.downloadStates?.[id] ?? 'in_progress' }]
      },
      async removeFile(id) { calls.removedFiles.push(id) },
      async pause(id) {
        environment.beforePause?.(id)
        if (environment.pauseFails) throw new Error('Download must be in progress')
        calls.paused.push(id)
      },
      async resume(id) {
        environment.beforeResume?.(id)
        calls.resumed.push(id)
      },
    },
    tabs: {
      onCreated: {
        addListener(listener) { listeners.tabs.add(listener) },
        removeListener(listener) { listeners.tabs.delete(listener) },
      },
      onUpdated: {
        addListener(listener) { listeners.tabUpdates.add(listener) },
        removeListener(listener) { listeners.tabUpdates.delete(listener) },
      },
      async get(id) {
        if (id === tab.id) return tab
        if (openedTabs.has(id)) return openedTabs.get(id)
        throw new Error('No tab with id ' + String(id))
      },
      async remove(id) { calls.removedTabs.push(id); openedTabs.delete(id) },
    },
    debugger: {
      onEvent: {
        addListener(listener) { listeners.debugger.add(listener) },
        removeListener(listener) { listeners.debugger.delete(listener) },
      },
    },
  }
  const debuggerCommand = async (_target, method) => {
    calls.commands.push(method)
    if (method === 'Network.getResponseBody') {
      const body = calls.responseBodies.shift()
      if (body === undefined) throw new Error('No response body retained')
      return body
    }
    return {}
  }
  const runInFrame = async (_tabId, _frameId, func, args) => {
    if (func.name === 'installCaptureDownloadSpy') return { installed: true }
    if (func.name === 'readCaptureDownloadSpy') return { active: true, blobs: environment.blobs, anchors: environment.anchors ?? [], responses: environment.responses ?? [] }
    if (func.name === 'uninstallCaptureDownloadSpy') {
      environment.spyUninstalled = true
      return { removed: true }
    }
    if (func.name === 'fetchFileAsBase64') return environment.blobPayload(args[0])
    if (func.name === 'readCaptureDownloadResponseBytes') return environment.responsePayload?.(args[0]) ?? { error: 'unavailable' }
    throw new Error('Unexpected injected function ' + func.name)
  }
  environment.download = item => { for (const listener of listeners.downloads) listener(item) }
  environment.tabOpened = (openedTab, laterTab) => {
    if (laterTab !== undefined) openedTabs.set(openedTab.id, laterTab)
    for (const listener of listeners.tabs) listener(openedTab)
  }
  environment.tabUpdated = (tabId, changeInfo, tab) => {
    for (const listener of listeners.tabUpdates) listener(tabId, changeInfo, tab)
  }
  environment.debuggerEvent = (method, params, sourceTabId = tab.id) => {
    for (const listener of listeners.debugger) listener({ tabId: sourceTabId }, method, params)
  }
  // The clicked tab's debugger session reports a download it started.
  environment.tabDownload = item => {
    environment.debuggerEvent('Page.downloadWillBegin', { url: item.url, suggestedFilename: 'x', guid: 'g' + String(item.id) })
    environment.download(item)
  }
  environment.responseBody = body => calls.responseBodies.push(body)
  environment.listenerCounts = () => ({
    downloads: listeners.downloads.size,
    tabs: listeners.tabs.size,
    tabUpdates: listeners.tabUpdates.size,
    debugger: listeners.debugger.size,
  })
  environment.api = loadCaptureDownload({
    chrome,
    debuggerCommand,
    runInFrame,
    byteBudget: environment.byteBudget,
    dispatchClick: async () => { await click(environment) },
  })
  return environment
}

describe('capture download orchestration', () => {
  it('pauses a download the clicked tab started and erases it only after the save is confirmed', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({
        id: 5,
        tabId: -1,
        url: 'https://shop.test/invoices/42.pdf',
        finalUrl: 'https://shop.test/invoices/42.pdf',
        mime: 'application/pdf',
        fileSize: 2_048,
      }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captured, true)
    assert.equal(result.source, 'url')
    assert.equal(result.via, 'download')
    assert.equal(result.url, 'https://shop.test/invoices/42.pdf')
    assert.equal(result.sourceOrigin, 'https://shop.test')
    assert.equal(result.navigated, false)
    assert.equal(typeof result.captureId, 'string')
    // Paused, not cancelled, until the plugin reports the save.
    assert.deepEqual(environment.calls.paused, [5])
    assert.deepEqual(environment.calls.cancelled, [])
    environment.downloadSizes = { 5: 2_048 }
    assert.deepEqual(await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 2_048 }),
      { settled: true, saved: true, removed: 1, leftInDownloads: 0 })
    assert.deepEqual(environment.calls.cancelled, [5])
    assert.deepEqual(environment.calls.erased, [5])
    assert.deepEqual(environment.calls.resumed, [])
    assert.deepEqual(environment.listenerCounts(), { downloads: 0, tabs: 0, tabUpdates: 0, debugger: 0 })
    assert.ok(environment.calls.commands.includes('Network.disable'))
  })

  it('resumes the download instead of erasing it when the workspace save fails', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 15, url: 'https://shop.test/invoices/15.pdf', mime: 'application/pdf' }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: false })
    assert.deepEqual(environment.calls.resumed, [15])
    assert.deepEqual(environment.calls.cancelled, [])
    assert.deepEqual(environment.calls.erased, [])
  })

  it('resumes the download when the plugin never reports the save', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 16, url: 'https://shop.test/invoices/16.pdf', mime: 'application/pdf' }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    // The deadline is held in session storage with an alarm, so it survives a
    // service worker restart; the alarm handler resumes overdue downloads.
    assert.ok(environment.alarms.has('dsh-capture-download-cleanup'))
    await environment.api.expireCaptureCleanups(Date.now())
    assert.deepEqual(environment.calls.resumed, [])
    await environment.api.expireCaptureCleanups(Date.now() + 211_000)
    assert.deepEqual(environment.calls.resumed, [16])
    assert.equal(environment.alarms.has('dsh-capture-download-cleanup'), false)
    assert.deepEqual(environment.calls.erased, [])
    const late = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 1 })
    assert.equal(late.settled, false)
    assert.match(late.reason, /already settled/u)
    assert.deepEqual(environment.calls.erased, [])
  })

  it('erases the download of a file that was saved from the page response, matched by size', async () => {
    // Bouygues: the click fetches the PDF (read from the response) and then
    // downloads it through a blob: URL, so the download's URL differs.
    const bytes = Buffer.from('%PDF-1.7 invoice body')
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'r1', type: 'XHR',
          response: { url: 'https://api.shop.test/invoices/1', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'r1', encodedDataLength: bytes.length })
        // The page saves its fetched bytes a moment later, through a blob:.
        for (const start = Date.now(); Date.now() - start < 3;);
        env.tabDownload({ id: 91, url: 'blob:https://shop.test/5e1c', mime: 'application/pdf' })
      },
    })
    environment.responseBody({ body: bytes.toString('base64'), base64Encoded: true })
    environment.downloadSizes = { 91: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.via, 'response')
    await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: bytes.length })
    assert.deepEqual(environment.calls.erased, [91])
    assert.deepEqual(environment.calls.resumed, [])
  })

  it('resumes a download whose size differs from the saved file', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'r2', type: 'XHR',
          response: { url: 'https://api.shop.test/invoices/2', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'r2', encodedDataLength: 10 })
        // A later, different download: not the file that was saved.
        for (const start = Date.now(); Date.now() - start < 3;);
        env.tabDownload({ id: 92, url: 'blob:https://shop.test/other', mime: 'application/pdf' })
      },
    })
    environment.responseBody({ body: Buffer.from('%PDF-1.7 a').toString('base64'), base64Encoded: true })
    environment.downloadSizes = { 92: 99_999 }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.via, 'response')
    await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 10 })
    assert.deepEqual(environment.calls.erased, [])
    assert.deepEqual(environment.calls.resumed, [92])
  })

  it('erases only the saved file and resumes another download the click started', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        env.tabDownload({ id: 17, url: 'https://shop.test/a.pdf', mime: 'application/pdf' })
        env.tabDownload({ id: 18, url: 'https://shop.test/b.pdf', mime: 'application/pdf' })
      },
    })
    environment.downloadSizes = { 17: 100, 18: 200 }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.url, 'https://shop.test/a.pdf')
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 100 })
    assert.deepEqual(environment.calls.erased, [17])
    assert.deepEqual(environment.calls.resumed, [18])
    assert.equal(settled.leftInDownloads, 1)
  })

  it('leaves alone a same-site download another tab started at the same time', async () => {
    // Two tabs on shop.test download at once. Only the clicked tab's debugger
    // session reports its own download; the other tab's item shares the
    // origin and referrer but is never paused, erased, or captured.
    const environment = createCaptureEnvironment({
      click: env => {
        env.download({ id: 61, tabId: 8, referrer: 'https://shop.test/page', url: 'https://shop.test/other.pdf', mime: 'application/pdf' })
        env.debuggerEvent('Page.downloadWillBegin', { url: 'https://shop.test/other.pdf' }, 8)
        env.tabDownload({ id: 62, referrer: 'https://shop.test/page', url: 'https://shop.test/mine.pdf', mime: 'application/pdf' })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.url, 'https://shop.test/mine.pdf')
    assert.deepEqual(environment.calls.paused, [62])
    environment.downloadSizes = { 62: 300 }
    await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 300 })
    assert.deepEqual(environment.calls.erased, [62])
  })

  it('never erases either download when another tab downloads the same URL at the same time', async () => {
    // Both tabs export the same endpoint. The clicked tab reported one
    // download, so exactly one item is claimed; the other stays untouched.
    const url = 'https://shop.test/export?format=csv'
    const environment = createCaptureEnvironment({
      click: env => {
        env.download({ id: 81, tabId: 8, url, mime: 'text/csv' })
        env.debuggerEvent('Page.downloadWillBegin', { url }, 8)
        env.tabDownload({ id: 82, url, mime: 'text/csv' })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#export', timeoutMs: 300 })
    // The file is still captured (its URL is fetched through the clicked tab).
    assert.equal(result.captured, true)
    await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true })
    // Chrome gives no way to tell the two items apart, so neither is erased:
    // the one briefly paused is resumed and both downloads complete.
    assert.deepEqual(environment.calls.erased, [])
    assert.deepEqual(environment.calls.cancelled, [])
    assert.deepEqual(environment.calls.resumed, environment.calls.paused)
  })

  it('removes the duplicate of a saved file whose download completed before it could be paused', async () => {
    // La Poste and Bouygues save the PDF through a page-built blob:, which
    // completes at once. The workspace holds the same file, so the copy in
    // Downloads is removed, but only after the confirmed save.
    const bytes = Buffer.from('%PDF-1.7 fast')
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'r3', type: 'XHR',
          response: { url: 'https://shop.test/api/invoice', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'r3', encodedDataLength: bytes.length })
        for (const start = Date.now(); Date.now() - start < 3;);
        env.tabDownload({ id: 83, url: 'blob:https://shop.test/77', mime: 'application/pdf' })
      },
    })
    environment.responseBody({ body: bytes.toString('base64'), base64Encoded: true })
    environment.pauseFails = true
    environment.downloadStates = { 83: 'complete' }
    environment.downloadSizes = { 83: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.via, 'response')
    assert.deepEqual(environment.calls.removedFiles, [], 'nothing is removed before the save is confirmed')
    await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: bytes.length })
    assert.deepEqual(environment.calls.removedFiles, [83])
    assert.deepEqual(environment.calls.erased, [83])
    assert.deepEqual(environment.calls.resumed, [])
  })

  it('removes the file of a download that was paused but completed before the save', async () => {
    // A pause that reports success does not stop a page-built file from
    // finishing. Cancelling it then does nothing, and erasing the entry alone
    // would leave the PDF in the Downloads folder.
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 87, url: 'https://shop.test/api/x', mime: 'application/pdf' }),
    })
    environment.downloadStates = { 87: 'complete' }
    environment.downloadSizes = { 87: 640 }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 640 })
    assert.deepEqual(environment.calls.removedFiles, [87])
    assert.deepEqual(environment.calls.cancelled, [], 'a completed download cannot be cancelled')
    assert.deepEqual(environment.calls.erased, [87])
  })

  it('keeps the download when its URL matches but its size cannot be verified', async () => {
    // A second fetch of a one-time URL can return other bytes, so the same URL
    // alone does not prove the workspace holds this file.
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 95, url: 'https://shop.test/once.pdf', mime: 'application/pdf' }),
    })
    environment.downloadStates = { 95: 'complete' }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 1 })
    assert.deepEqual(environment.calls.removedFiles, [])
    assert.deepEqual(environment.calls.erased, [])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 0, leftInDownloads: 1 })
  })

  it('removes nothing when two downloads share the saved byte count', async () => {
    // Two invoices from one template can have the same length: removing the
    // first same-size download could delete a file the workspace does not hold.
    const bytes = Buffer.from('%PDF-1.7 same')
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'rs', type: 'XHR',
          response: { url: 'https://shop.test/api/a', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'rs', encodedDataLength: bytes.length })
        for (const start = Date.now(); Date.now() - start < 3;);
        env.tabDownload({ id: 96, url: 'blob:https://shop.test/a', mime: 'application/pdf' })
        env.tabDownload({ id: 97, url: 'blob:https://shop.test/b', mime: 'application/pdf' })
      },
    })
    environment.responseBody({ body: bytes.toString('base64'), base64Encoded: true })
    environment.downloadSizes = { 96: bytes.length, 97: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: bytes.length })
    assert.deepEqual(environment.calls.erased, [])
    assert.deepEqual(environment.calls.removedFiles, [])
    assert.deepEqual(environment.calls.resumed, [96, 97])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 0, leftInDownloads: 2 })
  })

  it('records the capture before the first pause, so a restart can resume it', async () => {
    let recordedBeforePause
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 98, url: 'https://shop.test/r.pdf', mime: 'application/pdf' }),
    })
    environment.beforePause = () => {
      const stored = environment.session.get('dsh-capture-download-cleanups') ?? {}
      recordedBeforePause = Object.values(stored).some(entry => entry.owned.some(([id]) => id === 98))
    }
    await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(recordedBeforePause, true)
    assert.ok(environment.alarms.has('dsh-capture-download-cleanup'))
  })

  it('drops the record only after settling, and serializes concurrent updates', async () => {
    const first = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 101, url: 'https://shop.test/1.pdf', mime: 'application/pdf' }),
    })
    const firstResult = await first.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    // A worker that stops while settling: the record is deleted only after the
    // downloads are settled, so it must still be in storage at that moment.
    let recordDuringSettle
    first.beforeResume = () => {
      recordDuringSettle = firstResult.captureId in (first.session.get('dsh-capture-download-cleanups') ?? {})
    }
    await first.api.finishCaptureDownload({ captureId: firstResult.captureId, saved: false })
    assert.equal(recordDuringSettle, true, 'the record outlives the settle step')
    assert.deepEqual(first.calls.resumed, [101])
    assert.deepEqual(first.session.get('dsh-capture-download-cleanups'), undefined, 'and is dropped after it')

    // Two captures racing to write the store both survive.
    const env = createCaptureEnvironment({
      click: e => {
        e.tabDownload({ id: 111, url: 'https://shop.test/x.pdf', mime: 'application/pdf' })
        e.tabDownload({ id: 112, url: 'https://shop.test/y.pdf', mime: 'application/pdf' })
      },
    })
    env.slowSession = true
    const [a, b] = await Promise.all([
      env.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 }),
      env.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 }),
    ])
    const ids = Object.keys(env.session.get('dsh-capture-download-cleanups') ?? {})
    assert.ok(ids.includes(a.captureId) && ids.includes(b.captureId), 'neither concurrent record is lost')
  })

  it('claims a download the page starts just after its response was read', async () => {
    // Bouygues: the click fetches the PDF, the response is read at once, and
    // the page saves those bytes through its own link a moment later. Without
    // a tail window the sources are already disarmed and that download is
    // never claimed, so its copy is never removed from Downloads.
    const bytes = Buffer.from('%PDF-1.7 bouygues')
    const environment = createCaptureEnvironment({ click: () => {} })
    environment.responses = [{ url: 'https://api.shop.test/invoice/1', type: 'application/pdf', size: bytes.length, at: 1 }]
    environment.responsePayload = () => ({ base64: bytes.toString('base64'), bytes: bytes.length, contentType: 'application/pdf' })
    // The page's own download starts while the capture is still listening.
    setTimeout(() => environment.tabDownload({
      id: 121, url: 'blob:https://shop.test/late', mime: 'application/pdf',
    }), 60)
    environment.downloadSizes = { 121: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.via, 'response')
    assert.deepEqual(environment.calls.paused, [121], 'the late download is claimed')
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: bytes.length })
    assert.deepEqual(environment.calls.erased, [121])
    assert.equal(settled.leftInDownloads, 0)
  })

  it('leaves a download this tool could never fetch to Chrome, without pausing it', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({
        id: 88, url: 'https://shop.test/huge.iso', mime: 'application/octet-stream', fileSize: 40 * 1024 * 1024,
      }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 200 })
    assert.equal(result.captured, false)
    assert.deepEqual(environment.calls.paused, [])
    assert.deepEqual(environment.calls.cancelled, [])
    assert.deepEqual(environment.calls.erased, [])
  })

  it('keeps captured candidates inside one shared byte budget', async () => {
    const first = Buffer.from('%PDF-1.7 first')
    const second = Buffer.from('%PDF-1.7 second')
    // Room for one candidate only.
    const environment = createCaptureEnvironment({ click: () => {}, byteBudget: first.length + 4 })
    environment.responses = [
      { url: 'https://shop.test/a.pdf', type: 'application/pdf', size: first.length, at: 1 },
      { url: 'https://shop.test/b.pdf', type: 'application/pdf', size: second.length, at: 2 },
    ]
    const payloads = [first, second]
    environment.responsePayload = () => {
      const body = payloads.shift() ?? second
      return { base64: body.toString('base64'), bytes: body.length, contentType: 'application/pdf' }
    }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captured, true)
    assert.equal(result.via, 'response')
    assert.equal(Buffer.from(result.base64, 'base64').toString(), '%PDF-1.7 first')
    // The second candidate would exceed the budget and is dropped, so it is not
    // reported as also seen.
    assert.deepEqual(result.also, [])
  })

  it('never removes a completed download when the save fails', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 84, url: 'https://shop.test/tiny.pdf', mime: 'application/pdf' }),
    })
    environment.pauseFails = true
    environment.downloadStates = { 84: 'complete' }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: false })
    assert.deepEqual(environment.calls.removedFiles, [])
    assert.deepEqual(environment.calls.erased, [])
  })

  it('never removes a completed download of a different file than the one saved', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'r4', type: 'XHR',
          response: { url: 'https://shop.test/api/a', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'r4', encodedDataLength: 5 })
        for (const start = Date.now(); Date.now() - start < 3;);
        env.tabDownload({ id: 86, url: 'blob:https://shop.test/other', mime: 'application/pdf' })
      },
    })
    environment.responseBody({ body: Buffer.from('%PDF-').toString('base64'), base64Encoded: true })
    environment.pauseFails = true
    environment.downloadStates = { 86: 'complete' }
    environment.downloadSizes = { 86: 999 }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 5 })
    assert.deepEqual(environment.calls.removedFiles, [])
    assert.deepEqual(environment.calls.erased, [])
  })

  it('leaves a download that completed before the pause and failed to be tracked', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 85, url: 'https://shop.test/x.pdf', mime: 'application/pdf' }),
    })
    environment.pauseFails = true
    environment.downloadStates = { 85: 'interrupted' }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captureId, undefined)
    assert.deepEqual(environment.calls.removedFiles, [])
    assert.deepEqual(environment.calls.erased, [])
  })

  it('confirms a download whose onCreated arrived before the tab reported it', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        env.download({ id: 63, url: 'https://shop.test/late.pdf', mime: 'application/pdf' })
        env.debuggerEvent('Page.downloadWillBegin', { url: 'https://shop.test/late.pdf' })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.url, 'https://shop.test/late.pdf')
    assert.deepEqual(environment.calls.paused, [63])
  })

  it('ignores a same-site download confirmed by no tab even with a matching referrer', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.download({ id: 6, referrer: 'https://shop.test/page', url: 'https://shop.test/files/a.pdf', mime: 'application/pdf' }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 200 })
    assert.equal(result.captured, false)
    assert.deepEqual(environment.calls.paused, [])
    assert.deepEqual(environment.calls.cancelled, [])
  })

  it('reads a matching response body when the click neither downloads nor opens a tab', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'r1',
          type: 'XHR',
          response: {
            url: 'https://shop.test/api/documents/1',
            status: 200,
            mimeType: 'application/pdf',
            headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="facture.pdf"' },
          },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'r1', encodedDataLength: 300 })
      },
    })
    environment.responseBody({ body: Buffer.from('%PDF-1.7 x').toString('base64'), base64Encoded: true })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captured, true)
    assert.equal(result.source, 'bytes')
    assert.equal(result.via, 'response')
    assert.equal(result.contentType, 'application/pdf')
    assert.equal(result.contentDisposition, 'attachment; filename="facture.pdf"')
    assert.equal(result.bytes, Buffer.byteLength('%PDF-1.7 x'))
    assert.equal(Buffer.from(result.base64, 'base64').toString(), '%PDF-1.7 x')
    assert.equal(result.sourceOrigin, 'https://shop.test')
    assert.ok(environment.calls.commands.includes('Network.getResponseBody'))
  })

  it('honours accept: an earlier unrelated image loses to the requested PDF', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'image',
          type: 'Image',
          response: { url: 'https://shop.test/spinner.png', status: 200, mimeType: 'image/png', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'image', encodedDataLength: 100 })
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'pdf',
          type: 'XHR',
          response: { url: 'https://shop.test/bill.pdf', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'pdf', encodedDataLength: 200 })
      },
    })
    environment.responseBody({ body: Buffer.from('%PDF-1.4 bill').toString('base64'), base64Encoded: true })
    const result = await environment.api.captureDownload({
      tabId: 7,
      selector: '#download',
      timeoutMs: 300,
      accept: ['application/pdf'],
    })
    assert.equal(result.captured, true)
    assert.equal(result.via, 'response')
    assert.equal(result.contentType, 'application/pdf')
    // The image response was filtered before its body was requested.
    assert.equal(environment.calls.commands.filter(command => command === 'Network.getResponseBody').length, 1)
  })

  it('ignores an HTML response and times out without a file', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'page',
          type: 'Document',
          response: { url: 'https://shop.test/signin', status: 200, mimeType: 'text/html', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'page', encodedDataLength: 400 })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 250 })
    assert.deepEqual(result, { captured: false, reason: 'no file within 250 ms', navigated: false, clicked: true })
    assert.equal(environment.calls.commands.includes('Network.getResponseBody'), false)
  })

  it('reports navigated when the main frame reloads during the capture', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.debuggerEvent('Page.frameNavigated', { frame: { id: '1', url: 'https://shop.test/page' } }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 200 })
    assert.deepEqual(result, { captured: false, reason: 'no file within 200 ms', navigated: true, clicked: true })
  })

  it('reads the URL of a tab the click opened and closes it', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabOpened(
        { id: 21, openerTabId: 7, pendingUrl: 'about:blank', url: 'about:blank' },
        { id: 21, pendingUrl: 'https://docs.test/getDoc?orderId=42', url: 'https://docs.test/getDoc?orderId=42' },
      ),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captured, true)
    assert.equal(result.source, 'url')
    assert.equal(result.via, 'window-open')
    assert.equal(result.sourceOrigin, 'https://docs.test')
    // Closed as soon as its URL was read, and again by the finally for safety.
    assert.deepEqual(environment.calls.removedTabs, [21, 21])
    assert.deepEqual(environment.listenerCounts(), { downloads: 0, tabs: 0, tabUpdates: 0, debugger: 0 })
  })

  it('reads a page-created blob inside the page and restores the spy', async () => {
    const blobUrl = 'blob:https://shop.test/3f1c2b7e'
    const bytes = Buffer.from('%PDF-1.4 blob')
    const environment = createCaptureEnvironment({
      click: env => {
        env.blobs = [{ url: blobUrl, type: 'application/pdf', size: bytes.length, at: Date.now() }]
        env.blobPayload = () => ({
          via: 'page',
          finalUrl: blobUrl,
          contentType: 'application/pdf',
          contentDisposition: '',
          bytes: bytes.length,
          base64: bytes.toString('base64'),
        })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captured, true)
    assert.equal(result.source, 'bytes')
    assert.equal(result.via, 'blob-anchor')
    assert.equal(result.contentType, 'application/pdf')
    assert.equal(Buffer.from(result.base64, 'base64').toString(), '%PDF-1.4 blob')
    assert.equal(environment.spyUninstalled, true)
    // The blob URL is internal: the plugin receives it only to name the file.
    assert.equal(result.url, blobUrl)
  })

  it('attributes a download a noopener popup started, and keeps its suggested name', async () => {
    const popupUrl = 'https://shop.test/getDoc?orderId=42&docId=7'
    const environment = createCaptureEnvironment({
      click: env => {
        // window.open with noopener: the clicked tab reports the popup URL,
        // the new tab has no opener, then its document downloads the file.
        env.debuggerEvent('Page.windowOpen', { url: popupUrl })
        env.tabOpened({ id: 9, pendingUrl: popupUrl }, { id: 9, url: popupUrl })
        // Like Chrome's real DownloadItem, the item names no tab: it is tied to
        // the popup only through the URL the clicked tab reported.
        env.download({ id: 8, url: popupUrl, finalUrl: popupUrl, mime: 'application/pdf', filename: '/home/user/Downloads/tax-invoice.pdf' })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captured, true)
    assert.equal(result.source, 'url')
    assert.equal(result.suggestedFileName, 'tax-invoice.pdf')
    assert.equal(result.sourceOrigin, 'https://shop.test')
    assert.deepEqual(environment.calls.paused, [8])
    // The popup is confirmed as the click's, so it is closed.
    assert.ok(environment.calls.removedTabs.includes(9))
  })

  it('never reads or closes an unrelated tab the user opens during the capture', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        env.tabOpened({ id: 51, pendingUrl: 'https://news.test/' }, { id: 51, url: 'https://news.test/' })
        env.tabUpdated(51, { url: 'https://news.test/article.pdf' }, { id: 51, url: 'https://news.test/article.pdf' })
        env.tabOpened({ id: 52 }, { id: 52, url: 'https://shop.test/other' })
        env.download({ id: 53, url: 'https://shop.test/other.pdf', mime: 'application/pdf' })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 200 })
    assert.equal(result.captured, false)
    assert.deepEqual(environment.calls.removedTabs, [])
    assert.deepEqual(environment.calls.paused, [])
    assert.deepEqual(environment.calls.cancelled, [])
  })

  it('reads a blob the page created through its download anchor and keeps the anchor name', async () => {
    const bytes = Buffer.from('%PDF-1.7 fetched')
    const environment = createCaptureEnvironment({ click: () => {} })
    environment.anchors = [{ href: 'blob:https://shop.test/1', download: 'facture-42.pdf', at: 5 }]
    environment.blobPayload = () => ({
      via: 'page',
      finalUrl: 'blob:https://shop.test/1',
      contentType: 'application/pdf',
      contentDisposition: '',
      bytes: bytes.length,
      base64: bytes.toString('base64'),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captured, true)
    assert.equal(result.via, 'blob-anchor')
    assert.equal(result.suggestedFileName, 'facture-42.pdf')
    assert.equal(Buffer.from(result.base64, 'base64').toString(), '%PDF-1.7 fetched')
  })

  it('reads a response body recorded by the page fetch spy', async () => {
    const bytes = Buffer.from('%PDF-1.7 page-fetch')
    const environment = createCaptureEnvironment({ click: () => {} })
    environment.responses = [{ url: 'https://shop.test/invoice.pdf', type: 'application/pdf', size: bytes.length, at: 5 }]
    environment.responsePayload = () => ({ base64: bytes.toString('base64'), bytes: bytes.length, contentType: 'application/pdf' })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captured, true)
    assert.equal(result.source, 'bytes')
    assert.equal(result.via, 'response')
    assert.equal(Buffer.from(result.base64, 'base64').toString(), '%PDF-1.7 page-fetch')
  })

  it('records a popup URL from a tab update before the tab closes', async () => {
    const popupUrl = 'https://docs.test/getDoc?orderId=7&docId=9'
    const environment = createCaptureEnvironment({
      click: env => {
        env.tabOpened({ id: 31 })
        env.debuggerEvent('Page.windowOpen', { url: popupUrl })
        env.tabUpdated(31, { url: popupUrl }, { id: 31, url: popupUrl })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captured, true)
    assert.equal(result.source, 'url')
    assert.equal(result.via, 'window-open')
    assert.equal(result.sourceOrigin, 'https://docs.test')
  })

  it('ignores an unowned download even when the click opened a popup', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        env.tabOpened({ id: 41 })
        env.download({
          id: 42,
          tabId: -1,
          referrer: '',
          url: 'https://docs.test/tax-invoice.pdf',
          mime: 'application/pdf',
          filename: 'C:\\Users\\me\\Downloads\\tax invoice.pdf',
        })
      },
    })
    // An unowned download cannot be told apart from the user's own, so it is
    // neither saved nor erased.
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 200 })
    assert.equal(result.captured, false)
    assert.deepEqual(environment.calls.cancelled, [])
    assert.deepEqual(environment.calls.erased, [])
  })

  it('leaves a download it cannot fetch (data: URL) to Chrome instead of erasing it', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({
        id: 44, url: 'data:application/pdf;base64,JVBERi0xLjQK', mime: 'application/pdf',
      }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 200 })
    assert.equal(result.captured, false)
    assert.deepEqual(environment.calls.cancelled, [])
    assert.deepEqual(environment.calls.erased, [])
  })

  it('leaves a download the accept list rejects to Chrome instead of erasing it', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({
        id: 45, url: 'https://shop.test/invoices/42.pdf', mime: 'application/pdf',
      }),
    })
    const result = await environment.api.captureDownload({
      tabId: 7, selector: '#download', accept: ['.zip'], timeoutMs: 200,
    })
    assert.equal(result.captured, false)
    assert.deepEqual(environment.calls.cancelled, [])
    assert.deepEqual(environment.calls.erased, [])
  })

  it('ignores an unowned download when the click opened no popup', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.download({ id: 43, tabId: -1, referrer: '', url: 'https://other.test/unrelated.pdf', mime: 'application/pdf' }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 200 })
    assert.deepEqual(result, { captured: false, reason: 'no file within 200 ms', navigated: false, clicked: true })
  })

  it('disarms every source when the click itself fails', async () => {
    const environment = createCaptureEnvironment({
      click: () => { throw new Error('The selected element is covered at its click point') },
    })
    await assert.rejects(
      environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 }),
      /covered at its click point/u)
    assert.deepEqual(environment.listenerCounts(), { downloads: 0, tabs: 0, tabUpdates: 0, debugger: 0 })
    assert.equal(environment.spyUninstalled, true)
    assert.ok(environment.calls.commands.includes('Network.disable'))
  })

  it('keeps the shared Page domain enabled so a later dialog is still reported', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 71, url: 'https://shop.test/x.pdf', mime: 'application/pdf' }),
    })
    await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(environment.calls.commands.includes('Page.disable'), false)
    assert.deepEqual(environment.listenerCounts(), { downloads: 0, tabs: 0, tabUpdates: 0, debugger: 0 })
  })

  it('resumes a paused download at once when the click selects no file', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 72, url: 'https://shop.test/report.csv', mime: 'text/csv' }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', accept: ['.zip'], timeoutMs: 150 })
    assert.equal(result.captured, false)
    assert.deepEqual(environment.calls.paused, [])
    assert.deepEqual(environment.calls.resumed, [])
  })
})

// The maintainer's scenario: a confirm() after a capture finishes must still
// be reported. This runs the real service worker. The fake debugger, like
// Chrome, emits Page.javascriptDialogOpening only while the Page domain is
// enabled on the shared attachment.
describe('capture download and later dialogs', () => {
  it('still reports a confirm dialog that opens after the capture finished', { timeout: 5_000 }, async () => {
    const { createContext, runInContext } = await import('node:vm')
    const { SENSITIVE_QUERY_KEY } = await import('../extension/evaluation-sanitize.js')
    const { DOMAIN_FILTER_KEY, compileDomainFilter } = await import('../extension/origin.js')
    const { normalizeText, selectElementTarget, validateTargetDeclaration } = await import('../extension/element-target.js')
    const worker = source.slice(0, source.indexOf('chrome.runtime.onInstalled.addListener'))
      .replace(/^import\s[\s\S]*?from\s+'[^']+'\r?\n/gmu, '')
    let pageEnabled = false
    const debuggerListeners = new Set()
    const emit = (method, params) => { for (const listener of [...debuggerListeners]) listener({ tabId: 42 }, method, params) }
    const listenerSet = () => {
      const set = new Set()
      return { addListener: l => set.add(l), removeListener: l => set.delete(l), hasListeners: () => set.size > 0 }
    }
    const context = createContext({
      SENSITIVE_QUERY_KEY, normalizeText, selectElementTarget, validateTargetDeclaration, matchesAccept, selectDownloadCandidate,
      DOMAIN_FILTER_KEY, compileDomainFilter, AbortController, AbortSignal, URL, crypto, performance, setTimeout, clearTimeout,
      chrome: {
        storage: {
          onChanged: { addListener() {} },
          local: { async setAccessLevel() {}, async get() { return {} } },
          session: { async get() { return {} }, async set() {}, async remove() {} },
        },
        alarms: { async create() {}, async clear() {} },
        tabs: { async get() { return { id: 42, url: 'https://shop.test/' } }, async sendMessage() {}, onCreated: listenerSet(), onUpdated: listenerSet() },
        downloads: { onCreated: listenerSet() },
        scripting: { async executeScript() { throw new Error('no injection in this test') } },
        debugger: {
          async attach() {},
          onEvent: { addListener: l => debuggerListeners.add(l), removeListener: l => debuggerListeners.delete(l) },
          async sendCommand(_target, method, params) {
            if (method === 'Page.enable') pageEnabled = true
            if (method === 'Page.disable') pageEnabled = false
            if (method === 'Runtime.evaluate' && params.expression === 'confirm("Delete?")') {
              if (pageEnabled) emit('Page.javascriptDialogOpening', { type: 'confirm', url: 'https://shop.test/', message: 'Delete?' })
              return new Promise(() => {})
            }
            if (method === 'Runtime.evaluate') return { result: { value: { width: 800, height: 600 } } }
            return {}
          },
        },
      },
    })
    const [run, onDialog] = runInContext(worker + '\nactiveSession = { origin: "https://dsh.example", sessionToken: "t" }\n'
      // Attached earlier by another tool, as after a first screenshot.
      + 'activeDebuggerTargets.set(42, { tabId: 42 })\n'
      + ';[executeBrowserOperation, onBrowserDialogEvent]', context)
    debuggerListeners.add(onDialog)
    // The shared attachment enabled Page when it attached.
    pageEnabled = true
    const captured = await run('page.captureDownload', { tabId: 42, x: 10, y: 10, timeoutMs: 50 })
    assert.equal(captured.captured, false)
    assert.equal(pageEnabled, true, 'capture left the shared Page domain enabled')
    const attempt = await run('page.evaluate', { tabId: 42, expression: 'confirm("Delete?")' })
    assert.equal(typeof attempt.blockedByDialog, 'string')
    const inspected = await run('page.dialogInspect', { tabId: 42 })
    assert.equal(inspected.dialog.message, 'Delete?')
  })
})
