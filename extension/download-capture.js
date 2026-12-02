/**
 * Candidate selection for dsh_browser_capture_download.
 *
 * The extension records candidates from four capture sources while it clicks:
 * Chrome downloads, tabs the click opens, page-created blobs, and network
 * responses. This module decides which recorded candidate is the file the user
 * asked for, without touching any Chrome API, so the rules are unit-tested.
 *
 * A candidate is `{ via, url, contentType, mimeType, bytes, observedAt }`:
 * `via` names the source, `url` is the observed URL when there is one (never
 * returned to the model), and the content type is known for blobs, network
 * responses, and downloads with a sniffed type. A download or anchor can also
 * carry `filename`/`suggestedFileName`, which names the file when the URL does
 * not (a blob: URL ends in a UUID). `accept` is a list of MIME types (matched as
 * a prefix, ignoring parameters) or extensions such as ".zip" (matched as the
 * end of the candidate's file name); without it, a file is accepted unless it
 * is an HTML page, JSON, or JavaScript.
 */

/** A content type without its parameters, lowercased, for comparison. */
function baseMimeType(value) {
  return String(value ?? '').split(';')[0].trim().toLowerCase()
}

/**
 * The content types that are never the file a download button produces: a web
 * page, JSON, or script. Exported as data so the page-world spy can apply the
 * one shipped rule instead of keeping a second copy that drifts.
 */
export const REJECTED_MIME_TYPES = Object.freeze([
  'text/html', 'application/xhtml+xml',
  'application/json', 'text/json',
  'application/javascript', 'text/javascript', 'application/x-javascript',
  'application/ecmascript', 'text/ecmascript', 'application/x-ecmascript',
])
export const REJECTED_MIME_SUFFIXES = Object.freeze(['+json'])

/** The injected form of the rejection rule: plain data, safe for a page world. */
export const CAPTURE_MIME_POLICY = Object.freeze({
  types: REJECTED_MIME_TYPES,
  suffixes: REJECTED_MIME_SUFFIXES,
})

/**
 * Whether a content type is a web page or code, which is never the file a
 * download button produces. An unknown type is not rejected: most downloadable
 * files are served as octet-stream or with no type at all.
 */
export function isRejectedMimeType(contentType) {
  const mime = baseMimeType(contentType)
  if (mime === '') return false
  return REJECTED_MIME_TYPES.includes(mime) || REJECTED_MIME_SUFFIXES.some(suffix => mime.endsWith(suffix))
}

/** The last path segment of a candidate's URL, decoded, or "" when there is none. */
export function candidateFileName(candidate) {
  // A download names its file, and an anchor's download attribute or a
  // Content-Disposition header can name a file whose URL has no useful segment
  // (a blob: URL ends in a UUID). Those names are what an extension entry in
  // `accept` must be matched against.
  for (const name of [candidate?.filename, candidate?.suggestedFileName]) {
    if (typeof name === 'string' && name !== '') return name
  }
  if (typeof candidate?.url !== 'string' || candidate.url === '') return ''
  try {
    const url = new URL(candidate.url)
    // A blob: URL's path is the inner URL; its last segment is a random UUID.
    const pathname = url.protocol === 'blob:' ? new URL(url.pathname).pathname : url.pathname
    const last = pathname.split('/').filter(Boolean).pop()
    if (last === undefined) return ''
    try { return decodeURIComponent(last) } catch { return last }
  } catch {
    return ''
  }
}

export const MAX_CAPTURE_ACCEPT_ENTRIES = 10
export const MAX_CAPTURE_ACCEPT_CHARS = 100

