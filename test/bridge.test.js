import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { SENSITIVE_EXACT_QUERY_KEY, SENSITIVE_QUERY_KEY, redactSensitiveText } from '../extension/evaluation-sanitize.js'
import {
  DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, NOTE_CONTEXT_MATCHING_KEY, compileDomainFilter,
  createDshOriginBlocker, isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isDshAuthCookieName,
  isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin, parseDomainFilterEntries,
} from '../extension/origin.js'
import { NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage, isFailedPage } from '../extension/tab-load.js'
import { BrowserExtensionBridge } from '../lib/bridge.js'
import { apply } from '../lib/index.js'

const EXTENSION_ORIGIN = 'chrome-extension://' + 'a'.repeat(32)
const PAIRING_KEY = 'dsh-plugin-chrome-controller/pairing-code'
const TRUSTED_HOST = 'dsh.example.ts.net'

/** Minimal plugin context: captures routes and models DSH's /api Host fence. */
/**
 * DSH 0.2.3's fence: one isTrustedRequest() that accepts the bind/trusted Hosts
 * and then requires the Origin to be that same authority. A chrome-extension
 * Origin can never satisfy the second half, which is why the bridge offers it
 * only the Host.
 */
function trustedRequestFence({ trustedHosts = [TRUSTED_HOST] } = {}) {
  return {
    isTrustedRequest(request) {
      const host = request.headers?.host
      if (typeof host !== 'string' || host === '') return false
      const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/iu.test(host)
      if (!loopback && !trustedHosts.includes(host)) return false
      const origin = request.headers?.origin
      if (origin === undefined) return true
      try { return new URL(origin).host === host } catch { return false }
    },
  }
}

function fakeContext({ bindHost = '127.0.0.1', rejection, connection = {
  requestRejection: rejection ?? (request => {
    const host = request.headers.host
    if (host === TRUSTED_HOST || host === 'localhost:3080' || host === '127.0.0.1:3080') return 401
    return 403
  }),
} } = {}) {
  const routes = new Map()
  const fetchRoutes = new Map()
  const records = new Map()
  const handlers = new Map()
  const context = {
    routes,
    fetchRoutes,
    webServer: {
      host: bindHost,
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    connection: {
      fetch: {
        register(route) {
          fetchRoutes.set(route.path, route.fetch)
          return () => fetchRoutes.delete(route.path)
        },
      },
      ...connection,
    },
    credentials: {
      async readRecord(key) { return records.get(key) },
      async modifyRecord(key, update) {
        const next = await update(records.get(key))
        if (next !== undefined) records.set(key, next)
        return records.get(key)
      },
    },
    handlers,
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
      return () => handlers.delete(event)
    },
    effect: () => {},
  }
  return context
}

/** Drive one extension route with a fake node:http exchange. */
async function call(context, path, { method = 'POST', host = TRUSTED_HOST, origin = EXTENSION_ORIGIN, remoteAddress = '100.64.0.7', body } = {}) {
  const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  request.method = method
  request.headers = { host, ...(origin === null ? {} : { origin }) }
  request.socket = { remoteAddress }
  let status
  let headers = {}
  let text = ''
  const listeners = new Map()
  const response = {
    destroyed: false,
    writeHead(code, values) { status = code; headers = values ?? {} },
    end(chunk) { if (chunk !== undefined) text += String(chunk) },
    once(event, listener) { listeners.set(event, listener) },
    removeListener(event) { listeners.delete(event) },
  }
  const handler = context.routes.get('/dsh-browser-extension/' + path)
  assert.ok(handler, 'route ' + path + ' is registered')
  await handler(request, response)
  return { status, headers, json: text === '' ? undefined : JSON.parse(text) }
}

async function pairingCode(context) {
  return (await context.credentials.readRecord(PAIRING_KEY)).key
}

async function connect(context, options = {}) {
  const code = await pairingCode(context)
  const authorized = await call(context, 'authorize', { ...options, body: { pairingCode: code } })
  assert.equal(authorized.status, 200)
  const connected = await call(context, 'connect', { ...options, body: { pairToken: authorized.json.pairToken } })
  assert.equal(connected.status, 200)
  return connected.json.sessionToken
}

describe('BrowserExtensionBridge authority admission', () => {
  let bridge
  afterEach(async () => { await bridge?.close(); bridge = undefined })

  it('keeps loopback pairing working', async () => {
    const context = fakeContext({ rejection: () => 403 })
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    const loopback = { host: '127.0.0.1:3080', remoteAddress: '127.0.0.1' }
    const preflight = await call(context, 'authorize', { ...loopback, method: 'OPTIONS' })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers['access-control-allow-origin'], EXTENSION_ORIGIN)
    await connect(context, loopback)
  })

  it('accepts a Host that DSH Web trusts from a remote peer and completes a command round trip', async () => {
    const context = fakeContext()
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 5000 })
    assert.equal((await call(context, 'authorize', { method: 'OPTIONS' })).status, 204)
    const sessionToken = await connect(context)
    const result = bridge.request('tabs.list', { a: 1 })
    const polled = await call(context, 'poll', { body: { sessionToken } })
    assert.equal(polled.status, 200)
    assert.equal(polled.json.commands.length, 1)
    const [command] = polled.json.commands
    assert.equal(command.method, 'tabs.list')
    const responded = await call(context, 'respond', { body: { sessionToken, id: command.id, ok: true, result: { tabs: [] } } })
    assert.equal(responded.status, 200)
    assert.deepEqual(await result, { tabs: [] })
  })

  it('rejects a Host that DSH Web does not trust', async () => {
    const context = fakeContext()
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    assert.equal((await call(context, 'authorize', { method: 'OPTIONS', host: 'evil.example' })).status, 403)
    const code = await pairingCode(context)
    const denied = await call(context, 'authorize', { host: 'evil.example', body: { pairingCode: code } })
    assert.equal(denied.status, 403)
    assert.equal(denied.headers['access-control-allow-origin'], undefined)
  })

  it('admits a trusted Host through the DSH 0.2.3 isTrustedRequest fence', async () => {
    const context = fakeContext({ connection: trustedRequestFence() })
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 5000 })
    assert.equal((await call(context, 'authorize', { method: 'OPTIONS' })).status, 204)
    const sessionToken = await connect(context)
    const result = bridge.request('tabs.list', {})
    const polled = await call(context, 'poll', { body: { sessionToken } })
    assert.equal(polled.status, 200)
    await call(context, 'respond', { body: { sessionToken, id: polled.json.commands[0].id, ok: true, result: { tabs: [] } } })
    assert.deepEqual(await result, { tabs: [] })
  })

  it('rejects an untrusted Host through the DSH 0.2.3 fence', async () => {
    const context = fakeContext({ connection: trustedRequestFence() })
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    assert.equal((await call(context, 'authorize', { method: 'OPTIONS', host: 'evil.example' })).status, 403)
    const denied = await call(context, 'authorize', { host: 'evil.example', body: { pairingCode: await pairingCode(context) } })
    assert.equal(denied.status, 403)
    assert.equal(denied.headers['access-control-allow-origin'], undefined)
  })

  it('offers the DSH 0.2.3 fence only the Host header, never the extension Origin', async () => {
    const seen = []
    const context = fakeContext({
      connection: {
        isTrustedRequest(request) {
          seen.push({ ...request.headers })
          return true
        },
      },
    })
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    assert.equal((await call(context, 'authorize', { method: 'OPTIONS' })).status, 204)
    assert.deepEqual(seen, [{ host: TRUSTED_HOST }])
  })

  it('refuses a remote Host when the connection service exposes no fence', async () => {
    const context = fakeContext({ connection: {} })
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    const denied = await call(context, 'authorize', { body: { pairingCode: await pairingCode(context) } })
    assert.equal(denied.status, 403)
    assert.equal((await call(context, 'authorize', { method: 'OPTIONS', host: '127.0.0.1:3080', remoteAddress: '127.0.0.1' })).status, 204)
  })

  it('rejects a trusted Host when the Origin is not a Chrome extension', async () => {
    const context = fakeContext()
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    const code = await pairingCode(context)
    for (const origin of ['https://evil.example', null]) {
      const denied = await call(context, 'authorize', { origin, body: { pairingCode: code } })
      assert.equal(denied.status, 403)
    }
  })

  it('still rejects a loopback Host from a remote peer when DSH Web does not trust it', async () => {
    const context = fakeContext({ rejection: () => 403 })
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    const denied = await call(context, 'authorize', { method: 'OPTIONS', host: '127.0.0.1:3080', remoteAddress: '172.19.0.9' })
    assert.equal(denied.status, 403)
  })

  it('lets the webserver/authorize hook admit only trusted extension requests', async () => {
    const context = fakeContext()
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    const [hook] = context.handlers.get('webserver/authorize')
    const request = ({ host = TRUSTED_HOST, origin = EXTENSION_ORIGIN, method = 'POST', pathname = '/dsh-browser-extension/connect', remoteAddress = '100.64.0.7' } = {}) => ({
      transport: 'http', method, url: { pathname }, headers: { host, origin }, socket: { remoteAddress },
    })
    assert.deepEqual(hook(request(), 'anonymous'), { kind: 'allow' })
    assert.deepEqual(hook(request({ method: 'OPTIONS' }), 'anonymous'), { kind: 'allow' })
    assert.deepEqual(hook(request({ host: '127.0.0.1:3080', remoteAddress: '127.0.0.1' }), 'anonymous'), { kind: 'allow' })
    assert.equal(hook(request({ host: 'evil.example' }), 'anonymous'), undefined)
    assert.equal(hook(request({ origin: 'https://evil.example' }), 'anonymous'), undefined)
    assert.equal(hook(request({ pathname: '/api/other' }), 'anonymous'), undefined)
    assert.equal(hook(request({ method: 'GET' }), 'anonymous'), undefined)
    assert.equal(hook(request(), 'session'), undefined)
    await bridge.close()
    assert.equal(hook(request(), 'anonymous'), undefined)
  })

  it('preflights, admits and rejects on every extension route', async () => {
    const context = fakeContext()
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    const sessionToken = await connect(context)
    for (const path of ['authorize', 'connect', 'poll', 'respond', 'disconnect']) {
      assert.equal((await call(context, path, { method: 'OPTIONS' })).status, 204, path + ' preflight')
      assert.equal((await call(context, path, { method: 'OPTIONS', host: 'evil.example' })).status, 403, path + ' untrusted preflight')
      assert.equal((await call(context, path, { host: 'evil.example', body: {} })).status, 403, path + ' untrusted host')
      assert.equal((await call(context, path, { origin: 'https://evil.example', body: {} })).status, 403, path + ' web origin')
      assert.equal((await call(context, path, { method: 'GET' })).status, 405, path + ' method')
    }
    const disconnected = await call(context, 'disconnect', { body: { sessionToken } })
    assert.equal(disconnected.status, 200)
    assert.equal((await call(context, 'poll', { body: { sessionToken } })).status, 401)
  })

  it('fails closed when the Host fence throws', async () => {
    const context = fakeContext({ rejection: () => { throw new Error('boom') } })
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    assert.equal((await call(context, 'authorize', { method: 'OPTIONS' })).status, 403)
  })

  it('fails closed on an unexpected fence status', async () => {
    for (const status of [400, 429, 500]) {
      const context = fakeContext({ rejection: () => status })
      const local = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
      const result = await call(context, 'authorize', { method: 'OPTIONS' })
      await local.close()
      assert.equal(result.status, 403, `status ${status}`)
    }
  })

  it('starts when DSH Web binds an address other than 127.0.0.1', async () => {
    const context = fakeContext({ bindHost: '172.19.0.4' })
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    assert.ok(context.routes.has('/dsh-browser-extension/connect'))
  })
})

