import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { afterEach, describe, it } from 'node:test'

// The service worker registers Chrome listeners at load, so it cannot be
// imported here. fetchFileAsBase64 is self-contained (it is injected into tab
// frames by chrome.scripting), so its source can be evaluated on its own.
const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
const match = /async function fetchFileAsBase64\([\s\S]*?\r?\n\}\r?\n/u.exec(source)
assert.ok(match, 'fetchFileAsBase64 is present in background.js')
const fetchFileAsBase64 = new Function('return ' + match[0])()

/**
 * The retry path: fetchFileWithTabSession, fetchFileApprovedRetry, and their
 * token helpers, evaluated with stubbed Chrome APIs and the real fetchFileAsBase64.
 */
function extractFunction(name) {
  const found = new RegExp('(async )?function ' + name + '\\([\\s\\S]*?\\r?\\n\\}\\r?\\n', 'u').exec(source)
  assert.ok(found, name + ' is present in background.js')
  return found[0]
}
function loadRetryFlow({ pagePayload, redirects = [], onRunInFrame }) {
  const listeners = new Set()
  const chrome = {
    webRequest: {
      onBeforeRedirect: {
        addListener(listener) { listeners.add(listener) },
        removeListener(listener) { listeners.delete(listener) },
      },
    },
  }
  const self = { location: { origin: 'chrome-extension://ext' } }
  const helpers = {
    requireTabId: value => value,
    requireFrameId: value => value,
    isRecord: value => value !== null && typeof value === 'object',
    httpUrl: value => { const url = new URL(value); if (!/^https?:$/u.test(url.protocol)) throw new Error('Only HTTP and HTTPS pages can be opened'); return value },
    runInFrame: async (...args) => { onRunInFrame?.(...args); return pagePayload },
    emitRedirects: () => { for (const details of redirects) for (const listener of listeners) listener(details) },
  }
  const body = [
    'const MAX_FETCH_FILE_BYTES = 1024',
    'const FETCH_RETRY_TOKEN_TTL_MS = 60000',
    'const MAX_FETCH_RETRY_TOKENS = 20',
    'const fetchRetryTokens = new Map()',
    ...['fetchFileWithTabSession', 'fetchFileApprovedRetry', 'downloadUrl', 'fileSourceUrl', 'issueFetchRetryToken', 'consumeFetchRetryToken', 'fetchFileAsBase64'].map(extractFunction),
    'return { fetchFileWithTabSession, fetchFileApprovedRetry, fileSourceUrl, listeners: () => 0 }',
  ].join('\n')
  const api = new Function('chrome', 'self', 'requireTabId', 'requireFrameId', 'isRecord', 'httpUrl', 'runInFrame', body)(
    chrome, self, helpers.requireTabId, helpers.requireFrameId, helpers.isRecord, helpers.httpUrl, helpers.runInFrame)
  return { ...api, emitRedirects: helpers.emitRedirects, listenerCount: () => listeners.size }
}

const realFetch = globalThis.fetch

/** Stub fetch: `cors` answers normal requests, `noCors` answers mode:'no-cors' probes. */
function stubFetch({ cors, noCors }) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push(init.mode ?? 'cors')
    const handler = init.mode === 'no-cors' ? noCors : cors
    return handler(url)
  }
  return calls
}

