import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { apply } from '../lib/index.js'
import { dispose, fakePluginContext, pairAndAnswer } from './helpers/plugin-harness.js'

const TOOL = 'dsh_browser_screenshot'

/** Signature + IHDR chunk: enough for the plugin's size reader. */
function png(width, height) {
  const bytes = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'latin1')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

/** An attachment store that normalizes to `stored` and projects request images to the target size. */
function fakeAttachments({ stored }) {
  return {
    saved: [],
    async saveImages(inputs) {
      return inputs.map(input => {
        this.saved.push(input)
        return { attachmentId: 'stored-' + this.saved.length, mediaType: 'image/png', bytes: input.data.length, ...stored }
      })
    },
    async readImageRequest(ref, target) {
      const scale = Math.min(1, target.width / ref.width, target.height / ref.height)
      const width = Math.floor(ref.width * scale)
      const height = Math.round(width * ref.height / ref.width)
      return { attachment: ref, data: new Uint8Array([1, 2, 3]), mediaType: 'image/webp', bytes: 3, width, height }
    },
    async saveImage(input) {
      this.saved.push(input)
      return { attachmentId: 'request-' + this.saved.length, mediaType: input.mediaType, bytes: input.data.length, width: 1568, height: 1859 }
    },
  }
}

function fakeLlm({ modalities = ['text', 'image'], longEdge }) {
  return {
    async resolveModelInfo() { return { inputModalities: modalities } },
    imageRequestTarget(_provider, _model, image) {
      const scale = Math.min(1, longEdge / Math.max(image.width, image.height))
      return { width: Math.round(image.width * scale), height: Math.round(image.height * scale), maxImageBytes: 1e7, imageTargetBytes: 1e7 }
    },
  }
}

const agent = { session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) }, options: {} }
const exec = (withAgent = true) => ({ name: TOOL, callId: 'c', ...(withAgent ? { agent } : {}), signal: new AbortController().signal })

describe('dsh_browser_screenshot', () => {
  let context
  afterEach(async () => { if (context !== undefined) await dispose(context) })

  async function screenshot({ attachments, llm, reply, withAgent }) {
    context = fakePluginContext()
    context.services.attachments = attachments
    if (llm !== undefined) context.services.llm = llm
    await apply(context)
    const answer = await pairAndAnswer(context, reply)
    const pending = context.registered.get(TOOL).execute({ tabId: 7 }, exec(withAgent))
    const command = await answer()
    assert.equal(command.method, 'page.screenshot')
    return pending
  }

  it('returns the image the model route receives and states the ratios for that image', async () => {
    const attachments = fakeAttachments({ stored: { width: 1880, height: 2229 } })
    const result = await screenshot({
      attachments,
      llm: fakeLlm({ longEdge: 1859 }),
      reply: () => ({ tabId: 7, data: png(1917, 2273).toString('base64'), mimeType: 'image/png', viewport: { width: 1022, height: 1212 } }),
    })
    assert.equal(result.attachment.attachmentId, 'request-2')
    assert.equal(attachments.saved[0].name, 'chrome-tab-7.png')
    assert.match(result.text, /^Screenshot of Chrome tab 7\. This image is 1568×1859 px and shows a viewport of 1022×1212 CSS px\. /u)
    assert.match(result.text, /CSS x = image x × 0\.6518 and CSS y = image y × 0\.652\./u)
    assert.doesNotMatch(result.text, /may resize/u)
    assert.deepEqual(result, JSON.parse(JSON.stringify(result)))
  })

  it('keeps the stored image and still warns of a resize when the route target does not shrink it', async () => {
    const attachments = fakeAttachments({ stored: { width: 1280, height: 720 } })
    const result = await screenshot({
      attachments,
      llm: fakeLlm({ longEdge: 4096 }),
      reply: () => ({ tabId: 7, data: png(1280, 720).toString('base64'), mimeType: 'image/png', viewport: { width: 1280, height: 720 } }),
    })
    assert.equal(result.attachment.attachmentId, 'stored-1')
    assert.equal(attachments.saved.length, 1)
    // The adapter may still shrink it in its own request path, so no delivery claim.
    assert.match(result.text, /\(DSH may resize the image before you see it\): one image pixel is one CSS px/u)
  })

  it('reports the stored size and warns of a resize when the model route is unknown', async () => {
    const result = await screenshot({
      attachments: fakeAttachments({ stored: { width: 1880, height: 2229 } }),
      reply: () => ({ tabId: 7, data: png(1917, 2273).toString('base64'), mimeType: 'image/png', viewport: { width: 1022, height: 1212 } }),
      withAgent: false,
    })
    assert.equal(result.attachment.attachmentId, 'stored-1')
    assert.match(result.text, /This image is 1880×2229 px and shows a viewport of 1022×1212 CSS px \(DSH may resize the image before you see it\)/u)
    assert.match(result.text, /use CSS x = image x × 1022 \/ image width/u)
  })

  it('says the scale is unavailable when the extension sends no viewport, and still returns the image', async () => {
    const result = await screenshot({
      attachments: fakeAttachments({ stored: { width: 1280, height: 720 } }),
      llm: fakeLlm({ longEdge: 4096 }),
      reply: () => ({ tabId: 7, data: png(1280, 720).toString('base64'), mimeType: 'image/png' }),
    })
    assert.equal(result.attachment.attachmentId, 'stored-1')
    assert.doesNotMatch(result.text, /This image is/u)
    assert.match(result.text, /^Screenshot of Chrome tab 7\. Scale unavailable: .*Click by selector, XPath, or text/u)
  })
})