it('lets a change wait reach its extension deadline and honors harness cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const context = fakeContext()
  const tools = new Map()
  context.tools = { register(tool) { tools.set(tool.name, tool) } }
  context.systemPrompt = { section() {}, getSectionOrder: () => 0 }
  context.skills = { register() {} }
  context.effect = factory => t.after(factory())

  await apply(context)
  const sessionToken = await connect(context)
  const waitForChange = tools.get('dsh_browser_wait_for_change')
  const args = { tabId: 42, selector: '#status' }
  const result = waitForChange.execute(args, { signal: new AbortController().signal }).catch(error => error)
  const firstPoll = await call(context, 'poll', { body: { sessionToken } })
  const [command] = firstPoll.json.commands
  assert.equal(command.method, 'page.waitForChange')
  assert.equal(command.params.timeoutMs, 600_000)

  t.mock.timers.tick(600_000)
  const message = 'Timed out waiting for the selected element to change'
  await call(context, 'respond', {
    body: { sessionToken, id: command.id, ok: false, error: { message } },
  })
  assert.equal((await result).message, message)

  const controller = new AbortController()
  const pending = waitForChange.execute({ ...args, timeoutMs: 45_000 }, { signal: controller.signal })
  const secondPoll = await call(context, 'poll', { body: { sessionToken } })
  const [shortWait] = secondPoll.json.commands
  assert.equal(shortWait.params.timeoutMs, 45_000)

  t.mock.timers.tick(5_000)
  controller.abort(new Error('Harness deadline reached'))
  await assert.rejects(pending, { message: 'Harness deadline reached' })
  const cancelled = await call(context, 'poll', { body: { sessionToken } })
  assert.deepEqual(cancelled.json.cancelled, [shortWait.id])
})

async function mountBrowserTools(t, ask) {
  const context = fakeContext()
  const tools = new Map()
  context.tools = { register(tool) { tools.set(tool.name, tool) } }
  context.systemPrompt = { section() {}, getSectionOrder: () => 0 }
  context.skills = { register() {} }
  context.get = key => key === 'userQuestions' && ask ? { ask } : undefined
  context.effect = factory => t.after(factory())
  await apply(context)
  const sessionToken = await connect(context)
  const controller = new AbortController()
  t.after(() => controller.abort())
  return {
    run(name, args) { return tools.get('dsh_browser_' + name).execute(args, { agent: {}, signal: controller.signal }) },
    async receive(method) {
      const response = await call(context, 'poll', { body: { sessionToken } })
      const [command] = response.json.commands
      assert.equal(command.method, method)
      return command
    },
    async respond(command, result) {
      await call(context, 'respond', { body: { sessionToken, id: command.id, ok: true, result } })
    },
  }
}

it('asks the user when a click opens a dialog and responds while the tab queue is held', { timeout: 2_000 }, async t => {
  const asked = Promise.withResolvers()
  const answered = Promise.withResolvers()
  const plugin = await mountBrowserTools(t, request => {
    asked.resolve(request.questions[0])
    return answered.promise
  })
  const result = plugin.run('click', { tabId: 42, selector: '#save' })
  const click = await plugin.receive('page.click')
  await plugin.respond(click, { blockedByDialog: 'dialog-1' })

  const inspect = await plugin.receive('page.dialogInspect')
  assert.deepEqual(inspect.params, { tabId: 42, dialogId: 'dialog-1' })
  await plugin.respond(inspect, {
    status: 'open',
    dialog: { id: 'dialog-1', type: 'confirm', origin: 'https://example.com', message: 'Save [draft](https://example.com)?' },
  })
  const question = await asked.promise
  assert.equal(question.id, 'dialog-1')
  assert.deepEqual(question.options.map(option => option.label), ['Cancel', 'Confirm'])
  assert.ok(question.detail.includes('\\[draft\\]'))
  answered.resolve({ answers: [{ id: question.id, selected: ['Confirm'] }] })

  const reply = await plugin.receive('page.dialogRespond')
  assert.deepEqual(reply.params, { tabId: 42, dialogId: 'dialog-1', accept: true })
  await plugin.respond(reply, { status: 'accepted' })
  assert.deepEqual(await result, {
    tabId: 42, status: 'dialog_handled', resolution: 'accepted', dialogType: 'confirm', origin: 'https://example.com', interrupted: true,
  })
})

it('takes explicit prompt text from the user and leaves ambiguous answers open', { timeout: 2_000 }, async t => {
  let answer
  const plugin = await mountBrowserTools(t, async () => ({ answers: [answer] }))
  for (const type of ['confirm', 'prompt']) {
    const dialog = { id: 'dialog-' + type, type, origin: 'https://example.com', message: 'Enter or confirm the name' }
    answer = { id: dialog.id, selected: [], custom: 'Draft A' }

    const result = plugin.run('handle_dialog', { tabId: 42 })
    const inspect = await plugin.receive('page.dialogInspect')
    await plugin.respond(inspect, { status: 'open', dialog })
    if (type === 'confirm') {
      assert.equal((await result).status, 'dialog_pending')
      continue
    }

    const reply = await plugin.receive('page.dialogRespond')
    assert.deepEqual(reply.params, { tabId: 42, dialogId: dialog.id, accept: true, promptText: 'Draft A' })
    await plugin.respond(reply, { status: 'closed' })
    assert.equal((await result).status, 'dialog_closed')
  }
})

async function browserWorkerSource() {
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
  return source.slice(0, source.indexOf('chrome.runtime.onInstalled.addListener'))
    .replace(/^import .*\r?$/gmu, '')
}

