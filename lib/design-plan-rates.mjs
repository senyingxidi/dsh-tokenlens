/**
 * Live Design Plan multiplier sync (v1.35.0).
 *
 * WHY
 *
 * The official model-credits page (`https://open-design.ai/zh/model-credits/`)
 * marks some Coding Plan multipliers as limited-time rates. On 2026-12-31
 * `deepseek-v4.1-flash-1214` was 0.42x; when the promotion ends it can return to
 * the normal 0.5x. A multiplier baked into the bundled table would then
 * silently overstate how many list-price dollars the account can spend (and
 * the Design Plan dollar figure derived from credits).
 *
 * So the Host fetches the page's multiplier table, caches it in
 * `$DSH_HOME/dsh-tokenlens/design-plan-rates.json` and overrides the bundled
 * multipliers with the live values. If the page is unreachable the last good
 * cache (or the bundled table) is used and the sync retries after a backoff.
 *
 * The page is server-rendered; the table rows look like
 *   <tr><th scope="row">DeepSeek V4.1 Flash 1214</th>
 *       <td><span class="multiplier-value">0.42×</span></td></tr>
 * Rows marked hidden (the retired valley-price row) and per-tier Eco rows
 * (data-eco-multiplier-row) are skipped; the visible rows are the same for
 * Go / Go Plus / Pro / Max apart from that Eco row.
 *
 * Only numbers and timestamps are cached — no credentials, no HTML.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DESIGN_PLAN_MODELS, normalizeModelId } from './design-plan-cost.mjs'

export const DESIGN_PLAN_RATES_VERSION = 1

/** The official Chinese model-credits page carrying the multiplier table. */
export const DESIGN_PLAN_RATES_URL = 'https://open-design.ai/zh/model-credits/'

/** Re-read the page at most once per six hours; cached values cover the gap. */
export const DESIGN_PLAN_RATES_TTL_MS = 6 * 60 * 60 * 1000

/** After a failed fetch, wait this long before trying again. */
export const DESIGN_PLAN_RATES_RETRY_MS = 15 * 60 * 1000

/** Per-fetch timeout; a slow page must never stall a usage refresh for long. */
export const DESIGN_PLAN_RATES_TIMEOUT_MS = 10_000

/** Lower-case alphanumerics only: tolerates spacing/punctuation drift on the page. */
function labelKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
}

/** Normalised display label -> bundled model id. */
const LABEL_TO_ID = (() => {
  const map = {}
  for (const [id, model] of Object.entries(DESIGN_PLAN_MODELS)) {
    const key = labelKey(model.label ?? id)
    if (key !== '') map[key] = id
  }
  return map
})()

/** Minimal HTML entity decoding for table labels. */
function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(?:x27|39);/g, "'")
    .replace(/&nbsp;/g, ' ')
}

/**
 * Parse the Design Plan multiplier table out of the model-credits page.
 *
 * @param html - the page's HTML.
 * @returns `{ rates, unmatched }` where `rates` maps bundled model ids to the
 *   page's current multiplier, or `null` when the page was not recognised
 *   (missing table, no matched rows). `unmatched` lists page rows whose label
 *   is not in the bundled pricing table (they cannot be priced anyway).
 */
export function parseDesignPlanRates(html) {
  if (typeof html !== 'string' || html === '') return null
  const start = html.indexOf('data-model-multipliers')
  if (start < 0) return null
  const tableEnd = html.indexOf('</table>', start)
  const section = html.slice(start, tableEnd > 0 ? tableEnd : undefined)
  const rates = {}
  const conflicts = new Set()
  const unmatched = []
  for (const match of section.matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi)) {
    const attrs = match[1]
    // Hidden rows carry retired promotional prices; Eco rows are tier-specific.
    if (/\bhidden\b/i.test(attrs) || /multiplier-valley-row/i.test(attrs)) continue
    if (/data-eco-multiplier-row/i.test(attrs)) continue
    const nameHtml = /<th\b[^>]*>([\s\S]*?)<\/th>/i.exec(match[2])?.[1] ?? ''
    const label = decodeEntities(nameHtml.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    const valueHtml = /class="multiplier-value"[^>]*>([\s\S]*?)<\/span>/i.exec(match[2])?.[1] ?? ''
    const numeric = /^([0-9]+(?:\.[0-9]+)?)\s*[×xX]$/.exec(valueHtml.replace(/<[^>]+>/g, '').trim())
    if (label === '' || numeric === null) continue
    const value = Number(numeric[1])
    if (!Number.isFinite(value) || value <= 0 || value > 100) continue
    const id = LABEL_TO_ID[labelKey(label)]
    if (id === undefined) {
      unmatched.push(label)
      continue
    }
    if (rates[id] !== undefined && rates[id] !== value) {
      conflicts.add(id)
      continue
    }
    rates[id] = value
  }
  for (const id of conflicts) delete rates[id]
  if (Object.keys(rates).length === 0) return null
  return { rates, unmatched }
}

