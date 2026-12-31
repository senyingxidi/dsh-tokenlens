/**
 * Host-half tests.
 *
 * Three layers, matching the package:
 *   - lib/go-usage.mjs   — pure normalization of the upstream payload;
 *   - lib/key-source.mjs — credential discovery order;
 *   - index.js           — the Cordis plugin, driven through a stub context and
 *                          the same `POST /api/tokenlens` exchange the
 *                          browser half performs.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { apply, BRIDGE, normalize, PLUGIN_VERSION, TOOL_ACTIONS } from '../index.js'
import { redactPath } from '../lib/redact.mjs'
import {
  asCacheHit,
  asStaleCache,
  buildSnapshot,
  classifyStatus,
  errorToWire,
  isFresh,
  normalizePercent,
  parseUsagePayload,
  UsageError,
  usageUrl,
} from '../lib/go-usage.mjs'
import {
  dshHomeOf,
  opencodeAuthCandidates,
  parseCredentialRefs,
  parseOpencodeAuth,
  resolveApiKey,
} from '../lib/key-source.mjs'

const NOW = Date.parse('2026-10-25T09:03:00.000Z')

/** The payload the live endpoint returned on 2026-10-25 (documented shape). */
const LIVE_PAYLOAD = {
  usage: {
    rolling: { status: 'ok', percent: 2, resetsAt: '2026-10-25T11:31:25.000Z' },
    weekly: { status: 'ok', percent: 21, resetsAt: '2026-10-26T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 30, resetsAt: '2026-11-09T14:08:58.000Z' },
  },
}

// ---- lib/go-usage.mjs ------------------------------------------------------

test('normalizePercent clamps and rejects non-numbers', () => {
  assert.equal(normalizePercent(2), 2)
  assert.equal(normalizePercent('21.5'), 21.5)
  assert.equal(normalizePercent(140), 100)
  assert.equal(normalizePercent(-3), 0)
  assert.equal(normalizePercent(Number.NaN), null)
  assert.equal(normalizePercent('abc'), null)
  assert.equal(normalizePercent(undefined), null)
})

test('parseUsagePayload normalizes the three windows in display order', () => {
  const windows = parseUsagePayload(LIVE_PAYLOAD, NOW)
  assert.deepEqual(Object.keys(windows), ['rolling', 'weekly', 'monthly'])
  assert.equal(windows.rolling.percent, 2)
  assert.equal(windows.rolling.status, 'ok')
  assert.equal(windows.rolling.resetsAt, '2026-10-25T11:31:25.000Z')
  assert.equal(windows.rolling.remainingMs, Date.parse('2026-10-25T11:31:25.000Z') - NOW)
  assert.equal(windows.monthly.percent, 30)
})

test('parseUsagePayload keeps a missing window as an explicit gap', () => {
  const windows = parseUsagePayload({ usage: { rolling: { percent: 5, resetsAt: null } } }, NOW)
  assert.equal(windows.rolling.percent, 5)
  assert.equal(windows.weekly.percent, null)
  assert.equal(windows.weekly.resetsAt, null)
  assert.equal(windows.weekly.remainingMs, null)
})

test('parseUsagePayload refuses bodies without usage windows', () => {
  assert.throws(() => parseUsagePayload({}, NOW), (error) => error instanceof UsageError && error.code === 'parse')
  assert.throws(() => parseUsagePayload({ usage: {} }, NOW), (error) => error.code === 'parse')
  assert.throws(() => parseUsagePayload(null, NOW), (error) => error.code === 'parse')
})

test('parseUsagePayload clamps an out-of-range percent and tolerates a bad timestamp', () => {
  const windows = parseUsagePayload({ usage: { rolling: { percent: 150, status: 7, resetsAt: 'not a date' } } }, NOW)
  assert.equal(windows.rolling.percent, 100)
  assert.equal(windows.rolling.status, 'unknown')
  assert.equal(windows.rolling.resetsAt, null)
})

test('buildSnapshot / asCacheHit / asStaleCache follow the wire contract', () => {
  const windows = parseUsagePayload(LIVE_PAYLOAD, NOW)
  const snapshot = buildSnapshot({
    provider: { id: 'opencode-go', label: 'OpenCode', kind: 'windows' },
    windows,
    fetchedAtMs: NOW,
    now: NOW + 500,
    latencyMs: 87,
    source: 'api',
    key: { ref: 'OPENCODE_GO_API_KEY', source: 'credentials' },
  })
  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.version, 4, 'v1.5.0 added the optional designPlan field')
  assert.equal(snapshot.fetchedAt, '2026-10-25T09:03:00.000Z')
  assert.equal(snapshot.ageMs, 500)
  assert.equal(snapshot.latencyMs, 87)
  assert.equal(snapshot.source, 'api')
  assert.deepEqual(snapshot.provider, { id: 'opencode-go', label: 'OpenCode', kind: 'windows' })
  assert.equal(snapshot.plan, null)
  assert.equal(snapshot.balance, null)
  assert.equal(snapshot.credits, null)
  assert.equal(snapshot.account, null)
  assert.equal('designPlan' in snapshot, false, 'only a provider with a period estimate carries the field')
  assert.deepEqual(snapshot.key, { ref: 'OPENCODE_GO_API_KEY', source: 'credentials' })

  const hit = asCacheHit(snapshot, NOW + 5000)
  assert.equal(hit.source, 'cache')
  assert.equal(hit.ageMs, 5000)
  assert.equal(hit.latencyMs, null)
  assert.equal(hit.stale, false)

  const stale = asStaleCache(snapshot, NOW + 6000)
  assert.equal(stale.source, 'stale-cache')
  assert.equal(stale.ok, false)
  assert.equal(stale.stale, true)
})

test('isFresh honours the TTL and rejects failed snapshots', () => {
  const snapshot = buildSnapshot({
    windows: parseUsagePayload(LIVE_PAYLOAD, NOW),
    fetchedAtMs: NOW,
    latencyMs: 1,
    source: 'api',
  })
  assert.equal(isFresh(snapshot, NOW + 1000, 20_000), true)
  assert.equal(isFresh(snapshot, NOW + 30_000, 20_000), false)
  assert.equal(isFresh({ ...snapshot, ok: false }, NOW + 1000, 20_000), false)
  assert.equal(isFresh(null, NOW, 20_000), false)
})

test('classifyStatus and errorToWire map failures without secrets', () => {
  assert.deepEqual(classifyStatus(401), { code: 'unauthorized', retryable: false })
  assert.deepEqual(classifyStatus(403), { code: 'forbidden', retryable: false })
  assert.deepEqual(classifyStatus(429), { code: 'rate-limited', retryable: true })
  assert.deepEqual(classifyStatus(503), { code: 'http', retryable: true })
  assert.deepEqual(classifyStatus(418), { code: 'http', retryable: false })

  const wire = errorToWire(new UsageError('unauthorized', 'the usage endpoint answered HTTP 401', { status: 401 }))
  assert.deepEqual(wire, { code: 'unauthorized', message: 'the usage endpoint answered HTTP 401', status: 401, retryable: false })
  assert.equal(errorToWire({ name: 'TimeoutError' }).code, 'timeout')
  assert.equal(errorToWire(new TypeError('fetch failed')).code, 'internal')
})

test('usageUrl joins base and path tolerantly', () => {
  assert.equal(usageUrl('https://opencode.ai', '/inference/go/v1/usage'), 'https://opencode.ai/inference/go/v1/usage')
  assert.equal(usageUrl('https://opencode.ai/', 'inference/go/v1/usage'), 'https://opencode.ai/inference/go/v1/usage')
  assert.throws(() => usageUrl('', '/x'), (error) => error.code === 'disabled')
  assert.throws(() => usageUrl('not a url', '/x'), (error) => error.code === 'parse')
})

// ---- lib/key-source.mjs ----------------------------------------------------

test('parseCredentialRefs reads only the refs mapping', () => {
  const text = [
    'version: 1',
    'records:',
    '  client-connection/browser-session:',
    '    kind: grant',
    'refs:',
    '  DEEPSEEK_API_KEY: sk-123',
    '  OPENCODE_GO_API_KEY: "oc_sk_abc"',
    "  OTHER: 'quoted value'",
    '  COMMENTED: value # trailing comment',
    'settings:',
    '  NOT_A_REF: nope',
  ].join('\n')
  const refs = parseCredentialRefs(text)
  assert.equal(refs.DEEPSEEK_API_KEY, 'sk-123')
  assert.equal(refs.OPENCODE_GO_API_KEY, 'oc_sk_abc')
  assert.equal(refs.OTHER, 'quoted value')
  assert.equal(refs.COMMENTED, 'value')
  assert.equal(refs.NOT_A_REF, undefined)
  const commented = parseCredentialRefs('refs: # credentials\n  DEEPSEEK_API_KEY: sk-xyz')
  assert.equal(commented.DEEPSEEK_API_KEY, 'sk-xyz', 'a comment after refs: keeps the mapping active')
})

test('parseCredentialRefs survives malformed / empty documents', () => {
  assert.deepEqual(parseCredentialRefs(''), {})
  assert.deepEqual(parseCredentialRefs(undefined), {})
  assert.deepEqual(parseCredentialRefs('refs:\n  - broken'), {})
})

test('parseOpencodeAuth prefers the opencode provider entries', () => {
  const doc = JSON.stringify({
    anthropic: { type: 'api', key: 'sk-ant' },
    'opencode-go': { type: 'api', key: 'oc_sk_go' },
    opencode: { type: 'api', key: 'oc_sk_zen' },
  })
  assert.equal(parseOpencodeAuth(doc), 'oc_sk_go')
  assert.equal(parseOpencodeAuth('{"opencode":{"type":"api","key":"oc_sk_x"}}'), 'oc_sk_x')
  assert.equal(parseOpencodeAuth('{"other":{"type":"api","key":"oc_sk_fallback"}}'), 'oc_sk_fallback')
  assert.equal(
    parseOpencodeAuth('{"anthropic":{"type":"api","key":"sk-ant-secret"}}'),
    undefined,
    'a foreign provider key must not be sent to the OpenCode endpoint',
  )
  assert.equal(parseOpencodeAuth('{"openai":{"type":"api","key":"sk-openai-secret"}}'), undefined)
  assert.equal(parseOpencodeAuth('{"oauth":{"type":"oauth","access":"a"}}'), undefined)
  assert.equal(parseOpencodeAuth('not json'), undefined)
  assert.equal(parseOpencodeAuth('[]'), undefined)
})

test('opencodeAuthCandidates includes the Windows locations first', () => {
  const candidates = opencodeAuthCandidates({
    env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', APPDATA: 'C:\\Users\\u\\AppData\\Roaming' },
    home: 'C:\\Users\\u',
    platform: 'win32',
  })
  assert.equal(candidates[0], join('C:\\Users\\u\\AppData\\Local', 'opencode', 'auth.json'))
  assert.ok(candidates.some((path) => path.endsWith(join('opencode', 'auth.json'))))
  assert.equal(dshHomeOf({ DSH_HOME: 'D:\\dsh-home' }, 'C:\\Users\\u'), 'D:\\dsh-home')
  assert.equal(dshHomeOf({}, 'C:\\Users\\u'), join('C:\\Users\\u', '.dsh'))
})

test('resolveApiKey follows config 鈫?credentials 鈫?env 鈫?refs file 鈫?auth.json 鈫?none', async () => {
  const config = { apiKey: '', apiKeyRef: 'OPENCODE_GO_API_KEY' }
  const files = new Map()
  const readFile = async (path) => {
    if (!files.has(path)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return files.get(path)
  }
  const base = { config, env: {}, home: 'C:\\Users\\u', platform: 'win32', readFile }

  // 1. explicit config key
  assert.equal((await resolveApiKey({ ...base, config: { ...config, apiKey: 'oc_sk_literal' } })).source, 'config')

  // 2. credential service
  const credentials = { resolve: async () => ({ value: 'oc_sk_store', source: 'file' }) }
  const fromStore = await resolveApiKey({ ...base, credentials })
  assert.equal(fromStore.value, 'oc_sk_store')
  assert.equal(fromStore.source, 'credentials')

  // 3. environment
  const fromEnv = await resolveApiKey({ ...base, env: { OPENCODE_GO_API_KEY: 'oc_sk_env' } })
  assert.equal(fromEnv.value, 'oc_sk_env')
  assert.equal(fromEnv.source, 'env')

  // 4. $DSH_HOME/.credentials.yaml
  const home = 'C:\\Users\\u'
  const dsh = join(home, '.dsh')
  files.set(join(dsh, '.credentials.yaml'), 'refs:\n  OPENCODE_GO_API_KEY: oc_sk_yaml\n')
  const fromYaml = await resolveApiKey({ ...base, home })
  assert.equal(fromYaml.value, 'oc_sk_yaml')
  assert.equal(fromYaml.source, 'credentials')

  // 5. OpenCode CLI auth.json
  files.clear()
  files.set(
    join('C:\\Users\\u\\AppData\\Local', 'opencode', 'auth.json'),
    JSON.stringify({ opencode: { type: 'api', key: 'oc_sk_cli' } }),
  )
  const fromCli = await resolveApiKey({
    ...base,
    home,
    env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
  })
  assert.equal(fromCli.value, 'oc_sk_cli')
  assert.equal(fromCli.source, 'file')

  // 6. nothing
  files.clear()
  const missing = await resolveApiKey(base)
  assert.equal(missing.value, undefined)
  assert.equal(missing.source, 'none')
})

// ---- plugin integration ----------------------------------------------------

/** A stub Cordis context reproducing only the contract this plugin consumes. */
function harness(t, options = {}) {
  const services = {
    logger: { info() {}, warn() {}, error() {} },
  }
  const handlers = new Map()
  const captured = { route: undefined, tools: [], provided: {}, effects: [] }
  const base = {
    get: (name) => services[name],
    on: (event, handler) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    effect: (fn) => {
      const disposer = fn()
      captured.effects.push(disposer)
      if (typeof disposer === 'function') t.after(() => disposer())
      return disposer
    },
    provide: (name, value) => {
      captured.provided[name] = value
      return () => {}
    },
    inject: (_deps, callback) => {
      callback(ctx)
      return { dispose() {} }
    },
  }
  const ctx = new Proxy(base, {
    get: (target, property) => (property in target ? target[property] : services[property]),
    has: (target, property) => property in target || property in services,
  })
  services.connection = {
    fetch: {
      register: (route) => {
        captured.route = route
        return () => {}
      },
    },
  }
  services.tools = {
    register: (definition) => {
      captured.tools.push(definition)
      return () => {}
    },
  }
  if (options.credentials !== undefined) services.credentials = options.credentials
  if (options.services !== undefined) Object.assign(services, options.services)
  // Isolated provider store by default: the real profile store must never leak
  // into a test, and the v1.3.1 default-on update check must stay offline unless
  // a test explicitly opts in (by providing an existing store file without
  // `updateCheck`). A missing store file is seeded with `updateCheck: false`.
  let storeFile = options.config?.providerStoreFile
  if (typeof storeFile !== 'string' || storeFile === '') {
    const dir = mkdtempSync(join(tmpdir(), 'tokenlens-harness-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    storeFile = join(dir, 'providers.json')
  }
  if (!existsSync(storeFile)) {
    writeFileSync(
      storeFile,
      JSON.stringify({ version: 1, providers: {}, customProviders: {}, settings: { updateCheck: false } }),
      { encoding: 'utf8', mode: 0o600 },
    )
  }
  // Token statistics walk the real session logs, so tests opt in explicitly.
  apply(ctx, { statusFile: '', stats: { enabled: false }, ...options.config, providerStoreFile: storeFile })
  return { ctx, captured, services, base }
}

/** POST one bridge request the way the browser half does. */
async function bridge(captured, body) {
  assert.ok(captured.route, 'the bridge route was registered')
  const response = await captured.route.fetch({ json: async () => body })
  assert.equal(typeof response.status, 'number')
  return { status: response.status, body: await response.json() }
}

/** Replace global fetch for the duration of one test. */
function stubFetch(t, implementation) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return implementation(calls.length, url, init)
  }
  t.after(() => {
    globalThis.fetch = original
  })
  return calls
}

const okCredentials = { resolve: async () => ({ value: 'oc_sk_test', source: 'env' }) }

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('plugin registers a bridge, a tool and the service; hello records the client', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-host-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const statusFile = join(dir, 'status.json')
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { statusFile, minRefreshIntervalMs: 20_000, pollIntervalMs: 0 },
  })
  stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))

  assert.equal(captured.tools.length, 1)
  assert.equal(captured.tools[0].name, 'tokenlens_usage')
  assert.deepEqual(captured.tools[0].parameters.properties.action.enum, TOOL_ACTIONS)
  assert.ok(captured.provided.tokenlens, 'the tokenlens service is provided')
  assert.ok(captured.provided.planUsage, 'the provider-neutral planUsage service is provided')
  assert.equal(captured.route.path, BRIDGE)
  assert.deepEqual(captured.route.methods, ['POST'])

  const hello = await bridge(captured, { action: 'hello', origin: 'dsh-app://app', primitives: 282 })
  assert.equal(hello.status, 200)
  assert.equal(hello.body.ok, true)
  assert.equal(hello.body.plugin, 'dsh-tokenlens')
  assert.equal(hello.body.snapshot.ok, true)
  assert.equal(hello.body.snapshot.windows.rolling.percent, 2)
  assert.deepEqual(hello.body.snapshot.provider, { id: 'opencode-go', label: 'OpenCode', kind: 'windows' })

  const diagnostics = await bridge(captured, { action: 'diagnostics' })
  assert.equal(diagnostics.body.diagnostics.client.origin, 'dsh-app://app')
  assert.equal(diagnostics.body.diagnostics.client.primitives, 282)
  assert.equal(diagnostics.body.diagnostics.providers['opencode-go'].key.ref, 'OPENCODE_GO_API_KEY')

  // The status file write is coalesced (120 ms) so one burst of events is one write.
  await new Promise((resolve) => setTimeout(resolve, 250))
  const status = JSON.parse(await readFile(statusFile, 'utf8'))
  assert.equal(status.plugin, 'dsh-tokenlens')
  assert.equal(status.bridge.registered, true)

  const windows = diagnostics.body.diagnostics.providers['opencode-go'].cache.windows
  assert.equal(windows.weekly.percent, 21)
})

