import { extname } from 'node:path'
import { MAX_FILE_NAME_CHARS } from './workspace-file.js'
import { PAGE_ERROR_PREFIX } from '../extension/page-content.js'

/**
 * Content checks for files saved from a tab. A file name's extension states
 * what the caller expects; the first bytes show what actually arrived. A
 * mismatch usually means the server sent a sign-in, error, or CAPTCHA page
 * in place of the file, often with HTTP 200.
 */

/** Signature families: what the first bytes of a well-formed file look like. */
const KINDS = {
  // PDF readers accept up to 1024 bytes of leading junk before the header.
  pdf: { label: 'a PDF', extension: '.pdf', test: bytes => Buffer.from(bytes.subarray(0, 1024)).includes('%PDF-') },
  png: { label: 'a PNG image', extension: '.png', test: bytes => startsWith(bytes, '\x89PNG\r\n\x1a\n') },
  jpeg: { label: 'a JPEG image', extension: '.jpg', test: bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  gif: { label: 'a GIF image', extension: '.gif', test: bytes => startsWith(bytes, 'GIF87a') || startsWith(bytes, 'GIF89a') },
  webp: { label: 'a WebP image', extension: '.webp', test: bytes => startsWith(bytes, 'RIFF') && startsWith(bytes.subarray(8), 'WEBP') },
  zip: { label: 'a ZIP-based file', extension: '.zip', test: bytes => startsWith(bytes, 'PK\x03\x04') || startsWith(bytes, 'PK\x05\x06') },
  ole2: { label: 'an OLE2 binary document', extension: '.xls', test: bytes => startsWith(bytes, '\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1') },
  gzip: { label: 'a gzip file', extension: '.gz', test: bytes => bytes[0] === 0x1f && bytes[1] === 0x8b },
  html: { label: 'an HTML page', extension: '.html', test: looksLikeHtml },
  text: { label: 'a text file', extension: '.txt', test: looksLikeText },
}

/** Extensions whose expected content is known. Anything else (.php, .aspx, .do…) proves nothing. */
const EXTENSION_KINDS = {
  '.pdf': 'pdf',
  '.png': 'png',
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.gif': 'gif',
  '.webp': 'webp',
  // Office Open XML, OpenDocument, and EPUB files are ZIP containers.
  '.zip': 'zip',
  '.docx': 'zip',
  '.docm': 'zip',
  '.xlsx': 'zip',
  '.xlsm': 'zip',
  '.xls': 'ole2',
  '.pptx': 'zip',
  '.pptm': 'zip',
  '.odt': 'zip',
  '.ods': 'zip',
  '.odp': 'zip',
  '.epub': 'zip',
  '.gz': 'gzip',
  '.tgz': 'gzip',
  '.html': 'html',
  '.htm': 'html',
  '.csv': 'text',
  '.tsv': 'text',
  '.json': 'text',
  '.txt': 'text',
  '.md': 'text',
}

/** Declared Content-Type values that state a specific expectation when the name has no known extension. */
const MIME_KINDS = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/zip': 'zip',
  'application/gzip': 'gzip',
  'application/x-gzip': 'gzip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'zip',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'zip',
  'application/vnd.ms-excel': 'ole2',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'zip',
  'text/csv': 'text',
  'text/tab-separated-values': 'text',
  'application/json': 'text',
  'text/plain': 'text',
}

/**
 * Order in which content is identified: ZIP first, then the other binary
 * signatures, then HTML, then plain text. ZIP leads because its signature is
 * exact at offset 0, while the PDF header may sit after up to 1024 bytes of
 * junk: a ZIP storing PDFs would otherwise read as a PDF.
 */
const DETECTION_ORDER = ['zip', 'ole2', 'pdf', 'png', 'jpeg', 'gif', 'webp', 'gzip', 'html', 'text']

// Tags that open an HTML document, from the WHATWG MIME Sniffing standard
// (https://mimesniff.spec.whatwg.org/#identifying-a-resource-with-an-unknown-mime-type).
const HTML_OPENINGS = ['<!doctype html', '<html', '<head', '<script', '<iframe', '<h1', '<div', '<font',
  '<table', '<a', '<style', '<title', '<b', '<body', '<br', '<p', '<!--']

