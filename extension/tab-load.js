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

/**
 * Whether a tab snapshot shows a committed page: Chrome reports a URL, it is
 * not the initial about:blank, and no navigation is still pending. A new tab
 * can report 'complete' before the requested navigation commits, with an empty
 * URL or about:blank, so a 'complete' status alone does not mean the requested
 * page loaded.
 *
 * @param {{ url?: string, pendingUrl?: string } | undefined} tab - a chrome.tabs.Tab.
 * @returns {boolean}
 */
export function isCommittedPage(tab) {
  return typeof tab?.url === 'string' && tab.url !== '' && tab.url !== 'about:blank'
    && (tab.pendingUrl === undefined || tab.pendingUrl === '')
}