test('snapshot is cached for minRefreshIntervalMs and refresh forces upstream', async (t) => {
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { minRefreshIntervalMs: 60_000, pollIntervalMs: 0 },
  })
  const calls = stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))

  const first = await bridge(captured, { action: 'snapshot' })
  assert.equal(first.body.ok, true)
  assert.equal(first.body.snapshot.source, 'api')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://opencode.ai/inference/go/v1/usage')
  assert.equal(calls[0].init.headers.authorization, 'Bearer oc_sk_test')
  assert.equal(calls[0].init.method, 'GET')

  const second = await bridge(captured, { action: 'snapshot' })
  assert.equal(second.body.snapshot.source, 'cache')
  assert.equal(calls.length, 1, 'a cache hit does not hit the network')

  const refreshed = await bridge(captured, { action: 'refresh' })
  assert.equal(refreshed.body.snapshot.source, 'api')
  assert.equal(calls.length, 2)
})

test('a missing key is a silent missing-key error, not a crash', async (t) => {
  const { captured } = harness(t, {
    credentials: { resolve: async () => undefined },
    // A reference that exists nowhere: the default reference would find this
    // machine's real credential file, which is exactly what the plugin should do.
    config: {
      providers: { 'opencode-go': { apiKeyRef: 'OPENCODE_GO_USAGE_ABSENT_REFERENCE' } },
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
    },
  })
  const calls = stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))

  const result = await bridge(captured, { action: 'snapshot' })
  assert.equal(result.body.ok, false)
  assert.equal(result.body.error.code, 'missing-key')
  assert.equal(result.body.error.retryable, false)
  assert.equal(result.body.snapshot, null)
  assert.equal(calls.length, 0, 'no request is made without a credential')
})

test('upstream failures are classified and keep the previous snapshot as stale', async (t) => {
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0 },
  })
  let mode = 'ok'
  const calls = stubFetch(t, () => {
    if (mode === 'unauthorized') return jsonResponse({ error: 'Unauthorized' }, 401)
    if (mode === 'garbage') return new Response('<html>nope</html>', { status: 200 })
    return jsonResponse(LIVE_PAYLOAD)
  })

  const good = await bridge(captured, { action: 'snapshot' })
  assert.equal(good.body.ok, true)

  mode = 'unauthorized'
  const unauthorized = await bridge(captured, { action: 'refresh' })
  assert.equal(unauthorized.body.ok, false)
  assert.equal(unauthorized.body.error.code, 'unauthorized')
  assert.equal(unauthorized.body.error.status, 401)
  assert.equal(unauthorized.body.snapshot.source, 'stale-cache')
  assert.equal(unauthorized.body.snapshot.stale, true)
  assert.equal(unauthorized.body.snapshot.windows.rolling.percent, 2)

  mode = 'garbage'
  const parse = await bridge(captured, { action: 'refresh' })
  assert.equal(parse.body.error.code, 'parse')
  assert.equal(calls.length, 3)
})

test('an unsafe profile baseURL is rejected before any credential is sent', async (t) => {
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providers: {
        'opencode-go': { baseURL: 'https://user:pass@example.com/usage?api_key=sk-secret' },
      },
    },
  })
  const calls = stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))

  const result = await bridge(captured, { action: 'refresh' })
  assert.equal(result.body.ok, false)
  assert.equal(result.body.error.code, 'parse')
  assert.equal(calls.length, 0, 'no request is made to an unsafe baseURL')
  assert.equal(result.body.error.message.includes('sk-secret'), false)
  assert.equal(result.body.error.message.includes('user:pass'), false)
})

test('custom usage adapters save, resolve and delete through the management bridge', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-custom-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storeFile = join(dir, 'providers.json')
  const { captured } = harness(t, {
    credentials: okCredentials,
    services: {
      llm: { listProviders: () => [{ id: 'my-gw', name: 'My Gateway' }] },
    },
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0, providerStoreFile: storeFile },
  })
  stubFetch(t, () => jsonResponse({ data: { balance: 12.5, granted: 2 } }))

  const def = {
    providerId: 'my-gw',
    label: 'My Gateway',
    kind: 'balance',
    baseURL: 'https://gw.example.com',
    usagePath: '/v1/credits',
    apiKeyRef: 'MY_GATEWAY_API_KEY',
    amountPath: 'data.balance',
    grantedPath: 'data.granted',
  }
  const saved = await bridge(captured, { action: 'customProviderSave', provider: def })
  assert.equal(saved.body.ok, true)
  const custom = saved.body.providers.find((provider) => provider.providerId === 'my-gw')
  assert.ok(custom, 'the custom provider is listed')
  assert.equal(custom.custom, true)
  assert.equal(custom.builtin, false)
  assert.equal(custom.label, 'My Gateway')
  assert.equal(custom.kind, 'balance')
  assert.equal(custom.definition.amountPath, 'data.balance', 'the definition is echoed for edit prefills')
  assert.equal(custom.definition.usagePath, '/v1/credits')
  const route = saved.body.dshProviders.find((entry) => entry.providerId === 'my-gw')
  assert.equal(route.supported, true, 'the DSH route becomes supported once an adapter exists')
  assert.equal(route.usageProviderId, 'my-gw')

  const tested = await bridge(captured, { action: 'providerTest', providerId: 'my-gw' })
  assert.equal(tested.body.ok, true)
  assert.equal(tested.body.snapshot.provider.id, 'my-gw')
  assert.equal(tested.body.snapshot.balance.amount, 12.5)

  const invalid = await bridge(captured, { action: 'customProviderSave', provider: { ...def, amountPath: '' } })
  assert.equal(invalid.status, 500)
  assert.equal(invalid.body.error.code, 'parse')

  const removed = await bridge(captured, { action: 'customProviderDelete', providerId: 'my-gw' })
  assert.equal(removed.body.ok, true)
  assert.equal(removed.body.providers.some((provider) => provider.providerId === 'my-gw'), false)

  const stored = JSON.parse(await readFile(storeFile, 'utf8'))
  assert.deepEqual(stored.customProviders, {}, 'the definition is removed from providers.json')
})

test('only providers saved in DSH model settings count as configured', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-configured-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { captured } = harness(t, {
    credentials: okCredentials,
    services: {
      llm: {
        listProviders: () => [
          { id: 'opencode-go', name: 'OpenCode' },
          { id: 'commandcode', name: 'Command Code' },
          { id: 'deepseek-official', name: 'DeepSeek' },
          { id: 'deepseek-account', name: 'DeepSeek Account' },
          { id: 'codearts', name: 'CodeArts Agent' },
          { id: 'codebuddy', name: 'CodeBuddy' },
        ],
      },
      // Only these llm-pi-ai profiles are actually configured in the settings.
      configEditor: {
        configuration: () => [
          {
            entry: {
              options: {
                id: 'llm-pi-ai',
                name: '@deepseek-ai/dsh-llm-pi-ai',
                config: { providers: { 'opencode-go': {}, commandcode: {}, deepseek: {} } },
              },
            },
          },
        ],
      },
      deepseekAccount: { getBalance: async () => ({ status: 'ready', value: [], bonusWallets: [] }) },
    },
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0, providerStoreFile: join(dir, 'providers.json') },
  })
  const list = await bridge(captured, { action: 'providers' })
  assert.equal(list.body.ok, true)
  const ids = list.body.dshProviders.map((entry) => entry.providerId)
  assert.deepEqual(ids, ['opencode-go', 'commandcode', 'deepseek-official', 'deepseek-account'], 'dynamically registered plugin channels are not configured providers')
  assert.equal(ids.includes('codearts'), false)
  assert.equal(ids.includes('codebuddy'), false)
  const opencode = list.body.dshProviders.find((entry) => entry.providerId === 'opencode-go')
  assert.equal(opencode.supported, true)
})

test('a newly configured DSH provider is auto-mapped and measured without manual setup', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-automap-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const profiles = {
    'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' },
    'my-openrouter': {
      displayName: 'My OpenRouter',
      apiKeyEnv: 'MY_OR_KEY',
      baseURL: 'https://openrouter.ai/api/v1',
      api: 'openai-completions',
    },
  }
  const { captured } = harness(t, {
    credentials: okCredentials,
    services: {
      llm: {
        listProviders: () => [
          { id: 'opencode-go', name: 'OpenCode' },
          { id: 'my-openrouter', name: 'My OpenRouter' },
          { id: 'codearts', name: 'CodeArts Agent' },
        ],
      },
      configEditor: {
        configuration: () => [
          {
            entry: {
              options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: profiles } },
            },
          },
        ],
      },
    },
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0, providerStoreFile: join(dir, 'providers.json') },
  })
  stubFetch(t, () => jsonResponse({ data: { total_credits: 100, total_usage: 25 } }))

  const list = await bridge(captured, { action: 'providers' })
  assert.equal(list.body.ok, true)
  const route = list.body.dshProviders.find((entry) => entry.providerId === 'my-openrouter')
  assert.ok(route, 'the configured route is discovered automatically')
  assert.equal(route.supported, true, 'its usage API is auto-recognised from the model base URL')
  assert.equal(route.autoMapped, true)
  assert.equal(route.adapterId, 'openrouter')
  const virtual = list.body.providers.find((provider) => provider.providerId === 'my-openrouter')
  assert.ok(virtual, 'a virtual provider entry is exposed to the management page')
  assert.equal(virtual.label, 'My OpenRouter')
  assert.equal(virtual.autoMapped, true)
  assert.equal(virtual.dshManaged, true)
  assert.equal(virtual.apiKeyRef, 'MY_OR_KEY', 'the DSH profile credential reference is inherited')

  const tested = await bridge(captured, { action: 'providerTest', providerId: 'my-openrouter' })
  assert.equal(tested.body.ok, true)
  assert.equal(tested.body.snapshot.provider.id, 'my-openrouter')
  assert.ok(tested.body.snapshot.credits !== undefined || tested.body.snapshot.balance !== undefined)

  // Deleting the profile in DSH settings removes it (and its stats) again.
  delete profiles['my-openrouter']
  const afterDelete = await bridge(captured, { action: 'providers' })
  assert.equal(afterDelete.body.ok, true)
  assert.equal(afterDelete.body.dshProviders.some((entry) => entry.providerId === 'my-openrouter'), false)
  assert.equal(afterDelete.body.providers.some((provider) => provider.providerId === 'my-openrouter'), false)
})

test('volcengine Coding Plan quota is read through the signed API', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-volc-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0, providerStoreFile: join(dir, 'providers.json') },
  })
  stubFetch(t, () =>
    jsonResponse({
      Result: {
        QuotaUsage: [
          { Level: 'FIVE_HOUR', Percent: 8, ResetTimestamp: Math.floor(Date.now() / 1000) + 3600 },
          { Level: 'WEEKLY', Percent: 21 },
          { Level: 'MONTHLY', Percent: 33 },
        ],
      },
    }),
  )
  const tested = await bridge(captured, { action: 'providerTest', providerId: 'volcengine' })
  assert.equal(tested.body.ok, true)
  assert.equal(tested.body.snapshot.provider.id, 'volcengine')
  assert.equal(tested.body.snapshot.windows.rolling.percent, 8)
  assert.equal(tested.body.snapshot.windows.weekly.percent, 21)
  assert.equal(tested.body.snapshot.windows.monthly.percent, 33)
  assert.equal(tested.body.snapshot.key.ref, 'VOLCENGINE_ACCESS_KEY_ID')
})

