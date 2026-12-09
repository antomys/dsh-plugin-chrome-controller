import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { applyPlugin, dispose, pairAndAnswer } from './helpers/plugin-harness.js'

describe('plugin evaluate approval for blank frames', () => {
  let context
  afterEach(async () => {
    if (context !== undefined) await dispose(context)
    context = undefined
  })

  it('names the parent tab origin for an about:blank frame that reports no origin of its own', async () => {
    context = await applyPlugin({ approvals: ['allowed-once'] })
    const exec = { agent: { session: {} }, signal: new AbortController().signal }
    const answer = await pairAndAnswer(context, command => {
      if (command.method === 'page.frames') {
        return { frames: [{ frameId: 0, url: 'https://parent.test/app' }, { frameId: 2, url: 'about:blank' }] }
      }
      if (command.method === 'tabs.list') return { tabs: [{ tabId: 7, url: 'https://parent.test/app' }] }
      return { value: 'ok' }
    })

    const result = context.registered.get('dsh_browser_evaluate').execute({ tabId: 7, frameId: 2, expression: '1' }, exec)
    assert.equal((await answer()).method, 'page.frames')
    assert.equal((await answer()).method, 'tabs.list')
    const evaluate = await answer()
    assert.equal(evaluate.method, 'page.evaluate')
    assert.equal(evaluate.params.frameId, 2)
    assert.equal(evaluate.params.expectedOrigin, 'https://parent.test')
    assert.equal((await result).value, 'ok')
    const asked = context.services.approval.asked
    assert.equal(asked.length, 1)
    assert.match(asked[0].reason, /on origin https:\/\/parent\.test \(tab 7\)/u)
  })
})
