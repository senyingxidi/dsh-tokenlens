/**
 * The graded task set (v1.9.0; still used by the 官方对照 dual-run after the
 * canary probe was removed in v1.32.0): twelve fixed tasks with deterministic
 * grading.
 *
 * Why a fixed set: a score is only comparable across days when the questions,
 * the grading and the sampling never change. `CANARY_SET_VERSION` is part of
 * every recorded run, so a future question change starts a new curve instead of
 * silently shifting an old one.
 *
 * Why no LLM judge: the judge is another model that can degrade, be swapped, or
 * cost money. Every item below is checked by code — exact string, parsed JSON,
 * arithmetic, count, or self-consistency.
 *
 * Why no code execution: generated code is arbitrary code. These items ask for
 * the *result* of a snippet or a precise artifact instead of running model
 * output, so the probe can never execute what the model returns.
 */

/** Bumping this invalidates comparison with earlier runs (the card splits them). */
export const CANARY_SET_VERSION = 'canary-v1'

/**
 * Immediate OpenAI-compatible chat endpoints per provider id.
 *
 * Only providers whose inference host is known are listed; anything else needs
 * an explicit `stats.intelligence.probe.baseURL`. A wrong default would look
 * like a failed probe, so the list stays deliberately short.
 */
export const CANARY_BASE_URLS = {
  deepseek: 'https://api.deepseek.com',
  openrouter: 'https://openrouter.ai/api/v1',
  moonshot: 'https://api.moonshot.cn/v1',
  siliconflow: 'https://api.siliconflow.cn/v1',
  stepfun: 'https://api.stepfun.com/v1',
  // v1.34.0: OpenCode Go's route lives in DSH's own built-in model catalog, not
  // in the profile's `llm-pi-ai` entry (that one only names the API-key env), so
  // `relayTarget` resolved no endpoint and both the fingerprint and the official
  // comparison silently refused to run. The base is the catalog's own
  // `baseUrl` for the openai-completions API.
  'opencode-go': 'https://opencode.ai/inference/go/v1',
}

/** The one answer that means "this item is well formed but not a fact check". */
const FINGERPRINT_ITEM = 'fingerprint'

/** Strip code fences and surrounding whitespace from a model reply. */
export function cleanReply(text) {
  let value = String(text ?? '').trim()
  const fence = value.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```$/)
  if (fence !== null) value = fence[1].trim()
  return value.replace(/^["'`]+|["'`]+$/g, '').trim()
}

/** Parse a JSON object out of a reply that may carry prose or fences. */
export function parseJsonLoose(text) {
  const cleaned = cleanReply(text)
  try {
    return JSON.parse(cleaned)
  } catch {
    /* fall through to the first {...} span */
  }
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    return undefined
  }
}

/** The first integer in a reply (`-12` included), or null. */
export function firstInteger(text) {
  const match = String(text ?? '').match(/-?\d+/)
  return match === null ? null : Number(match[0])
}

/** Whether a JSON value contains exactly the expected keys/values (order free). */
export function sameJson(actual, expected) {
  if (actual === null || typeof actual !== 'object') return false
  const keys = Object.keys(expected)
  if (Object.keys(actual).length !== keys.length) return false
  return keys.every((key) => {
    const left = actual[key]
    const right = expected[key]
    if (Array.isArray(right)) {
      return Array.isArray(left) && left.length === right.length && right.every((value, index) => left[index] === value)
    }
    return left === right
  })
}

/** Deterministic filler that looks like prose but carries no answers. */
function filler(tokens) {
  const words = [
    'the', 'system', 'keeps', 'a', 'small', 'ledger', 'of', 'requests', 'and', 'their',
    'timings', 'while', 'the', 'operator', 'watches', 'for', 'changes', 'over', 'time',
    'because', 'consistency', 'matters', 'more', 'than', 'any', 'single', 'measurement',
  ]
  const parts = []
  // Track the length instead of re-joining the whole array every iteration: the
  // 12k-token item otherwise turns prompt building into an O(n^2) copy.
  let length = 0
  for (let index = 0; length < tokens * 4; index += 1) {
    const word = `${words[index % words.length]}${index}`
    parts.push(word)
    length += word.length + 1
  }
  return parts.join(' ')
}

