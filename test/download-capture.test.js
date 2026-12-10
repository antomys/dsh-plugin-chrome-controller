import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import {
  CAPTURE_MIME_POLICY, isRejectedMimeType, matchesAccept, requireAcceptList, selectDownloadCandidate,
} from '../extension/download-capture.js'
import { DEFAULT_DSH_ORIGIN, compileDomainFilter, createDshOriginBlocker, isAllowedExtensionUrl } from '../extension/origin.js'

/** One recorded capture candidate, as the extension's four sources describe it. */
function candidate(overrides = {}) {
  return {
    via: 'response',
    url: 'https://example.com/invoices/42.pdf',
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
    assert.equal(matchesAccept(candidate({ contentType: '', url: 'https://example.com/a/Invoice.ZIP?token=x' }), ['.zip']), true)
    assert.equal(matchesAccept(candidate({ contentType: '', url: 'https://example.com/a/invoice.pdf' }), ['.zip']), false)
    // A blob: URL's last path segment is a random UUID, not a file name.
    assert.equal(matchesAccept(candidate({ contentType: 'application/octet-stream', url: 'blob:https://example.com/3f1c2b7e' }), ['.pdf']), false)
  })

  it('matches an extension against the name a download or anchor suggested', () => {
    // A page that builds the file from fetched bytes downloads a blob: whose
    // only name is the anchor's download attribute.
    assert.equal(matchesAccept(candidate({
      contentType: 'application/octet-stream',
      url: 'blob:https://example.com/3f1c2b7e',
      suggestedFileName: 'invoice.zip',
    }), ['.zip']), true)
    assert.equal(matchesAccept(candidate({
      contentType: 'application/octet-stream',
      url: 'blob:https://example.com/3f1c2b7e',
      suggestedFileName: 'invoice.zip',
    }), ['.pdf']), false)
    // An explicit `filename` (what claimCaptureDownload passes Chrome's name as)
    // wins over the URL as well.
    assert.equal(matchesAccept(candidate({
      contentType: 'application/octet-stream',
      url: 'https://example.com/download?id=7',
      filename: 'report.zip',
    }), ['.zip']), true)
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
    assert.equal(matchesAccept({ url: 'https://example.com/a.zip' }, ['zip']), true)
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
    const html = candidate({ via: 'window-open', contentType: 'text/html', url: 'https://example.com/login', observedAt: 10 })
    const json = candidate({ via: 'response', contentType: 'application/json', url: 'https://example.com/api', observedAt: 20 })
    const pdf = candidate({ observedAt: 300 })
    const zip = candidate({ via: 'download', contentType: 'application/zip', url: 'https://example.com/all.zip', observedAt: 400 })
    const { selected, also } = selectDownloadCandidate([html, json, pdf, zip])
    assert.equal(selected, pdf)
    assert.deepEqual(also, [{ via: 'download', contentType: 'application/zip', bytes: 2_048 }])
  })

  it('keeps the recorded order for candidates observed at the same time', () => {
    const anchor = candidate({ via: 'anchor', url: 'https://example.com/invoice.pdf', observedAt: 50 })
    const download = candidate({ via: 'download', url: 'https://example.com/invoice.pdf', observedAt: 50 })
    const { selected, also } = selectDownloadCandidate([anchor, download])
    assert.equal(selected, anchor)
    // The download repeats the anchor's URL, so it is the same file.
    assert.deepEqual(also, [])
  })

  it('honours the accept list and reports the rest as also without bytes when unknown', () => {
    const pdf = candidate({ observedAt: 10 })
    const zip = candidate({ via: 'download', contentType: 'application/zip', url: 'https://example.com/all.zip', observedAt: 20 })
    const image = candidate({ via: 'response', contentType: 'image/png', url: 'https://example.com/logo.png', observedAt: 30 })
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
      via: 'download', url: 'https://example.com/invoices/42.pdf', observedAt: 20 + index,
    }))
    const extras = Array.from({ length: 3 }, (_, index) => candidate({
      via: 'response', contentType: 'image/png', url: 'https://example.com/' + String(index) + '.png', observedAt: 30 + index,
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

describe('captureDispositionFileName', () => {
  // The parser feeds the accept gate and the selection rule, so its RFC 5987
  // handling is exercised directly rather than only through a fixture.
  const parse = new Function(
    extractFunction('captureSuggestedFileName') + extractFunction('captureDispositionFileName')
    + '\nreturn captureDispositionFileName')()
  it('reads the plain quoted and unquoted filename parameter', () => {
    assert.equal(parse('attachment; filename="invoice.zip"'), 'invoice.zip')
    assert.equal(parse('attachment; filename=invoice.zip'), 'invoice.zip')
    assert.equal(parse('attachment; filename="invoice copy.zip"'), 'invoice copy.zip')
    assert.equal(parse('attachment; filename="C:\\Users\\me\\Downloads\\tax.pdf"'), 'tax.pdf')
    assert.equal(parse('inline'), undefined)
    assert.equal(parse(''), undefined)
    assert.equal(parse(undefined), undefined)
  })

  it('decodes an RFC 5987 filename* instead of leaving it empty', () => {
    assert.equal(parse("attachment; filename*=UTF-8''invoice.zip"), 'invoice.zip')
    assert.equal(parse("attachment; filename*=utf-8''r%C3%A9sum%C3%A9.pdf"), 'résumé.pdf')
    assert.equal(parse("attachment; filename*=utf-8'en'r%C3%A9sum%C3%A9.pdf"), 'résumé.pdf')
    assert.equal(parse("attachment; filename*=UTF-8''invoice%20copy.zip"), 'invoice copy.zip')
  })

  it('falls back to the plain filename when filename* names nothing', () => {
    // An empty extended value must not win the ?? chain and hide a valid name.
    assert.equal(parse("attachment; filename*=UTF-8''; filename=\"invoice copy.zip\""), 'invoice copy.zip')
    assert.equal(parse("attachment; filename*=UTF-8''; filename=fallback.pdf"), 'fallback.pdf')
  })
})

function loadCaptureSpy() {
  let nextBlob = 0
  const url = { createObjectURL: () => 'blob:https://example.com/' + String(++nextBlob) }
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
    url: 'https://example.com/invoice.pdf',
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
  const api = new Function('URL', 'HTMLAnchorElement', 'Blob', 'globalThis', 'CAPTURE_MIME_POLICY', body)(
    url, HTMLAnchorElement, Blob, page, CAPTURE_MIME_POLICY)
  return {
    ...api,
    // Every spy in this suite installs with the shipped policy, as background.js
    // does, unless a test is deliberately exercising another one.
    installCaptureDownloadSpy: (accept, policy = CAPTURE_MIME_POLICY) => api.installCaptureDownloadSpy(accept, policy),
    url, HTMLAnchorElement, Blob, page, pageFetch, FakeXhr,
  }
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
    assert.equal(blobUrl, 'blob:https://example.com/1')
    assert.deepEqual(spy.readCaptureDownloadSpy().blobs.map(({ url, type, size }) => ({ url, type, size })), [
      { url: 'blob:https://example.com/1', type: 'application/pdf', size: 1_024 },
    ])
    spy.uninstallCaptureDownloadSpy()
    assert.equal(spy.readCaptureDownloadSpy().active, false)
  })

  it('records download links the page clicks with .click(), and still runs the page click', () => {
    const spy = loadCaptureSpy()
    spy.installCaptureDownloadSpy()
    const anchor = downloadAnchor(spy.HTMLAnchorElement, 'https://example.com/invoice.pdf')
    anchor.click()
    assert.equal(anchor.clicked, true)
    const plain = new spy.HTMLAnchorElement()
    plain.href = 'https://example.com/other'
    plain.hasAttribute = () => false
    plain.getAttribute = () => null
    plain.click()
    const state = spy.readCaptureDownloadSpy()
    assert.equal(state.anchors.length, 1)
    assert.equal(state.anchors[0].href, 'https://example.com/invoice.pdf')
    spy.uninstallCaptureDownloadSpy()
  })

  it('records fetched response bodies and returns the selected response bytes', async () => {
    const spy = loadCaptureSpy()
    const originalFetch = spy.page.fetch
    spy.installCaptureDownloadSpy()
    const response = await spy.page.fetch('https://example.com/invoice.pdf')
    assert.equal(response.ok, true)
    // The body is read asynchronously from the response clone.
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(spy.readCaptureDownloadSpy().responses.map(({ url, type, size }) => ({ url, type, size })), [
      { url: 'https://example.com/invoice.pdf', type: 'application/pdf', size: 4 },
    ])
    assert.deepEqual(spy.readCaptureDownloadResponseBytes('https://example.com/invoice.pdf'), {
      base64: 'JVBERg==',
      bytes: 4,
      contentType: 'application/pdf',
    })
    assert.notEqual(spy.page.fetch, originalFetch)
    spy.uninstallCaptureDownloadSpy()
    assert.equal(spy.page.fetch, originalFetch)
    assert.deepEqual(spy.readCaptureDownloadResponseBytes('https://example.com/invoice.pdf'), { error: 'unavailable' })
  })

  it('caps the total response bytes the page keeps, like the debugger source', async () => {
    const spy = loadCaptureSpy()
    const chunk = new Uint8Array(8 * 1024 * 1024)
    chunk.set([0x25, 0x50, 0x44, 0x46]) // %PDF
    spy.page.fetch = async () => ({
      ok: true,
      type: 'basic',
      url: 'https://example.com/big.pdf',
      headers: { get: () => 'application/pdf' },
      clone: () => ({ arrayBuffer: async () => chunk.buffer }),
    })
    spy.installCaptureDownloadSpy()
    for (let index = 0; index < 3; index++) await spy.page.fetch('https://example.com/big.pdf', {})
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
    xhr.responseURL = 'https://example.com/statement.pdf'
    xhr.response = new Uint8Array([1, 2, 3]).buffer
    xhr.send()
    xhr.emitLoad()
    assert.deepEqual(spy.readCaptureDownloadSpy().responses.map(({ url, size }) => ({ url, size })), [
      { url: 'https://example.com/statement.pdf', size: 3 },
    ])
    assert.equal(spy.readCaptureDownloadResponseBytes('https://example.com/statement.pdf').bytes, 3)
    spy.uninstallCaptureDownloadSpy()

    const htmlSpy = loadCaptureSpy()
    htmlSpy.page.fetch = async () => ({
      ok: true,
      type: 'basic',
      url: 'https://example.com/page.html',
      headers: { get: () => 'text/html; charset=utf-8' },
      clone: () => ({ arrayBuffer: async () => new Uint8Array([60, 104, 116, 109, 108, 62]).buffer }),
    })
    htmlSpy.installCaptureDownloadSpy()
    await htmlSpy.page.fetch('https://example.com/page.html')
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(htmlSpy.readCaptureDownloadSpy().responses, [])
    htmlSpy.uninstallCaptureDownloadSpy()
  })

  it('applies the shipped rejection policy, never a page-world copy', async () => {
    // The page-world spy cannot import download-capture.js, so the policy is
    // injected as data. This table pins every decision to isRejectedMimeType,
    // which a second hand-written predicate here would silently drift from.
    const table = [
      'application/pdf', 'text/html', 'application/xhtml+xml', 'text/css',
      'application/json', 'application/problem+json', 'text/json',
      'application/javascript', 'text/javascript', 'application/x-javascript',
      'application/ecmascript', 'text/ecmascript', 'application/x-ecmascript',
      'text/x-javascript', 'application/vnd.javascript', 'application/octet-stream', '',
      'text/html; charset=utf-8', 'Application/PDF',
    ]
    const spy = loadCaptureSpy()
    let currentMime = ''
    spy.page.fetch = async () => ({
      ok: true,
      type: 'basic',
      url: 'https://example.com/file',
      headers: { get: name => (name.toLowerCase() === 'content-type' ? currentMime : null) },
      clone: () => ({ arrayBuffer: async () => new Uint8Array([1]).buffer }),
    })
    spy.installCaptureDownloadSpy()
    const decisions = []
    for (const mime of table) {
      currentMime = mime
      const before = spy.readCaptureDownloadSpy().responses.length
      await spy.page.fetch('https://example.com/file', {})
      await new Promise(resolve => setTimeout(resolve, 0))
      decisions.push([mime, spy.readCaptureDownloadSpy().responses.length > before])
    }
    spy.uninstallCaptureDownloadSpy()
    for (const [mime, recorded] of decisions) {
      assert.equal(recorded, !isRejectedMimeType(mime), 'spy decision for ' + JSON.stringify(mime))
    }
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
      'runInFrame(state.tabId, 0, installCaptureDownloadSpy, [state.accept ?? null, CAPTURE_MIME_POLICY], \'MAIN\')',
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
  'networkResponseDisposition', 'captureDispositionFileName', 'captureOwnsDownload', 'captureOwnsTab',
  'captureTabHasClaim', 'capturePopupUrl', 'captureOwnsChosenBytes', 'takeCaptureClaim', 'addCaptureClaim',
  'captureClaimKey', 'captureCleanupUrl', 'ensureTrustedLocalStorage', 'discardChromeDownload',
  'readCaptureCleanups', 'writeCaptureCleanups', 'armCaptureCleanupAlarm', 'ensureCaptureCleanupAlarm',
  'withCaptureCleanups', 'recordCaptureCleanup', 'persistCaptureDownloadEntry', 'settleCaptureCleanup', 'expireCaptureCleanups',
  'resumeChromeDownload', 'chromeDownloadBytes', 'closeCaptureDownloadTab', 'recordCaptureDownloadCandidate', 'createCaptureDownloadState',
  'confirmCaptureDownloads', 'confirmCaptureTab', 'claimCaptureDownload', 'claimProvenPageBlobDownloads', 'settleCaptureDownloads',
  'markAmbiguousCaptureDownloads', 'holdCaptureDownloads', 'finishCaptureDownload',
  'loadCaptureDownloadResponseBody', 'armCaptureDownloadSources', 'disarmCaptureDownloadSources',
  'collectCaptureDownloadBlobs', 'collectCaptureDownloadBlob', 'collectCaptureDownloadResponse', 'readCaptureDownloadResponseBytes', 'collectCaptureDownloadTabs',
  'collectCaptureDownloadCandidates', 'chooseCapturedDownload',
  'capturedDownloadResult', 'captureDownload', 'unsafeDownloadsAllowed', 'withUnsafeDownloads',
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
  'CAPTURE_CLEANUP_KEY', 'CAPTURE_CLEANUP_ALARM', 'UNSAFE_DOWNLOADS_SETTINGS_KEY',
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
CAPTURE_CONSTANTS.push('let trustedStorageTask')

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
    'return { captureDownload, finishCaptureDownload, expireCaptureCleanups, ensureCaptureCleanupAlarm }',
  ].join('\n')
  return new Function(
    'chrome', 'withDebugger', 'requireTabId', 'requireClickTarget', 'resolveClickPoint',
    'visualCursorMove', 'dispatchClickAt', 'runInFrame', 'isRecord', 'delay', 'debuggerCommand',
    'matchesAccept', 'selectDownloadCandidate', 'requireAcceptList', 'fetchFileAsBase64', 'CAPTURE_MIME_POLICY',
    'getDomainFilter', 'isAllowedExtensionUrl', 'requireExpectedOrigin', body,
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
    CAPTURE_MIME_POLICY,
    async () => compileDomainFilter(),
    isAllowedExtensionUrl,
    (expectedOrigin, actualUrl) => {
      if (expectedOrigin === undefined) return
      let actualOrigin
      try { actualOrigin = new URL(actualUrl).origin } catch { actualOrigin = '' }
      if (actualOrigin !== expectedOrigin) throw new Error('Tab origin changed after approval.')
    },
  )
}

/** A fake chrome namespace plus the scripting and CDP stubs the capture calls. */
function createCaptureEnvironment({ click = () => {}, tab = { id: 7, url: 'https://example.com/page' }, byteBudget } = {}) {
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
  const local = new Map()
  const alarms = new Map()
  environment.session = session
  environment.local = local
  environment.alarms = alarms
  // The cleanup store is chrome.storage.local: it must survive a browser
  // restart and an extension reload, which clear session storage and alarms.
  const makeStore = map => ({
    async get(key) {
      // A slow store widens the read-modify-write window, so an
      // unserialized writer would lose a concurrent update.
      if (environment.slowSession) await new Promise(resolve => setTimeout(resolve, 5))
      environment.storeOrder?.push('get')
      return map.has(key) ? { [key]: structuredClone(map.get(key)) } : {}
    },
    async set(values) {
      if (environment.slowSession) await new Promise(resolve => setTimeout(resolve, 5))
      environment.storeOrder?.push('set')
      for (const [key, value] of Object.entries(values)) map.set(key, structuredClone(value))
    },
    async remove(key) {
      environment.storeOrder?.push('remove')
      map.delete(key)
    },
  })
  const chrome = {
    storage: {
      session: makeStore(session),
      // The cleanup store restricts content-script access before its first read.
      local: { ...makeStore(local), async setAccessLevel() {} },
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
      async erase({ id }) {
        if (environment.eraseFails) throw new Error('erase failed')
        calls.erased.push(id)
      },
      async search({ id }) {
        return [{
          id,
          totalBytes: environment.downloadSizes?.[id] ?? 0,
          // Chrome reports fileSize and totalBytes from the same download
          // total, so the fixtures default fileSize to the size the test set.
          fileSize: environment.downloadFileSizes?.[id] ?? environment.downloadSizes?.[id] ?? 0,
          state: environment.downloadStates?.[id] ?? 'in_progress',
        }]
      },
      async removeFile(id) {
        if (environment.removeFileFails) throw new Error('File is busy')
        calls.removedFiles.push(id)
      },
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
        url: 'https://example.com/invoices/42.pdf',
        finalUrl: 'https://example.com/invoices/42.pdf',
        mime: 'application/pdf',
        fileSize: 2_048,
      }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captured, true)
    assert.equal(result.source, 'url')
    assert.equal(result.via, 'download')
    assert.equal(result.url, 'https://example.com/invoices/42.pdf')
    assert.equal(result.sourceOrigin, 'https://example.com')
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
      click: env => env.tabDownload({ id: 15, url: 'https://example.com/invoices/15.pdf', mime: 'application/pdf' }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: false })
    assert.deepEqual(environment.calls.resumed, [15])
    assert.deepEqual(environment.calls.cancelled, [])
    assert.deepEqual(environment.calls.erased, [])
  })

  it('resumes the download when the plugin never reports the save', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 16, url: 'https://example.com/invoices/16.pdf', mime: 'application/pdf' }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    // The deadline is held in storage.local with an alarm, so it survives a
    // service-worker restart, a browser restart, and an extension reload; the
    // alarm handler resumes overdue downloads.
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

  it('resumes a download stranded by a restart from the cleanup store', async () => {
    // The worker wrote the record before pausing and died before it could
    // settle. A later worker reads the record from storage.local and resumes
    // every non-completed entry, with no in-memory state at all.
    const environment = createCaptureEnvironment({ click: () => {} })
    environment.local.set('dsh-capture-download-cleanups', {
      'capture-lost': {
        owned: [[201, { urls: ['https://example.com/lost.pdf'] }]],
        selectedUrl: 'https://example.com/lost.pdf',
        deadline: Date.now() - 1,
      },
    })
    await environment.api.expireCaptureCleanups(Date.now())
    assert.deepEqual(environment.calls.resumed, [201])
    assert.deepEqual(environment.calls.erased, [])
    assert.equal(environment.local.get('dsh-capture-download-cleanups'), undefined)
  })

  it('settles a save report against a record a previous worker left', async () => {
    // The new worker has only the record: every entry the plugin reports on
    // must be verified and settled like any other.
    const environment = createCaptureEnvironment({ click: () => {} })
    environment.local.set('dsh-capture-download-cleanups', {
      'capture-restarted': {
        owned: [
          [211, { urls: ['https://example.com/saved.pdf'] }],
          [212, { urls: ['https://example.com/other.pdf'] }],
        ],
        selectedUrl: 'https://example.com/saved.pdf',
        deadline: Date.now() + 60_000,
      },
    })
    environment.downloadSizes = { 211: 400, 212: 900 }
    const outcome = await environment.api.finishCaptureDownload({ captureId: 'capture-restarted', saved: true, bytes: 400 })
    assert.deepEqual(environment.calls.erased, [211])
    assert.deepEqual(environment.calls.resumed, [212])
    assert.deepEqual(outcome, { settled: true, saved: true, removed: 1, leftInDownloads: 1 })
  })

  it('writes and re-arms the cleanup alarm from the store at startup', async () => {
    // An extension reload clears the alarm, so the worker re-creates it from
    // the earliest deadline left in storage.local.
    const environment = createCaptureEnvironment({ click: () => {} })
    environment.local.set('dsh-capture-download-cleanups', {
      late: { owned: [], deadline: Date.now() + 90_000 },
      early: { owned: [], deadline: Date.now() + 30_000 },
    })
    await environment.api.ensureCaptureCleanupAlarm()
    assert.equal(environment.alarms.get('dsh-capture-download-cleanup').when, environment.local.get('dsh-capture-download-cleanups').early.deadline)
  })

  it('erases the download of a file that was saved from the page response, matched by size', async () => {
    // Bouygues: the click fetches the PDF (read from the response) and then
    // downloads it through a blob: URL, so the download's URL differs.
    const bytes = Buffer.from('%PDF-1.7 invoice body')
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'r1', type: 'XHR',
          response: { url: 'https://api.example.com/invoices/1', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'r1', encodedDataLength: bytes.length })
        // The page saves its fetched bytes a moment later, through a blob:.
        for (const start = Date.now(); Date.now() - start < 3;);
        env.tabDownload({ id: 91, url: 'blob:https://example.com/5e1c', mime: 'application/pdf' })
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

  it('owns and erases a page-blob download Chrome never announced', async () => {
    // Real Chrome does not always send Page.downloadWillBegin for a blob: the
    // page starts from its own anchor, so the copy used to stay in Downloads
    // untracked and unreported. The spy's record of that blob ties the download
    // to the click, so it is paused and erased like an announced one.
    const blobUrl = 'blob:https://example.com/page-built'
    const bytes = Buffer.from('%PDF-1.7 page built')
    const environment = createCaptureEnvironment({
      click: env => {
        env.anchors = [{ href: blobUrl, download: 'page-built.pdf', at: Date.now() }]
        // No Page.downloadWillBegin: only Chrome's downloads.onCreated event.
        env.download({
          id: 77,
          url: blobUrl,
          finalUrl: blobUrl,
          mime: 'application/pdf',
          filename: '/home/user/Downloads/page-built.pdf',
          fileSize: bytes.length,
        })
      },
    })
    environment.blobPayload = () => ({
      via: 'page',
      finalUrl: blobUrl,
      contentType: 'application/pdf',
      contentDisposition: '',
      bytes: bytes.length,
      base64: bytes.toString('base64'),
    })
    environment.downloadSizes = { 77: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.via, 'blob-anchor')
    assert.deepEqual(environment.calls.paused, [77])
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: bytes.length })
    assert.deepEqual(environment.calls.erased, [77])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 1, leftInDownloads: 0 })
  })

  it('claims a page-blob download that starts after the file was chosen', async () => {
    // The page builds its blob and starts its download only after the capture
    // chose the file, so only the post-choice tail can own it. Identity is
    // proven by URL: the download names the saved blob itself.
    const blobUrl = 'blob:https://example.com/late-page'
    const bytes = Buffer.from('%PDF-1.7 late page')
    const environment = createCaptureEnvironment({ click: () => {} })
    environment.blobs = [{ url: blobUrl, type: 'application/pdf', size: bytes.length, at: Date.now() }]
    environment.blobPayload = () => ({
      via: 'page',
      finalUrl: blobUrl,
      contentType: 'application/pdf',
      contentDisposition: '',
      bytes: bytes.length,
      base64: bytes.toString('base64'),
    })
    environment.downloadSizes = { 78: bytes.length }
    const timer = setTimeout(() => environment.download({
      id: 78,
      url: blobUrl,
      finalUrl: blobUrl,
      mime: 'application/pdf',
      filename: '/home/user/Downloads/late-page.pdf',
      fileSize: bytes.length,
    }), 120)
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 800 })
    clearTimeout(timer)
    assert.equal(result.via, 'blob-anchor')
    assert.deepEqual(result.also, [])
    assert.ok(!JSON.stringify(result).includes('window-open'), 'the cleanup claim is never reported as a capture path')
    assert.deepEqual(environment.calls.paused, [78])
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: bytes.length })
    assert.deepEqual(environment.calls.erased, [78])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 1, leftInDownloads: 0 })
  })

  it('claims a page-blob download whose bytes equal a response-saved file', async () => {
    // The response is chosen first; the page then saves the same bytes through
    // its own blob. Proven by byte equality, not by count or by URL.
    const bytes = Buffer.from('%PDF-1.7 response first')
    const blobUrl = 'blob:https://example.com/after-response'
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'r1', type: 'XHR',
          response: { url: 'https://api.example.com/invoices/1', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'r1', encodedDataLength: bytes.length })
        setTimeout(() => {
          environment.anchors = [{ href: blobUrl, download: 'after-response.pdf', at: Date.now() }]
          environment.blobPayload = () => ({
            via: 'page',
            finalUrl: blobUrl,
            contentType: 'application/pdf',
            contentDisposition: '',
            bytes: bytes.length,
            base64: bytes.toString('base64'),
          })
          environment.download({ id: 79, url: blobUrl, mime: 'application/pdf', fileSize: bytes.length })
        }, 150)
      },
    })
    environment.responseBody({ body: bytes.toString('base64'), base64Encoded: true })
    environment.downloadSizes = { 79: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 800 })
    assert.equal(result.via, 'response')
    assert.deepEqual(result.also, [], 'the cleanup-only claim is never offered as a captured file')
    assert.deepEqual(environment.calls.paused, [79])
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: bytes.length })
    assert.deepEqual(environment.calls.erased, [79])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 1, leftInDownloads: 0 })
  })

  it('leaves a blob download whose equal bytes come from a response record, not the page blob', async () => {
    // Byte equality alone is not enough: the download must name the page blob the
    // spy recorded. A fetched response record with the same URL and bytes must not
    // authorize claiming a download whose own bytes were never proven.
    const bytes = Buffer.from('%PDF-1.7 response record')
    const blobUrl = 'blob:https://example.com/record-only'
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'r9', type: 'XHR',
          response: { url: 'https://api.example.com/invoices/9', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'r9', encodedDataLength: bytes.length })
        env.responses = [{ url: blobUrl, type: 'application/pdf', at: Date.now() }]
        env.download({ id: 95, url: blobUrl, mime: 'application/pdf', fileSize: bytes.length })
      },
    })
    environment.responseBody({ body: bytes.toString('base64'), base64Encoded: true })
    environment.responsePayload = () => ({
      via: 'page',
      finalUrl: blobUrl,
      contentType: 'application/pdf',
      contentDisposition: '',
      bytes: bytes.length,
      base64: bytes.toString('base64'),
    })
    environment.downloadSizes = { 95: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 800 })
    assert.equal(result.via, 'response')
    assert.deepEqual(environment.calls.paused, [])
    assert.equal(result.captureId, undefined, 'nothing is owned, so there is nothing to clean up')
  })

  it('leaves a page-blob download whose same-length bytes differ from the saved file', async () => {
    // Same shape as the identity case, and the same byte count, but the page
    // blob holds other bytes: it is not the saved file, so it is never paused.
    const savedBytes = Buffer.from('%PDF-1.7 chosen response file, longer')
    const blobBytes = Buffer.alloc(savedBytes.length, 0x78)
    const blobUrl = 'blob:https://example.com/different-bytes'
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'r3', type: 'XHR',
          response: { url: 'https://api.example.com/invoices/3', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'r3', encodedDataLength: savedBytes.length })
        setTimeout(() => {
          environment.anchors = [{ href: blobUrl, download: 'page-blob.pdf', at: Date.now() }]
          environment.blobPayload = () => ({
            via: 'page',
            finalUrl: blobUrl,
            contentType: 'application/pdf',
            contentDisposition: '',
            bytes: blobBytes.length,
            base64: blobBytes.toString('base64'),
          })
          environment.download({ id: 80, url: blobUrl, mime: 'application/pdf', fileSize: savedBytes.length })
        }, 150)
      },
    })
    environment.responseBody({ body: savedBytes.toString('base64'), base64Encoded: true })
    environment.downloadSizes = { 80: savedBytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 500 })
    assert.equal(result.via, 'response')
    assert.deepEqual(environment.calls.paused, [])
    assert.equal(result.captureId, undefined, 'nothing is owned, so there is nothing to clean up')
    assert.deepEqual(environment.calls.erased, [])
    assert.deepEqual(environment.calls.resumed, [])
  })

  it('leaves a page-blob download when the saved file came from another download', async () => {
    // A chosen download takes no tail wait, and the page blob's URL is not the
    // saved URL, so identity is unproven: only the announced download is owned.
    const bytes = Buffer.from('%PDF-1.7 download first')
    const blobUrl = 'blob:https://example.com/duplicate'
    const environment = createCaptureEnvironment({
      click: env => {
        env.blobs = [{ url: blobUrl, type: 'application/pdf', size: bytes.length, at: Date.now() }]
        env.download({ id: 91, url: blobUrl, mime: 'application/pdf', fileSize: bytes.length })
        env.tabDownload({ id: 90, url: 'https://example.com/file.pdf', mime: 'application/pdf', fileSize: bytes.length })
      },
    })
    environment.blobPayload = () => ({
      via: 'page',
      finalUrl: blobUrl,
      contentType: 'application/pdf',
      contentDisposition: '',
      bytes: bytes.length,
      base64: bytes.toString('base64'),
    })
    environment.downloadSizes = { 90: bytes.length, 91: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 500 })
    assert.equal(result.via, 'download')
    assert.deepEqual(environment.calls.paused, [90])
    assert.ok(!environment.calls.paused.includes(91), 'the unproven page-blob copy is left untouched')
    assert.equal(typeof result.captureId, 'string')
  })

  it('never claims a blob download of a URL the page did not build', async () => {
    // Exact URL equality, not a blob: prefix or origin match: a different blob
    // URL is another tab's or another page's file and stays untouched.
    const bytes = Buffer.from('%PDF-1.7 page blob')
    const environment = createCaptureEnvironment({
      click: env => {
        env.blobs = [{ url: 'blob:https://example.com/built', type: 'application/pdf', size: bytes.length, at: Date.now() }]
        env.download({ id: 92, url: 'blob:https://example.com/other-tab', mime: 'application/pdf', fileSize: bytes.length })
      },
    })
    environment.blobPayload = () => ({
      via: 'page',
      finalUrl: 'blob:https://example.com/built',
      contentType: 'application/pdf',
      contentDisposition: '',
      bytes: bytes.length,
      base64: bytes.toString('base64'),
    })
    environment.downloadSizes = { 92: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 500 })
    assert.equal(result.via, 'blob-anchor')
    assert.deepEqual(environment.calls.paused, [])
    assert.equal(result.captureId, undefined, 'no download is owned, so there is nothing to clean up')
    assert.deepEqual(environment.calls.erased, [])
    assert.deepEqual(environment.calls.cancelled, [])
  })

  it('leaves an unannounced download of an http file URL', async () => {
    // A one-time URL can return other bytes to the plugin's fetch, so matching
    // an http: URL is not identity: the copy is never paused or erased.
    const url = 'https://example.com/invoices/93.pdf'
    const bytes = Buffer.from('%PDF-1.7 anchor file')
    const environment = createCaptureEnvironment({
      click: env => {
        env.anchors = [{ href: url, download: 'invoice-93.pdf', at: Date.now() }]
        env.download({ id: 93, url, finalUrl: url, mime: 'application/pdf', fileSize: bytes.length })
      },
    })
    environment.downloadSizes = { 93: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 800 })
    assert.equal(result.via, 'anchor')
    assert.deepEqual(environment.calls.paused, [])
    assert.equal(result.captureId, undefined, 'nothing is owned, so there is nothing to clean up')
    assert.deepEqual(environment.calls.erased, [])
  })

  it('matches a redirected download by its final blob URL', async () => {
    // Chrome can report a different url and the blob as finalUrl; the byte
    // identity proof must consider both, or a redirected duplicate is missed.
    const blobUrl = 'blob:https://example.com/final-url'
    const bytes = Buffer.from('%PDF-1.7 redirected blob')
    const environment = createCaptureEnvironment({
      click: env => {
        env.blobs = [{ url: blobUrl, type: 'application/pdf', size: bytes.length, at: Date.now() }]
        env.download({
          id: 94,
          url: 'blob:https://example.com/redirecting',
          finalUrl: blobUrl,
          mime: 'application/pdf',
          fileSize: bytes.length,
        })
      },
    })
    environment.blobPayload = () => ({
      via: 'page',
      finalUrl: blobUrl,
      contentType: 'application/pdf',
      contentDisposition: '',
      bytes: bytes.length,
      base64: bytes.toString('base64'),
    })
    environment.downloadSizes = { 94: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 800 })
    assert.equal(result.via, 'blob-anchor')
    assert.deepEqual(environment.calls.paused, [94])
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: bytes.length })
    assert.deepEqual(environment.calls.erased, [94])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 1, leftInDownloads: 0 })
  })

  it('keeps a later acceptable anchor after the accept list rejected its response type', async () => {
    // The response half of the seen-mark revert: a rejected fetched URL must not
    // be marked seen, or a later anchor naming an acceptable file is suppressed.
    const responseUrl = 'https://api.example.com/report'
    const environment = createCaptureEnvironment({
      click: env => {
        env.responses = [{ url: responseUrl, type: 'text/csv', at: Date.now() }]
        setTimeout(() => {
          environment.anchors = [{ href: responseUrl, download: 'report.pdf', at: Date.now() }]
        }, 150)
      },
    })
    const result = await environment.api.captureDownload({
      tabId: 7, selector: '#download', accept: ['.pdf'], timeoutMs: 800,
    })
    assert.equal(result.captured, true)
    assert.equal(result.via, 'anchor')
    assert.equal(result.suggestedFileName, 'report.pdf')
  })

  it('resumes a proven page-blob copy when Chrome reports a different size', async () => {
    // Identity is proven by the matching blob bytes, but the size Chrome reports
    // contradicts the saved file: removal refuses, the copy is resumed, and the
    // result says it stayed in Downloads.
    const blobUrl = 'blob:https://example.com/proven-size'
    const bytes = Buffer.from('%PDF-1.7 proven size')
    const reportedBytes = bytes.length + 40
    const environment = createCaptureEnvironment({
      click: env => {
        env.blobs = [{ url: blobUrl, type: 'application/pdf', size: bytes.length, at: Date.now() }]
        env.download({ id: 82, url: blobUrl, mime: 'application/pdf', fileSize: reportedBytes })
      },
    })
    environment.blobPayload = () => ({
      via: 'page',
      finalUrl: blobUrl,
      contentType: 'application/pdf',
      contentDisposition: '',
      bytes: bytes.length,
      base64: bytes.toString('base64'),
    })
    environment.downloadSizes = { 82: reportedBytes }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 800 })
    assert.equal(result.via, 'blob-anchor')
    assert.deepEqual(environment.calls.paused, [82])
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: bytes.length })
    assert.deepEqual(environment.calls.erased, [])
    assert.deepEqual(environment.calls.resumed, [82])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 0, leftInDownloads: 1 })
  })

  it('keeps a later acceptable anchor after the accept list rejected its blob type', async () => {
    // A rejected blob URL must not be marked seen: the page can expose the same
    // URL through an anchor whose download name is acceptable, and that source
    // must still be collected and saved.
    const csvBytes = Buffer.from('a,b\n1,2\n')
    const blobUrl = 'blob:https://example.com/rejected-type'
    const environment = createCaptureEnvironment({
      click: env => {
        env.blobs = [{ url: blobUrl, type: 'text/csv', size: csvBytes.length, at: Date.now() }]
        setTimeout(() => {
          environment.anchors = [{ href: blobUrl, download: 'report.pdf', at: Date.now() }]
        }, 150)
      },
    })
    environment.blobPayload = () => ({
      via: 'page',
      finalUrl: blobUrl,
      contentType: 'text/csv',
      contentDisposition: '',
      bytes: csvBytes.length,
      base64: csvBytes.toString('base64'),
    })
    const result = await environment.api.captureDownload({
      tabId: 7, selector: '#download', accept: ['.pdf'], timeoutMs: 800,
    })
    assert.equal(result.captured, true)
    assert.equal(result.via, 'blob-anchor')
    assert.equal(result.suggestedFileName, 'report.pdf')
  })

  it('resumes a download whose size differs from the saved file', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'r2', type: 'XHR',
          response: { url: 'https://api.example.com/invoices/2', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'r2', encodedDataLength: 10 })
        // A later, different download: not the file that was saved.
        for (const start = Date.now(); Date.now() - start < 3;);
        env.tabDownload({ id: 92, url: 'blob:https://example.com/other', mime: 'application/pdf' })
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
        env.tabDownload({ id: 17, url: 'https://example.com/a.pdf', mime: 'application/pdf' })
        env.tabDownload({ id: 18, url: 'https://example.com/b.pdf', mime: 'application/pdf' })
      },
    })
    environment.downloadSizes = { 17: 100, 18: 200 }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.url, 'https://example.com/a.pdf')
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 100 })
    assert.deepEqual(environment.calls.erased, [17])
    assert.deepEqual(environment.calls.resumed, [18])
    assert.equal(settled.leftInDownloads, 1)
  })

  it('leaves alone a same-site download another tab started at the same time', async () => {
    // Two tabs on example.com download at once. Only the clicked tab's debugger
    // session reports its own download; the other tab's item shares the
    // origin and referrer but is never paused, erased, or captured.
    const environment = createCaptureEnvironment({
      click: env => {
        env.download({ id: 61, tabId: 8, referrer: 'https://example.com/page', url: 'https://example.com/other.pdf', mime: 'application/pdf' })
        env.debuggerEvent('Page.downloadWillBegin', { url: 'https://example.com/other.pdf' }, 8)
        env.tabDownload({ id: 62, referrer: 'https://example.com/page', url: 'https://example.com/mine.pdf', mime: 'application/pdf' })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.url, 'https://example.com/mine.pdf')
    assert.deepEqual(environment.calls.paused, [62])
    environment.downloadSizes = { 62: 300 }
    await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 300 })
    assert.deepEqual(environment.calls.erased, [62])
  })

  it('never erases either download when another tab downloads the same URL at the same time', async () => {
    // Both tabs export the same endpoint and both items report the same size,
    // so only the ambiguity guard can prevent the erase: deleting the claimed
    // entry could delete the other tab's file, which the workspace never held.
    const url = 'https://example.com/export?format=csv'
    const environment = createCaptureEnvironment({
      click: env => {
        env.download({ id: 81, tabId: 8, url, mime: 'text/csv', fileSize: 640 })
        env.debuggerEvent('Page.downloadWillBegin', { url }, 8)
        env.tabDownload({ id: 82, url, mime: 'text/csv', fileSize: 640 })
      },
    })
    environment.downloadSizes = { 81: 640, 82: 640 }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#export', timeoutMs: 300 })
    // The file is still captured (its URL is fetched through the clicked tab).
    assert.equal(result.captured, true)
    // The saved byte count is supplied and the claimed download alone matches
    // it, so only the ambiguity marker can stop the erase here.
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 640 })
    // Chrome gives no way to tell the two items apart, so neither is erased:
    // the one briefly paused is resumed and both downloads complete. The claim
    // arrives with the second event, so it confirms the earlier-created item.
    assert.deepEqual(environment.calls.paused, [81])
    assert.deepEqual(environment.calls.erased, [])
    assert.deepEqual(environment.calls.cancelled, [])
    assert.deepEqual(environment.calls.resumed, [81])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 0, leftInDownloads: 1 })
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
          response: { url: 'https://example.com/api/invoice', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'r3', encodedDataLength: bytes.length })
        for (const start = Date.now(); Date.now() - start < 3;);
        env.tabDownload({ id: 83, url: 'blob:https://example.com/77', mime: 'application/pdf' })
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
      click: env => env.tabDownload({ id: 87, url: 'https://example.com/api/x', mime: 'application/pdf' }),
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
      click: env => env.tabDownload({ id: 95, url: 'https://example.com/once.pdf', mime: 'application/pdf' }),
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
          response: { url: 'https://example.com/api/a', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'rs', encodedDataLength: bytes.length })
        for (const start = Date.now(); Date.now() - start < 3;);
        env.tabDownload({ id: 96, url: 'blob:https://example.com/a', mime: 'application/pdf' })
        env.tabDownload({ id: 97, url: 'blob:https://example.com/b', mime: 'application/pdf' })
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

  it('removes nothing when another tracked download has no reported size', async () => {
    // A download whose size Chrome cannot report could be the saved file, so a
    // single same-size download is not unique enough to erase: the workspace
    // might not hold the other one.
    const bytes = Buffer.from('%PDF-1.7 unknown size')
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'ru', type: 'XHR',
          response: { url: 'https://example.com/api/u', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'ru', encodedDataLength: bytes.length })
        env.tabDownload({ id: 96, url: 'blob:https://example.com/a', mime: 'application/pdf' })
        env.tabDownload({ id: 97, url: 'blob:https://example.com/b', mime: 'application/pdf' })
      },
    })
    environment.responseBody({ body: bytes.toString('base64'), base64Encoded: true })
    // 96 matches the saved count; 97's size is unknown to Chrome.
    environment.downloadSizes = { 96: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: bytes.length })
    assert.deepEqual(environment.calls.erased, [])
    assert.deepEqual(environment.calls.removedFiles, [])
    assert.deepEqual(environment.calls.resumed, [96, 97])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 0, leftInDownloads: 2 })
  })

  it('erases only the download at the saved URL when several share its size', async () => {
    // The URL is the tiebreaker when two downloads report the saved byte count:
    // without it the capture would have to keep both.
    const environment = createCaptureEnvironment({
      click: env => {
        env.tabDownload({ id: 17, url: 'https://example.com/a.pdf', mime: 'application/pdf' })
        env.tabDownload({ id: 18, url: 'https://example.com/b.pdf', mime: 'application/pdf' })
      },
    })
    environment.downloadSizes = { 17: 100, 18: 100 }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.url, 'https://example.com/a.pdf')
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 100 })
    assert.deepEqual(environment.calls.erased, [17])
    assert.deepEqual(environment.calls.resumed, [18])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 1, leftInDownloads: 1 })
  })

  it('erases nothing when two same-size downloads both sit at the saved URL', async () => {
    // Two clicks on the same export produce identical items; the URL cannot
    // choose between them, so neither is removed.
    const environment = createCaptureEnvironment({
      click: env => {
        env.tabDownload({ id: 27, url: 'https://example.com/same.pdf', mime: 'application/pdf' })
        env.tabDownload({ id: 28, url: 'https://example.com/same.pdf', mime: 'application/pdf' })
      },
    })
    environment.downloadSizes = { 27: 100, 28: 100 }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 100 })
    assert.deepEqual(environment.calls.erased, [])
    assert.deepEqual(environment.calls.resumed, [27, 28])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 0, leftInDownloads: 2 })
  })

  it('compares the saved bytes with the size Chrome reports for the file', async () => {
    // Chromium fills fileSize from the same download total as totalBytes, so
    // this checks the size verification itself: fileSize is the only size
    // consulted, and totalBytes is never allowed to authorize an erase.
    const bytes = Buffer.from('%PDF-1.7 sized')
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({
        id: 99, url: 'https://example.com/report.csv', mime: 'application/pdf', fileSize: bytes.length,
      }),
    })
    environment.downloadSizes = { 99: bytes.length + 40 }
    environment.downloadFileSizes = { 99: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: bytes.length })
    assert.deepEqual(environment.calls.erased, [99])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 1, leftInDownloads: 0 })
  })

  it('reports a copy it could not remove instead of claiming it cleaned up', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 88, url: 'https://example.com/locked.pdf', mime: 'application/pdf' }),
    })
    environment.downloadStates = { 88: 'complete' }
    environment.downloadSizes = { 88: 320 }
    environment.removeFileFails = true
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 320 })
    assert.deepEqual(environment.calls.removedFiles, [])
    assert.deepEqual(environment.calls.erased, [])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 0, leftInDownloads: 1 })
  })

  it('counts a removed file as removed even when Chrome fails to erase the list entry', async () => {
    // removeFile succeeded, so the copy the workspace holds is gone; a failed
    // erase only leaves a dead list entry and must not be reported as a file
    // left in Downloads.
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 89, url: 'https://example.com/gone.pdf', mime: 'application/pdf' }),
    })
    environment.downloadStates = { 89: 'complete' }
    environment.downloadSizes = { 89: 320 }
    environment.eraseFails = true
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: true, bytes: 320 })
    assert.deepEqual(environment.calls.removedFiles, [89])
    assert.deepEqual(settled, { settled: true, saved: true, removed: 1, leftInDownloads: 0 })
  })

  it('never stores a download URL query string in the cleanup store', async () => {
    // The store is on disk in the profile; a signed download URL's query can
    // carry a token, so only its origin and path are persisted.
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({
        id: 90, url: 'https://example.com/dl?token=secret-123&expires=99', mime: 'application/pdf',
      }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    const stored = JSON.stringify(environment.local.get('dsh-capture-download-cleanups'))
    assert.ok(!stored.includes('secret-123'), 'no token is written to storage.local')
    assert.ok(!stored.includes('?token='), 'no query string is written to storage.local')
    assert.ok(stored.includes('https://example.com/dl'), 'the origin and path remain for the URL tiebreaker')
    assert.equal(result.captured, true)
  })

  it('records the capture before the first pause, so a restart can resume it', async () => {
    let recordedBeforePause
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 98, url: 'https://example.com/r.pdf', mime: 'application/pdf' }),
    })
    environment.beforePause = () => {
      const stored = environment.local.get('dsh-capture-download-cleanups') ?? {}
      recordedBeforePause = Object.values(stored).some(entry => entry.owned.some(([id]) => id === 98))
    }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(recordedBeforePause, true)
    assert.ok(environment.alarms.has('dsh-capture-download-cleanup'))
    // After the capture the record still exists for the pending save, with the
    // deadline the alarm uses and only the fields settlement reads.
    const stored = environment.local.get('dsh-capture-download-cleanups')
    const record = stored[result.captureId]
    assert.ok(record !== undefined)
    assert.ok(record.deadline > Date.now())
    const owned = record.owned.find(([id]) => id === 98)
    assert.ok(owned !== undefined)
    assert.equal('paused' in owned[1], false)
    assert.equal('bytes' in owned[1], false)
  })

  it('persists a completed download when the pause reports failure', async () => {
    // The page's file finished before it could be paused. A restarting worker
    // must know it is complete, or it would try to resume a finished download.
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 99, url: 'https://example.com/fast.pdf', mime: 'application/pdf' }),
    })
    environment.pauseFails = true
    environment.downloadStates = { 99: 'complete' }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    // Disarming awaited the pending pause (and its completion rewrite), so the
    // record is already settled at this point.
    const record = environment.local.get('dsh-capture-download-cleanups')?.[result.captureId]
    const owned = record?.owned.find(([id]) => id === 99)
    assert.deepEqual(owned?.[1], { urls: ['https://example.com/fast.pdf'], completed: true })
  })

  it('drops the record only after settling, and serializes concurrent updates', async () => {
    const first = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 101, url: 'https://example.com/1.pdf', mime: 'application/pdf' }),
    })
    const firstResult = await first.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    // A worker that stops while settling: the record is deleted only after the
    // downloads are settled, so it must still be in storage at that moment.
    let recordDuringSettle
    first.beforeResume = () => {
      recordDuringSettle = firstResult.captureId in (first.local.get('dsh-capture-download-cleanups') ?? {})
    }
    await first.api.finishCaptureDownload({ captureId: firstResult.captureId, saved: false })
    assert.equal(recordDuringSettle, true, 'the record outlives the settle step')
    assert.deepEqual(first.calls.resumed, [101])
    assert.deepEqual(first.local.get('dsh-capture-download-cleanups'), undefined, 'and is dropped after it')

    // Two captures racing to write the store both survive.
    const env = createCaptureEnvironment({
      click: e => {
        e.tabDownload({ id: 111, url: 'https://example.com/x.pdf', mime: 'application/pdf' })
        e.tabDownload({ id: 112, url: 'https://example.com/y.pdf', mime: 'application/pdf' })
      },
    })
    env.slowSession = true
    // Every read-modify-write must run on the one chain: if a second capture
    // reads the store before the first capture's write finished, one update is
    // lost. Recording the order makes an unserialized implementation fail
    // deterministically instead of only widening the race.
    env.storeOrder = []
    const [a, b] = await Promise.all([
      env.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 }),
      env.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 }),
    ])
    const firstSet = env.storeOrder.indexOf('set')
    const secondRead = env.storeOrder.indexOf('get', env.storeOrder.indexOf('get') + 1)
    assert.notEqual(firstSet, -1, 'the record was written')
    assert.ok(secondRead === -1 || secondRead > firstSet, 'a later read-modify-write starts after the previous write')
    const ids = Object.keys(env.local.get('dsh-capture-download-cleanups') ?? {})
    assert.ok(ids.includes(a.captureId) && ids.includes(b.captureId), 'neither concurrent record is lost')
  })

  it('claims a download the page starts just after its response was read', async () => {
    // Bouygues: the click fetches the PDF, the response is read at once, and
    // the page saves those bytes through its own link a moment later. Without
    // a tail window the sources are already disarmed and that download is
    // never claimed, so its copy is never removed from Downloads.
    const bytes = Buffer.from('%PDF-1.7 bouygues')
    const environment = createCaptureEnvironment({ click: () => {} })
    environment.responses = [{ url: 'https://api.example.com/invoice/1', type: 'application/pdf', size: bytes.length, at: 1 }]
    environment.responsePayload = () => ({ base64: bytes.toString('base64'), bytes: bytes.length, contentType: 'application/pdf' })
    // The page's own download starts while the capture is still listening.
    setTimeout(() => environment.tabDownload({
      id: 121, url: 'blob:https://example.com/late', mime: 'application/pdf',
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
        id: 88, url: 'https://example.com/huge.iso', mime: 'application/octet-stream', fileSize: 40 * 1024 * 1024,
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
      { url: 'https://example.com/a.pdf', type: 'application/pdf', size: first.length, at: 1 },
      { url: 'https://example.com/b.pdf', type: 'application/pdf', size: second.length, at: 2 },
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
      click: env => env.tabDownload({ id: 84, url: 'https://example.com/tiny.pdf', mime: 'application/pdf' }),
    })
    environment.pauseFails = true
    environment.downloadStates = { 84: 'complete' }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    const settled = await environment.api.finishCaptureDownload({ captureId: result.captureId, saved: false })
    assert.deepEqual(environment.calls.removedFiles, [])
    assert.deepEqual(environment.calls.erased, [])
    assert.deepEqual(environment.calls.resumed, [], 'a completed download is not resumed')
    // The copy is still in Downloads even though nothing was touched.
    assert.deepEqual(settled, { settled: true, saved: false, removed: 0, leftInDownloads: 1 })
  })

  it('never removes a completed download of a different file than the one saved', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'r4', type: 'XHR',
          response: { url: 'https://example.com/api/a', status: 200, mimeType: 'application/pdf', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'r4', encodedDataLength: 5 })
        for (const start = Date.now(); Date.now() - start < 3;);
        env.tabDownload({ id: 86, url: 'blob:https://example.com/other', mime: 'application/pdf' })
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
      click: env => env.tabDownload({ id: 85, url: 'https://example.com/x.pdf', mime: 'application/pdf' }),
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
        env.download({ id: 63, url: 'https://example.com/late.pdf', mime: 'application/pdf' })
        env.debuggerEvent('Page.downloadWillBegin', { url: 'https://example.com/late.pdf' })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.url, 'https://example.com/late.pdf')
    assert.deepEqual(environment.calls.paused, [63])
  })

  it('ignores a same-site download confirmed by no tab even with a matching referrer', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.download({ id: 6, referrer: 'https://example.com/page', url: 'https://example.com/files/a.pdf', mime: 'application/pdf' }),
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
            url: 'https://example.com/api/documents/1',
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
    assert.equal(result.sourceOrigin, 'https://example.com')
    assert.ok(environment.calls.commands.includes('Network.getResponseBody'))
  })

  it('accepts a response by the filename its Content-Disposition declares', async () => {
    // The endpoint has no extension in its URL, so only the declared filename
    // can satisfy accept: ['.zip']. The gate and the later selection must use
    // the same name, or the body is read and then silently rejected.
    const bytes = Buffer.from('PK\u0003\u0004 declared zip')
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'zip',
          type: 'XHR',
          response: {
            url: 'https://example.com/api/download?id=42',
            status: 200,
            mimeType: 'application/octet-stream',
            headers: {
              'content-type': 'application/octet-stream',
              'content-disposition': "attachment; filename*=UTF-8''invoice.zip",
            },
          },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'zip', encodedDataLength: bytes.length })
      },
    })
    environment.responseBody({ body: bytes.toString('base64'), base64Encoded: true })
    const result = await environment.api.captureDownload({
      tabId: 7,
      selector: '#download',
      timeoutMs: 300,
      accept: ['.zip'],
    })
    assert.equal(result.captured, true)
    assert.equal(result.via, 'response')
    assert.equal(result.suggestedFileName, 'invoice.zip')
    assert.equal(result.sourceOrigin, 'https://example.com')
  })

  it('fails closed when an HTML response declares a name accept does not match', async () => {
    // The gate must use the declared name for an extension accept, so a name
    // that does not match keeps the body unread instead of spending the budget.
    const html = Buffer.from('<html>sign in</html>')
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'page',
          type: 'XHR',
          response: {
            url: 'https://example.com/api/download?id=43',
            status: 200,
            mimeType: 'text/html',
            headers: { 'content-type': 'text/html', 'content-disposition': 'attachment; filename="invoice.pdf"' },
          },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'page', encodedDataLength: html.length })
      },
    })
    environment.responseBody({ body: html.toString('base64'), base64Encoded: true })
    const result = await environment.api.captureDownload({
      tabId: 7, selector: '#download', timeoutMs: 250, accept: ['.zip'],
    })
    assert.equal(result.captured, false)
    assert.equal(environment.calls.commands.includes('Network.getResponseBody'), false, 'the body is never read')
  })

  it('honours accept: an earlier unrelated image loses to the requested PDF', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'image',
          type: 'Image',
          response: { url: 'https://example.com/spinner.png', status: 200, mimeType: 'image/png', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'image', encodedDataLength: 100 })
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'pdf',
          type: 'XHR',
          response: { url: 'https://example.com/bill.pdf', status: 200, mimeType: 'application/pdf', headers: {} },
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
          response: { url: 'https://example.com/signin', status: 200, mimeType: 'text/html', headers: {} },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'page', encodedDataLength: 400 })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 250 })
    assert.deepEqual(result, { captured: false, reason: 'no file within 250 ms', navigated: false, clicked: true, unsafeDownloads: false })
    assert.equal(environment.calls.commands.includes('Network.getResponseBody'), false)
  })

  it('reports navigated when the main frame reloads during the capture', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.debuggerEvent('Page.frameNavigated', { frame: { id: '1', url: 'https://example.com/page' } }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 200 })
    assert.deepEqual(result, { captured: false, reason: 'no file within 200 ms', navigated: true, clicked: true, unsafeDownloads: false })
  })

  it('reads the URL of a tab the click opened and closes it', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        // The clicked tab's own debugger session reports the popup it opened;
        // the tab itself can be created blank, and Chrome then reports the URL
        // it loads. Only that URL match confirms the tab.
        env.debuggerEvent('Page.windowOpen', { url: 'https://docs.test/getDoc?orderId=42' })
        env.tabOpened(
          { id: 21, openerTabId: 7, pendingUrl: 'about:blank', url: 'about:blank' },
          { id: 21, pendingUrl: 'https://docs.test/getDoc?orderId=42', url: 'https://docs.test/getDoc?orderId=42' },
        )
        env.tabUpdated(21, { url: 'https://docs.test/getDoc?orderId=42' }, { id: 21, url: 'https://docs.test/getDoc?orderId=42' })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captured, true)
    assert.equal(result.source, 'url')
    assert.equal(result.via, 'window-open')
    assert.equal(result.sourceOrigin, 'https://docs.test')
    // Confirmed when the tab reports the claimed URL; that update already
    // supplies the URL, so the tab is closed once by the finally.
    assert.deepEqual(environment.calls.removedTabs, [21])
    assert.deepEqual(environment.listenerCounts(), { downloads: 0, tabs: 0, tabUpdates: 0, debugger: 0 })
  })

  it('does not read or close a tab that only shares the clicked tab as opener', async () => {
    // A Cmd/middle-click opens a tab with openerTabId set but no Page.windowOpen
    // event: it is the user's tab, so it must never be read or closed.
    const environment = createCaptureEnvironment({
      click: env => {
        env.tabOpened({ id: 23, openerTabId: 7 }, { id: 23, url: 'https://bank.test/account' })
        env.tabUpdated(23, { url: 'https://bank.test/statement.pdf' }, { id: 23, url: 'https://bank.test/statement.pdf' })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 200 })
    assert.equal(result.captured, false)
    assert.deepEqual(environment.calls.removedTabs, [])
    assert.deepEqual(environment.calls.paused, [])
  })

  it('never pairs a window-open claim with a blank tab by opener or arrival order', async () => {
    // Page.windowOpen arrives first, then a tab the user opened with the clicked
    // tab as its opener. It is still blank, so it cannot be the claimed popup;
    // matching by opener alone would read, close, and possibly pause the user's
    // tab before its own URL is known.
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Page.windowOpen', { url: 'https://docs.test/getDoc?orderId=42' })
        env.tabOpened({ id: 24, openerTabId: 7, pendingUrl: 'about:blank', url: 'about:blank' })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 250 })
    assert.equal(result.captured, false)
    assert.deepEqual(environment.calls.removedTabs, [])
    assert.deepEqual(environment.calls.paused, [])
  })

  it('never confirms a bank tab on a window-open claim for a different URL', async () => {
    // The seat-3 scenario: an unrelated tab (opener set, at a bank URL) and a
    // Page.windowOpen claim for another URL arrive in the same capture. Only an
    // exact URL match may confirm the tab.
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Page.windowOpen', { url: 'https://docs.test/statement.pdf' })
        env.tabOpened({ id: 25, openerTabId: 7 }, { id: 25, url: 'https://bank.test/statement.pdf' })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 250 })
    assert.equal(result.captured, false)
    assert.deepEqual(environment.calls.removedTabs, [])
    assert.deepEqual(environment.calls.paused, [])
  })

  it('keeps the window-open claim for the popup that downloads its own document', async () => {
    // The tab is confirmed by the URL Page.windowOpen reported, and Chrome
    // reports the same URL as a download of that document. The claim must be
    // re-armed for the download instead of being consumed by the tab alone.
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Page.windowOpen', { url: 'https://docs.test/getDoc?orderId=42' })
        env.tabOpened({ id: 31, openerTabId: 7, pendingUrl: 'https://docs.test/getDoc?orderId=42' })
        env.download({ id: 32, url: 'https://docs.test/getDoc?orderId=42', mime: 'application/pdf' })
      },
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captured, true)
    assert.equal(result.via, 'window-open')
    // The download of the popup's own document was owned, paused, not left
    // untracked in Downloads.
    assert.deepEqual(environment.calls.paused, [32])
    assert.equal(typeof result.captureId, 'string')
  })

  it('reads a page-created blob inside the page and restores the spy', async () => {
    const blobUrl = 'blob:https://example.com/3f1c2b7e'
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
    const popupUrl = 'https://example.com/getDoc?orderId=42&docId=7'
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
    assert.equal(result.sourceOrigin, 'https://example.com')
    assert.deepEqual(environment.calls.paused, [8])
    // The popup is confirmed as the click's, so it is closed.
    assert.ok(environment.calls.removedTabs.includes(9))
  })

  it('reports no acceptable file when the accept list rejects a popup document', async () => {
    // A confirmed popup is followed only for its document URL. With an accept
    // list that rejects that document, the result must say a file was offered but
    // nothing acceptable was saved.
    const environment = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Page.windowOpen', { url: 'https://docs.test/download.html' })
        env.tabOpened({ id: 41, pendingUrl: 'https://docs.test/download.html' }, { id: 41, url: 'https://docs.test/download.html' })
      },
    })
    const result = await environment.api.captureDownload({
      tabId: 7, selector: '#download', accept: ['.pdf'], timeoutMs: 300,
    })
    assert.equal(result.captured, false)
    assert.equal(result.reason, 'no acceptable file within 300 ms')
    assert.ok(environment.calls.removedTabs.includes(41), 'the confirmed popup is closed')
  })

  it('never reads or closes an unrelated tab the user opens during the capture', async () => {
    const environment = createCaptureEnvironment({
      click: env => {
        env.tabOpened({ id: 51, pendingUrl: 'https://news.test/' }, { id: 51, url: 'https://news.test/' })
        env.tabUpdated(51, { url: 'https://news.test/article.pdf' }, { id: 51, url: 'https://news.test/article.pdf' })
        env.tabOpened({ id: 52 }, { id: 52, url: 'https://example.com/other' })
        env.download({ id: 53, url: 'https://example.com/other.pdf', mime: 'application/pdf' })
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
    environment.anchors = [{ href: 'blob:https://example.com/1', download: 'facture-42.pdf', at: 5 }]
    environment.blobPayload = () => ({
      via: 'page',
      finalUrl: 'blob:https://example.com/1',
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

  it('reports a plain page anchor link as an anchor capture, not a blob', async () => {
    const environment = createCaptureEnvironment({ click: () => {} })
    environment.anchors = [{ href: 'https://example.com/invoice.pdf', download: 'invoice.pdf', at: 5 }]
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.captured, true)
    assert.equal(result.via, 'anchor')
    assert.equal(result.url, 'https://example.com/invoice.pdf')
  })

  it('accepts a blob download by the anchor name an extension list matches', async () => {
    // The blob: URL ends in a UUID, so only the anchor's download name can show
    // that this is the .zip the caller asked for.
    const bytes = Buffer.from('PK\u0003\u0004 zip body')
    const environment = createCaptureEnvironment({ click: () => {} })
    environment.anchors = [{ href: 'blob:https://example.com/9f2c', download: 'invoice.zip', at: 5 }]
    environment.blobPayload = () => ({
      via: 'page',
      finalUrl: 'blob:https://example.com/9f2c',
      contentType: 'application/octet-stream',
      contentDisposition: '',
      bytes: bytes.length,
      base64: bytes.toString('base64'),
    })
    const result = await environment.api.captureDownload({
      tabId: 7, selector: '#download', accept: ['.zip'], timeoutMs: 300,
    })
    assert.equal(result.captured, true)
    assert.equal(result.via, 'blob-anchor')
    assert.equal(result.suggestedFileName, 'invoice.zip')
  })

  it('reads a response body recorded by the page fetch spy', async () => {
    const bytes = Buffer.from('%PDF-1.7 page-fetch')
    const environment = createCaptureEnvironment({ click: () => {} })
    environment.responses = [{ url: 'https://example.com/invoice.pdf', type: 'application/pdf', size: bytes.length, at: 5 }]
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
        id: 45, url: 'https://example.com/invoices/42.pdf', mime: 'application/pdf',
      }),
    })
    const result = await environment.api.captureDownload({
      tabId: 7, selector: '#download', accept: ['.zip'], timeoutMs: 200,
    })
    assert.equal(result.captured, false)
    assert.equal(result.reason, 'no acceptable file within 200 ms')
    assert.deepEqual(environment.calls.cancelled, [])
    assert.deepEqual(environment.calls.erased, [])
  })

  it('reports a produced download larger than the save limit', async () => {
    // The plugin refuses to fetch a file over 10 MiB, so that download is left to
    // Chrome; the timeout must not claim that nothing was produced.
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({
        id: 96, url: 'https://example.com/huge.bin', mime: 'application/octet-stream',
        fileSize: 10 * 1024 * 1024 + 1,
      }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 200 })
    assert.equal(result.captured, false)
    assert.equal(result.reason, 'the produced file exceeds the 10 MiB save limit')
    assert.deepEqual(environment.calls.paused, [])
  })

  it('ignores an unowned download when the click opened no popup', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.download({ id: 43, tabId: -1, referrer: '', url: 'https://other.test/unrelated.pdf', mime: 'application/pdf' }),
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 200 })
    assert.deepEqual(result, { captured: false, reason: 'no file within 200 ms', navigated: false, clicked: true, unsafeDownloads: false })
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
      click: env => env.tabDownload({ id: 71, url: 'https://example.com/x.pdf', mime: 'application/pdf' }),
    })
    await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(environment.calls.commands.includes('Page.disable'), false)
    assert.deepEqual(environment.listenerCounts(), { downloads: 0, tabs: 0, tabUpdates: 0, debugger: 0 })
  })

  it('resumes a paused download at once when the click selects no file', async () => {
    // The download is accepted and paused, then dropped by the byte budget, so
    // no candidate is selectable: the finally must resume it and drop its record.
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({
        id: 72, url: 'https://example.com/report.csv', mime: 'application/pdf', fileSize: 2_048,
      }),
      byteBudget: 0,
    })
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 150 })
    assert.equal(result.captured, false)
    assert.equal(result.captureId, undefined)
    assert.deepEqual(environment.calls.paused, [72])
    assert.deepEqual(environment.calls.resumed, [72])
    assert.deepEqual(environment.calls.erased, [])
    assert.equal(environment.local.get('dsh-capture-download-cleanups'), undefined)
  })

  it('resumes a paused download when the capture is aborted during the tail', async () => {
    // A dialog or a caller abort can interrupt the tail after a file was chosen
    // but before the plugin ever receives a capture id. The paused download must
    // be resumed by the finally, not left for the cleanup alarm.
    const bytes = Buffer.from('%PDF-1.7 abort')
    const controller = new AbortController()
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 301, url: 'blob:https://example.com/late', mime: 'application/pdf' }),
    })
    environment.responses = [{ url: 'https://example.com/invoice.pdf', type: 'application/pdf', size: bytes.length, at: 1 }]
    environment.responsePayload = () => ({ base64: bytes.toString('base64'), bytes: bytes.length, contentType: 'application/pdf' })
    setTimeout(() => controller.abort(), 60)
    await assert.rejects(
      environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 3_000 }, controller.signal))
    assert.deepEqual(environment.calls.paused, [301])
    assert.deepEqual(environment.calls.resumed, [301])
    assert.equal(environment.local.get('dsh-capture-download-cleanups'), undefined)
  })

  it('returns as soon as the chosen bytes match an owned download already claimed', async () => {
    // The file is chosen from the page's response, and the download of those
    // same bytes was claimed before the choice. Waiting out the tail would add
    // 1.5 s to a download that is already owned; the tail exists only for a
    // copy that has not arrived yet.
    const bytes = Buffer.from('%PDF-1.7 owned already')
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({
        id: 130, url: 'https://example.com/invoice.pdf', mime: 'application/pdf', fileSize: bytes.length,
      }),
    })
    environment.responses = [{ url: 'https://example.com/invoice.pdf', type: 'application/pdf', size: bytes.length, at: 1 }]
    environment.responsePayload = () => ({ base64: bytes.toString('base64'), bytes: bytes.length, contentType: 'application/pdf' })
    environment.downloadSizes = { 130: bytes.length }
    const startedAt = Date.now()
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 3_000 })
    const elapsed = Date.now() - startedAt
    assert.equal(result.via, 'response')
    assert.deepEqual(environment.calls.paused, [130])
    assert.ok(elapsed < 1_200, 'an already-owned copy resolves well before the tail (' + String(elapsed) + ' ms)')
  })

  it('returns as soon as the click\'s own download is claimed', async () => {
    const environment = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 122, url: 'https://example.com/x.pdf', mime: 'application/pdf' }),
    })
    environment.downloadSizes = { 122: 900 }
    const startedAt = Date.now()
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 3_000 })
    const elapsed = Date.now() - startedAt
    assert.equal(result.via, 'download')
    // A claimed download already has its copy; waiting out the 1.5 s tail would
    // only add latency to every ordinary download.
    assert.ok(elapsed < 1_200, 'a claimed download resolves well before the tail (' + String(elapsed) + ' ms)')
    assert.deepEqual(environment.calls.paused, [122])
  })

  it('reports downloads refused by Site Access or the DSH Web block, cancels only its own, and leaves others alone', async () => {
    const compiled = compileDomainFilter({ mode: 'whitelist', domains: ['shop.test'] })
    const policy = { mode: compiled.mode, allows: compiled.allows, isDshOrigin: createDshOriginBlocker(DEFAULT_DSH_ORIGIN) }

    // The click's own download is redirected to DSH Web; another tab's download of a blocked host runs at the same time.
    const refused = createCaptureEnvironment({
      click: env => {
        env.download({ id: 71, tabId: 8, url: 'https://blocked.test/report.pdf', mime: 'application/pdf' })
        env.tabDownload({ id: 70, url: 'https://shop.test/export.pdf', finalUrl: 'http://127.0.0.1:3080/api/secret', mime: 'application/pdf' })
      },
    })
    const result = await refused.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 150 }, undefined, policy)
    assert.equal(result.captured, false)
    assert.equal(result.refusedByPolicy, 1)
    assert.equal(result.reason, 'the download was refused by Site Access or the DSH Web block')
    assert.deepEqual(refused.calls.cancelled, [70])
    assert.deepEqual(refused.calls.erased, [70])
    assert.deepEqual(refused.calls.paused, [])
    assert.deepEqual(refused.calls.resumed, [])

    // A capture that still finds an allowed file reports the refusal next to it.
    const mixed = createCaptureEnvironment({
      click: env => {
        env.tabDownload({ id: 72, url: 'https://blocked.test/a.pdf', mime: 'application/pdf' })
        env.tabDownload({ id: 73, url: 'https://shop.test/b.pdf', mime: 'application/pdf' })
      },
    })
    const captured = await mixed.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 }, undefined, policy)
    assert.equal(captured.captured, true)
    assert.equal(captured.url, 'https://shop.test/b.pdf')
    assert.equal(captured.refusedByPolicy, 1)
    assert.deepEqual(mixed.calls.cancelled, [72])
    assert.deepEqual(mixed.calls.paused, [73])

    // Nothing refused: no field, and the timeout reason is unchanged.
    const quiet = createCaptureEnvironment()
    const timedOut = await quiet.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 50 }, undefined, policy)
    assert.equal(timedOut.reason, 'no file within 50 ms')
    assert.equal('refusedByPolicy' in timedOut, false)

    // A refused download larger than the fetch cap is still discarded and counted.
    const large = createCaptureEnvironment({
      click: env => env.tabDownload({ id: 74, url: 'https://blocked.test/huge.zip', mime: 'application/zip', fileSize: 11 * 1024 * 1024 }),
    })
    const largeResult = await large.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 150 }, undefined, policy)
    assert.equal(largeResult.refusedByPolicy, 1)
    assert.equal(largeResult.reason, 'the download was refused by Site Access or the DSH Web block')
    assert.deepEqual(large.calls.cancelled, [74])
    assert.deepEqual(large.calls.erased, [74])

    // Ordinary page traffic from a denied host is not a refusal of the click's file.
    const pixel = createCaptureEnvironment({
      click: env => {
        env.debuggerEvent('Network.responseReceived', {
          requestId: 'p1', type: 'Image',
          response: { url: 'https://analytics.other.test/pixel.gif', status: 200, mimeType: 'image/gif', headers: { 'content-type': 'image/gif' } },
        })
        env.debuggerEvent('Network.loadingFinished', { requestId: 'p1', encodedDataLength: 43 })
      },
    })
    pixel.responseBody({ body: Buffer.from('GIF89a').toString('base64'), base64Encoded: true })
    const pixelResult = await pixel.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 150 }, undefined, policy)
    assert.equal(pixelResult.captured, false)
    assert.equal(pixelResult.reason, 'no file within 150 ms')
    assert.equal('refusedByPolicy' in pixelResult, false)
  })

  it('leaves an unrelated download that arrives during the tail untouched', async () => {
    // The file is chosen from the page response at once; another tab's download
    // arrives while the tail is still listening and must not be paused.
    const bytes = Buffer.from('%PDF-1.7 tail')
    const environment = createCaptureEnvironment({ click: () => {} })
    environment.responses = [{ url: 'https://example.com/invoice.pdf', type: 'application/pdf', size: bytes.length, at: 1 }]
    environment.responsePayload = () => ({ base64: bytes.toString('base64'), bytes: bytes.length, contentType: 'application/pdf' })
    setTimeout(() => environment.download({
      id: 123, url: 'https://example.com/other.pdf', mime: 'application/pdf', fileSize: bytes.length,
    }), 20)
    environment.downloadSizes = { 123: bytes.length }
    const result = await environment.api.captureDownload({ tabId: 7, selector: '#download', timeoutMs: 300 })
    assert.equal(result.via, 'response')
    assert.deepEqual(environment.calls.paused, [])
    assert.deepEqual(environment.calls.erased, [])
  })
})

