import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { SENSITIVE_QUERY_KEY } from '../extension/evaluation-sanitize.js'
import { DOMAIN_FILTER_KEY, compileDomainFilter } from '../extension/origin.js'
import { NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage } from '../extension/tab-load.js'
import { apply } from '../lib/index.js'
import { call, fakePluginContext, pairAndAnswer } from './helpers/plugin-harness.js'

// The service worker registers Chrome listeners at load, so it cannot be
// imported here. waitForTabLoad only needs chrome.tabs, timers, and
// isCommittedPage, so its source can be evaluated with fakes for those.
const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
// \r?\n so a checkout with CRLF line endings still extracts the function.
const extractTabWaiter = text => /function waitForTabLoad\([\s\S]*?\r?\n\}\r?\n/u.exec(text)?.[0]
const waiterSource = extractTabWaiter(source)
assert.ok(waiterSource, 'waitForTabLoad is present in background.js')

// Timers are injected so a test can see whether the wait cleared its timer.
// They still fire for real, so the timeout path runs as in the extension.
function trackedTimers() {
  const pending = new Set()
  return {
    setTimeout(callback, ms) {
      const id = setTimeout(() => { pending.delete(id); callback() }, ms)
      pending.add(id)
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
      clearTimeout(id)
    },
    pendingCount: () => pending.size,
  }
}

function loadTabWaiter(timers = trackedTimers(), text = waiterSource) {
  const factory = new Function('setTimeout', 'clearTimeout', 'isCommittedPage', 'chrome', text + '\nreturn waitForTabLoad')
  return chrome => factory(timers.setTimeout, timers.clearTimeout, isCommittedPage, chrome)
}

// A real AbortController whose signal counts its abort listeners. Only the
// paths that do not abort can leak one: a fired once-listener is gone anyway.
function trackedAbort() {
  const controller = new AbortController()
  const listeners = new Set()
  const { signal } = controller
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  signal.addEventListener = (type, listener, options) => {
    if (type === 'abort') listeners.add(listener)
    add(type, listener, options)
  }
  signal.removeEventListener = (type, listener, options) => {
    if (type === 'abort') listeners.delete(listener)
    remove(type, listener, options)
  }
  return { controller, signal, abortListenerCount: () => listeners.size }
}

const PAGE = 'https://shop.test/'
const BLANK = { url: 'about:blank', status: 'complete' }

function fakeChrome({ probe = { url: '', pendingUrl: PAGE, status: 'loading' }, getThrows = false } = {}) {
  const updated = new Set()
  const removed = new Set()
  const chrome = {
    tabs: {
      onUpdated: {
        addListener(listener) { updated.add(listener) },
        removeListener(listener) { updated.delete(listener) },
      },
      onRemoved: {
        addListener(listener) { removed.add(listener) },
        removeListener(listener) { removed.delete(listener) },
      },
      async get() {
        if (getThrows) throw new Error('No tab with id: 42')
        return { id: 42, ...probe }
      },
    },
  }
  return {
    chrome,
    // Chrome passes the tab as it is after the change.
    emitUpdated(tabId, nextStatus, tab = { url: PAGE, status: nextStatus, title: 'Shop' }) {
      for (const listener of [...updated]) listener(tabId, { status: nextStatus }, { id: tabId, ...tab })
    },
    emitRemoved(tabId) { for (const listener of [...removed]) listener(tabId) },
    counts() { return { updated: updated.size, removed: removed.size } },
  }
}

