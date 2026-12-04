import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { SCREENSHOT_SCALE_UNAVAILABLE, pngDimensions, screenshotScaleNote } from '../lib/screenshot.js'

// A real 1×1 transparent PNG, to prove the reader works on genuine bytes.
const ONE_PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** Signature + one IHDR chunk (length, type, 13 data bytes with width/height) + CRC placeholder. */
function pngHeader(width, height, { chunkType = 'IHDR', chunkLength = 13 } = {}) {
  const header = Buffer.alloc(8 + 4 + 4 + 13 + 4)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0)
  header.writeUInt32BE(chunkLength, 8)
  header.write(chunkType, 12, 'latin1')
  header.writeUInt32BE(width, 16)
  header.writeUInt32BE(height, 20)
  header[24] = 8 // bit depth
  header[25] = 6 // RGBA
  return header
}

describe('pngDimensions', () => {
  it('reads the real pixel size from a valid 1×1 PNG', () => {
    assert.deepEqual(pngDimensions(ONE_PIXEL_PNG), { width: 1, height: 1 })
  })

  it('reads the width and height from a base64 PNG header fixture', () => {
    const dimensions = pngDimensions(pngHeader(4260, 2526).toString('base64'))
    assert.equal(dimensions?.width, 4260)
    assert.equal(dimensions?.height, 2526)
  })

  it('accepts decoded bytes as well as base64', () => {
    const bytes = pngHeader(800, 600)
    assert.equal(pngDimensions(bytes)?.width, 800)
    assert.equal(pngDimensions(new Uint8Array(bytes))?.height, 600)
  })

  it('returns undefined for unreadable or invalid data instead of throwing', () => {
    for (const bad of [
      undefined,
      null,
      1234,
      '',
      'not base64 !!!',
      Buffer.from('a JPEG, not a PNG'),
      Buffer.alloc(10),
      pngHeader(800, 600).subarray(0, 20),
    ]) {
      assert.equal(pngDimensions(bad), undefined, String(bad))
    }
  })

  it('rejects a PNG whose first chunk is not IHDR or whose header length is wrong', () => {
    assert.equal(pngDimensions(pngHeader(800, 600, { chunkType: 'IDAT' })), undefined)
    assert.equal(pngDimensions(pngHeader(800, 600, { chunkLength: 12 })), undefined)
  })

  it('rejects zero dimensions', () => {
    assert.equal(pngDimensions(pngHeader(0, 0)), undefined)
  })
})