describe('extension site access rules', () => {
  it('keeps exact URL text and matches scheme, port, path, query, and fragment', () => {
    const root = 'http://127.0.0.1:3080/'
    const search = 'HTTPS://Example.TEST:443/orders?state=Open#Results'
    const domains = parseDomainFilterEntries('  ' + root + '\r\n\n' + search + '\n' + root)
    assert.deepEqual(domains, [root, search])
    const matches = [root, 'https://example.test/orders?state=Open#Results']
    const misses = [
      'https://127.0.0.1:3080/', 'http://127.0.0.1:3081/', root + 'settings',
      root + '?view=all', root + '#home', 'https://example.test/Orders?state=Open#Results',
      'https://example.test/orders?state=open#Results', 'https://example.test/orders?state=Open#results',
    ]
    for (const mode of ['blacklist', 'whitelist']) {
      const policy = compileDomainFilter({ mode, domains })
      for (const url of matches) assert.equal(policy.allows(url), mode === 'whitelist', url)
      for (const url of misses) assert.equal(policy.allows(url), mode === 'blacklist', url)
    }
  })

  it('applies wildcards within their URL scope', () => {
    const local = 'http://127.0.0.1:3080/*'
    const reports = '*://*.example.test:*/reports/*/summary?format=*#done'
    const domains = parseDomainFilterEntries(local + '\n' + reports + '\n*.docs.test')
    assert.deepEqual(domains, [local, reports, '*.docs.test'])
    const { allows } = compileDomainFilter({ mode: 'whitelist', domains })
    for (const url of [
      'http://127.0.0.1:3080/', 'http://127.0.0.1:3080/settings?tab=site#rules',
      'http://team.example.test/reports/may/summary?format=csv#done',
      'https://a.b.example.test:9443/reports/may/detail/summary?format=pdf#done',
      'https://team.docs.test:8443/manual',
    ]) assert.equal(allows(url), true, url)
    for (const url of [
      'http://127.0.0.1:3081/settings', 'https://127.0.0.1:3080/settings',
      'https://example.test/reports/may/summary?format=csv#done',
      'https://team.example.test.evil.test/reports/may/summary?format=csv#done',
      'https://team.example.test/reports/may/summary?format=csv#pending',
      'https://docs.test/manual',
    ]) assert.equal(allows(url), false, url)
  })

  it('preserves saved hostname rules and rejects invalid patterns before use', () => {
    const { allows } = compileDomainFilter({ mode: 'blacklist', domains: ['example.test', '[::1]'] })
    for (const url of ['http://example.test:8080/path', 'https://a.example.test/', 'http://[::1]:3080/']) {
      assert.equal(allows(url), false, url)
    }
    assert.equal(allows('https://notexample.test/'), true)
    assert.equal(allows('chrome://settings/'), false)
    assert.equal(compileDomainFilter().allows('chrome://settings/'), true)
    for (const invalid of ['ftp://example.test/', 'http://user@example.test/', 'https:///example.test/',
      'https://example.*/*', 'https://example.test:65536/*', 'https://example.test/my page']) {
      assert.throws(() => parseDomainFilterEntries('example.test\n' + invalid), /line 2/u)
      assert.throws(() => compileDomainFilter({ mode: 'blacklist', domains: ['example.test', invalid] }), /filter is invalid/u)
    }
  })
})