describe('extension waitForTabLoad', () => {
  it('extracts from a CRLF checkout too', () => {
    const crlf = extractTabWaiter(source.replace(/\r?\n/gu, '\r\n'))
    assert.ok(crlf, 'waitForTabLoad extracts from CRLF source')
    assert.equal(typeof loadTabWaiter(trackedTimers(), crlf)(fakeChrome().chrome), 'function')
  })

  it('resolves with the tab at completion, ignoring other tabs and statuses', async () => {
    const fake = fakeChrome()
    const timers = trackedTimers()
    const abort = trackedAbort()
    const pending = loadTabWaiter(timers)(fake.chrome)(42, 60_000, abort.signal)
    fake.emitUpdated(42, 'loading')
    fake.emitUpdated(7, 'complete')
    fake.emitUpdated(42, 'complete')
    assert.deepEqual(await pending, { loaded: true, tab: { id: 42, url: PAGE, status: 'complete', title: 'Shop' } })
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(timers.pendingCount(), 0, 'the timeout timer is cleared')
    assert.equal(abort.abortListenerCount(), 0, 'the abort listener is removed')
  })

  it('resolves when the tab already shows a committed page before the wait starts', async () => {
    const fake = fakeChrome({ probe: { url: PAGE, status: 'complete', title: 'Shop' } })
    const timers = trackedTimers()
    const abort = trackedAbort()
    const result = await loadTabWaiter(timers)(fake.chrome)(42, 60_000, abort.signal)
    assert.equal(result.loaded, true)
    assert.equal(result.tab.url, PAGE)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(timers.pendingCount(), 0)
    assert.equal(abort.abortListenerCount(), 0)
  })

  it('does not report an initial about:blank probe as loaded', async () => {
    const fake = fakeChrome({ probe: BLANK })
    const pending = loadTabWaiter()(fake.chrome)(42, 60_000)
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(fake.counts(), { updated: 1, removed: 1 }, 'still waiting after the blank probe')
    fake.emitUpdated(42, 'complete')
    assert.equal((await pending).tab.url, PAGE)
  })

  it('ignores a complete event for about:blank, an empty URL, or a pending navigation', async () => {
    const fake = fakeChrome()
    const pending = loadTabWaiter()(fake.chrome)(42, 60_000)
    fake.emitUpdated(42, 'complete', BLANK)
    fake.emitUpdated(42, 'complete', { url: '', status: 'complete' })
    fake.emitUpdated(42, 'complete', { url: 'https://shop.test/old', pendingUrl: PAGE, status: 'complete' })
    assert.deepEqual(fake.counts(), { updated: 1, removed: 1 }, 'still waiting after uncommitted completions')
    fake.emitUpdated(42, 'complete')
    assert.equal((await pending).tab.url, PAGE)
  })

  it('resolves not loaded when the tab is removed while waiting', async () => {
    const fake = fakeChrome()
    const timers = trackedTimers()
    const abort = trackedAbort()
    const pending = loadTabWaiter(timers)(fake.chrome)(42, 60_000, abort.signal)
    fake.emitRemoved(42)
    assert.deepEqual(await pending, { loaded: false })
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(timers.pendingCount(), 0)
    assert.equal(abort.abortListenerCount(), 0)
  })

  it('resolves not loaded at the timeout and removes its listeners', async () => {
    const fake = fakeChrome()
    const abort = trackedAbort()
    assert.deepEqual(await loadTabWaiter()(fake.chrome)(42, 20, abort.signal), { loaded: false })
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(abort.abortListenerCount(), 0, 'the abort listener is removed after a timeout')
  })

  it('rejects with the abort reason on cancellation and clears its listeners and timer', async () => {
    const fake = fakeChrome()
    const timers = trackedTimers()
    const abort = trackedAbort()
    const pending = loadTabWaiter(timers)(fake.chrome)(42, 60_000, abort.signal)
    assert.equal(timers.pendingCount(), 1)
    abort.controller.abort(new Error('caller cancelled'))
    await assert.rejects(pending, /caller cancelled/u)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(timers.pendingCount(), 0, 'cancellation clears the timeout timer')
  })

  it('rejects at once when the signal is already cancelled, registering nothing', async () => {
    const fake = fakeChrome()
    const timers = trackedTimers()
    const abort = trackedAbort()
    abort.controller.abort(new Error('already cancelled'))
    await assert.rejects(loadTabWaiter(timers)(fake.chrome)(42, 1_000, abort.signal), /already cancelled/u)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(timers.pendingCount(), 0)
    assert.equal(abort.abortListenerCount(), 0)
  })

  it('resolves not loaded rather than throwing when the tab is already gone', async () => {
    const fake = fakeChrome({ getThrows: true })
    const timers = trackedTimers()
    const abort = trackedAbort()
    assert.deepEqual(await loadTabWaiter(timers)(fake.chrome)(42, 60_000, abort.signal), { loaded: false })
    assert.equal(timers.pendingCount(), 0)
    assert.equal(abort.abortListenerCount(), 0)
  })
})


