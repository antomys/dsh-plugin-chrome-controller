import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { SCREENSHOT_SCALE_UNAVAILABLE, screenshotScaleNote } from '../lib/screenshot.js'

describe('screenshotScaleNote', () => {
  it('states separate x and y ratios from the exact dimensions of the stored image', () => {
    // The smoke-test numbers: 125% zoom on a 150% display, DSH stored the PNG at 1850×2266.
    assert.equal(
      screenshotScaleNote({ viewport: { width: 1022, height: 1252 }, image: { width: 1850, height: 2266 } }),
      'This image is 1850×2266 px and shows a viewport of 1022×1252 CSS px (DSH may resize the image before you see it).'
        + ' For a coordinate click, CSS x = image x × 0.5524 and CSS y = image y × 0.5525.'
        + ' If the image you see is not 1850×2266 px, use CSS x = image x × 1022 / image width and CSS y = image y × 1252 / image height.',
    )
  })

  it('keeps the click point within one CSS px across a wide image', () => {
    const viewport = { width: 2130, height: 1263 }
    const image = { width: 7999, height: 4743 }
    const note = screenshotScaleNote({ viewport, image })
    const [, x, y] = /CSS x = image x × (\d+(?:\.\d+)?) and CSS y = image y × (\d+(?:\.\d+)?)/u.exec(note)
    assert.ok(Math.abs(image.width * Number(x) - viewport.width) < 1)
    assert.ok(Math.abs(image.height * Number(y) - viewport.height) < 1)
  })

  it('always warns that DSH may resize the image and gives the general formula', () => {
    const note = screenshotScaleNote({ viewport: { width: 1200, height: 800 }, image: { width: 2400, height: 1600 } })
    assert.match(note, /\(DSH may resize the image before you see it\)/u)
    assert.match(note, /use CSS x = image x × 1200 \/ image width and CSS y = image y × 800 \/ image height\.$/u)
  })

  it('says one image pixel is one CSS px when the sizes match', () => {
    assert.match(
      screenshotScaleNote({ viewport: { width: 1280, height: 720 }, image: { width: 1280, height: 720 } }),
      /\(DSH may resize the image before you see it\): one image pixel is one CSS px for coordinate clicks\./u,
    )
  })

  it('says the scale is unavailable for missing or nonsensical input', () => {
    for (const input of [
      undefined,
      {},
      { viewport: undefined, image: { width: 4260, height: 2526 } },
      { viewport: { width: 0, height: 1263 }, image: { width: 4260, height: 2526 } },
      { viewport: { width: 2130, height: 1263 }, image: { width: 0, height: 2526 } },
      { viewport: { width: 2130, height: 1263 }, image: { width: '4260', height: 2526 } },
      { viewport: { width: 2130, height: 1263 }, image: { width: 4260 } },
      { viewport: { width: Number.NaN, height: 1263 }, image: { width: 4260, height: 2526 } },
    ]) {
      assert.equal(screenshotScaleNote(input), SCREENSHOT_SCALE_UNAVAILABLE, JSON.stringify(input))
    }
    assert.match(SCREENSHOT_SCALE_UNAVAILABLE, /Click by selector, XPath, or text/u)
  })
})

// The service worker registers Chrome listeners at load, so it cannot be
// imported here. The viewport reader is self-contained, so its source can be
// evaluated with stubbed CDP helpers.
const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
const FUNCTION_END = '\\([\\s\\S]*?\\r?\\n\\}\\r?\\n'

function extractFunction(name, text = source) {
  const found = new RegExp('(async )?function ' + name + FUNCTION_END, 'u').exec(text)
  assert.ok(found, name + ' is present in background.js')
  return found[0]
}

function extractLine(pattern, text = source) {
  const found = pattern.exec(text)
  assert.ok(found, String(pattern) + ' is present in background.js')
  return found[0]
}

function loadViewportReader(debuggerCommand, text = source) {
  const body = [
    extractLine(/const SCREENSHOT_VIEWPORT_EXPRESSION = [^\r\n]+\r?\n/u, text),
    extractLine(/const screenshotWorlds = new WeakMap\(\)\r?\n/u, text),
    extractFunction('readScreenshotViewport', text),
    extractFunction('screenshotIsolatedWorld', text),
    'return readScreenshotViewport',
  ].join('\n')
  const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  return new Function('debuggerCommand', 'isRecord', body)(debuggerCommand, isRecord)
}

