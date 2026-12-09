export const DEFAULT_DSH_ORIGIN = 'http://127.0.0.1:3080'
export const DOMAIN_FILTER_KEY = 'dshBrowserDomainFilter'
export const NOTE_CONTEXT_MATCHING_KEY = 'dshNoteContextMatching'
const LOOPBACK_IPV4 = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/u
const LOOPBACK_IPV6_MAPPED = /^\[::ffff:(?:127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|7f[0-9a-f]{2}:[0-9a-f]{1,4})\]$/u

export function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string') return false
  const lower = hostname.toLowerCase()
  const bare = lower.replace(/\.+$/u, '')
  return bare === 'localhost'
    || bare.endsWith('.localhost')
    || lower === '[::1]'
    || LOOPBACK_IPV4.test(lower)
    || LOOPBACK_IPV6_MAPPED.test(lower)
}

export function isBlankTabUrl(value) {
  return value === '' || value === 'about:blank' || value === 'chrome://newtab' || value === 'chrome://newtab/'
}

export function isBlankFrameUrl(value) {
  return value === 'about:blank' || value === 'about:srcdoc'
}

export function isHttpOrHttpsUrl(value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

export function isHttpOrBlobHttpUrl(value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    if (url.protocol === 'http:' || url.protocol === 'https:') return true
    if (url.protocol === 'blob:') return isHttpOrHttpsUrl(url.origin)
    return false
  } catch {
    return false
  }
}

export function effectivePort(url) {
  return url.port || (url.protocol === 'http:' ? '80' : '443')
}

