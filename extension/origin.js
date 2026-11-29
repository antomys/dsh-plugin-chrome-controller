export const DEFAULT_DSH_ORIGIN = 'http://127.0.0.1:3080'
export const DOMAIN_FILTER_KEY = 'dshBrowserDomainFilter'
export const NOTE_CONTEXT_MATCHING_KEY = 'dshNoteContextMatching'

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
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]'
    if (!loopback && url.protocol !== 'https:') return undefined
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

  return (candidate, blob) => {
    if (!domainOnly && (blob || (scheme !== '*' && candidate.protocol !== scheme + ':'))) return false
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