it('enforces saved URL rules on tab access and same-document navigation', { timeout: 2_000 }, async () => {
  const url = 'http://127.0.0.1:4080/'
  const denied = url + 'account'
  const stored = { mode: 'whitelist', domains: [url] }
  const tab = { id: 42, url }
  const otherTab = { id: 43, url: denied }
  const navigation = Object.fromEntries(['onCommitted', 'onHistoryStateUpdated', 'onReferenceFragmentUpdated'].map(name => {
    const listeners = new Set()
    return [name, {
      listeners,
      addListener(listener) { listeners.add(listener) },
      removeListener(listener) { listeners.delete(listener) },
      emit(details) { for (const listener of listeners) listener(details) },
    }]
  }))
  const context = createContext({
    SENSITIVE_QUERY_KEY, SENSITIVE_EXACT_QUERY_KEY, redactSensitiveText,
    AbortController, AbortSignal, URL,
    DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshOriginBlocker, isDshAuthCookieName,
    isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin,
    NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage, isFailedPage,
    chrome: {
      storage: {
        onChanged: { addListener() {} },
        local: { async setAccessLevel() {}, async get() { return { [DOMAIN_FILTER_KEY]: stored } } },
      },
      tabs: { async query() { return [tab, otherTab] }, async get(id) { return id === 42 ? tab : otherTab } },
      webNavigation: navigation,
    },
  })
  const worker = await browserWorkerSource()
  const [run, guard] = runInContext(worker + '\n;[executeBrowserOperationNow, withDomainTabAccess]', context)
  assert.deepEqual(Array.from((await run('tabs.list', {})).tabs, entry => entry.tabId), [42])
  await assert.rejects(run('tabs.open', { url: denied }), /blocked by the browser domain filter/iu)
  await assert.rejects(run('page.navigate', { tabId: 42, url: denied }), /blocked by the browser domain filter/iu)
  await assert.rejects(run('page.wait', { tabId: 43, durationMs: 0 }), /blocked by the browser domain filter/iu)

  const policy = compileDomainFilter(stored)
  for (const [event, destination] of [[navigation.onHistoryStateUpdated, denied], [navigation.onReferenceFragmentUpdated, url + '#account']]) {
    const started = Promise.withResolvers()
    const running = guard(tab.id, policy, undefined, signal => new Promise((resolve, reject) => {
      started.resolve(signal)
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    const signal = await started.promise
    event.emit({ tabId: tab.id, frameId: 1, url: destination })
    assert.equal(signal.aborted, false)
    event.emit({ tabId: tab.id, frameId: 0, url: destination })
    await assert.rejects(running, /blocked by the browser domain filter/iu)
    assert.ok(Object.values(navigation).every(item => item.listeners.size === 0))
  }
})

it('unblocks a suspended Chrome command without running the rest of its sequence', { timeout: 2_000 }, async () => {
  const worker = await browserWorkerSource()
  const calls = []
  const suspended = Promise.withResolvers()
  let pendingHandler
  let domainPolicy
  const url = 'https://example.com/form?private=1'
  const context = createContext({
    SENSITIVE_QUERY_KEY, SENSITIVE_EXACT_QUERY_KEY, redactSensitiveText,
    AbortController, AbortSignal, URL, crypto, performance, setTimeout, clearTimeout,
    DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshOriginBlocker, isDshAuthCookieName,
    isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin,
    NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage, isFailedPage,
    chrome: {
      storage: {
        onChanged: { addListener() {} },
        local: { async setAccessLevel() {}, async get() { return { [DOMAIN_FILTER_KEY]: domainPolicy } } },
      },
      tabs: { async get() { return { url } } },
      webNavigation: {
        onCommitted: { addListener() {}, removeListener() {} },
        onHistoryStateUpdated: { addListener() {}, removeListener() {} },
        onReferenceFragmentUpdated: { addListener() {}, removeListener() {} },
      },
      debugger: {
        async attach() {},
        async sendCommand(target, method, params) {
          calls.push({ method, params })
          if (method === 'Page.enable') return {}
          if (method === 'Page.handleJavaScriptDialog') {
            pendingHandler = undefined
            browserEvent(target, 'Page.javascriptDialogClosed', { userInput: 'ignored' })
            suspended.resolve({ result: { value: params.accept } })
            return {}
          }
          if (params.expression === 'confirm("Save?")') {
            pendingHandler = target
            browserEvent(target, 'Page.javascriptDialogOpening', { type: 'confirm', url, message: 'Save?' })
            return suspended.promise
          }
          return { result: { value: { width: 800, height: 600 } } }
        },
      },
    },
  })
  const [run, browserEvent] = runInContext(worker + '\nactiveSession = { origin: "https://dsh.example", sessionToken: "test" }\n'
    + ';[executeBrowserOperation, onBrowserDialogEvent]', context)
  const attempt = await run('page.sequence', {
    tabId: 42,
    steps: [
      { action: 'evaluate', method: 'page.evaluate', params: { tabId: 42, expression: 'confirm("Save?")' } },
      { action: 'evaluate', method: 'page.evaluate', params: { tabId: 42, expression: 'nextStep()' } },
    ],
  })
  const first = await run('page.dialogInspect', { tabId: 42, dialogId: attempt.blockedByDialog })
  assert.equal(first.dialog.origin, 'https://example.com')
  assert.equal(first.dialog.message, 'Save?')
  assert.equal(calls[0].method, 'Page.enable')
  assert.equal((await run('page.wait', { tabId: 43, durationMs: 0 })).waitedMs, 0)

  const target = pendingHandler
  browserEvent(target, 'Page.javascriptDialogClosed', {})
  browserEvent(target, 'Page.javascriptDialogOpening', { type: 'beforeunload', url, message: '' })
  const newer = await run('page.dialogInspect', { tabId: 42 })
  assert.notEqual(newer.dialog.id, first.dialog.id)
  assert.equal((await run('page.dialogRespond', { tabId: 42, dialogId: first.dialog.id, accept: true })).status, 'closed')

  domainPolicy = { mode: 'whitelist', domains: ['other.example'] }
  await assert.rejects(run('page.dialogRespond', { tabId: 42, dialogId: newer.dialog.id, accept: true }), /domain filter/u)
  domainPolicy = undefined
  assert.equal((await run('page.dialogRespond', { tabId: 42, dialogId: newer.dialog.id, accept: false })).status, 'dismissed')

  assert.equal((await run('page.wait', { tabId: 42, durationMs: 0 })).waitedMs, 0)
  assert.equal(calls.filter(call => call.method === 'Page.handleJavaScriptDialog').length, 1)
  assert.equal(calls.filter(call => call.params?.expression === 'confirm("Save?")').length, 1)
  assert.equal(calls.some(call => call.params?.expression === 'nextStep()'), false)
})

it('routes custom dropdown search through the regular select and sequence tools', { timeout: 2_000 }, async t => {
  const plugin = await mountBrowserTools(t)
  const input = { tabId: 42, selector: '#country', label: 'Canada', search: 'Can' }
  const direct = plugin.run('select', input)
  const select = await plugin.receive('page.selectOption')
  assert.deepEqual(select.params, input)
  const selection = { selected: [{ label: 'Canada' }], verified: true }
  await plugin.respond(select, selection)
  assert.deepEqual(await direct, selection)

  const { tabId, ...fields } = input
  const pending = plugin.run('sequence', { tabId, steps: [{ action: 'select', ...fields }] })
  const sequence = await plugin.receive('page.sequence')
  assert.deepEqual(sequence.params.steps, [{ action: 'select', method: 'page.selectOption', params: input }])
  await plugin.respond(sequence, { ok: true })
  assert.deepEqual(await pending, { ok: true })
  await assert.rejects(plugin.run('select', { ...input, search: 'Can\n' }), /single-line/u)
})

/** Minimal page and debugger for exercising real injected functions and pointer input. */
async function dropdownFixture({ searchable = false, replaceOnHover = false, commit = true, native = false, duplicate = false, disabled = false } = {}) {
  const nodes = new Map()
  const clicks = []
  let now = 0
  const document = {
    activeElement: null,
    getElementById: id => nodes.get(id) ?? null,
    elementFromPoint(x) {
      return [...nodes.values()].find(element => element.x === x && element.checkVisibility()) ?? null
    },
  }

  class Element {
    constructor(id, tag, x, attributes, label = '') {
      Object.assign(this, { id, tag, x, attributes, label, isConnected: true, children: [], parent: null })
      nodes.set(id, this)
    }
    get textContent() { return this.label }
    get innerText() { return this.label }
    getAttribute(name) { return this.attributes[name] ?? null }
    getRootNode() { return document }
    matches(selector) {
      return selector.split(',').some(item => {
        const query = item.trim()
        if (query === ':disabled') return this.disabled === true
        const tag = /^[a-z]+/u.exec(query)?.[0]
        return (!tag || tag === this.tag) && [...query.matchAll(/\[([-\w]+)(?:="?([^"\]]+)"?)?\]/gu)]
          .every(([, attr, value]) => value === undefined ? this.getAttribute(attr) !== null : this.getAttribute(attr) === value)
      })
    }
    closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector) ?? null }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector),
      ])
    }
    contains(node) { return this === node || this.children.some(child => child.contains(node)) }
    checkVisibility() { return this.isConnected && !this.closest('[hidden]') }
    getBoundingClientRect() { return { left: this.x - 2, right: this.x + 2, top: 8, bottom: 12, width: 4, height: 4 } }
    scrollIntoView() {}
    focus() { document.activeElement = this }
    select() { this.replaceText = true }
    dispatchEvent() {}
  }

  class Input extends Element {}
  class Select extends Element {
    get selectedOptions() { return [this.options[this.selectedIndex]] }
  }
  const Control = native ? Select : searchable ? Input : Element
  const control = new Control('country', searchable ? 'input' : 'button', 20, {
    role: 'combobox', 'aria-controls': 'country-list', 'aria-expanded': 'false',
  }, 'Select country')
  control.options = [{ label: 'Canada', value: 'ca' }]
  if (searchable) Object.assign(control, { type: 'text', value: '' })
  const list = new Element('country-list', 'ul', 0, { role: 'listbox', hidden: '' })
  const option = new Element('target', 'li', 40, { role: 'option', ...(disabled ? { 'aria-disabled': 'true' } : {}) }, 'Canada')
  option.parent = list
  list.children = [option]
  const otherList = new Element('other-list', 'ul', 0, { role: 'listbox' })
  const sameLabel = new Element('other-option', 'li', 60, { role: 'option' }, 'Canada')
  sameLabel.parent = duplicate ? list : otherList
  sameLabel.parent.children.push(sameLabel)
  if (searchable) option.attributes.hidden = ''

  const context = createContext({
    SENSITIVE_QUERY_KEY, SENSITIVE_EXACT_QUERY_KEY, redactSensitiveText,
    AbortController, AbortSignal, URL, crypto, performance, clearTimeout, Event,
    Date: class extends Date { static now() { return now } },
    setTimeout(callback, ms) { return setTimeout(() => { now += ms; callback() }, 0) },
    document, window: { innerWidth: 800, innerHeight: 600 },
    HTMLInputElement: Input, HTMLSelectElement: Select, HTMLTextAreaElement: class {},
    ShadowRoot: class {}, getComputedStyle: () => ({ pointerEvents: 'auto' }),
    DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshOriginBlocker, isDshAuthCookieName,
    isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin,
    NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage, isFailedPage,
    chrome: {
      storage: { onChanged: { addListener() {} }, local: { async setAccessLevel() {}, async get() { return {} } } },
      tabs: { async get() { return { id: 42, url: 'https://example.test/' } } },
      webNavigation: {
        onCommitted: { addListener() {}, removeListener() {} },
        onHistoryStateUpdated: { addListener() {}, removeListener() {} },
        onReferenceFragmentUpdated: { addListener() {}, removeListener() {} },
      },
      debugger: {
        async sendCommand(_target, method, params) {
          switch (method) {
            case 'DOM.getDocument': return { root: { nodeId: 1 } }
            case 'DOM.querySelectorAll': return { nodeIds: [2] }
            case 'DOM.resolveNode': return { object: { objectId: params.nodeId === 2 ? 'country' : 'target' } }
            case 'DOM.requestNode': return { nodeId: params.objectId === 'country' ? 2 : 3 }
            case 'DOM.getBoxModel': {
              const x = params.nodeId === 2 ? 20 : 40
              return { model: { content: [x - 2, 8, x + 2, 8, x + 2, 12, x - 2, 12] } }
            }
            case 'Runtime.callFunctionOn': {
              const fn = runInContext('(' + params.functionDeclaration + ')', context)
              const args = params.arguments.map(arg => arg.objectId ? nodes.get(arg.objectId) : arg.value ?? undefined)
              const value = fn.apply(nodes.get(params.objectId), args)
              return { result: !params.returnByValue && value instanceof Element ? { objectId: value.id } : { value } }
            }
            case 'Input.dispatchMouseEvent':
              if (replaceOnHover && params.type === 'mouseMoved' && params.x === 40) option.label = 'Mexico'
              if (params.type === 'mouseReleased') {
                clicks.push(params.x)
                if (params.x === 20) {
                  delete list.attributes.hidden
                  control.attributes['aria-expanded'] = 'true'
                }
                if (params.x === 40) {
                  list.attributes.hidden = ''
                  control.attributes['aria-expanded'] = 'false'
                  if (commit === 'aria') option.attributes['aria-selected'] = 'true'
                  else if (commit) {
                    if (searchable) control.value = option.label
                    else control.label = option.label
                  }
                }
              }
              return {}
            case 'Input.dispatchKeyEvent':
              if (params.type === 'char') {
                assert.equal(document.activeElement, control)
                control.value = (control.replaceText ? '' : control.value) + params.text
                control.replaceText = false
                if ('Canada'.startsWith(control.value)) delete option.attributes.hidden
              }
              return {}
            case 'Runtime.releaseObjectGroup': return {}
            default: throw new Error('Unexpected debugger command ' + method)
          }
        },
      },
    },
  })
  const worker = await browserWorkerSource()
  const run = runInContext(worker + '\nactiveDebuggerTargets.set(42, { tabId: 42 })\n;executeBrowserOperation', context)
  return {
    clicks,
    select: (params = {}) => run('page.selectOption', { tabId: 42, selector: '#country', label: 'Canada', ...params }),
  }
}

it('clicks the exact option in the linked listbox and reads back the selected label', async () => {
  const dropdown = await dropdownFixture()
  const result = await dropdown.select()
  assert.equal(result.selected[0].label, 'Canada')
  assert.equal(result.verified, true)
  assert.equal(result.verification, 'displayed-label')
  assert.deepEqual(dropdown.clicks, [20, 40])

  const ariaOnly = await dropdownFixture({ commit: 'aria' })
  assert.equal((await ariaOnly.select()).verification, 'aria-selected')
})

