/**
 * Channel fingerprint (v1.31.0): identify a route WITHOUT spending real tokens.
 *
 * Why: a canary probe costs tokens on every run. When the only question is
 * "is this still the same model behind the same endpoint?", a handful of requests
 * that never complete a generation answers it:
 *
 *  1. `GET /models`      — free; does the route advertise the model at all?
 *  2. an invalid request — free; the error SHAPE leaks the upstream stack
 *                          (`error.type`, message wording, HTTP status).
 *  3. one token          — ~10 tokens; `model`, `system_fingerprint`,
 *                          `usage.prompt_tokens` (the tokenizer signature) and the
 *                          latency of a single-token completion.
 *
 * What it cannot do: prove capability. That still needs the canary probe.
 */

import { opencodeSessionHeaders } from './opencode-session.mjs'

export const FINGERPRINT_VERSION = 'fp-v1'

/** Headers that are stable per upstream but easy to compare. */
const HEADER_KEYS = ['server', 'x-request-id', 'cf-ray', 'x-ratelimit-limit-requests', 'x-ratelimit-limit-tokens']

function shortHeader(value) {
  if (typeof value !== 'string') return ''
  // Request ids are unique per call: keep the PREFIX (the upstream's format).
  return value.length > 48 ? value.slice(0, 48) : value
}

function headerMap(headers) {
  const out = {}
  if (headers === null || headers === undefined || typeof headers.forEach !== 'function') return out
  for (const key of HEADER_KEYS) {
    const value = headers.get(key)
    if (typeof value === 'string' && value !== '') out[key] = shortHeader(value)
  }
  return out
}

async function readJson(response) {
  try {
    return await response.json()
  } catch {
    return null
  }
}

async function readText(response) {
  try {
    return (await response.text()).slice(0, 300)
  } catch {
    return ''
  }
}

function timeoutSignal(ms) {
  return typeof globalThis.AbortSignal?.timeout === 'function' ? globalThis.AbortSignal.timeout(ms) : undefined
}

function errorSignature(status, payload, text) {
  const error = payload !== null && typeof payload === 'object' ? payload.error ?? null : null
  const type = error !== null && typeof error === 'object' ? String(error.type ?? error.code ?? '') : ''
  const message = error !== null && typeof error === 'object' ? String(error.message ?? '') : ''
  const code = error !== null && typeof error === 'object' ? String(error.code ?? '') : ''
  return {
    status,
    code,
    type,
    // Keep the wording's first words: providers differ ("Invalid Request" vs
    // "参数错误" vs Cloudflare's HTML), and that is the fingerprint.
    message: (message || text).replace(/\s+/g, ' ').slice(0, 80),
  }
}

/**
 * Collect one fingerprint. Never throws for HTTP-level failures: a failed call
 * is itself a signal (the error shape), so it is recorded, not raised.
 */
