import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CANARY_ANCHOR_IDS,
  CANARY_ITEMS,
  CANARY_SET_VERSION,
  canaryItemsFor,
  canaryRotationIndex,
  canaryRotationInfo,
  canarySetVersionFor,
  cleanReply,
  firstInteger,
  parseJsonLoose,
  runCanary,
  sameJson,
  scoreRun,
} from '../lib/canary.mjs'

/** The reply a perfect model would give for each item. */
function perfectReply(id) {
  const primes = []
  for (let value = 11; value <= 97; value += 1) {
    if (primes.length >= 20) break
    let prime = true
    for (let divisor = 2; divisor * divisor <= value; divisor += 1) {
      if (value % divisor === 0) {
        prime = false
        break
      }
    }
    if (prime) primes.push(value)
  }
  switch (id) {
    case 'exact-string':
      return 'OK-7742'
    case 'json-shape':
      return '{"ok":true,"n":3,"items":["a","b"]}'
    case 'arithmetic-trap':
      return '8'
    case 'weekday':
      return '星期日'
    case 'code-output':
      return '81'
    case 'caesar':
      return 'defabc'
    case 'long-context-3k':
      return 'PASSKEY-8842'
    case 'long-context-12k':
      return 'PASSKEY-1793'
    case 'stable-sort':
      return 'apple, banana, cherry, date'
    case 'stable-repeat':
      return '7 7 7 7 7 7 7 7 7 7'
    case 'lazy-count':
      return primes.join('\n')
    case 'fingerprint':
      return '{"model":"test-model","cutoff":"2026-01"}'
    default:
      return ''
  }
}

test('every canary item has a stable id, a prompt builder and a grader', () => {
  assert.equal(CANARY_ITEMS.length, 12)
  assert.equal(CANARY_SET_VERSION, 'canary-v1')
  for (const item of CANARY_ITEMS) {
    assert.equal(typeof item.id, 'string')
    assert.equal(typeof item.build(), 'string')
    assert.ok(item.build().length > 20)
    assert.equal(typeof item.grade, 'function')
    assert.ok(item.samples >= 1 && item.samples <= 3)
  }
})

test('a perfect reply passes every item and scores 100', () => {
  const items = CANARY_ITEMS.map((item) => {
    const replies = Array.from({ length: item.samples }, () => perfectReply(item.id))
    const graded = item.grade(replies)
    return { id: item.id, pass: graded.pass }
  })
  assert.deepEqual(
    items.filter((item) => item.pass === false).map((item) => item.id),
    [],
  )
  assert.equal(scoreRun(items), 100)
})

test('a wrong reply fails the item and drags the weighted score down', () => {
  const items = CANARY_ITEMS.map((item) => ({
    id: item.id,
    pass: item.id !== 'long-context-12k',
  }))
  // long-context-12k carries weight 2 of 16.
  assert.equal(scoreRun(items), Math.round((14 / 16) * 100))
  // The fingerprint is recorded but never scored.
  assert.equal(scoreRun([{ id: 'fingerprint', pass: false }]), null)
})

test('graders reject near misses instead of accepting them', () => {
  const byId = Object.fromEntries(CANARY_ITEMS.map((item) => [item.id, item]))
  assert.equal(byId['exact-string'].grade(['OK-7743']).pass, false)
  assert.equal(byId['json-shape'].grade(['{"ok":true,"n":3}']).pass, false)
  assert.equal(byId['arithmetic-trap'].grade(['是 7 颗']).pass, false)
  assert.equal(byId['weekday'].grade(['星期六']).pass, false)
  assert.equal(byId['code-output'].grade(['243']).pass, false)
  assert.equal(byId['caesar'].grade(['defxyz']).pass, false)
  assert.equal(byId['long-context-3k'].grade(['我不知道']).pass, false)
  // Self-consistency demands three identical, correct replies.
  assert.equal(byId['stable-sort'].grade(['apple, banana, cherry, date', 'apple, banana, cherry, date', 'date, cherry, banana, apple']).pass, false)
  assert.equal(byId['stable-sort'].grade(['apple, banana, cherry, date']).pass, false)
  // 20 lines of the same prime are not 20 distinct primes.
  assert.equal(byId['lazy-count'].grade([Array.from({ length: 20 }, () => '11').join('\n')]).pass, false)
  // 40 lines is a counting failure in the other direction.
  assert.equal(byId['lazy-count'].grade([Array.from({ length: 40 }, () => '11').join('\n')]).pass, false)
  assert.equal(byId['fingerprint'].grade(['nope']).pass, false)
})

