import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { apply } from '../lib/index.js'
import { fakePluginContext } from './helpers/plugin-harness.js'

// XPath and text targets are validated on the host before any Chrome call, so
// these run without a paired extension: a rejection proves the validator ran.
const exec = name => ({
  name, callId: 'call-1', agent: { session: { header: { cwd: '/tmp' } } }, signal: new AbortController().signal,
})

describe('browser target validators', () => {
  let context
  const tool = name => context.registered.get(name)

  beforeEach(async () => {
    context = fakePluginContext({ root: '/tmp' })
    await apply(context)
  })

  afterEach(async () => {
    for (const dispose of context?.disposers ?? []) await dispose?.()
  })

  describe('dsh_browser_click', () => {
    const click = args => tool('dsh_browser_click').execute({ tabId: 7, ...args }, exec('dsh_browser_click'))

    it('requires exactly one of selector, xpath, or text', async () => {
      await assert.rejects(click({}), /Provide a CSS selector, an XPath, a text, or both x and y coordinates/u)
      await assert.rejects(click({ selector: 'a', xpath: '//a' }), /Provide only one of selector, xpath, or text/u)
      await assert.rejects(click({ text: 'Go', xpath: '//a' }), /Provide only one of selector, xpath, or text/u)
    })

    it('rejects a target combined with coordinates, and half a coordinate pair', async () => {
      await assert.rejects(click({ selector: 'a', x: 1, y: 2 }), /not both/u)
      await assert.rejects(click({ x: 1 }), /Provide both finite x and y coordinates/u)
    })

    it('bounds the XPath and text lengths', async () => {
      await assert.rejects(click({ xpath: '   ' }), /xpath must be a non-empty XPath expression/u)
      await assert.rejects(click({ xpath: '/' + 'a'.repeat(2_000) }), /xpath must be a non-empty XPath expression/u)
      await assert.rejects(click({ text: '  ' }), /text must be a non-empty string/u)
      await assert.rejects(click({ text: 'x'.repeat(1_001) }), /text must be a non-empty string/u)
    })

    it('allows index only with xpath or text, and never negative', async () => {
      await assert.rejects(click({ selector: 'a', index: 1 }), /index must be a non-negative integer used with xpath or text/u)
      await assert.rejects(click({ xpath: '//a', index: -1 }), /index must be a non-negative integer used with xpath or text/u)
      await assert.rejects(click({ xpath: '//a', index: 1.5 }), /Invalid browser argument: index|index must be a non-negative integer/u)
    })
  })

  describe('dsh_browser_scroll', () => {
    const scroll = args => tool('dsh_browser_scroll').execute({ tabId: 7, ...args }, exec('dsh_browser_scroll'))

    it('takes either an element target or deltas, not both', async () => {
      await assert.rejects(scroll({}), /Provide a selector, xpath, or text, or one or both scroll deltas/u)
      await assert.rejects(scroll({ text: 'Invoices', deltaY: 100 }), /one or both scroll deltas/u)
    })

    it('refuses frameId and containerSelector with xpath or text', async () => {
      await assert.rejects(scroll({ xpath: '//button', frameId: 2 }), /main document only/u)
      // A target and deltas together is already contradictory on its own.
      await assert.rejects(scroll({ text: 'Invoices', deltaY: 5 }), /Provide a selector, xpath, or text, or one or both scroll deltas/u)
    })

    it('bounds deltas and rejects containerSelector without deltas', async () => {
      await assert.rejects(scroll({ deltaY: 10_001 }), /Scroll deltas must be between -10000 and 10000/u)
      await assert.rejects(scroll({ containerSelector: '#box', selector: '#a' }), /containerSelector requires scroll deltas|Provide a selector, xpath, or text, or one or both scroll deltas/u)
    })
  })

  describe('sequence steps', () => {
    const sequence = steps => tool('dsh_browser_sequence').execute({ tabId: 7, steps }, exec('dsh_browser_sequence'))

    it('accepts xpath and text on click, mouse_move, and scroll steps', async () => {
      // The steps are accepted by the host validator; the call then fails only
      // for lack of a paired extension.
      await assert.rejects(
        sequence([
          { action: 'click', text: 'Download', index: 0 },
          { action: 'click', xpath: '//button' },
          { action: 'mouse_move', text: 'Menu' },
          { action: 'scroll', xpath: '//footer' },
        ]),
        /disconnected|Chrome extension/iu)
    })

    it('rejects a step that mixes a target with coordinates', async () => {
      await assert.rejects(sequence([{ action: 'click', selector: 'a', x: 1, y: 2 }]), /not both/u)
      await assert.rejects(sequence([{ action: 'click', selector: 'a', text: 'Go' }]), /Provide only one of selector, xpath, or text/u)
    })

    it('rejects index without xpath or text on a step', async () => {
      await assert.rejects(sequence([{ action: 'click', selector: 'a', index: 2 }]), /index must be a non-negative integer used with xpath or text/u)
    })
  })
})