describe('dsh_browser_tabs open', () => {
  let context
  const exec = () => ({ name: 'dsh_browser_tabs', callId: 'call-1', agent: { session: { header: { cwd: '/tmp' } } }, signal: new AbortController().signal })

  beforeEach(async () => {
    context = fakePluginContext({ root: '/tmp' })
    await apply(context)
  })

  afterEach(async () => {
    for (const dispose of context?.disposers ?? []) await dispose?.()
  })

  it('waits for the load by default and passes the default timeout', async () => {
    const answer = await pairAndAnswer(context, () => ({ tabId: 42, url: 'https://shop.test/login', title: 'Sign in', loaded: true }))
    const pending = context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'https://shop.test/dashboard' }, exec())
    const command = await answer()
    assert.equal(command.method, 'tabs.open')
    assert.deepEqual(command.params, { url: 'https://shop.test/dashboard', waitForLoad: true, timeoutMs: 15_000 })
    assert.deepEqual(await pending, { tabId: 42, url: 'https://shop.test/login', title: 'Sign in', loaded: true })
  })

  it('passes an explicit timeoutMs and waitForLoad: false through', async () => {
    const answer = await pairAndAnswer(context, () => ({ tabId: 43, url: 'https://shop.test', title: '', waited: false }))
    const pending = context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'https://shop.test', timeoutMs: 5_000, waitForLoad: false }, exec())
    const command = await answer()
    assert.deepEqual(command.params, { url: 'https://shop.test', waitForLoad: false, timeoutMs: 5_000 })
    assert.equal((await pending).waited, false)
  })

  it('rejects an out-of-range timeout before contacting the extension', async () => {
    const tool = context.registered.get('dsh_browser_tabs')
    await assert.rejects(tool.execute({ action: 'open', url: 'https://shop.test', timeoutMs: 0 }, exec()), /timeoutMs must be an integer between 1 and 25000/u)
    await assert.rejects(tool.execute({ action: 'open', url: 'https://shop.test', timeoutMs: 25_001 }, exec()), /timeoutMs must be an integer between 1 and 25000/u)
  })

  it('rejects waitForLoad and timeoutMs on actions that do not open a tab', async () => {
    const tool = context.registered.get('dsh_browser_tabs')
    await assert.rejects(tool.execute({ action: 'activate', tabId: 7, waitForLoad: true }, exec()), /only apply to tabs action open/u)
  })

  it('names an out-of-date extension that reports neither loaded nor waited', async () => {
    // An extension older than this plugin ignores timeoutMs and waitForLoad
    // and replies with only the tab, url, and title.
    const answer = await pairAndAnswer(context, () => ({ tabId: 44, url: 'https://shop.test/', title: 'Shop' }))
    const pending = context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'https://shop.test/' }, exec())
    await answer()
    await assert.rejects(pending, error => {
      assert.match(error.message, /^The Chrome extension is out of date/u)
      assert.match(error.message, /ignores timeoutMs and waitForLoad/u)
      assert.match(error.message, /It opened tab 44, which is still open/u)
      return true
    })
  })

  it('passes other tabs actions through without the open check', async () => {
    const answer = await pairAndAnswer(context, () => ({ tabId: 7, active: true, url: 'https://shop.test/' }))
    const pending = context.registered.get('dsh_browser_tabs').execute({ action: 'activate', tabId: 7 }, exec())
    await answer()
    assert.deepEqual(await pending, { tabId: 7, active: true, url: 'https://shop.test/' })
  })

  it('states the shared timeout limits in the description, the parameter, and the skill', async () => {
    const tool = context.registered.get('dsh_browser_tabs')
    const description = JSON.stringify(tool)
    assert.match(description, new RegExp(`default ${TABS_OPEN_TIMEOUT_MS} ms, at most ${NAVIGATION_TIMEOUT_MS}`, 'u'))
    assert.match(description, new RegExp(`from 1 to ${NAVIGATION_TIMEOUT_MS} ms\\. Defaults to ${TABS_OPEN_TIMEOUT_MS}\\.`, 'u'))
    const skill = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')
    const row = skill.split(/\r?\n/u).find(line => line.startsWith('| `dsh_browser_tabs` |'))
    const grouped = value => value.toLocaleString('en-US')
    assert.ok(row.includes(`\`timeoutMs\`, ${grouped(TABS_OPEN_TIMEOUT_MS)} by default, at most ${grouped(NAVIGATION_TIMEOUT_MS)}`), 'the skill states the shared limits')
  })
})


async function browserWorkerSource() {
  const worker = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
  return worker.slice(0, worker.indexOf('chrome.runtime.onInstalled.addListener'))
    .replace(/^import\s[\s\S]*?from\s+'[^']+'\r?\n/gmu, '')
}