test('graders accept the shapes a real model actually returns', () => {
  const byId = Object.fromEntries(CANARY_ITEMS.map((item) => [item.id, item]))
  assert.equal(byId['json-shape'].grade(['```json\n{"ok":true,"n":3,"items":["a","b"]}\n```']).pass, true)
  assert.equal(byId['arithmetic-trap'].grade(['答案是 8']).pass, true)
  assert.equal(byId['caesar'].grade(['DEFABC']).pass, true)
  assert.equal(byId['long-context-3k'].grade(['口令是 PASSKEY-8842。']).pass, true)
  assert.equal(byId['fingerprint'].grade(['{"model":"x","cutoff":"2025-12"}']).pass, true)
})

test('reply helpers normalize fences, quotes and JSON spans', () => {
  assert.equal(cleanReply('  "abc"  '), 'abc')
  assert.equal(cleanReply('```text\ndef\n```'), 'def')
  assert.equal(firstInteger('答案是 -12 个'), -12)
  assert.equal(firstInteger('none'), null)
  assert.deepEqual(parseJsonLoose('前言 {"a":1} 后记'), { a: 1 })
  assert.equal(parseJsonLoose('not json'), undefined)
  assert.equal(sameJson({ a: 1, b: [2] }, { b: [2], a: 1 }), true)
  assert.equal(sameJson({ a: 1 }, { a: 1, b: 2 }), false)
})

/** A fake endpoint that answers each prompt with its perfect reply. */
function perfectFetch(calls) {
  return async (url, init) => {
    const body = JSON.parse(init.body)
    const prompt = body.messages[0].content
    calls.push({ url, model: body.model, temperature: body.temperature })
    // The builders are deterministic, so the prompt identifies its item exactly.
    const item = CANARY_ITEMS.find((entry) => prompt === entry.build()) ?? null
    const reply = item === null ? '' : perfectReply(item.id)
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { role: 'assistant', content: reply } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    }
  }
}

test('runCanary walks all items, counts tokens and scores the set', async () => {
  const calls = []
  const run = await runCanary({
    baseURL: 'https://example.test/v1',
    apiKey: 'sk-test',
    model: 'model-x',
    fetchImpl: perfectFetch(calls),
    now: () => 1_700_000_000_000,
  })
  assert.equal(run.setVersion, 'canary-v1')
  assert.equal(run.score, 100)
  assert.equal(run.items.length, 12)
  assert.equal(run.fingerprint, '{"model":"test-model","cutoff":"2026-01"}')
  // 12 items, the two stability items sample three times each.
  assert.equal(calls.length, 16)
  assert.ok(calls.every((call) => call.model === 'model-x' && call.temperature === 0))
  assert.equal(run.tokens, 16 * 15)
  assert.equal(run.startedAt, 1_700_000_000_000)
})

test('runCanary refuses to guess an endpoint', async () => {
  await assert.rejects(() => runCanary({ baseURL: '', apiKey: 'k', model: 'm', fetchImpl: perfectFetch([]) }), /probe-unconfigured/)
})

test('a transport failure aborts the run with the partial items', async () => {
  let count = 0
  const failing = async () => {
    count += 1
    if (count === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'OK-7742' } }], usage: { total_tokens: 5 } }),
      }
    }
    return { ok: false, status: 429, text: async () => 'rate limited' }
  }
  await assert.rejects(
    () => runCanary({ baseURL: 'https://x/v1', apiKey: 'k', model: 'm', fetchImpl: failing }),
    (error) => {
      assert.equal(error.code, 'probe-http-429')
      assert.equal(error.partial.length, 1)
      return true
    },
  )
})

test('the token budget stops the run early instead of overspending', async () => {
  const calls = []
  const run = await runCanary({
    baseURL: 'https://example.test/v1',
    apiKey: 'sk-test',
    model: 'model-x',
    fetchImpl: perfectFetch(calls),
    budgetTokens: 20,
  })
  assert.ok(run.items.length < 12, 'the run stops once the budget is spent')
  assert.equal(run.items[run.items.length - 1].detail, 'budget')
  assert.equal(run.score !== null, true)
})

