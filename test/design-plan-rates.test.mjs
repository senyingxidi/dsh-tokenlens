/**
 * Live Design Plan multiplier sync tests (v1.35.0).
 *
 * The official model-credits page marks some Coding Plan multipliers as
 * limited-time rates (DeepSeek V4.1 Flash 1214 was 0.42x on 2026-12-31 and can
 * return to 0.5x when the promotion ends). These tests pin the parser (visible
 * rows only), the persisted cache and the fetch wrapper so the plugin follows
 * the page instead of a hard-coded promotion rate.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  DESIGN_PLAN_RATES_TTL_MS,
  DESIGN_PLAN_RATES_URL,
  DESIGN_PLAN_RATES_VERSION,
  defaultDesignPlanRatesFile,
  designPlanRatesAreFresh,
  fetchDesignPlanRates,
  loadDesignPlanRates,
  parseDesignPlanRates,
  saveDesignPlanRates,
} from '../lib/design-plan-rates.mjs'

/** A trimmed copy of the official table's structure (zh model-credits page). */
function ratesPage(rate1214 = '0.42×', { broken = false } = {}) {
  if (broken) return '<!doctype html><html><body>temporarily unavailable</body></html>'
  return [
    '<!doctype html><html><body>',
    '<div class="multiplier-details" data-model-multipliers data-tier="go">',
    '<h3>Coding Plan 模型与额度扣除倍率</h3>',
    '<table><tbody>',
    // Hidden valley-price row: must never override the current rate.
    '<tr class="multiplier-valley-row" hidden data-deepseek-valley-multiplier-row>',
    '<th>DeepSeek V4.1 Flash 限时谷价</th>',
    '<td><span class="multiplier-value">0.21×</span></td></tr>',
    `<tr><th>DeepSeek V4.1 Flash 1214</th><td><span class="multiplier-value">${rate1214}</span></td></tr>`,
    // Eco row is tier-dependent and not modelled by the plugin — skip it.
    '<tr data-eco-multiplier-row data-eco-tiers="go,plus,pro,max">',
    '<th>DeepSeek V4.1 Flash Eco</th>',
    '<td><span class="multiplier-value" data-go-rate="0.27×" data-plus-rate="0.27×">0.27×</span></td></tr>',
    '<tr><th>MiMo V2.6 Flash</th><td><span class="multiplier-value">4×</span></td></tr>',
    '<tr><th>Claude Haiku 5.5</th><td><span class="multiplier-value">4×</span></td></tr>',
    '<tr><th>GPT-6 Luna</th><td><span class="multiplier-value">4×</span></td></tr>',
    '<tr><th>DeepSeek V4 Pro</th><td><span class="multiplier-value">1×</span></td></tr>',
    '<tr><th>MiniMax M3.1 Flash</th><td><span class="multiplier-value">1×</span></td></tr>',
    '<tr><th>Some New Model</th><td><span class="multiplier-value">2×</span></td></tr>',
    '</tbody></table></div></body></html>',
  ].join('\n')
}

test('the parser reads visible multipliers and maps labels to bundled ids (v1.35.0)', () => {
  const parsed = parseDesignPlanRates(ratesPage('0.42×'))
  assert.ok(parsed)
  assert.equal(parsed.rates['deepseek-v4.1-flash-1214'], 0.42)
  assert.equal(parsed.rates['mimo-v2.6-flash'], 4)
  assert.equal(parsed.rates['claude-haiku-5.5'], 4)
  assert.equal(parsed.rates['gpt-6-luna'], 4)
  assert.equal(parsed.rates['deepseek-v4-pro'], 1)
  assert.equal(parsed.rates['minimax-m3.1-flash'], 1)
  // Hidden promotional row and tier-specific Eco row must not leak in.
  assert.equal('deepseek-v4.1-flash' in parsed.rates, false, 'hidden valley row is ignored')
  assert.equal('deepseek-v4.1-flash-eco' in parsed.rates, false, 'Eco row is tier-specific and skipped')
  assert.equal('some-new-model' in parsed.rates, false)
  assert.deepEqual(parsed.unmatched, ['Some New Model'])
})

test('when the promotion ends and the page says 0.5x, the parser reports 0.5 (v1.35.0)', () => {
  // The same label with the reverted rate — the exact scenario the user asked
  // about. No table change is needed for this to take effect.
  const parsed = parseDesignPlanRates(ratesPage('0.5×'))
  assert.equal(parsed.rates['deepseek-v4.1-flash-1214'], 0.5)
})

test('unrecognised or empty pages parse to null instead of inventing rates', () => {
  assert.equal(parseDesignPlanRates(''), null)
  assert.equal(parseDesignPlanRates(null), null)
  assert.equal(parseDesignPlanRates('<html><body>no table here</body></html>'), null)
  assert.equal(parseDesignPlanRates(ratesPage('0.42×', { broken: true })), null)
  const noValueRow = '<div data-model-multipliers><table><tbody><tr><th>DeepSeek V4.1 Flash 1214</th></tr></tbody></table></div>'
  assert.equal(parseDesignPlanRates(noValueRow), null)
})