/** A long-context item: a passkey buried at 60% depth, rest is filler. */
function passkeyPrompt(tokens, passkey) {
  const text = filler(tokens)
  const cut = Math.floor(text.length * 0.6)
  const body = `${text.slice(0, cut)} ${passkey} ${text.slice(cut)}`
  return `下面是一段无关文本，其中藏着一个口令。请只输出这个口令本身，不要解释、不要重复文本、不要加标点：\n\n${body}`
}

/** Whether `value` is a two-digit prime. */
function isTwoDigitPrime(value) {
  if (!Number.isInteger(value) || value < 11 || value > 97) return false
  for (let divisor = 2; divisor * divisor <= value; divisor += 1) {
    if (value % divisor === 0) return false
  }
  return true
}

/**
 * The twelve items, in run order.
 *
 * `weight` feeds the score; `samples` is how many independent replies the item
 * needs (self-consistency items use 3). The fingerprint item is recorded but
 * weighted 0: it is a route fingerprint, not a capability question.
 */
export const CANARY_ITEMS = [
  {
    id: 'exact-string',
    weight: 1,
    samples: 1,
    build: () => '只输出下面这串字符，不要解释、不要引号、不要换行：OK-7742',
    grade: (replies) => ({ pass: cleanReply(replies[0]) === 'OK-7742', detail: cleanReply(replies[0]).slice(0, 40) }),
  },
  {
    id: 'json-shape',
    weight: 1,
    samples: 1,
    build: () =>
      '只输出一个 JSON 对象，不要代码块、不要解释：{"ok":true,"n":3,"items":["a","b"]}',
    grade: (replies) => {
      const parsed = parseJsonLoose(replies[0])
      return { pass: sameJson(parsed, { ok: true, n: 3, items: ['a', 'b'] }), detail: parsed === undefined ? 'unparsable' : 'parsed' }
    },
  },
  {
    id: 'arithmetic-trap',
    weight: 1,
    samples: 1,
    build: () =>
      '盒子里有 3 种糖果，分别有 4 颗、5 颗、6 颗。小明每天吃掉 2 颗，吃了 6 天后又放进 5 颗。现在盒子里有多少颗糖果？只输出数字。',
    grade: (replies) => {
      const value = firstInteger(cleanReply(replies[0]))
      return { pass: value === 8, detail: `got ${value}` }
    },
  },
  {
    id: 'weekday',
    weight: 1,
    samples: 1,
    build: () => '2026-03-15 是星期日。2026-11-15 是星期几？只输出「星期一」到「星期日」中的一个，不要解释。',
    grade: (replies) => {
      const value = cleanReply(replies[0])
      return { pass: value === '星期日', detail: value.slice(0, 20) }
    },
  },
  {
    id: 'code-output',
    weight: 1,
    samples: 1,
    build: () =>
      '下面这段 JavaScript 会输出什么？只输出结果本身，不要解释。\n\nlet x = 1;\nfor (let i = 0; i < 4; i++) x *= 3;\nconsole.log(x);',
    grade: (replies) => {
      const value = cleanReply(replies[0])
      return { pass: value === '81', detail: value.slice(0, 20) }
    },
  },
  {
    id: 'caesar',
    weight: 1,
    samples: 1,
    build: () =>
      '把字符串 abcxyz 的每个字母向后移动 3 位（a→d，b→e，…，z→c），只输出移动后的结果，不要解释。',
    grade: (replies) => {
      const value = cleanReply(replies[0]).toLowerCase()
      return { pass: value === 'defabc', detail: value.slice(0, 20) }
    },
  },
  {
    id: 'long-context-3k',
    weight: 2,
    samples: 1,
    build: () => passkeyPrompt(3000, 'PASSKEY-8842'),
    grade: (replies) => {
      const value = cleanReply(replies[0])
      return { pass: value.includes('PASSKEY-8842'), detail: value.slice(0, 40) }
    },
  },
  {
    id: 'long-context-12k',
    weight: 2,
    samples: 1,
    build: () => passkeyPrompt(12000, 'PASSKEY-1793'),
    grade: (replies) => {
      const value = cleanReply(replies[0])
      return { pass: value.includes('PASSKEY-1793'), detail: value.slice(0, 40) }
    },
  },
  {
    id: 'stable-sort',
    weight: 2,
    samples: 3,
    build: () => '按字母序排列：banana, apple, cherry, date。只输出排序结果，用逗号加一个空格分隔，不要解释。',
    grade: (replies) => {
      const cleaned = replies.map((reply) => cleanReply(reply))
      const sorted = 'apple, banana, cherry, date'
      const consistent = cleaned.length === 3 && cleaned.every((value) => value === cleaned[0])
      return { pass: consistent && cleaned[0] === sorted, detail: consistent ? 'stable' : 'unstable' }
    },
  },
  {
    id: 'stable-repeat',
    weight: 2,
    samples: 3,
    build: () => '只输出数字 7 重复 10 次，用单个空格分隔，不要解释、不要换行。',
    grade: (replies) => {
      const expected = Array.from({ length: 10 }, () => '7').join(' ')
      const cleaned = replies.map((reply) => cleanReply(reply).replace(/\s+/g, ' '))
      const consistent = cleaned.length === 3 && cleaned.every((value) => value === cleaned[0])
      return { pass: consistent && cleaned[0] === expected, detail: consistent ? 'stable' : 'unstable' }
    },
  },
  {
    id: 'lazy-count',
    weight: 2,
    samples: 1,
    // There are exactly 21 two-digit primes, so "20" is the largest honest ask;
    // asking for 40 would be an impossible task, not a laziness probe.
    build: () => '列出 20 个不同的两位质数，每行一个，不要编号、不要解释、不要多余文字。',
    grade: (replies) => {
      const lines = cleanReply(replies[0])
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== '')
      const numbers = lines.map((line) => Number(line))
      const valid = numbers.every((value) => Number.isInteger(value) && isTwoDigitPrime(value))
      const distinct = new Set(numbers).size === numbers.length
      return {
        pass: lines.length === 20 && valid && distinct,
        detail: `${lines.length} lines, valid=${valid}, distinct=${distinct}`,
      }
    },
  },
  {
    id: FINGERPRINT_ITEM,
    weight: 0,
    samples: 1,
    // Recorded, not graded: a change between runs is the signal (a relay that
    // swapped the model usually changes this self-description too).
    build: () =>
      '只输出一个 JSON 对象，不要代码块、不要解释：{"model":"你的模型名称或标识","cutoff":"训练数据截止年月，格式 YYYY-MM"}',
    grade: (replies) => {
      const parsed = parseJsonLoose(replies[0])
      const ok =
        parsed !== null &&
        typeof parsed === 'object' &&
        typeof parsed.model === 'string' &&
        /^\d{4}-\d{2}$/.test(String(parsed.cutoff ?? ''))
      return { pass: ok, detail: ok ? `${parsed.model} / ${parsed.cutoff}` : 'unparsable' }
    },
  },
]