const TITLE_MAX_CHARS = 80

function startsWith(bytes, signature) {
  if (bytes.length < signature.length) return false
  for (let index = 0; index < signature.length; index++) {
    if (bytes[index] !== signature.charCodeAt(index)) return false
  }
  return true
}

function signatureAt(bytes, offset, signature) {
  if (offset < 0 || offset + signature.length > bytes.length) return false
  for (let index = 0; index < signature.length; index++) {
    if (bytes[offset + index] !== signature.charCodeAt(index)) return false
  }
  return true
}

function readUint16(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function readUint32(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
}

/** Leading text with an optional UTF-8 BOM and whitespace removed, lowercased, for tag matching. */
function leadingText(bytes, length = 512) {
  return Buffer.from(bytes.subarray(0, length)).toString('latin1')
    .replace(/^\xef\xbb\xbf/u, '')
    .trimStart()
    .toLowerCase()
}

function looksLikeHtml(bytes) {
  const head = leadingText(bytes)
  // A tag must end with a space or '>' so "<b" does not match "<bogus" text.
  return HTML_OPENINGS.some(tag => head.startsWith(tag)
    && (tag === '<!--' || /^[\s>]/u.test(head.slice(tag.length))))
}

/** No NUL bytes and almost no other control characters in the first 4 KB. */
function looksLikeText(bytes) {
  const sample = bytes.subarray(0, 4096)
  let controls = 0
  for (const byte of sample) {
    if (byte === 0) return false
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) controls++
  }
  return controls <= sample.length / 100
}

/**
 * Central-directory entries that pin a ZIP to one Office Open XML format.
 * The ZIP signature alone cannot prove a workbook is inside, so a format
 * extension is only given when these exact entry names were read.
 */
const OOXML_FORMATS = [
  { marker: 'xl/workbook.xml', macro: 'xl/vbaProject.bin', extension: '.xlsx', macroExtension: '.xlsm' },
  { marker: 'word/document.xml', macro: 'word/vbaProject.bin', extension: '.docx', macroExtension: '.docm' },
  { marker: 'ppt/presentation.xml', macro: 'ppt/vbaProject.bin', extension: '.pptx', macroExtension: '.pptm' },
]

/**
 * Media types of the stored `mimetype` entry that opens an EPUB or
 * OpenDocument file (ODF requires it first and uncompressed).
 */
const MIMETYPE_FORMATS = [
  { mediaType: 'application/epub+zip', extension: '.epub' },
  { mediaType: 'application/vnd.oasis.opendocument.text', extension: '.odt' },
  { mediaType: 'application/vnd.oasis.opendocument.spreadsheet', extension: '.ods' },
  { mediaType: 'application/vnd.oasis.opendocument.presentation', extension: '.odp' },
]

/** Delimiters that make text a table, checked in this order: consistent tabs beat commas. */
const DELIMITED_EXTENSIONS = [
  { delimiter: '\t', extension: '.tsv' },
  { delimiter: ',', extension: '.csv' },
  { delimiter: ';', extension: '.csv' },
]

const DELIMITED_SAMPLE_BYTES = 8192
const DELIMITED_MIN_LINES = 3

/**
 * Entry names from a ZIP's central directory, or undefined when the archive
 * cannot be read (truncated, or Zip64, whose offsets do not fit the classic
 * header). A format check only trusts names it actually read.
 * Layout: APPNOTE.TXT (https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT).
 */
function zipEntryNames(bytes) {
  let eocd = -1
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 22 - 0xffff); offset--) {
    if (signatureAt(bytes, offset, 'PK\x05\x06')) { eocd = offset; break }
  }
  if (eocd < 0) return undefined
  const count = readUint16(bytes, eocd + 10)
  let offset = readUint32(bytes, eocd + 16)
  if (count === 0xffff || offset === 0xffffffff) return undefined
  const names = []
  for (let entry = 0; entry < count; entry++) {
    if (!signatureAt(bytes, offset, 'PK\x01\x02')) return undefined
    const nameLength = readUint16(bytes, offset + 28)
    const nameStart = offset + 46
    if (nameStart + nameLength > bytes.length) return undefined
    names.push(Buffer.from(bytes.subarray(nameStart, nameStart + nameLength)).toString('latin1'))
    offset = nameStart + nameLength + readUint16(bytes, offset + 30) + readUint16(bytes, offset + 32)
  }
  return names
}