export function parseTrustedHostAuthority(entry) {
  if (typeof entry !== 'string') return undefined
  const trimmed = entry.trim()
  if (trimmed === '' || /[\s/\\?#]/u.test(trimmed)) return undefined
  try {
    const parsed = new URL('https://' + trimmed)
    if (parsed.username !== '' || parsed.password !== '') return undefined
    return { hostname: parsed.hostname.toLowerCase(), port: parsed.port }
  } catch {
    return undefined
  }
}

/**
 * Whether a cookie name belongs to DSH Web's browser session authentication
 * (`dsh-auth-<hash>`). Cookies are host-scoped in browsers, so stripping DSH
 * auth cookies by name prevents leakage on sibling localhost ports without
 * stripping a local dev server's own cookies.
 */
export function isDshAuthCookieName(name) {
  return typeof name === 'string' && /^dsh-auth-/iu.test(name.trim())
}

/**
 * Build a predicate blocking the active/saved DSH Web origin, its loopback
 * aliases on the exact DSH port, and any configured DSH trustedHosts.
 */
export function createDshOriginBlocker(dshOrigin, trustedHosts = []) {
  const normalized = normalizeDshOrigin(dshOrigin) ?? DEFAULT_DSH_ORIGIN
  const dshUrl = new URL(normalized)
  const dshHostname = bareHostname(dshUrl.hostname.toLowerCase())
  const dshPort = effectivePort(dshUrl)
  const dshIsLoopback = isLoopbackHostname(dshHostname)
  const trusted = (Array.isArray(trustedHosts) ? trustedHosts : [])
    .map(parseTrustedHostAuthority)
    .filter(Boolean)
    .map(item => ({ ...item, hostname: bareHostname(item.hostname) }))

  return candidateUrl => {
    if (typeof candidateUrl !== 'string') return false
    let url
    try {
      url = new URL(candidateUrl)
      if (url.protocol === 'blob:') url = new URL(url.origin)
    } catch {
      return false
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    // A trailing dot names the same DNS host, so `dsh.example.com.` must not slip past.
    const hostname = bareHostname(url.hostname.toLowerCase())
    const port = effectivePort(url)
    if (hostname === dshHostname && port === dshPort) return true
    if (dshIsLoopback && (isLoopbackHostname(hostname) || hostname === '0.0.0.0' || hostname === '[::]' || hostname === '[::ffff:0:0]') && port === dshPort) return true
    return trusted.some(item => hostname === item.hostname && (item.port === '' || port === item.port))
  }
}

/**
 * Normalize a user-supplied DSH Web origin. Loopback hosts may use HTTP or
 * HTTPS; any other host must use HTTPS so the pairing code and session tokens
 * never cross the network in clear text.
 * @param {unknown} value - raw text from Settings or storage.
 * @returns {string | undefined} the canonical origin, or undefined when refused.
 */
export function normalizeDshOrigin(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (!isLoopbackHostname(url.hostname) && url.protocol !== 'https:') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

const URL_RULE = /^(https?|\*):\/\/([^/?#]+)(.*)$/iu
const HOST_RULE = /^(\*\.)?(\[[a-f0-9:.]+\]|\*|[^:/?#@\[\]*]+)(?::(\d+|\*))?$/iu

/** Validate rules without rewriting the text shown in Settings. */
export function parseDomainFilterEntries(value) {
  const entries = new Set()
  for (const [index, line] of value.split(/\r?\n/u).entries()) {
    const entry = line.trim()
    if (entry === '') continue
    if (!compileDomainRule(entry)) {
      throw new Error('Enter a valid domain, HTTP(S) URL, or wildcard pattern on line ' + String(index + 1) + '.')
    }
    entries.add(entry)
  }
  return [...entries]
}

function bareHostname(hostname) {
  return hostname.replace(/\.$/u, '')
}

function validHostname(hostname) {
  return hostname.startsWith('[') || /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/u.test(bareHostname(hostname))
}

function compileDomainRule(entry) {
  if (typeof entry !== 'string' || /[\s\\\x00-\x1f\x7f]/u.test(entry)) return undefined
  const urlParts = URL_RULE.exec(entry)
  const scheme = urlParts?.[1].toLowerCase()
  const hostParts = HOST_RULE.exec(urlParts?.[2] ?? entry)
  if (!hostParts) return undefined
  const [, wildcardSubdomain, host, portText] = hostParts
  const anyHost = host === '*'
  if (anyHost && wildcardSubdomain) return undefined
  const port = portText === undefined || portText === '*' ? undefined : Number(portText)
  if (port !== undefined && port > 65535) return undefined

  let url
  try {
    url = new URL('https://' + (anyHost ? 'example.invalid' : host) + (urlParts?.[3] ?? ''))
  } catch {
    return undefined
  }
  if (!validHostname(url.hostname)) return undefined
  const exactHostname = url.hostname
  const domain = bareHostname(exactHostname)
  if (wildcardSubdomain && (domain.startsWith('[') || /^\d+(?:\.\d+){3}$/u.test(domain))) return undefined
  const domainOnly = scheme === undefined
  const suffixMatches = domainOnly ? undefined : compileUrlSuffix(url.href.slice(url.origin.length))
  const defaultPortOnly = !domainOnly && portText === undefined

  return candidate => {
    if (!domainOnly && scheme !== '*' && candidate.protocol !== scheme + ':') return false
    if (!anyHost) {
      const hostname = bareHostname(candidate.hostname)
      const exactHost = domainOnly ? hostname === domain : candidate.hostname === exactHostname
      const subdomain = (domainOnly || wildcardSubdomain) && hostname.endsWith('.' + domain)
      if (!(subdomain || (!wildcardSubdomain && exactHost))) return false
    }
    if (defaultPortOnly && candidate.port !== '') return false
    const effectivePort = candidate.port || (candidate.protocol === 'http:' ? '80' : '443')
    if (port !== undefined && Number(effectivePort) !== port) return false
    return suffixMatches === undefined || suffixMatches(candidate.href.slice(candidate.origin.length))
  }
}

function compileUrlSuffix(suffix) {
  const [prefix, ...parts] = suffix.split('*')
  if (parts.length === 0) return value => value === prefix
  const ending = parts.pop()
  return value => {
    if (!value.startsWith(prefix) || !value.endsWith(ending)) return false
    const limit = value.length - ending.length
    let offset = prefix.length
    for (const part of parts) {
      const position = value.indexOf(part, offset)
      if (position === -1) return false
      offset = position + part.length
    }
    return offset <= limit
  }
}

export function compileDomainFilter(stored) {
  const mode = stored?.mode
  if (stored === undefined || mode === 'off') return { mode: 'off', allows: () => true }
  const invalidFilter = 'The browser domain filter is invalid. Save it again in the extension Settings.'
  if (!['whitelist', 'blacklist'].includes(mode) || !Array.isArray(stored.domains)) throw new Error(invalidFilter)
  const rules = Array.from(stored.domains, compileDomainRule)
  if (rules.includes(undefined)) throw new Error(invalidFilter)

  return {
    mode,
    allows(value) {
      let url
      let blob
      try {
        url = new URL(value)
        blob = url.protocol === 'blob:'
        if (blob) url = new URL(url.origin)
      } catch {
        return false
      }
      if (!['http:', 'https:'].includes(url.protocol) || !validHostname(url.hostname)) return false
      url.username = ''
      url.password = ''
      const matched = rules.some(match => match(url, blob))
      return mode === 'whitelist' ? matched : !matched
    },
  }
}

/**
 * Enforce scheme allowlist (`http:`/`https:`, plus `blob:` when explicitly permitted),
 * hard-deny of the DSH Web origin, and the user's Site Access domain filter.
 */
export function isAllowedExtensionUrl(policy, value, { allowBlob = false } = {}) {
  const schemeOk = allowBlob ? isHttpOrBlobHttpUrl(value) : isHttpOrHttpsUrl(value)
  if (!schemeOk) return false
  if (policy?.isDshOrigin?.(value) === true) return false
  return policy?.mode === 'off' ? true : policy.allows(value, { allowBlob })
}
