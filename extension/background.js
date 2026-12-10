import { CAPTURE_MIME_POLICY, matchesAccept, requireAcceptList, selectDownloadCandidate } from './download-capture.js'
import { DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, NOTE_CONTEXT_MATCHING_KEY, compileDomainFilter, createDshOriginBlocker, isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isDshAuthCookieName, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, normalizeDshOrigin } from './origin.js'
import { clampPoiPoint, normalizePoiArea, normalizePoiText, selectPoiPoint } from './poi.js'
import { normalizeText, selectElementTarget, validateTargetDeclaration } from './element-target.js'
import { SENSITIVE_EXACT_QUERY_KEY, SENSITIVE_QUERY_KEY, elideDataUrl, redactSensitiveText, sanitizeEvaluationValue } from './evaluation-sanitize.js'
import { PAGE_ERROR_PREFIX } from './page-content.js'
import { NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage, isFailedPage } from './tab-load.js'

const AUTHORIZE_PATH = '/dsh-browser-extension/authorize'
const CONNECT_PATH = '/dsh-browser-extension/connect'
const POLL_PATH = '/dsh-browser-extension/poll'
const RESPONSE_PATH = '/dsh-browser-extension/respond'
const DISCONNECT_PATH = '/dsh-browser-extension/disconnect'
const SESSION_KEY = 'dshBrowserSession'
const ELEMENT_NOTES_KEY = 'dshElementNotes'
const POI_STORAGE_KEY = 'dshPointsOfInterest'
const POI_PAGE_LIMIT = 30
const POI_TOTAL_LIMIT = 300
const ELEMENT_NOTE_DRAFT_MS = 10 * 60_000
const ELEMENT_NOTE_MENU_ID = 'dsh-element-note-mode'
const BEHAVIOR_SETTINGS_KEY = 'dshBrowserBehaviorSettings'
const CONNECTION_SETTINGS_KEY = 'dshBrowserConnectionSettings'
const CLIPBOARD_SETTINGS_KEY = 'dshBrowserClipboardSettings'
const UNSAFE_DOWNLOADS_SETTINGS_KEY = 'dshBrowserUnsafeDownloadsSettings'
const MAX_CLIPBOARD_TEXT_CHARS = 1_000_000
const PAIRING_CODE_PATTERN = /^[A-Za-z0-9_-]{24}$/u
const RECONNECT_ALARM = 'dsh-browser-reconnect'
const RECONNECT_ALARM_PERIOD_MINUTES = 0.5
const RECONNECT_WANTED_KEY = 'dshBrowserReconnectWanted'
const POLL_TIMEOUT_MS = 20_000
// Long-poll workers. Chrome allows only ~6 concurrent connections per host
// (HTTP/1.1), so keep the hanging-poll count well under that; each poll is
// answered by the host with a batch of queued commands.
const MAX_POLL_WORKERS = 4
// Cap on concurrently executing commands: workers receive batches, and this
// semaphore bounds execution at workers * batch. Commands for the same tab are
// serialized host-side, so useful parallelism is bounded by the number of
// distinct tabs; 32 covers realistic fan-out without attaching the debugger to
// hundreds of tabs at once (that degrades the user's Chrome).
const MAX_IN_FLIGHT_COMMANDS = 32
const KEEPALIVE_ALARM = 'dsh-browser-keepalive'
// Chrome 120+ allows 30 s alarm periods for packed extensions; unpacked loads accept it earlier.
const KEEPALIVE_ALARM_PERIOD_MINUTES = 0.5
// MV3 terminates an idle service worker after ~30 s. Calling an extension API on a
// shorter interval resets that idle timer, keeping the poll loop resident.
const KEEPALIVE_INTERVAL_MS = 25_000
const MAX_SNAPSHOT_CHARS = 30_000
const MAX_HTML_CHARS = 100_000
const MAX_SOURCE_CHARS = 100_000
const MAX_EVALUATION_CHARS = 50_000
// Evaluation results are sanitized and capped by default; callers may raise or
// lower the cap up to MAX_EVALUATION_RESULT_CHARS.
const DEFAULT_EVALUATION_RESULT_CHARS = 20_000
const MAX_EVALUATION_RESULT_CHARS = 100_000
const MAX_WORKBOOK_CELLS = 10_000
const MAX_WORKBOOK_RESULT_CHARS = 1_000_000
const EXCEL_NAVIGATION_POLL_MS = 100
const EXCEL_NAVIGATION_SETTLE_TIMEOUT_MS = 1_500
const MAX_FIND_QUERY_CHARS = 2_000
const MAX_FIND_RESULTS = 50
const MAX_FIND_TEXT_CHARS = 300
const MAX_FIND_HREF_CHARS = 2_048
const DEFAULT_EVALUATION_TIMEOUT_MS = 10_000
const MAX_EVALUATION_TIMEOUT_MS = 30_000
const DEFAULT_ELEMENT_WAIT_TIMEOUT_MS = 10_000
const DEFAULT_ELEMENT_WAIT_POLL_INTERVAL_MS = 200
const MAX_ELEMENT_WAIT_TIMEOUT_MS = 25_000
const MIN_ELEMENT_WAIT_POLL_INTERVAL_MS = 50
const MAX_ELEMENT_WAIT_POLL_INTERVAL_MS = 2_000
const MAX_EXPLICIT_WAIT_MS = 25_000
const DROPDOWN_OPTION_WAIT_MS = 3_000
const DROPDOWN_VERIFY_WAIT_MS = 1_500
const MAX_HUMAN_TEXT_CHARS = 2_000
// Timing values are interaction defaults, not a validated human-typing model
// and not a way to bypass site automation checks.
const MAX_TYPE_DELAY_MS = 1_000
const DEFAULT_BEHAVIOR_SETTINGS = Object.freeze({
  baseFlightDelayMs: 110,
  flightJitterMinFactor: 0.55,
  flightJitterMaxFactor: 1.45,
  keyHoldMinMs: 50,
  keyHoldVariationMs: 60,
  thinkingPauseChancePercent: 3,
  thinkingPauseMinMs: 400,
  thinkingPauseMaxMs: 900,
  spacePauseMinFactor: 2.2,
  spacePauseMaxFactor: 3.8,
  commonBigramFactor: 0.8,
  repeatedKeyFactor: 1.25,
  cursorSpeedPxPerMs: 1.4,
  cursorMinDurationMs: 120,
  cursorMaxDurationMs: 700,
  cursorArcRatio: 0.22,
  cursorMaxArcPx: 120,
  dragDurationMs: 350,
  sequenceDelayMs: 120,
})
const BEHAVIOR_SETTING_RANGES = Object.freeze({
  baseFlightDelayMs: [0, MAX_TYPE_DELAY_MS],
  flightJitterMinFactor: [0.1, 2],
  flightJitterMaxFactor: [0.1, 3],
  keyHoldMinMs: [0, 500],
  keyHoldVariationMs: [0, 500],
  thinkingPauseChancePercent: [0, 25],
  thinkingPauseMinMs: [100, 5_000],
  thinkingPauseMaxMs: [100, 5_000],
  spacePauseMinFactor: [1, 8],
  spacePauseMaxFactor: [1, 10],
  commonBigramFactor: [0.1, 2],
  repeatedKeyFactor: [1, 4],
  cursorSpeedPxPerMs: [0.1, 5],
  cursorMinDurationMs: [50, 2_000],
  cursorMaxDurationMs: [50, 5_000],
  cursorArcRatio: [0, 0.6],
  cursorMaxArcPx: [0, 500],
  dragDurationMs: [100, 2_000],
  sequenceDelayMs: [0, 1_000],
})
const INTEGER_BEHAVIOR_SETTINGS = new Set([
  'baseFlightDelayMs', 'keyHoldMinMs', 'keyHoldVariationMs', 'thinkingPauseChancePercent',
  'thinkingPauseMinMs', 'thinkingPauseMaxMs', 'cursorMinDurationMs', 'cursorMaxDurationMs',
  'cursorMaxArcPx', 'dragDurationMs', 'sequenceDelayMs',
])
const CURSOR_ARRIVAL_TIMEOUT_MS = 1_500
const DEBUGGER_VIEWPORT_POLL_MS = 100
const DEBUGGER_VIEWPORT_STABLE_SAMPLES = 2
const DEBUGGER_VIEWPORT_MAX_SAMPLES = 10
const MIN_DRAG_DURATION_MS = 100
const MAX_DRAG_DURATION_MS = 2_000
const MAX_NETWORK_CAPTURE_MS = 10_000
const MAX_NETWORK_REQUESTS = 200
const MAX_NETWORK_RESPONSE_BODIES = 10
const MAX_NETWORK_BODY_CHARS = 20_000
const MAX_NETWORK_RESPONSE_BODY_BYTES = 256 * 1024
const MAX_NETWORK_COOKIES = 500
const MAX_CONSOLE_ENTRIES = 200
const MAX_EXTRACT_ITEMS = 100
const MAX_EXTRACT_CHARS = 50_000
const PAGINATION_PAGE_WAIT_MS = 5_000
const PAGINATION_LIMITS = Object.freeze({ maxRows: 1_000, maxColumns: 30, maxPageChars: 100_000, maxResultChars: 50_000 })

// Capturing a download: the click opens four possible sources for timeoutMs,
// and each source can report at most a few files to keep the result small.
const DEFAULT_CAPTURE_DOWNLOAD_TIMEOUT_MS = 10_000
const MAX_CAPTURE_DOWNLOAD_TIMEOUT_MS = 30_000
const CAPTURE_DOWNLOAD_POLL_MS = 100
// After the first acceptable file is found, keep listening a little longer: a
// page that fetches the bytes and then saves them through its own link starts
// the download after the response has been read, and a download that is not
// claimed while the sources are armed is never removed from Downloads.
const CAPTURE_DOWNLOAD_TAIL_MS = 1_500
const CAPTURE_DOWNLOAD_SPY_READ_MS = 200
const MAX_CAPTURE_DOWNLOAD_CANDIDATES = 50
const MAX_CAPTURE_DOWNLOAD_RESPONSE_BODIES = 10
const MAX_CAPTURE_DOWNLOAD_NETWORK_BYTES = 20 * 1024 * 1024
const MAX_CAPTURE_DOWNLOAD_ALSO = 10
// How long owned downloads stay paused waiting for the plugin's save report.
// Longer than the plugin's 180 s bound on one save. That bound applies to each
// request, though, and a credentialed download can need one approval per
// redirect (up to five), so a human-paced approval chain can outlast this
// window: the capture is then settled as unsaved, the download is resumed, and
// the plugin reports leftInDownloads: 'unknown'. The result is a duplicate in
// Downloads, never a lost file, which is the failure direction this tool keeps.
const CAPTURE_DOWNLOAD_CLEANUP_WAIT_MS = 210_000
// Base64 inflates by 4/3, so 10 MB stays below the DSH bridge's 20 MB body limit.
const MAX_FETCH_FILE_BYTES = 10 * 1024 * 1024
// A credentialed service-worker retry must be approved by the user in DSH
// within this window, and each token is good for one fetch of one URL.
const FETCH_RETRY_TOKEN_TTL_MS = 5 * 60_000
const MAX_FETCH_RETRY_TOKENS = 20
// One canonical key list (evaluation-sanitize.js) drives query and header
// redaction here too, so a new sensitive key cannot drift between tools.
const SENSITIVE_QUERY_KEY_PATTERN = new RegExp('(?:' + SENSITIVE_QUERY_KEY + ')', 'iu')
const SENSITIVE_HEADER_PATTERN = new RegExp('(?:' + SENSITIVE_QUERY_KEY + '|proxy-auth)', 'iu')
const fetchRetryTokens = new Map()
const OWNED_DOWNLOADS_KEY = 'dshOwnedDownloadIds'
const BLOCKED_DOWNLOADS_KEY = 'dshBlockedDownloads'
const MAX_OWNED_DOWNLOADS = 500
const ownedDownloadIds = new Set()
const blockedDownloads = new Map()
let downloadOwnershipHydrated = false
let downloadOwnershipReadError = ''
let downloadOwnershipPromise = undefined
let downloadOwnershipQueue = Promise.resolve()

let activeSession
let pollController
let pollTask
let restoreTask
let keepaliveInterval
let reconnectWanted = false
let reconnectTask
let startupConnectionTask
let trustedStorageTask
let behaviorSettingsCache = { ...DEFAULT_BEHAVIOR_SETTINGS }
let behaviorSettingsLoaded = false
let behaviorSettingsLoadTask
const commandControllers = new Map()
const cancelledCommandIds = new Set()
const completedCommandIds = new Set()
const tabOperationTails = new Map()
const activeDebuggerTargets = new Map()
const browserDialogs = new Map()
const activeTabOperations = new Map()
const JAVASCRIPT_DIALOG_TYPES = new Set(['alert', 'confirm', 'prompt', 'beforeunload'])
const MAX_DIALOG_MESSAGE_CHARS = 1_000
const MAX_DIALOG_PROMPT_CHARS = 1_000
const debuggerTargetsNeedingFreshCoordinates = new WeakSet()
const dragTraceByTab = new Map()

function normalizeBehaviorSettings(value) {
  const settings = { ...DEFAULT_BEHAVIOR_SETTINGS }
  if (isRecord(value)) {
    for (const [key, [min, max]] of Object.entries(BEHAVIOR_SETTING_RANGES)) {
      const candidate = value[key]
      const validNumber = INTEGER_BEHAVIOR_SETTINGS.has(key)
        ? Number.isSafeInteger(candidate)
        : typeof candidate === 'number' && Number.isFinite(candidate)
      if (validNumber
        && candidate >= min && candidate <= max) settings[key] = candidate
    }
  }
  if (settings.flightJitterMaxFactor < settings.flightJitterMinFactor) {
    settings.flightJitterMinFactor = DEFAULT_BEHAVIOR_SETTINGS.flightJitterMinFactor
    settings.flightJitterMaxFactor = DEFAULT_BEHAVIOR_SETTINGS.flightJitterMaxFactor
  }
  if (settings.thinkingPauseMaxMs < settings.thinkingPauseMinMs) {
    settings.thinkingPauseMinMs = DEFAULT_BEHAVIOR_SETTINGS.thinkingPauseMinMs
    settings.thinkingPauseMaxMs = DEFAULT_BEHAVIOR_SETTINGS.thinkingPauseMaxMs
  }
  if (settings.spacePauseMaxFactor < settings.spacePauseMinFactor) {
    settings.spacePauseMinFactor = DEFAULT_BEHAVIOR_SETTINGS.spacePauseMinFactor
    settings.spacePauseMaxFactor = DEFAULT_BEHAVIOR_SETTINGS.spacePauseMaxFactor
  }
  if (settings.cursorMaxDurationMs < settings.cursorMinDurationMs) {
    settings.cursorMinDurationMs = DEFAULT_BEHAVIOR_SETTINGS.cursorMinDurationMs
    settings.cursorMaxDurationMs = DEFAULT_BEHAVIOR_SETTINGS.cursorMaxDurationMs
  }
  return settings
}

function getBehaviorSettings() {
  if (behaviorSettingsLoaded) return Promise.resolve(behaviorSettingsCache)
  if (behaviorSettingsLoadTask !== undefined) return behaviorSettingsLoadTask
  behaviorSettingsLoadTask = chrome.storage.local.get(BEHAVIOR_SETTINGS_KEY).then(value => {
    behaviorSettingsCache = normalizeBehaviorSettings(value[BEHAVIOR_SETTINGS_KEY])
    behaviorSettingsLoaded = true
    return behaviorSettingsCache
  }).catch(() => {
    behaviorSettingsCache = { ...DEFAULT_BEHAVIOR_SETTINGS }
    behaviorSettingsLoaded = true
    return behaviorSettingsCache
  }).finally(() => {
    behaviorSettingsLoadTask = undefined
  })
  return behaviorSettingsLoadTask
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return
  if (changes[NOTE_CONTEXT_MATCHING_KEY] !== undefined) void refreshOpenNoteLists().catch(() => {})
  if (changes[BEHAVIOR_SETTINGS_KEY] === undefined) return
  behaviorSettingsCache = normalizeBehaviorSettings(changes[BEHAVIOR_SETTINGS_KEY].newValue)
  behaviorSettingsLoaded = true
  behaviorSettingsLoadTask = undefined
})

const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', virtualKey: 13 },
  Tab: { key: 'Tab', code: 'Tab', virtualKey: 9 },
  Escape: { key: 'Escape', code: 'Escape', virtualKey: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', virtualKey: 8 },
  Delete: { key: 'Delete', code: 'Delete', virtualKey: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', virtualKey: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', virtualKey: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', virtualKey: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', virtualKey: 39 },
  Home: { key: 'Home', code: 'Home', virtualKey: 36 },
  End: { key: 'End', code: 'End', virtualKey: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', virtualKey: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', virtualKey: 34 },
  Space: { key: ' ', code: 'Space', virtualKey: 32, text: ' ' },
}

/** US-layout key descriptors for printable ASCII 32..126. */
function buildCharKeys() {
  const punctuation = {
    ' ': ['Space', 32], '-': ['Minus', 189], '=': ['Equal', 187],
    '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220],
    ';': ['Semicolon', 186], "'": ['Quote', 222], '`': ['Backquote', 192],
    ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191],
  }
  const map = {}
  for (let code = 32; code <= 126; code++) {
    const char = String.fromCharCode(code)
    const punct = punctuation[char]
    if (punct !== undefined) {
      map[char] = { key: char, code: punct[0], vk: punct[1] }
    } else if (char >= 'a' && char <= 'z') {
      map[char] = { key: char, code: 'Key' + char.toUpperCase(), vk: char.toUpperCase().charCodeAt(0) }
    } else if (char >= 'A' && char <= 'Z') {
      map[char] = { key: char, code: 'Key' + char, vk: char.charCodeAt(0) }
    } else if (char >= '0' && char <= '9') {
      map[char] = { key: char, code: 'Digit' + char, vk: char.charCodeAt(0) }
    }
  }
  const shiftedCharacters = {
    '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
    '_': '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '~': '`', '<': ',', '>': '.', '?': '/',
  }
  for (const [shifted, unshifted] of Object.entries(shiftedCharacters)) {
    const base = map[unshifted]
    map[shifted] = { ...base, key: shifted, shift: true, unshifted }
  }
  for (const char of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const unshifted = char.toLowerCase()
    map[char] = { ...map[unshifted], key: char, shift: true, unshifted }
  }
  return map
}
const CHAR_KEYS = buildCharKeys()

// Frequent English bigrams are typed faster; used to shorten flight time.
const COMMON_BIGRAMS = new Set(['th','he','in','er','an','re','on','at','en','nd','ti','es','or','te','of','ed','is','it','al','ar','st','to','nt','ng','se','as','ou','le','ve','co','me','de','hi','ri','ro','ic','ne','ea','ra','ce','li','ch','ll','be','ma','si','om','ur'])

function randomBetween(min, max, random) {
  return min + random() * (max - min)
}

/** Flight time (down-down) before pressing `char`, given the previous char. */
function flightDelayMs(char, prevChar, baseDelayMs, settings, random = Math.random) {
  if (random() < settings.thinkingPauseChancePercent / 100) {
    return randomBetween(settings.thinkingPauseMinMs, settings.thinkingPauseMaxMs, random)
  }
  let delay = baseDelayMs * randomBetween(settings.flightJitterMinFactor, settings.flightJitterMaxFactor, random)
  if (char === ' ' || '.,!?;:'.includes(char)) {
    delay *= randomBetween(settings.spacePauseMinFactor, settings.spacePauseMaxFactor, random)
  } else if (prevChar !== '' && COMMON_BIGRAMS.has((prevChar + char).toLowerCase())) {
    delay *= settings.commonBigramFactor
  } else if (prevChar === char) {
    delay *= settings.repeatedKeyFactor
  }
  return Math.round(delay)
}

function keyHoldMs(settings, random = Math.random) {
  return Math.round(randomBetween(settings.keyHoldMinMs, settings.keyHoldMinMs + settings.keyHoldVariationMs, random))
}

const TYPING_PREVIEW_SENTENCE = 'The quick brown fox jumps over the lazy dog.'
const TYPING_PREVIEW_TEXT = Array(3).fill(TYPING_PREVIEW_SENTENCE).join('\n')

function typingPreviewSteps(values, sample = TYPING_PREVIEW_TEXT, randomForCharacter = () => Math.random) {
  const settings = normalizeBehaviorSettings(values)
  let previous = ''
  return Array.from(sample, (character, index) => {
    const random = randomForCharacter(index)
    const waitMs = flightDelayMs(character, previous, settings.baseFlightDelayMs, settings, random)
    const holdMs = CHAR_KEYS[character] === undefined ? 0 : keyHoldMs(settings, random)
    previous = character
    return { character, waitMs, holdMs }
  })
}

const TYPING_EXAMPLE_SETTINGS = {
  baseFlightDelayMs: 220,
  flightJitterMinFactor: 1,
  flightJitterMaxFactor: 1,
  keyHoldMinMs: 70,
  keyHoldVariationMs: 0,
  thinkingPauseChancePercent: 0,
  spacePauseMinFactor: 1,
  spacePauseMaxFactor: 1,
  commonBigramFactor: 1,
  repeatedKeyFactor: 1,
}

const TYPING_EXAMPLES = {
  baseDelay: {
    sample: 'abcd',
    presets: [
      ['80 ms before each key', { baseFlightDelayMs: 80 }],
      ['360 ms before each key', { baseFlightDelayMs: 360 }],
    ],
  },
  delayVariation: {
    sample: 'abcd',
    presets: [
      ['Fixed at 1x', {}],
      ['Varies from 0.3x to 2.4x', { flightJitterMinFactor: 0.3, flightJitterMaxFactor: 2.4 }],
    ],
  },
  keyHold: {
    sample: 'abcd',
    presets: [
      ['70 ms hold', {}],
      ['340 ms hold', { keyHoldMinMs: 340 }],
      ['70 to 410 ms hold', { keyHoldVariationMs: 340 }],
    ],
  },
  letterPairs: {
    sample: 'that',
    presets: [
      ['1x for common pairs', {}],
      ['0.2x for common pairs', { commonBigramFactor: 0.2 }],
    ],
  },
  repeatedCharacters: {
    sample: 'coffee',
    presets: [
      ['1x before repeats', {}],
      ['3x before repeats', { repeatedKeyFactor: 3 }],
    ],
  },
  wordPauses: {
    sample: 'Go, now!',
    presets: [
      ['1x for spaces and punctuation', {}],
      ['3x to 4x for spaces and punctuation', { spacePauseMinFactor: 3, spacePauseMaxFactor: 4 }],
    ],
  },
  longPauses: {
    sample: 'abcdef',
    presets: [
      ['0% chance', {}],
      ['25% chance, 800 to 1400 ms', { thinkingPauseChancePercent: 25, thinkingPauseMinMs: 800, thinkingPauseMaxMs: 1400 }],
    ],
  },
}

function typingExamplePlans(name, values) {
  if (typeof name !== 'string' || !Object.hasOwn(TYPING_EXAMPLES, name)) return undefined
  const { sample, presets } = TYPING_EXAMPLES[name]
  // Use the same sample draws for every preset so differences come from the settings.
  const draws = [0.62, 0.12, 0.84, 0.55, 0.19, 0.76, 0.44, 0.32]
  const randomForCharacter = index => {
    let draw = index
    return () => draws[draw++ % draws.length]
  }
  const plans = presets.map(([label, overrides]) => ({
    label,
    steps: typingPreviewSteps({ ...TYPING_EXAMPLE_SETTINGS, ...overrides }, sample, randomForCharacter),
  }))
  if (values !== undefined) plans.unshift({
    label: 'Your settings',
    steps: typingPreviewSteps(values, sample, randomForCharacter),
  })
  return plans
}

const KEY_MODIFIER_BITS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, super: 4, shift: 8 }

/**
 * Parse a key name or chord like "Enter", "A", "Ctrl+L", "Control+Shift+ArrowRight".
 * Returns a key descriptor with a CDP `modifiers` bitmask, or undefined if unsupported.
 * Dangerous browser chords are refused: Alt+F4 (closes the window), Ctrl/Cmd+W and
 * Ctrl+Shift+W (close tab/window), Ctrl+Shift+Q (quit).
 */
function parseKeyChord(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parts = value.split('+').map(part => part.trim()).filter(part => part !== '')
  if (parts.length === 0) return undefined
  let modifiers = 0
  for (const part of parts.slice(0, -1)) {
    const bit = KEY_MODIFIER_BITS[part.toLowerCase()]
    if (bit === undefined) return undefined
    modifiers |= bit
  }
  const keyName = parts[parts.length - 1]
  const base = KEYS[keyName]
    ?? CHAR_KEYS[keyName]
    ?? CHAR_KEYS[keyName.toLowerCase()]
    ?? CHAR_KEYS[keyName.toUpperCase()]
  if (base === undefined) return undefined
  if (base.shift === true || (modifiers & 8) !== 0) modifiers |= 8
  const keyLower = String(base.key).toLowerCase()
  const isF4 = keyLower === 'f4'
  const isW = keyLower === 'w'
  if ((modifiers & 1) !== 0 && isF4) return undefined
  if (((modifiers & 2) !== 0 || (modifiers & 4) !== 0) && isW) return undefined
  if ((modifiers & 2) !== 0 && (modifiers & 8) !== 0 && keyLower === 'q') return undefined
  const text = (modifiers & ~8) === 0 ? base.text : undefined
  return {
    key: base.key,
    code: base.code,
    virtualKey: base.virtualKey ?? base.vk,
    text,
    modifiers,
  }
}

/** Modifier keys, dispatched around a chord so Chromium's input tracker stays balanced. */
const MODIFIER_KEYS = [
  { bit: 1, key: 'Alt', code: 'AltLeft', vk: 164 },
  { bit: 2, key: 'Control', code: 'ControlLeft', vk: 162 },
  { bit: 4, key: 'Meta', code: 'MetaLeft', vk: 91 },
  { bit: 8, key: 'Shift', code: 'ShiftLeft', vk: 160 },
]

async function dispatchKey(target, type, key, modifiers) {
  await debuggerCommand(target, 'Input.dispatchKeyEvent', {
    type, key: key.key, code: key.code, modifiers,
    windowsVirtualKeyCode: key.vk, nativeVirtualKeyCode: key.vk,
    ...(type === 'keyDown' && key.text !== undefined ? { text: key.text } : {}),
  })
}

/**
 * Press one key, dispatching the modifier keys themselves around it. A synthetic
 * chord that only sets the `modifiers` bitmask leaves Chromium's input tracker
 * believing a modifier is still held, which corrupts later real key events
 * (wrong `code`, so Home arrives as F3 and browser shortcuts misfire) until the
 * browser restarts; balanced modifier keyDown/keyUp pairs prevent that. Every
 * keyDown is released in `finally`, so an aborted press cannot leave a key stuck.
 */
async function pressKey(target, key) {
  const modifiers = key.modifiers ?? 0
  const modifierKeys = MODIFIER_KEYS.filter(m => (modifiers & m.bit) !== 0)
  const pressed = []
  let held = 0
  try {
    for (const m of modifierKeys) {
      held |= m.bit
      await dispatchKey(target, 'keyDown', { key: m.key, code: m.code, vk: m.vk }, held)
      pressed.push({ key: m.key, code: m.code, vk: m.vk, bit: m.bit })
    }
    await dispatchKey(target, 'keyDown', { key: key.key, code: key.code, vk: key.virtualKey, text: key.text }, modifiers)
    pressed.push({ key: key.key, code: key.code, vk: key.virtualKey, bit: 0 })
    await dispatchKey(target, 'keyUp', { key: key.key, code: key.code, vk: key.virtualKey }, modifiers)
    pressed.pop()
  } finally {
    while (pressed.length > 0) {
      const k = pressed.pop()
      held &= ~k.bit
      await dispatchKey(target, 'keyUp', k, held).catch(() => {})
    }
  }
}

/** Type one character with human-like hold and flight timing. */
async function typeCharacter(target, char, prevChar, baseDelayMs, settings, signal) {
  signal?.throwIfAborted()
  await delay(flightDelayMs(char, prevChar, baseDelayMs, settings), signal ?? new AbortController().signal)
  signal?.throwIfAborted()
  if (char === '\n') return pressKey(target, KEYS.Enter)
  if (char === '\t') return pressKey(target, KEYS.Tab)
  const mapping = CHAR_KEYS[char]
  if (mapping === undefined) {
    // Unicode and IME text use CDP insertion when a US-layout key is unavailable.
    await debuggerCommand(target, 'Input.insertText', { text: char })
    return
  }
  const shifted = mapping.shift === true
  const modifiers = shifted ? 8 : 0
  // Dispatch Shift itself for shifted characters; a bare modifiers bitmask
  // leaves the browser's input tracker with Shift held, corrupting later real
  // key events (wrong `code`) until restart. Released in the outer finally.
  if (shifted) {
    await debuggerCommand(target, 'Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Shift', code: 'ShiftLeft', modifiers,
      windowsVirtualKeyCode: 160, nativeVirtualKeyCode: 160,
    }).catch(() => {})
  }
  try {
    await debuggerCommand(target, 'Input.dispatchKeyEvent', {
      type: 'rawKeyDown', key: mapping.key, code: mapping.code, modifiers,
      windowsVirtualKeyCode: mapping.vk, nativeVirtualKeyCode: mapping.vk,
    })
    try {
      await delay(keyHoldMs(settings), signal ?? new AbortController().signal)
      signal?.throwIfAborted()
      await debuggerCommand(target, 'Input.dispatchKeyEvent', {
        type: 'char', key: mapping.key, code: mapping.code, modifiers,
        text: char, unmodifiedText: mapping.unshifted ?? char,
      })
    } finally {
      await debuggerCommand(target, 'Input.dispatchKeyEvent', {
        type: 'keyUp', key: mapping.key, code: mapping.code, modifiers,
        windowsVirtualKeyCode: mapping.vk, nativeVirtualKeyCode: mapping.vk,
      }).catch(() => {})
    }
  } finally {
    if (shifted) {
      await debuggerCommand(target, 'Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Shift', code: 'ShiftLeft', modifiers: 0,
        windowsVirtualKeyCode: 160, nativeVirtualKeyCode: 160,
      }).catch(() => {})
    }
  }
}

// Zeroed timing profile for hyper mode: every character is still a real
// rawKeyDown/char/keyUp sequence (never bulk insertion), just back-to-back.
const FAST_TYPE_SETTINGS = Object.freeze({
  ...DEFAULT_BEHAVIOR_SETTINGS,
  baseFlightDelayMs: 0,
  keyHoldMinMs: 0,
  keyHoldVariationMs: 0,
  thinkingPauseChancePercent: 0,
})

/** Type `text` as fast as possible (per-keystroke, ~1ms/char) into the target. */
async function typeFastIntoTarget(target, text, signal) {
  let prevChar = ''
  for (const char of text) {
    signal?.throwIfAborted()
    await typeCharacter(target, char, prevChar, 0, FAST_TYPE_SETTINGS, signal)
    prevChar = char
  }
}

/**
 * Read the current text of the target field: the selector's element when given,
 * else the focused element. Returns `{ tag, value, text }` via CDP.
 */
async function readFieldText(target, selector) {
  if (selector !== undefined) {
    const nodeId = await querySelectorNode(target, selector)
    return callNodeFunction(target, nodeId, 'function () { return { tag: this.tagName, value: typeof this.value === "string" ? this.value : null, text: this.textContent ?? null } }')
  }
  const response = await debuggerCommand(target, 'Runtime.evaluate', {
    expression: `(() => {
      // Descend into the focused iframe chain (same-origin) so editors like
      // TinyMCE inside an <iframe> are read correctly.
      let el = document.activeElement
      while (el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME') && el.contentDocument) {
        el = el.contentDocument.activeElement ?? el.contentDocument.body
      }
      return { tag: el ? el.tagName : null, value: el && typeof el.value === 'string' ? el.value : null, text: el ? el.textContent : null }
    })()`,
    returnByValue: true,
  })
  return response.result?.value
}

/** Best-effort text of a field read result. */
function fieldTextOf(field) {
  if (!isRecord(field)) return ''
  return typeof field.value === 'string' ? field.value : typeof field.text === 'string' ? field.text : ''
}

/** Clear a field (input/textarea value + input event; contenteditable textContent). */
async function clearField(target, selector) {
  const clearFn = 'function () { if (typeof this.value === "string") { this.value = ""; this.dispatchEvent(new Event("input", { bubbles: true })) } else if (this.isContentEditable) { this.textContent = ""; this.dispatchEvent(new Event("input", { bubbles: true })) } return true }'
  if (selector !== undefined) {
    const nodeId = await querySelectorNode(target, selector)
    await callNodeFunction(target, nodeId, clearFn)
    return
  }
  await debuggerCommand(target, 'Runtime.evaluate', {
    expression: `(() => {
      let el = document.activeElement
      while (el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME') && el.contentDocument) {
        el = el.contentDocument.activeElement ?? el.contentDocument.body
      }
      if (!el) return false
      if (typeof el.value === 'string') { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })) }
      else if (el.isContentEditable) { el.textContent = ''; el.dispatchEvent(new Event('input', { bubbles: true })) }
      return true
    })()`,
    returnByValue: true,
  })
}

/** Virtual cursor overlay state (cosmetic; real input always goes via CDP). */
const overlayTabs = new Set()
let cursorMoveSequence = 0
const cursorArrivals = new Map()

async function ensureCursorOverlay(tabId) {
  if (overlayTabs.has(tabId)) return
  await chrome.scripting.executeScript({ target: { tabId }, files: ['overlay.js'], injectImmediately: true })
  overlayTabs.add(tabId)
}

async function sendOverlayControl(tabId, type) {
  try {
    await chrome.tabs.sendMessage(tabId, { type })
  } catch {
    // No overlay in this tab; cosmetic only.
  }
}

/** Animate the virtual cursor overlay to (x, y); optionally wait for arrival. */
async function visualCursorMove(tabId, x, y, waitForArrival, durationMs) {
  try {
    await ensureCursorOverlay(tabId)
    const settings = await getBehaviorSettings()
    const moveSequence = ++cursorMoveSequence
    await chrome.tabs.sendMessage(tabId, {
      type: 'DSH_CURSOR_MOVE', x, y, moveSequence, animate: true,
      ...(Number.isFinite(durationMs) ? { durationMs } : {}),
      cursorSettings: {
        speedPxPerMs: settings.cursorSpeedPxPerMs,
        minDurationMs: settings.cursorMinDurationMs,
        maxDurationMs: settings.cursorMaxDurationMs,
        arcRatio: settings.cursorArcRatio,
        maxArcPx: settings.cursorMaxArcPx,
      },
    })
    if (!waitForArrival) return
    await new Promise(resolve => {
      const finish = () => {
        cursorArrivals.delete(moveSequence)
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, CURSOR_ARRIVAL_TIMEOUT_MS)
      cursorArrivals.set(moveSequence, finish)
    })
  } catch {
    // Overlay is best-effort; real CDP input proceeds regardless.
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decodeBase64Utf8(value) {
  const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

function requireCssSelector(value, description = 'The CSS selector') {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 1000) {
    throw new Error(description + ' is invalid')
  }
  return value
}

/**
 * Validate an element target declared by exactly one of selector, xpath, or
 * visible text, with an optional index for the text and xpath modes.
 * Returns the mode, or undefined when no element target is declared.
 */
/** The shared target rule from element-target.js, applied in the worker too. */
function requireTargetDeclaration(params) {
  return validateTargetDeclaration(params)
}

/** Return the main document's root nodeId. */
async function rootNodeId(target) {
  const document = await debuggerCommand(target, 'DOM.getDocument', { depth: 0, pierce: true })
  const nodeId = document.root?.nodeId
  if (!Number.isInteger(nodeId)) throw new Error('The page document is unavailable')
  return nodeId
}

async function viewportSize(target) {
  const response = await debuggerCommand(target, 'Runtime.evaluate', {
    expression: '({ width: window.innerWidth, height: window.innerHeight })',
    returnByValue: true,
  })
  const value = response.result?.value
  if (!isRecord(value) || !Number.isFinite(value.width) || !Number.isFinite(value.height)) {
    throw new Error('The page viewport could not be read')
  }
  return value
}

async function waitForStableViewport(target) {
  let previous
  let stableSamples = 0
  for (let sample = 0; sample < DEBUGGER_VIEWPORT_MAX_SAMPLES; sample++) {
    const current = await viewportSize(target)
    if (previous !== undefined
      && current.width === previous.width && current.height === previous.height) {
      stableSamples++
      if (stableSamples >= DEBUGGER_VIEWPORT_STABLE_SAMPLES) return current
    } else {
      stableSamples = 0
    }
    previous = current
    await delay(DEBUGGER_VIEWPORT_POLL_MS, new AbortController().signal)
  }
  return previous
}

async function resolveElementPoint(target, params) {
  const nodeId = await querySelectorNode(target, params.selector)
  let info = await callNodeFunction(target, nodeId, CLICK_INFO_FUNCTION)
  if (!isRecord(info) || !isRecord(info.rect)) throw new Error('The selected element could not be inspected')
  let x = (info.rect.left + info.rect.right) / 2
  let y = (info.rect.top + info.rect.bottom) / 2
  const inViewport = () => x >= 0 && y >= 0 && x < info.viewportWidth && y < info.viewportHeight
  if (!inViewport()) {
    const scrollInfo = await callNodeFunction(target, nodeId, SCROLL_TO_VIEW_FUNCTION)
    if (!isRecord(scrollInfo) || scrollInfo.visible !== true) {
      throw new Error('The selected element could not be brought into the viewport')
    }
    info = await callNodeFunction(target, nodeId, CLICK_INFO_FUNCTION)
    if (!isRecord(info) || !isRecord(info.rect)) throw new Error('The selected element could not be inspected after scrolling')
    x = (info.rect.left + info.rect.right) / 2
    y = (info.rect.top + info.rect.bottom) / 2
  }
  if (info.pointerEvents === 'none' || !inViewport()) {
    throw new Error('The selected element is not reachable at its center point')
  }
  const hitTarget = await callNodeFunction(target, nodeId, CLICK_HIT_TEST_FUNCTION, [x, y])
  if (hitTarget !== true) throw new Error('The selected element is covered at its center point')
  return { x, y }
}

/**
 * Resolve an XPath or visible-text declaration to the DOM node it selects. The
 * page-side collection keeps a reference to every matched element, and the
 * chosen one becomes a CDP nodeId, so later steps act on that exact node rather
 * than looking it up again: a row redrawn into the same place is a different
 * node and is never clicked in its place. Callers scroll and measure the node
 * with the same helpers a CSS selector target uses, and check it again
 * immediately before the pointer acts (requireTargetStillAtPoint).
 */
let targetObjectGroupSequence = 0

async function resolveElementTarget(declaration, debuggee) {
  const mode = requireTargetDeclaration(declaration)
  if (mode !== 'xpath' && mode !== 'text') throw new Error('Provide an xpath or text target')
  const text = mode === 'text' ? normalizeText(declaration.text) : undefined
  const query = text === undefined ? { xpath: declaration.xpath } : { text }
  const objectGroup = 'dsh-target-' + String(++targetObjectGroupSequence)
  try {
    const contextId = await targetIsolatedWorld(debuggee)
    let evaluated
    try {
      evaluated = await debuggerCommand(debuggee, 'Runtime.evaluate', {
        expression: '(' + collectTargetCandidates.toString() + ')(' + JSON.stringify(query) + ')',
        contextId,
        objectGroup,
        returnByValue: false,
        // The scan has its own wall-clock budget; this bounds a page that
        // blocks the renderer before the scan can even check it.
        timeout: TARGET_SCAN_TIMEOUT_MS,
      })
    } catch (error) {
      throw targetGoneError(error) ?? error
    }
    const collectionId = evaluated?.result?.objectId
    if (evaluated?.exceptionDetails !== undefined || typeof collectionId !== 'string') {
      throw new Error('The page could not be searched for the target')
    }
    const collected = (await targetCommand(() => callRemoteFunction(debuggee, collectionId,
      READ_TARGET_COLLECTION_FUNCTION, [], { objectGroup })))?.value
    if (isRecord(collected) && typeof collected.error === 'string') throw new Error(collected.error)
    if (!isRecord(collected) || !Array.isArray(collected.candidates)) {
      throw new Error('Chrome returned no element candidates')
    }
    // The ambiguity, no-match and truncation errors list page-supplied labels,
    // so they are page-authored text too: mark them for the plugin's fence.
    const { selected, index } = (() => {
      try {
        return selectElementTarget(collected.candidates, {
          text,
          index: declaration.index,
          matchCount: collected.matchCount,
          scanned: collected.scanned,
          truncated: collected.truncated === true,
          truncatedBy: collected.truncatedBy,
          limit: collected.limit,
        })
      } catch (error) {
        if (error instanceof Error) throw new Error(PAGE_ERROR_PREFIX + error.message)
        throw error
      }
    })()
    const element = await targetCommand(() => callRemoteFunction(debuggee, collectionId, READ_TARGET_ELEMENT_FUNCTION,
      [{ value: selected.index }], { objectGroup, returnByValue: false }))
    if (typeof element?.objectId !== 'string') throw staleTargetError('it is no longer in the document')
    // DOM.requestNode needs the document pushed to the DOM agent. Note that
    // DOM.getDocument invalidates nodeIds handed out earlier: no other
    // getDocument (querySelectorNode, rootNodeId) may run between this point
    // and the press, or the held nodeId reads as a stale target.
    const { nodeId } = await targetCommand(async () => {
      await debuggerCommand(debuggee, 'DOM.getDocument', { depth: 0 })
      return debuggerCommand(debuggee, 'DOM.requestNode', { objectId: element.objectId })
    })
    if (!Number.isInteger(nodeId) || nodeId === 0) throw staleTargetError('it is no longer in the document')
    return {
      mode,
      nodeId,
      contextId,
      result: { xpath: selected.xpath, ...(text === undefined ? {} : { text }), index },
    }
  } finally {
    await debuggerCommand(debuggee, 'Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
  }
}

// How long Chrome lets the injected scan run before it stops it, on top of
// the scan's own budget. The scan normally stops itself well before this.
const TARGET_SCAN_TIMEOUT_MS = 5_000

/**
 * An isolated world on the tab's main frame, where XPath/text targets are
 * collected and checked. Page scripts cannot patch the DOM methods it calls
 * (document.evaluate, innerText, getComputedStyle, elementFromPoint), so they
 * cannot shape the candidate list or make the pre-press hit test pass for an
 * element that is not there. A world belongs to one document, so a fresh one
 * is created per resolution.
 */
async function targetIsolatedWorld(debuggee) {
  const tree = await targetCommand(() => debuggerCommand(debuggee, 'Page.getFrameTree'))
  const frameId = tree?.frameTree?.frame?.id
  if (typeof frameId !== 'string') throw new Error('The page document is unavailable')
  const world = await targetCommand(() => debuggerCommand(debuggee, 'Page.createIsolatedWorld', {
    frameId,
    worldName: 'dsh-browser-targets',
  }))
  if (!Number.isInteger(world?.executionContextId)) throw new Error('The page document is unavailable')
  return world.executionContextId
}

/**
 * Chrome's error text when the document a target was resolved in has gone:
 * the page navigated, the context was destroyed, or the node was released.
 */
const TARGET_GONE_PATTERN = /Cannot find context with specified id|Execution context was destroyed|No node with given id found|Could not find node with given id|Could not find object with given id|Cannot find default execution context|Node with given id does not belong to the document|Inspected target navigated or closed/iu

/** Map a "document or node is gone" CDP error to the stale-target error. */
function targetGoneError(error) {
  const message = String(error instanceof Error ? error.message : error ?? '')
  return TARGET_GONE_PATTERN.test(message) ? staleTargetError('the page changed while the target was being resolved') : undefined
}

/** Run one CDP step of target resolution, reporting a vanished document as a stale target. */
async function targetCommand(step) {
  try {
    return await step()
  } catch (error) {
    throw targetGoneError(error) ?? error
  }
}

const READ_TARGET_COLLECTION_FUNCTION = `function () {
  return {
    error: this.error, candidates: this.candidates, matchCount: this.matchCount,
    truncated: this.truncated, truncatedBy: this.truncatedBy, scanned: this.scanned, limit: this.limit,
  }
}`

const READ_TARGET_ELEMENT_FUNCTION = `function (position) {
  return this.elements?.[position] ?? null
}`

/**
 * Resolve where a pointer action reaches an element target: the CSS selector or
 * the XPath/text node, scrolled into view and hit-tested. Returns the nodeId so
 * the action can check the same node again just before it acts.
 */
async function resolveTargetPoint(target, params, mode, options = {}) {
  if (mode === 'selector') {
    const nodeId = await querySelectorNode(target, params.selector)
    return { nodeId, ...await resolveNodeClickPoint(target, nodeId, options), result: { selector: params.selector } }
  }
  const resolved = await resolveElementTarget(params, target)
  return {
    nodeId: resolved.nodeId,
    contextId: resolved.contextId,
    ...await resolveSelectedNodePoint(target, resolved.nodeId, { ...options, contextId: resolved.contextId }),
    result: resolved.result,
  }
}

/**
 * resolveNodeClickPoint for a node chosen by XPath or text: when the node left
 * the document while it was scrolled or measured, report a stale target rather
 * than a covered one, since what now sits at that point is a different element.
 */
async function resolveSelectedNodePoint(target, nodeId, options = {}) {
  try {
    return await resolveNodeClickPoint(target, nodeId, options)
  } catch (error) {
    const gone = targetGoneError(error)
    if (gone !== undefined) throw gone
    const connected = await callNodeFunction(target, nodeId,
      'function () { return this.isConnected && this.ownerDocument === document }', [], options.contextId)
      .catch(() => false)
    if (connected !== true) throw staleTargetError('it is no longer in the document')
    throw error
  }
}

function staleTargetError(reason) {
  return new Error('Stale target: the selected element changed before the pointer acted (' + reason
    + '). Nothing was pressed. Resolve the target again and retry.')
}

/**
 * Check, immediately before a press or hover lands, that the node chosen
 * earlier is still connected in the same document and is what the pointer
 * would hit at (x, y). Throws a stale-target error otherwise, so a replacement
 * element drawn into the same place never receives the action.
 */
async function requireTargetStillAtPoint(target, nodeId, x, y, contextId) {
  let state
  try {
    state = await callNodeFunction(target, nodeId, TARGET_STILL_AT_POINT_FUNCTION, [x, y], contextId)
  } catch {
    throw staleTargetError('it is no longer in the document')
  }
  if (state === 'detached') throw staleTargetError('it is no longer in the document')
  if (state !== 'hit') throw staleTargetError('another element is now at its click point')
}


/**
 * Validate a click declaration and return its mode: "selector", "xpath",
 * "text", or undefined for viewport coordinates. Shared by dsh_browser_click
 * and dsh_browser_capture_download, which click their target the same way.
 */
function requireClickTarget(params) {
  const mode = requireTargetDeclaration(params)
  const hasElement = mode !== undefined
  const hasCoordinates = Number.isFinite(params.x) && Number.isFinite(params.y)
  if (mode === 'selector') requireCssSelector(params.selector)
  if (hasElement && (params.x !== undefined || params.y !== undefined)) {
    throw new Error('Provide a selector, xpath, or text, or x and y click coordinates, not both')
  }
  if (!hasElement && !hasCoordinates) throw new Error('Provide a CSS selector or x and y click coordinates')
  if (hasCoordinates && (params.x < 0 || params.y < 0 || params.x > 10000 || params.y > 10000)) {
    throw new Error('Click coordinates must be between 0 and 10000')
  }
  return mode
}

/**
 * Resolve the viewport point a real pointer click would hit: an element target
 * is scrolled into view and checked (visible, enabled, in the viewport, not
 * covered), and coordinates are checked against the current viewport. Returns
 * the element's nodeId so the caller can pass beforePress to dispatchClickAt,
 * which checks that same node again just before the press. Shared by
 * dsh_browser_click and dsh_browser_capture_download.
 */
async function resolveClickPoint(params, mode, target) {
  if (mode !== undefined) {
    const point = await resolveTargetPoint(target, params, mode)
    return {
      x: point.x,
      y: point.y,
      elementResult: point.result,
      beforePress: () => requireTargetStillAtPoint(target, point.nodeId, point.x, point.y, point.contextId),
    }
  }
  if (debuggerTargetsNeedingFreshCoordinates.has(target)) {
    throw new Error('Chrome changed the page viewport when browser control connected. Take a fresh screenshot or use a CSS selector, then retry.')
  }
  const viewport = await viewportSize(target)
  if (params.x < 0 || params.y < 0 || params.x >= viewport.width || params.y >= viewport.height) {
    throw new Error('Click coordinates are outside the viewport. Scroll the target into view and use current viewport coordinates.')
  }
  return { x: params.x, y: params.y, elementResult: {} }
}

/** Resolve a CSS selector against the main document and require exactly one match. */
async function querySelectorNode(target, selector) {
  const document = await debuggerCommand(target, 'DOM.getDocument', { depth: 1, pierce: true })
  const rootId = document.root?.nodeId
  if (!Number.isInteger(rootId)) throw new Error('The page document is unavailable')
  const result = await debuggerCommand(target, 'DOM.querySelectorAll', { nodeId: rootId, selector })
  const nodeIds = Array.isArray(result.nodeIds) ? result.nodeIds : []
  if (nodeIds.length === 0) throw new Error('The CSS selector did not match an element')
  if (nodeIds.length !== 1) throw new Error('The CSS selector matched more than one element')
  if (!Number.isInteger(nodeIds[0]) || nodeIds[0] === 0) throw new Error('The selected element is unavailable')
  return nodeIds[0]
}

/** Resolve a CSS selector to a remote object id for Runtime.callFunctionOn. */
async function querySelectorObjectId(target, selector) {
  const nodeId = await querySelectorNode(target, selector)
  const resolved = await debuggerCommand(target, 'DOM.resolveNode', { nodeId })
  const objectId = resolved.object?.objectId
  if (typeof objectId !== 'string') throw new Error('The selected element cannot be controlled')
  return objectId
}

let nodeObjectGroupSequence = 0

/**
 * Call a function on one DOM node. The wrapper Chrome creates for the node is
 * released afterwards, so repeated scroll, measure, and hit-test calls do not
 * pile up for the life of the debugger session. contextId, when given, runs the
 * function in that world (the isolated world XPath/text targets use).
 */
async function callNodeFunction(target, nodeId, functionDeclaration, args = [], contextId) {
  const objectGroup = 'dsh-node-' + String(++nodeObjectGroupSequence)
  try {
    const resolved = await debuggerCommand(target, 'DOM.resolveNode', {
      nodeId,
      objectGroup,
      ...(contextId === undefined ? {} : { executionContextId: contextId }),
    })
    const objectId = resolved.object?.objectId
    if (typeof objectId !== 'string') throw new Error('The selected element cannot be controlled')
    const result = await callRemoteFunction(target, objectId, functionDeclaration, args.map(value => ({ value })))
    return result?.value
  } finally {
    await debuggerCommand(target, 'Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
  }
}

async function callRemoteFunction(target, objectId, functionDeclaration, args, options = {}) {
  const response = await debuggerCommand(target, 'Runtime.callFunctionOn', {
    objectId,
    functionDeclaration,
    arguments: args,
    returnByValue: true,
    ...options,
  })
  if (response.exceptionDetails !== undefined) {
    const detail = response.exceptionDetails.exception?.description
      ?? response.exceptionDetails.text
      ?? 'The selected element could not be inspected'
    throw new Error(PAGE_ERROR_PREFIX + String(detail))
  }
  return response.result
}

const CLICK_INFO_FUNCTION = `function () {
  const el = this
  const style = getComputedStyle(el)
  const rect = el.getBoundingClientRect()
  return {
    disabled: el.disabled === true || el.matches(':disabled')
      || el.getAttribute('aria-disabled')?.toLowerCase() === 'true'
      || el.closest('[inert]') !== null,
    pointerEvents: style.pointerEvents,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
  }
}`

const CLICK_HIT_TEST_FUNCTION = `function (x, y) {
  let root = this.getRootNode()
  let hit = document.elementFromPoint(x, y)
  while (root instanceof ShadowRoot) {
    const shadowHit = root.elementFromPoint?.(x, y)
    if (shadowHit !== null && shadowHit !== undefined) hit = shadowHit
    if (hit === this || (hit !== null && this.contains(hit))) return true
    if (hit === root.host) return true
    root = root.host.getRootNode()
  }
  return hit === this || (hit !== null && this.contains(hit))
}`

const SCROLL_TO_VIEW_FUNCTION = `function () {
  this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
  const rect = this.getBoundingClientRect()
  const width = window.innerWidth
  const height = window.innerHeight
  return {
    left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
    width, height,
    visible: rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0
      && rect.left < width && rect.top < height,
  }
}`

const TARGET_STILL_AT_POINT_FUNCTION = `function (x, y) {
  if (!this.isConnected || this.ownerDocument !== document) return 'detached'
  const hitTest = ${CLICK_HIT_TEST_FUNCTION}
  return hitTest.call(this, x, y) === true ? 'hit' : 'covered'
}`

/**
 * Evaluated in the main frame: describe the elements matching an XPath query
 * or a visible-text query. Text matching uses the rendered text (whitespace
 * collapsed, case-insensitive) and page.find's visibility rules. Visible
 * candidates come first so the pure ranking module and `index` share one stable
 * list; hidden matches follow so the tool can report that they were skipped.
 * `elements[i]` is the live element behind `candidates[i]`, kept so the caller
 * acts on the exact node it selected. `truncated` is true when a scan or
 * candidate limit stopped before every match was examined.
 */
function collectTargetCandidates(query) {
  const MAX_SCANNED = 50_000
  const MAX_MATCHES = 10_000
  const MAX_CANDIDATES = 200
  // The scan runs on the page's main thread, so it is bounded in wall clock as
  // well as in work: a large or hostile page must not freeze the tab.
  const SCAN_BUDGET_MS = 750
  const INTERACTIVE_SELECTOR = 'a, button, input[type="submit"], [role="button"]'
  const collapse = value => String(value ?? '').replace(/\s+/gu, ' ').trim()
  const renderedText = element => {
    const inner = element.innerText
    if (typeof inner === 'string' && inner !== '') return inner
    // A button-like input has no inner text: its label is its value.
    if (element.tagName === 'INPUT') {
      const type = String(element.type ?? '').toLowerCase()
      if (type === 'submit' || type === 'reset' || type === 'button') return element.value ?? ''
    }
    return element.textContent ?? ''
  }
  const isVisible = element => {
    const rect = element.getBoundingClientRect()
    const style = getComputedStyle(element)
    return {
      rect,
      visible: style.display !== 'none' && style.visibility !== 'hidden'
        && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0
        && element.getClientRects().length > 0,
    }
  }
  // Why the list is partial, if it is: 'matches' (match limit), 'scan' (element
  // scan limit), 'candidates' (enough visible matches) or 'budget' (wall clock).
  let truncatedBy
  const startedAt = Date.now()
  const outOfBudget = () => Date.now() - startedAt > SCAN_BUDGET_MS
  const visibleEntries = []
  const hiddenEntries = []
  let matchCount = 0
  let scanned = 0
  // Nodes are read one at a time, never all up front, so a stop also bounds
  // the work done before it.
  let total
  let nodeAt
  try {
    if (typeof query.xpath === 'string') {
      const result = document.evaluate(query.xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
      total = result.snapshotLength
      nodeAt = index => result.snapshotItem(index)
    } else {
      // A static list: collecting it does no layout work, and each element is
      // only measured when the loop below reaches it.
      const all = document.querySelectorAll('*')
      total = all.length
      nodeAt = index => all[index]
    }
  } catch {
    return { error: typeof query.xpath === 'string' ? 'The XPath expression is invalid' : 'The page could not be searched' }
  }
  const needle = typeof query.text === 'string' ? collapse(query.text).toLowerCase() : undefined
  // A needle without whitespace can only match within one run of characters,
  // and innerText merely adds separators, so textContent is a safe fast filter.
  const fastFilter = needle !== undefined && !/\s/u.test(needle)
  for (let position = 0; position < total; position++) {
    const node = nodeAt(position)
    // A text or attribute node from the XPath is skipped before any limit is
    // checked, so it can never make a complete list look truncated.
    if (!(node instanceof Element)) continue
    if (scanned >= MAX_SCANNED) { truncatedBy = 'scan'; break }
    if (outOfBudget()) { truncatedBy = 'budget'; break }
    scanned++
    if (needle !== undefined) {
      if (fastFilter && !collapse(node.textContent ?? '').toLowerCase().includes(needle)) continue
      // A hidden wrapper's textContent still contains the text, so the rendered
      // text decides the match.
      if (!collapse(renderedText(node)).toLowerCase().includes(needle)) continue
    }
    if (matchCount >= MAX_MATCHES) { truncatedBy = 'matches'; break }
    matchCount++
    const measured = isVisible(node)
    if (measured.visible) {
      if (visibleEntries.length >= MAX_CANDIDATES) { truncatedBy = 'candidates'; break }
      visibleEntries.push({ element: node, rect: measured.rect, visible: true })
    } else if (hiddenEntries.length < MAX_CANDIDATES) {
      hiddenEntries.push({ element: node, rect: measured.rect, visible: false })
    }
  }
  const absoluteXpath = element => {
    const parts = []
    for (let node = element; node !== null && node.nodeType === Node.ELEMENT_NODE; node = node.parentNode) {
      if (node === document.documentElement) {
        parts.unshift('html')
        break
      }
      let position = 1
      for (let sibling = node.previousElementSibling; sibling !== null; sibling = sibling.previousElementSibling) {
        if (sibling.tagName === node.tagName) position++
      }
      parts.unshift(node.tagName.toLowerCase() + '[' + position + ']')
    }
    return '/' + parts.join('/')
  }
  const depthOf = element => {
    let depth = 0
    for (let node = element.parentElement; node !== null; node = node.parentElement) depth++
    return depth
  }
  const visibleElements = visibleEntries.map(entry => entry.element)
  const describe = (entry, index) => {
    const rect = entry.rect
    return {
      index,
      tagName: entry.element.tagName.toLowerCase(),
      role: entry.element.getAttribute('role'),
      text: collapse(renderedText(entry.element)).slice(0, 300),
      // Whether this element is itself a control, not merely inside or around
      // one: the ranking prefers the control, so a span inside a button loses.
      interactive: entry.element.matches(INTERACTIVE_SELECTOR),
      visible: entry.visible,
      bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      center: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      xpath: absoluteXpath(entry.element),
      hasMatchingDescendant: entry.visible
        && visibleElements.some(other => other !== entry.element && entry.element.contains(other)),
      depth: depthOf(entry.element),
    }
  }
  const entries = visibleEntries.concat(hiddenEntries)
  return {
    candidates: entries.map(describe),
    elements: entries.map(entry => entry.element),
    matchCount,
    scanned,
    truncated: truncatedBy !== undefined,
    ...(truncatedBy === undefined ? {} : { truncatedBy, limit: { scan: MAX_SCANNED, matches: MAX_MATCHES, candidates: MAX_CANDIDATES, budget: SCAN_BUDGET_MS }[truncatedBy] }),
  }
}

/** Resolve the current visible click point of a particular DOM node. */
async function resolveNodeClickPoint(target, nodeId, { allowDisabled = false, contextId } = {}) {
  const scrollInfo = await callNodeFunction(target, nodeId, SCROLL_TO_VIEW_FUNCTION, [], contextId)
  if (!isRecord(scrollInfo) || scrollInfo.visible !== true) {
    throw new Error('The selected element could not be brought into the viewport')
  }
  const info = await callNodeFunction(target, nodeId, CLICK_INFO_FUNCTION, [], contextId)
  if (!isRecord(info)) throw new Error('The selected element could not be inspected')
  if (info.disabled === true && !allowDisabled) throw new Error('The selected element is disabled')
  if (info.pointerEvents === 'none') throw new Error('The selected element does not receive pointer events')
  const box = await debuggerCommand(target, 'DOM.getBoxModel', { nodeId })
  const quad = box?.model?.content ?? box?.model?.border
  if (!Array.isArray(quad) || quad.length !== 8 || !quad.every(Number.isFinite)) {
    throw new Error('The selected element has no clickable area')
  }
  const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4
  const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4
  const viewportWidth = Number.isFinite(info.viewportWidth) ? info.viewportWidth : scrollInfo.width
  const viewportHeight = Number.isFinite(info.viewportHeight) ? info.viewportHeight : scrollInfo.height
  if (x < 0 || y < 0 || x >= viewportWidth || y >= viewportHeight) {
    throw new Error('The selected element is outside the viewport after scrolling')
  }
  const hitTarget = await callNodeFunction(target, nodeId, CLICK_HIT_TEST_FUNCTION, [x, y], contextId)
  if (hitTarget !== true) throw new Error('The selected element is covered at its click point')
  debuggerTargetsNeedingFreshCoordinates.delete(target)
  return { x, y }
}

/** Runs on the original control and follows its ARIA references to the popup. */
function inspectCustomDropdown(label, part, expectedElement) {
  if (!this.isConnected) throw new Error('The dropdown control was replaced')
  const listbox = this.getAttribute('role') === 'listbox'
  if (!listbox && this.getAttribute('role') !== 'combobox' && this.getAttribute('aria-haspopup') !== 'listbox') {
    throw new Error('Select requires a native select, an ARIA combobox with a listbox, or a listbox control')
  }

  const disabled = element => element.matches(':disabled')
    || element.closest('[aria-disabled="true"], [inert]') !== null
  if (disabled(this) || this.getAttribute('aria-readonly') === 'true') {
    throw new Error('The dropdown control is disabled or read-only')
  }

  const visible = element => element.closest('[hidden], [aria-hidden="true"], [inert]') === null
    && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  const normalize = value => String(value ?? '').replace(/\s+/gu, ' ').trim()
  const refs = (element, attr) => normalize(element.getAttribute(attr)).split(' ')
    .map(id => id && element.getRootNode().getElementById(id)).filter(Boolean)
  const editable = element => element instanceof HTMLInputElement
    && ['text', 'search'].includes(element.type) && !element.readOnly
    && element.getAttribute('aria-readonly') !== 'true' && !disabled(element)

  const popups = [...new Set([...refs(this, 'aria-controls'), ...refs(this, 'aria-owns')])]
  const boxes = listbox ? [this] : [...new Set(popups.flatMap(popup =>
    popup.matches('[role="listbox"]') ? [popup] : [...popup.querySelectorAll('[role="listbox"]')]))]
  const visibleBoxes = boxes.filter(visible)
  if (visibleBoxes.length > 1) throw new Error('The dropdown is linked to more than one visible listbox')
  const box = visibleBoxes[0] ?? (boxes.length === 1 ? boxes[0] : undefined)
  if (box?.getAttribute('aria-multiselectable') === 'true') {
    throw new Error('Custom dropdown selection requires a single-choice listbox')
  }

  if (part === 'search' || part === 'checkSearch') {
    let input = this
    if (!editable(this) || !visible(this)) {
      const inputs = [...new Set(popups.flatMap(popup => [...popup.querySelectorAll('input[role="combobox"]')]))]
        .filter(candidate => editable(candidate) && visible(candidate))
      if (inputs.length > 1) throw new Error('The popup has more than one editable combobox')
      input = inputs[0] ?? null
    }
    if (part === 'search') return input
    return input !== null && input === expectedElement && input.getRootNode().activeElement === input
  }

  const optionLabel = option => normalize(refs(option, 'aria-labelledby').map(node => node.textContent).join(' '))
    || normalize(option.getAttribute('aria-label')) || normalize(option.innerText || option.textContent)
  const boxOptions = selector => box ? [...box.querySelectorAll(selector)]
    .filter(option => option.closest('[role="listbox"]') === box) : []
  if (part === 'state' || part === 'verify') {
    const valueText = this.getAttribute('aria-valuetext')
    const input = this instanceof HTMLInputElement
    const selected = part === 'verify' ? boxOptions('[role="option"][aria-selected="true"]') : []
    return {
      listbox,
      visible: visible(this),
      open: this.getAttribute('aria-expanded') === 'true' || visibleBoxes.length === 1,
      displayedLabel: normalize(valueText ?? (input ? this.value : this.innerText || this.textContent)),
      editableValue: valueText === null && editable(this),
      selectedLabel: selected.length === 1 ? optionLabel(selected[0]) : null,
    }
  }

  const matches = visibleBoxes.length === 1 && !box.closest('[aria-busy="true"]')
    && this.getAttribute('aria-busy') !== 'true'
    ? boxOptions('[role="option"]').filter(option => visible(option) && optionLabel(option) === label) : []
  if (matches.length > 1) throw new Error('More than one visible option matches the exact label')
  const option = matches[0] ?? null
  if (option !== null && disabled(option)) throw new Error('The matching option is disabled')
  return part === 'checkOption' ? option === expectedElement : option
}

async function waitForDropdown(read, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs
  const waitSignal = signal ?? new AbortController().signal
  while (true) {
    waitSignal.throwIfAborted()
    const result = await read()
    waitSignal.throwIfAborted()
    if (result !== null) return result
    const remaining = deadline - Date.now()
    if (remaining <= 0) return null
    await delay(Math.min(remaining, DEFAULT_ELEMENT_WAIT_POLL_INTERVAL_MS), waitSignal)
  }
}

async function selectCustomDropdown(target, controlNodeId, { tabId, selector, label, search }, signal) {
  const exactLabel = typeof label === 'string' ? label.replace(/\s+/gu, ' ').trim() : ''
  if (exactLabel === '') throw new Error('Custom dropdowns require an exact option label')
  const objectGroup = 'dsh-dropdown-' + crypto.randomUUID()
  const functionDeclaration = inspectCustomDropdown.toString()
  try {
    const { object } = await debuggerCommand(target, 'DOM.resolveNode', { nodeId: controlNodeId, objectGroup })
    if (typeof object?.objectId !== 'string') throw new Error('The dropdown control is unavailable')

    const inspect = async (part, { reference = false, elementId } = {}) => {
      const args = [{ value: exactLabel }, { value: part }]
      if (elementId !== undefined) args.push({ objectId: elementId })
      const result = await callRemoteFunction(target, object.objectId, functionDeclaration, args, {
        objectGroup, returnByValue: !reference,
      })
      return reference ? result?.objectId ?? null : result?.value
    }
    const click = async (nodeId, ready) => {
      signal?.throwIfAborted()
      const { x, y } = await resolveNodeClickPoint(target, nodeId)
      await dispatchClickAt(target, tabId, x, y, async () => {
        if (await ready() === false) return false
        if (await callNodeFunction(target, nodeId, CLICK_HIT_TEST_FUNCTION, [x, y]) !== true) {
          throw new Error('The dropdown target moved or became covered before the click')
        }
        signal?.throwIfAborted()
        return true
      })
    }

    const initial = await inspect('state')
    if (!initial.visible) throw new Error('The dropdown control is hidden')
    if (!initial.open) await click(controlNodeId, async () => !(await inspect('state')).open)
    if (search !== undefined) {
      const searchId = await waitForDropdown(() => inspect('search', { reference: true }), DROPDOWN_OPTION_WAIT_MS, signal)
      if (searchId === null) throw new Error('The dropdown has no visible editable combobox for search')
      const { nodeId } = await debuggerCommand(target, 'DOM.requestNode', { objectId: searchId })
      signal?.throwIfAborted()
      await callNodeFunction(target, nodeId, FILL_PREPARE_FUNCTION)
      for (const character of search) {
        signal?.throwIfAborted()
        if (await inspect('checkSearch', { elementId: searchId }) !== true) {
          throw new Error('Dropdown search lost focus or its field changed. Inspect it before retrying.')
        }
        await typeCharacter(target, character, '', 0, FAST_TYPE_SETTINGS, signal)
      }
    }

    const optionId = await waitForDropdown(() => inspect('option', { reference: true }), DROPDOWN_OPTION_WAIT_MS, signal)
    if (optionId === null) throw new Error('No visible option matches the exact label in the dropdown listbox')
    const { nodeId } = await debuggerCommand(target, 'DOM.requestNode', { objectId: optionId })
    let before
    await click(nodeId, async () => {
      before = await inspect('state')
      if (await inspect('checkOption', { elementId: optionId }) !== true) {
        throw new Error('The matching dropdown option changed before the click')
      }
      return true
    })

    const verification = await waitForDropdown(async () => {
      const state = await inspect('verify')
      // Editable text can be the search query itself. Require a value change
      // after the click or a committed ARIA selection.
      if ((state.listbox || !state.open) && state.selectedLabel !== null) {
        return state.selectedLabel === exactLabel ? 'aria-selected' : null
      }
      if (!state.listbox && !state.open && state.displayedLabel === exactLabel
        && (!state.editableValue || before.displayedLabel !== exactLabel)) return 'displayed-label'
      return null
    }, DROPDOWN_VERIFY_WAIT_MS, signal).catch(() => {
      signal?.throwIfAborted()
      return null
    })
    if (verification === null) {
      throw new Error('The dropdown option was clicked, but its selection could not be verified. Inspect the page before retrying.')
    }
    return { tabId, selector, selected: [{ label: exactLabel }], verified: true, verification }
  } finally {
    await debuggerCommand(target, 'Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
  }
}

/** Runs with `this` bound to the selected field; validates it and selects its text. */
const FILL_PREPARE_FUNCTION = `function () {
  const el = this
  const inputTypes = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number'])
  const isTextarea = el instanceof HTMLTextAreaElement
  const isTextInput = el instanceof HTMLInputElement && inputTypes.has(el.type)
  const isEditable = el.isContentEditable
  if (!isTextarea && !isTextInput && !isEditable) {
    throw new Error('The selected element is not a text field')
  }
  if (el.disabled === true || el.matches(':disabled')
    || el.getAttribute('aria-disabled')?.toLowerCase() === 'true') {
    throw new Error('The selected field is disabled')
  }
  if (el.readOnly === true || el.getAttribute('aria-readonly')?.toLowerCase() === 'true') {
    throw new Error('The selected field is read-only')
  }
  el.focus()
  if (isTextarea || isTextInput) {
    if (el instanceof HTMLInputElement && el.type === 'number') return { selectAllByKey: true }
    el.select()
  } else {
    const range = document.createRange()
    range.selectNodeContents(el)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
  }
  return { selectAllByKey: false }
}`

const FILL_CHANGE_FUNCTION = `function () {
  this.dispatchEvent(new Event('change', { bubbles: true }))
}`

/** Runs with `this` bound to a form or one of its controls; attempts requestSubmit. */
const SUBMIT_FUNCTION = `function (submitter) {
  const el = this
  const form = el instanceof HTMLFormElement ? el
    : (el.form instanceof HTMLFormElement ? el.form : el.closest('form'))
  if (!(form instanceof HTMLFormElement)) throw new Error('The selected element is not in a form')
  if (submitter !== undefined) {
    if (!(submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement)
      || (submitter instanceof HTMLButtonElement && submitter.type !== 'submit')
      || (submitter instanceof HTMLInputElement && submitter.type !== 'submit' && submitter.type !== 'image')
      || submitter.form !== form) {
      throw new Error('The submitter must be a submit control associated with the selected form')
    }
    if (submitter.disabled || submitter.matches(':disabled')) throw new Error('The submitter is disabled')
  }
  if (typeof form.requestSubmit !== 'function') throw new Error('This page does not support requestSubmit')
  const validationSkipped = form.noValidate === true || submitter?.formNoValidate === true
  const valid = Array.from(form.elements).every(control => !control.willValidate || control.validity.valid)
  form.requestSubmit(submitter)
  return { valid, validationSkipped }
}`

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('Polling stopped'))
      return
    }
    const timer = setTimeout(finish, ms)
    function finish() {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    function onAbort() {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason ?? new Error('Polling stopped'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Response upload timeout. Only operations whose results carry file bytes large enough to need more
 * get it: 10 s plus 10 s per MB of base64. Every other operation keeps the
 * default 10 s.
 */
function responseTimeoutMs(method, result) {
  const carriesFileBytes = method === 'page.fetchFile' || method === 'page.fetchFileRetry'
    || method === 'page.captureDownload'
  if (!carriesFileBytes || typeof result?.base64 !== 'string') return 10_000
  return 10_000 + Math.ceil(result.base64.length / (1024 * 1024)) * 10_000
}

async function postJson(origin, path, payload, sessionSignal, timeoutMs = 10_000) {
  const controller = new AbortController()
  const abortFromSession = () => controller.abort(sessionSignal.reason)
  if (sessionSignal?.aborted) abortFromSession()
  else sessionSignal?.addEventListener('abort', abortFromSession, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('Local DSH request timed out')), timeoutMs)
  try {
    const response = await fetch(new URL(path, origin), {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    const value = await response.json().catch(() => null)
    if (!response.ok) {
      const error = new Error(typeof value?.error === 'string' ? value.error : 'Local DSH request failed')
      error.status = response.status
      throw error
    }
    return value
  } finally {
    clearTimeout(timer)
    sessionSignal?.removeEventListener('abort', abortFromSession)
  }
}

/** Exchange the saved pairing code for a short-lived token without a page tab. */
async function requestPairTokenFromWorker(origin, pairingCode) {
  const result = await postJson(origin, AUTHORIZE_PATH, { pairingCode })
  if (!isRecord(result) || result.protocol !== 1 || typeof result.pairToken !== 'string') {
    throw new Error('DSH Web returned an invalid pairing response')
  }
  return result.pairToken
}

async function pairWithDsh(origin, pairingCode) {
  await disconnect()
  const pairToken = await requestPairTokenFromWorker(origin, pairingCode)
  const result = await postJson(origin, CONNECT_PATH, { pairToken })
  if (!isRecord(result) || result.protocol !== 1 || typeof result.sessionToken !== 'string') {
    throw new Error('DSH Web returned an invalid browser session')
  }
  activeSession = {
    origin,
    sessionToken: result.sessionToken,
    ...(Array.isArray(result.trustedHosts) ? { trustedHosts: result.trustedHosts } : {}),
  }
  await chrome.storage.session.set({ [SESSION_KEY]: activeSession })
  stopReconnect()
  startKeepalive()
  startPollLoop(activeSession)
}

/** Create the heartbeat alarm once; alarms persist and wake a suspended service worker. */
async function ensureKeepalive() {
  if (activeSession === undefined) return
  try {
    if (await chrome.alarms.get(KEEPALIVE_ALARM) === undefined) {
      if (activeSession === undefined) return
      await chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: KEEPALIVE_ALARM_PERIOD_MINUTES })
    }
  } catch {
    // Keep-alive is best-effort; pairing still works while the worker stays resident.
  }
}

/** Reset the MV3 idle timer on an interval and schedule the wake-up heartbeat alarm. */
function startKeepalive() {
  if (activeSession === undefined || keepaliveInterval !== undefined) return
  void ensureKeepalive()
  keepaliveInterval = setInterval(() => {
    chrome.runtime.getPlatformInfo().catch(() => {})
  }, KEEPALIVE_INTERVAL_MS)
}

function stopKeepalive() {
  if (keepaliveInterval !== undefined) clearInterval(keepaliveInterval)
  keepaliveInterval = undefined
  void chrome.alarms.clear(KEEPALIVE_ALARM).catch(() => {})
}

function startPollLoop(session) {
  if (pollTask !== undefined && activeSession?.sessionToken === session.sessionToken) return
  pollController?.abort(new Error('Replacing Chrome browser poll loop'))
  const controller = new AbortController()
  pollController = controller
  const task = pollLoop(session, controller.signal).finally(() => {
    if (pollController === controller) pollController = undefined
    if (pollTask === task) pollTask = undefined
    if (activeSession?.sessionToken === session.sessionToken && !controller.signal.aborted) {
      void clearSession(session)
    }
  })
  pollTask = task
}

let inFlightCommands = 0
const commandSlotWaiters = []

function acquireCommandSlot() {
  if (inFlightCommands < MAX_IN_FLIGHT_COMMANDS) {
    inFlightCommands += 1
    return Promise.resolve()
  }
  return new Promise(resolve => commandSlotWaiters.push(resolve))
}

function releaseCommandSlot() {
  inFlightCommands -= 1
  const next = commandSlotWaiters.shift()
  if (next !== undefined) {
    inFlightCommands += 1
    next()
  }
}

async function pollLoop(session, signal) {
  // A few long-poll workers (bounded by Chrome's per-host connection limit) each
  // receive batches of queued commands; the semaphore caps concurrent execution
  // at MAX_IN_FLIGHT_COMMANDS so different tabs are driven in parallel without
  // drowning the browser.
  const workers = []
  for (let i = 0; i < MAX_POLL_WORKERS; i++) workers.push(pollWorker(session, signal))
  await Promise.allSettled(workers)
}

async function pollWorker(session, signal) {
  let failures = 0
  while (!signal.aborted && activeSession?.sessionToken === session.sessionToken) {
    try {
      const value = await postJson(
        session.origin,
        POLL_PATH,
        { sessionToken: session.sessionToken },
        signal,
        POLL_TIMEOUT_MS,
      )
      failures = 0
      for (const id of Array.isArray(value?.cancelled) ? value.cancelled : []) {
        if (typeof id !== 'string') continue
        if (completedCommandIds.has(id)) continue
        const controller = commandControllers.get(id)
        if (controller !== undefined) controller.abort(new Error('Browser operation was cancelled by DSH'))
        else cancelledCommandIds.add(id)
      }
      const commands = Array.isArray(value?.commands)
        ? value.commands
        : value?.command == null ? [] : [value.command]
      for (const command of commands) {
        // Dispatch without blocking this worker: take an execution slot, run the
        // command, then release the slot. The worker polls again immediately.
        void (async () => {
          // Dialog control must reach Chrome even when every normal slot is occupied.
          const usesSlot = !isBrowserDialogCommand(command?.method)
          if (usesSlot) await acquireCommandSlot()
          if (cancelledCommandIds.delete(command.id) || signal.aborted) {
            if (usesSlot) releaseCommandSlot()
            return
          }
          const commandController = new AbortController()
          const abortCommand = () => commandController.abort(signal.reason ?? new Error('Browser session ended'))
          signal.addEventListener('abort', abortCommand, { once: true })
          commandControllers.set(command.id, commandController)
          try {
            await handleBrowserRequest(session, command, signal, commandController.signal)
          } catch {
            // handleBrowserRequest already reports failures to the host.
          } finally {
            signal.removeEventListener('abort', abortCommand)
            commandControllers.delete(command.id)
            cancelledCommandIds.delete(command.id)
            completedCommandIds.add(command.id)
            if (completedCommandIds.size > 512) completedCommandIds.delete(completedCommandIds.values().next().value)
            if (usesSlot) releaseCommandSlot()
          }
        })()
      }
    } catch (error) {
      if (signal.aborted || activeSession?.sessionToken !== session.sessionToken) break
      if (error?.status === 401 || error?.status === 403) {
        await clearSession(session)
        break
      }
      failures += 1
      if (failures >= 5) {
        await clearSession(session)
        break
      }
      try {
        await delay(Math.min(1000 * failures, 5000), signal)
      } catch {
        break
      }
    }
  }
}

async function handleBrowserRequest(session, command, signal, commandSignal) {
  if (!isRecord(command) || typeof command.id !== 'string' || typeof command.method !== 'string'
    || !isRecord(command.params ?? {})) {
    await postJson(session.origin, RESPONSE_PATH, {
      sessionToken: session.sessionToken,
      id: typeof command?.id === 'string' ? command.id : 'invalid',
      ok: false,
      error: { message: 'DSH sent an invalid browser command' },
    }, signal).catch(() => {})
    return
  }
  const dragTabId = command.method === 'page.drag' && Number.isSafeInteger(command.params?.tabId)
    ? command.params.tabId
    : undefined
  const dragTraceId = dragTabId === undefined ? undefined : command.id
  if (dragTraceId !== undefined) {
    dragTraceByTab.set(dragTabId, dragTraceId)
    logDragTrace(dragTraceId, 'command-received')
  }
  try {
    if (dragTraceId !== undefined) logDragTrace(dragTraceId, 'operation-start')
    const result = await executeBrowserOperation(command.method, command.params ?? {}, commandSignal)
    if (dragTraceId !== undefined) logDragTrace(dragTraceId, 'operation-finished')
    if (dragTraceId !== undefined) logDragTrace(dragTraceId, 'response-post-start')
    await postJson(session.origin, RESPONSE_PATH, {
      sessionToken: session.sessionToken,
      id: command.id,
      ok: true,
      result,
    }, signal, responseTimeoutMs(command.method, result))
    if (dragTraceId !== undefined) logDragTrace(dragTraceId, 'response-post-finished')
  } catch (error) {
    if (dragTraceId !== undefined) logDragTrace(dragTraceId, 'operation-or-response-error', {
      error: String(error instanceof Error ? error.message : error).slice(0, 200),
    })
    await postJson(session.origin, RESPONSE_PATH, {
      sessionToken: session.sessionToken,
      id: command.id,
      ok: false,
      error: { message: error instanceof Error ? error.message : String(error) },
    }, signal).catch(() => {})
  } finally {
    if (dragTraceId !== undefined) {
      if (dragTraceByTab.get(dragTabId) === dragTraceId) dragTraceByTab.delete(dragTabId)
      logDragTrace(dragTraceId, 'command-finished')
    }
  }
}

function logDragTrace(id, event, details = {}) {
  console.info('[dsh-browser-drag-trace]', JSON.stringify({
    id,
    side: 'extension',
    event,
    at: Date.now(),
    elapsedMs: details.elapsedMs,
    method: details.method,
    error: details.error,
  }))
}

function ensureTrustedLocalStorage() {
  trustedStorageTask ??= chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
    .catch(error => { trustedStorageTask = undefined; throw error })
  return trustedStorageTask
}

/** Read the configured origin and the persistent code supplied by the user. */
async function readConnectionSettings() {
  await ensureTrustedLocalStorage()
  const stored = await chrome.storage.local.get(CONNECTION_SETTINGS_KEY)
  const settings = stored?.[CONNECTION_SETTINGS_KEY]
  const origin = settings?.origin === undefined ? DEFAULT_DSH_ORIGIN : normalizeDshOrigin(settings.origin)
  if (origin === undefined) throw new Error('Set a loopback or HTTPS DSH Web address in Settings')
  return {
    origin,
    pairingCode: typeof settings?.pairingCode === 'string' ? settings.pairingCode.trim() : '',
    autoConnect: settings?.autoConnect !== false,
  }
}

/** Keep the reconnect alarm armed until a session exists again. */
async function scheduleReconnect() {
  if (activeSession !== undefined) return
  reconnectWanted = true
  try { await chrome.storage.local.set({ [RECONNECT_WANTED_KEY]: true }) } catch {
    // The alarm still retries while this worker is alive.
  }
  try {
    if (await chrome.alarms.get(RECONNECT_ALARM) === undefined) {
      await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: RECONNECT_ALARM_PERIOD_MINUTES })
    }
  } catch {
    // best effort
  }
}

/** Stop automatic reconnection (explicit user disconnect or successful pair). */
function stopReconnect() {
  reconnectWanted = false
  void chrome.storage.local.remove(RECONNECT_WANTED_KEY).catch(() => {})
  void chrome.alarms.clear(RECONNECT_ALARM).catch(() => {})
}

/**
 * Re-pair automatically after an unexpected session loss (host restart, expired
 * token, network drop), on Chrome startup or extension load when enabled, or when the
 * user clicks Connect. Uses the saved origin and code without creating a tab.
 */
async function attemptAutoReconnect() {
  if (activeSession !== undefined) return
  if (!reconnectWanted) return
  if (reconnectTask !== undefined) return reconnectTask
  reconnectTask = (async () => {
    const settings = await readConnectionSettings()
    if (!PAIRING_CODE_PATTERN.test(settings.pairingCode)) {
      throw new Error('Save the pairing code from DSH Web in extension Settings')
    }
    try {
      await pairWithDsh(settings.origin, settings.pairingCode)
    } catch (error) {
      if (error?.status === 401) stopReconnect()
      throw error
    }
  })().finally(() => {
    reconnectTask = undefined
  })
  return reconnectTask
}

async function clearSession(session, options = {}) {
  if (activeSession?.sessionToken !== session.sessionToken) return
  activeSession = undefined
  completedCommandIds.clear()
  cancelledCommandIds.clear()
  pollController?.abort(new Error('Chrome browser session ended'))
  stopKeepalive()
  await detachAllDebuggerTargets()
  await chrome.storage.session.remove(SESSION_KEY)
  if (options.autoReconnect !== false) {
    const settings = await readConnectionSettings().catch(() => undefined)
    if (settings?.autoConnect === true && PAIRING_CODE_PATTERN.test(settings.pairingCode)) {
      await scheduleReconnect()
      // Defer: pairWithDsh waits for the previous poll task, which is the caller here.
      setTimeout(() => { void attemptAutoReconnect().catch(() => {}) }, 50)
    }
  }
}

async function disconnect() {
  const session = activeSession
  const previousPoll = pollTask
  activeSession = undefined
  completedCommandIds.clear()
  cancelledCommandIds.clear()
  pollController?.abort(new Error('Disconnected by user'))
  stopKeepalive()
  pollController = undefined
  await detachAllDebuggerTargets()
  await chrome.storage.session.remove(SESSION_KEY)
  if (session !== undefined) {
    await postJson(session.origin, DISCONNECT_PATH, { sessionToken: session.sessionToken }, undefined, 3000).catch(() => {})
  }
  await previousPoll?.catch(() => {})
  if (pollTask === previousPoll) pollTask = undefined
}

async function restoreSession() {
  if (restoreTask !== undefined) return restoreTask
  restoreTask = chrome.storage.session.get(SESSION_KEY).then(async value => {
    const session = value[SESSION_KEY]
    if (isRecord(session) && typeof session.origin === 'string' && typeof session.sessionToken === 'string') {
      activeSession = session
      startKeepalive()
      if (pollTask === undefined) startPollLoop(session)
      return
    }
    stopKeepalive()
    // Resume an interrupted auto-reconnect (e.g. the worker was recycled mid-retry).
    const wanted = await chrome.storage.local.get(RECONNECT_WANTED_KEY).catch(() => ({}))
    if (wanted?.[RECONNECT_WANTED_KEY] === true) {
      const settings = await readConnectionSettings().catch(() => undefined)
      if (settings?.autoConnect === true && PAIRING_CODE_PATTERN.test(settings.pairingCode)) {
        reconnectWanted = true
        await scheduleReconnect()
        void attemptAutoReconnect().catch(() => {})
      } else stopReconnect()
    }
  }).catch(() => {}).finally(() => {
    restoreTask = undefined
  })
  return restoreTask
}

function normalizeSequenceCommand(params, defaultDelayMs = DEFAULT_BEHAVIOR_SETTINGS.sequenceDelayMs) {
  const tabId = requireTabId(params.tabId)
  if (!Array.isArray(params.steps) || params.steps.length < 1 || params.steps.length > 32) {
    throw new Error('A browser sequence must contain between 1 and 32 actions')
  }
  const interActionDelayMs = params.interActionDelayMs === undefined ? defaultDelayMs : params.interActionDelayMs
  if (!Number.isSafeInteger(interActionDelayMs) || interActionDelayMs < 0 || interActionDelayMs > 1000) {
    throw new Error('interActionDelayMs must be an integer between 0 and 1000')
  }
  const specs = {
    click: { method: 'page.click', required: [], allowed: ['selector', 'xpath', 'text', 'index', 'x', 'y'] },
    type_human: { method: 'page.typeHuman', required: ['text'], allowed: ['text', 'selector', 'delayMs'] },
    type_fast: { method: 'page.typeFast', required: ['text'], allowed: ['text', 'selector'] },
    fill: { method: 'page.fill', required: ['selector', 'text'], allowed: ['selector', 'text', 'delayMs'] },
    paste: { method: 'page.paste', required: ['text'], allowed: ['text', 'selector'] },
    keypress: { method: 'page.keypress', required: ['key'], allowed: ['key'] },
    mouse_move: { method: 'page.mouseMove', required: [], allowed: ['selector', 'xpath', 'text', 'index', 'x', 'y'] },
    drag: { method: 'page.drag', required: [], allowed: ['fromSelector', 'toSelector', 'fromX', 'fromY', 'toX', 'toY', 'durationMs'] },
    scroll: { method: 'page.scroll', required: [], allowed: ['selector', 'xpath', 'text', 'index', 'frameId', 'containerSelector', 'deltaX', 'deltaY'] },
    navigate: { method: 'page.navigate', required: ['url'], allowed: ['url'] },
    back: { method: 'page.back', required: [], allowed: [] },
    forward: { method: 'page.forward', required: [], allowed: [] },
    reload: { method: 'page.reload', required: [], allowed: [] },
    wait: { method: 'page.wait', required: ['durationMs'], allowed: ['durationMs'] },
    wait_for_element: { method: 'page.waitForElement', required: ['selector'], allowed: ['selector', 'state', 'timeoutMs', 'pollIntervalMs'] },
    evaluate: { method: 'page.evaluate', required: ['expression'], allowed: ['expression', 'timeoutMs', 'maxChars', 'expectedOrigin'] },
    snapshot: { method: 'page.snapshot', required: [], allowed: ['maxChars'] },
    get_html: { method: 'page.html', required: [], allowed: ['selector', 'maxChars'] },
    get_source: { method: 'page.source', required: [], allowed: ['maxChars'] },
    extract: { method: 'page.extract', required: ['kind'], allowed: ['kind', 'selector', 'maxItems', 'maxChars'] },
    focus: { method: 'page.focus', required: ['selector'], allowed: ['selector'] },
    blur: { method: 'page.blur', required: ['selector'], allowed: ['selector'] },
    select: { method: 'page.selectOption', required: ['selector'], allowed: ['selector', 'value', 'label', 'index', 'search'] },
  }
  const steps = params.steps.map((step, index) => {
    if (!isRecord(step) || typeof step.action !== 'string' || !isRecord(step.params)) {
      throw new Error('Sequence step ' + String(index + 1) + ' is malformed')
    }
    if (Object.keys(step).some(key => !['action', 'method', 'params'].includes(key))) {
      throw new Error('Sequence step ' + String(index + 1) + ' has unexpected fields')
    }
    const spec = specs[step.action]
    if (spec === undefined || step.method !== spec.method) {
      throw new Error('Sequence step ' + String(index + 1) + ' has an unsupported action')
    }
    const stepParams = step.params
    if (stepParams.tabId !== tabId) throw new Error('Every sequence step must use the sequence tabId')
    for (const key of Object.keys(stepParams)) {
      if (key !== 'tabId' && !spec.allowed.includes(key)) {
        throw new Error('Sequence step ' + String(index + 1) + ' does not accept ' + key)
      }
    }
    for (const key of spec.required) {
      if (stepParams[key] === undefined) throw new Error('Sequence step ' + String(index + 1) + ' requires ' + key)
    }
    if (step.action === 'select') {
      const choices = ['value', 'label', 'index'].filter(key => stepParams[key] !== undefined)
      if (choices.length !== 1) throw new Error('Sequence select step must provide exactly one of value, label, or index')
    }
    for (const key of spec.allowed) {
      const value = stepParams[key]
      if (value === undefined) continue
      const expected = ['x', 'y', 'fromX', 'fromY', 'toX', 'toY', 'deltaX', 'deltaY'].includes(key) ? 'number'
        : ['delayMs', 'timeoutMs', 'maxChars', 'maxItems', 'durationMs', 'pollIntervalMs', 'index', 'frameId'].includes(key) ? 'integer'
            : 'string'
      const valid = expected === 'integer' ? Number.isSafeInteger(value)
        : expected === 'number' ? Number.isFinite(value)
          : typeof value === expected
      if (!valid) throw new Error('Sequence step ' + String(index + 1) + ' has invalid ' + key)
    }
    if (step.action === 'click' || step.action === 'mouse_move') {
      const mode = requireTargetDeclaration(stepParams)
      const hasElement = mode !== undefined
      const hasCoordinates = stepParams.x !== undefined || stepParams.y !== undefined
      if (hasElement === hasCoordinates) {
        throw new Error('Sequence ' + step.action + ' step ' + String(index + 1) + ' requires one element target or both coordinates')
      }
      if (hasCoordinates && !(Number.isFinite(stepParams.x) && Number.isFinite(stepParams.y))) {
        throw new Error('Sequence ' + step.action + ' step ' + String(index + 1) + ' requires both finite coordinates')
      }
    }
    if (step.action === 'scroll') {
      try {
        validateScrollParams(stepParams)
      } catch (error) {
        throw new Error('Sequence scroll step ' + String(index + 1) + ': ' + error.message)
      }
    }
    if (step.action === 'drag') {
      const hasSelectors = stepParams.fromSelector !== undefined || stepParams.toSelector !== undefined
      const coordinateKeys = ['fromX', 'fromY', 'toX', 'toY']
      const hasCoordinates = coordinateKeys.some(key => stepParams[key] !== undefined)
      if (hasSelectors === hasCoordinates
        || (hasSelectors && (stepParams.fromSelector === undefined || stepParams.toSelector === undefined))
        || (hasCoordinates && !coordinateKeys.every(key => Number.isFinite(stepParams[key])))) {
        throw new Error('Sequence drag step ' + String(index + 1) + ' requires two selectors or all four coordinates')
      }
      if (coordinateKeys.some(key => stepParams[key] !== undefined && (stepParams[key] < 0 || stepParams[key] > 10_000))) {
        throw new Error('Sequence drag step ' + String(index + 1) + ' has out-of-range coordinates')
      }
      if (stepParams.durationMs !== undefined
        && (stepParams.durationMs < MIN_DRAG_DURATION_MS || stepParams.durationMs > MAX_DRAG_DURATION_MS)) {
        throw new Error('Sequence drag step ' + String(index + 1) + ' has out-of-range durationMs')
      }
      for (const key of ['fromSelector', 'toSelector']) {
        if (stepParams[key] !== undefined) requireCssSelector(stepParams[key], 'The drag CSS selector')
      }
    }
    if (step.action === 'wait' && (stepParams.durationMs < 0 || stepParams.durationMs > MAX_EXPLICIT_WAIT_MS)) {
      throw new Error('Sequence wait step ' + String(index + 1) + ' durationMs must be between 0 and 25000')
    }
    if (step.action === 'wait_for_element') {
      requireCssSelector(stepParams.selector, 'The wait CSS selector')
      if (stepParams.state !== undefined && !['visible', 'hidden', 'attached', 'detached'].includes(stepParams.state)) {
        throw new Error('Sequence wait_for_element step ' + String(index + 1) + ' has an invalid state')
      }
      const timeoutMs = stepParams.timeoutMs ?? DEFAULT_ELEMENT_WAIT_TIMEOUT_MS
      const pollIntervalMs = stepParams.pollIntervalMs ?? DEFAULT_ELEMENT_WAIT_POLL_INTERVAL_MS
      if (timeoutMs < 1 || timeoutMs > MAX_EXPLICIT_WAIT_MS
        || pollIntervalMs < MIN_ELEMENT_WAIT_POLL_INTERVAL_MS
        || pollIntervalMs > MAX_ELEMENT_WAIT_POLL_INTERVAL_MS) {
        throw new Error('Sequence wait_for_element step ' + String(index + 1) + ' has out-of-range timing')
      }
    }
    if (['click', 'type_human', 'type_fast', 'fill', 'paste', 'get_html', 'focus', 'blur', 'select', 'extract', 'mouse_move'].includes(step.action)
      && stepParams.selector !== undefined) {
      requireCssSelector(stepParams.selector)
    }
    if (['type_human', 'type_fast', 'fill'].includes(step.action)) {
      const max = step.action === 'type_fast' ? MAX_CLIPBOARD_TEXT_CHARS : MAX_HUMAN_TEXT_CHARS
      if (stepParams.text.length > max || (step.action !== 'type_fast' && stepParams.text.length === 0)) {
        throw new Error('Sequence step ' + String(index + 1) + ' has text outside the supported length')
      }
      if (step.action === 'fill' && /[\r\n\t]/u.test(stepParams.text)) {
        throw new Error('Sequence fill step ' + String(index + 1) + ' cannot contain tabs or line breaks')
      }
    }
    if (step.action === 'paste' && (stepParams.text.length === 0 || stepParams.text.length > MAX_CLIPBOARD_TEXT_CHARS)) {
      throw new Error('Sequence step ' + String(index + 1) + ' has text outside the supported length')
    }
    if (step.action === 'keypress' && KEYS[stepParams.key] === undefined && parseKeyChord(stepParams.key) === undefined) {
      throw new Error('Sequence step ' + String(index + 1) + ' has an unsupported key')
    }
    if (['click', 'mouse_move'].includes(step.action)) {
      for (const key of ['x', 'y']) {
        if (stepParams[key] !== undefined && (stepParams[key] < 0 || stepParams[key] > 10_000)) {
          throw new Error('Sequence step ' + String(index + 1) + ' has out-of-range coordinates')
        }
      }
    }
    if (step.action === 'navigate') httpUrl(stepParams.url)
    if (step.action === 'evaluate' && (stepParams.expression.trim() === ''
      || stepParams.expression.length > MAX_EVALUATION_CHARS)) {
      throw new Error('Sequence step ' + String(index + 1) + ' has an invalid JavaScript expression')
    }
    if (step.action === 'evaluate' && stepParams.maxChars !== undefined
      && (stepParams.maxChars < 1 || stepParams.maxChars > MAX_EVALUATION_RESULT_CHARS)) {
      throw new Error('Sequence evaluate maxChars must be between 1 and ' + String(MAX_EVALUATION_RESULT_CHARS))
    }
    if (step.action === 'snapshot' && stepParams.maxChars !== undefined
      && stepParams.maxChars < 1) throw new Error('Sequence snapshot maxChars must be positive')
    if (['get_html', 'get_source'].includes(step.action) && stepParams.maxChars !== undefined
      && stepParams.maxChars < 1) throw new Error('Sequence content maxChars must be positive')
    return { action: step.action, method: spec.method, params: stepParams }
  })
  return { tabId, steps, interActionDelayMs }
}

/**
 * Clipboard access is opt-in: the user must both acknowledge the risks and
 * enable the toggle in extension Settings. Both flags are required so a stray
 * "enabled" write without acknowledgement cannot silently turn it on.
 */
async function clipboardAccessAllowed() {
  const stored = (await chrome.storage.local.get(CLIPBOARD_SETTINGS_KEY))[CLIPBOARD_SETTINGS_KEY]
  return isRecord(stored) && stored.enabled === true && stored.acknowledged === true
}

/**
 * Unsafe downloads are opt-in too: the user must both acknowledge that a save
 * may write without sandbox confinement and enable the toggle in extension
 * Settings. Both flags are required, so a stray "enabled" write cannot turn it
 * on by itself.
 */
async function unsafeDownloadsAllowed() {
  const stored = (await chrome.storage.local.get(UNSAFE_DOWNLOADS_SETTINGS_KEY))[UNSAFE_DOWNLOADS_SETTINGS_KEY]
  return isRecord(stored) && stored.enabled === true && stored.acknowledged === true
}

/**
 * Report the user's unsafe-downloads opt-in with a save-file fetch result, so
 * the plugin knows whether it may fall back to an unconfined write when no
 * sandbox backend is usable on this host.
 */
async function withUnsafeDownloads(result) {
  return isRecord(result) ? { ...result, unsafeDownloads: await unsafeDownloadsAllowed() } : result
}

/** Create the offscreen clipboard bridge once; recreate after worker recycling. */
async function ensureClipboardOffscreen() {
  if (typeof chrome.offscreen === 'undefined') {
    throw new Error('This Chrome version does not support the offscreen document API required for clipboard access')
  }
  if (await chrome.offscreen.hasDocument()) return
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['CLIPBOARD'],
    justification: 'Read or write the system clipboard for DSH browser tools when the user enabled clipboard access in extension Settings.',
  })
}

/**
 * Read the system clipboard from the active tab. The Async Clipboard API cannot
 * run in the offscreen document (it can never be focused, so readText always
 * throws "Document is not focused" there) or in the service worker, so the read
 * runs in the active tab: readText when the document is focused, with an
 * execCommand('paste') fallback into a hidden textarea.
 */
async function readClipboardFromActiveTab(policy, signal) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (tab?.id === undefined) throw new Error('No active tab to read the clipboard from')
  // DSH Web is the usual active tab here (the user approves the read there). The
  // injected function is fixed, takes no arguments and returns only the clipboard
  // text, so it gives no control over DSH Web; every other tab keeps the guard.
  if (policy.isDshOrigin(tab.url)) return readClipboardFromTab(tab.id)
  return withDomainTabAccess(tab.id, policy, signal, () => readClipboardFromTab(tab.id))
}

async function readClipboardFromTab(tabId) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: async () => {
      const hasFocus = document.hasFocus()
      let text = ''
      let usedFallback = false
      try {
        text = await navigator.clipboard.readText()
      } catch {
        const ta = document.createElement('textarea')
        ta.setAttribute('readonly', '')
        ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
        document.body.appendChild(ta)
        ta.focus()
        ta.select()
        try {
          if (document.execCommand('paste')) text = ta.value
        } catch {
          // reported via hasFocus below
        }
        ta.remove()
        usedFallback = true
      }
      return { text, hasFocus, usedFallback }
    },
  })
  const value = result?.result
  if (!isRecord(value)) throw new Error('Could not read the clipboard from the active tab')
  if (value.text === '' && value.hasFocus === false) {
    throw new Error('The active tab document is not focused; focus the Chrome window and retry')
  }
  return { ok: true, text: value.text, totalChars: value.text.length, fallback: value.usedFallback }
}

/** Relay one clipboard operation to the offscreen document, gated by the Settings toggle. */
async function requireClipboardAccess() {
  if (!(await clipboardAccessAllowed())) {
    throw new Error('Clipboard access is disabled. Enable it in the extension Settings page after acknowledging the risks.')
  }
}

async function clipboardOperation(action, text) {
  await requireClipboardAccess()
  await ensureClipboardOffscreen()
  const response = await chrome.runtime.sendMessage({ dshClipboard: true, action, text })
  if (!isRecord(response) || response.ok !== true) {
    throw new Error(typeof response?.error === 'string' ? response.error : 'The clipboard operation failed')
  }
  return response
}

function requireClipboardText(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('text must be a non-empty string')
  }
  if (value.length > MAX_CLIPBOARD_TEXT_CHARS) {
    throw new Error('text must be at most ' + String(MAX_CLIPBOARD_TEXT_CHARS) + ' characters')
  }
  return value
}

/**
 * Shared real-pointer click dispatch used by ordinary and saved-point clicks.
 * beforeMove, when given, runs after the cursor animation and before the real
 * pointer moves, so a replaced target receives neither hover nor press.
 */
async function dispatchClickAt(target, tabId, x, y, beforePress, beforeMove) {
  const signal = activeTabOperations.get(tabId)?.signal
  signal?.throwIfAborted()
  await visualCursorMove(tabId, x, y, true)
  signal?.throwIfAborted()
  if (beforeMove !== undefined) await beforeMove()
  await debuggerCommand(target, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved', x, y, button: 'none', buttons: 0, modifiers: 0,
  })
  if (beforePress !== undefined && await beforePress() === false) return
  signal?.throwIfAborted()
  await debuggerCommand(target, 'Input.dispatchMouseEvent', {
    type: 'mousePressed', x, y, button: 'left', clickCount: 1,
  })
  await debuggerCommand(target, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased', x, y, button: 'left', clickCount: 1,
  })
}

const FORM_REVIEW_TTL_MS = 120_000
const formReviews = new Map()

// Restoring a pairing from Chrome storage creates a new object for the same session.
function sameBrowserPairing(left, right) {
  return Boolean(left && right && left.origin === right.origin && left.sessionToken === right.sessionToken)
}

async function runFormReview(method, params, signal, policy) {
  const tabId = requireTabId(params.tabId)
  const prepare = method === 'page.formReviewPrepare'
  const session = activeSession
  const now = Date.now()
  const stale = reason => ({ status: 'stale', reason: reason + ' Request a fresh review.' })
  for (const [id, review] of formReviews) {
    if (id !== params.reviewId && (review.expires <= now || !sameBrowserPairing(review.session, session))) formReviews.delete(id)
  }
  if (!session) return stale('The browser pairing is no longer active.')
  if (prepare && formReviews.size >= 32) throw new Error('Too many pending form reviews')
  const reviewId = prepare ? crypto.randomUUID() : params.reviewId
  const review = formReviews.get(reviewId)
  if (!prepare) {
    if (!review || review.tabId !== tabId) return stale('The extension no longer holds this pending review.')
    formReviews.delete(reviewId)
    if (!sameBrowserPairing(review.session, session)) return stale('The browser pairing changed.')
    if (review.expires <= now) return stale('The review expired before the click.')
  }

  const selectors = prepare ? params.previewSelectors : []
  const validSelector = value => typeof value === 'string' && value.trim() !== '' && value.length <= 512
  if (prepare && (!validSelector(params.buttonSelector) || !Array.isArray(selectors)
    || selectors.length > 8 || !selectors.every(validSelector))) {
    throw new Error('Provide a button selector and up to eight preview selectors')
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null)
  if (!tab || tab.pendingUrl || !/^https?:\/\//u.test(tab.url ?? '') || !tabDomainAllows(policy, tab)) return stale('The tab is unavailable, navigating, or blocked by the domain filter.')
  if (!prepare) {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null)
    if (tab.url !== review.url) return stale('The tab URL changed.')
    if (!frame?.documentId) return stale('Chrome could no longer identify the reviewed document.')
    if (frame.documentId !== review.documentId) return stale('The reviewed document was replaced.')
    await enableTabDialogEvents(tabId, signal)
  }
  signal?.throwIfAborted()
  if (!sameBrowserPairing(activeSession, session)) return stale('The browser pairing changed.')
  const expires = prepare ? now + FORM_REVIEW_TTL_MS : review.expires
  const [injection] = await chrome.scripting.executeScript({
    target: prepare ? { tabId, frameIds: [0] } : { tabId, documentIds: [review.documentId] },
    world: 'ISOLATED',
    func: formReviewPayload,
    args: [prepare, reviewId, expires, tab.url, prepare ? params.buttonSelector : null, selectors],
  })
  if (!prepare) {
    if (!injection) return { status: 'unverified', reason: 'Inspect the tab before attempting another click.' }
    if (injection.result?.status === 'dispatched') return injection.result
    return stale(injection.result?.reason ?? 'The reviewed document could no longer be checked.')
  }
  if (!sameBrowserPairing(activeSession, session) || !injection?.documentId || !injection.result?.fields) {
    throw new Error('Could not stage the top-level form')
  }
  formReviews.set(reviewId, { tabId, documentId: injection.documentId, url: tab.url, session, expires })
  return { reviewId, ...injection.result }
}

/** Capture and compare in Chrome's isolated world. Raw comparison values stay in the document. */
function formReviewPayload(prepare, id, expires, expectedUrl, buttonSelector, selectors) {
  const stale = reason => ({ status: 'stale', reason })
  if (window !== window.top || location.href !== expectedUrl) return stale('The document or URL changed.')
  if (Date.now() >= expires) return stale('The review expired before the document check.')
  const reviews = globalThis.__dshFormReviews ??= new Map()
  const pack = element => JSON.stringify([
    element.outerHTML,
    element.value, element.checked, element.indeterminate, element.matches(':disabled'),
    element instanceof HTMLSelectElement ? [...element.options].map(option => option.selected) : null,
  ])
  const ready = button => button.isConnected && !button.matches(':disabled, [aria-disabled="true"]')
    && !button.closest('[inert], [hidden]') && button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  const formTarget = (form, button) => JSON.stringify([
    form.action, form.method, form.enctype, form.target, form.noValidate,
    button.formAction, button.formMethod, button.formEnctype, button.formTarget, button.formNoValidate,
    form.getAttribute('action'), button.getAttribute('formaction'),
  ])
  if (!prepare) {
    const draft = reviews.get(id)
    if (!draft) return stale('The document no longer holds its review snapshot.')
    draft.clear()
    const { button, form, controls, state, target, selector } = draft
    const matches = document.querySelectorAll(selector)
    if (matches.length !== 1 || matches[0] !== button || button.form !== form) {
      return stale('The pending button or its form was replaced.')
    }
    if (!ready(button)) return stale('The pending button is no longer available.')
    if (formTarget(form, button) !== target) return stale('The form submission settings changed.')
    if (pack(button) !== draft.buttonState) return stale('The pending button changed.')
    const current = [...form.elements]
    if (current.length !== controls.length || current.some((control, index) => control !== controls[index])) {
      return stale('The set of form controls changed.')
    }
    if (current.some((control, index) => pack(control) !== state[index]
      || (control.type === 'file' && control.files?.length))) return stale('A form control value, state, or markup changed.')
    // Compare and dispatch in the same document task so another DOM task cannot intervene.
    HTMLElement.prototype.click.call(button)
    return { status: 'dispatched' }
  }

  const matches = document.querySelectorAll(buttonSelector)
  const button = matches[0]
  if (matches.length !== 1 || !(button instanceof HTMLButtonElement || button instanceof HTMLInputElement)
    || !['button', 'submit'].includes(button.type) || !button.form || !ready(button)) return null
  const form = button.form
  const controls = [...form.elements]
  if (controls.length > 200 || controls.some(control => control.type === 'file' && control.files?.length)) return null

  const shorten = (value, max) => String(value ?? '').trim().slice(0, max)
  const labelFor = field => [...(field.labels ?? [])].map(label => label.textContent).join(' ').trim()
    || field.getAttribute('aria-label') || field.name || field.id || 'Field'
  const fields = []
  for (const selector of new Set(selectors)) {
    const matches = document.querySelectorAll(selector)
    const field = matches[0]
    if (matches.length !== 1 || field.form !== form) return null
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement)
      || ['hidden', 'file', 'submit', 'reset', 'button', 'image'].includes(field.type)
      || !field.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue
    const label = labelFor(field)
    const hints = [label, field.name, field.id, field.autocomplete, field.placeholder, field.type].join(' ')
    const sensitive = /password|password|passcode|otp|one.?time|verification.?code|security.?code|token|secret|cc-|credit.?card|card.?(?:num|exp|name)|cv[cv]|csc|social.?security|ssn|\bpin\b/iu.test(hints)
    const value = sensitive ? '[masked]' : ['checkbox', 'radio'].includes(field.type) ? String(field.checked)
      : field instanceof HTMLSelectElement ? [...field.selectedOptions].map(option => option.label).join(', ') : field.value
    fields.push({ label: shorten(label, 80), value: shorten(value, 160) })
  }

  const state = controls.map(pack)
  const buttonState = pack(button)
  if (state.reduce((length, control) => length + control.length, buttonState.length) > 128_000) return null
  const clear = () => {
    reviews.delete(id)
    window.removeEventListener('pagehide', clear)
    clearTimeout(timer)
  }
  const timer = setTimeout(clear, Math.max(0, expires - Date.now()))
  window.addEventListener('pagehide', clear, { once: true })
  reviews.set(id, {
    button, form, controls, selector: buttonSelector, buttonState, state, target: formTarget(form, button), clear,
  })
  return {
    title: shorten(document.title, 120),
    origin: location.origin,
    button: shorten(button.getAttribute('aria-label') || button.textContent || button.value, 120) || 'Form button',
    fields,
  }
}

function isBrowserDialogCommand(method) {
  return method === 'page.dialogInspect' || method === 'page.dialogRespond'
}

function onBrowserDialogEvent(source, method, params) {
  const tabId = source.tabId
  const target = activeDebuggerTargets.get(tabId)
  if (target === undefined || source.sessionId !== undefined) return
  if (method === 'Page.javascriptDialogClosed') {
    browserDialogs.delete(tabId)
    return
  }
  if (method !== 'Page.javascriptDialogOpening' || activeSession === undefined
    || !JAVASCRIPT_DIALOG_TYPES.has(params?.type)) return

  let origin = ''
  try {
    const url = new URL(params.url)
    if (url.origin !== 'null') origin = url.origin
  } catch {}
  const message = typeof params.message === 'string' ? params.message : ''
  const info = {
    id: crypto.randomUUID(),
    type: params.type,
    origin,
    message: message.slice(0, MAX_DIALOG_MESSAGE_CHARS),
    ...(message.length > MAX_DIALOG_MESSAGE_CHARS ? { messageTruncated: true } : {}),
  }
  browserDialogs.set(tabId, { info, target, session: activeSession, responding: false })
  activeTabOperations.get(tabId)?.onDialog(info.id)
}

async function runBrowserDialogCommand(method, params, signal) {
  const tabId = requireTabId(params.tabId)
  const dialog = browserDialogs.get(tabId)
  const respond = method === 'page.dialogRespond'
  const closed = { tabId, status: 'closed' }
  const isCurrent = () => dialog !== undefined && browserDialogs.get(tabId) === dialog
    && activeDebuggerTargets.get(tabId) === dialog.target && sameBrowserPairing(dialog.session, activeSession)

  if (!isCurrent() || ((respond || params.dialogId !== undefined) && dialog.info.id !== params.dialogId)) return closed
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  const policy = await getDomainFilter()
  signal?.throwIfAborted()
  if (!tab || !isCurrent()) return closed
  requireTabDomainAccess(policy, tab)

  if (dialog.responding) return { tabId, status: 'response_started' }
  if (!respond) return { tabId, status: 'open', dialog: dialog.info }

  const { accept, promptText } = params
  if (typeof accept !== 'boolean' || (dialog.info.type === 'alert' && !accept)) {
    throw new Error('Invalid action for this browser dialog')
  }
  const needsText = dialog.info.type === 'prompt' && accept
  if (needsText ? typeof promptText !== 'string' || promptText.length > MAX_DIALOG_PROMPT_CHARS : promptText !== undefined) {
    throw new Error('Invalid text for this browser dialog')
  }
  dialog.responding = true
  await debuggerCommand(dialog.target, 'Page.handleJavaScriptDialog', { accept, ...(needsText ? { promptText } : {}) })
  if (browserDialogs.get(tabId) === dialog) browserDialogs.delete(tabId)
  return { tabId, status: accept ? 'accepted' : 'dismissed' }
}

function executeBrowserOperation(method, params, signal) {
  if (isBrowserDialogCommand(method)) return runBrowserDialogCommand(method, params, signal)
  const tabId = Number.isSafeInteger(params?.tabId) ? params.tabId : undefined
  if (tabId === undefined) return executeBrowserOperationNow(method, params, signal)

  const pending = browserDialogs.get(tabId)
  if (pending) return Promise.resolve({ blockedByDialog: pending.info.id })

  let reportDialog
  const interrupted = new Promise(resolve => { reportDialog = resolve })
  const previous = tabOperationTails.get(tabId) ?? Promise.resolve()
  const current = previous.then(async () => {
    signal?.throwIfAborted()
    const pending = browserDialogs.get(tabId)
    if (pending) return { blockedByDialog: pending.info.id }

    const controller = new AbortController()
    const operationSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    activeTabOperations.set(tabId, {
      signal: operationSignal,
      onDialog(id) {
        reportDialog({ blockedByDialog: id })
        controller.abort(new Error('A browser dialog interrupted this action'))
      },
    })
    try {
      return await executeBrowserOperationNow(method, params, operationSignal)
    } finally {
      activeTabOperations.delete(tabId)
    }
  })
  // Let DSH ask the user while Chrome finishes the call that opened the dialog.
  // Keep ordinary same-tab operations serialized until that call settles.
  const tail = current.then(() => {}, () => {})
  tabOperationTails.set(tabId, tail)
  void tail.then(() => {
    if (tabOperationTails.get(tabId) === tail) tabOperationTails.delete(tabId)
  })
  return Promise.race([current, interrupted])
}

async function executeBrowserOperationNow(method, params, signal) {
  const policy = await getDomainFilter()
  signal?.throwIfAborted()
  if (!Number.isSafeInteger(params.tabId)) {
    return dispatchBrowserOperation(method, params, signal, policy)
  }
  return withDomainTabAccess(params.tabId, policy, signal, guardedSignal =>
    dispatchBrowserOperation(method, params, guardedSignal, policy), {
    closesTab: method === 'tabs.close',
    allowBlankBefore: method === 'page.navigate' || method === 'tabs.close' || method === 'tabs.activate',
    allowBlankAfter: method === 'tabs.close' || method === 'tabs.activate',
    allowFailedPage: method === 'page.navigate' || method === 'tabs.close',
  })
}

async function dispatchBrowserOperation(method, params, signal, policy) {
  switch (method) {
    case 'page.formReviewPrepare':
    case 'page.formReviewClick':
      return runFormReview(method, params, signal, policy)
    case 'page.sequence': {
      const settings = await getBehaviorSettings()
      const sequence = normalizeSequenceCommand(params, settings.sequenceDelayMs)
      const results = []
      for (let index = 0; index < sequence.steps.length; index++) {
        const step = sequence.steps[index]
        try {
          signal?.throwIfAborted()
          if (index > 0 && sequence.interActionDelayMs > 0) {
            await delay(sequence.interActionDelayMs, signal ?? new AbortController().signal)
          }
          signal?.throwIfAborted()
          const result = await executeBrowserOperationNow(step.method, step.params, signal)
          results.push({ index: index + 1, action: step.action, result })
        } catch (error) {
          if (signal?.aborted) throw error
          return {
            ok: false,
            completedSteps: results.length,
            failedStep: index + 1,
            failedAction: step.action,
            error: error instanceof Error ? error.message : String(error),
            results,
          }
        }
      }
      return { ok: true, completedSteps: results.length, results }
    }
    case 'page.networkCapture':
      return captureNetwork(params, signal, policy)
    case 'page.captureDownload':
      return captureDownload(params, signal, policy)
    case 'page.captureDownloadFinish':
      return finishCaptureDownload(params)
    case 'page.consoleCapture':
      return captureConsole(params, signal)
    case 'page.extract':
      return extractPage(params)
    case 'page.extractPaginatedTable':
      return extractPaginatedTable(params, signal, policy)
    case 'page.focus':
    case 'page.blur': {
      const tabId = requireTabId(params.tabId)
      const selector = requireCssSelector(params.selector)
      return withDebugger(tabId, async target => {
        const nodeId = await querySelectorNode(target, selector)
        if (method === 'page.focus') {
          await debuggerCommand(target, 'DOM.focus', { nodeId })
          const focused = await callNodeFunction(target, nodeId, 'function () { return document.activeElement === this }')
          return { tabId, selector, focused: focused === true }
        }
        const blurred = await callNodeFunction(target, nodeId, 'function () { this.blur(); return document.activeElement !== this }')
        return { tabId, selector, blurred: blurred === true }
      })
    }
    case 'page.selectOption': {
      const tabId = requireTabId(params.tabId)
      const selector = requireCssSelector(params.selector)
      const matchCount = ['value', 'label', 'index'].filter(key => params[key] !== undefined).length
      if (matchCount !== 1) throw new Error('Provide exactly one of value, label, or index')
      if (params.search !== undefined && (typeof params.search !== 'string' || params.search.trim() === ''
        || params.search.length > 200 || /[\u0000-\u001f\u007f]/u.test(params.search))) {
        throw new Error('search must be 1 to 200 characters of single-line text')
      }
      return withDebugger(tabId, async target => {
        const nodeId = await querySelectorNode(target, selector)
        const result = await callNodeFunction(target, nodeId, `function (value, label, index, hasSearch) {
          if (!(this instanceof HTMLSelectElement)) return null
          if (hasSearch) throw new Error('search requires an editable custom combobox')
          const options = Array.from(this.options)
          let matches
          if (index !== undefined && index !== null) {
            if (!Number.isInteger(index) || index < 0 || index >= options.length) throw new Error('Option index is out of range')
            matches = [options[index]]
          } else if (label !== undefined && label !== null) {
            matches = options.filter(option => option.label.trim() === label)
            if (matches.length !== 1) throw new Error('The option label must match exactly one option')
          } else {
            const values = Array.isArray(value) ? value : [value]
            matches = values.map(item => options.find(option => option.value === item)).filter(Boolean)
            if (matches.length !== values.length) throw new Error('One or more option values were not found')
            if (!this.multiple && values.length !== 1) throw new Error('A single-select control accepts one value')
          }
          if (this.multiple) {
            for (const option of options) option.selected = matches.includes(option)
          } else {
            this.selectedIndex = options.indexOf(matches[0])
          }
          this.dispatchEvent(new Event('input', { bubbles: true }))
          this.dispatchEvent(new Event('change', { bubbles: true }))
          return Array.from(this.selectedOptions, option => ({ value: option.value, label: option.label }))
        }`, [params.value ?? null, params.label ?? null, params.index ?? null, params.search !== undefined])
        if (result === null) return selectCustomDropdown(target, nodeId, params, signal)
        return { tabId, selector, selected: result }
      })
    }
    case 'page.uploadFiles': {
      const tabId = requireTabId(params.tabId)
      const selector = requireCssSelector(params.selector)
      const paths = params.paths
      if (!Array.isArray(paths) || paths.length < 1 || paths.length > 10
        || paths.some(path => typeof path !== 'string' || path.length > 4_096
          || /^(?:\\\\|\/\/|\/\\|\\\/)/u.test(path)
          || !(/^[A-Za-z]:[\\/]/u.test(path) || /^\//u.test(path))
          || path.split(/[\\/]/u).some(segment => segment.startsWith('.')))) {
        throw new Error('paths must contain 1 to 10 non-UNC, non-dotfile absolute file paths')
      }
      return withDebugger(tabId, async target => {
        const currentTab = await chrome.tabs.get(tabId)
        requireExpectedOrigin(params.expectedOrigin, currentTab?.url)
        const nodeId = await querySelectorNode(target, selector)
        const metadata = await callNodeFunction(target, nodeId, 'function () { return { tag: this.tagName, type: this.type, multiple: this.multiple === true } }')
        if (metadata?.tag !== 'INPUT' || metadata.type !== 'file') {
          throw new Error('The selected element is not a file input')
        }
        if (paths.length > 1 && metadata.multiple !== true) {
          throw new Error('The file input does not allow multiple files')
        }
        await debuggerCommand(target, 'DOM.setFileInputFiles', { nodeId, files: paths })
        const files = await callNodeFunction(target, nodeId, 'function () { return Array.from(this.files || [], file => ({ name: file.name, size: file.size, type: file.type })) }')
        return { tabId, selector, selectedCount: Array.isArray(files) ? files.length : 0, files }
      })
    }
    case 'page.fetchFile':
      return withUnsafeDownloads(await fetchFileWithTabSession(params, policy))
    case 'page.fetchFileRetry':
      return withUnsafeDownloads(await fetchFileApprovedRetry(params, policy))
    case 'downloads.start':
      return startDownload(params, policy)
    case 'downloads.status':
      return getDownloadStatus(params.downloadId, policy)
    case 'downloads.cancel':
      return cancelOwnedDownload(params.downloadId)
    case 'tabs.list':
      return { tabs: await getTabs(policy) }
    case 'tabs.open': {
      const url = httpUrl(params.url)
      requireDomainAccess(policy, url)
      // A plugin older than this extension sends neither waitForLoad nor
      // timeoutMs. Its open returned the created tab and never reported load
      // state, so keep that shape rather than silently turning every open into
      // a blocking wait.
      const legacyPlugin = params.waitForLoad === undefined && params.timeoutMs === undefined
      const waitForLoad = params.waitForLoad !== false
      const timeoutMs = legacyPlugin
        ? NAVIGATION_TIMEOUT_MS
        : params.timeoutMs === undefined ? TABS_OPEN_TIMEOUT_MS : params.timeoutMs
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > NAVIGATION_TIMEOUT_MS) {
        throw new Error('timeoutMs must be an integer between 1 and ' + String(NAVIGATION_TIMEOUT_MS))
      }
      // Site access must see where the new tab lands before it is reported, so
      // it cannot return before the load. Refuse before any tab is created.
      if (policy.mode !== 'off' && !waitForLoad) {
        throw new Error('waitForLoad: false is unavailable while Site access is enabled: tabs open must check where the new tab lands. Omit waitForLoad.')
      }
      const tab = await chrome.tabs.create({ url, active: params.active !== false })
      if (policy.mode !== 'off') {
        // Bounded by the caller's timeout; a timeout or cancellation rejects,
        // so an unchecked destination is never reported as loaded. Cancellation
        // closes the tab too: its destination was never checked. That close is
        // a base-PR security trade-off and applies to a legacy caller as well.
        // It is a deliberate deviation from pre-PR behaviour, which left the
        // denied tab open; the error text for a closed or failed wait also
        // differs now, so this branch is not a byte-for-byte reproduction.
        let finalTab
        try {
          finalTab = await navigateTabAndWait(tab.id, url, signal, true, timeoutMs)
          // A failed navigation shows Chrome's error document, which is not an
          // http(s) destination; say the load failed rather than letting the
          // domain filter report it as a blocked site.
          if (isFailedPage(finalTab)) {
            throw new Error('The opened page failed to load: Chrome showed its error page instead of ' + url + '.')
          }
          requireTabDomainAccess(policy, finalTab)
        } catch (error) {
          // A tab whose destination is denied or was never checked must not be
          // left open on a page the agent cannot see. If closing it fails, say
          // so: tabs list hides it and tabs close refuses a denied URL, so only
          // the user can close it.
          if (await closeTabIfOpen(tab.id)) throw error
          throw new Error(`${error?.message ?? String(error)}. The tab it opened (tabId ${tab.id}) could not be closed and is still open; ask the user to close it in Chrome.`, { cause: error })
        }
        // A legacy plugin does not read a loaded field; keep its old shape.
        // The url fallback is the requested URL where the pre-PR extension
        // returned the empty string a loading tab reports. The old plugin
        // forwarded the whole reply to the model, so that value was visible;
        // it is more informative now and no caller branches on it.
        if (legacyPlugin) return { tabId: tab.id, url: finalTab.url || url, title: finalTab.title ?? '' }
        return { tabId: tab.id, url: finalTab.url || url, title: finalTab.title ?? '', loaded: true }
      }
      // A tab still loading reports url '', so fall back to the requested URL.
      if (!waitForLoad || legacyPlugin) {
        // No wait happened, so there is no load state to report. A legacy
        // plugin has no waited field to read, so its old shape is unchanged.
        return legacyPlugin
          ? { tabId: tab.id, url: tab.url || url, title: tab.title ?? '' }
          : { tabId: tab.id, url: tab.url || url, title: tab.title ?? '', waited: false }
      }
      // Without Site access the DSH Web block and the HTTP(S) scheme rule still
      // apply to the tab this call created: one tabs close would refuse is closed.
      // Chrome's error page is a failed load and stays, unless its pending URL is
      // refused. Returns the refusal and whether the close worked, or undefined.
      const closeRefusedTab = async current => {
        if (current === undefined) return undefined
        if (isFailedPage(current) ? failedPageReachable(policy, current) : tabAllowedInList(policy, current)) return undefined
        // A blank or error page's own URL is not the reason; its refused pending URL is.
        const landed = (isBlankTabUrl(current.url) || isFailedPage(current)) && current.pendingUrl ? { url: current.pendingUrl } : current
        let refusal = new Error('Only HTTP and HTTPS pages can be accessed by browser tools.')
        try { requireTabDomainAccess(policy, landed) } catch (error) { refusal = error }
        return { refusal, closed: await closeTabIfOpen(tab.id) }
      }
      const stillOpenNote = `The tab it opened (tabId ${tab.id}) could not be closed and is still open; ask the user to close it in Chrome.`
      let wait
      try {
        wait = await waitForTabLoad(tab.id, timeoutMs, signal)
      } catch (error) {
        const refused = await closeRefusedTab(await chrome.tabs.get(tab.id).catch(() => undefined))
        if (refused?.closed) throw error
        if (refused !== undefined) throw new Error(`${error?.message ?? String(error)}. ${stillOpenNote}`, { cause: error })
        // Without Site access the tab is left open on cancellation; name it so
        // the caller can find or close it.
        throw new Error(`${error?.message ?? String(error)}. The tab it opened (tabId ${tab.id}) is still open.`, { cause: error })
      }
      // A completed load reports the tab as it was at completion; a timeout or
      // removal reports whatever the tab shows now, if it still exists.
      const finalTab = wait.tab ?? await chrome.tabs.get(tab.id).catch(() => undefined)
      const refused = await closeRefusedTab(finalTab)
      if (refused?.closed) throw refused.refusal
      if (refused !== undefined) throw new Error(`${refused.refusal.message} ${stillOpenNote}`, { cause: refused.refusal })
      return {
        tabId: tab.id,
        url: finalTab?.url || url,
        title: finalTab?.title ?? '',
        loaded: wait.loaded,
      }
    }
    case 'tabs.activate': {
      const tabId = requireTabId(params.tabId)
      const beforeTab = await chrome.tabs.get(tabId)
      if (!tabAllowedInList(policy, beforeTab)) requireTabDomainAccess(policy, beforeTab)
      const tab = await chrome.tabs.update(tabId, { active: true })
      if (!tabAllowedInList(policy, tab)) requireTabDomainAccess(policy, tab)
      return { tabId, active: tab.active === true, url: tab.url ?? '' }
    }
    case 'tabs.close': {
      const tabId = requireTabId(params.tabId)
      const tab = await chrome.tabs.get(tabId)
      if (isFailedPage(tab)) requireFailedPageAccess(policy, tab)
      else if (!tabAllowedInList(policy, tab)) requireTabDomainAccess(policy, tab)
      await enableTabDialogEvents(tabId, signal)
      await chrome.tabs.remove(tabId)
      return { tabId, closed: true }
    }
    case 'page.frames': {
      const tabId = requireTabId(params.tabId)
      return listFrames(tabId, policy)
    }
    case 'page.workbookStatus': {
      const tabId = requireTabId(params.tabId)
      const requestedFrameId = params.frameId === undefined ? undefined : requireFrameId(params.frameId)
      const workbook = await resolveWorkbookFrame(tabId, requestedFrameId)
      const state = workbook.state
      return {
        tabId,
        frameId: workbook.frameId,
        provider: state.provider,
        capabilities: {
          canReadStatus: state.recognized === true,
          canNavigate: state.nameBoxReady === true && typeof state.activeSheetName === 'string' && state.editing !== true,
          canConfirmSelection: state.nameBoxReady === true,
        },
        sheet: { activeName: state.activeSheetName ?? null },
        editGuard: state.editGuard ?? null,
        focusedControl: state.focusedControl ?? null,
        editButtons: state.editButtons ?? null,
        nameBox: {
          address: state.address ?? null,
          focused: state.focused === true,
          ready: state.nameBoxReady === true,
        },
      }
    }
    case 'page.workbookNavigate': {
      const tabId = requireTabId(params.tabId)
      const requestedFrameId = params.frameId === undefined ? undefined : requireFrameId(params.frameId)
      const parsedAddress = requireExcelA1Address(params.address)
      if (params.sheetName !== undefined
        && (typeof params.sheetName !== 'string' || params.sheetName.length < 1 || params.sheetName.length > 31)) {
        throw new Error('sheetName must be a non-empty Excel sheet name of at most 31 characters')
      }
      const requestedSheetName = params.sheetName
      const tab = await chrome.tabs.get(tabId)
      if (tab.active !== true) throw new Error('Activate the target workbook tab before navigating')
      return withDebugger(tabId, async target => {
        signal?.throwIfAborted()
        const workbook = await resolveWorkbookFrame(tabId, requestedFrameId)
        const frameId = workbook.frameId
        let expectedSheetName = workbook.state.activeSheetName
        if (typeof expectedSheetName !== 'string' || expectedSheetName === '') {
          throw new Error('The active sheet name is unavailable')
        }
        if (requestedSheetName !== undefined) {
          if (requestedSheetName.toLowerCase() !== expectedSheetName.toLowerCase()) {
            throw new Error('The requested sheet does not match the active Excel sheet; sheet switching is not supported')
          }
          expectedSheetName = requestedSheetName
        }

        let state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
        requireWorkbookNavigationReady(state)
        if (!sameExcelSheetName(state.activeSheetName, expectedSheetName)) {
          throw new Error('The active sheet changed before navigation could start')
        }
        if (state.editing === true) {
          throw workbookNavigationEditError(state)
        }
        const initialAddress = state.address
        if (typeof initialAddress !== 'string' || initialAddress === '') {
          throw new Error('The current workbook selection is unavailable in the name box')
        }

        if (workbook.state.provider === 'google-sheets') {
          const preflight = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload,
            ['locate', expectedSheetName, initialAddress], 'MAIN')
          requireWorkbookNavigationReady(preflight)
          const point = preflight.nameBoxPoint
          if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
            throw new Error('The Google Sheets name box has no clickable point')
          }
          signal?.throwIfAborted()
          await dispatchClickAt(target, tabId, point.x, point.y)
          state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
        } else {
          state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload,
            ['focus', expectedSheetName, initialAddress], 'MAIN')
        }
        requireWorkbookNavigationFocused(state, expectedSheetName)
        if (state.address !== initialAddress) {
          throw new Error('The workbook selection changed before the name box was focused')
        }

        signal?.throwIfAborted()
        await pressKey(target, { key: 'a', code: 'KeyA', virtualKey: 65, modifiers: 2 })
        state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
        requireWorkbookNavigationFocused(state, expectedSheetName)
        if (state.address !== initialAddress) {
          throw new Error('The workbook name box changed before address entry; Enter was not pressed')
        }
        if (state.selectionRangeAvailable === true
          && (state.selectionStart !== 0 || state.selectionEnd !== initialAddress.length)) {
          throw new Error('Ctrl+A did not select the complete workbook name-box value; Enter was not pressed')
        }
        let typedPrefix = ''
        let previousCharacter = ''
        for (const character of parsedAddress.address) {
          signal?.throwIfAborted()
          state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
          requireWorkbookNavigationFocused(state, expectedSheetName)
          if (state.address !== (typedPrefix === '' ? initialAddress : typedPrefix)) {
            throw new Error('The workbook name box changed during navigation; Enter was not pressed')
          }
          await typeCharacter(target, character, previousCharacter, 0, FAST_TYPE_SETTINGS, signal)
          typedPrefix += character
          previousCharacter = character
          state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
          requireWorkbookNavigationFocused(state, expectedSheetName)
          if (state.address !== typedPrefix) {
            throw new Error('The workbook name box lost the requested address during entry; Enter was not pressed')
          }
        }

        signal?.throwIfAborted()
        state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
        requireWorkbookNavigationFocused(state, expectedSheetName)
        if (state.address !== parsedAddress.address) {
          throw new Error('The workbook name box does not contain the requested address; Enter was not pressed')
        }
        await pressKey(target, KEYS.Enter)
        return settleWorkbookNavigation(tabId, frameId, expectedSheetName, parsedAddress, signal)
      })
    }
    case 'page.workbookValues': {
      const tabId = requireTabId(params.tabId)
      const frameId = requireFrameId(params.frameId)
      if (params.address !== undefined && typeof params.address !== 'string') {
        throw new Error('address must be an A1 cell or rectangle string')
      }
      if (params.sheetName !== undefined && typeof params.sheetName !== 'string') {
        throw new Error('sheetName must be a string')
      }
      const frame = await chrome.webNavigation.getFrame({ tabId, frameId })
      if (params.expectedOrigin !== undefined) {
        const currentTab = await chrome.tabs.get(tabId)
        requireExpectedOrigin(params.expectedOrigin, currentTab?.url)
      }
      if (frameId === 0 && isGoogleSheetsUrl(frame?.url)) {
        throw new Error('Google Sheets supports workbook status and navigation. Workbook range reads are currently available only for Excel Online.')
      }
      if (!isExcelAppFrameUrl(frame?.url)) throw new Error('The requested frame is not an Excel Online workbook frame')
      signal?.throwIfAborted()
      const payload = await runInFrame(tabId, frameId, frameWorkbookValuesPayload,
        [MAX_WORKBOOK_CELLS, MAX_WORKBOOK_RESULT_CHARS, params.address ?? null, params.sheetName ?? null], 'MAIN')
      if (!isRecord(payload)) throw new Error('The frame returned no workbook data')
      if (typeof payload.error === 'string') throw new Error(PAGE_ERROR_PREFIX + payload.error)
      return { tabId, frameId, ...payload }
    }
    case 'page.elementWatch': {
      const tabId = requireTabId(params.tabId)
      const frameId = requireFrameId(params.frameId)
      const action = params.action ?? 'read'
      if (!['start', 'stop', 'read'].includes(action)) throw new Error('elementWatch action must be start, stop, or read')
      let selector = params.selector
      let labelSelector = typeof params.labelSelector === 'string' && params.labelSelector !== ''
        ? params.labelSelector
        : null
      if (params.preset === 'excel-online') {
        // Excel for the web: watch the formula bar content, labelled by the name box address.
        selector = selector ?? '#formulaBarTextDivId_textElement'
        labelSelector = labelSelector ?? '#FormulaBar-NameBox-input'
      }
      if (action === 'start') requireCssSelector(selector, 'The watch selector')
      if (labelSelector !== null) requireCssSelector(labelSelector, 'The label selector')
      const watchId = params.watchId
      if (watchId !== undefined && (typeof watchId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(watchId))) {
        throw new Error('watchId must be 1 to 64 letters, numbers, underscores, or hyphens, starting with a letter or number')
      }
      const payload = await runInFrame(tabId, frameId, frameElementWatchPayload, [{
        action,
        watchId: watchId ?? null,
        selector: action === 'start' ? selector : null,
        labelSelector: action === 'start' ? labelSelector : null,
        clear: params.clear === true,
      }])
      if (!isRecord(payload)) throw new Error('The frame returned no element watch result')
      if (typeof payload.error === 'string') throw new Error(PAGE_ERROR_PREFIX + payload.error)
      return { tabId, frameId, action, ...(watchId === undefined ? {} : { watchId }), ...payload }
    }
    case 'page.workbookProbe': {
      const tabId = requireTabId(params.tabId)
      const frameId = requireFrameId(params.frameId)
      const payload = await runInFrame(tabId, frameId, frameWorkbookProbePayload, [], 'MAIN')
      if (!isRecord(payload)) throw new Error('The frame returned no workbook API probe')
      return { tabId, frameId, ...payload }
    }
    case 'page.workbookFile': {
      const tabId = requireTabId(params.tabId)
      const frameId = requireFrameId(params.frameId)
      return fetchWorkbookFile(tabId, frameId, policy, signal, params.expectedOrigin)
    }
    case 'page.navigate': {
      const tabId = requireTabId(params.tabId)
      const url = httpUrl(params.url)
      requireDomainAccess(policy, url)
      const currentTab = await chrome.tabs.get(tabId)
      const wasBlank = isBlankTabUrl(currentTab?.url)
      if (!wasBlank) {
        await enableTabDialogEvents(tabId, signal)
      }
      const tab = await navigateTabAndWait(tabId, url, signal)
      // Report the failed load as such. With Site access on, letting the
      // domain filter see the error document would turn a network failure into
      // a blocked-destination error and invite a settings change.
      if (isFailedPage(tab)) {
        throw new Error('The navigation failed: Chrome showed its error page instead of loading ' + url + '. The tab still shows that error page.')
      }
      requireTabDomainAccess(policy, tab)
      if (wasBlank) {
        await enableTabDialogEvents(tabId, signal)
      }
      return { tabId, url: tab.url ?? url, title: tab.title ?? '', loaded: true }
    }
    case 'page.back':
    case 'page.forward':
    case 'page.reload': {
      const tabId = requireTabId(params.tabId)
      const action = method === 'page.back' ? 'back' : method === 'page.forward' ? 'forward' : 'reload'
      await enableTabDialogEvents(tabId, signal)
      const { tab, navigationObserved, navigationMethod } = await historyTabAndWait(tabId, action, signal, policy)
      requireTabDomainAccess(policy, tab)
      return {
        tabId,
        action,
        navigated: navigationObserved,
        via: navigationMethod,
        url: tab.url ?? '',
        title: tab.title ?? '',
        loaded: tab.status === 'complete',
      }
    }
    case 'page.wait': {
      const tabId = requireTabId(params.tabId)
      const durationMs = params.durationMs
      if (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > MAX_EXPLICIT_WAIT_MS) {
        throw new Error('durationMs must be an integer between 0 and ' + String(MAX_EXPLICIT_WAIT_MS))
      }
      await delay(durationMs, signal ?? new AbortController().signal)
      return { tabId, waitedMs: durationMs }
    }
    case 'page.waitForElement': {
      const tabId = requireTabId(params.tabId)
      const selector = requireCssSelector(params.selector, 'A non-empty CSS selector')
      const state = params.state ?? 'visible'
      const timeoutMs = params.timeoutMs ?? DEFAULT_ELEMENT_WAIT_TIMEOUT_MS
      const pollIntervalMs = params.pollIntervalMs ?? DEFAULT_ELEMENT_WAIT_POLL_INTERVAL_MS
      if (!['visible', 'hidden', 'attached', 'detached'].includes(state)) {
        throw new Error('state must be visible, hidden, attached, or detached')
      }
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_ELEMENT_WAIT_TIMEOUT_MS) {
        throw new Error('timeoutMs must be an integer between 1 and ' + String(MAX_ELEMENT_WAIT_TIMEOUT_MS))
      }
      if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < MIN_ELEMENT_WAIT_POLL_INTERVAL_MS
        || pollIntervalMs > MAX_ELEMENT_WAIT_POLL_INTERVAL_MS) {
        throw new Error('pollIntervalMs must be an integer between ' + String(MIN_ELEMENT_WAIT_POLL_INTERVAL_MS)
          + ' and ' + String(MAX_ELEMENT_WAIT_POLL_INTERVAL_MS))
      }
      const expression = `(() => {
        const element = document.querySelector(${JSON.stringify(selector)})
        if (element === null) return { exists: false, visible: false }
        const style = getComputedStyle(element)
        const rect = element.getBoundingClientRect()
        const visible = style.display !== 'none' && style.visibility !== 'hidden'
          && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0
          && element.getClientRects().length > 0
        return { exists: true, visible, tag: element.tagName.toLowerCase(),
          text: (element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 300),
          bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height } }
      })()`
      const startedAt = Date.now()
      return withDebugger(tabId, async target => {
        while (true) {
          signal?.throwIfAborted()
          const response = await debuggerCommand(target, 'Runtime.evaluate', {
            expression,
            returnByValue: true,
          })
          if (response.exceptionDetails !== undefined) {
            const detail = response.exceptionDetails.exception?.description
              ?? response.exceptionDetails.text
              ?? 'The page element query failed'
            throw new Error(PAGE_ERROR_PREFIX + String(detail))
          }
          const element = response.result?.value
          if (!isRecord(element)) throw new Error('Chrome returned no element state')
          const matched = state === 'attached' ? element.exists === true
            : state === 'detached' ? element.exists !== true
              : state === 'visible' ? element.visible === true
                : element.visible !== true
          if (matched) {
            if (element.visible === true) debuggerTargetsNeedingFreshCoordinates.delete(target)
            return { tabId, selector, state, found: true, waitedMs: Date.now() - startedAt, element }
          }
          const remainingMs = timeoutMs - (Date.now() - startedAt)
          if (remainingMs <= 0) throw new Error('Timed out waiting for selector to become ' + state)
          await delay(Math.min(pollIntervalMs, remainingMs), signal ?? new AbortController().signal)
        }
      })
    }
    case 'page.waitForChange': {
      const tabId = requireTabId(params.tabId)
      const { action = 'wait', watchId, afterChange = 0, mode = 'text', attribute, expectedText } = params
      if (!['arm', 'wait', 'stop'].includes(action)) throw new Error('action must be arm, wait, or stop')
      if (watchId !== undefined && (typeof watchId !== 'string' || !/^[a-f0-9-]{36}$/u.test(watchId))) {
        throw new Error('watchId must be an ID returned by arm')
      }
      if (action === 'arm' && watchId !== undefined) throw new Error('arm does not accept watchId')
      if (action === 'stop' && watchId === undefined) throw new Error('stop requires watchId')
      if (watchId !== undefined && [params.selector, params.mode, attribute].some(value => value !== undefined)) {
        throw new Error('The watchId already identifies the selector, mode, and attribute')
      }
      if (params.afterChange !== undefined && (action !== 'wait' || watchId === undefined
        || !Number.isSafeInteger(afterChange) || afterChange < 0)) {
        throw new Error('afterChange requires an armed watch and a nonnegative integer')
      }
      if (action !== 'wait' && (expectedText !== undefined || params.timeoutMs !== undefined)) {
        throw new Error('expectedText and timeoutMs apply to wait')
      }
      const selector = watchId === undefined ? requireCssSelector(params.selector) : undefined
      const watchLifetimeMs = 600_000
      const timeoutMs = params.timeoutMs ?? watchLifetimeMs
      const maxChars = 10_000
      if (!['text', 'value', 'attribute'].includes(mode)) {
        throw new Error('mode must be text, value, or attribute')
      }
      if (mode === 'attribute') {
        if (typeof attribute !== 'string' || !/^[^\s]+$/u.test(attribute) || attribute.length > 256) {
          throw new Error('attribute must be a non-empty attribute name of at most 256 characters')
        }
      } else if (attribute !== undefined) {
        throw new Error('attribute requires attribute mode')
      }
      if (expectedText !== undefined && (typeof expectedText !== 'string' || expectedText.length > maxChars)) {
        throw new Error('expectedText must be a string of at most ' + String(maxChars) + ' characters')
      }
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > watchLifetimeMs) {
        throw new Error('timeoutMs must be an integer between 1 and ' + String(watchLifetimeMs))
      }
      const query = Object.fromEntries(Object.entries({
        action, watchId, afterChange, selector, mode, attribute, expectedText, maxChars, watchLifetimeMs,
      }).filter(([, value]) => value !== undefined))
      if (action === 'arm' || action === 'stop') {
        if (action === 'arm') query.watchId = crypto.randomUUID()
        const result = await runInFrame(tabId, 0, elementChangePayload, [query])
        if (result?.error !== undefined) throw new Error(result.error)
        if (result === undefined) throw new Error('Chrome returned no element watch result')
        return { tabId, ...result }
      }
      const startedAt = Date.now()
      const deadline = startedAt + timeoutMs
      const waitSignal = signal ?? new AbortController().signal
      let documentId
      let previousValue
      do {
        waitSignal.throwIfAborted()
        const target = documentId === undefined ? { tabId, frameIds: [0] } : { tabId, documentIds: [documentId] }
        const [sample] = await chrome.scripting.executeScript({
          target,
          func: elementChangePayload,
          args: [query],
        })
        waitSignal.throwIfAborted()
        if (sample?.documentId === undefined || sample.result === undefined) {
          throw new Error('Chrome returned no element change sample')
        }
        documentId = sample.documentId
        const { value, error, change, missedChanges } = sample.result
        if (error !== undefined) throw new Error(error)
        const waitedMs = Date.now() - startedAt
        if (waitedMs >= timeoutMs) break
        if (change !== undefined) {
          return { tabId, watchId, changed: true, ...change, missedChanges, waitedMs }
        }
        if (watchId === undefined && value !== undefined) {
          if (previousValue === undefined) {
            previousValue = value
          } else if (value !== previousValue && (expectedText === undefined || value === expectedText)) {
            return { tabId, selector, mode, changed: true, previousValue, value, waitedMs }
          }
        }
        await delay(Math.max(0, Math.min(DEFAULT_ELEMENT_WAIT_POLL_INTERVAL_MS, deadline - Date.now())), waitSignal)
      } while (Date.now() < deadline)
      throw new Error('Timed out waiting for the selected element to change')
    }
    case 'page.elementNotes':
      return readElementNotes(params, policy)
    case 'page.poiList':
      return readPois(params, policy)
    case 'page.poiClick':
      return clickSavedPoi(params)
    case 'page.clipboardRead': {
      await requireClipboardAccess()
      const response = await readClipboardFromActiveTab(policy, signal)
      let text = typeof response.text === 'string' ? response.text : ''
      const totalChars = typeof response.totalChars === 'number' ? response.totalChars : text.length
      const truncated = totalChars > MAX_CLIPBOARD_TEXT_CHARS
      if (truncated) text = text.slice(0, MAX_CLIPBOARD_TEXT_CHARS)
      return { text, totalChars, truncated }
    }
    case 'page.clipboardWrite': {
      const text = requireClipboardText(params.text)
      await clipboardOperation('write', text)
      return { written: true, chars: text.length }
    }
    case 'page.paste': {
      const tabId = requireTabId(params.tabId)
      const text = requireClipboardText(params.text)
      if (params.selector !== undefined) requireCssSelector(params.selector, 'The paste CSS selector')
      // Preload: decide the clipboard path up front. When clipboard access is
      // disabled in Settings, skip the clipboard entirely and hyper-type.
      const clipboardEnabled = await clipboardAccessAllowed()
      let clipboardError
      if (clipboardEnabled) {
        try {
          await clipboardOperation('write', text)
        } catch (error) {
          clipboardError = error instanceof Error ? error.message : String(error)
        }
      } else {
        clipboardError = 'disabled'
      }
      return withDebugger(tabId, async target => {
        const focusTarget = async () => {
          if (params.selector !== undefined) {
            const nodeId = await querySelectorNode(target, params.selector)
            await debuggerCommand(target, 'DOM.focus', { nodeId })
          }
        }
        const resultBase = { tabId, chars: text.length, ...(params.selector !== undefined ? { selector: params.selector } : {}) }
        // Try the real Ctrl+V when the clipboard write succeeded; verify by reading the field back.
        if (clipboardEnabled && clipboardError === undefined) {
          await focusTarget()
          const chord = parseKeyChord('Control+V')
          if (chord === undefined) throw new Error('Could not build the paste key chord')
          await pressKey(target, chord)
          const after = await readFieldText(target, params.selector)
          if (fieldTextOf(after).includes(text)) {
            return { ...resultBase, pasted: true, hyper: false, verified: true }
          }
          clipboardError = 'paste did not change the field'
        }
        // Hyper fallback: type the preloaded text as fast as possible (per-keystroke),
        // then verify the written text and retry once after clearing on mismatch.
        await focusTarget()
        await typeFastIntoTarget(target, text, signal)
        let verified = fieldTextOf(await readFieldText(target, params.selector)).includes(text)
        if (!verified) {
          await clearField(target, params.selector)
          await focusTarget()
          await typeFastIntoTarget(target, text, signal)
          verified = fieldTextOf(await readFieldText(target, params.selector)).includes(text)
        }
        return {
          ...resultBase,
          pasted: false,
          hyper: true,
          verified,
          clipboard: clipboardError === 'disabled' ? 'disabled' : 'failed',
          ...(clipboardError !== 'disabled' ? { clipboardError } : {}),
        }
      })
    }
    case 'page.typeFast': {
      const tabId = requireTabId(params.tabId)
      if (typeof params.text !== 'string' || params.text.length === 0 || params.text.length > MAX_CLIPBOARD_TEXT_CHARS) {
        throw new Error('Text must be a non-empty string of at most ' + String(MAX_CLIPBOARD_TEXT_CHARS) + ' characters')
      }
      if (params.selector !== undefined) requireCssSelector(params.selector, 'The type_fast CSS selector')
      return withDebugger(tabId, async target => {
        if (params.selector !== undefined) {
          const nodeId = await querySelectorNode(target, params.selector)
          await debuggerCommand(target, 'DOM.focus', { nodeId })
        }
        await typeFastIntoTarget(target, params.text, signal)
        return { tabId, typedCharacters: params.text.length, hyper: true, ...(params.selector !== undefined ? { selector: params.selector } : {}) }
      })
    }
    case 'page.snapshot': {
      const tabId = requireTabId(params.tabId)
      const maxChars = Number.isInteger(params.maxChars)
        ? Math.max(1, Math.min(MAX_SNAPSHOT_CHARS, params.maxChars))
        : 20_000
      if (params.frameId !== undefined) {
        const frameId = requireFrameId(params.frameId)
        const payload = await runInFrame(tabId, frameId, frameSnapshotPayload, [maxChars])
        return {
          tabId,
          frameId,
          ...(isRecord(payload)
            ? payload
            : { title: '', url: '', text: '', links: [], grid: { cellCount: 0, cells: [], canvasCount: 0, gridRoleCount: 0 } }),
        }
      }
      const expression = "(() => ({title: document.title, url: location.href, text: (document.body?.innerText ?? '').slice(0, "
        + String(maxChars)
        + "), links: Array.from(document.querySelectorAll('a[href]')).slice(0, 100).map(link => ({text: (link.innerText || link.getAttribute('aria-label') || '').trim().slice(0, 240), url: link.href}))}))()"
      return withDebugger(tabId, async target => {
        const response = await debuggerCommand(target, 'Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        })
        if (response.exceptionDetails !== undefined) throw new Error('The page snapshot could not be read')
        return response.result?.value ?? { title: '', url: '', text: '', links: [] }
      })
    }
    case 'page.find': {
      const tabId = requireTabId(params.tabId)
      if (typeof params.query !== 'string' || params.query.trim() === ''
        || params.query.length > MAX_FIND_QUERY_CHARS) {
        throw new Error('Find query must be non-empty and at most ' + String(MAX_FIND_QUERY_CHARS) + ' characters')
      }
      const strategy = params.strategy ?? 'css'
      if (strategy !== 'css' && strategy !== 'xpath') throw new Error('Find strategy must be css or xpath')
      const limit = Number.isInteger(params.limit)
        ? Math.max(1, Math.min(MAX_FIND_RESULTS, params.limit))
        : 20
      const queryLiteral = JSON.stringify(params.query)
      const expression = `(() => {
        const query = ${queryLiteral}
        let matches
        if (${JSON.stringify(strategy)} === 'xpath') {
          const result = document.evaluate(query, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
          matches = []
          for (let i = 0; i < result.snapshotLength; i++) {
            const node = result.snapshotItem(i)
            if (node instanceof Element) matches.push(node)
          }
        } else {
          matches = Array.from(document.querySelectorAll(query))
        }
        const candidates = matches.slice(0, ${String(limit)}).map((element, index) => {
          const rect = element.getBoundingClientRect()
          const style = getComputedStyle(element)
          const visible = style.display !== 'none' && style.visibility !== 'hidden'
            && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0
            && element.getClientRects().length > 0
          const inViewport = visible && rect.right > 0 && rect.bottom > 0
            && rect.left < window.innerWidth && rect.top < window.innerHeight
          const x = rect.left + rect.width / 2
          const y = rect.top + rect.height / 2
          const hit = inViewport ? document.elementFromPoint(x, y) : null
          const href = element instanceof HTMLAnchorElement || element instanceof HTMLAreaElement
            ? element.href : element.getAttribute('href')
          const text = (element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim()
          return {
            index,
            tag: element.tagName.toLowerCase(),
            role: element.getAttribute('role'),
            text: text.slice(0, ${String(MAX_FIND_TEXT_CHARS)}),
            href: typeof href === 'string' ? href.slice(0, ${String(MAX_FIND_HREF_CHARS)}) : null,
            ariaLabel: element.getAttribute('aria-label'),
            visible,
            inViewport,
            enabled: element.disabled !== true && !element.matches(':disabled')
              && element.getAttribute('aria-disabled')?.toLowerCase() !== 'true',
            bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
            center: { x, y },
            centerHit: hit === element || (hit !== null && element.contains(hit)),
          }
        })
        return { strategy: ${JSON.stringify(strategy)}, matchCount: matches.length,
          truncated: matches.length > candidates.length, candidates }
      })()`
      return withDebugger(tabId, async target => {
        const response = await debuggerCommand(target, 'Runtime.evaluate', {
          expression,
          returnByValue: true,
        })
        if (response.exceptionDetails !== undefined) {
          const detail = response.exceptionDetails.exception?.description
            ?? response.exceptionDetails.text
            ?? 'The page query could not be evaluated'
          throw new Error(PAGE_ERROR_PREFIX + String(detail))
        }
        if (!isRecord(response.result?.value)) throw new Error('Chrome returned no element matches')
        if (Array.isArray(response.result.value.candidates) && response.result.value.candidates.length > 0) {
          debuggerTargetsNeedingFreshCoordinates.delete(target)
        }
        return { tabId, ...response.result.value }
      })
    }
    case 'page.html': {
      const tabId = requireTabId(params.tabId)
      const maxChars = Number.isInteger(params.maxChars)
        ? Math.max(1, Math.min(MAX_HTML_CHARS, params.maxChars))
        : 50_000
      if (params.selector !== undefined) requireCssSelector(params.selector)
      if (params.frameId !== undefined) {
        const frameId = requireFrameId(params.frameId)
        const payload = await runInFrame(tabId, frameId, frameHtmlPayload, [params.selector ?? null, maxChars])
        return { tabId, frameId, ...(isRecord(payload) ? payload : {}), source: 'live-dom' }
      }
      return withDebugger(tabId, async target => {
        const nodeId = params.selector === undefined
          ? await rootNodeId(target)
          : await querySelectorNode(target, params.selector)
        const result = await debuggerCommand(target, 'DOM.getOuterHTML', { nodeId })
        if (typeof result.outerHTML !== 'string') throw new Error('Chrome returned no HTML')
        return {
          tabId,
          html: result.outerHTML.slice(0, maxChars),
          totalChars: result.outerHTML.length,
          truncated: result.outerHTML.length > maxChars,
          source: 'live-dom',
        }
      })
    }
    case 'page.evaluate': {
      const tabId = requireTabId(params.tabId)
      if (typeof params.expression !== 'string' || params.expression.trim() === ''
        || params.expression.length > MAX_EVALUATION_CHARS) {
        throw new Error('JavaScript expression must be non-empty and at most ' + String(MAX_EVALUATION_CHARS) + ' characters')
      }
      const timeoutMs = Number.isInteger(params.timeoutMs)
        ? Math.max(1, Math.min(MAX_EVALUATION_TIMEOUT_MS, params.timeoutMs))
        : DEFAULT_EVALUATION_TIMEOUT_MS
      const maxChars = Number.isInteger(params.maxChars)
        ? Math.max(1, Math.min(MAX_EVALUATION_RESULT_CHARS, params.maxChars))
        : DEFAULT_EVALUATION_RESULT_CHARS
      if (params.frameId !== undefined) {
        const frameId = requireFrameId(params.frameId)
        if (params.expectedOrigin !== undefined) {
          const effectiveUrl = await resolveEffectiveFrameUrl(tabId, frameId)
          requireExpectedOrigin(params.expectedOrigin, effectiveUrl)
        }
        const payload = await evaluateInFrame(tabId, frameId, params.expression, maxChars)
        return { tabId, frameId, ...payload }
      }
      return withDebugger(tabId, async target => {
        const currentTab = await chrome.tabs.get(tabId)
        requireExpectedOrigin(params.expectedOrigin, currentTab?.url)
        if (params.expectedOrigin !== undefined) {
          const originCheck = await debuggerCommand(target, 'Runtime.evaluate', {
            expression: 'location.origin',
            returnByValue: true,
          })
          if (typeof originCheck?.result?.value === 'string') {
            requireExpectedOrigin(params.expectedOrigin, originCheck.result.value)
          }
        }
        const response = await debuggerCommand(target, 'Runtime.evaluate', {
          expression: params.expression,
          returnByValue: true,
          awaitPromise: true,
          timeout: timeoutMs,
        })
        if (response.exceptionDetails !== undefined) {
          const detail = response.exceptionDetails.exception?.description
            ?? response.exceptionDetails.text
            ?? 'JavaScript evaluation failed'
          throw new Error(PAGE_ERROR_PREFIX + String(detail))
        }
        const remote = response.result ?? {}
        if (remote.value !== undefined) {
          return { tabId, type: remote.type ?? typeof remote.value, ...sanitizeEvaluationValue(remote.value, { maxChars }) }
        }
        if (remote.unserializableValue !== undefined) {
          return { tabId, type: remote.type ?? 'undefined', value: remote.unserializableValue }
        }
        if (remote.description !== undefined) {
          return { tabId, type: remote.type ?? 'object', description: remote.description }
        }
        return { tabId, type: remote.type ?? 'undefined', undefined: true }
      })
    }
    case 'page.source': {
      const tabId = requireTabId(params.tabId)
      const maxChars = Number.isInteger(params.maxChars)
        ? Math.max(1, Math.min(MAX_SOURCE_CHARS, params.maxChars))
        : 50_000
      return withDebugger(tabId, async target => {
        await debuggerCommand(target, 'Page.enable').catch(() => {})
        const tree = await debuggerCommand(target, 'Page.getResourceTree')
        const frame = tree.frameTree?.frame
        if (!isRecord(frame) || typeof frame.id !== 'string' || typeof frame.url !== 'string') {
          throw new Error('The page resource tree is unavailable')
        }
        let content
        try {
          content = await debuggerCommand(target, 'Page.getResourceContent', { frameId: frame.id, url: frame.url })
        } catch {
          throw new Error('Chrome no longer retains the original main-document content for this tab')
        }
        if (!isRecord(content) || typeof content.content !== 'string') {
          throw new Error('Chrome returned no original source content')
        }
        const text = content.base64Encoded === true ? decodeBase64Utf8(content.content) : content.content
        return {
          tabId,
          url: frame.url,
          source: text.slice(0, maxChars),
          totalChars: text.length,
          truncated: text.length > maxChars,
          base64Encoded: content.base64Encoded === true,
        }
      })
    }
    case 'page.scroll':
    case 'page.scrollTarget': {
      const tabId = requireTabId(params.tabId)
      const mode = validateScrollParams(params)
      const deltaX = params.deltaX ?? 0
      const deltaY = params.deltaY ?? 0
      if (mode === 'xpath' || mode === 'text') {
        return withDebugger(tabId, async target => {
          const resolved = await resolveElementTarget(params, target)
          const info = await targetCommand(() => callNodeFunction(target, resolved.nodeId, SCROLL_TO_VIEW_FUNCTION,
            [], resolved.contextId))
          if (!isRecord(info) || info.visible !== true) {
            throw new Error('The selected element could not be brought into the viewport')
          }
          debuggerTargetsNeedingFreshCoordinates.delete(target)
          return {
            tabId, scrolled: true, ...resolved.result,
            x: (info.left + info.right) / 2,
            y: (info.top + info.bottom) / 2,
            viewportWidth: info.width,
            viewportHeight: info.height,
          }
        })
      }
      if (params.frameId !== undefined || params.containerSelector !== undefined) {
        const frameId = params.frameId ?? 0
        const result = await runInFrame(tabId, frameId, scrollFramePayload, [
          params.selector ?? null, params.containerSelector ?? null, deltaX, deltaY,
        ])
        if (!isRecord(result)) throw new Error('The frame returned no scroll result')
        if (result.error) throw new Error(result.error)
        return { tabId, frameId, ...result }
      }
      return withDebugger(tabId, async target => {
        if (params.selector !== undefined) {
          const nodeId = await querySelectorNode(target, params.selector)
          const info = await callNodeFunction(target, nodeId, SCROLL_TO_VIEW_FUNCTION)
          if (!isRecord(info) || info.visible !== true) {
            throw new Error('The selected element could not be brought into the viewport')
          }
          debuggerTargetsNeedingFreshCoordinates.delete(target)
          return {
            tabId, scrolled: true, selector: params.selector,
            x: (info.left + info.right) / 2,
            y: (info.top + info.bottom) / 2,
            viewportWidth: info.width,
            viewportHeight: info.height,
          }
        }
        const response = await debuggerCommand(target, 'Runtime.evaluate', {
          expression: '(() => { window.scrollBy({ left: ' + String(deltaX)
            + ', top: ' + String(deltaY)
            + ', behavior: "instant" }); return { x: window.scrollX, y: window.scrollY, width: window.innerWidth, height: window.innerHeight } })()',
          returnByValue: true,
        })
        const position = response.result?.value
        if (!isRecord(position)) throw new Error('The page could not be scrolled')
        return { tabId, scrolled: true, ...position }
      })
    }
    case 'page.click': {
      const tabId = requireTabId(params.tabId)
      const mode = requireClickTarget(params)
      return withDebugger(tabId, async target => {
        const clickPoint = await resolveClickPoint(params, mode, target)
        // The press goes to the node chosen above or to nothing: after the
        // cursor animation it is checked again, so a replacement drawn into
        // the same place is never clicked.
        await dispatchClickAt(target, tabId, clickPoint.x, clickPoint.y, clickPoint.beforePress, clickPoint.beforePress)
        return { tabId, clicked: true, ...clickPoint.elementResult, x: clickPoint.x, y: clickPoint.y }
      })
    }
    case 'page.drag': {
      const tabId = requireTabId(params.tabId)
      const traceId = dragTraceByTab.get(tabId)
      const hasSelectors = params.fromSelector !== undefined || params.toSelector !== undefined
      const hasCoordinates = params.fromX !== undefined || params.fromY !== undefined
        || params.toX !== undefined || params.toY !== undefined
      if (hasSelectors === hasCoordinates) {
        throw new Error('Provide both drag selectors or all four drag coordinates')
      }
      const settings = await getBehaviorSettings()
      let durationMs = params.durationMs ?? settings.dragDurationMs
      if (!Number.isSafeInteger(durationMs) || durationMs < MIN_DRAG_DURATION_MS || durationMs > MAX_DRAG_DURATION_MS) {
        throw new Error('durationMs must be an integer between 100 and 2000')
      }
      const animate = true
      return withDebugger(tabId, async target => {
        if (traceId !== undefined) logDragTrace(traceId, 'drag-geometry-start')
        let from
        let to
        if (hasSelectors) {
          if (typeof params.fromSelector !== 'string' || typeof params.toSelector !== 'string') {
            throw new Error('Provide both fromSelector and toSelector')
          }
          requireCssSelector(params.fromSelector, 'The source CSS selector')
          requireCssSelector(params.toSelector, 'The destination CSS selector')
          from = await resolveElementPoint(target, { selector: params.fromSelector })
          to = await resolveElementPoint(target, { selector: params.toSelector })
          const fromViewport = await viewportSize(target)
          if (from.x >= fromViewport.width || from.y >= fromViewport.height) {
            throw new Error('The drag source moved out of view while bringing the destination into view')
          }
          const fromNodeId = await querySelectorNode(target, params.fromSelector)
          const fromHit = await callNodeFunction(target, fromNodeId, CLICK_HIT_TEST_FUNCTION, [from.x, from.y])
          if (fromHit !== true) throw new Error('The drag source is no longer visible at its center point')
          debuggerTargetsNeedingFreshCoordinates.delete(target)
        } else {
          if (debuggerTargetsNeedingFreshCoordinates.has(target)) {
            throw new Error('Chrome changed the page viewport when browser control connected. Take a fresh screenshot or use CSS selectors, then retry.')
          }
          const values = [params.fromX, params.fromY, params.toX, params.toY]
          if (!values.every(Number.isFinite) || values.some(value => value < 0 || value > 10_000)) {
            throw new Error('All drag coordinates must be between 0 and 10000')
          }
          const viewport = await viewportSize(target)
          if (params.fromX >= viewport.width || params.fromY >= viewport.height
            || params.toX >= viewport.width || params.toY >= viewport.height) {
            throw new Error('Drag coordinates must be within the current viewport')
          }
          from = { x: params.fromX, y: params.fromY }
          to = { x: params.toX, y: params.toY }
        }
        const distance = Math.hypot(to.x - from.x, to.y - from.y)
        if (distance < 1) throw new Error('Drag start and end points must be different')
        const steps = Math.max(8, Math.min(40, Math.round(distance / 20)))
        const stepDelayMs = durationMs / steps
        let current = from
        let pressed = false
        try {
          if (animate) {
            if (traceId !== undefined) logDragTrace(traceId, 'cursor-origin-start')
            await visualCursorMove(tabId, from.x, from.y, true)
            if (traceId !== undefined) logDragTrace(traceId, 'cursor-origin-finished')
          }
          await debuggerCommand(target, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: from.x, y: from.y, button: 'none', buttons: 0, modifiers: 0,
          })
          await debuggerCommand(target, 'Input.dispatchMouseEvent', {
            type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1,
            clickCount: 1, modifiers: 0,
          })
          pressed = true
          if (traceId !== undefined) logDragTrace(traceId, 'drag-loop-start', { method: String(steps) + '-steps' })
          const overlayMove = animate
            ? visualCursorMove(tabId, to.x, to.y, true, durationMs).then(() => {
              if (traceId !== undefined) logDragTrace(traceId, 'cursor-target-finished')
            })
            : Promise.resolve()
          if (animate && traceId !== undefined) logDragTrace(traceId, 'cursor-target-start')
          for (let index = 1; index <= steps; index++) {
            signal?.throwIfAborted()
            await delay(stepDelayMs, signal ?? new AbortController().signal)
            const progress = index / steps
            const eased = progress * progress * (3 - 2 * progress)
            current = {
              x: from.x + (to.x - from.x) * eased,
              y: from.y + (to.y - from.y) * eased,
            }
            await debuggerCommand(target, 'Input.dispatchMouseEvent', {
              type: 'mouseMoved', x: current.x, y: current.y,
              button: 'left', buttons: 1, modifiers: 0,
            })
          }
          await debuggerCommand(target, 'Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0,
            clickCount: 1, modifiers: 0,
          })
          pressed = false
          if (traceId !== undefined) logDragTrace(traceId, 'mouse-release-finished')
          await overlayMove
          if (traceId !== undefined) logDragTrace(traceId, 'drag-complete')
          return {
            tabId, dragged: true, from, to, durationMs, steps, animated: animate,
          }
        } finally {
          if (pressed) {
            await debuggerCommand(target, 'Input.dispatchMouseEvent', {
              type: 'mouseReleased', x: current.x, y: current.y, button: 'left', buttons: 0,
              clickCount: 1, modifiers: 0,
            }).catch(() => {})
          }
        }
      })
    }
    case 'page.type': {
      throw new Error('Bulk text insertion (page.type) is not allowed; use page.typeHuman / dsh_browser_type_human so text is entered per keystroke')
    }
    case 'page.typeHuman': {
      const tabId = requireTabId(params.tabId)
      if (typeof params.text !== 'string' || params.text.length === 0 || params.text.length > MAX_HUMAN_TEXT_CHARS) {
        throw new Error('Text must be a non-empty string of at most ' + String(MAX_HUMAN_TEXT_CHARS) + ' characters')
      }
      const settings = await getBehaviorSettings()
      const delayMs = Number.isInteger(params.delayMs)
        ? Math.max(0, Math.min(MAX_TYPE_DELAY_MS, params.delayMs))
        : settings.baseFlightDelayMs
      return withDebugger(tabId, async target => {
        if (params.selector !== undefined) {
          requireCssSelector(params.selector)
          const nodeId = await querySelectorNode(target, params.selector)
          await debuggerCommand(target, 'DOM.focus', { nodeId })
        }
        let prevChar = ''
        for (const char of params.text) {
          signal?.throwIfAborted()
          await typeCharacter(target, char, prevChar, delayMs, settings, signal)
          prevChar = char
        }
        return { tabId, typedCharacters: params.text.length, human: true, delayMs }
      })
    }
    case 'page.mouseMove': {
      const tabId = requireTabId(params.tabId)
      const mode = requireTargetDeclaration(params)
      const hasSelector = mode === 'selector'
      const hasElement = mode !== undefined
      const hasCoordinates = params.x !== undefined || params.y !== undefined
      if (hasElement === hasCoordinates) throw new Error('Provide a selector, xpath, or text, or both x and y mouse coordinates')
      if (hasSelector) requireCssSelector(params.selector)
      if (hasCoordinates && (!Number.isFinite(params.x) || !Number.isFinite(params.y)
        || params.x < 0 || params.y < 0 || params.x > 10000 || params.y > 10000)) {
        throw new Error('Mouse coordinates must be between 0 and 10000')
      }
      const animate = true
      return withDebugger(tabId, async target => {
        let x = params.x
        let y = params.y
        let elementResult = {}
        let nodeId
        let contextId
        if (mode === 'xpath' || mode === 'text') {
          // Same reachability checks as click (pointer events, viewport, hit
          // test); a disabled control can still be hovered for its tooltip.
          const point = await resolveTargetPoint(target, params, mode, { allowDisabled: true })
          ;({ nodeId, contextId, x, y } = point)
          elementResult = point.result
        } else if (hasSelector) {
          const point = await resolveElementPoint(target, { selector: params.selector })
          x = point.x
          y = point.y
          debuggerTargetsNeedingFreshCoordinates.delete(target)
        } else if (debuggerTargetsNeedingFreshCoordinates.has(target)) {
          throw new Error('Chrome changed the page viewport when browser control connected. Take a fresh screenshot or use a CSS selector, then retry.')
        }
        const viewport = await viewportSize(target)
        if (x >= viewport.width || y >= viewport.height) {
          throw new Error('Mouse coordinates are outside the viewport. Scroll the target into view and use current viewport coordinates.')
        }
        if (animate) await visualCursorMove(tabId, x, y, true)
        if (nodeId !== undefined) await requireTargetStillAtPoint(target, nodeId, x, y, contextId)
        await debuggerCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved', x, y, button: 'none', buttons: 0, modifiers: 0,
        })
        return {
          tabId, moved: true, ...elementResult,
          ...(hasSelector ? { selector: params.selector } : {}), x, y, animated: animate,
        }
      })
    }
    case 'page.fill': {
      const tabId = requireTabId(params.tabId)
      const selector = requireCssSelector(params.selector, 'A non-empty CSS selector')
      if (typeof params.text !== 'string' || params.text.length > MAX_HUMAN_TEXT_CHARS) {
        throw new Error('Text must be a string of at most ' + String(MAX_HUMAN_TEXT_CHARS) + ' characters')
      }
      if (/[\r\n\t]/u.test(params.text)) {
        throw new Error('Fill text cannot contain tabs or line breaks; use dsh_browser_type_human when those keystrokes are intended')
      }
      const settings = await getBehaviorSettings()
      const delayMs = Number.isInteger(params.delayMs)
        ? Math.max(0, Math.min(MAX_TYPE_DELAY_MS, params.delayMs))
        : settings.baseFlightDelayMs
      return withDebugger(tabId, async target => {
        const nodeId = await querySelectorNode(target, selector)
        // Focus the field, validate it is editable, and select its current text.
        const prepared = await callNodeFunction(target, nodeId, FILL_PREPARE_FUNCTION)
        if (isRecord(prepared) && prepared.selectAllByKey === true) {
          // Number inputs ignore el.select(); select all with Ctrl+A instead.
          // pressKey dispatches Control itself so the input tracker stays balanced.
          await pressKey(target, { key: 'a', code: 'KeyA', virtualKey: 65, modifiers: 2 })
        }
        // Type the replacement character by character (the selection is replaced
        // as we type), because some fields reject paste-style bulk insertion.
        let prevChar = ''
        for (const char of params.text) {
          signal?.throwIfAborted()
          await typeCharacter(target, char, prevChar, delayMs, settings, signal)
          prevChar = char
        }
        await callNodeFunction(target, nodeId, FILL_CHANGE_FUNCTION)
        return { tabId, filled: true, selector, characters: params.text.length, human: true }
      })
    }
    case 'page.submit': {
      const tabId = requireTabId(params.tabId)
      const selector = requireCssSelector(params.selector, 'A non-empty CSS selector')
      if (params.submitter !== undefined) requireCssSelector(params.submitter, 'The submitter selector')
      return withDebugger(tabId, async target => {
        const objectId = await querySelectorObjectId(target, selector)
        const args = params.submitter === undefined
          ? []
          : [{ objectId: await querySelectorObjectId(target, params.submitter) }]
        const response = await debuggerCommand(target, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: SUBMIT_FUNCTION,
          arguments: args,
          returnByValue: true,
          awaitPromise: true,
        })
        if (response.exceptionDetails !== undefined) {
          throw new Error(PAGE_ERROR_PREFIX + String(response.exceptionDetails.exception?.description
            ?? response.exceptionDetails.text ?? 'The form could not be submitted'))
        }
        const value = isRecord(response.result?.value) ? response.result.value : {}
        return {
          tabId,
          attempted: true,
          valid: value.valid === true,
          validationSkipped: value.validationSkipped === true,
          // requestSubmit() was called; it only submits when the form is valid.
          selector,
        }
      })
    }
    case 'page.keypress': {
      const tabId = requireTabId(params.tabId)
      const key = KEYS[params.key] ?? parseKeyChord(params.key)
      if (key === undefined) {
        throw new Error('The requested key is not supported; use a key name (Enter, Tab, Escape, arrows, Home, End, PageUp, PageDown, Space, letters, digits) or a chord like Ctrl+L, Control+Shift+ArrowRight. Window/tab-closing chords (Alt+F4, Ctrl+W, Cmd+W, Ctrl+Shift+Q) are refused')
      }
      return withDebugger(tabId, async target => {
        await pressKey(target, key)
        return { tabId, key: params.key, pressed: true, modifiers: key.modifiers ?? 0 }
      })
    }
    case 'page.screenshot': {
      const tabId = requireTabId(params.tabId)
      // Hide the cosmetic cursor overlay so it never pollutes captures.
      await sendOverlayControl(tabId, 'DSH_CURSOR_HIDE')
      try {
        return await withDebugger(tabId, async target => {
          const response = await debuggerCommand(target, 'Page.captureScreenshot', {
            format: 'png',
            captureBeyondViewport: false,
          })
          if (typeof response.data !== 'string') throw new Error('Chrome returned no screenshot data')
          debuggerTargetsNeedingFreshCoordinates.delete(target)
          const viewport = await readScreenshotViewport(target)
          return {
            tabId,
            data: response.data,
            mimeType: 'image/png',
            ...(viewport === undefined ? {} : { viewport }),
          }
        })
      } finally {
        await sendOverlayControl(tabId, 'DSH_CURSOR_SHOW')
      }
    }
    default:
      throw new Error('Unsupported Chrome browser operation: ' + method)
  }
}

const SCREENSHOT_VIEWPORT_EXPRESSION = '({ width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio })'

/**
 * Read the CSS-pixel viewport while the debugger is attached, so the plugin can
 * report how screenshot pixels map to click coordinates. Best-effort: never
 * fails the screenshot; undefined when the viewport cannot be read, and the
 * plugin then says the scale is unavailable.
 *
 * The read runs in an isolated world: page scripts there cannot redefine
 * innerWidth, innerHeight, or devicePixelRatio, so a page cannot skew the
 * ratios that later coordinate clicks rely on. innerWidth and innerHeight
 * include the scrollbars, as the captured image does. There is deliberately no
 * Page.getLayoutMetrics fallback: cssLayoutViewport excludes the scrollbars,
 * so its numbers would describe a narrower region than the image.
 */
async function readScreenshotViewport(target) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const contextId = await screenshotIsolatedWorld(target)
      const response = await debuggerCommand(target, 'Runtime.evaluate', {
        expression: SCREENSHOT_VIEWPORT_EXPRESSION,
        contextId,
        returnByValue: true,
      })
      const value = response?.result?.value
      if (!isRecord(value) || !Number.isFinite(value.width) || !Number.isFinite(value.height)) return undefined
      return {
        width: value.width,
        height: value.height,
        ...(Number.isFinite(value.devicePixelRatio) ? { devicePixelRatio: value.devicePixelRatio } : {}),
      }
    } catch {
      // A cached world can outlive its document between the frame-tree read
      // and the evaluation; drop it and build a fresh one once.
      screenshotWorlds.delete(target)
    }
  }
  return undefined
}

/**
 * One isolated world per debugger target and document. A world belongs to one
 * document, so the cache is keyed by the main frame's loaderId and replaced
 * after a navigation; it is dropped with the target object when the debugger
 * detaches. This keeps repeated screenshots from piling up worlds.
 */
const screenshotWorlds = new WeakMap()

async function screenshotIsolatedWorld(target) {
  const tree = await debuggerCommand(target, 'Page.getFrameTree')
  const frame = tree?.frameTree?.frame
  if (typeof frame?.id !== 'string') throw new Error('The page document is unavailable')
  const cached = screenshotWorlds.get(target)
  if (cached !== undefined && typeof frame.loaderId === 'string' && cached.loaderId === frame.loaderId) {
    return cached.contextId
  }
  const world = await debuggerCommand(target, 'Page.createIsolatedWorld', {
    frameId: frame.id,
    worldName: 'dsh-browser-screenshot',
  })
  if (!Number.isInteger(world?.executionContextId)) throw new Error('The page document is unavailable')
  if (typeof frame.loaderId === 'string') {
    screenshotWorlds.set(target, { loaderId: frame.loaderId, contextId: world.executionContextId })
  }
  return world.executionContextId
}

const ALLOWED_WOPI_HOST_SUFFIXES = [
  'officeapps.live.com',
  'sharepoint.com',
  'sharepoint-df.com',
  'office.com',
  'live.com',
  'onedrive.com',
]

function validateWopiEndpointUrl(value, policy) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('The WOPI endpoint URL is invalid')
  }
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('The WOPI endpoint URL is invalid')
  }
  if (url.protocol !== 'https:' || url.hash !== '' || url.username !== '' || url.password !== '') {
    throw new Error('The WOPI endpoint URL must be a clean HTTPS URL without fragments or credentials')
  }
  const hostname = url.hostname.toLowerCase()
  if (!ALLOWED_WOPI_HOST_SUFFIXES.some(suffix => hostname === suffix || hostname.endsWith('.' + suffix))) {
    throw new Error('The WOPI endpoint host is not an allowlisted Microsoft/SharePoint host')
  }
  requireDomainAccess(policy, url.href)
  return url.href
}

async function readResponseBytesCapped(response, maxBytes, signal) {
  signal?.throwIfAborted?.()
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error('The workbook file is larger than the ' + String(maxBytes) + '-byte limit')
  }
  if (typeof response.body?.getReader === 'function') {
    const reader = response.body.getReader()
    const onAbort = () => { void reader.cancel().catch(() => {}) }
    signal?.addEventListener('abort', onAbort, { once: true })
    const chunks = []
    let total = 0
    try {
      while (true) {
        signal?.throwIfAborted?.()
        const { done, value } = await reader.read()
        signal?.throwIfAborted?.()
        if (done) break
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error('The workbook file is larger than the ' + String(maxBytes) + '-byte limit')
        }
        chunks.push(value)
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      reader.releaseLock?.()
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return bytes
  }
  const blob = await response.blob()
  if (blob.size > maxBytes) {
    throw new Error('The workbook file is larger than the ' + String(maxBytes) + '-byte limit')
  }
  return new Uint8Array(await blob.arrayBuffer())
}

async function fetchWorkbookFile(tabId, frameId, policy, signal, expectedOrigin = undefined) {
  if (expectedOrigin !== undefined) {
    const currentTab = await chrome.tabs.get(tabId)
    requireExpectedOrigin(expectedOrigin, currentTab?.url)
  }
  const frame = await chrome.webNavigation?.getFrame?.({ tabId, frameId })
  if (!isExcelAppFrameUrl(frame?.url)) {
    throw new Error('The requested frame is not an Excel Online workbook frame')
  }
  requireDomainAccess(policy, frame.url)
  signal?.throwIfAborted()
  const wopi = await runInFrame(tabId, frameId, frameWopiContextPayload, [])
  if (!isRecord(wopi)) throw new Error('The frame returned no result')
  if (typeof wopi.error === 'string') throw new Error(PAGE_ERROR_PREFIX + wopi.error)
  if (typeof wopi.wopisrc !== 'string' || typeof wopi.token !== 'string') {
    throw new Error('The frame has no WOPI context')
  }
  const safeWopiSrc = validateWopiEndpointUrl(wopi.wopisrc, policy).replace(/\/+$/u, '')
  const baseHeaders = { 'X-Requested-With': 'XMLHttpRequest' }
  if (typeof wopi.usid === 'string' && wopi.usid !== '') baseHeaders['X-UserSessionId'] = wopi.usid
  const attempts = []
  if (typeof wopi.restUrl === 'string' && wopi.restUrl !== '') {
    const safeRestBase = validateWopiEndpointUrl(wopi.restUrl, policy).replace(/\/+$/u, '')
    const safeSheet = encodeURIComponent(String(wopi.sheetName ?? 'Sheet1').replace(/'/gu, ''))
    const sheetPath = "Sheets('" + safeSheet + "')"
    attempts.push({
      kind: 'text',
      url: validateWopiEndpointUrl(safeRestBase + '/' + sheetPath + '/UsedRange/Text', policy),
      headers: { ...baseHeaders, Authorization: 'Bearer ' + wopi.token },
    })
    attempts.push({
      kind: 'text',
      url: validateWopiEndpointUrl(safeRestBase + '/' + sheetPath + '/UsedRange/Text?access_token=' + encodeURIComponent(wopi.token), policy),
      headers: baseHeaders,
    })
  }
  attempts.push({
    kind: 'file',
    url: validateWopiEndpointUrl(safeWopiSrc + '/contents', policy),
    headers: { ...baseHeaders, Authorization: 'Bearer ' + wopi.token },
  })
  attempts.push({
    kind: 'file',
    url: validateWopiEndpointUrl(safeWopiSrc + '/contents?access_token=' + encodeURIComponent(wopi.token), policy),
    headers: baseHeaders,
  })
  let lastFailure = 'failed with status 0'
  for (const attempt of attempts) {
    signal?.throwIfAborted()
    const controller = new AbortController()
    const onAbort = () => controller.abort(signal.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    // 8 s until the headers arrive, then 30 s for the body. Only the caller's
    // abort ends the chain; a timed-out attempt moves on to the next endpoint.
    let timer = setTimeout(() => controller.abort(new Error('request timed out')), 8_000)
    try {
      let response
      try {
        response = await fetch(attempt.url, {
          headers: attempt.headers,
          cache: 'no-store',
          credentials: 'include',
          redirect: 'manual',
          signal: controller.signal,
        })
      } catch (error) {
        signal?.throwIfAborted()
        lastFailure = controller.signal.aborted ? 'timed out' : 'failed: ' + (error instanceof Error ? error.message : String(error))
        response = undefined
      }
      if (response === undefined) continue
      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        throw new Error('WOPI/ExcelRest request was redirected, which is refused')
      }
      lastFailure = 'failed with status ' + String(response.status)
      if (!response.ok) continue
      clearTimeout(timer)
      timer = setTimeout(() => controller.abort(new Error('request timed out')), 30_000)
      let bytes
      try {
        bytes = await readResponseBytesCapped(response, MAX_FETCH_FILE_BYTES, controller.signal)
      } catch (error) {
        signal?.throwIfAborted()
        if (!controller.signal.aborted) throw error
        lastFailure = 'timed out'
        continue
      }
      if (attempt.kind === 'text') {
        return { tabId, frameId, kind: 'text', text: new TextDecoder().decode(bytes) }
      }
      let binary = ''
      for (let index = 0; index < bytes.length; index += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000))
      }
      return {
        tabId,
        frameId,
        kind: 'file',
        contentType: response.headers.get('content-type') ?? '',
        bytes: bytes.length,
        base64: btoa(binary),
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
  throw new Error('WOPI/ExcelRest request ' + lastFailure)
}

function requireExpectedOrigin(expectedOrigin, actualUrl) {
  if (expectedOrigin === undefined) return
  let actualOrigin = ''
  try { actualOrigin = new URL(actualUrl).origin } catch {}
  if (actualOrigin !== expectedOrigin) {
    throw new Error('The tab or frame origin changed after approval. Re-run the action after verifying the page.')
  }
}

async function resolveEffectiveFrameUrl(tabId, frameId) {
  let currentId = frameId
  const seen = new Set()
  while (Number.isInteger(currentId) && currentId !== 0 && !seen.has(currentId)) {
    seen.add(currentId)
    const frame = await chrome.webNavigation?.getFrame?.({ tabId, frameId: currentId })
    if (!frame) return undefined
    if (!isBlankFrameUrl(frame.url)) return frame.url
    currentId = frame.parentFrameId
  }
  return (await chrome.tabs.get(tabId))?.url
}

async function getDomainFilter() {
  await ensureTrustedLocalStorage()
  const stored = await chrome.storage.local.get([DOMAIN_FILTER_KEY, CONNECTION_SETTINGS_KEY])
  const compiled = compileDomainFilter(stored[DOMAIN_FILTER_KEY])
  const dshOrigin = activeSession?.origin
    ?? normalizeDshOrigin(stored[CONNECTION_SETTINGS_KEY]?.origin)
    ?? DEFAULT_DSH_ORIGIN
  const trustedHosts = activeSession?.trustedHosts ?? []
  const isDshOrigin = createDshOriginBlocker(dshOrigin, trustedHosts)
  return {
    mode: compiled.mode,
    isDshOrigin,
    allows(url, options) {
      return isAllowedExtensionUrl({ mode: compiled.mode, allows: compiled.allows, isDshOrigin }, url, options)
    },
  }
}

function requireDomainAccess(policy, url, options) {
  const allowBlob = options?.allowBlob === true
  const schemeOk = allowBlob ? isHttpOrBlobHttpUrl(url) : isHttpOrHttpsUrl(url)
  if (!schemeOk) {
    throw new Error('Only HTTP and HTTPS pages can be accessed by browser tools.')
  }
  if (policy?.isDshOrigin?.(url) === true) {
    throw new Error('Blocked access to the DSH Web origin. DSH Web cannot be controlled through browser tools.')
  }
  if (policy?.mode !== 'off' && !policy.allows(url, options)) throw domainFilterError(policy)
}

function domainFilterError(policy) {
  return new Error('Blocked by the browser domain filter (' + policy.mode + '). Ask the user to review the extension Settings if this tab is needed.')
}

function tabDomainAllows(policy, tab) {
  return isAllowedExtensionUrl(policy, tab?.url) && (!tab?.pendingUrl || isAllowedExtensionUrl(policy, tab.pendingUrl))
}

/**
 * Whether a tab showing Chrome's error page stays reachable: without Site access
 * the tabs contract lets the agent list, navigate away from, or close it, unless
 * it is already navigating somewhere refused. With Site access it is hidden.
 */
function failedPageReachable(policy, tab) {
  return policy?.mode === 'off' && isFailedPage(tab)
    && (!tab.pendingUrl || isBlankTabUrl(tab.pendingUrl) || isAllowedExtensionUrl(policy, tab.pendingUrl))
}

function tabAllowedInList(policy, tab) {
  if (isBlankTabUrl(tab?.url)) {
    return !tab?.pendingUrl || isBlankTabUrl(tab.pendingUrl) || isAllowedExtensionUrl(policy, tab.pendingUrl)
  }
  return tabDomainAllows(policy, tab)
}

function requireTabDomainAccess(policy, tab) {
  requireDomainAccess(policy, tab?.url)
  if (tab?.pendingUrl) requireDomainAccess(policy, tab.pendingUrl)
}

/**
 * Check a tab showing Chrome's error page (chrome-error://) before navigating
 * away from it or closing it. The tabs contract treats that page as a failed
 * load, not a destination: without Site access the agent may recover the tab,
 * and with Site access it is refused as an unchecked destination. Only
 * page.navigate and tabs.close use this, so script and debugger access to the
 * error page stay refused in every mode.
 */
function requireFailedPageAccess(policy, tab) {
  if (policy?.mode !== 'off') throw domainFilterError(policy)
  if (tab?.pendingUrl) requireDomainAccess(policy, tab.pendingUrl)
}

async function withDomainTabAccess(tabId, policy, signal, operation, options = {}) {
  const opts = typeof options === 'boolean' ? { closesTab: options } : options
  const controller = new AbortController()
  const guardedSignal = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
  const onNavigation = ({ tabId: changedTabId, frameId, url, documentLifecycle }) => {
    if (changedTabId !== tabId || frameId !== 0 || (documentLifecycle && documentLifecycle !== 'active')) return
    if (policy?.isDshOrigin?.(url) === true) {
      controller.abort(new Error('Blocked access to the DSH Web origin. DSH Web cannot be controlled through browser tools.'))
      return
    }
    if (!isAllowedExtensionUrl(policy, url)) controller.abort(domainFilterError(policy))
  }
  const { onCommitted, onHistoryStateUpdated, onReferenceFragmentUpdated } = chrome.webNavigation
  const navigationEvents = [onCommitted, onHistoryStateUpdated, onReferenceFragmentUpdated]
  for (const event of navigationEvents) event.addListener(onNavigation)
  try {
    const beforeTab = await chrome.tabs.get(tabId)
    if (opts.allowFailedPage && isFailedPage(beforeTab)) {
      requireFailedPageAccess(policy, beforeTab)
    } else if (!(opts.allowBlankBefore && isBlankTabUrl(beforeTab?.url) && (!beforeTab?.pendingUrl || isBlankTabUrl(beforeTab.pendingUrl)))) {
      requireTabDomainAccess(policy, beforeTab)
    }
    guardedSignal.throwIfAborted()
    const result = await operation(guardedSignal)
    if (!opts.closesTab) {
      const afterTab = await chrome.tabs.get(tabId)
      if (!(opts.allowBlankAfter && isBlankTabUrl(afterTab?.url) && (!afterTab?.pendingUrl || isBlankTabUrl(afterTab.pendingUrl)))) {
        requireTabDomainAccess(policy, afterTab)
      }
    }
    guardedSignal.throwIfAborted()
    return result
  } catch (error) {
    controller.signal.throwIfAborted()
    throw error
  } finally {
    for (const event of navigationEvents) event.removeListener(onNavigation)
  }
}

async function getTabs(policy) {
  const tabs = await chrome.tabs.query({})
  return tabs
    .filter(tab => Number.isInteger(tab.id) && (tabAllowedInList(policy, tab) || failedPageReachable(policy, tab)))
    .map(tab => ({
      tabId: tab.id,
      windowId: tab.windowId,
      active: tab.active === true,
      title: typeof tab.title === 'string' ? tab.title : '',
      url: typeof tab.url === 'string' ? tab.url : '',
    }))
}

function requireTabId(value) {
  if (!Number.isInteger(value) || value < 0) throw new Error('A valid Chrome tabId is required')
  return value
}

function httpUrl(value) {
  if (typeof value !== 'string') throw new Error('A URL is required')
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('The URL is invalid')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS pages can be opened')
  }
  return url.href
}

/**
 * Wait for one tab to load a committed page, bounded by timeoutMs. A 'complete'
 * status only counts when the tab shows a committed page (isCommittedPage), so
 * a new tab's initial blank document is not reported as loaded. A failed
 * navigation also completes, showing Chrome's error document; that settles at
 * once as { loaded: false } instead of waiting out the timeout. Resolves
 * { loaded: true, tab } with the tab as it was at completion, or
 * { loaded: false } on timeout, tab removal, or a failed load. Rejects with the
 * abort reason when signal is cancelled. Every listener and the timer are
 * removed before it settles.
 */
function waitForTabLoad(tabId, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    let settled = false
    let timer
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(onUpdated)
      chrome.tabs.onRemoved.removeListener(onRemoved)
      signal?.removeEventListener('abort', onAbort)
    }
    const settle = (error, loaded) => {
      if (settled) return
      settled = true
      cleanup()
      if (error !== undefined) reject(error)
      else resolve(loaded)
    }
    const loadedAs = tab => settle(undefined, { loaded: true, tab })
    const notLoaded = () => settle(undefined, { loaded: false })
    const onAbort = () => settle(signal.reason ?? new Error('Tab load wait cancelled'))
    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId !== tabId || changeInfo?.status !== 'complete') return
      // A failed navigation still completes, showing Chrome's error document.
      // Settle then, or the wait would sit until the timeout on a page that
      // already finished failing.
      if (isFailedPage(tab)) notLoaded()
      else if (isCommittedPage(tab)) loadedAs(tab)
    }
    const onRemoved = removedTabId => {
      if (removedTabId === tabId) notLoaded()
    }
    timer = setTimeout(notLoaded, timeoutMs)
    chrome.tabs.onUpdated.addListener(onUpdated)
    chrome.tabs.onRemoved.addListener(onRemoved)
    signal?.addEventListener('abort', onAbort, { once: true })
    // The tab may already be complete, or gone, when this starts waiting.
    chrome.tabs.get(tabId).then(tab => {
      if (isFailedPage(tab)) notLoaded()
      else if (tab?.status === 'complete' && isCommittedPage(tab)) loadedAs(tab)
    }, notLoaded)
  })
}


// Close a tab and report whether it is gone. A tab already closed counts as
// gone; a failed remove on a tab that still exists does not.
async function closeTabIfOpen(tabId) {
  try {
    await chrome.tabs.remove(tabId)
    return true
  } catch {
    return chrome.tabs.get(tabId).then(() => false, () => true)
  }
}

function navigateTabAndWait(tabId, url, signal, alreadyOpening = false, timeoutMs = NAVIGATION_TIMEOUT_MS) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    let sawLoading = false
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(onUpdated)
      chrome.tabs.onRemoved.removeListener(onRemoved)
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (error, tab) => {
      if (settled) return
      settled = true
      cleanup()
      if (error !== undefined) reject(error)
      else resolve(tab)
    }
    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId !== tabId) return
      if (changeInfo.status === 'loading') sawLoading = true
      if (changeInfo.status !== 'complete' || !(sawLoading || alreadyOpening)) return
      // A new tab can report 'complete' for its initial blank document before
      // the requested navigation commits; that is not the requested page. A
      // failed navigation is terminal though: it finishes at once showing the
      // error document, so report the tab instead of waiting out the timeout.
      if (isFailedPage(tab) || isCommittedPage(tab)) finish(undefined, tab)
    }
    // A closed tab will never finish loading; say so instead of waiting out
    // the timeout and reporting a misleading timeout error.
    const onRemoved = removedTabId => {
      if (removedTabId === tabId) finish(new Error('The tab was closed before the page finished loading'))
    }
    const onAbort = () => finish(signal.reason ?? new Error('Navigation cancelled'))
    const timer = setTimeout(() => finish(new Error('Navigation did not finish before timeout')), timeoutMs)
    chrome.tabs.onUpdated.addListener(onUpdated)
    chrome.tabs.onRemoved.addListener(onRemoved)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      return
    }
    const navigation = alreadyOpening ? chrome.tabs.get(tabId) : chrome.tabs.update(tabId, { url })
    navigation.then(tab => {
      if (tab?.status !== 'complete') return
      // A completed read after the navigation was issued is the navigated page,
      // including Chrome's error document when the navigation failed. Without
      // this a fast-failing navigation would wait out the timeout, because the
      // loading/complete events can arrive before tabs.update resolves.
      if (isFailedPage(tab)) return finish(undefined, tab)
      // Same-URL updates and fast navigations may already be complete by the
      // time tabs.update resolves, before the loading/complete events are seen.
      if (isCommittedPage(tab) && (alreadyOpening || tab.url === url)) finish(undefined, tab)
    }, error => finish(error))
  })
}

function historyTabAndWait(tabId, action, signal, policy) {
  signal?.throwIfAborted()
  return chrome.tabs.get(tabId).then(before => new Promise((resolve, reject) => {
    let sawLoading = false
    let navigationObserved = false
    let navigationMethod = 'chrome-tabs'
    let settled = false
    let settleTimer
    const cleanup = () => {
      clearTimeout(timer)
      clearTimeout(settleTimer)
      chrome.tabs.onUpdated.removeListener(onUpdated)
      chrome.tabs.onRemoved.removeListener(onRemoved)
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (error, tab) => {
      if (settled) return
      settled = true
      cleanup()
      if (error !== undefined) reject(error)
      else resolve({ tab, navigationObserved, navigationMethod })
    }
    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId !== tabId) return
      if (changeInfo.status === 'loading') {
        sawLoading = true
        navigationObserved = true
      }
      if (changeInfo.url !== undefined && tab.url !== before.url) navigationObserved = true
      if (changeInfo.status === 'complete' && sawLoading) finish(undefined, tab)
      else if (!sawLoading && changeInfo.url !== undefined && tab.url !== before.url
        && tab.status === 'complete') finish(undefined, tab)
    }
    const onRemoved = removedTabId => {
      if (removedTabId === tabId) finish(new Error('The tab was closed before the page finished loading'))
    }
    const onAbort = () => finish(signal.reason ?? new Error('Navigation cancelled'))
    const timer = setTimeout(() => finish(new Error('Tab navigation did not finish before timeout')), NAVIGATION_TIMEOUT_MS)
    chrome.tabs.onUpdated.addListener(onUpdated)
    chrome.tabs.onRemoved.addListener(onRemoved)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      return
    }
    let operation
    const guardedHistory = action !== 'reload'
    try {
      if (guardedHistory) {
        navigationMethod = 'cdp-history'
        operation = navigateHistoryViaDebugger(tabId, action, policy, signal).then(() => { navigationObserved = true })
      } else operation = chrome.tabs.reload(tabId)
    } catch (error) {
      finish(error)
      return
    }
    Promise.resolve(operation).catch(error => {
      signal?.throwIfAborted()
      throw error
    }).then(() => {
      if (settled) return
      return chrome.tabs.get(tabId).then(tab => {
        if (tab.status === 'complete' && tab.url !== before.url) {
          navigationObserved = true
          finish(undefined, tab)
          return
        }
        // Same-document history steps may not emit a loading event or change the URL.
        settleTimer = setTimeout(() => {
          chrome.tabs.get(tabId).then(current => {
            if (current.status === 'complete') finish(undefined, current)
          }, error => finish(error))
        }, action === 'reload' ? 1_000 : 400)
      }, error => finish(error))
    }, error => finish(error))
  }))
}

async function navigateHistoryViaDebugger(tabId, action, policy = { mode: 'off' }, signal) {
  return withDebugger(tabId, async target => {
    await debuggerCommand(target, 'Page.enable').catch(() => {})
    const history = await debuggerCommand(target, 'Page.getNavigationHistory')
    const index = Number.isInteger(history.currentIndex) ? history.currentIndex : -1
    const targetIndex = action === 'back' ? index - 1 : index + 1
    const entry = Array.isArray(history.entries) ? history.entries[targetIndex] : undefined
    if (!Number.isInteger(entry?.id)) {
      throw new Error(action === 'back'
        ? 'No previous page exists in the tab navigation history'
        : 'No next page exists in the tab navigation history')
    }
    requireDomainAccess(policy, entry.url)
    signal?.throwIfAborted()
    await debuggerCommand(target, 'Page.navigateToHistoryEntry', { entryId: entry.id })
    return { targetUrl: entry.url, targetTitle: entry.title }
  })
}

async function enableTabDialogEvents(tabId, signal) {
  if (!activeDebuggerTargets.has(tabId)) {
    const policy = await getDomainFilter()
    const tab = await chrome.tabs.get(tabId)
    signal?.throwIfAborted()
    // Keep Chrome's ordinary navigation and form behavior available on tabs
    // where Chrome refuses a debugger attachment, while never attaching to
    // non-HTTP(S), DSH Web, or blocked tabs.
    if (tabDomainAllows(policy, tab)) await withDebugger(tabId, () => {}).catch(() => {})
  }
  signal?.throwIfAborted()
}

async function withDebugger(tabIdValue, operation) {
  const tabId = requireTabId(tabIdValue)
  const signal = activeTabOperations.get(tabId)?.signal
  signal?.throwIfAborted()
  const policy = await getDomainFilter()
  const tab = await chrome.tabs.get(tabId)
  signal?.throwIfAborted()
  requireTabDomainAccess(policy, tab)
  const traceId = dragTraceByTab.get(tabId)
  const existing = activeDebuggerTargets.get(tabId)
  if (existing !== undefined) {
    if (traceId !== undefined) logDragTrace(traceId, 'debugger-reuse')
    return operation(existing)
  }
  const target = { tabId }
  debuggerTargetsNeedingFreshCoordinates.add(target)
  const attachStartedAt = performance.now()
  if (traceId !== undefined) logDragTrace(traceId, 'debugger-attach-start')
  await chrome.debugger.attach(target, '1.3')
  if (traceId !== undefined) logDragTrace(traceId, 'debugger-attach-finished', { elapsedMs: Math.round(performance.now() - attachStartedAt) })
  activeDebuggerTargets.set(tabId, target)
  try {
    await debuggerCommand(target, 'Page.enable')
    await waitForStableViewport(target)
  } catch (error) {
    if (activeDebuggerTargets.get(tabId) === target) {
      activeDebuggerTargets.delete(tabId)
      browserDialogs.delete(tabId)
    }
    await chrome.debugger.detach(target).catch(() => {})
    throw error
  }
  signal?.throwIfAborted()
  return operation(target)
}

async function detachAllDebuggerTargets() {
  const targets = [...activeDebuggerTargets.values()]
  activeDebuggerTargets.clear()
  browserDialogs.clear()
  await Promise.all(targets.map(target => chrome.debugger.detach(target).catch(() => {})))
}

/** Validate a frameId supplied by the caller (webNavigation/scripting integer frame id). */
function requireFrameId(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('A valid frameId from page.frames is required')
  }
  return value
}

function requireExcelA1Address(value) {
  if (typeof value !== 'string' || value.length > 32) {
    throw new Error('address must be an A1 cell or range such as A1 or B2:D9')
  }
  const match = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})(?::\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6}))?$/u.exec(value)
  if (match === null) throw new Error('address must be an A1 cell or range such as A1 or B2:D9')
  const columnIndex = letters => Array.from(letters.toUpperCase()).reduce(
    (total, character) => total * 26 + character.charCodeAt(0) - 64, 0)
  const firstColumn = columnIndex(match[1])
  const firstRow = Number(match[2])
  const lastColumn = match[3] === undefined ? firstColumn : columnIndex(match[3])
  const lastRow = match[4] === undefined ? firstRow : Number(match[4])
  if (firstColumn > 16_384 || lastColumn > 16_384 || firstRow > 1_048_576 || lastRow > 1_048_576
    || firstColumn > lastColumn || firstRow > lastRow) {
    throw new Error('address is outside Excel limits or has its range bounds reversed')
  }
  return { address: value, normalized: value.replace(/\$/gu, '').toUpperCase() }
}

function normalizeExcelAddress(value) {
  return typeof value === 'string' ? value.replace(/\$/gu, '').toUpperCase() : ''
}

function sameExcelSheetName(left, right) {
  return typeof left === 'string' && typeof right === 'string'
    && left.toLowerCase() === right.toLowerCase()
}

async function resolveWorkbookFrame(tabId, requestedFrameId) {
  const inspect = async frameId => {
    const state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
    if (!isRecord(state)) throw new Error('The frame returned no workbook status')
    return state
  }
  const frameList = await listFrames(tabId)
  const mainFrame = frameList.frames.find(frame => frame.frameId === 0)
  if (isGoogleSheetsUrl(mainFrame?.url)) {
    if (requestedFrameId !== undefined && requestedFrameId !== 0) {
      throw new Error('Google Sheets workbook tools use the top-level frame (frameId 0)')
    }
    const state = await inspect(0)
    if (state.recognized !== true || state.provider !== 'google-sheets') {
      throw new Error('The Google Sheets editor is unavailable in the top-level frame')
    }
    return { frameId: 0, state }
  }
  if (requestedFrameId !== undefined) {
    const requestedFrame = frameList.frames.find(frame => frame.frameId === requestedFrameId)
    if (requestedFrame === undefined || !isExcelAppFrameUrl(requestedFrame.url)) {
      throw new Error('frameId must identify the Excel Online app frame on excel.officeapps.live.com')
    }
    const state = await inspect(requestedFrameId)
    if (state.recognized !== true) throw new Error('No Excel Online workbook was found in the requested frame')
    return { frameId: requestedFrameId, state }
  }

  const matches = []
  for (const frame of frameList.frames) {
    if (!isExcelAppFrameUrl(frame.url)) continue
    try {
      const state = await inspect(frame.frameId)
      if (state.recognized === true) matches.push({ frameId: frame.frameId, state })
    } catch {
      // Some cross-origin or transient frames cannot be probed at this moment.
    }
  }
  if (matches.length === 0) throw new Error('No Excel Online or Google Sheets workbook was found in the tab')
  const contextMatches = matches.filter(match => match.state.hasWorkbookContext === true)
  const candidates = contextMatches.length > 0 ? contextMatches : matches
  if (candidates.length !== 1) {
    throw new Error('More than one Excel workbook frame was found; provide frameId from page.frames')
  }
  return candidates[0]
}

function isGoogleSheetsUrl(value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.origin === 'https://docs.google.com'
      && /^\/spreadsheets\/(?:u\/\d+\/)?d\/[A-Za-z0-9_-]+\/edit\/?$/u.test(url.pathname)
  } catch {
    return false
  }
}

function isExcelAppFrameUrl(value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:'
      && url.hostname.toLowerCase() === 'excel.officeapps.live.com'
      && url.pathname.toLowerCase().includes('xlviewerinternal.aspx')
  } catch {
    return false
  }
}

function workbookNavigationEditError(state) {
  const details = JSON.stringify({
    editGuard: state.editGuard ?? null,
    focusedControl: state.focusedControl ?? null,
  })
  return new Error('Workbook navigation stopped because focus is in an editable control. ' + details)
}

function requireWorkbookNavigationReady(state) {
  if (!isRecord(state) || state.recognized !== true) {
    throw new Error('The workbook frame is no longer available')
  }
  if (typeof state.error === 'string') {
    if (state.editing === true) throw workbookNavigationEditError(state)
    throw new Error(state.error)
  }
  if (state.nameBoxReady !== true) {
    throw new Error('The workbook name box is unavailable, hidden, disabled, or read-only')
  }
}

function requireWorkbookNavigationFocused(state, expectedSheetName) {
  requireWorkbookNavigationReady(state)
  if (!sameExcelSheetName(state.activeSheetName, expectedSheetName)) {
    throw new Error('The active sheet changed during navigation; Enter was not pressed')
  }
  if (state.editing === true) throw workbookNavigationEditError(state)
  if (state.documentFocused !== true || state.focused !== true) {
    throw new Error('The workbook name box lost focus during navigation; Enter was not pressed')
  }
}

async function settleWorkbookNavigation(tabId, frameId, expectedSheetName, parsedAddress, signal) {
  const deadline = Date.now() + EXCEL_NAVIGATION_SETTLE_TIMEOUT_MS
  let previousKey
  let stableSamples = 0
  let lastState
  let readError
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    try {
      const state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
      if (!isRecord(state) || state.recognized !== true) {
        readError = 'The Excel workbook frame stopped responding after Enter'
        break
      }
      lastState = state
      if (!sameExcelSheetName(state.activeSheetName, expectedSheetName)) {
        readError = 'The active sheet changed before the selection could be confirmed'
        break
      }
      if (state.nameBoxReady === true && state.documentFocused === true && state.focused !== true
        && normalizeExcelAddress(state.address) === parsedAddress.normalized) {
        const key = state.activeSheetName + '\u0000' + normalizeExcelAddress(state.address)
        stableSamples = key === previousKey ? stableSamples + 1 : 1
        previousKey = key
        if (stableSamples >= 3) {
          return {
            tabId,
            frameId,
            requested: { sheetName: expectedSheetName, address: parsedAddress.address },
            confirmed: true,
            selection: { sheetName: state.activeSheetName, address: state.address },
            confirmationSignal: 'stable-name-box-address-after-enter',
          }
        }
      } else {
        stableSamples = 0
        previousKey = undefined
      }
    } catch {
      readError = 'The workbook selection could not be re-read after Enter'
      break
    }
    await delay(EXCEL_NAVIGATION_POLL_MS, signal ?? new AbortController().signal)
  }
  return {
    tabId,
    frameId,
    requested: { sheetName: expectedSheetName, address: parsedAddress.address },
    confirmed: false,
    reason: readError ?? 'Excel did not expose a stable name-box selection matching the requested address',
    selection: lastState === undefined
      ? null
      : { sheetName: lastState.activeSheetName ?? null, address: lastState.address ?? null },
    confirmationSignal: 'name-box-readback-unconfirmed',
  }
}

/** List every frame of a tab, including cross-origin frames, via an all-frames script probe. */
async function listFrames(tabId, policy) {
  const activePolicy = policy ?? await getDomainFilter()
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: 'ISOLATED',
    injectImmediately: true,
    func: () => ({
      url: location.href,
      origin: location.origin,
      title: document.title,
      isMainFrame: window === window.parent,
    }),
  })
  const rawFrames = results.map(result => ({
    frameId: result.frameId,
    isMainFrame: result.result?.isMainFrame === true,
    url: typeof result.result?.url === 'string' ? result.result.url : '',
    origin: typeof result.result?.origin === 'string' ? result.result.origin : '',
    title: typeof result.result?.title === 'string' ? result.result.title : '',
  }))
  const frames = []
  for (const frame of rawFrames) {
    if (isBlankFrameUrl(frame.url)) {
      const effectiveUrl = await resolveEffectiveFrameUrl(tabId, frame.frameId)
      if (!isAllowedExtensionUrl(activePolicy, effectiveUrl)) continue
      let effectiveOrigin = ''
      try { effectiveOrigin = new URL(effectiveUrl).origin } catch {}
      frames.push({
        ...frame,
        ...(effectiveOrigin !== '' ? { effectiveOrigin } : {}),
        origin: /^https?:\/\//iu.test(frame.origin) ? frame.origin : effectiveOrigin,
      })
      continue
    }
    if (isAllowedExtensionUrl(activePolicy, frame.url)) frames.push(frame)
  }
  return { tabId, frames }
}

/** Run one self-contained function inside a single frame, including cross-origin frames. */
async function runInFrame(tabId, frameId, func, args, world = 'ISOLATED') {
  const policy = await getDomainFilter()
  let target = { tabId, frameIds: [frameId] }
  if (frameId !== 0) {
    const frame = await chrome.webNavigation?.getFrame?.({ tabId, frameId })
    if (isBlankFrameUrl(frame?.url)) {
      const effectiveUrl = await resolveEffectiveFrameUrl(tabId, frameId)
      requireDomainAccess(policy, effectiveUrl)
    } else {
      requireDomainAccess(policy, frame?.url)
    }
    if (typeof frame?.documentId === 'string' && frame.documentId !== '') {
      target = { tabId, documentIds: [frame.documentId] }
    }
  }
  const results = await chrome.scripting.executeScript({
    target,
    world,
    func,
    args,
  })
  const first = results[0]
  if (first === undefined) throw new Error('The frame returned no result')
  return first.result
}

/**
 * Validate a scroll request and return its element mode ("selector", "xpath",
 * "text", or undefined for deltas). XPath and text targets resolve in the main
 * document only, so they cannot be combined with frameId or containerSelector.
 */
function validateScrollParams(params) {
  const { selector, containerSelector, frameId, deltaX, deltaY } = params
  const mode = requireTargetDeclaration(params)
  const hasDeltas = deltaX !== undefined || deltaY !== undefined
  if ((mode !== undefined) === hasDeltas) throw new Error('Provide a selector, xpath, or text, or one or both scroll deltas')
  if ((mode === 'xpath' || mode === 'text') && (frameId !== undefined || containerSelector !== undefined)) {
    throw new Error('xpath and text scroll targets work in the main document only; omit frameId and containerSelector')
  }
  if (containerSelector !== undefined && !hasDeltas) throw new Error('containerSelector requires scroll deltas')
  if (selector !== undefined) requireCssSelector(selector)
  if (containerSelector !== undefined) requireCssSelector(containerSelector, 'The scroll container CSS selector')
  if (frameId !== undefined) requireFrameId(frameId)
  if ([deltaX, deltaY].some(value => value !== undefined && (!Number.isFinite(value) || Math.abs(value) > 10_000))) {
    throw new Error('Scroll deltas must be between -10000 and 10000')
  }
  return mode
}

/** Runs inside the selected frame, so geometry and scroll offsets are frame-local. */
function scrollFramePayload(selector, containerSelector, deltaX, deltaY) {
  const query = selector ?? containerSelector
  let target
  if (query !== null) {
    let matches
    try {
      matches = document.querySelectorAll(query)
    } catch {
      return { error: 'The CSS selector is invalid' }
    }
    if (matches.length !== 1) return { error: 'The scroll selector must match exactly one element in the selected frame' }
    target = matches[0]
  }
  const viewportWidth = window.innerWidth
  const viewportHeight = window.innerHeight
  if (selector !== null) {
    target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    const rect = target.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.bottom <= 0
      || rect.left >= viewportWidth || rect.top >= viewportHeight) {
      return { error: 'The selected element could not be brought into the frame viewport' }
    }
    return {
      scrolled: true, selector, viewportWidth, viewportHeight,
      x: rect.left + rect.width / 2, y: rect.top + rect.height / 2,
    }
  }
  const scroller = target ?? window
  const beforeX = target?.scrollLeft ?? window.scrollX
  const beforeY = target?.scrollTop ?? window.scrollY
  scroller.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' })
  const x = target?.scrollLeft ?? window.scrollX
  const y = target?.scrollTop ?? window.scrollY
  return {
    scrolled: true, moved: x !== beforeX || y !== beforeY, x, y,
    ...(containerSelector === null ? { width: viewportWidth, height: viewportHeight } : { containerSelector }),
  }
}

/** Sample an element or manage its change history in Chrome's isolated world. */
function elementChangePayload(query) {
  const { action, watchId, selector, mode, attribute, maxChars, watchLifetimeMs } = query

  function readValue() {
    let matches
    try {
      matches = document.querySelectorAll(selector)
    } catch {
      return { error: 'The CSS selector is invalid' }
    }
    if (matches.length === 0) return {}
    if (matches.length !== 1) return { error: 'The CSS selector matched more than one element' }
    const element = matches[0]
    let value
    if (mode === 'attribute') {
      value = element.getAttribute(attribute)
    } else if (mode === 'value') {
      if (typeof element.value !== 'string') return { error: 'The selected element has no string value' }
      value = element.value
    } else {
      value = (element.textContent ?? '').trim()
    }
    if (value !== null && value.length > maxChars) {
      return { error: 'The selected element value exceeds ' + String(maxChars) + ' characters' }
    }
    return { value }
  }

  if (watchId === undefined) return readValue()
  const watches = globalThis.__dshElementChangeWatches ??= new Map()
  const existing = watches.get(watchId)
  if (existing !== undefined && existing.expiresAt <= Date.now()) existing.stop()
  const watch = watches.get(watchId)
  if (action === 'stop') {
    watch?.stop()
    return { watchId, stopped: watch !== undefined }
  }
  if (action === 'wait') {
    if (watch === undefined) return { error: 'The element watch expired, was stopped, or its document changed. Arm a new watch.' }
    watch.expiresAt = Date.now() + watchLifetimeMs
    watch.record()
    const { afterChange, expectedText } = query
    const change = watch.history.find(entry => entry.changeNumber > afterChange
      && (expectedText === undefined || entry.value === expectedText))
    const oldestChange = watch.history[0]?.changeNumber ?? 1
    if (change !== undefined) return { change, missedChanges: Math.max(0, oldestChange - afterChange - 1) }
    return { error: watch.error }
  }

  const initial = readValue()
  if (initial.error !== undefined) return initial
  for (const active of watches.values()) {
    if (active.expiresAt <= Date.now()) active.stop()
  }
  if (watches.size >= 8) return { error: 'This page already has 8 armed element watches. Stop one before arming another.' }

  let previousValue = initial.value
  let changeNumber = 0
  const history = []
  const entry = { history, expiresAt: Date.now() + watchLifetimeMs }
  function record() {
    if (entry.expiresAt <= Date.now()) {
      entry.stop()
      return
    }
    const { value, error } = readValue()
    entry.error = error
    if (value === undefined || value === previousValue) return
    if (previousValue !== undefined) {
      history.push({ changeNumber: ++changeNumber, previousValue, value, observedAt: Date.now() })
      if (history.length > 30) history.shift()
    }
    previousValue = value
  }
  const observer = new MutationObserver(record)
  observer.observe(document, { childList: true, subtree: true, attributes: true, characterData: true })
  document.addEventListener('input', record, true)
  document.addEventListener('change', record, true)
  const timer = setInterval(record, 200)
  entry.record = record
  entry.stop = () => {
    observer.disconnect()
    document.removeEventListener('input', record, true)
    document.removeEventListener('change', record, true)
    clearInterval(timer)
    watches.delete(watchId)
  }
  watches.set(watchId, entry)
  return { watchId, armed: true, initialValue: initial.value, historyLimit: 30, idleTimeoutMs: watchLifetimeMs }
}

function poiViewKey(tabId) {
  return 'dshPoiView:' + tabId
}

function poiEditorKey(token) {
  return 'dshPoiEditor:' + token
}

function poiEntries(page) {
  return Array.isArray(page?.points) ? page.points : []
}

function publicPoiEntry(entry) {
  return {
    id: entry.id,
    text: entry.text,
    x: entry.x,
    y: entry.y,
    pageUrl: entry.pageUrl ?? null,
    canOpen: entry.canOpen === true,
    onCurrentPage: entry.onCurrentPage === true,
  }
}

function collectPois(stored, address, scope = 'domain', policy) {
  const pages = Object.entries(stored).filter(([key, page]) => {
    if (policy && !policy.allows(page.originalUrl ?? page.pageUrl)) return false
    if (address === undefined) return true
    return key === address.pageKey || (scope === 'domain' && page.site === address.site)
  })
  pages.sort(([aKey, a], [bKey, b]) => {
    const aCurrent = aKey === address?.pageKey
    const bCurrent = bKey === address?.pageKey
    if (aCurrent !== bCurrent) return aCurrent ? -1 : 1
    return (a.pageUrl ?? '').localeCompare(b.pageUrl ?? '') || aKey.localeCompare(bKey)
  })
  return pages.flatMap(([pageKey, page]) => {
    const onCurrentPage = pageKey === address?.pageKey
    const meta = onCurrentPage ? address : page
    return poiEntries(page).map(point => ({
      ...point,
      pageKey,
      pageUrl: meta.pageUrl ?? null,
      canOpen: meta.canOpen === true,
      onCurrentPage,
    }))
  })
}

function collectMasterPois(stored) {
  return collectPois(stored).map(entry => {
    const page = stored[entry.pageKey]
    return { ...entry, site: page.site ?? null, originalUrl: page.originalUrl ?? null }
  })
}

async function readPoiStore() {
  await ensureTrustedLocalStorage()
  const stored = (await chrome.storage.local.get(POI_STORAGE_KEY))[POI_STORAGE_KEY]
  return isRecord(stored) ? stored : {}
}

let poiWriteTail = Promise.resolve()

function writePoiStore(mutate) {
  const write = poiWriteTail.then(async () => {
    const stored = await readPoiStore()
    if (mutate(stored)) await chrome.storage.local.set({ [POI_STORAGE_KEY]: stored })
    return stored
  })
  poiWriteTail = write.catch(() => {})
  return write
}

function updatePoi(draft, action, text, area) {
  return writePoiStore(stored => {
    const page = stored[draft.pageKey]
    const current = poiEntries(page)
    const existing = draft.id === undefined ? undefined : current.find(point => point.id === draft.id)
    if (action === 'save') {
      if (draft.savedOnly === true && existing === undefined) throw new Error('This point has already been removed')
      if (existing === undefined && current.length >= POI_PAGE_LIMIT) {
        throw new Error('This page has 30 points. Remove an existing point before adding another.')
      }
      const total = Object.values(stored).reduce((sum, item) => sum + poiEntries(item).length, 0)
      if (existing === undefined && total >= POI_TOTAL_LIMIT) {
        throw new Error('The extension has 300 saved points. Remove an existing point before adding another.')
      }
      const now = Date.now()
      const entry = {
        id: existing?.id ?? crypto.randomUUID(),
        text: normalizePoiText(text),
        x: existing?.x ?? draft.x,
        y: existing?.y ?? draft.y,
        frameStack: existing?.frameStack ?? draft.frameStack ?? [],
        frameUrl: existing?.frameUrl ?? draft.frameUrl,
        area: normalizePoiArea(area),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }
      if (!Number.isFinite(entry.x) || !Number.isFinite(entry.y)) throw new Error('A saved point requires finite x and y')
      const remaining = current.filter(point => point.id !== entry.id)
      remaining.unshift(entry)
      stored[draft.pageKey] = { ...(page ?? draft.address), points: remaining }
      return true
    }
    if (action === 'remove') {
      const remaining = current.filter(point => point.id !== draft.id)
      if (remaining.length === current.length) return false
      if (remaining.length === 0) delete stored[draft.pageKey]
      else stored[draft.pageKey] = { ...page, points: remaining }
      return true
    }
    throw new Error('Unknown point action')
  })
}

async function readPois(params, policy) {
  const offset = params.offset ?? 0
  const limit = params.limit ?? 10
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a nonnegative integer')
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new Error('limit must be an integer between 1 and 20')
  const scope = params.scope === undefined ? 'domain' : params.scope
  if (!['domain', 'page', 'all'].includes(scope)) throw new Error('scope must be domain, page, or all')
  let tabId
  let address
  if (scope !== 'all') {
    tabId = requireTabId(params.tabId)
    const tab = await chrome.tabs.get(tabId)
    address = await elementNoteAddress(tab.url)
    if (address === undefined) throw new Error('Points of interest are available on HTTP and HTTPS pages')
  }
  const all = collectPois(await readPoiStore(), address, scope, policy)
  const points = all.slice(offset, offset + limit).map(publicPoiEntry)
  const result = { scope, total: all.length, points }
  if (tabId !== undefined) result.tabId = tabId
  if (offset + points.length < all.length) result.nextOffset = offset + points.length
  return result
}

function requirePoiId(id) {
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id)) throw new Error('A valid saved point id is required')
  return id
}

/** Runs in a parent frame: iframe geometry for converting child CSS pixels. */
function poiFrameMetrics(xpath) {
  try {
    const element = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue
    if (!(element instanceof HTMLIFrameElement) && !(element instanceof HTMLFrameElement)) return null
    const rect = element.getBoundingClientRect()
    return {
      left: rect.left + element.clientLeft,
      top: rect.top + element.clientTop,
      scaleX: element.clientWidth > 0 ? rect.width / element.clientWidth : 1,
      scaleY: element.clientHeight > 0 ? rect.height / element.clientHeight : 1,
    }
  } catch {
    return null
  }
}

function poiViewportMetrics() {
  return { width: window.innerWidth, height: window.innerHeight, url: location.href }
}

function samePoiDocument(savedUrl, currentUrl) {
  if (typeof savedUrl !== 'string' || savedUrl === '') return true
  try {
    const a = new URL(savedUrl)
    const b = new URL(currentUrl)
    return a.origin === b.origin && a.pathname === b.pathname
  } catch {
    return false
  }
}

async function resolvePoiClickPoint(tabId, point) {
  const stack = Array.isArray(point.frameStack) ? point.frameStack : []
  let frameId = 0
  let offsetX = 0
  let offsetY = 0
  let scaleX = 1
  let scaleY = 1
  for (const segment of stack) {
    const metrics = await runInFrame(tabId, frameId, poiFrameMetrics, [segment])
    if (!isRecord(metrics)) throw new Error('The saved frame could not be found. Mark the point again.')
    offsetX += metrics.left * scaleX
    offsetY += metrics.top * scaleY
    scaleX *= metrics.scaleX
    scaleY *= metrics.scaleY
    frameId = await resolveChildFrameId(tabId, frameId, segment)
  }
  const viewport = await runInFrame(tabId, frameId, poiViewportMetrics, [])
  if (!samePoiDocument(point.frameUrl, viewport?.url)) {
    throw new Error('The saved frame changed pages. Mark the point again.')
  }
  if (!isRecord(viewport) || point.x < 0 || point.y < 0 || point.x > viewport.width || point.y > viewport.height) {
    throw new Error('The saved point is no longer visible. Mark it again on the current page.')
  }
  const local = clampPoiPoint(selectPoiPoint(point, Date.now()), viewport.width, viewport.height)
  return {
    x: offsetX + local.x * scaleX,
    y: offsetY + local.y * scaleY,
  }
}

async function clickSavedPoi(params) {
  const tabId = requireTabId(params.tabId)
  const id = requirePoiId(params.id)
  const stored = await readPoiStore()
  const entry = Object.entries(stored).flatMap(([pageKey, page]) => poiEntries(page).map(point => ({ pageKey, point })))
    .find(item => item.point.id === id)
  if (entry === undefined) throw new Error('That saved point no longer exists')
  const address = await elementNoteAddress((await chrome.tabs.get(tabId)).url)
  if (address?.pageKey !== entry.pageKey) throw new Error('Open the point\'s original page before clicking it')
  const point = await resolvePoiClickPoint(tabId, entry.point)
  return withDebugger(tabId, async target => {
    if (debuggerTargetsNeedingFreshCoordinates.has(target)) {
      throw new Error('Chrome changed the page viewport when browser control connected. Take a fresh screenshot or use a CSS selector, then retry.')
    }
    const viewport = await viewportSize(target)
    if (point.x < 0 || point.y < 0 || point.x >= viewport.width || point.y >= viewport.height) {
      throw new Error('The saved point is no longer visible. Mark it again on the current page.')
    }
    await dispatchClickAt(target, tabId, point.x, point.y)
    return { tabId, clicked: true, id }
  })
}

async function startPoiInFrame(tabId, view) {
  const frameId = view.frameId ?? 0
  let expectedUrl
  if (frameId === 0) expectedUrl = (await chrome.tabs.get(tabId)).url
  else expectedUrl = (await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => undefined))?.url
  if (view.mode === 'pick') {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] }, world: 'MAIN', func: installNoteKeyGuard,
    }).catch(() => {})
  }
  const started = await runInFrame(tabId, frameId, startPoiView, [{
    mode: view.mode,
    token: view.token,
    points: view.mode === 'list' ? view.points ?? [] : [],
    lifetimeMs: ELEMENT_NOTE_DRAFT_MS,
    expectedUrl,
    frameStack: view.frameStack ?? [],
    parentFrameId: view.parentFrameId ?? null,
  }])
  if (started !== true) throw new Error('Could not open points of interest on this frame')
}

async function resumePoiView(tabId, view) {
  const next = { ...view, expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS }
  if (next.mode === 'list') {
    const stored = await readPoiStore()
    next.points = collectPois(stored, next.address)
  }
  await chrome.storage.session.set({ [poiViewKey(tabId)]: next })
  await startPoiInFrame(tabId, next)
}

async function openPoiView(tab, mode, frameId = 0, frameStack = [], parentFrameId = null) {
  const tabId = requireTabId(tab?.id)
  const address = await elementNoteAddress(tab.url)
  if (address === undefined) throw new Error('Open an HTTP or HTTPS page to use points of interest')
  const token = crypto.randomUUID()
  const stored = await readPoiStore()
  const view = {
    mode,
    token,
    address,
    points: mode === 'list' ? collectPois(stored, address) : [],
    frameId,
    frameStack,
    parentFrameId,
    expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
  }
  await chrome.storage.session.set({ [poiViewKey(tabId)]: view })
  await startPoiInFrame(tabId, view)
  return { ok: true }
}

async function openPoiEditor(tabId, view, selected) {
  const token = crypto.randomUUID()
  const draft = {
    token,
    pageKey: view.address.pageKey,
    address: view.address,
    id: selected.id,
    x: selected.x,
    y: selected.y,
    frameStack: selected.frameStack ?? view.frameStack ?? [],
    frameUrl: selected.frameUrl,
    area: normalizePoiArea(selected.area),
    savedOnly: selected.savedOnly === true,
    picker: selected.savedOnly === true ? undefined : view,
    view: selected.savedOnly === true ? view : undefined,
    expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
  }
  await chrome.storage.session.set({ [poiEditorKey(token)]: draft })
  const editor = new URL(chrome.runtime.getURL('popup.html'))
  editor.searchParams.set('poiTab', String(tabId))
  editor.searchParams.set('poiToken', token)
  try {
    await chrome.windows.create({ url: editor.href, type: 'popup', focused: true, width: 500, height: 590 })
  } catch (error) {
    await chrome.storage.session.remove(poiEditorKey(token))
    throw error
  }
  return { ok: true }
}

async function poiEditorMessage(message, sender) {
  const popup = chrome.runtime.getURL('popup.html')
  if (sender.url?.startsWith(popup + '?') !== true) throw new Error('Invalid point editor request')
  const draft = (await chrome.storage.session.get(poiEditorKey(message.token)))[poiEditorKey(message.token)]
  if (draft === undefined || typeof message.token !== 'string' || draft.token !== message.token
    || draft.expiresAt <= Date.now()) {
    throw new Error('This point editor expired. Open the point again.')
  }
  const stored = await readPoiStore()
  const existing = draft.id === undefined ? undefined : poiEntries(stored[draft.pageKey]).find(point => point.id === draft.id)
  if (message.action === 'read') {
    return {
      ok: true,
      id: draft.id,
      x: existing?.x ?? draft.x,
      y: existing?.y ?? draft.y,
      text: existing?.text ?? '',
      area: normalizePoiArea(existing?.area ?? draft.area),
    }
  }
  if (message.action === 'preview') {
    const tabId = Number.isSafeInteger(message.tabId) ? message.tabId : undefined
    const resume = draft.picker ?? draft.view
    if (tabId === undefined || resume === undefined) throw new Error('Point preview is unavailable')
    await chrome.tabs.sendMessage(tabId, {
      type: 'DSH_POI_AREA_PREVIEW',
      token: resume.token,
      x: existing?.x ?? draft.x,
      y: existing?.y ?? draft.y,
      area: normalizePoiArea(message.area),
    }, { frameId: resume.frameId ?? 0 })
    return { ok: true }
  }
  if (!['save', 'remove', 'cancel'].includes(message.action)) throw new Error('Unknown point editor action')
  if (message.action !== 'cancel') await updatePoi(draft, message.action, message.text, message.area)
  const tabId = Number.isSafeInteger(message.tabId) ? message.tabId : undefined
  const resume = draft.picker ?? draft.view
  if (tabId !== undefined && resume !== undefined) await resumePoiView(tabId, resume)
  await chrome.storage.session.remove(poiEditorKey(message.token))
  return { ok: true }
}

/** Runs in Chrome's isolated world. Point editing happens in the extension window. */
function startPoiView({ mode, token, points, lifetimeMs, corner = 'top-right', expectedUrl, frameStack = [], parentFrameId = null }) {
  if (document.contentType !== 'text/html') throw new Error('Points of interest require an HTML document')
  if (expectedUrl !== undefined && window === window.top && location.href !== expectedUrl) return false
  globalThis.__dshStopPoiPicker?.()
  const controller = new AbortController()
  const listen = { signal: controller.signal }
  const pageUrl = location.href
  const host = document.createElement('div')
  host.id = 'dsh-note-picker-host'
  for (const [name, value] of Object.entries({
    all: 'initial', position: 'fixed', inset: '0', 'z-index': '2147483647',
    'pointer-events': 'none', overflow: 'hidden',
  })) host.style.setProperty(name, value, 'important')
  const shadow = host.attachShadow({ mode: 'closed' })
  const toolbar = document.createElement('section')
  toolbar.setAttribute('aria-label', mode === 'pick' ? 'Points of Interest' : 'Page Points')
  Object.assign(toolbar.style, {
    position: 'absolute', maxWidth: 'calc(100% - 32px)', boxSizing: 'border-box',
    pointerEvents: 'auto', padding: '12px', borderRadius: '8px', background: '#172337',
    color: '#fff', boxShadow: '0 2px 12px rgba(0,0,0,.25)', font: '14px/1.4 system-ui, sans-serif',
  })
  const header = document.createElement('div')
  Object.assign(header.style, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' })
  const status = document.createElement('span')
  status.setAttribute('role', 'status')
  function makeButton(label) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    Object.assign(button.style, {
      font: 'inherit', color: '#fff', background: '#293a54', border: '1px solid #73839e',
      borderRadius: '4px', padding: '4px 8px', cursor: 'pointer',
    })
    return button
  }
  const position = document.createElement('select')
  position.setAttribute('aria-label', 'Panel position')
  Object.assign(position.style, {
    font: 'inherit', color: '#fff', background: '#293a54', border: '1px solid #73839e',
    borderRadius: '4px', padding: '4px',
  })
  for (const [value, label] of [['top-left', 'Top left'], ['top-right', 'Top right'], ['bottom-left', 'Bottom left'], ['bottom-right', 'Bottom right']]) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    position.append(option)
  }
  function placeToolbar(value) {
    corner = value
    toolbar.style.top = corner.startsWith('top-') ? '16px' : 'auto'
    toolbar.style.bottom = corner.startsWith('bottom-') ? '16px' : 'auto'
    toolbar.style.left = corner.endsWith('-left') ? '16px' : 'auto'
    toolbar.style.right = corner.endsWith('-right') ? '16px' : 'auto'
  }
  position.value = corner
  placeToolbar(corner)
  position.addEventListener('change', event => {
    if (!event.isTrusted) return
    placeToolbar(position.value)
    position.blur()
  }, listen)
  const close = makeButton(mode === 'pick' ? 'Done' : 'Close')
  header.append(status, position, close)
  toolbar.append(header)
  let cleanup = () => {}
  function stop() {
    controller.abort()
    host.remove()
    clearTimeout(timer)
    cleanup()
    if (globalThis.__dshStopPoiPicker === stop) delete globalThis.__dshStopPoiPicker
  }
  const timer = setTimeout(stop, lifetimeMs)
  globalThis.__dshStopPoiPicker = stop
  close.addEventListener('click', event => { if (event.isTrusted) stop() }, listen)
  window.addEventListener('hashchange', stop, listen)
  window.addEventListener('popstate', stop, listen)
  window.navigation?.addEventListener('currententrychange', () => { if (location.href !== pageUrl) stop() }, listen)

  function absoluteXPath(element) {
    const parts = []
    for (let node = element; node !== null; node = node.parentElement) {
      const named = node.namespaceURI === 'http://www.w3.org/1999/xhtml' && /^[a-z][a-z0-9_-]*$/i.test(node.localName)
      let index = 1
      for (let sibling = node.previousElementSibling; sibling !== null; sibling = sibling.previousElementSibling) {
        if (!named || (sibling.namespaceURI === node.namespaceURI && sibling.localName === node.localName)) index++
      }
      parts.unshift((named ? node.localName : '*') + '[' + index + ']')
    }
    return '/' + parts.join('/')
  }
  function sameStack(other) {
    return Array.isArray(other) && other.length === frameStack.length && other.every((part, index) => part === frameStack[index])
  }
  function crosshair() {
    const marker = document.createElement('div')
    Object.assign(marker.style, {
      position: 'absolute', width: '18px', height: '18px', pointerEvents: 'none',
      border: '2px solid #fbbf24', borderRadius: '50%', boxSizing: 'border-box',
      transform: 'translate(-9px,-9px)', boxShadow: '0 0 0 1px #172337',
    })
    return marker
  }
  function placeMarker(marker, x, y) {
    marker.style.left = x + 'px'
    marker.style.top = y + 'px'
  }
  function areaMarker() {
    const marker = document.createElement('div')
    Object.assign(marker.style, {
      position: 'absolute', boxSizing: 'border-box', pointerEvents: 'none', display: 'none',
      border: '2px dashed #fbbf24', background: 'rgba(251,191,36,.08)',
    })
    return marker
  }
  function placeArea(marker, point, area) {
    if (point === null || area === undefined || area === null) {
      marker.style.display = 'none'
      return
    }
    if (area.shape === 'circle') {
      if (!(area.radius > 0)) {
        marker.style.display = 'none'
        return
      }
      Object.assign(marker.style, {
        display: 'block', left: (point.x - area.radius) + 'px', top: (point.y - area.radius) + 'px',
        width: (area.radius * 2) + 'px', height: (area.radius * 2) + 'px', borderRadius: '50%',
      })
    } else {
      if (!(area.width > 0) && !(area.height > 0)) {
        marker.style.display = 'none'
        return
      }
      Object.assign(marker.style, {
        display: 'block', left: (point.x - area.width / 2) + 'px', top: (point.y - area.height / 2) + 'px',
        width: area.width + 'px', height: area.height + 'px', borderRadius: '0',
      })
    }
  }

  if (mode === 'pick') {
    const shield = document.createElement('div')
    Object.assign(shield.style, { position: 'absolute', inset: '0', pointerEvents: 'auto', cursor: 'crosshair' })
    const marker = crosshair()
    marker.style.display = 'none'
    const outline = document.createElement('div')
    Object.assign(outline.style, {
      position: 'absolute', boxSizing: 'border-box', border: '2px solid #60a5fa',
      background: 'rgba(96,165,250,.12)', pointerEvents: 'none', display: 'none',
    })
    const clickArea = areaMarker()
    shadow.append(shield, clickArea, marker, outline, toolbar)
    let selected = null
    let selectedFrame = null
    let hovered = null
    const previousChildren = []
    let point = null
    let area = { shape: 'circle', radius: 0, width: 0, height: 0 }
    let opening = false
    function render() {
      marker.style.display = point === null ? 'none' : 'block'
      if (point !== null) placeMarker(marker, point.x, point.y)
      placeArea(clickArea, point, area)
      const rect = selected?.isConnected ? selected.getBoundingClientRect() : undefined
      if (rect !== undefined && rect.width > 0 && rect.height > 0) {
        Object.assign(outline.style, {
          display: 'block', left: rect.left + 'px', top: rect.top + 'px',
          width: rect.width + 'px', height: rect.height + 'px',
        })
      } else outline.style.display = 'none'
      status.textContent = opening ? 'Editing point...' : selectedFrame !== null
        ? 'Frame selected. Enter it or add a point. Up widens, Down narrows.'
        : 'Click to add a point here. Up widens, Down narrows.'
    }
    function update(event) {
      if (opening) return
      shield.style.pointerEvents = 'none'
      let hit
      try { hit = document.elementFromPoint(event.clientX, event.clientY) }
      finally { shield.style.pointerEvents = 'auto' }
      if (hit === host || hit === null) return
      if (hit !== hovered || selected?.isConnected === false) {
        hovered = hit
        selected = hit
        previousChildren.length = 0
        selectedFrame = hit.localName === 'iframe' || hit.localName === 'frame' ? hit : null
      }
      point = { x: event.clientX, y: event.clientY }
      render()
    }
    async function sendSelected() {
      if (opening || point === null) return
      opening = true
      status.textContent = 'Opening point editor...'
      try {
        const result = await chrome.runtime.sendMessage({ type: 'DSH_POI_SELECTED', token, x: point.x, y: point.y })
        if (result?.ok !== true) throw new Error(result?.error ?? 'Could not open the point editor')
        // Keep the marker and zone visible while the editor previews changes.
        shield.style.pointerEvents = 'none'
        render()
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : String(error)
        opening = false
        shield.style.pointerEvents = 'auto'
      }
    }
    function onPreview(message) {
      if (message?.type !== 'DSH_POI_AREA_PREVIEW' || message.token !== token) return
      point = { x: message.x, y: message.y }
      area = message.area
      opening = true
      shield.style.pointerEvents = 'none'
      render()
    }
    chrome.runtime.onMessage.addListener(onPreview)
    cleanup = () => chrome.runtime.onMessage.removeListener(onPreview)
    async function drill(type, xpath) {
      const result = await chrome.runtime.sendMessage({ type, token, ...(xpath === undefined ? {} : { xpath }) })
      if (result?.ok === true) stop()
      else status.textContent = result?.error ?? 'Could not change frames'
    }
    function askFrame() {
      if (selectedFrame === null || opening) return
      const dialog = document.createElement('div')
      Object.assign(dialog.style, {
        position: 'absolute', left: '50%', top: '40%', transform: 'translate(-50%,-50%)',
        background: '#172337', color: '#fff', borderRadius: '8px', padding: '14px',
        boxShadow: '0 2px 12px rgba(0,0,0,.25)', font: '14px/1.4 system-ui, sans-serif',
        pointerEvents: 'auto', textAlign: 'center', zIndex: '1',
      })
      const label = document.createElement('div')
      label.textContent = 'Frame selected'
      label.style.marginBottom = '10px'
      const row = document.createElement('div')
      Object.assign(row.style, { display: 'flex', gap: '8px', justifyContent: 'center' })
      const enter = makeButton('Enter frame')
      const add = makeButton('Add point')
      const stay = makeButton('Stay')
      row.append(enter, add, stay)
      dialog.append(label, row)
      shadow.appendChild(dialog)
      const dismiss = () => dialog.remove()
      stay.addEventListener('click', event => { if (event.isTrusted) dismiss() }, listen)
      add.addEventListener('click', event => { if (event.isTrusted) { dismiss(); void sendSelected() } }, listen)
      enter.addEventListener('click', event => {
        if (!event.isTrusted) return
        dismiss()
        void drill('DSH_POI_ENTER_FRAME', absoluteXPath(selectedFrame))
      }, listen)
    }
    shield.addEventListener('pointermove', update, listen)
    shield.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      if (!event.isTrusted || opening) return
      update(event)
      if (selectedFrame !== null) askFrame()
      else void sendSelected()
    }, listen)
    window.addEventListener('keydown', event => {
      if (!event.isTrusted || event.target === host || opening) return
      if (event.key === 'ArrowRight' && selectedFrame !== null) {
        event.preventDefault()
        event.stopImmediatePropagation()
        void drill('DSH_POI_ENTER_FRAME', absoluteXPath(selectedFrame))
        return
      }
      if (event.key === 'ArrowLeft' && parentFrameId !== null && parentFrameId !== undefined) {
        event.preventDefault()
        event.stopImmediatePropagation()
        void drill('DSH_POI_LEAVE_FRAME')
        return
      }
      if (selected === null || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'ArrowUp') {
        const parent = selected.parentElement
        if (parent !== null) {
          previousChildren.push(selected)
          selected = parent
        }
      } else {
        const child = previousChildren.pop()
        if (child?.parentElement === selected) selected = child
        else selected = Array.from(selected.children)
          .find(element => element !== host && element.getClientRects().length > 0) ?? selected
      }
      selectedFrame = selected.localName === 'iframe' || selected.localName === 'frame' ? selected : null
      const rect = selected.getBoundingClientRect()
      point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      render()
    }, { ...listen, capture: true })
    window.addEventListener('scroll', render, { ...listen, capture: true })
    window.addEventListener('resize', render, listen)
    render()
  } else {
    const markers = document.createElement('div')
    const list = document.createElement('div')
    toolbar.style.width = '360px'
    Object.assign(list.style, { maxHeight: '60vh', overflow: 'auto', marginTop: '8px' })
    toolbar.append(list)
    shadow.append(markers, toolbar)
    let currentPoints = points
    let preview = null
    function renderList() {
      status.textContent = currentPoints.length === 0 ? 'No points for this site.' : 'Points on this site'
      markers.replaceChildren()
      list.replaceChildren()
      currentPoints.forEach((point, index) => {
        if (point.onCurrentPage && sameStack(point.frameStack)
          && point.x >= 0 && point.y >= 0 && point.x <= window.innerWidth && point.y <= window.innerHeight) {
          const zone = areaMarker()
          placeArea(zone, point, point.area)
          markers.appendChild(zone)
          const marker = crosshair()
          placeMarker(marker, point.x, point.y)
          marker.title = String(index + 1) + '. ' + point.text
          markers.appendChild(marker)
        }
        const row = document.createElement('div')
        Object.assign(row.style, { borderTop: '1px solid #53627a', padding: '8px 0' })
        const source = document.createElement('div')
        Object.assign(source.style, { fontSize: '12px', color: '#c6d2e4', overflowWrap: 'anywhere' })
        source.textContent = point.onCurrentPage ? (sameStack(point.frameStack) ? 'This frame' : 'Another frame') : point.pageUrl
        const description = document.createElement('div')
        description.textContent = String(index + 1) + '. ' + point.text
        const coordinates = document.createElement('code')
        coordinates.textContent = Math.round(point.x) + ', ' + Math.round(point.y)
        Object.assign(coordinates.style, { display: 'block', fontSize: '12px', color: '#c6d2e4', marginTop: '4px' })
        const actions = document.createElement('div')
        Object.assign(actions.style, { display: 'flex', gap: '6px', marginTop: '6px' })
        const edit = makeButton('Edit')
        const remove = makeButton('Delete')
        actions.append(edit, remove)
        row.append(source, description, coordinates, actions)
        list.appendChild(row)
        edit.addEventListener('click', async event => {
          if (!event.isTrusted) return
          const result = await chrome.runtime.sendMessage({ type: 'DSH_POI_OPEN_SAVED', token, id: point.id })
          if (result?.ok === true) {
            preview = { x: point.x, y: point.y, area: point.area }
            renderList()
          }
          status.textContent = result?.ok === true ? 'Opening point editor...' : result?.error ?? 'Could not open the point'
        }, listen)
        let lastClick
        remove.addEventListener('click', async event => {
          if (!event.isTrusted || event.button !== 0 || event.detail === 0) return
          const elapsed = event.timeStamp - lastClick
          if (lastClick === undefined || elapsed < 0 || elapsed > 200) {
            lastClick = event.timeStamp
            status.textContent = 'Click Delete again within 2 seconds to remove this point'
            setTimeout(() => { lastClick = undefined }, 2000)
            return
          }
          lastClick = undefined
          const result = await chrome.runtime.sendMessage({ type: 'DSH_POI_DELETE_SAVED', token, id: point.id })
          if (result?.ok === true) {
            currentPoints = result.points
            preview = null
            renderList()
          } else status.textContent = result?.error ?? 'Could not delete the point'
        }, listen)
      })
      if (preview !== null) {
        const zone = areaMarker()
        placeArea(zone, preview, preview.area)
        const marker = crosshair()
        placeMarker(marker, preview.x, preview.y)
        markers.append(zone, marker)
      }
    }
    function onUpdated(message) {
      if (message?.type === 'DSH_POI_LIST_UPDATED' && message.token === token) {
        currentPoints = message.points ?? []
        renderList()
      }
      if (message?.type === 'DSH_POI_AREA_PREVIEW' && message.token === token) {
        preview = { x: message.x, y: message.y, area: message.area }
        renderList()
      }
    }
    chrome.runtime.onMessage.addListener(onUpdated)
    cleanup = () => chrome.runtime.onMessage.removeListener(onUpdated)
    window.addEventListener('scroll', renderList, { ...listen, capture: true })
    window.addEventListener('resize', renderList, listen)
    renderList()
  }
  document.documentElement.appendChild(host)
  return true
}

function noteDraftKey(tabId) {
  return 'dshElementNoteDraft:' + tabId
}

function noteViewKey(tabId) {
  return 'dshElementNoteView:' + tabId
}

async function elementNoteAddress(rawUrl) {
  let url
  try { url = new URL(rawUrl) } catch { return undefined }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  url.username = ''
  url.password = ''
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url.href))
  const pageKey = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  return {
    pageKey,
    site: url.host,
    pageUrl: url.origin + url.pathname,
    originalUrl: url.href,
    canOpen: !url.search && !url.hash,
  }
}

const NOTE_TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_id', 'utm_term', 'utm_content',
  'utm_source_platform', 'utm_creative_format', 'utm_marketing_tactic',
  'gclid', 'dclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid', 'ttclid',
])
let noteRedirectTail = Promise.resolve()

/** Drop known tracking fields while keeping the page's path, route, and identifying query. */
function normalizedNoteUrl(rawUrl) {
  let url
  try { url = new URL(rawUrl) } catch { return undefined }
  if (!['http:', 'https:'].includes(url.protocol)) return undefined
  url.username = ''
  url.password = ''
  const fields = url.search.slice(1).split('&')
  const stable = fields.filter(field => !NOTE_TRACKING_PARAMS.has(field.split('=', 1)[0].toLowerCase())
    && !/^(?:zx|_)=[0-9]+$/u.test(field))
  if (stable.length !== fields.length) url.search = stable.join('&')
  return url
}

function pageNoteAddress(rawUrl) {
  return elementNoteAddress(normalizedNoteUrl(rawUrl)?.href)
}

function noteRedirectKey(tabId) {
  return 'dshNoteRedirect:' + tabId
}

function rememberNoteRedirect({ tabId, frameId, requestId, url, redirectUrl }) {
  if (!Number.isInteger(tabId) || tabId < 0 || frameId !== 0 || typeof requestId !== 'string') return
  const source = normalizedNoteUrl(url)
  const target = normalizedNoteUrl(redirectUrl)
  if (!source || !target || source.origin === target.origin || source.port !== target.port
    || source.hostname.replace(/^www\./u, '') !== target.hostname.replace(/^www\./u, '')
    || source.pathname !== target.pathname || source.search !== target.search || source.hash !== target.hash
    || (source.protocol !== target.protocol && !(source.protocol === 'http:' && target.protocol === 'https:'))) return

  // Keep only the destination page hash and the verified source origins for this tab.
  const key = noteRedirectKey(tabId)
  const write = noteRedirectTail.then(async () => {
    const [from, to, pending] = await Promise.all([
      elementNoteAddress(source.href), elementNoteAddress(target.href), chrome.storage.session.get(key),
    ])
    const previous = pending[key]
    const chain = previous?.requestId === requestId && previous.target === from.pageKey ? previous.origins : []
    const origins = [...new Set([...chain, source.origin])].slice(-8)
    await chrome.storage.session.set({ [key]: { requestId, target: to.pageKey, origins } })
  })
  noteRedirectTail = write.catch(() => {})
  return write
}

function clearNoteRedirectOnNavigation(tabId, url) {
  const key = noteRedirectKey(tabId)
  const write = noteRedirectTail.then(async () => {
    const redirect = (await chrome.storage.session.get(key))[key]
    if (redirect && redirect.target !== (await pageNoteAddress(url))?.pageKey) {
      await chrome.storage.session.remove(key)
    }
  })
  noteRedirectTail = write.catch(() => {})
  return write
}

async function noteLocationUrls(address, tabId) {
  const urls = new Set([address.originalUrl])
  await noteRedirectTail
  const key = noteRedirectKey(tabId)
  const redirect = (await chrome.storage.session.get(key))[key]
  if (redirect?.target === address.pageKey) {
    const url = new URL(address.originalUrl)
    for (const origin of redirect.origins) urls.add(origin + url.pathname + url.search + url.hash)
  }
  return urls
}

async function noteContextMatchingEnabled() {
  await ensureTrustedLocalStorage()
  const stored = await chrome.storage.local.get(NOTE_CONTEXT_MATCHING_KEY)
  return stored[NOTE_CONTEXT_MATCHING_KEY] === true
}

function noteReference(entry) {
  return { id: entry.id, xpath: entry.xpath }
}

function requireNoteReference(message) {
  const xpath = requireNoteXPath(message.xpath)
  const id = message.id
  if (id !== undefined && (typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id))) throw new Error('Invalid note ID')
  return { id, xpath }
}

function findNoteEntry(entries, { id, xpath }) {
  return id === undefined ? entries.find(entry => entry.id === undefined && entry.xpath === xpath)
    : entries.find(entry => entry.id === id)
}

function sameNoteAnchor(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

async function readSelectedNoteAnchor(value, sender) {
  if (!isRecord(value) || typeof value.tag !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/iu.test(value.tag)) return undefined
  const fields = [['role', 64], ['label', 120], ['heading', 120], ['elementId', 120], ['name', 120], ['kind', 300]]
  const anchor = { tag: value.tag }
  for (const [key, max] of fields) {
    const text = value[key]
    if (typeof text !== 'string' || text.length > max) return undefined
    anchor[key] = text
  }
  if (!anchor.label && !anchor.elementId && !anchor.name) return undefined
  if (sender.frameId !== 0) anchor.frame = (await elementNoteAddress(sender.url))?.pageUrl ?? null
  return anchor
}

function noteEntries(page) {
  return Array.isArray(page) ? page : page?.notes ?? []
}

function collectElementNotes(stored, address, scope = 'domain', policy) {
  const pages = Object.entries(stored).filter(([key, page]) => {
    if (address === undefined) return true
    return key === address.pageKey || (scope === 'domain' && page.site === address.site)
  })
  pages.sort(([aKey, a], [bKey, b]) => {
    const aCurrent = aKey === address?.pageKey
    const bCurrent = bKey === address?.pageKey
    if (aCurrent !== bCurrent) return aCurrent ? -1 : 1
    return (a.pageUrl ?? '').localeCompare(b.pageUrl ?? '') || aKey.localeCompare(bKey)
  })
  return pages.flatMap(([pageKey, page]) => {
    const onCurrentPage = pageKey === address?.pageKey
    const meta = onCurrentPage ? address : page
    return noteEntries(page)
      .filter(entry => !policy || policy.allows(entry.sourceUrl ?? page.originalUrl ?? page.pageUrl))
      .map(({ id, xpath, note, x, y, anchor }) => ({
        pageKey, ...(id === undefined ? {} : { id }), xpath, note, x, y,
        ...(anchor === undefined ? {} : { anchor }),
        pageUrl: meta.pageUrl ?? null, canOpen: meta.canOpen === true, onCurrentPage,
      }))
  })
}

function collectMasterElementNotes(stored) {
  return collectElementNotes(stored).map(({ anchor, ...entry }) => {
    const page = stored[entry.pageKey]
    const saved = findNoteEntry(noteEntries(page), entry)
    return { ...entry, site: page.site ?? null, originalUrl: saved?.sourceUrl ?? page.originalUrl ?? null }
  })
}

async function readNoteStore() {
  await ensureTrustedLocalStorage()
  const stored = (await chrome.storage.local.get(ELEMENT_NOTES_KEY))[ELEMENT_NOTES_KEY]
  return isRecord(stored) ? stored : {}
}

async function readElementNotes(params, policy) {
  const offset = params.offset ?? 0
  const limit = params.limit ?? 10
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a nonnegative integer')
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new Error('limit must be an integer between 1 and 20')
  const scope = params.scope === undefined ? 'domain' : params.scope
  if (!['domain', 'page', 'all'].includes(scope)) throw new Error('scope must be domain, page, or all')
  let tabId
  let tabUrl
  let all
  if (scope === 'all') {
    all = collectElementNotes(await readNoteStore(), undefined, scope, policy)
  } else {
    tabId = requireTabId(params.tabId)
    const tab = await chrome.tabs.get(tabId)
    tabUrl = tab.url
    const address = await pageNoteAddress(tabUrl)
    if (address === undefined) throw new Error('Element notes are available on HTTP and HTTPS pages')
    all = collectElementNotes(await readNoteStoreForAddress(address, tab), address, scope, policy)
  }
  const batch = all.slice(offset, offset + limit)
  const checkContext = tabId !== undefined && batch.some(entry => entry.onCurrentPage && entry.anchor)
    && await noteContextMatchingEnabled()
  // Resolve only notes in this result that belong to the exact current page.
  const targets = checkContext ? await runInFrame(tabId, 0, startElementNoteView, [{
    mode: 'resolve', expectedUrl: tabUrl,
    notes: batch.map(({ xpath, onCurrentPage, anchor }) => ({ xpath, onCurrentPage, anchor })),
  }]).catch(() => null) : null
  const notes = batch.map(({ anchor, ...entry }, index) => {
    if (!checkContext || !entry.onCurrentPage || !anchor) return entry
    const { x, y, ...note } = entry
    const target = targets?.[index]
    const targetStatus = target?.status ?? 'unavailable'
    if (targetStatus === 'matched') return { ...note, targetStatus, x: target.x, y: target.y }
    if (targetStatus === 'suggested') return { ...note, targetStatus, suggestedXPath: target.xpath }
    return { ...note, targetStatus }
  })
  const result = { scope, total: all.length, notes, notesHtml: formatElementNotes(notes) }
  if (tabId !== undefined) result.tabId = tabId
  if (offset + notes.length < all.length) result.nextOffset = offset + notes.length
  return result
}

function formatElementNotes(notes) {
  const escapeComment = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replace(/-{2,}/g, hyphens => '&#45;'.repeat(hyphens.length))
  return [
    '<!--- #-DSH-Chrome-Controller-Notes-# --->',
    ...notes.map(({ xpath, note, targetStatus }) => {
      const locator = targetStatus === undefined || targetStatus === 'matched' ? xpath : '[Note target ' + targetStatus + '. Check Page Notes.]'
      return '<!--- ' + escapeComment(locator) + ' = ' + escapeComment(note) + ' --->'
    }),
    '<!--- ##-DSH-Chrome-Controller-Notes-## --->',
  ].join('\n')
}

let noteWriteTail = Promise.resolve()

function writeNoteStore(mutate) {
  const write = noteWriteTail.then(async () => {
    const stored = await readNoteStore()
    if (mutate(stored)) await chrome.storage.local.set({ [ELEMENT_NOTES_KEY]: stored })
    return stored
  })
  noteWriteTail = write.catch(() => {})
  return write
}

async function readNoteStoreForAddress(address, tab) {
  const stored = await readNoteStore()
  if (Object.keys(stored).length === 0) return stored
  const urls = await noteLocationUrls(address, tab.id)
  const legacyKeys = new Map()
  if (Object.values(stored).some(page => typeof page?.originalUrl !== 'string')) {
    for (const legacy of await Promise.all([tab.url, ...urls].map(elementNoteAddress))) {
      if (legacy !== undefined) legacyKeys.set(legacy.pageKey, legacy.originalUrl)
    }
  }

  const aliases = current => Object.entries(current).flatMap(([key, page]) => {
    if (key === address.pageKey) return []
    const sourceUrl = page?.originalUrl ?? legacyKeys.get(key)
    return urls.has(normalizedNoteUrl(sourceUrl)?.href) ? [{ key, page, sourceUrl }] : []
  })
  const needsAddress = current => current[address.pageKey] !== undefined && current[address.pageKey].originalUrl === undefined
  if (aliases(stored).length === 0 && !needsAddress(stored)) return stored

  return writeNoteStore(current => {
    const moved = aliases(current)
    if (moved.length === 0 && !needsAddress(current)) return false
    const notes = [...noteEntries(current[address.pageKey])]
    for (const { key, page, sourceUrl } of moved) {
      for (const note of noteEntries(page)) {
        notes.push({ ...note, id: note.id ?? crypto.randomUUID(), sourceUrl: note.sourceUrl ?? sourceUrl })
      }
      delete current[key]
    }
    current[address.pageKey] = { ...address, notes }
    return true
  })
}

function requireNoteXPath(xpath) {
  // Chained frame paths look like `/main/frame >> /in/frame/element`; every
  // segment must be an absolute XPath evaluated in its parent document.
  if (typeof xpath !== 'string' || xpath.length > 4096 || /[\r\n]/u.test(xpath)) {
    throw new Error('This element does not have a supported XPath. Pick another element.')
  }
  const segments = xpath.split(' >> ')
  if (!segments.every(segment => segment.startsWith('/') && segment.length > 1)) {
    throw new Error('This element does not have a supported XPath. Pick another element.')
  }
  return xpath
}

function requireNoteText(note) {
  if (typeof note !== 'string' || note.trim() === '' || note.trim().length > 2000) {
    throw new Error('Enter a note of 1 to 2000 characters')
  }
  return note.trim()
}

function updateElementNote(draft, action, note) {
  return writeNoteStore(stored => {
    const page = stored[draft.pageKey]
    const current = noteEntries(page)
    const existing = draft.ref === undefined ? undefined : findNoteEntry(current, draft.ref)
    const remaining = current.filter(entry => entry !== existing)
    if (action === 'save' || action === 'reattach') {
      if (!existing && (draft.savedOnly || action === 'reattach')) throw new Error('This note has already been removed')
      if (!existing && draft.picked && current.some(entry => entry.xpath === draft.xpath
        && (!draft.contextMatching || entry.anchor === undefined || sameNoteAnchor(entry.anchor, draft.anchor)))) {
        throw new Error('A note was saved for this element. Open Page Notes to edit it.')
      }
      if (existing && draft.picked && (existing.xpath !== draft.ref.xpath || !sameNoteAnchor(existing.anchor, draft.previousAnchor))) {
        throw new Error('This note target changed. Reopen Page Notes and try again.')
      }
      if (!existing && remaining.length >= 30) throw new Error('This page already has at least 30 notes. Remove one before adding another.')
      const total = Object.values(stored).reduce((sum, page) => sum + noteEntries(page).length, 0)
      if (total >= 300 && !existing) {
        throw new Error('The extension has 300 saved notes. Remove an existing note before adding another.')
      }
      const entry = {
        ...existing, id: existing?.id ?? crypto.randomUUID(),
        xpath: draft.picked ? draft.xpath : existing?.xpath ?? draft.xpath,
        note: action === 'reattach' ? existing.note : note,
        ...(!existing && draft.sourceUrl ? { sourceUrl: draft.sourceUrl } : {}),
      }
      if (draft.picked) {
        if (draft.anchor) entry.anchor = draft.anchor
        else if (action === 'reattach') delete entry.anchor
        if (Number.isFinite(draft.x) && Number.isFinite(draft.y)) {
          entry.x = draft.x
          entry.y = draft.y
        } else {
          delete entry.x
          delete entry.y
        }
      }
      remaining.unshift(entry)
    }
    if (action === 'remove' && !existing) return false
    if (remaining.length === 0) delete stored[draft.pageKey]
    else if (draft.address !== undefined) stored[draft.pageKey] = { ...draft.address, notes: remaining }
    else if (Array.isArray(page)) stored[draft.pageKey] = remaining
    else stored[draft.pageKey] = { ...page, notes: remaining }
    return true
  })
}

async function resumeElementNotePicker(tabId, draft) {
  const key = noteDraftKey(tabId)
  try {
    const tab = await chrome.tabs.get(tabId)
    const address = await pageNoteAddress(tab.url)
    if (address?.pageKey !== draft.pageKey) return false
    const viewKey = noteViewKey(tabId)
    const pending = await chrome.storage.session.get([key, viewKey])
    if (pending[key]?.token !== draft.token || pending[viewKey]?.token !== draft.pickerToken) return false
    const picker = {
      mode: 'pick', token: draft.pickerToken, address, frameId: draft.frameId ?? 0,
      frameStack: draft.frameStack ?? [], parentFrameId: draft.parentFrameId ?? null,
      expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
    }
    await chrome.storage.session.set({ [key]: picker, [viewKey]: picker })
    const frameId = typeof draft.frameId === 'number' ? draft.frameId : 0
    let frameUrl = tab.url
    if (frameId !== 0) {
      const frame = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => undefined)
      if (frame?.url !== undefined) frameUrl = frame.url
    }
    const target = typeof draft.documentId === 'string' && frameId === 0
      ? { tabId, documentIds: [draft.documentId] }
      : { tabId, frameIds: [frameId] }
    const [result] = await chrome.scripting.executeScript({
      target,
      func: startElementNoteView,
      args: [{ mode: 'pick', token: picker.token, notes: [], lifetimeMs: ELEMENT_NOTE_DRAFT_MS,
        corner: draft.corner, expectedUrl: frameUrl, frameStack: picker.frameStack, parentFrameId: picker.parentFrameId,
        contextMatching: await noteContextMatchingEnabled() }],
    })
    return result?.result === true
  } catch {
    // The note is already saved even if the tab or original document is gone.
    return false
  }
}

async function refreshOpenNoteLists(pageKey) {
  const state = await chrome.storage.session.get(null)
  const stored = await readNoteStore()
  const contextMatching = await noteContextMatchingEnabled()
  const site = stored[pageKey]?.site
  await Promise.allSettled(Object.entries(state).map(async ([key, view]) => {
    if (!key.startsWith(noteViewKey('')) || view?.mode !== 'list' || view.expiresAt <= Date.now()) return
    if (site !== undefined && view.address.site !== site) return
    const tabId = Number(key.slice(noteViewKey('').length))
    await chrome.tabs.sendMessage(tabId, {
      type: 'DSH_NOTE_LIST_UPDATED', token: view.token, contextMatching,
      notes: collectElementNotes(stored, view.address),
    }, { frameId: 0 })
  }))
}

/**
 * Main-world key guard for note pick mode. While the picker host element exists
 * in the document, arrow keys are swallowed at window-capture so apps like
 * Excel Online cannot take them over. stopPropagation (not immediate) keeps the
 * picker's own isolated-world handler working. Once the picker closes and its
 * host is removed, keys flow to the page again.
 */
function installNoteKeyGuard() {
  if (globalThis.__dshNoteKeyGuardInstalled === true) return
  globalThis.__dshNoteKeyGuardInstalled = true
  window.addEventListener('keydown', event => {
    if (!event.isTrusted) return
    if (document.getElementById('dsh-note-picker-host') === null) return
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
  }, true)
}

/** Inject the note view into one frame of a tab. `view` carries token/mode/frame state. */
async function startPickerInFrame(tabId, view) {
  const frameId = view.frameId ?? 0
  let expectedUrl
  if (frameId === 0) {
    expectedUrl = (await chrome.tabs.get(tabId)).url
  } else {
    expectedUrl = (await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => undefined))?.url
  }
  if (view.mode === 'pick') {
    // Take over the arrow keys in the page's main world while picking.
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      world: 'MAIN',
      func: installNoteKeyGuard,
    }).catch(() => {})
  }
  const started = await runInFrame(tabId, frameId, startElementNoteView, [{
    mode: view.mode,
    token: view.token,
    notes: view.mode === 'list' ? view.notes ?? [] : [],
    lifetimeMs: ELEMENT_NOTE_DRAFT_MS,
    expectedUrl,
    useContextTarget: view.useContextTarget ?? false,
    frameStack: view.frameStack ?? [],
    parentFrameId: view.parentFrameId ?? null,
    contextMatching: await noteContextMatchingEnabled(),
    reattaching: view.reattach !== undefined,
  }])
  if (started !== true) throw new Error('Could not open element notes on this frame')
}

/**
 * Open note mode/list in one frame. Popup Note Mode starts in the top frame;
 * the user drills into a highlighted iframe with ArrowRight and back out with
 * ArrowLeft (frameStack holds one XPath segment per entered frame). A
 * right-click on a specific frame starts the picker in that frame with the
 * stack precomputed.
 */
async function openElementNoteView(tab, mode, useContextTarget = false, frameId = 0, frameStack = [], parentFrameId = null, reattach) {
  const tabId = requireTabId(tab?.id)
  const address = await pageNoteAddress(tab.url)
  if (address === undefined) throw new Error('Open an HTTP or HTTPS page to use element notes')
  if (reattach !== undefined && address.pageKey !== reattach.pageKey) throw new Error('Open the original page to reattach this note')
  const token = crypto.randomUUID()
  const stored = await readNoteStoreForAddress(address, tab)
  const notes = mode === 'list' ? collectElementNotes(stored, address) : []
  const view = {
    mode, token, address, notes, useContextTarget,
    frameId, frameStack, parentFrameId, ...(reattach === undefined ? {} : { reattach }),
    expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
  }
  const state = { [noteViewKey(tabId)]: view }
  if (mode === 'pick') state[noteDraftKey(tabId)] = view
  await chrome.storage.session.set(state)
  await startPickerInFrame(tabId, view)
  return { ok: true }
}

/**
 * Runs in a parent frame: return the absolute XPath of the <iframe> that hosts
 * the child frame with the given URL. Matches by normalized src, then by
 * contentDocument location for same-origin frames, then falls back to a sole
 * iframe when the parent has exactly one.
 */
function matchFrameXPath(childUrl) {
  function absoluteXPath(element) {
    const parts = []
    for (let node = element; node !== null; node = node.parentElement) {
      const named = node.namespaceURI === 'http://www.w3.org/1999/xhtml'
        && /^[a-z][a-z0-9_-]*$/i.test(node.localName)
      let index = 1
      for (let sibling = node.previousElementSibling; sibling !== null; sibling = sibling.previousElementSibling) {
        if (!named || (sibling.namespaceURI === node.namespaceURI && sibling.localName === node.localName)) index++
      }
      parts.unshift((named ? node.localName : '*') + '[' + index + ']')
    }
    return '/' + parts.join('/')
  }
  const normalize = url => {
    try {
      const u = new URL(url, location.href)
      return u.origin + u.pathname
    } catch {
      return String(url)
    }
  }
  const target = normalize(childUrl)
  const frames = [...document.querySelectorAll('iframe, frame')]
  let match = frames.find(f => {
    const src = f.getAttribute('src')
    return src !== null && src !== '' && normalize(src) === target
  })
  if (match === undefined) {
    match = frames.find(f => {
      try {
        return f.contentDocument !== null && normalize(f.contentDocument.location.href) === target
      } catch {
        return false
      }
    })
  }
  if (match === undefined && frames.length === 1) match = frames[0]
  return match === undefined ? null : absoluteXPath(match)
}

/**
 * XPath segments of the frames above `frameId`, outermost first, so a picked
 * element in that frame becomes `/seg1 >> /seg2 >> /leaf`.
 */
async function frameChainSegments(tabId, frameId) {
  try {
    if (frameId === 0) return []
    const frames = await chrome.webNavigation.getAllFrames({ tabId })
    const byId = new Map(frames.map(f => [f.frameId, f]))
    const chain = []
    let current = byId.get(frameId)
    while (current !== undefined && current.frameId !== 0) {
      chain.unshift(current)
      current = byId.get(current.parentFrameId)
    }
    if (current === undefined || chain.length === 0) return []
    const segments = []
    for (const frame of chain) {
      const xp = await runInFrame(tabId, frame.parentFrameId, matchFrameXPath, [frame.url])
      if (typeof xp !== 'string' || !xp.startsWith('/')) return []
      segments.push(xp)
    }
    return segments
  } catch {
    return []
  }
}

/** Runs in a parent frame: record each child frame's URL onto its <iframe> via postMessage. */
function noteFrameProbeListener() {
  if (globalThis.__dshNoteProbeListener === true) return
  globalThis.__dshNoteProbeListener = true
  window.addEventListener('message', event => {
    const url = event.data?.dshNoteFrameProbe
    if (typeof url !== 'string') return
    for (const f of document.querySelectorAll('iframe, frame')) {
      if (f.contentWindow === event.source) f.dataset.dshChildUrl = url
    }
  })
}

/** Runs in a child frame: tell the parent this frame's URL (works cross-origin). */
function noteFrameProbe() {
  try { parent.postMessage({ dshNoteFrameProbe: location.href }, '*') } catch {}
}

/**
 * Given an <iframe> element's XPath in `parentFrameId`, find the child frame it
 * hosts. Child frames announce their URL via postMessage (matched by
 * contentWindow identity, so cross-origin frames work); src and sole-child are
 * fallbacks.
 *
 * Excel Online and similar apps often create iframes with `about:blank` or no
 * `src`, then populate them via JavaScript. In those cases
 * `chrome.webNavigation.getAllFrames` may report `about:blank` while the frame's
 * own `location.href` (delivered by the postMessage probe) is the real app URL.
 * Matching therefore tries: probe URL, src attribute, probe URL against ALL
 * tab frames (catches post-navigation about:blank frames), and finally the
 * sole-child fallback.
 */
async function resolveChildFrameId(tabId, parentFrameId, iframeXPath) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => [])
  const children = frames.filter(f => f.parentFrameId === parentFrameId)
  if (children.length === 0) {
    throw new Error('No child frames found in this frame. The selected element may not be an <iframe>, or its frame is not yet loaded.')
  }
  await runInFrame(tabId, parentFrameId, noteFrameProbeListener, []).catch(() => {})
  await Promise.allSettled(children.map(f => runInFrame(tabId, f.frameId, noteFrameProbe, []).catch(() => {})))
  const normalize = url => {
    try {
      const u = new URL(url, 'http://placeholder.invalid/')
      return u.origin + u.pathname
    } catch {
      return String(url)
    }
  }
  // Probes are async; poll briefly for the dataset to appear.
  let childUrl = null
  let src = null
  for (let attempt = 0; attempt < 10 && childUrl === null; attempt++) {
    const info = await runInFrame(tabId, parentFrameId, xpath => {
      try {
        const el = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue
        return el instanceof Element ? { childUrl: el.dataset.dshChildUrl ?? null, src: el.getAttribute('src') } : null
      } catch {
        return null
      }
    }, [iframeXPath]).catch(() => null)
    if (info !== null) {
      childUrl = info.childUrl
      src = info.src
    }
    if (childUrl === null) await new Promise(resolve => setTimeout(resolve, 100))
  }
  let match
  // Strategy 1: match by the child frame's own location.href (postMessage probe).
  if (typeof childUrl === 'string' && childUrl !== '') {
    match = children.find(f => normalize(f.url) === normalize(childUrl))
  }
  // Strategy 2: match by the iframe's src attribute.
  if (match === undefined && typeof src === 'string' && src !== '') {
    match = children.find(f => normalize(f.url) === normalize(src))
  }
  // Strategy 3: about:blank / post-navigation fallback. When webNavigation still
  // reports about:blank but the probe delivered a real URL, match that URL against
  // every frame in the tab (not just children of this parent).
  if (match === undefined && typeof childUrl === 'string' && childUrl !== '') {
    const allMatch = frames.find(f => normalize(f.url) === normalize(childUrl))
    if (allMatch !== undefined && allMatch.parentFrameId === parentFrameId) {
      match = allMatch
    }
  }
  // Strategy 4: sole-child fallback.
  if (match === undefined && children.length === 1) match = children[0]
  if (match === undefined) {
    const detail = children.map(c => `frameId=${c.frameId},url=${c.url ?? '(blank)'}`).join('; ')
    console.error('[dsh-browser] resolveChildFrameId: no match', { tabId, parentFrameId, iframeXPath, children, childUrl, src })
    throw new Error(`Could not match the selected iframe to a child frame. Child frames: ${detail}. For cross-origin or about:blank iframes (common in Excel Online), make sure the frame has finished loading, then try again.`)
  }
  return match.frameId
}

/**
 * Drill into a highlighted iframe (ArrowRight) or back out to the parent frame
 * (ArrowLeft) while note mode is open. Keeps the same picker token; frameStack
 * accumulates one XPath segment per entered frame.
 */
async function handleFrameDrill(tabId, key, draft, sender, message) {
  const enter = message.type === 'DSH_NOTE_ENTER_FRAME'
  if (enter) {
    const iframeXPath = requireNoteXPath(message.xpath)
    const childFrameId = await resolveChildFrameId(tabId, sender.frameId, iframeXPath)
    if (childFrameId === undefined) throw new Error('That element is not a frame, or its frame could not be found')
    const view = {
      ...draft,
      frameId: childFrameId,
      parentFrameId: sender.frameId,
      frameStack: [...(draft.frameStack ?? []), iframeXPath],
      expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
    }
    await chrome.storage.session.set({ [key]: view, [noteViewKey(tabId)]: view })
    await startPickerInFrame(tabId, view)
    return { ok: true, frameId: childFrameId }
  }
  const parentFrameId = draft.parentFrameId
  if (parentFrameId === null || parentFrameId === undefined) throw new Error('Already at the top frame')
  const stack = (draft.frameStack ?? []).slice(0, -1)
  const view = {
    ...draft,
    frameId: parentFrameId,
    parentFrameId: parentFrameId === 0 ? null : (await chrome.webNavigation.getFrame({ tabId, frameId: parentFrameId }).catch(() => undefined))?.parentFrameId ?? null,
    frameStack: stack,
    expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
  }
  await chrome.storage.session.set({ [key]: view, [noteViewKey(tabId)]: view })
  await startPickerInFrame(tabId, view)
  return { ok: true, frameId: parentFrameId }
}

async function refreshPoiLists(pageKey) {
  const state = await chrome.storage.session.get(null)
  const stored = await readPoiStore()
  const site = stored[pageKey]?.site
  await Promise.allSettled(Object.entries(state).map(async ([key, view]) => {
    if (!key.startsWith(poiViewKey('')) || view?.mode !== 'list' || view.expiresAt <= Date.now()) return
    if (site !== undefined && view.address.site !== site) return
    const tabId = Number(key.slice(poiViewKey('').length))
    await chrome.tabs.sendMessage(tabId, {
      type: 'DSH_POI_LIST_UPDATED', token: view.token,
      points: collectPois(stored, view.address),
    }, { frameId: view.frameId ?? 0 })
  }))
}

async function handlePoiFrameDrill(tabId, draft, sender, message) {
  const enter = message.type === 'DSH_POI_ENTER_FRAME'
  if (enter) {
    const iframeXPath = requireNoteXPath(message.xpath)
    const childFrameId = await resolveChildFrameId(tabId, sender.frameId, iframeXPath)
    const view = {
      ...draft,
      frameId: childFrameId,
      parentFrameId: sender.frameId,
      frameStack: [...(draft.frameStack ?? []), iframeXPath],
      expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
    }
    await chrome.storage.session.set({ [poiViewKey(tabId)]: view })
    await startPoiInFrame(tabId, view)
    return { ok: true, frameId: childFrameId }
  }
  const parentFrameId = draft.parentFrameId
  if (parentFrameId === null || parentFrameId === undefined) throw new Error('Already at the top frame')
  const view = {
    ...draft,
    frameId: parentFrameId,
    parentFrameId: parentFrameId === 0 ? null
      : (await chrome.webNavigation.getFrame({ tabId, frameId: parentFrameId }).catch(() => undefined))?.parentFrameId ?? null,
    frameStack: (draft.frameStack ?? []).slice(0, -1),
    expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
  }
  await chrome.storage.session.set({ [poiViewKey(tabId)]: view })
  await startPoiInFrame(tabId, view)
  return { ok: true, frameId: parentFrameId }
}

async function handlePoiMessage(message, sender) {
  if (sender.id !== chrome.runtime.id) throw new Error('Invalid point request')
  const popup = chrome.runtime.getURL('popup.html')
  if (message.type === 'DSH_POI_ALL') {
    const manager = popup + '?allPois=1'
    if (message.action === 'open' && sender.url === popup) {
      await chrome.windows.create({ url: manager, type: 'popup', focused: true, width: 720, height: 760 })
      return { ok: true }
    }
    if (sender.url !== manager) throw new Error('Open All Points from the extension popup')
    if (message.action === 'list') return { ok: true, points: collectMasterPois(await readPoiStore()) }
    if (message.action !== 'save' && message.action !== 'remove') throw new Error('Unknown point action')
    if (typeof message.pageKey !== 'string' || !/^[a-f0-9]{64}$/u.test(message.pageKey)) throw new Error('Invalid point page')
    const id = requirePoiId(message.id)
    const draft = { pageKey: message.pageKey, id, savedOnly: true }
    const stored = await updatePoi(draft, message.action, message.text, message.area)
    void refreshPoiLists(message.pageKey).catch(() => {})
    return { ok: true, points: collectMasterPois(stored) }
  }
  if (message.type === 'DSH_POI_MODE' || message.type === 'DSH_POI_LIST') {
    if (sender.url !== popup) throw new Error('Open points of interest from the extension popup')
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    return openPoiView(tab, message.type === 'DSH_POI_MODE' ? 'pick' : 'list')
  }
  if (message.type === 'DSH_POI_EDITOR') return poiEditorMessage(message, sender)
  const fromPage = ['DSH_POI_SELECTED', 'DSH_POI_OPEN_SAVED', 'DSH_POI_DELETE_SAVED',
    'DSH_POI_ENTER_FRAME', 'DSH_POI_LEAVE_FRAME'].includes(message.type)
  if (!fromPage || sender.tab === undefined) throw new Error('Invalid point request')
  const tabId = requireTabId(sender.tab.id)
  const draft = (await chrome.storage.session.get(poiViewKey(tabId)))[poiViewKey(tabId)]
  if (draft === undefined || typeof message.token !== 'string' || draft.token !== message.token
    || draft.expiresAt <= Date.now()) {
    throw new Error('This view expired. Open points of interest again from the extension popup.')
  }
  if (sender.frameId !== (draft.frameId ?? 0)) throw new Error('Invalid point request')
  if (message.type === 'DSH_POI_ENTER_FRAME' || message.type === 'DSH_POI_LEAVE_FRAME') {
    return handlePoiFrameDrill(tabId, draft, sender, message)
  }
  const address = await elementNoteAddress(sender.tab.url)
  if (address?.pageKey !== draft.address.pageKey) {
    throw new Error('The page changed. Open points of interest again from the extension popup.')
  }
  if (message.type === 'DSH_POI_SELECTED') {
    if (!Number.isFinite(message.x) || !Number.isFinite(message.y)) throw new Error('A point requires finite viewport coordinates')
    if (message.x < 0 || message.y < 0 || message.x > 10000 || message.y > 10000) throw new Error('The point is outside the viewport')
    const frameUrl = sender.frameId === 0 ? sender.tab.url
      : (await chrome.webNavigation.getFrame({ tabId, frameId: sender.frameId }).catch(() => undefined))?.url
    return openPoiEditor(tabId, draft, { x: message.x, y: message.y, frameUrl })
  }
  const id = requirePoiId(message.id)
  const point = collectPois(await readPoiStore(), address).find(item => item.id === id)
  if (point === undefined) throw new Error('This point is no longer on the list. Reopen Page Points.')
  if (point.pageKey !== address.pageKey) throw new Error('Open the point\'s original page before editing it')
  if (message.type === 'DSH_POI_DELETE_SAVED') {
    if (draft.mode !== 'list') throw new Error('Open Page Points from the extension popup')
    const stored = await updatePoi({ pageKey: address.pageKey, id }, 'remove')
    void refreshPoiLists(address.pageKey).catch(() => {})
    return { ok: true, points: collectPois(stored, address) }
  }
  if (draft.mode !== 'list') throw new Error('Open Page Points from the extension popup')
  return openPoiEditor(tabId, draft, { ...point, savedOnly: true })
}

async function handleElementNoteMessage(message, sender) {
  if (sender.id !== chrome.runtime.id) throw new Error('Invalid note request')
  const popup = chrome.runtime.getURL('popup.html')
  const fromEditor = sender.url?.startsWith(popup + '?') === true

  const manager = popup + '?allNotes=1'
  if (message.type === 'DSH_NOTE_ALL') {
    if (message.action === 'open' && sender.url === popup) {
      await chrome.windows.create({ url: manager, type: 'popup', focused: true, width: 680, height: 720 })
      return { ok: true }
    }
    if (sender.url !== manager) throw new Error('Open All Notes from the extension popup')
    if (message.action === 'list') return { ok: true, notes: collectMasterElementNotes(await readNoteStore()) }
    if (message.action !== 'save' && message.action !== 'remove') throw new Error('Unknown note action')
    if (typeof message.pageKey !== 'string' || !/^[a-f0-9]{64}$/u.test(message.pageKey)) throw new Error('Invalid note page')
    const ref = requireNoteReference(message)
    const note = message.action === 'save' ? requireNoteText(message.note) : undefined
    const stored = await updateElementNote({ pageKey: message.pageKey, ref, savedOnly: true }, message.action, note)
    void refreshOpenNoteLists(message.pageKey).catch(() => {})
    return { ok: true, notes: collectMasterElementNotes(stored) }
  }

  if (message.type === 'DSH_NOTE_MODE' || message.type === 'DSH_NOTE_LIST') {
    if (sender.url !== popup) throw new Error('Open the notes from the extension popup')
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    return openElementNoteView(tab, message.type === 'DSH_NOTE_MODE' ? 'pick' : 'list')
  }

  const editingSaved = message.type === 'DSH_NOTE_OPEN_SAVED'
  const deletingSaved = message.type === 'DSH_NOTE_DELETE_SAVED'
  const reattachingSaved = message.type === 'DSH_NOTE_REATTACH'
  const fromList = editingSaved || deletingSaved || reattachingSaved
  const fromPage = fromList || message.type === 'DSH_NOTE_SELECTED'
    || message.type === 'DSH_NOTE_ENTER_FRAME' || message.type === 'DSH_NOTE_LEAVE_FRAME'
  if (fromPage ? sender.tab === undefined : !fromEditor) {
    throw new Error('Invalid note request')
  }
  const tabId = requireTabId(fromPage ? sender.tab.id : message.tabId)
  const key = noteDraftKey(tabId)
  const sourceKey = fromList ? noteViewKey(tabId) : key
  const draft = (await chrome.storage.session.get(sourceKey))[sourceKey]
  if (draft === undefined || typeof message.token !== 'string' || draft.token !== message.token
    || draft.expiresAt <= Date.now()) {
    throw new Error('This view expired. Open the notes again from the extension popup.')
  }

  if (fromList && draft.mode !== 'list') throw new Error('Open Page Notes from the extension popup')
  if (fromPage) {
    // The picker runs in a single frame at a time; the message must come from
    // that frame. The note stays keyed to the top page, with the entered-frame
    // chain folded into the XPath (`/frame >> /element`).
    if (sender.frameId !== (draft.frameId ?? 0)) throw new Error('Invalid note request')
    if (message.type === 'DSH_NOTE_ENTER_FRAME' || message.type === 'DSH_NOTE_LEAVE_FRAME') {
      return handleFrameDrill(tabId, key, draft, sender, message)
    }
    if (!fromList && draft.mode !== 'pick') throw new Error('Open Note Mode from the extension popup')
    const address = await pageNoteAddress(sender.tab.url)
    if (address?.pageKey !== draft.address.pageKey) {
      throw new Error('The page changed. Open the notes again from the extension popup.')
    }
    const pageKey = fromList ? message.pageKey : address.pageKey
    if (typeof pageKey !== 'string' || !/^[a-f0-9]{64}$/u.test(pageKey)) throw new Error('Invalid note page')
    const page = (await readNoteStore())[pageKey]
    const entries = noteEntries(page)
    const xpath = fromList ? requireNoteXPath(message.xpath)
      : requireNoteXPath([...(draft.frameStack ?? []), requireNoteXPath(message.xpath)].join(' >> '))
    const contextMatching = !fromList && await noteContextMatchingEnabled()
    const anchor = contextMatching ? await readSelectedNoteAnchor(message.anchor, sender) : undefined
    let entry
    if (fromList) {
      entry = findNoteEntry(entries, requireNoteReference(message))
      if (!entry || (pageKey !== address.pageKey && page?.site !== address.site)) {
        throw new Error('This note is no longer on the list. Reopen Page Notes.')
      }
      if (deletingSaved) {
        const stored = await updateElementNote({ pageKey, ref: noteReference(entry) }, 'remove')
        return { ok: true, notes: collectElementNotes(stored, address) }
      }
      if (reattachingSaved) {
        if (pageKey !== address.pageKey) throw new Error('Open the original page to reattach this note')
        return openElementNoteView(await chrome.tabs.get(tabId), 'pick', false, 0, [], null, {
          pageKey, ref: noteReference(entry), previousAnchor: entry.anchor,
        })
      }
    } else if (draft.reattach !== undefined) {
      const latest = (await chrome.storage.session.get(key))[key]
      const tab = await chrome.tabs.get(tabId)
      const frame = typeof sender.documentId === 'string'
        ? await chrome.webNavigation.getFrame({ tabId, frameId: sender.frameId }).catch(() => undefined) : undefined
      if (latest?.token !== draft.token || tab.url !== sender.tab.url
        || (typeof sender.documentId === 'string' && frame?.documentId !== sender.documentId)) {
        throw new Error('The page or note picker changed. Reopen Page Notes.')
      }
      await updateElementNote({
        ...draft.reattach, address, xpath, anchor, picked: true, x: message.x, y: message.y,
      }, 'reattach')
      const current = await chrome.storage.session.get([key, noteViewKey(tabId)])
      if (current[key]?.token === draft.token && current[noteViewKey(tabId)]?.token === draft.token) {
        await chrome.storage.session.remove(key)
        const active = await chrome.tabs.get(tabId).catch(() => undefined)
        if (active?.url === tab.url) await openElementNoteView(active, 'list').catch(() => {})
      }
      void refreshOpenNoteLists(pageKey).catch(() => {})
      return { ok: true }
    } else {
      const matches = entries.filter(saved => saved.xpath === xpath
        && (!contextMatching || saved.anchor === undefined || sameNoteAnchor(saved.anchor, anchor)))
      if (matches.length > 1) throw new Error('Multiple notes use this path. Edit the intended note in Page Notes.')
      entry = matches[0]
    }

    const editorToken = crypto.randomUUID()
    const editorDraft = {
      token: editorToken, pageKey, xpath, x: message.x, y: message.y, expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
      ...(entry ? { ref: noteReference(entry), savedOnly: true } : {}),
    }
    if (!editingSaved) {
      editorDraft.address = address
      if (!entry) {
        const pickedAddress = await elementNoteAddress(sender.tab.url)
        if (pickedAddress.originalUrl !== address.originalUrl) editorDraft.sourceUrl = pickedAddress.originalUrl
      }
      editorDraft.picked = true
      editorDraft.anchor = anchor
      editorDraft.previousAnchor = entry?.anchor
      editorDraft.contextMatching = contextMatching
      editorDraft.pickerToken = draft.token
      editorDraft.documentId = sender.documentId
      editorDraft.frameId = sender.frameId
      editorDraft.frameStack = draft.frameStack ?? []
      editorDraft.parentFrameId = draft.parentFrameId ?? null
      editorDraft.corner = typeof message.corner === 'string' && /^(top|bottom)-(left|right)$/u.test(message.corner)
        ? message.corner : 'top-right'
    }
    await chrome.storage.session.set({ [key]: editorDraft })
    const editor = new URL(popup)
    editor.searchParams.set('noteTab', String(tabId))
    editor.searchParams.set('noteToken', editorToken)
    try {
      await chrome.windows.create({ url: editor.href, type: 'popup', focused: true, width: 480, height: 460 })
    } catch (error) {
      const current = (await chrome.storage.session.get(key))[key]
      if (current?.token === editorToken) {
        if (editingSaved) await chrome.storage.session.remove(key)
        else await chrome.storage.session.set({ [key]: draft })
      }
      throw error
    }
    return { ok: true }
  }

  if (draft.xpath === undefined) throw new Error('No element has been selected')
  if (message.action === 'read') {
    const stored = await readNoteStore()
    const entry = draft.ref === undefined ? undefined : findNoteEntry(noteEntries(stored[draft.pageKey]), draft.ref)
    const x = typeof entry?.x === 'number' ? entry.x : typeof draft.x === 'number' ? draft.x : undefined
    const y = typeof entry?.y === 'number' ? entry.y : typeof draft.y === 'number' ? draft.y : undefined
    return {
      ok: true,
      xpath: draft.xpath,
      note: entry?.note,
      ...(typeof x === 'number' && typeof y === 'number' ? { x, y } : {}),
    }
  }
  if (!['save', 'remove', 'cancel'].includes(message.action)) throw new Error('Unknown note action')
  const note = message.action === 'save' ? requireNoteText(message.note) : undefined
  if (message.action !== 'cancel') {
    if (draft.anchor && !await noteContextMatchingEnabled()) delete draft.anchor
    await updateElementNote(draft, message.action, note)
    void refreshOpenNoteLists(draft.pageKey).catch(() => {})
  }

  const canResume = draft.pickerToken !== undefined && typeof draft.documentId === 'string'
  const resumed = canResume && await resumeElementNotePicker(tabId, draft)
  if (!resumed) {
    const current = (await chrome.storage.session.get(key))[key]
    if (current?.token === draft.token) await chrome.storage.session.remove(key)
  }
  return { ok: true, resumed }
}

/** Runs in Chrome's isolated world. Notes are edited in the extension window. */
function startElementNoteView({
  mode, token, notes, lifetimeMs, corner = 'top-right', expectedUrl, useContextTarget = false,
  frameStack = [], parentFrameId = null, contextMatching = false, reattaching = false,
}) {
  if (document.contentType !== 'text/html') throw new Error('Element notes require an HTML document')
  if (expectedUrl !== undefined && window === window.top && location.href !== expectedUrl) return false

  const anchorFields = ['tag', 'role', 'label', 'heading', 'elementId', 'name', 'kind']

  function shortText(value, max = 120) {
    const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
    return text.length <= max ? text : ''
  }

  function ariaLabel(element) {
    if (!element) return ''
    const root = element.getRootNode()
    const ids = element.getAttribute('aria-labelledby')?.trim().split(/\s+/u) ?? []
    const label = ids.map(id => root.getElementById?.(id)?.textContent ?? '').join(' ')
    return shortText(label) || shortText(element.getAttribute('aria-label'))
  }

  function nearbyHeading(element, cache) {
    const selector = 'fieldset, section, article, form, main, [role="region"], [role="group"]'
    const body = element.ownerDocument.body
    let scope = element.parentElement?.closest(selector) ?? body
    while (scope) {
      if (!cache.has(scope)) {
        cache.set(scope, { label: ariaLabel(scope), headings: [...scope.querySelectorAll('legend, h1, h2, h3, h4, h5, h6, [role="heading"]')] })
      }
      const { label, headings } = cache.get(scope)
      if (label) return label
      let preceding
      for (const heading of headings) {
        if (heading === element || (heading.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)) preceding = heading
        else break
      }
      const text = shortText((preceding ?? (headings.length === 1 ? headings[0] : undefined))?.textContent)
      if (text) return text
      scope = scope === body ? null : scope.parentElement?.closest(selector) ?? body
    }
    return ''
  }

  function describeNoteTarget(element, headings = new Map()) {
    const tag = element.localName
    let kind = tag === 'input' || tag === 'button' ? shortText(element.type, 64) : ''
    if (tag === 'a' && element.hasAttribute('href')) {
      try {
        const url = new URL(element.getAttribute('href'), element.ownerDocument.baseURI)
        kind = ['http:', 'https:'].includes(url.protocol) ? shortText(url.origin + url.pathname, 300) : url.protocol
      } catch {}
    }
    const role = shortText(element.getAttribute('role')?.trim().split(/\s+/u)[0], 64)
      || (tag === 'a' && kind ? 'link' : tag === 'textarea' ? 'textbox' : tag === 'select' ? 'combobox' : tag)
    const formText = ['input', 'textarea', 'select'].includes(tag) || element.isContentEditable
    const buttonText = tag === 'input' && ['button', 'submit', 'reset'].includes(kind)
      ? element.getAttribute('value') : ''
    const label = ariaLabel(element)
      || shortText(Array.from(element.labels ?? [], label => label.textContent).join(' '))
      || shortText(element.getAttribute('alt'))
      || shortText(formText ? buttonText : element.innerText ?? element.textContent)
      || shortText(element.getAttribute('title')) || shortText(element.getAttribute('placeholder'))
    return {
      tag, role, label, heading: nearbyHeading(element, headings), elementId: shortText(element.getAttribute('id')),
      name: shortText(element.getAttribute('name')), kind,
    }
  }

  function elementAtXPath(doc, xpath) {
    const result = doc.evaluate(xpath, doc, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue
    return result?.nodeType === 1 && result.id !== 'dsh-note-picker-host' ? result : null
  }

  function notePath(xpath) {
    const segments = xpath.split(' >> ')
    const leaf = segments.pop()
    let doc = document
    try {
      for (const segment of segments) {
        const frame = elementAtXPath(doc, segment)
        // Resolve within the original frame path. An inaccessible frame cannot
        // supply a target, even if the same leaf XPath exists in the top page.
        if (!frame || !['iframe', 'frame'].includes(frame.localName) || !frame.contentDocument) return null
        doc = frame.contentDocument
      }
      return { doc, frames: segments, saved: elementAtXPath(doc, leaf) }
    } catch {
      return null
    }
  }

  function noteTarget(entry, cache, enabled = contextMatching) {
    const path = notePath(entry.xpath)
    if (!path) return { status: 'unavailable', element: null }
    const { doc, frames, saved } = path
    const anchor = entry.anchor
    if (!enabled || !anchor) return { status: 'saved_path', element: saved, doc }
    try {
      if (frames.length > 0 && (!anchor.frame || anchor.frame !== doc.location.origin + doc.location.pathname)) {
        return { status: 'unavailable', element: null, doc }
      }
      // A bounded search needs to see every candidate before claiming a match.
      const candidates = anchor.elementId
        ? doc.querySelectorAll('#' + CSS.escape(anchor.elementId)) : doc.getElementsByTagName(anchor.tag)
      if (candidates.length > 5_000) return { status: 'unavailable', element: null, doc }
      let match
      for (const candidate of candidates) {
        if (candidate.localName !== anchor.tag || candidate.id === 'dsh-note-picker-host') continue
        let description = cache.elements.get(candidate)
        if (!description) {
          description = describeNoteTarget(candidate, cache.headings)
          cache.elements.set(candidate, description)
        }
        if (anchorFields.some(key => description[key] !== anchor[key])) continue
        if (!candidate.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue
        if (match) return { status: 'ambiguous', element: null, doc }
        match = candidate
      }
      if (!match) return { status: 'missing', element: null, doc }
      if (match === saved) return { status: 'matched', element: match, doc }
      return { status: 'suggested', element: match, doc, xpath: [...frames, absoluteXPath(match)].join(' >> ') }
    } catch {
      return { status: 'unavailable', element: null, doc }
    }
  }

  function noteTargetCache() {
    return { elements: new Map(), headings: new Map() }
  }

  if (mode === 'resolve') {
    const cache = noteTargetCache()
    return notes.map(note => {
      if (!note.onCurrentPage || !note.anchor) return null
      const target = noteTarget(note, cache, true)
      if (target.status === 'suggested') return { status: 'suggested', xpath: target.xpath }
      if (target.status !== 'matched') return { status: target.status }
      const rect = target.element.getBoundingClientRect()
      return { status: 'matched', x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })
  }

  globalThis.__dshStopNotePicker?.()
  const controller = new AbortController()
  const listen = { signal: controller.signal }
  const pageUrl = location.href
  const host = document.createElement('div')
  host.id = 'dsh-note-picker-host'
  for (const [name, value] of Object.entries({
    all: 'initial', position: 'fixed', inset: '0', 'z-index': '2147483647',
    'pointer-events': 'none', overflow: 'hidden',
  })) host.style.setProperty(name, value, 'important')
  const shadow = host.attachShadow({ mode: 'closed' })
  const toolbar = document.createElement('section')
  toolbar.setAttribute('aria-label', mode === 'pick' ? 'Note Mode' : 'Page Notes')
  Object.assign(toolbar.style, {
    position: 'absolute', maxWidth: 'calc(100% - 32px)',
    boxSizing: 'border-box', pointerEvents: 'auto', padding: '12px', borderRadius: '8px',
    background: '#172337', color: '#fff', boxShadow: '0 2px 12px rgba(0,0,0,.25)',
    font: '14px/1.4 system-ui, sans-serif',
  })
  const header = document.createElement('div')
  Object.assign(header.style, {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px',
  })
  const status = document.createElement('span')
  status.setAttribute('role', 'status')

  function makeButton(label) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    Object.assign(button.style, {
      font: 'inherit', color: '#fff', background: '#293a54', border: '1px solid #73839e',
      borderRadius: '4px', padding: '4px 8px', cursor: 'pointer',
    })
    return button
  }

  const position = document.createElement('select')
  position.setAttribute('aria-label', 'Panel position')
  Object.assign(position.style, {
    font: 'inherit', color: '#fff', background: '#293a54', border: '1px solid #73839e',
    borderRadius: '4px', padding: '4px',
  })
  for (const [value, label] of [
    ['top-left', 'Top left'], ['top-right', 'Top right'],
    ['bottom-left', 'Bottom left'], ['bottom-right', 'Bottom right'],
  ]) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    position.append(option)
  }
  function placeToolbar(value) {
    corner = value
    toolbar.style.top = corner.startsWith('top-') ? '16px' : 'auto'
    toolbar.style.bottom = corner.startsWith('bottom-') ? '16px' : 'auto'
    toolbar.style.left = corner.endsWith('-left') ? '16px' : 'auto'
    toolbar.style.right = corner.endsWith('-right') ? '16px' : 'auto'
  }
  position.value = corner
  placeToolbar(corner)
  position.addEventListener('change', event => {
    if (!event.isTrusted) return
    placeToolbar(position.value)
    position.blur()
  }, listen)
  const close = makeButton(reattaching ? 'Cancel' : mode === 'pick' ? 'Done' : 'Close')
  header.append(status, position, close)
  toolbar.append(header)

  let cleanup = () => {}
  function stop() {
    controller.abort()
    host.remove()
    clearTimeout(timer)
    cleanup()
    if (globalThis.__dshStopNotePicker === stop) delete globalThis.__dshStopNotePicker
  }

  const timer = setTimeout(stop, lifetimeMs)
  globalThis.__dshStopNotePicker = stop
  close.addEventListener('click', event => { if (event.isTrusted) stop() }, listen)
  window.addEventListener('hashchange', stop, listen)
  window.addEventListener('popstate', stop, listen)
  window.navigation?.addEventListener('currententrychange', () => { if (location.href !== pageUrl) stop() }, listen)

  function makeOutline() {
    const outline = document.createElement('div')
    Object.assign(outline.style, {
      position: 'absolute', boxSizing: 'border-box', border: '2px solid #60a5fa',
      background: 'rgba(96,165,250,.12)', pointerEvents: 'none', display: 'none',
    })
    return outline
  }

  function noteViewportRect(element) {
    if (!element?.isConnected) return null
    let { top, left, width, height } = element.getBoundingClientRect()
    let doc = element.ownerDocument
    while (doc !== document) {
      const frame = doc.defaultView?.frameElement
      if (!frame || !frame.isConnected) return null
      const outer = frame.getBoundingClientRect()
      const scaleX = frame.offsetWidth > 0 ? outer.width / frame.offsetWidth : 1
      const scaleY = frame.offsetHeight > 0 ? outer.height / frame.offsetHeight : 1
      left = outer.left + (frame.clientLeft + left) * scaleX
      top = outer.top + (frame.clientTop + top) * scaleY
      width *= scaleX
      height *= scaleY
      doc = frame.ownerDocument
    }
    return { top, left, width, height }
  }

  function drawOutline(outline, element, active = false) {
    const rect = noteViewportRect(element)
    const visible = rect !== null && rect.width > 0 && rect.height > 0
    outline.style.display = visible ? 'block' : 'none'
    if (visible) {
      Object.assign(outline.style, {
        left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px',
        borderColor: active ? '#fbbf24' : '#60a5fa',
      })
    }
    return visible
  }

  async function openEditor(type, details) {
    const result = await chrome.runtime.sendMessage({ type, token, corner, ...details })
    if (result?.ok !== true) throw new Error(result?.error ?? 'Could not open the note editor')
  }

  function showPicker() {
    const shield = document.createElement('div')
    Object.assign(shield.style, { position: 'absolute', inset: '0', pointerEvents: 'auto', cursor: 'crosshair' })
    const outline = makeOutline()
    shadow.append(shield, outline, toolbar)
    const captured = useContextTarget ? globalThis.__dshNoteContext : undefined
    delete globalThis.__dshNoteContext
    const age = captured === undefined ? Infinity : performance.now() - captured.time
    const target = captured?.url === pageUrl && age >= 0 && age <= 60_000 ? captured.element.deref() : undefined
    let hovered = target?.isConnected && target.ownerDocument === document ? target : null
    let selected = hovered
    let contextSelection = selected !== null
    const previousChildren = []
    let opening = false
    const useSelection = selected === null ? null : makeButton(reattaching ? 'Reattach here' : 'Add note')
    if (useSelection !== null) {
      header.insertBefore(useSelection, close)
      useSelection.addEventListener('click', event => {
        if (event.isTrusted) void openSelection()
      }, listen)
    }
    // Click-to-drill into a highlighted iframe (arrow keys can be swallowed by
    // apps like Excel Online, so the buttons are the reliable path). While
    // inside a frame only that frame's picker is active; Back returns up.
    const enterFrame = makeButton('Enter frame')
    header.insertBefore(enterFrame, close)
    enterFrame.addEventListener('click', event => {
      if (!event.isTrusted || selected === null) return
      if (selected.localName !== 'iframe' && selected.localName !== 'frame') return
      void chrome.runtime.sendMessage({ type: 'DSH_NOTE_ENTER_FRAME', token, xpath: absoluteXPath(selected) })
        .then(result => {
          if (result?.ok === true) stop()
          else status.textContent = result?.error ?? 'Enter frame failed'
        }, error => {
          status.textContent = error instanceof Error ? error.message : String(error)
        })
    }, listen)
    const back = parentFrameId === null || parentFrameId === undefined ? null : makeButton('Back')
    if (back !== null) {
      header.insertBefore(back, close)
      back.addEventListener('click', event => {
        if (event.isTrusted) void chrome.runtime.sendMessage({ type: 'DSH_NOTE_LEAVE_FRAME', token })
          .then(result => {
            if (result?.ok === true) stop()
            else status.textContent = result?.error ?? 'Leave frame failed'
          }, error => {
            status.textContent = error instanceof Error ? error.message : String(error)
          })
      }, listen)
    }

    function renderSelection() {
      drawOutline(outline, selected)
      const target = selected === null ? 'an element' : '<' + selected.localName + '>'
      const isFrame = selected !== null && (selected.localName === 'iframe' || selected.localName === 'frame')
      const chainNote = frameStack.length > 0 ? 'In frame ' + frameStack[frameStack.length - 1] + '. ' : ''
      let hint = 'Up widens, Down narrows.'
      if (isFrame) hint = 'Use "Enter frame" (or Right) to go inside it. ' + hint
      if (back !== null) hint = 'Use "Back" (or Left) to go up a frame. ' + hint
      status.textContent = chainNote + (contextSelection && selected !== null
        ? 'Selected ' + target + '. ' + hint
        : (reattaching ? 'Click to reattach to ' : 'Click to select ') + target + '. ' + hint)
      if (useSelection !== null) useSelection.disabled = selected === null || opening
      enterFrame.disabled = selected === null || !isFrame || opening
    }

    function updateHover(event) {
      // Keep the right-click selection while the pointer travels to the toolbar.
      if (contextSelection && selected?.isConnected) return
      contextSelection = false
      shield.style.pointerEvents = 'none'
      let hit
      try { hit = document.elementFromPoint(event.clientX, event.clientY) }
      finally { shield.style.pointerEvents = 'auto' }
      if (hit === host) hit = null
      // Pointer over the picker UI (toolbar/dialog): keep the current selection
      // so toolbar buttons like "Enter frame" still see it.
      if (hit === null) return
      // Keep the keyboard choice until the pointer moves to another element.
      if (hit === hovered && selected?.isConnected !== false) return
      hovered = hit
      selected = hit
      previousChildren.length = 0
    }

    async function openSelection() {
      if (opening || selected === null || !selected.isConnected) return
      opening = true
      if (useSelection !== null) useSelection.disabled = true
      status.textContent = reattaching ? 'Reattaching note...' : 'Opening note editor...'
      try {
        // Capture the viewport point at which the user is placing the note, so
        // DSH can point the LLM at where to click (e.g. inside iframes such as
        // Excel Online where X,Y identifies the element in that frame).
        const rect = selected.getBoundingClientRect()
        const x = rect.left + rect.width / 2
        const y = rect.top + rect.height / 2
        const anchor = contextMatching ? describeNoteTarget(selected) : undefined
        await openEditor('DSH_NOTE_SELECTED', { xpath: absoluteXPath(selected), x, y, anchor })
        stop()
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : String(error)
        opening = false
        if (useSelection !== null) useSelection.disabled = false
      }
    }

    renderSelection()
    shield.addEventListener('pointermove', event => {
      if (opening) return
      updateHover(event)
      renderSelection()
    }, listen)
    shield.addEventListener('pointerleave', () => {
      if (!contextSelection) outline.style.display = 'none'
    }, listen)
    // Inline confirm when an iframe is clicked: "Go inside this frame?"
    function askEnterFrame() {
      if (opening || selected === null) return
      if (selected.localName !== 'iframe' && selected.localName !== 'frame') return
      const dialog = document.createElement('div')
      Object.assign(dialog.style, {
        position: 'absolute', left: '50%', top: '40%', transform: 'translate(-50%,-50%)',
        background: '#172337', color: '#fff', borderRadius: '8px', padding: '14px',
        boxShadow: '0 2px 12px rgba(0,0,0,.25)', font: '14px/1.4 system-ui, sans-serif',
        pointerEvents: 'auto', textAlign: 'center', zIndex: '1',
      })
      const label = document.createElement('div')
      label.textContent = 'Go inside this frame?'
      label.style.marginBottom = '10px'
      const row = document.createElement('div')
      row.style.display = 'flex'
      row.style.gap = '8px'
      row.style.justifyContent = 'center'
      const yes = makeButton('Enter frame')
      const no = makeButton('Stay')
      row.append(yes, no)
      dialog.append(label, row)
      shadow.appendChild(dialog)
      const dismiss = () => dialog.remove()
      no.addEventListener('click', event => { if (event.isTrusted) dismiss() }, listen)
      yes.addEventListener('click', event => {
        if (!event.isTrusted) return
        dismiss()
        void chrome.runtime.sendMessage({ type: 'DSH_NOTE_ENTER_FRAME', token, xpath: absoluteXPath(selected) })
          .then(result => {
            if (result?.ok === true) stop()
            else status.textContent = result?.error ?? 'Enter frame failed'
          }, error => {
            status.textContent = error instanceof Error ? error.message : String(error)
          })
      }, listen)
    }

    shield.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      if (!event.isTrusted || opening) return
      updateHover(event)
      // Clicking an iframe asks whether to go inside instead of opening the
      // note editor for the frame element itself.
      if (selected !== null && (selected.localName === 'iframe' || selected.localName === 'frame')) {
        askEnterFrame()
        return
      }
      void openSelection()
    }, listen)
    window.addEventListener('keydown', event => {
      if (!event.isTrusted || event.target === host || opening) return
      if (event.key === 'ArrowRight' && selected !== null
        && (selected.localName === 'iframe' || selected.localName === 'frame')) {
        event.preventDefault()
        event.stopImmediatePropagation()
        void chrome.runtime.sendMessage({ type: 'DSH_NOTE_ENTER_FRAME', token, xpath: absoluteXPath(selected) })
          .then(result => {
            if (result?.ok === true) stop()
            else status.textContent = result?.error ?? 'Enter frame failed'
          }, error => {
            status.textContent = error instanceof Error ? error.message : String(error)
          })
        return
      }
      if (event.key === 'ArrowLeft' && parentFrameId !== null && parentFrameId !== undefined) {
        event.preventDefault()
        event.stopImmediatePropagation()
        void chrome.runtime.sendMessage({ type: 'DSH_NOTE_LEAVE_FRAME', token })
          .then(result => {
            if (result?.ok === true) stop()
            else status.textContent = result?.error ?? 'Leave frame failed'
          }, error => {
            status.textContent = error instanceof Error ? error.message : String(error)
          })
        return
      }
      if (selected === null || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'ArrowUp') {
        const parent = selected.parentElement
        if (parent !== null) {
          previousChildren.push(selected)
          selected = parent
        }
      } else {
        const child = previousChildren.pop()
        if (child?.parentElement === selected) selected = child
        else {
          selected = Array.from(selected.children)
            .find(element => element !== host && element.getClientRects().length > 0) ?? selected
        }
      }
      renderSelection()
    }, { ...listen, capture: true })
    window.addEventListener('scroll', () => drawOutline(outline, selected), { ...listen, capture: true })
    window.addEventListener('resize', () => drawOutline(outline, selected), listen)
  }

  function showNotes() {
    const outlines = document.createElement('div')
    const list = document.createElement('div')
    toolbar.style.width = '340px'
    Object.assign(list.style, { maxHeight: '60vh', overflow: 'auto', marginTop: '8px' })
    toolbar.append(list)
    shadow.append(outlines, toolbar)
    let rows = []
    let activeNote
    let animationFrame
    let lookupTimer
    let needsLookup = false
    let opening = false

    function scheduleLookup() {
      if (!contextMatching) {
        scheduleDraw(true)
      } else if (lookupTimer === undefined) {
        lookupTimer = setTimeout(() => {
          lookupTimer = undefined
          scheduleDraw(true)
        }, 120)
      }
    }

    function draw(resolve) {
      animationFrame = undefined
      if (location.href !== pageUrl) {
        stop()
        return
      }
      const cache = resolve ? noteTargetCache() : undefined
      const documents = resolve ? new Set([document]) : undefined
      for (const row of rows) {
        if (!row.onCurrentPage) continue
        if (resolve) {
          const target = noteTarget(row, cache)
          row.element = target.element
          row.targetStatus = target.status
          if (target.doc) documents.add(target.doc)
        }
        const visible = drawOutline(row.outline, row.element, row.key === activeNote || row.targetStatus === 'suggested')
        row.locate.disabled = !visible
        const message = row.targetStatus === 'ambiguous' ? 'Multiple matches. Reattach this note.'
          : row.targetStatus === 'missing' ? 'Context changed. Reattach this note.'
          : row.targetStatus === 'unavailable' ? 'Target unavailable. Reattach this note.'
          : row.targetStatus === 'suggested' ? 'Suggested match. Reattach to confirm.'
          : !visible ? (row.element === null ? 'Element not found' : 'Element is hidden')
          : contextMatching && row.targetStatus === 'saved_path' ? 'Saved XPath. Reattach to capture context.' : ''
        row.unavailable.textContent = message
        row.unavailable.hidden = message === ''
      }
      if (documents) {
        observer.disconnect()
        for (const doc of documents) observer.observe(doc, observeOptions)
      }
    }

    function scheduleDraw(resolve = false) {
      needsLookup ||= resolve
      if (animationFrame !== undefined) return
      animationFrame = requestAnimationFrame(() => {
        const resolveNow = needsLookup
        needsLookup = false
        draw(resolveNow)
      })
    }

    function render(entries) {
      status.textContent = entries.length === 0 ? 'No notes for this site.' : 'Notes on this site'
      rows = entries.map(({ id, xpath, note, pageKey, pageUrl, canOpen, onCurrentPage, anchor }, index) => {
        const number = String(index + 1)
        const row = document.createElement('div')
        Object.assign(row.style, { borderTop: '1px solid #53627a', padding: '8px 0' })
        const source = document.createElement('div')
        Object.assign(source.style, { fontSize: '12px', color: '#c6d2e4', overflowWrap: 'anywhere' })
        if (onCurrentPage) {
          source.textContent = 'This page'
        } else if (canOpen) {
          const link = document.createElement('a')
          link.href = pageUrl
          link.target = '_blank'
          link.rel = 'noopener noreferrer'
          link.textContent = pageUrl
          link.style.color = '#bfdbfe'
          source.append(link)
        } else {
          source.textContent = pageUrl + ' (page variant)'
        }
        const description = document.createElement('div')
        description.textContent = number + '. ' + note
        Object.assign(description.style, { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginBottom: '6px' })
        const actions = document.createElement('div')
        Object.assign(actions.style, { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px' })
        const locate = makeButton('Locate')
        locate.setAttribute('aria-label', 'Locate note ' + number)
        const reattach = makeButton('Reattach')
        reattach.setAttribute('aria-label', 'Reattach note ' + number)
        const edit = makeButton('Edit')
        edit.setAttribute('aria-label', 'Edit note ' + number)
        const remove = makeButton('Delete')
        remove.title = 'Double-click within 200 ms to delete'
        remove.setAttribute('aria-label', 'Delete note ' + number + ' with two clicks within 200 milliseconds')
        const unavailable = document.createElement('span')
        unavailable.hidden = true
        locate.disabled = true
        if (onCurrentPage) actions.append(locate, reattach)
        actions.append(edit, remove, unavailable)
        row.append(source, description, actions)

        const outline = makeOutline()
        const badge = document.createElement('span')
        badge.textContent = number
        Object.assign(badge.style, {
          position: 'absolute', top: '0', left: '0', background: '#172337', color: '#fff',
          padding: '1px 5px', borderRadius: '0 0 4px 0', font: '600 12px/1.5 system-ui, sans-serif',
        })
        outline.append(badge)
        const view = { key: id ?? xpath, xpath, anchor, onCurrentPage, row, outline, locate, unavailable, element: null }
        locate.addEventListener('click', event => {
          if (!event.isTrusted) return
          const target = noteTarget(view, noteTargetCache())
          target.element?.scrollIntoView({ block: 'center', inline: 'nearest' })
          activeNote = view.key
          scheduleDraw(true)
        })
        reattach.addEventListener('click', async event => {
          if (!event.isTrusted || opening) return
          opening = true
          reattach.disabled = true
          try {
            await openEditor('DSH_NOTE_REATTACH', { xpath, pageKey, id })
          } catch (error) {
            status.textContent = error instanceof Error ? error.message : String(error)
          } finally {
            opening = false
            reattach.disabled = false
          }
        }, listen)
        edit.addEventListener('click', async event => {
          if (!event.isTrusted || opening) return
          opening = true
          edit.disabled = true
          try {
            await openEditor('DSH_NOTE_OPEN_SAVED', { xpath, pageKey, id })
          } catch (error) {
            status.textContent = error instanceof Error ? error.message : String(error)
          } finally {
            opening = false
            edit.disabled = false
          }
        })
        let firstDeleteClick
        remove.addEventListener('click', async event => {
          if (!event.isTrusted || event.button !== 0 || event.detail === 0 || opening) return
          const elapsed = event.timeStamp - firstDeleteClick
          if (firstDeleteClick === undefined || elapsed < 0 || elapsed > 200) {
            firstDeleteClick = event.timeStamp
            return
          }
          firstDeleteClick = undefined
          opening = true
          remove.disabled = true
          try {
            const result = await chrome.runtime.sendMessage({ type: 'DSH_NOTE_DELETE_SAVED', token, xpath, pageKey, id })
            if (result?.ok !== true) throw new Error(result?.error ?? 'Could not delete the note')
            if (!controller.signal.aborted) render(result.notes)
          } catch (error) {
            status.textContent = error instanceof Error ? error.message : String(error)
          } finally {
            opening = false
            remove.disabled = false
          }
        })
        return view
      })
      list.replaceChildren(...rows.map(row => row.row))
      outlines.replaceChildren(...rows.filter(row => row.onCurrentPage).map(row => row.outline))
      scheduleDraw(true)
    }

    function onNotesUpdated(message, sender) {
      if (sender.id !== chrome.runtime.id || message?.type !== 'DSH_NOTE_LIST_UPDATED'
        || message.token !== token || !Array.isArray(message.notes)) return
      contextMatching = message.contextMatching === true
      render(message.notes)
    }
    const observeOptions = { childList: true, subtree: true, attributes: true, characterData: true }
    const observer = new MutationObserver(scheduleLookup)
    observer.observe(document, observeOptions)
    chrome.runtime.onMessage.addListener(onNotesUpdated)
    window.addEventListener('scroll', () => scheduleDraw(), { ...listen, capture: true })
    window.addEventListener('resize', () => scheduleDraw(), listen)
    window.addEventListener('load', event => {
      if (['iframe', 'frame'].includes(event.target?.localName)) scheduleLookup()
    }, { ...listen, capture: true })
    cleanup = () => {
      clearTimeout(lookupTimer)
      observer.disconnect()
      chrome.runtime.onMessage.removeListener(onNotesUpdated)
      if (animationFrame !== undefined) cancelAnimationFrame(animationFrame)
    }
    render(notes)
  }

  function absoluteXPath(element) {
    const parts = []
    for (let node = element; node !== null; node = node.parentElement) {
      // Use positional wildcards for SVG and MathML to avoid namespace prefixes.
      const named = node.namespaceURI === 'http://www.w3.org/1999/xhtml'
        && /^[a-z][a-z0-9_-]*$/i.test(node.localName)
      let index = 1
      for (let sibling = node.previousElementSibling; sibling !== null; sibling = sibling.previousElementSibling) {
        if (!named || (sibling.namespaceURI === node.namespaceURI && sibling.localName === node.localName)) index++
      }
      parts.unshift((named ? node.localName : '*') + '[' + index + ']')
    }
    return '/' + parts.join('/')
  }

  window.addEventListener('keydown', event => {
    if (event.isTrusted && event.key === 'Escape') {
      event.preventDefault()
      event.stopImmediatePropagation()
      stop()
    }
  }, { ...listen, capture: true })
  document.documentElement.append(host)
  if (mode === 'pick') showPicker()
  else showNotes()
  return true
}

/** Runs inside the target frame: snapshot payload plus a best-effort grid-cell dump. */
function frameSnapshotPayload(maxChars) {
  // Mask common token patterns in returned strings; other secret formats can remain.
  const redact = value => String(value)
    .replace(/(access_token(?:=|%3D))[^&"'\s]+/gi, '$1<redacted>')
    .replace(/(["']access_token["']\s*:\s*["'])[^"']+/gi, '$1<redacted>')
    .replace(/(authorization["']?\s*[:=]\s*["']?bearer\s+)[^"'\s]+/gi, '$1<redacted>')
  const text = redact(document.body?.innerText ?? '').slice(0, maxChars)
  const links = Array.from(document.querySelectorAll('a[href]')).slice(0, 100).map(link => ({
    text: redact(link.innerText || link.getAttribute('aria-label') || '').trim().slice(0, 240),
    url: redact(link.href),
  }))
  const cells = Array.from(document.querySelectorAll('[role="gridcell"],[role="rowheader"],[role="columnheader"],[aria-rowindex]'))
    .slice(0, 2000)
    .map(el => ({
      role: el.getAttribute('role') === null ? null : redact(el.getAttribute('role')),
      label: redact(el.getAttribute('aria-label') || '').slice(0, 200),
      text: redact(el.textContent || '').trim().slice(0, 200),
    }))
    .filter(cell => cell.label !== '' || cell.text !== '')
  const inputs = Array.from(document.querySelectorAll('input, [contenteditable="true"]'))
    .slice(0, 60)
    .map(el => {
      const raw = String(el.value ?? el.textContent ?? '')
      const isJsonState = /json|context/i.test(el.id ?? '')
      return {
        id: el.id ? redact(el.id) : null,
        cls: redact(el.className).slice(0, 80),
        label: redact(el.getAttribute('aria-label') || '').slice(0, 120),
        valueLength: raw.length,
        value: redact(raw).slice(0, isJsonState ? 60_000 : 200),
      }
    })
  let usedRange = null
  try {
    const ctx = document.querySelector('#m_excelWebRenderer_ewaCtl_m_workbookContextJson')
    if (ctx !== null) usedRange = JSON.parse(ctx.value)?.ActiveSheetProcessedDataResult?.UR ?? null
  } catch { usedRange = null }
  const rectOf = el => {
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
  }
  const rects = {}
  for (const sel of [
    '#FormulaBar-NameBox-input',
    '#formulaBarTextDivId_textElement',
    '#m_excelWebRenderer_ewaCtl_okboxButton',
    '#m_excelWebRenderer_ewaCtl_cancelboxButton',
    '.ewr-grdcontarea-grid',
    '.ewr-sheettable',
  ]) {
    const el = document.querySelector(sel)
    if (el !== null) rects[sel] = rectOf(el)
  }
  const canvasRects = Array.from(document.querySelectorAll('canvas'))
    .slice(0, 8)
    .map(c => ({ cls: redact(c.className).slice(0, 60), ...rectOf(c) }))
  return {
    title: redact(document.title),
    url: redact(location.href),
    text,
    links,
    inputs,
    usedRange,
    rects,
    canvasRects,
    officeGlobals: Object.getOwnPropertyNames(window)
      .filter(k => /^(Office|Excel|_ExcelJs|Ewa|WAC)/i.test(k))
      .slice(0, 30),
    hasOffice: typeof Office !== 'undefined',
    hasExcel: typeof Excel !== 'undefined',
    grid: {
      cellCount: cells.length,
      cells,
      canvasCount: document.querySelectorAll('canvas').length,
      gridRoleCount: document.querySelectorAll('[role="grid"]').length,
    },
  }
}

/** Runs inside the target frame: outerHTML of the document or one CSS-selected element. */
function frameHtmlPayload(selector, maxChars) {
  let root = document.documentElement
  if (selector !== undefined && selector !== null) {
    const el = document.querySelector(selector)
    if (el === null) throw new Error('The CSS selector did not match an element')
    root = el
  }
  const html = root?.outerHTML ?? ''
  return { html: html.slice(0, maxChars), totalChars: html.length, truncated: html.length > maxChars }
}

/** Runs inside the target frame: evaluate one expression. MV3 CSP may block the Function constructor. */
function frameEvalPayload(expression) {
  try {
    const fn = new Function('return (' + expression + ')')
    return { ok: true, value: fn() }
  } catch (error) {
    return { ok: false, error: 'Frame evaluation blocked or failed: ' + String(error?.message ?? error) }
  }
}

/** Report API shapes only, without returning workbook values or credentials. */
async function frameWorkbookProbePayload() {
  const names = ['Ewa', '_Ewa', 'Excel', 'Office', '_ExcelJs', 'Wac']
  const identifier = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/u
  const safeKeys = value => {
    if (value === null || !['object', 'function'].includes(typeof value)) return { count: 0, names: [] }
    const keys = Object.keys(value)
      .filter(key => identifier.test(key))
    return { count: keys.length, names: keys.slice(0, 60) }
  }
  const shape = (value, includePrototype = true) => {
    const type = typeof value
    if (value === null) return { type: 'null' }
    if (!['object', 'function'].includes(type)) return { type }
    if (Array.isArray(value)) return { type: 'array', length: value.length }
    if (ArrayBuffer.isView(value)) return { type: 'typed-array', length: value.length ?? 0 }
    const names = Object.getOwnPropertyNames(value)
      .filter(name => identifier.test(name)
        && (type !== 'function' || !['length', 'name', 'arguments', 'caller', 'prototype'].includes(name)))
    const members = names.slice(0, 80).map(name => {
      const descriptor = Object.getOwnPropertyDescriptor(value, name)
      if (descriptor === undefined) return { name, type: 'unavailable' }
      if (!Object.hasOwn(descriptor, 'value')) return { name, type: 'accessor' }
      const member = descriptor.value
      return { name, type: member === null ? 'null' : typeof member,
        ...(typeof member === 'function' ? { arity: member.length } : {}) }
    })
    let prototype
    if (includePrototype) {
      const parent = Object.getPrototypeOf(value)
      if (parent !== null && parent !== Object.prototype && parent !== Function.prototype) {
        prototype = shape(parent, false)
      }
    }
    return {
      type,
      ...(type === 'function' ? { arity: value.length } : {}),
      memberCount: names.length,
      members,
      truncated: names.length > members.length,
      ...(prototype === undefined ? {} : { prototype }),
    }
  }
  const memberInfo = (owner, name) => {
    const descriptor = Object.getOwnPropertyDescriptor(owner, name)
    if (descriptor === undefined) return { name, type: 'unavailable' }
    if (!Object.hasOwn(descriptor, 'value')) return { name, type: 'accessor' }
    const value = descriptor.value
    return { name, type: value === null ? 'null' : typeof value,
      ...(typeof value === 'function' ? { arity: value.length } : {}) }
  }
  const gridDetails = grid => {
    if (grid === null || !['object', 'function'].includes(typeof grid)) return null
    const relevant = /range|values?|cell|sheet|model|workbook|data|get|a1/iu
    const prototype = Object.getPrototypeOf(grid)
    const prototypeNames = prototype === null ? [] : Object.getOwnPropertyNames(prototype)
      .filter(name => identifier.test(name))
    const ownNames = Object.getOwnPropertyNames(grid).filter(name => identifier.test(name))
    const objectMembers = []
    for (const name of ownNames) {
      const descriptor = Object.getOwnPropertyDescriptor(grid, name)
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) continue
      const value = descriptor.value
      if (value === null || typeof value !== 'object') continue
      try {
        const own = Object.getOwnPropertyNames(value).filter(key => identifier.test(key))
        const parent = Object.getPrototypeOf(value)
        const inherited = parent === null ? [] : Object.getOwnPropertyNames(parent)
          .filter(key => identifier.test(key))
        objectMembers.push({
          name,
          result: {
            type: Array.isArray(value) ? 'array' : 'object',
            ...(Array.isArray(value) ? { length: value.length } : {}),
            ownMemberCount: own.length,
            ownMembers: own.slice(0, 32).map(key => memberInfo(value, key)),
            prototypeMemberCount: inherited.length,
            prototypeMembers: inherited.slice(0, 32).map(key => memberInfo(parent, key)),
          },
          relevantOwn: own.filter(key => relevant.test(key)).slice(0, 80)
            .map(key => memberInfo(value, key)),
          relevantPrototype: inherited.filter(key => relevant.test(key)).slice(0, 80)
            .map(key => memberInfo(parent, key)),
        })
      } catch {
        objectMembers.push({ name, type: 'unreadable' })
      }
      if (objectMembers.length >= 32) break
    }
    return {
      ownMemberCount: ownNames.length,
      relevantOwn: ownNames.filter(name => relevant.test(name)).slice(0, 100)
        .map(name => memberInfo(grid, name)),
      prototypeMemberCount: prototypeNames.length,
      prototypeMembers: prototypeNames.slice(0, 500).map(name => memberInfo(prototype, name)),
      relevantPrototype: prototypeNames.filter(name => relevant.test(name)).slice(0, 100),
      objectMemberCount: objectMembers.length,
      objectMembers,
      truncated: prototypeNames.length > 500 || objectMembers.length >= 32,
    }
  }
  const settle = (value, timeoutMs) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), timeoutMs)
    Promise.resolve(value).then(
      result => { clearTimeout(timer); resolve(result) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
  const errorShape = error => ({ errorType: String(error?.name ?? 'Error').slice(0, 80),
    error: String(error?.message ?? error)
      .replace(/access_token=[^&\s"'<>]+/gi, 'access_token=<redacted>')
      .slice(0, 240) })
  const globals = {}
  for (const name of names) {
    try {
      const value = globalThis[name]
      globals[name] = {
        type: typeof value,
        keys: safeKeys(value),
        ewaControlType: typeof value?.EwaControl,
        getInstancesType: typeof value?.EwaControl?.getInstances,
        ...(name === '_Ewa' ? { gimType: typeof value?.Gim, gimKeys: safeKeys(value?.Gim) } : {}),
      }
    } catch {
      globals[name] = { type: 'unreadable' }
    }
  }
  const matchingGlobalNames = Object.getOwnPropertyNames(globalThis)
    .filter(name => /ewa|excel|office|wac/iu.test(name)
      && identifier.test(name))
    .slice(0, 60)
  const internals = {}
  const paths = [
    ['_Ewa.Gim', ['_Ewa', 'Gim']],
    ['_Ewa.CrossFrameStaticMethods', ['_Ewa', 'CrossFrameStaticMethods']],
    ['ewamain', ['ewamain']],
    ['ewarender', ['ewarender']],
    ['excelOnline', ['excelOnline']],
    ['excelOnlineCalc', ['excelOnlineCalc']],
    ['_ewaPrefetchGetRanges', ['_ewaPrefetchGetRanges']],
    ['__SetupXviJsDefaultsFromEwa', ['__SetupXviJsDefaultsFromEwa']],
  ]
  for (const [name, parts] of paths) {
    try {
      let value = globalThis
      for (const part of parts) value = value?.[part]
      internals[name] = shape(value)
    } catch {
      internals[name] = { type: 'unreadable' }
    }
  }
  let crossFrameGetEwaControl
  try {
    crossFrameGetEwaControl = shape(globalThis._Ewa?.CrossFrameStaticMethods?.getEwaControl)
  } catch {
    crossFrameGetEwaControl = { type: 'unreadable' }
  }
  let crossFrameImports
  try {
    crossFrameImports = shape(globalThis._Ewa?.CrossFrameStaticMethods?.imports)
  } catch {
    crossFrameImports = { type: 'unreadable' }
  }
  let crossFrameControl
  try {
    const crossFrame = globalThis._Ewa?.CrossFrameStaticMethods
    const exported = crossFrame?.getEwaControl
    const returned = typeof exported === 'function' ? exported.call(crossFrame) : exported
    const thenable = returned !== null && returned !== undefined && typeof returned.then === 'function'
    const resolved = await settle(returned, 4_000)
    let wkb
    try {
      const workbook = resolved?.wkb
      wkb = { thenable: workbook !== null && workbook !== undefined && typeof workbook.then === 'function',
        result: shape(await settle(workbook, 3_000)) }
    } catch (error) {
      wkb = errorShape(error)
    }
    crossFrameControl = { thenable, result: shape(resolved), wkb }
  } catch (error) {
    crossFrameControl = errorShape(error)
  }
  let crossFrameGrid
  try {
    const imports = globalThis._Ewa?.CrossFrameStaticMethods?.imports
    const exported = imports?.grid
    const returned = typeof exported === 'function' ? exported.call(imports) : exported
    crossFrameGrid = {
      export: shape(exported),
      thenable: returned !== null && returned !== undefined && typeof returned.then === 'function',
      result: null,
    }
    const grid = await settle(returned, 3_000)
    crossFrameGrid.result = shape(grid)
    crossFrameGrid.details = gridDetails(grid)
    const leads = {}
    const relevant = /range|values?|cell|sheet|model|workbook|data|get|a1/iu
    for (const [name, read] of [
      ['usedRange', () => grid?.usedRange],
      ['mcSheets', () => grid?.mc?.sheets],
    ]) {
      try {
        const value = read()
        const resolved = await settle(value, 3_000)
        const own = resolved !== null && ['object', 'function'].includes(typeof resolved)
          ? Object.getOwnPropertyNames(resolved).filter(key => identifier.test(key)) : []
        const parent = resolved !== null && ['object', 'function'].includes(typeof resolved)
          ? Object.getPrototypeOf(resolved) : null
        const inherited = parent === null ? [] : Object.getOwnPropertyNames(parent)
          .filter(key => identifier.test(key))
        leads[name] = { thenable: value !== null && value !== undefined && typeof value.then === 'function',
          result: shape(resolved),
          relevantOwn: own.filter(key => relevant.test(key)).slice(0, 80)
            .map(key => memberInfo(resolved, key)),
          relevantPrototype: inherited.filter(key => relevant.test(key)).slice(0, 80)
            .map(key => memberInfo(parent, key)) }
      } catch (error) {
        leads[name] = errorShape(error)
      }
    }
    const sheetModels = []
    try {
      const modelMap = grid?.nGi
      if (modelMap !== null && ['object', 'function'].includes(typeof modelMap)) {
        const names = Object.getOwnPropertyNames(modelMap)
          .filter(name => /^Sheet/iu.test(name) && identifier.test(name)).slice(0, 10)
        for (const name of names) {
          const descriptor = Object.getOwnPropertyDescriptor(modelMap, name)
          if (!descriptor || !Object.hasOwn(descriptor, 'value')) continue
          const value = descriptor.value
          if (value === null || !['object', 'function'].includes(typeof value)) continue
          const own = Object.getOwnPropertyNames(value).filter(key => identifier.test(key))
          const parent = Object.getPrototypeOf(value)
          const inherited = parent === null ? [] : Object.getOwnPropertyNames(parent)
            .filter(key => identifier.test(key))
          sheetModels.push({ name, result: shape(value),
            relevantOwn: own.filter(key => relevant.test(key)).slice(0, 80)
              .map(key => memberInfo(value, key)),
            relevantPrototype: inherited.filter(key => relevant.test(key)).slice(0, 80)
              .map(key => memberInfo(parent, key)) })
        }
      }
    } catch (error) {
      leads.sheetModelsError = errorShape(error)
    }
    leads.sheetModels = sheetModels
    crossFrameGrid.leads = leads
  } catch (error) {
    crossFrameGrid = errorShape(error)
  }
  return {
    probeVersion: 7,
    readyState: document.readyState,
    hasWorkbookContext: document.querySelector('#m_excelWebRenderer_ewaCtl_m_workbookContextJson') !== null,
    matchingGlobalNames,
    globals,
    internals,
    crossFrameGetEwaControl,
    crossFrameImports,
    crossFrameControl,
    crossFrameGrid,
  }
}

/** Read one Excel sheet range through APIs already loaded in the app frame. */
const ELEMENT_WATCH_MAX_ENTRIES = 5_000
const ELEMENT_WATCH_MAX_VALUE_CHARS = 500
// NOTE: the frame-injected payload functions below must stay self-contained; they inline
// the 5000/500 limits as literals because module constants are not serialized into the frame.

/** Read workbook identity and the name-box state, or focus that box after preflight. */
function frameWorkbookNavigationPayload(action, expectedSheetName, expectedAddress) {
  const googleSheets = window === window.top && location.origin === 'https://docs.google.com'
    && /^\/spreadsheets\/(?:u\/\d+\/)?d\/[A-Za-z0-9_-]+\/edit\/?$/u.test(location.pathname)
  const provider = googleSheets ? 'google-sheets' : 'excel-online'
  const nameBoxSelector = googleSheets ? '#t-name-box' : '#FormulaBar-NameBox-input'
  const readState = () => {
    const nameBox = document.querySelector(nameBoxSelector)
    const context = document.querySelector('#m_excelWebRenderer_ewaCtl_m_workbookContextJson')
    let activeSheetName = null
    if (googleSheets) {
      const activeTabs = document.querySelectorAll('.docs-sheet-active-tab .docs-sheet-tab-name')
      if (activeTabs.length === 1) activeSheetName = activeTabs[0].textContent.trim() || null
    } else if (context !== null) {
      try {
        const workbookContext = JSON.parse(context.value)
        if (typeof workbookContext?.ActiveSheetName === 'string' && workbookContext.ActiveSheetName !== '') {
          activeSheetName = workbookContext.ActiveSheetName
        }
      } catch {}
    }
    const active = document.activeElement
    const documentFocused = document.hasFocus()
    const formulaEditor = document.querySelector('#formulaBarTextDivId_textElement')
    const formulaEditorFocused = formulaEditor !== null
      && (active === formulaEditor || formulaEditor.contains(active))
    let selectionStart = null
    let selectionEnd = null
    let selectionRangeAvailable = false
    if (nameBox instanceof HTMLInputElement) {
      try {
        selectionStart = nameBox.selectionStart
        selectionEnd = nameBox.selectionEnd
        selectionRangeAvailable = Number.isInteger(selectionStart) && Number.isInteger(selectionEnd)
      } catch {}
    }
    // Sheets focuses its zero-width editor for grid keyboard shortcuts even outside cell edit mode.
    const idleSheetsGrid = googleSheets && active?.id === 'waffle-rich-text-editor'
      && active.offsetWidth === 0 && active.textContent.trim() === ''
    const focusedEditor = active !== null && active !== nameBox && !idleSheetsGrid && (
      active instanceof HTMLTextAreaElement
      || (active instanceof HTMLInputElement && active.type !== 'hidden'
        && active.type !== 'button' && active.type !== 'checkbox' && active.type !== 'radio'
        && active.disabled !== true && active.readOnly !== true && active.getClientRects().length > 0)
      || active.isContentEditable === true
      || active.getAttribute?.('role') === 'textbox'
      || formulaEditorFocused
    )
    const isVisible = element => {
      if (element === null || !element.isConnected || element.getClientRects().length === 0) return false
      const style = getComputedStyle(element)
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0
    }
    const describeButton = selector => {
      const button = document.querySelector(selector)
      if (button === null) return null
      return { visible: isVisible(button), enabled: !button.matches(':disabled, [aria-disabled="true"]') }
    }
    const focusedControl = focusedEditor ? {
      tag: active.localName,
      id: /^[A-Za-z_][A-Za-z0-9_:.-]{0,95}$/u.test(active.id) ? active.id : null,
      visible: isVisible(active),
      contentEditable: active.isContentEditable === true,
      textboxRole: active.getAttribute('role') === 'textbox',
    } : null
    return {
      provider,
      recognized: googleSheets ? nameBox instanceof HTMLInputElement && activeSheetName !== null : context !== null || nameBox !== null,
      hasWorkbookContext: context !== null,
      activeSheetName,
      address: nameBox instanceof HTMLInputElement ? nameBox.value : null,
      selectionStart,
      selectionEnd,
      selectionRangeAvailable,
      nameBoxAttached: nameBox instanceof HTMLInputElement && nameBox.isConnected,
      nameBoxReady: nameBox instanceof HTMLInputElement && isVisible(nameBox)
        && nameBox.disabled !== true && nameBox.readOnly !== true
        && nameBox.getAttribute('aria-disabled') !== 'true',
      documentFocused,
      focused: documentFocused && nameBox !== null && active === nameBox,
      editing: focusedEditor === true,
      editGuard: focusedEditor ? (formulaEditorFocused ? 'formula-bar-focus' : 'editable-control-focus') : null,
      focusedControl,
      editButtons: {
        ok: describeButton('#m_excelWebRenderer_ewaCtl_okboxButton'),
        cancel: describeButton('#m_excelWebRenderer_ewaCtl_cancelboxButton'),
      },
    }
  }

  let state = readState()
  if (action !== 'focus' && action !== 'locate') return state
  if (state.recognized !== true) return { ...state, error: 'No workbook was found in this frame' }
  if (state.editing === true) {
    return { ...state, error: 'Workbook navigation stopped because focus is in an editable control (' + state.editGuard + ')' }
  }
  if (state.nameBoxReady !== true) {
    return { ...state, error: 'The workbook name box is unavailable, hidden, disabled, or read-only' }
  }
  if (typeof state.activeSheetName !== 'string'
    || state.activeSheetName.toLowerCase() !== String(expectedSheetName).toLowerCase()) {
    return { ...state, error: 'The active sheet changed before the name box was focused' }
  }
  if (state.address !== expectedAddress) {
    return { ...state, error: 'The workbook selection changed before the name box was focused' }
  }
  const nameBox = document.querySelector(nameBoxSelector)
  if (!(nameBox instanceof HTMLInputElement) || !nameBox.isConnected) {
    return { ...state, error: 'The workbook name box was detached before focus' }
  }
  if (action === 'locate') {
    if (!googleSheets) return { ...state, error: 'The Google Sheets editor is no longer available' }
    const bounds = nameBox.getBoundingClientRect()
    const x = bounds.left + bounds.width / 2
    const y = bounds.top + bounds.height / 2
    if (document.elementFromPoint(x, y) !== nameBox) {
      return { ...state, error: 'The Google Sheets name box is covered or outside the viewport' }
    }
    return { ...state, nameBoxPoint: { x, y } }
  }
  nameBox.focus()
  state = readState()
  if (state.focused !== true || state.nameBoxAttached !== true) {
    return { ...state, error: 'The workbook name box did not retain focus' }
  }
  return state
}

/** Run in the frame's isolated world. Every watch owns its observers and log. */
function frameElementWatchPayload({ action, watchId, selector, labelSelector, clear }) {
  try {
    let watches = globalThis.__dshElementWatches
    const named = watchId !== null
    const existing = watches?.get(watchId)
    existing?.checkAttached()

    if (action === 'read') {
      if (!existing && named) return { error: 'No such element watch in this frame document. Start it first.' }
      const entries = existing?.log ?? []
      if (clear && existing) existing.log = []
      return {
        running: existing?.active === true,
        count: entries.length,
        entries,
        ...(existing?.reason ? { reason: existing.reason } : {}),
      }
    }
    if (action === 'stop') {
      if (!existing && named) return { error: 'No such element watch in this frame document. Start it first.' }
      if (!existing?.active) {
        return {
          stopped: false,
          wasRunning: false,
          ...(existing?.reason ? { reason: existing.reason } : {}),
        }
      }
      existing.stop()
      return { stopped: true, wasRunning: true, logged: existing.log.length }
    }
    if (existing?.active) {
      if (existing.selector === selector && existing.labelSelector === labelSelector) {
        return { started: false, already: true, logged: existing.log.length }
      }
      if (named) return { error: 'This watchId is already running with different selectors. Stop it before reusing the ID.' }
    }

    const resolveElement = (css, role) => {
      if (!css) return null
      if (!named) return document.querySelector(css)
      const matches = document.querySelectorAll(css)
      if (matches.length !== 1) throw new Error('The ' + role + ' selector must match exactly one element')
      return matches[0]
    }
    const element = resolveElement(selector, 'watch')
    if (!element) return { error: 'No element matches selector: ' + selector.slice(0, 120) }
    const labelElement = resolveElement(labelSelector, 'label')

    if (!watches) {
      watches = globalThis.__dshElementWatches = new Map()
      window.addEventListener('pagehide', () => {
        for (const watch of watches.values()) watch.stop()
        watches.clear()
      })
    }
    const maxNamedWatches = 8
    let evictId
    if (named && !existing && watches.size - Number(watches.has(null)) >= maxNamedWatches) {
      let oldestStop = Infinity
      for (const [id, watch] of watches) {
        if (id === null) continue
        watch.checkAttached()
        if (watch.stoppedAt < oldestStop) {
          oldestStop = watch.stoppedAt
          evictId = id
        }
      }
      if (evictId === undefined) return { error: 'All eight named watches in this frame are running. Stop one first.' }
    }

    const watch = {
      selector, labelSelector, log: [], active: true, reason: null, stoppedAt: Infinity,
      stop, checkAttached,
    }
    const observer = new MutationObserver(() => record())
    const timeouts = new Set()
    let timer
    let lastValue
    let lastLabel
    const clickListener = () => {
      const timeout = setTimeout(() => {
        timeouts.delete(timeout)
        record()
      }, 60)
      timeouts.add(timeout)
    }

    function stop(reason = null) {
      if (!watch.active) return
      watch.active = false
      watch.reason = reason
      watch.stoppedAt = performance.now()
      observer.disconnect()
      element.removeEventListener('input', record)
      labelElement?.removeEventListener('input', record)
      document.removeEventListener('click', clickListener, true)
      clearInterval(timer)
      for (const timeout of timeouts) clearTimeout(timeout)
      timeouts.clear()
    }

    function checkAttached() {
      if (named && watch.active) {
        if (!element.isConnected || element.ownerDocument !== document) stop('target-detached')
        else if (labelElement && (!labelElement.isConnected || labelElement.ownerDocument !== document)) stop('label-detached')
      }
    }

    function record() {
      checkAttached()
      if (!watch.active) return
      const rawValue = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
        ? element.value : element.textContent
      const rawLabel = labelElement instanceof HTMLInputElement ? labelElement.value : labelElement?.textContent
      const value = String(rawValue ?? '').slice(0, 500)
      const label = String(rawLabel ?? '').slice(0, 200)
      if (value === lastValue && label === lastLabel) return
      lastValue = value
      lastLabel = label
      watch.log.push({ label, value, at: Date.now() })
      if (watch.log.length > 5_000) watch.log.shift()
    }

    try {
      const observerOptions = { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['value'] }
      observer.observe(element, observerOptions)
      element.addEventListener('input', record)
      if (labelElement) {
        observer.observe(labelElement, observerOptions)
        labelElement.addEventListener('input', record)
      }
      document.addEventListener('click', clickListener, true)
      timer = setInterval(record, 250)
      record()
    } catch (error) {
      stop()
      throw error
    }

    existing?.stop()
    if (evictId !== undefined) watches.delete(evictId)
    watches.set(watchId, watch)
    return { started: true, logged: watch.log.length, selector }
  } catch (error) {
    return { error: 'element watch ' + action + ' failed: ' + String(error?.message ?? error).slice(0, 240) }
  }
}

async function frameWorkbookValuesPayload(maxCells, maxResultChars, requestedAddress, requestedSheetName) {
  const parseA1 = (value, allowAbsolute = false) => {
    if (typeof value !== 'string' || value.length > 24) throw new Error('address must be a bounded A1 cell or rectangle')
    const source = allowAbsolute ? value.replace(/\$/gu, '') : value
    const match = /^([A-Za-z]{1,3})([1-9][0-9]{0,6})(?::([A-Za-z]{1,3})([1-9][0-9]{0,6}))?$/u.exec(source)
    if (match === null) throw new Error('address must be a single A1 cell or bounded A1 rectangle without a sheet prefix')
    const columnNumber = letters => {
      let number = 0
      for (const letter of letters.toUpperCase()) number = number * 26 + letter.charCodeAt(0) - 64
      if (number > 16_384) throw new Error('address column exceeds Excel bounds')
      return number
    }
    const startColumn = columnNumber(match[1])
    const startRow = Number(match[2])
    const endColumn = match[3] === undefined ? startColumn : columnNumber(match[3])
    const endRow = match[4] === undefined ? startRow : Number(match[4])
    if (startRow > 1_048_576 || endRow > 1_048_576) throw new Error('address row exceeds Excel bounds')
    if (endRow < startRow || endColumn < startColumn) throw new Error('address rectangle endpoints must be in ascending order')
    return { startRow, startColumn, endRow, endColumn }
  }
  const columnName = number => {
    let value = number
    let result = ''
    while (value > 0) {
      const remainder = (value - 1) % 26
      result = String.fromCharCode(65 + remainder) + result
      value = Math.floor((value - 1) / 26)
    }
    return result
  }
  const addressFor = rect => {
    const first = columnName(rect.startColumn) + String(rect.startRow)
    const last = columnName(rect.endColumn) + String(rect.endRow)
    return first === last ? first : first + ':' + last
  }
  const cellCount = rect => (rect.endRow - rect.startRow + 1) * (rect.endColumn - rect.startColumn + 1)
  const withinBudget = (rect, label) => {
    if (!Number.isSafeInteger(cellCount(rect)) || cellCount(rect) > maxCells) {
      throw new Error(label + ' exceeds the ' + String(maxCells) + '-cell read limit')
    }
  }
  let requestedRect = null
  try {
    if (requestedAddress !== null) {
      requestedRect = parseA1(requestedAddress)
      withinBudget(requestedRect, 'Requested address')
    }
  } catch (error) {
    return { error: String(error?.message ?? error) }
  }
  if (requestedSheetName !== null
    && (typeof requestedSheetName !== 'string' || requestedSheetName.length === 0 || requestedSheetName.length > 31)) {
    return { error: 'sheetName must be an Excel worksheet name of 1 to 31 characters' }
  }

  const input = document.querySelector('#m_excelWebRenderer_ewaCtl_m_workbookContextJson')
  let workbookContext = null
  let contextError = null
  if (input === null) {
    contextError = 'No Excel workbook context was found in this frame'
  } else {
    try {
      workbookContext = JSON.parse(input.value)
    } catch {
      contextError = 'The Excel workbook context is not valid JSON'
    }
  }
  const activeSheetName = typeof workbookContext?.ActiveSheetName === 'string'
    && workbookContext.ActiveSheetName !== '' ? workbookContext.ActiveSheetName : null
  const sheetName = requestedSheetName ?? activeSheetName
  if (sheetName === null) {
    return { error: contextError ?? 'The active Excel sheet name is unavailable; provide sheetName to select a worksheet' }
  }
  const usedRange = workbookContext?.ActiveSheetProcessedDataResult?.UR
  const lastRow = Number(usedRange?.LastRow)
  const lastColumn = Number(usedRange?.LastColumn)
  const validBounds = Number.isSafeInteger(lastRow) && lastRow >= 0
    && Number.isSafeInteger(lastColumn) && lastColumn >= 0
  const failures = []
  const describe = error => String(error?.message ?? error)
    .replace(/access_token=[^&\s"'<>]+/gi, 'access_token=<redacted>')
    .slice(0, 240)
  const deadline = Date.now() + 24_000
  const timed = (operation, timeoutMs) => new Promise((resolve, reject) => {
    const remainingMs = Math.min(timeoutMs, Math.max(1, deadline - Date.now()))
    const timer = setTimeout(() => reject(new Error('timed out')), remainingMs)
    Promise.resolve().then(operation).then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
  const reportedSheet = address => {
    if (typeof address !== 'string') return null
    const bang = address.lastIndexOf('!')
    if (bang < 0) return null
    let name = address.slice(0, bang)
    if (name.startsWith("'") && name.endsWith("'")) name = name.slice(1, -1).replace(/''/gu, "'")
    const bookEnd = name.lastIndexOf(']')
    if (bookEnd >= 0) name = name.slice(bookEnd + 1)
    return name
  }
  const verifyReportedSheet = (address, requireQualified = false) => {
    const actual = reportedSheet(address)
    if (actual === null) {
      if (requireQualified) throw new Error('The grid range address does not identify its worksheet')
      return
    }
    if (actual !== sheetName) throw new Error('The workbook API returned a range for worksheet ' + actual)
  }
  const rectangleFromAddress = (address, requireQualified = false) => {
    verifyReportedSheet(address, requireQualified)
    const bang = typeof address === 'string' ? address.lastIndexOf('!') : -1
    const a1 = bang < 0 ? address : address.slice(bang + 1)
    return parseA1(a1, true)
  }
  const verifyAddressMatchesRect = (address, expected, requireQualified = false) => {
    const actual = rectangleFromAddress(address, requireQualified)
    if (actual.startRow !== expected.startRow || actual.startColumn !== expected.startColumn
      || actual.endRow !== expected.endRow || actual.endColumn !== expected.endColumn) {
      throw new Error('The workbook API returned address ' + String(address) + ' instead of ' + addressFor(expected))
    }
  }
  const verifyActiveSheetContext = () => {
    if (requestedSheetName !== null) return
    if (input === null) throw new Error('The active Excel sheet context is unavailable')
    let currentSheetName
    try {
      currentSheetName = JSON.parse(input.value)?.ActiveSheetName
    } catch {
      throw new Error('The active Excel sheet context is not valid JSON')
    }
    if (currentSheetName !== sheetName) throw new Error('The active Excel sheet changed during the workbook read')
  }
  const usedRangeRectangle = () => {
    if (sheetName !== activeSheetName || !validBounds) {
      throw new Error('EWA used-range bounds cannot verify the selected worksheet')
    }
    const rect = { startRow: 1, startColumn: 1, endRow: lastRow + 1, endColumn: lastColumn + 1 }
    withinBudget(rect, 'EWA used range')
    return rect
  }
  const packageValues = (api, address, values, displayedTextValues, formulaValues, expectedRect) => {
    if (!Array.isArray(values) || values.length === 0 || !Array.isArray(values[0])
      || values[0].length === 0 || values.some(row => !Array.isArray(row) || row.length !== values[0].length)) {
      throw new Error('The workbook API returned an invalid value matrix')
    }
    const rowCount = values.length
    const columnCount = values[0].length
    if (rowCount * columnCount > maxCells) throw new Error('The requested range exceeds the ' + String(maxCells) + '-cell read limit')
    if (expectedRect !== undefined
      && (rowCount !== expectedRect.endRow - expectedRect.startRow + 1
        || columnCount !== expectedRect.endColumn - expectedRect.startColumn + 1)) {
      throw new Error('The workbook API returned matrix dimensions that do not match the selected address')
    }
    const matrixMatches = matrix => Array.isArray(matrix) && matrix.length === rowCount
      && matrix.every(row => Array.isArray(row) && row.length === columnCount)
    const hasDisplayedText = matrixMatches(displayedTextValues)
    const hasFormulas = matrixMatches(formulaValues)
    if (displayedTextValues !== null && !hasDisplayedText) throw new Error('The workbook API returned an invalid displayed-text matrix')
    if (formulaValues !== null && !hasFormulas) throw new Error('The workbook API returned an invalid formula matrix')
    const displayedText = hasDisplayedText
      ? displayedTextValues.map(row => row.map(value => value === null || value === undefined ? '' : String(value)))
      : null
    const formulas = hasFormulas
      ? formulaValues.map(row => row.map(value => typeof value === 'string' && value.startsWith('=') ? value : null))
      : null
    const populated = values.map((row, rowIndex) => row.map((value, columnIndex) =>
      (value !== null && value !== undefined && value !== '')
      || (typeof formulas?.[rowIndex]?.[columnIndex] === 'string')))
    const result = {
      api,
      sheetName,
      address,
      rowCount,
      columnCount,
      values,
      populated,
      populationBasis: hasFormulas ? 'nonempty-value-or-formula' : 'nonempty-value',
      displayedText,
      formulas,
      fieldAvailability: { values: true, displayedText: hasDisplayedText, formulas: hasFormulas },
      provenance: {
        api,
        sheetSelection: requestedSheetName === null ? 'active-sheet-context' : 'named-worksheet-lookup',
        rangeSelection: requestedRect === null ? 'used-range' : 'requested-a1',
        values: api === 'office-js' ? 'Excel JavaScript Range.values' : 'EWA Range.getValuesAsync',
        displayedText: hasDisplayedText ? 'Excel JavaScript Range.text' : null,
        formulas: hasFormulas ? 'Excel JavaScript Range.formulas' : null,
      },
      blankSemantics: {
        emptyValue: 'null, undefined, and empty string are blank',
        populated: hasFormulas ? 'nonempty value or formula' : 'nonempty value',
        displayedText: hasDisplayedText ? 'empty string means no displayed text' : null,
      },
      limitations: hasFormulas && hasDisplayedText
        ? []
        : ['This API did not expose separate displayed text and formulas for the selected range.'],
    }
    if (JSON.stringify(result).length > maxResultChars) {
      throw new Error('The requested range exceeds the workbook response size limit')
    }
    return result
  }

  const selectedEwaRectangle = () => requestedRect ?? usedRangeRectangle()
  const readEwaRange = async (api, range, rect, address, directSheetLookup = false, knownRangeAddress = null) => {
    withinBudget(rect, 'Requested range')
    if (typeof range?.getValuesAsync !== 'function') throw new Error('EWA range has no getValuesAsync')
    let returnedAddress = knownRangeAddress
    const hasAddressMethod = typeof range.getAddressA1 === 'function'
    if (returnedAddress === null && hasAddressMethod) {
      returnedAddress = await timed(() => range.getAddressA1(), 4_000)
    }
    if (hasAddressMethod && typeof returnedAddress !== 'string') throw new Error('EWA range returned no A1 address')
    if (returnedAddress !== null) verifyAddressMatchesRect(returnedAddress, rect, !directSheetLookup)
    else if (!directSheetLookup) throw new Error('EWA range has no verifiable worksheet address')
    verifyActiveSheetContext()
    const values = await timed(() => new Promise((resolve, reject) => {
      range.getValuesAsync(0, result => {
        try {
          const code = result?.getCode?.()
          if (code === 0 || (code === undefined && result?.getSucceeded?.() === true)) {
            resolve(result.getReturnValue())
          } else reject(new Error(result?.getDescription?.() ?? 'EWA range read failed'))
        } catch (error) {
          reject(error)
        }
      }, null)
    }), 12_000)
    verifyActiveSheetContext()
    return packageValues(api, address, values, null, null, rect)
  }
  const readEwaSheets = async (api, sheets) => {
    if (typeof sheets?.getItemByName !== 'function') throw new Error('EWA sheets have no getItemByName')
    const rect = selectedEwaRectangle()
    verifyActiveSheetContext()
    const sheet = await timed(() => sheets.getItemByName(sheetName), 4_000)
    if (typeof sheet?.getRange !== 'function') throw new Error('EWA sheet has no getRange')
    verifyActiveSheetContext()
    const range = await timed(() => sheet.getRange(rect.startRow - 1, rect.startColumn - 1,
      rect.endRow - rect.startRow + 1, rect.endColumn - rect.startColumn + 1), 4_000)
    return readEwaRange(api, range, rect, addressFor(rect), true)
  }
  const readEwaWorkbook = async (api, workbook) => {
    if (typeof workbook?.getSheets !== 'function') {
      throw new Error('No EWA workbook with getSheets was returned (type '
        + (workbook === null ? 'null' : typeof workbook) + ')')
    }
    const sheets = await timed(() => workbook.getSheets(), 4_000)
    return readEwaSheets(api, sheets)
  }
  const readEwaControl = async (api, control) => {
    if (typeof control?.getActiveWorkbook !== 'function') {
      throw new Error('No EWA control with getActiveWorkbook was returned (type '
        + (control === null ? 'null' : typeof control) + ')')
    }
    const workbook = await timed(() => control.getActiveWorkbook(), 4_000)
    return readEwaWorkbook(api, workbook)
  }

  if (typeof globalThis.Excel?.run === 'function') {
    try {
      return await timed(() => globalThis.Excel.run(async context => {
        verifyActiveSheetContext()
        const sheet = context.workbook.worksheets.getItem(sheetName)
        const range = requestedRect === null
          ? sheet.getUsedRange(true)
          : sheet.getRange(addressFor(requestedRect))
        range.load('address,rowCount,columnCount')
        await context.sync()
        verifyActiveSheetContext()
        const rect = requestedRect ?? rectangleFromAddress(range.address)
        verifyAddressMatchesRect(range.address, rect)
        withinBudget(rect, requestedRect === null ? 'Office JavaScript used range' : 'Requested range')
        if (Number(range.rowCount) !== rect.endRow - rect.startRow + 1
          || Number(range.columnCount) !== rect.endColumn - rect.startColumn + 1) {
          throw new Error('Office JavaScript returned dimensions that do not match the selected range')
        }
        range.load('values,text,formulas')
        await context.sync()
        verifyActiveSheetContext()
        return packageValues('office-js', requestedRect === null ? range.address : addressFor(requestedRect),
          range.values, range.text, range.formulas, rect)
      }), 20_000)
    } catch (error) {
      failures.push('Office JavaScript read failed: ' + describe(error))
    }
  } else {
    failures.push('Office JavaScript Excel.run is unavailable in the workbook frame')
  }

  const seenEwa = new Set()
  for (const [api, ewa] of [['ewa', globalThis.Ewa], ['_ewa', globalThis._Ewa]]) {
    if (seenEwa.has(ewa) || typeof ewa?.EwaControl?.getInstances !== 'function') continue
    seenEwa.add(ewa)
    try {
      return await readEwaControl(api, ewa.EwaControl.getInstances().getItem(0))
    } catch (error) {
      failures.push(api + ' read failed: ' + describe(error))
    }
  }

  try {
    const crossFrame = globalThis._Ewa?.CrossFrameStaticMethods
    const exported = crossFrame?.getEwaControl
    if (exported !== undefined) {
      const returned = typeof exported === 'function' ? exported.call(crossFrame) : exported
      const resolved = await timed(() => Promise.resolve(returned), 8_000)
      if (typeof resolved?.getActiveWorkbook === 'function') {
        return await readEwaControl('ewa-cross-frame', resolved)
      }
      const workbook = await timed(() => Promise.resolve(resolved?.wkb), 4_000)
      if (typeof workbook?.getSheets === 'function') {
        return await readEwaWorkbook('ewa-cross-frame-wkb', workbook)
      }
      if (workbook !== undefined) {
        throw new Error('Cross-frame wkb has no getSheets (type '
          + (workbook === null ? 'null' : typeof workbook) + ')')
      }
      throw new Error('Cross-frame export did not return a verifiable EWA control or workbook')
    }
  } catch (error) {
    failures.push('ewa-cross-frame read failed: ' + describe(error))
  }

  try {
    const imports = globalThis._Ewa?.CrossFrameStaticMethods?.imports
    const exported = imports?.grid
    if (exported !== undefined) {
      const returned = typeof exported === 'function' ? exported.call(imports) : exported
      const grid = await timed(() => Promise.resolve(returned), 4_000)
      if (grid === null || !['object', 'function'].includes(typeof grid)) {
        throw new Error('Grid export did not return an object')
      }
      const directFailures = []
      if (requestedRect === null) {
        try {
          const usedRange = await timed(() => Promise.resolve(grid.usedRange), 4_000)
          if (typeof usedRange?.getValuesAsync === 'function') {
            if (typeof usedRange.getAddressA1 !== 'function') {
              throw new Error('Grid usedRange has no verifiable A1 address')
            }
            const address = await timed(() => usedRange.getAddressA1(), 4_000)
            const rect = rectangleFromAddress(address, true)
            withinBudget(rect, 'Grid used range')
            const result = await readEwaRange('ewa-cross-frame-grid-usedRange', usedRange, rect, address, false, address)
            return { ...result, gridMember: 'usedRange' }
          }
          directFailures.push('usedRange.getValuesAsync=' + typeof usedRange?.getValuesAsync)
        } catch (error) {
          directFailures.push('usedRange: ' + describe(error))
        }
      }
      try {
        const sheets = await timed(() => Promise.resolve(grid.mc?.sheets), 4_000)
        if (typeof sheets?.getItemByName === 'function') {
          const result = await readEwaSheets('ewa-cross-frame-grid-mc-sheets', sheets)
          return { ...result, gridMember: 'mc.sheets' }
        }
        directFailures.push('mc.sheets.getItemByName=' + typeof sheets?.getItemByName)
      } catch (error) {
        directFailures.push('mc.sheets: ' + describe(error))
      }
      throw new Error(directFailures.length > 0
        ? directFailures.join('; ') + '; no verified direct grid worksheet lookup'
        : 'Grid has no verified direct worksheet lookup')
    }
  } catch (error) {
    failures.push('ewa-cross-frame-grid read failed: ' + describe(error))
  }

  failures.push('EWA sheet-model getCell fallback skipped because its worksheet identity and address semantics are unverified')
  return { error: failures.length > 0 ? failures.join('; ')
    : 'No compatible EWA or Office JavaScript API is available in this frame; run dsh_browser_workbook_probe' }
}
/**
 * Runs inside an Office Online (WAC) frame: extract the WOPI source and access token from the
 * hidden workbook-context input. The result stays inside the extension process (service worker);
 * it is used only to fetch the file and is never forwarded to DSH or logged.
 */
function frameWopiContextPayload() {
  try {
    const el = document.querySelector('#m_excelWebRenderer_ewaCtl_m_workbookContextJson')
    if (el === null) return { error: 'No workbook context input found in this frame' }
    const ctx = JSON.parse(el.value)
    const params = new URLSearchParams(String(ctx.WorkbookUri ?? ''))
    const wopisrc = params.get('WOPIsrc')
    const token = params.get('access_token')
    if (wopisrc === null || token === null) return { error: 'The frame has no WOPI source or token' }
    return {
      wopisrc,
      token,
      sheetName: typeof ctx.ActiveSheetName === 'string' ? ctx.ActiveSheetName : 'Sheet1',
      restUrl: typeof ctx.FullDocumentInfo?.HostRestUrl === 'string' ? ctx.FullDocumentInfo.HostRestUrl : null,
      usid: new URL(location.href).searchParams.get('usid'),
    }
  } catch (error) {
    return { error: 'Failed to read the WOPI context: ' + String(error?.message ?? error) }
  }
}

/** Evaluate one expression inside a specific frame via chrome.scripting (covers cross-origin frames). */
async function evaluateInFrame(tabId, frameId, expression, maxChars = DEFAULT_EVALUATION_RESULT_CHARS) {
  const payload = await runInFrame(tabId, frameId, frameEvalPayload, [expression])
  if (!isRecord(payload)) throw new Error('The frame returned no result')
  if (payload.ok !== true) throw new Error(PAGE_ERROR_PREFIX + String(payload.error ?? 'Frame evaluation failed'))
  const value = payload.value
  return { type: typeof value, ...sanitizeEvaluationValue(value, { maxChars }) }
}

/**
 * Whether a captured request or response URL must be withheld: it is on the DSH
 * Web origin or Site Access denies its host. A blob: URL is judged by its inner
 * origin; data: and other host-less schemes have no host to deny, so they stay.
 * @param {object} policy - from getDomainFilter.
 * @param {unknown} url - raw request or response URL.
 * @returns {boolean} true when the record must not be returned.
 */
function networkUrlWithheldByPolicy(policy, url) {
  if (typeof url !== 'string' || url === '') return false
  if (policy.isDshOrigin?.(url) === true) return true
  return isHttpOrBlobHttpUrl(url) && !isAllowedExtensionUrl(policy, url, { allowBlob: true })
}

async function captureNetwork(params, signal, policy) {
  const activePolicy = policy ?? await getDomainFilter()
  const tabId = requireTabId(params.tabId)
  signal?.throwIfAborted()
  const durationMs = params.durationMs ?? 3_000
  const includeResponseBodies = params.includeResponseBodies === true
  const includeSensitiveData = params.includeSensitiveData === true
  const maxBodyChars = params.maxBodyChars ?? 5_000
  const maxRequestBodyChars = params.maxRequestBodyChars ?? 5_000
  if (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > MAX_NETWORK_CAPTURE_MS) {
    throw new Error('durationMs must be an integer between 0 and ' + String(MAX_NETWORK_CAPTURE_MS))
  }
  if (params.includeResponseBodies !== undefined && typeof params.includeResponseBodies !== 'boolean') {
    throw new Error('includeResponseBodies must be a boolean')
  }
  if (params.includeSensitiveData !== undefined && typeof params.includeSensitiveData !== 'boolean') {
    throw new Error('includeSensitiveData must be a boolean')
  }
  if (!Number.isSafeInteger(maxBodyChars) || maxBodyChars < 1 || maxBodyChars > MAX_NETWORK_BODY_CHARS) {
    throw new Error('maxBodyChars must be an integer between 1 and ' + String(MAX_NETWORK_BODY_CHARS))
  }
  if (!Number.isSafeInteger(maxRequestBodyChars) || maxRequestBodyChars < 1 || maxRequestBodyChars > MAX_NETWORK_BODY_CHARS) {
    throw new Error('maxRequestBodyChars must be an integer between 1 and ' + String(MAX_NETWORK_BODY_CHARS))
  }
  if (params.urlIncludes !== undefined) {
    if (!Array.isArray(params.urlIncludes) || params.urlIncludes.length < 1 || params.urlIncludes.length > 10) {
      throw new Error('urlIncludes must contain between 1 and 10 substrings')
    }
    for (const item of params.urlIncludes) {
      if (typeof item !== 'string' || item.length === 0 || item.length > 1_000) {
        throw new Error('Each urlIncludes entry must be a non-empty string of at most 1000 characters')
      }
    }
  }
  if (params.resourceTypes !== undefined) {
    if (!Array.isArray(params.resourceTypes) || params.resourceTypes.length < 1 || params.resourceTypes.length > 20) {
      throw new Error('resourceTypes must contain between 1 and 20 resource types')
    }
    for (const item of params.resourceTypes) {
      if (typeof item !== 'string' || item.length === 0 || item.length > 100) {
        throw new Error('Each resourceTypes entry must be a non-empty string of at most 100 characters')
      }
    }
  }
  if (params.omitHeaders !== undefined && typeof params.omitHeaders !== 'boolean') {
    throw new Error('omitHeaders must be a boolean')
  }

  let sequence
  if (params.steps !== undefined) {
    const settings = await getBehaviorSettings()
    sequence = normalizeSequenceCommand({
      tabId,
      steps: params.steps,
      interActionDelayMs: params.interActionDelayMs,
    }, settings.sequenceDelayMs)
  }

  const requestedOrigin = typeof params.expectedOrigin === 'string' && params.expectedOrigin !== ''
    ? params.expectedOrigin
    : undefined
  if (requestedOrigin !== undefined) {
    try { new URL(requestedOrigin) } catch {
      throw new Error('expectedOrigin must be a valid HTTP or HTTPS origin')
    }
  }
  const urlOriginOf = value => {
    if (typeof value !== 'string') return ''
    try { return new URL(value).origin } catch { return '' }
  }
  const cookieDomainMatchesHost = (cookieDomain, targetHost) => {
    const cleanDomain = String(cookieDomain ?? '').replace(/^\./u, '').toLowerCase()
    const cleanTarget = String(targetHost ?? '').toLowerCase()
    if (cleanDomain === '' || cleanTarget === '') return false
    if (cleanDomain === cleanTarget) return true
    if (cleanTarget.startsWith('[') || /^\d+(?:\.\d+){3}$/u.test(cleanTarget)) return false
    return cleanTarget.endsWith('.' + cleanDomain)
  }

  return withDebugger(tabId, async target => {
    const currentTab = await chrome.tabs.get(tabId)
    if (requestedOrigin !== undefined) {
      requireExpectedOrigin(requestedOrigin, currentTab?.url)
    }
    const sensitiveRequested = includeSensitiveData || includeResponseBodies
    const expectedOrigin = requestedOrigin ?? (sensitiveRequested ? urlOriginOf(currentTab?.url) : undefined)
    if (sensitiveRequested && !expectedOrigin) {
      throw new Error('expectedOrigin is required for sensitive network capture')
    }
    let expectedUrl
    if (expectedOrigin !== undefined && expectedOrigin !== '') {
      try { expectedUrl = new URL(expectedOrigin) } catch {
        throw new Error('expectedOrigin must be a valid HTTP or HTTPS origin')
      }
    }
    const allowSensitiveFor = value => expectedOrigin !== undefined && expectedOrigin !== '' && urlOriginOf(value) === expectedOrigin
    const extraInfoHeadersCrossOrigin = headers => {
      if (expectedUrl === undefined || !isRecord(headers)) return false
      for (const [name, rawValue] of Object.entries(headers)) {
        const lower = name.toLowerCase()
        if (lower !== ':authority' && lower !== 'host') continue
        const hostHeader = String(rawValue ?? '').trim()
        if (hostHeader === '') continue
        try {
          const parsed = new URL(expectedUrl.protocol + '//' + hostHeader)
          const expectedPort = expectedUrl.port || (expectedUrl.protocol === 'http:' ? '80' : '443')
          const headerPort = parsed.port || (expectedUrl.protocol === 'http:' ? '80' : '443')
          if (parsed.hostname.toLowerCase() !== expectedUrl.hostname.toLowerCase() || headerPort !== expectedPort) {
            return true
          }
        } catch {
          return true
        }
      }
      return false
    }
    const requests = new Map()
    const withheldOrigins = new Set()
    const noteWithheldOrigin = value => {
      const origin = urlOriginOf(value)
      if (origin !== '' && isAllowedExtensionUrl(activePolicy, origin)) withheldOrigins.add(origin)
    }
    const noteHopUrl = (request, rawUrl) => {
      if (sensitiveRequested && !allowSensitiveFor(rawUrl)) {
        request._hasCrossOriginHop = true
        request._sensitiveWithheld = true
        noteWithheldOrigin(rawUrl)
      }
    }
    let truncated = false
    let requestBodiesIncluded = 0
    let requestBodiesLimited = false
    const onEvent = (source, method, eventParams = {}) => {
      if (source.tabId !== tabId) return
      if (method === 'Network.requestWillBeSent') {
        let request = requests.get(eventParams.requestId)
        if (request === undefined) {
          if (requests.size >= MAX_NETWORK_REQUESTS) {
            truncated = true
            return
          }
          request = { redirects: [], finished: false, _hasCrossOriginHop: false }
          requests.set(eventParams.requestId, request)
        }
        if (eventParams.redirectResponse) {
          const redirUrl = eventParams.redirectResponse.url
          noteHopUrl(request, redirUrl)
          const redirSensitive = includeSensitiveData && !request._hasCrossOriginHop && allowSensitiveFor(redirUrl)
          request.redirects.push({
            url: redactNetworkUrl(redirUrl, redirSensitive),
            status: eventParams.redirectResponse.status,
          })
        }
        request._rawUrl = eventParams.request.url
        noteHopUrl(request, request._rawUrl)
        request.url = redactNetworkUrl(eventParams.request.url, false)
        request.method = String(eventParams.request.method ?? '')
        request.resourceType = String(eventParams.type ?? '')
        request.initiatorType = String(eventParams.initiator?.type ?? '')
        request.startedAt = Number.isFinite(eventParams.wallTime)
          ? new Date(eventParams.wallTime * 1_000).toISOString()
          : undefined
        request._rawRequestHeaders = eventParams.request.headers
        request.hasPostData = eventParams.request.hasPostData === true
        if (typeof eventParams.request.postData === 'string') {
          request._rawPostData = eventParams.request.postData
        }
      } else if (method === 'Network.requestWillBeSentExtraInfo') {
        const request = requests.get(eventParams.requestId)
        if (request) {
          if (sensitiveRequested && extraInfoHeadersCrossOrigin(eventParams.headers)) {
            request._hasCrossOriginHop = true
            request._sensitiveWithheld = true
          }
          request._rawRequestExtraHeaders = eventParams.headers
        }
      } else if (method === 'Network.responseReceived') {
        const request = requests.get(eventParams.requestId)
        if (!request) return
        const response = eventParams.response ?? {}
        const rawRespUrl = response.url ?? request._rawUrl
        request._rawResponseUrl = rawRespUrl
        noteHopUrl(request, rawRespUrl)
        request._rawResponseHeaders = response.headers
        request.response = {
          url: redactNetworkUrl(response.url, false),
          status: response.status,
          statusText: String(response.statusText ?? ''),
          mimeType: String(response.mimeType ?? ''),
          protocol: String(response.protocol ?? ''),
          timing: isRecord(response.timing) ? response.timing : undefined,
          fromCache: response.fromDiskCache === true || response.fromPrefetchCache === true,
          fromServiceWorker: response.fromServiceWorker === true,
          headers: {},
        }
      } else if (method === 'Network.responseReceivedExtraInfo') {
        const request = requests.get(eventParams.requestId)
        if (request) {
          request._rawResponseExtraHeaders = eventParams.headers
          if (eventParams.blockedCookies?.length) {
            request._blockedCookieCount = eventParams.blockedCookies.length
          }
        }
      } else if (method === 'Network.loadingFinished') {
        const request = requests.get(eventParams.requestId)
        if (request) {
          request.finished = true
          request.encodedDataLength = Number(eventParams.encodedDataLength) || 0
        }
      } else if (method === 'Network.loadingFailed') {
        const request = requests.get(eventParams.requestId)
        if (request) {
          request.failed = String(eventParams.errorText ?? 'Network request failed').slice(0, 300)
          request.cancelled = eventParams.canceled === true
        }
      }
    }

    chrome.debugger.onEvent.addListener(onEvent)
    try {
      await debuggerCommand(target, 'Network.enable', {
        maxTotalBufferSize: 2 * 1024 * 1024,
        maxResourceBufferSize: 256 * 1024,
        maxPostDataSize: MAX_NETWORK_BODY_CHARS,
      })
      const captureStartedAt = Date.now()
      let sequenceResult
      if (sequence !== undefined) {
        sequenceResult = await executeBrowserOperationNow('page.sequence', {
          tabId,
          steps: sequence.steps,
          interActionDelayMs: sequence.interActionDelayMs,
        }, signal)
      }
      if (durationMs > 0) await delay(durationMs, signal ?? new AbortController().signal)

      // Finalize sensitive-data decisions after all CDP events have arrived so
      // out-of-order ExtraInfo events from a cross-origin redirect hop can never
      // be evaluated against another hop's approved origin.
      for (const request of requests.values()) {
        const targetReqUrl = request._rawUrl ?? request.url
        const targetRespUrl = request._rawResponseUrl ?? targetReqUrl
        const chainSensitive = includeSensitiveData
          && !request._hasCrossOriginHop
          && allowSensitiveFor(targetReqUrl)
          && allowSensitiveFor(targetRespUrl)
        if (includeSensitiveData && !chainSensitive) {
          request._sensitiveWithheld = true
          if (!allowSensitiveFor(targetReqUrl)) noteWithheldOrigin(targetReqUrl)
          if (!allowSensitiveFor(targetRespUrl)) noteWithheldOrigin(targetRespUrl)
        }
        request.url = redactNetworkUrl(targetReqUrl, chainSensitive)
        request.requestHeaders = redactNetworkHeaders(
          request._rawRequestExtraHeaders ?? request._rawRequestHeaders,
          chainSensitive,
          targetReqUrl,
          activePolicy.isDshOrigin,
        )
        if (request.response) {
          request.response.url = redactNetworkUrl(targetRespUrl, chainSensitive)
          request.response.headers = redactNetworkHeaders(
            request._rawResponseHeaders,
            chainSensitive,
            targetRespUrl,
            activePolicy.isDshOrigin,
          )
          if (request._rawResponseExtraHeaders !== undefined) {
            request.response.extraHeaders = redactNetworkHeaders(
              request._rawResponseExtraHeaders,
              chainSensitive,
              targetRespUrl,
              activePolicy.isDshOrigin,
            )
          }
          if (request._blockedCookieCount > 0) {
            request.response.blockedCookieCount = request._blockedCookieCount
          }
        }
        if (chainSensitive && typeof request._rawPostData === 'string') {
          if (requestBodiesIncluded < MAX_NETWORK_RESPONSE_BODIES) {
            request.requestBody = request._rawPostData.slice(0, maxRequestBodyChars)
            request.requestBodyTruncated = request._rawPostData.length > maxRequestBodyChars
            requestBodiesIncluded++
          } else {
            requestBodiesLimited = true
          }
        }
      }

      let withheldResponseBodyCount = 0
      const eligibleBodyEntries = includeResponseBodies
        ? [...requests.entries()].filter(([, item]) => {
            if (!item.finished || !isTextNetworkMime(item.response?.mimeType)) return false
            const targetUrl = item._rawResponseUrl ?? item._rawUrl ?? item.response?.url ?? item.url
            if (item._hasCrossOriginHop || !allowSensitiveFor(targetUrl)) {
              withheldResponseBodyCount++
              noteWithheldOrigin(targetUrl)
              return false
            }
            return true
          })
        : []
      const bodyRecords = eligibleBodyEntries
        .filter(([, item]) => item.encodedDataLength <= MAX_NETWORK_RESPONSE_BODY_BYTES)
        .slice(0, MAX_NETWORK_RESPONSE_BODIES)
      const eligibleResponseBodyCount = eligibleBodyEntries.length
      const largeResponseBodiesSkipped = eligibleBodyEntries
        .filter(([, item]) => item.encodedDataLength > MAX_NETWORK_RESPONSE_BODY_BYTES)
        .length
      if (includeSensitiveData) {
        const eligibleRequestBodyRecords = [...requests.entries()].filter(([, item]) => {
          if (!item.hasPostData || item.requestBody !== undefined) return false
          const targetUrl = item._rawUrl ?? item.url
          if (item._hasCrossOriginHop || !allowSensitiveFor(targetUrl)) {
            item._sensitiveWithheld = true
            noteWithheldOrigin(targetUrl)
            return false
          }
          return true
        })
        const remainingRequestBodySlots = Math.max(0, MAX_NETWORK_RESPONSE_BODIES - requestBodiesIncluded)
        if (eligibleRequestBodyRecords.length > remainingRequestBodySlots) requestBodiesLimited = true
        const requestBodyRecords = eligibleRequestBodyRecords.slice(0, remainingRequestBodySlots)
        for (const [requestId, request] of requestBodyRecords) {
          signal?.throwIfAborted()
          try {
            const body = await debuggerCommand(target, 'Network.getRequestPostData', { requestId })
            const text = String(body.postData ?? '')
            request.requestBody = text.slice(0, maxRequestBodyChars)
            request.requestBodyTruncated = text.length > maxRequestBodyChars
            requestBodiesIncluded++
          } catch {
            request.requestBodyUnavailable = true
          }
        }
      }
      for (const [requestId, request] of bodyRecords) {
        signal?.throwIfAborted()
        try {
          const body = await debuggerCommand(target, 'Network.getResponseBody', { requestId })
          const rawText = body.base64Encoded === true ? decodeBase64Utf8(body.body) : String(body.body ?? '')
          const text = includeSensitiveData ? rawText : redactSensitiveText(rawText)
          request.responseBody = text.slice(0, maxBodyChars)
          request.responseBodyTruncated = text.length > maxBodyChars
        } catch {
          request.responseBodyUnavailable = true
        }
      }

      let cookies
      let cookieCount
      if (includeSensitiveData) {
        const cookieUrls = [...new Set([...requests.values()]
          .filter(item => !item._hasCrossOriginHop)
          .map(item => item._rawUrl ?? item.url)
          .filter(url => isAllowedExtensionUrl(activePolicy, url) && allowSensitiveFor(url)))].slice(0, 50)
        if (cookieUrls.length > 0) {
          try {
            const cookieResult = await debuggerCommand(target, 'Network.getCookies', { urls: cookieUrls })
            const rawCookies = Array.isArray(cookieResult.cookies) ? cookieResult.cookies : []
            const allCookies = rawCookies.filter(cookie => {
              if (isDshAuthCookieName(cookie?.name)) return false
              const host = String(cookie?.domain ?? '').replace(/^\./u, '').toLowerCase()
              if (host === '') return false
              const path = typeof cookie?.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/'
              const hostToken = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host
              if (Number.isInteger(cookie?.sourcePort) && cookie.sourcePort > 0) {
                const scheme = cookie.sourceScheme === 'Secure' ? 'https://' : 'http://'
                if (activePolicy.isDshOrigin?.(scheme + hostToken + ':' + String(cookie.sourcePort) + path) === true) {
                  return false
                }
              }
              if (expectedUrl !== undefined && !cookieDomainMatchesHost(host, expectedUrl.hostname)) {
                return false
              }
              if (expectedUrl !== undefined && expectedUrl.port !== '') {
                return isAllowedExtensionUrl(activePolicy, expectedUrl.protocol + '//' + hostToken + ':' + expectedUrl.port + path)
              }
              return isAllowedExtensionUrl(activePolicy, 'https://' + hostToken + path)
                || isAllowedExtensionUrl(activePolicy, 'http://' + hostToken + path)
            })
            cookieCount = allCookies.length
            cookies = allCookies.slice(0, MAX_NETWORK_COOKIES).map(cookie => ({
              name: cookie.name,
              value: String(cookie.value ?? '').slice(0, 4_096),
              valueTruncated: String(cookie.value ?? '').length > 4_096,
              domain: cookie.domain,
              path: cookie.path,
              expires: cookie.expires,
              httpOnly: cookie.httpOnly,
              secure: cookie.secure,
              sameSite: cookie.sameSite,
              sourceScheme: cookie.sourceScheme,
              partitionKey: cookie.partitionKey,
            }))
          } catch {
            cookies = []
            cookieCount = 0
          }
        } else {
          cookies = []
          cookieCount = 0
        }
      }

      const rawRequests = [...requests.values()]
      const allowedRawRequests = rawRequests.filter(request =>
        !networkUrlWithheldByPolicy(activePolicy, request._rawUrl ?? request.url)
        && !networkUrlWithheldByPolicy(activePolicy, request._rawResponseUrl ?? request.response?.url))
      const requestsWithheldByPolicy = rawRequests.length - allowedRawRequests.length
      const withheldRequestCount = allowedRawRequests.filter(request => request._sensitiveWithheld === true).length
      const capturedRequests = allowedRawRequests.map(({
        finished, _rawUrl, _rawResponseUrl, _sensitiveWithheld, _hasCrossOriginHop,
        _rawRequestHeaders, _rawRequestExtraHeaders, _rawResponseHeaders,
        _rawResponseExtraHeaders, _rawPostData, _blockedCookieCount,
        ...request
      }) => request)
      const filtered = filterNetworkRequests(capturedRequests, {
        urlIncludes: params.urlIncludes,
        resourceTypes: params.resourceTypes,
        omitHeaders: params.omitHeaders === true,
      })
      const result = {
        tabId,
        capturedMs: Date.now() - captureStartedAt,
        sensitiveDataIncluded: includeSensitiveData,
        ...(expectedOrigin !== undefined && (includeSensitiveData || includeResponseBodies)
          ? { sensitiveDataScope: expectedOrigin } : {}),
        requestCount: filtered.requests.length,
        totalRequestCount: capturedRequests.length,
        truncated,
        requests: filtered.requests,
      }
      if (withheldRequestCount > 0 || withheldResponseBodyCount > 0) {
        result.sensitiveDataWithheld = {
          requests: withheldRequestCount,
          responseBodies: withheldResponseBodyCount,
          origins: [...withheldOrigins],
        }
      }
      if (requestsWithheldByPolicy > 0) result.requestsWithheldByPolicy = requestsWithheldByPolicy
      if (filtered.filteredOut > 0) result.requestsFilteredOut = filtered.filteredOut
      if (cookies !== undefined) {
        result.cookies = cookies
        result.cookieCount = cookieCount
        if (cookieCount > cookies.length) result.cookiesTruncated = true
      }
      if (sequenceResult !== undefined) result.sequenceResult = sequenceResult
      if (eligibleResponseBodyCount > MAX_NETWORK_RESPONSE_BODIES) {
        result.responseBodiesLimited = MAX_NETWORK_RESPONSE_BODIES
      }
      if (largeResponseBodiesSkipped > 0) result.responseBodiesSkippedLarge = largeResponseBodiesSkipped
      if (requestBodiesLimited) result.requestBodiesLimited = MAX_NETWORK_RESPONSE_BODIES
      result.resultChars = JSON.stringify(result).length
      return result
    } finally {
      chrome.debugger.onEvent.removeListener(onEvent)
      await debuggerCommand(target, 'Network.disable').catch(() => {})
    }
  })
}

/**
 * Injected into the clicked tab's main world before the click: record the blob
 * URLs the page creates, the download links its own scripts click, and the
 * bodies of the files it fetches with fetch/XHR. State lives on a window global
 * so a later isolated-world call can read it; the originals are kept so the
 * finally can restore every wrapper. A page navigation discards the state and
 * the wrappers with the old document, which is why the tool reports
 * navigated: true and a second call is the retry.
 */
function installCaptureDownloadSpy(accept, rejectPolicy) {
  const KEY = '__dshCaptureDownloadSpy'
  const MAX_RECORDS = 20
  const MAX_RESPONSES = 8
  const MAX_RESPONSE_BYTES = 10 * 1024 * 1024
  // The debugger source budgets 20 MB for response bodies; keep the page copy
  // under the same budget so one click cannot pin 8 x 10 MB in the tab.
  const MAX_RECORDED_RESPONSE_BYTES = 20 * 1024 * 1024
  const acceptList = Array.isArray(accept) ? accept : []
  // A type the caller asked for explicitly is kept, as matchesAccept does.
  const acceptedByMime = mime => acceptList.some(entry => {
    const value = String(entry ?? '').trim().toLowerCase()
    if (!value.includes('/')) return false
    return mime !== '' && mime.startsWith(value.split(';')[0])
  })
  // The page world cannot import download-capture.js, so the shipped rejection
  // policy is injected as data instead of being copied here and drifting.
  const rejectedTypes = Array.isArray(rejectPolicy?.types) ? rejectPolicy.types : []
  const rejectedSuffixes = Array.isArray(rejectPolicy?.suffixes) ? rejectPolicy.suffixes : []
  const rejectedMime = mime => {
    if (mime === '' || acceptedByMime(mime)) return false
    return rejectedTypes.includes(mime) || rejectedSuffixes.some(suffix => mime.endsWith(suffix))
  }
  // A declared Content-Length, when the response names one.
  const declaredBytes = value => {
    if (typeof value !== 'string' || value.trim() === '') return undefined
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
  }
  const previous = globalThis[KEY]
  if (previous !== undefined && previous.active === true) {
    try { URL.createObjectURL = previous.originalCreateObjectURL } catch {}
    try { HTMLAnchorElement.prototype.click = previous.originalAnchorClick } catch {}
    try { globalThis.fetch = previous.originalFetch } catch {}
    try {
      if (globalThis.XMLHttpRequest !== undefined) globalThis.XMLHttpRequest.prototype.send = previous.originalXhrSend
    } catch {}
  }
  const state = {
    active: true,
    blobs: [],
    anchors: [],
    responses: [],
    recordedResponseBytes: 0,
    installedAt: Date.now(),
    originalCreateObjectURL: URL.createObjectURL,
    originalAnchorClick: HTMLAnchorElement.prototype.click,
    originalFetch: globalThis.fetch,
    originalXhrSend: globalThis.XMLHttpRequest?.prototype?.send,
  }
  // A response body the page fetched itself. The bytes stay in the page until
  // the extension asks for the one file it selected; only file-like types are
  // kept, so a page's JSON/XHR chatter never costs memory. The debugger's
  // Network source misses document-fetch responses in practice, so this page
  // path is what captures an invoice the page fetched with fetch/XHR.
  const recordResponse = (url, type, buffer) => {
    try {
      if (state.responses.length >= MAX_RESPONSES) return
      if (!(buffer instanceof ArrayBuffer)) return
      const size = buffer.byteLength
      if (size === 0 || size > MAX_RESPONSE_BYTES) return
      if (state.recordedResponseBytes + size > MAX_RECORDED_RESPONSE_BYTES) return
      const mime = String(type ?? '').split(';')[0].trim().toLowerCase()
      if (rejectedMime(mime)) return
      const text = String(url ?? '')
      if (text === '' || text.startsWith('blob:')) return
      state.responses.push({ url: text, type: String(type ?? ''), size, buffer, at: Date.now() })
      state.recordedResponseBytes += size
    } catch {
      // Recording is best-effort; the page's request still runs.
    }
  }
  URL.createObjectURL = function createObjectURL(object) {
    const url = state.originalCreateObjectURL.call(URL, object)
    try {
      if (object instanceof Blob && state.blobs.length < MAX_RECORDS) {
        state.blobs.push({
          url: String(url),
          type: String(object.type ?? ''),
          size: Number(object.size) || 0,
          at: Date.now(),
        })
      }
    } catch {
      // Recording is best-effort; the blob URL itself is still returned.
    }
    return url
  }
  HTMLAnchorElement.prototype.click = function click() {
    try {
      if (state.anchors.length < MAX_RECORDS && this.hasAttribute('download')) {
        state.anchors.push({
          href: String(this.href ?? ''),
          download: String(this.getAttribute('download') ?? ''),
          at: Date.now(),
        })
      }
    } catch {
      // Recording is best-effort; the page's click still runs.
    }
    return state.originalAnchorClick.call(this)
  }
  if (typeof state.originalFetch === 'function') {
    globalThis.fetch = function captureDownloadFetch(...args) {
      const result = state.originalFetch.apply(this, args)
      try {
        result.then(response => {
          try {
            if (!response || response.ok === false || response.type === 'opaque' || response.type === 'opaqueredirect') return
            const headers = response.headers
            const type = typeof headers?.get === 'function' ? headers.get('content-type') : ''
            // Decide from the declared length and the current budget before
            // cloning: a body that cannot be recorded must not be copied into
            // the page's heap first, and a request made once the budget is spent
            // must not cost a transient copy either.
            const declared = declaredBytes(typeof headers?.get === 'function' ? headers.get('content-length') : undefined)
            if (declared !== undefined && (declared === 0 || declared > MAX_RESPONSE_BYTES)) return
            if (state.responses.length >= MAX_RESPONSES) return
            if (state.recordedResponseBytes >= MAX_RECORDED_RESPONSE_BYTES) return
            if (declared !== undefined && state.recordedResponseBytes + declared > MAX_RECORDED_RESPONSE_BYTES) return
            response.clone().arrayBuffer()
              .then(buffer => recordResponse(response.url, type, buffer))
              .catch(() => {})
          } catch {
            // A streamed or opaque response cannot be cloned; the page still gets it.
          }
        }).catch(() => {})
      } catch {
        // The request still runs; only the recording is skipped.
      }
      return result
    }
  }
  if (typeof state.originalXhrSend === 'function') {
    globalThis.XMLHttpRequest.prototype.send = function captureDownloadXhrSend(...args) {
      try {
        this.addEventListener('load', () => {
          try {
            const url = this.responseURL
            const type = this.getResponseHeader('content-type') ?? ''
            // Skip an oversized or already-budgeted body before copying it.
            const declared = declaredBytes(this.getResponseHeader('content-length'))
            if (declared !== undefined && (declared === 0 || declared > MAX_RESPONSE_BYTES)) return
            if (state.responses.length >= MAX_RESPONSES || state.recordedResponseBytes >= MAX_RECORDED_RESPONSE_BYTES) return
            const response = this.response
            if (response instanceof Blob) {
              if (response.size === 0 || response.size > MAX_RESPONSE_BYTES) return
              response.arrayBuffer()
                .then(buffer => recordResponse(url, type || response.type, buffer))
                .catch(() => {})
            } else if (response instanceof ArrayBuffer) {
              if (response.byteLength === 0 || response.byteLength > MAX_RESPONSE_BYTES) return
              recordResponse(url, type, response.slice(0))
            } else if (typeof response === 'string') {
              const encoded = new TextEncoder().encode(response)
              if (encoded.byteLength === 0 || encoded.byteLength > MAX_RESPONSE_BYTES) return
              recordResponse(url, type, encoded.buffer)
            }
          } catch {
            // A response type we cannot read is skipped; the page still gets it.
          }
        }, { once: true })
      } catch {
        // The request still runs; only the recording is skipped.
      }
      return state.originalXhrSend.apply(this, args)
    }
  }
  globalThis[KEY] = state
  return { installed: true }
}

/** Injected into the clicked tab: read the capture spy's recorded blobs, anchors, and fetches. */
function readCaptureDownloadSpy() {
  const state = globalThis.__dshCaptureDownloadSpy
  if (state === undefined || state.active !== true) return { active: false, blobs: [], anchors: [], responses: [] }
  return {
    active: true,
    blobs: state.blobs.map(record => ({ url: record.url, type: record.type, size: record.size, at: record.at })),
    anchors: state.anchors.map(record => ({ href: record.href, download: record.download, at: record.at })),
    responses: state.responses.map(record => ({ url: record.url, type: record.type, size: record.size, at: record.at })),
  }
}

/** Injected into the clicked tab: the bytes of one page-fetched response the capture accepted. */
function readCaptureDownloadResponseBytes(url) {
  const state = globalThis.__dshCaptureDownloadSpy
  if (state === undefined || state.active !== true || typeof url !== 'string') return { error: 'unavailable' }
  const record = Array.isArray(state.responses) ? state.responses.find(item => item.url === url) : undefined
  if (record === undefined || !(record.buffer instanceof ArrayBuffer)) return { error: 'unavailable' }
  const bytes = new Uint8Array(record.buffer)
  // Injected page functions cannot call the service worker's encodeBase64Bytes,
  // so this encodes in place; keep the two loops in sync.
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000))
  }
  return { base64: btoa(binary), bytes: bytes.length, contentType: typeof record.type === 'string' ? record.type : '' }
}

/** Injected into the clicked tab: restore every wrapper the spy replaced. */
function uninstallCaptureDownloadSpy() {
  const state = globalThis.__dshCaptureDownloadSpy
  if (state === undefined) return { removed: false }
  try { URL.createObjectURL = state.originalCreateObjectURL } catch {}
  try { HTMLAnchorElement.prototype.click = state.originalAnchorClick } catch {}
  try { if (typeof state.originalFetch === 'function') globalThis.fetch = state.originalFetch } catch {}
  try {
    if (typeof state.originalXhrSend === 'function') globalThis.XMLHttpRequest.prototype.send = state.originalXhrSend
  } catch {}
  state.active = false
  delete globalThis.__dshCaptureDownloadSpy
  return { removed: true }
}

/** Base64-encode bytes without spreading a large array into String.fromCharCode. */
function encodeBase64Bytes(bytes) {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

/** Number of bytes a base64 string decodes to, without decoding it. */
function base64ByteLength(value) {
  const text = String(value ?? '').replace(/=+$/u, '')
  if (text === '') return 0
  return Math.floor(text.length * 3 / 4)
}

/** Validate an accept list sent by the plugin, defensively. */
function requireCaptureAccept(value) {
  if (value === undefined) return undefined
  return requireAcceptList(value)
}

/** A URL a capture may hand back: http(s), or a blob: URL minted by an http(s) page. */
function captureCandidateUrl(value) {
  if (typeof value !== 'string' || value === '') return undefined
  let url
  try { url = new URL(value) } catch { return undefined }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    if (url.username !== '' || url.password !== '') return undefined
    return url.href
  }
  if (url.protocol !== 'blob:') return undefined
  let inner
  try { inner = new URL(url.pathname) } catch { return undefined }
  if (inner.protocol !== 'http:' && inner.protocol !== 'https:') return undefined
  if (inner.username !== '' || inner.password !== '') return undefined
  return url.href
}

/** Origin of an http(s) or blob: URL, for the model; never the URL itself. */
function captureSourceOrigin(value) {
  if (typeof value !== 'string' || value === '') return ''
  try {
    const url = new URL(value)
    if (url.protocol === 'blob:') {
      try { return new URL(url.pathname).origin } catch { return '' }
    }
    return url.origin
  } catch {
    return ''
  }
}

/** The Content-Type a network response declared, from its headers or CDP's sniffed mimeType. */
function networkResponseContentType(response) {
  const headers = isRecord(response?.headers) ? response.headers : {}
  const header = headers['content-type'] ?? headers['Content-Type']
  if (typeof header === 'string' && header !== '') return header
  return String(response?.mimeType ?? '')
}

/** The Content-Disposition a network response declared, for the file name. */
function networkResponseDisposition(response) {
  const headers = isRecord(response?.headers) ? response.headers : {}
  const header = headers['content-disposition'] ?? headers['Content-Disposition']
  return typeof header === 'string' ? header : ''
}

/** The file name a Content-Disposition header proposes, if it names one. */
function captureDispositionFileName(value) {
  if (typeof value !== 'string' || value === '') return undefined
  // RFC 5987: filename*=charset'language'percent-encoded-name. The charset and
  // language may be empty, and the escapes must be decoded before use. A
  // filename* that yields nothing falls back to the plain filename parameter.
  const extended = /filename\*\s*=\s*([^;']*)'([^']*)'([^;\r\n]*)/iu.exec(value)
  if (extended !== null) {
    const charset = extended[1].trim().toLowerCase()
    let encoded = extended[3].trim()
    if (encoded.length >= 2 && ((encoded.startsWith('"') && encoded.endsWith('"'))
      || (encoded.startsWith("'") && encoded.endsWith("'")))) encoded = encoded.slice(1, -1)
    if (encoded !== '') {
      let decoded = encoded
      if (charset === '' || charset === 'utf-8' || charset === 'utf8' || charset === 'iso-8859-1') {
        try { decoded = decodeURIComponent(encoded) } catch { decoded = encoded }
      }
      const name = captureSuggestedFileName(decoded)
      if (name !== undefined) return name
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;\r\n]+))/iu.exec(value)
  const raw = (plain?.[1] ?? plain?.[2] ?? '').trim()
  return captureSuggestedFileName(raw)
}

/**
 * Whether a Chrome download is confirmed to come from this capture's click.
 * Chrome's DownloadItem has no originating tab, and a same-origin referrer can
 * belong to any tab on that site, so neither is used. The debugger session of
 * the clicked tab is the primary proof: Page.downloadWillBegin names the URL of
 * a download that tab started, and Page.windowOpen the URL of a popup it opened
 * (whose document may download itself). The other accepted proof is a download
 * that provably holds the saved file, checked by URL or byte identity after the
 * file is chosen (see claimProvenPageBlobDownloads); everything else is left
 * alone.
 */
function captureOwnsDownload(state, item) {
  // Chrome's DownloadItem has no tab, so even a download a confirmed popup
  // starts is matched through a URL claim: the clicked tab's own download
  // (downloadWillBegin), or the popup's document URL (windowOpen).
  return takeCaptureClaim(state.downloadClaims, [item?.url, item?.finalUrl])
    || takeCaptureClaim(state.windowOpenClaims, [item?.url, item?.finalUrl])
}

/**
 * Whether a tab is confirmed to be a popup this capture's click opened.
 *
 * `openerTabId` alone proves nothing: a Cmd/middle-click on a link, the
 * Downloads bubble, or another extension all open a tab with the clicked tab as
 * its opener without the page being asked. Only a Page.windowOpen URL the
 * clicked tab's own debugger session reported, and that the tab actually shows,
 * confirms a tab (that event also fires for noopener and target=_blank popups).
 * A blank tab is never confirmed on its opener or on arrival order: if the event
 * precedes the tab, its claim waits for the tab update that loads the URL.
 * A popup Chrome reports no URL for (window.open('') then navigating) is
 * therefore not followed: its download stays in Downloads, never a closed tab.
 * Takes that claim when matched.
 */
function captureOwnsTab(state, tab) {
  return takeCaptureClaim(state.windowOpenClaims, [tab?.pendingUrl, tab?.url])
}

/**
 * Whether one just-reported Page.windowOpen URL is the URL of an unconfirmed
 * tab. Only an exact URL match counts, so an unrelated tab that happens to have
 * the clicked tab as its opener can never consume the claim.
 */
function captureTabHasClaim(state, tab, url) {
  const key = captureClaimKey(url)
  if (key === undefined) return false
  if (![tab?.pendingUrl, tab?.url].some(value => captureClaimKey(value) === key)) return false
  return takeCaptureClaim(state.windowOpenClaims, [url])
}

/** The popup URL a window-open claim matched for this tab, if it was one. */
function capturePopupUrl(tab) {
  return [tab?.pendingUrl, tab?.url].find(value => {
    const key = captureClaimKey(value)
    // about:blank names no document, so it must not become a claim or candidate.
    return key !== undefined && !/^about:/iu.test(key)
  })
}

/** Whether an already-owned download of the chosen URL has the chosen byte count. */
function captureOwnsChosenBytes(state, chosen) {
  if (!Number.isSafeInteger(chosen?.bytes) || chosen.bytes <= 0) return false
  const key = captureClaimKey(chosen?.url)
  if (key === undefined) return false
  return [...state.ownedDownloads.values()]
    .some(entry => entry.bytes === chosen.bytes && entry.urls.includes(key))
}

/**
 * Consume one claim for any of `urls`. Each Page.downloadWillBegin or
 * Page.windowOpen event of the clicked tab is one claim, so it confirms one
 * download or tab: a second tab that downloads or opens the same URL at the
 * same time finds no claim left and is left alone.
 */
function takeCaptureClaim(claims, urls) {
  for (const value of urls) {
    const url = captureClaimKey(value)
    const count = url === undefined ? 0 : claims.get(url) ?? 0
    if (count <= 0) continue
    if (count === 1) claims.delete(url)
    else claims.set(url, count - 1)
    return true
  }
  return false
}

function addCaptureClaim(claims, value) {
  const url = captureClaimKey(value)
  if (url !== undefined) claims.set(url, (claims.get(url) ?? 0) + 1)
}

/** One normalized form for every URL the capture compares. */
function captureClaimKey(value) {
  if (typeof value !== 'string' || value === '') return undefined
  try { return new URL(value).href } catch { return undefined }
}

/** A file name Chrome proposed for a download, stripped to its last segment. */
function captureSuggestedFileName(value) {
  if (typeof value !== 'string' || value === '') return undefined
  const base = value.split(/[\\/]/u).pop() ?? ''
  const name = base.trim().slice(0, 200).trim()
  return name === '' ? undefined : name
}

/**
 * Remove one Chrome download whose file the workspace already holds.
 *
 * A download still running is cancelled. One that already finished cannot be
 * cancelled: erasing its entry drops it from Chrome's list but leaves the file
 * in the Downloads folder, so its file is deleted instead. Returns true only
 * when the copy is gone; a locked or already-moved file keeps its entry, so the
 * caller counts it as left rather than reporting a cleanup that did not happen.
 */
async function discardChromeDownload(id) {
  let state
  try {
    const [item] = await chrome.downloads.search({ id })
    state = item?.state
  } catch {
    return false
  }
  // Removing the file (or cancelling the transfer) is what the workspace needs;
  // erasing the now-dead list entry is cosmetic, so a failed erase must not turn
  // a removed copy into a reported leftover.
  if (state === 'complete') {
    try { await chrome.downloads.removeFile(id) } catch { return false }
  } else {
    try { await chrome.downloads.cancel(id) } catch { return false }
  }
  try { await chrome.downloads.erase({ id }) } catch {}
  return true
}

/** Let Chrome finish a download the capture paused but did not replace. */
async function resumeChromeDownload(id) {
  try { await chrome.downloads.resume(id) } catch {}
}

/** Close one tab the captured click opened, after re-verifying it is not DSH or Site-Access-blocked. */
async function closeCaptureDownloadTab(tabId, policy = undefined) {
  if (policy !== undefined) {
    let tab
    try {
      tab = await chrome.tabs.get(tabId)
    } catch {
      return
    }
    for (const candidate of [tab?.url, tab?.pendingUrl]) {
      if (typeof candidate !== 'string' || candidate === '') continue
      if (policy.isDshOrigin?.(candidate) === true) return
      const isBlank = candidate === 'about:blank' || candidate === 'chrome://newtab' || candidate === 'chrome://newtab/'
      if (!isBlank && !isAllowedExtensionUrl(policy, candidate, { allowBlob: true })) return
    }
  }
  try { await chrome.tabs.remove(tabId) } catch {}
}

/** Record one capture candidate, keeping the bounded list. */
function recordCaptureDownloadCandidate(state, candidate) {
  if (typeof candidate?.url === 'string' && candidate.url !== ''
    && state.policy !== undefined && !isAllowedExtensionUrl(state.policy, candidate.url, { allowBlob: true })) {
    // A network response is ordinary page traffic (images, pixels), not the
    // click's file, so only the other sources count as a refused download.
    if (candidate.via !== 'response') state.refusedByPolicy++
    return
  }
  // One budget for every captured file, so a page that keeps building blobs
  // cannot pin an unbounded amount of memory in the service worker.
  const bytes = Number.isSafeInteger(candidate?.bytes) && candidate.bytes > 0 ? candidate.bytes : 0
  if (bytes > 0) {
    if (state.capturedBytes + bytes > MAX_CAPTURE_DOWNLOAD_NETWORK_BYTES) return
    state.capturedBytes += bytes
  }
  if (state.candidates.length < MAX_CAPTURE_DOWNLOAD_CANDIDATES) state.candidates.push(candidate)
}

/**
 * Build the capture state and its four Chrome event listeners (downloads,
 * tab creation, tab updates, and the debugger's own events). Sources are armed
 * before the click: a download the clicked tab confirms it started is paused,
 * not cancelled, and settled only after the plugin reports the save; tabs the
 * click confirms are remembered so their URL can be read and the tab closed;
 * network responses with a file type are kept for a body read when they finish.
 */
function createCaptureDownloadState({ tabId, accept, policy = undefined }) {
  const state = {
    captureId: crypto.randomUUID(),
    tabId,
    accept,
    policy,
    candidates: [],
    navigated: false,
    spyInstalled: false,
    lastSpyReadAt: 0,
    seenUrls: new Set(),
    // Popups confirmed to be this click's, by the URL Page.windowOpen reported.
    openedTabs: new Map(),
    // Tabs created during the capture that are not confirmed yet: never read,
    // closed, or used for attribution unless a confirmation arrives.
    unconfirmedTabs: new Map(),
    // URLs the clicked tab's debugger session reported for its own downloads
    // and popups. Together with the identity proof in
    // claimProvenPageBlobDownloads, these are the only ownership proofs the
    // capture accepts; see captureOwnsDownload.
    downloadClaims: new Map(),
    windowOpenClaims: new Map(),
    // Downloads the accept list rejected: a file was produced and left to
    // Chrome, so a timeout can say so instead of claiming nothing appeared.
    rejectedDownloads: 0,
    // Downloads left to Chrome because the plugin would refuse the size.
    oversizedDownloads: 0,
    // Downloads created while armed, kept untouched until confirmed.
    unconfirmedDownloads: new Map(),
    // Confirmed downloads the capture paused: id -> { urls }. They are only
    // cancelled after the plugin confirms the workspace save.
    ownedDownloads: new Map(),
    pendingPauses: new Set(),
    // URLs of downloads the clicked tab itself started (as opposed to a popup).
    clickDownloadUrls: new Set(),
    // Document URLs of popups the click confirmed, whose download is the file.
    popupDownloadUrls: new Set(),
    responseRequests: new Map(),
    responseBodies: 0,
    networkBytes: 0,
    // Every captured candidate's bytes, whatever its source.
    capturedBytes: 0,
    // Candidates Site Access or the DSH Web block refused, reported as refusedByPolicy.
    refusedByPolicy: 0,
    pendingBodies: new Set(),
    target: undefined,
  }
  state.onDownloadCreated = item => {
    try {
      if (!isRecord(item) || !Number.isSafeInteger(item.id)) return
      if (captureOwnsDownload(state, item)) claimCaptureDownload(state, item)
      else if (state.unconfirmedDownloads.size < MAX_CAPTURE_DOWNLOAD_CANDIDATES) state.unconfirmedDownloads.set(item.id, item)
    } catch {
      // A malformed download item must not break the capture window.
    }
  }
  state.onTabCreated = tab => {
    try {
      if (!isRecord(tab) || !Number.isSafeInteger(tab.id) || tab.id === state.tabId) return
      if (captureOwnsTab(state, tab)) {
        // Keep the claim: the popup's own document may be downloaded after the
        // tab is confirmed, and confirmCaptureTab re-arms it for that download.
        confirmCaptureTab(state, tab.id, capturePopupUrl(tab))
        return
      }
      // No URL match: this is the user's tab (or a tab whose Page.windowOpen
      // claim has not arrived yet). It is never read or closed; a later tab
      // update that loads the claimed URL confirms it instead.
      if (state.unconfirmedTabs.size < MAX_CAPTURE_DOWNLOAD_CANDIDATES) state.unconfirmedTabs.set(tab.id, tab)
    } catch {
      // Ignore a tab event that cannot be read.
    }
  }
  // A popup can navigate and close faster than the poll loop; record its URL
  // from the tab update while the tab is still there.
  state.onTabUpdated = (updatedTabId, changeInfo, tab) => {
    try {
      if (!Number.isSafeInteger(updatedTabId) || updatedTabId === state.tabId) return
      if (state.unconfirmedTabs.has(updatedTabId)) {
        const candidate = { ...state.unconfirmedTabs.get(updatedTabId), ...tab, url: changeInfo?.url ?? tab?.url }
        if (!captureOwnsTab(state, candidate)) return
        confirmCaptureTab(state, updatedTabId, capturePopupUrl(candidate))
      }
      if (!state.openedTabs.has(updatedTabId)) return
      const url = captureCandidateUrl(changeInfo?.url)
        ?? captureCandidateUrl(tab?.url)
        ?? captureCandidateUrl(tab?.pendingUrl)
      if (url === undefined) return
      if (state.policy !== undefined && !isAllowedExtensionUrl(state.policy, url, { allowBlob: true })) {
        state.openedTabs.delete(updatedTabId)
        state.refusedByPolicy++
        return
      }
      if (state.openedTabs.get(updatedTabId) !== undefined) return
      state.openedTabs.set(updatedTabId, { url })
      recordCaptureDownloadCandidate(state, {
        source: 'url',
        via: 'window-open',
        url,
        contentType: '',
        observedAt: Date.now(),
      })
    } catch {
      // Ignore a tab update that cannot be read.
    }
  }
  state.onDebuggerEvent = (source, method, eventParams = {}) => {
    try {
      if (source?.tabId !== state.tabId || source.sessionId !== undefined) return
      if (method === 'Page.downloadWillBegin') {
        // The clicked tab itself started this download: confirm it, whether
        // Chrome's downloads.onCreated arrived before or after this event.
        if (typeof eventParams.url !== 'string' || eventParams.url === '') return
        addCaptureClaim(state.downloadClaims, eventParams.url)
        state.clickDownloadUrls.add(captureClaimKey(eventParams.url))
        confirmCaptureDownloads(state)
        return
      }
      if (method === 'Page.windowOpen') {
        if (typeof eventParams.url !== 'string' || eventParams.url === '') return
        addCaptureClaim(state.windowOpenClaims, eventParams.url)
        // The claim confirms one popup tab, or the download its document starts
        // when Chrome reports that first. Only this event confirms a tab: the
        // opener alone is what a user's Cmd/middle-click also produces.
        for (const [tabId, tab] of [...state.unconfirmedTabs]) {
          if (!captureTabHasClaim(state, tab, eventParams.url)) continue
          confirmCaptureTab(state, tabId, eventParams.url)
          return
        }
        // No tab shows this URL yet. The claim stays armed for the tab that
        // loads it (or for the document download at that URL); it is never
        // paired with a tab by opener or arrival order.
        confirmCaptureDownloads(state)
        return
      }
      if (method === 'Page.frameNavigated') {
        if (eventParams.frame?.parentId === undefined) state.navigated = true
        return
      }
      if (method === 'Page.loadEventFired') {
        state.navigated = true
        return
      }
      if (method === 'Network.responseReceived') {
        const requestId = eventParams.requestId
        if (typeof requestId !== 'string' || state.responseRequests.has(requestId)) return
        if (state.responseRequests.size >= MAX_CAPTURE_DOWNLOAD_CANDIDATES) return
        const response = isRecord(eventParams.response) ? eventParams.response : {}
        const url = captureCandidateUrl(response.url)
        if (url === undefined) return
        const contentType = networkResponseContentType(response)
        const contentDisposition = networkResponseDisposition(response)
        // An extension entry must be matched against the name the response
        // declares, since an endpoint URL often has none. The same name is kept
        // on the record: selection re-applies matchesAccept, so a response that
        // passed this gate without it could never be chosen and would only spend
        // the capture's body budget.
        const suggestedFileName = captureDispositionFileName(contentDisposition)
        if (!matchesAccept({
          contentType,
          url,
          ...(suggestedFileName === undefined ? {} : { suggestedFileName }),
        }, state.accept)) return
        state.responseRequests.set(requestId, {
          requestId,
          url,
          status: Number(response.status) || 0,
          resourceType: String(eventParams.type ?? ''),
          contentType,
          contentDisposition,
          ...(suggestedFileName === undefined ? {} : { suggestedFileName }),
          encodedDataLength: 0,
          observedAt: Date.now(),
        })
        return
      }
      if (method === 'Network.loadingFinished') {
        const record = state.responseRequests.get(eventParams.requestId)
        if (record === undefined) return
        record.encodedDataLength = Number(eventParams.encodedDataLength) || 0
        state.responseRequests.delete(record.requestId)
        const promise = loadCaptureDownloadResponseBody(state, record)
        state.pendingBodies.add(promise)
        void promise.finally(() => state.pendingBodies.delete(promise))
      }
    } catch {
      // Debugger events are best-effort; one malformed event must not break the capture.
    }
  }
  return state
}

/** Re-check the downloads seen so far against newly confirmed URLs. */
function confirmCaptureDownloads(state) {
  for (const [id, item] of [...state.unconfirmedDownloads]) {
    if (!captureOwnsDownload(state, item)) continue
    state.unconfirmedDownloads.delete(id)
    claimCaptureDownload(state, item)
  }
}

/**
 * Own an unconfirmed download only when it provably holds the chosen file.
 *
 * Chrome does not always report Page.downloadWillBegin for a blob: download a
 * page starts from its own anchor, so the copy can stay untracked. Ownership is
 * proven by byte identity, never by URL similarity or byte count: the download
 * URL must be a blob: URL and the page blob record the spy saw at exactly that
 * URL must hold bytes equal to the chosen file. Only that page-blob record can
 * prove identity; a network response record at the same URL is not the page's
 * blob and never authorizes a claim. A blob URL's content is immutable, so the bytes the
 * page spy fetched from it are the bytes the download holds. A same-length
 * different file, an http: URL (a one-time URL can return other bytes), and a
 * download no page blob matches are all left untouched.
 */
function claimProvenPageBlobDownloads(state, chosen) {
  if (state.unconfirmedDownloads.size === 0) return
  const chosenBytes = typeof chosen?.base64 === 'string' ? chosen.base64 : undefined
  if (chosenBytes === undefined) return
  for (const [id, item] of [...state.unconfirmedDownloads]) {
    const keys = [item.url, item.finalUrl]
      .map(captureClaimKey)
      .filter(value => value !== undefined && /^blob:/iu.test(value))
    if (keys.length === 0) continue
    const proven = keys.some(key => state.candidates.some(candidate =>
      candidate.via === 'blob-anchor'
      && captureClaimKey(candidate?.url) === key
      && typeof candidate?.base64 === 'string'
      && candidate.base64 === chosenBytes))
    if (!proven) continue
    state.unconfirmedDownloads.delete(id)
    claimCaptureDownload(state, item, { candidate: false })
  }
}

/** Track a tab confirmed as this click's popup, so its URL is read and it is closed. */
function confirmCaptureTab(state, tabId, popupUrl) {
  state.unconfirmedTabs.delete(tabId)
  if (popupUrl !== undefined && state.policy !== undefined
    && !isAllowedExtensionUrl(state.policy, popupUrl, { allowBlob: true })) {
    state.refusedByPolicy++
    return
  }
  if (!state.openedTabs.has(tabId)) state.openedTabs.set(tabId, undefined)
  // A popup whose document is itself the file is downloaded at its own URL:
  // the window-open claim that confirmed the tab also covers that download.
  if (popupUrl !== undefined) {
    addCaptureClaim(state.windowOpenClaims, popupUrl)
    state.popupDownloadUrls.add(captureClaimKey(popupUrl))
  }
  confirmCaptureDownloads(state)
}

/**
 * Record a confirmed download as a candidate and pause it, so it neither lands
 * on disk nor is lost: it is cancelled only after the plugin reports that the
 * workspace save succeeded, and resumed otherwise. A download the capture
 * cannot fetch (data:, file:) or has not accepted is left running.
 *
 * `candidate: false` claims a copy only for cleanup. Such a claim runs after
 * the result is already fixed, so recording it could never be returned; keeping
 * it out of the candidate list means a later reordering cannot mislabel `via`
 * or select a blob duplicate over the real source.
 */
function claimCaptureDownload(state, item, { candidate = true } = {}) {
  const url = captureCandidateUrl(item.finalUrl || item.url)
  if (url === undefined) return
  const contentType = typeof item.mime === 'string' ? item.mime : ''
  const suggestedFileName = captureSuggestedFileName(item.filename)
  // Chrome names a blob: download from the anchor's download attribute and a
  // Content-Disposition download from its header, so an accept list of
  // extensions must be checked against that name, not the URL's last segment.
  if (url === undefined || !matchesAccept({ url, contentType, filename: suggestedFileName }, state.accept)) {
    if (url !== undefined) state.rejectedDownloads += 1
    return
  }
  if (state.ownedDownloads.has(item.id)) return
  // This item belongs to the capture (the clicked tab reported it, or it provably
  // holds the saved file), so a refusal is this capture's to clean up, whatever
  // its size: cancel it (or remove its file) instead of letting Chrome keep it.
  if (state.policy !== undefined && [item.url, item.finalUrl].some(candidate => typeof candidate === 'string'
    && candidate !== '' && !isAllowedExtensionUrl(state.policy, candidate, { allowBlob: true }))) {
    state.refusedByPolicy++
    state.pendingPauses.add(discardChromeDownload(item.id))
    return
  }
  // The plugin refuses to fetch a file this large, so this download could never
  // be saved from its URL: leave it to Chrome instead of pausing it for nothing.
  if (Number.isSafeInteger(item.fileSize) && item.fileSize > MAX_FETCH_FILE_BYTES) {
    state.oversizedDownloads += 1
    return
  }
  const fileSize = Number.isSafeInteger(item.fileSize) && item.fileSize > 0 ? item.fileSize : undefined
  const entry = {
    urls: [item.url, item.finalUrl].map(captureClaimKey).filter(value => value !== undefined),
    ...(fileSize === undefined ? {} : { bytes: fileSize }),
  }
  state.ownedDownloads.set(item.id, entry)
  // The record (and its alarm) exists before the pause can land, so a worker
  // restart or a closed browser never leaves a paused download unrecorded.
  const recorded = recordCaptureCleanup(state)
  // A page-built (blob:) or small file can finish before the pause lands.
  // A completed download stays tracked only so that, once the workspace holds
  // that same file, the duplicate can be removed from disk; it is never
  // resumed or otherwise touched.
  state.pendingPauses.add(recorded
    .then(() => chrome.downloads.pause(item.id))
    .then(() => {}, async () => {
      const [current] = await chrome.downloads.search({ id: item.id }).catch(() => [])
      if (current?.state === 'complete') {
        entry.completed = true
        // Completion is the one state a restarting worker must still know: a
        // completed download is never resumed and never erased unverified.
        await persistCaptureDownloadEntry(state, item.id, entry)
      } else {
        state.ownedDownloads.delete(item.id)
      }
    }))
  // A cleanup-only claim is not offered as the captured file; the caller
  // already has the real source (or will read it), and recording this blob
  // duplicate would mislabel via and could be chosen instead.
  if (!candidate) return
  const fromPopup = entry.urls.some(value => state.popupDownloadUrls.has(value))
    || !entry.urls.some(value => state.clickDownloadUrls.has(value))
  recordCaptureDownloadCandidate(state, {
    source: 'url',
    via: fromPopup ? 'window-open' : 'download',
    url,
    contentType,
    ...(suggestedFileName === undefined ? {} : { suggestedFileName }),
    ...(fileSize === undefined ? {} : { bytes: fileSize }),
    observedAt: Date.now(),
  })
}

/**
 * Fetch one matching network response's body while the debugger still owns the
 * request, and record its bytes as a candidate. The body is decoded in the
 * extension only; the plugin receives base64, never a response URL with a token.
 */
async function loadCaptureDownloadResponseBody(state, record) {
  if (state.responseBodies >= MAX_CAPTURE_DOWNLOAD_RESPONSE_BODIES) return
  if (state.networkBytes >= MAX_CAPTURE_DOWNLOAD_NETWORK_BYTES) return
  if (record.encodedDataLength > MAX_FETCH_FILE_BYTES) return
  state.responseBodies++
  try {
    const body = await debuggerCommand(state.target, 'Network.getResponseBody', { requestId: record.requestId })
    const encoded = typeof body?.body === 'string' ? body.body : ''
    const base64 = body?.base64Encoded === true ? encoded : encodeBase64Bytes(new TextEncoder().encode(encoded))
    const bytes = base64ByteLength(base64)
    if (bytes === 0 || bytes > MAX_FETCH_FILE_BYTES) return
    state.networkBytes += bytes
    recordCaptureDownloadCandidate(state, {
      source: 'bytes',
      via: 'response',
      url: record.url,
      contentType: record.contentType,
      contentDisposition: record.contentDisposition,
      ...(record.suggestedFileName === undefined ? {} : { suggestedFileName: record.suggestedFileName }),
      base64,
      bytes,
      observedAt: record.observedAt,
    })
  } catch {
    // Chrome evicted the body, or the page navigated away: another source may
    // still capture the file.
  }
}

/** Arm every capture source before the click, so nothing it starts is missed. */
async function armCaptureDownloadSources(state, target) {
  state.target = target
  chrome.downloads.onCreated.addListener(state.onDownloadCreated)
  chrome.tabs.onCreated?.addListener(state.onTabCreated)
  chrome.tabs.onUpdated?.addListener(state.onTabUpdated)
  chrome.debugger.onEvent.addListener(state.onDebuggerEvent)
  try {
    // The page world cannot import matchesAccept or isRejectedMimeType, so it
    // gets the validated accept list and the shipped rejection policy as data.
    await runInFrame(state.tabId, 0, installCaptureDownloadSpy, [state.accept ?? null, CAPTURE_MIME_POLICY], 'MAIN')
    state.spyInstalled = true
  } catch {
    // A page that cannot run injected scripts still has the download, tab, and
    // network sources.
  }
  await debuggerCommand(target, 'Network.enable', {
    maxTotalBufferSize: MAX_CAPTURE_DOWNLOAD_NETWORK_BYTES,
    maxResourceBufferSize: MAX_FETCH_FILE_BYTES,
  })
  await debuggerCommand(target, 'Page.enable')
}

/**
 * Disarm every capture source. Only what the capture owns is touched: its own
 * Chrome listeners, the page spy, the Network domain it enabled, and popups
 * confirmed as this click's. The Page domain stays enabled because the shared
 * debugger attachment relies on it for dialog events. Owned downloads are not
 * settled here; see settleCaptureDownloads.
 */
async function disarmCaptureDownloadSources(state) {
  chrome.downloads.onCreated.removeListener(state.onDownloadCreated)
  chrome.tabs.onCreated?.removeListener(state.onTabCreated)
  chrome.tabs.onUpdated?.removeListener(state.onTabUpdated)
  chrome.debugger.onEvent.removeListener(state.onDebuggerEvent)
  for (const openedTabId of [...state.openedTabs.keys()]) await closeCaptureDownloadTab(openedTabId, state.policy)
  if (state.spyInstalled) {
    // Only the main world can restore the page's URL.createObjectURL and
    // anchor click wrappers; an isolated-world assignment would leave them in place.
    try { await runInFrame(state.tabId, 0, uninstallCaptureDownloadSpy, [], 'MAIN') } catch {}
  }
  if (state.pendingPauses.size > 0) await Promise.allSettled([...state.pendingPauses])
  try { await debuggerCommand(state.target, 'Network.disable') } catch {}
}

/**
 * Settle the downloads a capture paused. With `savedUrl`, the workspace holds
 * that file, so the download for it is cancelled and erased; every other owned
 * download is resumed, so Chrome finishes it as if the capture never ran.
 */
async function settleCaptureDownloads(owned, savedUrl, savedBytes) {
  const saved = captureClaimKey(savedUrl)
  const recorded = [...owned]
  owned.clear()
  // Without a save there is nothing to remove, so every recorded download that
  // is not known to be complete is resumed. With a save every recorded download
  // is a possible copy of the file, and the ones not removed are resumed. A
  // completed download is never resumed; in the no-save path it stays in
  // Downloads and is reported as left.
  const tracked = saved === undefined ? recorded.filter(([, entry]) => entry.completed !== true) : recorded
  // A completed download excluded above still sits in Downloads: count it as
  // left even though it is never resumed.
  let left = recorded.length - tracked.length
  // The saved file's own download is removed only when that can be verified:
  // its size, as Chrome reports it, equals the saved byte count, and it is the
  // only possible such download (at the saved URL if one matches the URL,
  // otherwise among all of them). A second fetch of a one-time URL can return
  // other bytes, and two invoices from one template can share a length, so
  // neither the URL alone nor the first same-size download proves "same file".
  // An entry whose size Chrome cannot report could be that same file, so it
  // also breaks uniqueness. When in doubt nothing is removed: a duplicate in
  // Downloads, never a loss.
  let match
  if (saved !== undefined && Number.isSafeInteger(savedBytes) && savedBytes > 0) {
    const sized = []
    let unverifiable = 0
    for (const candidate of tracked) {
      // An ambiguous entry may be another tab's copy of the same URL.
      if (candidate[1].ambiguous === true) { unverifiable++; continue }
      const bytes = await chromeDownloadBytes(candidate[0])
      if (bytes === undefined) { unverifiable++; continue }
      if (bytes === savedBytes) sized.push(candidate)
    }
    const atUrl = sized.filter(([, entry]) => entry.urls.includes(saved))
    const pool = atUrl.length > 0 ? atUrl : sized
    if (pool.length === 1 && unverifiable === 0) match = pool[0]
  }
  let removed = 0
  for (const [id, entry] of tracked) {
    if (match !== undefined && id === match[0]) {
      if (await discardChromeDownload(id)) {
        removed = 1
        continue
      }
      // The copy could not be removed: report it as left, never as cleaned up.
    }
    left++
    if (entry.completed !== true) await resumeChromeDownload(id)
  }
  return { removed, leftInDownloads: left }
}

/** The size Chrome reports for one download, when it knows it. */
async function chromeDownloadBytes(id) {
  try {
    const [item] = await chrome.downloads.search({ id })
    // DownloadItem.fileSize is what Chrome reports for the file on disk.
    // (Chromium currently fills it from the same total as totalBytes, so this
    // is a defensive preference, not a decoded-versus-wire guarantee.) A size
    // Chrome cannot report is unknown: removing bytes the workspace may not
    // hold is the one failure this cleanup must never make.
    if (Number.isSafeInteger(item?.fileSize) && item.fileSize > 0) return item.fileSize
  } catch {}
  return undefined
}

/**
 * Owned downloads waiting for the plugin to report the workspace save, keyed by
 * capture id. If no report arrives in time, they are resumed: a file is never
 * discarded before a confirmed save.
 */
const CAPTURE_CLEANUP_KEY = 'dsh-capture-download-cleanups'
const CAPTURE_CLEANUP_ALARM = 'dsh-capture-download-cleanup'

/**
 * Pending cleanups live in chrome.storage.local, not only in memory: a worker
 * that restarts while a download is paused must still resume it, and session
 * storage is cleared on a browser restart and when the extension is disabled,
 * reloaded, or updated, while Chrome can restore a paused download after a
 * restart. Each entry is { owned: [[id, { urls, completed?, ambiguous? }]],
 * selectedUrl, deadline }: only the fields settlement reads, and URLs reduced to
 * origin and path so a signed download URL's query never lands in the profile.
 * A record is written before the first download is paused, so a paused download
 * never exists without one; the alarm is re-armed from the store at startup
 * because an extension reload clears alarms.
 */
async function readCaptureCleanups() {
  // chrome.storage.local is content-script readable by default, and this store
  // can be written before any other settings read; restrict it first. A failure
  // here is not fatal to the capture (the stored URLs carry no query string),
  // but it must not make the settle path unusable.
  await ensureTrustedLocalStorage().catch(() => {})
  const stored = (await chrome.storage.local.get(CAPTURE_CLEANUP_KEY))[CAPTURE_CLEANUP_KEY]
  return isRecord(stored) ? stored : {}
}

async function writeCaptureCleanups(cleanups) {
  if (Object.keys(cleanups).length === 0) {
    await chrome.storage.local.remove(CAPTURE_CLEANUP_KEY)
    await chrome.alarms.clear(CAPTURE_CLEANUP_ALARM).catch(() => {})
    return
  }
  await chrome.storage.local.set({ [CAPTURE_CLEANUP_KEY]: cleanups })
  await armCaptureCleanupAlarm(cleanups)
}

/** Point the one cleanup alarm at the earliest deadline left in the store. */
async function armCaptureCleanupAlarm(cleanups) {
  const deadlines = Object.values(cleanups)
    .map(entry => entry?.deadline)
    .filter(value => Number.isFinite(value))
  if (deadlines.length === 0) {
    await chrome.alarms.clear(CAPTURE_CLEANUP_ALARM).catch(() => {})
    return
  }
  await chrome.alarms.create(CAPTURE_CLEANUP_ALARM, { when: Math.min(...deadlines) })
}

/** Re-arm the cleanup alarm after an extension reload cleared it. */
async function ensureCaptureCleanupAlarm() {
  await armCaptureCleanupAlarm(await readCaptureCleanups())
}

// Every read-modify-write of the store runs on this chain, so two captures in
// different tabs, a finish report, and the alarm cannot overwrite each other.
let captureCleanupChain = Promise.resolve()

function withCaptureCleanups(update) {
  const run = captureCleanupChain.then(async () => {
    const cleanups = await readCaptureCleanups()
    const outcome = await update(cleanups)
    await writeCaptureCleanups(cleanups)
    return outcome
  })
  captureCleanupChain = run.then(() => {}, () => {})
  return run
}

/** A cleanup-store form of a URL: no query, fragment, credentials, or token. */
function captureCleanupUrl(value) {
  const key = captureClaimKey(value)
  if (key === undefined) return undefined
  try {
    const url = new URL(key)
    // A blob: URL's path is the inner URL; rebuild it so the stored key stays a
    // stable URL that captureClaimKey parses back to the same string.
    if (url.protocol === 'blob:') {
      const inner = new URL(url.pathname)
      return 'blob:' + inner.origin + inner.pathname
    }
    return url.origin + url.pathname
  } catch {
    return undefined
  }
}

/** Write or refresh this capture's record, before any download it owns is paused. */
function recordCaptureCleanup(state, selectedUrl) {
  return withCaptureCleanups(cleanups => {
    // Persist only what settlement reads, with query-free URLs: the store is a
    // file in the profile and a download URL can carry a signed token.
    cleanups[state.captureId] = {
      owned: [...state.ownedDownloads].map(([id, entry]) => [id, {
        urls: entry.urls.map(captureCleanupUrl).filter(value => value !== undefined),
        ...(entry.completed === true ? { completed: true } : {}),
        ...(entry.ambiguous === true ? { ambiguous: true } : {}),
      }]),
      selectedUrl: captureCleanupUrl(selectedUrl) ?? cleanups[state.captureId]?.selectedUrl ?? '',
      deadline: Date.now() + CAPTURE_DOWNLOAD_CLEANUP_WAIT_MS,
    }
  })
}

/** Refresh one download's recorded state after its pause outcome is known. */
function persistCaptureDownloadEntry(state, id, entry) {
  const completed = entry?.completed === true
  return withCaptureCleanups(cleanups => {
    const record = cleanups[state.captureId]
    if (record === undefined) return
    record.owned = record.owned.map(([ownedId, owned]) => (ownedId === id
      ? [ownedId, { ...owned, ...(completed ? { completed: true } : {}) }]
      : [ownedId, owned]))
  }).catch(() => {})
}

/**
 * Settle one capture's downloads, then drop its record. The record goes only
 * after settling, so a worker that dies in between still finds it; settling
 * twice is harmless (cancel, resume, and erase are idempotent).
 */
async function settleCaptureCleanup(captureId, savedBytes, { saved }) {
  const entry = (await readCaptureCleanups())[captureId]
  if (entry === undefined) return undefined
  const outcome = await settleCaptureDownloads(new Map(entry.owned), saved ? entry.selectedUrl : undefined, savedBytes)
  await withCaptureCleanups(cleanups => { delete cleanups[captureId] })
  return outcome
}

/**
 * Chrome's DownloadItem names no tab, so two downloads of the same URL during
 * the capture cannot be told apart: the clicked tab's claim may have matched
 * the other tab's item. Such entries are never erased, only resumed.
 */
function markAmbiguousCaptureDownloads(state) {
  const unowned = new Set()
  for (const item of state.unconfirmedDownloads.values()) {
    for (const value of [item?.url, item?.finalUrl]) {
      const key = captureClaimKey(value)
      if (key !== undefined) unowned.add(key)
    }
  }
  for (const entry of state.ownedDownloads.values()) {
    if (entry.urls.some(url => unowned.has(url))) entry.ambiguous = true
  }
}

/**
 * Keep the capture's owned downloads for the plugin's save report. Returns the
 * capture id the report must quote, or undefined when nothing is held.
 */
async function holdCaptureDownloads(state, selectedUrl) {
  markAmbiguousCaptureDownloads(state)
  if (state.ownedDownloads.size === 0) {
    // A record may exist from a claim whose pause then failed: drop it.
    await withCaptureCleanups(cleanups => { delete cleanups[state.captureId] })
    return undefined
  }
  await recordCaptureCleanup(state, selectedUrl)
  return state.captureId
}

/** page.captureDownloadFinish: the plugin reports whether it saved the file. */
async function finishCaptureDownload(params) {
  if (typeof params?.captureId !== 'string') return { settled: false, reason: 'no capture id' }
  const saved = params.saved === true
  const outcome = await settleCaptureCleanup(params.captureId,
    saved && Number.isSafeInteger(params.bytes) ? params.bytes : undefined, { saved })
  if (outcome === undefined) {
    return { settled: false, reason: 'the capture was already settled, most likely after its wait expired' }
  }
  return { settled: true, saved, ...outcome }
}

/** Resume every paused download whose save report did not arrive in time. */
async function expireCaptureCleanups(now = Date.now()) {
  const expired = Object.entries(await readCaptureCleanups()).filter(([, entry]) => !(entry.deadline > now))
  for (const [captureId] of expired) await settleCaptureCleanup(captureId, undefined, { saved: false })
}

/** Read the page-created blob spy once and record any blob or download anchor it saw. */
async function collectCaptureDownloadBlobs(state, { blobsOnly = false } = {}) {
  if (!state.spyInstalled) return
  if (Date.now() - state.lastSpyReadAt < CAPTURE_DOWNLOAD_SPY_READ_MS) return
  state.lastSpyReadAt = Date.now()
  let snapshot
  try {
    // The wrappers live in the page's own world, so read the state there too.
    snapshot = await runInFrame(state.tabId, 0, readCaptureDownloadSpy, [], 'MAIN')
  } catch {
    return
  }
  if (!isRecord(snapshot) || snapshot.active !== true) return
  const anchors = Array.isArray(snapshot.anchors) ? snapshot.anchors : []
  for (const anchor of anchors) {
    const url = captureCandidateUrl(anchor?.href)
    if (url === undefined || state.seenUrls.has(url)) continue
    state.seenUrls.add(url)
    const suggestedFileName = captureSuggestedFileName(anchor?.download)
    if (/^blob:/iu.test(url)) {
      await collectCaptureDownloadBlob(state, url, suggestedFileName)
    } else {
      if (blobsOnly) continue
      recordCaptureDownloadCandidate(state, {
        source: 'url',
        via: 'anchor',
        url,
        contentType: '',
        ...(suggestedFileName === undefined ? {} : { suggestedFileName }),
        observedAt: Number.isFinite(anchor?.at) ? anchor.at : Date.now(),
      })
    }
  }
  const blobs = Array.isArray(snapshot.blobs) ? snapshot.blobs : []
  for (const blob of blobs) {
    const url = captureCandidateUrl(blob?.url)
    if (url === undefined || !/^blob:/iu.test(url) || state.seenUrls.has(url)) continue
    const contentType = typeof blob?.type === 'string' ? blob.type : ''
    // Reading a large blob costs memory, so skip the ones this capture cannot
    // accept. The URL stays unseen so a later anchor that makes it acceptable is
    // still collected.
    if (!matchesAccept({ contentType, url }, state.accept)) continue
    state.seenUrls.add(url)
    await collectCaptureDownloadBlob(state, url)
  }
  // A file the page fetched with fetch/XHR: the bytes stay in the page until a
  // capture accepts this response. The post-choice tail only needs blob records.
  if (blobsOnly) return
  const responses = Array.isArray(snapshot.responses) ? snapshot.responses : []
  for (const response of responses) {
    const url = captureCandidateUrl(response?.url)
    if (url === undefined || state.seenUrls.has(url)) continue
    const contentType = typeof response?.type === 'string' ? response.type : ''
    // A rejected response URL also stays unseen: a later anchor or blob for it
    // may still be acceptable, and marking it seen would suppress that source.
    if (!matchesAccept({ contentType, url }, state.accept)) continue
    state.seenUrls.add(url)
    await collectCaptureDownloadResponse(state, { ...response, url })
  }
}

/** Read one page-created blob's bytes inside the page; the model never sees the blob URL. */
async function collectCaptureDownloadBlob(state, url, suggestedFileName) {
  let payload
  try {
    payload = await runInFrame(state.tabId, 0, fetchFileAsBase64, [url, MAX_FETCH_FILE_BYTES, 'page'])
  } catch {
    return
  }
  if (!isRecord(payload) || typeof payload.base64 !== 'string') return
  const bytes = base64ByteLength(payload.base64)
  if (bytes === 0) return
  recordCaptureDownloadCandidate(state, {
    source: 'bytes',
    via: 'blob-anchor',
    url,
    contentType: typeof payload.contentType === 'string' ? payload.contentType : '',
    contentDisposition: typeof payload.contentDisposition === 'string' ? payload.contentDisposition : '',
    ...(suggestedFileName === undefined ? {} : { suggestedFileName }),
    base64: payload.base64,
    bytes,
    observedAt: Date.now(),
  })
}

/** Read one page-fetched response's bytes from the page and record it as a candidate. */
async function collectCaptureDownloadResponse(state, response) {
  let payload
  try {
    payload = await runInFrame(state.tabId, 0, readCaptureDownloadResponseBytes, [response.url], 'MAIN')
  } catch {
    return
  }
  if (!isRecord(payload) || typeof payload.base64 !== 'string') return
  const bytes = base64ByteLength(payload.base64)
  if (bytes === 0 || bytes > MAX_FETCH_FILE_BYTES) return
  recordCaptureDownloadCandidate(state, {
    source: 'bytes',
    via: 'response',
    url: response.url,
    contentType: typeof payload.contentType === 'string' && payload.contentType !== ''
      ? payload.contentType
      : (typeof response.type === 'string' ? response.type : ''),
    base64: payload.base64,
    bytes,
    observedAt: Number.isFinite(response.at) ? response.at : Date.now(),
  })
}

/** Read the URL of every tab the click opened, then close that tab. */
async function collectCaptureDownloadTabs(state) {
  for (const [openedTabId, recorded] of [...state.openedTabs]) {
    if (recorded !== undefined) continue
    let tab
    try {
      tab = await chrome.tabs.get(openedTabId)
    } catch {
      state.openedTabs.delete(openedTabId)
      continue
    }
    const url = captureCandidateUrl(tab?.pendingUrl) ?? captureCandidateUrl(tab?.url)
    if (url === undefined) continue
    if (state.policy !== undefined && !isAllowedExtensionUrl(state.policy, url, { allowBlob: true })) {
      state.openedTabs.delete(openedTabId)
      state.refusedByPolicy++
      continue
    }
    state.openedTabs.set(openedTabId, { url })
    recordCaptureDownloadCandidate(state, {
      source: 'url',
      via: 'window-open',
      url,
      contentType: '',
      observedAt: Date.now(),
    })
    // The URL has been read; the tab the click opened is no longer needed.
    await closeCaptureDownloadTab(openedTabId, state.policy)
  }
}

/** Read every source once, including any response body still being fetched. */
async function collectCaptureDownloadCandidates(state) {
  await collectCaptureDownloadBlobs(state)
  await collectCaptureDownloadTabs(state)
  if (state.pendingBodies.size > 0) await Promise.allSettled([...state.pendingBodies])
}

/** Choose the first acceptable file, and describe the other acceptable files seen. */
function chooseCapturedDownload(state) {
  const choice = selectDownloadCandidate(state.candidates, {
    accept: state.accept,
    maxAlso: MAX_CAPTURE_DOWNLOAD_ALSO,
  })
  return choice.selected === undefined ? undefined : choice
}

/** Shape the extension result for the plugin: bytes or a URL, never both, never a page spy. */
function capturedDownloadResult(state, choice) {
  const { selected, also } = choice
  const result = {
    captured: true,
    source: selected.source === 'bytes' ? 'bytes' : 'url',
    via: selected.via,
    contentType: typeof selected.contentType === 'string' ? selected.contentType : '',
    ...(typeof selected.contentDisposition === 'string' && selected.contentDisposition !== ''
      ? { contentDisposition: selected.contentDisposition } : {}),
    ...(typeof selected.suggestedFileName === 'string' && selected.suggestedFileName !== ''
      ? { suggestedFileName: selected.suggestedFileName } : {}),
    ...(typeof selected.url === 'string' ? { url: selected.url } : {}),
    sourceOrigin: captureSourceOrigin(selected.url),
    navigated: state.navigated,
    also,
  }
  if (selected.source === 'bytes') {
    result.base64 = selected.base64
    result.bytes = selected.bytes
  }
  return result
}

/**
 * Click one element and capture the file the click produces.
 *
 * The four sources are armed before the click and disarmed in a finally:
 * Chrome downloads the clicked tab confirms it started (paused, then erased
 * only once the plugin reports the workspace save, else resumed), popups the
 * clicked tab confirms it opened (their URL read, then the tab closed),
 * page-created blobs recorded by a main-world spy (bytes read inside the page),
 * and network responses fetched with Network.getResponseBody. The first
 * acceptable file completes the capture and the others are reported as `also`.
 * Returns a URL for the plugin to fetch, or the bytes themselves; a page that
 * navigates during the capture is reported with navigated: true and a second
 * call is the expected retry.
 */
async function captureDownload(params, signal, policy = undefined) {
  const tabId = requireTabId(params.tabId)
  const mode = requireClickTarget(params)
  const timeoutMs = params.timeoutMs ?? DEFAULT_CAPTURE_DOWNLOAD_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_CAPTURE_DOWNLOAD_TIMEOUT_MS) {
    throw new Error('timeoutMs must be an integer between 1 and ' + String(MAX_CAPTURE_DOWNLOAD_TIMEOUT_MS))
  }
  const accept = requireCaptureAccept(params.accept)
  const activePolicy = policy ?? await getDomainFilter()
  signal?.throwIfAborted()
  const initialTab = await chrome.tabs.get(tabId)
  requireExpectedOrigin(params.expectedOrigin, initialTab?.url)
  return withDebugger(tabId, async target => {
    const currentTab = await chrome.tabs.get(tabId)
    requireExpectedOrigin(params.expectedOrigin, currentTab?.url)
    // Resolve the target before arming: the pointer must land while the capture
    // is already listening, and resolving can scroll the page.
    const clickPoint = await resolveClickPoint(params, mode, target)
    const state = createCaptureDownloadState({ tabId, accept, policy: activePolicy })
    let result
    let settled = false
    let unwinding = false
    try {
      await armCaptureDownloadSources(state, target)
      await dispatchClickAt(target, tabId, clickPoint.x, clickPoint.y, clickPoint.beforePress, clickPoint.beforePress)
      const deadline = Date.now() + timeoutMs
      let chosen
      let tailUntil = 0
      let ownedAtChoice = 0
      for (;;) {
        signal?.throwIfAborted()
        // Once a file is chosen, the sources that can still confirm the copy it
        // leaves behind are the download events and the page's own blob records:
        // a page that saved response bytes builds its blob and starts its
        // download only after that response was chosen. Tabs and bodies are not
        // worth re-reading at this point.
        if (chosen === undefined) {
          await collectCaptureDownloadCandidates(state)
          const choice = chooseCapturedDownload(state)
          if (choice !== undefined) {
            chosen = capturedDownloadResult(state, choice)
            ownedAtChoice = state.ownedDownloads.size
            // A file chosen from a Chrome download already has its copy claimed.
            // Only the other sources can be followed by a download of the same
            // bytes, which is what the tail exists to claim.
            if (choice.selected.via !== 'download') tailUntil = Date.now() + CAPTURE_DOWNLOAD_TAIL_MS
          }
        }
        if (chosen !== undefined) {
          result = chosen
          const claimed = state.ownedDownloads.size > ownedAtChoice || captureOwnsChosenBytes(state, chosen)
          if (!claimed && Date.now() < tailUntil) {
            // A page can fetch the chosen bytes and download them through a blob
            // after the file was chosen, when the collect pass no longer runs.
            // Read the spy's blob records only while such a download is
            // unconfirmed (no tabs, responses, or bodies are re-read), and claim
            // it only when the page blob it names holds the chosen bytes.
            if (state.unconfirmedDownloads.size > 0) {
              await collectCaptureDownloadBlobs(state, { blobsOnly: true })
              claimProvenPageBlobDownloads(state, chosen)
            }
            await delay(CAPTURE_DOWNLOAD_POLL_MS, signal ?? new AbortController().signal)
            continue
          }
          break
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          // Distinguish "nothing was offered" from a produced download the
          // accept list rejected and left to Chrome.
          const offered = state.candidates.length > 0 || state.rejectedDownloads > 0
          result = {
            captured: false,
            // A refusal by Site access or the DSH Web block comes first: retrying the click cannot help.
            reason: state.refusedByPolicy > 0
              ? 'the download was refused by Site Access or the DSH Web block'
              : offered
                ? 'no acceptable file within ' + String(timeoutMs) + ' ms'
                : state.oversizedDownloads > 0
                  ? 'the produced file exceeds the 10 MiB save limit'
                  : 'no file within ' + String(timeoutMs) + ' ms',
            navigated: state.navigated,
            clicked: true,
          }
          break
        }
        await delay(Math.min(CAPTURE_DOWNLOAD_POLL_MS, remaining), signal ?? new AbortController().signal)
      }
      if (state.refusedByPolicy > 0) result.refusedByPolicy = state.refusedByPolicy
    } catch (error) {
      // An abort during the tail leaves `result` set to a file the caller will
      // never receive: without this the paused download would wait for the
      // cleanup alarm instead of the finally below.
      unwinding = true
      throw error
    } finally {
      await disarmCaptureDownloadSources(state)
      // Without a deliverable selected file there is nothing to save, so paused
      // downloads are resumed now; otherwise they wait for the plugin's report.
      if (result?.captured !== true || unwinding) {
        await settleCaptureDownloads(state.ownedDownloads, undefined)
        await withCaptureCleanups(cleanups => { delete cleanups[state.captureId] })
        settled = true
      }
    }
    const captureId = settled ? undefined : await holdCaptureDownloads(state, result.url)
    const captured = captureId === undefined ? result : { ...result, captureId }
    // Report the user's unsafe-downloads opt-in with the captured file, so the
    // plugin may fall back to an unconfined write only when no sandbox backend
    // is usable and the user allowed it, exactly as dsh_browser_save_file does.
    return withUnsafeDownloads(captured)
  })
}

function redactNetworkUrl(value, includeSensitiveData = false) {
  const text = String(value)
  // A data: URL carries file bytes; always replace it with the same compact
  // placeholder evaluation results use, even when sensitive data was asked for.
  if (/^data:/iu.test(text)) return elideDataUrl(text)
  try {
    const url = new URL(text)
    if (includeSensitiveData) return url.href.slice(0, 2_048)
    url.username = ''
    url.password = ''
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY_PATTERN.test(key)
        || (typeof SENSITIVE_EXACT_QUERY_KEY !== 'undefined' && SENSITIVE_EXACT_QUERY_KEY.test(key))) {
        url.searchParams.set(key, '[REDACTED]')
      }
    }
    if (url.hash) url.hash = '#[REDACTED]'
    return url.href.slice(0, 2_048)
  } catch {
    return String(value).slice(0, 2_048)
  }
}

function redactNetworkLocation(value, baseUrl) {
  const text = String(value)
  if (/^data:/iu.test(text)) return redactNetworkUrl(text)
  try {
    const resolved = new URL(text, baseUrl)
    if (baseUrl !== undefined && !/^[a-z][a-z0-9+.-]*:/iu.test(text)) {
      const safe = new URL(redactNetworkUrl(resolved.href))
      return (safe.pathname || '/') + safe.search + safe.hash
    }
    return redactNetworkUrl(resolved.href)
  } catch {
    return text.slice(0, 1_000)
  }
}

function redactNetworkHeaders(headers, includeSensitiveData = false, baseUrl = undefined, isDshOrigin = undefined) {
  if (!isRecord(headers)) return {}
  return Object.fromEntries(Object.entries(headers).slice(0, 100).map(([name, value]) => {
    const normalizedName = String(name).toLowerCase()
    const text = String(value)
    let safeValue
    if (/^data:/iu.test(text)) safeValue = redactNetworkUrl(text)
    else if ((normalizedName === 'cookie' || normalizedName === 'set-cookie') && baseUrl !== undefined && isDshOrigin?.(baseUrl) === true) {
      safeValue = '[REDACTED]'
    } else if (includeSensitiveData && normalizedName === 'cookie') {
      safeValue = text.split(';').map(part => {
        const at = part.indexOf('=')
        if (at === -1) return part
        const cookieName = part.slice(0, at)
        return /^dsh-auth-/iu.test(cookieName.trim()) ? cookieName + '=[REDACTED]' : part
      }).join(';').slice(0, 1_000)
    } else if (includeSensitiveData && normalizedName === 'set-cookie') {
      safeValue = text.split(/\r?\n/u).map(line => {
        const firstPart = line.split(';', 1)[0] ?? ''
        const at = firstPart.indexOf('=')
        return at !== -1 && /^dsh-auth-/iu.test(firstPart.slice(0, at).trim()) ? '[REDACTED]' : line
      }).join('\n').slice(0, 1_000)
    } else if (includeSensitiveData) safeValue = text.slice(0, 1_000)
    else if (normalizedName === ':path') safeValue = redactNetworkPath(value, baseUrl)
    else if (normalizedName === 'location') safeValue = redactNetworkLocation(text, baseUrl)
    else if (SENSITIVE_HEADER_PATTERN.test(normalizedName)) {
      safeValue = '[REDACTED]'
    } else safeValue = text.slice(0, 1_000)
    return [String(name).slice(0, 200), safeValue]
  }))
}

function redactNetworkPath(value, baseUrl) {
  const text = String(value)
  if (/^data:/iu.test(text)) return redactNetworkUrl(text)
  try {
    const url = new URL(text, baseUrl)
    const safeUrl = new URL(redactNetworkUrl(url.href))
    return (safeUrl.pathname || '/') + safeUrl.search
  } catch {
    return text.slice(0, 1_000)
  }
}

/**
 * Narrow captured records for the caller. A request matches urlIncludes when
 * its request URL, any redirect URL, or its response URL contains one of the
 * substrings (case-insensitive). Filters combine, and omitHeaders drops the
 * header maps without touching cookies or opted-in bodies. Pure so tests can
 * extract it from this file, which the service worker cannot be imported from.
 */
function filterNetworkRequests(requests, options = {}) {
  const list = Array.isArray(requests) ? requests : []
  const includes = Array.isArray(options.urlIncludes) ? options.urlIncludes : []
  const types = Array.isArray(options.resourceTypes) ? options.resourceTypes : []
  const needles = includes.map(item => String(item).toLowerCase()).filter(item => item !== '')
  const keep = list.filter(record => {
    if (types.length > 0 && !types.includes(String(record?.resourceType ?? ''))) return false
    if (needles.length === 0) return true
    const urls = [record?.url, record?.response?.url]
    if (Array.isArray(record?.redirects)) {
      for (const redirect of record.redirects) urls.push(redirect?.url)
    }
    return urls.some(url => typeof url === 'string' && needles.some(needle => url.toLowerCase().includes(needle)))
  })
  const filteredOut = list.length - keep.length
  if (options.omitHeaders !== true) return { requests: keep, filteredOut }
  const stripped = keep.map(record => {
    const copy = { ...record }
    delete copy.requestHeaders
    delete copy.pendingResponseExtraHeaders
    if (copy.response !== null && typeof copy.response === 'object' && !Array.isArray(copy.response)) {
      const response = { ...copy.response }
      delete response.headers
      delete response.extraHeaders
      copy.response = response
    }
    return copy
  })
  return { requests: stripped, filteredOut }
}

function isTextNetworkMime(mimeType) {
  return typeof mimeType === 'string'
    && (/^(text\/|application\/(json|[^;]+\+json|xml|[^;]+\+xml|javascript|x-www-form-urlencoded))/i.test(mimeType))
}

async function captureConsole(params, signal) {
  const tabId = requireTabId(params.tabId)
  const durationMs = params.durationMs ?? 3_000
  if (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > MAX_NETWORK_CAPTURE_MS) {
    throw new Error('durationMs must be an integer between 0 and ' + String(MAX_NETWORK_CAPTURE_MS))
  }
  let sequence
  if (params.steps !== undefined) {
    const settings = await getBehaviorSettings()
    sequence = normalizeSequenceCommand({
      tabId,
      steps: params.steps,
      interActionDelayMs: params.interActionDelayMs,
    }, settings.sequenceDelayMs)
  }
  signal?.throwIfAborted()
  return withDebugger(tabId, async target => {
    const entries = []
    let truncated = false
    const append = entry => {
      if (entries.length >= MAX_CONSOLE_ENTRIES) {
        truncated = true
        return
      }
      entries.push(entry)
    }
    const onEvent = (source, method, eventParams = {}) => {
      if (source.tabId !== tabId) return
      if (method === 'Runtime.consoleAPICalled') {
        const callFrames = eventParams.stackTrace?.callFrames ?? []
        append({
          kind: 'console',
          level: String(eventParams.type ?? 'log'),
          timestamp: Number.isFinite(eventParams.timestamp) ? eventParams.timestamp : undefined,
          url: String(callFrames[0]?.url ?? '').slice(0, 2_000),
          line: Number.isInteger(callFrames[0]?.lineNumber) ? callFrames[0].lineNumber + 1 : undefined,
          arguments: (eventParams.args ?? []).slice(0, 10).map(formatConsoleArgument),
          argumentsTruncated: (eventParams.args?.length ?? 0) > 10,
        })
      } else if (method === 'Runtime.exceptionThrown') {
        const details = eventParams.exceptionDetails ?? {}
        const exception = details.exception ?? {}
        append({
          kind: 'exception',
          level: 'error',
          text: String(exception.description ?? details.text ?? 'Uncaught page exception').slice(0, 2_000),
          url: String(details.url ?? '').slice(0, 2_000),
          line: Number.isInteger(details.lineNumber) ? details.lineNumber + 1 : undefined,
          column: Number.isInteger(details.columnNumber) ? details.columnNumber + 1 : undefined,
        })
      } else if (method === 'Log.entryAdded' && isRecord(eventParams.entry)) {
        const entry = eventParams.entry
        append({
          kind: 'browser-log',
          level: String(entry.level ?? 'info'),
          text: String(entry.text ?? '').slice(0, 2_000),
          source: String(entry.source ?? '').slice(0, 100),
          url: String(entry.url ?? '').slice(0, 2_000),
          line: Number.isInteger(entry.lineNumber) ? entry.lineNumber : undefined,
        })
      }
    }

    chrome.debugger.onEvent.addListener(onEvent)
    try {
      await debuggerCommand(target, 'Runtime.enable')
      await debuggerCommand(target, 'Log.enable').catch(() => {})
      const captureStartedAt = Date.now()
      let sequenceResult
      if (sequence !== undefined) {
        sequenceResult = await executeBrowserOperationNow('page.sequence', {
          tabId,
          steps: sequence.steps,
          interActionDelayMs: sequence.interActionDelayMs,
        }, signal)
      }
      if (durationMs > 0) await delay(durationMs, signal ?? new AbortController().signal)
      return {
        tabId,
        capturedMs: Date.now() - captureStartedAt,
        entryCount: entries.length,
        truncated,
        entries,
        ...(sequenceResult === undefined ? {} : { sequenceResult }),
      }
    } finally {
      chrome.debugger.onEvent.removeListener(onEvent)
      await debuggerCommand(target, 'Log.disable').catch(() => {})
      await debuggerCommand(target, 'Runtime.disable').catch(() => {})
    }
  })
}

function formatConsoleArgument(argument) {
  const value = argument?.value
  if (typeof value === 'string') return value.slice(0, 1_000)
  if (value === null || ['number', 'boolean'].includes(typeof value)) return value
  if (typeof argument?.unserializableValue === 'string') return argument.unserializableValue.slice(0, 1_000)
  return String(argument?.description ?? argument?.type ?? 'unknown').slice(0, 1_000)
}

/** Reads one bounded, rectangular table and its explicitly selected pagination control. */
function readPaginationPage(tableSelector, nextSelector, origin, limits, activation) {
  if (location.origin !== origin) return { state: 'origin_changed' }
  if (document.readyState === 'loading') return { state: 'table_loading' }
  let tables
  let controls
  try {
    tables = document.querySelectorAll(tableSelector)
    controls = document.querySelectorAll(nextSelector)
  } catch {
    return { state: 'invalid_selector' }
  }
  if (tables.length === 0) return { state: 'table_missing' }
  if (tables.length > 1) return { state: 'table_ambiguous' }
  const table = tables[0]
  if (!(table instanceof HTMLTableElement)) return { state: 'unsupported_table' }
  const visible = element => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  if (!visible(table) || table.closest('[aria-busy="true"]')) return { state: 'table_loading' }

  const body = []
  const headingRows = []
  for (const row of table.rows) {
    if (row.parentElement?.tagName === 'TFOOT' || !visible(row)) continue
    if (row.parentElement?.tagName === 'THEAD') headingRows.push(row)
    else body.push(row)
    if (headingRows.length > 1) return { state: 'unsupported_table' }
    // In a table without a thead the first body row can be the heading.
    if (body.length > limits.maxRows + 1) return { state: 'row_limit' }
  }
  const firstCells = body[0]?.cells
  const header = headingRows[0] ?? (firstCells?.length && [...firstCells].every(cell => cell.tagName === 'TH')
    ? body.shift() : undefined)
  if (body.length > limits.maxRows) return { state: 'row_limit' }
  let width
  let size = 0
  const matrix = []
  for (const row of header ? [header, ...body] : body) {
    const cells = [...row.cells].filter(visible)
    if (cells.length > limits.maxColumns || cells.some(cell => cell.colSpan !== 1 || cell.rowSpan !== 1)) {
      return { state: 'unsupported_table' }
    }
    width ??= cells.length
    if (cells.length === 0 || cells.length !== width) return { state: 'unsupported_table' }
    const values = cells.map(cell => (cell.innerText ?? cell.textContent ?? '').trim())
    size += JSON.stringify(values).length + 1
    if (size > limits.maxPageChars) return { state: 'output_limit' }
    matrix.push(values)
  }

  const control = controls[0]
  let next = 'ready'
  if (controls.length > 1) next = 'next_ambiguous'
  else if (control === undefined) next = 'next_missing'
  else if (control.matches(':disabled') || control.disabled === true
    || control.closest('[aria-disabled="true" i]')) next = 'next_disabled'
  else if (!visible(control) || control.closest('[inert], [aria-hidden="true"]')) next = 'next_unavailable'
  else {
    const link = control.closest('a[href]')
    if (link !== null) {
      const target = (link.getAttribute('target') ?? document.querySelector('base[target]')?.target ?? '').toLowerCase()
      let destination
      try { destination = new URL(link.getAttribute('href'), document.baseURI) } catch {}
      if (link.hasAttribute('download') || !['', '_self', '_parent', '_top'].includes(target)
        || destination?.origin !== origin || !['http:', 'https:'].includes(destination?.protocol)) {
        next = 'next_outside_scope'
      }
    }
  }
  const headers = header ? matrix.shift() : []
  const pushButton = (control instanceof HTMLButtonElement || control instanceof HTMLInputElement)
    && control.type === 'button'
  const page = {
    state: 'ready', url: location.href, width: width ?? 0, headers, rows: matrix, next,
    matchesNext: control === this, activation: pushButton ? 'button' : 'pointer',
  }
  if (activation === undefined) return page

  // Recheck and activate a native button in the same document task.
  const currentKey = JSON.stringify([page.url, page.headers, page.rows, page.next, page.activation])
  if (!pushButton || next !== 'ready' || !page.matchesNext || currentKey !== activation.pageKey) return false
  const hit = document.elementFromPoint(activation.x, activation.y)
  if (!control.contains(hit)) return false
  HTMLElement.prototype.click.call(control)
  return true
}

function paginationPageKey(page) {
  return JSON.stringify([page.url, page.headers, page.rows, page.next, page.activation])
}

async function waitForPaginationPage(read, previous, signal) {
  const deadline = Date.now() + PAGINATION_PAGE_WAIT_MS
  const waitSignal = signal ?? new AbortController().signal
  const previousRows = previous === undefined ? undefined : JSON.stringify(previous.rows)
  const previousHeaders = previous === undefined ? undefined : JSON.stringify(previous.headers)
  let latest
  let candidate
  while (true) {
    waitSignal.throwIfAborted()
    try { latest = await read() } catch { latest = { state: 'table_unavailable' } }
    waitSignal.throwIfAborted()
    if (['origin_changed', 'invalid_selector', 'row_limit', 'output_limit'].includes(latest.state)) return latest
    if (latest.state === 'ready' && latest.rows.length > 0
      && (JSON.stringify(latest.rows) !== previousRows || JSON.stringify(latest.headers) !== previousHeaders)) {
      const key = paginationPageKey(latest)
      if (candidate === key) return latest
      candidate = key
    } else {
      candidate = undefined
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await delay(Math.min(remaining, DEFAULT_ELEMENT_WAIT_POLL_INTERVAL_MS), waitSignal)
  }
  if (latest.state !== 'ready') return latest
  if (latest.rows.length === 0) return previous === undefined ? latest : { state: 'no_row_change' }
  if (JSON.stringify(latest.rows) === previousRows) {
    return { state: latest.url === previous.url ? 'no_row_change' : 'repeated_page' }
  }
  return { state: 'table_unstable' }
}

function paginationCsv(headers, rows) {
  const csvCell = value => {
    // Keep simple signed amounts numeric and protect formula-like text on import.
    const formulaLike = /^[=+@-]/u.test(value.normalize('NFKC')) && !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(value)
    const cell = formulaLike ? "'" + value : value
    return /[",\r\n]/u.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell
  }
  return (headers.length > 0 ? [headers, ...rows] : rows)
    .map(row => row.map(csvCell).join(',')).join('\r\n')
}

async function extractPaginatedTable({ tabId, tableSelector, nextSelector, maxPages = 5, columns, format = 'json' }, signal, policy) {
  requireTabId(tabId)
  requireCssSelector(tableSelector, 'The table selector')
  requireCssSelector(nextSelector, 'The Next selector')
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 20) throw new Error('maxPages must be between 1 and 20')
  if (!['json', 'csv'].includes(format)) throw new Error('format must be json or csv')
  if (columns !== undefined && (!Array.isArray(columns) || columns.length < 1 || columns.length > PAGINATION_LIMITS.maxColumns
    || columns.some(name => typeof name !== 'string' || name.trim() === '' || name.length > 1_000))) {
    throw new Error('columns must contain 1 to 30 non-empty heading strings')
  }
  const requestedColumns = columns?.map(name => name.trim())
  if (requestedColumns && new Set(requestedColumns).size !== requestedColumns.length) throw new Error('Column headings must be unique')

  const tab = await chrome.tabs.get(tabId)
  requireTabDomainAccess(policy, tab)
  const origin = new URL(httpUrl(tab.url)).origin
  const args = [tableSelector, nextSelector, origin, PAGINATION_LIMITS]
  const declaration = readPaginationPage.toString()
  const expression = '(' + declaration + ')(' + args.map(value => JSON.stringify(value)).join(',') + ')'

  return withDebugger(tabId, async target => {
    const read = async () => {
      const response = await debuggerCommand(target, 'Runtime.evaluate', { expression, returnByValue: true })
      const value = response.result?.value
      if (response.exceptionDetails !== undefined || !isRecord(value)) throw new Error('The table could not be read')
      return value
    }

    const seen = new Set()
    let rows = []
    let headers = []
    let structure
    let indices
    const data = (heading, entries) => format === 'csv' ? { csv: paginationCsv(heading, entries) } : { rows: entries }
    const finish = stopReason => ({
      tabId, format, pagesRead: seen.size, rowCount: rows.length, headers,
      stopReason, reachedEnd: stopReason === 'next_disabled', ...data(headers, rows),
    })

    let page = await waitForPaginationPage(read, undefined, signal)
    while (page.state === 'ready') {
      if (page.rows.length === 0) return finish('no_rows')
      const shape = JSON.stringify([page.width, page.headers])
      if (structure === undefined) {
        structure = shape
        indices = requestedColumns?.map(name => {
          const first = page.headers.indexOf(name)
          if (first === -1 || first !== page.headers.lastIndexOf(name)) {
            throw new Error('Requested column heading is missing or ambiguous: ' + name)
          }
          return first
        })
      } else if (shape !== structure) return finish('table_structure_changed')

      const rowKey = JSON.stringify(page.rows)
      if (seen.has(rowKey)) return finish('repeated_page')
      if (rows.length + page.rows.length > PAGINATION_LIMITS.maxRows) return finish('row_limit')
      const nextHeaders = requestedColumns ?? page.headers
      const nextRows = rows.concat(indices ? page.rows.map(row => indices.map(index => row[index])) : page.rows)
      if (JSON.stringify({ headers: nextHeaders, ...data(nextHeaders, nextRows) }).length > PAGINATION_LIMITS.maxResultChars) {
        return finish('output_limit')
      }
      headers = nextHeaders
      rows = nextRows
      seen.add(rowKey)

      if (page.next !== 'ready') return finish(page.next)
      if (seen.size >= maxPages) return finish('page_limit')

      const pageKey = paginationPageKey(page)
      const useButton = page.activation === 'button'
      let attempted = false
      const tabReady = async () => {
        const currentTab = await chrome.tabs.get(tabId)
        requireTabDomainAccess(await getDomainFilter(), currentTab)
        signal?.throwIfAborted()
        return !currentTab.pendingUrl
      }
      try {
        const live = await read()
        signal?.throwIfAborted()
        if (live.state === 'origin_changed') return finish('origin_changed')
        if (live.state !== 'ready' || paginationPageKey(live) !== pageKey) return finish('next_changed')
        const nodeId = await querySelectorNode(target, nextSelector)
        const { x, y } = await resolveNodeClickPoint(target, nodeId)
        if (useButton) {
          if (!await tabReady()) return finish('next_changed')
          attempted = true
          const activated = await callNodeFunction(target, nodeId, declaration, [...args, { pageKey, x, y }])
          if (activated !== true) return finish('next_changed')
        } else {
          await dispatchClickAt(target, tabId, x, y, async () => {
            if (!await tabReady()) return false
            const fresh = await callNodeFunction(target, nodeId, declaration, args)
            if (fresh?.state !== 'ready' || fresh.matchesNext !== true || paginationPageKey(fresh) !== pageKey) return false
            if (await callNodeFunction(target, nodeId, CLICK_HIT_TEST_FUNCTION, [x, y]) !== true) return false
            attempted = true
            return true
          })
        }
      } catch {
        signal?.throwIfAborted()
        return finish(attempted ? 'next_click_unverified' : 'next_unavailable')
      }
      if (!attempted) return finish('next_changed')
      page = await waitForPaginationPage(read, page, signal)
      if (!useButton && page.state === 'no_row_change') return finish('next_click_unverified')
    }
    return finish(page.state)
  })
}

function extractPage(params) {
  const tabId = requireTabId(params.tabId)
  const kind = params.kind
  if (!['tables', 'links', 'lists'].includes(kind)) throw new Error('kind must be tables, links, or lists')
  const selector = params.selector === undefined ? undefined : requireCssSelector(params.selector)
  const maxItems = params.maxItems ?? 50
  const maxChars = params.maxChars ?? 20_000
  if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > MAX_EXTRACT_ITEMS) {
    throw new Error('maxItems must be an integer between 1 and ' + String(MAX_EXTRACT_ITEMS))
  }
  if (!Number.isSafeInteger(maxChars) || maxChars < 100 || maxChars > MAX_EXTRACT_CHARS) {
    throw new Error('maxChars must be an integer between 100 and ' + String(MAX_EXTRACT_CHARS))
  }
  const expression = `(() => {
    const kind = ${JSON.stringify(kind)}
    const selector = ${JSON.stringify(selector ?? null)}
    const maxItems = ${maxItems}
    const maxChars = ${maxChars}
    const scope = selector === null ? document : document.querySelector(selector)
    if (!scope) throw new Error('The extraction selector did not match an element')
    const ownMatch = query => scope.nodeType === 1 && scope.matches(query) ? [scope] : []
    const nodes = query => [...ownMatch(query), ...scope.querySelectorAll(query)]
    const text = element => (element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 500)
    let items
    let totalFound
    if (kind === 'tables') {
      const rows = nodes('table').flatMap((table, tableIndex) => Array.from(table.rows, (row, rowIndex) => ({
        tableIndex,
        rowIndex,
        cells: Array.from(row.cells).slice(0, 30).map(cell => text(cell).slice(0, 300)),
      })))
      totalFound = rows.length
      items = rows.slice(0, maxItems)
    } else if (kind === 'links') {
      const links = nodes('a[href]').map(link => ({ text: text(link), href: link.href.slice(0, 2_048), title: (link.title || '').slice(0, 300) }))
      totalFound = links.length
      items = links.slice(0, maxItems)
    } else {
      const listItems = nodes('li').map((item, index) => ({
        index,
        depth: (() => { let depth = 0; let parent = item.parentElement?.closest('li'); while (parent) { depth++; parent = parent.parentElement?.closest('li') } return depth })(),
        text: text(item),
      }))
      totalFound = listItems.length
      items = listItems.slice(0, maxItems)
    }
    const result = { kind, selector, totalFound, items, truncated: totalFound > items.length }
    while (JSON.stringify(result).length > maxChars && result.items.length > 0) {
      result.items.pop()
      result.truncated = true
    }
    return result
  })()`
  return withDebugger(tabId, async target => {
    const response = await debuggerCommand(target, 'Runtime.evaluate', {
      expression,
      returnByValue: true,
    })
    if (response.exceptionDetails !== undefined) {
      const detail = response.exceptionDetails.exception?.description
        ?? response.exceptionDetails.text ?? 'Page extraction failed'
      throw new Error(PAGE_ERROR_PREFIX + String(detail))
    }
    const result = response.result?.value
    if (!isRecord(result)) throw new Error('Chrome returned no structured extraction result')
    return { tabId, ...result }
  })
}

/**
 * Fetch one URL with a tab frame's session and return the bytes as base64.
 * The request runs inside the frame so it carries that page's cookies, origin,
 * and network path, and follows redirects under the page's own CORS rules.
 * When the page received a response it may not read (a cross-origin URL
 * without CORS), nothing more is fetched here: the result asks DSH for user
 * approval and carries a one-time token bound to this tab and URL, which
 * page.fetchFileRetry requires.
 */
async function fetchFileWithTabSession(params, policy) {
  const tabId = requireTabId(params.tabId)
  const frameId = params.frameId === undefined ? 0 : requireFrameId(params.frameId)
  const url = fileSourceUrl(params.url)
  if (policy !== undefined) requireDomainAccess(policy, url, { allowBlob: true })
  const payload = await runInFrame(tabId, frameId, fetchFileAsBase64, [url, MAX_FETCH_FILE_BYTES, 'page'])
  if (!isRecord(payload)) throw new Error('The tab returned no download result')
  if (payload.blockedByCors === true) {
    // Backstop: fetchFileAsBase64 never reports a blob: URL as CORS-blocked. The service worker cannot read a page's blob: URL, so it is never retried there.
    if (url.startsWith('blob:')) throw new Error('The blob: URL could not be read from this tab. It may have been revoked, or it was created in a frame this tab cannot read (a cross-origin iframe): pass the tabId and frameId of the creating frame, and save before the page revokes it.')
    return { tabId, frameId, needsApproval: 'cors-retry', url, retryToken: issueFetchRetryToken(tabId, url) }
  }
  if (typeof payload.error === 'string') throw new Error(PAGE_ERROR_PREFIX + payload.error)
  if (policy !== undefined && typeof payload.finalUrl === 'string') {
    requireDomainAccess(policy, payload.finalUrl, { allowBlob: true })
  }
  return { tabId, frameId, ...payload }
}

/**
 * Run one user-approved credentialed fetch from the service worker. The token
 * must match the tab and the exact URL it was issued for, and is consumed
 * whatever happens. Redirects are not followed: a redirect returns its target
 * with a fresh token, so DSH can ask the user about that hop too.
 */
async function fetchFileApprovedRetry(params, policy) {
  const tabId = requireTabId(params.tabId)
  const url = downloadUrl(params.url)
  if (policy !== undefined) requireDomainAccess(policy, url)
  consumeFetchRetryToken(params.retryToken, tabId, url)
  const redirects = []
  const requested = new URL(url).href
  const onBeforeRedirect = details => {
    if (details.tabId === -1 && details.initiator === self.location.origin) redirects.push(details)
  }
  const webRequest = chrome.webRequest
  webRequest?.onBeforeRedirect.addListener(onBeforeRedirect, { urls: ['http://*/*', 'https://*/*'], tabId: -1 })
  const findHop = () => redirects.findLast(details => details.url === requested)
  let payload
  try {
    payload = await fetchFileAsBase64(url, MAX_FETCH_FILE_BYTES, 'extension', 'manual')
    // The webRequest event can be dispatched after fetch() resolves.
    for (let waited = 0; payload?.redirected === true && findHop() === undefined && waited < 2_000; waited += 50) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  } finally {
    webRequest?.onBeforeRedirect.removeListener(onBeforeRedirect)
  }
  if (!isRecord(payload)) throw new Error('The extension returned no download result')
  if (payload.redirected === true) {
    const hop = findHop()
    if (hop === undefined || typeof hop.redirectUrl !== 'string') {
      throw new Error('The server redirected the download, but the extension could not read the redirect target. Reload the unpacked extension so it has the webRequest permission.')
    }
    let location
    try {
      location = downloadUrl(hop.redirectUrl)
    } catch (error) {
      throw new Error('The server redirected the download to an unsupported URL: ' + String(error?.message ?? error))
    }
    if (policy !== undefined) requireDomainAccess(policy, location)
    return { tabId, needsApproval: 'redirect', url, status: hop.statusCode, location, retryToken: issueFetchRetryToken(tabId, location) }
  }
  if (typeof payload.error === 'string') throw new Error(PAGE_ERROR_PREFIX + payload.error)
  if (policy !== undefined && typeof payload.finalUrl === 'string') {
    requireDomainAccess(policy, payload.finalUrl)
  }
  return { tabId, frameId: 0, ...payload }
}

/** An HTTP(S) download URL without embedded credentials, normalized. */
function downloadUrl(value) {
  const url = httpUrl(value)
  const parsedUrl = new URL(url)
  if (parsedUrl.username || parsedUrl.password) throw new Error('Download URLs cannot contain embedded credentials')
  return parsedUrl.href
}

/**
 * A URL dsh_browser_save_file may have a tab fetch: an HTTP(S) download URL, or
 * a blob: URL minted by a page (blob:https://host/uuid). A blob: URL is only
 * ever read from inside a page, never by the service worker, so only the
 * page path (fetchFileWithTabSession) uses this; retries keep using downloadUrl.
 */
function fileSourceUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    return downloadUrl(value)
  }
  if (url.protocol === 'data:') {
    throw new Error('data: URLs are not supported. Decode it into a Blob with dsh_browser_evaluate on the top-level page (no frameId), call URL.createObjectURL on it, then pass that blob: URL. The chrome-browser skill has the recipe.')
  }
  if (url.protocol !== 'blob:') return downloadUrl(value)
  // A blob: URL's origin is the inner URL's origin when that is HTTP(S), else "null".
  if (url.origin === 'null') throw new Error('Only blob: URLs created by an HTTP or HTTPS page can be saved')
  let inner
  try {
    inner = new URL(url.pathname)
  } catch {
    throw new Error('The blob: URL is invalid')
  }
  if (inner.username || inner.password) throw new Error('Download URLs cannot contain embedded credentials')
  return url.href
}

function issueFetchRetryToken(tabId, url) {
  const now = Date.now()
  for (const [token, entry] of fetchRetryTokens) {
    if (entry.expiresAt <= now) fetchRetryTokens.delete(token)
  }
  while (fetchRetryTokens.size >= MAX_FETCH_RETRY_TOKENS) {
    fetchRetryTokens.delete(fetchRetryTokens.keys().next().value)
  }
  const token = crypto.randomUUID()
  fetchRetryTokens.set(token, { tabId, url, expiresAt: now + FETCH_RETRY_TOKEN_TTL_MS })
  return token
}

function consumeFetchRetryToken(token, tabId, url) {
  const entry = typeof token === 'string' ? fetchRetryTokens.get(token) : undefined
  if (entry !== undefined) fetchRetryTokens.delete(token)
  if (entry === undefined || entry.expiresAt <= Date.now() || entry.tabId !== tabId || entry.url !== url) {
    throw new Error('This download retry was not offered by the extension for this tab and URL, or it expired. Run dsh_browser_save_file again.')
  }
}

/**
 * Fetch one URL and encode its body. Self-contained: it runs inside the tab
 * frame (via) 'page', and in the service worker as via 'extension'.
 * A page fetch that fails before any response is reported as CORS-blocked
 * only when a no-cors probe shows the server answered, so plain network
 * failures are reported instead of retried. With redirect 'manual', a
 * redirect answer is reported as { redirected: true } and not followed.
 */
async function fetchFileAsBase64(url, maxBytes, via, redirect = 'follow') {
  const requester = via === 'page' ? 'The page' : 'The extension'
  // A blob: URL lives in the storage key that created it: a cross-origin frame's blob needs that
  // frame, and the service worker can never read one. Never probe a blob: URL with no-cors, and
  // never report it as CORS-blocked (which would invite a retry).
  const isBlob = url.startsWith('blob:')
  const blobError = { error: 'The blob: URL could not be read from this tab. It may have been revoked, or it was created in a frame this tab cannot read (a cross-origin iframe): pass the tabId and frameId of the creating frame, and save before the page revokes it.' }
  let response
  try {
    response = await fetch(url, { credentials: 'include', cache: 'no-store', redirect })
  } catch (error) {
    if (isBlob) return blobError
    if (via === 'page') {
      try {
        await fetch(url, { mode: 'no-cors', credentials: 'include', cache: 'no-store', redirect: 'follow' })
        return { blockedByCors: true }
      } catch {}
    }
    return { error: requester + ' could not fetch the URL: ' + String(error?.message ?? error) }
  }
  if (redirect === 'manual' && response.type === 'opaqueredirect') return { redirected: true }
  if (response.type === 'opaque' || response.type === 'opaqueredirect') {
    if (isBlob) return blobError
    return via === 'page' ? { blockedByCors: true } : { error: requester + ' cannot read the response' }
  }
  if (!response.ok) return { error: requester + ' request failed with HTTP status ' + String(response.status) }
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { error: 'The file is larger than the ' + String(maxBytes) + '-byte limit' }
  }
  const blob = await response.blob()
  if (blob.size > maxBytes) return { error: 'The file is larger than the ' + String(maxBytes) + '-byte limit' }
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000))
  }
  return {
    via,
    finalUrl: response.url || url,
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    contentDisposition: response.headers.get('content-disposition') ?? '',
    bytes: bytes.length,
    base64: btoa(binary),
  }
}

/**
 * Merge the owned and blocked download ids saved in chrome.storage.session.
 * A failed read is not cached, so the next event or call retries it; only a
 * browser without session storage at all falls back to in-memory tracking.
 * @returns {Promise<boolean>} whether ownership is known from storage.
 */
function loadDownloadOwnership() {
  if (downloadOwnershipPromise === undefined) {
    downloadOwnershipPromise = (async () => {
      // Yield first: a synchronous throw below must clear the promise after it was stored.
      await null
      if (typeof chrome.storage?.session?.get !== 'function') {
        downloadOwnershipHydrated = true
        return true
      }
      try {
        const stored = await chrome.storage.session.get([OWNED_DOWNLOADS_KEY, BLOCKED_DOWNLOADS_KEY])
        const savedOwned = stored?.[OWNED_DOWNLOADS_KEY]
        if (Array.isArray(savedOwned)) {
          for (const id of savedOwned) {
            if (Number.isSafeInteger(id) && id >= 0) ownedDownloadIds.add(id)
          }
        }
        const savedBlocked = stored?.[BLOCKED_DOWNLOADS_KEY]
        if (isRecord(savedBlocked)) {
          for (const [key, entry] of Object.entries(savedBlocked)) {
            const id = Number(key)
            if (Number.isSafeInteger(id) && id >= 0 && isRecord(entry) && typeof entry.reason === 'string') {
              blockedDownloads.set(id, { reason: entry.reason, cleanupFailed: entry.cleanupFailed === true })
            }
          }
        }
        downloadOwnershipHydrated = true
        return true
      } catch (error) {
        downloadOwnershipReadError = error instanceof Error ? error.message : String(error)
        downloadOwnershipPromise = undefined
        return false
      }
    })()
  }
  return downloadOwnershipPromise
}

/**
 * Save owned and blocked download ids to chrome.storage.session. Every write
 * carries the whole in-memory record, so after a skipped or failed write the
 * next successful one also stores what was missed.
 * @param {number} [downloadId] - the download that changed, named in a warning.
 */
function persistDownloadOwnership(downloadId = undefined) {
  const forDownload = downloadId === undefined ? '' : ' for download ' + String(downloadId)
  downloadOwnershipQueue = downloadOwnershipQueue.then(async () => {
    // Writing without the stored ids would erase the ownership a previous worker saved.
    if (!await loadDownloadOwnership()) {
      console.warn('Could not save download ownership' + forDownload + ': session storage could not be read: ' + downloadOwnershipReadError)
      return
    }
    try {
      await chrome.storage?.session?.set?.({
        [OWNED_DOWNLOADS_KEY]: [...ownedDownloadIds],
        [BLOCKED_DOWNLOADS_KEY]: Object.fromEntries(blockedDownloads),
      })
    } catch (error) {
      console.warn('Could not save download ownership' + forDownload + ' to session storage: '
        + (error instanceof Error ? error.message : String(error)))
    }
  })
  return downloadOwnershipQueue
}

/**
 * Whether this extension started a download: its id is in the stored or
 * in-memory record, or Chrome's own byExtensionId names this extension
 * (startDownload is the only caller of chrome.downloads.download). The second
 * source covers a record that is unreadable or lost an id to a failed write.
 * @param {number} downloadId - Chrome download id.
 * @param {object} [item] - the DownloadItem, when the caller already has it.
 * @returns {Promise<{ owned: boolean, known: boolean }>} known is false when the
 *   lookup failed, or storage was unreadable and the lookup did not establish ownership.
 */
async function downloadOwnership(downloadId, item = undefined) {
  const loaded = await loadDownloadOwnership()
  if (ownedDownloadIds.has(downloadId)) return { owned: true, known: true }
  let record = item
  if (typeof record?.byExtensionId !== 'string') {
    try {
      [record] = await chrome.downloads.search({ id: downloadId })
    } catch (error) {
      console.warn('Could not look up download ' + String(downloadId) + ' to check its owner: '
        + (error instanceof Error ? error.message : String(error)))
      return { owned: false, known: false }
    }
  }
  if (record?.byExtensionId === chrome.runtime.id) return { owned: true, known: true }
  return { owned: false, known: loaded }
}

/** The refusal for a download not known to be ours, saying when ownership could not be read. */
function downloadOwnershipError(ownership) {
  return new Error(ownership.known
    ? 'Only downloads started by this extension can be inspected or cancelled.'
    : 'Download ownership could not be read from extension storage. Retry in a moment.')
}

async function recordOwnedDownloadId(downloadId) {
  await loadDownloadOwnership()
  if (ownedDownloadIds.size >= MAX_OWNED_DOWNLOADS) {
    ownedDownloadIds.delete(ownedDownloadIds.values().next().value)
  }
  ownedDownloadIds.add(downloadId)
  blockedDownloads.delete(downloadId)
  await persistDownloadOwnership(downloadId)
}

function formatBlockedDownloadError(blocked) {
  const cleanupNote = blocked.cleanupFailed
    ? ' The redirected file had already completed and could not be removed from Downloads.'
    : ''
  return new Error(blocked.reason + cleanupNote)
}

async function enforceOwnedDownloadPolicy(item, policy = undefined) {
  if (!isRecord(item) || !Number.isSafeInteger(item.id)) return undefined
  let reason
  try {
    const activePolicy = policy ?? await getDomainFilter()
    const candidates = [item.finalUrl, item.url].filter(value => typeof value === 'string' && value !== '')
    const deniedUrl = candidates.find(targetUrl => !isAllowedExtensionUrl(activePolicy, targetUrl))
    if (deniedUrl === undefined) return undefined
    reason = 'Download redirected to a disallowed URL.'
    try {
      requireDomainAccess(activePolicy, deniedUrl)
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error)
    }
  } catch (error) {
    // Fail closed: a download this extension owns is not kept when its URL cannot be checked.
    reason = 'Download cancelled because the browser access policy could not be checked: '
      + (error instanceof Error ? error.message : String(error))
  }
  let cleanupFailed = false
  try {
    await chrome.downloads.cancel(item.id)
  } catch {
    // Cancel fails when Chrome already finished writing the file.
  }
  let finalState = item.state
  if (finalState !== 'complete') {
    try {
      const [latest] = await chrome.downloads.search({ id: item.id })
      if (latest?.state === 'complete') finalState = 'complete'
    } catch {}
  }
  if (finalState === 'complete') {
    try {
      await chrome.downloads.removeFile(item.id)
    } catch {
      cleanupFailed = true
    }
  }
  try {
    await chrome.downloads.erase({ id: item.id })
  } catch {}
  await loadDownloadOwnership()
  ownedDownloadIds.delete(item.id)
  if (blockedDownloads.size >= MAX_OWNED_DOWNLOADS) {
    blockedDownloads.delete(blockedDownloads.keys().next().value)
  }
  const blocked = { reason, cleanupFailed }
  blockedDownloads.set(item.id, blocked)
  await persistDownloadOwnership(item.id)
  return blocked
}

async function handleOwnedDownloadChanged(delta) {
  if (!isRecord(delta) || !Number.isSafeInteger(delta.id)) return
  const changedUrl = delta.finalUrl?.current ?? delta.url?.current
  const completed = delta.state?.current === 'complete'
  if (changedUrl === undefined && !completed) return
  if (!(await downloadOwnership(delta.id)).owned) return
  let item = {
    id: delta.id,
    url: delta.url?.current,
    finalUrl: delta.finalUrl?.current,
    state: delta.state?.current,
  }
  try {
    const [found] = await chrome.downloads.search({ id: delta.id })
    if (found !== undefined) item = { ...found, ...item, finalUrl: delta.finalUrl?.current ?? found.finalUrl, url: delta.url?.current ?? found.url }
  } catch {}
  await enforceOwnedDownloadPolicy(item)
}

async function startDownload(params, policy) {
  const activePolicy = policy ?? await getDomainFilter()
  const url = httpUrl(params.url)
  requireDomainAccess(activePolicy, url)
  const parsedUrl = new URL(url)
  if (parsedUrl.username || parsedUrl.password) throw new Error('Download URLs cannot contain embedded credentials')
  const options = { url, saveAs: params.saveAs !== false }
  if (params.filename !== undefined) {
    if (typeof params.filename !== 'string' || params.filename.trim() === ''
      || params.filename.length > 255 || /[\\/:*?"<>|]/u.test(params.filename)
      || params.filename === '.' || params.filename === '..') {
      throw new Error('filename must be a simple file name without path separators')
    }
    options.filename = params.filename
  }
  const downloadId = await chrome.downloads.download(options)
  await recordOwnedDownloadId(downloadId)
  return getDownloadStatus(downloadId, activePolicy)
}

async function cancelOwnedDownload(downloadId) {
  if (!Number.isSafeInteger(downloadId) || downloadId < 0) throw new Error('downloadId must be a non-negative integer')
  await loadDownloadOwnership()
  const blocked = blockedDownloads.get(downloadId)
  if (blocked !== undefined) throw formatBlockedDownloadError(blocked)
  const ownership = await downloadOwnership(downloadId)
  if (!ownership.owned) throw downloadOwnershipError(ownership)
  await chrome.downloads.cancel(downloadId)
  return { downloadId, cancelled: true }
}

async function getDownloadStatus(downloadId, policy) {
  if (!Number.isSafeInteger(downloadId) || downloadId < 0) throw new Error('downloadId must be a non-negative integer')
  await loadDownloadOwnership()
  const priorBlocked = blockedDownloads.get(downloadId)
  if (priorBlocked !== undefined) throw formatBlockedDownloadError(priorBlocked)
  const ownership = await downloadOwnership(downloadId)
  if (!ownership.owned) throw downloadOwnershipError(ownership)
  const matches = await chrome.downloads.search({ id: downloadId })
  const item = matches[0]
  if (!item) throw new Error('No Chrome download matches that id')
  const blocked = await enforceOwnedDownloadPolicy(item, policy)
  if (blocked !== undefined) throw formatBlockedDownloadError(blocked)
  const finalUrlVerified = typeof item.finalUrl === 'string' && item.finalUrl !== ''
  if (item.state === 'complete' && !finalUrlVerified && (typeof item.url !== 'string' || item.url === '')) {
    throw new Error('Could not verify the download final URL against browser access policy.')
  }
  let filename = String(item.filename ?? '').split(/[\\/]/u).pop() ?? ''
  try { filename = decodeURIComponent(filename) } catch {}
  let origin = ''
  try { origin = new URL(item.finalUrl || item.url).origin } catch {}
  return {
    downloadId: item.id,
    state: item.state,
    filename,
    origin,
    finalUrlVerified,
    bytesReceived: item.bytesReceived,
    totalBytes: item.totalBytes,
    paused: item.paused === true,
    canResume: item.canResume === true,
    danger: item.danger,
    error: item.error ?? item.interruptReason,
  }
}

async function debuggerCommand(target, method, params = {}) {
  const traceId = dragTraceByTab.get(target.tabId)
  if (traceId === undefined) return chrome.debugger.sendCommand(target, method, params)
  const startedAt = performance.now()
  logDragTrace(traceId, 'cdp-command-start', { method })
  try {
    const result = await chrome.debugger.sendCommand(target, method, params)
    logDragTrace(traceId, 'cdp-command-finished', { method, elapsedMs: Math.round(performance.now() - startedAt) })
    return result
  } catch (error) {
    logDragTrace(traceId, 'cdp-command-error', {
      method,
      elapsedMs: Math.round(performance.now() - startedAt),
      error: String(error instanceof Error ? error.message : error).slice(0, 200),
    })
    throw error
  }
}

chrome.runtime.onInstalled.addListener(() => {
  startConfiguredConnection()
  chrome.contextMenus.remove(ELEMENT_NOTE_MENU_ID, () => {
    void chrome.runtime.lastError
    chrome.contextMenus.create({
      id: ELEMENT_NOTE_MENU_ID,
      title: 'DSH Note Mode',
      contexts: ['all'],
      documentUrlPatterns: ['http://*/*', 'https://*/*'],
    }, () => {
      if (chrome.runtime.lastError) console.warn('Could not register DSH Note Mode menu')
    })
  })
})

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== ELEMENT_NOTE_MENU_ID || tab === undefined) return
  // Open the picker in the frame the menu was invoked on, so note mode works
  // inside iframes; the captured context target is validated per frame below.
  const frameId = info.frameId ?? 0
  void (async () => {
    const tabId = requireTabId(tab.id)
    const stack = await frameChainSegments(tabId, frameId)
    const parent = frameId === 0 ? null
      : (await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => undefined))?.parentFrameId ?? null
    await openElementNoteView(tab, 'pick', true, frameId, stack, parent)
  })().catch(() => {
    console.warn('Could not open DSH Note Mode on this page')
  })
})

function startConfiguredConnection() {
  // Chrome startup and extension load events can overlap. Run one startup check.
  startupConnectionTask ??= (async () => {
    await restoreSession()
    if (activeSession !== undefined) return
    const settings = await readConnectionSettings()
    if (!settings.autoConnect || !PAIRING_CODE_PATTERN.test(settings.pairingCode)) return
    await scheduleReconnect()
    await attemptAutoReconnect()
  })().catch(() => {})
}

chrome.runtime.onStartup.addListener(startConfiguredConnection)
// A worker that restarted (or a browser that reopened) resumes any download
// whose save report is overdue, then re-arms the alarm an extension reload
// cleared; the records themselves are in storage.local and survive both.
void (async () => {
  // Settle overdue records and re-arm the alarm independently: a transient
  // storage failure while expiring must not leave the alarm missing.
  await expireCaptureCleanups().catch(() => {})
  await ensureCaptureCleanupAlarm().catch(() => {})
})()
// On Chrome versions that expose this event, it also covers re-enabling an extension.
chrome.runtime.onExtensionLoaded?.addListener(startConfiguredConnection)

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === CAPTURE_CLEANUP_ALARM) {
    void expireCaptureCleanups().catch(() => {})
    return
  }
  if (alarm.name === RECONNECT_ALARM) {
    void restoreSession().then(() => attemptAutoReconnect()).catch(() => {})
    return
  }
  if (alarm.name !== KEEPALIVE_ALARM) return
  // Fires even when the service worker was suspended; resume polling if still paired.
  void restoreSession()
})

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'DSH_TYPING_PREVIEW') {
    const optionsUrl = chrome.runtime.getURL('options.html')
    if (sender.id !== chrome.runtime.id || sender.url?.split(/[?#]/u, 1)[0] !== optionsUrl) return false
    sendResponse(message.example === undefined
      ? { steps: typingPreviewSteps(message.settings) }
      : { plans: typingExamplePlans(message.example, message.settings) })
    return false
  }
  if (['DSH_POI_MODE', 'DSH_POI_LIST', 'DSH_POI_ALL', 'DSH_POI_SELECTED',
    'DSH_POI_OPEN_SAVED', 'DSH_POI_DELETE_SAVED', 'DSH_POI_EDITOR',
    'DSH_POI_ENTER_FRAME', 'DSH_POI_LEAVE_FRAME'].includes(message?.type)) {
    void handlePoiMessage(message, sender).then(sendResponse, error => sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }))
    return true
  }
  if (['DSH_NOTE_MODE', 'DSH_NOTE_LIST', 'DSH_NOTE_ALL', 'DSH_NOTE_SELECTED',
    'DSH_NOTE_OPEN_SAVED', 'DSH_NOTE_DELETE_SAVED', 'DSH_NOTE_REATTACH', 'DSH_NOTE_EDITOR',
    'DSH_NOTE_ENTER_FRAME', 'DSH_NOTE_LEAVE_FRAME'].includes(message?.type)) {
    void handleElementNoteMessage(message, sender).then(sendResponse, error => sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }))
    return true
  }
  if (message?.type === 'status') {
    if (sender?.id !== chrome.runtime.id || sender.tab !== undefined) return false
    void restoreSession().then(() => {
      sendResponse({ connected: activeSession !== undefined, origin: activeSession?.origin })
    })
    return true
  }
  if (message?.type === 'disconnect') {
    if (sender?.id !== chrome.runtime.id || sender.tab !== undefined) return false
    stopReconnect()
    void disconnect().then(() => sendResponse({ ok: true }), error => sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }))
    return true
  }
  if (message?.type === 'pairAuto') {
    if (sender?.id !== chrome.runtime.id || sender.tab !== undefined) return false
    void (async () => {
      try {
        await restoreSession()
        if (activeSession === undefined) {
          const settings = await readConnectionSettings()
          if (!PAIRING_CODE_PATTERN.test(settings.pairingCode)) {
            throw new Error('Save the pairing code from DSH Web in extension Settings')
          }
          reconnectWanted = true
          if (settings.autoConnect) await scheduleReconnect()
          try { await attemptAutoReconnect() } finally {
            if (!settings.autoConnect) stopReconnect()
          }
        }
        sendResponse({ ok: activeSession !== undefined, origin: activeSession?.origin })
      } catch (error) {
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    })()
    return true
  }
  return false
})

chrome.runtime.onMessage.addListener(message => {
  if (message?.type === 'DSH_CURSOR_ARRIVED' && Number.isInteger(message.moveSequence)) {
    const finish = cursorArrivals.get(message.moveSequence)
    if (finish !== undefined) finish()
  }
  return false
})

chrome.webRequest.onBeforeRedirect.addListener(details => {
  void rememberNoteRedirect(details)?.catch(() => {})
}, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] })

chrome.tabs.onRemoved.addListener(tabId => {
  void chrome.storage.session.remove([noteDraftKey(tabId), noteViewKey(tabId)]).catch(() => {})
  void clearNoteRedirectOnNavigation(tabId).catch(() => {})
  overlayTabs.delete(tabId)
  activeDebuggerTargets.delete(tabId)
  browserDialogs.delete(tabId)
})
chrome.debugger.onEvent.addListener(onBrowserDialogEvent)
chrome.debugger.onDetach.addListener(source => {
  if (Number.isInteger(source.tabId)) {
    activeDebuggerTargets.delete(source.tabId)
    browserDialogs.delete(source.tabId)
  }
})
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentLifecycle, url }) => {
  if (frameId !== 0 || (documentLifecycle && documentLifecycle !== 'active')) return
  browserDialogs.delete(tabId)
  void clearNoteRedirectOnNavigation(tabId, url).catch(() => {})
})
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' || changeInfo.url !== undefined) overlayTabs.delete(tabId)
})
chrome.downloads?.onChanged?.addListener(delta => {
  void handleOwnedDownloadChanged(delta).catch(error => {
    console.warn('Could not check download ' + String(delta?.id) + ' after a change: ' + (error instanceof Error ? error.message : String(error)))
  })
})
chrome.downloads?.onDeterminingFilename?.addListener((item, suggest) => {
  if (!isRecord(item) || !Number.isSafeInteger(item.id)) return
  if (downloadOwnershipHydrated && !ownedDownloadIds.has(item.id) && item.byExtensionId !== chrome.runtime.id) return
  void (async () => {
    if ((await downloadOwnership(item.id, item)).owned) await enforceOwnedDownloadPolicy(item)
  })().catch(error => {
    console.warn('Could not check download ' + String(item.id) + ' before it is named: ' + (error instanceof Error ? error.message : String(error)))
  }).finally(() => {
    try { suggest?.() } catch {}
  })
  return true
})

void loadDownloadOwnership()
void restoreSession()