it('filters an editable dropdown and distinguishes search text from a committed value', async () => {
  const dropdown = await dropdownFixture({ searchable: true })
  assert.equal((await dropdown.select({ search: 'Can' })).selected[0].label, 'Canada')

  const ignoredClick = await dropdownFixture({ searchable: true, commit: false })
  await assert.rejects(ignoredClick.select({ search: 'Canada' }), /could not be verified/u)
  assert.deepEqual(ignoredClick.clicks, [20, 40])
})

it('skips option clicks when the target changes, is disabled, or is ambiguous', async () => {
  const cases = [
    [{ replaceOnHover: true }, /changed before the click/u],
    [{ disabled: true }, /matching option is disabled/u],
    [{ duplicate: true }, /More than one visible option/u],
  ]
  for (const [settings, error] of cases) {
    const dropdown = await dropdownFixture(settings)
    await assert.rejects(dropdown.select(), error)
    assert.deepEqual(dropdown.clicks, [20])
  }
})

it('keeps the native select result shape and value', async () => {
  const dropdown = await dropdownFixture({ native: true })
  const result = await dropdown.select({ label: undefined, value: 'ca' })
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    tabId: 42, selector: '#country', selected: [{ label: 'Canada', value: 'ca' }],
  })
  assert.deepEqual(dropdown.clicks, [])
})

it('passes paginated extraction arguments through the browser tool registry', { timeout: 2_000 }, async t => {
  const plugin = await mountBrowserTools(t)
  const input = { tabId: 42, tableSelector: '#invoices', nextSelector: '#next', columns: ['Total', 'Invoice'], format: 'csv' }
  const pending = plugin.run('extract_paginated_table', input)
  const command = await plugin.receive('page.extractPaginatedTable')
  assert.deepEqual(command.params, { ...input, maxPages: 5 })
  const result = { pagesRead: 1, headers: input.columns, csv: 'Total,Invoice\r\n8.00,INV-1', stopReason: 'next_disabled' }
  await plugin.respond(command, result)
  assert.deepEqual(await pending, result)
  await assert.rejects(plugin.run('extract_paginated_table', { ...input, maxPages: 21 }), /between 1 and 20/u)
})

/** Runs the browser worker against a table that can change after a Next click. */
async function paginationFixture(pages, { links = false, stall = false, replaceNext = false, offsite = false, pointer = false, dropPointer = false } = {}) {
  const origin = 'https://reports.example'
  let pageIndex = 0
  let clickCount = 0
  let now = 0
  let readyAt = 0
  const currentUrl = () => origin + '/invoices' + (links ? '?page=' + (pageIndex + 1) : '')
  const anchor = {
    getAttribute(name) {
      return name === 'href' ? (offsite ? 'https://other.example/invoices' : '?page=' + (pageIndex + 2)) : null
    },
    hasAttribute() { return false },
  }
  const recordClick = () => {
    clickCount += 1
    if (!stall) {
      pageIndex += 1
      readyAt = now + 450
    }
  }
  class Element {
    click() {
      assert.equal(this, next)
      recordClick()
    }
  }
  class Button extends Element {}
  const next = {
    type: 'button',
    get disabled() { return pageIndex === pages.length - 1 },
    matches(query) { return query === ':disabled' && this.disabled },
    getAttribute() { return null },
    closest(query) { return links && query === 'a[href]' ? anchor : null },
    checkVisibility() { return true },
    scrollIntoView() {},
    getBoundingClientRect() { return { left: 18, right: 22, top: 8, bottom: 12, width: 4, height: 4 } },
    getRootNode() { return document },
    contains(node) { return node === this },
  }
  if (!links && !pointer) Object.setPrototypeOf(next, Button.prototype)
  let visibleNext = next
  class Table {
    checkVisibility() { return true }
    closest(query) { return query === '[aria-busy="true"]' && now < readyAt ? this : null }
    get rows() {
      const row = (values, parent, tagName) => ({
        parentElement: { tagName: parent }, checkVisibility: () => true,
        cells: values.map(innerText => ({ innerText, tagName, checkVisibility: () => true, colSpan: 1, rowSpan: 1 })),
      })
      const page = pages[pageIndex]
      return [
        row(page.headers ?? ['Invoice', 'Total'], 'THEAD', 'TH'),
        ...page.rows.map(values => row(values, 'TBODY', 'TD')),
        row(['Footer', '9999'], 'TFOOT', 'TD'),
      ]
    }
  }
  const table = new Table()
  const document = {
    readyState: 'complete',
    get baseURI() { return currentUrl() },
    querySelector() { return null },
    querySelectorAll(selector) {
      if (selector === '#invoices') return [table]
      if (selector === '#next') return [visibleNext]
      return []
    },
    elementFromPoint() { return visibleNext },
  }
  const context = createContext({
    SENSITIVE_QUERY_KEY, SENSITIVE_EXACT_QUERY_KEY, redactSensitiveText,
    AbortController, AbortSignal, URL, performance, clearTimeout, document,
    Date: class extends Date { static now() { return now } },
    setTimeout(callback, ms) { return setTimeout(() => { now += ms; callback() }, 0) },
    location: { origin, get href() { return currentUrl() } },
    window: { innerWidth: 800, innerHeight: 600 },
    HTMLTableElement: Table, HTMLElement: Element, HTMLButtonElement: Button, HTMLInputElement: class {}, ShadowRoot: class {},
    getComputedStyle: () => ({ pointerEvents: 'auto' }),
    DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshOriginBlocker, isDshAuthCookieName,
    isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin,
    NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage, isFailedPage,
    chrome: {
      storage: { onChanged: { addListener() {} }, local: { async setAccessLevel() {}, async get() { return {} } } },
      tabs: { async get() { return { url: currentUrl() } } },
      webNavigation: {
        onCommitted: { addListener() {}, removeListener() {} },
        onHistoryStateUpdated: { addListener() {}, removeListener() {} },
        onReferenceFragmentUpdated: { addListener() {}, removeListener() {} },
      },
      debugger: {
        async sendCommand(_target, method, params) {
          switch (method) {
            case 'Runtime.evaluate': return { result: { value: runInContext(params.expression, context) } }
            case 'Runtime.callFunctionOn': {
              const fn = runInContext('(' + params.functionDeclaration + ')', context)
              if (replaceNext && params.arguments.some(arg => typeof arg.value?.pageKey === 'string')) visibleNext = { ...next }
              return { result: { value: fn.apply(next, params.arguments.map(arg => arg.value)) } }
            }
            case 'DOM.getDocument': return { root: { nodeId: 1 } }
            case 'DOM.querySelectorAll': return { nodeIds: [2] }
            case 'DOM.resolveNode': return { object: { objectId: 'next' } }
            case 'DOM.getBoxModel': return { model: { content: [18, 8, 22, 8, 22, 12, 18, 12] } }
            case 'Input.dispatchMouseEvent':
              if (replaceNext && params.type === 'mouseMoved') visibleNext = { ...next }
              if (params.type === 'mouseReleased' && !dropPointer) recordClick()
              return {}
            default: throw new Error('Unexpected debugger command ' + method)
          }
        },
      },
    },
  })
  const worker = await browserWorkerSource()
  const run = runInContext(worker + '\nactiveDebuggerTargets.set(42, { tabId: 42 })\n;executeBrowserOperation', context)
  return {
    async collect(args = {}) {
      const output = await run('page.extractPaginatedTable', {
        tabId: 42, tableSelector: '#invoices', nextSelector: '#next', ...args,
      })
      return JSON.parse(JSON.stringify(output))
    },
    get clicks() { return clickCount },
  }
}

it('collects settled pages in the selected column order and honors the page limit', async () => {
  const fixture = await paginationFixture([
    { rows: [['INV-1', '8.00']] },
    { rows: [['INV-2', '8.00']] },
    { rows: [['INV-3', '12.50']] },
  ])
  const result = await fixture.collect({ maxPages: 2, columns: ['Total'] })
  assert.deepEqual(result, {
    tabId: 42, format: 'json', pagesRead: 2, rowCount: 2, headers: ['Total'],
    stopReason: 'page_limit', reachedEnd: false, rows: [['8.00'], ['8.00']],
  })
  assert.equal(fixture.clicks, 1)
})

it('follows same-origin Next links and emits one quoted CSV header', async () => {
  const fixture = await paginationFixture([
    { rows: [['Invoice "A", west', '-12.50']] },
    { rows: [['@reference', '8.00']] },
  ], { links: true })
  const result = await fixture.collect({ format: 'csv' })
  assert.equal(result.stopReason, 'next_disabled')
  assert.equal(result.reachedEnd, true)
  assert.equal(result.pagesRead, 2)
  assert.equal(result.csv, 'Invoice,Total\r\n"Invoice ""A"", west",-12.50\r\n\'@reference,8.00')
  assert.equal(fixture.clicks, 1)
})

