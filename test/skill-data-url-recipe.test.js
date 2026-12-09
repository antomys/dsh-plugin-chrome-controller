import assert from 'node:assert/strict'
import { resolveObjectURL } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'

// The chrome-browser skill documents a dsh_browser_evaluate expression that
// decodes a data: URL into a blob: URL inside the page. Run that exact
// expression, as written in the skill, and compare its bytes with Node's own
// Fetch-standard data: URL decoder.
const skillText = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')

// Normalize CRLF so the fenced-block regex works on a Windows checkout, then
// read the documented recipe.
function extractRecipe(text) {
  const skill = text.replace(/\r\n/gu, '\n')
  const section = skill.slice(skill.indexOf('If the page gives you a `data:` URL'))
  return JSON.parse(/```json\n(.*)\n```/u.exec(section)[1]).expression
}

const recipe = extractRecipe(skillText)
assert.match(recipe, /\('a\[download\]', 'href'\)$/u, 'the documented call ends with its selector and attribute arguments')
const recipeFunction = recipe.slice(0, recipe.lastIndexOf('(')).replace(/^\(|\)$/gu, '')

describe('the documented recipe extraction', () => {
  it('reads a CRLF checkout the same as an LF one', () => {
    // Regression pin: without the CRLF normalization this extraction returns
    // null on a Windows checkout, which is how the suite failed before.
    const crlfText = skillText.replace(/\r\n/gu, '\n').replace(/\n/gu, '\r\n')
    assert.equal(extractRecipe(crlfText), recipe)
  })
})

/** Evaluate the documented recipe against one element holding `value` in `attribute`. */
function runRecipe({ selector = '#file', attribute = 'href', value }) {
  const document = {
    baseURI: 'https://example.com/invoices/',
    querySelector: query => (query === selector && value !== undefined
      ? { getAttribute: name => (name === attribute ? value : null) }
      : null),
  }
  const call = '(' + recipeFunction + ')(' + JSON.stringify(selector) + ', ' + JSON.stringify(attribute) + ')'
  return new Function('document', 'return ' + call)(document)
}

async function blobFor(url) {
  const blob = resolveObjectURL(url)
  assert.ok(blob, 'the recipe returned a live blob: URL')
  return { type: blob.type, bytes: Buffer.from(await blob.arrayBuffer()) }
}

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x80, 0x25])
const percentEncode = bytes => [...bytes].map(byte => '%' + byte.toString(16).padStart(2, '0')).join('')

const FIXTURES = [
  ['a Base64 PDF', 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4 test\n').toString('base64'), 'application/pdf'],
  ['a percent-encoded UTF-8 CSV', 'data:text/csv;charset=utf-8,' + encodeURIComponent('a,é\n1,2\n'), 'text/csv;charset=utf-8'],
  ['a percent-encoded binary PNG', 'data:image/png,' + percentEncode(png), 'image/png'],
  ['Base64 with percent-escaped padding', 'data:text/plain;base64,' + Buffer.from('hi').toString('base64').replace(/=/gu, '%3D'), 'text/plain'],
  ['a CSV with a URL fragment', 'data:text/csv,a%2Cb%0A1%2C2#row=2', 'text/csv'],
  ['a Base64 PNG with a URL fragment', 'data:image/png;base64,' + png.toString('base64') + '#preview', 'image/png'],
  ['Base64 with spaces before the base64 token and line breaks', 'data:application/pdf ; base64,' + Buffer.from('%PDF-1.7 x').toString('base64').replace(/(.{4})/gu, '$1\n'), 'application/pdf'],
  ['a data: URL without a MIME type', 'data:,Hello%2C%20World', 'text/plain;charset=US-ASCII'],
  ['a data: URL with parameters but no MIME essence', 'data:;charset=utf-8,' + encodeURIComponent('héllo'), 'text/plain;charset=utf-8'],
  ['Base64 without a MIME type', 'data:;base64,' + Buffer.from('hi').toString('base64'), 'text/plain;charset=US-ASCII'],
]

describe('the skill data: URL recipe', () => {
  for (const [label, dataUrl, type] of FIXTURES) {
    it('preserves the bytes of ' + label, async () => {
      const expected = Buffer.from(await (await fetch(dataUrl)).arrayBuffer())
      const url = runRecipe({ value: dataUrl })
      try {
        assert.match(url, /^blob:/u)
        const blob = await blobFor(url)
        assert.deepEqual(blob.bytes, expected)
        // The Blob type getter normalizes case, so compare the MIME type itself.
        assert.equal(blob.type.toLowerCase(), type.toLowerCase())
      } finally {
        URL.revokeObjectURL(url)
      }
    })
  }

  it('reads an image from its src attribute', async () => {
    const url = runRecipe({ selector: 'img#chart', attribute: 'src', value: 'data:image/png;base64,' + png.toString('base64') })
    try {
      assert.deepEqual((await blobFor(url)).bytes, png)
    } finally {
      URL.revokeObjectURL(url)
    }
  })

  it('refuses an element without a data: URL, or a missing element', () => {
    assert.throws(() => runRecipe({ value: 'https://example.com/a.pdf' }), /^TypeError: #file has no data: URL in its href attribute$/u)
    assert.throws(() => runRecipe({ value: 'blob:https://example.com/abc' }), /has no data: URL/u)
    assert.throws(() => runRecipe({ value: undefined }), /has no data: URL/u)
  })

  it('returns its URL without keeping it on the page, so revoking that URL frees the blob', () => {
    const first = runRecipe({ value: 'data:text/plain,one' })
    const second = runRecipe({ value: 'data:text/plain,two' })
    assert.notEqual(first, second)
    assert.doesNotMatch(recipe, /window\./u)
    URL.revokeObjectURL(first)
    assert.equal(resolveObjectURL(first), undefined)
    assert.ok(resolveObjectURL(second), 'revoking one URL leaves the other alone')
    URL.revokeObjectURL(second)
  })
})
