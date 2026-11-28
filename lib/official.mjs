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
 * The item with the LONGEST prompt, i.e. the most sensitive tokenizer probe.
 *
 * Both endpoints send the same prompt, so a differing `prompt_tokens` on the same
 * text is a tokenizer difference — the cheapest hard evidence that the two sides
 * are not the same model family (v1.33.5).
 */
function tokenizerAnchor(run) {
  const items = Array.isArray(run?.items) ? run.items : []
  let best = null
  for (const item of items) {
    if (!Number.isFinite(item?.promptTokens) || item.promptTokens <= 0) continue
    if (best === null || item.promptTokens > best.promptTokens) best = item
  }
  return best
}

/** The identity evidence one run carries: served model name + tokenizer anchor. */
function identityOf(run) {
  const anchor = tokenizerAnchor(run)
  const served = typeof run?.servedModel === 'string' && run.servedModel !== '' ? run.servedModel : ''
  return {
    servedModel: served,
    anchorId: anchor === null ? '' : String(anchor.id ?? ''),
    promptTokens: anchor === null ? null : anchor.promptTokens,
  }
}

/**
 * Side-by-side identity comparison of the two runs (v1.33.5).
 *
 * Unlike the channel fingerprint — which compares ONE route against its own past
 * baseline — this compares relay and official at the SAME instant on the SAME
 * prompts, so it answers "are these two really the same model?" rather than "has
 * this route changed since yesterday?". `null` means "cannot tell".
 */
function compareIdentity(relay, official) {
  const left = identityOf(relay)
  const right = identityOf(official)
  return {
    relayModel: left.servedModel,
    officialModel: right.servedModel,
    modelSame:
      left.servedModel !== '' && right.servedModel !== ''
        ? left.servedModel === right.servedModel
        : null,
    anchorId: left.anchorId !== '' ? left.anchorId : right.anchorId,
    relayPromptTokens: left.promptTokens,
    officialPromptTokens: right.promptTokens,
    tokenizerSame:
      left.promptTokens !== null && right.promptTokens !== null
        ? left.promptTokens === right.promptTokens
        : null,
  }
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
    return {
      status: 'no-data',
      agreement: null,
      passDelta: null,
      items,
      relayScore: relay?.score ?? null,
      officialScore: official?.score ?? null,
      identity: compareIdentity(relay, official),
    }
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
    // v1.33.5: the横向 half of the cross-check (the fingerprint is the纵向 one).
    identity: compareIdentity(relay, official),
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
    // v1.33.5: `model` is what the endpoint REPORTED (not what we asked for), so
    // the card can name the served model instead of echoing the configuration.
    relay: {
      score: relay?.score ?? null,
      items: relay?.items ?? [],
      latencyMs: relay?.latencyMs ?? null,
      tokens: relay?.tokens ?? 0,
      model: String(relay?.servedModel ?? relay?.model ?? ''),
    },
    official: {
      score: official?.score ?? null,
      items: official?.items ?? [],
      latencyMs: official?.latencyMs ?? null,
      tokens: official?.tokens ?? 0,
      model: String(official?.servedModel ?? official?.model ?? ''),
    },
    comparison,
  }
}