test('OpenDesign quota and wallet are read with the workspace Control Key', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-od-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { captured } = harness(t, {
    credentials: { resolve: async () => ({ value: 'od_control_test', source: 'env' }) },
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providerStoreFile: join(dir, 'providers.json'),
      providers: { 'open-design': { enabled: true, workspaceId: 'ws_test', controlKeyRef: 'OPENDESIGN_CONTROL_KEY' } },
    },
  })
  const calls = stubFetch(t, (call, url) => {
    const text = String(url)
    if (text.includes('/wallet/balance')) {
      return jsonResponse({ billingScopeVersion: 2, workspaceId: 'ws_test', workspaceMemberId: 'member_1', balanceUsd: '12.34' })
    }
    if (text.includes('/billing/summary')) {
      return jsonResponse({ membershipTier: 'go', subscriptionStatus: 'active', balances: { totalAvailableCredits: '15000' } })
    }
    // `billing/funding-check` nests the plan document under `codingPlan`.
    return jsonResponse({
      schemaVersion: 1,
      workspaceId: 'ws_test',
      workspaceMemberId: 'member_1',
      balanceUsd: '12.34',
      funding: 'coding_plan',
      codingPlan: {
        workspaceId: 'ws_test',
        workspaceMemberId: 'member_1',
        eligible: true,
        tier: 'go',
        windows: [
          {
            policyId: 'plan-5h',
            durationSeconds: 18000,
            usedCredits: '250',
            remainingCredits: '750',
            limitCredits: '1000',
            resetsAt: '2026-10-25T11:00:00.000Z',
          },
          {
            policyId: 'plan-7d',
            durationSeconds: 604800,
            usedCredits: '300',
            remainingCredits: '700',
            limitCredits: '1000',
            resetsAt: '2026-11-01T00:00:00.000Z',
          },
        ],
      },
    })
  })
  const tested = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(tested.body.ok, true)
  assert.equal(tested.body.snapshot.provider.id, 'open-design')
  assert.equal(tested.body.snapshot.windows.rolling.percent, 25)
  assert.equal(tested.body.snapshot.windows.weekly.percent, 30)
  assert.equal(tested.body.snapshot.balance.amount, 12.34)
  assert.equal(tested.body.snapshot.balance.currency, 'USD')
  assert.equal(tested.body.snapshot.plan.label, 'GO', 'the billing summary supplies the plan tier')
  assert.equal(tested.body.snapshot.key.ref, 'OPENDESIGN_CONTROL_KEY')
  assert.equal(calls.length, 3, 'wallet + funding-check + summary')
  const walletCall = calls.find((call) => String(call.url).includes('/wallet/balance'))
  assert.equal(walletCall.init.headers.authorization, 'Bearer od_control_test')
  assert.equal(walletCall.init.headers['x-vela-workspace-id'], 'ws_test')
  assert.ok(
    calls.some((call) => /\/api\/v1\/workspaces\/ws_test\/billing\/funding-check$/.test(String(call.url))),
    'the Control-Key-readable quota route is used',
  )
})

test('OpenDesign still reports the wallet when the quota route rejects the Control Key (v1.4.0)', async (t) => {
  // Real-world case: `billing/coding-plan-usage` is served by a cookie-auth
  // console route and answers 401 to a Control Key, while `wallet/balance` and
  // `billing/summary` accept it. The snapshot must degrade, not fail.
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-od-partial-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { captured } = harness(t, {
    credentials: { resolve: async () => ({ value: 'vela_ctrl_test', source: 'config' }) },
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providerStoreFile: join(dir, 'providers.json'),
      providers: { 'open-design': { enabled: true, workspaceId: 'ws_partial', controlKeyRef: 'OPENDESIGN_CONTROL_KEY' } },
    },
  })
  stubFetch(t, (call, url) => {
    const text = String(url)
    if (text.includes('/wallet/balance')) {
      return jsonResponse({
        billingScopeVersion: 2,
        workspaceId: 'ws_partial',
        workspaceMemberId: 'member_9',
        balanceUsd: '1.5000',
      })
    }
    if (text.includes('/billing/summary')) {
      return jsonResponse({ membershipTier: 'go', subscriptionStatus: 'active' })
    }
    return jsonResponse({ error: 'unauthenticated' }, 401)
  })

  const tested = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(tested.body.ok, true, 'a rejected quota route is not a failed read')
  assert.equal(tested.body.snapshot.windows, null, 'no window is fabricated')
  assert.equal(tested.body.snapshot.balance.amount, 1.5)
  assert.equal(tested.body.snapshot.balance.currency, 'USD')
  assert.equal(tested.body.snapshot.plan.label, 'GO')
})

test('OpenDesign tolerates a missing billing summary', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-od-nosummary-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { captured } = harness(t, {
    credentials: { resolve: async () => ({ value: 'vela_ctrl_test', source: 'config' }) },
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providerStoreFile: join(dir, 'providers.json'),
      providers: { 'open-design': { enabled: true, workspaceId: 'ws_nosum', controlKeyRef: 'OPENDESIGN_CONTROL_KEY' } },
    },
  })
  stubFetch(t, (call, url) => {
    const text = String(url)
    if (text.includes('/wallet/balance')) {
      return jsonResponse({
        billingScopeVersion: 2,
        workspaceId: 'ws_nosum',
        workspaceMemberId: 'member_9',
        balanceUsd: '0',
      })
    }
    if (text.includes('/billing/summary')) return jsonResponse({ error: 'internal' }, 500)
    return jsonResponse({ error: 'unauthenticated' }, 401)
  })

  const tested = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(tested.body.ok, true)
  assert.equal(tested.body.snapshot.balance.amount, 0, 'a real zero balance is kept')
  assert.equal(tested.body.snapshot.plan, null, 'no tier is invented without a summary')
})

test('OpenDesign discovers its workspace from the Control Key alone (v1.5.3)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-od-noid-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const previous = process.env.OPENDESIGN_WORKSPACE_ID
  delete process.env.OPENDESIGN_WORKSPACE_ID
  t.after(() => {
    if (previous === undefined) delete process.env.OPENDESIGN_WORKSPACE_ID
    else process.env.OPENDESIGN_WORKSPACE_ID = previous
  })
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providerStoreFile: join(dir, 'providers.json'),
      designPlanLedgerFile: join(dir, 'design-plan-ledger.json'),
      providers: { 'open-design': { enabled: true, workspaceId: '', controlKeyRef: 'OPENDESIGN_CONTROL_KEY' } },
    },
  })
  // The user configured NO workspace id; the key alone identifies ws_auto.
  const calls = stubFetch(t, (call, url) => {
    const text = String(url)
    if (text.endsWith('/api/v1/workspaces/current')) {
      return jsonResponse({ workspaceId: 'ws_auto', workspaceName: 'demo', activeWorkspaceId: 'ws_auto' })
    }
    if (text.includes('/wallet/balance')) {
      return jsonResponse({ billingScopeVersion: 2, workspaceId: 'ws_auto', workspaceMemberId: 'm', balanceUsd: '1.00' })
    }
    if (text.includes('/billing/summary')) return jsonResponse({ membershipTier: 'go' })
    return jsonResponse({
      workspaceId: 'ws_auto',
      workspaceMemberId: 'm',
      eligible: true,
      windows: [
        {
          policyId: 'p',
          durationSeconds: 604800,
          usedCredits: '1000',
          limitCredits: '150000',
          remainingCredits: '149000',
          windowStart: '2026-11-02T09:53:18.000Z',
          resetsAt: '2026-11-09T09:53:18.000Z',
        },
      ],
    })
  })

  const tested = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(tested.body.ok, true, 'a Control Key alone is enough to configure Open Design')
  assert.equal(tested.body.snapshot.balance.amount, 1)
  assert.ok(
    calls.some((call) => String(call.url).endsWith('/api/v1/workspaces/current')),
    'the workspace was discovered, not demanded',
  )
  assert.ok(
    calls.some((call) => String(call.url).includes('/workspaces/ws_auto/wallet/balance')),
    'the discovered workspace scopes every billing read',
  )
})

test('OpenDesign refuses to guess between several visible workspaces (v1.5.3)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-od-multiws-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providerStoreFile: join(dir, 'providers.json'),
      providers: { 'open-design': { enabled: true, workspaceId: '', controlKeyRef: 'OPENDESIGN_CONTROL_KEY' } },
    },
  })
  stubFetch(t, (call, url) => {
    const text = String(url)
    // No "active" workspace, and two candidates: picking one would report
    // another team's usage as this account's.
    if (text.endsWith('/api/v1/workspaces/current')) return jsonResponse({}, 404)
    if (text.endsWith('/api/v1/workspaces')) {
      return jsonResponse({ items: [{ workspaceId: 'ws_a' }, { workspaceId: 'ws_b' }] })
    }
    return jsonResponse({ workspaceId: 'ws_a', eligible: true, windows: [] })
  })
  const tested = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(tested.body.ok, false)
  assert.equal(tested.body.error.code, 'missing-key')
  assert.match(tested.body.error.message, /2 workspaces/)
  // The guidance must name the manual override, since this is the case that needs it.
  assert.match(tested.body.error.message, /工作区 ID|management page/i)
})

test('the management page can set and clear an Open Design workspace id (v1.3.5)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-od-ws-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storeFile = join(dir, 'providers.json')
  const { captured } = harness(t, {
    credentials: { resolve: async () => ({ value: 'od_control_test', source: 'env' }) },
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providerStoreFile: storeFile,
      providers: { 'open-design': { enabled: true, workspaceId: '', controlKeyRef: 'OPENDESIGN_CONTROL_KEY' } },
    },
  })
  const calls = stubFetch(t, (call, url) => {
    const text = String(url)
    if (text.includes('/wallet/balance')) {
      return jsonResponse({ billingScopeVersion: 2, workspaceId: 'ws_new', workspaceMemberId: 'member_1', balanceUsd: '1.00' })
    }
    if (text.includes('/billing/summary')) return jsonResponse({ membershipTier: 'go' })
    if (text.includes('/billing/funding-check')) {
      return jsonResponse({
        schemaVersion: 1,
        workspaceId: 'ws_new',
        workspaceMemberId: 'member_1',
        funding: 'coding_plan',
        codingPlan: {
          workspaceId: 'ws_new',
          workspaceMemberId: 'member_1',
          eligible: true,
          tier: 'go',
          windows: [
            {
              policyId: 'plan-7d',
              durationSeconds: 604800,
              usedCredits: '100',
              remainingCredits: '900',
              limitCredits: '1000',
              resetsAt: '2026-11-01T00:00:00.000Z',
            },
          ],
        },
      })
    }
    return jsonResponse({ error: 'unauthenticated' }, 401)
  })

  // Only the workspace-scoped adapter advertises the field.
  const list = await bridge(captured, { action: 'providers' })
  const openDesign = list.body.providers.find((provider) => provider.providerId === 'open-design')
  assert.equal(openDesign.workspaceId, '')
  assert.equal(
    list.body.providers.filter((provider) => Object.prototype.hasOwnProperty.call(provider, 'workspaceId')).length,
    1,
    'no other provider exposes a workspace id',
  )

  // Saving it persists to the plugin store and the next test read uses it.
  const saved = await bridge(captured, {
    action: 'providerUpdate',
    providerId: 'open-design',
    update: { workspaceId: '  ws_new  ' },
  })
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.providers.find((provider) => provider.providerId === 'open-design').workspaceId, 'ws_new')
  assert.equal(JSON.parse(await readFile(storeFile, 'utf8')).providers['open-design'].workspaceId, 'ws_new')

  const tested = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(tested.body.ok, true)
  assert.equal(tested.body.snapshot.provider.id, 'open-design')
  assert.ok(
    calls.some((call) => /\/workspaces\/ws_new\/billing\/funding-check$/.test(String(call.url))),
    'the quota read now targets the saved workspace',
  )

  // A malformed id is refused before it can reach a URL path.
  const refused = await bridge(captured, {
    action: 'providerUpdate',
    providerId: 'open-design',
    update: { workspaceId: '../other' },
  })
  assert.equal(refused.body.ok, false)
  assert.equal(refused.body.error.code, 'parse')
  assert.equal(JSON.parse(await readFile(storeFile, 'utf8')).providers['open-design'].workspaceId, 'ws_new')

  // An empty string clears the override (the Host then falls back to its env var).
  const cleared = await bridge(captured, {
    action: 'providerUpdate',
    providerId: 'open-design',
    update: { workspaceId: '' },
  })
  assert.equal(cleared.body.ok, true)
  assert.equal(cleared.body.providers.find((provider) => provider.providerId === 'open-design').workspaceId, '')
  assert.equal(JSON.parse(await readFile(storeFile, 'utf8')).providers['open-design'], undefined, 'an empty override is dropped')
})

test('a Control Key saved from the management page is used as the Open Design credential (v1.3.9)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-od-key-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storeFile = join(dir, 'providers.json')
  // No credential service, no env var: the management-page override is the only
  // possible source, which is exactly the "beginner user" path.
  const { captured } = harness(t, {
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providerStoreFile: storeFile,
      providers: { 'open-design': { enabled: true, workspaceId: 'ws_key', controlKeyRef: 'OPENDESIGN_CONTROL_KEY' } },
    },
  })
  const calls = stubFetch(t, (call, url) =>
    String(url).includes('/wallet/balance')
      ? jsonResponse({ billingScopeVersion: 2, workspaceId: 'ws_key', workspaceMemberId: 'member_1', balanceUsd: '2.00' })
      : jsonResponse({
          workspaceId: 'ws_key',
          workspaceMemberId: 'member_1',
          eligible: true,
          windows: [
            {
              policyId: 'plan-5h',
              durationSeconds: 18000,
              usedCredits: '500',
              remainingCredits: '500',
              limitCredits: '1000',
              resetsAt: '2026-11-02T18:00:00.000Z',
            },
          ],
        }),
  )

  // Before saving, the read fails for the missing Control Key.
  const before = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(before.body.ok, false)
  assert.equal(before.body.error.code, 'missing-key')

  const saved = await bridge(captured, {
    action: 'providerUpdate',
    providerId: 'open-design',
    update: { apiKey: '  od_control_from_ui  ' },
  })
  assert.equal(saved.body.ok, true)
  const row = saved.body.providers.find((provider) => provider.providerId === 'open-design')
  assert.equal(row.hasKey, true, 'the management page now reports a stored credential')
  assert.equal(row.keySource, 'config', 'the key comes from the plugin store, not the environment')
  assert.equal(
    JSON.parse(await readFile(storeFile, 'utf8')).providers['open-design'].apiKey,
    'od_control_from_ui',
    'the trimmed key is persisted in the plugin-owned store',
  )
  // The payload must never echo the secret back.
  assert.equal(JSON.stringify(saved.body).includes('od_control_from_ui'), false, 'no secret crosses the wire')

  const after = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(after.body.ok, true)
  assert.equal(after.body.snapshot.windows.rolling.percent, 50)
  const quotaCall = calls[calls.length - 2]
  assert.equal(quotaCall.init.headers.authorization, 'Bearer od_control_from_ui')
  assert.equal(quotaCall.init.headers['x-vela-workspace-id'], 'ws_key')
})

