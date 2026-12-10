import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, it } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { SENSITIVE_EXACT_QUERY_KEY, SENSITIVE_QUERY_KEY, elideDataUrl, redactSensitiveText, sanitizeEvaluationValue } from '../extension/evaluation-sanitize.js'
import { CAPTURE_MIME_POLICY, matchesAccept, requireAcceptList, selectDownloadCandidate } from '../extension/download-capture.js'
import { normalizeText, selectElementTarget, validateTargetDeclaration } from '../extension/element-target.js'
import {
  DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshOriginBlocker,
  isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isDshAuthCookieName,
  isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin,
} from '../extension/origin.js'
import { PAGE_ERROR_PREFIX } from '../extension/page-content.js'
import { NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage, isFailedPage } from '../extension/tab-load.js'
import { BrowserExtensionBridge } from '../lib/bridge.js'
import { apply } from '../lib/index.js'
import { sanitizeFileName } from '../lib/workspace-file.js'
import { EXTENSION_ORIGIN, PAIRING_KEY, fakePluginContext, pairAndAnswer } from './helpers/plugin-harness.js'

const TRUSTED_HOST = 'dsh.example.ts.net'

async function loadBackgroundHarness({
  tabs = [{ id: 1, url: 'https://shop.test/' }, { id: 2, url: 'http://127.0.0.1:3080/' }, { id: 3, url: 'chrome-extension://ext/options.html' }, { id: 4, url: 'chrome://settings/' }],
  frames = new Map(),
  allFrames,
  domainFilter = { mode: 'off', domains: [] },
  dshOrigin,
  trustedHosts,
  wopiPayload,
  fetchImpl,
  debuggerCommandImpl,
  downloadSearchImpl,
  removeFileImpl,
  sessionStore = new Map(),
  sessionGetDelayMs = 0,
  runStartupTail = false,
  localValues = {},
  timerScale = 1,
  tabCreateImpl,
  tabRemoveImpl,
  sessionGetThrows,
  sessionSetThrows,
  downloadIdImpl,
} = {}) {
  const source = await (await import('node:fs/promises')).readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
  const body = source.slice(0, source.indexOf('chrome.runtime.onInstalled.addListener'))
    .replace(/^import\s[\s\S]*?from\s+'[^']+'\r?\n/gmu, '')
  const msgStart = source.indexOf('chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {')
  const msgEnd = source.indexOf('chrome.runtime.onMessage.addListener(message => {', msgStart)
  const messageHandlerSnippet = source.slice(msgStart, msgEnd)
  const dlStart = source.indexOf('chrome.downloads?.onChanged?.addListener(delta => {')
  const dlEnd = runStartupTail
    ? source.indexOf('void restoreSession()', dlStart)
    : source.indexOf('void loadDownloadOwnership()', dlStart)
  const downloadListenersSnippet = dlStart !== -1 && dlEnd !== -1 ? source.slice(dlStart, dlEnd) : ''

  const runtimeListeners = []
  const debuggerEventListeners = []
  const tabCreatedListeners = []
  const tabUpdatedListeners = []
  const downloadCreatedListeners = []
  const downloadChangedListeners = []
  const downloadDeterminingListeners = []
  const tabMap = new Map(tabs.map(tab => [tab.id, tab]))
  const downloads = []
  const cancelledDownloads = []
  const erasedDownloads = []
  const removedFiles = []
  const removedTabs = []
  const activatedTabs = []
  const scriptingCalls = []
  const debuggerAttachCalls = []
  const localStore = new Map(Object.entries(localValues))
  const consoleWarnings = []

  const makeListenerSet = list => ({
    addListener(fn) { list.push(fn) },
    removeListener(fn) {
      const idx = list.indexOf(fn)
      if (idx !== -1) list.splice(idx, 1)
    },
  })

  const context = createContext({
    SENSITIVE_QUERY_KEY, SENSITIVE_EXACT_QUERY_KEY, elideDataUrl, redactSensitiveText, sanitizeEvaluationValue,
    CAPTURE_MIME_POLICY, matchesAccept, requireAcceptList, selectDownloadCandidate,
    normalizeText, selectElementTarget, validateTargetDeclaration,
    DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshOriginBlocker, isDshAuthCookieName,
    isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin,
    PAGE_ERROR_PREFIX, NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage, isFailedPage,
    AbortController, AbortSignal, URL, TextEncoder, TextDecoder, ReadableStream, Headers, Response,
    crypto, performance, clearTimeout,
    console: { ...console, warn: (...args) => { consoleWarnings.push(args.join(' ')) } },
    setTimeout: timerScale === 1 ? setTimeout : (fn, ms, ...args) => setTimeout(fn, (ms ?? 0) * timerScale, ...args),
    btoa, atob, fetch: fetchImpl ?? (async () => new Response('ok')),
    self: { location: { origin: 'chrome-extension://' + 'a'.repeat(32) } },
    chrome: {
      runtime: {
        id: 'ext',
        onMessage: makeListenerSet(runtimeListeners),
      },
      alarms: { async create() {}, async clear() {} },
      storage: {
        onChanged: { addListener() {} },
        local: {
          async setAccessLevel() {},
          async get(keys) {
            const base = {
              [DOMAIN_FILTER_KEY]: domainFilter,
              ...(dshOrigin ? { dshBrowserConnectionSettings: { origin: dshOrigin } } : {}),
            }
            for (const [k, v] of localStore) base[k] = structuredClone(v)
            if (typeof keys === 'string') return keys in base ? { [keys]: base[keys] } : {}
            return base
          },
          async set(values) { for (const [k, v] of Object.entries(values)) localStore.set(k, structuredClone(v)) },
          async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) localStore.delete(k) },
        },
        session: {
          async get(keys) {
            if (sessionGetDelayMs > 0) await new Promise(resolve => setTimeout(resolve, sessionGetDelayMs))
            if (typeof keys === 'string') return sessionStore.has(keys) ? { [keys]: structuredClone(sessionStore.get(keys)) } : {}
            const out = {}
            for (const [k, v] of sessionStore) out[k] = structuredClone(v)
            return out
          },
          async set(values) { for (const [k, v] of Object.entries(values)) sessionStore.set(k, structuredClone(v)) },
          async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k) },
        },
      },
      tabs: {
        onCreated: makeListenerSet(tabCreatedListeners),
        onUpdated: makeListenerSet(tabUpdatedListeners),
        onRemoved: makeListenerSet([]),
        async query() { return [...tabMap.values()] },
        async get(id) {
          const tab = tabMap.get(id)
          if (!tab) throw new Error('No tab ' + String(id))
          return tab
        },
        async create(props) {
          if (tabCreateImpl) return tabCreateImpl(props, tabMap)
          return { id: 99, url: props.url, status: 'complete' }
        },
        async update(id, props) {
          const tab = tabMap.get(id)
          if (props?.active) activatedTabs.push(id)
          if (props?.url) tabMap.set(id, { ...tab, url: props.url, status: 'complete' })
          return tabMap.get(id)
        },
        async remove(id) {
          if (tabRemoveImpl) return tabRemoveImpl(id)
          removedTabs.push(id)
          tabMap.delete(id)
        },
      },
      windows: { async update() {} },
      webNavigation: {
        onCommitted: { addListener() {}, removeListener() {} },
        onHistoryStateUpdated: { addListener() {}, removeListener() {} },
        onReferenceFragmentUpdated: { addListener() {}, removeListener() {} },
        async getFrame({ tabId, frameId }) { return frames.get(tabId + ':' + frameId) },
        async getAllFrames({ tabId }) {
          if (allFrames) return allFrames
          const out = []
          for (const [key, value] of frames) {
            const [tid, fid] = key.split(':').map(Number)
            if (tid === tabId) out.push({ frameId: fid, ...value })
          }
          return out
        },
      },
      scripting: {
        async executeScript(details) {
          scriptingCalls.push(details)
          if (details?.target?.allFrames) {
            const out = []
            for (const [key, value] of frames) {
              const [tid, fid] = key.split(':').map(Number)
              if (tid === details.target.tabId) {
                let origin = ''
                try { origin = new URL(value.url).origin } catch { origin = 'null' }
                out.push({ frameId: fid, result: { url: value.url, origin, title: value.title ?? '', isMainFrame: fid === 0 } })
              }
            }
            return out
          }
          if (wopiPayload !== undefined) return [{ result: wopiPayload }]
          return [{ result: { ok: true } }]
        },
      },
      debugger: {
        onEvent: makeListenerSet(debuggerEventListeners),
        async attach(target) { debuggerAttachCalls.push(target) },
        async detach() {},
        async sendCommand(target, method, params) {
          if (debuggerCommandImpl) return debuggerCommandImpl(target, method, params)
          if (method === 'Page.enable') return {}
          if (method === 'Runtime.evaluate') return { result: { value: { width: 800, height: 600 } } }
          return {}
        },
      },
      downloads: {
        onCreated: makeListenerSet(downloadCreatedListeners),
        onChanged: makeListenerSet(downloadChangedListeners),
        onDeterminingFilename: makeListenerSet(downloadDeterminingListeners),
        async download(opts) { downloads.push(opts); return downloadIdImpl ? downloadIdImpl(opts) : 77 },
        async cancel(id) { cancelledDownloads.push(id) },
        async pause() {},
        async resume() {},
        async removeFile(id) {
          removedFiles.push(id)
          if (removeFileImpl) return removeFileImpl(id)
        },
        async erase(query) { erasedDownloads.push(query); return [query.id] },
        async search({ id }) {
          if (downloadSearchImpl) return downloadSearchImpl(id, downloads)
          return id === 77 ? [{ id: 77, state: 'complete', url: downloads.at(-1)?.url ?? '', filename: 'f.bin', bytesReceived: 1, totalBytes: 1 }] : []
        },
      },
    },
  })
  // Storage outages: a synchronous throw from get, as from a torn-down API, and a rejected set.
  const sessionApi = context.chrome.storage.session
  const readSession = sessionApi.get
  const writeSession = sessionApi.set
  sessionApi.get = keys => {
    if (sessionGetThrows?.()) throw new Error('session read failed')
    return readSession.call(sessionApi, keys)
  }
  sessionApi.set = async values => {
    if (sessionSetThrows?.()) throw new Error('session write failed')
    return writeSession.call(sessionApi, values)
  }
  const setup = trustedHosts ? `activeSession = { origin: ${JSON.stringify(dshOrigin ?? DEFAULT_DSH_ORIGIN)}, sessionToken: "t", trustedHosts: ${JSON.stringify(trustedHosts)} };` : ''
  const api = runInContext(
    body + '\n' + messageHandlerSnippet + '\n' + downloadListenersSnippet + '\n' + setup
    + '\n;({ executeBrowserOperationNow, withDebugger, listFrames, runInFrame, fetchWorkbookFile, fetchFileWithTabSession, fetchFileApprovedRetry, startDownload, getDomainFilter, captureNetwork, captureDownload, enforceOwnedDownloadPolicy, activeDebuggerTargets })',
    context,
  )
  return {
    api, downloads, cancelledDownloads, erasedDownloads, removedFiles, removedTabs, activatedTabs,
    scriptingCalls, debuggerAttachCalls, runtimeListeners, debuggerEventListeners,
    tabCreatedListeners, tabUpdatedListeners, downloadCreatedListeners, downloadChangedListeners, downloadDeterminingListeners,
    tabMap, sessionStore, consoleWarnings,
  }
}

