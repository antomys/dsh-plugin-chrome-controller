import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { detectKind, expectedKindForMime, expectedKindForName, verifyContent, verifyWorkbookContent, verifyWorkbookText } from '../lib/file-type.js'
import { MAX_FILE_NAME_CHARS, sanitizeFileName } from '../lib/workspace-file.js'
import { PAGE_ERROR_PREFIX } from '../extension/page-content.js'

const bytes = value => Buffer.from(value, 'latin1')
const PDF = bytes('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj')
const PNG = bytes('\x89PNG\r\n\x1a\n\0\0\0\rIHDR')
const ZIP = bytes('PK\x03\x04\x14\0\0\0')
// Shape of the page amazon.fr returned with HTTP 200 for an expired invoice link.
const AMAZON_ERROR = bytes('\n\n<html>\n<head>\n<title>Toutes nos excuses</title>\n<style><!--\n.serif { font-family: times,serif; }\n--></style>\n</head>\n<body>Une erreur de syst&egrave;me interne a &eacute;t&eacute; d&eacute;cel&eacute;e.</body></html>')

const crc32 = data => {
  let crc = ~0
  for (const byte of data) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return ~crc >>> 0
}

/** A real minimal ZIP: stored entries, a central directory, and an EOCD, per APPNOTE.TXT. */
function zipEntries(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const [name, text = ''] = Array.isArray(entry) ? entry : [entry, '']
    const nameBytes = Buffer.from(name, 'latin1')
    const data = Buffer.from(text, 'latin1')
    const local = Buffer.alloc(30)
    local.write('PK\x03\x04', 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26)
    locals.push(local, nameBytes, data)
    const central = Buffer.alloc(46)
    central.write('PK\x01\x02', 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6)
    central.writeUInt32LE(crc32(data), 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBytes)
    offset += local.length + nameBytes.length + data.length
  }
  const centralDirectory = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.write('PK\x05\x06', 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDirectory.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralDirectory, eocd])
}

describe('content detection', () => {
  it('recognises binary signatures', () => {
    assert.equal(detectKind(PDF), 'pdf')
    assert.equal(detectKind(PNG), 'png')
    assert.equal(detectKind(bytes('\xff\xd8\xff\xe0')), 'jpeg')
    assert.equal(detectKind(bytes('GIF89a')), 'gif')
    assert.equal(detectKind(bytes('RIFF\0\0\0\0WEBPVP8 ')), 'webp')
    assert.equal(detectKind(ZIP), 'zip')
    assert.equal(detectKind(bytes('\x1f\x8b\x08')), 'gzip')
  })

  it('accepts a PDF header after leading junk, as PDF readers do', () => {
    assert.equal(detectKind(bytes('\r\n\r\n%PDF-1.7')), 'pdf')
  })

  it('recognises HTML pages, including with a BOM, whitespace, or uppercase tags', () => {
    assert.equal(detectKind(AMAZON_ERROR), 'html')
    assert.equal(detectKind(bytes('\xef\xbb\xbf  <!DOCTYPE html><html>')), 'html')
    assert.equal(detectKind(bytes('<HTML><BODY>')), 'html')
    assert.equal(detectKind(bytes('<!-- comment --><p>')), 'html')
  })

  it('does not mistake text that starts like a tag for HTML', () => {
    assert.equal(detectKind(bytes('<bogus> not html')), 'text')
    assert.equal(detectKind(bytes('<abc,def\n1,2')), 'text')
  })

  it('checks the exact ZIP signature before the permissive PDF header', () => {
    const zipOfPdfs = zipEntries(['inv-1.pdf', ['inv-2.pdf', '%PDF-1.4 stored uncompressed']])
    assert.equal(detectKind(zipOfPdfs), 'zip')
    assert.equal(verifyContent({ fileName: 'download', contentType: undefined, data: zipOfPdfs }).fileName, 'download.zip')
    assert.equal(detectKind(bytes('\r\n\r\n%PDF-1.7')), 'pdf') // a plain PDF is unaffected
  })

  it('separates text from unrecognised binary', () => {
    assert.equal(detectKind(bytes('date,amount\n2026-11-18,42.00\n')), 'text')
    assert.equal(detectKind(bytes('{"ok":true}')), 'text')
    assert.equal(detectKind(bytes('\0\x01\x02\x03binary')), undefined)
  })

  it('only trusts known extensions and specific content types', () => {
    assert.equal(expectedKindForName('invoice.PDF'), 'pdf')
    assert.equal(expectedKindForName('report.xlsx'), 'zip')
    assert.equal(expectedKindForName('book.xlsm'), 'zip')
    assert.equal(expectedKindForName('notes.docm'), 'zip')
    assert.equal(expectedKindForName('deck.pptm'), 'zip')
    assert.equal(expectedKindForName('download.php'), undefined)
    assert.equal(expectedKindForName('invoice'), undefined)
    assert.equal(expectedKindForMime('application/pdf; charset=UTF-8'), 'pdf')
    assert.equal(expectedKindForMime('application/octet-stream'), undefined)
    assert.equal(expectedKindForMime(undefined), undefined)
  })
})