describe('extension readScreenshotViewport', () => {
  /** A fake CDP session: one main frame whose loaderId changes on navigation. */
  function fakeCdp({ evaluate, createWorld } = {}) {
    const state = { loaderId: 'doc-1', nextContext: 40, calls: [] }
    state.command = async (_target, method, params) => {
      state.calls.push({ method, params })
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', loaderId: state.loaderId } } }
      if (method === 'Page.createIsolatedWorld') {
        if (createWorld !== undefined) return createWorld()
        return { executionContextId: ++state.nextContext }
      }
      if (method === 'Runtime.evaluate') {
        return evaluate === undefined
          ? { result: { value: { width: 2130, height: 1263, devicePixelRatio: 1.25 } } }
          : evaluate(params)
      }
      throw new Error('unexpected ' + method)
    }
    state.count = method => state.calls.filter(call => call.method === method).length
    return state
  }

  it('reads innerWidth, innerHeight, and devicePixelRatio in an isolated world, out of page scripts\' reach', async () => {
    const cdp = fakeCdp()
    const readViewport = loadViewportReader(cdp.command)
    assert.deepEqual(await readViewport({ tabId: 7 }), { width: 2130, height: 1263, devicePixelRatio: 1.25 })
    assert.deepEqual(cdp.calls.find(call => call.method === 'Page.createIsolatedWorld').params, { frameId: 'main', worldName: 'dsh-browser-screenshot' })
    assert.equal(cdp.calls.find(call => call.method === 'Runtime.evaluate').params.contextId, 41)
  })

  it('reuses one isolated world per document and creates a new one after navigation', async () => {
    const cdp = fakeCdp()
    const readViewport = loadViewportReader(cdp.command)
    const target = { tabId: 7 }
    await readViewport(target)
    await readViewport(target)
    assert.equal(cdp.count('Page.createIsolatedWorld'), 1)
    cdp.loaderId = 'doc-2'
    await readViewport(target)
    assert.equal(cdp.count('Page.createIsolatedWorld'), 2)
    assert.equal(cdp.calls.at(-1).params.contextId, 42)
    await readViewport({ tabId: 8 })
    assert.equal(cdp.count('Page.createIsolatedWorld'), 3, 'another debugger target gets its own world')
  })

  it('replaces a cached world whose context has gone', async () => {
    const cdp = fakeCdp({
      evaluate(params) {
        if (params.contextId === 41) throw new Error('Cannot find context with specified id')
        return { result: { value: { width: 800, height: 600 } } }
      },
    })
    const readViewport = loadViewportReader(cdp.command)
    assert.deepEqual(await readViewport({ tabId: 7 }), { width: 800, height: 600 })
    assert.equal(cdp.count('Page.createIsolatedWorld'), 2)
  })

  it('never evaluates in the page\'s main world and has no layout-metrics fallback', async () => {
    const cdp = fakeCdp({ createWorld() { throw new Error('Cannot create isolated world') } })
    const readViewport = loadViewportReader(cdp.command)
    assert.equal(await readViewport({ tabId: 7 }), undefined)
    assert.equal(cdp.count('Runtime.evaluate'), 0)
    assert.equal(cdp.count('Page.getLayoutMetrics'), 0)
    assert.doesNotMatch(extractFunction('readScreenshotViewport'), /getLayoutMetrics|cssLayoutViewport/u)
  })

  it('returns undefined rather than failing the screenshot when the debugger is gone', async () => {
    const readViewport = loadViewportReader(async () => { throw new Error('debugger detached') })
    assert.equal(await readViewport({ tabId: 7 }), undefined)
  })

  it('is extracted the same way from a CRLF checkout', async () => {
    const readViewport = loadViewportReader(fakeCdp().command, source.replace(/\r?\n/gu, '\r\n'))
    assert.deepEqual(await readViewport({ tabId: 7 }), { width: 2130, height: 1263, devicePixelRatio: 1.25 })
  })
})
