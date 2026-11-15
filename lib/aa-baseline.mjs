/**
 * Artificial Analysis baseline cache (v1.8.0).
 *
 * The free AA tier (100 requests / 24 h) exposes the language-model list with
 * its composite Intelligence Index. That index is a *reference* for the model
 * itself — it says nothing about the user's own route — so the card only shows
 * it beside the model name, never on the score axis.
 *
 * Fetching is deliberately decoupled from rendering: `snapshot()` is synchronous
 * and always answers from the disk cache, while `refreshIfStale()` runs in the
 * background so a slow network can never delay the usage dialog. A failed
 * refresh keeps the previous snapshot and records the error.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { AA_ENDPOINT, AA_ATTRIBUTION, AA_TTL_MS, aaPage } from './intelligence.mjs'

export const AA_CACHE_VERSION = 1

/** `<DSH_HOME>/dsh-tokenlens/aa-baseline.json`. */
export function defaultAaCacheFile(dshHome) {
  return join(dshHome, 'dsh-tokenlens', 'aa-baseline.json')
}

/** The AA key: an explicit config value wins over the referenced env var. */
export function resolveAaKey(config, env) {
  const explicit = typeof config?.apiKey === 'string' ? config.apiKey.trim() : ''
  if (explicit !== '') return explicit
  const ref = typeof config?.apiKeyRef === 'string' ? config.apiKeyRef.trim() : 'AA_API_KEY'
  if (ref === '') return ''
  const fromEnv = env !== null && env !== undefined ? env[ref] : undefined
  return typeof fromEnv === 'string' ? fromEnv.trim() : ''
}

/** Read the cache; any problem yields `null` (the card then shows no baseline). */
export function loadAaCache(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== AA_CACHE_VERSION) return null
    if (!Array.isArray(parsed.models)) return null
    return {
      version: AA_CACHE_VERSION,
      fetchedAt: Number.isFinite(parsed.fetchedAt) ? parsed.fetchedAt : null,
      indexVersion: typeof parsed.indexVersion === 'string' ? parsed.indexVersion : '',
      models: parsed.models.filter(
        (model) => model !== null && typeof model === 'object' && Number.isFinite(model.score),
      ),
    }
  } catch {
    return null
  }
}

/** Persist the cache atomically; a write failure is reported, never thrown. */
export function saveAaCache(file, document) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
    writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
    return true
  } catch {
    return false
  }
}

/** The wire-safe description of the baseline (`available:false` when missing). */
export function aaStatus(snapshot, { now = Date.now(), error = null } = {}) {
  if (snapshot === null || snapshot === undefined || !Array.isArray(snapshot.models) || snapshot.models.length === 0) {
    return {
      available: false,
      source: AA_ATTRIBUTION,
      indexVersion: typeof snapshot?.indexVersion === 'string' ? snapshot.indexVersion : '',
      fetchedAt: null,
      ageMs: null,
      stale: true,
      error: error === null || error === undefined ? 'not-fetched' : String(error),
    }
  }
  const fetchedAt = Number.isFinite(snapshot.fetchedAt) ? snapshot.fetchedAt : null
  const ageMs = fetchedAt === null ? null : Math.max(0, now - fetchedAt)
  return {
    available: true,
    source: AA_ATTRIBUTION,
    indexVersion: typeof snapshot.indexVersion === 'string' ? snapshot.indexVersion : '',
    fetchedAt: fetchedAt === null ? null : new Date(fetchedAt).toISOString(),
    ageMs,
    stale: ageMs === null ? true : ageMs > AA_TTL_MS,
    error: error === null || error === undefined ? null : String(error),
  }
}

/** `intelligence_index_version` is a string or `{major, minor}`; flatten either. */
export function indexVersionOf(value) {
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object') {
    const major = Number.isFinite(value.major) ? value.major : null
    const minor = Number.isFinite(value.minor) ? value.minor : null
    if (major !== null && minor !== null) return `${major}.${minor}`
    if (major !== null) return String(major)
  }
  return ''
}

/**
 * The live baseline object the Host keeps for the process lifetime.
 *
 * `snapshot()` never blocks: it returns whatever the last successful fetch left
 * on disk (or `null`). `refreshIfStale()` coalesces concurrent calls into one
 * request walk and downgrades a failure into `status().error`.
 */
export function createAaBaseline(input = {}) {
  const now = typeof input.now === 'function' ? input.now : () => Date.now()
  const file = typeof input.file === 'string' && input.file !== '' ? input.file : defaultAaCacheFile(input.dshHome ?? '')
  // The key is resolved per call, not captured: the management page can set or
  // clear it at runtime and the next refresh must honour the new value.
  const keyOf = () => resolveAaKey(input.config, input.env ?? process.env)
  let cached = loadAaCache(file)
  let lastError = null
  let inflight = null
  return {
    file,
    snapshot: () => cached,
    status: () => aaStatus(cached, { now: now(), error: lastError }),
    hasKey: () => keyOf() !== '',
    resetError: () => {
      lastError = null
    },
    async refreshIfStale(force = false) {
      const key = keyOf()
      if (key === '') return cached
      const at = now()
      const fresh = cached !== null && Number.isFinite(cached.fetchedAt) && at - cached.fetchedAt < AA_TTL_MS
      if (fresh && force !== true) return cached
      if (inflight !== null) return inflight
      inflight = (async () => {
        try {
          const next = await fetchAaModels({ key, fetchImpl: input.fetchImpl, now: at })
          if (Array.isArray(next.models) && next.models.length > 0) {
            cached = next
            lastError = null
            saveAaCache(file, next)
          }
          return cached
        } catch (error) {
          lastError = String(error?.message ?? error)
          return null
        } finally {
          inflight = null
        }
      })()
      return inflight
    },
  }
}

/**
 * One full AA page walk. `fetchImpl` defaults to the global fetch; the key goes
 * in `x-api-key` as the docs require. Throws on any non-2xx so the caller can
 * keep the previous snapshot.
 */
export async function fetchAaModels({ key, fetchImpl = globalThis.fetch, now = Date.now(), maxPages = 10 } = {}) {
  if (typeof key !== 'string' || key.trim() === '') throw new Error('missing-key')
  if (typeof fetchImpl !== 'function') throw new Error('no-fetch')
  const models = []
  let indexVersion = ''
  for (let page = 1; page <= maxPages; page += 1) {
    const response = await fetchImpl(`${AA_ENDPOINT}?page=${page}`, {
      method: 'GET',
      headers: { 'x-api-key': key.trim(), accept: 'application/json' },
      signal:
        typeof globalThis.AbortSignal?.timeout === 'function' ? globalThis.AbortSignal.timeout(10_000) : undefined,
    })
    if (!response || response.ok !== true) {
      throw new Error(`aa-${response?.status ?? 'network'}`)
    }
    const payload = await response.json()
    const parsed = aaPage(payload)
    if (indexVersion === '') indexVersion = indexVersionOf(parsed.indexVersion) || indexVersionOf(payload?.intelligence_index_version)
    models.push(...parsed.models)
    if (!parsed.hasMore) break
  }
  return { version: AA_CACHE_VERSION, fetchedAt: now, indexVersion, models }
}
