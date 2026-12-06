// Screenshot storage and the note that tells the model how a screenshot's
// pixels map to CSS click coordinates. A screenshot whose scale cannot be
// stated is still returned, with a note saying so.

/** The note when the scale cannot be stated, so the model does not guess coordinates. */
export const SCREENSHOT_SCALE_UNAVAILABLE = 'Scale unavailable: the viewport or image size could not be read,'
  + ' so image pixels may not match click coordinates. Click by selector, XPath, or text,'
  + ' or take another screenshot.'

/**
 * Store a screenshot as one image attachment and report the stored size,
 * which can differ from the captured PNG when DSH normalizes it. A cancelled
 * call throws rather than resolving with an attachment.
 * @returns {Promise<{ attachment: object, width: number, height: number }>}
 */
export async function saveScreenshot({ attachments, data, name, signal }) {
  signal?.throwIfAborted()
  const refs = await attachments.saveImages([{ data, mediaType: 'image/png', name }])
  signal?.throwIfAborted()
  const stored = refs[0]
  if (stored === undefined) throw new Error('The screenshot could not be saved')
  return { attachment: stored, width: stored.width, height: stored.height }
}

/**
 * Build the note appended to a screenshot. It converts coordinates read off
 * the stored image into the CSS pixels that click coordinates use, with a
 * separate ratio per axis computed from exact dimensions:
 *   CSS x = image x × viewport width / image width
 *   CSS y = image y × viewport height / image height
 *
 * `image` is the stored attachment. The model route can still resize it when
 * it builds the request, and neither DSH's attachment nor its LLM contract
 * tells a tool the final size (an adapter may shrink images in its own request
 * path), so the note always says so and ends with the formula for an image of
 * any other size.
 *
 * Returns SCREENSHOT_SCALE_UNAVAILABLE for a missing or nonsensical viewport
 * or image size.
 */
export function screenshotScaleNote({ viewport, image } = {}) {
  const viewportWidth = positiveInteger(viewport?.width)
  const viewportHeight = positiveInteger(viewport?.height)
  const imageWidth = positiveInteger(image?.width)
  const imageHeight = positiveInteger(image?.height)
  if (viewportWidth === undefined || viewportHeight === undefined
    || imageWidth === undefined || imageHeight === undefined) {
    return SCREENSHOT_SCALE_UNAVAILABLE
  }
  const size = imageWidth + '×' + imageHeight
  const conversion = imageWidth === viewportWidth && imageHeight === viewportHeight
    ? ': one image pixel is one CSS px for coordinate clicks.'
    : '. For a coordinate click, CSS x = image x × ' + formatRatio(viewportWidth / imageWidth)
      + ' and CSS y = image y × ' + formatRatio(viewportHeight / imageHeight) + '.'
  return 'This image is ' + size + ' px and shows a viewport of ' + viewportWidth + '×' + viewportHeight + ' CSS px'
    + ' (DSH may resize the image before you see it)' + conversion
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
