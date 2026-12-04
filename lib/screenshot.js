// Dependency-free screenshot metadata: read the real PNG pixel size from the
// IHDR chunk, and word the note that tells the model how a screenshot's pixels
// map to CSS click coordinates. Parsing is deliberately defensive: a screenshot
// whose size cannot be read is still returned, with a note saying so.

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const PNG_IHDR = 0x49484452
const IHDR_LENGTH = 13
// Signature (8) + chunk length (4) + chunk type (4) + width (4) + height (4).
const MINIMUM_HEADER_LENGTH = 24

/**
 * Read the pixel dimensions of a PNG from its header. Accepts the base64
 * string returned by the Chrome extension or its decoded bytes.
 * @returns {{ width: number, height: number } | undefined}
 */
export function pngDimensions(data) {
  const bytes = toBytes(data)
  if (bytes === undefined || bytes.length < MINIMUM_HEADER_LENGTH) return undefined
  for (let index = 0; index < PNG_SIGNATURE.length; index++) {
    if (bytes[index] !== PNG_SIGNATURE[index]) return undefined
  }
  if (readUInt32BE(bytes, 8) !== IHDR_LENGTH || readUInt32BE(bytes, 12) !== PNG_IHDR) return undefined
  const width = readUInt32BE(bytes, 16)
  const height = readUInt32BE(bytes, 20)
  if (width < 1 || height < 1) return undefined
  return { width, height }
}

/** The note when the scale cannot be stated, so the model does not guess coordinates. */
export const SCREENSHOT_SCALE_UNAVAILABLE = 'Scale unavailable: the viewport or image size could not be read,'
  + ' so image pixels may not match click coordinates. Click by selector, XPath, or text,'
  + ' or take another screenshot.'

/**
 * Build the note appended to a screenshot. It converts coordinates read off
 * the image into the CSS pixels that click coordinates use, with a separate
 * ratio per axis computed from exact dimensions:
 *   CSS x = image x × viewport width / image width
 *   CSS y = image y × viewport height / image height
 *
 * `image` is the image the model is given. `delivered` says whether that size
 * is the one the model route actually receives; when it is not known, the
 * note says DSH may resize it. The note always ends with the formula for an
 * image of any other size, so a later resize never leaves the model with a
 * multiplier for a different image.
 *
 * Returns SCREENSHOT_SCALE_UNAVAILABLE for a missing or nonsensical viewport
 * or image size.
 */
export function screenshotScaleNote({ viewport, image, delivered = false } = {}) {
  const viewportWidth = positiveInteger(viewport?.width)
  const viewportHeight = positiveInteger(viewport?.height)
  const imageWidth = positiveInteger(image?.width)
  const imageHeight = positiveInteger(image?.height)
  if (viewportWidth === undefined || viewportHeight === undefined
    || imageWidth === undefined || imageHeight === undefined) {
    return SCREENSHOT_SCALE_UNAVAILABLE
  }
  const size = imageWidth + '×' + imageHeight
  const shows = 'This image is ' + size + ' px and shows a viewport of ' + viewportWidth + '×' + viewportHeight + ' CSS px'
  const resize = delivered ? '' : ' (DSH may resize the image before you see it)'
  const conversion = imageWidth === viewportWidth && imageHeight === viewportHeight
    ? ': one image pixel is one CSS px for coordinate clicks.'
    : '. For a coordinate click, CSS x = image x × ' + formatRatio(viewportWidth / imageWidth)
      + ' and CSS y = image y × ' + formatRatio(viewportHeight / imageHeight) + '.'
  return shows + resize + conversion
    + ' If the image you see is not ' + size + ' px, use CSS x = image x × ' + viewportWidth
    + ' / image width and CSS y = image y × ' + viewportHeight + ' / image height.'
}

/**
 * Four decimals: across an 8192 px image the rounding error stays under one
 * CSS px, and the exact fraction is stated alongside it anyway.
 */
function formatRatio(ratio) {
  return String(Math.round(ratio * 10000) / 10000)
}

function positiveInteger(value) {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
}

function toBytes(data) {
  if (typeof data === 'string') {
    if (data === '') return undefined
    return Buffer.from(data, 'base64')
  }
  if (data instanceof Uint8Array) return data
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return undefined
}

function readUInt32BE(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
}

/**
 * Store a screenshot as the image the model will actually receive, and report
 * that image's size so the scale note describes the image in hand.
 *
 * DSH normalizes stored images (a pixel budget), and the model route can
 * project them smaller again when it builds the request. Following the
 * pattern DSH's own computer-use screenshots use, this resolves the route's
 * request target and, when it resizes, stores that resized version instead,
 * so the route has nothing left to shrink. Otherwise the stored size is
 * reported with `delivered: false` and the note says DSH may still resize it:
 * that covers an unknown route, and a route whose adapter keeps the default
 * target but shrinks images in its own request path.
 *
 * @returns {Promise<{ attachment: object, width: number, height: number, delivered: boolean }>}
 */
export async function saveDeliveredScreenshot({ attachments, llm, agent, data, name, signal }) {
  const refs = await attachments.saveImages([{ data, mediaType: 'image/png', name }])
  const stored = refs[0]
  if (stored === undefined) throw new Error('The screenshot could not be saved')
  const fallback = { attachment: stored, width: stored.width, height: stored.height, delivered: false }
  let image
  try {
    const target = await requestTarget(llm, agent, stored, signal)
    if (target === undefined) return fallback
    // Always ask: a byte limit can shrink an image the target's dimensions fit.
    image = await attachments.readImageRequest(stored, target, signal)
  } catch {
    signal?.throwIfAborted()
    return fallback
  }
  // An unchanged size proves nothing: an adapter can keep the default target
  // and still shrink images inside its own request path.
  if (image.width === stored.width && image.height === stored.height) return fallback
  const resized = await attachments.saveImage({ data: image.data, mediaType: image.mediaType, name })
  return { attachment: resized, width: resized.width, height: resized.height, delivered: true }
}

/** The model route's request-image target, or undefined when the route or its image support is unknown. */
async function requestTarget(llm, agent, image, signal) {
  if (llm === undefined || agent === undefined) return undefined
  const routed = agent.session?.requestHeader?.()?.config
  const provider = routed?.provider ?? agent.options?.provider
  const model = routed?.model ?? agent.options?.model
  if (typeof provider !== 'string' || typeof model !== 'string') return undefined
  const info = await llm.resolveModelInfo(provider, model, signal)
  if (!info?.inputModalities?.includes('image')) return undefined
  const target = llm.imageRequestTarget(provider, model, image)
  return positiveInteger(target?.width) === undefined || positiveInteger(target?.height) === undefined ? undefined : target
}
