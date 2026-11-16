/**
 * Official-comparison history (v1.31.2): one JSON file with the last few pairs.
 *
 * A pair is small (two 4-item graded runs plus the comparison), so keeping the
 * recent history lets the card show "agreement over time" without another store.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function defaultPairFile(dshHome) {
  return join(dshHome, 'tokenlens-pairs.json')
}

export function emptyPairStore() {
  return { version: 1, pairs: [] }
}

export function loadPairs(file, limit = 20) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return emptyPairStore()
  }
  const store = emptyPairStore()
  if (Array.isArray(parsed?.pairs)) {
    store.pairs = parsed.pairs
      .filter((pair) => pair !== null && typeof pair === 'object' && typeof pair.at === 'string')
      .slice(-limit)
  }
  return store
}

export function savePairs(file, store) {
  const body = `${JSON.stringify(store, null, 2)}\n`
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(temp, body, { encoding: 'utf8', mode: 0o600 })
  renameSync(temp, file)
}

/** Append one pair, keeping the newest `limit` entries. */
export function recordPair(store, pair, limit = 20) {
  store.pairs = [...store.pairs, pair].slice(-limit)
  return store
}

/** The latest pair for one route, or null. */
export function latestPairFor(store, providerId, modelId) {
  for (let index = store.pairs.length - 1; index >= 0; index -= 1) {
    const pair = store.pairs[index]
    if (pair.providerId === providerId && pair.modelId === modelId) return pair
  }
  return null
}