it('retains collected rows on repeated pages, stalled updates, and heading changes', async () => {
  const first = { rows: [['INV-1', '8.00']] }
  const second = { rows: [['INV-2', '9.00']] }
  const cases = [
    [[first, second, first], { dropPointer: true }, 'repeated_page', 2, 2],
    [[first, second], { stall: true, dropPointer: true }, 'no_row_change', 1, 1],
    [[first, second], { pointer: true, dropPointer: true }, 'next_click_unverified', 1, 0],
    [[first, { ...first, headers: ['Receipt', 'Amount'] }], {}, 'table_structure_changed', 1, 1],
  ]
  for (const [pages, options, reason, pageCount, clicks] of cases) {
    const fixture = await paginationFixture(pages, options)
    const result = await fixture.collect()
    assert.equal(result.stopReason, reason)
    assert.equal(result.pagesRead, pageCount)
    assert.equal(result.rowCount, pageCount)
    assert.equal(result.reachedEnd, false)
    assert.equal(fixture.clicks, clicks)
  }
})

it('avoids a changed Next control and a link outside the table origin', async () => {
  const pages = [{ rows: [['INV-1', '8.00']] }, { rows: [['INV-2', '9.00']] }]
  for (const [options, reason] of [
    [{ replaceNext: true }, 'next_changed'],
    [{ pointer: true, replaceNext: true }, 'next_changed'],
    [{ links: true, offsite: true }, 'next_outside_scope'],
  ]) {
    const fixture = await paginationFixture(pages, options)
    const result = await fixture.collect()
    assert.equal(result.stopReason, reason)
    assert.equal(result.pagesRead, 1)
    assert.equal(fixture.clicks, 0)
  }
})

async function noteContextFixture(url = 'https://notes.example/settings') {
  const tab = { id: 42, url }
  const savedPath = '/html[1]/body[1]/section[1]/button[1]'
  const movedPath = '/html[1]/body[1]/section[1]/button[2]'
  const anchor = { tag: 'button', role: 'button', label: 'Save', heading: 'Billing', elementId: '', name: '', kind: 'button' }
  const id = '11111111-1111-4111-8111-111111111111'
  const secondId = '22222222-2222-4222-8222-222222222222'
  const local = {}
  const session = {}
  const injected = []
  const makeElement = (localName, text = '') => ({
    nodeType: 1, localName, id: '', textContent: text, innerText: text,
    type: localName === 'button' ? 'button' : undefined,
    isConnected: true, namespaceURI: 'http://www.w3.org/1999/xhtml',
    parentElement: null, previousElementSibling: null,
    ownerDocument: document, getRootNode() { return document },
    getAttribute() { return null },
    checkVisibility() { return true },
    getBoundingClientRect() { return { left: 20, top: 50, width: 40, height: 30 } },
  })
  const document = {
    contentType: 'text/html',
    getElementById() { return null },
    evaluate(xpath) {
      const routes = { [savedPath]: replacement, [movedPath]: moved, '/html/body/iframe': iframe }
      return { singleNodeValue: routes[xpath] ?? null }
    },
    getElementsByTagName() { return candidates },
  }
  const html = makeElement('html')
  const body = makeElement('body')
  body.parentElement = html
  document.body = body
  const section = makeElement('section')
  section.parentElement = body
  section.closest = () => section
  const heading = makeElement('h2', 'Billing')
  heading.parentElement = section
  heading.compareDocumentPosition = () => 4
  section.querySelectorAll = () => [heading]
  const replacement = makeElement('button', 'Delete')
  replacement.parentElement = section
  replacement.previousElementSibling = heading
  const moved = makeElement('button', 'Save')
  moved.parentElement = section
  moved.previousElementSibling = replacement
  const duplicate = makeElement('button', 'Save')
  duplicate.parentElement = section
  duplicate.previousElementSibling = moved
  const iframe = { ...makeElement('iframe'), contentDocument: null, parentElement: body }
  const candidates = [replacement, moved]

  function fakeStorage(records) {
    return {
      async setAccessLevel() {},
      async get(keys) {
        if (keys === null) return structuredClone(records)
        const output = Object.fromEntries((Array.isArray(keys) ? keys : [keys])
          .filter(key => Object.hasOwn(records, key)).map(key => [key, records[key]]))
        return structuredClone(output)
      },
      async set(values) { Object.assign(records, structuredClone(values)) },
      async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete records[key] },
    }
  }
  const extensionOrigin = 'chrome-extension://fixture'
  const window = {}
  window.top = window
  const context = createContext({
    SENSITIVE_QUERY_KEY, SENSITIVE_EXACT_QUERY_KEY, redactSensitiveText,
    document, window, location: { href: url },
    XPathResult: { FIRST_ORDERED_NODE_TYPE: 9 }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    URL, TextEncoder, crypto, setTimeout, clearTimeout, performance, NOTE_CONTEXT_MATCHING_KEY,
    DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshOriginBlocker, isDshAuthCookieName,
    isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin,
    NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage, isFailedPage,
    chrome: {
      runtime: { id: 'fixture', getURL: name => extensionOrigin + '/' + name },
      windows: { async create() {} },
      storage: { onChanged: { addListener() {} }, local: fakeStorage(local), session: fakeStorage(session) },
      tabs: { async get() { return tab }, async query() { return [tab] }, async sendMessage() {} },
      webNavigation: { async getFrame() { return { documentId: 'current-document', url } } },
      scripting: {
        async executeScript({ func, args }) {
          const mode = args?.[0]?.mode
          if (mode) injected.push(mode)
          return [{ result: mode === 'resolve' ? func(...args) : true }]
        },
      },
    },
  })
  const worker = await browserWorkerSource()
  const [address, handle, read, update, view, noteAddress, rememberRedirect, clearRedirect, readPoints] = runInContext(
    worker + '\n;[elementNoteAddress, handleElementNoteMessage, readElementNotes, updateElementNote, startElementNoteView, pageNoteAddress, rememberNoteRedirect, clearNoteRedirectOnNavigation, readPois]', context)
  const page = await address(url)
  const storageKey = 'dshElementNotes'
  const original = { id, xpath: savedPath, note: 'Check billing', anchor, x: 8, y: 12 }
  local[storageKey] = { [page.pageKey]: { ...page, notes: [original] } }
  return {
    tab, page, id, secondId, anchor, savedPath, movedPath, original, local, session, injected, handle, update,
    rawAddress: address, noteAddress,
    redirect: (url, redirectUrl) => rememberRedirect({ tabId: tab.id, frameId: 0, requestId: 'test', url, redirectUrl }),
    commitNavigation: url => clearRedirect(tab.id, url),
    replacement, moved, duplicate, candidates,
    manager: { id: 'fixture', url: extensionOrigin + '/popup.html?allNotes=1' },
    popup: { id: 'fixture', url: extensionOrigin + '/popup.html' },
    sender: { id: 'fixture', tab, frameId: 0, documentId: 'current-document' },
    entries: () => local[storageKey][page.pageKey].notes,
    enable: () => { local[NOTE_CONTEXT_MATCHING_KEY] = true },
    async notes(scope = 'page', policy = compileDomainFilter()) {
      return JSON.parse(JSON.stringify(await read({ tabId: tab.id, scope }, policy)))
    },
    async points(scope, policy) {
      return JSON.parse(JSON.stringify(await readPoints({ tabId: tab.id, scope }, policy)))
    },
    frameStatus() {
      return view({ mode: 'resolve', notes: [{
        xpath: '/html/body/iframe >> ' + savedPath, onCurrentPage: true, anchor,
      }] })[0].status
    },
  }
}

it('checks saved notes and points against the original URL before returning them to DSH', async () => {
  const fixture = await noteContextFixture()
  const excluded = fixture.tab.url + '?account=other'
  const secondPage = await fixture.rawAddress(excluded)
  fixture.entries().push({ ...fixture.original, id: fixture.secondId, sourceUrl: excluded, note: 'Excluded note' })
  fixture.local.dshPointsOfInterest = {
    [fixture.page.pageKey]: { ...fixture.page, points: [{ id: fixture.id, text: 'Visible point' }] },
    [secondPage.pageKey]: { ...secondPage, points: [{ id: fixture.secondId, text: 'Excluded point' }] },
  }
  const policy = compileDomainFilter({ mode: 'whitelist', domains: [fixture.tab.url] })
  for (const scope of ['page', 'domain', 'all']) {
    const notes = await fixture.notes(scope, policy)
    const points = await fixture.points(scope, policy)
    assert.deepEqual(notes.notes.map(entry => entry.note), ['Check billing'])
    assert.deepEqual(points.points.map(entry => entry.text), ['Visible point'])
    assert.equal(notes.total, 1)
    assert.equal(points.total, 1)
  }
})

