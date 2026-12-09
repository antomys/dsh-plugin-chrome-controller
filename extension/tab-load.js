/**
 * Shared rules for waiting on a tab's page load.
 *
 * The extension's tab waits and the plugin's argument checks and tool
 * descriptions both read these values, so the limits cannot drift apart. The
 * module touches no Chrome API, so the plugin can import it and tests can run
 * it directly.
 */

/** Longest wait for a navigation, and the upper bound for tabs open timeoutMs. */
export const NAVIGATION_TIMEOUT_MS = 25_000

/** Default wait for tabs open when the caller passes no timeoutMs. */
export const TABS_OPEN_TIMEOUT_MS = 15_000

/** Chrome's error document, shown when a navigation fails before it commits. */
export const ERROR_PAGE_PREFIX = 'chrome-error://'

/**
 * Whether a tab snapshot shows Chrome's error document instead of a page.
 *
 * A failed navigation finishes the load like any other: the tab reaches
 * 'complete' showing the error document. Chrome reports that document's URL in
 * `chrome.tabs` (as chrome-error://chromewebdata/) on the builds this was tested
 * on; it may instead keep the requested URL. This predicate only catches the
 * case the URL exposes. The waiters treat a matching completion as terminal, so
 * a failed load finishes at once instead of waiting out the timeout.
 *
 * @param {{ url?: string } | undefined} tab - a chrome.tabs.Tab.
 * @returns {boolean}
 */
export function isFailedPage(tab) {
  return typeof tab?.url === 'string' && tab.url.startsWith(ERROR_PAGE_PREFIX)
}

/**
 * Whether a tab snapshot shows a committed page: Chrome reports a URL, it is
 * not the initial about:blank or an error document, and no navigation is still
 * pending. A new tab can report 'complete' before the requested navigation
 * commits, with an empty URL or about:blank, so a 'complete' status alone does
 * not mean the requested page loaded.
 *
 * When Chrome keeps the requested URL on a failed load instead of exposing the
 * error document, nothing here can tell it apart from a real page. The tabs open
 * and navigate descriptions say a failed load can still look committed.
 *
 * @param {{ url?: string, pendingUrl?: string } | undefined} tab - a chrome.tabs.Tab.
 * @returns {boolean}
 */
export function isCommittedPage(tab) {
  return typeof tab?.url === 'string' && tab.url !== '' && tab.url !== 'about:blank'
    && !isFailedPage(tab)
    && (tab.pendingUrl === undefined || tab.pendingUrl === '')
}