export async function collectFingerprint(options = {}) {
  const baseURL = String(options.baseURL ?? '').replace(/\/+$/, '')
  const apiKey = String(options.apiKey ?? '').trim()
  const model = String(options.model ?? '').trim()
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(3000, options.timeoutMs) : 20_000
  const now = options.now ?? Date.now
  const startedAt = now()
  // v1.34.2: OpenCode Go answers 400 MissingSessionID without this header; DSH
  // adds it for conversations, so our own probes must too.
  const sessionId = `dsh-tokenlens-${Math.random().toString(36).slice(2, 10)}`
  const auth = { authorization: `Bearer ${apiKey}`, ...opencodeSessionHeaders(baseURL, sessionId) }

  const result = {
    version: FINGERPRINT_VERSION,
    at: new Date(startedAt).toISOString(),
    providerId: String(options.providerId ?? ''),
    modelId: model,
    models: null,
    errorShape: null,
    oneToken: null,
    latencyMs: null,
    costTokens: 0,
    errors: [],
  }

  // 1. Model list — free, and it must answer for a usable route.
  try {
    const response = await fetchImpl(`${baseURL}/models`, {
      method: 'GET',
      headers: auth,
      signal: timeoutSignal(timeoutMs),
    })
    const payload = await readJson(response)
    const ids = Array.isArray(payload?.data)
      ? payload.data.map((entry) => String(entry?.id ?? '')).filter((id) => id !== '')
      : []
    result.models = {
      ok: response.ok === true,
      status: response.status,
      headers: headerMap(response.headers),
      ids: ids.slice(0, 8),
      hasModel: model === '' ? null : ids.includes(model),
      error: response.ok === true ? null : errorSignature(response.status, payload, ''),
    }
  } catch (error) {
    result.models = { ok: false, status: 0, headers: {}, ids: [], hasModel: null, error: { status: 0, code: '', type: '', message: String(error?.message ?? 'network').slice(0, 80) } }
    result.errors.push('models')
  }

  // 2. Invalid request — free, and its shape names the upstream.
  try {
    const response = await fetchImpl(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [] }),
      signal: timeoutSignal(timeoutMs),
    })
    const payload = await readJson(response)
    const text = payload === null ? await readText(response) : ''
    result.errorShape = errorSignature(response.status, payload, text)
  } catch (error) {
    result.errorShape = { status: 0, code: '', type: '', message: String(error?.message ?? 'network').slice(0, 80) }
    result.errors.push('error-shape')
  }

  // 3. One token — the only call that can cost anything (a few tokens).
  const oneStarted = now()
  try {
    const response = await fetchImpl(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: '1' }],
        max_tokens: 1,
        temperature: 0,
        stream: false,
      }),
      signal: timeoutSignal(timeoutMs),
    })
    const payload = await readJson(response)
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null
    const usage = payload?.usage ?? null
    result.oneToken = {
      ok: response.ok === true,
      status: response.status,
      headers: headerMap(response.headers),
      model: typeof payload?.model === 'string' ? payload.model : '',
      systemFingerprint: typeof payload?.system_fingerprint === 'string' ? payload.system_fingerprint : '',
      promptTokens: Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : null,
      completionTokens: Number.isFinite(usage?.completion_tokens) ? usage.completion_tokens : null,
      finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : '',
      latencyMs: now() - oneStarted,
      error: response.ok === true ? null : errorSignature(response.status, payload, ''),
    }
    result.costTokens =
      (Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : 0) +
      (Number.isFinite(usage?.completion_tokens) ? usage.completion_tokens : 0)
  } catch (error) {
    result.oneToken = { ok: false, status: 0, headers: {}, model: '', systemFingerprint: '', promptTokens: null, completionTokens: null, finishReason: '', latencyMs: null, error: { status: 0, code: '', type: '', message: String(error?.message ?? 'network').slice(0, 80) } }
    result.errors.push('one-token')
  }

  result.latencyMs = now() - startedAt
  return result
}

/**
 * Compare a fresh fingerprint with the stored baseline.
 *
 * `status`:
 *  - `unknown` — no baseline yet (the first run BECOMES the baseline)
 *  - `match`   — every comparable field agrees
 *  - `drift`   — at least one field changed (`changes` names them)
 */
export function compareFingerprint(current, baseline) {
  if (baseline === null || baseline === undefined || typeof baseline !== 'object') {
    return { status: 'unknown', changes: [] }
  }
  const changes = []
  const push = (key, from, to) => changes.push({ key, from: String(from ?? ''), to: String(to ?? '') })

  const currentOne = current?.oneToken ?? {}
  const baseOne = baseline.oneToken ?? {}
  if (currentOne.ok === true && baseOne.ok === true) {
    if (baseOne.model !== '' && currentOne.model !== '' && baseOne.model !== currentOne.model) {
      push('model', baseOne.model, currentOne.model)
    }
    if (
      baseOne.systemFingerprint !== '' &&
      currentOne.systemFingerprint !== '' &&
      baseOne.systemFingerprint !== currentOne.systemFingerprint
    ) {
      push('system_fingerprint', baseOne.systemFingerprint, currentOne.systemFingerprint)
    }
    if (baseOne.promptTokens !== null && currentOne.promptTokens !== null && baseOne.promptTokens !== currentOne.promptTokens) {
      // Same prompt, different tokenizer count → a different model family.
      push('tokenizer', baseOne.promptTokens, currentOne.promptTokens)
    }
    // v1.31.9: `x-request-id` is a random per-call value and `server` can vary
    // between CDN edges — comparing them produced "指纹变化" on almost every run
    // with no real difference. They stay in the stored payload for inspection,
    // but only the identity-bearing fields below may declare drift.
    if (baseOne.ok === true && currentOne.ok !== true) push('one-token', 'ok', currentOne.error?.status ?? 'failed')
  }
  if (baseline.models?.ok === true && current?.models?.ok !== true) push('models', 'ok', current?.models?.error?.status ?? 'failed')
  const baseHas = baseline.models?.hasModel
  const currentHas = current?.models?.hasModel
  if (baseHas === true && currentHas === false) push('model-listed', 'present', 'missing')

  return { status: changes.length === 0 ? 'match' : 'drift', changes }
}
