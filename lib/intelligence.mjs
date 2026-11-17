/**
 * Model health ("intelligence") curve — passive signals only (v1.8.0).
 *
 * The card answers one question the token statistics cannot: **is the model I am
 * talking to still behaving like it did?** It deliberately does NOT claim to
 * measure intelligence. Three honest signals, all folded from the local session
 * logs this plugin already parses, are compared against the model's OWN recent
 * baseline:
 *
 *   - decode speed (tok/s)        — a quantized / smaller model is often faster;
 *   - first-token wait (ttft)     — a throttled or swapped route shows up here;
 *   - output tokens per request   — a "lazier" model answers shorter.
 *
 * A public baseline (Artificial Analysis' Intelligence Index) can be attached as
 * a *reference* when the user supplies a free AA key. It describes the model
 * itself, never the user's route, so it is never mixed into the score axis.
 *
 * Everything in this module is pure data work: the caller owns network, disk and
 * configuration. That keeps the scoring testable and the Host free to degrade to
 * an empty card without exceptions.
 */

/** The free-tier AA endpoint (list of language models; 100 requests / 24h). */
export const AA_ENDPOINT = 'https://artificialanalysis.ai/api/v2/language/models/free'

/** Attribution string required by the AA terms whenever its data is shown. */
export const AA_ATTRIBUTION = 'Artificial Analysis'

/** How long a fetched AA snapshot is considered current. */
export const AA_TTL_MS = 24 * 60 * 60 * 1000

/** A day needs this many decoded steps before it can carry a speed score. */
export const MIN_STEPS = 3

/** Below this many scored days the card says "collecting" instead of guessing. */
export const MIN_DAYS = 3

/** Signal weights of the composite health score. `outputPerRequest` dominates:
 *  a model that suddenly answers in one third the tokens is the most visible
 *  regression, and it is the one users describe as "变懒". */
export const WEIGHTS = { outputPerRequest: 0.4, tps: 0.35, ttftSeconds: 0.25 }

/** Level thresholds on the smoothed (last-two-days) score. */
export const LEVEL_WATCH = 85
export const LEVEL_LOW = 70

/** Clamp a number into `[min, max]`. */
export function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

/** Median of the finite numbers in `values` (`null` for an empty list). */
export function median(values) {
  const list = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (list.length === 0) return null
  const middle = Math.floor(list.length / 2)
  return list.length % 2 === 0 ? (list[middle - 1] + list[middle]) / 2 : list[middle]
}

/** Round to one decimal, preserving `null`. */
export function round1(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : null
}

/**
 * A model id as written by a provider, reduced to its comparable core.
 *
 * `deepseek/deepseek-v4.1-flash`, `deepseek-v4.1-flash` and
 * `DeepSeek-V4.1-Flash` all become `deepseek-v4-1-flash`.
 */