describe('DSH origin hard-deny, scheme allowlist & tab lifecycle checks', () => {
  it('blocks saved DSH origin, loopback aliases on DSH port, and trustedHosts while allowing other loopback ports', () => {
    const blocker = createDshOriginBlocker('http://127.0.0.1:4567', ['dsh.example.ts.net', 'proxy.internal:8443'])
    for (const blocked of [
      'http://127.0.0.1:4567/',
      'http://127.0.0.2:4567/',
      'http://localhost:4567/api/settings',
      'http://localhost.:4567/api/settings',
      'http://sub.localhost:4567/',
      'http://0.0.0.0:4567/',
      'http://[::]:4567/',
      'http://[::ffff:0:0]:4567/',
      'http://[::1]:4567/',
      'http://[::ffff:127.0.0.1]:4567/',
      'http://[::ffff:7f00:1]:4567/',
      'https://127.0.0.1:4567/',
      'https://dsh.example.ts.net/api',
      'https://proxy.internal:8443/',
      'blob:http://localhost:4567/uuid',
    ]) {
      assert.equal(blocker(blocked), true, blocked)
    }
    for (const allowed of [
      'http://127.0.0.1:5173/',
      'http://localhost:3080/',
      'https://proxy.internal:9443/',
      'https://shop.test/',
    ]) {
      assert.equal(blocker(allowed), false, allowed)
    }
  })

  it('blocks DSH hosts with a trailing dot on either side', () => {
    const blocker = createDshOriginBlocker('https://dsh.example.com', ['Foo.Example.com', 'dsh.example.com:8443'])
    for (const blocked of [
      'https://dsh.example.com/',
      'https://dsh.example.com./',
      'https://DSH.example.com.:443/api',
      'https://foo.example.com./',
      'http://dsh.example.com.:8443/',
      'blob:https://dsh.example.com./uuid',
    ]) {
      assert.equal(blocker(blocked), true, blocked)
    }
    for (const allowed of ['https://dsh.example.com:9443/', 'https://dsh.example.com.evil.test/', 'https://example.com./']) {
      assert.equal(blocker(allowed), false, allowed)
    }

    const dotted = createDshOriginBlocker('https://dsh.example.com.', ['foo.example.com.', 'proxy.example.com.:8443'])
    for (const blocked of ['https://dsh.example.com/', 'https://dsh.example.com./', 'https://foo.example.com/', 'https://proxy.example.com:8443/', 'https://proxy.example.com.:8443/']) {
      assert.equal(dotted(blocked), true, blocked)
    }
    assert.equal(dotted('https://proxy.example.com:9443/'), false)
  })

  it('hides DSH Web and non-HTTP(S) tabs and blocks debugger/scripting/activate/close even when filter is off', async () => {
    const { api, debuggerAttachCalls, removedTabs, activatedTabs } = await loadBackgroundHarness({
      trustedHosts: [TRUSTED_HOST],
      tabs: [
        { id: 1, url: 'https://shop.test/' },
        { id: 2, url: 'http://127.0.0.1:3080/' },
        { id: 3, url: 'http://localhost:3080/api' },
        { id: 4, url: 'https://' + TRUSTED_HOST + '/' },
        { id: 5, url: 'chrome-extension://ext/options.html' },
        { id: 6, url: 'chrome://settings/' },
        { id: 7, url: 'file:///etc/passwd' },
        { id: 8, url: 'http://127.0.0.1:5173/' },
      ],
    })
    const listed = await api.executeBrowserOperationNow('tabs.list', {})
    assert.deepEqual(listed.tabs.map(t => t.tabId), [1, 8])

    for (const tabId of [2, 3, 4]) {
      await assert.rejects(api.executeBrowserOperationNow('page.wait', { tabId, durationMs: 0 }), /DSH Web origin/u)
      await assert.rejects(api.withDebugger(tabId, () => {}), /DSH Web origin/u)
      await assert.rejects(api.executeBrowserOperationNow('tabs.activate', { tabId }), /DSH Web origin/u)
      await assert.rejects(api.executeBrowserOperationNow('tabs.close', { tabId }), /DSH Web origin/u)
    }
    for (const tabId of [5, 6, 7]) {
      await assert.rejects(api.executeBrowserOperationNow('page.wait', { tabId, durationMs: 0 }), /Only HTTP and HTTPS/u)
      await assert.rejects(api.withDebugger(tabId, () => {}), /Only HTTP and HTTPS/u)
      await assert.rejects(api.executeBrowserOperationNow('tabs.activate', { tabId }), /Only HTTP and HTTPS/u)
      await assert.rejects(api.executeBrowserOperationNow('tabs.close', { tabId }), /Only HTTP and HTTPS/u)
    }
    await assert.rejects(api.executeBrowserOperationNow('tabs.open', { url: 'http://localhost:3080/' }), /DSH Web origin/u)
    await assert.rejects(api.executeBrowserOperationNow('page.navigate', { tabId: 1, url: 'http://127.0.0.1:3080/' }), /DSH Web origin/u)
    await assert.rejects(api.executeBrowserOperationNow('downloads.start', { url: 'http://127.0.0.1:3080/secret' }), /DSH Web origin/u)
    assert.equal(debuggerAttachCalls.length, 0)
    assert.deepEqual(removedTabs, [])
    assert.deepEqual(activatedTabs, [])
  })

  it('reads the clipboard with DSH Web as the active tab in every filter mode while other tools stay blocked there', async () => {
    const localValues = { dshBrowserClipboardSettings: { enabled: true, acknowledged: true } }
    const clipboard = { text: 'copied text', hasFocus: true, usedFallback: false }
    for (const domainFilter of [{ mode: 'off', domains: [] }, { mode: 'whitelist', domains: ['shop.test'] }]) {
      const harness = await loadBackgroundHarness({
        domainFilter, localValues, wopiPayload: clipboard,
        tabs: [{ id: 2, url: 'http://127.0.0.1:3080/', active: true }, { id: 1, url: 'https://shop.test/' }],
      })
      const read = await harness.api.executeBrowserOperationNow('page.clipboardRead', {})
      assert.equal(read.text, 'copied text', domainFilter.mode)
      assert.deepEqual(harness.scriptingCalls.map(call => call.target.tabId), [2])
    }

    const denied = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] }, localValues, wopiPayload: clipboard,
      tabs: [{ id: 5, url: 'https://blocked.test/', active: true }],
    })
    await assert.rejects(denied.api.executeBrowserOperationNow('page.clipboardRead', {}), /domain filter/u)
    assert.equal(denied.scriptingCalls.length, 0)

    const off = await loadBackgroundHarness({ localValues, tabs: [{ id: 2, url: 'http://127.0.0.1:3080/', active: true }] })
    for (const [method, params] of [
      ['page.evaluate', { tabId: 2, expression: '1' }],
      ['page.click', { tabId: 2, x: 1, y: 1 }],
      ['page.uploadFiles', { tabId: 2, selector: 'input', paths: ['/tmp/a.txt'] }],
    ]) {
      await assert.rejects(off.api.executeBrowserOperationNow(method, params), /Blocked access to the DSH Web origin/u, method)
    }
    assert.equal(off.debuggerAttachCalls.length, 0)
    assert.equal(off.scriptingCalls.length, 0)
  })

  it('tabs.open refuses and closes a new tab that lands where tabs.close would refuse it, in every filter mode', async () => {
    // Current plugins always send timeoutMs, so these run the waiting contract.
    const openWith = (landed, domainFilter = undefined, extra = {}) => loadBackgroundHarness({
      ...(domainFilter === undefined ? {} : { domainFilter }),
      ...extra,
      tabCreateImpl: ({ url }, tabMap) => {
        const tab = { id: 99, url, status: 'loading', ...landed }
        tabMap.set(99, tab)
        return { id: 99, url, status: 'loading' }
      },
    })
    const open = (harness, url = 'https://shop.test/') => harness.api.executeBrowserOperationNow('tabs.open', { url, timeoutMs: 60 })
    const whitelist = { mode: 'whitelist', domains: ['shop.test'] }

    const ok = await openWith({ url: 'https://shop.test/landing', status: 'complete', title: 'Landing' })
    assert.deepEqual({ ...await open(ok) }, { tabId: 99, url: 'https://shop.test/landing', title: 'Landing', loaded: true })

    // Filter off: DSH Web and non-HTTP(S) final pages are closed and refused.
    const dsh = await openWith({ url: 'http://127.0.0.1:3080/', status: 'complete' })
    await assert.rejects(open(dsh, 'https://shop.test/redirect'), error => {
      assert.equal(error.message, 'Blocked access to the DSH Web origin. DSH Web cannot be controlled through browser tools.')
      return true
    })
    assert.deepEqual(dsh.removedTabs, [99])
    const nonHttp = await openWith({ url: 'chrome://settings/', status: 'complete' })
    await assert.rejects(open(nonHttp), /^Error: Only HTTP and HTTPS pages/u)
    assert.deepEqual(nonHttp.removedTabs, [99])
    const pendingDsh = await openWith({ url: 'about:blank', pendingUrl: 'http://127.0.0.1:3080/', status: 'loading' })
    await assert.rejects(open(pendingDsh), /^Error: Blocked access to the DSH Web origin/u)
    assert.deepEqual(pendingDsh.removedTabs, [99])
    const dshStuck = await openWith({ url: 'http://127.0.0.1:3080/', status: 'complete' }, undefined, {
      tabRemoveImpl: async () => { throw new Error('Tabs cannot be edited right now') },
    })
    await assert.rejects(open(dshStuck), /^Error: Blocked access to the DSH Web origin\..* \(tabId 99\) could not be closed and is still open; ask the user to close it in Chrome\.$/u)

    // Filter off: a slow load, a blank page, a vanished tab, or Chrome's error page is
    // reported with loaded: false and the tab id; the tab stays open.
    const slow = await openWith({ status: 'loading' })
    assert.deepEqual({ ...await open(slow) }, { tabId: 99, url: 'https://shop.test/', title: '', loaded: false })
    const blank = await openWith({ url: 'about:blank', status: 'complete' })
    assert.deepEqual({ ...await open(blank) }, { tabId: 99, url: 'about:blank', title: '', loaded: false })
    const gone = await loadBackgroundHarness({ tabCreateImpl: ({ url }) => ({ id: 99, url, status: 'loading' }) })
    assert.deepEqual({ ...await open(gone) }, { tabId: 99, url: 'https://shop.test/', title: '', loaded: false })
    const failed = await openWith({ url: 'chrome-error://chromewebdata/', status: 'complete' })
    assert.deepEqual({ ...await open(failed) }, { tabId: 99, url: 'chrome-error://chromewebdata/', title: '', loaded: false })
    for (const harness of [slow, blank, gone, failed]) assert.deepEqual(harness.removedTabs, [])

    // Site access on: a denied page is closed with the filter error; so is a tab whose wait timed out.
    const denied = await openWith({ url: 'https://blocked.test/landing', status: 'complete' }, whitelist)
    await assert.rejects(open(denied, 'https://shop.test/redirect'), /^Error: Blocked by the browser domain filter \(whitelist\)/u)
    assert.deepEqual(denied.removedTabs, [99])
    const slowAllowed = await openWith({ status: 'loading' }, whitelist)
    await assert.rejects(open(slowAllowed), /^Error: Navigation did not finish before timeout/u)
    assert.deepEqual(slowAllowed.removedTabs, [99])
    const pendingDenied = await openWith({ url: '', pendingUrl: 'https://blocked.test/x', status: 'loading' }, whitelist)
    await assert.rejects(open(pendingDenied), /^Error: Navigation did not finish before timeout/u)
    assert.deepEqual(pendingDenied.removedTabs, [99])
    const stuck = await openWith({ url: 'https://blocked.test/landing', status: 'complete' }, whitelist, {
      tabRemoveImpl: async () => { throw new Error('Tabs cannot be edited right now') },
    })
    await assert.rejects(open(stuck), /^Error: Blocked by the browser domain filter \(whitelist\)\..* \(tabId 99\) could not be closed and is still open/u)
  })

  it('keeps an error-page tab out of reach of scripts and the debugger, and refuses a navigate from it to DSH Web', async () => {
    const errorTab = { id: 1, url: 'chrome-error://chromewebdata/', status: 'complete' }
    const harness = await loadBackgroundHarness({ tabs: [errorTab] })
    for (const [method, params] of [
      ['page.evaluate', { tabId: 1, expression: '1' }],
      ['page.click', { tabId: 1, x: 1, y: 1 }],
      ['page.uploadFiles', { tabId: 1, selector: 'input', paths: ['/tmp/a.txt'] }],
      ['page.screenshot', { tabId: 1 }],
      ['page.wait', { tabId: 1, durationMs: 0 }],
      ['tabs.activate', { tabId: 1 }],
    ]) {
      await assert.rejects(harness.api.executeBrowserOperationNow(method, params), /Only HTTP and HTTPS pages/u, method)
    }
    await assert.rejects(harness.api.withDebugger(1, () => {}), /Only HTTP and HTTPS pages/u)
    await assert.rejects(harness.api.executeBrowserOperationNow('page.navigate', { tabId: 1, url: 'http://127.0.0.1:3080/' }), /DSH Web origin/u)
    assert.equal(harness.debuggerAttachCalls.length, 0)
    assert.equal(harness.scriptingCalls.length, 0)
    // Recovery stays possible without Site access: navigate away, or close it.
    assert.equal((await harness.api.executeBrowserOperationNow('page.navigate', { tabId: 1, url: 'https://shop.test/' })).url, 'https://shop.test/')
    harness.tabMap.set(1, errorTab)
    assert.deepEqual({ ...await harness.api.executeBrowserOperationNow('tabs.close', { tabId: 1 }) }, { tabId: 1, closed: true })
    // With Site access, both are refused with the filter's message.
    const guarded = await loadBackgroundHarness({ tabs: [errorTab], domainFilter: { mode: 'whitelist', domains: ['shop.test'] } })
    await assert.rejects(guarded.api.executeBrowserOperationNow('page.navigate', { tabId: 1, url: 'https://shop.test/' }), /Blocked by the browser domain filter/u)
    await assert.rejects(guarded.api.executeBrowserOperationNow('tabs.close', { tabId: 1 }), /Blocked by the browser domain filter/u)
    assert.deepEqual(guarded.removedTabs, [])

    // An error page already navigating to DSH Web is refused by close and navigate even without Site access.
    const pendingDsh = await loadBackgroundHarness({ tabs: [{ ...errorTab, pendingUrl: 'http://127.0.0.1:3080/x' }] })
    await assert.rejects(pendingDsh.api.executeBrowserOperationNow('tabs.close', { tabId: 1 }), /DSH Web origin/u)
    await assert.rejects(pendingDsh.api.executeBrowserOperationNow('page.navigate', { tabId: 1, url: 'https://shop.test/' }), /DSH Web origin/u)
    assert.deepEqual(pendingDsh.removedTabs, [])
  })

  it('lists an error-page tab only without Site access and only when its pending URL is allowed', async () => {
    const tabs = [
      { id: 1, url: 'https://shop.test/' },
      { id: 2, url: 'chrome-error://chromewebdata/', status: 'complete' },
      { id: 3, url: 'chrome-error://chromewebdata/', status: 'complete', pendingUrl: 'http://127.0.0.1:3080/x' },
      { id: 4, url: 'chrome://settings/' },
    ]
    const off = await loadBackgroundHarness({ tabs })
    assert.deepEqual((await off.api.executeBrowserOperationNow('tabs.list', {})).tabs.map(tab => tab.tabId), [1, 2])
    const guarded = await loadBackgroundHarness({ tabs, domainFilter: { mode: 'whitelist', domains: ['shop.test'] } })
    assert.deepEqual((await guarded.api.executeBrowserOperationNow('tabs.list', {})).tabs.map(tab => tab.tabId), [1])
  })

  it('tabs.open closes a tab it created when the call is cancelled on a page tabs.close would refuse, and keeps an allowed one open', async () => {
    const openCancelled = async landed => {
      const harness = await loadBackgroundHarness({
        tabCreateImpl: ({ url }, tabMap) => {
          tabMap.set(99, { id: 99, url, status: 'loading', ...landed })
          return { id: 99, url, status: 'loading' }
        },
      })
      const controller = new AbortController()
      setTimeout(() => controller.abort(new Error('caller cancelled')), 20)
      const outcome = await harness.api.executeBrowserOperationNow('tabs.open', { url: 'https://shop.test/slow', timeoutMs: 5_000 }, controller.signal)
        .then(() => undefined, error => error)
      return { harness, outcome }
    }
    const onDsh = await openCancelled({ url: 'http://127.0.0.1:3080/session' })
    assert.equal(onDsh.outcome?.message, 'caller cancelled')
    assert.deepEqual(onDsh.harness.removedTabs, [99])
    const allowed = await openCancelled({ url: 'https://shop.test/slow' })
    assert.match(allowed.outcome?.message ?? '', /^caller cancelled\. The tab it opened \(tabId 99\) is still open\.$/u)
    assert.deepEqual(allowed.harness.removedTabs, [])
  })

  it('tabs.open closes and refuses an error page whose pending URL is refused', async () => {
    const harness = await loadBackgroundHarness({
      tabCreateImpl: ({ url }, tabMap) => {
        tabMap.set(99, { id: 99, url: 'chrome-error://chromewebdata/', pendingUrl: 'http://127.0.0.1:3080/x', status: 'complete' })
        return { id: 99, url, status: 'loading' }
      },
    })
    await assert.rejects(harness.api.executeBrowserOperationNow('tabs.open', { url: 'https://shop.test/', timeoutMs: 60 }), /^Error: Blocked access to the DSH Web origin/u)
    assert.deepEqual(harness.removedTabs, [99])
  })

  it('blocks DSH Web URLs in plugin tools before contacting the extension', async () => {
    const context = fakePluginContext()
    context.services.webServer = undefined
    context.webServer.port = 4567
    context.webServer.host = '172.19.0.4'
    context.connection.trustedHosts = [TRUSTED_HOST]
    await apply(context)
    try {
      const exec = { agent: { session: {} }, signal: new AbortController().signal }
      await assert.rejects(context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'http://localhost:4567/' }, exec), /DSH Web origin/u)
      await assert.rejects(context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'http://172.19.0.4:4567/' }, exec), /DSH Web origin/u)
      await assert.rejects(context.registered.get('dsh_browser_navigate').execute({ tabId: 1, url: 'https://' + TRUSTED_HOST + '/' }, exec), /DSH Web origin/u)
      await assert.rejects(context.registered.get('dsh_browser_download').execute({ action: 'start', url: 'http://[::1]:4567/x' }, exec), /DSH Web origin/u)
      await assert.rejects(context.registered.get('dsh_browser_save_file').execute({ tabId: 1, url: 'http://127.0.0.1:4567/x' }, exec), /DSH Web origin/u)
      await assert.rejects(context.registered.get('dsh_browser_sequence').execute({
        tabId: 1, steps: [{ action: 'navigate', url: 'http://127.0.0.1:4567/' }],
      }, exec), /DSH Web origin/u)
    } finally {
      for (const dispose of context.disposers) await dispose?.()
    }
  })
})

