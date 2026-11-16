import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyPairStore, latestPairFor, loadPairs, recordPair, savePairs } from '../lib/pair-store.mjs'

const pair = (at, providerId, modelId, agreement) => ({
  at,
  providerId,
  modelId,
  comparison: { agreement, status: agreement >= 90 ? 'match' : 'suspect' },
})

test('pairs keep only the newest entries (v1.31.2)', () => {
  const store = emptyPairStore()
  for (let index = 0; index < 5; index += 1) {
    recordPair(store, pair(`2026-11-1${index}T00:00:00.000Z`, 'p', 'm', 90), 3)
  }
  assert.equal(store.pairs.length, 3)
  assert.equal(store.pairs[2].at, '2026-11-14T00:00:00.000Z')
})

test('the latest pair is looked up per route (v1.31.2)', () => {
  const store = emptyPairStore()
  recordPair(store, pair('2026-11-16T00:00:00.000Z', 'p', 'm', 94))
  recordPair(store, pair('2026-11-17T00:00:00.000Z', 'p', 'm', 62))
  recordPair(store, pair('2026-11-17T01:00:00.000Z', 'other', 'm', 99))
  assert.equal(latestPairFor(store, 'p', 'm').comparison.agreement, 62)
  assert.equal(latestPairFor(store, 'missing', 'm'), null)
})

test('pairs round-trip through disk (v1.31.2)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenlens-pairs-'))
  try {
    const file = join(dir, 'pairs.json')
    const store = emptyPairStore()
    recordPair(store, pair('2026-11-17T00:00:00.000Z', 'p', 'm', 94))
    savePairs(file, store)
    const loaded = loadPairs(file)
    assert.equal(loaded.pairs.length, 1)
    assert.equal(latestPairFor(loaded, 'p', 'm').comparison.agreement, 94)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