describe('screenshotScaleNote', () => {
  it('states separate x and y ratios from the exact dimensions of the image the model receives', () => {
    // The smoke-test numbers: 125% zoom on a 150% display, DSH resized the PNG to 1880×2229.
    assert.equal(
      screenshotScaleNote({ viewport: { width: 1022, height: 1212 }, image: { width: 1880, height: 2229 }, delivered: true }),
      'This image is 1880×2229 px and shows a viewport of 1022×1212 CSS px.'
        + ' For a coordinate click, CSS x = image x × 0.5436 and CSS y = image y × 0.5437.'
        + ' If the image you see is not 1880×2229 px, use CSS x = image x × 1022 / image width and CSS y = image y × 1212 / image height.',
    )
  })

  it('keeps the click point within one CSS px across a wide image', () => {
    const viewport = { width: 2130, height: 1263 }
    const image = { width: 7999, height: 4743 }
    const note = screenshotScaleNote({ viewport, image, delivered: true })
    const [, x, y] = /CSS x = image x × (\d+(?:\.\d+)?) and CSS y = image y × (\d+(?:\.\d+)?)/u.exec(note)
    assert.ok(Math.abs(image.width * Number(x) - viewport.width) < 1)
    assert.ok(Math.abs(image.height * Number(y) - viewport.height) < 1)
  })

  it('warns that DSH may resize the image when the delivered size is unknown', () => {
    const note = screenshotScaleNote({ viewport: { width: 1200, height: 800 }, image: { width: 2400, height: 1600 } })
    assert.match(note, /^This image is 2400×1600 px and shows a viewport of 1200×800 CSS px \(DSH may resize the image before you see it\)\./u)
    assert.match(note, /CSS x = image x × 0\.5 and CSS y = image y × 0\.5\./u)
    assert.match(note, /use CSS x = image x × 1200 \/ image width and CSS y = image y × 800 \/ image height\.$/u)
  })

  it('says one image pixel is one CSS px when the sizes match', () => {
    assert.match(
      screenshotScaleNote({ viewport: { width: 1280, height: 720 }, image: { width: 1280, height: 720 }, delivered: true }),
      /CSS px: one image pixel is one CSS px for coordinate clicks\./u,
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
// imported here. readScreenshotViewport is self-contained, so its source can be
// evaluated with stubbed CDP helpers.
const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')

function extractFunction(name) {
  const found = new RegExp('(async )?function ' + name + '\\([\\s\\S]*?\\r?\\n\\}\\r?\\n', 'u').exec(source)
  assert.ok(found, name + ' is present in background.js')
  return found[0]
}

function loadViewportReader(debuggerCommand) {
  const constant = /const SCREENSHOT_VIEWPORT_EXPRESSION = [^\r\n]+\r?\n/u.exec(source)
  assert.ok(constant, 'SCREENSHOT_VIEWPORT_EXPRESSION is present in background.js')
  const body = [constant[0], extractFunction('readScreenshotViewport'), 'return readScreenshotViewport'].join('\n')
  const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  return new Function('debuggerCommand', 'isRecord', body)(debuggerCommand, isRecord)
}

describe('extension readScreenshotViewport', () => {
  const ISOLATED_CONTEXT = 41

  /** Answer the isolated-world setup, then hand the rest to `respond`. */
  function cdp(respond, calls = []) {
    return async (_target, method, params) => {
      calls.push({ method, params })
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: ISOLATED_CONTEXT }
      return respond(method, params)
    }
  }

  it('reads innerWidth, innerHeight, and devicePixelRatio in an isolated world, out of page scripts\' reach', async () => {
    const calls = []
    const readViewport = loadViewportReader(cdp(method => {
      assert.equal(method, 'Runtime.evaluate')
      return { result: { value: { width: 2130, height: 1263, devicePixelRatio: 1.25 } } }
    }, calls))
    assert.deepEqual(await readViewport({ tabId: 7 }), { width: 2130, height: 1263, devicePixelRatio: 1.25 })
    assert.deepEqual(calls.find(call => call.method === 'Page.createIsolatedWorld').params, { frameId: 'main', worldName: 'dsh-browser-screenshot' })
    assert.equal(calls.find(call => call.method === 'Runtime.evaluate').params.contextId, ISOLATED_CONTEXT)
  })

  it('never evaluates in the page\'s main world, even when the isolated world cannot be created', async () => {
    const calls = []
    const readViewport = loadViewportReader(async (_target, method, params) => {
      calls.push({ method, params })
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } }
      if (method === 'Page.createIsolatedWorld') throw new Error('Cannot create isolated world')
      if (method === 'Page.getLayoutMetrics') return { cssLayoutViewport: { clientWidth: 1200, clientHeight: 800 } }
      throw new Error('unexpected ' + method)
    })
    assert.deepEqual(await readViewport({ tabId: 7 }), { width: 1200, height: 800 })
    assert.equal(calls.some(call => call.method === 'Runtime.evaluate'), false)
  })

  it('falls back to Page.getLayoutMetrics when evaluation fails', async () => {
    const readViewport = loadViewportReader(cdp(method => {
      if (method === 'Runtime.evaluate') throw new Error('Runtime is unavailable')
      return { cssLayoutViewport: { clientWidth: 1200, clientHeight: 800 } }
    }))
    assert.deepEqual(await readViewport({ tabId: 7 }), { width: 1200, height: 800 })
  })

  it('returns undefined rather than failing the screenshot when neither path answers', async () => {
    const readViewport = loadViewportReader(async () => { throw new Error('debugger detached') })
    assert.equal(await readViewport({ tabId: 7 }), undefined)
  })

  it('is extracted the same way from a CRLF checkout', () => {
    const crlf = source.replace(/\r?\n/gu, '\r\n')
    assert.ok(new RegExp('(async )?function readScreenshotViewport\\([\\s\\S]*?\\r?\\n\\}\\r?\\n', 'u').test(crlf))
    assert.ok(/const SCREENSHOT_VIEWPORT_EXPRESSION = [^\r\n]+\r?\n/u.test(crlf))
  })
})