// The maintainer's scenario: a confirm() after a capture finishes must still
// be reported. This runs the real service worker. The fake debugger, like
// Chrome, emits Page.javascriptDialogOpening only while the Page domain is
// enabled on the shared attachment.
describe('capture download and later dialogs', () => {
  it('still reports a confirm dialog that opens after the capture finished', { timeout: 5_000 }, async () => {
    const { createContext, runInContext } = await import('node:vm')
    const { SENSITIVE_QUERY_KEY, SENSITIVE_EXACT_QUERY_KEY, redactSensitiveText } = await import('../extension/evaluation-sanitize.js')
    const {
      DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshOriginBlocker,
      isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isDshAuthCookieName, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin,
    } = await import('../extension/origin.js')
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
      SENSITIVE_EXACT_QUERY_KEY, redactSensitiveText,
      DEFAULT_DSH_ORIGIN, createDshOriginBlocker,
      isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isDshAuthCookieName, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin,
      chrome: {
        storage: {
          onChanged: { addListener() {} },
          local: { async setAccessLevel() {}, async get() { return {} }, async set() {}, async remove() {} },
          session: { async get() { return {} }, async set() {}, async remove() {} },
        },
        alarms: { async create() {}, async clear() {} },
        tabs: { async get() { return { id: 42, url: 'https://example.com/' } }, async sendMessage() {}, onCreated: listenerSet(), onUpdated: listenerSet() },
        downloads: { onCreated: listenerSet() },
        webNavigation: {
          onCommitted: listenerSet(), onHistoryStateUpdated: listenerSet(), onReferenceFragmentUpdated: listenerSet(),
          async getFrame() { return { url: 'https://shop.test/', parentFrameId: -1 } },
        },
        scripting: { async executeScript() { throw new Error('no injection in this test') } },
        debugger: {
          async attach() {},
          onEvent: { addListener: l => debuggerListeners.add(l), removeListener: l => debuggerListeners.delete(l) },
          async sendCommand(_target, method, params) {
            if (method === 'Page.enable') pageEnabled = true
            if (method === 'Page.disable') pageEnabled = false
            if (method === 'Runtime.evaluate' && params.expression === 'confirm("Delete?")') {
              if (pageEnabled) emit('Page.javascriptDialogOpening', { type: 'confirm', url: 'https://example.com/', message: 'Delete?' })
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

