import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { SENSITIVE_QUERY_KEY } from '../extension/evaluation-sanitize.js'
import * as originModule from '../extension/origin.js'
const { DOMAIN_FILTER_KEY, compileDomainFilter } = originModule
import { NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage, isFailedPage } from '../extension/tab-load.js'
import { apply } from '../lib/index.js'
import { PAIRING_KEY, call, fakePluginContext, pairAndAnswer } from './helpers/plugin-harness.js'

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
  const durations = []
  return {
    setTimeout(callback, ms) {
      const id = setTimeout(() => { pending.delete(id); callback() }, ms)
      durations.push(ms)
      pending.add(id)
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
      clearTimeout(id)
    },
    pendingCount: () => pending.size,
    // Every delay requested, including cleared ones, so a test can tell which
    // bound a wait used.
    durations: () => [...durations],
  }
}

function loadTabWaiter(timers = trackedTimers(), text = waiterSource) {
  const factory = new Function('setTimeout', 'clearTimeout', 'isCommittedPage', 'isFailedPage', 'chrome', text + '\nreturn waitForTabLoad')
  return chrome => factory(timers.setTimeout, timers.clearTimeout, isCommittedPage, isFailedPage, chrome)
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

const PAGE = 'https://example.com/'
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
    fake.emitUpdated(42, 'complete', { url: 'https://example.com/old', pendingUrl: PAGE, status: 'complete' })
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

  /** Pair a fake extension, start an open, and deliver its command to the extension. */
  async function deliverOpen(signal) {
    const pairingCode = (await context.credentials.readRecord(PAIRING_KEY)).key
    const { pairToken } = await call(context, 'authorize', { pairingCode })
    const { sessionToken } = await call(context, 'connect', { pairToken })
    const pending = context.registered.get('dsh_browser_tabs').execute(
      { action: 'open', url: 'https://example.com/' },
      { ...exec(), signal },
    )
    // Observe the outcome immediately so a failure before the abort is not an
    // unhandled rejection.
    const outcome = pending.then(() => undefined, failure => failure)
    await tick()
    // One poll returns the queued command; a waiting poll is handed it directly.
    const { commands } = await call(context, 'poll', { sessionToken })
    assert.equal(commands.length, 1, 'the open reached the extension')
    return { sessionToken, commands, outcome }
  }

  it('waits for the load by default and passes the default timeout', async () => {
    const answer = await pairAndAnswer(context, () => ({ tabId: 42, url: 'https://example.com/login', title: 'Sign in', loaded: true }))
    const pending = context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'https://example.com/dashboard' }, exec())
    const command = await answer()
    assert.equal(command.method, 'tabs.open')
    assert.deepEqual(command.params, { url: 'https://example.com/dashboard', waitForLoad: true, timeoutMs: 15_000 })
    assert.deepEqual(await pending, { tabId: 42, url: 'https://example.com/login', title: 'Sign in', loaded: true })
  })

  it('passes an explicit timeoutMs and waitForLoad: false through', async () => {
    const answer = await pairAndAnswer(context, () => ({ tabId: 43, url: 'https://example.com', title: '', waited: false }))
    const pending = context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'https://example.com', timeoutMs: 5_000, waitForLoad: false }, exec())
    const command = await answer()
    assert.deepEqual(command.params, { url: 'https://example.com', waitForLoad: false, timeoutMs: 5_000 })
    assert.equal((await pending).waited, false)
  })

  it('rejects an out-of-range timeout before contacting the extension', async () => {
    const tool = context.registered.get('dsh_browser_tabs')
    await assert.rejects(tool.execute({ action: 'open', url: 'https://example.com', timeoutMs: 0 }, exec()), /timeoutMs must be an integer between 1 and 25000/u)
    await assert.rejects(tool.execute({ action: 'open', url: 'https://example.com', timeoutMs: 25_001 }, exec()), /timeoutMs must be an integer between 1 and 25000/u)
  })

  it('rejects waitForLoad and timeoutMs on actions that do not open a tab', async () => {
    const tool = context.registered.get('dsh_browser_tabs')
    await assert.rejects(tool.execute({ action: 'activate', tabId: 7, waitForLoad: true }, exec()), /only apply to tabs action open/u)
  })

  it('rejects a stray tabId on open, which would change how the call is queued', async () => {
    const tool = context.registered.get('dsh_browser_tabs')
    await assert.rejects(tool.execute({ action: 'open', url: 'https://example.com/', tabId: 7 }, exec()), /tabId does not apply to tabs action open/u)
  })

  it('names an out-of-date extension for a navigate reply with no loaded field', async () => {
    const answer = await pairAndAnswer(context, () => ({ tabId: 44, url: 'https://example.com/', title: 'Shop' }))
    const pending = context.registered.get('dsh_browser_navigate').execute({ tabId: 44, url: 'https://example.com/' }, exec())
    await answer()
    await assert.rejects(pending, /The Chrome extension is out of date/u)
  })

  it('reports a failed load when an older extension says loaded: true for the error page', async () => {
    // Every extension before the failed-load handling reports loaded: true even
    // when the tab landed on chrome-error, so the URL is what exposes it.
    const answer = await pairAndAnswer(context, () => ({ tabId: 44, url: 'chrome-error://chromewebdata/', title: '', loaded: true }))
    const pending = context.registered.get('dsh_browser_navigate').execute({ tabId: 44, url: 'https://example.com/' }, exec())
    await answer()
    const error = await pending.then(() => undefined, failure => failure)
    assert.match(error.message, /The navigation failed/u)
    assert.match(error.message, /Reload the unpacked extension/u, 'the stale-extension remedy is named')
    assert.match(error.message, /then navigate that tab again or close it/u, 'the recovery is one the agent can perform')
  })

  it('accepts a loaded: true reply from a current extension', async () => {
    const answer = await pairAndAnswer(context, () => ({ tabId: 44, url: 'https://example.com/', title: 'Shop', loaded: true }))
    const pending = context.registered.get('dsh_browser_navigate').execute({ tabId: 44, url: 'https://example.com/' }, exec())
    await answer()
    assert.deepEqual({ ...await pending }, { tabId: 44, url: 'https://example.com/', title: 'Shop', loaded: true })
  })

  it('reports a failed open when an older extension says loaded: true for the error page', async () => {
    // An extension before the failed-load handling reports an opened tab that
    // landed on chrome-error as loaded: true, so the URL is what exposes it.
    const answer = await pairAndAnswer(context, () => ({ tabId: 44, url: 'chrome-error://chromewebdata/', title: '', loaded: true }))
    const pending = context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'https://example.com/' }, exec())
    await answer()
    const error = await pending.then(() => undefined, failure => failure)
    assert.match(error.message, /The opened page failed to load/u)
    assert.match(error.message, /It opened tab 44, which is still open/u, 'the stranded tab is named')
    assert.match(error.message, /Reload the unpacked extension/u)
  })

  it('accepts the current failed-open reply with loaded: false and the error URL', async () => {
    // The current extension reports a failed load as loaded: false, so the
    // stale-shape rejection must not catch it.
    const answer = await pairAndAnswer(context, () => ({ tabId: 44, url: 'chrome-error://chromewebdata/', title: '', loaded: false }))
    const pending = context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'https://example.com/' }, exec())
    await answer()
    assert.deepEqual({ ...await pending }, { tabId: 44, url: 'chrome-error://chromewebdata/', title: '', loaded: false })
  })

  it('rejects with the cancellation error, not a tab id, when the caller cancels', async () => {
    // The plugin drops the extension's later reply once the call is cancelled,
    // so the shipped error is the cancellation error and never names the tab.
    // The description tells the model to find the tab with tabs list instead.
    const controller = new AbortController()
    const { sessionToken, commands, outcome } = await deliverOpen(controller.signal)
    controller.abort(new Error('caller cancelled'))
    const error = await outcome
    assert.match(error.message, /caller cancelled/u)
    assert.doesNotMatch(error.message, /tabId/u, 'the shipped error does not name the tab')
    // A late respond is acknowledged by the bridge, with no request left to finish.
    assert.deepEqual(await call(context, 'respond', {
      sessionToken,
      id: commands[0].id,
      ok: true,
      result: { tabId: 42, url: 'https://example.com/', title: '', loaded: false },
    }), { ok: true })
  })

  it('reports its own cancellation message when the abort reason is not an Error', async () => {
    // A plain abort()'s DOMException AbortError is an Error, so the bridge
    // forwards it. The fallback covers a non-Error reason, which is why this
    // test aborts with a string.
    const controller = new AbortController()
    const { outcome } = await deliverOpen(controller.signal)
    controller.abort('stop')
    const error = await outcome
    assert.match(error.message, /Browser operation cancelled/u)
    assert.doesNotMatch(error.message, /tabId/u)
  })

  it('rejects a stray tabId on list, which would bypass the shared queue', async () => {
    const tool = context.registered.get('dsh_browser_tabs')
    await assert.rejects(tool.execute({ action: 'list', tabId: 7 }, exec()), /tabId does not apply to tabs action list/u)
  })

  it('names an out-of-date extension that reports neither loaded nor waited', async () => {
    // An extension older than this plugin ignores timeoutMs and waitForLoad
    // and replies with only the tab, url, and title.
    const answer = await pairAndAnswer(context, () => ({ tabId: 44, url: 'https://example.com/', title: 'Shop' }))
    const pending = context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'https://example.com/' }, exec())
    await answer()
    await assert.rejects(pending, error => {
      assert.match(error.message, /^The Chrome extension is out of date/u)
      assert.match(error.message, /ignores timeoutMs and waitForLoad/u)
      assert.match(error.message, /It opened tab 44, which is still open/u)
      return true
    })
  })

  it('passes other tabs actions through without the open check', async () => {
    const answer = await pairAndAnswer(context, () => ({ tabId: 7, active: true, url: 'https://example.com/' }))
    const pending = context.registered.get('dsh_browser_tabs').execute({ action: 'activate', tabId: 7 }, exec())
    await answer()
    assert.deepEqual(await pending, { tabId: 7, active: true, url: 'https://example.com/' })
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
async function tabsOpenWorker(filter, { removeFails = false, createdAs, updateAs } = {}) {
  const listeners = { updated: new Set(), removed: new Set() }
  const guardListeners = { committed: new Set(), history: new Set(), fragment: new Set() }
  const guardAdds = { committed: 0, history: 0, fragment: 0 }
  const created = []
  const removed = []
  const timers = trackedTimers()
  let tab
  const context = createContext({
    SENSITIVE_QUERY_KEY, AbortController, AbortSignal, URL, performance,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    DOMAIN_FILTER_KEY, compileDomainFilter, NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage, isFailedPage,
    ...originModule,
    chrome: {
      storage: {
        onChanged: { addListener() {} },
        local: { async setAccessLevel() {}, async get() { return filter === undefined ? {} : { [DOMAIN_FILTER_KEY]: filter } } },
      },
      // Site access wraps tab-scoped commands in withDomainTabAccess, which
      // subscribes to webNavigation. Each event has its own set, so a test can
      // tell whether all three listeners were removed.
      webNavigation: {
        onCommitted: { addListener(listener) { guardAdds.committed += 1; guardListeners.committed.add(listener) }, removeListener(listener) { guardListeners.committed.delete(listener) } },
        onHistoryStateUpdated: { addListener(listener) { guardAdds.history += 1; guardListeners.history.add(listener) }, removeListener(listener) { guardListeners.history.delete(listener) } },
        onReferenceFragmentUpdated: { addListener(listener) { guardAdds.fragment += 1; guardListeners.fragment.add(listener) }, removeListener(listener) { guardListeners.fragment.delete(listener) } },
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
        async update(id, { url }) {          // updateAs stands in for a fast navigation that finished before
          // tabs.update resolved, so no loading event was observed.
          if (updateAs !== undefined) {
            tab = { id: 42, ...updateAs }
            return { ...tab }
          }
          tab = { id: 42, url: tab.url, pendingUrl: url, status: 'loading', title: tab.title }
          return { ...tab }
        },
        async reload() {},
        async query() { return tab === undefined ? [] : [{ ...tab }] },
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
    seed(url = 'https://example.com/start') { tab = { id: 42, url, status: 'complete', title: 'Start' } },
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
    timerDurations: timers.durations,
    guardListenerAdds: () => ({ ...guardAdds }),
    guardEmit: (event, payload) => {
      for (const listener of [...(guardListeners[event] ?? [])]) listener(payload)
    },
    guardListenerCounts: () => ({
      committed: guardListeners.committed.size,
      history: guardListeners.history.size,
      fragment: guardListeners.fragment.size,
    }),
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const WHITELIST = { mode: 'whitelist', domains: ['example.com'] }
// Headroom for the two timeout tests, which wait out this bound in real time. A
// reviewer flagged a loaded runner as a timing risk at 50 ms; the 0 ms tick
// orders the state setup before any timer callback, so that risk is theoretical,
// but a generous bound costs about a second in total and removes the question.
const TIMEOUT_TEST_MS = 500

// Every wait must leave nothing behind, whichever way it ends.
function assertCleanedUp(worker, abort) {
  assert.equal(worker.listenerCount(), 0, 'chrome.tabs listeners are removed')
  assert.equal(worker.pendingTimers(), 0, 'timers are cleared')
  if (abort !== undefined) assert.equal(abort.abortListenerCount(), 0, 'the abort listener is removed')
}

describe('extension tabs.open with Site access', () => {
  it('settles on a new tab that already completed at its landing URL', async () => {
    // The alreadyOpening branch accepts a committed page even when its URL is
    // not the requested one, because a new tab's first committed page is the
    // navigation's result. Without it this waits out the 5 s timeout passed here.
    const worker = await tabsOpenWorker(WHITELIST, {
      createdAs: { url: 'https://example.com/landed', status: 'complete', title: 'Landed', pendingUrl: undefined },
    })
    const started = Date.now()
    const result = await worker.open({ url: 'https://example.com/redirect-me', timeoutMs: 5_000 })
    assert.deepEqual({ ...result }, { tabId: 42, url: 'https://example.com/landed', title: 'Landed', loaded: true })
    assert.ok(Date.now() - started < 1_000, 'a complete new tab settles without waiting for the timeout')
    assertCleanedUp(worker)
  })

  it('reports an allowed redirect as loaded with its final URL', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const abort = trackedAbort()
    const pending = worker.open({ url: 'https://example.com/dashboard', timeoutMs: 5_000 }, abort.signal)
    await tick()
    worker.land('https://example.com/', 'Sign in')
    assert.deepEqual({ ...await pending }, { tabId: 42, url: 'https://example.com/', title: 'Sign in', loaded: true })
    assertCleanedUp(worker, abort)
  })

  it('waits past the initial about:blank completion instead of failing closed on it', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const pending = worker.open({ url: 'https://example.com/dashboard', timeoutMs: 5_000 })
    await tick()
    worker.completeBlank()
    await tick()
    assert.deepEqual(worker.removed, [], 'the blank completion neither reports nor closes the tab')
    worker.land('https://example.com/dashboard', 'Dashboard')
    assert.deepEqual({ ...await pending }, { tabId: 42, url: 'https://example.com/dashboard', title: 'Dashboard', loaded: true })
    assertCleanedUp(worker)
  })

  it('does not take a blank, already complete first read as the landed page', async () => {
    const worker = await tabsOpenWorker(WHITELIST, { createdAs: { url: 'about:blank', pendingUrl: undefined, status: 'complete' } })
    const pending = worker.open({ url: 'https://example.com/dashboard', timeoutMs: 5_000 })
    await tick()
    assert.deepEqual(worker.removed, [], 'the blank first read neither reports nor closes the tab')
    worker.land('https://example.com/dashboard', 'Dashboard')
    assert.equal((await pending).url, 'https://example.com/dashboard')
    assertCleanedUp(worker)
  })

  it('rejects a redirect to a denied destination instead of reporting it', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const pending = worker.open({ url: 'https://example.com/dashboard', timeoutMs: 5_000 })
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
    await assert.rejects(worker.open({ url: 'https://example.com/slow', timeoutMs: 30 }, abort.signal), /did not finish before timeout/u)
    assert.ok(Date.now() - started < 5_000)
    assert.deepEqual(worker.removed, [42], 'the unchecked tab is closed')
    assertCleanedUp(worker, abort)
  })

  it('stops waiting and clears its listeners and timer when the caller cancels during the load', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const controller = new AbortController()
    const pending = worker.open({ url: 'https://example.com/slow', timeoutMs: 20_000 }, controller.signal)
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
    const pending = worker.open({ url: 'https://example.com/slow', timeoutMs: 20_000 }, abort.signal)
    await tick()
    worker.closeByUser()
    await assert.rejects(pending, /tab was closed before the page finished loading/u)
    assertCleanedUp(worker, abort)
  })

  it('says the denied tab is still open when closing it fails', async () => {
    const worker = await tabsOpenWorker(WHITELIST, { removeFails: true })
    const pending = worker.open({ url: 'https://example.com/dashboard', timeoutMs: 5_000 })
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
    await assert.rejects(worker.open({ url: 'https://example.com/', waitForLoad: false }), /waitForLoad: false is unavailable while Site access is enabled/u)
    assert.deepEqual(worker.created, [])
  })
})

describe('extension tabs.open without Site access', () => {
  it('reports the tab as it was at completion, not a later re-read', async () => {
    const worker = await tabsOpenWorker(undefined)
    const abort = trackedAbort()
    const pending = worker.open({ url: 'https://example.com/dashboard', timeoutMs: 5_000 }, abort.signal)
    await tick()
    worker.land('https://example.com/dashboard', 'Dashboard', { current: { url: 'https://example.com/elsewhere', status: 'loading', title: 'Elsewhere' } })
    assert.deepEqual({ ...await pending }, { tabId: 42, url: 'https://example.com/dashboard', title: 'Dashboard', loaded: true })
    assertCleanedUp(worker, abort)
  })

  it('waits past an about:blank completion', async () => {
    const worker = await tabsOpenWorker(undefined)
    const pending = worker.open({ url: 'https://example.com/dashboard', timeoutMs: 5_000 })
    await tick()
    worker.completeBlank()
    await tick()
    worker.land('https://example.com/dashboard', 'Dashboard')
    const result = await pending
    assert.equal(result.loaded, true)
    assert.equal(result.url, 'https://example.com/dashboard')
  })

  it('reports loaded: false with the requested URL when the tab is closed first', async () => {
    const worker = await tabsOpenWorker(undefined)
    const abort = trackedAbort()
    const started = Date.now()
    const pending = worker.open({ url: 'https://example.com/dashboard', timeoutMs: 20_000 }, abort.signal)
    await tick()
    worker.closeByUser()
    assert.deepEqual({ ...await pending }, { tabId: 42, url: 'https://example.com/dashboard', title: '', loaded: false })
    // A closed tab is terminal: without the onRemoved handling this settles
    // only when the 20 s timer fires, so the elapsed check is what pins it.
    assert.ok(Date.now() - started < 1_000, 'a closed tab settles without waiting for the timeout')
    assertCleanedUp(worker, abort)
  })

  it('stops waiting, clears its listeners, and names the tab it left open when the caller cancels', async () => {
    const worker = await tabsOpenWorker(undefined)
    const controller = new AbortController()
    const pending = worker.open({ url: 'https://example.com/slow', timeoutMs: 20_000 }, controller.signal)
    await tick()
    controller.abort(new Error('caller cancelled'))
    await assert.rejects(pending, /caller cancelled\. The tab it opened \(tabId 42\) is still open/u)
    assertCleanedUp(worker)
    assert.deepEqual(worker.removed, [], 'without Site access the tab stays open')
  })

  it('reports loaded: false and the requested URL, not an empty one, when the caller timeout expires', async () => {
    const worker = await tabsOpenWorker(undefined)
    const abort = trackedAbort()
    const result = await worker.open({ url: 'https://example.com/slow', timeoutMs: 30 }, abort.signal)
    assert.deepEqual({ ...result }, { tabId: 42, url: 'https://example.com/slow', title: '', loaded: false })
    assertCleanedUp(worker, abort)
  })

  it('reports the tab URL at the timeout, which may be a redirect target', async () => {
    const worker = await tabsOpenWorker(undefined)
    const pending = worker.open({ url: 'https://example.com/start', timeoutMs: TIMEOUT_TEST_MS })
    await tick()
    worker.loading('https://example.com/redirected')
    const result = await pending
    assert.equal(result.loaded, false)
    assert.equal(result.url, 'https://example.com/redirected', 'the timeout reply carries the tab URL, not the requested one')
    assertCleanedUp(worker)
  })

  it('reports a chrome-error URL when the tab shows the error document at the timeout', async () => {
    // The verify cell says the timeout re-read can show Chrome's error document,
    // so a timeout reply is not guaranteed to carry a non-error URL.
    const worker = await tabsOpenWorker(undefined)
    const pending = worker.open({ url: 'https://example.com/start', timeoutMs: TIMEOUT_TEST_MS })
    await tick()
    worker.loading('chrome-error://chromewebdata/')
    const result = await pending
    assert.equal(result.loaded, false)
    assert.equal(result.url, 'chrome-error://chromewebdata/', 'the timeout re-read can show the error document')
    assertCleanedUp(worker)
  })

  it('still allows waitForLoad: false, reporting the requested URL and that it did not wait', async () => {
    const worker = await tabsOpenWorker(undefined)
    const result = await worker.open({ url: 'https://example.com/', waitForLoad: false })
    assert.deepEqual({ ...result }, { tabId: 42, url: 'https://example.com/', title: '', waited: false })
    assert.deepEqual(worker.created, ['https://example.com/'])
  })

  it('reports loaded: false with the chrome-error URL when the load fails', async () => {
    const worker = await tabsOpenWorker(undefined)
    const started = Date.now()
    const pending = worker.open({ url: 'https://example.com/dashboard', timeoutMs: 5_000 })
    await tick()
    worker.land('chrome-error://chromewebdata/', '')
    const result = await pending
    assert.deepEqual({ ...result }, { tabId: 42, url: 'chrome-error://chromewebdata/', title: '', loaded: false })
    assert.ok(Date.now() - started < 1_000, 'a failed load settles without waiting for the timeout')
    assertCleanedUp(worker)
  })
})

// navigate shares navigateTabAndWait with tabs open under Site access.
describe('extension navigate wait', () => {
  async function navigating() {
    const worker = await tabsOpenWorker(undefined)
    worker.seed()
    const abort = trackedAbort()
    const pending = worker.run('page.navigate', { tabId: 42, url: 'https://example.com/next' }, abort.signal)
    await tick()
    return { worker, abort, pending }
  }

  it('resolves on the committed page and leaves nothing behind', async () => {
    const { worker, abort, pending } = await navigating()
    worker.loading('https://example.com/next')
    worker.land('https://example.com/next', 'Next')
    assert.deepEqual({ ...await pending }, { tabId: 42, url: 'https://example.com/next', title: 'Next', loaded: true })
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

  it('returns at once with the error document when the navigation fails', async () => {
    const { worker, abort, pending } = await navigating()
    worker.loading('chrome-error://chromewebdata/')
    worker.land('chrome-error://chromewebdata/', '')
    // The error document is a finished navigation, not a timeout.
    await assert.rejects(pending, /The navigation failed/u)
    assertCleanedUp(worker, abort)
    assert.ok(worker.timerDurations().includes(NAVIGATION_TIMEOUT_MS))
  })

  it('returns at once when a fast navigation already failed before tabs.update resolved', async () => {
    const worker = await tabsOpenWorker(undefined, {
      updateAs: { url: 'chrome-error://chromewebdata/', status: 'complete', title: '' },
    })
    worker.seed()
    const started = Date.now()
    await assert.rejects(worker.run('page.navigate', { tabId: 42, url: 'https://example.com/next' }), /The navigation failed/u)
    assert.ok(Date.now() - started < 1_000, 'the failed navigation settles without waiting for the timeout')
    assertCleanedUp(worker)
  })

  it('does not report an older complete page when tabs.update resolves fast', async () => {
    // A fast read that still shows a different complete page is not the
    // navigated page; the waiter must keep waiting for the requested URL.
    const worker = await tabsOpenWorker(undefined, {
      updateAs: { url: 'https://example.com/old', status: 'complete', title: 'Old' },
    })
    worker.seed()
    const pending = worker.run('page.navigate', { tabId: 42, url: 'https://example.com/next' })
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await tick()
    assert.equal(settled, false, 'a different complete page is not the navigated page')
    worker.loading('https://example.com/next')
    worker.land('https://example.com/next', 'Next')
    assert.equal((await pending).url, 'https://example.com/next')
    assertCleanedUp(worker)
  })

  it('names a failed load rather than a blocked destination under Site access', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    worker.seed()
    const pending = worker.run('page.navigate', { tabId: 42, url: 'https://example.com/next' })
    await tick()
    worker.loading('chrome-error://chromewebdata/')
    worker.land('chrome-error://chromewebdata/', '')
    const error = await pending.catch(rejection => rejection)
    assert.match(error.message, /The navigation failed/u)
    assert.doesNotMatch(error.message, /Blocked by the browser domain filter/u)
    assertCleanedUp(worker)
  })
})

describe('extension failed navigation under Site access', () => {
  // Leaves tab 42 stranded on Chrome's error document after a failed navigate.
  async function stranded() {
    const worker = await tabsOpenWorker(WHITELIST)
    worker.seed()
    const pending = worker.run('page.navigate', { tabId: 42, url: 'https://example.com/next' })
    await tick()
    worker.loading('chrome-error://chromewebdata/')
    worker.land('chrome-error://chromewebdata/', '')
    const error = await pending.catch(rejection => rejection)
    assert.match(error.message, /The navigation failed/u)
    return worker
  }

  it('refuses later calls on the stranded error tab, including close', async () => {
    const worker = await stranded()
    // One guarded call has finished: it subscribed each of the three events
    // once and removed them all again. Checked here, before the later calls,
    // so the claim is per call rather than an aggregate.
    assert.deepEqual(worker.guardListenerAdds(), { committed: 1, history: 1, fragment: 1 }, 'a guarded call subscribes all three events once')
    assert.deepEqual(worker.guardListenerCounts(), { committed: 0, history: 0, fragment: 0 }, 'and removes them again')
    // The documented consequence: the agent can neither navigate nor close it,
    // and tabs list hides it.
    await assert.rejects(worker.run('page.navigate', { tabId: 42, url: 'https://example.com/other' }), /Blocked by the browser domain filter/u)
    await assert.rejects(worker.run('tabs.close', { tabId: 42 }), /Blocked by the browser domain filter/u)
    assert.deepEqual((await worker.run('tabs.list', {})).tabs, [], 'the stranded tab is hidden from the list')
    assert.equal(worker.listenerCount(), 0)
    assert.deepEqual(worker.guardListenerCounts(), { committed: 0, history: 0, fragment: 0 }, 'the guard removes all three webNavigation listeners')
  })

  it('lets the agent recover the tab without Site access', async () => {
    const worker = await tabsOpenWorker(undefined)
    worker.seed()
    const pending = worker.run('page.navigate', { tabId: 42, url: 'https://example.com/next' })
    await tick()
    worker.loading('chrome-error://chromewebdata/')
    worker.land('chrome-error://chromewebdata/', '')
    await assert.rejects(pending, /The navigation failed/u)
    // Without Site access there is no guard, so both documented recoveries work.
    const again = worker.run('page.navigate', { tabId: 42, url: 'https://example.com/recovered' })
    await tick()
    worker.loading('https://example.com/recovered')
    worker.land('https://example.com/recovered', 'Recovered')
    assert.equal((await again).url, 'https://example.com/recovered')
    const closed = await worker.run('tabs.close', { tabId: 42 })
    assert.deepEqual({ ...closed }, { tabId: 42, closed: true })
    assert.deepEqual(worker.removed, [42])
  })

  it('names the failed load rather than a blocked destination in blacklist mode', async () => {
    const worker = await tabsOpenWorker({ mode: 'blacklist', domains: ['blocked.test'] })
    worker.seed()
    const pending = worker.run('page.navigate', { tabId: 42, url: 'https://example.com/next' })
    await tick()
    worker.loading('chrome-error://chromewebdata/')
    worker.land('chrome-error://chromewebdata/', '')
    const error = await pending.catch(rejection => rejection)
    assert.match(error.message, /The navigation failed/u)
    assert.doesNotMatch(error.message, /Blocked by the browser domain filter/u)
  })
})

describe('extension site-access guard', () => {
  it('aborts a pending command when a denied page commits in the tab', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    worker.seed()
    const pending = worker.run('page.navigate', { tabId: 42, url: 'https://example.com/next' })
    await tick()
    // A cross-document navigation commits to a denied host while the command
    // is pending; the guard must abort it, not just watch for completion.
    worker.guardEmit('committed', { tabId: 42, frameId: 0, url: 'https://denied.test/', documentLifecycle: 'active' })
    // Race a short timer so a lost abort fails here in a second with a clear
    // message, instead of surfacing as the 25 s navigation timeout.
    const outcome = await Promise.race([
      pending.then(() => 'resolved', error => error),
      new Promise(resolve => setTimeout(() => resolve('still-pending'), 1_000)),
    ])
    assert.notEqual(outcome, 'still-pending', 'the guard aborts the pending command instead of waiting out the navigation timeout')
    assert.match(outcome.message, /Blocked by the browser domain filter/u)
    assert.deepEqual(worker.guardListenerCounts(), { committed: 0, history: 0, fragment: 0 })
  })

  it('ignores unrelated navigation events while a command is pending', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    worker.seed()
    const pending = worker.run('page.navigate', { tabId: 42, url: 'https://example.com/next' })
    await tick()
    // Another tab, a subframe, a non-active lifecycle, and an allowed URL must
    // all be ignored: aborting any of them would break ordinary commands.
    worker.guardEmit('committed', { tabId: 99, frameId: 0, url: 'https://denied.test/', documentLifecycle: 'active' })
    worker.guardEmit('committed', { tabId: 42, frameId: 3, url: 'https://denied.test/', documentLifecycle: 'active' })
    worker.guardEmit('committed', { tabId: 42, frameId: 0, url: 'https://denied.test/', documentLifecycle: 'prerender' })
    worker.guardEmit('committed', { tabId: 42, frameId: 0, url: 'https://example.com/next', documentLifecycle: 'active' })
    await tick()
    assert.equal(worker.pendingTimers(), 1, 'the command is still waiting')
    worker.loading('https://example.com/next')
    worker.land('https://example.com/next', 'Next')
    assert.equal((await pending).url, 'https://example.com/next')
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

describe('extension committed-page guard', () => {
  it('settles at once as not loaded when the navigation fails with an error document', async () => {
    const fake = fakeChrome()
    const timers = trackedTimers()
    const started = Date.now()
    const pending = loadTabWaiter(timers)(fake.chrome)(42, 5_000)
    fake.emitUpdated(42, 'complete', { url: 'chrome-error://chromewebdata/', status: 'complete' })
    assert.deepEqual(await pending, { loaded: false })
    // Without the terminal error-page handling this resolves only when the
    // 5 s timer fires, so the elapsed check is what pins the fix.
    assert.ok(Date.now() - started < 1_000, 'it settles without waiting for the timeout')
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(timers.pendingCount(), 0, 'the error document settles before the timeout')
  })

  it('does not accept an error document as an already-complete first read', async () => {
    const fake = fakeChrome({ probe: { url: 'chrome-error://chromewebdata/', status: 'complete' } })
    const timers = trackedTimers()
    const started = Date.now()
    assert.deepEqual(await loadTabWaiter(timers)(fake.chrome)(42, 5_000), { loaded: false })
    assert.ok(Date.now() - started < 1_000, 'it settles without waiting for the timeout')
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(timers.pendingCount(), 0)
  })

  it('rejects an error document as a committed page on its own', () => {
    // The predicate's own error-page rule, independent of the waiters that also
    // check isFailedPage first.
    assert.equal(isCommittedPage({ url: 'chrome-error://chromewebdata/', status: 'complete' }), false)
    assert.equal(isCommittedPage({ url: 'https://example.com/', status: 'complete' }), true)
  })
})

describe('extension tabs.open from an older plugin', () => {
  it('returns the old shape immediately without Site access', async () => {
    const worker = await tabsOpenWorker(undefined)
    const result = await worker.open({ url: 'https://example.com/dashboard' })
    assert.deepEqual({ ...result }, { tabId: 42, url: 'https://example.com/dashboard', title: '' })
    assert.equal('loaded' in result, false, 'a legacy reply has no loaded field')
    assert.equal('waited' in result, false, 'a legacy reply has no waited field')
    assert.deepEqual(worker.created, ['https://example.com/dashboard'])
    assert.equal(worker.listenerCount(), 0, 'a legacy open registers no listener')
    assert.equal(worker.pendingTimers(), 0, 'a legacy open leaves no timer')
    assert.deepEqual(worker.timerDurations(), [], 'a legacy open without Site access starts no wait')
  })

  it('still checks the destination under Site access and returns the old shape', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const abort = trackedAbort()
    const pending = worker.open({ url: 'https://example.com/dashboard' }, abort.signal)
    await tick()
    worker.land('https://example.com/', 'Sign in')
    const result = await pending
    assert.deepEqual({ ...result }, { tabId: 42, url: 'https://example.com/', title: 'Sign in' })
    assert.equal('loaded' in result, false)
    assertCleanedUp(worker, abort)
    assert.ok(worker.timerDurations().includes(NAVIGATION_TIMEOUT_MS), 'a legacy open keeps the old 25 s bound')
  })

  it('rejects a denied destination for a legacy caller and closes the tab', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const abort = trackedAbort()
    const pending = worker.open({ url: 'https://example.com/dashboard' }, abort.signal)
    await tick()
    worker.land('https://denied.test/', 'Blocked')
    await assert.rejects(pending, /Blocked by the browser domain filter/u)
    assert.deepEqual(worker.removed, [42], 'the unvetted tab is closed')
    assertCleanedUp(worker, abort)
  })

  it('treats an error document as a finished legacy open under Site access', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const pending = worker.open({ url: 'https://example.com/dashboard' })
    await tick()
    worker.land('chrome-error://chromewebdata/', 'Error')
    // A failed load is reported as such, not as a blocked destination, and the
    // tab it opened is closed.
    await assert.rejects(pending, /The opened page failed to load/u)
    assert.deepEqual(worker.removed, [42])
  })

  it('fails at once when a new tab already shows the error document', async () => {
    const worker = await tabsOpenWorker(WHITELIST, {
      createdAs: { url: 'chrome-error://chromewebdata/', pendingUrl: '', status: 'complete', title: '' },
    })
    const started = Date.now()
    await assert.rejects(worker.open({ url: 'https://example.com/dashboard' }), /The opened page failed to load/u)
    assert.ok(Date.now() - started < 1_000, 'it does not wait for the timeout')
    assert.deepEqual(worker.removed, [42])
  })
})

describe('extension tabs.open argument checks', () => {
  it('rejects an out-of-range timeoutMs instead of silently defaulting', async () => {
    const worker = await tabsOpenWorker(undefined)
    await assert.rejects(worker.open({ url: 'https://example.com/', timeoutMs: 0 }), /timeoutMs must be an integer between 1 and 25000/u)
    await assert.rejects(worker.open({ url: 'https://example.com/', timeoutMs: 25_001 }), /timeoutMs must be an integer between 1 and 25000/u)
    await assert.rejects(worker.open({ url: 'https://example.com/', timeoutMs: '5000' }), /timeoutMs must be an integer between 1 and 25000/u)
    assert.deepEqual(worker.created, [], 'no tab is created for an invalid timeout')
    assert.equal(worker.pendingTimers(), 0)
  })
})

describe('tabs open documentation', () => {
  it('states the contracts and queue ownership on both tool descriptions and both skill rows', async () => {
    const context = fakePluginContext({ root: '/tmp' })
    await apply(context)
    try {
      const tabs = JSON.stringify(context.registered.get('dsh_browser_tabs'))
      const navigate = JSON.stringify(context.registered.get('dsh_browser_navigate'))
      assert.match(tabs, /The list action and a second open share one queue/u)
      assert.match(tabs, /activate and close are queued per tab/u)
      assert.doesNotMatch(tabs, /Tabs actions share one queue/u)
      assert.match(tabs, /snapshot taken at completion/u)
      // The failed-navigation outcome, in both modes, including the kept-URL
      // case that cannot be detected.
      assert.match(tabs, /loaded: false with the chrome-error URL/u)
      assert.match(tabs, /the failed load cannot be detected from the reply and open can return loaded: true carrying that URL/u)
      assert.match(tabs, /the load fails with Chrome showing its error document/u)
      assert.match(tabs, /When Chrome keeps the requested URL on a failed load, that failure cannot be detected/u)
      // The waitForLoad parameter text, which an earlier round left unasserted.
      assert.match(tabs, /For action open: wait for the page to finish loading and return the URL and title at completion/u)
      assert.match(tabs, /timeoutMs/u)
      // The model-facing tabs description, not only the skill: this is the
      // surface the model reads first, so it is asserted directly.
      assert.match(tabs, /it rejects waitForLoad: false before creating a tab/u)
      assert.match(tabs, /the tab is closed before it finishes/u)
      assert.match(tabs, /A tab it had already opened is closed\. When that close fails the error says the tab is still open, but a cancelled call reports the cancellation error instead, so treat the tab as possibly still open/u)
      assert.match(tabs, /a cancelled open leaves the tab open and rejects with a cancellation error, so use tabs list to find it/u)
      assert.doesNotMatch(tabs, /names its tabId in the error/u, 'the cancellation error does not name the tab')
      assert.match(tabs, /When Chrome keeps the requested URL on a failed load, that failure cannot be detected and open returns loaded: true carrying the URL/u)
      assert.doesNotMatch(tabs, /it then closes the tab it opened/u, 'the overbroad close claim is gone from the description')
      assert.doesNotMatch(tabs, /a failed navigation is reported as a load failure/u, 'the overbroad tabs failure claim is gone')
      assert.doesNotMatch(tabs, /compare the returned URL with the one requested before treating the page as landed/u, 'the unworkable comparison advice is gone from the description')
      // The navigate description matches the shipped behaviour: the call fails
      // on an exposed error document, the stranded tab is recoverable without
      // Site access and refused with it, and the kept-URL case is undetectable.
      assert.match(navigate, /the call fails with an error naming the failed load and the tab stays on that page/u)
      assert.match(navigate, /Without Site access, recover by navigating that tab again or closing it/u)
      assert.match(navigate, /With Site access enabled the domain filter refuses navigate and close on that page, and tabs list hides it, so ask the user to navigate or close it in Chrome/u)
      assert.match(navigate, /the failed load cannot be detected from the reply; read the page if the result matters/u)
      assert.doesNotMatch(navigate, /Without Site access it returns the error document/u)
      assert.doesNotMatch(navigate, /neither navigate nor close/u, 'the unconditional recovery claim is gone')
      assert.doesNotMatch(navigate, /until it navigates somewhere allowed or is closed/u, 'the unreachable recovery wording is gone')
      assert.doesNotMatch(navigate, /tab-scoped calls/u, 'the universal guard claim is gone')
      assert.doesNotMatch(navigate, /compare the returned URL with the one requested/u, 'the unworkable comparison advice is gone from navigate')
      const skill = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')
      const tabsRow = skill.split(/\r?\n/u).find(line => line.startsWith('| `dsh_browser_tabs` |'))
      const navigateRow = skill.split(/\r?\n/u).find(line => line.startsWith('| `dsh_browser_navigate` |'))
      assert.ok(tabsRow, 'the skill has a tabs row')
      assert.ok(navigateRow, 'the skill has a navigate row')
      // The queue sentence lives in its own bullet, not in the table rows.
      assert.ok(skill.includes('The `list` action and a second `open` share one queue'), 'the skill states the shared queue without a fragment')
      assert.ok(skill.includes('`activate` and `close` are queued per tab'), 'the skill states the per-tab queue')
      // Row-scoped, so another row cannot satisfy the assertion.
      assert.match(tabsRow, /the load fails with Chrome showing its error document/u)
      assert.match(tabsRow, /rejects `waitForLoad: false` before creating a tab/u)
      assert.match(tabsRow, /the tab is closed before it finishes/u)
      assert.match(tabsRow, /A tab it had already opened is closed\. When that close fails the error says the tab is still open, but a cancelled call reports the cancellation error instead, so treat the tab as possibly still open/u)
      assert.match(tabsRow, /a cancelled `open` leaves the tab open and rejects with a cancellation error, so use `tabs list` to find it/u)
      assert.doesNotMatch(tabsRow, /names its `tabId` in the error/u, 'the skill does not claim the tab is named')
      assert.match(tabsRow, /When Chrome keeps the requested URL on a failed load, `open` returns `loaded: true` carrying that URL/u)
      assert.match(tabsRow, /A failed load returns `loaded: false` with the `chrome-error` URL when Chrome exposes it/u)
      assert.match(tabsRow, /Without Site access, a timeout returns `loaded: false` with whatever URL the tab shows then, which may be a redirect target, or the requested URL when it shows none/u)
      assert.match(tabsRow, /a closed tab returns the requested URL/u, 'the skill separates a closed tab from a timeout URL')
      assert.match(tabsRow, /That re-read can also show Chrome's error document, so use `loaded: false` as the signal that the load did not finish/u)
      assert.match(tabsRow, /With Site access enabled both cases reject instead of returning/u, 'the skill qualifies the timeout and closed tab by mode')
      assert.doesNotMatch(tabsRow, /only the failed load carries/u, 'the how-to cell does not make the false exclusive claim')
      assert.match(tabsRow, /the reply URL differs by cause, as the verify column notes/u, 'the how-to cell points at the verify column for the URL')
      assert.match(tabsRow, /when Chrome keeps the requested URL the reply can look loaded/u)
      assert.match(tabsRow, /closing the tab it had opened or saying that the tab is still open when that close fails/u)
      assert.doesNotMatch(tabsRow, /it then closes the tab it opened/u, 'the overbroad close claim is gone')
      assert.doesNotMatch(tabsRow, /compare the returned URL with the one requested before treating the page as landed/u, 'the unworkable comparison advice is gone')
      assert.match(navigateRow, /the call fails with an error naming the failed load/u)
      assert.match(navigateRow, /Without Site access, recover by navigating that tab again or closing it/u)
      assert.match(navigateRow, /the domain filter refuses navigate and close on that page, and `tabs list` hides it, so ask the user/u)
      assert.match(navigateRow, /If Chrome keeps the requested URL, the failed load cannot be detected from the reply/u)
      assert.doesNotMatch(navigateRow, /tab-scoped calls/u, 'the skill drops the universal guard claim')
      assert.doesNotMatch(navigateRow, /compare the returned URL with the one requested/u, 'the skill drops the unworkable comparison advice')
      assert.equal(skill.includes('All `dsh_browser_tabs` actions share one queue'), false, 'the skill drops the false claim')
      assert.equal(skill.includes('Without Site access it returns the error document'), false, 'the skill drops the old navigate promise')
      assert.equal(skill.includes('until it navigates somewhere allowed or is closed'), false, 'the skill drops the unreachable recovery wording')
      assert.equal(skill.includes('the agent can then neither navigate nor close that tab'), false, 'the skill drops the unconditional recovery claim')
      assert.equal(skill.includes('a failed navigation is reported as a load failure'), false, 'the skill drops the overbroad tabs failure claim')
    } finally {
      for (const dispose of context.disposers ?? []) await dispose?.()
    }
  })
})