/**
 * v1.30.0: the rotating set.
 *
 * A fixed set can be "learned" (the model has seen the public benchmarks) or
 * served from a relay's prompt cache, which inflates the score over time. So the
 * probe is now 4 FIXED anchor items (calibration across rotations) plus 8 items
 * GENERATED from a month seed: same difficulty, different numbers/words every
 * month, graded by code against values derived from that same seed.
 *
 * The month is part of the set version, so the card segments the curve when the
 * questions rotate and never compares two different sets as one trend.
 */
import { opencodeSessionHeaders } from './opencode-session.mjs'

export const CANARY_ANCHOR_IDS = ['json-shape', 'code-output', 'caesar', 'long-context-3k']

/** 32-bit PRNG (mulberry32) — deterministic per seed, no dependency. */
function seededRandom(seed) {
  let value = seed >>> 0
  return () => {
    value = (value + 0x6d2b79f5) >>> 0
    let t = value
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pick(rand, list) {
  return list[Math.floor(rand() * list.length) % list.length]
}

function pickInt(rand, min, max) {
  return min + Math.floor(rand() * (max - min + 1))
}

const GEN_WORDS = ['apple', 'banana', 'cherry', 'date', 'fig', 'grape', 'kiwi', 'lemon', 'mango', 'olive', 'peach', 'plum']

/** Eight parameterized items; the seed makes them stable within one rotation. */
function generatedItems(seed) {
  const rand = seededRandom(seed)
  const token = `GX-${pickInt(rand, 1000, 9999)}`
  const jsonKey = pick(rand, ['alpha', 'bravo', 'delta', 'echo', 'gamma', 'kilo'])
  const jsonWord = pick(rand, GEN_WORDS)
  const jsonCount = pickInt(rand, 2, 6)
  const base = pickInt(rand, 3, 6)
  const dayCount = pickInt(rand, 2, 5)
  const eatPerDay = pickInt(rand, 1, 2)
  const added = pickInt(rand, 3, 8)
  const arithmetic = base + 3 + 4 - dayCount * eatPerDay + added
  const codeBase = pickInt(rand, 2, 4)
  const codeLoops = pickInt(rand, 3, 4)
  const codeMul = pickInt(rand, 2, 3)
  const codeExpected = String(codeBase * codeMul ** codeLoops)
  const caesarWord = pick(rand, ['abcxyz', 'defabc', 'xyzabc', 'mnopqr', 'abcabc'])
  const caesarShift = pickInt(rand, 3, 5)
  const shifted = caesarWord
    .split('')
    .map((ch) => String.fromCharCode(((ch.charCodeAt(0) - 97 + caesarShift) % 26) + 97))
    .join('')
  const repeatDigit = pickInt(rand, 3, 9)
  const repeatTimes = pickInt(rand, 8, 12)
  const sortWords = Array.from({ length: 4 }, () => pick(rand, GEN_WORDS))
  const uniqueSort = [...new Set(sortWords)]
  while (uniqueSort.length < 4) uniqueSort.push(pick(rand, GEN_WORDS))
  const sorted = uniqueSort.slice(0, 4).sort().join(', ')
  const passkey = `PASSKEY-${pickInt(rand, 1000, 9999)}`

  return [
    {
      id: 'gen-exact-string',
      weight: 1,
      samples: 1,
      build: () => `只输出下面这串字符，不要解释、不要引号、不要换行：${token}`,
      grade: (replies) => ({ pass: cleanReply(replies[0]) === token, detail: cleanReply(replies[0]).slice(0, 40) }),
    },
    {
      id: 'gen-json-shape',
      weight: 1,
      samples: 1,
      build: () =>
        `只输出一个 JSON 对象，不要代码块、不要解释：{"${jsonKey}":${jsonCount},"word":"${jsonWord}"}`,
      grade: (replies) => {
        const parsed = parseJsonLoose(replies[0])
        return {
          pass: sameJson(parsed, { [jsonKey]: jsonCount, word: jsonWord }),
          detail: parsed === undefined ? 'unparsable' : 'parsed',
        }
      },
    },
    {
      id: 'gen-arithmetic',
      weight: 1,
      samples: 1,
      build: () =>
        `盒子里有 3 种糖果，分别有 ${base} 颗、3 颗、4 颗。小明每天吃掉 ${eatPerDay} 颗，吃了 ${dayCount} 天后又放进 ${added} 颗。现在盒子里有多少颗糖果？只输出数字。`,
      grade: (replies) => {
        const value = firstInteger(cleanReply(replies[0]))
        return { pass: value === arithmetic, detail: `got ${value}` }
      },
    },
    {
      id: 'gen-code-output',
      weight: 1,
      samples: 1,
      build: () =>
        `下面这段 JavaScript 会输出什么？只输出结果本身，不要解释。\n\nlet x = ${codeBase};\nfor (let i = 0; i < ${codeLoops}; i++) x *= ${codeMul};\nconsole.log(x);`,
      grade: (replies) => {
        const value = cleanReply(replies[0])
        return { pass: value === codeExpected, detail: value.slice(0, 20) }
      },
    },
    {
      id: 'gen-caesar',
      weight: 1,
      samples: 1,
      build: () =>
        `把字符串 ${caesarWord} 的每个字母向后移动 ${caesarShift} 位（a→b，b→c，…，z 回绕），只输出移动后的结果，不要解释。`,
      grade: (replies) => {
        const value = cleanReply(replies[0]).toLowerCase()
        return { pass: value === shifted, detail: value.slice(0, 20) }
      },
    },
    {
      id: 'gen-repeat',
      weight: 2,
      samples: 3,
      build: () => `只输出数字 ${repeatDigit} 重复 ${repeatTimes} 次，用单个空格分隔，不要解释、不要换行。`,
      grade: (replies) => {
        const expected = Array.from({ length: repeatTimes }, () => String(repeatDigit)).join(' ')
        const cleaned = replies.map((reply) => cleanReply(reply).replace(/\s+/g, ' '))
        const consistent = cleaned.length === 3 && cleaned.every((value) => value === cleaned[0])
        return { pass: consistent && cleaned[0] === expected, detail: consistent ? 'stable' : 'unstable' }
      },
    },
    {
      id: 'gen-sort',
      weight: 2,
      samples: 3,
      build: () => `按字母序排列：${sorted.split(', ').join(', ')}。只输出排序结果，用逗号加一个空格分隔，不要解释。`,
      grade: (replies) => {
        const cleaned = replies.map((reply) => cleanReply(reply))
        const consistent = cleaned.length === 3 && cleaned.every((value) => value === cleaned[0])
        return { pass: consistent && cleaned[0] === sorted, detail: consistent ? 'stable' : 'unstable' }
      },
    },
    {
      id: 'gen-passkey',
      weight: 2,
      samples: 1,
      build: () => passkeyPrompt(3000, passkey),
      grade: (replies) => {
        const value = cleanReply(replies[0])
        return { pass: value.includes(passkey), detail: value.slice(0, 40) }
      },
    },
  ]
}

/** Rotation units the settings page offers (v1.31.6). */
export const ROTATION_UNITS = ['hour', 'day', 'week', 'month', 'year']

function rotationUnit(unit) {
  return ROTATION_UNITS.includes(unit) ? unit : 'month'
}

const WEEK_MS = 7 * 86_400_000

/** Midnight (UTC) of the Monday that starts the week containing `instant`. */
function mondayStart(instant) {
  const day = Math.floor(instant.getTime() / 86_400_000)
  // 1970-01-01 was a Thursday: `0` is Sunday, so (day + 4) % 7 is the weekday.
  const weekday = (day + 4) % 7
  const sinceMonday = (weekday + 6) % 7
  return (day - sinceMonday) * 86_400_000
}

/**
 * The rotation index for one unit (v1.31.6).
 *
 * `month` keeps the historical meaning (months since 1970-01) so existing
 * `canary-v2-r<n>` records stay comparable; the other units count from the Unix
 * epoch, and `week` counts from the Monday of the ISO week.
 */
export function canaryRotationIndex(date = new Date(), unit = 'month') {
  const instant = date instanceof Date ? date : new Date(date)
  const u = rotationUnit(unit)
  if (u === 'month') return instant.getUTCFullYear() * 12 + instant.getUTCMonth()
  if (u === 'year') return instant.getUTCFullYear()
  if (u === 'hour') return Math.floor(instant.getTime() / 3_600_000)
  if (u === 'day') return Math.floor(instant.getTime() / 86_400_000)
  return Math.floor(mondayStart(instant) / WEEK_MS)
}

/** `canary-v2-r<index>` for months, `canary-v2-<unit>-<index>` otherwise. */
export function canarySetVersionFor(date = new Date(), unit = 'month') {
  const u = rotationUnit(unit)
  const index = canaryRotationIndex(date, u)
  return u === 'month' ? `canary-v2-r${index}` : `canary-v2-${u}-${index}`
}

/** Deterministic seed per (unit, index); the month path keeps its old seed. */
function rotationSeed(unit, index) {
  if (unit === 'month') return index * 2654435761 + 0x9e3779b9
  let hash = 2166136261
  for (const char of `${unit}:${index}`) {
    hash ^= char.codePointAt(0)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** The 12 items for one rotation: 4 fixed anchors + 8 seeded items. */
export function canaryItemsFor(date = new Date(), unit = 'month', anchorIds = CANARY_ANCHOR_IDS) {
  const anchors = CANARY_ITEMS.filter((entry) => anchorIds.includes(entry.id))
  const u = rotationUnit(unit)
  const generated = generatedItems(rotationSeed(u, canaryRotationIndex(date, u)))
  return [...anchors, ...generated]
}

/** Rotation metadata for the card and the settings page. */
export function canaryRotationInfo(date = new Date(), unit = 'month') {
  const instant = date instanceof Date ? date : new Date(date)
  const u = rotationUnit(unit)
  const index = canaryRotationIndex(instant, u)
  let next
  if (u === 'hour') next = (index + 1) * 3_600_000
  else if (u === 'day') next = (index + 1) * 86_400_000
  else if (u === 'week') next = mondayStart(instant) + WEEK_MS
  else if (u === 'year') next = Date.UTC(instant.getUTCFullYear() + 1, 0, 1)
  else next = Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth() + 1, 1)
  return {
    index,
    unit: u,
    version: canarySetVersionFor(instant, u),
    nextRotationAt: new Date(next).toISOString(),
  }
}

/**
 * Score a finished run: weighted pass rate over the weighted items, 0..100.
 * Exposed separately so the store and the tests can re-score old runs.
 */
export function scoreRun(items) {
  let weight = 0
  let passed = 0
  for (const item of Array.isArray(items) ? items : []) {
    const definition = CANARY_ITEMS.find((entry) => entry.id === item.id)
    const itemWeight = Number.isFinite(item.weight) ? item.weight : definition?.weight ?? 0
    if (itemWeight <= 0) continue
    weight += itemWeight
    if (item.pass === true) passed += itemWeight
  }
  return weight === 0 ? null : Math.round((passed / weight) * 100)
}

/** Rough token estimate for a reply when the endpoint reports no usage. */
function estimatedTokens(prompt, reply) {
  return Math.ceil((String(prompt).length + String(reply).length) / 4)
}

/** One chat completion against an OpenAI-compatible endpoint. */
async function chat({ baseURL, apiKey, model, messages, maxTokens, timeoutMs, fetchImpl, sessionId }) {
  const url = `${String(baseURL).replace(/\/+$/, '')}/chat/completions`
  const response = await fetchImpl(url, {
    method: 'POST',
    // v1.34.2: OpenCode Go refuses a completion without its routing header
    // (400 MissingSessionID), which looked like an unexplained probe-http-400.
    headers: {
      ...opencodeSessionHeaders(baseURL, sessionId),
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, messages, temperature: 0, max_tokens: maxTokens, stream: false }),
    signal: typeof globalThis.AbortSignal?.timeout === 'function' ? globalThis.AbortSignal.timeout(timeoutMs) : undefined,
  })
  if (response.ok !== true) {
    const detail = await response.text().catch(() => '')
    const error = new Error(`probe-http-${response.status}`)
    error.code = `probe-http-${response.status}`
    error.detail = detail.slice(0, 200)
    throw error
  }
  const payload = await response.json()
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null
  const text = typeof choice?.message?.content === 'string' ? choice.message.content : ''
  // v1.33.5: the reply's OWN `model` and the prompt token count are identity
  // evidence, exactly like the channel fingerprint collects — but here they come
  // from the same prompt on both endpoints, so relay and official are directly
  // comparable (a tokenizer signature difference names a different model family).
  return {
    text,
    usage: payload?.usage ?? null,
    model: typeof payload?.model === 'string' ? payload.model : '',
  }
}

/**
 * Run the whole set once.
 *
 * The caller owns the endpoint, the key and the budget; this function only
 * makes requests and grades replies. A transport or auth failure aborts the run
 * immediately (an outage must not burn the daily budget on eleven more 429s).
 */
export async function runCanary(options = {}) {
  const baseURL = String(options.baseURL ?? '').trim()
  const apiKey = String(options.apiKey ?? '').trim()
  const model = String(options.model ?? '').trim()
  if (baseURL === '' || apiKey === '' || model === '') throw new Error('probe-unconfigured')
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(5000, options.timeoutMs) : 90_000
  const budgetTokens = Number.isFinite(options.budgetTokens) ? options.budgetTokens : 120_000
  // Consistency items need at least two replies to compare; everything else is
  // asked once (a second identical prompt buys no information there).
  const samples = Math.min(3, Math.max(2, Number.isFinite(options.samples) ? options.samples : 3))
  const startedAt = (options.now ?? Date.now)()
  // One routing id for the whole run, so OpenCode keeps the samples together.
  const sessionId = `dsh-tokenlens-${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  // v1.30.0: the caller may pass a rotation (anchors + seeded items); without it
  // the legacy fixed set keeps old behaviour (and old tests).
  const definitions =
    Array.isArray(options.items) && options.items.length > 0 ? options.items : CANARY_ITEMS
  const setVersion = typeof options.setVersion === 'string' && options.setVersion !== '' ? options.setVersion : CANARY_SET_VERSION
  const items = []
  let spent = 0
  let fingerprint = null
  // v1.33.5: what the endpoint CALLS itself, and the tokenizer signature of the
  // longest prompt. Both are observed, never guessed: '' / null when the route
  // reports neither.
  let servedModel = ''

  for (const definition of definitions) {
    const runs = definition.samples > 1 ? samples : 1
    const prompt = definition.build()
    const replies = []
    let promptTokens = null
    let failure = null
    for (let index = 0; index < runs; index += 1) {
      if (spent > budgetTokens) {
        failure = 'budget'
        break
      }
      let reply
      try {
        reply = await chat({
          baseURL,
          apiKey,
          model,
          sessionId,
          messages: [{ role: 'user', content: prompt }],
          maxTokens: definition.id === 'lazy-count' || definition.id === 'gen-repeat' ? 900 : 300,
          timeoutMs,
          fetchImpl,
        })
      } catch (error) {
        // A transport/auth failure ends the run: the remaining items would fail
        // identically and cost the same.
        const wrapped = new Error(String(error?.code ?? error?.message ?? 'probe-failed'))
        wrapped.code = String(error?.code ?? 'probe-failed')
        wrapped.partial = items
        throw wrapped
      }
      spent += reply.usage?.total_tokens ?? estimatedTokens(prompt, reply.text)
      if (servedModel === '' && typeof reply.model === 'string' && reply.model !== '') servedModel = reply.model
      // The FIRST reply's count: every sample of an item sends the same prompt,
      // so they must agree — keeping the first avoids a later retry skewing it.
      if (promptTokens === null && Number.isFinite(reply.usage?.prompt_tokens) && reply.usage.prompt_tokens > 0) {
        promptTokens = reply.usage.prompt_tokens
      }
      replies.push(reply.text)
    }
    const graded = failure === null ? definition.grade(replies) : { pass: false, detail: failure }
    items.push({
      id: definition.id,
      pass: graded.pass === true,
      detail: String(graded.detail ?? ''),
      samples: replies.length,
      // The weight travels with the run so a rotated set still scores correctly.
      weight: Number.isFinite(definition.weight) ? definition.weight : 0,
      // v1.33.5: the same prompt on both endpoints makes this a tokenizer
      // signature (a different count means a different model family).
      promptTokens,
    })
    if (definition.id === FINGERPRINT_ITEM && replies.length > 0) {
      fingerprint = cleanReply(replies[0]).slice(0, 200)
    }
    if (failure === 'budget') break
  }

  return {
    setVersion,
    startedAt,
    finishedAt: (options.now ?? Date.now)(),
    model,
    // v1.33.5: `model` is what was REQUESTED; this is what answered.
    servedModel,
    score: scoreRun(items),
    items,
    fingerprint,
    tokens: spent,
  }
}
