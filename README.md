# Chrome Controller for DeepSeek Harness

https://github.com/user-attachments/assets/ce72343e-1abb-431f-9be5-6c90a1bb6c60

Put your DeepSeek Harness agent to work in the Chrome window you already use. Watch it fill a form, check a worksheet, or trace a broken request in the tabs and apps where you're signed in.

[Get started](#get-started) | [What you can do](#what-you-can-do) | [Release downloads](https://github.com/cyberofficial/dsh-plugin-chrome-controller/releases) | [Browser skill](skills/chrome-browser/SKILL.md)

## How it works

- The **Chrome extension** pairs your Chrome profile to DSH Web and carries out actions through Chrome's debugger API. You can see the virtual cursor sweep between controls along a Bézier arc and watch text appear keystroke by keystroke.
- The **DSH plugin** adds the browser tools, pairing settings, and the `/chrome-browser` skill to DeepSeek Harness. Actions on a tab run in order, and work on different tabs can run in parallel. DSH sessions share the paired browser.

## What you can do

| Workflow | What it looks like |
| --- | --- |
| **Forms and review** | Fill drafts and choose options in searchable dropdowns across tabs. Stage up to four Save or Submit clicks for review in DSH Web. Choose **Approve once**, **Skip**, or **Needs changes** for each tab. |
| **Paginated tables** | Follow a table's Next control and collect the rows as JSON or CSV. Choose the columns you need and check why the tool stopped. |
| **Browser dialogs** | When a JavaScript confirmation or prompt interrupts a tab, review the dialog in DSH Web and choose how Chrome should respond. |
| **Workbooks** | Check the active sheet and select cells or ranges in Excel Online and Google Sheets. In Excel Online, read ranges when the editor exposes a compatible API, or watch the formula bar with cell addresses. |
| **Notes and click targets** | Attach instructions to an element with **Note Mode**, or mark a place for the agent to click with **Points of Interest**. Opt in to context matching to find possible note targets after layout changes. |
| **Embedded apps and live updates** | Inspect and scroll inside accessible frames, including cross-origin frames. Watch several elements in one iframe, or arm a main-page wait before triggering a change. |
| **Automation and debugging** | Run a sequence of clicks, typing, scrolling, and waits. Take screenshots, inspect page content, or capture console errors and network activity during a reproduction. |
| **Signed-in downloads** | Save supported files of up to 10 MiB from a signed-in tab to your DSH session workspace. A credentialed cross-origin retry requires approval. Regular Chrome downloads go to the browser's computer. |

Form review covers the staged click on a standard HTML form in the main document. The extension rechecks the form and button before clicking. Some sites autosave during entry. Recognized sensitive values are masked in the review, and other previewed values may appear in the DSH session transcript.

## Get started

You'll need **Chrome 116 or later** and **DeepSeek Harness Web**. [DeepSeek Harness setup](https://github.com/deepseek-ai/deepseek-harness#run)

1. **Install the DSH plugin.** Clone or download this repository on the machine running DSH. Replace the example path with the full path to your checkout.

   ```sh
   dsh plugin --profile web add "link:C:/path/to/dsh-plugin-chrome-controller"
   ```

   Restart DSH Web and reload its page.
2. **Load the Chrome extension.** On the computer running Chrome, open `chrome://extensions`, turn on **Developer mode**, and use **Load unpacked** to select the repository's `extension` folder. Load it from the same checkout as the plugin, and reload it whenever you update the plugin: the two must be updated together.
3. **Copy the pairing details.** In signed-in DSH Web, open **Settings** > **Chrome browser** and copy the **DSH Web origin** and **Pairing code**. You can also open `/api/dsh-browser-extension/pairing` on the DSH Web origin.
4. **Connect from Chrome.** Open **Settings** in the extension popup, enter the origin and code in **Connection**, and click **Save connection**. Return to the popup and click **Connect to DSH Web**. The popup shows **Connected to DSH Web** when pairing succeeds, and the connection runs in the background.

### Remote DSH Web

The default local origin is `http://127.0.0.1:3080`. For remote DSH Web, use an HTTPS origin reachable from Chrome. DSH must trust that host, which you can configure with `--trusted-host <host>`. If you use a reverse proxy, preserve the original `Host` header and forward both `/api/dsh-browser-extension/` and `/dsh-browser-extension/` on that origin to DSH. [DSH deployment guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/public-deployments.md)

## Try it in DSH Web

Ask the agent to use `/chrome-browser`. Give it the tab titles and the details to enter, then set a review checkpoint.

> Use my open request tabs. Read my saved page notes, then fill the forms with the details below. Show me the pending Save clicks in DSH Web so I can review each tab. After I decide, verify the outcome for each form I approved.

The included skill has examples for choosing the right tab and frame, watching changes, working in spreadsheets, and verifying what a site did after an action. [Read the browser skill](skills/chrome-browser/SKILL.md)

## Extension settings

- In **Connection**, turn on **Connect automatically** to pair at Chrome startup or extension reload and retry after interruptions. To replace a pairing code, rotate it in DSH Web, then save the new one in the extension.
- In **Site access**, set a **Whitelist** or **Blacklist** for accessible URLs. The filter is off by default. When enabled, it covers main tab URLs, iframes (`about:blank` and `about:srcdoc` frames inherit their parent origin), `dsh_browser_save_file` fetches and redirect hops, Chrome downloads (including redirected final URLs), and `dsh_browser_capture_download`. `http://127.0.0.1:3080/` matches just that URL. `http://127.0.0.1:3080/*` covers all paths, queries, and fragments on that origin. A bare domain like `example.com` covers the domain and its subdomains on any port.
- In **Note Mode**, turn on **Match saved notes by page context** to suggest matches after a layout change. Use **Reattach** in Page Notes to confirm or replace a target. The setting is off by default.
- System **Clipboard** access is off by default. Acknowledge and enable it to let DSH read or replace the clipboard and paste with Ctrl+V. The paste tool can fall back to fast typing when clipboard access is off or the paste fails.
- **Unsafe downloads** is off by default. Acknowledge the risk and turn it on to let `dsh_browser_save_file` write without sandbox confinement when the DSH host has no usable sandbox backend. A working sandbox is always used when one is available.
- In **Interaction timing**, adjust typing pauses, cursor movement, drag duration, and the spacing between sequence steps. Play previews to see how your settings feel before saving.

## Security and approvals

- **DSH Web origin isolation.** The paired DSH Web origin (including loopback aliases `127.0.0.0/8`, `localhost`, `*.localhost`, `[::1]`, `[::ffff:127.0.0.0/8]`, and `0.0.0.0` on the DSH port, the server bind host, and configured `trustedHosts`) can never be listed, navigated to, scripted, debugged, downloaded from, or captured through browser tools, regardless of the Site access setting. The one exception is `dsh_browser_clipboard_read`, described under Breaking changes. Local dev servers on other loopback ports continue to work.
- **Scheme restrictions.** Non-HTTP(S) schemes (such as `chrome://`, `file://`, and `chrome-extension://`) cannot be scripted, debugged, or activated/closed through browser tools. Blank tabs (New Tab and `about:blank`) can still be listed, navigated, activated, and closed. A tab showing Chrome's error page after a failed load (`chrome-error://`) can still be listed, navigated away from, or closed while Site access is off, unless it is already navigating to a refused URL; it is never scripted or debugged.
- **Network capture cookie and origin scoping.** Sensitive network capture (`includeSensitiveData` or `includeResponseBodies`) is scoped to the approved tab origin; cross-origin sensitive fields (including cross-origin redirect chains) are withheld and reported in `sensitiveDataWithheld`. `Network.getCookies` omits cookies belonging to the DSH host and port as well as `dsh-auth-*` cookies, and captured request/response headers strip `dsh-auth-*` cookies, while cookies for local dev servers on other loopback ports are preserved.
- **Upload path restrictions.** `dsh_browser_upload` rejects UNC paths (`\\`, `//`, `/\`, `\/`) and dotfiles or dot-directories in both the plugin and the extension.
- **Approval prompts.** Users are asked to approve sensitive actions in DSH Web before execution:
  - **Every call:** `dsh_browser_upload` (shows origin and file paths), `dsh_browser_network` with `includeSensitiveData` or `includeResponseBodies`, `dsh_browser_download` with `saveAs: false`, `dsh_browser_capture_download`, `dsh_browser_clipboard_read`, `dsh_browser_workbook_values`, and `dsh_browser_workbook_file`.
  - **Once per origin per session:** `dsh_browser_evaluate`, plus any `evaluate` step inside `dsh_browser_sequence`, `dsh_browser_network`, or `dsh_browser_console` (passive network/console capture without `evaluate` steps or sensitive flags does not prompt). Approvals are bound to the target tab or frame origin and re-checked immediately before execution.
  - **No prompt:** `dsh_browser_workbook_status`, `dsh_browser_workbook_navigate`, and `dsh_browser_workbook_probe` return no cell values, so they do not ask.

For long typing tasks, raise `operationTimeoutMs` in the DSH plugin configuration. Standard browser operations default to 30 seconds. For example, `300000` sets a five-minute bridge timeout. Change waits have a separate 10-minute default. A shorter DSH execution deadline can end either kind of operation.

### Breaking changes

These changes can break existing workflows:

- Update the plugin and the extension together. Pairing still succeeds between mismatched versions (both use protocol 1), but the plugin now sends `expectedOrigin` on `evaluate` steps, and an extension from before this change rejects such a step with "Sequence step N does not accept expectedOrigin". On the other tools an older extension ignores `expectedOrigin` without an error, so the origin named in an approval prompt (sensitive network capture, `dsh_browser_capture_download`, `dsh_browser_upload`, the workbook tools) is not enforced until the extension is updated.
- DSH Web cannot be driven through browser tools. Every tool is refused on the DSH Web tab except `dsh_browser_clipboard_read`, which, after its per-call approval, injects a fixed reader with no arguments and returns only the clipboard text.
- Pages with non-HTTP(S) schemes cannot be scripted or debugged.
- `dsh_browser_upload` refuses UNC paths and dotfiles.
- The approval prompts listed above are new. Tools that ran without asking now ask on every call or once per origin.
- `dsh_browser_download` with `action: "status"` or `"cancel"` only acts on downloads this extension started. Status reports `finalUrlVerified`, and a download whose final URL is refused is cancelled and reported as blocked.
- `dsh_browser_workbook_file` fetches only from allowlisted HTTPS Microsoft and SharePoint WOPI hosts, refuses redirects, caps the response at 10 MB, and checks the content. Empty bodies, HTML, JSON or XML error bodies, non-workbook archives, and bodies declared as plain text, HTML, JSON, or XML (`text/plain`, `text/html`, `application/json`, `application/xml`, `text/xml`, or a `+json` / `+xml` type) that do not read as a delimited table are refused; .xlsx, .xlsm, .xls, .ods, CSV, and TSV pass.
- `dsh_browser_tabs` with `action: "open"` now refuses where the tab lands even without Site access: when it waits for the load and the tab ends on the DSH Web origin or on a non-HTTP(S) page other than Chrome's error page, the tab is closed and the call fails with that refusal (with Site access, a denied page is refused as before). The same applies when the call is cancelled while the tab is on such a page. The wait itself, the `loaded` reply and the `waitForLoad: false` option are the extension's own tabs contract, unchanged here.
- `dsh_browser_back` and `dsh_browser_forward` always go through the debugger, in every Site access mode, so the target history entry is checked first. An entry that is not HTTP(S), such as a New Tab page, is refused.
- Network capture withholds records whose request or response URL is on the DSH Web origin or denied by Site access, and reports how many in `requestsWithheldByPolicy`. `data:` records are still returned in elided form, and `blob:` records are judged by their inner origin. `totalRequestCount` counts records after that withholding and before the `urlIncludes` and `resourceTypes` filters.
- `dsh_browser_capture_download` counts in `refusedByPolicy` what the click itself caused and Site access or the DSH Web block refused: a download the capture owns (one the clicked tab reported, or one proven to hold the saved file) and would have taken, which is cancelled; a popup or tab it opened; or a page anchor or blob candidate. Other responses the page loads are not counted. The count can accompany a captured file. A download that fails the `accept` list is counted as not acceptable, not as refused, even when its host is denied. When no file was captured and a refused download passed the `accept` list (or a refused popup, tab, anchor or blob was counted), the reason says the download was refused by Site Access or the DSH Web block, ahead of the other reasons (no acceptable file, too large, no file); do not retry the click then.

This release does not change pairing protocol v1, so existing pairings keep working. The clipboard flow is unchanged: `dsh_browser_clipboard_read` still reads through the active tab. The `dsh_browser_workbook_file` result shape is unchanged: base64 or text in the result, with nothing saved.

## License

Released under the MIT License.
