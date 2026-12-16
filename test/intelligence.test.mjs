import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildIntelligence,
  clamp,
  healthOf,
  matchBaseline,
  median,
  modelSeries,
  normalizeModelId,
  aaModelOf,
  aaPage,
  LEVEL_LOW,
  MIN_DAYS,
} from '../lib/intelligence.mjs'
import {
  aaStatus,
  createAaBaseline,
  defaultAaCacheFile,
  fetchAaModels,
  indexVersionOf,
  loadAaCache,
  resolveAaKey,
  saveAaCache,
} from '../lib/aa-baseline.mjs'

const days = (list) => list.map((entry) => ({ day: entry.day, ...entry }))

/** A stable model: same speed, same output length, same wait, every day. */
function stableSeries(count = 10) {
  return Array.from({ length: count }, (_, index) => ({
    day: `2026-11-${String(index + 1).padStart(2, '0')}`,
    tps: 40,
    ttftSeconds: 1.2,
    outputPerRequest: 600,
    steps: 20,
    messages: 20,
    outputTokens: 12000,
  }))
}

test('median and clamp handle empties and odd/even lists', () => {
  assert.equal(median([]), null)
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([4, 1, 3, 2]), 2.5)
  assert.equal(clamp(140, 0, 100), 100)
  assert.equal(clamp(Number.NaN, 0, 100), 0)
})

test('normalizeModelId strips the provider route and punctuation', () => {
  assert.equal(normalizeModelId('deepseek/deepseek-v4.1-flash'), 'deepseek-v4-1-flash')
  assert.equal(normalizeModelId('DeepSeek-V4.1-Flash'), 'deepseek-v4-1-flash')
  assert.equal(normalizeModelId(''), '')
})

test('matchBaseline prefers exact slugs and refuses weak overlaps', () => {
  const catalog = [
    { name: 'DeepSeek V4.1 Flash', slug: 'deepseek-v4-1-flash', score: 61.4, indexVersion: '5.0.1' },
    { name: 'DeepSeek V4.1', slug: 'deepseek-v4-1', score: 68.2, indexVersion: '5.0.1' },
    { name: 'Claude Sonnet 5', slug: 'claude-sonnet-5', score: 72.1, indexVersion: '5.0.1' },
  ]
  assert.equal(matchBaseline('deepseek-v4.1-flash', catalog).score, 61.4)
  assert.equal(matchBaseline('deepseek/deepseek-v4.1-flash', catalog).slug, 'deepseek-v4-1-flash')
  // "v4-1" alone overlaps two entries; the longer exact-ish key wins.
  assert.equal(matchBaseline('deepseek-v4-1-pro', catalog).slug, 'deepseek-v4-1')
  // One shared token is not a match: a wrong baseline is worse than none.
  assert.equal(matchBaseline('qwen3-coder', catalog), null)
})

test('modelSeries turns the per-model fold into daily metrics', () => {
  const series = modelSeries({
    '2026-11-01': { output: 900, seconds: 30, ttftSeconds: 6, steps: 3, messages: 3, tokens: 900 },
    '2026-11-02': { output: 0, seconds: 0, ttftSeconds: 0, steps: 0, messages: 0, tokens: 0 },
  })
  assert.equal(series.length, 1)
  assert.equal(series[0].day, '2026-11-01')
  assert.equal(series[0].tps, 30)
  assert.equal(series[0].ttftSeconds, 2)
  assert.equal(series[0].outputPerRequest, 300)
  // A day with samples but no settlement count still reports its rate.
  const noRequests = modelSeries({
    '2026-11-01': { output: 100, seconds: 10, ttftSeconds: 1, steps: 1, messages: 0, tokens: 0 },
  })
  assert.equal(noRequests[0].outputPerRequest, null)
  assert.equal(noRequests[0].tps, 10)
})