// Runs tabs operations through the service worker with counting timers, so a
// test can see every chrome.tabs listener, timer, and abort listener a wait
// leaves behind. The fake tab starts loading at the requested URL; the test
// then drives its updates (redirect, completion, removal) or leaves it loading
// to exercise the timeout and cancellation paths.
async function tabsOpenWorker(filter, { removeFails = false, createdAs } = {}) {
  const listeners = { updated: new Set(), removed: new Set() }
  const created = []
  const removed = []
  const timers = trackedTimers()
  let tab
  const context = createContext({
    SENSITIVE_QUERY_KEY, AbortController, AbortSignal, URL, performance,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    DOMAIN_FILTER_KEY, compileDomainFilter, NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage,
    chrome: {
      storage: {
        onChanged: { addListener() {} },
        local: { async setAccessLevel() {}, async get() { return filter === undefined ? {} : { [DOMAIN_FILTER_KEY]: filter } } },
      },
      tabs: {
        async create({ url }) {
          // createdAs stands in for a new tab that reports its initial blank
          // document as complete before the requested navigation commits.
          tab = { id: 42, url: '', pendingUrl: url, status: 'loading', title: '', ...createdAs }
          created.push(url)
          return { ...tab }
        },
        async get() {
          if (tab === undefined) throw new Error('No tab with id: 42')
          return { ...tab }
        },
        async update(id, { url }) {
          tab = { id: 42, url: tab.url, pendingUrl: url, status: 'loading', title: tab.title }
          return { ...tab }
        },
        async reload() {},
        async remove(id) {
          if (removeFails) throw new Error('Tabs cannot be edited right now')
          removed.push(id)
          tab = undefined
        },
        onUpdated: { addListener(l) { listeners.updated.add(l) }, removeListener(l) { listeners.updated.delete(l) } },
        onRemoved: { addListener(l) { listeners.removed.add(l) }, removeListener(l) { listeners.removed.delete(l) } },
      },
    },
  })
  const run = runInContext(await browserWorkerSource() + '\n;executeBrowserOperationNow', context)
  const emit = (changeInfo, snapshot) => {
    for (const listener of [...listeners.updated]) listener(42, changeInfo, { ...snapshot })
  }
  return {
    open: (params, signal) => run('tabs.open', params, signal),
    run,
    // An existing tab for navigate and history operations.
    seed(url = 'https://shop.test/start') { tab = { id: 42, url, status: 'complete', title: 'Start' } },
    loading(url) {
      tab = { id: 42, url, status: 'loading', title: '' }
      emit({ status: 'loading', url }, tab)
    },
    // The event carries the tab as it was at completion. current, when given,
    // is what chrome.tabs.get reports afterwards (a later redirect).
    land(url, title = 'Landed', { current } = {}) {
      const completed = { id: 42, url, status: 'complete', title }
      tab = current === undefined ? completed : { id: 42, ...current }
      emit({ status: 'complete' }, completed)
    },
    completeBlank() {
      tab = { id: 42, url: 'about:blank', status: 'complete', title: '' }
      emit({ status: 'complete' }, tab)
    },
    closeByUser() {
      tab = undefined
      for (const listener of [...listeners.removed]) listener(42)
    },
    get created() { return created },
    get removed() { return removed },
    listenerCount: () => listeners.updated.size + listeners.removed.size,
    pendingTimers: timers.pendingCount,
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const WHITELIST = { mode: 'whitelist', domains: ['shop.test'] }

// Every wait must leave nothing behind, whichever way it ends.
function assertCleanedUp(worker, abort) {
  assert.equal(worker.listenerCount(), 0, 'chrome.tabs listeners are removed')
  assert.equal(worker.pendingTimers(), 0, 'timers are cleared')
  if (abort !== undefined) assert.equal(abort.abortListenerCount(), 0, 'the abort listener is removed')
}

describe('extension tabs.open with Site access', () => {
  it('reports an allowed redirect as loaded with its final URL', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const abort = trackedAbort()
    const pending = worker.open({ url: 'https://shop.test/dashboard', timeoutMs: 5_000 }, abort.signal)
    await tick()
    worker.land('https://shop.test/', 'Sign in')
    assert.deepEqual({ ...await pending }, { tabId: 42, url: 'https://shop.test/', title: 'Sign in', loaded: true })
    assertCleanedUp(worker, abort)
  })

  it('waits past the initial about:blank completion instead of failing closed on it', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const pending = worker.open({ url: 'https://shop.test/dashboard', timeoutMs: 5_000 })
    await tick()
    worker.completeBlank()
    await tick()
    assert.deepEqual(worker.removed, [], 'the blank completion neither reports nor closes the tab')
    worker.land('https://shop.test/dashboard', 'Dashboard')
    assert.deepEqual({ ...await pending }, { tabId: 42, url: 'https://shop.test/dashboard', title: 'Dashboard', loaded: true })
    assertCleanedUp(worker)
  })

  it('does not take a blank, already complete first read as the landed page', async () => {
    const worker = await tabsOpenWorker(WHITELIST, { createdAs: { url: 'about:blank', pendingUrl: undefined, status: 'complete' } })
    const pending = worker.open({ url: 'https://shop.test/dashboard', timeoutMs: 5_000 })
    await tick()
    assert.deepEqual(worker.removed, [], 'the blank first read neither reports nor closes the tab')
    worker.land('https://shop.test/dashboard', 'Dashboard')
    assert.equal((await pending).url, 'https://shop.test/dashboard')
    assertCleanedUp(worker)
  })

  it('rejects a redirect to a denied destination instead of reporting it', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const pending = worker.open({ url: 'https://shop.test/dashboard', timeoutMs: 5_000 })
    await tick()
    worker.land('https://login.other.test/', 'Other sign in')
    await assert.rejects(pending, /Blocked by the browser domain filter/u)
    assert.deepEqual(worker.removed, [42], 'the tab on the denied page is closed')
    assertCleanedUp(worker)
  })

  it('honors a short caller timeout and never reports the tab as loaded', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const abort = trackedAbort()
    const started = Date.now()
    await assert.rejects(worker.open({ url: 'https://shop.test/slow', timeoutMs: 30 }, abort.signal), /did not finish before timeout/u)
    assert.ok(Date.now() - started < 5_000)
    assert.deepEqual(worker.removed, [42], 'the unchecked tab is closed')
    assertCleanedUp(worker, abort)
  })

  it('stops waiting and clears its listeners and timer when the caller cancels during the load', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const controller = new AbortController()
    const pending = worker.open({ url: 'https://shop.test/slow', timeoutMs: 20_000 }, controller.signal)
    await tick()
    assert.equal(worker.pendingTimers(), 1)
    controller.abort(new Error('caller cancelled'))
    await assert.rejects(pending, /caller cancelled/u)
    assertCleanedUp(worker)
    assert.deepEqual(worker.removed, [42], 'a cancelled, unchecked tab is closed')
  })

  it('reports a tab the user closed instead of waiting out the timeout', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const abort = trackedAbort()
    const pending = worker.open({ url: 'https://shop.test/slow', timeoutMs: 20_000 }, abort.signal)
    await tick()
    worker.closeByUser()
    await assert.rejects(pending, /tab was closed before the page finished loading/u)
    assertCleanedUp(worker, abort)
  })

  it('says the denied tab is still open when closing it fails', async () => {
    const worker = await tabsOpenWorker(WHITELIST, { removeFails: true })
    const pending = worker.open({ url: 'https://shop.test/dashboard', timeoutMs: 5_000 })
    await tick()
    worker.land('https://login.other.test/', 'Other sign in')
    await assert.rejects(pending, error => {
      assert.match(error.message, /Blocked by the browser domain filter/u)
      assert.match(error.message, /tabId 42\) could not be closed and is still open; ask the user to close it/u)
      return true
    })
  })

  it('rejects waitForLoad: false before opening a tab', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    await assert.rejects(worker.open({ url: 'https://shop.test/', waitForLoad: false }), /waitForLoad: false is unavailable while Site access is enabled/u)
    assert.deepEqual(worker.created, [])
  })
})