describe('extension fetchFileAsBase64', () => {
  afterEach(() => { globalThis.fetch = realFetch })

  it('returns base64 bytes and headers from a readable response', async () => {
    stubFetch({ cors: () => new Response('%PDF', { headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="a.pdf"' } }) })
    const result = await fetchFileAsBase64('https://example.com/a.pdf', 1024, 'page')
    assert.equal(result.via, 'page')
    assert.equal(Buffer.from(result.base64, 'base64').toString(), '%PDF')
    assert.equal(result.contentType, 'application/pdf')
    assert.equal(result.contentDisposition, 'attachment; filename="a.pdf"')
  })

  it('asks for a service-worker retry only when the server answered but CORS blocked the read', async () => {
    const calls = stubFetch({
      cors: () => { throw new TypeError('Failed to fetch') },
      noCors: () => new Response(null, { status: 200 }),
    })
    assert.deepEqual(await fetchFileAsBase64('https://s3.test/a.pdf', 1024, 'page'), { blockedByCors: true })
    assert.deepEqual(calls, ['cors', 'no-cors'])
  })

  it('reports a network failure from the page without asking for a retry', async () => {
    stubFetch({
      cors: () => { throw new TypeError('Failed to fetch') },
      noCors: () => { throw new TypeError('Failed to fetch') },
    })
    const result = await fetchFileAsBase64('https://down.test/a.pdf', 1024, 'page')
    assert.equal(result.blockedByCors, undefined)
    assert.match(result.error, /^The page could not fetch the URL/u)
  })

  it('names the extension, not the page, when the service-worker retry fails', async () => {
    stubFetch({ cors: () => { throw new TypeError('Failed to fetch') } })
    const result = await fetchFileAsBase64('https://s3.test/a.pdf', 1024, 'extension')
    assert.match(result.error, /^The extension could not fetch the URL/u)
    stubFetch({ cors: () => new Response('no', { status: 403 }) })
    assert.match((await fetchFileAsBase64('https://s3.test/a.pdf', 1024, 'extension')).error, /^The extension request failed with HTTP status 403/u)
  })

  it('refuses files over the byte limit', async () => {
    stubFetch({ cors: () => new Response('x'.repeat(20)) })
    assert.match((await fetchFileAsBase64('https://example.com/a.pdf', 10, 'page')).error, /larger than the 10-byte limit/u)
  })

  it('fetches with redirect manual only when asked to, and reports a redirect without following it', async () => {
    const inits = []
    globalThis.fetch = async (_url, init) => { inits.push(init.redirect); return { type: 'opaqueredirect', ok: false, status: 0 } }
    assert.deepEqual(await fetchFileAsBase64('https://s3.test/a', 1024, 'extension', 'manual'), { redirected: true })
    assert.deepEqual(inits, ['manual'])
  })
})

describe('extension approved retry', () => {
  afterEach(() => { globalThis.fetch = realFetch })

  it('does not retry by itself: a CORS-blocked page fetch returns a one-time token for this tab and URL', async () => {
    let fetched = 0
    globalThis.fetch = async () => { fetched++; return new Response('x') }
    const flow = loadRetryFlow({ pagePayload: { blockedByCors: true } })
    const result = await flow.fetchFileWithTabSession({ tabId: 7, url: 'https://s3.test/a.pdf' })
    assert.equal(result.needsApproval, 'cors-retry')
    assert.equal(result.url, 'https://s3.test/a.pdf')
    assert.match(result.retryToken, /^[0-9a-f-]{36}$/u)
    assert.equal(fetched, 0)
  })

  it('accepts a token once, only for its tab and URL', async () => {
    globalThis.fetch = async () => new Response('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } })
    const flow = loadRetryFlow({ pagePayload: { blockedByCors: true } })
    const { retryToken } = await flow.fetchFileWithTabSession({ tabId: 7, url: 'https://s3.test/a.pdf' })
    await assert.rejects(flow.fetchFileApprovedRetry({ tabId: 7, url: 'https://evil.test/a.pdf', retryToken }), /not offered/u)
    // The mismatched attempt consumed it.
    await assert.rejects(flow.fetchFileApprovedRetry({ tabId: 7, url: 'https://s3.test/a.pdf', retryToken }), /not offered/u)
    const fresh = await flow.fetchFileWithTabSession({ tabId: 7, url: 'https://s3.test/a.pdf' })
    await assert.rejects(flow.fetchFileApprovedRetry({ tabId: 8, url: 'https://s3.test/a.pdf', retryToken: fresh.retryToken }), /not offered/u)
    const again = await flow.fetchFileWithTabSession({ tabId: 7, url: 'https://s3.test/a.pdf' })
    const ok = await flow.fetchFileApprovedRetry({ tabId: 7, url: 'https://s3.test/a.pdf', retryToken: again.retryToken })
    assert.equal(ok.via, 'extension')
    await assert.rejects(flow.fetchFileApprovedRetry({ tabId: 7, url: 'https://s3.test/a.pdf', retryToken: again.retryToken }), /not offered/u)
    await assert.rejects(flow.fetchFileApprovedRetry({ tabId: 7, url: 'https://s3.test/a.pdf' }), /not offered/u)
  })

  it('stops at a redirect and returns its target with a fresh token bound to the target', async () => {
    const redirects = [{ tabId: -1, initiator: 'chrome-extension://ext', url: 'https://example.com/dl/1', redirectUrl: 'https://bucket.s3.test/inv.pdf?X-Amz-Signature=abc', statusCode: 302 }]
    const flow = loadRetryFlow({ pagePayload: { blockedByCors: true }, redirects })
    const requested = []
    globalThis.fetch = async (url, init) => {
      requested.push([url, init.redirect])
      if (url === 'https://example.com/dl/1') { flow.emitRedirects(); return { type: 'opaqueredirect', ok: false, status: 0 } }
      return new Response('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } })
    }
    const first = await flow.fetchFileWithTabSession({ tabId: 7, url: 'https://example.com/dl/1' })
    const hop = await flow.fetchFileApprovedRetry({ tabId: 7, url: 'https://example.com/dl/1', retryToken: first.retryToken })
    assert.equal(hop.needsApproval, 'redirect')
    assert.equal(hop.location, 'https://bucket.s3.test/inv.pdf?X-Amz-Signature=abc')
    assert.equal(hop.status, 302)
    assert.equal(flow.listenerCount(), 0)
    assert.deepEqual(requested, [['https://example.com/dl/1', 'manual']])
    const done = await flow.fetchFileApprovedRetry({ tabId: 7, url: hop.location, retryToken: hop.retryToken })
    assert.equal(Buffer.from(done.base64, 'base64').toString(), '%PDF-1.4')
    assert.deepEqual(requested[1], [hop.location, 'manual'])
  })

  it('refuses a redirect to a non-HTTP URL', async () => {
    const flow = loadRetryFlow({ pagePayload: { blockedByCors: true }, redirects: [{ tabId: -1, initiator: 'chrome-extension://ext', url: 'https://example.com/dl', redirectUrl: 'file:///etc/passwd', statusCode: 302 }] })
    globalThis.fetch = async () => { flow.emitRedirects(); return { type: 'opaqueredirect', ok: false, status: 0 } }
    const first = await flow.fetchFileWithTabSession({ tabId: 7, url: 'https://example.com/dl' })
    await assert.rejects(flow.fetchFileApprovedRetry({ tabId: 7, url: 'https://example.com/dl', retryToken: first.retryToken }), /unsupported URL/u)
  })
})

describe('blob: URLs', () => {
  const blobUrl = 'blob:https://www.example.com/3f1c2b7e-9a41-4c52-8d6a-0b7f6f6a1c11'
  afterEach(() => { globalThis.fetch = realFetch })

  it('fileSourceUrl accepts http(s) and blob:https URLs, and nothing else', () => {
    const { fileSourceUrl } = loadRetryFlow({ pagePayload: {} })
    assert.equal(fileSourceUrl('https://example.com/a.pdf'), 'https://example.com/a.pdf')
    assert.equal(fileSourceUrl('http://example.com/a.pdf'), 'http://example.com/a.pdf')
    assert.equal(fileSourceUrl(blobUrl), blobUrl)
    assert.equal(fileSourceUrl('blob:http://localhost:3000/abc'), 'blob:http://localhost:3000/abc')
    for (const bad of ['blob:null/abc', 'blob:file:///tmp/a', 'blob:ftp://host/abc', 'blob:', 'blob:not a url', 'ftp://example.com/a', 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/plain,hi', 'https://user:pw@example.com/a.pdf', 'blob:https://user:pw@example.com/abc', undefined]) {
      assert.throws(() => fileSourceUrl(bad), undefined, String(bad))
    }
  })

  it('fileSourceUrl tells blob:null (opaque origin) from a malformed blob: URL', () => {
    const { fileSourceUrl } = loadRetryFlow({ pagePayload: {} })
    assert.throws(() => fileSourceUrl('blob:null/abc'), /Only blob: URLs created by an HTTP or HTTPS page can be saved/u)
    assert.throws(() => fileSourceUrl('blob:file:///tmp/a'), /Only blob: URLs created by an HTTP or HTTPS page/u)
    assert.throws(() => fileSourceUrl('blob:chrome-extension://abc/uuid'), /Only blob: URLs created by an HTTP or HTTPS page/u)
    assert.throws(() => fileSourceUrl('blob:https://user:pw@example.com/abc'), /embedded credentials/u)
    assert.throws(() => fileSourceUrl('blob:'), /Only blob: URLs created by an HTTP or HTTPS page/u)
  })

  it('fileSourceUrl refuses data: URLs with a hint to convert them to a blob', () => {
    const { fileSourceUrl } = loadRetryFlow({ pagePayload: {} })
    assert.throws(() => fileSourceUrl('data:application/pdf;base64,JVBERg=='), /data: URLs are not supported.*URL\.createObjectURL/u)
  })

  it('passes the frameId through to the page read, so a blob made in an iframe can be saved', async () => {
    const calls = []
    const flow = loadRetryFlow({ pagePayload: { via: 'page', finalUrl: blobUrl, bytes: 4, base64: 'JVBERg==' }, onRunInFrame: (...args) => calls.push(args.slice(0, 2)) })
    await flow.fetchFileWithTabSession({ tabId: 7, frameId: 3, url: blobUrl })
    assert.deepEqual(calls, [[7, 3]])
  })

  it('the page path returns a blob: payload and never asks for an approval', async () => {
    const payload = { via: 'page', finalUrl: blobUrl, bytes: 4, base64: 'JVBERg==', contentType: 'application/pdf' }
    const flow = loadRetryFlow({ pagePayload: payload })
    const result = await flow.fetchFileWithTabSession({ tabId: 7, url: blobUrl })
    assert.equal(result.needsApproval, undefined)
    assert.equal(result.retryToken, undefined)
    assert.equal(result.base64, 'JVBERg==')
  })

  it('turns a CORS-blocked or failed page result into an explicit error, not a retry token', async () => {
    const flow = loadRetryFlow({ pagePayload: { blockedByCors: true } })
    await assert.rejects(flow.fetchFileWithTabSession({ tabId: 7, url: blobUrl }), /^Error: The blob: URL could not be read from this tab\. It may have been revoked, or it was created in a frame this tab cannot read \(a cross-origin iframe\)/u)
  })

  it('fetchFileAsBase64 reads a blob: URL, and reports a revoked one without probing no-cors', async () => {
    const calls = stubFetch({ cors: () => new Response('%PDF-1.4 test', { headers: { 'content-type': 'application/pdf' } }) })
    const ok = await fetchFileAsBase64(blobUrl, 1024, 'page')
    assert.equal(Buffer.from(ok.base64, 'base64').toString(), '%PDF-1.4 test')
    assert.equal(ok.bytes, 13)
    assert.deepEqual(calls, ['cors'])
    const failing = stubFetch({
      cors: () => { throw new TypeError('Failed to fetch') },
      noCors: () => new Response(null, { status: 200 }),
    })
    const revoked = await fetchFileAsBase64(blobUrl, 1024, 'page')
    assert.equal(revoked.blockedByCors, undefined)
    assert.match(revoked.error, /could not be read from this tab/u)
    assert.deepEqual(failing, ['cors'])
  })

  it('keeps the byte limit for blob: URLs', async () => {
    stubFetch({ cors: () => new Response('x'.repeat(20)) })
    assert.match((await fetchFileAsBase64(blobUrl, 10, 'page')).error, /larger than the 10-byte limit/u)
  })

  it('never lets the service worker retry a blob: URL, and httpUrl-based paths still refuse it', async () => {
    let fetched = 0
    globalThis.fetch = async () => { fetched++; return new Response('x') }
    const flow = loadRetryFlow({ pagePayload: {} })
    await assert.rejects(flow.fetchFileApprovedRetry({ tabId: 7, url: blobUrl, retryToken: 'anything' }), /Only HTTP and HTTPS/u)
    assert.equal(fetched, 0)
    const httpUrlSource = extractFunction('httpUrl')
    const httpUrl = new Function(httpUrlSource + '\nreturn httpUrl')()
    assert.throws(() => httpUrl(blobUrl), /Only HTTP and HTTPS pages can be opened/u)
  })
})
