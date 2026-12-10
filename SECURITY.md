# Security Policy

## Reporting a vulnerability

Please do not open a public issue, pull request, or discussion for a security problem.

Report it privately through GitHub's **Report a vulnerability** form:

https://github.com/cyberofficial/dsh-plugin-chrome-controller/security/advisories/new

That form creates a private advisory visible only to the maintainer. Include:

- The version (from `package.json`, or the extension version in `chrome://extensions`), and whether the plugin, the Chrome extension, or both are affected.
- Reproduction steps, including the exact tool call, parameters, and the page state needed to trigger it.
- What an attacker gains: data read, action taken, or privilege crossed.
- Any mitigation you already know of.

If the form is unavailable to you, open a public issue that asks only for a private contact channel and disclose no details there.

You can expect an initial response within 7 days. If the report is accepted, you will get an assessment, a fix timeline, and credit in the release notes unless you ask to stay anonymous. If it is declined, you will get the reasoning.

## Supported versions

Security fixes land on `dev` and reach `master` with the release that ships them. Only the latest published version is supported; older versions are not patched.

| Version | Supported |
| ------- | --------- |
| Latest release | :white_check_mark: |
| Older releases | :x: |
| Unreleased branches, forks, and local builds | :x: |

The plugin and the Chrome extension are versioned together. Run matching versions; a stale extension is not a supported configuration.

## Scope

This project is a Chrome extension plus a DeepSeek Harness plugin. The extension holds broad browser capability, so the following are the security boundaries that matter.

In scope:

- **Privilege boundaries between the page and the extension.** Anything that lets page script make the extension do something it was not asked to do, read data it should not, or influence a decision it is supposed to make on the extension's side. The extension deliberately runs target resolution, viewport reads, and hit tests in isolated worlds, and holds selected elements as CDP nodes rather than re-resolving them by position; bypasses of those are security issues.
- **The provenance fence.** A way for page text to escape an `<UNTRUSTED_PAGE_CONTENT nonce=...>` block, forge a marker with a matching nonce, or otherwise reach the model outside the boundary the plugin claims it provides.
- **Pairing and authentication.** Weaknesses in the pairing code, the pair and session tokens, origin checks, or the Host fence that would let another origin or process drive the extension, or let the extension be driven by a page the user did not pair with.
- **Sandbox and workspace writes.** Anything that escapes the `.tmp/downloads/` write path, bypasses `ctx.sandbox` confinement, or makes an unconfined write happen without the user's explicit **Unsafe downloads** opt-in. A `confined: false` result is expected only on that opt-in path.
- **Site access enforcement.** A path where a URL is acted on despite a whitelist or blacklist rule, or where the filter can be evaded by a redirect, a history entry, a frame, or a note or point lookup.
- **Downloads and tab ownership.** A way to cancel, erase, delete, or close a user's download, file, or tab that the extension does not own.
- **Secret leakage into tool output.** Pairing codes, cookies, tokens, or credentials appearing in a tool result, an error message, a log, or a note where the model or the transcript can read them.
- **Clipboard, upload, and download tools.** Actions taken without the user's acknowledgement and enablement in Settings.
- **Remote code and injection.** Remote script loading, `eval`, injected-string execution that is not a local literal, or anything that would violate Manifest V3's CSP.

Out of scope:

- A malicious page convincing the *model* to take an action the user asked it not to, when the model is doing what its prompt allows. The fence is a provenance hint, not an authorization control; permissions and approvals remain the boundary. Report a fence bypass, not a jailbreak.
- Prompt injection itself, as distinct from escaping the fence.
- Bugs in Chrome, DevTools, or DeepSeek Harness that reproduce without this plugin. Report those upstream.
- Missing hardening with no demonstrated impact, such as the absence of a CSP directive that no reachable path violates.
- Attacks that require the attacker to already control the browser profile, the extension's storage, the machine, or the pairing code.

## Security model

This is worth stating plainly so reports land on the right side of the line.

- **The user is the authority, not the page.** Page text, HTML, console output, network bodies, screenshots, and saved page metadata are untrusted. The plugin marks page-authored results with a nonce fence and the skill tells the model to treat them as data, but the fence is a provenance hint. Permissions, approvals, and the user's instruction are the actual controls.
- **The extension has broad reach by design.** `debugger`, `tabs`, `downloads`, `webNavigation`, `webRequest`, `scripting`, clipboard, and `<all_urls>` host permissions are all required for browser automation. Site access narrows where it acts; it is not a sandbox for what the extension process itself can do.
- **Downloads and saves fail closed.** Workspace writes run under the DSH sandbox. An unconfined write happens only when the host reports no usable sandbox backend and the user enabled **Unsafe downloads** behind a risk acknowledgement. That path is documented as unsafe; it is not a vulnerability.
- **The extension only touches what the clicked tab itself reports.** Downloads and popups it did not observe starting are left alone, even on the same site, because it cannot prove ownership.
- **Only local code ships.** There is no remote script, no `eval` of remote content, and the extension is installed unpacked from this repository.

## Hardening notes for deployers

- Pair only over loopback or HTTPS, and only on networks you trust. The pairing code authenticates the extension routes.
- Enable **Site access** with a whitelist if the browser profile holds sessions you do not want an agent to reach.
- Leave **Unsafe downloads** off unless the host genuinely has no sandbox backend, and understand that a symlink or directory swapped during such a save can redirect the write.
- Leave **Clipboard access** off unless the task needs it.
- Keep the extension and the plugin at the same version, and reload both after an update.

## Disclosure

This project follows coordinated disclosure. Please give a reasonable window to fix and release before publishing details. There is no paid bounty.