test('the Host accumulates an open-design period estimate in its own ledger (v1.5.0)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-od-ledger-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ledgerFile = join(dir, 'design-plan-ledger.json')
  const periodStart = '2026-11-02T09:53:18.000Z'
  const periodEnd = '2026-12-02T09:53:18.000Z'
  const weekStart = '2026-11-02T09:53:18.000Z'

  // The first read has the plugin observing mid-window, the second shows more
  // usage of the same window instance: the ledger must keep the maximum.
  let used = 30000
  const { captured } = harness(t, {
    credentials: { resolve: async () => ({ value: 'vela_ctrl_test', source: 'config' }) },
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providerStoreFile: join(dir, 'providers.json'),
      designPlanLedgerFile: ledgerFile,
      providers: { 'open-design': { enabled: true, workspaceId: 'ws_ledger', controlKeyRef: 'OPENDESIGN_CONTROL_KEY' } },
    },
  })
  stubFetch(t, (call, url) => {
    const text = String(url)
    if (text.includes('/wallet/balance')) {
      return jsonResponse({
        billingScopeVersion: 2,
        workspaceId: 'ws_ledger',
        workspaceMemberId: 'member_1',
        balanceUsd: '1.00',
      })
    }
    if (text.includes('/billing/summary')) {
      return jsonResponse({
        membershipTier: 'go',
        creditsPerUsd: 10000,
        subscriptionCurrentPeriodStart: periodStart,
        subscriptionCurrentPeriodEnd: periodEnd,
      })
    }
    return jsonResponse({
      schemaVersion: 1,
      workspaceId: 'ws_ledger',
      workspaceMemberId: 'member_1',
      codingPlan: {
        workspaceId: 'ws_ledger',
        eligible: true,
        tier: 'go',
        windows: [
          // The overlapping 5-hour window must not be added to the total.
          {
            policyId: 'p5h',
            durationSeconds: 18000,
            usedCredits: String(used),
            limitCredits: '50000',
            remainingCredits: '1',
            windowStart: weekStart,
            resetsAt: '2026-11-02T14:53:18.000Z',
          },
          {
            policyId: 'p7d',
            durationSeconds: 604800,
            usedCredits: String(used),
            limitCredits: '150000',
            remainingCredits: '1',
            windowStart: weekStart,
            resetsAt: '2026-11-09T09:53:18.000Z',
          },
        ],
      },
    })
  })

  const first = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(first.body.ok, true)
  assert.equal(first.body.snapshot.designPlan.usedCredits, 30000, 'the first observation seeds the period')
  assert.equal(first.body.snapshot.designPlan.estimatedUsd, 3)
  assert.equal(first.body.snapshot.designPlan.windows, 1)
  // v1.34.9: starting at the period start is not enough — this fixture never
  // observes the rest of the period, so it must not claim full coverage.
  assert.equal(first.body.snapshot.designPlan.complete, false)
  assert.ok(first.body.snapshot.designPlan.missingWindows.includes('2026-11-09T09:53:18.000Z'))
  assert.equal(
    JSON.stringify(first.body.snapshot).includes('"p5h"'),
    false,
    'the raw upstream window rows never cross the wire',
  )

  used = 45000
  const second = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(second.body.snapshot.designPlan.usedCredits, 45000, 'the same window instance keeps its maximum')

  // A transient smaller read must not lower the recorded value.
  used = 100
  const third = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(third.body.snapshot.designPlan.usedCredits, 45000)

  const ledger = JSON.parse(await readFile(ledgerFile, 'utf8'))
  assert.equal(ledger.version, 1)
  assert.equal(ledger.periods[periodStart].windows[weekStart].usedCredits, 45000)
  assert.equal(ledger.periods[periodStart].creditsPerUsd, 10000)
  assert.equal(ledger.periods[periodStart].periodEnd, periodEnd)

  // Other providers carry no period estimate at all.
  stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))
  const opencode = await bridge(captured, { action: 'providerTest', providerId: 'opencode-go' })
  assert.equal('designPlan' in opencode.body.snapshot, false)
})

test('a failing ledger write never breaks the usage read', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-od-ledger-fail-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // Point the ledger at a path that cannot be a file (a directory exists there).
  const blocked = join(dir, 'blocked')
  await mkdir(blocked, { recursive: true })
  const { captured } = harness(t, {
    credentials: { resolve: async () => ({ value: 'vela_ctrl_test', source: 'config' }) },
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providerStoreFile: join(dir, 'providers.json'),
      designPlanLedgerFile: blocked,
      providers: { 'open-design': { enabled: true, workspaceId: 'ws_x', controlKeyRef: 'OPENDESIGN_CONTROL_KEY' } },
    },
  })
  stubFetch(t, (call, url) => {
    const text = String(url)
    if (text.includes('/wallet/balance')) {
      return jsonResponse({ billingScopeVersion: 2, workspaceId: 'ws_x', workspaceMemberId: 'm', balanceUsd: '1.00' })
    }
    if (text.includes('/billing/summary')) {
      return jsonResponse({
        membershipTier: 'go',
        creditsPerUsd: 10000,
        subscriptionCurrentPeriodStart: '2026-11-02T09:53:18.000Z',
      })
    }
    return jsonResponse({
      schemaVersion: 1,
      workspaceId: 'ws_x',
      workspaceMemberId: 'm',
      codingPlan: {
        workspaceId: 'ws_x',
        eligible: true,
        windows: [
          {
            policyId: 'p',
            durationSeconds: 604800,
            usedCredits: '1000',
            limitCredits: '150000',
            remainingCredits: '149000',
            windowStart: '2026-11-02T09:53:18.000Z',
            resetsAt: '2026-11-09T09:53:18.000Z',
          },
        ],
      },
    })
  })

  const tested = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(tested.body.ok, true, 'the read still succeeds')
  assert.equal(tested.body.snapshot.balance.amount, 1)
  assert.equal(tested.body.snapshot.designPlan.usedCredits, 1000, 'the in-memory fold still reports the estimate')
})

test('the Host derives the monthly window from the period estimate (v1.5.1)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-od-monthly-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const periodStart = '2026-11-02T09:53:18.000Z'
  const periodEnd = '2026-12-02T09:53:18.000Z'
  const { captured } = harness(t, {
    credentials: { resolve: async () => ({ value: 'vela_ctrl_test', source: 'config' }) },
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providerStoreFile: join(dir, 'providers.json'),
      designPlanLedgerFile: join(dir, 'design-plan-ledger.json'),
      providers: { 'open-design': { enabled: true, workspaceId: 'ws_m', controlKeyRef: 'OPENDESIGN_CONTROL_KEY' } },
    },
  })
  stubFetch(t, (call, url) => {
    const text = String(url)
    if (text.includes('/wallet/balance')) {
      return jsonResponse({ billingScopeVersion: 2, workspaceId: 'ws_m', workspaceMemberId: 'm', balanceUsd: '1.00' })
    }
    if (text.includes('/billing/summary')) {
      return jsonResponse({
        membershipTier: 'go',
        creditsPerUsd: 10000,
        subscriptionCurrentPeriodStart: periodStart,
        subscriptionCurrentPeriodEnd: periodEnd,
      })
    }
    // v1.34.9: a complete period needs every weekly window up to its end; this
    // fixture now supplies all five (usage only in the first week) so the
    // estimate is genuinely complete and may paint thresholds.
    const weekStarts = [
      '2026-11-02T09:53:18.000Z',
      '2026-11-09T09:53:18.000Z',
      '2026-11-16T09:53:18.000Z',
      '2026-11-23T09:53:18.000Z',
      '2026-11-30T09:53:18.000Z',
    ]
    return jsonResponse({
      schemaVersion: 1,
      workspaceId: 'ws_m',
      workspaceMemberId: 'm',
      codingPlan: {
        workspaceId: 'ws_m',
        eligible: true,
        tier: 'go',
        windows: weekStarts.map((weekStart, index) => ({
          policyId: `p7d_${index}`,
          durationSeconds: 604800,
          usedCredits: index === 0 ? '52813' : '0',
          limitCredits: '150000',
          remainingCredits: index === 0 ? '97187' : '150000',
          windowStart: weekStart,
          resetsAt: new Date(Date.parse(weekStart) + 604800 * 1000).toISOString(),
        })),
      },
    })
  })

  const tested = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  const monthly = tested.body.snapshot.windows.monthly
  assert.ok(monthly, 'the derived monthly window is present')
  assert.equal(tested.body.snapshot.designPlan.complete, true, 'every weekly window of the period was observed')
  assert.equal(monthly.status, 'ok', 'a complete estimate is allowed to be ok')
  // 52813 of (150000 × 4 = 600000) credits.
  assert.ok(Math.abs(monthly.percent - 8.8021666) < 1e-6, `percent was ${monthly.percent}`)
  assert.equal(monthly.resetsAt, periodEnd, 'the monthly row resets at the end of the billing period')
  assert.equal(tested.body.snapshot.designPlan.periodLimitCredits, 600000)
  assert.equal(tested.body.snapshot.designPlan.percent, monthly.percent, 'the estimate and the wire agree')
})

test('a partial period estimate stays out of the monthly slot', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-od-monthly-partial-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { captured } = harness(t, {
    credentials: { resolve: async () => ({ value: 'vela_ctrl_test', source: 'config' }) },
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providerStoreFile: join(dir, 'providers.json'),
      designPlanLedgerFile: join(dir, 'design-plan-ledger.json'),
      providers: { 'open-design': { enabled: true, workspaceId: 'ws_p', controlKeyRef: 'OPENDESIGN_CONTROL_KEY' } },
    },
  })
  stubFetch(t, (call, url) => {
    const text = String(url)
    if (text.includes('/wallet/balance')) {
      return jsonResponse({ billingScopeVersion: 2, workspaceId: 'ws_p', workspaceMemberId: 'm', balanceUsd: '1.00' })
    }
    if (text.includes('/billing/summary')) {
      return jsonResponse({
        membershipTier: 'go',
        creditsPerUsd: 10000,
        subscriptionCurrentPeriodStart: '2026-11-02T09:53:18.000Z',
        subscriptionCurrentPeriodEnd: '2026-12-02T09:53:18.000Z',
      })
    }
    return jsonResponse({
      schemaVersion: 1,
      workspaceId: 'ws_p',
      workspaceMemberId: 'm',
      codingPlan: {
        workspaceId: 'ws_p',
        eligible: true,
        tier: 'go',
        windows: [
          {
            policyId: 'p7d',
            // A window that does NOT start at the period start: earlier windows
            // were never observed, so the period total is a lower bound.
            durationSeconds: 604800,
            usedCredits: '20000',
            limitCredits: '150000',
            remainingCredits: '130000',
            windowStart: '2026-11-09T09:53:18.000Z',
            resetsAt: '2026-11-16T09:53:18.000Z',
          },
        ],
      },
    })
  })

  const tested = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(tested.body.snapshot.designPlan.complete, false)
  // The percentage still renders (it is a lower bound), but its status is
  // `unknown` so a partial estimate can never paint the chip warning/critical.
  assert.equal(tested.body.snapshot.windows.monthly.status, 'unknown')
  assert.ok(tested.body.snapshot.windows.monthly.percent > 0)
})