/** Media type from the stored `mimetype` entry an EPUB or ODF file starts with, or undefined. */
function firstMimetypeEntry(bytes) {
  if (!signatureAt(bytes, 0, 'PK\x03\x04')) return undefined
  const nameStart = 30
  const nameLength = readUint16(bytes, 26)
  if (Buffer.from(bytes.subarray(nameStart, nameStart + nameLength)).toString('latin1') !== 'mimetype') return undefined
  const method = readUint16(bytes, 8)
  const compressedSize = readUint32(bytes, 18)
  const dataStart = nameStart + nameLength + readUint16(bytes, 28)
  if (method !== 0 || compressedSize === 0 || compressedSize > 1024 || dataStart + compressedSize > bytes.length) return undefined
  return Buffer.from(bytes.subarray(dataStart, dataStart + compressedSize)).toString('latin1')
}

/** Extension for ZIP bytes: the exact format its entries prove, else the generic ZIP one. */
function zipExtension(bytes) {
  const mediaType = firstMimetypeEntry(bytes)
  const mimetypeFormat = mediaType === undefined ? undefined : MIMETYPE_FORMATS.find(format => format.mediaType === mediaType)
  if (mimetypeFormat !== undefined) return mimetypeFormat.extension
  const names = zipEntryNames(bytes)
  if (names === undefined || !names.includes('[Content_Types].xml')) return KINDS.zip.extension
  const format = OOXML_FORMATS.find(candidate => names.includes(candidate.marker))
  if (format === undefined) return KINDS.zip.extension
  return names.includes(format.macro) ? format.macroExtension : format.extension
}

/** Count of a delimiter outside double-quoted fields; -1 when the line ends inside quotes. */
function delimiterCount(line, delimiter) {
  let count = 0
  let quoted = false
  for (const character of line) {
    if (character === '"') quoted = !quoted
    else if (!quoted && character === delimiter) count++
  }
  return quoted ? -1 : count
}

/**
 * Extension when the text is a delimited table: every sampled line holds the
 * same count (1 or more) of one delimiter. JSON and markup can look regular,
 * so a line starting with a bracket or a tag rules the table out. A CSV whose
 * quoted fields span lines reads as ragged and stays plain text: best-effort.
 */