test('fetchDesignPlanRates reads the page, stamps fetchedAt and rejects non-2xx (v1.35.0)', async () => {
  const now = Date.parse('2026-12-31T15:30:00.000Z')
  const seen = []
  const doc = await fetchDesignPlanRates(DESIGN_PLAN_RATES_URL, {
    now,
    fetch: async (url, init) => {
      seen.push({ url, method: init?.method, accept: init?.headers?.accept })
      return new Response(ratesPage('0.5×'), { status: 200, headers: { 'content-type': 'text/html' } })
    },
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, DESIGN_PLAN_RATES_URL)
  assert.equal(seen[0].method, 'GET')
  assert.equal(seen[0].accept, 'text/html')
  assert.equal(doc.version, DESIGN_PLAN_RATES_VERSION)
  assert.equal(doc.fetchedAt, '2026-12-31T15:30:00.000Z')
  assert.equal(doc.sourceUrl, DESIGN_PLAN_RATES_URL)
  assert.equal(doc.rates['deepseek-v4.1-flash-1214'], 0.5)

  await assert.rejects(
    () => fetchDesignPlanRates(DESIGN_PLAN_RATES_URL, { fetch: async () => new Response('down', { status: 503 }) }),
    /HTTP 503/,
  )
  await assert.rejects(
    () => fetchDesignPlanRates(DESIGN_PLAN_RATES_URL, { fetch: async () => new Response(ratesPage('0.42×', { broken: true })) }),
    /no recognised multiplier rows/,
  )
})

test('the rate cache is the default file, round-trips and drops unknown or invalid entries (v1.35.0)', async (t) => {
  assert.equal(
    defaultDesignPlanRatesFile('C:\\users\\x\\.dsh'),
    join('C:\\users\\x\\.dsh', 'dsh-tokenlens', 'design-plan-rates.json'),
  )
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-rates-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'design-plan-rates.json')
  const saved = saveDesignPlanRates(file, {
    fetchedAt: '2026-12-31T15:30:00.000Z',
    sourceUrl: DESIGN_PLAN_RATES_URL,
    rates: { 'deepseek-v4.1-flash-1214': 0.5, 'mimo-v2.6-flash': 4 },
  })
  assert.equal(saved.version, DESIGN_PLAN_RATES_VERSION)
  const raw = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(raw.rates['deepseek-v4.1-flash-1214'], 0.5)
  // Numbers and timestamps only: no HTML, no credentials.
  assert.deepEqual(Object.keys(raw).sort(), ['fetchedAt', 'rates', 'sourceUrl', 'version'])
  const loaded = loadDesignPlanRates(file)
  assert.deepEqual(loaded.rates, { 'deepseek-v4.1-flash-1214': 0.5, 'mimo-v2.6-flash': 4 })
  assert.equal(loaded.fetchedAt, '2026-12-31T15:30:00.000Z')

  // Malformed / wrong-version / missing files fall back to null.
  assert.equal(loadDesignPlanRates(join(dir, 'missing.json')), null)
  saveDesignPlanRates(file, { fetchedAt: 'not-a-date', rates: { 'deepseek-v4.1-flash-1214': 0.5 } })
  // saveDesignPlanRates keeps a bad date as given; load must reject it.
  assert.equal(loadDesignPlanRates(file), null)
  saveDesignPlanRates(file, { fetchedAt: '2026-12-31T15:30:00.000Z', rates: { 'unknown-model': 1, 'gpt-6-luna': 0, 'mimo-v2.6-flash': 4 } })
  assert.deepEqual(loadDesignPlanRates(file).rates, { 'mimo-v2.6-flash': 4 })
})

test('freshness follows the TTL, with a six-hour default (v1.35.0)', () => {
  const doc = { fetchedAt: '2026-12-31T15:00:00.000Z' }
  const at = Date.parse('2026-12-31T15:00:00.000Z')
  assert.equal(DESIGN_PLAN_RATES_TTL_MS, 6 * 60 * 60 * 1000)
  assert.equal(designPlanRatesAreFresh(doc, at + 1000), true)
  assert.equal(designPlanRatesAreFresh(doc, at + DESIGN_PLAN_RATES_TTL_MS - 1), true)
  assert.equal(designPlanRatesAreFresh(doc, at + DESIGN_PLAN_RATES_TTL_MS), false)
  assert.equal(designPlanRatesAreFresh(doc, at + 10, 0), false, 'a zero TTL forces a refresh')
  assert.equal(designPlanRatesAreFresh(null, at), false)
})