test("Go Plus + 1214: real cap, and the live rate sync follows 0.42x → 0.5x when the promo ends (v1.34.9 / v1.35.0)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-od-plus-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dshHome = join(dir, 'home')
  await mkdir(join(dshHome, 'sessions'), { recursive: true })
  const now = Date.now()
  await writeUsageSession(dshHome, 'session-od-1214', [
    { type: 'session', id: 'session-od-1214', createdAt: now, isSeeded: false, delegationDepth: 0 },
    {
      type: 'request/header',
      seq: 1,
      time: now,
      data: { header: { config: { provider: 'open-design', model: 'deepseek-v4.1-flash-1214' } } },
    },
    {
      type: 'assistant/message',
      seq: 2,
      time: now,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, totalTokens: 2_000_000 },
      },
    },
  ])
  const periodStart = '2026-12-05T15:26:02.000Z'
  const periodEnd = '2027-01-05T15:26:02.000Z'
  const observed = ['2026-12-05T15:26:02.000Z', '2026-12-12T15:26:02.000Z', '2026-12-26T15:26:02.000Z']
  // The official page's multiplier row for 1214. It starts at the limited-time
  // 0.42x, then "expires" to 0.5x mid-test, then becomes unreachable.
  const ratesPage = (rate) =>
    [
      '<!doctype html><html><body>',
      '<div data-model-multipliers><table><tbody>',
      `<tr><th>DeepSeek V4.1 Flash 1214</th><td><span class="multiplier-value">${rate}</span></td></tr>`,
      '<tr><th>MiMo V2.6 Flash</th><td><span class="multiplier-value">4×</span></td></tr>',
      '</tbody></table></div></body></html>',
    ].join('')
  let liveRate = '0.42×'
  let ratesDown = false
  const { captured } = harness(t, {
    credentials: { resolve: async () => ({ value: 'vela_ctrl_test', source: 'config' }) },
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providerStoreFile: join(dir, 'providers.json'),
      designPlanLedgerFile: join(dir, 'design-plan-ledger.json'),
      // v1.35.0: isolate the rate cache in the temp dir; TTL 0 forces each
      // providerTest to re-read the (stubbed) official page.
      designPlanRatesFile: join(dir, 'design-plan-rates.json'),
      designPlanRatesUrl: 'https://open-design.ai/zh/model-credits/',
      designPlanRatesTtlMs: 0,
      stats: {
        enabled: true,
        ttlMs: 0,
        dshHome,
        harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false },
      },
      providers: { 'open-design': { enabled: true, workspaceId: 'ws_plus', controlKeyRef: 'OPENDESIGN_CONTROL_KEY' } },
    },
  })
  stubFetch(t, (call, url) => {
    const text = String(url)
    if (text.includes('model-credits')) {
      if (ratesDown) return new Response('down', { status: 503 })
      return new Response(ratesPage(liveRate), { status: 200, headers: { 'content-type': 'text/html' } })
    }
    if (text.includes('/wallet/balance')) {
      return jsonResponse({ billingScopeVersion: 2, workspaceId: 'ws_plus', workspaceMemberId: 'm', balanceUsd: '1.00' })
    }
    if (text.includes('/billing/summary')) {
      return jsonResponse({
        membershipTier: 'plus',
        creditsPerUsd: 10000,
        subscriptionCurrentPeriodStart: periodStart,
        subscriptionCurrentPeriodEnd: periodEnd,
      })
    }
    return jsonResponse({
      schemaVersion: 1,
      workspaceId: 'ws_plus',
      workspaceMemberId: 'm',
      codingPlan: {
        workspaceId: 'ws_plus',
        eligible: true,
        tier: 'plus',
        // 12-19 is deliberately absent: the week was never observed.
        windows: observed.map((weekStart, index) => ({
          policyId: `p7d_${index}`,
          durationSeconds: 604800,
          usedCredits: index === observed.length - 1 ? '24388' : '0',
          limitCredits: '200000',
          remainingCredits: index === observed.length - 1 ? '175612' : '200000',
          windowStart: weekStart,
          resetsAt: new Date(Date.parse(weekStart) + 604800 * 1000).toISOString(),
        })),
      },
    })
  })

  const tested = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(tested.body.ok, true)
  const designPlan = tested.body.snapshot.designPlan
  assert.equal(designPlan.partial, false, 'deepseek-v4.1-flash-1214 must be priced, not guessed')
  assert.ok(Math.abs(designPlan.multiplier - 0.42) < 1e-9, `multiplier was ${designPlan.multiplier}`)
  // 200,000 credits/week observed → 800,000/month; /10,000/USD /0.42 = $190.48.
  assert.equal(designPlan.periodLimitCredits, 800000)
  assert.ok(Math.abs(designPlan.monthlyCapUsd - 190.476190476) < 1e-6, `cap was ${designPlan.monthlyCapUsd}`)
  // 24,388 credits → $2.4388 credit value → /0.42 = $5.8067 list-price value.
  assert.ok(Math.abs(designPlan.estimatedUsd - 5.8066666667) < 1e-6, `usd was ${designPlan.estimatedUsd}`)
  // The 12-19 week was never observed: no full-coverage claim, no alarm colour.
  assert.equal(designPlan.complete, false)
  assert.ok(designPlan.missingWindows.includes('2026-12-19T15:26:02.000Z'))
  assert.equal(tested.body.snapshot.windows.monthly.status, 'unknown')

  // The fetched live page is cached; the bundled table is only the fallback.
  let ratesCache = JSON.parse(await readFile(join(dir, 'design-plan-rates.json'), 'utf8'))
  assert.equal(ratesCache.rates['deepseek-v4.1-flash-1214'], 0.42)

  // The promotion expires: the official page now says 0.5x. The next snapshot
  // re-reads it (TTL 0 in this test); the SAME credits now yield a 0.5x
  // multiplier and a smaller list-price cap ($80 / 0.5 = $160) — no code change.
  liveRate = '0.5×'
  const revertedRun = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(revertedRun.body.ok, true)
  const reverted = revertedRun.body.snapshot.designPlan
  assert.equal(reverted.partial, false)
  assert.ok(Math.abs(reverted.multiplier - 0.5) < 1e-9, `multiplier was ${reverted.multiplier}`)
  assert.equal(reverted.periodLimitCredits, 800000)
  assert.ok(Math.abs(reverted.monthlyCapUsd - 160) < 1e-6, `cap was ${reverted.monthlyCapUsd}`)
  // 24,388 credits → $2.4388 credit value → /0.5 = $4.8776 list-price value.
  assert.ok(Math.abs(reverted.estimatedUsd - 4.8776) < 1e-6, `usd was ${reverted.estimatedUsd}`)
  assert.ok(Math.abs(reverted.localPricedUsd - 1.5) < 1e-9, 'unit prices do not change with the multiplier')
  ratesCache = JSON.parse(await readFile(join(dir, 'design-plan-rates.json'), 'utf8'))
  assert.equal(ratesCache.rates['deepseek-v4.1-flash-1214'], 0.5)

  // The page becomes unreachable after the change: the last good cache (0.5x)
  // keeps being used instead of falling back to the bundled 0.42x, and the
  // 15-minute retry backoff prevents a fetch loop.
  ratesDown = true
  const offlineRun = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  assert.equal(offlineRun.body.ok, true)
  assert.ok(Math.abs(offlineRun.body.snapshot.designPlan.multiplier - 0.5) < 1e-9)
  assert.ok(Math.abs(offlineRun.body.snapshot.designPlan.monthlyCapUsd - 160) < 1e-6)
})

test('open-design windows expose their anchored start so the client can slice local tokens (v1.5.2)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-od-anchor-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const windowStart = '2026-11-02T09:53:18.000Z'
  const { captured } = harness(t, {
    credentials: { resolve: async () => ({ value: 'vela_ctrl_test', source: 'config' }) },
    config: {
      minRefreshIntervalMs: 0,
      pollIntervalMs: 0,
      providerStoreFile: join(dir, 'providers.json'),
      designPlanLedgerFile: join(dir, 'design-plan-ledger.json'),
      providers: { 'open-design': { enabled: true, workspaceId: 'ws_a', controlKeyRef: 'OPENDESIGN_CONTROL_KEY' } },
    },
  })
  stubFetch(t, (call, url) => {
    const text = String(url)
    if (text.includes('/wallet/balance')) {
      return jsonResponse({ billingScopeVersion: 2, workspaceId: 'ws_a', workspaceMemberId: 'm', balanceUsd: '1.00' })
    }
    if (text.includes('/billing/summary')) {
      return jsonResponse({
        membershipTier: 'go',
        creditsPerUsd: 10000,
        subscriptionCurrentPeriodStart: '2026-11-02T09:53:18.000Z',
        subscriptionCurrentPeriodEnd: '2026-12-02T09:53:18.000Z',
      })
    }
    return jsonResponse({
      schemaVersion: 1,
      workspaceId: 'ws_a',
      workspaceMemberId: 'm',
      codingPlan: {
        workspaceId: 'ws_a',
        eligible: true,
        windows: [
          {
            policyId: 'p5h',
            durationSeconds: 18000,
            usedCredits: '1000',
            limitCredits: '50000',
            remainingCredits: '49000',
            windowStart,
            resetsAt: '2026-11-02T14:53:18.000Z',
          },
          {
            policyId: 'p7d',
            durationSeconds: 604800,
            usedCredits: '5000',
            limitCredits: '150000',
            remainingCredits: '145000',
            windowStart,
            resetsAt: '2026-11-09T09:53:18.000Z',
          },
        ],
      },
    })
  })

  const tested = await bridge(captured, { action: 'providerTest', providerId: 'open-design' })
  const { rolling, weekly } = tested.body.snapshot.windows
  // The client needs this to sum exactly the tokens spent inside the window; a
  // plain trailing bucket is a different interval and produced the stale numbers.
  assert.equal(rolling.startedAt, windowStart, 'the 5h window reports its own start')
  assert.equal(weekly.startedAt, windowStart, 'the 7d window reports its own start')
  assert.equal(rolling.resetsAt, '2026-11-02T14:53:18.000Z')
})

test('unknown actions are refused with the legal list', async (t) => {
  const { captured } = harness(t, { credentials: okCredentials, config: { pollIntervalMs: 0 } })
  stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))
  const result = await bridge(captured, { action: 'delete-everything' })
  assert.equal(result.status, 400)
  assert.equal(result.body.error.code, 'unknown-action')
  assert.deepEqual(result.body.actions, [
    'snapshot',
    'refresh',
    'hello',
    'stats',
    'diagnostics',
    'providers',
    'providerUpdate',
    'providerTest',
    'settingsUpdate',
    'customProviderSave',
    'customProviderDelete',
    'updateCheck',
    'intelligenceUpdate',
    'baselineRefresh',
    'accountBalance',
  ])
})

test('the agent tool exposes snapshot / refresh / diagnostics', async (t) => {
  const { captured } = harness(t, { credentials: okCredentials, config: { pollIntervalMs: 0, minRefreshIntervalMs: 0 } })
  stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))
  const tool = captured.tools[0]

  const snapshot = await tool.execute({})
  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.snapshot.windows.monthly.percent, 30)

  const refreshed = await tool.execute({ action: 'refresh' })
  assert.equal(refreshed.snapshot.source, 'api')

  const diagnostics = await tool.execute({ action: 'diagnostics' })
  assert.equal(diagnostics.ok, true)
  assert.equal(diagnostics.diagnostics.plugin, 'dsh-tokenlens')

  const bogus = await tool.execute({ action: 'nope' })
  assert.equal(bogus.error.code, 'unknown-action')
  assert.deepEqual(bogus.actions, TOOL_ACTIONS)
})

test('the picker route ids "opencode" and "opencode-go" share the OpenCode adapter', async (t) => {
  const { captured } = harness(t, { credentials: okCredentials, config: { minRefreshIntervalMs: 0, pollIntervalMs: 0 } })
  providerFetch(t, { '/inference/go/v1/usage': () => jsonResponse(LIVE_PAYLOAD) })
  for (const providerId of ['opencode', 'opencode-go']) {
    const result = await bridge(captured, { action: 'snapshot', providerId })
    assert.equal(result.body.ok, true)
    assert.equal(result.body.snapshot.provider.id, 'opencode-go', 'canonical adapter id')
    assert.equal(result.body.snapshot.provider.label, 'OpenCode')
  }
  // Both alias and canonical id must share one cache slot; an alias refresh must
  // not leave a second, subscription-detection-invisible entry behind.
  const diagnostics = await bridge(captured, { action: 'diagnostics' })
  assert.ok(diagnostics.body.diagnostics.providers['opencode-go'].cache, 'canonical id owns the cache')
  assert.equal(diagnostics.body.diagnostics.providers.opencode, undefined, 'no alias-keyed provider row/cache')
})

test('normalize applies documented defaults and coerces raw values', () => {
  const defaults = normalize(undefined)
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.defaultProvider, 'opencode-go')
  assert.equal(defaults.minRefreshIntervalMs, 20_000)
  assert.equal(defaults.timeoutMs, 15_000)
  assert.equal(defaults.pollIntervalMs, 120_000)
  assert.equal(defaults.statusFile, '')
  assert.deepEqual(defaults.stats, {
    enabled: true,
    ttlMs: 30_000,
    cacheFile: '',
    dshHome: '',
    showUninstalled: false,
    harnesses: { dsh: true, zcode: true, opencode: true, workbuddy: true, qoder: true },
    zcode: { dbPath: '', providerAliases: { 'opencode-go-chat': 'opencode-go' } },
    opencode: { dbPath: '', providerAliases: {} },
    workbuddy: { root: '', providerAliases: {} },
    qoder: { home: '', providerAliases: {} },
    intelligence: {
      enabled: true,
      apiKey: '',
      apiKeyRef: 'AA_API_KEY',
      maxModels: 4,
      official: {
        enabled: false,
        baseURL: '',
        modelId: '',
        apiKey: '',
        apiKeyRef: 'OFFICIAL_API_KEY',
      },
    },
  })
  assert.deepEqual(defaults.providers['opencode-go'], {
    id: 'opencode-go',
    kind: 'windows',
    label: 'OpenCode',
    baseURL: 'https://opencode.ai',
    usagePath: '/inference/go/v1/usage',
    apiKeyRef: 'OPENCODE_GO_API_KEY',
    consoleUrl: 'https://opencode.ai/console',
    shortLabel: 'OC',
    enabled: true,
  })
  assert.equal(defaults.providers.commandcode.baseURL, 'https://api.commandcode.ai')
  assert.equal(defaults.providers.commandcode.consoleUrl, 'https://commandcode.ai/')
  assert.equal(defaults.providers.deepseek.balancePath, '/user/balance')
  assert.equal(defaults.providers.deepseek.consoleUrl, 'https://platform.deepseek.com/usage')

  const legacy = normalize({
    enabled: false,
    baseURL: ' https://proxy.example ',
    usagePath: 'custom/usage',
    apiKeyRef: 'MY_KEY',
    minRefreshIntervalMs: 0,
    pollIntervalMs: -1,
    timeoutMs: 0,
    statusFile: 'C:/tmp/status.json',
  })
  assert.equal(legacy.enabled, false)
  assert.equal(legacy.providers['opencode-go'].baseURL, 'https://proxy.example', 'v1 flat baseURL still configures OpenCode')
  assert.equal(legacy.providers['opencode-go'].usagePath, 'custom/usage')
  assert.equal(legacy.providers['opencode-go'].apiKeyRef, 'MY_KEY')
  assert.equal(legacy.minRefreshIntervalMs, 0)
  assert.equal(legacy.pollIntervalMs, 120_000, 'a negative poll interval falls back')
  assert.equal(legacy.timeoutMs, 15_000, 'a zero timeout falls back')
  assert.equal(legacy.statusFile, 'C:/tmp/status.json')

  const custom = normalize({
    defaultProvider: 'commandcode',
    providers: {
      'opencode-go': { enabled: false },
      commandcode: { apiKeyRef: 'CC_KEY', label: 'CC' },
    },
    stats: { ttlMs: 5_000 },
  })
  assert.equal(custom.defaultProvider, 'commandcode')
  assert.equal(custom.providers['opencode-go'].enabled, false)
  assert.equal(custom.providers.commandcode.apiKeyRef, 'CC_KEY')
  assert.equal(custom.providers.commandcode.label, 'CC')
  assert.equal(custom.providers.commandcode.creditsPath, '/alpha/billing/credits', 'defaults survive a partial override')
  assert.equal(custom.stats.ttlMs, 5_000)
  assert.equal(custom.stats.enabled, true)
  // v1.16.0: the probe's daily hour is clamped to -1..23.
  // v1.31.6: the rotation period accepts the five units and rejects anything else.

  // A default provider that is disabled or unknown falls back to the first enabled one.
  assert.equal(normalize({ defaultProvider: 'nope' }).defaultProvider, 'opencode-go')
  assert.equal(normalize({ defaultProvider: 'commandcode', providers: { commandcode: { enabled: false } } }).defaultProvider, 'opencode-go')
})

// ---- provider-aware routing ------------------------------------------------

/** A response stub that routes by URL, like the three provider endpoints. */
function providerFetch(t, routes) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    for (const [fragment, handler] of Object.entries(routes)) {
      if (String(url).includes(fragment)) return handler(String(url))
    }
    return jsonResponse({ error: 'unexpected url' }, 404)
  }
  t.after(() => {
    globalThis.fetch = original
  })
  return calls
}