it('uses the saved XPath by default and suggests a moved note target only after opt-in', async () => {
  const fixture = await noteContextFixture()
  const initial = await fixture.notes()
  assert.equal(initial.notes[0].xpath, fixture.savedPath)
  assert.equal(initial.notes[0].x, 8)
  assert.equal(initial.notes[0].targetStatus, undefined)
  assert.deepEqual(fixture.injected, [])
  fixture.enable()
  const moved = await fixture.notes()
  assert.equal(moved.notes[0].targetStatus, 'suggested')
  assert.equal(moved.notes[0].xpath, fixture.savedPath)
  assert.equal(moved.notes[0].suggestedXPath, fixture.movedPath)
  assert.equal(moved.notes[0].x, undefined)
  assert.equal(moved.notes[0].anchor, undefined)
  assert.match(moved.notesHtml, /Note target suggested/u)
  assert.equal(fixture.entries()[0].xpath, fixture.savedPath)
  assert.equal(fixture.frameStatus(), 'unavailable')
})

it('keeps legacy notes usable and saves no context when the toggle is off', async () => {
  const fixture = await noteContextFixture()
  const legacy = { xpath: fixture.savedPath, note: 'Legacy note', x: 8, y: 12 }
  fixture.local.dshElementNotes[fixture.page.pageKey] = [legacy]
  const initial = await fixture.notes()
  assert.equal(initial.notes[0].note, legacy.note)
  assert.equal(initial.notes[0].x, legacy.x)
  assert.equal(initial.notes[0].targetStatus, undefined)
  assert.deepEqual(fixture.injected, [])

  await fixture.handle({ type: 'DSH_NOTE_MODE' }, fixture.popup)
  const draftKey = 'dshElementNoteDraft:' + fixture.tab.id
  await fixture.handle({
    type: 'DSH_NOTE_SELECTED', token: fixture.session[draftKey].token,
    xpath: fixture.movedPath, anchor: fixture.anchor, x: 40, y: 65,
  }, fixture.sender)
  const token = fixture.session[draftKey].token
  await fixture.handle({
    type: 'DSH_NOTE_EDITOR', action: 'save', tabId: fixture.tab.id, token, note: 'Path only',
  }, { id: fixture.popup.id, url: fixture.popup.url + '?noteToken=' + token })
  const stored = fixture.entries().find(entry => entry.note === 'Path only')
  assert.equal(stored.anchor, undefined)
  assert.equal(stored.xpath, fixture.movedPath)
  assert.equal(stored.x, 40)
  assert(fixture.entries().some(entry => entry.note === legacy.note))
})

it('rejects ambiguous note targets and a different control at the saved XPath', async () => {
  const fixture = await noteContextFixture()
  fixture.enable()
  fixture.candidates.push(fixture.duplicate)
  const duplicate = await fixture.notes()
  assert.equal(duplicate.notes[0].targetStatus, 'ambiguous')
  assert.equal(duplicate.notes[0].x, undefined)

  fixture.candidates.splice(1)
  fixture.replacement.textContent = fixture.replacement.innerText = 'Save'
  fixture.replacement.type = 'submit'
  const changed = await fixture.notes()
  assert.equal(changed.notes[0].targetStatus, 'missing')
  assert.equal(changed.notes[0].suggestedXPath, undefined)
})

it('reattaches a note through Page Notes and keeps its ID when text is edited', async () => {
  const fixture = await noteContextFixture()
  fixture.enable()
  fixture.entries().push({ id: fixture.secondId, xpath: fixture.savedPath, note: 'Another note at the old path' })
  await fixture.handle({ type: 'DSH_NOTE_LIST' }, fixture.popup)
  const viewKey = 'dshElementNoteView:' + fixture.tab.id
  const draftKey = 'dshElementNoteDraft:' + fixture.tab.id
  const pageKey = fixture.page.pageKey
  await fixture.handle({
    type: 'DSH_NOTE_REATTACH', token: fixture.session[viewKey].token, pageKey,
    xpath: fixture.savedPath, id: fixture.id,
  }, fixture.sender)
  assert.equal(fixture.session[draftKey].reattach.ref.id, fixture.id)
  await fixture.handle({
    type: 'DSH_NOTE_SELECTED', token: fixture.session[draftKey].token,
    xpath: fixture.movedPath, anchor: fixture.anchor, x: 40, y: 65,
  }, fixture.sender)
  assert.equal(fixture.session[viewKey].mode, 'list')
  assert.equal(fixture.entries().find(entry => entry.id === fixture.id).note, 'Check billing')
  assert.equal(fixture.entries().find(entry => entry.id === fixture.id).xpath, fixture.movedPath)
  assert.equal(fixture.entries().find(entry => entry.id === fixture.secondId).xpath, fixture.savedPath)
  await fixture.handle({
    type: 'DSH_NOTE_ALL', action: 'save', pageKey, id: fixture.id, xpath: fixture.movedPath, note: 'Updated billing note',
  }, fixture.manager)
  const verified = (await fixture.notes()).notes.find(entry => entry.id === fixture.id)
  assert.equal(verified.targetStatus, 'matched')
  assert.equal(verified.note, 'Updated billing note')
  assert.equal(verified.x, 40)
  assert.equal(verified.y, 65)

  await assert.rejects(fixture.update({
    pageKey, ref: { id: fixture.id, xpath: fixture.savedPath }, previousAnchor: fixture.anchor,
    xpath: fixture.savedPath, picked: true,
  }, 'reattach'), /note target changed/u)
  assert.equal(fixture.entries().find(entry => entry.id === fixture.id).xpath, fixture.movedPath)
})

it('normalizes tracking on any note page and preserves meaningful URL variants', async () => {
  const fixture = await noteContextFixture()
  const canonical = await fixture.noteAddress('https://portal.example/reports')
  assert.equal((await fixture.noteAddress('https://portal.example/reports?zx=123456789&_=456&utm_source=mail')).pageKey, canonical.pageKey)
  assert.equal((await fixture.noteAddress('https://www.google.com/?zx=123')).originalUrl, 'https://www.google.com/')
  assert.equal((await fixture.noteAddress('https://portal.example/reports?hl=fr&zx=123&x=a%20b#hello')).originalUrl,
    'https://portal.example/reports?hl=fr&x=a%20b#hello')
  for (const url of ['https://portal.example/reports?q=invoice', 'https://portal.example/reports?zx=custom',
    'https://portal.example/reports?utm_filter=unpaid', 'https://portal.example/reports#paid',
    'https://www.portal.example/reports', 'http://portal.example/reports', 'https://portal.example:8443/reports']) {
    assert.notEqual((await fixture.noteAddress(url)).pageKey, canonical.pageKey)
  }
  assert.notEqual((await fixture.rawAddress('https://portal.example/reports?zx=123')).pageKey, canonical.pageKey)
})

it('recovers notes across verified redirect chains and retains each source URL', async () => {
  const fixture = await noteContextFixture('https://www.accounts.example/reports?q=unpaid&zx=999')
  const bare = await fixture.rawAddress('http://accounts.example/reports?q=unpaid')
  const earlier = await fixture.rawAddress('https://accounts.example/reports?q=unpaid&utm_medium=email')
  const different = await fixture.rawAddress('https://www.accounts.example/reports?q=paid&zx=111')
  const canonical = await fixture.noteAddress(fixture.tab.url)
  const store = fixture.local.dshElementNotes
  store[bare.pageKey] = [{ xpath: fixture.savedPath, note: 'Legacy report', x: 15, y: 16 }]
  store[earlier.pageKey] = { ...earlier, notes: [{ ...fixture.original, id: fixture.secondId, note: 'Earlier redirect' }] }
  store[different.pageKey] = { ...different, notes: [{ xpath: fixture.savedPath, note: 'Paid only' }] }

  await fixture.redirect(bare.originalUrl, 'https://accounts.example/reports?q=unpaid')
  await fixture.redirect('https://accounts.example/reports?q=unpaid', fixture.tab.url)
  await fixture.commitNavigation(fixture.tab.url)
  await fixture.handle({ type: 'DSH_NOTE_LIST' }, fixture.popup)
  const view = fixture.session['dshElementNoteView:' + fixture.tab.id]
  assert.equal(view.address.pageKey, canonical.pageKey)
  assert.equal(view.notes.filter(note => note.onCurrentPage).length, 3)
  const current = await fixture.notes()
  assert.equal(current.total, 3)
  assert(current.notes.every(note => note.pageKey === canonical.pageKey && note.onCurrentPage && note.sourceUrl === undefined))
  assert.equal(current.notes.find(note => note.note === 'Legacy report').x, 15)
  assert.equal(current.notes.find(note => note.note === 'Earlier redirect').id, fixture.secondId)
  assert.equal(fixture.local.dshElementNotes[bare.pageKey], undefined)
  assert.equal(fixture.local.dshElementNotes[earlier.pageKey], undefined)
  assert(fixture.local.dshElementNotes[different.pageKey])

  const { notes } = await fixture.handle({ type: 'DSH_NOTE_ALL', action: 'list' }, fixture.manager)
  assert.equal(notes.find(note => note.note === 'Legacy report').originalUrl, bare.originalUrl)
  assert.equal(notes.find(note => note.note === 'Earlier redirect').originalUrl, earlier.originalUrl)
  assert.equal((await fixture.notes()).total, 3)
})

