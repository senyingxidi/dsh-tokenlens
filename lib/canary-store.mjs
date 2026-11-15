/**
 * Canary run history (v1.9.0).
 *
 * One JSON line per run in `<DSH_HOME>/dsh-tokenlens/canary.jsonl`. The file is
 * append-only and bounded on write: a probe keeps a handful of runs per day, so
 * 400 lines is months of history, and trimming keeps a long-lived profile from
 * growing without bound.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const CANARY_STORE_VERSION = 1
/** Keep the newest N runs on disk. */
export const CANARY_MAX_RUNS = 400

/** `<DSH_HOME>/dsh-tokenlens/canary.jsonl`. */
export function defaultCanaryFile(dshHome) {
  return join(dshHome, 'dsh-tokenlens', 'canary.jsonl')
}

/** One stored run, normalized for the wire and the store. */
export function normalizeRun(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const at = typeof raw.at === 'string' ? raw.at : null
  if (at === null || Number.isNaN(Date.parse(at))) return null
  return {
    version: CANARY_STORE_VERSION,
    at,
    model: typeof raw.model === 'string' ? raw.model : '',
    providerId: typeof raw.providerId === 'string' ? raw.providerId : '',
    setVersion: typeof raw.setVersion === 'string' ? raw.setVersion : '',
    score: Number.isFinite(raw.score) ? Math.max(0, Math.min(100, Math.round(raw.score))) : null,
    tokens: Number.isFinite(raw.tokens) ? Math.max(0, Math.round(raw.tokens)) : 0,
    fingerprint: typeof raw.fingerprint === 'string' ? raw.fingerprint.slice(0, 200) : '',
    error: typeof raw.error === 'string' && raw.error !== '' ? raw.error.slice(0, 200) : null,
    items: Array.isArray(raw.items)
      ? raw.items
          .filter((item) => item !== null && typeof item === 'object' && typeof item.id === 'string')
          .map((item) => ({ id: item.id, pass: item.pass === true }))
      : [],
  }
}

/** Read the newest `limit` runs (oldest first). A broken file reads as empty. */
export function loadCanaryRuns(file, limit = 60) {
  try {
    const text = readFileSync(file, 'utf8')
    const runs = []
    for (const line of text.split(/\r?\n/)) {
      if (line.trim() === '') continue
      try {
        const run = normalizeRun(JSON.parse(line))
        if (run !== null) runs.push(run)
      } catch {
        /* one corrupt line must not hide the rest */
      }
    }
    return runs.slice(-limit)
  } catch {
    return []
  }
}

/** Append one run, trimming the file to the newest `CANARY_MAX_RUNS` lines. */
export function appendCanaryRun(file, run) {
  const normalized = normalizeRun(run)
  if (normalized === null) return false
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify(normalized)}\n`, { encoding: 'utf8', mode: 0o600 })
    const runs = loadCanaryRuns(file, CANARY_MAX_RUNS + 1)
    if (runs.length > CANARY_MAX_RUNS) {
      const kept = runs.slice(-CANARY_MAX_RUNS)
      const body = `${kept.map((entry) => JSON.stringify(entry)).join('\n')}\n`
      const temp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
      writeFileSync(temp, body, { encoding: 'utf8', mode: 0o600 })
      renameSync(temp, file)
    }
    return true
  } catch {
    return false
  }
}
