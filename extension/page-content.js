/**
 * Shared marker for page-authored error text.
 *
 * The service worker reports a page's own JavaScript exception by throwing an
 * Error whose message is the exception description. That text is authored by
 * the page, so the plugin cannot tell it apart from its own messages once it
 * arrives as a rejection. Prefixing it here lets the plugin fence exactly the
 * page-authored part and leave its own errors alone.
 *
 * Package-internal: imported by extension/background.js and lib/trust.js.
 */

/** Prefix on an Error message that carries a page's own exception text. */
export const PAGE_ERROR_PREFIX = 'Page error: '
