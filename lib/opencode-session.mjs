/**
 * OpenCode's per-request routing header (v1.34.2).
 *
 * OpenCode Go rejects a completion without `x-opencode-session`:
 *
 *   400 { "type": "MissingSessionID",
 *         "message": "Request is missing x-opencode-session and cannot be routed
 *                     efficiently. ..." }
 *
 * DSH itself adds the header on every OpenCode call, so a conversation works
 * while our probes (which build their own requests) failed with an opaque
 * `probe-http-400`. The value only needs to be stable per conversation for
 * routing affinity, so each probe run sends one id.
 */

export const OPENCODE_SESSION_HEADER = 'x-opencode-session'

/** Whether a base URL points at an OpenCode inference endpoint. */
export function isOpenCodeEndpoint(baseURL) {
  try {
    const url = new URL(String(baseURL ?? ''))
    return /(^|\.)opencode\.ai$/i.test(url.hostname)
  } catch {
    return false
  }
}

/**
 * The extra headers an OpenCode endpoint needs, or `{}` for everyone else.
 *
 * `sessionId` is optional: a caller that probes several times in one run should
 * reuse one value so the upstream can route those requests together.
 */
export function opencodeSessionHeaders(baseURL, sessionId) {
  if (!isOpenCodeEndpoint(baseURL)) return {}
  const id = typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : 'dsh-tokenlens'
  return { [OPENCODE_SESSION_HEADER]: id }
}