describe('verifyContent', () => {
  it('accepts content that matches the extension', () => {
    assert.deepEqual(verifyContent({ fileName: 'a.pdf', contentType: 'application/pdf', data: PDF }), { fileName: 'a.pdf', kind: 'pdf' })
    assert.equal(verifyContent({ fileName: 'r.xlsx', contentType: 'application/octet-stream', data: ZIP }).fileName, 'r.xlsx')
    assert.equal(verifyContent({ fileName: 'a.csv', contentType: 'text/csv', data: bytes('a,b\n1,2\n') }).fileName, 'a.csv')
  })

  it('refuses an HTML error page saved as a PDF, naming its title', () => {
    assert.throws(
      () => verifyContent({ fileName: 'invoice.pdf', contentType: 'text/html', data: AMAZON_ERROR }),
      error => error.message === PAGE_ERROR_PREFIX + 'Expected a PDF for invoice.pdf, but received an HTML page titled "Toutes nos excuses". Nothing was saved. The link may have expired or need a sign-in: read it again from the page that lists it.')
  })

  it('trusts the bytes, not the declared type: a real PDF sent as octet-stream or text/html is accepted', () => {
    assert.equal(verifyContent({ fileName: 'a.pdf', contentType: 'application/octet-stream', data: PDF }).kind, 'pdf')
    assert.equal(verifyContent({ fileName: 'a.pdf', contentType: 'text/html', data: PDF }).kind, 'pdf')
  })

  it('refuses a web page where text data is expected', () => {
    assert.throws(() => verifyContent({ fileName: 'export.csv', contentType: 'text/csv', data: AMAZON_ERROR }), /Expected a text file for export\.csv, but received an HTML page/u)
  })

  it('refuses an empty file under a known extension', () => {
    assert.throws(() => verifyContent({ fileName: 'a.pdf', contentType: 'application/pdf', data: Buffer.alloc(0) }), /received an empty file/u)
  })

  it('falls back to the declared Content-Type when the extension proves nothing', () => {
    assert.throws(
      () => verifyContent({ fileName: 'get.php', contentType: 'application/pdf', data: AMAZON_ERROR }),
      /Expected a PDF from the declared Content-Type application\/pdf, but received an HTML page/u)
    assert.equal(verifyContent({ fileName: 'get.php', contentType: 'application/octet-stream', data: AMAZON_ERROR }).fileName, 'get.php')
  })

  it('accepts an HTML page saved on purpose as .html', () => {
    assert.equal(verifyContent({ fileName: 'page.html', contentType: 'text/html', data: AMAZON_ERROR }).kind, 'html')
  })

  it('adds an extension from the content when the name has none', () => {
    assert.equal(verifyContent({ fileName: 'invoice', contentType: 'application/octet-stream', data: PDF }).fileName, 'invoice.pdf')
    assert.equal(verifyContent({ fileName: 'download', contentType: undefined, data: bytes('\0\x01\x02') }).fileName, 'download')
  })

  it('fits a detected extension into a name at the length limit', () => {
    const { fileName } = verifyContent({ fileName: 'a'.repeat(MAX_FILE_NAME_CHARS), contentType: 'application/pdf', data: PDF })
    assert.equal(fileName.length, MAX_FILE_NAME_CHARS)
    assert.ok(fileName.endsWith('.pdf'))
    assert.equal(sanitizeFileName(fileName), fileName)
  })

  it('reports an unrecognised binary file under a known extension', () => {
    assert.throws(() => verifyContent({ fileName: 'a.png', contentType: 'image/png', data: bytes('\0\x01\x02\x03') }), /Expected a PNG image for a\.png, but received unrecognised binary content/u)
  })
})