test('the rotating set is 4 anchors plus 8 seeded items (v1.30.0)', () => {
  const date = new Date('2026-11-05T00:00:00Z')
  const items = canaryItemsFor(date)
  assert.equal(items.length, 12)
  assert.equal(items.filter((item) => CANARY_ANCHOR_IDS.includes(item.id)).length, 4, 'four fixed anchors')
  assert.equal(items.filter((item) => item.id.startsWith('gen-')).length, 8, 'eight generated items')
  for (const item of items) {
    assert.equal(typeof item.build(), 'string')
    assert.ok(item.weight >= 0)
    assert.equal(typeof item.grade, 'function')
  }
})

test('one rotation is stable, the next month is a different set (v1.30.0)', () => {
  const early = canaryItemsFor(new Date('2026-11-01T00:00:00Z'))
  const late = canaryItemsFor(new Date('2026-11-28T00:00:00Z'))
  assert.deepEqual(early.map((item) => item.build()), late.map((item) => item.build()), 'same month, same questions')
  const next = canaryItemsFor(new Date('2026-12-01T00:00:00Z'))
  assert.notDeepEqual(early.map((item) => item.build()), next.map((item) => item.build()), 'new month, new questions')
  assert.notEqual(canarySetVersionFor(new Date('2026-11-10T00:00:00Z')), canarySetVersionFor(new Date('2026-12-10T00:00:00Z')))
  assert.equal(canaryRotationIndex(new Date('2026-11-05T00:00:00Z')), 2026 * 12 + 10, 'months since 1970-01')
})

test('the rotation info names the next switch date (v1.30.0)', () => {
  const info = canaryRotationInfo(new Date('2026-11-05T00:00:00Z'))
  assert.equal(info.version, canarySetVersionFor(new Date('2026-11-05T00:00:00Z')))
  assert.equal(info.nextRotationAt, '2026-12-01T00:00:00.000Z')
})

test('generated items grade their own seed correctly (v1.30.0)', () => {
  const items = canaryItemsFor(new Date('2026-11-05T00:00:00Z'))
  const byId = Object.fromEntries(items.map((item) => [item.id, item]))

  const arithmetic = byId['gen-arithmetic']
  const prompt = arithmetic.build()
  const match = prompt.match(/分别有 (\d+) 颗、3 颗、4 颗。小明每天吃掉 (\d+) 颗，吃了 (\d+) 天后又放进 (\d+) 颗/)
  assert.ok(match, 'the arithmetic prompt keeps its shape')
  const expected = Number(match[1]) + 3 + 4 - Number(match[2]) * Number(match[3]) + Number(match[4])
  assert.equal(arithmetic.grade([String(expected)]).pass, true)
  assert.equal(arithmetic.grade([String(expected + 1)]).pass, false)

  const code = byId['gen-code-output']
  const codeMatch = code.build().match(/let x = (\d+);\nfor \(let i = 0; i < (\d+); i\+\+\) x \*= (\d+);/)
  assert.ok(codeMatch, 'the code prompt keeps its shape')
  const codeExpected = String(Number(codeMatch[1]) * Number(codeMatch[3]) ** Number(codeMatch[2]))
  assert.equal(code.grade([codeExpected]).pass, true)
  assert.equal(code.grade(['0']).pass, false)

  // A rotated run carries its own weights, so scoring needs no global lookup.
  assert.equal(scoreRun(items.slice(0, 4).map((item) => ({ id: item.id, pass: true, weight: item.weight }))), 100)
  assert.equal(scoreRun([{ id: 'gen-unknown', pass: true, weight: 2 }]), 100)
})

test('every rotation unit has its own index, version and boundary (v1.31.6)', () => {
  const at = new Date('2026-11-05T12:34:56.000Z')
  const ms = at.getTime()
  const hourIndex = Math.floor(ms / 3_600_000)
  const dayIndex = Math.floor(ms / 86_400_000)
  const weekIndex = Math.floor(Date.UTC(2026, 10, 2) / (7 * 86_400_000))
  assert.equal(canaryRotationIndex(at, 'hour'), hourIndex)
  assert.equal(canaryRotationIndex(at, 'day'), dayIndex)
  assert.equal(canaryRotationIndex(at, 'week'), weekIndex, 'weeks start on the Monday (UTC)')
  assert.equal(canaryRotationIndex(at, 'month'), 2026 * 12 + 10)
  assert.equal(canaryRotationIndex(at, 'year'), 2026)

  assert.equal(canarySetVersionFor(at, 'hour'), `canary-v2-hour-${hourIndex}`)
  assert.equal(canarySetVersionFor(at, 'day'), `canary-v2-day-${dayIndex}`)
  assert.equal(canarySetVersionFor(at, 'week'), `canary-v2-week-${weekIndex}`)
  assert.equal(canarySetVersionFor(at, 'month'), 'canary-v2-r24322', 'month keeps the historical format')
  assert.equal(canarySetVersionFor(at, 'year'), 'canary-v2-year-2026')
  assert.equal(canarySetVersionFor(at, 'nonsense'), 'canary-v2-r24322', 'unknown units fall back to month')

  assert.equal(canaryRotationInfo(at, 'hour').nextRotationAt, '2026-11-05T13:00:00.000Z')
  assert.equal(canaryRotationInfo(at, 'day').nextRotationAt, '2026-11-06T00:00:00.000Z')
  assert.equal(canaryRotationInfo(at, 'week').nextRotationAt, '2026-11-09T00:00:00.000Z')
  assert.equal(canaryRotationInfo(at, 'month').nextRotationAt, '2026-12-01T00:00:00.000Z')
  assert.equal(canaryRotationInfo(at, 'year').nextRotationAt, '2027-01-01T00:00:00.000Z')
  assert.equal(canaryRotationInfo(at, 'hour').unit, 'hour')
})