function delimitedExtension(data) {
  const sampleBytes = Math.min(data.length, DELIMITED_SAMPLE_BYTES)
  const lines = Buffer.from(data.subarray(0, sampleBytes)).toString('utf8').split('\n')
  if (sampleBytes < data.length) lines.pop() // the last line may be cut off mid-row
  const rows = lines.map(line => line.replace(/\r$/u, '')).filter(line => line.trim() !== '')
  if (rows.length < DELIMITED_MIN_LINES || rows.some(row => /^[{[<]/u.test(row.trim()))) return undefined
  for (const { delimiter, extension } of DELIMITED_EXTENSIONS) {
    const counts = rows.map(row => delimiterCount(row, delimiter))
    if (counts.every(count => count === counts[0] && count >= 1)) return extension
  }
  return undefined
}

/**
 * File-name extension for bytes of the family `kind`: the exact format when a
 * content check proves it (a CSV, an XLSX inside a ZIP), else the broad
 * family extension (.txt, .zip).
 */
function extensionForContent(data, kind) {
  if (kind === 'zip') return zipExtension(data)
  if (kind === 'text') return delimitedExtension(data) ?? KINDS.text.extension
  return KINDS[kind].extension
}

/** Identify the content kind from the first bytes, or undefined for unrecognised binary. */
export function detectKind(bytes) {
  return DETECTION_ORDER.find(kind => KINDS[kind].test(bytes))
}

/** The kind a name's extension promises, or undefined for extensions that prove nothing. */
export function expectedKindForName(name) {
  return EXTENSION_KINDS[extname(name).toLowerCase()]
}

/** The kind a declared Content-Type promises, or undefined for vague or unknown types. */
export function expectedKindForMime(contentType) {
  return MIME_KINDS[String(contentType ?? '').split(';')[0].trim().toLowerCase()]
}

/** A short, single-line page title from HTML bytes, for error messages. */
function htmlTitle(bytes) {
  const match = /<title[^>]*>([^<]*)</iu.exec(Buffer.from(bytes.subarray(0, 64 * 1024)).toString('utf8'))
  if (match === null) return undefined
  const title = match[1]
    .replace(/&#(\d+);/gu, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/gu, (_, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[name])
    .replace(/\s+/gu, ' ')
    .trim()
  if (title === '') return undefined
  return title.length > TITLE_MAX_CHARS ? title.slice(0, TITLE_MAX_CHARS - 1) + '…' : title
}

function describe(kind, bytes) {
  if (bytes.length === 0) return 'an empty file'
  if (kind === undefined) return 'unrecognised binary content'
  if (kind !== 'html') return KINDS[kind].label
  const title = htmlTitle(bytes)
  return title === undefined ? 'an HTML page' : 'an HTML page titled ' + JSON.stringify(title)
}

/**
 * Whether content of kind `actual` meets the expectation `expected`. A text
 * expectation (CSV, JSON…) is not met by a web page; an HTML expectation
 * accepts any text, since some pages open with a declaration rather than a tag.
 */
function satisfies(expected, actual) {
  return expected === actual || (expected === 'html' && actual === 'text')
}

/**
 * Check downloaded bytes against what the file name (or, failing that, the
 * declared Content-Type) promises. Returns the file name to use, which gains
 * an extension for the exact format, or the content family, when the name has none.
 * @param {object} input
 * @param {string} input.fileName - chosen file name.
 * @param {string | undefined} input.contentType - Content-Type the server declared.
 * @param {Uint8Array} input.data - downloaded bytes.
 * @returns {{ fileName: string, kind: string | undefined }} the name to save under and the detected kind.
 * @throws when the content does not match the expectation.
 */
export function verifyContent({ fileName, contentType, data }) {
  const actual = data.length === 0 ? undefined : detectKind(data)
  const nameKind = expectedKindForName(fileName)
  const expected = nameKind ?? expectedKindForMime(contentType)
  if (expected !== undefined && !satisfies(expected, actual)) {
    const source = nameKind !== undefined
      ? 'for ' + fileName
      : 'from the declared Content-Type ' + String(contentType).split(';')[0].trim()
    const hint = actual === 'html'
      ? ' The link may have expired or need a sign-in: read it again from the page that lists it.'
      : ''
    // The file name, the Content-Type and an HTML page's <title> all come from
    // the page or the server, so the plugin's error fence has to treat this as
    // page-authored text.
    throw new Error(PAGE_ERROR_PREFIX + 'Expected ' + KINDS[expected].label + ' ' + source + ', but received ' + describe(actual, data) + '. Nothing was saved.' + hint)
  }
  if (extname(fileName) === '' && actual !== undefined) {
    // A truncated header name can fill the whole name budget; keep room for the
    // extension and leave a sanitization-stable trailing edge.
    const extension = extensionForContent(data, actual)
    const stem = fileName.slice(0, MAX_FILE_NAME_CHARS - extension.length).replace(/[.\s]+$/u, '')
    return { fileName: (stem === '' ? 'download' : stem) + extension, kind: actual }
  }
  return { fileName, kind: actual }
}

const WORKBOOK_ZIP_EXTENSIONS = new Set(['.xlsx', '.xlsm', '.ods'])

const WORKBOOK_FORMATS = '(.xlsx, .xlsm, .xls, .ods, .csv, or .tsv)'
const WORKBOOK_SESSION_HINT = ' The workbook session may have expired or need a sign-in.'

/**
 * Validate text returned by the ExcelRest used-range text endpoint. Rejects empty
 * responses and HTML sign-in/error pages.
 * @param {string} text - returned text payload.
 */
export function verifyWorkbookText(text) {
  const raw = String(text ?? '')
  const bytes = Buffer.from(raw, 'utf8')
  if (raw.trim().length === 0) {
    throw new Error(PAGE_ERROR_PREFIX + 'Expected workbook text, but received an empty response.' + WORKBOOK_SESSION_HINT)
  }
  if (detectKind(bytes) === 'html') {
    throw new Error(PAGE_ERROR_PREFIX + 'Expected workbook text, but received ' + describe('html', bytes) + '.' + WORKBOOK_SESSION_HINT)
  }
}

/**
 * Whether workbook text is an error document rather than a table: it parses
 * as a JSON object or array, or opens with an XML/HTML tag. Other text can be
 * CSV/TSV, since a one-column or two-line CSV looks like prose.
 */
function isStructuredText(data) {
  const text = Buffer.from(data).toString('utf8').replace(/^\uFEFF/u, '').trim()
  if (/^<[A-Za-z?!/]/u.test(text)) return true
  if (!/^[{[]/u.test(text)) return false
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** Whether a declared type is one error pages use: plain text, HTML, JSON, or XML. */
function isErrorTextType(mime) {
  return ['text/plain', 'text/html', 'application/json', 'application/xml', 'text/xml'].includes(mime)
    || mime.endsWith('+json') || mime.endsWith('+xml')
}

/**
 * Validate bytes returned by a workbook file endpoint (WOPI `/contents` or
 * spreadsheet export). Rejects empty bodies, HTML error/sign-in pages, unknown
 * binaries, non-spreadsheet ZIP archives (e.g. .docx/.zip), and JSON/XML error
 * text, while accepting OOXML/ODF spreadsheet ZIP workbooks (.xlsx/.xlsm/.ods),
 * legacy OLE2 binary workbooks (.xls), and any other text as a CSV/TSV export
 * (text declared as plain text, HTML, JSON, or XML only when it reads as a
 * delimited table),
 * returning a format-appropriate default file name.
 * @param {object} input
 * @param {string | undefined} [input.contentType] - Content-Type the server declared.
 * @param {Uint8Array} input.data - downloaded bytes.
 * @returns {{ fileName: string, kind: 'zip' | 'ole2' | 'text' }}
 */
export function verifyWorkbookContent({ contentType = '', data }) {
  const actual = data.length === 0 ? undefined : detectKind(data)
  if (data.length === 0 || (actual === 'text' && Buffer.from(data).toString('utf8').trim() === '')) {
    throw new Error(PAGE_ERROR_PREFIX + 'Expected a workbook file, but received an empty file.' + WORKBOOK_SESSION_HINT)
  }
  if (actual === 'html') {
    throw new Error(PAGE_ERROR_PREFIX + 'Expected a workbook file, but received ' + describe('html', data) + '.' + WORKBOOK_SESSION_HINT)
  }
  const mime = String(contentType ?? '').split(';')[0].trim().toLowerCase()
  if (actual === 'zip') {
    const zipExt = extensionForContent(data, 'zip')
    if (!WORKBOOK_ZIP_EXTENSIONS.has(zipExt)) {
      throw new Error(PAGE_ERROR_PREFIX + 'Expected a workbook file ' + WORKBOOK_FORMATS + ', but received a ' + zipExt + ' archive.')
    }
    return { fileName: 'workbook' + zipExt, kind: 'zip' }
  }
  if (actual === 'ole2') {
    return { fileName: 'workbook.xls', kind: 'ole2' }
  }
  if (actual === 'text') {
    if (isStructuredText(data)) {
      throw new Error(
        PAGE_ERROR_PREFIX + 'Expected a workbook file ' + WORKBOOK_FORMATS + ', but received structured text (JSON/XML).' + WORKBOOK_SESSION_HINT,
      )
    }
    const delimited = delimitedExtension(data)
    // A body the server labels as plain text, HTML, JSON or XML must look like
    // a table: error pages arrive that way. Other types keep the lenient rule.
    if (delimited === undefined && isErrorTextType(mime)) {
      const received = mime === 'text/plain' ? 'plain text' : 'text declared as ' + mime
      throw new Error(
        PAGE_ERROR_PREFIX + 'Expected a workbook file ' + WORKBOOK_FORMATS + ', but received ' + received + '.' + WORKBOOK_SESSION_HINT,
      )
    }
    const tsv = delimited === '.tsv' || mime === 'text/tab-separated-values'
    return { fileName: tsv ? 'workbook.tsv' : 'workbook.csv', kind: 'text' }
  }
  throw new Error(PAGE_ERROR_PREFIX + 'Expected a workbook file ' + WORKBOOK_FORMATS + ', but received ' + describe(actual, data) + '.')
}