describe('extension tabs.open without Site access', () => {
  it('reports the tab as it was at completion, not a later re-read', async () => {
    const worker = await tabsOpenWorker(undefined)
    const abort = trackedAbort()
    const pending = worker.open({ url: 'https://shop.test/dashboard', timeoutMs: 5_000 }, abort.signal)
    await tick()
    worker.land('https://shop.test/dashboard', 'Dashboard', { current: { url: 'https://shop.test/elsewhere', status: 'loading', title: 'Elsewhere' } })
    assert.deepEqual({ ...await pending }, { tabId: 42, url: 'https://shop.test/dashboard', title: 'Dashboard', loaded: true })
    assertCleanedUp(worker, abort)
  })

  it('waits past an about:blank completion', async () => {
    const worker = await tabsOpenWorker(undefined)
    const pending = worker.open({ url: 'https://shop.test/dashboard', timeoutMs: 5_000 })
    await tick()
    worker.completeBlank()
    await tick()
    worker.land('https://shop.test/dashboard', 'Dashboard')
    const result = await pending
    assert.equal(result.loaded, true)
    assert.equal(result.url, 'https://shop.test/dashboard')
  })

  it('reports loaded: false with the requested URL when the tab is closed first', async () => {
    const worker = await tabsOpenWorker(undefined)
    const abort = trackedAbort()
    const pending = worker.open({ url: 'https://shop.test/dashboard', timeoutMs: 20_000 }, abort.signal)
    await tick()
    worker.closeByUser()
    assert.deepEqual({ ...await pending }, { tabId: 42, url: 'https://shop.test/dashboard', title: '', loaded: false })
    assertCleanedUp(worker, abort)
  })

  it('stops waiting, clears its listeners, and names the tab it left open when the caller cancels', async () => {
    const worker = await tabsOpenWorker(undefined)
    const controller = new AbortController()
    const pending = worker.open({ url: 'https://shop.test/slow', timeoutMs: 20_000 }, controller.signal)
    await tick()
    controller.abort(new Error('caller cancelled'))
    await assert.rejects(pending, /caller cancelled\. The tab it opened \(tabId 42\) is still open/u)
    assertCleanedUp(worker)
    assert.deepEqual(worker.removed, [], 'without Site access the tab stays open')
  })

  it('reports loaded: false and the requested URL, not an empty one, when the caller timeout expires', async () => {
    const worker = await tabsOpenWorker(undefined)
    const abort = trackedAbort()
    const result = await worker.open({ url: 'https://shop.test/slow', timeoutMs: 30 }, abort.signal)
    assert.deepEqual({ ...result }, { tabId: 42, url: 'https://shop.test/slow', title: '', loaded: false })
    assertCleanedUp(worker, abort)
  })

  it('still allows waitForLoad: false, reporting the requested URL and that it did not wait', async () => {
    const worker = await tabsOpenWorker(undefined)
    const result = await worker.open({ url: 'https://shop.test/', waitForLoad: false })
    assert.deepEqual({ ...result }, { tabId: 42, url: 'https://shop.test/', title: '', waited: false })
    assert.deepEqual(worker.created, ['https://shop.test/'])
  })
})

