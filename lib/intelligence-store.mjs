/**
 * The intelligence settings the management page may change (v1.11.0).
 *
 * Kept apart from `providers.json` because it holds one secret (the free
 * Artificial Analysis key) that must never be echoed back to the browser. The
 * Host returns only `hasAaKey`; the value itself lives here, written atomically
 * with owner-only permissions.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const INTELLIGENCE_STORE_VERSION = 1

/** `<DSH_HOME>/dsh-tokenlens/intelligence.json`. */
export function defaultIntelligenceFile(dshHome) {
  return join(dshHome, 'dsh-tokenlens', 'intelligence.json')
}

/** The empty store (also the shape a corrupt file degrades to). */
export function emptyIntelligenceStore() {
  return {
    version: INTELLIGENCE_STORE_VERSION,
    aaApiKey: '',
    probe: {
      enabled: false,
      mode: 'follow',
      providerId: '',
      modelId: '',
      baseURL: '',
      intervalHours: 24,
      atHour: -1,
      maxRunsPerDay: 1,
    },
  }
}

/**
 * Read the store; `null` when the file is absent or unreadable.
 *
 * `null` (rather than an empty store) is important: the profile config is the
 * fallback, and an empty store must not silently wipe the settings it holds.
 */
export function loadIntelligenceStore(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    return sanitizeIntelligenceStore(parsed)
  } catch {
    return null
  }
}

/** Persist atomically with owner-only permissions; returns the written document. */
export function saveIntelligenceStore(file, store) {
  const document = sanitizeIntelligenceStore(store)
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
      writeFileSync(temp, '')
    } catch {
      /* best-effort cleanup */
    }
    throw error
  }
  return document
}

/** Only the fields this store may hold, with type and range guards. */
export function sanitizeIntelligenceStore(value) {
  const source = value !== null && typeof value === 'object' ? value : {}
  const probe = source.probe !== null && typeof source.probe === 'object' ? source.probe : {}
  const text = (input, max) => (typeof input === 'string' ? input.trim().slice(0, max) : '')
  const positive = (input, fallback) => (Number.isSafeInteger(input) && input > 0 ? input : fallback)
  return {
    version: INTELLIGENCE_STORE_VERSION,
    aaApiKey: text(source.aaApiKey, 200),
    probe: {
      enabled: probe.enabled === true,
      mode: probe.mode === 'fixed' ? 'fixed' : 'follow',
      providerId: text(probe.providerId, 80),
      modelId: text(probe.modelId, 160),
      baseURL: text(probe.baseURL, 300),
      intervalHours: Math.min(24 * 30, positive(probe.intervalHours, 24)),
      atHour:
        Number.isSafeInteger(probe.atHour) && probe.atHour >= -1 && probe.atHour <= 23 ? probe.atHour : -1,
      maxRunsPerDay: Math.min(24, positive(probe.maxRunsPerDay, 1)),
    },
  }
}