describe('naming a nameless save by the exact format', () => {
  const nameFor = data => verifyContent({ fileName: 'download', contentType: undefined, data }).fileName

  it('names Office Open XML archives by their entry names', () => {
    assert.equal(nameFor(zipEntries(['[Content_Types].xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml'])), 'download.xlsx')
    assert.equal(nameFor(zipEntries(['[Content_Types].xml', 'xl/workbook.xml', 'xl/vbaProject.bin'])), 'download.xlsm')
    assert.equal(nameFor(zipEntries(['[Content_Types].xml', 'word/document.xml'])), 'download.docx')
    assert.equal(nameFor(zipEntries(['[Content_Types].xml', 'word/document.xml', 'word/vbaProject.bin'])), 'download.docm')
    assert.equal(nameFor(zipEntries(['[Content_Types].xml', 'ppt/presentation.xml'])), 'download.pptx')
    assert.equal(nameFor(zipEntries(['[Content_Types].xml', 'ppt/presentation.xml', 'ppt/vbaProject.bin'])), 'download.pptm')
  })

  it('names EPUB and OpenDocument archives by their stored mimetype entry', () => {
    assert.equal(nameFor(zipEntries([['mimetype', 'application/epub+zip'], 'META-INF/container.xml'])), 'download.epub')
    assert.equal(nameFor(zipEntries([['mimetype', 'application/vnd.oasis.opendocument.text'], 'content.xml'])), 'download.odt')
    assert.equal(nameFor(zipEntries([['mimetype', 'application/vnd.oasis.opendocument.spreadsheet'], 'content.xml'])), 'download.ods')
    assert.equal(nameFor(zipEntries([['mimetype', 'application/vnd.oasis.opendocument.presentation'], 'content.xml'])), 'download.odp')
  })

  it('keeps a generic ZIP when no format is proven: no markers, markers only in bodies, missing declarations, or unreadable archives', () => {
    assert.equal(nameFor(zipEntries(['invoice-1.pdf', 'invoice-2.pdf'])), 'download.zip')
    assert.equal(nameFor(zipEntries(['[Content_Types].xml', ['notes.txt', 'unzip it and edit xl/workbook.xml first']])), 'download.zip')
    assert.equal(nameFor(zipEntries(['xl/workbook.xml'])), 'download.zip')
    assert.equal(nameFor(zipEntries([['mimetype', 'application/whatever-custom-type'], 'content.xml'])), 'download.zip')
    const xlsx = zipEntries(['[Content_Types].xml', 'xl/workbook.xml'])
    assert.equal(nameFor(xlsx.subarray(0, xlsx.length - 23)), 'download.zip') // EOCD gone
    assert.equal(nameFor(bytes('PK\x05\x06' + '\0'.repeat(18))), 'download.zip') // empty archive
  })

  it('names delimited text as CSV or TSV', () => {
    assert.equal(nameFor(Buffer.from('date,amount\n2026-11-18,42.00\n2026-11-19,7.50\n')), 'download.csv')
    assert.equal(nameFor(Buffer.from('a;b;c\n1;2;3\n4;5;6\n')), 'download.csv')
    assert.equal(nameFor(Buffer.from('name\tqty\na\t2\nb\t3\n')), 'download.tsv')
    assert.equal(nameFor(Buffer.from('date,amount\n"2026-11-18, Paris",42.00\n2026-11-19,7.50\n2026-11-20,1.00\n')), 'download.csv') // quoted comma
    assert.equal(nameFor(Buffer.from('\ufeffdate,amount\n2026-11-18,42.00\n2026-11-19,7.50\n')), 'download.csv') // UTF-8 BOM
    assert.equal(nameFor(Buffer.from('a,b\n1,2\n\n3,4\n')), 'download.csv') // empty line between rows
  })

  it('keeps prose, JSON and markup plain text even when lines look regular', () => {
    assert.equal(nameFor(Buffer.from('plain prose here\nwith, a comma\nand more text\n')), 'download.txt') // ragged comma counts
    assert.equal(nameFor(Buffer.from('a,b\n1,2\n')), 'download.txt') // only two rows
    assert.equal(nameFor(Buffer.from('{"a":1,"b":2}\n{"a":3,"b":4}\n{"a":5,"b":6}\n')), 'download.txt') // JSON lines
    assert.equal(nameFor(Buffer.from('<tr><td>a</td></tr>\n<tr><td>b</td></tr>\n<tr><td>c</td></tr>\n')), 'download.txt') // markup fragment
    assert.equal(nameFor(Buffer.from('one "two, three\nfour\nfive\n')), 'download.txt') // unbalanced quotes
  })

  it('never renames a name that already has an extension', () => {
    assert.equal(verifyContent({ fileName: 'report.xlsx', contentType: undefined, data: zipEntries(['[Content_Types].xml', 'xl/workbook.xml']) }).fileName, 'report.xlsx')
    assert.equal(verifyContent({ fileName: 'export.csv', contentType: undefined, data: Buffer.from('a,b\n1,2\n3,4\n') }).fileName, 'export.csv')
  })
})

