import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { apply } from '../lib/index.js'
import { dispose, fakePluginContext, pairAndAnswer } from './helpers/plugin-harness.js'

const TOOL = 'dsh_browser_screenshot'
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** An attachment store that normalizes every image to `stored`. */
function fakeAttachments({ stored, fail } = {}) {
  return {
    saved: [],
    async saveImages(inputs) {
      if (fail !== undefined) throw fail
      return inputs.map(input => {
        this.saved.push(input)
        return { attachmentId: 'stored-' + this.saved.length, mediaType: 'image/png', bytes: input.data.length, ...stored }
      })
    },
    async saveImage() { throw new Error('the screenshot tool saves exactly one image') },
    async readImageRequest() { throw new Error('the screenshot tool does not project request images') },
  }
}

describe('dsh_browser_screenshot', () => {
  let context
  afterEach(async () => { if (context !== undefined) await dispose(context) })

  async function screenshot({ attachments, reply, controller = new AbortController(), onCommand }) {
    context = fakePluginContext()
    context.services.attachments = attachments
    await apply(context)
    const answer = await pairAndAnswer(context, command => {
      onCommand?.(command)
      return reply(command)
    })
    const pending = context.registered.get(TOOL).execute({ tabId: 7 }, { name: TOOL, callId: 'c', signal: controller.signal })
    const command = await answer()
    assert.equal(command.method, 'page.screenshot')
    return pending
  }

  it('saves the screenshot once and states the ratios for the stored image, with the resize caveat', async () => {
    const attachments = fakeAttachments({ stored: { width: 1850, height: 2266 } })
    const result = await screenshot({
      attachments,
      reply: () => ({ tabId: 7, data: PNG.toString('base64'), mimeType: 'image/png', viewport: { width: 1022, height: 1252 } }),
    })
    assert.equal(result.attachment.attachmentId, 'stored-1')
    assert.equal(attachments.saved.length, 1)
    assert.equal(attachments.saved[0].name, 'chrome-tab-7.png')
    assert.equal(attachments.saved[0].mediaType, 'image/png')
    assert.deepEqual(attachments.saved[0].data, PNG)
    assert.equal(result.text, 'Screenshot of Chrome tab 7. This image is 1850×2266 px and shows a viewport of 1022×1252 CSS px'
      + ' (DSH may resize the image before you see it). For a coordinate click, CSS x = image x × 0.5524 and CSS y = image y × 0.5525.'
      + ' If the image you see is not 1850×2266 px, use CSS x = image x × 1022 / image width and CSS y = image y × 1252 / image height.')
    assert.deepEqual(result, JSON.parse(JSON.stringify(result)))
  })

  it('says the scale is unavailable when the extension sends no viewport, and still returns the image', async () => {
    const result = await screenshot({
      attachments: fakeAttachments({ stored: { width: 1280, height: 720 } }),
      reply: () => ({ tabId: 7, data: PNG.toString('base64'), mimeType: 'image/png' }),
    })
    assert.equal(result.attachment.attachmentId, 'stored-1')
    assert.match(result.text, /^Screenshot of Chrome tab 7\. Scale unavailable: .*Click by selector, XPath, or text/u)
    assert.doesNotMatch(result.text, /This image is/u)
  })

  it('throws instead of resolving with an attachment when the call is cancelled during capture', async () => {
    const controller = new AbortController()
    const attachments = fakeAttachments({ stored: { width: 1280, height: 720 } })
    await assert.rejects(screenshot({
      attachments,
      controller,
      onCommand: () => controller.abort(new Error('cancelled by the user')),
      reply: () => ({ tabId: 7, data: PNG.toString('base64'), mimeType: 'image/png', viewport: { width: 1280, height: 720 } }),
    }), /cancelled by the user/u)
    assert.equal(attachments.saved.length, 0, 'nothing is saved after cancellation')
  })

  it('throws instead of resolving with an attachment when the call is cancelled while saving', async () => {
    const controller = new AbortController()
    const attachments = fakeAttachments({ stored: { width: 1280, height: 720 } })
    const save = attachments.saveImages
    attachments.saveImages = async function (inputs) {
      const refs = await save.call(this, inputs)
      controller.abort(new Error('cancelled by the user'))
      return refs
    }
    await assert.rejects(screenshot({
      attachments,
      controller,
      reply: () => ({ tabId: 7, data: PNG.toString('base64'), mimeType: 'image/png', viewport: { width: 1280, height: 720 } }),
    }), /cancelled by the user/u)
  })

  it('fails the call when the screenshot cannot be stored', async () => {
    await assert.rejects(screenshot({
      attachments: fakeAttachments({ fail: new Error('disk full') }),
      reply: () => ({ tabId: 7, data: PNG.toString('base64'), mimeType: 'image/png', viewport: { width: 1280, height: 720 } }),
    }), /disk full/u)
  })
})
