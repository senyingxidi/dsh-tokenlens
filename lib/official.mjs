/**
 * Official-endpoint comparison (v1.31.1, phase 3 groundwork).
 *
 * The relay and the official endpoint answer the SAME questions; this module
 * turns the two graded runs into the numbers the card shows:
 *
 *  - `agreement`  — weighted share of tasks where both sides landed the same way
 *  - `passDelta`  — relay pass rate minus official pass rate (who is weaker)
 *  - latency delta — a relay that is much FASTER than official is suspicious
 *                    (prompt caching); much slower means a congested downgrade.
 *
 * It does not make requests and does not read keys: it only compares results.
 */

export const OFFICIAL_PAIR_VERSION = 'official-v1'

function weightOf(item) {
  return Number.isFinite(item?.weight) ? item.weight : 1
}

/**
 * Compare two graded runs of the same item set.
 *
 * `relay` / `official`: `{ score, items: [{id, pass, weight}], latencyMs, tokens }`
 */
export function comparePair(relay, official) {
  const relayItems = Array.isArray(relay?.items) ? relay.items : []
  const officialById = new Map(
    (Array.isArray(official?.items) ? official.items : []).map((item) => [item.id, item]),
  )

  let totalWeight = 0
  let agreeWeight = 0
  let relayPassWeight = 0
  let officialPassWeight = 0
  const items = []
  for (const item of relayItems) {
    const other = officialById.get(item.id)
    if (other === undefined) continue
    const weight = weightOf(item)
    totalWeight += weight
    const relayPass = item.pass === true
    const officialPass = other.pass === true
    if (relayPass === officialPass) agreeWeight += weight
    if (relayPass) relayPassWeight += weight
    if (officialPass) officialPassWeight += weight
    items.push({ id: item.id, relayPass, officialPass, same: relayPass === officialPass })
  }

  if (totalWeight === 0) {
    return { status: 'no-data', agreement: null, passDelta: null, items, relayScore: relay?.score ?? null, officialScore: official?.score ?? null }
  }

  const agreement = Math.round((agreeWeight / totalWeight) * 100)
  const passDelta = Math.round(((relayPassWeight - officialPassWeight) / totalWeight) * 100)
  const relayLatency = Number.isFinite(relay?.latencyMs) ? relay.latencyMs : null
  const officialLatency = Number.isFinite(official?.latencyMs) ? official.latencyMs : null
  const latencyDeltaPct =
    relayLatency !== null && officialLatency !== null && officialLatency > 0
      ? Math.round(((relayLatency - officialLatency) / officialLatency) * 100)
      : null

  // Thresholds are deliberately coarse: a single 100% match is not proof, and one
  // bad sample is not "replaced" either. The card shows the trend, not a verdict.
  const status = agreement >= 90 && passDelta >= -5 ? 'match' : agreement >= 70 && passDelta >= -15 ? 'soft' : 'suspect'

  return {
    status,
    agreement,
    passDelta,
    latencyDeltaPct,
    items,
    relayScore: relay?.score ?? null,
    officialScore: official?.score ?? null,
    relayLatencyMs: relayLatency,
    officialLatencyMs: officialLatency,
  }
}

/** The pair record written to disk (one line per comparison). */
export function pairRecord({ at, providerId, modelId, officialProviderId, officialModelId, relay, official }) {
  const comparison = comparePair(relay, official)
  return {
    version: OFFICIAL_PAIR_VERSION,
    at,
    providerId: String(providerId ?? ''),
    modelId: String(modelId ?? ''),
    officialProviderId: String(officialProviderId ?? ''),
    officialModelId: String(officialModelId ?? ''),
    relay: { score: relay?.score ?? null, items: relay?.items ?? [], latencyMs: relay?.latencyMs ?? null, tokens: relay?.tokens ?? 0 },
    official: { score: official?.score ?? null, items: official?.items ?? [], latencyMs: official?.latencyMs ?? null, tokens: official?.tokens ?? 0 },
    comparison,
  }
}