// The entry shapes matchesAccept understands: an extension with or without its
// dot ("zip", ".zip"), a full MIME type ("application/pdf"), or a MIME prefix
// ending in "/" ("application/").
const ACCEPT_EXTENSION_PATTERN = /^\.?[A-Za-z0-9]{1,16}$/u
const ACCEPT_MIME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/(?:[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*)?$/u

/**
 * Validate a capture accept list and return it trimmed. The plugin and the
 * extension both call this, so a value one accepts the other accepts too.
 */
export function requireAcceptList(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_CAPTURE_ACCEPT_ENTRIES) {
    throw new Error('accept must contain 1 to ' + String(MAX_CAPTURE_ACCEPT_ENTRIES) + ' MIME types or extensions')
  }
  return value.map(entry => {
    const trimmed = typeof entry === 'string' ? entry.trim() : ''
    if (trimmed.length < 1 || trimmed.length > MAX_CAPTURE_ACCEPT_CHARS
      || (!ACCEPT_EXTENSION_PATTERN.test(trimmed) && !ACCEPT_MIME_PATTERN.test(trimmed))) {
      throw new Error('accept entries must be MIME types or extensions such as application/pdf, application/, .zip, or zip')
    }
    return trimmed
  })
}

/** Normalize one accept entry: ".zip" or "zip" is an extension, otherwise a MIME type. */
function acceptEntry(value) {
  const entry = String(value ?? '').trim().toLowerCase()
  if (entry === '') return undefined
  if (entry.includes('/')) return { mime: baseMimeType(entry) }
  return { extension: entry.startsWith('.') ? entry : '.' + entry }
}

/**
 * Whether one recorded candidate matches the requested accept list.
 *
 * With no `accept`, everything except HTML, JSON, and JavaScript is accepted.
 * With one, a MIME entry matches when it is a prefix of the candidate's content
 * type (so "application/" accepts every application type), and an extension
 * entry matches when the candidate's URL file name ends with it.
 */
export function matchesAccept(candidate, accept) {
  if (candidate === null || typeof candidate !== 'object') return false
  const contentType = baseMimeType(candidate.contentType ?? candidate.mimeType)
  const entries = Array.isArray(accept)
    ? accept.map(acceptEntry).filter(entry => entry !== undefined)
    : []
  if (entries.length === 0) return !isRejectedMimeType(contentType)
  const fileName = candidateFileName(candidate).toLowerCase()
  for (const entry of entries) {
    if (entry.mime !== undefined) {
      if (contentType !== '' && contentType.startsWith(entry.mime)) return true
    } else if (fileName !== '' && fileName.endsWith(entry.extension)) {
      return true
    }
  }
  return false
}

/**
 * Pick the file to save from the candidates recorded during one capture.
 *
 * Candidates are ranked by `observedAt` (ties keep their recorded order), so
 * the first file the click produced wins. Returns `{ selected, also }`:
 * `selected` is the winning candidate or undefined, and `also` describes the
 * other acceptable files seen in the capture window as `{ via, contentType,
 * bytes }` (the bytes count is omitted when unknown). One file can be seen by
 * two sources (an anchor and its download), so `also` keeps the first candidate
 * per `keyOf` identity and stops at `maxAlso` entries.
 */
export function selectDownloadCandidate(candidates, { accept, maxAlso = 10, keyOf = candidateKey } = {}) {
  const recorded = Array.isArray(candidates) ? candidates : []
  const acceptable = recorded
    .map((candidate, position) => ({
      candidate,
      position,
      observedAt: Number.isFinite(candidate?.observedAt) ? candidate.observedAt : 0,
    }))
    .filter(entry => matchesAccept(entry.candidate, accept))
    .sort((left, right) => left.observedAt - right.observedAt || left.position - right.position)
    .map(entry => entry.candidate)
  const [selected, ...rest] = acceptable
  const seen = new Set(selected === undefined ? [] : [keyOf(selected)])
  const also = []
  for (const candidate of rest) {
    if (also.length >= maxAlso) break
    const key = keyOf(candidate)
    if (seen.has(key)) continue
    seen.add(key)
    also.push({
      via: candidate.via,
      contentType: candidate.contentType ?? candidate.mimeType ?? '',
      ...(Number.isSafeInteger(candidate.bytes) && candidate.bytes >= 0 ? { bytes: candidate.bytes } : {}),
    })
  }
  return { selected, also }
}

/** Identity of one file, so a URL and the download it triggered count once. */
export function candidateKey(candidate) {
  if (typeof candidate?.url === 'string' && candidate.url !== '') return candidate.url
  return String(candidate?.via ?? '') + ':' + String(candidate?.contentType ?? '')
    + ':' + String(candidate?.bytes ?? '')
}
