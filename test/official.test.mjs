import test from 'node:test'
import assert from 'node:assert/strict'
import { comparePair, pairRecord } from '../lib/official.mjs'

const item = (id, pass, weight = 1) => ({ id, pass, weight })

test('identical runs agree completely and report no delta (v1.31.1)', () => {
  const relay = { score: 100, latencyMs: 900, items: [item('a', true), item('b', true)] }
  const official = { score: 100, latencyMs: 1000, items: [item('a', true), item('b', true)] }
  const result = comparePair(relay, official)
  assert.equal(result.status, 'match')
  assert.equal(result.agreement, 100)
  assert.equal(result.passDelta, 0)
  assert.equal(result.latencyDeltaPct, -10)
})

test('a relay that fails what the official endpoint passes is suspect (v1.31.1)', () => {
  const relay = { score: 50, latencyMs: 400, items: [item('a', false), item('b', true)] }
  const official = { score: 100, latencyMs: 1000, items: [item('a', true), item('b', true)] }
  const result = comparePair(relay, official)
  assert.equal(result.status, 'suspect')
  assert.equal(result.agreement, 50)
  assert.equal(result.passDelta, -50)
  assert.equal(result.latencyDeltaPct, -60, 'suspiciously fast: cache signature')
  assert.deepEqual(result.items.map((entry) => [entry.id, entry.same]), [['a', false], ['b', true]])
})

test('weighted items drive the agreement (v1.31.1)', () => {
  const relay = { score: 75, items: [item('heavy', false, 3), item('light', true, 1)] }
  const official = { score: 100, items: [item('heavy', true, 3), item('light', true, 1)] }
  const result = comparePair(relay, official)
  assert.equal(result.agreement, 25, 'the heavy item dominates')
  assert.equal(result.passDelta, -75)
  assert.equal(result.status, 'suspect')
})

test('a run without comparable items reports no-data (v1.31.1)', () => {
  const result = comparePair({ items: [] }, { items: [] })
  assert.equal(result.status, 'no-data')
  assert.equal(result.agreement, null)
})

test('the pair record keeps both sides and the comparison (v1.31.1)', () => {
  const record = pairRecord({
    at: '2026-11-17T00:00:00.000Z',
    providerId: 'commandcode',
    modelId: 'deepseek-v4.1-flash',
    officialProviderId: 'deepseek',
    officialModelId: 'deepseek-v4.1-flash',
    relay: { score: 100, latencyMs: 900, items: [item('a', true)] },
    official: { score: 100, latencyMs: 1000, items: [item('a', true)] },
  })
  assert.equal(record.version, 'official-v1')
  assert.equal(record.providerId, 'commandcode')
  assert.equal(record.comparison.status, 'match')
  assert.equal(record.official.score, 100)
})