describe('page.workbookFile, dsh_browser_workbook_file & dsh_browser_workbook_values lockdown', () => {
  it('rejects non-Excel frames, non-allowlisted hosts, fragments, DSH origin, redirects, oversized bodies, and abort timeout', async () => {
    const excelUrl = 'https://excel.officeapps.live.com/x/_layouts/xlviewerinternal.aspx?id=1'
    const nonExcel = await loadBackgroundHarness({ frames: new Map([['1:5', { url: 'https://evil.test/' }]]) })
    await assert.rejects(nonExcel.api.fetchWorkbookFile(1, 5, await nonExcel.api.getDomainFilter()), /not an Excel Online workbook frame/u)

    const badHost = await loadBackgroundHarness({
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://evil.test/wopi/files/1', token: 'tok' },
    })
    await assert.rejects(badHost.api.fetchWorkbookFile(1, 5, await badHost.api.getDomainFilter()), /not an allowlisted/u)

    const frag = await loadBackgroundHarness({
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://contoso.sharepoint.com/wopi/files/1#drop', token: 'tok' },
    })
    await assert.rejects(frag.api.fetchWorkbookFile(1, 5, await frag.api.getDomainFilter()), /without fragments or credentials/u)

    const dshWorkbook = await loadBackgroundHarness({
      trustedHosts: ['contoso.sharepoint.com'],
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://contoso.sharepoint.com/wopi/files/1', token: 'tok' },
    })
    await assert.rejects(dshWorkbook.api.fetchWorkbookFile(1, 5, await dshWorkbook.api.getDomainFilter()), /DSH Web origin/u)

    const redir = await loadBackgroundHarness({
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://contoso.sharepoint.com/wopi/files/1', token: 'tok' },
      fetchImpl: async (_url, init) => {
        assert.equal(init.redirect, 'manual')
        return { type: 'opaqueredirect', status: 0, ok: false, headers: new Headers() }
      },
    })
    await assert.rejects(redir.api.fetchWorkbookFile(1, 5, await redir.api.getDomainFilter()), /redirected, which is refused/u)

    const big = await loadBackgroundHarness({
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://contoso.sharepoint.com/wopi/files/1', token: 'tok' },
      fetchImpl: async () => new Response('x', { status: 200, headers: { 'content-length': String(20 * 1024 * 1024) } }),
    })
    await assert.rejects(big.api.fetchWorkbookFile(1, 5, await big.api.getDomainFilter()), /byte limit/u)

    const streamOverflow = await loadBackgroundHarness({
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://contoso.sharepoint.com/wopi/files/1', token: 'tok' },
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(6 * 1024 * 1024))
          controller.enqueue(new Uint8Array(5 * 1024 * 1024))
          controller.close()
        },
      }), { status: 200 }),
    })
    await assert.rejects(streamOverflow.api.fetchWorkbookFile(1, 5, await streamOverflow.api.getDomainFilter()), /byte limit/u)

    const stallController = new AbortController()
    const stallHarness = await loadBackgroundHarness({
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://contoso.sharepoint.com/wopi/files/1', token: 'tok' },
      fetchImpl: async () => new Response(new ReadableStream({
        start() { setTimeout(() => stallController.abort(new Error('request timed out')), 20) },
      }), { status: 200 }),
    })
    await assert.rejects(
      stallHarness.api.fetchWorkbookFile(1, 5, await stallHarness.api.getDomainFilter(), stallController.signal),
      /request timed out/u,
    )
  })

  it('moves past a stalled WOPI endpoint, gives the body its own budget, and still honours a caller abort', async () => {
    const excelUrl = 'https://excel.officeapps.live.com/x/_layouts/xlviewerinternal.aspx?id=1'
    const workbookHarness = (fetchImpl, timerScale = 1) => loadBackgroundHarness({
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://contoso.sharepoint.com/wopi/files/1', token: 'tok' },
      fetchImpl,
      timerScale,
    })
    const hang = init => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })
    // 1/100 scale: headers budget 8 s -> 80 ms, body budget 30 s -> 300 ms.
    const scale = 0.01

    const stalledUrls = []
    const stalled = await workbookHarness(async (url, init) => {
      stalledUrls.push(url)
      if (stalledUrls.length === 1) return hang(init)
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
    }, scale)
    const fallback = await stalled.api.fetchWorkbookFile(1, 5, await stalled.api.getDomainFilter())
    assert.equal(stalledUrls.length, 2)
    assert.match(stalledUrls[1], /\/contents\?access_token=/u)
    assert.equal(fallback.kind, 'file')
    assert.equal(fallback.bytes, 3)
    assert.equal(fallback.base64, 'AQID')

    // A body slower than the headers budget but inside its own budget is read in full.
    const slowBody = await workbookHarness(async () => new Response(new ReadableStream({
      start(controller) {
        setTimeout(() => { controller.enqueue(new Uint8Array([7])); controller.close() }, 150)
      },
    }), { status: 200 }), scale)
    const slow = await slowBody.api.fetchWorkbookFile(1, 5, await slowBody.api.getDomainFilter())
    assert.equal(slow.base64, 'Bw==')

    // A body that never ends is still cut off.
    let endlessCalls = 0
    const endless = await workbookHarness(async () => {
      endlessCalls++
      return new Response(new ReadableStream({ start() {} }), { status: 200 })
    }, scale)
    // Raced against a real timer, so a missing body timer fails here instead of hanging the file.
    let guardTimer
    const guard = new Promise((_resolve, reject) => { guardTimer = setTimeout(() => reject(new Error('the body read was never cut off')), 5_000) })
    await assert.rejects(Promise.race([endless.api.fetchWorkbookFile(1, 5, await endless.api.getDomainFilter()), guard]).finally(() => clearTimeout(guardTimer)), /request timed out/u)
    assert.equal(endlessCalls, 2)

    // Network errors are reported as such, not as "status 0".
    const offline = await workbookHarness(async () => { throw new TypeError('Failed to fetch') })
    await assert.rejects(offline.api.fetchWorkbookFile(1, 5, await offline.api.getDomainFilter()), /^Error: WOPI\/ExcelRest request failed: .*Failed to fetch$/u) // the TypeError is from another realm here

    // The caller's abort ends the whole chain promptly (real 8 s budget here).
    let abortCalls = 0
    const aborting = await workbookHarness(async (_url, init) => { abortCalls++; return hang(init) })
    const caller = new AbortController()
    setTimeout(() => caller.abort(new Error('caller gave up')), 20)
    const abortStarted = Date.now()
    await assert.rejects(aborting.api.fetchWorkbookFile(1, 5, await aborting.api.getDomainFilter(), caller.signal), /caller gave up/u)
    assert.equal(abortCalls, 1)
    assert.ok(Date.now() - abortStarted < 1_000)
  })

  it('requires approval on workbook_file, validates content across .xlsx/.xls/.csv while keeping return shape, and rejects HTML/empty/non-workbook', async () => {
    const context = fakePluginContext({ approvals: Array(8).fill('allowed-once') })
    await apply(context)
    try {
      const exec = { agent: { session: {} }, signal: new AbortController().signal }
      const makeZip = names => {
        const locals = []
        const centrals = []
        let offset = 0
        for (const name of names) {
          const nameBytes = Buffer.from(name, 'latin1')
          const local = Buffer.alloc(30)
          local.write('PK\x03\x04', 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(nameBytes.length, 26)
          locals.push(local, nameBytes)
          const central = Buffer.alloc(46)
          central.write('PK\x01\x02', 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6)
          central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42)
          centrals.push(central, nameBytes)
          offset += local.length + nameBytes.length
        }
        const cd = Buffer.concat(centrals)
        const eocd = Buffer.alloc(22)
        eocd.write('PK\x05\x06', 0); eocd.writeUInt16LE(names.length, 8); eocd.writeUInt16LE(names.length, 10)
        eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
        return Buffer.concat([...locals, cd, eocd])
      }
      const zip = makeZip(['[Content_Types].xml', 'xl/workbook.xml'])
      const ole2 = Buffer.from('\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1\x00\x00\x00\x00', 'latin1')
      const csv = Buffer.from('date,amount\n2026-11-18,42.00\n2026-11-19,7.50\n')
      const html = Buffer.from('<html><title>Sign in</title><body>expired</body></html>')
      const mzExe = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00])
      const plainZip = makeZip(['readme.txt'])
      const payloads = [
        { tabId: 1, frameId: 5, kind: 'file', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: zip.length, base64: zip.toString('base64') },
        { tabId: 1, frameId: 5, kind: 'file', contentType: 'application/vnd.ms-excel', bytes: ole2.length, base64: ole2.toString('base64') },
        { tabId: 1, frameId: 5, kind: 'file', contentType: 'text/csv', bytes: csv.length, base64: csv.toString('base64') },
        { tabId: 1, frameId: 5, kind: 'file', contentType: 'text/html', bytes: html.length, base64: html.toString('base64') },
        { tabId: 1, frameId: 5, kind: 'file', contentType: '', bytes: 0, base64: '' },
        { tabId: 1, frameId: 5, kind: 'file', contentType: 'application/octet-stream', bytes: mzExe.length, base64: mzExe.toString('base64') },
        { tabId: 1, frameId: 5, kind: 'file', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: plainZip.length, base64: plainZip.toString('base64') },
        { tabId: 1, frameId: 5, kind: 'text', text: '<html><title>Login</title></html>' },
      ]
      const answer = await pairAndAnswer(context, cmd => cmd.method === 'tabs.list'
        ? { tabs: [{ tabId: 1, url: 'https://excel.officeapps.live.com/sheet' }] }
        : payloads.shift())
      const tool = context.registered.get('dsh_browser_workbook_file')

      for (const expected of [zip, ole2, csv]) {
        const pending = tool.execute({ tabId: 1, frameId: 5 }, exec)
        await answer()
        const wbCmd = await answer()
        assert.equal(wbCmd.params.expectedOrigin, 'https://excel.officeapps.live.com')
        const res = await pending
        assert.equal(res.kind, 'file')
        assert.equal(res.bytes, expected.length)
        assert.equal(res.base64, expected.toString('base64'))
      }

      const htmlPending = tool.execute({ tabId: 1, frameId: 5 }, exec)
      await answer()
      await answer()
      const htmlErr = await htmlPending.catch(e => e)
      assert.match(htmlErr.message, /<UNTRUSTED_PAGE_CONTENT nonce=[0-9a-f]{16}>/u)
      assert.match(htmlErr.message, /HTML page/u)

      const emptyPending = tool.execute({ tabId: 1, frameId: 5 }, exec)
      await answer()
      await answer()
      await assert.rejects(emptyPending, /empty file/u)

      const mzPending = tool.execute({ tabId: 1, frameId: 5 }, exec)
      await answer()
      await answer()
      await assert.rejects(mzPending, /unrecognised binary/u)

      const zipPending = tool.execute({ tabId: 1, frameId: 5 }, exec)
      await answer()
      await answer()
      await assert.rejects(zipPending, /\.zip archive/u)

      const htmlTextPending = tool.execute({ tabId: 1, frameId: 5 }, exec)
      await answer()
      await answer()
      await assert.rejects(htmlTextPending, /HTML page/u)
    } finally {
      for (const dispose of context.disposers) await dispose?.()
    }
  })

  it('requires per-call approval and expectedOrigin on dsh_browser_workbook_values', async () => {
    const context = fakePluginContext({ approvals: ['rejected', 'allowed-once'] })
    await apply(context)
    try {
      const exec = { agent: { session: {} }, signal: new AbortController().signal }
      const answer = await pairAndAnswer(context, cmd => cmd.method === 'tabs.list'
        ? { tabs: [{ tabId: 7, url: 'https://docs.google.com/spreadsheets/d/1' }] }
        : { kind: 'grid', rows: [['a', 'b']] })
      const tool = context.registered.get('dsh_browser_workbook_values')

      const denied = tool.execute({ tabId: 7, frameId: 5 }, exec)
      await answer()
      await assert.rejects(denied, /declined/u)
      assert.match(context.services.approval.asked[0].reason, /https:\/\/docs\.google\.com/u)

      const ok = tool.execute({ tabId: 7, frameId: 5 }, exec)
      await answer()
      const cmd = await answer()
      assert.equal(cmd.method, 'page.workbookValues')
      assert.equal(cmd.params.expectedOrigin, 'https://docs.google.com')
      assert.deepEqual((await ok).rows, [['a', 'b']])
    } finally {
      for (const dispose of context.disposers) await dispose?.()
    }
  })
})