/**
 * Fetch and parse the live multiplier table. Throws on any failure (network,
 * non-2xx, unrecognised HTML) so the caller can keep using its cached values.
 *
 * @param url - page URL; defaults to the Chinese model-credits page.
 * @param options - `{ fetch, timeoutMs, now }`; injectable for tests.
 * @returns `{ version, fetchedAt, sourceUrl, rates }` ready for the cache file.
 */
export async function fetchDesignPlanRates(url = DESIGN_PLAN_RATES_URL, options = {}) {
  const fetchImpl = options.fetch ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null)
  if (fetchImpl === null) throw new Error('no fetch implementation is available')
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DESIGN_PLAN_RATES_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'text/html' },
      signal: controller.signal,
    })
    if (response === null || typeof response !== 'object' || response.ok !== true) {
      throw new Error(`the rates page answered HTTP ${response?.status ?? 'unknown'}`)
    }
    const parsed = parseDesignPlanRates(await response.text())
    if (parsed === null) throw new Error('the rates page had no recognised multiplier rows')
    return {
      version: DESIGN_PLAN_RATES_VERSION,
      fetchedAt: new Date(now).toISOString(),
      sourceUrl: url,
      rates: parsed.rates,
    }
  } finally {
    clearTimeout(timer)
  }
}

/** The default cache file: `$DSH_HOME/dsh-tokenlens/design-plan-rates.json`. */
export function defaultDesignPlanRatesFile(dshHome) {
  return join(dshHome, 'dsh-tokenlens', 'design-plan-rates.json')
}

/**
 * Read the cached live multipliers; a missing, malformed or foreign-version
 * file is `null` (the caller falls back to the bundled table). Unknown model
 * ids and invalid values are dropped.
 */
export function loadDesignPlanRates(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== DESIGN_PLAN_RATES_VERSION) return null
    if (typeof parsed.fetchedAt !== 'string' || !Number.isFinite(Date.parse(parsed.fetchedAt))) return null
    const rates = {}
    for (const [rawId, value] of Object.entries(parsed.rates ?? {})) {
      const id = normalizeModelId(rawId)
      if (DESIGN_PLAN_MODELS[id] === undefined) continue
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 100) continue
      rates[id] = value
    }
    if (Object.keys(rates).length === 0) return null
    return {
      version: DESIGN_PLAN_RATES_VERSION,
      fetchedAt: new Date(Date.parse(parsed.fetchedAt)).toISOString(),
      sourceUrl: typeof parsed.sourceUrl === 'string' ? parsed.sourceUrl : '',
      rates,
    }
  } catch {
    return null
  }
}

/** Persist the cache atomically (tmp + rename, mode 0600). Returns the document. */
export function saveDesignPlanRates(file, doc) {
  const document = {
    version: DESIGN_PLAN_RATES_VERSION,
    fetchedAt: typeof doc?.fetchedAt === 'string' ? doc.fetchedAt : new Date().toISOString(),
    sourceUrl: typeof doc?.sourceUrl === 'string' ? doc.sourceUrl : DESIGN_PLAN_RATES_URL,
    rates: { ...(doc?.rates ?? {}) },
  }
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(temp, 0o600)
  } catch {
    /* POSIX-only nicety; Windows ACLs are inherited */
  }
  try {
    renameSync(temp, file)
  } catch (error) {
    try {
      unlinkSync(temp)
    } catch {
      /* best-effort cleanup */
    }
    throw error
  }
  return document
}

/** Whether a cached document is still within the refresh TTL. */
export function designPlanRatesAreFresh(doc, now = Date.now(), ttlMs = DESIGN_PLAN_RATES_TTL_MS) {
  if (doc === null || typeof doc !== 'object') return false
  const fetchedMs = Date.parse(doc.fetchedAt)
  if (!Number.isFinite(fetchedMs)) return false
  return now - fetchedMs < (Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : DESIGN_PLAN_RATES_TTL_MS)
}