test('healthOf scores a steady model at 100 and marks it normal', () => {
  const health = healthOf(stableSeries())
  assert.equal(health.summary.level, 'normal')
  assert.equal(health.summary.score, 100)
  assert.equal(health.summary.delta, 0)
  assert.equal(health.days.filter((day) => day.score === null).length, 0)
  assert.equal(health.baseline.tps, 40)
})

test('healthOf detects a model that got slower, waited longer and answered shorter', () => {
  const series = stableSeries()
  for (const day of series.slice(-2)) {
    day.tps = 20
    day.ttftSeconds = 4.8
    day.outputPerRequest = 180
  }
  const health = healthOf(series)
  assert.equal(health.summary.level, 'low')
  assert.ok(health.summary.score < LEVEL_LOW)
  assert.ok(health.summary.delta < 0)
})

test('healthOf stays at watch for a one-day dip and needs samples', () => {
  const series = stableSeries()
  series[series.length - 1].tps = 28
  const health = healthOf(series)
  assert.equal(health.summary.level, 'normal', 'one soft day alone is not enough to leave the normal band')
  const thin = healthOf(
    days([
      { day: '2026-11-01', tps: 40, ttftSeconds: 1, outputPerRequest: 500, steps: 1 },
      { day: '2026-11-02', tps: 40, ttftSeconds: 1, outputPerRequest: 500, steps: 1 },
    ]),
  )
  assert.equal(thin.summary.level, 'insufficient')
  assert.equal(thin.days.filter((day) => day.score !== null).length, 0)
})

test('the headline score is the latest scored day, not a two-day average (v1.17.0)', () => {
  // The card header used to show the mean of the last two days while the chart
  // readout showed today's own score, so a jump on the newest day looked
  // "not applied" (header 94 next to 99 for today).
  const series = stableSeries()
  series[series.length - 1].tps = 20
  series[series.length - 1].ttftSeconds = 4.8
  const health = healthOf(series)
  const latest = health.days.filter((day) => day.score !== null).at(-1)
  assert.equal(health.summary.score, latest.score, 'the headline equals the newest day')
  assert.equal(health.summary.scoreDay, latest.day, 'and reports which day it is')
  assert.ok(health.summary.delta < 0, 'the delta compares the newest day with the earlier mean')
})

test('a day with too few steps cannot carry a score', () => {
  const series = stableSeries()
  series[0].steps = 1
  const health = healthOf(series)
  assert.equal(health.days[0].score, null)
  assert.ok(health.days.slice(1).every((day) => day.score !== null))
})

test('buildIntelligence attaches the baseline and keeps the busiest models', () => {
  const payload = buildIntelligence({
    now: Date.UTC(2026, 10, 15),
    maxModels: 1,
    models: [
      { providerId: 'deepseek', modelId: 'deepseek-v4.1-flash', today: {} },
      { providerId: 'deepseek', modelId: 'deepseek-v4.1', today: {} },
    ],
    modelSpeed: {
      'deepseek/deepseek-v4.1-flash': { '2026-11-01': { output: 1200, seconds: 40, ttftSeconds: 6, steps: 4 } },
      'deepseek/deepseek-v4.1': { '2026-11-01': { output: 600, seconds: 40, ttftSeconds: 6, steps: 2 } },
    },
    aaModels: [{ name: 'DeepSeek V4.1 Flash', slug: 'deepseek-v4-1-flash', score: 61.4 }],
    baseline: { available: true, source: 'Artificial Analysis', indexVersion: '5.0.1', fetchedAt: '2026-11-14T00:00:00.000Z' },
  })
  assert.equal(payload.rows.length, 1)
  assert.equal(payload.rows[0].key, 'deepseek/deepseek-v4.1-flash')
  assert.equal(payload.rows[0].aa.score, 61.4)
  assert.equal(payload.attribution, 'Artificial Analysis')
  assert.equal(payload.baseline.available, true)
})