// navigate shares navigateTabAndWait with tabs open under Site access.
describe('extension navigate wait', () => {
  async function navigating() {
    const worker = await tabsOpenWorker(undefined)
    worker.seed()
    const abort = trackedAbort()
    const pending = worker.run('page.navigate', { tabId: 42, url: 'https://shop.test/next' }, abort.signal)
    await tick()
    return { worker, abort, pending }
  }

  it('resolves on the committed page and leaves nothing behind', async () => {
    const { worker, abort, pending } = await navigating()
    worker.loading('https://shop.test/next')
    worker.land('https://shop.test/next', 'Next')
    assert.deepEqual({ ...await pending }, { tabId: 42, url: 'https://shop.test/next', title: 'Next', loaded: true })
    assertCleanedUp(worker, abort)
  })

  it('fails at once when the tab is closed and leaves nothing behind', async () => {
    const { worker, abort, pending } = await navigating()
    worker.closeByUser()
    await assert.rejects(pending, /tab was closed before the page finished loading/u)
    assertCleanedUp(worker, abort)
  })

  it('clears its listeners and timer on cancellation', async () => {
    const { worker, abort, pending } = await navigating()
    assert.equal(worker.pendingTimers(), 1)
    abort.controller.abort(new Error('caller cancelled'))
    await assert.rejects(pending, /caller cancelled/u)
    assertCleanedUp(worker)
  })
})

describe('extension history wait', () => {
  it('fails at once when the tab is closed during a reload', async () => {
    const worker = await tabsOpenWorker(undefined)
    worker.seed()
    const abort = trackedAbort()
    const pending = worker.run('page.reload', { tabId: 42 }, abort.signal)
    await tick()
    worker.closeByUser()
    await assert.rejects(pending, /tab was closed before the page finished loading/u)
    assertCleanedUp(worker, abort)
  })
})
