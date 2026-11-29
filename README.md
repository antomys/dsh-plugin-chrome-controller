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
2. **Load the Chrome extension.** On the computer running Chrome, open `chrome://extensions`, turn on **Developer mode**, and use **Load unpacked** to select the repository's `extension` folder.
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
- In **Site access**, set a **Whitelist** or **Blacklist** for main tab URLs. The filter is off by default. `http://127.0.0.1:3080/` matches just that URL. `http://127.0.0.1:3080/*` covers all paths, queries, and fragments on that origin. A bare domain like `example.com` covers the domain and its subdomains on any port.
- In **Note Mode**, turn on **Match saved notes by page context** to suggest matches after a layout change. Use **Reattach** in Page Notes to confirm or replace a target. The setting is off by default.
- System **Clipboard** access is off by default. Acknowledge and enable it to let DSH read or replace the clipboard and paste with Ctrl+V. The paste tool can fall back to fast typing when clipboard access is off or the paste fails.
- **Unsafe downloads** is off by default. Acknowledge the risk and turn it on to let `dsh_browser_save_file` write without sandbox confinement when the DSH host has no usable sandbox backend. A working sandbox is always used when one is available.
- In **Interaction timing**, adjust typing pauses, cursor movement, drag duration, and the spacing between sequence steps. Play previews to see how your settings feel before saving.

For long typing tasks, raise `operationTimeoutMs` in the DSH plugin configuration. Standard browser operations default to 30 seconds. For example, `300000` sets a five-minute bridge timeout. Change waits have a separate 10-minute default. A shorter DSH execution deadline can end either kind of operation.

## Saving files

`dsh_browser_save_file` fetches a URL from inside a chosen tab, so the request uses that page's cookies and signed-in session, and writes the file into `.tmp/downloads/` under the DSH session workspace. That directory is fixed: the model cannot choose another one, and DSH loads no skills, instructions, or configuration from it. Names DSH reads as instructions (`AGENTS.md`, `CLAUDE.md` and their `.local.md` variants) are renamed. The directory and the file are created by processes confined with the DSH sandbox provider (`ctx.sandbox`: bwrap, Landlock, Seatbelt, or Windows ACLs), the file write confined to the download directory alone, so a symlink or directory swapped during the save cannot redirect it. A read-only session policy, or a profile without the working-directory, sandbox-policy, and sandbox services, refuses the save. On a host where no sandbox backend is usable, the save fails closed unless the user has acknowledged the risk and turned on **Unsafe downloads** in the extension Settings page: the plugin then writes the file unconfined and the tool result reports `confined: false`. Without the sandbox, a symlink or directory swapped during the save could redirect the write, so the setting is off by default, and it never bypasses a working sandbox. The bytes travel over the extension's existing connection to DSH; cookies and tokens never leave Chrome, and the model only sees the saved path, size, and SHA-256. Files are limited to 10 MB and never overwrite existing files. When the server answers but the page may not read a cross-origin response (no CORS headers), the user is asked through DSH's approval prompt before the extension's service worker fetches that exact URL with the browser's cookies. That fetch does not follow redirects on its own: each redirect target is shown in a new approval prompt, up to 5 hops. The approval token is a one-time value bound to the tab and URL, exchanged between the plugin and the extension; the model never sees it. Without an approval channel, or under the `never` approval policy, such saves are refused. Network failures are reported, not retried. A `blob:` URL that a page created with `URL.createObjectURL` can be saved too, for "Download" buttons that build the file in the page and never expose a URL you could refetch. It is read from inside the tab you pass (add the creating frame's `frameId` when a cross-origin iframe created it; a same-origin iframe's blob can also be read from the top-level page), never by the extension, so it needs no approval and is never retried. A revoked blob, or one that the given tab or frame cannot read, gives an explicit error. Only `blob:` URLs of an HTTP(S) origin are accepted; `data:` URLs are refused with a hint: on the top-level page, the agent decodes one into a temporary blob with `dsh_browser_evaluate`, saves that, then revokes it (the browser skill has the recipe), so the file's bytes never pass through the model. That conversion does not work inside an iframe, where `dsh_browser_evaluate` cannot compile expressions. The navigation and download tools still refuse both. A blob URL gives no file name: pass the original `filename` the page offers (often the link's `download` attribute). Otherwise the extension comes from the bytes: the exact format when a content check proves it (a CSV becomes `.csv`, an XLSX `.xlsx`, an ODT `.odt`), or the broad family otherwise (`.zip` for an undetermined ZIP, `.txt` for plain text); a blob save with no filename is refused only when the bytes match nothing. Reload the unpacked extension after updating the plugin, or the old extension still refuses `blob:` URLs, including the temporary blob the `data:` recipe creates, and omits the `data:` conversion hint. A save may take up to 3 minutes before it times out.

## License

Released under the MIT License.