test('buildIntelligence tolerates empty input', () => {
  const payload = buildIntelligence({})
  assert.deepEqual(payload.rows, [])
  assert.equal(payload.enabled, true)
})

test('aaModelOf reads only the composite index the free tier exposes', () => {
  assert.deepEqual(
    aaModelOf({
      id: 'x',
      name: 'Model X',
      slug: 'model-x',
      evaluations: { artificial_analysis_intelligence_index: 63.2, artificial_analysis_coding_index: null },
    }),
    { id: 'x', name: 'Model X', slug: 'model-x', score: 63.2 },
  )
  assert.equal(aaModelOf({ evaluations: { artificial_analysis_intelligence_index: null } }), null)
  assert.equal(aaModelOf(null), null)
})

test('aaPage normalizes pagination and the index version', () => {
  const page = aaPage({
    data: [{ id: 'a', name: 'A', slug: 'a', evaluations: { artificial_analysis_intelligence_index: 50 } }],
    intelligence_index_version: '5.0.1',
    pagination: { has_more: true },
  })
  assert.equal(page.models.length, 1)
  assert.equal(page.indexVersion, '5.0.1')
  assert.equal(page.hasMore, true)
})

test('indexVersionOf accepts a string or a major/minor object', () => {
  assert.equal(indexVersionOf('5.0.1'), '5.0.1')
  assert.equal(indexVersionOf({ major: 5, minor: 2 }), '5.2')
  assert.equal(indexVersionOf(null), '')
})

test('resolveAaKey prefers the explicit key over the env reference', () => {
  assert.equal(resolveAaKey({ apiKey: 'sk-aa' }, { AA_API_KEY: 'sk-env' }), 'sk-aa')
  assert.equal(resolveAaKey({ apiKey: '', apiKeyRef: 'AA_API_KEY' }, { AA_API_KEY: 'sk-env' }), 'sk-env')
  assert.equal(resolveAaKey({ apiKeyRef: 'MISSING' }, {}), '')
  assert.equal(resolveAaKey({}, undefined), '')
})

test('the AA cache round-trips and reports staleness', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenlens-aa-'))
  const file = defaultAaCacheFile(dir)
  try {
    assert.equal(loadAaCache(file), null)
    const document = {
      version: 1,
      fetchedAt: Date.UTC(2026, 10, 14),
      indexVersion: '5.0.1',
      models: [{ id: 'a', name: 'A', slug: 'a', score: 50 }],
    }
    assert.equal(saveAaCache(file, document), true)
    const loaded = loadAaCache(file)
    assert.equal(loaded.models[0].score, 50)
    const fresh = aaStatus(loaded, { now: Date.UTC(2026, 10, 14, 12) })
    assert.equal(fresh.available, true)
    assert.equal(fresh.stale, false)
    const old = aaStatus(loaded, { now: Date.UTC(2026, 10, 16) })
    assert.equal(old.stale, true)
    const none = aaStatus(null)
    assert.equal(none.available, false)
    assert.equal(none.error, 'not-fetched')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fetchAaModels walks pages with the key header and stops at has_more=false', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, key: init.headers['x-api-key'] })
    const page = url.endsWith('page=1')
    return {
      ok: true,
      status: 200,
      json: async () => ({
        intelligence_index_version: '5.0.1',
        pagination: { has_more: page },
        data: [
          {
            id: page ? 'a' : 'b',
            name: page ? 'A' : 'B',
            slug: page ? 'a' : 'b',
            evaluations: { artificial_analysis_intelligence_index: page ? 50 : 60 },
          },
        ],
      }),
    }
  }
  const document = await fetchAaModels({ key: 'sk-aa', fetchImpl, now: 1 })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].key, 'sk-aa')
  assert.match(calls[0].url, /page=1/)
  assert.equal(document.models.length, 2)
  assert.equal(document.indexVersion, '5.0.1')
  assert.equal(document.fetchedAt, 1)
})