const COMMANDCODE_ROUTES = {
  '/alpha/billing/credits': () =>
    jsonResponse({
      credits: { monthlyCredits: 4.5, monthlyCreditsGranted: 10, purchasedCredits: 0 },
      windowLimits: {
        limited: false,
        fiveHour: { cap: 2.5, used: 0.5, resetAt: '2026-10-25T11:31:25.000Z' },
        weekly: { cap: 7.5, used: 3, resetAt: '2026-10-26T00:00:00.000Z' },
      },
    }),
  '/alpha/billing/subscriptions': () =>
    jsonResponse({ success: true, data: { planId: 'individual-go-v1', status: 'active', currentPeriodEnd: '2026-11-09T00:00:00.000Z' } }),
  '/alpha/whoami': () => jsonResponse({ success: true, user: { name: 'Account', userName: 'acct' } }),
  // v1.6.6: the console's own usage aggregate. `totalMonthlyCredits` is the
  // period spend that sizes the month when the plan reports no grant.
  '/alpha/usage/summary': () =>
    jsonResponse({
      totalCount: 397,
      totalCost: 0.5,
      totalTokens: 102625837,
      totalMonthlyCredits: 0.5,
      totalCredits: 0.5,
      periodBasis: 'billing-period',
      periodStart: '2026-10-25T00:00:00.000Z',
      daily: [],
    }),
}

test('provider-aware: Command Code windows are served for providerId "commandcode"', async (t) => {
  const { captured } = harness(t, { credentials: okCredentials, config: { minRefreshIntervalMs: 0, pollIntervalMs: 0 } })
  const calls = providerFetch(t, COMMANDCODE_ROUTES)

  const result = await bridge(captured, { action: 'snapshot', providerId: 'commandcode' })
  assert.equal(result.body.ok, true)
  const snapshot = result.body.snapshot
  assert.deepEqual(snapshot.provider, { id: 'commandcode', label: 'Command Code', kind: 'windows' })
  assert.deepEqual(snapshot.plan, { id: 'individual-go-v1', label: 'Go' })
  assert.deepEqual(snapshot.links, { console: 'https://commandcode.ai/acct/settings/usage' }, 'console link follows the account name')
  assert.equal(snapshot.windows.rolling.percent, 20)
  assert.equal(snapshot.windows.weekly.percent, 40)
  assert.equal(snapshot.windows.monthly.percent, 55)
  assert.equal(snapshot.windows.rolling.used, 0.5, 'dollar capacity rides on the window')
  assert.equal(snapshot.windows.rolling.cap, 2.5)
  assert.equal(snapshot.windows.rolling.unit, 'USD')
  assert.equal(snapshot.windows.monthly.used, 5.5)
  assert.equal(snapshot.windows.monthly.cap, 10)
  assert.equal(snapshot.credits.remaining, 4.5)
  assert.equal(snapshot.credits.granted, 10)
  assert.equal(snapshot.credits.poolUsd, 10, 'v1.7.2 records the pool next to the allowance')
  assert.equal(snapshot.credits.allowanceBasis, 'pool', 'no model reported, so the pool sizes the month')
  assert.equal(snapshot.account.userName, 'acct')
  // v1.6.6: `/alpha/usage/summary` joined the read (it sizes the month when the
  // plan reports no grant), so four routes are hit instead of three.
  assert.equal(calls.length, 4, 'credits + subscriptions + whoami + usage summary')
  assert.ok(calls.some((url) => url.endsWith('/alpha/usage/summary')), 'the usage aggregate is read')
  assert.ok(calls.every((url) => url.startsWith('https://api.commandcode.ai/')))

  const diagnostics = await bridge(captured, { action: 'diagnostics' })
  assert.equal(diagnostics.body.diagnostics.providers.commandcode.key.ref, 'COMMANDCODE_API_KEY')
  assert.equal(diagnostics.body.diagnostics.providers.commandcode.cache.windows.rolling.percent, 20)
})

test('provider-aware: DeepSeek serves a balance snapshot, not windows', async (t) => {
  const { captured } = harness(t, { credentials: okCredentials, config: { minRefreshIntervalMs: 0, pollIntervalMs: 0 } })
  providerFetch(t, {
    '/user/balance': () =>
      jsonResponse({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '2.26', granted_balance: '0.00', topped_up_balance: '2.26' }] }),
  })
  const result = await bridge(captured, { action: 'snapshot', providerId: 'deepseek' })
  assert.equal(result.body.ok, true)
  assert.deepEqual(result.body.snapshot.provider, { id: 'deepseek', label: 'DeepSeek', kind: 'balance' })
  assert.deepEqual(result.body.snapshot.balance, { amount: 2.26, currency: 'CNY', granted: 0, toppedUp: 2.26 })
  assert.equal(result.body.snapshot.windows.rolling, null)
})

test('an unsupported provider is refused with a typed error', async (t) => {
  const { captured } = harness(t, { credentials: okCredentials, config: { pollIntervalMs: 0 } })
  const calls = stubFetch(t, () => jsonResponse({}))
  const result = await bridge(captured, { action: 'snapshot', providerId: 'some-future-provider' })
  assert.equal(result.body.ok, false)
  assert.equal(result.body.error.code, 'unsupported-provider')
  assert.equal(result.body.error.retryable, false)
  assert.equal(calls.length, 0)
})

test('a model switch only refetches the providers whose allowance follows it (v1.7.6)', async (t) => {
  // Command Code's monthly allowance is per-model, so a switch must drop its
  // cached snapshot. Every other provider reports the same numbers whatever the
  // model is, so a switch there must NOT throw the cache away.
  const { captured } = harness(t, {
    credentials: okCredentials,
    // A real TTL: with 0 every read refetches and cache reuse could not be observed.
    config: { minRefreshIntervalMs: 60_000, pollIntervalMs: 0 },
  })
  const calls = providerFetch(t, {
    ...COMMANDCODE_ROUTES,
    '/user/balance': () =>
      jsonResponse({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '2.26' }] }),
  })

  // DeepSeek: two different models, one upstream read.
  await bridge(captured, { action: 'snapshot', providerId: 'deepseek', modelId: 'deepseek-v4.1-flash' })
  const afterFirst = calls.length
  await bridge(captured, { action: 'snapshot', providerId: 'deepseek', modelId: 'deepseek-v4.1-flash-fast' })
  assert.equal(calls.length, afterFirst, 'a model switch does not invalidate a model-agnostic provider')

  // Command Code: a switch does invalidate.
  await bridge(captured, { action: 'snapshot', providerId: 'commandcode', modelId: 'deepseek/deepseek-v4.1-flash' })
  const afterCc = calls.length
  await bridge(captured, { action: 'snapshot', providerId: 'commandcode', modelId: 'deepseek/deepseek-v4.1-flash' })
  assert.equal(calls.length, afterCc, 'the same model still reuses the cache')
  await bridge(captured, { action: 'snapshot', providerId: 'commandcode', modelId: 'zai-org/GLM-5.2' })
  assert.ok(calls.length > afterCc, 'a new model refetches the per-model allowance')
})

test('hello records the selected provider and answers with its snapshot', async (t) => {
  const { captured } = harness(t, { credentials: okCredentials, config: { minRefreshIntervalMs: 0, pollIntervalMs: 0 } })
  providerFetch(t, COMMANDCODE_ROUTES)
  const hello = await bridge(captured, { action: 'hello', origin: 'dsh-app://app', providerId: 'commandcode' })
  assert.equal(hello.body.snapshot.provider.id, 'commandcode')
  const diagnostics = await bridge(captured, { action: 'diagnostics' })
  assert.equal(diagnostics.body.diagnostics.client.providerId, 'commandcode')
  assert.equal(diagnostics.body.diagnostics.activeProvider, 'commandcode')
})

test('the picker id "deepseek-official" is aliased onto the DeepSeek balance adapter', async (t) => {
  const { captured } = harness(t, { credentials: okCredentials, config: { minRefreshIntervalMs: 0, pollIntervalMs: 0 } })
  const calls = providerFetch(t, {
    '/user/balance': () =>
      jsonResponse({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '2.26' }] }),
  })
  const result = await bridge(captured, { action: 'snapshot', providerId: 'deepseek-official' })
  assert.equal(result.body.ok, true)
  assert.equal(result.body.snapshot.provider.id, 'deepseek', 'canonical adapter id')
  assert.equal(result.body.snapshot.provider.label, 'DeepSeek')
  assert.equal(result.body.snapshot.balance.amount, 2.26)
  assert.deepEqual(result.body.snapshot.links, { console: 'https://platform.deepseek.com/usage' })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes('api.deepseek.com/user/balance'))
})

test('the active provider falls back to the composition default model', async (t) => {
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { pollIntervalMs: 0, minRefreshIntervalMs: 0 },
    services: { agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) } },
  })
  providerFetch(t, {
    '/user/balance': () => jsonResponse({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '1.00' }] }),
  })
  const tool = captured.tools[0]
  const snapshot = await tool.execute({})
  assert.equal(snapshot.snapshot.provider.id, 'deepseek')
})

test('the provider management actions list, edit and test providers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-store-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storeFile = join(dir, 'providers.json')
  const { captured } = harness(t, {
    credentials: okCredentials,
    services: {
      llm: {
        listProviders: () => [
          { id: 'opencode-go', name: 'OpenCode' },
          { id: 'commandcode', name: 'Command Code' },
          { id: 'deepseek-official', name: 'DeepSeek' },
          { id: 'custom-route', name: 'Custom Route' },
        ],
      },
    },
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0, providerStoreFile: storeFile },
  })
  stubFetch(t, () => jsonResponse({ data: { total_credits: 100, total_usage: 25 } }))

  const list = await bridge(captured, { action: 'providers' })
  assert.equal(list.body.ok, true)
  assert.equal(list.body.storeFile, redactPath(storeFile), 'the raw absolute path is never returned')
  assert.equal(list.body.storeFileDisplay, redactPath(storeFile), 'display path redacts the home directory')
  assert.equal(list.body.storeFileDisplay, redactPath(storeFile), 'display path redacts the home directory')
  const managed = list.body.providers.find((provider) => provider.providerId === 'opencode-go')
  assert.equal(managed.label, 'OpenCode', 'the built-in display label is preserved')
  assert.equal(managed.dshManaged, true, 'opencode-go is configured in DSH model settings')
  assert.equal(managed.dshProviderId, 'opencode-go')
  assert.equal(typeof managed.subscribed, 'boolean', 'the management payload carries subscription status')
  const qwen = list.body.providers.find((provider) => provider.providerId === 'qwen')
  assert.ok(qwen, 'the expanded built-in pool is exposed to the management page')
  assert.equal(qwen.label, '通义千问')
  assert.equal(qwen.builtin, true)
  assert.equal(qwen.kind, 'balance', 'metadata kind is used when a provider has no adapter yet')
  assert.equal(list.body.providers.some((provider) => provider.providerId === 'open-design'), true)

  const dshList = list.body.dshProviders
  assert.equal(dshList.length, 4, 'every DSH-configured route is reported')
  assert.equal(dshList.find((route) => route.providerId === 'opencode-go').supported, true)
  assert.equal(dshList.find((route) => route.providerId === 'opencode-go').usageProviderId, 'opencode-go')
  assert.equal(dshList.find((route) => route.providerId === 'deepseek-official').usageProviderId, 'deepseek')
  assert.equal(dshList.find((route) => route.providerId === 'custom-route').supported, false, 'DSH-only routes surface as unsupported')
  assert.equal(dshList.find((route) => route.providerId === 'custom-route').usageProviderId, null)
  const pluginOnly = list.body.providers.find((provider) => provider.providerId === 'openrouter')
  assert.equal(pluginOnly.dshManaged, false, 'providers without a DSH route keep their own credentials')
  const ids = list.body.providers.map((provider) => provider.providerId)
  for (const id of ['opencode-go', 'commandcode', 'deepseek', 'openrouter', 'moonshot', 'siliconflow', 'deepseek-account']) {
    assert.ok(ids.includes(id), `the management page lists ${id}`)
  }
  const openrouter = list.body.providers.find((provider) => provider.providerId === 'openrouter')
  assert.equal(openrouter.label, 'OpenRouter')
  assert.equal(openrouter.shortLabel, 'OR')
  assert.equal(list.body.settings.labelStyle, 'full')
  assert.equal(list.body.settings.defaultView, 'chart')
  assert.equal(list.body.settings.defaultScope, 'provider')
  assert.equal(list.body.settings.detailsExpanded, 'auto')
  assert.equal(list.body.settings.detailsWindow, 'total', 'the v1.2.1 明细 window defaults to 总计')
  assert.equal(openrouter.kind, 'balance')
  assert.equal(typeof openrouter.hasKey, 'boolean')

  const updated = await bridge(captured, { action: 'providerUpdate', providerId: 'openrouter', update: { apiKey: 'sk-or-test' } })
  assert.equal(updated.body.ok, true)
  assert.equal(updated.body.providers.find((provider) => provider.providerId === 'openrouter').hasKey, true)
  const store = JSON.parse(await readFile(storeFile, 'utf8'))
  assert.equal(store.providers.openrouter.apiKey, 'sk-or-test')

  const insecure = await bridge(captured, {
    action: 'providerUpdate',
    providerId: 'openrouter',
    update: { baseURL: 'http://api.example.com' },
  })
  assert.equal(insecure.body.ok, false)
  assert.equal(insecure.body.error.code, 'parse', 'plain http baseURL is rejected (key would be sent in clear)')
  assert.equal(JSON.parse(await readFile(storeFile, 'utf8')).providers.openrouter.baseURL, undefined)

  const secure = await bridge(captured, {
    action: 'providerUpdate',
    providerId: 'openrouter',
    update: { baseURL: 'https://api.example.com/' },
  })
  assert.equal(secure.body.ok, true)
  assert.equal(JSON.parse(await readFile(storeFile, 'utf8')).providers.openrouter.baseURL, 'https://api.example.com')

  const tested = await bridge(captured, { action: 'providerTest', providerId: 'openrouter' })
  assert.equal(tested.body.ok, true)
  assert.equal(tested.body.snapshot.balance.amount, 75)

  const relabeled = await bridge(captured, {
    action: 'providerUpdate',
    providerId: 'openrouter',
    update: { label: 'OpenRouter Custom', shortLabel: 'ORC' },
  })
  assert.equal(relabeled.body.ok, true)
  const relabeledRow = relabeled.body.providers.find((provider) => provider.providerId === 'openrouter')
  assert.equal(relabeledRow.label, 'OpenRouter Custom')
  assert.equal(relabeledRow.shortLabel, 'ORC')
  assert.equal(JSON.parse(await readFile(storeFile, 'utf8')).providers.openrouter.label, 'OpenRouter Custom')
  const restored = await bridge(captured, {
    action: 'providerUpdate',
    providerId: 'openrouter',
    update: { label: '', shortLabel: '' },
  })
  const restoredRow = restored.body.providers.find((provider) => provider.providerId === 'openrouter')
  assert.equal(restoredRow.label, 'OpenRouter', 'empty clears the override back to the default')
  assert.equal(restoredRow.shortLabel, 'OR')

  const styled = await bridge(captured, { action: 'settingsUpdate', settings: { labelStyle: 'short', defaultView: 'data', defaultScope: 'all', detailsExpanded: 'expanded', detailsWindow: 'last7Days' } })
  assert.equal(styled.body.ok, true)
  assert.equal(styled.body.settings.labelStyle, 'short')
  assert.equal(styled.body.settings.defaultView, 'data')
  assert.equal(styled.body.settings.defaultScope, 'all')
  assert.equal(styled.body.settings.detailsExpanded, 'expanded')
  assert.equal(styled.body.settings.detailsWindow, 'last7Days', 'the 明细 window is persisted and echoed')
  assert.equal(JSON.parse(await readFile(storeFile, 'utf8')).settings.labelStyle, 'short')
  assert.equal(JSON.parse(await readFile(storeFile, 'utf8')).settings.detailsWindow, 'last7Days')
  const invalid = await bridge(captured, { action: 'settingsUpdate', settings: { labelStyle: 'huge' } })
  assert.equal(invalid.status, 500)
  assert.equal(invalid.body.error.code, 'unsupported-provider')
  const invalidWindow = await bridge(captured, { action: 'settingsUpdate', settings: { detailsWindow: 'junk' } })
  assert.equal(invalidWindow.status, 500)
  assert.equal(invalidWindow.body.error.code, 'unsupported-provider', 'an unknown 明细 window is refused')
  assert.match(invalidWindow.body.error.message, /settings\.detailsWindow must be one of today, last7Days, second, total/)
  assert.equal(
    JSON.parse(await readFile(storeFile, 'utf8')).settings.detailsWindow,
    'last7Days',
    'the refused value never reaches the store',
  )

  const disabled = await bridge(captured, { action: 'providerUpdate', providerId: 'openrouter', update: { enabled: false } })
  assert.equal(disabled.body.providers.find((provider) => provider.providerId === 'openrouter').enabled, false)
  assert.equal(JSON.parse(await readFile(storeFile, 'utf8')).providers.openrouter.enabled, false)
})