test('an hourly rotation re-seeds the generated tasks every hour (v1.31.6)', () => {
  const a = new Date('2026-11-05T12:00:00.000Z')
  const b = new Date('2026-11-05T13:00:00.000Z')
  const itemsA = canaryItemsFor(a, 'hour')
  const itemsB = canaryItemsFor(b, 'hour')
  assert.equal(itemsA.length, 12)
  assert.deepEqual(
    itemsA.map((item) => item.id),
    itemsB.map((item) => item.id),
    'the ids are stable, only the seeded content changes',
  )
  assert.notDeepEqual(itemsA.map((item) => item.build()), itemsB.map((item) => item.build()))
  assert.deepEqual(canaryItemsFor(a, 'hour').map((item) => item.build()), itemsA.map((item) => item.build()), 'deterministic within the hour')
  assert.notDeepEqual(
    canaryItemsFor(a, 'hour').map((item) => item.build()),
    canaryItemsFor(a, 'day').map((item) => item.build()),
    'different units use different seeds',
  )
})

// ---------------------------------------------------------------------------
// v1.33.5: identity evidence collected during a run (served model + tokenizer).
// ---------------------------------------------------------------------------

/** A fake endpoint that reports a model name and a per-prompt token count. */
function identityFetch(reportedModel, promptTokensOf) {
  return async (url, init) => {
    const body = JSON.parse(init.body)
    const prompt = body.messages[0].content
    const item = CANARY_ITEMS.find((entry) => prompt === entry.build()) ?? null
    const reply = item === null ? '' : perfectReply(item.id)
    const promptTokens = promptTokensOf(item === null ? '' : item.id)
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: reportedModel,
        choices: [{ message: { role: 'assistant', content: reply } }],
        usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 },
      }),
    }
  }
}

test('a run records the model the endpoint reported, not the requested one (v1.33.5)', async () => {
  const run = await runCanary({
    baseURL: 'https://example.test/v1',
    apiKey: 'sk-test',
    model: 'requested-name',
    fetchImpl: identityFetch('served-name', () => 10),
  })
  assert.equal(run.model, 'requested-name', 'what we asked for')
  assert.equal(run.servedModel, 'served-name', 'what answered')
})

test('each item carries the prompt token count, the long anchor being the signature (v1.33.5)', async () => {
  const run = await runCanary({
    baseURL: 'https://example.test/v1',
    apiKey: 'sk-test',
    model: 'm',
    // The 3000-token anchor counts differently from a one-line question, exactly
    // like a real endpoint, so the signature is separable from the short items.
    fetchImpl: identityFetch('m', (id) => (id.startsWith('long-context') ? 3100 : 12)),
  })
  const anchor = run.items.find((item) => item.id === 'long-context-3k')
  assert.equal(anchor.promptTokens, 3100)
  const short = run.items.find((item) => item.id === 'caesar')
  assert.equal(short.promptTokens, 12)
})

test('a silent endpoint records no identity instead of inventing one (v1.33.5)', async () => {
  // The older fake reports no model field, so servedModel stays empty; the token
  // count is still 10 everywhere, which is a legitimate per-item value.
  const run = await runCanary({
    baseURL: 'https://example.test/v1',
    apiKey: 'sk-test',
    model: 'm',
    fetchImpl: perfectFetch([]),
  })
  assert.equal(run.servedModel, '')
  assert.equal(run.items.every((item) => item.promptTokens === 10), true)
})