describe('verifyWorkbookContent', () => {
  const OLE2 = bytes('\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1\x00\x00\x00\x00')

  it('detects legacy OLE2 (.xls) and accepts .xlsx, .xlsm, .xls, .ods, .csv, and .tsv exports', () => {
    assert.equal(detectKind(OLE2), 'ole2')
    assert.equal(expectedKindForName('legacy.xls'), 'ole2')
    assert.equal(expectedKindForMime('application/vnd.ms-excel'), 'ole2')

    const xlsx = verifyWorkbookContent({ data: zipEntries(['[Content_Types].xml', 'xl/workbook.xml']) })
    assert.equal(xlsx.fileName, 'workbook.xlsx')
    assert.equal(xlsx.kind, 'zip')

    const xlsm = verifyWorkbookContent({ data: zipEntries(['[Content_Types].xml', 'xl/workbook.xml', 'xl/vbaProject.bin']) })
    assert.equal(xlsm.fileName, 'workbook.xlsm')

    const xls = verifyWorkbookContent({ contentType: 'application/vnd.ms-excel', data: OLE2 })
    assert.equal(xls.fileName, 'workbook.xls')
    assert.equal(xls.kind, 'ole2')

    const ods = verifyWorkbookContent({ data: zipEntries([['mimetype', 'application/vnd.oasis.opendocument.spreadsheet'], 'content.xml']) })
    assert.equal(ods.fileName, 'workbook.ods')

    const csv = verifyWorkbookContent({ contentType: 'text/csv; charset=utf-8', data: Buffer.from('date,amount\n2026-11-18,42.00\n2026-11-19,7.50\n') })
    assert.equal(csv.fileName, 'workbook.csv')
    assert.equal(csv.kind, 'text')

    const tsv = verifyWorkbookContent({ contentType: 'text/tab-separated-values', data: Buffer.from('name\tqty\na\t2\nb\t3\n') })
    assert.equal(tsv.fileName, 'workbook.tsv')
  })

  it('rejects empty bodies, HTML error pages, non-workbook binaries, non-spreadsheet ZIPs, and JSON/XML text', () => {
    assert.throws(() => verifyWorkbookContent({ data: Buffer.alloc(0) }), /empty/u)
    assert.throws(
      () => verifyWorkbookContent({ contentType: 'text/html', data: AMAZON_ERROR }),
      error => error.message.startsWith(PAGE_ERROR_PREFIX) && /HTML page/u.test(error.message),
    )
    assert.throws(
      () => verifyWorkbookContent({ contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: AMAZON_ERROR }),
      error => error.message.startsWith(PAGE_ERROR_PREFIX) && /HTML page/u.test(error.message),
    )
    assert.throws(() => verifyWorkbookContent({ data: PNG }), /Expected a workbook file.*PNG image/u)
    // Reject unknown binaries (e.g. MZ executable, random bytes).
    assert.throws(() => verifyWorkbookContent({ data: Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]) }), /unrecognised binary/u)
    assert.throws(() => verifyWorkbookContent({ data: Buffer.from([0x00, 0xff, 0x13, 0x37, 0xde, 0xad, 0xbe, 0xef]) }), /unrecognised binary/u)
    // Reject non-spreadsheet ZIP archives (.zip, .docx, .pptx, .epub) even with spreadsheet Content-Type.
    assert.throws(
      () => verifyWorkbookContent({ contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: zipEntries(['readme.txt']) }),
      /\.zip archive/u,
    )
    assert.throws(
      () => verifyWorkbookContent({ data: zipEntries(['[Content_Types].xml', 'word/document.xml']) }),
      /\.docx archive/u,
    )
    // Reject JSON and XML error text.
    assert.throws(() => verifyWorkbookContent({ contentType: 'application/json', data: Buffer.from('{"error":"unauthorized"}\n') }), /structured text/u)
    assert.throws(() => verifyWorkbookContent({ contentType: 'text/csv', data: Buffer.from('{"error":"unauthorized"}\n') }), /structured text/u)
    assert.throws(() => verifyWorkbookContent({ contentType: 'application/xml', data: Buffer.from('<?xml version="1.0"?><error>denied</error>') }), /structured text/u)
    assert.throws(() => verifyWorkbookContent({ contentType: 'text/plain', data: Buffer.from('Access denied\nPlease sign in\n') }), /plain text/u)

    // verifyWorkbookText rejects empty, whitespace-only, and HTML responses while accepting tabular text.
    assert.doesNotThrow(() => verifyWorkbookText('A1\tB1\n1\t2\n'))
    assert.throws(() => verifyWorkbookText(''), /empty/u)
    assert.throws(() => verifyWorkbookText('   \n\t  '), /empty/u)
    assert.throws(
      () => verifyWorkbookText('<!doctype html><html><title>Sign in</title></html>'),
      error => error.message.startsWith(PAGE_ERROR_PREFIX) && /HTML page/u.test(error.message),
    )
  })

  it('accepts ordinary CSV served as application/octet-stream, however few or ragged its rows', () => {
    const octet = 'application/octet-stream'
    const csvs = {
      'two lines': 'date,amount\n2026-11-18,42.00\n',
      'one column': 'name\nalice\nbob\n',
      'a quoted multi-line cell': 'id,note\n1,"first line\nsecond line"\n2,plain\n',
      'a short last row': 'a,b,c\n1,2,3\n4,5\n',
      'a bracketed header': '[id],name\n1,alice\n',
    }
    for (const [label, text] of Object.entries(csvs)) {
      const result = verifyWorkbookContent({ contentType: octet, data: Buffer.from(text) })
      assert.equal(result.kind, 'text', label)
      assert.equal(result.fileName, 'workbook.csv', label)
    }
    assert.equal(verifyWorkbookContent({ contentType: octet, data: zipEntries(['[Content_Types].xml', 'xl/workbook.xml']) }).fileName, 'workbook.xlsx')
    assert.equal(verifyWorkbookContent({ contentType: octet, data: OLE2 }).fileName, 'workbook.xls')
  })

  it('accepts text served as text/plain only when it reads as a delimited table', () => {
    const csv = verifyWorkbookContent({ contentType: 'text/plain', data: Buffer.from('date,amount\n2026-11-18,42.00\n2026-11-19,7.50\n') })
    assert.equal(csv.fileName, 'workbook.csv')
    assert.equal(csv.kind, 'text')
    assert.throws(() => verifyWorkbookContent({ contentType: 'text/plain', data: Buffer.from('name\nalice\nbob\n') }), /plain text/u)
    assert.equal(verifyWorkbookContent({ data: Buffer.from('Access denied\nPlease sign in\n') }).fileName, 'workbook.csv')
  })

  it('refuses text declared as HTML, JSON or XML unless it reads as a delimited table', () => {
    const errorBodies = [
      ['application/json', '"Session expired"'],
      ['application/json; charset=utf-8', '{"error":"a"}\n{"error":"b"}\n'],
      ['text/html', 'Access denied. Please sign in again.'],
      ['application/xml', 'denied'],
      ['text/xml', 'denied'],
      ['application/problem+json', 'Unauthorized'],
      ['application/xhtml+xml', 'Sign in'],
    ]
    for (const [contentType, text] of errorBodies) {
      assert.throws(() => verifyWorkbookContent({ contentType, data: Buffer.from(text) }), error => {
        assert.ok(error.message.startsWith(PAGE_ERROR_PREFIX), error.message)
        assert.match(error.message, /Expected a workbook file/u)
        assert.match(error.message, /workbook session may have expired or need a sign-in/u)
        return true
      }, contentType)
    }
    const table = Buffer.from('date,amount\n2026-11-18,42.00\n2026-11-19,7.50\n')
    for (const contentType of ['text/html', 'application/json', 'text/xml', 'application/vnd.api+json']) {
      assert.equal(verifyWorkbookContent({ contentType, data: table }).fileName, 'workbook.csv', contentType)
    }
  })

  it('refuses HTML, empty and JSON error bodies without claiming a save or a page to re-read', () => {
    const octet = 'application/octet-stream'
    const refusals = [
      () => verifyWorkbookContent({ contentType: octet, data: Buffer.alloc(0) }),
      () => verifyWorkbookContent({ contentType: octet, data: Buffer.from(' \n\t\n') }),
      () => verifyWorkbookContent({ contentType: octet, data: AMAZON_ERROR }),
      () => verifyWorkbookContent({ contentType: octet, data: Buffer.from('{"error":{"code":"InvalidAuthenticationToken"}}') }),
      () => verifyWorkbookContent({ contentType: octet, data: Buffer.from('[{"error":"unauthorized"}]') }),
      () => verifyWorkbookContent({ contentType: octet, data: Buffer.from('<Error><Code>AccessDenied</Code></Error>') }),
      () => verifyWorkbookText('<!doctype html><html><title>Sign in</title></html>'),
      () => verifyWorkbookContent({ contentType: 'text/plain; charset=utf-8', data: Buffer.from('Access denied\nPlease sign in\n') }),
    ]
    for (const refuse of refusals) {
      assert.throws(refuse, error => {
        assert.ok(error.message.startsWith(PAGE_ERROR_PREFIX), error.message)
        assert.match(error.message, /Expected workbook|Expected a workbook/u)
        assert.match(error.message, /workbook session may have expired or need a sign-in/u)
        assert.doesNotMatch(error.message, /Nothing was saved|page that lists it/u)
        return true
      })
    }
  })
})