test('an old store file without detailsWindow sanitizes to the 总计 default', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-store-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storeFile = join(dir, 'providers.json')
  // A v1.2.0 store: the settings object predates the persisted 明细 window.
  await writeFile(
    storeFile,
    JSON.stringify({ version: 1, settings: { labelStyle: 'short', defaultView: 'data' }, providers: {} }),
    'utf8',
  )
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0, providerStoreFile: storeFile },
  })
  stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))
  const list = await bridge(captured, { action: 'providers' })
  assert.equal(list.body.ok, true)
  assert.equal(list.body.settings.labelStyle, 'short', 'the old saved settings are kept')
  assert.equal(list.body.settings.defaultView, 'data')
  assert.equal(list.body.settings.detailsWindow, 'total', 'the missing window falls back to 总计')

  // Saving one then round-trips through the store file.
  const saved = await bridge(captured, { action: 'settingsUpdate', settings: { detailsWindow: 'last7Days' } })
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.settings.labelStyle, 'short', 'an unrelated setting keeps its old value')
  assert.equal(saved.body.settings.detailsWindow, 'last7Days')
  assert.equal(JSON.parse(await readFile(storeFile, 'utf8')).settings.detailsWindow, 'last7Days')
})
test('a snapshot request that names a provider switches the active provider', async (t) => {
  const { captured } = harness(t, { credentials: okCredentials, config: { minRefreshIntervalMs: 0, pollIntervalMs: 0 } })
  providerFetch(t, COMMANDCODE_ROUTES)
  await bridge(captured, { action: 'hello', origin: 'dsh-app://app', providerId: 'opencode-go' })
  let diagnostics = await bridge(captured, { action: 'diagnostics' })
  assert.equal(diagnostics.body.diagnostics.activeProvider, 'opencode-go')
  await bridge(captured, { action: 'snapshot', providerId: 'commandcode' })
  diagnostics = await bridge(captured, { action: 'diagnostics' })
  assert.equal(diagnostics.body.diagnostics.activeProvider, 'commandcode', 'the poll now follows the reported provider')
})

test('workspace rows keep only the folder basename on the wire', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-workspace-wire-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const now = Date.now()
  const cwd = 'C:/Users/u/Documents/deepseek-harness/default-workspace'
  await writeUsageSession(dshHome, 'session-ws', [
    { type: 'session', id: 'session-ws', createdAt: now, isSeeded: false, delegationDepth: 0, cwd },
    { type: 'request/header', seq: 1, time: now, data: { header: { config: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } } } },
    { type: 'assistant/message', seq: 2, time: now, data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, totalTokens: 15 } } },
  ])
  const { captured } = harness(t, {
    credentials: okCredentials,
    services: {
      workspaceRegistry: {
        list: () => [{ id: 'ws_default', path: cwd, title: '默认工作区' }],
      },
    },
    config: {
      pollIntervalMs: 0,
      stats: {
        enabled: true,
        ttlMs: 0,
        dshHome,
        harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false },
      },
    },
  })
  stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))

  const result = await bridge(captured, { action: 'stats' })
  assert.equal(result.body.ok, true)
  const rows = result.body.stats.workspaces
  assert.equal(rows.length, 1)
  assert.equal(rows[0].workspaceId, 'ws_default')
  assert.equal(rows[0].label, '默认工作区')
  assert.equal(rows[0].path, 'default-workspace', 'only the folder basename crosses the wire')
  assert.equal(rows[0].total, 15)
  assert.equal('cwd' in rows[0], false, 'the full cwd never crosses the wire')
  assert.equal(JSON.stringify(result.body.stats).includes('Users/u'), false, 'the home path never reaches the wire')
})

test('workspace registry entries resolve their main directory via the environment table (v1.34.8)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-workspace-env-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const now = Date.now()
  const cwd = 'C:/Users/u/Documents/deepseek-harness/default-workspace'
  await writeUsageSession(dshHome, 'session-ws-env', [
    { type: 'session', id: 'session-ws-env', createdAt: now, isSeeded: false, delegationDepth: 0, cwd },
    { type: 'request/header', seq: 1, time: now, data: { header: { config: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } } } },
    { type: 'assistant/message', seq: 2, time: now, data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, totalTokens: 15 } } },
  ])
  // DSH 0.4: a workspace has no \`path\`; its default environment owns the dirs.
  const { captured } = harness(t, {
    credentials: okCredentials,
    services: {
      workspaceRegistry: {
        list: () => [{ id: 'ws_env', defaultEnvironmentId: 'env_1', title: '默认工作区' }],
        environments: { mainDirectory: (id) => (id === 'env_1' ? cwd : undefined) },
      },
    },
    config: {
      pollIntervalMs: 0,
      stats: {
        enabled: true,
        ttlMs: 0,
        dshHome,
        harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false },
      },
    },
  })
  stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))

  const result = await bridge(captured, { action: 'stats' })
  assert.equal(result.body.ok, true)
  const rows = result.body.stats.workspaces
  assert.equal(rows.length, 1)
  assert.equal(rows[0].workspaceId, 'ws_env')
  assert.equal(rows[0].label, '默认工作区')
  assert.equal(rows[0].path, 'default-workspace', 'only the folder basename crosses the wire')
  assert.equal(rows[0].total, 15)
})

// ---- token statistics through the bridge -----------------------------------

/** Write one synthetic session log (one zstd frame per event, like appends). */
async function writeUsageSession(dshHome, id, events) {
  const dir = join(dshHome, 'sessions', '--test--', id)
  await mkdir(dir, { recursive: true })
  const frames = events.map((entry) => zstdCompressSync(Buffer.from(JSON.stringify(entry) + '\n', 'utf8')))
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(frames))
}

test('the stats action serves today/all-time token totals from session logs', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-bridge-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const now = Date.now()
  await writeUsageSession(dshHome, 'session-a', [
    { type: 'session', id: 'session-a', createdAt: now, isSeeded: false, delegationDepth: 0 },
    { type: 'request/header', seq: 1, time: now, data: { header: { config: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } } } },
    { type: 'assistant/message', seq: 2, time: now, data: { turn: 1, step: 1, usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 800, totalTokens: 2000 } } },
  ])
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { pollIntervalMs: 0, stats: { enabled: true, ttlMs: 0, dshHome, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } },
  })
  stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))

  const result = await bridge(captured, { action: 'stats' })
  assert.equal(result.body.ok, true)
  const stats = result.body.stats
  assert.equal(stats.today.total, 2000)
  assert.equal(stats.allTime.messages, 1)
  assert.equal(stats.providers[0].providerId, 'opencode-go')
  assert.equal(stats.providers[0].label, 'OpenCode')
  // Local absolute paths are Host-only; browser/agent payloads must not carry them.
  assert.equal('cacheFile' in stats.scan, false, 'scan cache path is stripped')
  assert.equal(stats.workspaces.every((row) => !('cwd' in row) && !('path' in row)), true, 'workspace cwd paths are stripped')
  assert.equal(JSON.stringify(stats).includes(dshHome), false, 'the session-home path never reaches the wire')

  // Disabled statistics answer with a typed error instead of data.
  const disabled = harness(t, { credentials: okCredentials, config: { pollIntervalMs: 0 } })
  const denied = await bridge(disabled.captured, { action: 'stats' })
  assert.equal(denied.body.ok, false)
  assert.equal(denied.body.error.code, 'stats-unavailable')
})

test('the stats action attaches the model health card payload (v1.8.0)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-bridge-health-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const now = Date.now()
  const dayMs = 24 * 60 * 60 * 1000
  const events = [{ type: 'session', id: 'session-health', createdAt: now, isSeeded: false, delegationDepth: 0 }]
  let seq = 1
  for (let index = 3; index >= 0; index -= 1) {
    const at = now - index * dayMs
    events.push({
      type: 'request/header',
      seq: seq++,
      time: at,
      data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4.1-flash' } } },
    })
    for (let step = 1; step <= 3; step += 1) {
      const start = at + step * 10_000
      events.push({ type: 'step/start', seq: seq++, time: start, data: { turn: 1, step } })
      events.push({
        type: 'assistant/message',
        seq: seq++,
        time: start + 6000,
        data: {
          turn: 1,
          step,
          stream: [{ type: 'chunk', time: start + 1000, chunk: { type: 'text', index: 0 } }],
          usage: { inputTokens: 100, outputTokens: 500, totalTokens: 600 },
        },
      })
    }
  }
  await writeUsageSession(dshHome, 'session-health', events)
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: {
      pollIntervalMs: 0,
      stats: { enabled: true, ttlMs: 0, dshHome, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } },
    },
  })
  stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))

  const result = await bridge(captured, { action: 'stats' })
  assert.equal(result.body.ok, true)
  const intelligence = result.body.stats.intelligence
  assert.ok(intelligence, 'the health payload rides with the statistics')
  // v1.31.0: the zero-cost channel fingerprint rides along, empty on a fresh profile.
  assert.equal(intelligence.fingerprint.enabled, true)
  assert.equal(intelligence.fingerprint.status, 'unknown')
  assert.equal(intelligence.fingerprint.costTokens, 0)
  assert.equal(intelligence.attribution, 'Artificial Analysis')
  assert.equal(intelligence.baseline.available, false, 'no AA key configured: no public baseline')
  assert.equal(intelligence.rows.length, 1)
  const row = intelligence.rows[0]
  assert.equal(row.key, 'deepseek-official/deepseek-v4.1-flash')
  assert.equal(row.days.length, 4, 'one scored day per recorded day')
  assert.equal(row.summary.level, 'normal')
  assert.equal(row.summary.score, 100)
  assert.equal(row.baseline.tps, 100, '500 tokens over 5s of decoding')
  assert.equal(row.aa, null, 'no baseline entry without an AA snapshot')
})

test('the official row names the model each endpoint REPORTED, not the configured id (v1.33.5)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-official-identity-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  // A stored pair written by a run that observed two different tokenizers. The
  // plugin reads this at startup, so it must exist before the harness loads it.
  await writeFile(
    join(dshHome, 'tokenlens-pairs.json'),
    JSON.stringify({
      version: 1,
      pairs: [
        {
          version: 'official-v1',
          at: '2026-11-28T00:00:00.000Z',
          providerId: 'deepseek-official',
          modelId: 'deepseek-v4.1-flash',
          officialProviderId: 'official',
          officialModelId: 'configured-id-from-settings',
          relay: { score: 100, items: [], latencyMs: 900, tokens: 100, model: 'vendor-alias/flash' },
          official: { score: 100, items: [], latencyMs: 1000, tokens: 100, model: 'deepseek-flash' },
          comparison: {
            status: 'match',
            agreement: 100,
            passDelta: 0,
            latencyDeltaPct: 11,
            identity: {
              relayModel: 'vendor-alias/flash',
              officialModel: 'deepseek-flash',
              modelSame: false,
              anchorId: 'long-context-3k',
              relayPromptTokens: 2870,
              officialPromptTokens: 3100,
              tokenizerSame: false,
            },
          },
        },
      ],
    }),
    'utf8',
  )
  const now = Date.now()
  await writeUsageSession(dshHome, 'session-official', [
    { type: 'session', id: 'session-official', createdAt: now, isSeeded: false, delegationDepth: 0 },
    {
      type: 'request/header',
      seq: 1,
      time: now,
      data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4.1-flash' } } },
    },
  ])
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: {
      pollIntervalMs: 0,
      stats: {
        enabled: true,
        ttlMs: 0,
        dshHome,
        harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false },
        intelligence: {
          official: { enabled: true, baseURL: 'https://api.deepseek.com/v1', modelId: 'configured-id-from-settings' },
        },
      },
    },
  })
  stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))

  const result = await bridge(captured, { action: 'stats' })
  assert.equal(result.body.ok, true)
  const official = result.body.stats.intelligence.official
  // The critical change: an OBSERVATION wins over the configuration.
  assert.equal(official.servedModel, 'deepseek-flash', 'the reported name, not the configured one')
  assert.equal(official.relayModel, 'vendor-alias/flash')
  assert.equal(official.identity.modelSame, false)
  assert.equal(official.identity.tokenizerSame, false)
  assert.equal(official.identity.anchorId, 'long-context-3k')
})

