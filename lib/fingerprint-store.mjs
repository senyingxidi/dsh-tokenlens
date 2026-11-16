/**
 * On-disk fingerprint history (v1.31.0).
 *
 * One JSON file under the DSH home: per provider/model the BASELINE fingerprint
 * (first successful collection, or a manual re-baseline) and the recent samples
 * used for the card's status line. Writes are atomic (temp + rename), like the
 * canary store, so a crash never leaves a half-written file.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function defaultFingerprintFile(dshHome) {
  return join(dshHome, 'tokenlens-fingerprints.json')
}

export function emptyFingerprintStore() {
  return { version: 1, providers: {}, totals: { tokens: 0, runs: 0 } }
}

function emptyProvider() {
  return { baseline: null, recent: [] }
}

function keyOf(providerId, modelId) {
  return `${providerId}::${modelId}`
}

function normalizeEntry(raw) {
  if (raw === null || typeof raw !== 'object') return null
  if (typeof raw.at !== 'string') return null
  return raw
}

export function loadFingerprints(file) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return emptyFingerprintStore()
  }
  const store = emptyFingerprintStore()
  if (parsed !== null && typeof parsed === 'object' && parsed.providers !== null && typeof parsed.providers === 'object') {
    for (const [key, value] of Object.entries(parsed.providers)) {
      if (value === null || typeof value !== 'object') continue
      const baseline = normalizeEntry(value.baseline)
      const recent = Array.isArray(value.recent) ? value.recent.map(normalizeEntry).filter(Boolean).slice(-20) : []
      store.providers[key] = { baseline, recent }
    }
  }
  if (parsed?.totals !== null && typeof parsed?.totals === 'object') {
    store.totals = {
      tokens: Number.isFinite(parsed.totals.tokens) ? parsed.totals.tokens : 0,
      runs: Number.isFinite(parsed.totals.runs) ? parsed.totals.runs : 0,
    }
  }
  return store
}

export function saveFingerprints(file, store) {
  const body = `${JSON.stringify(store, null, 2)}\n`
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(temp, body, { encoding: 'utf8', mode: 0o600 })
  renameSync(temp, file)
}

/**
 * Fold one collection into the store and return the comparison it produced.
 * The first successful collection for a route becomes its baseline.
 */
export function recordFingerprint(store, entry, compare, options = {}) {
  const providerId = typeof entry?.providerId === 'string' ? entry.providerId : ''
  const modelId = typeof entry?.modelId === 'string' ? entry.modelId : ''
  const key = keyOf(providerId, modelId)
  const provider = store.providers[key] ?? emptyProvider()
  const baseline = options.rebaseline === true ? null : provider.baseline
  const result = compare(entry, baseline)
  provider.recent = [...provider.recent, entry].slice(-20)
  if (provider.baseline === null || options.rebaseline === true) provider.baseline = entry
  store.providers[key] = provider
  store.totals = {
    tokens: (Number.isFinite(store.totals?.tokens) ? store.totals.tokens : 0) + (Number.isFinite(entry?.costTokens) ? entry.costTokens : 0),
    runs: (Number.isFinite(store.totals?.runs) ? store.totals.runs : 0) + 1,
  }
  return { status: result.status, changes: result.changes, key, baseline: provider.baseline, recent: provider.recent }
}

/** The provider block for one route (used by the card status). */
export function fingerprintOf(store, providerId, modelId) {
  const key = keyOf(providerId, modelId)
  const provider = store.providers[key]
  if (provider === undefined) return null
  return { key, baseline: provider.baseline, recent: provider.recent }
}