it('keeps distinct origins and page variants separate without a matching redirect', async () => {
  const fixture = await noteContextFixture('https://www.portal.example/reports?q=open')
  const bare = await fixture.rawAddress('https://portal.example/reports?q=open')
  const separate = await fixture.rawAddress('https://other.example/reports?q=open')
  const differentQuery = await fixture.rawAddress('https://portal.example/reports?q=closed')
  const store = fixture.local.dshElementNotes
  for (const address of [bare, separate, differentQuery]) {
    store[address.pageKey] = { ...address, notes: [{ xpath: fixture.savedPath, note: address.originalUrl }] }
  }
  await fixture.redirect(separate.originalUrl, fixture.tab.url)
  await fixture.redirect(differentQuery.originalUrl, fixture.tab.url)
  assert.equal((await fixture.notes()).total, 1)

  await fixture.redirect(bare.originalUrl, fixture.tab.url)
  await fixture.commitNavigation('https://www.portal.example/other')
  assert.equal((await fixture.notes()).total, 1)
  assert(fixture.local.dshElementNotes[bare.pageKey])
  assert(fixture.local.dshElementNotes[separate.pageKey])
  assert(fixture.local.dshElementNotes[differentQuery.pageKey])
})

it('saves new notes at the normalized URL and keeps the picked address as the source', async () => {
  const fixture = await noteContextFixture('https://portal.example/reports?utm_source=mail&zx=123456789')
  const canonical = await fixture.noteAddress('https://portal.example/reports')
  const draftKey = 'dshElementNoteDraft:' + fixture.tab.id
  await fixture.handle({ type: 'DSH_NOTE_MODE' }, fixture.popup)
  await fixture.handle({
    type: 'DSH_NOTE_SELECTED', token: fixture.session[draftKey].token,
    xpath: fixture.movedPath, x: 40, y: 65,
  }, fixture.sender)
  const token = fixture.session[draftKey].token
  await fixture.handle({
    type: 'DSH_NOTE_EDITOR', action: 'save', tabId: fixture.tab.id, token, note: 'New report note',
  }, { id: fixture.popup.id, url: fixture.popup.url + '?noteToken=' + token })

  assert.equal((await fixture.notes()).notes.find(note => note.note === 'New report note').pageKey, canonical.pageKey)
  const { notes } = await fixture.handle({ type: 'DSH_NOTE_ALL', action: 'list' }, fixture.manager)
  assert.equal(notes.find(note => note.note === 'New report note').originalUrl, fixture.tab.url)
})

describe('BrowserExtensionBridge pairing failure limit', () => {
  let bridge
  beforeEach(() => mock.timers.enable({ apis: ['Date'], now: 1_000_000 }))
  afterEach(async () => {
    await bridge?.close()
    bridge = undefined
    mock.timers.reset()
  })

  it('refuses every attempt after 10 wrong codes in a minute, then recovers', async () => {
    const context = fakeContext()
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    const wrong = { body: { pairingCode: 'x'.repeat(24) } }
    for (let attempt = 0; attempt < 10; attempt += 1) {
      assert.equal((await call(context, 'authorize', wrong)).status, 401)
    }
    const limited = await call(context, 'authorize', wrong)
    assert.equal(limited.status, 429)
    assert.match(limited.json.error, /wait a minute/u)
    const code = await pairingCode(context)
    assert.equal((await call(context, 'authorize', { body: { pairingCode: code } })).status, 429)
    mock.timers.tick(60_001)
    assert.equal((await call(context, 'authorize', { body: { pairingCode: code } })).status, 200)
  })

  it('resets the failure count after a successful pairing', async () => {
    const context = fakeContext()
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    const wrong = { body: { pairingCode: 'x'.repeat(24) } }
    for (let attempt = 0; attempt < 9; attempt += 1) await call(context, 'authorize', wrong)
    const code = await pairingCode(context)
    assert.equal((await call(context, 'authorize', { body: { pairingCode: code } })).status, 200)
    for (let attempt = 0; attempt < 9; attempt += 1) {
      assert.equal((await call(context, 'authorize', wrong)).status, 401)
    }
  })
})

describe('BrowserExtensionBridge oversized bodies on a real HTTP server', () => {
  let bridge
  let server
  afterEach(async () => {
    await bridge?.close()
    bridge = undefined
    server?.closeAllConnections()
    await new Promise(resolve => server === undefined ? resolve() : server.close(resolve))
    server = undefined
  })

  /** Mount the bridge's extension routes on a loopback node:http server. */
  async function serve(context) {
    server = createServer((request, response) => {
      const handler = context.routes.get(request.url)
      if (handler === undefined) {
        response.writeHead(404)
        response.end()
        return
      }
      void handler(request, response)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    return 'http://127.0.0.1:' + server.address().port + '/dsh-browser-extension/'
  }

  it('answers a control body over the cap with a 413 JSON reply and still serves normal bodies', async () => {
    const context = fakeContext()
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    const base = await serve(context)
    const post = (path, body) => fetch(base + path, {
      method: 'POST',
      headers: { origin: EXTENSION_ORIGIN, 'content-type': 'application/json' },
      body,
    })
    for (const size of [5_000, 200_000]) {
      const oversized = await post('connect', JSON.stringify({ pairToken: 'x'.repeat(size) }))
      assert.equal(oversized.status, 413, size + ' bytes')
      assert.equal(oversized.headers.get('connection'), 'close')
      assert.deepEqual(await oversized.json(), { error: 'Request body is too large' })
    }
    const authorized = await post('authorize', JSON.stringify({ pairingCode: await pairingCode(context) }))
    assert.equal(authorized.status, 200)
    const { pairToken } = await authorized.json()
    const connected = await post('connect', JSON.stringify({ pairToken }))
    assert.equal(connected.status, 200)
    assert.equal(typeof (await connected.json()).sessionToken, 'string')
  })

  it('replies 413 once the cap is passed, without waiting for the rest of the body', async () => {
    const context = fakeContext()
    bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    const base = await serve(context)
    // The client sends 8 KiB of a body it never finishes: a server that read
    // the whole body before answering would never reply.
    const reply = await new Promise((resolve, reject) => {
      const request = httpRequest(base + 'poll', {
        method: 'POST',
        headers: { origin: EXTENSION_ORIGIN, 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
      }, response => {
        let text = ''
        response.setEncoding('utf8')
        response.on('data', chunk => { text += chunk })
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text }))
        response.on('error', reject)
      })
      request.on('error', reject)
      request.write('{"sessionToken":"' + 'a'.repeat(8_192))
    })
    assert.equal(reply.status, 413)
    assert.equal(reply.headers.connection, 'close')
    assert.deepEqual(JSON.parse(reply.text), { error: 'Request body is too large' })
  })
})

describe('pairing settings page', () => {
  it('shows the escaped origin the user browsed to', async () => {
    const context = fakeContext()
    const bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    try {
      const page = await context.fetchRoutes.get('/api/dsh-browser-extension/pairing')(new Request('http://x/api/dsh-browser-extension/pairing', {
        headers: { host: 'dsh.example.ts.net"><b', 'x-forwarded-proto': 'https' },
      }))
      const html = await page.text()
      assert.match(html, /value="https:\/\/dsh\.example\.ts\.net&#34;&#62;&#60;b"/u)
    } finally {
      await bridge.close()
    }
  })
})

describe('pairing page HTTPS hint', () => {
  async function pageFor(headers) {
    const context = fakeContext()
    const bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 1000 })
    try {
      const page = await context.fetchRoutes.get('/api/dsh-browser-extension/pairing')(new Request('http://x/api/dsh-browser-extension/pairing', { headers }))
      return await page.text()
    } finally {
      await bridge.close()
    }
  }

  it('warns when the shown remote origin is plain HTTP', async () => {
    assert.match(await pageFor({ host: TRUSTED_HOST }), /enter the <code>https:\/\/<\/code> form/u)
  })

  it('stays quiet for HTTPS remote origins and loopback origins', async () => {
    assert.doesNotMatch(await pageFor({ host: TRUSTED_HOST, 'x-forwarded-proto': 'https' }), /form of this address/u)
    assert.doesNotMatch(await pageFor({ host: '127.0.0.1:3080' }), /form of this address/u)
  })
})

describe('extension origin rule', () => {
  it('allows loopback over HTTP or HTTPS and remote hosts only over HTTPS', async () => {
    const { normalizeDshOrigin } = await import('../extension/origin.js')
    assert.equal(normalizeDshOrigin('http://127.0.0.1:3080/x'), 'http://127.0.0.1:3080')
    assert.equal(normalizeDshOrigin('https://localhost:3080'), 'https://localhost:3080')
    assert.equal(normalizeDshOrigin('https://dsh.example.com'), 'https://dsh.example.com')
    assert.equal(normalizeDshOrigin('http://dsh.example.com'), undefined)
    assert.equal(normalizeDshOrigin('ftp://127.0.0.1'), undefined)
    assert.equal(normalizeDshOrigin(''), undefined)
  })
})