test('the health payload names why a route cannot be probed (v1.34.0)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-blocked-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const now = Date.now()
  const dayMs = 24 * 60 * 60 * 1000
  const events = [{ type: 'session', id: 'session-blocked', createdAt: now, isSeeded: false, delegationDepth: 0 }]
  let seq = 1
  for (let index = 2; index >= 0; index -= 1) {
    const at = now - index * dayMs
    // commandcode has no built-in inference base URL and the test profile has no
    // configEditor entry for it, so the route is genuinely unresolvable here.
    events.push({
      type: 'request/header',
      seq: seq++,
      time: at,
      data: { header: { config: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' } } },
    })
    events.push({ type: 'step/start', seq: seq++, time: at + 1000, data: { turn: 1, step: 1 } })
    events.push({
      type: 'assistant/message',
      seq: seq++,
      time: at + 7000,
      data: {
        turn: 1,
        step: 1,
        stream: [{ type: 'chunk', time: at + 2000, chunk: { type: 'text', index: 0 } }],
        usage: { inputTokens: 100, outputTokens: 500, totalTokens: 600 },
      },
    })
  }
  await writeUsageSession(dshHome, 'session-blocked', events)
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: {
      pollIntervalMs: 0,
      stats: {
        enabled: true,
        ttlMs: 0,
        dshHome,
        harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false },
      },
    },
  })
  stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))

  const result = await bridge(captured, { action: 'stats' })
  assert.equal(result.body.ok, true)
  const intelligence = result.body.stats.intelligence
  assert.equal(intelligence.fingerprint.providerId, 'commandcode')
  // Both rows carry the reason, so the card can explain a refused run instead of
  // rendering nothing (which read as "the button is broken").
  assert.equal(intelligence.fingerprint.blocked, 'no-base-url')
  assert.equal(intelligence.official.blocked, 'no-base-url')

  // v1.34.1: a CLICK reports the same precise reason, not a generic "no-route" —
  // "no endpoint" and "no model yet" need different fixes.
  const fp = await bridge(captured, { action: 'fingerprintRun' })
  assert.equal(fp.body.ran, false, 'the run is refused')
  assert.equal(fp.body.reason, 'no-base-url', 'the refusal names the missing endpoint')
  const official = await bridge(captured, { action: 'officialRun' })
  assert.equal(official.body.ok, false)
  assert.equal(official.body.reason, 'no-base-url')
})

test('the official row only reports pairs from the route it is showing (v1.34.0)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-pair-scope-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  // Newest pair belongs to commandcode; the dialog will show deepseek.
  await writeFile(
    join(dshHome, 'tokenlens-pairs.json'),
    JSON.stringify({
      version: 1,
      pairs: [
        {
          version: 'official-v1',
          at: '2026-11-20T00:00:00.000Z',
          providerId: 'deepseek',
          modelId: 'deepseek-flash',
          officialProviderId: 'official',
          officialModelId: 'deepseek-flash',
          relay: { score: 100, items: [], latencyMs: 900, tokens: 10, model: 'deepseek-flash' },
          official: { score: 100, items: [], latencyMs: 900, tokens: 10, model: 'deepseek-flash' },
          comparison: { status: 'match', agreement: 100, passDelta: 0, latencyDeltaPct: 0 },
        },
        {
          version: 'official-v1',
          at: '2026-12-01T00:00:00.000Z',
          providerId: 'commandcode',
          modelId: 'deepseek/deepseek-v4.1-flash',
          officialProviderId: 'official',
          officialModelId: 'deepseek-flash',
          relay: { score: 50, items: [], latencyMs: 900, tokens: 10, model: 'deepseek/deepseek-v4.1-flash' },
          official: { score: 100, items: [], latencyMs: 900, tokens: 10, model: 'deepseek-flash' },
          comparison: { status: 'suspect', agreement: 50, passDelta: -50, latencyDeltaPct: 0 },
        },
      ],
    }),
    'utf8',
  )
  const now = Date.now()
  await writeUsageSession(dshHome, 'session-scope', [
    { type: 'session', id: 'session-scope', createdAt: now, isSeeded: false, delegationDepth: 0 },
    {
      type: 'request/header',
      seq: 1,
      time: now,
      data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash' } } },
    },
    { type: 'step/start', seq: 2, time: now + 1000, data: { turn: 1, step: 1 } },
    {
      type: 'assistant/message',
      seq: 3,
      time: now + 7000,
      data: {
        turn: 1,
        step: 1,
        stream: [{ type: 'chunk', time: now + 2000, chunk: { type: 'text', index: 0 } }],
        usage: { inputTokens: 100, outputTokens: 500, totalTokens: 600 },
      },
    },
  ])
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: {
      pollIntervalMs: 0,
      stats: {
        enabled: true,
        ttlMs: 0,
        dshHome,
        harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false },
      },
    },
  })
  stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))

  const result = await bridge(captured, { action: 'stats' })
  assert.equal(result.body.ok, true)
  const official = result.body.stats.intelligence.official
  // The route is deepseek (via the deepseek-official alias), so its own pair wins
  // even though commandcode's is newer on disk.
  assert.equal(official.last.providerId, 'deepseek')
  assert.equal(official.last.comparison.status, 'match')
  assert.equal(official.recent.length, 1, 'only this provider history is listed')
})

test('the public baseline can be refreshed on demand (v1.34.4)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-aa-refresh-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  let aaRequests = 0
  stubFetch(t, (_n, url) => {
    if (String(url).includes('artificialanalysis.ai')) {
      aaRequests += 1
      return jsonResponse({
        data: [
          {
            id: 'm1',
            name: 'DeepSeek V4.1 Flash 1017 (Max)',
            slug: 'deepseek-v4-1-flash-1017',
            evaluations: { artificial_analysis_intelligence_index: 42 },
          },
        ],
        intelligence_index_version: '1.0',
        pagination: { has_more: false },
      })
    }
    return jsonResponse(LIVE_PAYLOAD)
  })
  const { captured } = harness(t, {
    config: {
      pollIntervalMs: 0,
      stats: { enabled: false, dshHome, intelligence: { apiKey: 'aa-test-key' } },
    },
  })
  const result = await bridge(captured, { action: 'baselineRefresh' })
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.baseline.available, true)
  assert.equal(result.body.baseline.error, null)
  assert.ok(aaRequests >= 1, 'AA was asked for the index')
})

test('a baseline refresh without an AA key refuses with a reason (v1.34.4)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-aa-nokey-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const { captured } = harness(t, {
    config: {
      pollIntervalMs: 0,
      stats: {
        enabled: false,
        dshHome,
        intelligence: { apiKey: '', apiKeyRef: 'TOKENLENS_TEST_NO_SUCH_KEY' },
      },
    },
  })
  const result = await bridge(captured, { action: 'baselineRefresh' })
  assert.equal(result.body.ok, false)
  assert.equal(result.body.error.code, 'missing-key')
})

test('the agent tool also exposes providerId and stats', async (t) => {
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { pollIntervalMs: 0, minRefreshIntervalMs: 0, defaultProvider: 'deepseek' },
  })
  providerFetch(t, {
    '/user/balance': () =>
      jsonResponse({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '10.00' }] }),
    '/inference/go/v1/usage': () => jsonResponse(LIVE_PAYLOAD),
  })
  const tool = captured.tools[0]
  const snapshot = await tool.execute({ action: 'snapshot' })
  assert.equal(snapshot.snapshot.provider.id, 'deepseek')
  assert.equal(snapshot.snapshot.balance.amount, 10)
  const byProvider = await tool.execute({ action: 'snapshot', providerId: 'opencode-go' })
  assert.equal(byProvider.snapshot.provider.id, 'opencode-go')
  assert.deepEqual(byProvider.snapshot.provider, { id: 'opencode-go', label: 'OpenCode', kind: 'windows' })
})

// ---- optional startup update check (v1.3.0) --------------------------------

test('the optional update check compares the published npm version', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-update-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0, providerStoreFile: join(dir, 'providers.json') },
  })
  const calls = stubFetch(t, (call, url) =>
    String(url).includes('registry.npmjs.org')
      ? jsonResponse({ name: 'dsh-tokenlens', version: '99.1.0' })
      : jsonResponse(LIVE_PAYLOAD),
  )

  const result = await bridge(captured, { action: 'updateCheck' })
  assert.equal(result.body.ok, true)
  assert.equal(result.body.update.current, PLUGIN_VERSION)
  assert.equal(result.body.update.latest, '99.1.0')
  assert.equal(result.body.update.available, true)
  assert.equal(result.body.update.error, null)
  assert.match(result.body.update.checkedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(
    calls.some((call) => String(call.url).includes('registry.npmjs.org')),
    true,
    'exactly the registry endpoint was asked',
  )

  const list = await bridge(captured, { action: 'providers' })
  assert.deepEqual(list.body.update, result.body.update, 'the management payload carries the same result')
  assert.equal(list.body.settings.updateCheck, false, 'a manual check never changes the setting')
  assert.equal(list.body.version, PLUGIN_VERSION, 'the providers payload names the running Host version')
})

test('the agent tool dispatches updateCheck to the registry, not to a usage read (v1.3.5)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-tool-update-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0, providerStoreFile: join(dir, 'providers.json') },
  })
  const calls = stubFetch(t, (call, url) =>
    String(url).includes('registry.npmjs.org') ? jsonResponse({ version: '99.2.0' }) : jsonResponse(LIVE_PAYLOAD),
  )
  const result = await captured.tools[0].execute({ action: 'updateCheck' })
  assert.equal(result.ok, true)
  assert.equal(result.update.latest, '99.2.0')
  assert.equal(result.update.available, true)
  assert.equal(
    calls.some((call) => String(call.url).includes('registry.npmjs.org')),
    true,
    'the tool asked the registry',
  )
  assert.equal(calls.some((call) => String(call.url).includes('opencode.ai')), false, 'no usage read happened')
})

test('a failed update check is reported, never thrown', async (t) => {  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-update-fail-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0, providerStoreFile: join(dir, 'providers.json') },
  })
  stubFetch(t, (call, url) =>
    String(url).includes('registry.npmjs.org') ? jsonResponse({}, 503) : jsonResponse(LIVE_PAYLOAD),
  )
  const result = await bridge(captured, { action: 'updateCheck' })
  assert.equal(result.body.ok, true, 'the bridge still answers ok')
  assert.equal(result.body.update.available, false)
  assert.equal(result.body.update.latest, null)
  assert.equal(result.body.update.error.code, 'http')
  assert.equal(result.body.update.error.retryable, true)
})

test('settingsUpdate toggles the optional update check and persists it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-update-setting-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storeFile = join(dir, 'providers.json')
  // Start explicitly disabled so the off→on transition is what triggers the check.
  await writeFile(
    storeFile,
    JSON.stringify({ version: 1, providers: {}, customProviders: {}, settings: { updateCheck: false } }),
    'utf8',
  )
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0, providerStoreFile: storeFile },
  })
  const stubCalls = stubFetch(t, (call, url) =>
    String(url).includes('registry.npmjs.org') ? jsonResponse({ version: '99.0.0' }) : jsonResponse(LIVE_PAYLOAD),
  )

  const rejected = await bridge(captured, { action: 'settingsUpdate', settings: { updateCheck: 'yes' } })
  assert.equal(rejected.status, 500)
  assert.equal(rejected.body.error.code, 'unsupported-provider')

  const saved = await bridge(captured, { action: 'settingsUpdate', settings: { updateCheck: true } })
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.settings.updateCheck, true)
  assert.equal(JSON.parse(await readFile(storeFile, 'utf8')).settings.updateCheck, true)

  // Turning it on runs one check immediately (async); give it a moment.
  await new Promise((resolve) => setTimeout(resolve, 80))
  const registryCalls = () => stubCalls.filter((call) => String(call.url).includes('registry.npmjs.org')).length
  assert.equal(registryCalls(), 1, 'turning the setting on performs one registry request')
  const list = await bridge(captured, { action: 'providers' })
  assert.equal(list.body.settings.updateCheck, true)
  assert.equal(list.body.update.latest, '99.0.0')

  // A later full-settings save (the client always sends every field) must not
  // re-request npm: only the off→on transition triggers the check.
  const resaved = await bridge(captured, { action: 'settingsUpdate', settings: { updateCheck: true, defaultView: 'data' } })
  assert.equal(resaved.body.ok, true)
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(registryCalls(), 1, 'saving other settings while enabled does not re-check')
})

test('concurrent update checks share one in-flight registry request', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-update-concurrent-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storeFile = join(dir, 'providers.json')
  // Explicitly disabled so the startup check does not add a request here.
  await writeFile(
    storeFile,
    JSON.stringify({ version: 1, providers: {}, customProviders: {}, settings: { updateCheck: false } }),
    'utf8',
  )
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0, providerStoreFile: storeFile },
  })
  const calls = stubFetch(t, (call, url) =>
    String(url).includes('registry.npmjs.org') ? jsonResponse({ version: '99.2.0' }) : jsonResponse(LIVE_PAYLOAD),
  )
  const [first, second] = await Promise.all([
    bridge(captured, { action: 'updateCheck' }),
    bridge(captured, { action: 'updateCheck' }),
  ])
  assert.equal(first.body.ok, true)
  assert.equal(second.body.ok, true)
  assert.equal(first.body.update.latest, '99.2.0')
  assert.deepEqual(second.body.update, first.body.update, 'both callers see the same UpdateInfo')
  assert.equal(
    calls.filter((call) => String(call.url).includes('registry.npmjs.org')).length,
    1,
    'a single registry request',
  )
})

test('the startup check runs by default and can be disabled explicitly', async (t) => {
  // Default (no persisted updateCheck): v1.3.1 checks once at activation.
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-update-default-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storeFile = join(dir, 'providers.json')
  await writeFile(storeFile, JSON.stringify({ version: 1, providers: {}, customProviders: {}, settings: {} }), 'utf8')
  // The startup check fires during activation, so the stub must be installed first.
  const calls = stubFetch(t, (call, url) =>
    String(url).includes('registry.npmjs.org') ? jsonResponse({ version: '99.5.0' }) : jsonResponse(LIVE_PAYLOAD),
  )
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0, providerStoreFile: storeFile },
  })
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(
    calls.some((call) => String(call.url).includes('registry.npmjs.org')),
    true,
    'one startup registry request by default',
  )
  const list = await bridge(captured, { action: 'providers' })
  assert.equal(list.body.settings.updateCheck, true)
  assert.equal(list.body.update.available, true)
  assert.equal(list.body.update.latest, '99.5.0')
})

test('an explicit updateCheck:false keeps the startup check silent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-update-off-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storeFile = join(dir, 'providers.json')
  await writeFile(
    storeFile,
    JSON.stringify({ version: 1, providers: {}, customProviders: {}, settings: { updateCheck: false } }),
    'utf8',
  )
  const calls = stubFetch(t, () => jsonResponse(LIVE_PAYLOAD))
  const { captured } = harness(t, {
    credentials: okCredentials,
    config: { minRefreshIntervalMs: 0, pollIntervalMs: 0, providerStoreFile: storeFile },
  })
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(
    calls.some((call) => String(call.url).includes('registry.npmjs.org')),
    false,
    'the opt-out is honored',
  )
  const list = await bridge(captured, { action: 'providers' })
  assert.equal(list.body.update, null)
  assert.equal(list.body.settings.updateCheck, false)
  const hello = await bridge(captured, { action: 'hello', origin: 'dsh-app://app' })
  assert.equal(hello.body.update, null)
})
