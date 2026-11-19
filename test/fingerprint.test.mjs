import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectFingerprint, compareFingerprint } from '../lib/fingerprint.mjs'
import { emptyFingerprintStore, fingerprintOf, loadFingerprints, recordFingerprint, saveFingerprints } from '../lib/fingerprint-store.mjs'

/** A fetch stub answering the three fingerprint probes. */
function stubFetch(overrides = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (url.endsWith('/models')) {
      return overrides.models ?? {
        ok: true,
        status: 200,
        headers: new Map([['server', 'nginx'], ['x-request-id', 'req-abcdef123456']]),
        json: async () => ({ data: [{ id: 'deepseek-v4.1-flash' }, { id: 'other' }] }),
        text: async () => '',
      }
    }
    const body = JSON.parse(String(init?.body ?? '{}'))
    if (Array.isArray(body.messages) && body.messages.length === 0) {
      return overrides.invalid ?? {
        ok: false,
        status: 400,
        headers: new Map([['server', 'nginx']]),
        json: async () => ({ error: { type: 'invalid_request_error', message: 'messages must not be empty', code: 'invalid_messages' } }),
        text: async () => '',
      }
    }
    return overrides.token ?? {
      ok: true,
      status: 200,
      headers: new Map([['server', 'nginx'], ['x-request-id', 'req-abcdef123456']]),
      json: async () => ({
        model: 'deepseek-v4.1-flash',
        system_fingerprint: 'fp_123',
        choices: [{ message: { content: '2' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 7, completion_tokens: 1 },
      }),
      text: async () => '',
    }
  }
  return { fetchImpl, calls }
}

test('a fingerprint collects models, error shape and one-token fields (v1.31.0)', async () => {
  const { fetchImpl, calls } = stubFetch()
  const entry = await collectFingerprint({
    baseURL: 'https://api.example.com/v1',
    apiKey: 'k',
    model: 'deepseek-v4.1-flash',
    providerId: 'commandcode',
    fetchImpl,
    now: () => 1_700_000_000_000,
  })
  assert.equal(calls.length, 3)
  assert.equal(entry.models.ok, true)
  assert.equal(entry.models.hasModel, true)
  assert.equal(entry.models.headers.server, 'nginx')
  assert.equal(entry.errorShape.status, 400)
  assert.equal(entry.errorShape.type, 'invalid_request_error')
  assert.match(entry.errorShape.message, /messages must not be empty/)
  assert.equal(entry.oneToken.model, 'deepseek-v4.1-flash')
  assert.equal(entry.oneToken.systemFingerprint, 'fp_123')
  assert.equal(entry.oneToken.promptTokens, 7)
  assert.equal(entry.oneToken.finishReason, 'length')
  assert.equal(entry.costTokens, 8, 'only prompt+completion of the one-token call')
  assert.equal(new Date(entry.at).toISOString(), '2023-11-14T22:13:20.000Z')
})

test('a fingerprint never throws: failures become their own signal (v1.31.0)', async () => {
  const failing = async () => {
    throw new Error('ECONNREFUSED')
  }
  const entry = await collectFingerprint({ baseURL: 'https://x', apiKey: 'k', model: 'm', fetchImpl: failing })
  assert.equal(entry.models.ok, false)
  assert.equal(entry.oneToken.ok, false)
  assert.deepEqual(entry.errors, ['models', 'error-shape', 'one-token'])
  assert.equal(entry.costTokens, 0)
})

test('comparison reports drift on model, fingerprint and tokenizer (v1.31.0)', () => {
  const base = {
    models: { ok: true, hasModel: true },
    oneToken: {
      ok: true,
      model: 'deepseek-v4.1-flash',
      systemFingerprint: 'fp_123',
      promptTokens: 7,
      headers: { server: 'nginx', 'x-request-id': 'req-abcdef1' },
    },
  }
  assert.equal(compareFingerprint(base, null).status, 'unknown')
  assert.equal(compareFingerprint(base, base).status, 'match')

  const moved = {
    models: { ok: true, hasModel: true },
    oneToken: {
      ok: true,
      model: 'qwen-max',
      systemFingerprint: 'fp_999',
      promptTokens: 9,
      headers: { server: 'cloudflare', 'x-request-id': 'xyz-123456' },
    },
  }
  const result = compareFingerprint(moved, base)
  assert.equal(result.status, 'drift')
  const keys = result.changes.map((change) => change.key).sort()
  // v1.31.9: per-call request ids and CDN `server` values no longer count as drift.
  assert.deepEqual(keys, ['model', 'system_fingerprint', 'tokenizer'])
})

test('a different request id or CDN server alone is not drift (v1.31.9)', () => {
  const base = {
    models: { ok: true, hasModel: true },
    oneToken: {
      ok: true,
      model: 'deepseek-v4.1-flash',
      systemFingerprint: 'fp_123',
      promptTokens: 7,
      headers: { server: 'nginx', 'x-request-id': '49cf0c82' },
    },
  }
  const next = {
    models: { ok: true, hasModel: true },
    oneToken: {
      ok: true,
      model: 'deepseek-v4.1-flash',
      systemFingerprint: 'fp_123',
      promptTokens: 7,
      // A random per-call id and another CDN edge: identity is unchanged.
      headers: { server: 'cloudflare', 'x-request-id': 'e4396009' },
    },
  }
  const result = compareFingerprint(next, base)
  assert.equal(result.status, 'match')
  assert.deepEqual(result.changes, [])
})

test('the first sample becomes the baseline and totals accumulate (v1.31.0)', () => {
  const store = emptyFingerprintStore()
  const entry = {
    at: '2026-11-17T00:00:00.000Z',
    providerId: 'commandcode',
    modelId: 'm',
    costTokens: 8,
    models: { ok: true, hasModel: true },
    oneToken: { ok: true, model: 'm', systemFingerprint: 'fp_1', promptTokens: 3, headers: {} },
  }
  const first = recordFingerprint(store, entry, compareFingerprint)
  assert.equal(first.status, 'unknown')
  assert.equal(store.totals.tokens, 8)
  assert.equal(store.totals.runs, 1)

  const second = recordFingerprint(store, { ...entry, at: '2026-11-17T01:00:00.000Z' }, compareFingerprint)
  assert.equal(second.status, 'match')
  assert.equal(store.totals.tokens, 16)
  assert.equal(fingerprintOf(store, 'commandcode', 'm').recent.length, 2)
})

test('the fingerprint store round-trips through disk (v1.31.0)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenlens-fp-'))
  try {
    const file = join(dir, 'fp.json')
    const store = emptyFingerprintStore()
    recordFingerprint(
      store,
      {
        at: '2026-11-17T00:00:00.000Z',
        providerId: 'p',
        modelId: 'm',
        costTokens: 5,
        models: { ok: true, hasModel: true },
        oneToken: { ok: true, model: 'm', systemFingerprint: 'fp', promptTokens: 2, headers: {} },
      },
      compareFingerprint,
    )
    saveFingerprints(file, store)
    const loaded = loadFingerprints(file)
    assert.equal(loaded.totals.tokens, 5)
    assert.ok(fingerprintOf(loaded, 'p', 'm').baseline.at)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