test('a direct-fetch network failure falls back to the address race (v1.34.6)', async () => {
  const original = globalThis.fetch
  let directCalls = 0
  globalThis.fetch = async () => {
    directCalls += 1
    throw new Error('The operation was aborted due to timeout')
  }
  try {
    const fallbackCalls = []
    const document = await fetchAaModels({
      key: 'sk-aa',
      now: 5,
      timeoutMs: 50,
      fallbackPage: async ({ url, key }) => {
        fallbackCalls.push({ url, key })
        const page = url.endsWith('page=1')
        return {
          intelligence_index_version: '5.0.1',
          pagination: { has_more: page },
          data: [
            {
              id: page ? 'a' : 'b',
              name: page ? 'A' : 'B',
              slug: page ? 'a' : 'b',
              evaluations: { artificial_analysis_intelligence_index: page ? 50 : 60 },
            },
          ],
        }
      },
    })
    assert.equal(directCalls, 1, 'the direct host is tried once for the whole walk')
    assert.equal(fallbackCalls.length, 2, 'both pages go through the address race')
    assert.equal(fallbackCalls[0].key, 'sk-aa')
    assert.match(fallbackCalls[0].url, /page=1/)
    assert.equal(document.models.length, 2)
  } finally {
    globalThis.fetch = original
  }
})

test('an HTTP error from the direct fetch is not retried via addresses (v1.34.6)', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) })
  try {
    let fallbackCalls = 0
    await assert.rejects(
      () =>
        fetchAaModels({
          key: 'sk-aa',
          now: 5,
          fallbackPage: async () => {
            fallbackCalls += 1
            return {}
          },
        }),
      /aa-401/,
    )
    assert.equal(fallbackCalls, 0, 'a real HTTP answer is the answer')
  } finally {
    globalThis.fetch = original
  }
})

test('createAaBaseline refreshes only when stale and keeps the old snapshot on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenlens-aa-'))
  try {
    let now = Date.UTC(2026, 10, 14)
    let fetches = 0
    const okFetch = async () => {
      fetches += 1
      return {
        ok: true,
        status: 200,
        json: async () => ({
          intelligence_index_version: '5.0.1',
          pagination: { has_more: false },
          data: [{ id: 'a', name: 'A', slug: 'a', evaluations: { artificial_analysis_intelligence_index: 50 } }],
        }),
      }
    }
    const baseline = createAaBaseline({
      file: join(dir, 'aa.json'),
      config: { apiKey: 'sk-aa' },
      env: {},
      now: () => now,
      fetchImpl: okFetch,
    })
    assert.equal(baseline.hasKey(), true)
    assert.equal((await baseline.refreshIfStale()).models.length, 1)
    // Fresh: a second call inside the TTL must not fetch again.
    await baseline.refreshIfStale()
    assert.equal(fetches, 1)
    // Stale + failing network: the previous snapshot survives, error is recorded.
    now += 2 * 24 * 60 * 60 * 1000
    const failing = createAaBaseline({
      file: join(dir, 'aa.json'),
      config: { apiKey: 'sk-aa' },
      env: {},
      now: () => now,
      fetchImpl: async () => {
        throw new Error('aa-429')
      },
    })
    assert.equal(await failing.refreshIfStale(true), null)
    assert.equal(failing.status().available, true)
    assert.equal(failing.status().error, 'aa-429')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createAaBaseline without a key never touches the network', async () => {
  const baseline = createAaBaseline({
    file: join(tmpdir(), 'tokenlens-none.json'),
    config: {},
    env: {},
    fetchImpl: async () => {
      throw new Error('must not fetch')
    },
  })
  assert.equal(baseline.hasKey(), false)
  assert.equal(await baseline.refreshIfStale(true), null)
  assert.equal(baseline.status().available, false)
})

test('MIN_DAYS stays at three scored days', () => {
  assert.equal(MIN_DAYS, 3)
})