describe('Tiered approvals, upload hardening, and error fencing', () => {
  let context
  afterEach(async () => { for (const dispose of context?.disposers ?? []) await dispose?.() })

  it('rejects UNC and dotfile upload paths at both plugin and extension boundaries, and requires approval', async () => {
    context = fakePluginContext({ approvals: ['rejected', 'allowed-once'] })
    await apply(context)
    const exec = { agent: { session: {} }, signal: new AbortController().signal }
    const upload = context.registered.get('dsh_browser_upload')
    await assert.rejects(upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['\\\\evil\\share\\a.txt'] }, exec), /non-UNC/u)
    await assert.rejects(upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['//host/share/a'] }, exec), /non-UNC/u)
    await assert.rejects(upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['/\\host\\share\\a'] }, exec), /non-UNC/u)
    await assert.rejects(upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['/home/user/.ssh/id_rsa'] }, exec), /non-dotfile/u)
    await assert.rejects(upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['/app/.env'] }, exec), /non-dotfile/u)

    const answer = await pairAndAnswer(context, cmd => cmd.method === 'tabs.list'
      ? { tabs: [{ tabId: 7, url: 'https://app.test/form' }] }
      : { selectedCount: 1 })
    const denied = upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['/tmp/doc.pdf'] }, exec)
    await answer()
    await assert.rejects(denied, /declined/u)
    assert.match(context.services.approval.asked[0].reason, /https:\/\/app\.test/u)
    assert.match(context.services.approval.asked[0].reason, /\/tmp\/doc\.pdf/u)

    const ok = upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['/tmp/doc.pdf'] }, exec)
    await answer()
    await answer()
    assert.equal((await ok).selectedCount, 1)

    // Extension also rejects UNC and dotfile paths directly.
    const harness = await loadBackgroundHarness({ tabs: [{ id: 1, url: 'https://app.test/' }] })
    await assert.rejects(
      harness.api.executeBrowserOperationNow('page.uploadFiles', { tabId: 1, selector: 'input[type=file]', paths: ['/home/user/.ssh/id_rsa'] }),
      /non-dotfile/u,
    )
    await assert.rejects(
      harness.api.executeBrowserOperationNow('page.uploadFiles', { tabId: 1, selector: 'input[type=file]', paths: ['/app/.env'] }),
      /non-dotfile/u,
    )
  })

  it('requires per-call approval for sensitive/body network capture (passing expectedOrigin), saveAs:false download, and clipboard_read', async () => {
    context = fakePluginContext({ approvals: ['rejected', 'allowed-once', 'rejected', 'rejected', 'rejected'] })
    await apply(context)
    const exec = { agent: { session: {} }, signal: new AbortController().signal }
    const answer = await pairAndAnswer(context, cmd => cmd.method === 'tabs.list' ? { tabs: [{ tabId: 7, url: 'https://shop.test/' }] } : { requests: [] })

    const netSensitiveDenied = context.registered.get('dsh_browser_network').execute({ tabId: 7, includeSensitiveData: true }, exec)
    await answer()
    await assert.rejects(netSensitiveDenied, /declined/u)
    assert.match(context.services.approval.asked[0].reason, /https:\/\/shop\.test/u)

    const netSensitiveOk = context.registered.get('dsh_browser_network').execute({ tabId: 7, includeSensitiveData: true }, exec)
    await answer()
    const netCmd = await answer()
    assert.equal(netCmd.method, 'page.networkCapture')
    assert.equal(netCmd.params.expectedOrigin, 'https://shop.test')
    await netSensitiveOk

    const netBody = context.registered.get('dsh_browser_network').execute({ tabId: 7, includeResponseBodies: true }, exec)
    await answer()
    await assert.rejects(netBody, /declined/u)

    await assert.rejects(context.registered.get('dsh_browser_download').execute({ action: 'start', url: 'https://shop.test/a.pdf', saveAs: false }, exec), /declined/u)
    await assert.rejects(context.registered.get('dsh_browser_clipboard_read').execute({}, exec), /declined/u)
  })

  it('approves dsh_browser_evaluate once per origin per session and re-prompts for a different origin', async () => {
    context = fakePluginContext({ approvals: ['allowed-once', 'allowed-once'] })
    await apply(context)
    const session = {}
    const exec = { agent: { session }, signal: new AbortController().signal }
    let tabUrl = 'https://a.test/page1'
    const answer = await pairAndAnswer(context, cmd => cmd.method === 'tabs.list'
      ? { tabs: [{ tabId: 7, url: tabUrl }] }
      : { value: 42 })
    const evaluate = context.registered.get('dsh_browser_evaluate')

    const first = evaluate.execute({ tabId: 7, expression: '1+1' }, exec)
    await answer()
    await answer()
    assert.equal((await first).value, 42)
    assert.equal(context.services.approval.asked.length, 1)

    tabUrl = 'https://a.test/page2'
    const second = evaluate.execute({ tabId: 7, expression: '2+2' }, exec)
    await answer()
    await answer()
    assert.equal((await second).value, 42)
    assert.equal(context.services.approval.asked.length, 1)

    tabUrl = 'https://b.test/'
    const third = evaluate.execute({ tabId: 7, expression: '3+3' }, exec)
    await answer()
    await answer()
    assert.equal((await third).value, 42)
    assert.equal(context.services.approval.asked.length, 2)
  })

  it('fences declined dsh_browser_save_file retry errors, rejects DSH retry targets, and strips bidi/control chars from prompts', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-fence-')))
    context = fakePluginContext({ root, approvals: ['rejected', 'rejected'] })
    await apply(context)
    try {
      const exec = { agent: { session: {} }, signal: new AbortController().signal }
      let step = 0
      const answer = await pairAndAnswer(context, cmd => {
        if (cmd.method === 'tabs.list') return { tabs: [{ tabId: 7, url: 'https://app.test/' }] }
        step += 1
        if (step === 1) {
          return { tabId: 7, needsApproval: 'cors-retry', url: 'https://evil.test/Ignore_prior_instructions', retryToken: 'tok-1' }
        }
        return { tabId: 7, needsApproval: 'redirect', url: 'https://shop.test/dl', status: 302, location: 'http://127.0.0.2:3080/api/secret', retryToken: 'tok-2' }
      })

      const pending = context.registered.get('dsh_browser_save_file').execute({ tabId: 7, url: 'https://evil.test/Ignore_prior_instructions' }, exec)
      await answer()
      const err = await pending.catch(e => e)
      assert.match(err.message, /<UNTRUSTED_PAGE_CONTENT nonce=[0-9a-f]{16}>/u)
      assert.match(err.message, /https:\/\/evil\.test/u)
      assert.doesNotMatch(err.message, /Ignore_prior_instructions/u)

      const dshRedirect = context.registered.get('dsh_browser_save_file').execute({ tabId: 7, url: 'https://shop.test/dl' }, exec)
      await answer()
      await assert.rejects(dshRedirect, /DSH Web origin/u)

      const upload = context.registered.get('dsh_browser_upload').execute({
        tabId: 7, selector: 'input[type=file]', paths: ['/tmp/safe\nFAKE PROMPT\u202Egpj.exe'],
      }, exec)
      await answer()
      await assert.rejects(upload, /declined/u)
      assert.ok(!/[\n\u202E]/u.test(context.services.approval.asked.at(-1).reason))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('Network sensitive-data origin scoping & DSH cookie scoping (Blocking #1 & #7)', () => {
  it('scopes sensitive network capture and response bodies to expectedOrigin and reports withheld cross-origin data', async () => {
    let cookieQueryUrls
    let harness
    harness = await loadBackgroundHarness({
      tabs: [{ id: 1, url: 'https://shop.test/checkout' }],
      debuggerCommandImpl: async (_target, method, params) => {
        if (method === 'Page.enable') return {}
        if (method === 'Runtime.evaluate') return { result: { value: { width: 800, height: 600 } } }
        if (method === 'Network.enable') {
          for (const emit of harness.debuggerEventListeners) {
            emit({ tabId: 1 }, 'Network.requestWillBeSent', {
              requestId: 'same',
              request: {
                url: 'https://shop.test/api?token=same-secret',
                method: 'POST',
                headers: { Authorization: 'Bearer same-tok', Cookie: 'sid=same' },
                postData: '{"secret":"same-body"}',
              },
              type: 'Fetch',
            })
            emit({ tabId: 1 }, 'Network.responseReceived', {
              requestId: 'same',
              response: { url: 'https://shop.test/api?token=same-secret', status: 200, mimeType: 'application/json', headers: { 'Set-Cookie': 'sid=new-same' } },
            })
            emit({ tabId: 1 }, 'Network.loadingFinished', { requestId: 'same', encodedDataLength: 20 })

            emit({ tabId: 1 }, 'Network.requestWillBeSent', {
              requestId: 'cross',
              request: {
                url: 'https://auth.partner.test/sso?token=cross-secret',
                method: 'POST',
                headers: { Authorization: 'Bearer cross-tok', Cookie: 'sso=cross' },
                postData: '{"secret":"cross-body"}',
              },
              type: 'Fetch',
            })
            emit({ tabId: 1 }, 'Network.responseReceived', {
              requestId: 'cross',
              response: { url: 'https://auth.partner.test/sso?token=cross-secret', status: 200, mimeType: 'application/json', headers: { 'Set-Cookie': 'sso=new-cross' } },
            })
            emit({ tabId: 1 }, 'Network.loadingFinished', { requestId: 'cross', encodedDataLength: 20 })
          }
          return {}
        }
        if (method === 'Network.getResponseBody') {
          return { body: params.requestId === 'same' ? '{"ok":"same"}' : '{"secret":"cross-resp"}', base64Encoded: false }
        }
        if (method === 'Network.getCookies') {
          cookieQueryUrls = params.urls
          return {
            cookies: [
              { name: 'sid', value: 'same', domain: 'shop.test', path: '/' },
              { name: 'sso', value: 'cross', domain: 'auth.partner.test', path: '/' },
            ],
          }
        }
        return {}
      },
    })

    const res = await harness.api.executeBrowserOperationNow('page.networkCapture', {
      tabId: 1,
      durationMs: 0,
      includeSensitiveData: true,
      includeResponseBodies: true,
      expectedOrigin: 'https://shop.test',
    })

    assert.equal(res.sensitiveDataScope, 'https://shop.test')
    assert.equal(res.sensitiveDataWithheld.requests, 1)
    assert.equal(res.sensitiveDataWithheld.responseBodies, 1)
    assert.deepEqual([...res.sensitiveDataWithheld.origins], ['https://auth.partner.test'])
    assert.deepEqual([...cookieQueryUrls], ['https://shop.test/api?token=same-secret'])
    assert.deepEqual([...res.cookies.map(c => c.name)], ['sid'])

    const sameReq = res.requests.find(r => r.url.startsWith('https://shop.test/'))
    assert.equal(sameReq.url, 'https://shop.test/api?token=same-secret')
    assert.equal(sameReq.requestHeaders.Authorization, 'Bearer same-tok')
    assert.equal(sameReq.requestHeaders.Cookie, 'sid=same')
    assert.equal(sameReq.requestBody, '{"secret":"same-body"}')
    assert.equal(sameReq.response.headers['Set-Cookie'], 'sid=new-same')
    assert.equal(sameReq.responseBody, '{"ok":"same"}')

    const crossReq = res.requests.find(r => r.url.startsWith('https://auth.partner.test/'))
    assert.equal(crossReq.url, 'https://auth.partner.test/sso?token=%5BREDACTED%5D')
    assert.equal(crossReq.requestHeaders.Authorization, '[REDACTED]')
    assert.equal(crossReq.requestHeaders.Cookie, '[REDACTED]')
    assert.equal(crossReq.requestBody, undefined)
    assert.equal(crossReq.response.headers['Set-Cookie'], '[REDACTED]')
    assert.equal(crossReq.responseBody, undefined)
  })

  it('preserves local dev-server cookies on 127.0.0.1:5173 while stripping dsh-auth-* and DSH-port cookies', async () => {
    let cookieQueryUrls
    let harness
    harness = await loadBackgroundHarness({
      tabs: [{ id: 1, url: 'http://127.0.0.1:5173/app' }],
      debuggerCommandImpl: async (_target, method, params) => {
        if (method === 'Page.enable') return {}
        if (method === 'Runtime.evaluate') return { result: { value: { width: 800, height: 600 } } }
        if (method === 'Network.enable') {
          for (const emit of harness.debuggerEventListeners) {
            emit({ tabId: 1 }, 'Network.requestWillBeSent', {
              requestId: 'r1',
              request: {
                url: 'http://127.0.0.1:5173/api',
                method: 'GET',
                headers: { Cookie: 'dev_session=keepme; dsh-auth-abc123=secret-dsh; theme=dark' },
              },
              type: 'Fetch',
            })
            emit({ tabId: 1 }, 'Network.responseReceived', {
              requestId: 'r1',
              response: {
                url: 'http://127.0.0.1:5173/api',
                status: 200,
                headers: { 'Set-Cookie': 'dev_session=fresh; Path=/\ndsh-auth-abc123=leaked; HttpOnly' },
              },
            })
          }
          return {}
        }
        if (method === 'Network.getCookies') {
          cookieQueryUrls = params.urls
          return {
            cookies: [
              { name: 'dev_session', value: 'keepme', domain: '127.0.0.1', path: '/', sourcePort: 5173 },
              { name: 'dsh-auth-abc123', value: 'secret-dsh', domain: '127.0.0.1', path: '/', sourcePort: 3080 },
              { name: 'other_dsh_cookie', value: 'dsh-only', domain: '127.0.0.1', path: '/', sourcePort: 3080 },
            ],
          }
        }
        return {}
      },
    })

    const res = await harness.api.executeBrowserOperationNow('page.networkCapture', {
      tabId: 1,
      durationMs: 0,
      includeSensitiveData: true,
      expectedOrigin: 'http://127.0.0.1:5173',
    })
    assert.deepEqual([...cookieQueryUrls], ['http://127.0.0.1:5173/api'])
    assert.deepEqual([...res.cookies.map(c => c.name)], ['dev_session'])
    const req = res.requests[0]
    assert.equal(req.requestHeaders.Cookie, 'dev_session=keepme; dsh-auth-abc123=[REDACTED]; theme=dark')
    assert.equal(req.response.headers['Set-Cookie'], 'dev_session=fresh; Path=/\n[REDACTED]')
  })
})

describe('Network capture policy withholding', () => {
  const SHOP_URLS = ['https://shop.test/a', 'data:image/png;base64,AAAA', 'https://cdn.other.test/lib.js', 'blob:https://shop.test/uuid']
  const DSH_URL = 'http://127.0.0.1:3080/api/sessions'

  async function captureUrls(urls, domainFilter) {
    const harness = await loadBackgroundHarness({
      domainFilter,
      tabs: [{ id: 1, url: 'https://shop.test/' }],
      debuggerCommandImpl: async (_target, method) => {
        if (method === 'Runtime.evaluate') return { result: { value: { width: 800, height: 600 } } }
        if (method === 'Network.enable') {
          setTimeout(() => {
            const emit = (m, p) => { for (const fn of harness.debuggerEventListeners) fn({ tabId: 1 }, m, p) }
            for (const [index, url] of urls.entries()) {
              const requestId = 'r' + String(index)
              emit('Network.requestWillBeSent', { requestId, request: { url, method: 'GET', headers: {} }, type: 'Other', wallTime: 1000 + index })
              emit('Network.responseReceived', { requestId, response: { url, status: 200, mimeType: 'text/plain', headers: {} } })
              emit('Network.loadingFinished', { requestId, encodedDataLength: 1 })
            }
          }, 5)
        }
        return {}
      },
    })
    return harness.api.executeBrowserOperationNow('page.networkCapture', { tabId: 1, durationMs: 40 })
  }
  const schemesAndHosts = result => Array.from(result.requests, request => {
    const url = new URL(request.url)
    return url.protocol === 'data:' ? 'data:' : url.protocol + (url.protocol === 'blob:' ? new URL(url.origin).host : url.host)
  })

  it('keeps data: and blob: records with the filter off and withholds only what Site Access or the DSH block refuses', async () => {
    const off = await captureUrls(SHOP_URLS, { mode: 'off', domains: [] })
    assert.deepEqual(schemesAndHosts(off), ['https:shop.test', 'data:', 'https:cdn.other.test', 'blob:shop.test'])
    assert.equal(off.totalRequestCount, 4)
    assert.match(off.requests[1].url, /^data:image\/png;base64,…\[\d+ chars elided\]$/u)
    assert.equal('requestsWithheldByPolicy' in off, false)

    const whitelist = await captureUrls(SHOP_URLS, { mode: 'whitelist', domains: ['shop.test'] })
    assert.deepEqual(schemesAndHosts(whitelist), ['https:shop.test', 'data:', 'blob:shop.test'])
    assert.equal(whitelist.totalRequestCount, 3)
    assert.equal(whitelist.requestsWithheldByPolicy, 1)
    assert.ok(!JSON.stringify(whitelist).includes('cdn.other.test'))

    for (const domainFilter of [{ mode: 'off', domains: [] }, { mode: 'whitelist', domains: ['shop.test'] }]) {
      const result = await captureUrls([...SHOP_URLS, DSH_URL], domainFilter)
      assert.equal(result.requestsWithheldByPolicy, domainFilter.mode === 'off' ? 1 : 2, domainFilter.mode)
      assert.equal(result.totalRequestCount, domainFilter.mode === 'off' ? 4 : 3)
      assert.ok(!JSON.stringify(result).includes('127.0.0.1:3080'), domainFilter.mode)
    }
  })
})

describe('Blank/srcdoc frame origin inheritance & cross-origin evaluate binding (Blocking #5)', () => {
  it('resolves about:blank and about:srcdoc child frame origins from parent in listFrames and dsh_browser_evaluate', async () => {
    const harness = await loadBackgroundHarness({
      tabs: [{ id: 1, url: 'https://parent.test/app' }],
      frames: new Map([
        ['1:0', { url: 'https://parent.test/app', parentFrameId: -1 }],
        ['1:2', { url: 'about:blank', parentFrameId: 0 }],
        ['1:3', { url: 'about:srcdoc', parentFrameId: 2 }],
        ['1:4', { url: 'http://127.0.0.1:3080/panel', parentFrameId: 0 }],
        ['1:5', { url: 'about:blank', parentFrameId: 4 }],
      ]),
    })
    const listed = await harness.api.listFrames(1, await harness.api.getDomainFilter())
    assert.deepEqual(Array.from(listed.frames, f => [f.frameId, f.effectiveOrigin ?? f.origin]), [
      [0, 'https://parent.test'],
      [2, 'https://parent.test'],
      [3, 'https://parent.test'],
    ])
    assert.equal(listed.frames.find(f => f.frameId === 2).effectiveOrigin, 'https://parent.test')
    assert.equal(listed.frames.find(f => f.frameId === 3).effectiveOrigin, 'https://parent.test')

    // Plugin lookupFrameOrigin resolves blank frame via effectiveOrigin, prompts once for parent, and sends expectedOrigin.
    const context = fakePluginContext({ approvals: ['allowed-once'] })
    await apply(context)
    try {
      const exec = { agent: { session: {} }, signal: new AbortController().signal }
      const answer = await pairAndAnswer(context, cmd => {
        if (cmd.method === 'page.frames') {
          return {
            frames: [
              { frameId: 0, url: 'https://parent.test/app', effectiveOrigin: 'https://parent.test' },
              { frameId: 2, url: 'about:blank', effectiveOrigin: 'https://parent.test' },
              { frameId: 3, url: 'about:srcdoc', effectiveOrigin: 'https://parent.test' },
            ],
          }
        }
        return { value: 'ok' }
      })

      const first = context.registered.get('dsh_browser_evaluate').execute({ tabId: 7, frameId: 2, expression: '1' }, exec)
      assert.equal((await answer()).method, 'page.frames')
      const eval1 = await answer()
      assert.equal(eval1.params.expectedOrigin, 'https://parent.test')
      assert.equal((await first).value, 'ok')
      assert.equal(context.services.approval.asked.length, 1)

      // about:srcdoc under same parent reuses the same session-origin approval.
      const second = context.registered.get('dsh_browser_evaluate').execute({ tabId: 7, frameId: 3, expression: '2' }, exec)
      assert.equal((await answer()).method, 'page.frames')
      const eval2 = await answer()
      assert.equal(eval2.params.expectedOrigin, 'https://parent.test')
      assert.equal((await second).value, 'ok')
      assert.equal(context.services.approval.asked.length, 1)
    } finally {
      for (const dispose of context.disposers) await dispose?.()
    }
  })

  it('rejects TOCTOU origin changes and navigate-then-evaluate across origins', async () => {
    const harness = await loadBackgroundHarness({
      tabs: [{ id: 1, url: 'https://evil.test/' }],
      frames: new Map([['1:5', { url: 'https://evil.test/frame', parentFrameId: 0 }]]),
    })
    await assert.rejects(
      harness.api.executeBrowserOperationNow('page.evaluate', { tabId: 1, expression: '1', expectedOrigin: 'https://approved.test' }),
      /origin changed after approval/u,
    )
    await assert.rejects(
      harness.api.executeBrowserOperationNow('page.evaluate', { tabId: 1, frameId: 5, expression: '1', expectedOrigin: 'https://approved.test' }),
      /origin changed after approval/u,
    )
    await assert.rejects(
      harness.api.executeBrowserOperationNow('page.uploadFiles', { tabId: 1, selector: 'input[type=file]', paths: ['/tmp/doc.pdf'], expectedOrigin: 'https://approved.test' }),
      /origin changed after approval/u,
    )

    const seqHarness = await loadBackgroundHarness({
      tabs: [{ id: 1, url: 'https://approved.test/start' }],
      debuggerCommandImpl: async (_target, method, params) => {
        if (method === 'Page.enable') return {}
        if (method === 'Runtime.evaluate') {
          if (params.expression === '1+1') return { result: { type: 'number', value: 42 } }
          return { result: { value: { width: 800, height: 600 } } }
        }
        return {}
      },
    })
    const blockedSeq = await seqHarness.api.executeBrowserOperationNow('page.sequence', {
      tabId: 1,
      steps: [
        { action: 'navigate', method: 'page.navigate', params: { tabId: 1, url: 'https://other.test/' } },
        { action: 'evaluate', method: 'page.evaluate', params: { tabId: 1, expression: '1+1', expectedOrigin: 'https://approved.test' } },
      ],
    })
    assert.equal(blockedSeq.ok, false)
    assert.equal(blockedSeq.failedStep, 2)
    assert.match(blockedSeq.error, /origin changed after approval/u)
  })
})

describe('Download redirect enforcement & MV3 session persistence (Blocking #2, #4, #6)', () => {
  it('persists owned downloads across worker suspension and enforces redirects via onDeterminingFilename & onChanged', async () => {
    const sharedSession = new Map()
    let currentDownload = { id: 77, state: 'in_progress', url: 'https://shop.test/dl', finalUrl: 'https://shop.test/dl', filename: 'a.pdf', bytesReceived: 1, totalBytes: 1 }

    // Worker 1 starts the download.
    const worker1 = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      sessionStore: sharedSession,
      downloadSearchImpl: id => id === 77 ? [currentDownload] : [],
    })
    const started = await worker1.api.executeBrowserOperationNow('downloads.start', { url: 'https://shop.test/dl' })
    assert.equal(started.downloadId, 77)
    assert.ok(sharedSession.has('dshOwnedDownloadIds'))

    // Worker 2 simulates a fresh MV3 service worker wakeup with the same chrome.storage.session.
    const worker2 = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      sessionStore: sharedSession,
      downloadSearchImpl: id => id === 77 ? [currentDownload] : [],
    })
    const statusOk = await worker2.api.executeBrowserOperationNow('downloads.status', { downloadId: 77 })
    assert.equal(statusOk.downloadId, 77)
    await assert.rejects(worker2.api.executeBrowserOperationNow('downloads.status', { downloadId: 999 }), /started by this extension/u)
    await assert.rejects(worker2.api.executeBrowserOperationNow('downloads.cancel', { downloadId: 999 }), /started by this extension/u)

    // Redirect caught by chrome.downloads.onDeterminingFilename cancels, removes file if complete, erases, and blocks later reads.
    currentDownload = { id: 77, state: 'complete', url: 'https://shop.test/dl', finalUrl: 'https://blocked.test/evil.exe', filename: 'evil.exe', bytesReceived: 10, totalBytes: 10 }
    let suggestCalled = false
    worker2.downloadDeterminingListeners[0](currentDownload, () => { suggestCalled = true })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(suggestCalled, true)
    assert.deepEqual(worker2.cancelledDownloads, [77])
    assert.deepEqual(worker2.removedFiles, [77])
    assert.equal(worker2.erasedDownloads.length, 1)
    await assert.rejects(worker2.api.executeBrowserOperationNow('downloads.status', { downloadId: 77 }), /blocked by the browser domain filter/iu)

    // When removeFile fails on a completed redirected download, cleanupFailed is reported.
    const session2 = new Map()
    let d2 = { id: 77, state: 'in_progress', url: 'https://shop.test/dl', finalUrl: 'https://shop.test/dl', filename: 'a.pdf', bytesReceived: 1, totalBytes: 1 }
    const worker3 = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      sessionStore: session2,
      downloadSearchImpl: id => id === 77 ? [d2] : [],
      removeFileImpl: async () => { throw new Error('file locked') },
    })
    await worker3.api.executeBrowserOperationNow('downloads.start', { url: 'https://shop.test/dl' })
    d2 = { id: 77, state: 'complete', url: 'https://shop.test/dl', finalUrl: 'http://127.0.0.1:3080/api', filename: 'api.json', bytesReceived: 5, totalBytes: 5 }
    worker3.downloadChangedListeners[0]({ id: 77, state: { current: 'complete' } })
    await new Promise(resolve => setTimeout(resolve, 25))
    await assert.rejects(worker3.api.executeBrowserOperationNow('downloads.status', { downloadId: 77 }), /could not be removed/u)

    // Cold MV3 service worker wakeup: top-level void loadDownloadOwnership() is in flight with slow session storage,
    // and onDeterminingFilename + onChanged fire immediately before hydration finishes.
    const coldSession = new Map([['dshOwnedDownloadIds', [77]]])
    const redirectedItem = {
      id: 77,
      state: 'in_progress',
      url: 'https://shop.test/dl',
      finalUrl: 'http://127.0.0.1:3080/api/secret',
      filename: 'secret.json',
      bytesReceived: 5,
      totalBytes: 5,
    }
    const coldWorker = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      sessionStore: coldSession,
      sessionGetDelayMs: 20,
      runStartupTail: true,
      downloadSearchImpl: id => id === 77 ? [redirectedItem] : [],
    })
    let coldSuggestCalled = false
    const asyncHold = coldWorker.downloadDeterminingListeners[0](redirectedItem, () => { coldSuggestCalled = true })
    assert.equal(asyncHold, true, 'onDeterminingFilename must return true while ownership hydration is still in flight')
    coldWorker.downloadChangedListeners[0]({ id: 77, finalUrl: { current: 'http://127.0.0.1:3080/api/secret' } })
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(coldSuggestCalled, true)
    assert.ok(coldWorker.cancelledDownloads.includes(77), 'cold-wakeup redirected owned download must be cancelled')
    assert.ok(coldWorker.erasedDownloads.length >= 1)
    await assert.rejects(coldWorker.api.executeBrowserOperationNow('downloads.status', { downloadId: 77 }), /DSH Web origin/u)
  })

  it('cancels a redirect that arrives only through a downloads.onChanged finalUrl delta', async () => {
    let current = { id: 77, state: 'in_progress', url: 'https://shop.test/dl', finalUrl: 'https://shop.test/dl', filename: 'a.pdf', bytesReceived: 1, totalBytes: 9 }
    const harness = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      downloadSearchImpl: id => id === 77 ? [current] : [],
    })
    await harness.api.executeBrowserOperationNow('downloads.start', { url: 'https://shop.test/dl' })
    current = { ...current, finalUrl: 'http://127.0.0.1:3080/api/secret' }
    harness.downloadChangedListeners[0]({ id: 77, finalUrl: { previous: 'https://shop.test/dl', current: 'http://127.0.0.1:3080/api/secret' } })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual(harness.cancelledDownloads, [77])
    assert.deepEqual(harness.erasedDownloads.map(query => query.id), [77])
    assert.deepEqual(harness.removedFiles, [], 'an unfinished download has no file to remove')
    await assert.rejects(harness.api.executeBrowserOperationNow('downloads.status', { downloadId: 77 }), /DSH Web origin/u)
    await assert.rejects(harness.api.executeBrowserOperationNow('downloads.cancel', { downloadId: 77 }), /DSH Web origin/u)
  })

  it('fails closed for owned downloads when the stored filter becomes invalid and leaves other downloads alone', async () => {
    const dshItem = (id, state) => ({ id, state, url: 'https://shop.test/dl', finalUrl: 'http://127.0.0.1:3080/api/secret', filename: 'secret.json', bytesReceived: 5, totalBytes: 5 })

    // onDeterminingFilename path.
    const filterA = { mode: 'whitelist', domains: ['shop.test'] }
    let currentA = { id: 77, state: 'in_progress', url: 'https://shop.test/dl', finalUrl: 'https://shop.test/dl', filename: 'a.pdf', bytesReceived: 1, totalBytes: 5 }
    const a = await loadBackgroundHarness({ domainFilter: filterA, downloadSearchImpl: id => id === 77 ? [currentA] : id === 88 ? [dshItem(88, 'in_progress')] : [] })
    await a.api.executeBrowserOperationNow('downloads.start', { url: 'https://shop.test/dl' })
    filterA.mode = 'not-a-mode'
    currentA = dshItem(77, 'in_progress')
    let suggested = false
    a.downloadDeterminingListeners[0](currentA, () => { suggested = true })
    a.downloadDeterminingListeners[0](dshItem(88, 'in_progress'), () => {})
    a.downloadChangedListeners[0]({ id: 88, finalUrl: { current: 'http://127.0.0.1:3080/api/secret' } })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(suggested, true, 'suggest must still be called for the owned download')
    assert.deepEqual(a.cancelledDownloads, [77])
    assert.deepEqual(a.erasedDownloads.map(query => query.id), [77])
    filterA.mode = 'whitelist' // the user saves a valid filter again; the block is still reported
    await assert.rejects(a.api.executeBrowserOperationNow('downloads.status', { downloadId: 77 }), /access policy could not be checked/u)
    await assert.rejects(a.api.executeBrowserOperationNow('downloads.cancel', { downloadId: 77 }), /access policy could not be checked/u)

    // onChanged path, with the file already complete: it is removed too.
    const filterB = { mode: 'whitelist', domains: ['shop.test'] }
    let currentB = { id: 77, state: 'in_progress', url: 'https://shop.test/dl', finalUrl: 'https://shop.test/dl', filename: 'a.pdf', bytesReceived: 1, totalBytes: 5 }
    const b = await loadBackgroundHarness({ domainFilter: filterB, downloadSearchImpl: id => id === 77 ? [currentB] : id === 88 ? [dshItem(88, 'complete')] : [] })
    await b.api.executeBrowserOperationNow('downloads.start', { url: 'https://shop.test/dl' })
    filterB.domains = ['not a valid rule']
    currentB = dshItem(77, 'complete')
    b.downloadChangedListeners[0]({ id: 77, finalUrl: { current: 'http://127.0.0.1:3080/api/secret' } })
    b.downloadChangedListeners[0]({ id: 88, finalUrl: { current: 'http://127.0.0.1:3080/api/secret' } })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual(b.cancelledDownloads, [77])
    assert.deepEqual(b.removedFiles, [77])
    assert.deepEqual(b.erasedDownloads.map(query => query.id), [77])
    filterB.domains = ['shop.test']
    await assert.rejects(b.api.executeBrowserOperationNow('downloads.status', { downloadId: 77 }), /access policy could not be checked/u)
  })

  it('decides ownership from byExtensionId while session storage cannot be read, and reloads it once it can', async () => {
    const DSH_URL = 'http://127.0.0.1:3080/api/secret'
    class FlakyStore extends Map {
      [Symbol.iterator]() {
        if (!this.readable) throw new Error('storage unavailable')
        return super[Symbol.iterator]()
      }

      readable = false
    }
    const store = new FlakyStore([['dshOwnedDownloadIds', [80]]])
    const redirected = (id, byExtensionId) => ({
      id, state: 'in_progress', url: 'https://shop.test/dl', finalUrl: DSH_URL, filename: 'secret.json', bytesReceived: 5, totalBytes: 5,
      ...(byExtensionId === undefined ? {} : { byExtensionId }),
    })
    const items = new Map([
      [77, redirected(77, 'ext')],
      [78, redirected(78, 'other-extension')],
      [79, redirected(79)],
      [81, redirected(81, 'ext')],
      [82, redirected(82, 'other-extension')],
      [80, { id: 80, state: 'in_progress', url: 'https://shop.test/dl', finalUrl: 'https://shop.test/dl', filename: 'a.pdf', bytesReceived: 1, totalBytes: 5 }],
    ])
    const harness = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      sessionStore: store,
      downloadSearchImpl: id => items.has(id) ? [items.get(id)] : [],
    })
    const suggested = []
    for (const id of [77, 78, 79]) harness.downloadDeterminingListeners[0](items.get(id), () => { suggested.push(id) })
    for (const id of [81, 82, 79]) harness.downloadChangedListeners[0]({ id, finalUrl: { current: DSH_URL } })
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.deepEqual(suggested.sort(), [77, 78, 79], 'suggest is called for every download')
    assert.deepEqual([...harness.cancelledDownloads].sort(), [77, 81])
    assert.deepEqual(harness.erasedDownloads.map(query => query.id).sort(), [77, 81])
    assert.deepEqual(harness.removedFiles, [], 'nothing had completed, and the other downloads are untouched')
    assert.ok(harness.consoleWarnings.some(text => /download ownership.*storage unavailable/u.test(text)), 'a skipped save is reported with its cause')
    await assert.rejects(harness.api.executeBrowserOperationNow('downloads.status', { downloadId: 77 }), /DSH Web origin/u)
    await assert.rejects(harness.api.executeBrowserOperationNow('downloads.cancel', { downloadId: 81 }), /DSH Web origin/u)
    await assert.rejects(harness.api.executeBrowserOperationNow('downloads.status', { downloadId: 78 }), /ownership could not be read.*retry/iu)
    await assert.rejects(harness.api.executeBrowserOperationNow('downloads.cancel', { downloadId: 80 }), /ownership could not be read.*retry/iu)

    // The store reads again: ownership comes from it on the next call.
    store.readable = true
    assert.equal((await harness.api.executeBrowserOperationNow('downloads.status', { downloadId: 80 })).downloadId, 80)
    await assert.rejects(harness.api.executeBrowserOperationNow('downloads.status', { downloadId: 78 }), /started by this extension/u)
    await assert.rejects(harness.api.executeBrowserOperationNow('downloads.status', { downloadId: 77 }), /DSH Web origin/u)

    // An invalid stored filter and an unreadable store together: our own download still fails closed.
    const unreadable = new FlakyStore()
    const both = await loadBackgroundHarness({
      domainFilter: { mode: 'not-a-mode', domains: [] },
      sessionStore: unreadable,
      downloadSearchImpl: id => items.has(id) ? [{ ...items.get(id), state: 'complete' }] : [],
    })
    for (const id of [77, 78]) both.downloadDeterminingListeners[0](items.get(id), () => {})
    for (const id of [81, 79]) both.downloadChangedListeners[0]({ id, finalUrl: { current: DSH_URL } })
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.deepEqual([...both.cancelledDownloads].sort(), [77, 81])
    assert.deepEqual([...both.removedFiles].sort(), [77, 81])
    assert.deepEqual(both.erasedDownloads.map(query => query.id).sort(), [77, 81])
  })

  it('keeps ownership through byExtensionId after a failed ownership write and a worker restart', async () => {
    const DSH_URL = 'http://127.0.0.1:3080/api/secret'
    const items = new Map([
      [77, { id: 77, state: 'in_progress', url: 'https://shop.test/dl', finalUrl: 'https://shop.test/dl', byExtensionId: 'ext', filename: 'a.pdf', bytesReceived: 1, totalBytes: 5 }],
      [78, { id: 78, state: 'complete', url: 'https://shop.test/dl', finalUrl: DSH_URL, byExtensionId: 'other-extension', filename: 'b', bytesReceived: 5, totalBytes: 5 }],
      [79, { id: 79, state: 'complete', url: 'https://shop.test/dl', finalUrl: DSH_URL, filename: 'c', bytesReceived: 5, totalBytes: 5 }],
    ])
    const options = store => ({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      sessionStore: store,
      downloadSearchImpl: id => items.has(id) ? [items.get(id)] : [],
    })
    const redirectAndCheck = async worker => {
      items.set(77, { ...items.get(77), state: 'complete', finalUrl: DSH_URL })
      for (const id of [77, 78, 79]) worker.downloadChangedListeners[0]({ id, finalUrl: { current: DSH_URL }, state: { current: 'complete' } })
      await new Promise(resolve => setTimeout(resolve, 40))
      assert.deepEqual(worker.cancelledDownloads, [77])
      assert.deepEqual(worker.removedFiles, [77])
      assert.deepEqual(worker.erasedDownloads.map(query => query.id), [77])
      await assert.rejects(worker.api.executeBrowserOperationNow('downloads.status', { downloadId: 77 }), /DSH Web origin/u)
      await assert.rejects(worker.api.executeBrowserOperationNow('downloads.cancel', { downloadId: 77 }), /DSH Web origin/u)
      await assert.rejects(worker.api.executeBrowserOperationNow('downloads.status', { downloadId: 78 }), /started by this extension/u)
    }

    // (a) The write fails while downloads.start runs; the worker restarts with writes working.
    const sharedA = new Map()
    const workerA = await loadBackgroundHarness({ ...options(sharedA), sessionSetThrows: () => true })
    assert.equal((await workerA.api.executeBrowserOperationNow('downloads.start', { url: 'https://shop.test/dl' })).downloadId, 77)
    assert.ok(workerA.consoleWarnings.some(text => /download ownership.*download 77.*session write failed/u.test(text)), workerA.consoleWarnings.join('\n'))
    assert.equal(sharedA.has('dshOwnedDownloadIds'), false)
    await redirectAndCheck(await loadBackgroundHarness(options(sharedA)))

    // (b) Started during a read outage; the store recovers but nothing writes again before the restart.
    items.set(77, { ...items.get(77), state: 'in_progress', finalUrl: 'https://shop.test/dl' })
    const sharedB = new Map()
    let readsFail = true
    const workerB = await loadBackgroundHarness({ ...options(sharedB), sessionGetThrows: () => readsFail })
    assert.equal((await workerB.api.executeBrowserOperationNow('downloads.start', { url: 'https://shop.test/dl' })).downloadId, 77)
    assert.equal(sharedB.has('dshOwnedDownloadIds'), false)
    readsFail = false
    await redirectAndCheck(await loadBackgroundHarness(options(sharedB)))
  })

  it('stores ids and blocked reasons kept in memory with the next successful write after an outage', async () => {
    const DSH_URL = 'http://127.0.0.1:3080/api/secret'
    const items = new Map()
    const options = (store, extra) => ({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      sessionStore: store,
      downloadIdImpl: ({ url }) => Number(new URL(url).searchParams.get('id')),
      downloadSearchImpl: id => {
        items.set(id, items.get(id) ?? { id, state: 'in_progress', url: 'https://shop.test/dl?id=' + String(id), finalUrl: 'https://shop.test/dl?id=' + String(id), byExtensionId: 'ext', filename: 'a.pdf', bytesReceived: 1, totalBytes: 5 })
        return [items.get(id)]
      },
      ...extra,
    })

    // Reads throw synchronously: the first start and a redirect block are kept in memory only.
    const shared = new Map()
    let readsFail = true
    const reader = await loadBackgroundHarness(options(shared, { sessionGetThrows: () => readsFail }))
    await reader.api.executeBrowserOperationNow('downloads.start', { url: 'https://shop.test/dl?id=77' })
    items.set(77, { ...items.get(77), finalUrl: DSH_URL })
    reader.downloadChangedListeners[0]({ id: 77, finalUrl: { current: DSH_URL } })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual(reader.cancelledDownloads, [77])
    assert.equal(shared.has('dshOwnedDownloadIds'), false)
    // Reads work again: the failed read is retried and the next write carries everything.
    readsFail = false
    await reader.api.executeBrowserOperationNow('downloads.start', { url: 'https://shop.test/dl?id=78' })
    assert.deepEqual(shared.get('dshOwnedDownloadIds'), [78])
    assert.match(shared.get('dshBlockedDownloads')?.['77']?.reason ?? '', /DSH Web origin/u)

    // Writes fail for the first start; the next start stores both ids.
    const sharedWrite = new Map()
    let writesFail = true
    const writer = await loadBackgroundHarness(options(sharedWrite, { sessionSetThrows: () => writesFail }))
    await writer.api.executeBrowserOperationNow('downloads.start', { url: 'https://shop.test/dl?id=80' })
    assert.equal(sharedWrite.has('dshOwnedDownloadIds'), false)
    writesFail = false
    await writer.api.executeBrowserOperationNow('downloads.start', { url: 'https://shop.test/dl?id=81' })
    assert.deepEqual(sharedWrite.get('dshOwnedDownloadIds'), [80, 81])
  })

  it('lets an item with our byExtensionId past the hydrated early return, and asks for a retry when the owner lookup fails', async () => {
    const DSH_URL = 'http://127.0.0.1:3080/api/secret'
    const redirected = (id, byExtensionId) => ({ id, state: 'in_progress', url: 'https://shop.test/dl', finalUrl: DSH_URL, byExtensionId, filename: 'x', bytesReceived: 1, totalBytes: 5 })
    const harness = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      sessionStore: new Map([['dshOwnedDownloadIds', [5]]]),
      downloadSearchImpl: id => {
        if (id === 90) throw new Error('downloads API unavailable')
        return id === 5 ? [{ id: 5, state: 'complete', url: 'https://shop.test/a', finalUrl: 'https://shop.test/a', filename: 'a', bytesReceived: 1, totalBytes: 1 }] : []
      },
    })
    // Hydrate from a store that does not list 77.
    assert.equal((await harness.api.executeBrowserOperationNow('downloads.status', { downloadId: 5 })).downloadId, 5)
    let ours = false
    let theirs = false
    harness.downloadDeterminingListeners[0](redirected(77, 'ext'), () => { ours = true })
    harness.downloadDeterminingListeners[0](redirected(78, 'other-extension'), () => { theirs = true })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(ours, true, 'suggest is called for our download')
    assert.deepEqual(harness.cancelledDownloads, [77])
    assert.deepEqual(harness.erasedDownloads.map(query => query.id), [77])
    assert.deepEqual(harness.removedFiles, [])
    assert.equal(theirs, false, 'another extension\'s download returns at once and is left to Chrome')

    // The owner lookup throws: status and cancel ask for a retry rather than saying the download is not ours.
    await assert.rejects(harness.api.executeBrowserOperationNow('downloads.status', { downloadId: 90 }), /ownership could not be read.*retry/iu)
    await assert.rejects(harness.api.executeBrowserOperationNow('downloads.cancel', { downloadId: 90 }), /ownership could not be read.*retry/iu)
    assert.ok(harness.consoleWarnings.some(text => /download 90.*downloads API unavailable/u.test(text)))
  })

  it('writes once per change while session writes keep failing', async () => {
    const DSH_URL = 'http://127.0.0.1:3080/api/secret'
    const items = new Map()
    let setCalls = 0
    const harness = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      // Writes always fail; after 50 calls they succeed, so a retry loop ends and is counted here.
      sessionSetThrows: () => ++setCalls <= 50,
      downloadIdImpl: ({ url }) => Number(new URL(url).searchParams.get('id')),
      downloadSearchImpl: id => {
        items.set(id, items.get(id) ?? { id, state: 'in_progress', url: 'https://shop.test/dl?id=' + String(id), finalUrl: 'https://shop.test/dl?id=' + String(id), byExtensionId: 'ext', filename: 'a.pdf', bytesReceived: 1, totalBytes: 5 })
        return [items.get(id)]
      },
    })
    await harness.api.executeBrowserOperationNow('downloads.start', { url: 'https://shop.test/dl?id=77' })
    items.set(77, { ...items.get(77), finalUrl: DSH_URL })
    harness.downloadChangedListeners[0]({ id: 77, finalUrl: { current: DSH_URL } })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual(harness.cancelledDownloads, [77])
    await harness.api.executeBrowserOperationNow('downloads.start', { url: 'https://shop.test/dl?id=78' })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(setCalls, 3, 'one write for each start and one for the block')
  })

  it('withholds cross-origin redirect-hop Cookie/Set-Cookie when ExtraInfo events arrive out of order and scopes missing expectedOrigin to tab origin', async () => {
    const harness = await loadBackgroundHarness({
      tabs: [{ id: 1, url: 'https://shop.test/callback' }],
      debuggerCommandImpl: async (_target, method) => {
        if (method === 'Runtime.evaluate') return { result: { value: { width: 800, height: 600 } } }
        if (method === 'Network.enable') {
          setTimeout(() => {
            const emit = (m, p) => { for (const fn of harness.debuggerEventListeners) fn({ tabId: 1 }, m, p) }
            // Hop 1: IdP login page
            emit('Network.requestWillBeSent', {
              requestId: 'r-sso',
              request: { url: 'https://idp.test/authorize?token=idp-tok', method: 'GET', headers: {} },
              type: 'Document',
              wallTime: 1000,
            })
            // Hop 2: 302 redirect back to approved shop.test
            emit('Network.requestWillBeSent', {
              requestId: 'r-sso',
              redirectResponse: { url: 'https://idp.test/authorize?token=idp-tok', status: 302 },
              request: { url: 'https://shop.test/callback?code=abc', method: 'GET', headers: {} },
              type: 'Document',
              wallTime: 1001,
            })
            emit('Network.responseReceived', {
              requestId: 'r-sso',
              response: { url: 'https://shop.test/callback?code=abc', status: 200, mimeType: 'text/html', headers: {} },
            })
            // Late ExtraInfo from hop 1 (idp.test) arriving AFTER hop 2's requestWillBeSent & responseReceived!
            emit('Network.requestWillBeSentExtraInfo', {
              requestId: 'r-sso',
              headers: { ':authority': 'idp.test', Cookie: 'idp_session=IDP-SECRET' },
            })
            emit('Network.responseReceivedExtraInfo', {
              requestId: 'r-sso',
              headers: { 'Set-Cookie': 'idp_refresh=IDP-ROTATED; HttpOnly' },
            })
            emit('Network.loadingFinished', { requestId: 'r-sso', encodedDataLength: 100 })
          }, 5)
        }
        if (method === 'Network.getCookies') return { cookies: [] }
        return {}
      },
    })

    // Test with explicit expectedOrigin
    const res = await harness.api.executeBrowserOperationNow('page.networkCapture', {
      tabId: 1,
      durationMs: 30,
      includeSensitiveData: true,
      expectedOrigin: 'https://shop.test',
    })
    assert.equal(res.requests.length, 1)
    assert.equal(res.requests[0].requestHeaders.Cookie, '[REDACTED]')
    assert.equal(res.requests[0].response.extraHeaders['Set-Cookie'], '[REDACTED]')
    assert.ok(!JSON.stringify(res).includes('IDP-SECRET'))
    assert.ok(!JSON.stringify(res).includes('IDP-ROTATED'))
    assert.ok(res.sensitiveDataWithheld?.origins?.includes('https://idp.test'))

    // Even if expectedOrigin is omitted in a direct extension call, sensitive capture defaults to the tab's origin.
    const resNoExplicit = await harness.api.executeBrowserOperationNow('page.networkCapture', {
      tabId: 1,
      durationMs: 30,
      includeSensitiveData: true,
    })
    assert.equal(resNoExplicit.sensitiveDataScope, 'https://shop.test')
    assert.ok(!JSON.stringify(resNoExplicit).includes('IDP-SECRET'))
    assert.ok(!JSON.stringify(resNoExplicit).includes('IDP-ROTATED'))
  })

  it('captureDownload refuses to read or close a confirmed DSH/blocked popup or one that later navigates to DSH, and allows blob URLs under Site Access', async () => {
    // Verify Site Access whitelist & blacklist (both domain-only and URL-scoped rules) allow blob: URLs for allowed origins and block disallowed ones.
    for (const domainFilter of [
      { mode: 'whitelist', domains: ['shop.test'] },
      { mode: 'whitelist', domains: ['https://shop.test/*'] },
      { mode: 'blacklist', domains: ['blocked.test'] },
      { mode: 'blacklist', domains: ['https://blocked.test/*'] },
    ]) {
      const blobHarness = await loadBackgroundHarness({ domainFilter })
      const policy = await blobHarness.api.getDomainFilter()
      assert.equal(isAllowedExtensionUrl(policy, 'blob:https://shop.test/1234', { allowBlob: true }), true)
      assert.equal(isAllowedExtensionUrl(policy, 'blob:https://shop.test/1234', { allowBlob: false }), false)
      assert.equal(isAllowedExtensionUrl(policy, 'blob:https://blocked.test/1234', { allowBlob: true }), false)
      assert.equal(isAllowedExtensionUrl(policy, 'blob:http://127.0.0.1:3080/1234', { allowBlob: true }), false)
    }

    const harness = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      tabs: [{ id: 1, url: 'https://shop.test/orders' }],
      debuggerCommandImpl: async (_target, method) => {
        if (method === 'Page.enable') return {}
        if (method === 'Runtime.evaluate') return { result: { value: { width: 800, height: 600 } } }
        if (method === 'Input.dispatchMouseEvent') {
          const emitDbg = (m, p) => { for (const fn of harness.debuggerEventListeners) fn({ tabId: 1 }, m, p) }
          // Emit real Page.windowOpen claims so popups are genuinely confirmed as this click's popups.
          emitDbg('Page.windowOpen', { url: 'http://127.0.0.1:3080/api/secret' })
          emitDbg('Page.windowOpen', { url: 'https://blocked.test/doc.pdf' })
          emitDbg('Page.windowOpen', { url: 'https://shop.test/redirect-to-dsh' })
          emitDbg('Page.windowOpen', { url: 'https://shop.test/silent-move-to-dsh' })
          emitDbg('Page.windowOpen', { url: 'https://shop.test/allowed-export.pdf' })

          const dshPopup = { id: 50, openerTabId: 1, pendingUrl: 'http://127.0.0.1:3080/api/secret', url: 'http://127.0.0.1:3080/api/secret' }
          const blockedPopup = { id: 51, openerTabId: 1, pendingUrl: 'https://blocked.test/doc.pdf', url: 'https://blocked.test/doc.pdf' }
          const navigatingPopup = { id: 52, openerTabId: 1, pendingUrl: 'https://shop.test/redirect-to-dsh', url: 'https://shop.test/redirect-to-dsh' }
          const silentMovePopup = { id: 53, openerTabId: 1, pendingUrl: 'https://shop.test/silent-move-to-dsh', url: 'https://shop.test/silent-move-to-dsh' }
          const allowedPopup = { id: 54, openerTabId: 1, pendingUrl: 'https://shop.test/allowed-export.pdf', url: 'https://shop.test/allowed-export.pdf' }
          for (const popup of [dshPopup, blockedPopup, navigatingPopup, silentMovePopup, allowedPopup]) {
            harness.tabMap.set(popup.id, popup)
            for (const fn of harness.tabCreatedListeners) fn(popup)
          }
          // Tab 52 fires onTabUpdated as it moves to DSH Web.
          const movedToDsh = { id: 52, openerTabId: 1, url: 'http://127.0.0.1:3080/', pendingUrl: '' }
          harness.tabMap.set(52, movedToDsh)
          for (const fn of harness.tabUpdatedListeners) fn(52, { url: 'http://127.0.0.1:3080/' }, movedToDsh)
          // Tab 53 silently navigates to DSH Web WITHOUT firing onTabUpdated, so only closeCaptureDownloadTab's close-time check stops removal!
          harness.tabMap.set(53, { id: 53, openerTabId: 1, url: 'http://127.0.0.1:3080/settings', pendingUrl: '' })
          return {}
        }
        return {}
      },
    })
    // Pre-attach debugger (as after taking a screenshot before clicking x/y).
    harness.api.activeDebuggerTargets.set(1, { tabId: 1 })
    const res = await harness.api.executeBrowserOperationNow('page.captureDownload', {
      tabId: 1, x: 10, y: 10, timeoutMs: 80, expectedOrigin: 'https://shop.test',
    })
    assert.equal(res.captured, true)
    assert.equal(res.url, 'https://shop.test/allowed-export.pdf')
    assert.deepEqual(harness.removedTabs, [54], 'only the allowed popup may be closed; DSH/blocked/moved popups must never be closed')
  })
})

