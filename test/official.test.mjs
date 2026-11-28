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

// ---------------------------------------------------------------------------
// v1.33.5: relay-vs-official identity (the横向 half of the cross-check).
// ---------------------------------------------------------------------------

/** One run carrying identity evidence: served name + a long-prompt token count. */
const withIdentity = (servedModel, promptTokens, extra = {}) => ({
  score: 100,
  latencyMs: 900,
  servedModel,
  items: [{ id: 'long-context-3k', pass: true, weight: 2, promptTokens }, { id: 'caesar', pass: true, weight: 1, promptTokens: 12 }],
  ...extra,
})

test('the same model name and tokenizer on both sides compare as same (v1.33.5)', () => {
  const result = comparePair(withIdentity('deepseek-v4.1-flash', 3100), withIdentity('deepseek-v4.1-flash', 3100))
  assert.equal(result.identity.modelSame, true)
  assert.equal(result.identity.tokenizerSame, true)
  assert.equal(result.identity.anchorId, 'long-context-3k', 'the longest prompt is the signature')
  assert.equal(result.identity.relayPromptTokens, 3100)
  assert.equal(result.identity.officialPromptTokens, 3100)
})

test('a different reported name is flagged, and so is a different tokenizer (v1.33.5)', () => {
  const renamed = comparePair(withIdentity('vendor-alias/flash', 3100), withIdentity('deepseek-v4.1-flash', 3100))
  assert.equal(renamed.identity.modelSame, false)
  assert.equal(renamed.identity.tokenizerSame, true, 'an alias usually keeps the tokenizer')

  const reweighed = comparePair(withIdentity('deepseek-v4.1-flash', 2870), withIdentity('deepseek-v4.1-flash', 3100))
  assert.equal(reweighed.identity.modelSame, true)
  assert.equal(reweighed.identity.tokenizerSame, false, 'same text, different token count = another tokenizer')
  // The behavioural comparison is unaffected: identity never drives `status`.
  assert.equal(reweighed.status, 'match')
})

test('identity is null when a side reported nothing, never a false "same" (v1.33.5)', () => {
  const anon = { score: 100, items: [item('caesar', true)] }
  const known = withIdentity('deepseek-v4.1-flash', 3100)
  for (const result of [comparePair(anon, known), comparePair(known, anon), comparePair(anon, anon)]) {
    assert.equal(result.identity.modelSame, null)
    assert.equal(result.identity.tokenizerSame, null)
  }
})

test('the pair record persists the reported models so the card stops echoing config (v1.33.5)', () => {
  const record = pairRecord({
    at: '2026-11-17T00:00:00.000Z',
    providerId: 'commandcode',
    modelId: 'deepseek-v4.1-flash',
    officialProviderId: 'deepseek',
    officialModelId: 'DeepSeek-V4.1-Flash',
    relay: withIdentity('vendor-alias/flash', 3100),
    official: withIdentity('deepseek-v4.1-flash', 3100),
  })
  assert.equal(record.relay.model, 'vendor-alias/flash', 'what the relay REPORTED')
  assert.equal(record.official.model, 'deepseek-v4.1-flash', 'what the official endpoint REPORTED')
  assert.equal(record.officialModelId, 'DeepSeek-V4.1-Flash', 'the configured name is still recorded')
  assert.equal(record.comparison.identity.modelSame, false)
})
