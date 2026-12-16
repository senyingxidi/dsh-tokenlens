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
import { resolve4 } from 'node:dns/promises'
import https from 'node:https'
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

/** Per-request timeout while refreshing the public baseline. */
export const AA_REQUEST_TIMEOUT_MS = 6000

/** How many candidate addresses the fallback race may try at once. */
const AA_MAX_ADDRESSES = 8

/** Mark a wire-level HTTP answer (as opposed to a network failure). */
function httpFailure(status) {
  const error = new Error(`aa-${status ?? 'network'}`)
  error.http = true
  return error
}

/** One request through the normal fetch stack (tests inject this). */
async function fetchPageWith(fetchImpl, url, key, timeoutMs) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { 'x-api-key': key, accept: 'application/json' },
    signal: typeof globalThis.AbortSignal?.timeout === 'function' ? globalThis.AbortSignal.timeout(timeoutMs) : undefined,
  })
  if (!response || response.ok !== true) throw httpFailure(response?.status)
  return response.json()
}

/**
 * One raw request pinned to a resolved address (v1.34.6).
 *
 * The Host keeps SNI and the `Host` header at the real hostname, so TLS still
 * verifies the real certificate and the CDN routes by host — only the TCP
 * destination is pinned.
 */
function requestFromAddress({ host, ip, path, key, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (error, value) => {
      if (settled) return
      settled = true
      if (error !== null) reject(error)
      else resolve(value)
    }
    const request = https.request(
      {
        host,
        port: 443,
        path,
        method: 'GET',
        headers: { 'x-api-key': key, accept: 'application/json' },
        lookup: (hostname, options, callback) => {
          if (options !== null && typeof options === 'object' && options.all === true) {
            callback(null, [{ address: ip, family: 4 }])
          } else {
            callback(null, ip, 4)
          }
        },
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          if (response.statusCode !== 200) {
            done(httpFailure(response.statusCode ?? 'network'), null)
            return
          }
          try {
            done(null, JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch {
            done(new Error('aa-invalid-json'), null)
          }
        })
        response.on('error', (error) => done(error, null))
      },
    )
    request.setTimeout(timeoutMs, () => request.destroy(new Error('aa-timeout')))
    request.on('error', (error) => done(error, null))
    request.end()
  })
}

/** Candidate addresses: the API host and, when different, its `www.` sibling. */
async function resolvedAddresses(host) {
  const addresses = new Set()
  const names = [host]
  if (!host.startsWith('www.')) names.push(`www.${host}`)
  for (const name of names) {
    try {
      for (const ip of await resolve4(name)) addresses.add(ip)
    } catch {
      /* this name did not resolve; the next candidate may still work */
    }
  }
  return [...addresses]
}

/**
 * Race the candidate addresses and return the first JSON page (v1.34.6).
 *
 * Why: DNS for the bare host can hand out an edge that silently drops packets
 * while other edges of the same site answer in well under a second (observed
 * 2026-12-16: the apex address timed out, two `www.` addresses answered 200).
 * Racing them makes the baseline refresh work regardless of which edge the
 * resolver picked.
 */
async function fetchPageViaAddresses({ url, key, timeoutMs }) {
  let target
  try {
    target = new URL(url)
  } catch {
    throw new Error('aa-invalid-url')
  }
  const addresses = (await resolvedAddresses(target.hostname)).slice(0, AA_MAX_ADDRESSES)
  if (addresses.length === 0) throw new Error('aa-network')
  const path = `${target.pathname}${target.search}`
  const attempts = addresses.map((ip) => requestFromAddress({ host: target.hostname, ip, path, key, timeoutMs }))
  try {
    return await Promise.any(attempts)
  } catch (error) {
    const failures = Array.isArray(error?.errors) ? error.errors : []
    const http = failures.find((entry) => entry?.http === true)
    throw http ?? new Error('aa-timeout')
  }
}

/** One page: direct fetch first, an address race if the direct host is unreachable. */
async function fetchPage({ fetcher, url, key, timeoutMs, fallbackPage }) {
  try {
    return { payload: await fetchPageWith(fetcher, url, key, timeoutMs), fallback: false }
  } catch (error) {
    if (error?.http === true || typeof fallbackPage !== 'function') throw error
    return { payload: await fallbackPage({ url, key, timeoutMs }), fallback: true }
  }
}

/**
 * One full AA page walk. `fetchImpl` defaults to the global fetch; the key goes
 * in `x-api-key` as the docs require. Throws on any non-2xx so the caller can
 * keep the previous snapshot.
 *
 * `fallbackPage` is a test seam for the resolved-address path; production leaves
 * it unset and uses {@link fetchPageViaAddresses}.
 */
export async function fetchAaModels(options = {}) {
  const { key, now = Date.now(), maxPages = 10, timeoutMs = AA_REQUEST_TIMEOUT_MS } = options
  if (typeof key !== 'string' || key.trim() === '') throw new Error('missing-key')
  const injected = typeof options.fetchImpl === 'function' ? options.fetchImpl : null
  const fetcher = injected ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null)
  if (fetcher === null) throw new Error('no-fetch')
  const fallbackPage =
    typeof options.fallbackPage === 'function'
      ? options.fallbackPage
      : typeof https?.request === 'function'
        ? fetchPageViaAddresses
        : null
  const trimmed = key.trim()
  const models = []
  let indexVersion = ''
  // Once the direct host fails, the remaining pages go straight to the address
  // race instead of paying the connect timeout again.
  let directBroken = false
  for (let page = 1; page <= maxPages; page += 1) {
    const url = `${AA_ENDPOINT}?page=${page}`
    let payload
    if (injected !== null) {
      payload = await fetchPageWith(injected, url, trimmed, timeoutMs)
    } else if (directBroken && typeof fallbackPage === 'function') {
      payload = await fallbackPage({ url, key: trimmed, timeoutMs })
    } else {
      const outcome = await fetchPage({ fetcher, url, key: trimmed, timeoutMs, fallbackPage })
      payload = outcome.payload
      if (outcome.fallback) directBroken = true
    }
    const parsed = aaPage(payload)
    if (indexVersion === '') indexVersion = indexVersionOf(parsed.indexVersion) || indexVersionOf(payload?.intelligence_index_version)
    models.push(...parsed.models)
    if (!parsed.hasMore) break
  }
  return { version: AA_CACHE_VERSION, fetchedAt: now, indexVersion, models }
}