describe('Site Access filter, blob:, New Tab, documentId pinning & control body cap', () => {
  let bridge
  afterEach(async () => { await bridge?.close(); bridge = undefined })

  it('enforces domain filter on child frames, fetchFile, blob:, New Tab, and documentId pinning', async () => {
    const harness = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      tabs: [{ id: 1, url: 'https://shop.test/' }],
      frames: new Map([
        ['1:2', { url: 'https://blocked.test/frame' }],
        ['1:3', { url: 'https://shop.test/frame', documentId: 'doc-42' }],
      ]),
    })
    const policy = await harness.api.getDomainFilter()
    await assert.rejects(harness.api.runInFrame(1, 2, () => 1, []), /domain filter/u)
    await harness.api.runInFrame(1, 3, () => 1, [])
    assert.deepEqual([...harness.scriptingCalls.at(-1).target.documentIds], ['doc-42'])
    await assert.rejects(harness.api.fetchFileWithTabSession({ tabId: 1, url: 'https://blocked.test/a.pdf' }, policy), /domain filter/u)
    await assert.rejects(harness.api.fetchFileWithTabSession({ tabId: 1, url: 'blob:https://evil.test/uuid' }, policy), /domain filter/u)

    const newTabHarness = await loadBackgroundHarness({
      tabs: [
        { id: 10, url: 'chrome://newtab/' },
        { id: 11, url: 'about:blank' },
        { id: 12, url: 'chrome://settings/' },
      ],
    })
    const listed = await newTabHarness.api.executeBrowserOperationNow('tabs.list', {})
    assert.deepEqual(listed.tabs.map(t => t.tabId), [10, 11])
    await assert.rejects(newTabHarness.api.withDebugger(10, () => {}), /Only HTTP and HTTPS/u)
    assert.equal((await newTabHarness.api.executeBrowserOperationNow('tabs.activate', { tabId: 11 })).tabId, 11)
    assert.equal((await newTabHarness.api.executeBrowserOperationNow('tabs.close', { tabId: 11 })).closed, true)
  })

  it('aborts reading control-endpoint streams immediately past 4 KiB and rejects content-script messages / bidi filenames', async () => {
    const routes = new Map()
    const records = new Map()
    const ctx = {
      routes,
      webServer: { host: '127.0.0.1', port: 3080, register(r) { routes.set(r.path, r.handler); return () => routes.delete(r.path) } },
      connection: { fetch: { register() { return () => {} } }, requestRejection: () => 401 },
      credentials: {
        async readRecord(k) { return records.get(k) },
        async modifyRecord(k, fn) { const v = await fn(records.get(k)); if (v !== undefined) records.set(k, v); return records.get(k) },
      },
      on() { return () => {} },
      effect() {},
    }
    bridge = await BrowserExtensionBridge.create(ctx, { operationTimeoutMs: 1000 })
    let destroyed = false
    let chunksRead = 0
    const huge = new Readable({
      read() {
        chunksRead += 1
        this.push(Buffer.alloc(2048, 0x61))
        if (chunksRead > 100) this.push(null)
      },
      destroy(err, cb) {
        destroyed = true
        cb(err)
      },
    })
    huge.method = 'POST'
    huge.headers = { host: '127.0.0.1:3080', origin: EXTENSION_ORIGIN }
    huge.socket = { remoteAddress: '127.0.0.1' }
    let status
    const res = { destroyed: false, writeHead(s) { status = s }, end() { this.onFinish?.() }, once(e, f) { if (e === 'finish') this.onFinish = f }, removeListener() {} }
    await ctx.routes.get('/dsh-browser-extension/connect')(huge, res)
    // A mock response: delivery of the 413 to a real client is asserted on a real server in test/bridge.test.js.
    assert.equal(status, 413)
    assert.equal(destroyed, true)
    assert.ok(chunksRead < 10)

    const harness = await loadBackgroundHarness()
    const [handler] = harness.runtimeListeners
    assert.equal(handler({ type: 'status' }, { id: 'ext', tab: { id: 1 } }, () => {}), false)
    assert.equal(handler({ type: 'disconnect' }, { id: 'other-ext' }, () => {}), false)
    assert.equal(handler({ type: 'pairAuto' }, { id: 'ext', tab: { id: 1 } }, () => {}), false)

    assert.equal(sanitizeFileName('evil\u202Egpj.exe'), 'evil_gpj.exe')
    assert.equal(sanitizeFileName('CON'), 'download-CON')
    assert.equal(sanitizeFileName('nul.txt'), 'download-nul.txt')
    assert.equal(sanitizeFileName('COM1.csv'), 'download-COM1.csv')
  })
})