export function normalizeModelId(id) {
  const text = String(id ?? '').trim().toLowerCase()
  if (text === '') return ''
  const tail = text.includes('/') ? text.slice(text.lastIndexOf('/') + 1) : text
  return tail.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/**
 * Match one model id against the AA catalog.
 *
 * Exact slug/name matches win; otherwise the longest AA entry whose normalized
 * name is a prefix or suffix of the model id is used, but only when at least two
 * tokens overlap (`v4-1` alone is not a match). Returns `null` rather than a
 * guess: a wrong baseline is worse than none.
 */
export function matchBaseline(modelId, aaModels) {
  const core = normalizeModelId(modelId)
  if (core === '' || !Array.isArray(aaModels)) return null
  const candidates = aaModels
    .filter((entry) => entry !== null && typeof entry === 'object' && Number.isFinite(entry.score))
    .map((entry) => ({
      entry,
      slug: normalizeModelId(entry.slug),
      name: normalizeModelId(entry.name),
    }))
  for (const candidate of candidates) {
    if (candidate.slug === core || candidate.name === core) return pick(candidate.entry)
  }
  let best = null
  let bestScore = 0
  for (const candidate of candidates) {
    for (const key of [candidate.slug, candidate.name]) {
      if (key === '' || key.length < 3) continue
      if (!core.includes(key) && !key.includes(core)) continue
      const shared = key.split('-').filter((token) => token.length > 1 && core.split('-').includes(token)).length
      if (shared < 2) continue
      // Prefer the longest overlap, then the shorter key (a more specific slug
      // must not lose to a longer, vaguer name).
      const rank = shared * 100 - Math.abs(key.length - core.length)
      if (rank > bestScore) {
        best = candidate.entry
        bestScore = rank
      }
    }
  }
  return best === null ? null : pick(best)
}

function pick(entry) {
  return {
    name: typeof entry.name === 'string' ? entry.name : '',
    slug: typeof entry.slug === 'string' ? entry.slug : '',
    score: round1(entry.score),
    indexVersion: typeof entry.indexVersion === 'string' ? entry.indexVersion : '',
  }
}

/**
 * One model's daily passive series.
 *
 * `speed[day] = {output, seconds, ttftSeconds, steps, messages, tokens}` is the
 * Host's per-model fold: `output/seconds` is the decode rate, `ttftSeconds/steps`
 * the average first-token wait, and `tokens/messages` the output per settlement
 * (a day's tool-call turns included, which is what "变懒" shows up in). A day
 * without a positive decode duration is dropped, not given an infinite rate.
 */
export function modelSeries(speed) {
  const days = []
  const source = speed !== null && typeof speed === 'object' ? speed : {}
  for (const day of Object.keys(source).sort()) {
    const slot = source[day]
    if (slot === null || typeof slot !== 'object') continue
    const output = Number.isFinite(slot.output) ? slot.output : 0
    const seconds = Number.isFinite(slot.seconds) ? slot.seconds : 0
    const steps = Number.isFinite(slot.steps) ? slot.steps : 0
    const ttftSeconds = Number.isFinite(slot.ttftSeconds) ? slot.ttftSeconds : 0
    if (seconds <= 0 || output <= 0 || steps <= 0) continue
    const messages = Number.isFinite(slot.messages) ? slot.messages : 0
    const tokens = Number.isFinite(slot.tokens) && slot.tokens > 0 ? slot.tokens : output
    days.push({
      day,
      tps: round1(output / seconds),
      ttftSeconds: round1(ttftSeconds / steps),
      outputPerRequest: messages > 0 ? round1(tokens / messages) : null,
      outputTokens: output,
      steps,
      messages,
    })
  }
  return days
}

/**
 * Score a model's days against its own baseline.
 *
 * The baseline is the median of every *other* day (leave-one-out) so one bad day
 * cannot hide itself, and each metric is capped at 100: beating the baseline is
 * "no evidence of regression", not "smarter than before".
 *
 * Returns `{ days, baseline, summary }`, where every day carries `score`
 * (0..100, or `null` when it has too few samples) and `parts` (per-signal
 * 0..100) for the tooltip.
 */
export function healthOf(series) {
  const days = Array.isArray(series) ? series : []
  const valid = days.filter((day) => Number.isFinite(day.tps) && day.tps > 0 && day.steps >= MIN_STEPS)
  const withRequests = valid.filter((day) => Number.isFinite(day.outputPerRequest) && day.outputPerRequest > 0)
  const baselineOf = (key, list) => median(list.map((day) => day[key]))
  const baseline = {
    tps: baselineOf('tps', valid),
    ttftSeconds: baselineOf('ttftSeconds', valid),
    outputPerRequest: withRequests.length >= MIN_DAYS ? baselineOf('outputPerRequest', withRequests) : null,
  }
  const scored = days.map((day) => {
    if (!Number.isFinite(day.tps) || day.tps <= 0 || day.steps < MIN_STEPS) {
      return { ...day, score: null, parts: null }
    }
    const parts = {}
    if (Number.isFinite(baseline.tps) && baseline.tps > 0) {
      parts.tps = clamp((100 * day.tps) / baseline.tps, 0, 100)
    }
    if (Number.isFinite(baseline.ttftSeconds) && baseline.ttftSeconds > 0 && Number.isFinite(day.ttftSeconds) && day.ttftSeconds > 0) {
      parts.ttftSeconds = clamp((100 * baseline.ttftSeconds) / day.ttftSeconds, 0, 100)
    }
    if (
      Number.isFinite(baseline.outputPerRequest) &&
      baseline.outputPerRequest > 0 &&
      Number.isFinite(day.outputPerRequest) &&
      day.outputPerRequest > 0
    ) {
      parts.outputPerRequest = clamp((100 * day.outputPerRequest) / baseline.outputPerRequest, 0, 100)
    }
    let weight = 0
    let sum = 0
    for (const [key, value] of Object.entries(parts)) {
      weight += WEIGHTS[key] ?? 0
      sum += value * (WEIGHTS[key] ?? 0)
    }
    return {
      ...day,
      parts,
      score: weight > 0 ? Math.round(sum / weight) : null,
    }
  })
  const scoredDays = scored.filter((day) => day.score !== null)
  const summary = {
    level: 'insufficient',
    score: null,
    scoreDay: null,
    delta: null,
    days: scoredDays.length,
    steps: valid.reduce((total, day) => total + day.steps, 0),
    lastDay: scoredDays.length === 0 ? null : scoredDays[scoredDays.length - 1].day,
  }
  if (scoredDays.length >= MIN_DAYS) {
    // v1.17.0: the headline number is the LATEST scored day, so the header and
    // the chart's last point always agree. It used to be the mean of the last
    // two days, which made a jump on the newest day appear only half-applied
    // (header 94 while the card read 99 for today).
    const latest = scoredDays[scoredDays.length - 1]
    const score = latest.score
    const earlier = scoredDays.slice(-8, -1)
    const previous = earlier.length === 0 ? null : Math.round(earlier.reduce((total, day) => total + day.score, 0) / earlier.length)
    summary.score = score
    summary.scoreDay = latest.day
    summary.delta = previous === null ? null : score - previous
    summary.level = score >= LEVEL_WATCH ? 'normal' : score >= LEVEL_LOW ? 'watch' : 'low'
  }
  return { days: scored, baseline, summary }
}

/**
 * Build the card payload from the folded statistics.
 *
 * `models` is the wire model list (`{providerId, modelId, today:{day:{output,messages}}}`)
 * and `modelSpeed` is `{"provider/model": {day: {output, seconds, ttftSeconds, steps}}}`.
 * Only models with at least one speed sample are listed; the list is capped so a
 * long tail of one-off models cannot push the card past its row budget.
 */
export function buildIntelligence(input) {
  const options = input !== null && typeof input === 'object' ? input : {}
  const modelSpeed = options.modelSpeed !== null && typeof options.modelSpeed === 'object' ? options.modelSpeed : {}
  const modelHours =
    options.modelSpeedHours !== null && typeof options.modelSpeedHours === 'object' ? options.modelSpeedHours : {}
  const models = Array.isArray(options.models) ? options.models : []
  const aaModels = Array.isArray(options.aaModels) ? options.aaModels : []
  const maxModels = Number.isSafeInteger(options.maxModels) && options.maxModels > 0 ? options.maxModels : 4
  const dayLimit = Number.isSafeInteger(options.dayLimit) && options.dayLimit > 0 ? options.dayLimit : 30
  const known = new Map()
  for (const model of models) {
    if (model === null || typeof model !== 'object') continue
    if (typeof model.providerId === 'string' && typeof model.modelId === 'string') {
      known.set(`${model.providerId}/${model.modelId}`, model)
    }
  }
  const rows = []
  for (const [key, speed] of Object.entries(modelSpeed)) {
    if (speed === null || typeof speed !== 'object') continue
    const model = known.get(key)
    const slash = key.indexOf('/')
    const providerId = model?.providerId ?? (slash < 0 ? '' : key.slice(0, slash))
    const modelId = model?.modelId ?? (slash < 0 ? key : key.slice(slash + 1))
    const series = modelSeries(speed)
    if (series.length === 0) continue
    const sliced = series.slice(-dayLimit)
    const health = healthOf(sliced)
    // v1.19.0: per-hour scores for the same model, against the SAME baseline, so
    // the hourly drill-down is directly comparable with the daily curve.
    const hourSource = modelHours[key] ?? {}
    const hoursOf = {}
    for (const day of sliced) {
      const slots = hourSource[day.day]
      if (slots === null || slots === undefined || typeof slots !== 'object') continue
      const list = []
      for (const [hour, slot] of Object.entries(slots)) {
        if (!(slot.seconds > 0) || !(slot.output > 0)) continue
        const tps = round1(slot.output / slot.seconds)
        const ttftSeconds = slot.steps > 0 ? round1(slot.ttftSeconds / slot.steps) : null
        const parts = {}
        if (Number.isFinite(health.baseline.tps) && health.baseline.tps > 0) {
          parts.tps = clamp((100 * tps) / health.baseline.tps, 0, 100)
        }
        if (Number.isFinite(health.baseline.ttftSeconds) && health.baseline.ttftSeconds > 0 && ttftSeconds > 0) {
          parts.ttftSeconds = clamp((100 * health.baseline.ttftSeconds) / ttftSeconds, 0, 100)
        }
        let weight = 0
        let sum = 0
        for (const [name, value] of Object.entries(parts)) {
          weight += WEIGHTS[name] ?? 0
          sum += value * (WEIGHTS[name] ?? 0)
        }
        list.push({
          hour: Number(hour),
          tps,
          ttftSeconds,
          steps: slot.steps,
          score: weight > 0 ? Math.round(sum / weight) : null,
          // v1.31.3: the sub-scores (TPS + first token only — an hour has no
          // "output per request"), so the card can show why the score moved.
          parts,
        })
      }
      if (list.length > 0) hoursOf[day.day] = list.sort((a, b) => a.hour - b.hour)
    }
    rows.push({
      hours: hoursOf,
      key,
      providerId,
      modelId,
      label: typeof model?.modelId === 'string' && model.modelId !== '' ? model.modelId : modelId,
      aa: matchBaseline(modelId, aaModels),
      baseline: {
        tps: round1(health.baseline.tps),
        ttftSeconds: round1(health.baseline.ttftSeconds),
        outputPerRequest: round1(health.baseline.outputPerRequest),
      },
      days: health.days.map((day) => ({
        day: day.day,
        score: day.score,
        tps: day.tps,
        ttftSeconds: day.ttftSeconds,
        outputPerRequest: day.outputPerRequest,
        steps: day.steps,
        parts: day.parts,
      })),
      summary: health.summary,
      // Rank: models with a score first, then the most sampled.
      weight: (health.summary.score ?? -1) * 1000 + health.summary.steps,
    })
  }
  rows.sort((a, b) => b.weight - a.weight)
  return {
    version: 1,
    generatedAt: new Date(options.now ?? Date.now()).toISOString(),
    enabled: options.enabled !== false,
    attribution: AA_ATTRIBUTION,
    baseline: options.baseline ?? { available: false, source: AA_ATTRIBUTION, indexVersion: '', fetchedAt: null, error: null },
    rows: rows.slice(0, maxModels).map(({ weight, ...row }) => row),
  }
}

/**
 * Map one AA free-tier model object to the compact baseline shape.
 *
 * The free tier exposes headline indices and median performance; the coding and
 * agentic indices are always `null` now (AA stopped publishing them), so only the
 * composite Intelligence Index is read.
 */
export function aaModelOf(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const score = raw.evaluations?.artificial_analysis_intelligence_index
  if (!Number.isFinite(score)) return null
  return {
    id: typeof raw.id === 'string' ? raw.id : '',
    name: typeof raw.name === 'string' ? raw.name : '',
    slug: typeof raw.slug === 'string' ? raw.slug : '',
    score,
  }
}

/** Normalize one page of the AA free endpoint into `{ models, indexVersion, hasMore }`. */
export function aaPage(payload) {
  const data = Array.isArray(payload?.data) ? payload.data : []
  const models = data.map(aaModelOf).filter((model) => model !== null)
  return {
    models,
    indexVersion:
      typeof payload?.intelligence_index_version === 'string' ? payload.intelligence_index_version : '',
    hasMore: payload?.pagination?.has_more === true,
  }
}
