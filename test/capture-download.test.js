import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { apply } from '../lib/index.js'
import { call, fakePluginContext, pairAndAnswer, pairSession } from './helpers/plugin-harness.js'

const TOOL = 'dsh_browser_capture_download'

describe('dsh_browser_capture_download', () => {
  let root
  let context
  const exec = () => ({
    name: TOOL,
    callId: 'call-1',
    agent: { session: { header: { cwd: root } } },
    signal: new AbortController().signal,
  })
  const tool = () => context.registered.get(TOOL)

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-chrome-capture-')))
  })

  afterEach(async () => {
    for (const dispose of context?.disposers ?? []) await dispose?.()
    await rm(root, { recursive: true, force: true })
  })

  it('requires exactly one click target', async () => {
    context = fakePluginContext({ root })
    await apply(context)
    const target = tool()
    await assert.rejects(target.execute({ tabId: 7 }, exec()),
      /Provide a CSS selector, an XPath, a text, or both x and y coordinates/u)
    await assert.rejects(target.execute({ tabId: 7, selector: 'a', text: 'Download' }, exec()),
      /Provide only one of selector, xpath, or text/u)
    await assert.rejects(target.execute({ tabId: 7, selector: 'a', x: 10, y: 20 }, exec()),
      /not both/u)
    await assert.rejects(target.execute({ tabId: 7, x: 10 }, exec()),
      /Provide both finite x and y coordinates/u)
  })

  it('rejects index without xpath or text, and a bad filename or accept entry', async () => {
    context = fakePluginContext({ root })
    await apply(context)
    const target = tool()
    await assert.rejects(target.execute({ tabId: 7, selector: 'a', index: 1 }, exec()),
      /index must be a non-negative integer used with xpath or text/u)
    await assert.rejects(target.execute({ tabId: 7, selector: 'a', filename: '../invoice.pdf' }, exec()),
      /filename must be a simple file name without path separators/u)
    // A bare word is an extension ("zip" means ".zip"), as matchesAccept reads
    // it, so the validator only refuses what matchesAccept could not use.
    await assert.rejects(target.execute({ tabId: 7, selector: 'a', accept: ['html page'] }, exec()),
      /accept entries must be MIME types or extensions/u)
    await assert.rejects(target.execute({ tabId: 7, selector: 'a', accept: [42] }, exec()),
      /accept entries must be MIME types or extensions/u)
    await assert.rejects(target.execute({ tabId: 7, selector: 'a', accept: ['application/' + 'x'.repeat(200)] }, exec()),
      /accept entries must be MIME types or extensions/u)
    await assert.rejects(target.execute({ tabId: 7, selector: 'a', accept: [] }, exec()),
      /Invalid number of entries for browser argument: accept/u)
  })

  it('bounds timeoutMs', async () => {
    context = fakePluginContext({ root })
    await apply(context)
    const target = tool()
    for (const timeoutMs of [0, 30_001]) {
      await assert.rejects(target.execute({ tabId: 7, selector: 'a', timeoutMs }, exec()),
        /timeoutMs must be an integer between 1 and 30000/u)
    }
    await assert.rejects(target.execute({ tabId: 7, selector: 'a', timeoutMs: 1.5 }, exec()),
      /Invalid browser argument: timeoutMs/u)
  })

  const shopTabs = { tabs: [{ tabId: 7, url: 'https://shop.test/page' }] }
  const answerWithTab = (reply) => pairAndAnswer(context, command =>
    command.method === 'tabs.list' ? shopTabs : reply(command))

  it('clicks the target and saves the bytes the extension captured', async () => {
    context = fakePluginContext({ root, approvals: ['allowed-once'] })
    await apply(context)
    const pdf = Buffer.from('%PDF-1.7 captured invoice')
    const answer = await answerWithTab(() => ({
      captured: true,
      source: 'bytes',
      via: 'download',
      base64: pdf.toString('base64'),
      bytes: pdf.length,
      contentType: 'application/pdf',
      contentDisposition: 'attachment; filename="Invoice-42.pdf"',
      url: 'https://example.com/invoices/42.pdf?token=secret',
      sourceOrigin: 'https://example.com',
      navigated: false,
      also: [{ via: 'response', contentType: 'application/pdf', bytes: pdf.length }],
    }))
    const pending = tool().execute({
      tabId: 7,
      text: 'Télécharger la facture',
      timeoutMs: 5_000,
      accept: ['application/pdf'],
    }, exec())
    await answer()
    const command = await answer()
    assert.equal(command.method, 'page.captureDownload')
    assert.deepEqual(command.params, {
      tabId: 7,
      timeoutMs: 5_000,
      text: 'Télécharger la facture',
      accept: ['application/pdf'],
      expectedOrigin: 'https://shop.test',
    })
    const result = await pending
    assert.equal(result.saved, true)
    assert.equal(result.relativePath, '.tmp/downloads/Invoice-42.pdf')
    assert.equal(result.contentType, 'application/pdf')
    assert.equal(result.via, 'download')
    assert.equal(result.sourceOrigin, 'https://example.com')
    assert.equal(result.navigated, false)
    assert.equal(result.bytes, pdf.length)
    assert.equal(result.sha256, createHash('sha256').update(pdf).digest('hex'))
    assert.deepEqual(result.also, [{ via: 'response', contentType: 'application/pdf', bytes: pdf.length }])
    const serialized = JSON.stringify(result)
    for (const secret of ['base64', 'blob:', 'token=secret', '/invoices/', 'JVBERi0']) {
      assert.ok(!serialized.includes(secret), 'the result must not contain ' + secret)
    }
    assert.deepEqual(await readFile(join(root, '.tmp', 'downloads', 'Invoice-42.pdf')), pdf)
  })

  it('uses the download name the extension suggests when the caller gave none', async () => {
    context = fakePluginContext({ root, approvals: ['allowed-once'] })
    await apply(context)
    const zip = Buffer.from('PK\x03\x04 stored zip of invoices')
    const answer = await answerWithTab(() => ({
      captured: true,
      source: 'bytes',
      via: 'window-open',
      base64: zip.toString('base64'),
      bytes: zip.length,
      contentType: 'application/zip',
      sourceOrigin: 'https://example.com',
      navigated: false,
      suggestedFileName: 'Laposte_Factures_140926_300926.zip',
      also: [],
    }))
    const pending = tool().execute({ tabId: 7, text: 'Télécharger', timeoutMs: 5_000, accept: ['application/zip'] }, exec())
    await answer()
    await answer()
    const result = await pending
    assert.equal(result.saved, true)
    assert.equal(result.relativePath, '.tmp/downloads/Laposte_Factures_140926_300926.zip')
    assert.ok(!JSON.stringify(result).includes('suggestedFileName'))
    assert.deepEqual(await readFile(join(root, '.tmp', 'downloads', 'Laposte_Factures_140926_300926.zip')), zip)
  })

  it('prefers an explicit filename over the suggested download name', async () => {
    context = fakePluginContext({ root, approvals: ['allowed-once'] })
    await apply(context)
    const pdf = Buffer.from('%PDF-1.7 explicit')
    const answer = await answerWithTab(() => ({
      captured: true,
      source: 'bytes',
      via: 'download',
      base64: pdf.toString('base64'),
      bytes: pdf.length,
      contentType: 'application/pdf',
      sourceOrigin: 'https://example.com',
      navigated: false,
      suggestedFileName: 'suggested-name.pdf',
      also: [],
    }))
    const pending = tool().execute({ tabId: 7, text: 'Télécharger', filename: 'mine.pdf', timeoutMs: 5_000 }, exec())
    await answer()
    await answer()
    assert.equal((await pending).relativePath, '.tmp/downloads/mine.pdf')
  })

  it('fetches a URL the click exposed through the tab, and saves it without exposing the URL', async () => {
    context = fakePluginContext({ root, approvals: ['allowed-once'] })
    await apply(context)
    const pdf = Buffer.from('%PDF-1.4 opened document')
    const answer = await answerWithTab(command => {
      if (command.method === 'page.captureDownload') {
        return {
          captured: true,
          source: 'url',
          via: 'window-open',
          url: 'https://docs.test/getDoc?orderId=42&token=abc',
          contentType: '',
          navigated: false,
          also: [],
        }
      }
      return {
        tabId: 7,
        frameId: 0,
        via: 'page',
        finalUrl: 'https://docs.test/file/invoice-42.pdf',
        status: 200,
        contentType: 'application/pdf',
        contentDisposition: '',
        bytes: pdf.length,
        base64: pdf.toString('base64'),
      }
    })
    const pending = tool().execute({ tabId: 7, selector: 'a[href*="invoice"]' }, exec())
    await answer()
    const commands = [await answer(), await answer()]
    assert.deepEqual(commands.map(command => [command.method, command.params]), [
      ['page.captureDownload', { tabId: 7, timeoutMs: 10_000, selector: 'a[href*="invoice"]', expectedOrigin: 'https://shop.test' }],
      ['page.fetchFile', { tabId: 7, url: 'https://docs.test/getDoc?orderId=42&token=abc' }],
    ])
    const result = await pending
    assert.equal(result.saved, true)
    assert.equal(result.via, 'window-open')
    // The extension reported no sourceOrigin for this URL, so the fetched final URL's origin is used.
    assert.equal(result.sourceOrigin, 'https://docs.test')
    assert.equal(result.relativePath, '.tmp/downloads/invoice-42.pdf')
    assert.deepEqual(result.also, [])
    const serialized = JSON.stringify(result)
    for (const secret of ['token=abc', 'getDoc', 'finalUrl', 'blob:']) {
      assert.ok(!serialized.includes(secret), 'the result must not contain ' + secret)
    }
  })

  it('reports a capture timeout without writing anything', async () => {
    context = fakePluginContext({ root, approvals: ['allowed-once'] })
    await apply(context)
    const answer = await answerWithTab(() => ({
      captured: false,
      reason: 'no file within 10000 ms',
      navigated: true,
      clicked: true,
    }))
    const pending = tool().execute({ tabId: 7, xpath: '//button[contains(., "Télécharger")]' }, exec())
    await answer()
    await answer()
    assert.deepEqual(await pending, {
      saved: false,
      reason: 'no file within 10000 ms',
      navigated: true,
      clicked: true,
    })
    await assert.rejects(readdir(join(root, '.tmp')), { code: 'ENOENT' })
  })

  it('passes on how many downloads Site Access or the DSH Web block refused', async () => {
    context = fakePluginContext({ root, approvals: ['allowed-once', 'allowed-once'] })
    await apply(context)
    const refusedAnswer = await answerWithTab(() => ({
      captured: false,
      reason: 'the download was refused by Site Access or the DSH Web block',
      refusedByPolicy: 2,
      navigated: false,
      clicked: true,
    }))
    const refused = tool().execute({ tabId: 7, selector: '#export' }, exec())
    await refusedAnswer()
    await refusedAnswer()
    assert.deepEqual(await refused, {
      saved: false,
      reason: 'the download was refused by Site Access or the DSH Web block',
      refusedByPolicy: 2,
      navigated: false,
      clicked: true,
    })

    const pdf = Buffer.from('%PDF-1.7 allowed copy')
    const savedAnswer = await answerWithTab(() => ({
      captured: true, source: 'bytes', via: 'download', base64: pdf.toString('base64'), bytes: pdf.length,
      contentType: 'application/pdf', suggestedFileName: 'allowed.pdf', sourceOrigin: 'https://shop.test',
      navigated: false, also: [], refusedByPolicy: 1,
    }))
    const saved = tool().execute({ tabId: 7, selector: '#export' }, exec())
    await savedAnswer()
    await savedAnswer()
    const result = await saved
    assert.equal(result.saved, true)
    assert.equal(result.refusedByPolicy, 1)
  })

  it('keeps the approval rules for a credentialed cross-origin retry', async () => {
    context = fakePluginContext({ root, approvals: ['allowed-once', 'allowed-once'] })
    await apply(context)
    const pdf = Buffer.from('%PDF-1.4 s3 invoice')
    const answer = await answerWithTab(command => {
      if (command.method === 'page.captureDownload') {
        return {
          captured: true,
          source: 'url',
          via: 'download',
          url: 'https://example.com/dl/1',
          contentType: '',
          sourceOrigin: 'https://example.com',
          navigated: false,
        }
      }
      if (command.method === 'page.fetchFile') {
        return { tabId: 7, needsApproval: 'cors-retry', url: 'https://example.com/dl/1', retryToken: 'token-1' }
      }
      return {
        tabId: 7,
        via: 'extension',
        finalUrl: 'https://bucket.s3.test/inv.pdf',
        contentType: 'application/pdf',
        bytes: pdf.length,
        base64: pdf.toString('base64'),
      }
    })
    const pending = tool().execute({ tabId: 7, selector: '#download' }, exec())
    await answer()
    const commands = [await answer(), await answer(), await answer()]
    assert.deepEqual(commands.map(command => command.method), ['page.captureDownload', 'page.fetchFile', 'page.fetchFileRetry'])
    const result = await pending
    assert.equal(result.saved, true)
    assert.equal(result.sourceOrigin, 'https://example.com')
    assert.equal(context.services.approval.asked.length, 2)
    assert.match(context.services.approval.asked[1].reason, /Allow the Chrome extension to fetch it/u)
    assert.equal(JSON.stringify(result).includes('retryToken'), false)
    assert.deepEqual(await readFile(join(root, '.tmp', 'downloads', 'inv.pdf')), pdf)
  })

  it('fails closed when no sandbox backend is usable and unsafe downloads is off', async () => {
    context = fakePluginContext({ root, noSandboxBackend: true, approvals: ['allowed-once'] })
    await apply(context)
    const pdf = Buffer.from('%PDF-1.7 confined')
    const answer = await answerWithTab(() => ({
      captured: true, source: 'bytes', via: 'download', base64: pdf.toString('base64'), bytes: pdf.length,
      contentType: 'application/pdf', contentDisposition: 'attachment; filename="a.pdf"',
      url: 'https://example.com/a.pdf', sourceOrigin: 'https://example.com', navigated: false, also: [],
      unsafeDownloads: false,
    }))
    const pending = tool().execute({ tabId: 7, selector: 'a' }, exec())
    await answer()
    await answer()
    await assert.rejects(pending, /no sandbox backend is usable/u)
    await assert.rejects(readdir(join(root, '.tmp')), { code: 'ENOENT' })
  })

  it('writes unconfined and reports it when no backend is usable and unsafe downloads is on', async () => {
    context = fakePluginContext({ root, noSandboxBackend: true, approvals: ['allowed-once'] })
    await apply(context)
    const pdf = Buffer.from('%PDF-1.7 unconfined')
    const answer = await answerWithTab(() => ({
      captured: true, source: 'bytes', via: 'download', base64: pdf.toString('base64'), bytes: pdf.length,
      contentType: 'application/pdf', contentDisposition: 'attachment; filename="a.pdf"',
      url: 'https://example.com/a.pdf', sourceOrigin: 'https://example.com', navigated: false, also: [],
      unsafeDownloads: true,
    }))
    const pending = tool().execute({ tabId: 7, selector: 'a' }, exec())
    await answer()
    await answer()
    const result = await pending
    assert.equal(result.saved, true)
    assert.equal(result.confined, false)
    assert.equal(result.relativePath, '.tmp/downloads/a.pdf')
    assert.deepEqual(await readFile(join(root, '.tmp', 'downloads', 'a.pdf')), pdf)
    // The plugin tried the confined writer before falling back.
    assert.equal(context.services.sandbox.calls, 2)
  })

  it('keeps the confined write when a backend is usable even if unsafe downloads is on', async () => {
    context = fakePluginContext({ root, approvals: ['allowed-once'] })
    await apply(context)
    const pdf = Buffer.from('%PDF-1.7 confined')
    const answer = await answerWithTab(() => ({
      captured: true, source: 'bytes', via: 'download', base64: pdf.toString('base64'), bytes: pdf.length,
      contentType: 'application/pdf', contentDisposition: 'attachment; filename="a.pdf"',
      url: 'https://example.com/a.pdf', sourceOrigin: 'https://example.com', navigated: false, also: [],
      unsafeDownloads: true,
    }))
    const pending = tool().execute({ tabId: 7, selector: 'a' }, exec())
    await answer()
    await answer()
    const result = await pending
    assert.equal(result.saved, true)
    assert.equal(result.confined, true)
  })

  it('refuses to save under a read-only session file policy', async () => {
    context = fakePluginContext({ root, mode: 'read-only' })
    await apply(context)
    await assert.rejects(tool().execute({ tabId: 7, selector: 'a' }, exec()), /read-only/u)
  })

  /** Pair a fake extension that answers every polled command through `reply`. */
  async function pairAndServe(reply) {
    const sessionToken = await pairSession(context)
    const seen = []
    let stopped = false
    const loop = (async () => {
      while (!stopped) {
        const { commands } = await call(context, 'poll', { sessionToken })
        for (const command of commands ?? []) {
          seen.push(command)
          await call(context, 'respond', { sessionToken, id: command.id, ok: true, result: reply(command) })
        }
      }
    })()
    return { seen, stop: async () => { stopped = true; await loop.catch(() => {}) } }
  }

  const capturedPdf = pdf => ({
    captured: true, source: 'bytes', via: 'download', base64: pdf.toString('base64'), bytes: pdf.length,
    contentType: 'application/pdf', contentDisposition: 'attachment; filename="a.pdf"',
    url: 'https://example.com/a.pdf', sourceOrigin: 'https://example.com', navigated: false, also: [],
    captureId: 'cap-1',
  })

  it('reports a confirmed save so the extension can erase the paused download, without exposing the id', async () => {
    context = fakePluginContext({ root, approvals: ['allowed-once'] })
    await apply(context)
    const pdf = Buffer.from('%PDF-1.7 saved')
    const server = await pairAndServe(command => {
      if (command.method === 'tabs.list') return shopTabs
      return command.method === 'page.captureDownload' ? capturedPdf(pdf) : { settled: true }
    })
    try {
      const result = await tool().execute({ tabId: 7, selector: 'a' }, exec())
      assert.equal(result.saved, true)
      assert.equal(JSON.stringify(result).includes('cap-1'), false)
      const finish = server.seen.find(command => command.method === 'page.captureDownloadFinish')
      assert.deepEqual(finish?.params, { captureId: 'cap-1', saved: true, bytes: pdf.length })
    } finally {
      await server.stop()
    }
  })

  it('tells the caller when a copy stays in Downloads, or why cleanup did not happen', async () => {
    for (const [reply, expected] of [
      [{ settled: true, saved: true, removed: 1, leftInDownloads: 0 }, undefined],
      [{ settled: true, saved: true, removed: 0, leftInDownloads: 2 }, { leftInDownloads: 2 }],
      [{ settled: false, reason: 'the capture was already settled, most likely after its wait expired' },
        { leftInDownloads: 'unknown', cleanup: 'the capture was already settled, most likely after its wait expired' }],
      // A settled reply that does not say what it left is not evidence of a
      // clean Downloads folder.
      [{ settled: true }, { leftInDownloads: 'unknown', cleanup: 'the extension did not report what it left in Downloads' }],
    ]) {
      context = fakePluginContext({ root, approvals: ['allowed-once'] })
      await apply(context)
      const pdf = Buffer.from('%PDF-1.7 report')
      const server = await pairAndServe(command => {
        if (command.method === 'tabs.list') return shopTabs
        return command.method === 'page.captureDownload' ? capturedPdf(pdf) : reply
      })
      try {
        const result = await tool().execute({ tabId: 7, selector: 'a', filename: 'r-' + String(Math.random()).slice(2) + '.pdf' }, exec())
        assert.equal(result.saved, true)
        if (expected === undefined) {
          assert.equal('leftInDownloads' in result, false)
          assert.equal('cleanup' in result, false)
        } else {
          assert.deepEqual({ leftInDownloads: result.leftInDownloads, ...(result.cleanup ? { cleanup: result.cleanup } : {}) }, expected)
        }
      } finally {
        await server.stop()
        for (const dispose of context.disposers ?? []) await dispose?.()
      }
    }
  })

  it('reports a failed save so the extension resumes the paused download, and says what was resumed', async () => {
    context = fakePluginContext({ root, approvals: ['allowed-once'] })
    await apply(context)
    const notPdf = Buffer.from('<html>not a pdf</html>')
    const server = await pairAndServe(command => {
      if (command.method === 'tabs.list') return shopTabs
      return command.method === 'page.captureDownload'
        ? { ...capturedPdf(notPdf), contentType: 'application/pdf', contentDisposition: 'attachment; filename="a.exe"' }
        : { settled: true, saved: false, removed: 0, leftInDownloads: 1 }
    })
    try {
      const error = await tool().execute({ tabId: 7, selector: 'a', filename: 'a.pdf' }, exec())
        .then(() => undefined, failure => failure)
      const finish = server.seen.find(command => command.method === 'page.captureDownloadFinish')
      assert.deepEqual(finish?.params, { captureId: 'cap-1', saved: false })
      // The save fails, but the paused download is now in Downloads: the model
      // must be told instead of receiving only the save error.
      assert.match(error.message, /1 Chrome download\(s\) were resumed into Downloads\./u)
      assert.doesNotMatch(error.message, /https:\/\/|cap-1|token=/u)
    } finally {
      await server.stop()
    }
  })

  it('reports a dialog that interrupts the capture without saving or settling twice', async () => {
    context = fakePluginContext({ root, approvals: ['allowed-once'] })
    await apply(context)
    // The dialog question is answered in-process; the extension answers the
    // inspect and respond commands, as the real one does.
    context.services.userQuestions = {
      async ask({ questions }) {
        return { answers: [{ id: questions[0].id, selected: ['Cancel'] }] }
      },
    }
    const server = await pairAndServe(command => {
      if (command.method === 'tabs.list') return shopTabs
      if (command.method === 'page.captureDownload') return { blockedByDialog: 'd1' }
      if (command.method === 'page.dialogInspect') {
        return {
          status: 'open',
          dialog: { id: 'd1', type: 'confirm', origin: 'https://example.com', message: 'Leave the page?' },
        }
      }
      if (command.method === 'page.dialogRespond') return { status: 'dismissed' }
      return {}
    })
    try {
      const result = await tool().execute({ tabId: 7, selector: '#download' }, exec())
      assert.equal(result.interrupted, true)
      assert.equal(result.status, 'dialog_handled')
      assert.equal(result.resolution, 'dismissed')
      // A handled dialog can let the click continue: no file was saved, nothing
      // was captured, and a later download is not tracked.
      assert.equal('saved' in result, false)
      assert.equal('captured' in result, false)
      assert.equal(result.leftInDownloads, 'unknown')
      assert.match(result.cleanup, /download the click starts afterwards is not tracked/u)
      const methods = server.seen.map(command => command.method)
      assert.ok(methods.includes('page.dialogInspect'))
      assert.ok(methods.includes('page.dialogRespond'))
      assert.equal(methods.includes('page.fetchFile'), false)
      assert.equal(methods.includes('page.captureDownloadFinish'), false, 'the extension already settled the abort')
      await assert.rejects(readdir(join(root, '.tmp')), { code: 'ENOENT' })
    } finally {
      await server.stop()
    }
  })

  it('saves nothing and names only the origin when the credentialed retry is refused', async () => {
    context = fakePluginContext({ root, approvals: ['allowed-once', 'rejected'] })
    await apply(context)
    const answer = await answerWithTab(command => {
      if (command.method === 'page.captureDownload') {
        return {
          captured: true,
          source: 'url',
          via: 'download',
          url: 'https://example.com/secret/dl?id=42',
          contentType: '',
          sourceOrigin: 'https://example.com',
          navigated: false,
          also: [],
          captureId: 'cap-refused',
        }
      }
      if (command.method === 'page.fetchFile') {
        return {
          tabId: 7,
          needsApproval: 'cors-retry',
          url: 'https://example.com/secret/dl?id=42',
          retryToken: 'retry-secret',
        }
      }
      return { settled: true, saved: false }
    })
    const pending = tool().execute({ tabId: 7, selector: '#download' }, exec())
    pending.catch(() => {})
    assert.equal((await answer()).method, 'tabs.list')
    assert.equal((await answer()).method, 'page.captureDownload')
    assert.equal((await answer()).method, 'page.fetchFile')
    // The refusal must still be reported, so the extension resumes the download.
    const finish = await answer()
    const error = await pending.then(() => undefined, failure => failure)
    assert.match(error.message, /credentialed request to https:\/\/example\.com\. Nothing was saved/u)
    assert.doesNotMatch(error.message, /dl\?id=42|retry-secret/u)
    assert.deepEqual(finish.params, { captureId: 'cap-refused', saved: false })
    await assert.rejects(readdir(join(root, '.tmp')), { code: 'ENOENT' })
  })

  it('refuses to click when approval is declined or unavailable', async () => {
    context = fakePluginContext({ root, approvals: ['rejected'] })
    await apply(context)
    const answer = await answerWithTab(() => { throw new Error('must not click without approval') })
    const pending = tool().execute({ tabId: 7, selector: '#download' }, exec())
    assert.equal((await answer()).method, 'tabs.list')
    await assert.rejects(pending, /declined/u)
    assert.match(context.services.approval.asked[0].reason, /https:\/\/shop\.test/u)
    await assert.rejects(readdir(join(root, '.tmp')), { code: 'ENOENT' })
  })

  it('refuses a captured download URL targeting the DSH Web origin', async () => {
    context = fakePluginContext({ root, approvals: ['allowed-once'] })
    await apply(context)
    const answer = await answerWithTab(() => ({
      captured: true,
      source: 'url',
      via: 'window-open',
      url: 'http://127.0.0.1:3080/api/secrets',
      contentType: '',
      navigated: false,
      also: [],
    }))
    const pending = tool().execute({ tabId: 7, selector: '#download' }, exec())
    await answer()
    await answer()
    await assert.rejects(pending, /DSH Web origin/u)
    await assert.rejects(readdir(join(root, '.tmp')), { code: 'ENOENT' })
  })
})
