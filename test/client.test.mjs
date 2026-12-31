/**
 * Render smoke tests for the client half of dsh-tokenlens (v2).
 *
 * The browser bundle is a plain script that registers a factory on
 * `window.__ModuleLoader__`, so the test stands up the same surface: a stub
 * `window` (with fake timers), a stub React (hooks + `createElement`), a stub
 * primitives module, and a stub Cordis context that records what the plugin
 * registers and which dictionaries it registers.
 *
 * Two stub details matter here:
 *
 *   - `useEffect` runs its callback eagerly, so one render commits the same
 *     side effects a mounted component would (provider sync, lazy stats load).
 *     Assertions therefore inspect a second render taken after the store settled.
 *   - `useProjection` is supplied by the caller: the plugin learns the provider
 *     from that prop, exactly like the session-scoped composer slot does.
 *
 * Covered: provider-aware window/balance chip bodies, the monthly "—" of a
 * provider without a plan, provider switching (old answers dropped), silent
 * hiding for missing-key/unsupported-provider/disabled, the detail dialog
 * (plan header, allowance rows, credits, balance card, token statistics,
 * independent stats failure), refresh refreshing usage + stats, hidden-page
 * polling, and no-throw rendering of hostile wire data.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

/** A minimal React: enough for hooks and element construction. */
function stubReact() {
  const Fragment = Symbol('Fragment')
  return {
    Fragment,
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    memo: (component) => component,
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    // Effects run eagerly: this single render pass behaves like a committed
    // mount, which is what lets a test drive the shared store without a DOM.
    useEffect: (fn) => fn(),
    useRef: (initial) => ({ current: initial ?? null }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useId: () => 'test-id',
  }
}

/** Every primitive resolves to a callable placeholder; the tree only needs identity. */
function stubPrimitives() {
  return new Proxy(
    {},
    {
      get: (_target, name) => {
        if (String(name) === '__esModule') return true
        return (...args) => ({ __primitive: String(name), args })
      },
    },
  )
}

/** Collect every string in an element tree (children, props.children, and label-like props). */
function collectText(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out)
    return out
  }
  if (typeof node === 'object') {
    collectText(node.children, out)
    collectText(node.props?.children, out)
    // Slot/primitive props that hold element trees rather than children: the
    // stub Modal never renders, so its `footer` must be walked explicitly.
    for (const key of ['footer', 'body', 'header', 'actions']) collectText(node.props?.[key], out)
    for (const key of ['title', 'label', 'description']) {
      const value = node.props?.[key]
      if (typeof value === 'string') out.push(value)
    }
  }
  return out
}

/** Find the first element matching a predicate. */
function findElement(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (predicate(node)) return node
  return (
    findElement(node.children, predicate) ??
    findElement(node.props?.children, predicate) ??
    findElement(node.props?.footer, predicate) ??
    findElement(node.props?.body, predicate)
  )
}

/** Find every element matching a predicate. */
function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  findAll(node.children, predicate, out)
  findAll(node.props?.children, predicate, out)
  findAll(node.props?.footer, predicate, out)
  findAll(node.props?.body, predicate, out)
  return out
}

/** The text of one element, joined without separators. */
function textOf(node) {
  return collectText(node).join('')
}

/** The `{name}` placeholders the LocaleRuntime fills. */
function fillTemplate(template, params) {
  return String(template).replace(/\{(\w+)\}/g, (_, key) =>
    params !== undefined && params[key] !== undefined ? String(params[key]) : `{${key}}`,
  )
}

/** A translator over one captured dictionary, mirroring the locale seat's params. */
function translatorOf(dictionary) {
  return (key, params) => {
    const template = dictionary?.[key]
    if (typeof template !== 'string') return key
    return params === undefined ? template : fillTemplate(template, params)
  }
}

/** Wait for the controller's asynchronous calls to settle. */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 25))
}

/** A stats bucket with all six counters. */
function bucket(overrides = {}) {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, messages: 0, ...overrides }
}

/**
 * One allowance window, resetting `hours` from now.
 *
 * The extra 30 s keeps the floored countdown text ("2 小时 30 分后重置" …) stable
 * for the duration of a test: on a busy CI runner the first test can take ~1.4 s
 * between creating the fixture and rendering, which used to cross a whole-minute
 * boundary and turn 2h30m into 2h29m (Windows-only flake, v1.3.4).
 */
function windowFixture(percent, hoursFromNow, overrides = {}) {
  const remainingMs = Math.round(hoursFromNow * 3600000) + 30_000
  return {
    id: 'rolling',
    percent,
    status: 'ok',
    resetsAt: new Date(Date.now() + remainingMs).toISOString(),
    remainingMs,
    ...overrides,
  }
}

/**
 * The open-design period estimate (v1.5.0): the Host's local accumulation of
 * observed weekly windows, since Open Design serves no period-usage endpoint.
 */
function designPlanFixture(overrides = {}) {
  return {
    periodStart: '2026-11-02T09:53:18.000Z',
    periodEnd: '2026-12-02T09:53:18.000Z',
    usedCredits: 180000,
    estimatedUsd: 18,
    windows: 2,
    complete: true,
    since: '2026-11-02T09:53:18.000Z',
    limitPerWindow: 150000,
    // v1.6.0 documented-price context: a 0.5x model mix unlocks the full $120.
    monthlyCapUsd: 120,
    capPercent: 15,
    multiplier: 0.5,
    ...overrides,
  }
}

/** A v2 snapshot for one provider. */
function snapshotFixture(providerId = 'opencode-go') {
  const now = Date.now()
  const common = {
    ok: true,
    version: 2,
    fetchedAt: new Date(now - 60000).toISOString(),
    ageMs: 60000,
    stale: false,
    latencyMs: 87,
    source: 'api',
    key: { ref: 'OPENCODE_GO_API_KEY', source: 'credentials' },
  }
  if (providerId === 'deepseek') {
    return {
      ...common,
      provider: { id: 'deepseek', label: 'DeepSeek', kind: 'balance' },
      plan: null,
      windows: null,
      balance: { amount: 2.26, currency: 'CNY', granted: 0, toppedUp: 2.26 },
      credits: null,
      account: null,
      links: { console: 'https://platform.deepseek.com/usage' },
    }
  }
  if (providerId === 'deepseek-account') {
    return {
      ...common,
      provider: { id: 'deepseek-account', label: 'DeepSeek Account', kind: 'balance' },
      plan: null,
      windows: null,
      balance: {
        amount: 12.5,
        currency: 'CNY',
        wallets: [
          { currency: 'CNY', amount: 12.5 },
          { currency: 'USD', amount: 0.5 },
        ],
        bonus: [{ currency: 'CNY', amount: 2 }],
      },
      credits: null,
      account: { name: '', userName: '' },
      links: { console: 'https://platform.deepseek.com/usage' },
    }
  }
  if (providerId === 'open-design') {
    return {
      ...common,
      provider: { id: 'open-design', label: 'Open Design', kind: 'windows' },
      plan: null,
      windows: {
        rolling: windowFixture(12, 1.5),
        weekly: windowFixture(34, 48),
        monthly: null,
      },
      // OpenDesign is a WINDOWS provider that also reports a wallet balance.
      balance: { amount: 12.34, currency: 'USD' },
      credits: null,
      account: null,
      links: null,
    }
  }
  if (providerId === 'commandcode') {
    return {
      ...common,
      provider: { id: 'commandcode', label: 'Command Code', kind: 'windows' },
      plan: { id: 'beginner', label: 'Beginner' },
      windows: {
        // Command Code windows carry the provider-native dollar capacity.
        rolling: windowFixture(20, 2.5, { used: 0.5, cap: 2.5, unit: 'USD' }),
        weekly: windowFixture(45, 30, { used: 4.5, cap: 10, unit: 'USD' }),
        // v1.6.6: the monthly percentage is no longer unknown — the Host derives
        // the grant as `monthlyCredits + period spend` (see parseCommandCode), so
        // the month now carries a real percentage alongside its dollar capacity.
        monthly: {
          id: 'monthly',
          percent: 1.42,
          status: 'ok',
          resetsAt: new Date(now + 30 * 86400000).toISOString(),
          remainingMs: 30 * 86400000,
          used: 0.99,
          cap: 70,
          unit: 'USD',
        },
      },
      balance: null,
      credits: {
        remaining: 4.5,
        granted: 10,
        purchased: 0,
        // v1.7.3: the per-model allowance is advertising; the meter stays pooled.
        poolUsd: 10,
        allowanceUsd: 14,
        allowanceModel: 'deepseek/deepseek-v4.1-flash',
        allowanceBasis: 'model',
      },
      account: { name: '', userName: 'dev@example.com' },
      links: { console: 'https://commandcode.ai/dev%40example.com/settings/usage' },
    }
  }
  return {
    ...common,
    provider: { id: 'opencode-go', label: 'OpenCode', kind: 'windows' },
    plan: { id: 'individual-go-v1', label: 'Go' },
    windows: {
      rolling: windowFixture(2, 2.5),
      weekly: windowFixture(24, 30),
      monthly: windowFixture(32, 9 * 24),
    },
    balance: null,
    credits: null,
    account: null,
    links: { console: 'https://opencode.ai/console' },
  }
}

/** A bucket triple (`today` / `last30Days` / `allTime`). */
function triple(todayTotal, monthTotal, allTotal, messages = {}) {
  return {
    today: bucket({ total: todayTotal, messages: messages.today ?? 0 }),
    last30Days: bucket({ total: monthTotal, messages: messages.month ?? 0 }),
    allTime: bucket({ total: allTotal, messages: messages.all ?? 0 }),
  }
}

/** A cross-harness provider row (stats v3). */
function providerRow(providerId, label, todayTotal, monthTotal, allTotal, harnesses, messages = {}) {
  return { providerId, label, ...triple(todayTotal, monthTotal, allTotal, messages), harnesses }
}

/**
 * A stats payload matching the Host's v3 wire shape (provider-scoped,
 * cross-harness). Numbers follow the live sanity report:
 * DSH 489.2M/2.24B/2.6B, ZCode 48.0M/5.74B/5.74B,
 * combined 537.2M/7.98B/8.34B; opencode-go 489.2M/2.26B/3.14B.
 */
function statsFixture(overrides = {}) {
  const opencodeGo = providerRow('opencode-go', 'OpenCode', 489200000, 2260000000, 3140000000, {
    dsh: triple(489200000, 920000000, 1800000000, { today: 908, month: 5000, all: 12000 }),
    zcode: triple(0, 1340000000, 1340000000, { today: 0, month: 2000, all: 8000 }),
  })
  const commandcode = providerRow('commandcode', 'Command Code', 0, 5656000000, 5136000000, {
    dsh: triple(0, 1320000000, 800000000, { today: 0, month: 600, all: 900 }),
    zcode: triple(0, 4336000000, 4336000000, { today: 0, month: 3000, all: 6000 }),
  })
  // v1.7.0: a provider-scoped TPS series, so the chart follows the scope switch.
  // v1.7.7: 24 local-hour slots per day, driving the click-to-drill-down view.
  const speedHoursOf = (samples) => {
    const slots = Array.from({ length: 24 }, () => null)
    for (const [hour, tps, tokens, seconds] of samples) {
      slots[hour] = { outputTokens: tokens, seconds, tps, steps: 1 }
    }
    return slots
  }
  opencodeGo.speed = {
    byDay: [
      {
        day: '2026-10-24',
        outputTokens: 2000,
        seconds: 20,
        tps: 100,
        steps: 12,
        // v1.7.9: the first-token wait the decode-only rate excludes.
        ttftSeconds: 30,
        hours: speedHoursOf([
          [9, 120, 600, 5],
          [14, 80, 1400, 15],
        ]),
      },
      {
        day: '2026-10-25',
        outputTokens: 1500,
        seconds: 25,
        tps: 60,
        steps: 9,
        ttftSeconds: 25,
        hours: speedHoursOf([[11, 60, 1500, 25]]),
      },
    ],
    total: { outputTokens: 3500, seconds: 45, tps: 77.8, steps: 21, ttftSeconds: 55 },
  }
  return {
    version: 3,
    generatedAt: new Date(Date.now() - 5000).toISOString(),
    timezone: 'Asia/Shanghai',
    day: '2026-10-25',
    last30DaysStart: '2026-09-26',
    // v1.7.0: the output-speed (TPS) series behind the new trend chart.
    speed: {
      byDay: [
        { day: '2026-10-23', outputTokens: 1000, seconds: 20, tps: 50, steps: 10 },
        { day: '2026-10-24', outputTokens: 2000, seconds: 20, tps: 100, steps: 12 },
        { day: '2026-10-25', outputTokens: 1500, seconds: 25, tps: 60, steps: 9 },
      ],
      total: { outputTokens: 4500, seconds: 65, tps: 69.2, steps: 31 },
    },
    // All-harness totals (include ZCode rows that map to no provider row).
    today: bucket({ total: 537214344, messages: 1028 }),
    last30Days: bucket({ total: 7983000000, messages: 11000 }),
    allTime: bucket({ total: 8343000000, messages: 21706 }),
    // Cross-harness provider rows: DSH + mapped ZCode contributions combined.
    providers: [opencodeGo, commandcode],
    harnesses: [
      {
        harnessId: 'dsh',
        label: 'DSH',
        today: bucket({ total: 489200000, messages: 908 }),
        last30Days: bucket({ total: 2240000000, messages: 5600 }),
        allTime: bucket({ total: 2600000000, messages: 12900 }),
      },
      {
        harnessId: 'zcode',
        label: 'ZCode',
        today: bucket({ total: 48014344, messages: 120 }),
        last30Days: bucket({ total: 5743000000, messages: 5000 }),
        allTime: bucket({ total: 5743000000, messages: 8806 }),
        error: null,
      },
    ],
    // DSH-only attribution (providers/models keep the v1 keys, DSH-scoped).
    models: [
      {
        key: 'opencode-go/deepseek-v4.1-flash',
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        today: { total: 300000000, messages: 400 },
        last30Days: { total: 500000000, messages: 900 },
        allTime: { total: 662839698, messages: 1699 },
      },
      {
        key: 'commandcode/Kimi-K3',
        providerId: 'commandcode',
        modelId: 'Kimi-K3',
        today: { total: 0, messages: 0 },
        last30Days: { total: 250000000, messages: 300 },
        allTime: { total: 300000000, messages: 800 },
      },
    ],
    zcode: {
      dbPath: 'C:/Users/x/.zcode/cli/db/db.sqlite',
      available: true,
      error: null,
      rows: 9,
      cached: false,
      providerAliases: { 'opencode-go-chat': 'opencode-go' },
      mappedProviders: [
        providerRow('opencode-go', 'OpenCode', 0, 1340000000, 1340000000, {}),
        providerRow('commandcode', 'Command Code', 0, 4336000000, 4336000000, {}),
      ],
      unmapped: [
        providerRow('bigmodel-start-plan', 'BigModel Start Plan', 48014344, 67000000, 67000000, {}),
      ],
    },
    scan: {
      sessions: 5,
      scanned: 2,
      reused: 3,
      skipped: 0,
      failures: [],
      bytes: 1,
      frames: 2,
      durationMs: 5,
      zcode: { available: true, rows: 9, durationMs: 7, cached: false, error: null },
    },
    ...overrides,
  }
}

/**
 * Providers the Host maps onto an already-configured DSH model-settings route
 * (v0.13.0): `providerId → dshProviderId`. Every other provider is plugin-only.
 */
const DSH_MANAGED_ROUTES = {
  'opencode-go': 'opencode-go/opencode',
  commandcode: 'commandcode',
  deepseek: 'deepseek/deepseek-official',
}

/**
 * One provider entry of the v0.9.0/v0.10.0/v0.13.0 management payload.
 *
 * v0.14.0: the client no longer edits credentials at all, so the fixture carries
 * no apiKey/baseURL fields — only the status hints (`hasKey`/`keySource`) and the
 * DSH route hints (`dshManaged`/`dshProviderId`).
 */
function providerEntry(overrides = {}) {
  const providerId = overrides.providerId ?? 'opencode-go'
  // A DSH-managed entry carries the route id the key + endpoint are inherited
  // from; every other provider is plugin-only and omits the hint as `false`.
  const dshManaged =
    overrides.dshManaged !== undefined
      ? overrides.dshManaged === true
      : Object.prototype.hasOwnProperty.call(DSH_MANAGED_ROUTES, providerId)
  const entry = {
    providerId,
    label: 'OpenCode',
    shortLabel: 'OC',
    kind: 'windows',
    enabled: true,
    hasKey: true,
    keySource: 'env',
    consoleUrl: 'https://opencode.ai/console',
    builtin: true,
    ...overrides,
    dshManaged,
    dshProviderId: dshManaged ? (overrides.dshProviderId ?? DSH_MANAGED_ROUTES[providerId] ?? null) : null,
  }
  // A relabeled fixture keeps a coherent short label unless the test overrides it.
  if (overrides.shortLabel === undefined && overrides.label !== undefined) entry.shortLabel = overrides.label
  return entry
}

/**
 * The v0.15.0 `dshProviders` discovery list: every route registered in the DSH
 * model settings, in registration order. A supported route names the plugin
 * provider it is backed by (`usageProviderId`); a route without a usage adapter
 * has `supported:false` and no `usageProviderId`.
 */
function dshProvidersFixture() {
  return [
    { providerId: 'opencode-go/opencode', label: 'OpenCode Go', supported: true, usageProviderId: 'opencode-go' },
    { providerId: 'commandcode', label: 'Command Code', supported: true, usageProviderId: 'commandcode' },
    {
      providerId: 'deepseek/deepseek-official',
      label: 'DeepSeek Official',
      supported: true,
      usageProviderId: 'deepseek',
    },
    // DSH-configured routes with no usage adapter yet: read-only muted rows.
    { providerId: 'anthropic/claude', label: 'Anthropic', supported: false, usageProviderId: null },
    { providerId: 'zai', label: 'Z.ai', supported: false, usageProviderId: null },
  ]
}

/** The v0.10.0 `{action:'providers'}` payload: every shipped provider, mixed states. */
function providersFixture(overrides = {}) {
  return {
    ok: true,
    settings: {
      labelStyle: 'short',
      defaultView: 'chart',
      defaultScope: 'provider',
      detailsExpanded: 'auto',
      detailsWindow: 'total',
    },
    storeFile: 'C:/Users/x/.dsh/dsh-tokenlens/providers.json',
    storeFileDisplay: '~/.dsh/dsh-tokenlens/providers.json',
    dshProviders: dshProvidersFixture(),
    providers: [
      providerEntry({ subscribed: true }),
      providerEntry({
        providerId: 'commandcode',
        label: 'Command Code',
        shortLabel: 'CC',
        enabled: false,
        hasKey: false,
        keySource: 'none',
        subscribed: false,
        consoleUrl: 'https://commandcode.ai/settings/usage',
      }),
      providerEntry({
        providerId: 'deepseek',
        label: 'DeepSeek',
        shortLabel: 'DS',
        kind: 'balance',
        hasKey: true,
        keySource: 'credentials',
        consoleUrl: 'https://platform.deepseek.com/usage',
      }),
      providerEntry({
        providerId: 'deepseek-account',
        label: 'DeepSeek Account',
        shortLabel: 'DSA',
        kind: 'balance',
        hasKey: true,
        keySource: 'service',
        consoleUrl: '',
      }),
      providerEntry({
        providerId: 'openrouter',
        label: 'OpenRouter',
        shortLabel: 'OR',
        kind: 'balance',
        enabled: true,
        hasKey: false,
        keySource: 'none',
        consoleUrl: 'https://openrouter.ai/settings/credits',
      }),
      providerEntry({
        providerId: 'moonshot',
        label: 'Moonshot Kimi',
        shortLabel: 'MS',
        kind: 'balance',
        enabled: false,
        hasKey: false,
        keySource: 'none',
        consoleUrl: '',
      }),
    ],
    ...overrides,
  }
}

/**
 * One v0.16.0 custom usage-adapter entry as the Host lists it. The wire carries
 * display/credential hints only (no declaration paths), so this fixture is
 * identity + `custom:true`; tests may add a declaration tail to exercise the
 * defensive prefill of a future Host.
 */
function customProviderEntry(overrides = {}) {
  const providerId = overrides.providerId ?? 'my-gw'
  return {
    providerId,
    label: 'My Gateway',
    shortLabel: 'MG',
    kind: 'balance',
    enabled: true,
    hasKey: true,
    keySource: 'env',
    apiKeyRef: `${providerId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`,
    baseURL: 'https://gw.example.com',
    consoleUrl: '',
    builtin: false,
    custom: true,
    dshManaged: false,
    dshProviderId: null,
    note: '',
    ...overrides,
  }
}

/** The providers payload with one custom adapter appended (v0.16.0). */
function providersFixtureWithCustomEntry(entry) {
  const payload = providersFixture()
  payload.providers = [...payload.providers, entry]
  return payload
}

/** The same payload, with the custom adapter's id added to the DSH discovery. */
function providersFixtureWithDshCustom(entry) {
  const payload = providersFixtureWithCustomEntry(entry)
  payload.dshProviders = [
    ...dshProvidersFixture(),
    { providerId: entry.providerId, label: entry.label, supported: true, usageProviderId: entry.providerId },
  ]
  payload.providers = payload.providers.map((provider) =>
    provider.providerId === entry.providerId
      ? { ...provider, dshManaged: true, dshProviderId: entry.providerId }
      : provider,
  )
  return payload
}

/**
 * The providers payload with the Open Design entry (v1.3.5): only this provider
 * carries a `workspaceId`, which is the wire capability flag for the input.
 */
function providersFixtureWithWorkspace(overrides = {}) {
  const payload = providersFixture()
  const workspaceId = typeof overrides.workspaceId === 'string' ? overrides.workspaceId : 'ws_existing'
  payload.providers = [
    ...payload.providers,
    providerEntry({
      providerId: 'open-design',
      label: 'Open Design',
      shortLabel: 'OD',
      kind: 'windows',
      enabled: true,
      hasKey: false,
      keySource: 'none',
      consoleUrl: 'https://open-design.ai/cloud/dashboard',
      workspaceId,
      dshManaged: false,
    }),
  ]
  return payload
}

/** The default Host handler: provider-aware usage + a healthy stats payload. */
function defaultHandler() {
  return (payload) => {
    if (payload.action === 'hello') {
      return { ok: true, plugin: 'dsh-tokenlens', version: '0.5.0', bridge: '/api/tokenlens', snapshot: snapshotFixture(payload.providerId) }
    }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture()
    if (payload.action === 'settingsUpdate') {
      const base = providersFixture()
      const settings = { ...base.settings, ...payload.settings }
      return providersFixture({ settings })
    }
    if (payload.action === 'providerUpdate') return providersFixture()
    if (payload.action === 'providerTest') return { ok: true, snapshot: snapshotFixture(payload.providerId) }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  }
}

/**
 * Stand up a stub page and load the bundle.
 *
 * @param handler - `(payload) => envelope`; may throw to simulate a transport failure.
 */
function loadPlugin(handler = defaultHandler()) {
  const calls = []
  const intervals = []
  const clearedIntervals = []
  const timeouts = []
  const windowListeners = []
  let registration

  const window = {
    __ModuleLoader__: {
      load(value) {
        registration = value
      },
    },
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms })
      return intervals.length
    },
    clearInterval: (id) => {
      clearedIntervals.push(id)
    },
    setTimeout: (fn, ms) => {
      timeouts.push({ fn, ms })
      return timeouts.length
    },
    clearTimeout: () => {},
    addEventListener: (type, fn) => {
      windowListeners.push({ type, fn })
    },
    removeEventListener: (type, fn) => {
      const index = windowListeners.findIndex((entry) => entry.type === type && entry.fn === fn)
      if (index >= 0) windowListeners.splice(index, 1)
    },
    open: () => ({}),
  }

  globalThis.fetch = async (url, init) => {
    const payload = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ url: String(url), payload })
    const envelope = await handler(payload)
    // A handler may answer a non-2xx HTTP status, like the Host's error route:
    // `{__httpStatus: 500, __body: {ok:false, error, snapshot}}`.
    if (envelope !== null && typeof envelope === 'object' && Number.isSafeInteger(envelope.__httpStatus)) {
      return { ok: false, status: envelope.__httpStatus, text: async () => JSON.stringify(envelope.__body ?? null) }
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(envelope) }
  }

  const source = readFileSync(join(import.meta.dirname, '..', 'client.js'), 'utf8')
  const evaluate = new Function('window', source)
  evaluate(window)
  assert.equal(registration?.id, 'dsh-tokenlens', 'the bundle registers the package id')

  const react = stubReact()
  // v1.7.0: the dialog portals to <body>. The stub records the call and returns
  // the node unchanged so the rendered tree keeps its shape for the assertions.
  const portalCalls = []
  const reactDom = {
    createPortal(node, container) {
      portalCalls.push({ node, container })
      return node
    },
  }
  const require = (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return reactDom
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives()
    throw new Error(`unexpected require(${JSON.stringify(name)})`)
  }
  const api = registration.factory(require)
  assert.deepEqual(api.inject, ['slots', 'locale'])

  const registered = []
  const dictionaries = {}
  const effects = []
  const ctx = {
    effect: (fn) => {
      const disposer = fn()
      effects.push(disposer)
      return disposer
    },
    locale: {
      register: (namespace, dictionary) => {
        dictionaries[namespace] = dictionary
        return () => {}
      },
      bind: () => (key) => key,
      getSnapshot: () => ({ locale: 'zh' }),
    },
    slots: {
      inject: (_name, callback) => {
        callback()
        return () => {}
      },
      register: (options, component) => {
        registered.push({ options, component })
        return () => {}
      },
    },
  }
  api.apply(ctx)

  return {
    calls,
    intervals,
    clearedIntervals,
    timeouts,
    dictionaries,
    effects,
    /** Every react-dom `createPortal` call the bundle made (v1.7.0). */
    portalCalls,
    /** Fire one window event registered by the bundle (e.g. `focus`). */
    fireWindowEvent(type, event = undefined) {
      for (const listener of windowListeners.filter((entry) => entry.type === type)) {
        listener.fn(event)
      }
    },
    /** Whether the bundle currently has a listener of one window-event type. */
    hasWindowListener(type) {
      return windowListeners.some((entry) => entry.type === type)
    },
    /** The registered entry for one slot selector. */
    find(predicate) {
      return registered.find((entry) => predicate(entry.options))
    },
    /** The captured zh dictionary rendered through the locale seat's params. */
    t: translatorOf(dictionaries['dsh-tokenlens']?.zh),
    /** Run every effect disposer so timers/listeners do not leak between tests. */
    dispose() {
      for (const disposer of effects) {
        try {
          if (typeof disposer === 'function') disposer()
        } catch {
          /* disposal must not mask a test failure */
        }
      }
    },
  }
}

/** The composer-dock entry component plus its registered options. */
function dockOf(plugin) {
  const entry = plugin.find((options) => options.name === 'conversation.composer.dock')
  assert.ok(entry, 'the plugin registers a composer-dock entry')
  return entry
}

/** The detail-dialog entry component plus its registered options. */
function dialogOf(plugin) {
  const entry = plugin.find((options) => options.name === 'conversation.input.overlay')
  assert.ok(entry, 'the plugin registers a composer-overlay entry')
  return entry
}

/** Props the dock slot supplies; `useProjection` names the selected provider. */
function chipProps(plugin, providerId) {
  return {
    t: plugin.t,
    sessionId: 'session-1',
    useProjection: () => ({ next: { provider: providerId, model: 'm' } }),
  }
}

/** Render the chip for one provider. */
function renderChip(plugin, providerId) {
  return dockOf(plugin).component(chipProps(plugin, providerId))
}

/** Render the chip, wait for its provider sync to settle and render again. */
async function settleChip(plugin, providerId) {
  renderChip(plugin, providerId)
  await settle()
  return renderChip(plugin, providerId)
}

/** Click the chip's button, opening the dialog. */
function clickChip(plugin, providerId) {
  const tree = renderChip(plugin, providerId)
  const button = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-chip')
  assert.ok(button, 'the chip carries a clickable button')
  button.props.onClick()
}

/** Render the dialog, wait for its lazy loads to settle and render again. */
async function settleDialog(plugin, providerId) {
  await settleChip(plugin, providerId)
  clickChip(plugin, providerId)
  const render = () => dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
  render() // first paint: mounts the dialog and starts its lazy usage/stats loads
  await settle()
  return render()
}

/** All recorded bridge actions, in order. */
function actions(plugin) {
  return plugin.calls.map((call) => call.payload.action)
}

/** The footer console-link element of the dialog. */
function consoleLinkOf(tree) {
  return findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-console')
}

/** Re-render the dialog from the current store state. */
function renderDialog(plugin) {
  return dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
}

/** The 管理 button of the usage dialog. */
function manageButtonOf(tree) {
  return findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-manage')
}

/** The composer-chip brand span. */
function brandOf(tree) {
  return findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-brand')
}

/** One pill of the management page's chip-label-style selector (`short` / `full`). */
function labelStyleOptionOf(tree, style) {
  return findElement(tree, (element) => element.props?.['data-label-style'] === style)
}

/** One management section tab (`providers` / `settings`, v0.29.0). */
function manageTabOf(tree, tab) {
  return findElement(tree, (element) => element.props?.['data-manage-tab'] === tab)
}

/** Switch the management section tab; returns the dialog tree after the click. */
function switchManageTab(plugin, tree, tab) {
  const option = manageTabOf(tree, tab)
  assert.ok(option, `the ${tab} management tab is rendered`)
  if (option.props['data-active'] !== 'true') option.props.onClick()
  return renderDialog(plugin)
}

/** Render the management page, then open the 插件设置 tab. */
async function settleSettingsTab(plugin, providerId = 'opencode-go') {
  const tree = await settleManagement(plugin, providerId)
  return switchManageTab(plugin, tree, 'settings')
}

/** Render the management page, then open the 模型能力监测 tab (v1.15.0). */
async function settleIntelligenceTab(plugin, providerId = 'opencode-go') {
  const tree = await settleManagement(plugin, providerId)
  return switchManageTab(plugin, tree, 'intelligence')
}

/** One 插件设置 row by its field name (v0.29.0). */
function settingsRowOf(tree, field) {
  return findElement(tree, (element) => element.props?.['data-settings-row'] === field)
}

/** One option of a 插件设置 row. */
function settingOptionOf(tree, field, value) {
  return findElement(
    tree,
    (element) => element.props?.['data-setting'] === field && element.props?.['data-value'] === value,
  )
}

/** The ← 返回 button of the management page. */
function backButtonOf(tree) {
  return findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-back')
}

/** Render the dialog, switch to the provider management page and settle the list load. */
async function settleManagement(plugin, providerId = 'opencode-go') {
  const tree = await settleDialog(plugin, providerId)
  const button = manageButtonOf(tree)
  assert.ok(button, 'the usage dialog offers a 管理 button')
  button.props.onClick()
  await settle()
  return renderDialog(plugin)
}

/** One provider card of the management page. */
function providerCardOf(tree, providerId) {
  return findElement(
    tree,
    (element) => element.props?.className === 'dsh-tokenlens-provider-card' && element.props['data-provider'] === providerId,
  )
}

/** Every provider card, in render order. */
function providerCardsOf(tree) {
  return findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-provider-card')
}

/** Expand the editor of one provider; returns the dialog tree after the click. */
function expandProvider(plugin, tree, providerId) {
  const card = providerCardOf(tree, providerId)
  assert.ok(card, `provider ${providerId} is listed`)
  const toggle = findElement(card, (element) => element.props?.className === 'dsh-tokenlens-provider-toggle')
  assert.ok(toggle, `provider ${providerId} has an expand toggle`)
  toggle.props.onClick()
  return renderDialog(plugin)
}

/** An editor input by its data attribute (`data-provider-shortlabel`, `data-provider-consoleurl`, …). */
function providerInputOf(tree, attr, providerId) {
  return findElement(tree, (element) => element.props?.[attr] === providerId)
}

/** The inherited-model-settings note of one DSH-managed provider. */
function inheritedNoteOf(tree, providerId) {
  return findElement(tree, (element) => element.props?.['data-provider-inherited'] === providerId)
}

/** The "no DSH route found" hint of one plugin-only provider (v0.14.0). */
function unmanagedHintOf(tree, providerId) {
  return findElement(tree, (element) => element.props?.['data-provider-unmanaged'] === providerId)
}

/** The primary 「DSH 模型设置中的供应商」 section (v0.15.0). */
function dshSectionOf(tree) {
  return findElement(
    tree,
    (element) => element.props?.className === 'dsh-tokenlens-dsh-section dsh-tokenlens-manage-section',
  )
}

/** The secondary 「插件适配器（DSH 未配置）」 section (v0.15.0). */
function presetSectionOf(tree) {
  return findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-preset-section')
}

/** The expand/collapse toggle of the secondary preset section (v0.15.0). */
function presetToggleOf(tree) {
  return findElement(tree, (element) => element.props?.['data-preset-toggle'] === 'true')
}

/** One read-only row of a DSH-only (unsupported) route (v0.15.0). */
function dshUnsupportedRowOf(tree, providerId) {
  return findElement(tree, (element) => element.props?.['data-dsh-route'] === providerId)
}

/** Expand the collapsed preset section; returns the dialog tree after the click. */
function expandPresetSection(plugin, tree) {
  const toggle = presetToggleOf(tree)
  assert.ok(toggle, 'the preset adapter section toggle is rendered')
  toggle.props.onClick()
  return renderDialog(plugin)
}

/** One provider-list filter tab (`configured` / `builtin` / `all`), v0.17.0. */
function providerFilterOf(tree, filter) {
  return findElement(tree, (element) => element.props?.['data-provider-filter'] === filter)
}

/** Switch the provider-list filter; returns the dialog tree after the click. */
function switchProviderFilter(plugin, tree, filter) {
  const tab = providerFilterOf(tree, filter)
  assert.ok(tab, `the ${filter} filter tab is rendered`)
  tab.props.onClick()
  return renderDialog(plugin)
}

/** Render the management page, then switch to the 全部 tab (the union list). */
async function settleManagementAll(plugin, providerId = 'opencode-go') {
  const tree = await settleManagement(plugin, providerId)
  return switchProviderFilter(plugin, tree, 'all')
}

/** Render the management page, then switch to the 内置 tab (built-in presets). */
async function settleManagementBuiltin(plugin, providerId = 'opencode-go') {
  const tree = await settleManagement(plugin, providerId)
  return switchProviderFilter(plugin, tree, 'builtin')
}

/** The 已配置 tab's empty state (v0.17.0), or undefined when configured rows exist. */
function configuredEmptyStateOf(tree) {
  return findElement(tree, (element) => element.props?.['data-filter-empty'] === 'configured')
}

/** The 添加自定义用量适配器 button (v0.16.0). */
function customAddButtonOf(tree) {
  return findElement(tree, (element) => element.props?.['data-custom-add'] === 'true')
}

/** The 「自定义适配器」 section (v0.16.0). */
function customSectionOf(tree) {
  return findElement(
    tree,
    (element) => element.props?.className === 'dsh-tokenlens-custom-section dsh-tokenlens-manage-section',
  )
}

/** The 删除 button of one custom provider's editor (v0.16.0). */
function customDeleteButtonOf(tree, providerId) {
  return findElement(tree, (element) => element.props?.['data-custom-delete'] === providerId)
}

/** Expand the editor of one custom provider card; returns the dialog tree after the click. */
function expandCustomProvider(plugin, tree, providerId) {
  const card = providerCardOf(tree, providerId)
  assert.ok(card, `custom provider ${providerId} is listed`)
  const toggle = findElement(card, (element) => element.props?.className === 'dsh-tokenlens-provider-toggle')
  assert.ok(toggle, `custom provider ${providerId} has an expand toggle`)
  toggle.props.onClick()
  return renderDialog(plugin)
}

/** A button inside the expanded editor of one provider. */
function editorButtonOf(tree, className) {
  return findElement(tree, (element) => element.props?.className === className)
}

/** One entry of `fields` from the last recorded bridge call carrying them. */
function lastCallWith(plugin, action) {
  for (let index = plugin.calls.length - 1; index >= 0; index -= 1) {
    if (plugin.calls[index].payload.action === action) return plugin.calls[index].payload
  }
  return undefined
}

test('the plugin registers the agreed seats and a complete zh/en dictionary', async () => {
  const plugin = loadPlugin()
  try {
    await settle()
    const dock = dockOf(plugin)
    assert.deepEqual(
      { name: dock.options.name, id: dock.options.id, order: dock.options.order, locale: dock.options.locale },
      { name: 'conversation.composer.dock', id: 'tokenlens', order: 5, locale: 'dsh-tokenlens' },
    )
    const dialog = dialogOf(plugin)
    assert.deepEqual(
      { name: dialog.options.name, id: dialog.options.id, order: dialog.options.order, locale: dialog.options.locale },
      {
        name: 'conversation.input.overlay',
        id: 'dsh-tokenlens-dialog',
        order: 3,
        locale: 'dsh-tokenlens',
      },
    )
    const dictionary = plugin.dictionaries['dsh-tokenlens']
    assert.ok(dictionary, 'the locale namespace is registered')
    assert.deepEqual(Object.keys(dictionary.zh).sort(), Object.keys(dictionary.en).sort(), 'zh and en agree on every key')

    const hello = plugin.calls.find((call) => call.payload.action === 'hello')
    assert.ok(hello, 'the client announces itself on activation')
    assert.equal(hello.url, 'api/tokenlens', 'the bridge URL is document-relative')
    assert.equal(typeof hello.payload.origin, 'string')
    assert.equal(typeof hello.payload.primitives, 'number')
    assert.equal(hello.payload.locale, 'zh', 'hello reports the app locale')
    assert.equal(hello.payload.providerId, undefined, 'before a projection is known the Host default is used')
    assert.deepEqual(actions(plugin).includes('snapshot'), true)
    assert.equal(
      plugin.calls.filter((call) => call.payload.action === 'providers').length,
      1,
      'the controller loads the providers payload once at startup for the persisted chip label style',
    )
  } finally {
    plugin.dispose()
  }
})

test('the chip shows the provider label and the three window percentages', async () => {
  // Regression: the chip used the plan tier "Go" as the provider brand.
  const plugin = loadPlugin()
  try {
    const tree = await settleChip(plugin, 'opencode-go')
    const text = textOf(tree)
    assert.match(text, /OpenCode/, 'the chip brand is the provider name, not the plan tier')
    assert.doesNotMatch(text, /^Go /, 'the plan tier Go must not replace the provider label')
    assert.match(text, /5时 2%/)
    assert.match(text, /周 24%/)
    assert.match(text, /月 32%/)
    const dot = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-dot')
    assert.equal(dot.props['data-level'], 'normal', 'a healthy plan paints a normal dot')
    assert.equal(findElement(tree, (element) => element.props?.['data-composer-stat'] === 'tokenlens') !== undefined, true)

    const snapshots = plugin.calls.filter((call) => call.payload.action === 'snapshot')
    assert.equal(snapshots.length >= 1, true)
    assert.equal(
      snapshots.some((call) => call.payload.providerId === 'opencode-go'),
      true,
      'snapshot calls carry the selected providerId',
    )
    assert.equal(
      plugin.calls.some((call) => call.payload.action === 'hello' && call.payload.providerId === 'opencode-go'),
      true,
      'the hello announcement is refreshed with the selected providerId',
    )
  } finally {
    plugin.dispose()
  }
})

test('a balance provider renders the money instead of percentages', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleChip(plugin, 'deepseek')
    const text = textOf(tree)
    assert.match(text, /DeepSeek/)
    assert.match(text, /¥2\.26/)
    assert.doesNotMatch(text, /5时/)
    const dot = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-dot')
    assert.equal(dot.props['data-level'], 'normal')
  } finally {
    plugin.dispose()
  }
})

test('a provider without a monthly plan renders an em dash for it', async () => {
  // A provider whose upstream reports no monthly window still gets a row; the
  // missing percentage renders as an em dash rather than a fabricated 0%.
  const base = snapshotFixture('commandcode')
  const snapshot = {
    ...base,
    windows: {
      ...base.windows,
      monthly: { id: 'monthly', percent: null, status: 'unknown', resetsAt: null, remainingMs: null },
    },
  }
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture()
    return { ok: true, snapshot }
  })
  try {
    const tree = await settleChip(plugin, 'commandcode')
    const text = textOf(tree)
    assert.match(text, /CC/)
    assert.match(text, /5时 20%/)
    assert.match(text, /周 45%/)
    assert.match(text, /月 —/)
  } finally {
    plugin.dispose()
  }
})

test('switching providers refetches and drops the previous numbers', async () => {
  const plugin = loadPlugin()
  try {
    const first = await settleChip(plugin, 'opencode-go')
    assert.match(textOf(first), /5时 2%/)

    const second = await settleChip(plugin, 'commandcode')
    const text = textOf(second)
    assert.match(text, /CC/)
    assert.match(text, /5时 20%/)
    assert.doesNotMatch(text, /5时 2%/, 'the previous provider snapshot is dropped')
    assert.equal(
      plugin.calls.some((call) => call.payload.action === 'snapshot' && call.payload.providerId === 'commandcode'),
      true,
      'the new provider is requested',
    )
  } finally {
    plugin.dispose()
  }
})

test('a console-cookie provider gets a masked cookie field, not a key field (v1.6.5)', async () => {
  // Xiaomi MiMo's quota API is cookie-authenticated, so the management page must
  // ask for a Cookie header, say the inference key will not work, and warn that
  // it expires. The value stays write-only like the Control Key.
  const updates = []
  const payload = () =>
    providersFixture({
      providers: [
        providerEntry({ subscribed: true }),
        providerEntry({
          providerId: 'xiaomi-token-plan-cn',
          label: 'Xiaomi MiMo',
          shortLabel: 'MiMo',
          hasKey: false,
          keySource: 'none',
          baseURL: 'https://token-plan-cn.xiaomimimo.com',
          apiKeyRef: 'XIAOMI_MIMO_COOKIE',
          consoleUrl: 'https://platform.xiaomimimo.com',
          supportsConsoleCookie: true,
          dshManaged: false,
        }),
      ],
    })
  const plugin = loadPlugin((call) => {
    if (call.action === 'hello') return { ok: true }
    if (call.action === 'stats') return { ok: true, stats: statsFixture() }
    if (call.action === 'providers') return payload()
    if (call.action === 'providerUpdate') {
      updates.push(call)
      return payload()
    }
    return { ok: true, snapshot: snapshotFixture(call.providerId) }
  })
  try {
    let tree = await settleManagementAll(plugin)
    // An unconfigured provider lives behind the 全部 filter tab.
    tree = switchProviderFilter(plugin, tree, 'all')
    tree = expandPresetSection(plugin, tree)
    tree = expandProvider(plugin, tree, 'xiaomi-token-plan-cn')
    const input = providerInputOf(tree, 'data-provider-consolecookie', 'xiaomi-token-plan-cn')
    assert.ok(input, 'the console-cookie input is rendered')
    assert.equal(input.props.type, 'password', 'the cookie is masked')
    assert.equal(input.props.value, '', 'the Host never echoes a stored secret back')
    const text = textOf(tree)
    assert.match(text, /控制台 Cookie/, 'the field is labelled as a console cookie')
    assert.match(text, /推理 Key 读不到额度接口/, 'the hint warns that an inference key cannot work')
    assert.match(text, /24 小时/, 'the hint states the cookie lifetime')

    // It is the same write-only slot: typing sends `apiKey` exactly once.
    input.props.onChange({ target: { value: '  api-platform_serviceToken=abc; userId=1  ' } })
    tree = renderDialog(plugin)
    const saveButton = editorButtonOf(tree, 'dsh-tokenlens-save')
    assert.equal(saveButton.props.disabled, false, 'a typed cookie enables the save button')
    saveButton.props.onClick()
    await settle()
    assert.equal(updates.length, 1, 'one update is sent')
    assert.deepEqual(updates[0].update, { apiKey: 'api-platform_serviceToken=abc; userId=1' })
    assert.equal(updates[0].providerId, 'xiaomi-token-plan-cn')
  } finally {
    plugin.dispose()
  }
})

test('unsupported-provider keeps a "local stats only" chip so the stats stay reachable (v1.6.5)', async () => {
  // GitHub issue #1: an adapter-less provider used to hide the chip silently, but
  // the chip is the ONLY entry point to the local token statistics — so 319M
  // tokens of real data became unreachable while that provider was selected.
  const plugin = loadPlugin((payload) =>
    payload.action === 'hello'
      ? { ok: true }
      : {
          ok: false,
          error: { code: 'unsupported-provider', message: 'provider "mystery" has no usage adapter', retryable: false },
          snapshot: null,
        },
  )
  try {
    const tree = await settleChip(plugin, 'mystery')
    assert.notEqual(tree, null, 'the chip must NOT be hidden for unsupported-provider')
    const text = textOf(tree)
    assert.match(text, /仅本机统计/, 'it says the plugin only has local statistics here')
    assert.equal(
      plugin.calls.some((call) => call.payload.providerId === 'mystery'),
      true,
      'the provider was still reported to the Host',
    )
  } finally {
    plugin.dispose()
  }
})

test('an unsupported provider opens the dialog and its local stats sections render', async () => {
  // The chip is only useful if it actually leads to the statistics.
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture()
    return {
      ok: false,
      error: { code: 'unsupported-provider', message: 'provider "mystery" has no usage adapter', retryable: false },
      snapshot: null,
    }
  })
  try {
    const tree = await settleDataDialog(plugin, 'mystery')
    const text = textOf(tree)
    // The stats summary + details are snapshot-independent, so they still render.
    assert.match(text, /本机 Token 用量/, 'the local token section is reachable')
    assert.match(text, /按 Harness/, 'the per-harness breakdown rendered')
  } finally {
    plugin.dispose()
  }
})

test('missing-key and disabled hide the chip as well', async () => {
  for (const code of ['missing-key', 'disabled']) {
    const plugin = loadPlugin((payload) =>
      payload.action === 'hello'
        ? { ok: true }
        : { ok: false, error: { code, message: code, retryable: false }, snapshot: null },
    )
    try {
      const tree = await settleChip(plugin, 'opencode-go')
      assert.equal(tree, null, `the chip is hidden for ${code}`)
    } finally {
      plugin.dispose()
    }
  }
})

test('a workspace-scoped provider missing its config keeps a 「待配置」 chip as the way in (v1.3.5)', async () => {
  const plugin = loadPlugin((payload) =>
    payload.action === 'hello'
      ? { ok: true }
      : {
          ok: false,
          error: { code: 'missing-key', message: 'OpenDesign quota needs a workspace id', retryable: false },
          snapshot: null,
        },
  )
  try {
    const tree = await settleChip(plugin, 'open-design')
    assert.ok(tree, 'the chip stays so the user can open the guidance')
    assert.match(textOf(tree), /待配置/, 'it reads as a setup step, not a read failure')
    const button = findElement(tree, (element) => element.props?.['data-needs-config'] === 'true')
    assert.ok(button, 'the chip is marked as needing configuration')
    // Every other provider keeps the protocol's silent hiding.
    assert.equal(await settleChip(plugin, 'opencode-go'), null, 'other providers still hide the chip')
  } finally {
    plugin.dispose()
  }
})

test('open-design shows the accumulated period Design Plan estimate (v1.5.0)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture()
    return {
      ok: true,
      snapshot: { ...snapshotFixture(payload.providerId), designPlan: designPlanFixture() },
    }
  })
  try {
    const tree = await settleDataDialog(plugin, 'open-design')
    const row = findElement(tree, (element) => element.props?.['data-capacity-designplan'] === 'true')
    assert.ok(row, 'the period estimate row renders')
    const text = textOf(tree)
    assert.match(text, /本期 Design Plan 累计/, 'it is labelled as a period accumulation')
    // v1.6.0: usage against the documented cap, not a bare number.
    assert.match(text, /\$18\.00 \/ \$120\.00/, 'usage is shown against the documented cap')
    assert.match(text, /15%/, 'the share of the documented cap is shown')
    assert.match(text, /按 0\.5× 倍率模型计价/, 'the multiplier that set the cap is named')
    assert.match(text, /已覆盖本账期全部窗口/, 'coverage is stated when the period start was observed')
    // The row carries the credits-based pricing explanation as its tooltip (v1.34.9).
    assert.match(
      String(row.props.title),
      /按服务端记录的 credits 与官方模型的当前倍率折算标价/,
      'the tooltip explains the pricing',
    )
  } finally {
    plugin.dispose()
  }
})

test('a partial period estimate says only the observed windows are counted', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture()
    return {
      ok: true,
      snapshot: {
        ...snapshotFixture(payload.providerId),
        designPlan: designPlanFixture({ complete: false, since: '2026-11-09T09:53:18.000Z', windows: 1 }),
      },
    }
  })
  try {
    const tree = await settleDataDialog(plugin, 'open-design')
    assert.match(textOf(tree), /仅统计已观测的 1 个窗口/)
  } finally {
    plugin.dispose()
  }
})

test('no other provider renders a period estimate, and an absent field renders no row', async () => {
  const plugin = loadPlugin()
  try {
    // OpenCode's snapshot carries no designPlan field at all.
    const tree = await settleDataDialog(plugin, 'opencode-go')
    assert.equal(
      findElement(tree, (element) => element.props?.['data-capacity-designplan'] === 'true'),
      undefined,
      'only open-design reports a period estimate',
    )
  } finally {
    plugin.dispose()
  }
})

test('the dialog lists windows, plan header and today/all-time token statistics', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const text = textOf(tree)
    assert.doesNotMatch(text, /is not defined/, 'no identifier leaks from a builder')
    assert.match(text, /OpenCode/, 'the dialog title is the provider label')
    assert.match(text, /套餐：Go/, 'the plan header comes from the snapshot')
    assert.match(text, /5 小时/)
    assert.match(text, /本周/)
    assert.match(text, /本月/)
    assert.match(text, /2%/)
    assert.match(text, /24%/)
    assert.match(text, /32%/)
    assert.match(text, /2 小时 30 分后重置/)
    assert.match(text, /1 天 6 小时后重置/)
    assert.match(text, /9 天后重置/)
    assert.match(text, /上次更新：/)
    // The dialog is two explicitly labelled sections: provider-side capacity and
    // machine-local DSH + ZCode session records.
    assert.match(text, /套餐容量/)
    assert.match(text, /数据来自供应商接口（服务端权威）/)
    assert.match(text, /本机 Token 用量/)
    assert.match(text, /本机各 Harness 记录/)
    assert.match(text, /DSH \+ ZCode/)
    assert.match(text, /全部 Harness/)
    assert.match(text, /当前供应商 · 全部 Harness/)
    // OpenCode reports percentages only: no provider-native money line.
    assert.doesNotMatch(text, /\$/, 'no dollar capacity for OpenCode')

    const rows = findAll(tree, (element) => element.props?.['data-window'] !== undefined)
    assert.deepEqual(
      rows.map((row) => row.props['data-window']),
      ['rolling', 'weekly', 'monthly'],
    )
    const fills = findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-bar-fill')
    assert.deepEqual(
      fills.map((fill) => [fill.props['data-level'], fill.props.style.width]),
      [
        ['normal', '2%'],
        ['normal', '24%'],
        ['normal', '32%'],
      ],
    )

    // Token statistics: lazily loaded when the dialog opened. The default scope
    // is PROVIDER-SCOPED ACROSS HARNESSES: opencode-go tokens from DSH + ZCode.
    assert.equal(
      plugin.calls.filter((call) => call.payload.action === 'stats').length,
      1,
      'the dialog loads stats on open (and not before)',
    )
    assert.ok(
      plugin.calls.findIndex((call) => call.payload.action === 'stats') >
        plugin.calls.findIndex((call) => call.payload.action === 'snapshot'),
      'stats load after usage',
    )
    assert.match(text, /本机 Token 用量/)
    assert.match(text, /今日/)
    assert.match(text, /最近30天/)
    assert.match(text, /总计/)
    const cardsOf = (node) =>
      findAll(node, (element) => element.props?.className === 'dsh-tokenlens-card').map((card) => textOf(card))
    const providerCards = cardsOf(tree)
    assert.equal(providerCards.length, 3, 'three time-window cards')
    assert.match(providerCards[0], /489\.200M/, 'provider-scope today across harnesses')
    assert.match(providerCards[1], /2\.260B/, 'provider-scope last 30 days across harnesses')
    assert.match(providerCards[2], /3\.140B/, 'provider-scope all-time across harnesses')
    assert.match(text, /当前供应商 · 全部 Harness：OpenCode/, 'the cards are captioned by provider scope')

    // Harness breakdown reflects the provider scope: DSH + ZCode contributions
    // to THIS provider row (three windows each).
    const harnessRows = findAll(tree, (element) => element.props?.['data-harness'] !== undefined)
    assert.deepEqual(
      harnessRows.map((row) => row.props['data-harness']),
      ['dsh', 'zcode'],
    )
    assert.deepEqual(
      detailsRowCellsOf(tree, 'DSH'),
      [['今日', '489.200M'], ['最近30天', '920.000M'], ['总计', '1.800B']],
      'DSH contribution within the provider row',
    )
    assert.deepEqual(
      detailsRowCellsOf(tree, 'ZCode'),
      [['今日', '0'], ['最近30天', '1.340B'], ['总计', '1.340B']],
      'ZCode contribution within the provider row',
    )
    assert.match(text, /按 Harness/)
    assert.match(text, /DSH 按供应商/)
    assert.match(text, /DSH Top 模型/)
    // v0.22.1: this fixture has no subscription, so provider scope keeps the
    // fixed 30-day model column.
    assert.deepEqual(
      detailsRowCellsOf(tree, 'deepseek-v4.1-flash'),
      [['今日', '300.000M'], ['最近30天', '500.000M'], ['总计', '662.840M']],
      'top models keep the 30-day column without a subscription',
    )
    assert.doesNotMatch(text, /BigModel Start Plan/, 'unmapped ZCode providers do not enter provider scope')

    // Switch to 全部 Harness: all-harness cards, harness rows, unmapped ZCode note.
    const providerTab = findElement(
      tree,
      (element) => element.props?.className === 'dsh-tokenlens-scope-option' && element.props['data-scope'] === 'provider',
    )
    assert.equal(providerTab.props['data-active'], 'true', 'provider scope is the default')
    const allTab = findElement(
      tree,
      (element) => element.props?.className === 'dsh-tokenlens-scope-option' && element.props['data-scope'] === 'all',
    )
    allTab.props.onClick()
    const allTree = dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    const allText = textOf(allTree)
    const allCards = cardsOf(allTree)
    assert.match(allCards[0], /537\.214M/, 'all-harness today total')
    assert.match(allCards[1], /7\.983B/, 'all-harness last-30-day total')
    assert.match(allCards[2], /8\.343B/, 'all-harness all-time total')
    assert.match(allText, /全部 Harness 合计/)
    assert.deepEqual(
      detailsRowCellsOf(allTree, 'DSH'),
      [['今日', '489.200M'], ['最近30天', '2.240B'], ['总计', '2.600B']],
      'all-harness DSH row',
    )
    assert.deepEqual(
      detailsRowCellsOf(allTree, 'ZCode'),
      [['今日', '48.014M'], ['最近30天', '5.743B'], ['总计', '5.743B']],
      'all-harness ZCode row',
    )
    assert.match(allText, /未归属到 DSH 供应商的本机用量/, 'the generalised unmapped note appears in all-harness scope')
    assert.match(allText, /BigModel Start Plan/)
    assert.deepEqual(
      detailsRowCellsOf(allTree, 'BigModel Start Plan'),
      [['今日', '48.014M'], ['最近30天', '67.000M'], ['总计', '67.000M']],
    )
    assert.match(allText, /仅计入全部 Harness 合计/)

    // DSH provider breakdown rows also show the three windows.
    assert.deepEqual(
      detailsRowCellsOf(tree, 'OpenCode'),
      [['今日', '489.200M'], ['最近30天', '2.260B'], ['总计', '3.140B']],
    )
    assert.deepEqual(
      detailsRowCellsOf(tree, 'Command Code'),
      [['今日', '0'], ['最近30天', '5.656B'], ['总计', '5.136B']],
    )
    assert.match(text, /输入/)
    assert.match(text, /输出/)
    assert.match(text, /缓存读/)
    const providerColumn = detailsBlockOf(tree, 'providers')
    const breakdown = findAll(
      providerColumn,
      (element) => (element.props?.className ?? '').split(' ').includes('dsh-tokenlens-details-table-row'),
    )
    assert.deepEqual(
      breakdown.map((row) => textOf(row).includes('OpenCode')),
      [true, false],
    )
    assert.match(text, /deepseek-v4\.1-flash/, 'top models are listed')
    assert.match(text, /插件 v0\.5\.0/, 'the plugin version comes from the hello envelope')
    assert.ok(findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-console'))
    assert.ok(findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-refresh'))
  } finally {
    plugin.dispose()
  }
})

test('a command code dialog shows the dollar capacity and the derived monthly percent (v1.6.6)', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDialog(plugin, 'commandcode')
    const text = textOf(tree)
    assert.match(text, /Command Code/)
    assert.match(text, /套餐：Beginner/)
    // v1.7.16: the account name is no longer part of the capacity header.
    assert.doesNotMatch(text, /账户：dev@example\.com/)
    assert.match(text, /加购 \$0\.00/)
    // v1.7.4: 剩余/本月额度 were removed — only the purchased amount stays.
    assert.doesNotMatch(text, /剩余 \$4\.50/)
    assert.doesNotMatch(text, /本月额度 \$10\.00/)
    // v1.7.5: the provider-native dollar line ($used / $cap) is gone from every
    // window row — the percentage already states the position, and the money
    // figures only invited comparison with the credits card.
    assert.doesNotMatch(text, /\$0\.50 \/ \$2\.50/)
    assert.doesNotMatch(text, /\$4\.50 \/ \$10\.00/)
    assert.doesNotMatch(text, /\$0\.99 \/ \$70\.00/)
    assert.equal(
      findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-capacity-money').length,
      0,
      'no window row carries a dollar capacity any more',
    )
    // The percentage is what remains, and the month still carries its own.
    assert.match(text, /1\.4%/)
    const percents = findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-percent')
    assert.equal(percents.length, 3)
    assert.deepEqual(
      percents.map((element) => element.props['data-level']),
      ['normal', 'normal', 'normal'],
      'a barely-used month is not a warning',
    )
  } finally {
    plugin.dispose()
  }
})

test('a balance provider dialog shows a balance card instead of window rows', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDataDialog(plugin, 'deepseek')
    const text = textOf(tree)
    assert.match(text, /DeepSeek/)
    assert.match(text, /账户余额/)
    assert.match(text, /¥2\.26/)
    assert.match(text, /充值 ¥2\.26/)
    assert.equal(findAll(tree, (element) => element.props?.['data-window'] !== undefined).length, 0, 'no window rows')
    assert.ok(findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-balance'))
    assert.match(text, /套餐容量/, 'the capacity section stays for balance providers')
    assert.match(text, /本机 Token 用量/, 'the local-usage section stays for balance providers')
    // This provider has no stats row, so the provider scope falls back to the
    // all-harness totals and says so.
    const cards = findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-card').map((card) => textOf(card))
    assert.equal(cards.length, 3)
    assert.match(cards[0], /537\.214M/, 'the provider scope falls back to the all-harness totals')
    assert.match(text, /当前供应商（DeepSeek）没有本机记录/)
    const providerTab = findElement(
      tree,
      (element) => element.props?.className === 'dsh-tokenlens-scope-option' && element.props['data-scope'] === 'provider',
    )
    assert.equal(providerTab.props['data-active'], 'true')
    const allTab = findElement(
      tree,
      (element) => element.props?.className === 'dsh-tokenlens-scope-option' && element.props['data-scope'] === 'all',
    )
    allTab.props.onClick()
    const allTree = dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    const allCards = findAll(allTree, (element) => element.props?.className === 'dsh-tokenlens-card').map((card) => textOf(card))
    assert.match(allCards[2], /8\.343B/)
    assert.match(textOf(allTree), /全部 Harness 合计/)
  } finally {
    plugin.dispose()
  }
})

test('a platform-account balance lists wallets and bonus', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    return { ok: true, snapshot: snapshotFixture('deepseek-account') }
  })
  try {
    const tree = await settleDialog(plugin, 'deepseek-account')
    const text = textOf(tree)
    assert.match(text, /DeepSeek Account/)
    assert.match(text, /账户余额/)
    assert.match(text, /¥12\.50/)
    assert.match(text, /钱包：¥12\.50 · \$0\.50/)
    assert.match(text, /奖励：¥2\.00/)
  } finally {
    plugin.dispose()
  }
})

test('open-design puts the period estimate in the monthly chip percentage (v1.5.1)', async () => {
  // Open Design reports no monthly window upstream; the Host derives one from the
  // accumulated period estimate so the chip's existing "月 N%" slot carries it.
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture()
    const snapshot = snapshotFixture('open-design')
    return {
      ok: true,
      snapshot: {
        ...snapshot,
        windows: {
          ...snapshot.windows,
          monthly: {
            id: 'monthly',
            percent: 8.8,
            status: 'ok',
            resetsAt: '2026-12-02T09:53:18.000Z',
            remainingMs: 2572402335,
          },
        },
        designPlan: designPlanFixture({
          usedCredits: 52813,
          estimatedUsd: 5.2813,
          periodLimitCredits: 600000,
          percent: 8.8,
        }),
      },
    }
  })
  try {
    const chip = await settleChip(plugin, 'open-design')
    const text = textOf(chip)
    assert.match(text, /月 8\.8%/, 'the chip shows the monthly percentage')
    assert.match(text, /周 35%|周 34%/, 'the weekly window still renders')
    // v1.7.1: the hover detail is a NATIVE title on the button (a Tooltip bubble
    // overflowed narrow docks and flickered the conversation area).
    const button = findElement(chip, (element) => element.props?.className === 'dsh-tokenlens-chip')
    assert.match(String(button.props.title), /本月 8\.8%/, 'the hover detail carries the monthly percentage too')

    // The dialog shows the monthly row with the period reset date.
    const tree = await settleDialog(plugin, 'open-design')
    const monthly = findElement(tree, (element) => element.props?.['data-window'] === 'monthly')
    assert.ok(monthly, 'the monthly row renders')
    assert.match(textOf(monthly), /8\.8%/)
  } finally {
    plugin.dispose()
  }
})

test('a windows provider with a wallet balance shows it in the capacity card and chip tooltip', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    return { ok: true, snapshot: snapshotFixture('open-design') }
  })
  try {
    // Chip: the body keeps the two allowance percentages (a third money piece
    // would crowd it); the balance lives in the hover detail only.
    const chip = await settleChip(plugin, 'open-design')
    const button = findElement(chip, (element) => element.props?.className === 'dsh-tokenlens-chip')
    assert.ok(button, 'the chip renders')
    // textOf() also reads props.title, so check the visible metric pieces only.
    const visible = findAll(button, (element) => element.props?.className === 'dsh-tokenlens-metric')
      .map((element) => textOf(element))
      .join('')
    assert.doesNotMatch(visible, /12\.34/, 'the chip body does not repeat the balance')
    // v1.7.1: the hover detail is the button's native title (no Tooltip bubble).
    assert.match(String(button.props.title), /Open Design · 5 小时 12% · 本周 34% · 本月 — · \$12\.34$/)
    assert.match(String(button.props.title), /\$12\.34/, 'the balance is part of the chip hover detail')

    // Dialog: the balance is one extra row of the 套餐容量 card, after the windows.
    const tree = await settleDialog(plugin, 'open-design')
    const text = textOf(tree)
    assert.match(text, /Open Design/)
    assert.match(text, /套餐容量/)
    assert.match(text, /账户余额/)
    assert.match(text, /\$12\.34/)
    assert.match(text, /5 小时/, 'the allowance windows still render')
    assert.match(text, /本周/)
    const balanceRow = findElement(tree, (element) => element.props?.['data-capacity-balance'] === 'true')
    assert.ok(balanceRow, 'the capacity card gains one balance row')
    assert.match(textOf(balanceRow), /账户余额/)
    assert.match(textOf(balanceRow), /\$12\.34/)
    // The standalone balance card stays exclusive to balance-kind providers.
    assert.equal(findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-balance'), undefined)
    const windowRows = findAll(tree, (element) => element.props?.['data-window'] !== undefined)
    assert.deepEqual(
      windowRows.map((row) => row.props['data-window']),
      ['rolling', 'weekly', 'monthly'],
      'the three allowance rows keep rendering next to the balance row',
    )
    const rowsContainer = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-rows')
    assert.ok(rowsContainer, 'the windows render in the rows container')
    const rowChildren = rowsContainer.children ?? rowsContainer.props?.children ?? []
    assert.equal(rowChildren.length, 4, 'three allowance rows plus the balance row')
    assert.equal(rowChildren[3].props['data-capacity-balance'], 'true', 'the balance row comes after the windows')
  } finally {
    plugin.dispose()
  }
})

test('the footer console link follows the selected provider', async () => {
  // OpenCode: the provider console.
  {
    const plugin = loadPlugin()
    try {
      const tree = await settleDialog(plugin, 'opencode-go')
      const link = consoleLinkOf(tree)
      assert.equal(link.props.href, 'https://opencode.ai/console')
      assert.equal(link.props.target, '_blank')
      assert.equal(link.props['aria-label'], '打开 OpenCode 控制台')
      assert.match(textOf(link), /打开 OpenCode 控制台/)
    } finally {
      plugin.dispose()
    }
  }
  // Command Code: the account's usage page from snapshot.links.console.
  {
    const plugin = loadPlugin()
    try {
      const tree = await settleDialog(plugin, 'commandcode')
      const link = consoleLinkOf(tree)
      assert.equal(link.props.href, 'https://commandcode.ai/dev%40example.com/settings/usage')
      assert.equal(link.props['aria-label'], '打开 Command Code 用量页')
      assert.match(textOf(link), /打开 Command Code 用量页/)
    } finally {
      plugin.dispose()
    }
  }
  // DeepSeek: the platform page.
  {
    const plugin = loadPlugin()
    try {
      const tree = await settleDialog(plugin, 'deepseek')
      const link = consoleLinkOf(tree)
      assert.equal(link.props.href, 'https://platform.deepseek.com/usage')
      assert.match(textOf(link), /打开 DeepSeek 平台/)
    } finally {
      plugin.dispose()
    }
  }
})

test('the console link is hidden when links are missing or junk', async () => {
  // Old payload / v2 Host: no `links` at all → no unrelated fallback link.
  {
    const plugin = loadPlugin((payload) => {
      if (payload.action === 'hello') return { ok: true }
      if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
      const snapshot = snapshotFixture(payload.providerId)
      const { links, ...withoutLinks } = snapshot
      return { ok: true, snapshot: withoutLinks }
    })
    try {
      const tree = await settleDialog(plugin, 'opencode-go')
      assert.equal(consoleLinkOf(tree), undefined, 'no console link without a wire links.console')
    } finally {
      plugin.dispose()
    }
  }
  // Junk links (non-http URL shapes) must never become the anchor href.
  for (const junk of ['javascript:alert(1)', 'not-a-url', 42, null]) {
    const plugin = loadPlugin((payload) => {
      if (payload.action === 'hello') return { ok: true }
      if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
      return { ok: true, snapshot: { ...snapshotFixture(payload.providerId), links: { console: junk } } }
    })
    try {
      const tree = await settleDialog(plugin, 'deepseek')
      assert.equal(consoleLinkOf(tree), undefined, `junk ${JSON.stringify(junk)} produces no link`)
    } finally {
      plugin.dispose()
    }
  }
})

test('switching providers updates the console link', async () => {
  const plugin = loadPlugin()
  try {
    const first = await settleDialog(plugin, 'opencode-go')
    assert.equal(consoleLinkOf(first).props.href, 'https://opencode.ai/console')

    // The provider switch replaces the snapshot; the open dialog re-renders with
    // the new href/label.
    await settleChip(plugin, 'commandcode')
    await settle()
    const switched = dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    const link = consoleLinkOf(switched)
    assert.equal(link.props.href, 'https://commandcode.ai/dev%40example.com/settings/usage')
    assert.match(textOf(link), /打开 Command Code 用量页/)

    await settleChip(plugin, 'deepseek')
    await settle()
    const platform = dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    assert.equal(consoleLinkOf(platform).props.href, 'https://platform.deepseek.com/usage')
    assert.match(textOf(consoleLinkOf(platform)), /打开 DeepSeek 平台/)
  } finally {
    plugin.dispose()
  }
})

test('a picker alias reuses the canonical provider snapshot', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    // The Host answers the default (unreported) provider request with the
    // canonical `deepseek` snapshot, while the picker will report
    // `deepseek-official` (the verified alias).
    return { ok: true, snapshot: snapshotFixture('deepseek') }
  })
  try {
    await settle() // the apply-time default snapshot is on screen before the chip mounts
    const tree = await settleChip(plugin, 'deepseek-official')
    assert.match(textOf(tree), /¥2\.26/)
    // v1.7.2: a model report legitimately refetches (the monthly allowance
    // depends on it), so only a PROVIDER-driven refetch would be a regression.
    assert.equal(
      plugin.calls.some(
        (call) =>
          call.payload.action === 'snapshot' &&
          call.payload.providerId === 'deepseek-official' &&
          call.payload.modelId === undefined,
      ),
      false,
      'the canonical snapshot is reused instead of refetching the alias',
    )
  } finally {
    plugin.dispose()
  }
})

test('a stats failure shows its own banner without hiding the usage content', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      return { ok: false, error: { code: 'stats-unavailable', message: 'token statistics are disabled', retryable: false } }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    const text = textOf(tree)
    assert.match(text, /5 小时/, 'the usage rows are still rendered')
    assert.match(text, /2 小时 30 分后重置/)
    assert.match(text, /Token 统计不可用/, 'the stats failure has its own banner')
    assert.match(text, /token statistics are disabled/)
    assert.equal(findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-card').length, 0)
  } finally {
    plugin.dispose()
  }
})

test('a ZCode failure keeps the provider (DSH) rows and marks ZCode unavailable', async () => {
  const zcodeError = {
    code: 'stats-unavailable',
    message: 'ZCode database unavailable: no such file or directory',
    retryable: true,
  }
  const dshOnly = statsFixture()
  const failingStats = statsFixture({
    today: bucket({ total: 489200000, messages: 908 }),
    last30Days: bucket({ total: 2240000000, messages: 5600 }),
    allTime: bucket({ total: 2600000000, messages: 12900 }),
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        ...triple(489200000, 920000000, 1800000000),
        harnesses: { dsh: triple(489200000, 920000000, 1800000000) },
      },
    ],
    harnesses: [
      {
        harnessId: 'dsh',
        label: 'DSH',
        today: bucket({ total: 489200000, messages: 908 }),
        last30Days: bucket({ total: 2240000000, messages: 5600 }),
        allTime: bucket({ total: 2600000000, messages: 12900 }),
      },
      {
        harnessId: 'zcode',
        label: 'ZCode',
        today: bucket(),
        last30Days: bucket(),
        allTime: bucket(),
        error: zcodeError,
      },
    ],
    zcode: { dbPath: 'C:/Users/x/.zcode/cli/db/db.sqlite', available: false, error: zcodeError, mappedProviders: [], unmapped: [], rows: null, cached: false },
    models: dshOnly.models,
  })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true, version: '0.5.0' }
    if (payload.action === 'stats') return { ok: true, stats: failingStats }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const text = textOf(tree)
    assert.doesNotMatch(text, /is not defined/)
    // Provider scope still shows the DSH side of the opencode-go row.
    const cards = findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-card').map((card) => textOf(card))
    assert.match(cards[0], /489\.200M/, 'the provider cards still use the DSH contribution')
    assert.match(cards[1], /920\.000M/)
    assert.match(cards[2], /1\.800B/)
    assert.deepEqual(
      detailsRowCellsOf(tree, 'DSH'),
      [['今日', '489.200M'], ['最近30天', '920.000M'], ['总计', '1.800B']],
      'the DSH harness row still renders',
    )
    assert.doesNotMatch(text, /5\.74B/, 'no stale ZCode totals')
    const rows = findAll(tree, (element) => element.props?.['data-harness'] !== undefined)
    assert.deepEqual(
      rows.map((row) => row.props['data-harness']),
      ['dsh'],
      'provider scope only lists harnesses with last-30-day usage',
    )
    // Switching to all-harness scope still surfaces the failing harness.
    const allTab = findElement(
      tree,
      (element) => element.props?.className === 'dsh-tokenlens-scope-option' && element.props['data-scope'] === 'all',
    )
    allTab.props.onClick()
    const allTree = dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    const allText = textOf(allTree)
    assert.match(allText, /不可用/, 'the failing harness is visible in all-harness scope')
    assert.match(allText, /检查本机 Harness 数据源后点刷新重试/, 'and carries the retry hint')
    // A failing harness is one full-width colspan row inside the harness table.
    const errorRow = findElement(allTree, (element) => element.props?.['data-harness'] === 'zcode')
    assert.ok(errorRow, 'the failing harness row renders')
    assert.equal(errorRow.props.className.includes('dsh-tokenlens-harness-error-row'), true)
    const errorCell = findElement(errorRow, (element) => element.type === 'td')
    assert.equal(errorCell.type, 'td')
    assert.ok(errorCell.props.colSpan >= 2, 'the error row spans the whole table')
  } finally {
    plugin.dispose()
  }
})

test('a ZCode-only provider row keeps DSH muted in the provider harness breakdown', async () => {
  const base = statsFixture()
  const zcodeOnly = {
    providerId: 'bigmodel-start-plan',
    label: 'BigModel Start Plan',
    ...triple(10000000, 20000000, 20000000),
    harnesses: { zcode: triple(10000000, 20000000, 20000000) },
  }
  const stats = statsFixture({ providers: [...base.providers, zcodeOnly] })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'bigmodel-start-plan')
    const text = textOf(tree)
    const cards = findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-card').map((card) => textOf(card))
    assert.match(cards[0], /10\.000M/, 'provider-scope cards use the ZCode-only row')
    assert.match(cards[1], /20\.000M/)
    assert.match(cards[2], /20\.000M/)
    assert.match(text, /当前供应商 · 全部 Harness：BigModel Start Plan/)
    assert.equal(
      findElement(tree, (element) => element.props?.['data-harness'] === 'dsh'),
      undefined,
      'DSH has no usage in the last 30 days, so its row is hidden',
)
    assert.deepEqual(
      detailsRowCellsOf(tree, 'ZCode'),
      [['今日', '10.000M'], ['最近30天', '20.000M'], ['总计', '20.000M']],
    )
    assert.doesNotMatch(text, /未归属到 DSH 供应商/, 'unmapped providers are not part of provider scope')
  } finally {
    plugin.dispose()
  }
})

test('an arbitrary harness list renders in Host order with labels and totals', async () => {
  const harnesses = [
    { harnessId: 'dsh', label: 'DSH', today: bucket({ total: 500000000 }), last30Days: bucket({ total: 2000000000 }), allTime: bucket({ total: 2500000000, messages: 12000 }) },
    { harnessId: 'zcode', label: 'ZCode', today: bucket({ total: 48000000 }), last30Days: bucket({ total: 5743000000 }), allTime: bucket({ total: 5743000000, messages: 8806 }) },
    { harnessId: 'opencode', label: 'OpenCode CLI', today: bucket({ total: 12000000 }), last30Days: bucket({ total: 300000000 }), allTime: bucket({ total: 400000000, messages: 1200 }) },
    { harnessId: 'codex', label: 'Codex', today: bucket({ total: 1000000 }), last30Days: bucket({ total: 50000000 }), allTime: bucket({ total: 60000000, messages: 120 }) },
  ]
  const opencodeGo = {
    providerId: 'opencode-go',
    label: 'OpenCode',
    ...triple(489200000, 2260000000, 3140000000),
    harnesses: {
      dsh: triple(489200000, 920000000, 1800000000),
      zcode: triple(0, 1340000000, 1340000000),
      opencode: triple(12000000, 300000000, 400000000),
    },
  }
  const stats = statsFixture({ harnesses, providers: [opencodeGo] })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const text = textOf(tree)
    assert.match(text, /DSH \+ ZCode \+ OpenCode CLI \+ Codex/, 'the subtitle lists the active harness labels')
    const rows = findAll(tree, (element) => element.props?.['data-harness'] !== undefined)
    assert.deepEqual(
      rows.map((row) => row.props['data-harness']),
      ['dsh', 'zcode', 'opencode'],
      'provider scope keeps the Host order but drops harnesses without last-30-day usage',
    )
    assert.deepEqual(
      detailsRowCellsOf(tree, 'OpenCode CLI'),
      [['今日', '12.000M'], ['最近30天', '300.000M'], ['总计', '400.000M']],
      'a non-DSH/ZCode provider split renders',
    )

    // The all-harness scope shows every harness total (including those without a
    // provider split) in the same Host order.
    const allTab = findElement(
      tree,
      (element) => element.props?.className === 'dsh-tokenlens-scope-option' && element.props['data-scope'] === 'all',
    )
    allTab.props.onClick()
    const allTree = dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    assert.deepEqual(
      detailsRowCellsOf(allTree, 'Codex'),
      [['今日', '1.000M'], ['最近30天', '50.000M'], ['总计', '60.000M']],
      'the Codex row shows its totals in all-harness scope',
    )
    assert.deepEqual(
      findAll(allTree, (element) => element.props?.['data-harness'] !== undefined).map(
        (row) => row.props['data-harness'],
      ),
      ['dsh', 'zcode', 'opencode', 'codex'],
    )
  } finally {
    plugin.dispose()
  }
})

test('an unknown harness id falls back to the raw id as its label', async () => {
  const base = statsFixture()
  const harnesses = [
    { harnessId: 'weird-agent', today: bucket({ total: 5000000 }), last30Days: bucket({ total: 15000000 }), allTime: bucket({ total: 20000000, messages: 5 }) },
    { harnessId: 'dsh', label: 'DSH', today: bucket({ total: 1000000 }), last30Days: bucket({ total: 5000000 }), allTime: bucket({ total: 10000000 }) },
  ]
  const provider = {
    providerId: 'opencode-go',
    label: 'OpenCode',
    ...triple(489200000, 2260000000, 3140000000),
    harnesses: { dsh: triple(489200000, 920000000, 1800000000), 'weird-agent': triple(5000000, 15000000, 20000000) },
  }
  const stats = statsFixture({ harnesses, providers: [provider] })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const text = textOf(tree)
    assert.match(text, /weird-agent \+ DSH/, 'the raw id is used when the wire has no label')
    const weirdRow = findElement(tree, (element) => element.props?.['data-harness'] === 'weird-agent')
    assert.ok(weirdRow, 'the unknown harness renders a row')
    assert.match(textOf(weirdRow), /weird-agent/)
    assert.deepEqual(
      detailsRowCellsOf(tree, 'weird-agent'),
      [['今日', '5.000M'], ['最近30天', '15.000M'], ['总计', '20.000M']],
      'its provider split renders too',
    )
  } finally {
    plugin.dispose()
  }
})

test('a provider with no last-30-day harness usage shows the empty hint', async () => {
  const provider = {
    providerId: 'commandcode',
    label: 'Command Code',
    ...triple(0, 0, 1000),
    harnesses: {},
  }
  const stats = statsFixture({ providers: [provider] })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'commandcode')
    assert.match(
      textOf(tree),
      /该供应商最近 30 天在本机各 Harness 没有用量/,
      'the empty provider breakdown explains why no harness rows render',
    )
  } finally {
    plugin.dispose()
  }
})

test('a per-harness error row stays muted while the other harnesses render', async () => {
  const harnesses = [
    { harnessId: 'dsh', label: 'DSH', today: bucket({ total: 500000000 }), last30Days: bucket({ total: 2000000000 }), allTime: bucket({ total: 2500000000, messages: 12000 }) },
    {
      harnessId: 'opencode',
      label: 'OpenCode CLI',
      today: bucket(),
      last30Days: bucket(),
      allTime: bucket(),
      error: { code: 'stats-unavailable', message: 'OpenCode CLI database unavailable', retryable: true },
    },
  ]
  const stats = statsFixture({
    harnesses,
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        ...triple(489200000, 2260000000, 3140000000),
        harnesses: { dsh: triple(489200000, 920000000, 1800000000) },
      },
    ],
  })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const text = textOf(tree)
    assert.deepEqual(
      detailsRowCellsOf(tree, 'DSH'),
      [['今日', '489.200M'], ['最近30天', '920.000M'], ['总计', '1.800B']],
      'the healthy harness still renders',
    )
    assert.equal(
      findAll(tree, (element) => element.props?.['data-harness'] !== undefined)
        .map((row) => row.props['data-harness'])
        .join(","),
      'dsh',
      'the failing harness has no 30-day usage and is hidden in provider scope',
    )
    const allTab = findElement(
      tree,
      (element) => element.props?.className === 'dsh-tokenlens-scope-option' && element.props['data-scope'] === 'all',
    )
    allTab.props.onClick()
    const allTree = dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    assert.match(textOf(allTree), /不可用/, 'the failing harness is muted in all-harness scope')
    assert.match(textOf(allTree), /检查本机 Harness 数据源后点刷新重试/, 'and carries the generic retry hint')
  } finally {
    plugin.dispose()
  }
})

test('an older stats payload without last30Days falls back to two cards', async () => {
  const legacy = {
    version: 2,
    generatedAt: new Date().toISOString(),
    timezone: 'Asia/Shanghai',
    day: '2026-10-25',
    today: bucket({ total: 268488264, messages: 810 }),
    allTime: bucket({ total: 2984370940, messages: 7841 }),
    // v2 DSH-only provider rows: no last30Days, no harness splits.
    providers: [{ providerId: 'opencode-go', label: 'OpenCode', today: bucket({ total: 200000000, messages: 600 }), allTime: bucket({ total: 2000000000, messages: 6000 }) }],
    harnesses: [
      { harnessId: 'dsh', label: 'DSH', today: bucket({ total: 268488264, messages: 810 }), allTime: bucket({ total: 2984370940, messages: 7841 }) },
    ],
    models: [
      {
        key: 'opencode-go/deepseek-v4.1-flash',
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        today: { total: 120000000, messages: 400 },
        allTime: { total: 662839698, messages: 1699 },
      },
    ],
    scan: { sessions: 1, scanned: 1, reused: 0, skipped: 0, failures: [], bytes: 1, frames: 1, durationMs: 1 },
  }
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: legacy }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const text = textOf(tree)
    assert.doesNotMatch(text, /is not defined/)
    const cards = findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-card').map((card) => textOf(card))
    assert.equal(cards.length, 2, 'only 今日 / 总计 are rendered without last30Days data')
    assert.match(cards[0], /200\.000M/, 'provider-scope today total')
    assert.match(cards[1], /2\.000B/, 'provider-scope total')
    assert.doesNotMatch(text, /最近30天/, 'no empty 30-day column is shown')
    assert.deepEqual(
      detailsRowCellsOf(tree, 'DSH'),
      [['今日', '200.000M'], ['总计', '2.000B']],
      'provider-scope harness rows fall back to two windows',
    )
    const rows = findAll(tree, (element) => element.props?.['data-harness'] !== undefined)
    assert.deepEqual(
      rows.map((row) => row.props['data-harness']),
      ['dsh'],
      'the harness list is whatever the Host sent: no invented ZCode row',
    )
    assert.equal(
      findElement(tree, (element) => element.props?.['data-harness'] === 'zcode'),
      undefined,
    )
    // The all-harness scope still renders the legacy combined totals.
    const allTab = findElement(
      tree,
      (element) => element.props?.className === 'dsh-tokenlens-scope-option' && element.props['data-scope'] === 'all',
    )
    allTab.props.onClick()
    const allTree = dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    assert.deepEqual(
      detailsRowCellsOf(allTree, 'DSH'),
      [['今日', '268.488M'], ['总计', '2.984B']],
    )
  } finally {
    plugin.dispose()
  }
})

test('local token numbers always show exactly three decimals once scaled', async () => {
  // 812 stays a plain integer; 448,902,000 → 448.902M; 2,882,000,000 → 2.882B;
  // trailing zeros are kept (3,000,000,000 → 3.000B). The old compact style
  // (2.88B / 448.9M / 3B) must never leak back into the token section.
  const stats = statsFixture({
    today: bucket({ total: 448902000, messages: 908 }),
    last30Days: bucket({ total: 2882000000, messages: 5600 }),
    allTime: bucket({ total: 812, messages: 12 }),
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        today: bucket({ total: 448902000, messages: 908 }),
        last30Days: bucket({ total: 2882000000, messages: 5600 }),
        allTime: bucket({ total: 812, messages: 12 }),
        harnesses: {
          dsh: {
            today: bucket({ total: 448902000 }),
            last30Days: bucket({ total: 2882000000 }),
            allTime: bucket({ total: 812 }),
          },
        },
      },
    ],
    models: [
      {
        key: 'opencode-go/deepseek-v4.1-flash',
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        today: { total: 3000000000, messages: 1 },
        last30Days: { total: 3000000000, messages: 1 },
        allTime: { total: 3000000000, messages: 1 },
      },
    ],
    zcode: null,
  })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const text = textOf(tree)
    const cards = findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-card').map((card) => textOf(card))
    assert.equal(cards.length, 3)
    assert.match(cards[0], /今日448\.902M/, 'the today total carries three decimals')
    assert.match(cards[1], /最近30天2\.882B/, 'the 30-day total scales to B with three decimals')
    assert.match(cards[2], /总计812/, 'values below 1000 stay plain integers')
    // 按 Harness / 按供应商 / Top 模型 rows share the same precise formatter.
    assert.deepEqual(
      detailsRowCellsOf(tree, 'DSH'),
      [['今日', '448.902M'], ['最近30天', '2.882B'], ['总计', '812']],
      'the harness row uses precise token numbers',
    )
    assert.match(text, /3\.000B/, 'trailing zeros are kept')
    assert.doesNotMatch(text, /2\.88B(?![0-9])/, 'no old two-decimal token string leaks')
    assert.doesNotMatch(text, /448\.9M(?![0-9])/, 'no old one-decimal token string leaks')
    assert.doesNotMatch(text, /3B(?![0-9])/, 'no old zero-decimal token string leaks')
  } finally {
    plugin.dispose()
  }
})

test('a failed usage read shows a warning chip and the retry recovers', async () => {
  let failing = true
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (failing) {
      return { ok: false, error: { code: 'network', message: 'upstream unreachable', retryable: true }, snapshot: null }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const chipTree = await settleChip(plugin, 'opencode-go')
    assert.ok(chipTree, 'a non-silent failure keeps a warning chip')
    const dot = findElement(chipTree, (element) => element.props?.className === 'dsh-tokenlens-dot')
    assert.equal(dot.props['data-level'], 'warning')
    assert.match(textOf(chipTree), /用量读取失败/)

    clickChip(plugin, 'opencode-go')
    const render = () => dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    render()
    await settle()
    const errorTree = render()
    const errorText = textOf(errorTree)
    assert.match(errorText, /无法连接用量服务/)
    assert.match(errorText, /upstream unreachable/, 'the Host message is shown as the detail line')
    assert.equal(
      findAll(errorTree, (element) => element.props?.className === 'dsh-tokenlens-banner').length,
      2,
      'usage and stats carry independent error banners',
    )

    const retry = findElement(errorTree, (element) => element.props?.className === 'dsh-tokenlens-retry')
    assert.ok(retry, 'the usage banner carries a retry action')
    failing = false
    retry.props.onClick()
    await settle()
    const recoveredTree = render()
    const recovered = textOf(recoveredTree)
    assert.match(recovered, /2 小时 30 分后重置/, 'the usage rows are back')
    assert.equal(
      findAll(recoveredTree, (element) => element.props?.className === 'dsh-tokenlens-banner').length,
      1,
      'the usage banner cleared while the independent stats banner remains',
    )
  } finally {
    plugin.dispose()
  }
})

test('the refresh button refreshes usage and forces a fresh stats scan', async () => {
  const plugin = loadPlugin()
  try {
    renderChip(plugin, 'opencode-go')
    await settle()
    const tree = await settleDialog(plugin, 'opencode-go')
    const refresh = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-refresh')
    assert.ok(refresh, 'the dialog carries a refresh button')
    refresh.props.onClick()
    await settle()
    assert.equal(plugin.calls.some((call) => call.payload.action === 'refresh'), true, 'usage is force-refreshed')
    assert.equal(
      plugin.calls.some((call) => call.payload.action === 'stats' && call.payload.fresh === true),
      true,
      'stats are force-refreshed',
    )
  } finally {
    plugin.dispose()
  }
})

test('the dialog portals to document.body so it can centre on the viewport (v1.7.0)', async (t) => {
  // DSH 0.2.2-rc.1: rendering the overlay inside `conversation.input.overlay`
  // made `position: fixed` resolve against the conversation area (an ancestor
  // establishing a containing block), so the dialog could only appear at its
  // bottom. The shell must therefore portal to <body>. The stub React does not
  // execute function components, so this is asserted against the bundle source
  // (the same technique the update-badge test uses).
  const source = readFileSync(join(import.meta.dirname, '..', 'client.js'), 'utf8')
  assert.match(source, /require\('react-dom'\)/, 'react-dom is required')
  assert.match(source, /ReactDOM\.createPortal\(/, 'the shell portals instead of rendering inline')
  assert.match(source, /createPortal\(node, document\.body\)/, 'it portals to document.body')
  assert.match(source, /try \{\s*ReactDOM = require\('react-dom'\)\s*\} catch/, 'a missing react-dom degrades, never throws')

  // Behaviourally: with a DOM present the dialog still renders its content.
  const body = {}
  globalThis.document = {
    visibilityState: 'visible',
    body,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  try {
    const plugin = loadPlugin()
    t.after(() => plugin.dispose())
    const tree = await settleDialog(plugin, 'opencode-go')
    assert.match(textOf(tree), /套餐：Go/, 'the dialog content still renders with a DOM present')
  } finally {
    delete globalThis.document
  }
})

test('without react-dom the dialog still renders inline (no portal, no crash)', async (t) => {
  const plugin = loadPlugin()
  t.after(() => plugin.dispose())
  // No document at all -> the shell falls back to rendering the overlay inline.
  const tree = await settleDialog(plugin, 'opencode-go')
  assert.ok(tree !== null, 'the dialog still renders')
  assert.equal(plugin.portalCalls.length, 0, 'nothing is portalled without a DOM')
})

test('a hidden page does not poll until visibilitychange says it is visible', async (t) => {
  const listeners = []
  globalThis.document = {
    visibilityState: 'hidden',
    addEventListener: (type, fn) => {
      if (type === 'visibilitychange') listeners.push(fn)
    },
    removeEventListener: () => {},
  }
  try {
    const plugin = loadPlugin()
    t.after(() => plugin.dispose())
    await settle()
    assert.equal(
      plugin.calls.filter((call) => call.payload.action === 'snapshot').length,
      0,
      'no snapshot while the page is hidden',
    )

    globalThis.document.visibilityState = 'visible'
    for (const listener of listeners) listener()
    await settle()
    assert.equal(
      plugin.calls.filter((call) => call.payload.action === 'snapshot').length,
      1,
      'becoming visible catches up immediately',
    )
    const usagePolls = plugin.intervals.filter((entry) => entry.ms === 60000)
    assert.equal(usagePolls.length, 1, 'a 60s poll interval is installed')
  } finally {
    delete globalThis.document
  }
})

/**
 * v1.33.2: the balance is a DOM decorator — the sidebar foot has no seat that
 * renders beside the account button — so these tests drive it through a
 * `document` stub shaped like the shell's account trigger.
 */
function accountDocumentStub() {
  const created = []
  const listeners = []
  const button = {
    attrs: { 'aria-haspopup': 'menu', 'aria-label': 'menu' },
    children: [],
    getAttribute(name) {
      return this.attrs[name] ?? null
    },
    closest: () => null,
    get lastElementChild() {
      return this.children.length === 0 ? null : this.children[this.children.length - 1]
    },
    // A real DOM appendChild MOVES an existing node instead of duplicating it —
    // that move is exactly what the decorator relies on to stay last.
    appendChild(node) {
      const index = this.children.indexOf(node)
      if (index >= 0) this.children.splice(index, 1)
      this.children.push(node)
    },
    querySelector(selector) {
      if (!String(selector).includes('dsh-tokenlens-account-balance-inline')) return null
      return this.children.find((child) => String(child.className).includes('dsh-tokenlens-account-balance-inline')) ?? null
    },
    querySelectorAll: () => [],
  }
  const foot = { querySelectorAll: (selector) => (selector === 'button' ? [button] : []) }
  return {
    created,
    button,
    listeners,
    doc: {
      visibilityState: 'visible',
      querySelector: (selector) => (selector === '.wtg9ga_footArea' ? foot : null),
      createElement: () => {
        const node = {
          className: '',
          textContent: '',
          title: '',
          style: {},
          attrs: {},
          setAttribute(name, value) {
            this.attrs[name] = value
          },
          remove() {
            const index = button.children.indexOf(node)
            if (index >= 0) button.children.splice(index, 1)
          },
        }
        created.push(node)
        return node
      },
      addEventListener: (type, fn) => {
        if (type === 'visibilitychange') listeners.push(fn)
      },
      removeEventListener: () => {},
    },
  }
}

/** The inline marks currently inside the stubbed account button. */
function accountMarksOf(stub) {
  return stub.button.children.filter((child) => String(child.className).includes('dsh-tokenlens-account-balance-inline'))
}

test('the account row shows the DeepSeek balance inline on its right (v1.33.2)', async (t) => {
  const stub = accountDocumentStub()
  globalThis.document = stub.doc
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'accountBalance') {
      return { ok: true, balance: { amount: 9.95, currency: 'CNY' }, available: true, at: '2026-11-27T01:00:00.000Z' }
    }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  t.after(() => {
    plugin.dispose()
    delete globalThis.document
  })
  await settle()
  assert.ok(
    plugin.calls.some((call) => call.payload.action === 'accountBalance'),
    'the balance is requested on startup',
  )
  const marks = accountMarksOf(stub)
  assert.equal(marks.length, 1, 'exactly one inline balance mark is appended')
  assert.equal(marks[0].textContent, '¥9.95', 'the mark shows the formatted amount')
  assert.equal(marks[0].attrs['aria-hidden'], 'true', 'it is decoration, not button text')
  assert.equal(marks[0].style.pointerEvents, 'none', 'it must not swallow the account menu click')
  assert.match(marks[0].title, /DeepSeek 账号余额/)
  // A re-render that drops the mark must be REPAIRED, never duplicated.
  stub.button.children.length = 0
  for (const listener of stub.listeners) listener()
  await settle()
  const repaired = accountMarksOf(stub)
  assert.equal(repaired.length, 1, 'the mark is re-created, never duplicated')
  assert.equal(repaired[0].textContent, '¥9.95')
})

/** Fire the 2s balance-decorator tick the plugin installed. */
function runAccountPaint(plugin) {
  const entry = plugin.intervals.find((timer) => timer.ms === 2000)
  assert.ok(entry, 'the decorator tick is installed')
  entry.fn()
}

test('after signing out and back in the balance returns without waiting for the poll (v1.34.7)', async (t) => {
  const stub = accountDocumentStub()
  // The shell marks the trigger while signed out.
  stub.button.attrs['data-signed-out'] = 'true'
  globalThis.document = stub.doc
  let signedIn = false
  let balanceCalls = 0
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'accountBalance') {
      balanceCalls += 1
      if (signedIn !== true) {
        return { ok: false, error: { code: 'missing-key', message: 'DeepSeek Account is not signed in', retryable: false } }
      }
      return { ok: true, balance: { amount: 9.95, currency: 'CNY' }, available: true, at: '2026-12-25T00:00:00.000Z' }
    }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  t.after(() => {
    plugin.dispose()
    delete globalThis.document
  })
  await settle()
  assert.equal(balanceCalls, 0, 'a signed-out row does not even ask the Host')
  assert.equal(accountMarksOf(stub).length, 0, 'nothing is painted while signed out')

  // Sign back in: the next 2s paint reads the balance immediately.
  signedIn = true
  stub.button.attrs['data-signed-out'] = 'false'
  runAccountPaint(plugin)
  await settle()
  assert.equal(balanceCalls, 1, 'the sign-in transition reads the balance at once')
  let marks = accountMarksOf(stub)
  assert.equal(marks.length, 1, 'the amount is back on the account row')
  assert.equal(marks[0].textContent, '¥9.95')

  // Sign out again: the stale amount must disappear.
  signedIn = false
  stub.button.attrs['data-signed-out'] = 'true'
  runAccountPaint(plugin)
  await settle()
  assert.equal(accountMarksOf(stub).length, 0, 'a signed-out row drops the old amount')

  // Signing in once more brings it back again.
  signedIn = true
  stub.button.attrs['data-signed-out'] = 'false'
  runAccountPaint(plugin)
  await settle()
  marks = accountMarksOf(stub)
  assert.equal(marks.length, 1, 'the second sign-in shows the amount again')
  assert.equal(balanceCalls, 2)
})

test('a read that races the login is retried while the row says signed in (v1.34.7)', async (t) => {
  const stub = accountDocumentStub()
  stub.button.attrs['data-signed-out'] = 'true'
  globalThis.document = stub.doc
  let hostReady = false
  let balanceCalls = 0
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'accountBalance') {
      balanceCalls += 1
      if (hostReady !== true) {
        return { ok: false, error: { code: 'missing-key', message: 'DeepSeek Account is not signed in', retryable: false } }
      }
      return { ok: true, balance: { amount: 9.95, currency: 'CNY' }, available: true, at: '2026-12-25T00:00:00.000Z' }
    }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  t.after(() => {
    plugin.dispose()
    delete globalThis.document
  })
  await settle()
  assert.equal(balanceCalls, 0)

  // Login completes on the shell, but the Host still answers "not signed in".
  stub.button.attrs['data-signed-out'] = 'false'
  runAccountPaint(plugin)
  await settle()
  assert.equal(balanceCalls, 1, 'the sign-in tries once immediately')
  assert.equal(accountMarksOf(stub).length, 0, 'a refused read leaves the row clean')

  // Once the Host is ready the next paint (after the backoff) retries.
  hostReady = true
  const realNow = Date.now
  Date.now = () => realNow() + 5000
  try {
    runAccountPaint(plugin)
  } finally {
    Date.now = realNow
  }
  await settle()
  assert.equal(balanceCalls, 2, 'the retry fetches the balance')
  assert.equal(accountMarksOf(stub).length, 1, 'and the amount appears')
})

test('the inline balance is pinned to the row right edge, not glued to the label (v1.33.3)', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // The shell's account trigger is a full-width flex row, so an auto left margin
  // is what floats the amount to the right edge. A fixed margin would leave it
  // immediately after the masked phone number.
  const rule = source.slice(source.indexOf('.dsh-tokenlens-account-balance-inline{'))
  const declaration = rule.slice(0, rule.indexOf('}') + 1)
  assert.match(declaration, /margin-left:auto/, 'the amount floats to the right edge')
  assert.doesNotMatch(declaration, /margin-left:\d+px/, 'no fixed gap that would glue it to the label')
  assert.match(declaration, /pointer-events:none/, 'it still must not swallow the menu click')
  // The collapsed rail is a 36px icon-only button where an amount would squash
  // the avatar, so the mark hides there.
  assert.match(source, /button\[data-collapsed="true"\] > \.dsh-tokenlens-account-balance-inline\{display:none\}/)
})

test('the amount stays the LAST child when React re-appends its label (v1.33.6)', async (t) => {
  const stub = accountDocumentStub()
  globalThis.document = stub.doc
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'accountBalance') {
      return { ok: true, balance: { amount: 9.8, currency: 'CNY' }, available: true, at: '2026-11-29T01:00:00.000Z' }
    }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  t.after(() => {
    plugin.dispose()
    delete globalThis.document
  })
  await settle()
  const [mark] = accountMarksOf(stub)
  assert.ok(mark, 'the amount is rendered')
  assert.equal(stub.button.lastElementChild, mark, 'it starts as the last child')
  // React re-renders the trigger and appends ITS last child (the account label)
  // after our foreign node, which is what put the amount left of the name.
  const label = { className: '', textContent: '180******60', attrs: {}, style: {} }
  stub.button.appendChild(label)
  assert.notEqual(stub.button.lastElementChild, mark, 'the label now trails the amount')
  // The next paint must move the amount back to the end, without duplicating it.
  for (const listener of stub.listeners) listener()
  await settle()
  assert.equal(stub.button.lastElementChild, mark, 'the amount is re-anchored to the end')
  assert.equal(accountMarksOf(stub).length, 1, 'and it is still a single node')
  assert.equal(mark.textContent, '¥9.80')
})

test('the account row stays clean without a readable balance (v1.33.2)', async (t) => {
  const stub = accountDocumentStub()
  globalThis.document = stub.doc
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'accountBalance') {
      return { ok: false, error: { code: 'missing-key', message: 'DeepSeek Account is not signed in', retryable: false } }
    }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  t.after(() => {
    plugin.dispose()
    delete globalThis.document
  })
  await settle()
  for (const listener of stub.listeners) listener()
  await settle()
  assert.equal(accountMarksOf(stub).length, 0, 'no balance renders nothing instead of a placeholder')
})

// ---------------------------------------------------------------------------
// v1.33.7: the 本机 Token 用量 footer — average prompt-cache hit rate.
// ---------------------------------------------------------------------------

/** A stats payload whose opencode-go row carries explicit cache numbers. */
function cacheStatsFixture({ today, month, all }) {
  const stats = statsFixture()
  const row = stats.providers.find((entry) => entry.providerId === 'opencode-go')
  row.today = bucket({ total: today.total, cacheRead: today.cacheRead, input: today.input, messages: 10 })
  row.last30Days = bucket({ total: month.total, cacheRead: month.cacheRead, input: month.input, messages: 100 })
  row.allTime = bucket({ total: all.total, cacheRead: all.cacheRead, input: all.input, messages: 1000 })
  return stats
}

test('the local-usage card ends with the average cache hit rate (v1.33.7)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      // The footer must describe the 30-day window (the middle cards), never
      // today's or the all-time bucket: the three carry deliberately different
      // rates so a wrong window cannot pass by accident.
      return {
        ok: true,
        stats: cacheStatsFixture({
          // prompt total = input + cacheRead + cacheWrite (total also counts
          // output, so it is NOT the denominator).
          today: { total: 500, cacheRead: 100, input: 400 }, // 100/500  = 20%
          month: { total: 1000, cacheRead: 750, input: 250 }, // 750/1000 = 75%
          all: { total: 1000, cacheRead: 250, input: 750 }, // 250/1000 = 25%
        }),
      }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    // v1.33.9: the chart summary owns the rate (the card footer is the 数据
    // view equivalent), so switch views before asserting the footer.
    statsViewOptionOf(tree, 'data').props.onClick()
    tree = renderDialog(plugin)
    const foot = findElement(tree, (element) => element.props?.['data-stats-cache-hit'] !== undefined)
    assert.ok(foot, "the 数据 view renders a cache-hit footer")
    assert.equal(foot.props['data-stats-cache-hit'], '75.0', 'it uses the 30-day window like the cards above')
    assert.equal(foot.props['data-stats-cache-read'], '750')
    assert.match(textOf(foot), /平均缓存命中 75\.0%/)
    assert.match(textOf(foot), /750/, "the tooltip line carries the numerator and denominator")
  } finally {
    plugin.dispose()
  }
})

test('cache write counts as a prompt token that was not cached (v1.33.7)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = statsFixture()
      const row = stats.providers.find((entry) => entry.providerId === 'opencode-go')
      // 600 read / (400 input + 600 read + 400 write) = 42.9%, not 60%.
      row.last30Days = bucket({ total: 2000, cacheRead: 600, input: 400, cacheWrite: 400, messages: 10 })
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    statsViewOptionOf(tree, 'data').props.onClick()
    tree = renderDialog(plugin)
    const foot = findElement(tree, (element) => element.props?.['data-stats-cache-hit'] !== undefined)
    assert.equal(foot.props['data-stats-cache-hit'], '42.9', 'the cache write is part of the prompt total')
  } finally {
    plugin.dispose()
  }
})

test('no cache activity renders no footer instead of a misleading 0% (v1.33.7)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      return {
        ok: true,
        stats: cacheStatsFixture({
          today: { total: 10, cacheRead: 0, input: 10 },
          month: { total: 10, cacheRead: 0, input: 10 },
          all: { total: 10, cacheRead: 0, input: 10 },
        }),
      }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    assert.equal(
      findElement(tree, (element) => element.props?.['data-stats-cache-hit'] !== undefined),
      undefined,
      'a route without cache activity says nothing',
    )
  } finally {
    plugin.dispose()
  }
})
test('each provider row carries its own cache hit rate (v1.33.8)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = statsFixture()
      const opencode = stats.providers.find((entry) => entry.providerId === 'opencode-go')
      const command = stats.providers.find((entry) => entry.providerId === 'commandcode')
      // Two providers with very different cache behaviour, so a shared/global
      // number would not satisfy both rows.
      opencode.last30Days = bucket({ total: 1000, cacheRead: 900, input: 100, messages: 10 }) // 90%
      command.last30Days = bucket({ total: 1000, cacheRead: 100, input: 900, messages: 10 }) // 10%
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    // The tables live in the 数据 view (the dialog opens on 图表).
    statsViewOptionOf(tree, 'data').props.onClick()
    tree = renderDialog(plugin)
    const chips = findAll(tree, (element) => element.props?.['data-cache-hit'] !== undefined)
    const rates = chips.map((chip) => chip.props['data-cache-hit'])
    assert.ok(rates.includes('90.0'), 'the OpenCode row carries its own 90%')
    assert.ok(rates.includes('10.0'), 'the Command Code row carries its own 10%')
    assert.equal(new Set(rates).size >= 2, true, 'the rows are not all showing one global number')
  } finally {
    plugin.dispose()
  }
})

test('the current-provider footer still answers when its window is empty (v1.33.8)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = statsFixture()
      const row = stats.providers.find((entry) => entry.providerId === 'opencode-go')
      // No effective window and an empty 30-day bucket: the footer must fall
      // back to a wider bucket rather than disappearing on the current provider.
      row.sinceEffective = null
      row.last30Days = bucket({ total: 0, cacheRead: 0, input: 0, messages: 0 })
      row.allTime = bucket({ total: 4000, cacheRead: 3000, input: 1000, messages: 100 }) // 75%
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    statsViewOptionOf(tree, 'data').props.onClick()
    tree = renderDialog(plugin)
    const foot = findElement(tree, (element) => element.props?.['data-stats-cache-hit'] !== undefined)
    assert.ok(foot, 'the footer still renders')
    assert.equal(foot.props['data-stats-cache-hit'], '75.0', 'it fell back to the all-time bucket')
    assert.equal(foot.props['data-stats-cache-scope'], 'provider', 'and it says it is the provider scope')
  } finally {
    plugin.dispose()
  }
})
test('the chart summary shows the cache hit rate where 峰值 used to be (v1.33.9)', async () => {
  const days = dayList(30)
  const stats = weeklyStatsFixture({ daily: days.map((day, index) => dailyEntry(day, index)) })
  const row = stats.providers.find((entry) => entry.providerId === 'opencode-go')
  // 800 read over a 1000-token prompt total = 80%.
  row.last30Days = bucket({ total: 5000, cacheRead: 800, input: 200, messages: 50 })
  const plugin = loadChartPlugin(stats)
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    assert.equal(statsViewOptionOf(tree, 'chart').props['data-active'], 'true', 'the chart is the default view')
    assert.equal(chartSummaryOf(tree, 'peak'), undefined, 'no 峰值 item remains')
    const cell = chartSummaryOf(tree, 'cache-hit')
    assert.ok(cell, 'the summary carries the cache rate instead')
    assert.match(textOf(cell), /平均缓存命中 80\.0%/)
    assert.match(cell.props.title, /缓存命中率 = 缓存读/, 'it explains the formula on hover')
    // The chart view no longer repeats it as a footer line.
    assert.equal(
      findElement(tree, (element) => element.props?.['data-stats-cache-hit'] !== undefined),
      undefined,
      'the footer is only for the 数据 view',
    )
  } finally {
    plugin.dispose()
  }
})
test('a refused probe says why instead of doing nothing (v1.34.0)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      // The Host cannot resolve an endpoint for this route.
      stats.intelligence.fingerprint = {
        enabled: true,
        status: 'unknown',
        servedModel: 'deepseek-v4.1-flash',
        baselineModel: '',
        modelId: 'deepseek-v4.1-flash',
        changes: [],
        costTokens: 0,
        runs: 0,
        running: false,
        error: null,
        blocked: 'no-base-url',
      }
      stats.intelligence.official = {
        enabled: true,
        configured: true,
        running: false,
        last: null,
        recent: [],
        servedModel: '',
        relayModel: '',
        identity: null,
        error: null,
        blocked: 'no-base-url',
      }
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    // Both rows name the reason; before v1.34.0 they rendered nothing at all.
    const fpBlocked = findElement(tree, (element) => element.props?.['data-intel-fp-blocked'] === 'no-base-url')
    assert.ok(fpBlocked, 'the fingerprint row explains the refusal')
    assert.match(textOf(fpBlocked), /无法探测/)
    const offBlocked = findElement(tree, (element) => element.props?.['data-intel-official-blocked'] === 'no-base-url')
    assert.ok(offBlocked, 'the official row explains the refusal')
    assert.match(textOf(offBlocked), /没有配置 baseURL/)
  } finally {
    plugin.dispose()
  }
})

test('a click on a refused run surfaces the reason, not silence (v1.34.0)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'fingerprintRun') return { ok: true, ran: false, reason: 'no-model' }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      stats.intelligence.fingerprint = {
        enabled: true,
        status: 'unknown',
        servedModel: 'deepseek-v4.1-flash',
        baselineModel: '',
        modelId: 'deepseek-v4.1-flash',
        changes: [],
        costTokens: 0,
        runs: 0,
        running: false,
        error: null,
        blocked: '',
      }
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    const before = plugin.calls.filter((call) => call.payload.action === 'fingerprintRun').length
    const run = findElement(tree, (element) => element.props?.['data-intel-fp-run'] === 'true')
    assert.ok(run, 'the run button renders')
    run.props.onClick()
    await settle()
    tree = renderDialog(plugin)
    assert.equal(
      plugin.calls.filter((call) => call.payload.action === 'fingerprintRun').length,
      before + 1,
      'the click reaches the Host',
    )
    const errorLine = findElement(tree, (element) => element.props?.['data-intel-fp-error'] === 'true')
    assert.ok(errorLine, 'the refusal line renders beside the row')
    assert.match(textOf(errorLine), /核对失败：还没识别到当前模型/, 'the refusal is rendered instead of silence')
  } finally {
    plugin.dispose()
  }
})

test('the collecting level says how many days are in (v1.34.0)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      const row = stats.intelligence.rows[0]
      row.summary.level = 'insufficient'
      row.summary.score = null
      row.summary.days = 2
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    const level = findElement(tree, (element) => element.props?.['data-intel-level'] === 'insufficient')
    assert.ok(level, 'the level badge renders')
    assert.match(textOf(level), /数据不足（2\/3 天）/, 'it names the progress, not just 数据不足')
  } finally {
    plugin.dispose()
  }
})

test('the public baseline has a manual refresh that re-reads stats (v1.34.4)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'baselineRefresh') {
      return { ok: true, baseline: { available: true, hasKey: true, source: 'Artificial Analysis', indexVersion: 'AA', fetchedAt: '2026-12-16T00:00:00.000Z', ageMs: 0, stale: false, error: null } }
    }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      stats.intelligence.baseline.hasKey = true
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    const before = plugin.calls.length
    const button = findElement(tree, (element) => element.props?.['data-intel-baseline-refresh'] !== undefined)
    assert.ok(button, 'the baseline line offers a refresh control')
    assert.equal(button.props['data-intel-baseline-refresh'], 'idle')
    button.props.onClick()
    await settle()
    tree = renderDialog(plugin)
    const after = plugin.calls.slice(before)
    assert.ok(
      after.some((call) => call.payload.action === 'baselineRefresh'),
      'clicking waits for one baselineRefresh action',
    )
    assert.ok(
      after.some((call) => call.payload.action === 'stats' && call.payload.fresh === true),
      'the fresh baseline is pulled back in with a stats re-read',
    )
    // The tooltip now reports when the baseline was last refreshed.
    const badge = findElement(tree, (element) => element.props?.['data-intel-baseline'] !== undefined)
    assert.match(badge.props.title, /更新于/, 'the tooltip states the last refresh time')
  } finally {
    plugin.dispose()
  }
})

test('a baseline refresh failure is shown, not swallowed (v1.34.4)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'baselineRefresh') {
      return { ok: false, error: { code: 'aa-refresh-failed', message: 'aa-429', retryable: true } }
    }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      stats.intelligence.baseline.hasKey = true
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    const button = findElement(tree, (element) => element.props?.['data-intel-baseline-refresh'] !== undefined)
    button.props.onClick()
    await settle()
    tree = renderDialog(plugin)
    const error = findElement(tree, (element) => element.props?.['data-intel-baseline-error'] === 'true')
    assert.ok(error, 'the failure renders next to the baseline')
    assert.match(textOf(error), /公开基线刷新失败：aa-429/)
  } finally {
    plugin.dispose()
  }
})

test('an old Host that does not know baselineRefresh says to restart DSH (v1.34.4)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'baselineRefresh') {
      // Exactly what a Host running the previous plugin version answers.
      return {
        __httpStatus: 400,
        __body: {
          ok: false,
          error: { code: 'unknown-action', message: 'unknown action "baselineRefresh"', retryable: false },
          actions: ['snapshot', 'refresh'],
        },
      }
    }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      stats.intelligence.baseline.hasKey = true
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    const button = findElement(tree, (element) => element.props?.['data-intel-baseline-refresh'] !== undefined)
    assert.ok(button, 'the refresh button renders')
    button.props.onClick()
    await settle()
    tree = renderDialog(plugin)
    const error = findElement(tree, (element) => element.props?.['data-intel-baseline-error'] === 'true')
    assert.ok(error, 'the failure renders')
    assert.match(
      textOf(error),
      /重启 DSH/,
      'it tells the user to restart DSH instead of echoing the raw unknown-action envelope',
    )
    assert.doesNotMatch(textOf(error), /unknown action/, 'the raw wire error does not leak into the card')
  } finally {
    plugin.dispose()
  }
})

test('a baseline refresh timeout explains itself instead of showing the raw abort message (v1.34.6)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'baselineRefresh') {
      return {
        ok: false,
        error: { code: 'aa-refresh-failed', message: 'The operation was aborted due to timeout', retryable: true },
      }
    }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      stats.intelligence.baseline.hasKey = true
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    const button = findElement(tree, (element) => element.props?.['data-intel-baseline-refresh'] !== undefined)
    button.props.onClick()
    await settle()
    tree = renderDialog(plugin)
    const error = findElement(tree, (element) => element.props?.['data-intel-baseline-error'] === 'true')
    assert.ok(error, 'the failure renders')
    assert.match(textOf(error), /无法连接 artificialanalysis\.ai/)
    assert.doesNotMatch(textOf(error), /aborted to/, 'the raw abort message does not leak')
  } finally {
    plugin.dispose()
  }
})

test('hostile snapshots and stats render without throwing', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      return {
        ok: true,
        stats: {
          version: 3,
          today: 'nonsense',
          last30Days: 'x',
          allTime: null,
          last30DaysStart: 5,
          harnesses: [null, { harnessId: 7, today: 'x', last30Days: {}, providers: [null, 5] }],
          zcode: 'n/a',
          providers: [null, {}],
          models: [{ key: null }],
          generatedAt: 5,
        },
      }
    }
    return {
      ok: true,
      snapshot: { version: 2, provider: {}, plan: null, windows: { rolling: null }, balance: 7, credits: 'x' },
    }
  })
  try {
    const chipTree = await settleChip(plugin, 'opencode-go')
    assert.ok(chipTree, 'a hostile snapshot still renders a chip')
    assert.match(textOf(chipTree), /暂无用量/)

    clickChip(plugin, 'opencode-go')
    const render = () => dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    render()
    await settle()
    const tree = render()
    const text = textOf(tree)
    assert.doesNotMatch(text, /is not defined/)
    assert.doesNotMatch(text, /undefined/)
    assert.match(text, /本机 Token 用量/)
    assert.equal(text.includes('—'), true)
    assert.match(text, /套餐容量/)
  } finally {
    plugin.dispose()
  }
})

/** The v1.8.0 health payload: two OpenCode models, one Command Code model. */
function healthStatsFixture() {
  const stats = statsFixture()
  const day = (at, score, tps, ttftSeconds, outputPerRequest, steps) => ({
    day: at,
    score,
    tps,
    ttftSeconds,
    outputPerRequest,
    steps,
  })
  stats.intelligence = {
    version: 1,
    enabled: true,
    attribution: 'Artificial Analysis',
    baseline: {
      available: true,
      source: 'Artificial Analysis',
      indexVersion: '5.0.1',
      fetchedAt: '2026-11-14T00:00:00.000Z',
      ageMs: 3600000,
      stale: false,
      error: null,
    },
    rows: [
      {
        key: 'opencode-go/deepseek-v4.1-flash',
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        label: 'deepseek-v4.1-flash',
        aa: { score: 61.4, name: 'DeepSeek V4.1 Flash', slug: 'deepseek-v4-1-flash' },
        baseline: { tps: 100, ttftSeconds: 2, outputPerRequest: 500 },
        days: [
          day('2026-10-23', 100, 100, 2, 500, 10),
          day('2026-10-24', 72, 60, 3, 380, 9),
          day('2026-10-25', 58, 45, 5, 260, 8),
        ],
        summary: { level: 'low', score: 58, delta: -21, days: 3, steps: 27, lastDay: '2026-10-25' },
      },
      {
        key: 'opencode-go/kimi-k3',
        providerId: 'opencode-go',
        modelId: 'kimi-k3',
        label: 'kimi-k3',
        aa: null,
        baseline: { tps: 70, ttftSeconds: 2.5, outputPerRequest: 420 },
        days: [day('2026-10-24', 98, 70, 2.5, 420, 6), day('2026-10-25', 96, 68, 2.6, 410, 7)],
        summary: { level: 'normal', score: 96, delta: 0, days: 2, steps: 13, lastDay: '2026-10-25' },
      },
      {
        key: 'commandcode/Kimi-K3',
        providerId: 'commandcode',
        modelId: 'Kimi-K3',
        label: 'Kimi-K3',
        aa: { score: 59, name: 'Kimi K3', slug: 'kimi-k3' },
        baseline: { tps: 50, ttftSeconds: 3, outputPerRequest: 300 },
        days: [day('2026-10-25', 40, 30, 6, 200, 5)],
        summary: { level: 'low', score: 40, delta: null, days: 1, steps: 5, lastDay: '2026-10-25' },
      },
    ],
  }
  return stats
}

test('the model health card renders the score, level, AA reference and signals (v1.8.0)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: healthStatsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    const text = textOf(tree)
    assert.match(text, /模型健康曲线/)
    assert.match(text, /健康分/)
    assert.match(text, /偏低/)
    // v1.16.1: the AA reference is its own score block after the probe.
    const aaBlock = findElement(tree, (element) => element.props?.['data-intel-group'] === 'aa')
    assert.ok(aaBlock, 'the AA reference renders as its own block')
    assert.equal(aaBlock.props['data-intel-aa'], '61.4')
    assert.match(textOf(aaBlock), /AA\s*61\.4/, 'the AA value uses the shared score style')
    assert.match(text, /健康 ↓/)
    // v1.16.1: the delta pill carries the sample window as its tooltip.
    const deltaPill = findElement(tree, (element) => element.props?.['data-intel-delta'] !== undefined)
    assert.match(String(deltaPill.props.title), /天样本/)
    assert.match(text, /Artificial Analysis/)
    // Provider-scoped: the Command Code model must not appear under OpenCode.
    const chips = findAll(tree, (element) => typeof element.props?.['data-intel-model'] === 'string')
    assert.deepEqual(
      chips.map((chip) => chip.props['data-intel-model']),
      ['opencode-go/deepseek-v4.1-flash', 'opencode-go/kimi-k3'],
    )
    assert.ok(findElement(tree, (element) => element.props?.className?.includes('dsh-tokenlens-intel-svg')))
    const score = findElement(tree, (element) => element.props?.['data-intel-score'] === '58')
    assert.ok(score, 'the active model score drives the summary')
    // v1.32.1: the verdict and the level chip must be TRANSLATED text, never a
    // raw i18n key (the dynamic `intelVerdict${suffix}` lookup was once purged).
    const verdict = findElement(tree, (element) => element.props?.['data-intel-verdict'] !== undefined)
    assert.ok(verdict, 'the verdict renders')
    assert.doesNotMatch(textOf(verdict), /intelVerdict/, 'no raw i18n key leaks into the verdict')
    assert.match(textOf(verdict), /未见降智|待观察|行为偏低|数据不足/, 'the verdict is localized')
    const level = findElement(tree, (element) => element.props?.['data-intel-level'] !== undefined && element.type === 'span')
    assert.doesNotMatch(textOf(level), /intelLevel/, 'no raw i18n key leaks into the level chip')
  } finally {
    plugin.dispose()
  }
})

test('the TPS header carries the three sub-scores, following the hovered day (v1.33.4)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      let index = 0
      for (const row of stats.intelligence.rows) {
        for (const day of row.days) {
          // Distinct values per day, so the assertion can tell which day the
          // header is describing.
          index += 1
          day.parts = { outputPerRequest: 100 + index, tps: 90 - index, ttftSeconds: 55 + index }
        }
      }
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    // The VERSION HOVER LINE no longer repeats the sub-scores: that was the
    // "每请求 100 next to 每请求 755 tok" ambiguity the user reported.
    const hit = findElement(tree, (element) => element.props?.['data-intel-hover'] === '0')
    hit.props.onMouseEnter()
    tree = renderDialog(plugin)
    const readout = findElement(tree, (element) => element.props?.['data-intel-readout'] === '0')
    assert.ok(readout, 'the first day is hovered')
    assert.doesNotMatch(textOf(readout), /明细/, 'the sub-scores left the hover line')
    assert.match(textOf(readout), /健康分/, 'the hover line keeps the raw measurements')
    // They now sit in the OUTPUT SPEED header, right of the averages.
    const detail = findElement(tree, (element) => element.props?.['data-speed-detail'] !== undefined)
    assert.ok(detail, 'the speed header carries a detail line')
    const hoveredDay = detail.props['data-speed-detail']
    assert.notEqual(hoveredDay, '', 'the header describes a concrete day')
    assert.match(textOf(detail), /明细（子分\/100）/, 'the line names itself as scores, not token counts')
    // Hovering a DIFFERENT day moves the detail with it (both charts share one
    // hover state, which is the whole point of putting it in this header).
    const otherHit = findElement(tree, (element) => element.props?.['data-intel-hover'] === '1')
    assert.ok(otherHit, 'the fixture has a second hoverable day')
    otherHit.props.onMouseEnter()
    tree = renderDialog(plugin)
    const movedDetail = findElement(tree, (element) => element.props?.['data-speed-detail'] !== undefined)
    assert.notEqual(movedDetail.props['data-speed-detail'], hoveredDay, 'the detail follows the hovered day')
  } finally {
    plugin.dispose()
  }
})

test("the header shows today's hourly average (v1.22.0)", async () => {
  const today = new Date()
  const dayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  const at = (hour, minute = 0) => new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour, minute).toISOString()
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      stats.intelligence.rows[0].hours = {
        [dayKey]: [
          { hour: 9, score: 80, tps: 40, steps: 4 },
          { hour: 10, score: 91, tps: 41, steps: 4 },
        ],
      }
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    // health: (80 + 91) / 2 = 85.5 — one decimal (v1.23.0).
    assert.equal(
      findElement(tree, (element) => element.props?.['data-intel-score'] !== undefined).props['data-intel-score'],
      '85.5',
    )
    // v1.31.3: the headline says it is today's hourly average.
    const headlineTag = findElement(tree, (element) => element.props?.['data-intel-score-tag'] === 'hourly-average')
    assert.ok(headlineTag, 'the headline carries the hourly-average tag')
    assert.match(textOf(headlineTag), /今日小时均值/)
  } finally {
    plugin.dispose()
  }
})

test('the card shows the official comparison result and its run button (v1.31.2)', async () => {
  const at = new Date(2026, 10, 17, 9, 0).toISOString()
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      stats.intelligence.official = {
        enabled: true,
        configured: true,
        running: false,
        last: {
          at,
          modelId: 'deepseek-v4.1-flash',
          officialModelId: 'deepseek-v4.1-flash',
          relayScore: 100,
          officialScore: 100,
          comparison: { status: 'match', agreement: 94, passDelta: -2, latencyDeltaPct: 8 },
        },
        recent: [],
        servedModel: 'deepseek-flash',
        error: null,
      }
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    const row = findElement(tree, (element) => element.props?.['data-intel-official'] === 'match')
    assert.ok(row, 'the official row renders with its match state')
    assert.match(textOf(row), /官方对照/)
    assert.match(textOf(row), /一致 94%/)
    assert.match(textOf(row), /通过率差 -2%/)
    // v1.33.1: the absolute scores travel with the deltas, so "通过率差 0%" is
    // readable as "both scored the same" instead of "both failed".
    assert.match(textOf(row), /中转 100 · 官方 100/)
    assert.ok(findElement(tree, (element) => element.props?.['data-intel-official-run'] === 'true'), 'the run button renders')
    // v1.32.4: the row also names the official model it is comparing against.
    const modelChip = findElement(tree, (element) => element.props?.['data-intel-official-model'] === 'deepseek-flash')
    assert.ok(modelChip, 'the official model is shown')
    assert.match(textOf(modelChip), /官方模型 deepseek-flash/)
  } finally {
    plugin.dispose()
  }
})

test('the official row shows the relay-vs-official identity check (v1.33.5)', async () => {
  const at = new Date(2026, 10, 17, 9, 0).toISOString()
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      stats.intelligence.official = {
        enabled: true,
        configured: true,
        running: false,
        last: {
          at,
          modelId: 'deepseek-v4.1-flash',
          officialModelId: 'deepseek-flash',
          relayScore: 100,
          officialScore: 100,
          comparison: {
            status: 'match',
            agreement: 100,
            passDelta: 0,
            latencyDeltaPct: 12,
            // The same instant, same prompts: relay and official disagree on the
            // tokenizer, which is the strongest "not the same model" evidence.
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
        recent: [],
        servedModel: 'deepseek-flash',
        relayModel: 'vendor-alias/flash',
        identity: null,
        error: null,
      }
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    const row = findElement(tree, (element) => element.props?.['data-intel-official'] === 'match')
    assert.ok(row, 'the official row renders')
    // Both chips are present and they say DIFFERENT, not just "some chip".
    const modelChip = findElement(tree, (element) => element.props?.['data-intel-official-model-same'] === 'false')
    assert.ok(modelChip, 'a differing model name is flagged')
    assert.match(textOf(modelChip), /模型名不同/)
    assert.match(modelChip.props.className, /is-drift/, 'a mismatch is coloured as a warning')
    const tokenizerChip = findElement(tree, (element) => element.props?.['data-intel-official-tokenizer-same'] === 'false')
    assert.ok(tokenizerChip, 'a differing tokenizer is flagged')
    assert.match(textOf(tokenizerChip), /分词器不同/)
    assert.equal(
      tokenizerChip.props['data-intel-official-tokenizer'],
      '2870/3100',
      'the two counts are carried for inspection',
    )
    assert.match(tokenizerChip.props.title, /long-context-3k/, 'the tooltip names the anchor prompt')
  } finally {
    plugin.dispose()
  }
})

test('an agreeing identity renders as plain confirmation, not a warning (v1.33.5)', async () => {
  const at = new Date(2026, 10, 17, 9, 0).toISOString()
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      stats.intelligence.official = {
        enabled: true,
        configured: true,
        running: false,
        last: {
          at,
          modelId: 'deepseek-v4.1-flash',
          officialModelId: 'deepseek-flash',
          relayScore: 100,
          officialScore: 100,
          comparison: {
            status: 'match',
            agreement: 100,
            passDelta: 0,
            latencyDeltaPct: 5,
            identity: {
              relayModel: 'deepseek-flash',
              officialModel: 'deepseek-flash',
              modelSame: true,
              anchorId: 'long-context-3k',
              relayPromptTokens: 3100,
              officialPromptTokens: 3100,
              tokenizerSame: true,
            },
          },
        },
        recent: [],
        servedModel: 'deepseek-flash',
        relayModel: 'deepseek-flash',
        identity: null,
        error: null,
      }
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    const modelChip = findElement(tree, (element) => element.props?.['data-intel-official-model-same'] === 'true')
    assert.ok(modelChip, 'an agreeing model name is shown')
    assert.match(textOf(modelChip), /模型名一致/)
    assert.doesNotMatch(modelChip.props.className, /is-drift/, 'agreement is not a warning')
    const tokenizerChip = findElement(tree, (element) => element.props?.['data-intel-official-tokenizer-same'] === 'true')
    assert.ok(tokenizerChip, 'an agreeing tokenizer is shown')
    assert.match(textOf(tokenizerChip), /分词器一致/)
  } finally {
    plugin.dispose()
  }
})

test('a failed official comparison says why on the row (v1.32.4)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      stats.intelligence.official = {
        enabled: true,
        configured: true,
        running: false,
        last: null,
        recent: [],
        servedModel: 'DeepSeek-V4.1-Flash',
        error: 'The supported API model names are deepseek-flash, deepseek-v4-pro, but you passed DeepSeek-V4.1-Flash.',
      }
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    const row = findElement(tree, (element) => element.props?.['data-intel-official'] === 'none')
    assert.ok(row, 'the row still renders before a successful run')
    assert.match(textOf(row), /还未对照/)
    const failure = findElement(tree, (element) => element.props?.['data-intel-official-error'] === 'true')
    assert.ok(failure, 'the failure reason is shown instead of staying silent')
    assert.match(textOf(failure), /对照失败：The supported API model names are deepseek-flash/)
  } finally {
    plugin.dispose()
  }
})

test('the card shows the zero-cost channel fingerprint (v1.31.0)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      stats.intelligence.fingerprint = {
        enabled: true,
        status: 'drift',
        servedModel: 'qwen-max',
        baselineModel: 'deepseek-v4.1-flash',
        modelId: 'deepseek-v4.1-flash',
        changes: [{ key: 'model', from: 'deepseek-v4.1-flash', to: 'qwen-max' }],
        costTokens: 8,
        runs: 1,
        running: false,
        error: null,
      }
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    const row = findElement(tree, (element) => element.props?.['data-intel-fingerprint'] === 'drift')
    assert.ok(row, 'the channel-check row renders with its drift state')
    assert.match(textOf(row), /通道校验/)
    assert.match(textOf(row), /指纹变化/)
    // v1.32.3: the row always names the model in use, and compares it with the
    // baseline when the names differ.
    const modelChip = findElement(tree, (element) => element.props?.['data-intel-fp-model'] === 'qwen-max')
    assert.ok(modelChip, 'the served model is shown next to the state')
    assert.match(textOf(modelChip), /模型 qwen-max（基线 deepseek-v4\.1-flash）/)
    // v1.31.8: the drift lists WHAT changed, with old → new values.
    const detail = findElement(tree, (element) => element.props?.['data-intel-fp-changes'] === '1')
    assert.ok(detail, 'the change list renders under the row')
    assert.match(textOf(detail), /变化：模型 deepseek-v4\.1-flash → qwen-max/)
  } finally {
    plugin.dispose()
  }
})

test('the fingerprint row names the model even when the fingerprint matches (v1.32.3)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      stats.intelligence.fingerprint = {
        enabled: true,
        status: 'match',
        servedModel: 'deepseek-v4.1-flash',
        baselineModel: 'deepseek-v4.1-flash',
        modelId: 'deepseek-v4.1-flash',
        changes: [],
        costTokens: 8,
        runs: 2,
        running: false,
        error: null,
      }
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    const row = findElement(tree, (element) => element.props?.['data-intel-fingerprint'] === 'match')
    assert.ok(row, 'the matching row renders')
    const modelChip = findElement(tree, (element) => element.props?.['data-intel-fp-model'] === 'deepseek-v4.1-flash')
    assert.ok(modelChip, 'a matching fingerprint still names the model')
    assert.match(textOf(modelChip), /模型 deepseek-v4\.1-flash/)
    assert.doesNotMatch(textOf(modelChip), /基线/, 'no baseline pair when the names agree')
  } finally {
    plugin.dispose()
  }
})

test('the headline score is the newest day, even when the Host sent an average (v1.18.0)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      // An older Host still sends the two-day mean in summary.score.
      stats.intelligence.rows[0].summary.score = 94
      const last = stats.intelligence.rows[0].days[stats.intelligence.rows[0].days.length - 1]
      last.score = 99
      last.day = '2026-11-14'
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    const score = findElement(tree, (element) => element.props?.['data-intel-score'] !== undefined)
    assert.equal(score.props['data-intel-score'], '99', 'the header shows the newest day, not the average')
    assert.equal(score.props['data-intel-score-day'], '2026-11-14')
    // The newest day is not today, so the card says which day the number is from.
    const asof = findElement(tree, (element) => element.props?.['data-intel-score-asof'] === 'true')
    assert.ok(asof, 'an older day is labelled')
    assert.match(textOf(asof), /截至/)
  } finally {
    plugin.dispose()
  }
})

test('clicking a health day drills into that day\'s hours and back (v1.19.0)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      const hourSlots = [
        { hour: 2, score: 80, tps: 42, ttftSeconds: 3, steps: 3 },
        { hour: 3, score: 90, tps: 44, ttftSeconds: 2.5, steps: 3 },
      ]
      stats.intelligence.rows[0].hours = {
        '2026-10-23': hourSlots,
        '2026-10-24': hourSlots,
        '2026-10-25': hourSlots,
      }
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    const dailySvgBox = findElement(
      tree,
      (element) => typeof element.props?.viewBox === 'string' && String(element.props.className).includes('dsh-tokenlens-intel-svg'),
    ).props.viewBox
    findElement(tree, (element) => element.props?.['data-intel-drill'] === 'in').props.onClick()
    tree = renderDialog(plugin)
    const labels = findAll(tree, (element) => typeof element.props?.['data-intel-xlabel'] === 'string')
    assert.match(textOf(labels[0]), /00:00/, 'the axis switches to hours')
    // v1.19.5: older Hosts send EPOCH hours; they must convert to local clock
    // instead of all collapsing into 23:00.
    assert.equal(findAll(tree, (element) => element.props?.['data-intel-drill'] === 'out').length, 24, 'every hour has a column')
    // v1.27.0: the hourly view is a CURVE — two scored hours become two dots on
    // one polyline instead of bars.
    assert.equal(findAll(tree, (element) => typeof element.props?.['data-intel-dot'] === 'string').length, 2, 'two dots for two scored hours')
    assert.equal(findAll(tree, (element) => typeof element.props?.['data-intel-bar'] === 'string').length, 0, 'no bars in the hourly view')
    // v1.30.3: both modes must occupy the same plot box — same viewBox height and
    // the same 58px y-axis column, so the curve area does not jump when drilling.
    const intelSvg = (root) =>
      findElement(root, (element) => typeof element.props?.viewBox === 'string' && String(element.props.className).includes('dsh-tokenlens-intel-svg'))
    const yAxisBox = (root) =>
      findElement(root, (element) => String(element.props?.className).includes('dsh-tokenlens-intel-yaxis'))
    assert.equal(intelSvg(tree).props.viewBox, dailySvgBox, 'daily and hourly share one plot box')
    assert.equal(intelSvg(tree).props.viewBox.split(' ')[3], '156', 'the hourly plot is 156 tall')
    // v1.30.7: a compact column that mirrors the 22px TPS scale on the right.
    assert.equal(yAxisBox(tree).props.style.width, '22px', 'the y-axis column matches the right scale column')
    // v1.28.0: the TPS overlay merges into the hourly view too (falls back to the
    // per-model hour slot when provider-level hourly samples are missing).
    assert.ok(findElement(tree, (element) => element.props?.['data-intel-tps-line'] === 'true'), 'the hourly view keeps the TPS overlay')
    const out = findElement(tree, (element) => element.props?.['data-intel-drill'] === 'out')
    assert.ok(out, 'an hourly bar returns to the daily view')
    // v1.30.4: ONE back control survives — the one in the TPS header row (the
    // health card's inline copy was removed).
    assert.equal(
      findAll(tree, (element) => element.props?.['data-intel-drill-back'] === 'true').length,
      0,
      'no duplicate back control in the health row',
    )
    // (The TPS row's own back control renders only when that route has hourly
    // samples, which this fixture does not carry.)
    out.props.onClick()
    tree = renderDialog(plugin)
    assert.ok(findElement(tree, (element) => element.props?.['data-intel-drill'] === 'in'), 'back on the daily curve')
    // v1.24.1: the two layers drill together — clicking a TPS day also opens the
    // health layer's hourly view for that day.
    const speedDay = findElement(tree, (element) => element.props?.['data-speed-day'] !== undefined)
    assert.ok(speedDay, 'the TPS layer has a drillable day')
    speedDay.props.onClick()
    tree = renderDialog(plugin)
    assert.equal(
      findElement(tree, (element) => element.props?.['data-intel-view'] !== undefined).props['data-intel-view'],
      'hour',
      'the health layer follows the TPS drill-down',
    )
  } finally {
    plugin.dispose()
  }
})

test('the zoomed health axis flags a score below the 60 floor (v1.26.0)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      stats.intelligence.rows[0].days[0].score = 55
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    assert.ok(findElement(tree, (element) => element.props?.['data-intel-floor'] === 'true'), 'the floor marker renders')
  } finally {
    plugin.dispose()
  }
})

test('picking another model switches the health card without a Host round-trip', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: healthStatsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    const before = plugin.calls.length
    const chip = findElement(tree, (element) => element.props?.['data-intel-model'] === 'opencode-go/kimi-k3')
    assert.ok(chip, 'the second model has a chip')
    chip.props.onClick()
    tree = renderDialog(plugin)
    assert.equal(plugin.calls.length, before, 'switching models is a local, store-only change')
    assert.ok(findElement(tree, (element) => element.props?.['data-intel-score'] === '96'))
    assert.match(textOf(tree), /正常/)
  } finally {
    plugin.dispose()
  }
})

test('the health card explains itself when no model can be scored yet', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = statsFixture()
      stats.intelligence = {
        version: 1,
        enabled: true,
        attribution: 'Artificial Analysis',
        baseline: { available: false, source: 'Artificial Analysis', indexVersion: '', fetchedAt: null, ageMs: null, stale: true, error: 'not-fetched' },
        rows: [],
      }
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    const text = textOf(tree)
    assert.match(text, /模型健康曲线/)
    assert.match(text, /还没有可评估的模型/)
    assert.match(text, /未配置公开基线/)
  } finally {
    plugin.dispose()
  }
})

test('a Host without a health payload renders no health card', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    assert.doesNotMatch(textOf(tree), /模型健康曲线/)
  } finally {
    plugin.dispose()
  }
})

test('the TPS and health cards share one axis and one hovered day (v1.13.0)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = healthStatsFixture()
      // A health-only day: it must appear on the shared axis (the TPS card keeps
      // a gap) so both cards still read the same dates.
      stats.intelligence.rows[0].days.push({
        day: '2026-10-26',
        score: 90,
        tps: 90,
        ttftSeconds: 2,
        outputPerRequest: 450,
        steps: 5,
      })
      stats.intelligence.rows[0].summary.lastDay = '2026-10-26'
      // No probe here: the axis is exactly TPS days ∪ health days.
      stats.intelligence.probe = null
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    // Union axis: TPS days 10-23..25 + health days 10-23..26 => four slots.
    assert.equal(findAll(tree, (element) => typeof element.props?.['data-intel-hover'] === 'string').length, 4)
    const speedAxisLabels = findAll(tree, (element) => typeof element.props?.['data-speed-xlabel'] === 'string')
    assert.equal(speedAxisLabels[speedAxisLabels.length - 1].props['data-speed-xlabel'], '3')
    const plot = findElement(
      tree,
      (element) => typeof element.props?.onMouseMove === 'function' && element.props?.['data-speed-mode'] === 'day',
    )
    assert.equal(typeof plot.props.onMouseMove, 'function', 'the TPS card hovers by day')

    // v1.14.0: the health chart carries its own Y ticks and a date row whose
    // positions match the TPS card exactly (same vertical line per day).
    const intelTicks = findAll(tree, (element) => typeof element.props?.['data-intel-ytick'] === 'string')
    // v1.26.0: the health axis is zoomed to the 60..100 band.
    assert.deepEqual(intelTicks.map((element) => element.props['data-intel-ytick']).sort(), ['100', '60', '70', '85'])
    // v1.25.0 (plan A): TPS is overlaid on the health plot with its own right
    // axis, so there is literally one chart.
    assert.ok(findElement(tree, (element) => element.props?.['data-intel-tps-line'] === 'true'), 'the TPS line shares the health plot')
    assert.ok(findElement(tree, (element) => element.props?.['data-intel-tps-area'] === 'true'), 'the TPS area sits under the health line')
    // v1.30.5: the TPS stroke and its translucent fill must be the SAME colour.
    const tpsLineAttrs = findElement(tree, (element) => element.props?.['data-intel-tps-line'] === 'true').props
    const tpsAreaAttrs = findElement(tree, (element) => element.props?.['data-intel-tps-area'] === 'true').props
    assert.equal(tpsLineAttrs.stroke, '#56b4e9')
    assert.equal(String(tpsAreaAttrs.fill).startsWith('rgba(86,180,233'), true, 'the area is the same hue at low alpha')
    assert.ok(findElement(tree, (element) => element.props?.['data-intel-tps-axis'] === 'true'), 'a right-hand TPS scale is drawn')
    // v1.29.0: the merged card owns the only visible plot, so the date row lives
    // on the health layer (the old TPS layer is hidden by CSS).
    const intelLabels = findAll(tree, (element) => typeof element.props?.['data-intel-xlabel'] === 'string')
    assert.ok(intelLabels.length > 0, 'the merged chart draws its own date row')
    assert.match(textOf(intelLabels[0]), /^\d{2}-\d{2}$/, 'dates are MM-DD')
    assert.equal(
      findAll(tree, (element) => typeof element.props?.['data-intel-hover'] === 'string').length,
      4,
      'the health layer keeps one slot per shared day',
    )
    // v1.29.0: the date row lives inside the health plot area (the merged card's
    // only visible plot), so its width excludes the Y-axis column.
    const intelPlotarea = findElement(tree, (element) => element.props?.['data-intel-plotarea'] === 'true')
    assert.equal(
      findAll(intelPlotarea, (element) => element.props?.['data-intel-axis'] === 'true').length,
      1,
      'the merged card draws its date row inside its plot area',
    )

    // Hover the health-only day from the TPS card: both readouts must switch to
    // that date, and the TPS card says it has no speed sample there.
    plot.props.onMouseMove({ currentTarget: { clientWidth: 320 }, offsetX: 300 })
    tree = renderDialog(plugin)
    const speedReadout = findElement(tree, (element) => element.props?.['data-speed-readout'] === 'true')
    assert.equal(speedReadout.props['data-speed-readout-empty'], 'true')
    assert.match(textOf(speedReadout), /10-26/)
    const intelReadout = findElement(tree, (element) => element.props?.['data-intel-readout'] !== undefined && element.props['data-intel-readout'] !== 'none')
    assert.match(textOf(intelReadout), /10-26/)
    assert.match(textOf(intelReadout), /90/)
    assert.equal(findElement(tree, (element) => element.props?.['data-intel-crosshair'] === '3') !== undefined, true, 'the health chart draws the same crosshair')

    // And the reverse: hovering the health chart highlights the TPS card too.
    const hit = findElement(tree, (element) => element.props?.['data-intel-hover'] === '1')
    hit.props.onMouseEnter()
    tree = renderDialog(plugin)
    const speedReadout2 = findElement(tree, (element) => element.props?.['data-speed-readout'] === 'true')
    assert.equal(speedReadout2.props['data-speed-readout-empty'], undefined)
    assert.match(textOf(speedReadout2), /2026-10-24/)
    assert.match(textOf(speedReadout2), /100\.0 tok\/s/)
  } finally {
    plugin.dispose()
  }
})

test('the plugin version line is omitted when the Host does not report one', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    assert.doesNotMatch(textOf(tree), /插件 v/)
  } finally {
    plugin.dispose()
  }
})

test('the dialog entry renders nothing while closed and never throws', () => {
  const plugin = loadPlugin()
  try {
    const chip = dockOf(plugin).component
    const dialog = dialogOf(plugin).component
    assert.equal(chip({ t: plugin.t }), null, 'no data yet: the chip stays silent')
    assert.equal(dialog({ sessionId: 'session-1', t: plugin.t }), null, 'a closed dialog renders nothing')
    // The degraded path itself must be renderable: no props at all.
    assert.doesNotThrow(() => chip({}))
    assert.doesNotThrow(() => dialog({}))
    assert.equal(chip({}), null)
    assert.equal(dialog({}), null)
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// Provider management page (v0.9.0).
// ---------------------------------------------------------------------------

test('the management page opens from the dialog header, loads providers and 返回 restores usage', async () => {
  const plugin = loadPlugin()
  try {
    const usageTree = await settleDialog(plugin, 'opencode-go')
    assert.equal(usageTree.props.title, 'dsh-TokenLens · 词元透镜 · OpenCode', 'the usage dialog keeps the plugin + provider title')
    const manage = manageButtonOf(usageTree)
    assert.ok(manage, 'the dialog carries a 管理 button')
    assert.match(textOf(manage), /管理/)
    manage.props.onClick()

    // The view switch is synchronous; the provider list read is still in flight.
    const loadingTree = renderDialog(plugin)
    assert.equal(loadingTree.props.title, 'dsh-TokenLens · 词元透镜 · 管理页', 'the management view retitles the modal to plugin + page')
    assert.match(textOf(loadingTree), /正在读取供应商配置…/)
    assert.match(textOf(loadingTree), /← 返回/)
    assert.ok(backButtonOf(loadingTree), 'the back arrow is present while loading')

    await settle()
    const tree = renderDialog(plugin)
    const text = textOf(tree)
    // v0.15.0: the DSH model settings drive the primary list.
    assert.match(text, /DSH 模型设置中的供应商/)
    assert.ok(text.includes('OpenCode'))
    assert.ok(text.includes('Command Code'))
    assert.ok(text.includes('Anthropic'), 'a DSH-only route without an adapter is listed read-only')
    assert.match(text, /DSH 已配置，但插件暂时无法自动识别其用量接口/)
    assert.ok(text.includes('配置文件：'), 'the settings path is shown as a hint')
    assert.ok(text.includes('~/.dsh/dsh-tokenlens/providers.json'), 'the settings path is home-relative in the UI')
    assert.equal(text.includes('C:/Users/x/'), false, 'the raw home path is not rendered')
    assert.equal(
      plugin.calls.filter((call) => call.payload.action === 'providers').length,
      2,
      'one silent startup read plus the page read when 管理 opens',
    )

    // The plugin-only preset adapters are collapsed inside the 全部 tab.
    const allTab = switchProviderFilter(plugin, tree, 'all')
    const expanded = expandPresetSection(plugin, allTab)
    assert.ok(textOf(expanded).includes('DeepSeek Account'), 'the collapsed preset section holds the account provider')
    assert.match(textOf(expanded), /插件适配器（DSH 未配置）/)

    backButtonOf(expanded).props.onClick()
    const usageAgain = renderDialog(plugin)
    assert.equal(usageAgain.props.title, 'dsh-TokenLens · 词元透镜 · OpenCode', 'the provider title is restored')
    assert.match(textOf(usageAgain), /套餐容量/)
    assert.match(textOf(usageAgain), /本机 Token 用量/)
    assert.equal(actions(plugin).filter((action) => action === 'providers').length, 2, '返回 does not refetch')
  } finally {
    plugin.dispose()
  }
})

test('the management page lists every provider with label, kind badge and enabled toggle', async () => {
  const plugin = loadPlugin()
  try {
    // v0.17.0: 全部 is the union list; 已配置/内置 are exercised by their own tests.
    let tree = await settleManagementAll(plugin)
    tree = expandPresetSection(plugin, tree)
    const cards = providerCardsOf(tree)
    assert.deepEqual(
      cards.map((card) => card.props['data-provider']),
      ['opencode-go', 'commandcode', 'deepseek', 'deepseek-account', 'openrouter', 'moonshot'],
      'the DSH section comes first, then the preset adapters in Host order',
    )
    const text = textOf(tree)
    for (const label of ['OpenCode', 'Command Code', 'DeepSeek', 'DeepSeek Account', 'OpenRouter', 'Moonshot Kimi']) {
      assert.ok(text.includes(label), `the list shows ${label}`)
    }
    assert.deepEqual(
      findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-kind').map((badge) => badge.props['data-kind']),
      ['windows', 'windows', 'balance', 'balance', 'balance', 'balance'],
      'each provider carries its kind badge',
    )
    assert.match(text, /额度窗口/)
    assert.match(text, /余额/)

    const toggles = findAll(tree, (element) => element.props?.['data-provider-enabled'] !== undefined)
    assert.deepEqual(
      toggles.map((toggle) => [toggle.props['data-provider-enabled'], toggle.props.checked]),
      [
        ['opencode-go', true],
        ['commandcode', false],
        ['deepseek', true],
        ['deepseek-account', true],
        ['openrouter', true],
        ['moonshot', false],
      ],
      'the toggle mirrors the Host state',
    )
    // Per-row status: configured with its key source, disabled, missing key.
    assert.match(textOf(providerCardOf(tree, 'opencode-go')), /已配置/)
    assert.match(textOf(providerCardOf(tree, 'opencode-go')), /来源：env/)
    assert.match(textOf(providerCardOf(tree, 'commandcode')), /已停用/)
    assert.match(textOf(providerCardOf(tree, 'openrouter')), /缺 Key/)
    assert.match(textOf(providerCardOf(tree, 'deepseek-account')), /来源：service/)
  } finally {
    plugin.dispose()
  }
})

test('toggling the enabled switch sends providerUpdate with only the enabled flag', async () => {
  let opencodeEnabled = true
  const updates = []
  const providerList = () => ({
    ok: true,
    storeFile: '',
    providers: [
      providerEntry({ providerId: 'opencode-go', enabled: opencodeEnabled }),
      providerEntry({ providerId: 'deepseek', label: 'DeepSeek', kind: 'balance' }),
    ],
  })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providerList()
    if (payload.action === 'providerUpdate') {
      updates.push(payload)
      if (typeof payload.update?.enabled === 'boolean') opencodeEnabled = payload.update.enabled
      return providerList()
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagement(plugin)
    const toggle = providerInputOf(tree, 'data-provider-enabled', 'opencode-go')
    assert.equal(toggle.props.checked, true)
    toggle.props.onChange({ target: { checked: false } })
    await settle()
    tree = renderDialog(plugin)

    assert.equal(updates.length, 1, 'one update is sent')
    assert.equal(updates[0].providerId, 'opencode-go')
    assert.deepEqual(updates[0].update, { enabled: false }, 'only the enabled flag is sent')
    assert.equal(
      providerInputOf(tree, 'data-provider-enabled', 'opencode-go').props.checked,
      false,
      'the answer is adopted by the toggle',
    )
    assert.match(textOf(providerCardOf(tree, 'opencode-go')), /已停用/)
  } finally {
    plugin.dispose()
  }
})

test('saving a console URL sends only providerUpdate {consoleUrl} (no credential fields exist)', async () => {
  const nextConsoleUrl = 'https://openrouter.ai/settings/keys'
  const updates = []
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture()
    if (payload.action === 'providerUpdate') {
      updates.push(payload)
      return providersFixture()
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagementAll(plugin)
    tree = expandPresetSection(plugin, tree)
    tree = expandProvider(plugin, tree, 'openrouter')
    // The console URL is a display link, not a credential: it stays editable.
    const input = providerInputOf(tree, 'data-provider-consoleurl', 'openrouter')
    assert.ok(input, 'the editor offers a console-URL input')
    assert.equal(input.props.value, 'https://openrouter.ai/settings/credits', 'the draft is seeded from the wire')
    assert.equal(
      providerInputOf(tree, 'data-provider-key', 'openrouter'),
      undefined,
      'the Host never sends a stored secret back, and the client asks for none',
    )

    input.props.onChange({ target: { value: nextConsoleUrl } })
    tree = renderDialog(plugin)
    assert.equal(
      providerInputOf(tree, 'data-provider-consoleurl', 'openrouter').props.value,
      nextConsoleUrl,
      'the typed draft stays in the input',
    )
    editorButtonOf(tree, 'dsh-tokenlens-save').props.onClick()
    await settle()

    assert.equal(updates.length, 1, 'one update is sent')
    assert.equal(updates[0].providerId, 'openrouter')
    assert.deepEqual(updates[0].update, { consoleUrl: nextConsoleUrl }, 'only the changed non-credential field is sent')
    assert.deepEqual(Object.keys(updates[0].update), ['consoleUrl'], 'no apiKey/baseURL key can appear in a UI payload')

    // The answered list re-seeds the draft (the fixture keeps its static URL).
    tree = renderDialog(plugin)
    assert.equal(
      providerInputOf(tree, 'data-provider-consoleurl', 'openrouter').props.value,
      'https://openrouter.ai/settings/credits',
    )
  } finally {
    plugin.dispose()
  }
})

test('the Open Design editor renders a workspace-ID field and saves only the changed value (v1.3.5)', async () => {
  const updates = []
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixtureWithWorkspace()
    if (payload.action === 'providerUpdate') {
      updates.push(payload)
      return providersFixtureWithWorkspace({ workspaceId: payload.update?.workspaceId })
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagementAll(plugin)
    tree = expandPresetSection(plugin, tree)
    tree = expandProvider(plugin, tree, 'open-design')
    const input = providerInputOf(tree, 'data-provider-workspaceid', 'open-design')
    assert.ok(input, 'the workspace-scoped provider offers a workspace-ID input')
    assert.equal(input.props.value, 'ws_existing', 'the draft is seeded from the wire')

    // No other provider renders the field, not even a DSH-managed one.
    tree = expandProvider(plugin, tree, 'opencode-go')
    assert.equal(
      providerInputOf(tree, 'data-provider-workspaceid', 'opencode-go'),
      undefined,
      'a provider whose Host payload carries no workspaceId renders no such input',
    )

    tree = expandProvider(plugin, tree, 'open-design')
    providerInputOf(tree, 'data-provider-workspaceid', 'open-design').props.onChange({
      target: { value: 'https://open-design.ai/cloud/dashboard?workspaceId=ws_pasted&tab=billing' },
    })
    tree = renderDialog(plugin)
    assert.equal(
      providerInputOf(tree, 'data-provider-workspaceid', 'open-design').props.value,
      'ws_pasted',
      'a pasted console URL is reduced to its workspace id (v1.3.9)',
    )
    editorButtonOf(tree, 'dsh-tokenlens-save').props.onClick()
    await settle()

    assert.equal(updates.length, 1, 'one update is sent')
    assert.equal(updates[0].providerId, 'open-design')
    assert.deepEqual(updates[0].update, { workspaceId: 'ws_pasted' }, 'the extracted workspace id is sent')
  } finally {
    plugin.dispose()
  }
})

test('a pasted console URL with only a workspace id keeps it verbatim', async () => {
  const updates = []
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixtureWithWorkspace()
    if (payload.action === 'providerUpdate') {
      updates.push(payload)
      return providersFixtureWithWorkspace({ workspaceId: payload.update?.workspaceId })
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagementAll(plugin)
    tree = expandPresetSection(plugin, tree)
    tree = expandProvider(plugin, tree, 'open-design')
    providerInputOf(tree, 'data-provider-workspaceid', 'open-design').props.onChange({
      target: { value: '  ws_plain  ' },
    })
    tree = renderDialog(plugin)
    assert.equal(providerInputOf(tree, 'data-provider-workspaceid', 'open-design').props.value, 'ws_plain')
  } finally {
    plugin.dispose()
  }
})

test('the Open Design editor offers a write-only Control Key input (v1.3.9)', async () => {
  const updates = []
  let hasKey = false
  const payload = () => {
    const base = providersFixtureWithWorkspace()
    base.providers = base.providers.map((entry) =>
      entry.providerId === 'open-design' ? { ...entry, hasKey } : entry,
    )
    return base
  }
  const plugin = loadPlugin((call) => {
    if (call.action === 'hello') return { ok: true }
    if (call.action === 'stats') return { ok: true, stats: statsFixture() }
    if (call.action === 'providers') return payload()
    if (call.action === 'providerUpdate') {
      updates.push(call)
      if (typeof call.update?.apiKey === 'string' && call.update.apiKey !== '') hasKey = true
      return payload()
    }
    return { ok: true, snapshot: snapshotFixture(call.providerId) }
  })
  try {
    let tree = await settleManagementAll(plugin)
    tree = expandPresetSection(plugin, tree)
    tree = expandProvider(plugin, tree, 'open-design')
    const input = providerInputOf(tree, 'data-provider-controlkey', 'open-design')
    assert.ok(input, 'the Control Key input is rendered')
    assert.equal(input.props.type, 'password', 'the key is masked')
    assert.equal(input.props.value, '', 'the Host never echoes a stored secret back')
    assert.match(String(input.props.placeholder), /粘贴 Control Key/, 'an unsaved key invites a paste')

    // No other provider gets a credential input: v0.14.0's rule still holds.
    tree = expandProvider(plugin, tree, 'opencode-go')
    assert.equal(
      providerInputOf(tree, 'data-provider-controlkey', 'opencode-go'),
      undefined,
      'only the workspace-scoped adapter accepts a secret here',
    )

    tree = expandProvider(plugin, tree, 'open-design')
    providerInputOf(tree, 'data-provider-controlkey', 'open-design').props.onChange({
      target: { value: '  od_control_typed  ' },
    })
    tree = renderDialog(plugin)
    assert.equal(
      providerInputOf(tree, 'data-provider-controlkey', 'open-design').props.value,
      '  od_control_typed  ',
      'the typed secret stays in the masked input',
    )
    const saveButton = editorButtonOf(tree, 'dsh-tokenlens-save')
    assert.equal(saveButton.props.disabled, false, 'a typed secret enables the save button')
    saveButton.props.onClick()
    await settle()

    assert.equal(updates.length, 1, 'one update is sent')
    assert.deepEqual(updates[0].update, { apiKey: 'od_control_typed' }, 'the trimmed key is sent exactly once')
    assert.equal(updates[0].providerId, 'open-design')

    // After the Host confirms, the draft is dropped and the placeholder reports it.
    tree = renderDialog(plugin)
    const settled = providerInputOf(tree, 'data-provider-controlkey', 'open-design')
    assert.equal(settled.props.value, '', 'the typed secret does not linger in the input')
    assert.match(String(settled.props.placeholder), /已保存/, 'the placeholder says a key is stored')

    // An untouched field never sends an empty apiKey (which would clear nothing).
    editorButtonOf(tree, 'dsh-tokenlens-save').props.onClick()
    await settle()
    assert.equal(updates.length, 1, 'no redundant update is sent without a typed secret')
  } finally {
    plugin.dispose()
  }
})

test('an Open Design missing-key banner explains the requirement and links to the management page', async () => {
  let failing = false
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixtureWithWorkspace()
    if (failing && payload.action !== 'hello' && payload.action !== 'stats' && payload.action !== 'providers') {
      return {
        ok: false,
        error: {
          code: 'missing-key',
          message: 'OpenDesign quota needs a workspace id: set it on the plugin management page',
          retryable: false,
        },
        snapshot: null,
      }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    // A missing key hides the chip, so the dialog is opened while the read still
    // succeeds and the failure is then forced by the refresh button.
    const tree = await settleDialog(plugin, 'open-design')
    failing = true
    const refresh = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-refresh')
    assert.ok(refresh, 'the dialog carries a refresh button')
    refresh.props.onClick()
    await settle()
    const failedTree = renderDialog(plugin)
    const text = textOf(failedTree)
    assert.match(text, /Open Design 额度查询需要工作区 ID 与 Control Key/)
    assert.match(text, /set it on the plugin management page/, 'the Host detail line is kept')
    const configure = findElement(failedTree, (element) => element.props?.className === 'dsh-tokenlens-configure-provider')
    assert.ok(configure, 'the banner offers a jump to the management page')
    configure.props.onClick()
    const managementTree = renderDialog(plugin)
    assert.ok(
      findElement(managementTree, (element) => element.props?.['data-manage-tab'] === 'providers'),
      'the jump switches the dialog body to the management page',
    )
  } finally {
    plugin.dispose()
  }
})

test('no provider editor renders API-key, Base-URL, reveal or clear controls', async () => {  const plugin = loadPlugin()
  try {
    let tree = await settleManagementAll(plugin)
    tree = expandPresetSection(plugin, tree)
    for (const providerId of ['opencode-go', 'commandcode', 'deepseek', 'deepseek-account', 'openrouter', 'moonshot']) {
      tree = expandProvider(plugin, tree, providerId)
      for (const attr of ['data-provider-key', 'data-provider-baseurl', 'data-provider-reveal', 'data-provider-clear']) {
        assert.equal(
          providerInputOf(tree, attr, providerId),
          undefined,
          `${providerId}: ${attr} must never render in v0.14.0`,
        )
      }
    }
    // The bundle itself must not carry the old credential controls either.
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    for (const marker of ['data-provider-key', 'data-provider-baseurl', 'data-provider-override', 'providerApiKey', 'providerBaseURL']) {
      assert.equal(source.includes(marker), false, `client.js no longer defines ${marker}`)
    }
  } finally {
    plugin.dispose()
  }
})

test('测试连接 calls providerTest and shows the snapshot summary on success', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture()
    if (payload.action === 'providerTest') return { ok: true, snapshot: snapshotFixture(payload.providerId) }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagement(plugin)
    tree = expandProvider(plugin, tree, 'opencode-go')
    const testButton = editorButtonOf(tree, 'dsh-tokenlens-test')
    assert.ok(testButton, 'the editor offers 测试连接')
    assert.match(textOf(testButton), /测试连接/)
    testButton.props.onClick()
    await settle()
    tree = renderDialog(plugin)

    const payload = lastCallWith(plugin, 'providerTest')
    assert.deepEqual(payload, { action: 'providerTest', providerId: 'opencode-go' })
    const card = textOf(providerCardOf(tree, 'opencode-go'))
    assert.match(card, /可用/, 'the row reports the successful test')
    assert.match(card, /5 小时 2%/, 'the row summarises the forced upstream read')
    assert.match(card, /本周 24%/)
  } finally {
    plugin.dispose()
  }
})

test('a failing 测试连接 shows the localized error and the payload message', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture()
    if (payload.action === 'providerTest') {
      return {
        ok: false,
        error: { code: 'unauthorized', message: 'upstream rejected the key', retryable: false },
        snapshot: null,
      }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagement(plugin)
    tree = expandProvider(plugin, tree, 'opencode-go')
    editorButtonOf(tree, 'dsh-tokenlens-test').props.onClick()
    await settle()
    tree = renderDialog(plugin)
    const card = textOf(providerCardOf(tree, 'opencode-go'))
    assert.match(card, /错误/)
    assert.match(card, /API Key 无效或已过期/)
    assert.match(card, /upstream rejected the key/)
    assert.match(textOf(tree), /测试连接/, 'the editor stays usable for a retry')
  } finally {
    plugin.dispose()
  }
})

test('a failed save keeps the editor and draft, and shows the error on the row', async () => {
  const draftUrl = 'https://example.com/usage'
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture()
    if (payload.action === 'providerUpdate') {
      return {
        ok: false,
        error: { code: 'unsupported-provider', message: 'provider "openrouter" is not built in', retryable: false },
      }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagementAll(plugin)
    tree = expandPresetSection(plugin, tree)
    tree = expandProvider(plugin, tree, 'openrouter')
    // A non-credential draft is enough to exercise the failed-save path.
    providerInputOf(tree, 'data-provider-consoleurl', 'openrouter').props.onChange({ target: { value: draftUrl } })
    tree = renderDialog(plugin)
    editorButtonOf(tree, 'dsh-tokenlens-save').props.onClick()
    await settle()
    tree = renderDialog(plugin)
    const card = textOf(providerCardOf(tree, 'openrouter'))
    assert.match(card, /错误/)
    assert.match(card, /not built in/)
    assert.equal(
      providerInputOf(tree, 'data-provider-consoleurl', 'openrouter').props.value,
      draftUrl,
      'the draft survives a failed save',
    )
    assert.ok(providerInputOf(tree, 'data-provider-consoleurl', 'openrouter'), 'the editor stays expanded')
  } finally {
    plugin.dispose()
  }
})

test('deepseek-account keeps its account-service hint with no key field while enable/disable still works', async () => {
  const plugin = loadPlugin()
  try {
    let tree = await settleManagementAll(plugin)
    tree = expandPresetSection(plugin, tree)
    tree = expandProvider(plugin, tree, 'deepseek-account')
    assert.equal(
      providerInputOf(tree, 'data-provider-key', 'deepseek-account'),
      undefined,
      'the DSH account service owns the credential: no key field exists',
    )
    assert.equal(
      providerInputOf(tree, 'data-provider-baseurl', 'deepseek-account'),
      undefined,
      'the account service has no editable endpoint either',
    )
    assert.match(textOf(providerCardOf(tree, 'deepseek-account')), /使用 DSH 账户服务/)
    // The account service is not a missing model route: it gets its own hint and
    // not the "add a DSH route" hint either.
    assert.equal(unmanagedHintOf(tree, 'deepseek-account'), undefined)
    assert.equal(inheritedNoteOf(tree, 'deepseek-account'), undefined)

    const toggle = providerInputOf(tree, 'data-provider-enabled', 'deepseek-account')
    assert.equal(toggle.props.disabled, false, 'enable/disable is still available')
    toggle.props.onChange({ target: { checked: false } })
    await settle()
    const update = lastCallWith(plugin, 'providerUpdate')
    assert.equal(update.providerId, 'deepseek-account')
    assert.deepEqual(update.update, { enabled: false })

    // Every other provider is credential-free too, while names/console stay editable.
    tree = expandProvider(plugin, renderDialog(plugin), 'openrouter')
    assert.ok(providerInputOf(tree, 'data-provider-shortlabel', 'openrouter'), 'name editing stays')
    assert.ok(providerInputOf(tree, 'data-provider-consoleurl', 'openrouter'), 'console editing stays')
    assert.equal(providerInputOf(tree, 'data-provider-key', 'openrouter'), undefined)
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// Uniform provider cards + editable short/full names (v0.12.0).
// ---------------------------------------------------------------------------

test('the provider editor prefills 短标签 and 全名 with their limits and hints', async () => {
  const plugin = loadPlugin()
  try {
    let tree = await settleManagementAll(plugin)
    tree = expandPresetSection(plugin, tree)
    tree = expandProvider(plugin, tree, 'commandcode')
    const shortInput = providerInputOf(tree, 'data-provider-shortlabel', 'commandcode')
    assert.ok(shortInput, 'the editor offers a 短标签 input')
    assert.equal(shortInput.props.type, 'text')
    assert.equal(shortInput.props.value, 'CC', 'the short-label draft is seeded from the wire shortLabel')
    assert.equal(shortInput.props.maxLength, 12, 'the Host limit caps the short label')
    const fullInput = providerInputOf(tree, 'data-provider-label', 'commandcode')
    assert.ok(fullInput, 'the editor offers a 全名 input')
    assert.equal(fullInput.props.type, 'text')
    assert.equal(fullInput.props.value, 'Command Code', 'the full-name draft is seeded from the wire label')
    assert.equal(fullInput.props.maxLength, 40, 'the Host limit caps the full name')

    const card = textOf(providerCardOf(tree, 'commandcode'))
    assert.match(card, /1–12 字符/, 'the short-label limit is hinted')
    assert.match(card, /1–40 字符/, 'the full-name limit is hinted')
    assert.match(card, /恢复默认名称/, 'the restore-defaults button is part of the editor')

    // Every card header has the same five deterministic columns, so no card's
    // status pill can wrap onto a second row and change that card's height.
    const headOf = (providerCard) =>
      findElement(providerCard, (element) => element.props?.className === 'dsh-tokenlens-provider-head')
    assert.deepEqual(
      providerCardsOf(tree).map((providerCard) => headOf(providerCard).children.map((child) => child.props?.className)),
      Array.from({ length: 6 }, () => [
        'dsh-tokenlens-avatar',
        'dsh-tokenlens-provider-toggle',
        'dsh-tokenlens-kind',
        'dsh-tokenlens-provider-status',
        'dsh-tokenlens-enabled-wrap',
      ]),
      'all cards share avatar | name | kind | status | enable in that order',
    )
  } finally {
    plugin.dispose()
  }
})

test('saving changed labels sends exactly the changed name fields and adopts the answered payload', async () => {
  const labels = { label: 'OpenCode', shortLabel: 'OC' }
  const updates = []
  const providerList = () => ({
    ok: true,
    storeFile: '',
    providers: [
      providerEntry({ providerId: 'opencode-go', label: labels.label, shortLabel: labels.shortLabel }),
      providerEntry({ providerId: 'commandcode', label: 'Command Code', shortLabel: 'CC' }),
    ],
  })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providerList()
    if (payload.action === 'providerUpdate') {
      updates.push(payload)
      const update = payload.update ?? {}
      if (typeof update.shortLabel === 'string') labels.shortLabel = update.shortLabel === '' ? 'OC' : update.shortLabel
      if (typeof update.label === 'string') labels.label = update.label === '' ? 'OpenCode' : update.label
      return providerList()
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagement(plugin)
    tree = expandProvider(plugin, tree, 'opencode-go')
    providerInputOf(tree, 'data-provider-shortlabel', 'opencode-go').props.onChange({ target: { value: 'XY' } })
    providerInputOf(tree, 'data-provider-label', 'opencode-go').props.onChange({ target: { value: 'OpenCode Prime' } })
    tree = renderDialog(plugin)
    editorButtonOf(tree, 'dsh-tokenlens-save').props.onClick()
    await settle()

    assert.equal(updates.length, 1, 'one providerUpdate is sent')
    assert.equal(updates[0].providerId, 'opencode-go')
    assert.deepEqual(updates[0].update, { shortLabel: 'XY', label: 'OpenCode Prime' })
    assert.deepEqual(
      Object.keys(updates[0].update).sort(),
      ['label', 'shortLabel'],
      'only the two changed name fields are submitted (no apiKey/baseURL/consoleUrl noise)',
    )

    tree = renderDialog(plugin)
    const card = providerCardOf(tree, 'opencode-go')
    assert.match(textOf(card), /OpenCode Prime/, 'the card name/header adopts the answered full name')
    assert.match(textOf(card), /短标签：XY/)
    assert.match(textOf(card), /全名：OpenCode Prime/)
    const avatar = findAll(card, (element) => element.props?.className === 'dsh-tokenlens-avatar')[0]
    assert.equal(textOf(avatar), 'XY', 'the avatar shows the answered short label')
    assert.equal(
      providerInputOf(tree, 'data-provider-shortlabel', 'opencode-go').props.value,
      'XY',
      'the editor re-seeds the draft from the answered payload',
    )
    assert.equal(providerInputOf(tree, 'data-provider-label', 'opencode-go').props.value, 'OpenCode Prime')

    // The chip label catalog is adopted too: 返回 shows the new short label.
    backButtonOf(tree).props.onClick()
    const chip = await settleChip(plugin, 'opencode-go')
    assert.equal(textOf(brandOf(chip)), 'XY', 'the chip brand follows the updated short label')
  } finally {
    plugin.dispose()
  }
})

test('clearing both name inputs sends empty strings and restores the built-in names', async () => {
  const builtin = { label: 'Command Code', shortLabel: 'CC' }
  let custom = { label: 'Command Code Pro', shortLabel: 'CCX' }
  const updates = []
  const providerList = () => ({
    ok: true,
    storeFile: '',
    providers: [providerEntry({ providerId: 'commandcode', label: custom.label, shortLabel: custom.shortLabel })],
  })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providerList()
    if (payload.action === 'providerUpdate') {
      updates.push(payload)
      const update = payload.update ?? {}
      custom = {
        label: typeof update.label === 'string' ? update.label || builtin.label : custom.label,
        shortLabel: typeof update.shortLabel === 'string' ? update.shortLabel || builtin.shortLabel : custom.shortLabel,
      }
      return providerList()
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagement(plugin)
    tree = expandProvider(plugin, tree, 'commandcode')
    assert.equal(providerInputOf(tree, 'data-provider-shortlabel', 'commandcode').props.value, 'CCX')
    assert.equal(providerInputOf(tree, 'data-provider-label', 'commandcode').props.value, 'Command Code Pro')

    providerInputOf(tree, 'data-provider-shortlabel', 'commandcode').props.onChange({ target: { value: '' } })
    providerInputOf(tree, 'data-provider-label', 'commandcode').props.onChange({ target: { value: '' } })
    tree = renderDialog(plugin)
    editorButtonOf(tree, 'dsh-tokenlens-save').props.onClick()
    await settle()

    assert.equal(updates.length, 1)
    assert.deepEqual(updates[0].update, { shortLabel: '', label: '' }, 'empty strings clear both overrides')

    tree = renderDialog(plugin)
    const card = providerCardOf(tree, 'commandcode')
    assert.match(textOf(card), /短标签：CC/, 'the built-in short label is restored')
    assert.match(textOf(card), /全名：Command Code/, 'the built-in full name is restored')
    assert.doesNotMatch(textOf(card), /Command Code Pro/, 'the override is gone from the card')
    assert.equal(providerInputOf(tree, 'data-provider-shortlabel', 'commandcode').props.value, 'CC')
    assert.equal(providerInputOf(tree, 'data-provider-label', 'commandcode').props.value, 'Command Code')
  } finally {
    plugin.dispose()
  }
})

test('the 恢复默认名称 button sends both name overrides as empty strings', async () => {
  const updates = []
  let overridden = true
  const providerList = () => ({
    ok: true,
    storeFile: '',
    providers: [
      providerEntry({
        providerId: 'commandcode',
        label: overridden ? 'CC Custom' : 'Command Code',
        shortLabel: overridden ? 'CUS' : 'CC',
      }),
    ],
  })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providerList()
    if (payload.action === 'providerUpdate') {
      updates.push(payload)
      const update = payload.update ?? {}
      if (update.shortLabel === '' && update.label === '') overridden = false
      return providerList()
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagement(plugin)
    tree = expandProvider(plugin, tree, 'commandcode')
    // A dirty draft must not leak into the restore call: it clears both overrides.
    providerInputOf(tree, 'data-provider-shortlabel', 'commandcode').props.onChange({ target: { value: 'ZZZ' } })
    tree = renderDialog(plugin)
    editorButtonOf(tree, 'dsh-tokenlens-restore-labels').props.onClick()
    await settle()

    assert.equal(updates.length, 1)
    assert.deepEqual(updates[0].providerId, 'commandcode')
    assert.deepEqual(updates[0].update, { shortLabel: '', label: '' })

    tree = renderDialog(plugin)
    const card = providerCardOf(tree, 'commandcode')
    assert.match(textOf(card), /全名：Command Code/, 'the built-in full name is adopted')
    assert.match(textOf(card), /短标签：CC/, 'the built-in short label is adopted')
    assert.equal(providerInputOf(tree, 'data-provider-shortlabel', 'commandcode').props.value, 'CC')
    assert.equal(providerInputOf(tree, 'data-provider-label', 'commandcode').props.value, 'Command Code')
  } finally {
    plugin.dispose()
  }
})

test('over-long names show the inline limit error and the Host rejection is rendered on the row', async () => {
  const tooLongLabel = 'X'.repeat(41)
  const tooLongShort = 'X'.repeat(13)
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture()
    if (payload.action === 'providerUpdate') {
      // The Host validates the name limits and rejects with HTTP 500: the body is
      // still the JSON error envelope, but it also carries a cached snapshot, so
      // it is longer than the client's short message preview.
      return {
        __httpStatus: 500,
        __body: {
          ok: false,
          error: { code: 'parse', message: 'provider label must be 40 characters or fewer', retryable: false },
          snapshot: snapshotFixture(payload.providerId),
        },
      }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagement(plugin)
    tree = expandProvider(plugin, tree, 'opencode-go')
    // The stub input does not enforce maxlength, so this simulates a pasted draft
    // that is longer than the Host's validation limit.
    providerInputOf(tree, 'data-provider-shortlabel', 'opencode-go').props.onChange({
      target: { value: tooLongShort },
    })
    providerInputOf(tree, 'data-provider-label', 'opencode-go').props.onChange({ target: { value: tooLongLabel } })
    tree = renderDialog(plugin)
    const before = textOf(providerCardOf(tree, 'opencode-go'))
    assert.match(before, /最多 40 个字符/, 'the client shows the full-name length error')
    assert.match(before, /最多 12 个字符/, 'the client shows the short-label length error')
    assert.equal(
      providerInputOf(tree, 'data-provider-label', 'opencode-go').props['aria-invalid'],
      'true',
      'the invalid field is marked for assistive tech',
    )

    editorButtonOf(tree, 'dsh-tokenlens-save').props.onClick()
    await settle()
    const update = lastCallWith(plugin, 'providerUpdate')
    assert.deepEqual(update.update, { shortLabel: tooLongShort, label: tooLongLabel }, 'the Host remains authoritative')

    tree = renderDialog(plugin)
    const card = textOf(providerCardOf(tree, 'opencode-go'))
    assert.match(card, /无法解析用量服务的返回内容/, 'the localized Host error code is rendered')
    assert.match(card, /provider label must be 40 characters or fewer/, 'the full HTTP-500 envelope message is rendered')
    assert.ok(providerInputOf(tree, 'data-provider-label', 'opencode-go'), 'the editor stays usable for a retry')
  } finally {
    plugin.dispose()
  }
})

test('the provider grid top-aligns cards and gives collapsed cards a uniform height (static CSS)', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(
    source,
    /\.dsh-tokenlens-providers\{display:grid;grid-template-columns:repeat\(auto-fill,minmax\(300px,1fr\)\);gap:8px;align-items:start\}/,
    'the provider grid top-aligns its cards instead of stretching every row',
  )
  assert.doesNotMatch(source, /grid-auto-rows:1fr/, 'no uniform row track lets one expanded card stretch its whole row')
  assert.doesNotMatch(
    source,
    /\.dsh-tokenlens-provider-card\{[^}]*height:100%/,
    'cards no longer stretch to the tallest card of their row',
  )
  assert.match(
    source,
    /\.dsh-tokenlens-provider-card\{[^}]*min-height:84px/,
    'collapsed cards share one uniform minimum height',
  )
  assert.match(
    source,
    /\.dsh-tokenlens-provider-head\{display:grid;grid-template-columns:auto minmax\(0,1fr\) auto auto auto;/,
    'the card header is a deterministic five-column grid row',
  )
  assert.doesNotMatch(source, /\.dsh-tokenlens-provider-head\{[^}]*flex-wrap:wrap/, 'the header no longer wraps unevenly')
  assert.match(source, /\.dsh-tokenlens-provider-status\{flex:none;[^}]*white-space:nowrap/, 'status pills never wrap')
  assert.match(source, /\.dsh-tokenlens-kind\{flex:none;[^}]*white-space:nowrap/, 'kind badges never wrap')
})

test('junk providers payloads degrade to empty/defensive states without throwing', async () => {
  const cases = [
    { providers: 'nonsense', expected: 'empty' },
    { expected: 'empty' },
    {
      providers: [null, 5, 'x', {}, { providerId: '' }, { providerId: 'mystery', label: 7, kind: 'weird', enabled: 'yes', hasKey: 'maybe', baseURL: 5 }],
      expected: 'normalized',
    },
  ]
  for (const scenario of cases) {
    const plugin = loadPlugin((payload) => {
      if (payload.action === 'hello') return { ok: true }
      if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
      if (payload.action === 'providers') return { ok: true, ...scenario }
      return { ok: true, snapshot: snapshotFixture(payload.providerId) }
    })
    try {
      const tree = await settleManagement(plugin)
      const text = textOf(tree)
      assert.doesNotMatch(text, /is not defined/)
      assert.doesNotMatch(text, /undefined/)
      assert.match(text, /dsh-TokenLens · 词元透镜 · 管理页/)
      if (scenario.expected === 'empty') {
        assert.match(text, /Host 没有返回任何供应商/)
        assert.equal(providerCardsOf(tree).length, 0)
      } else {
        const cards = providerCardsOf(tree)
        assert.equal(cards.length, 1, 'only the entry with a usable id survives')
        assert.match(text, /mystery/, 'the raw id is the label fallback')
        assert.match(text, /未知类型/, 'an unknown kind gets its own badge')
        assert.match(text, /缺 Key/, 'a non-true hasKey reads as missing')
        const toggle = providerInputOf(tree, 'data-provider-enabled', 'mystery')
        assert.equal(toggle.props.checked, true, 'only enabled:false disables a provider')
      }
      backButtonOf(tree).props.onClick()
      assert.match(textOf(renderDialog(plugin)), /套餐容量/, '返回 still works from a degraded list')
    } finally {
      plugin.dispose()
    }
  }
})

test('a Host without the providers action shows an error state and 返回 still works', async () => {
  for (const failure of ['throw', 'envelope']) {
    const plugin = loadPlugin((payload) => {
      if (payload.action === 'hello') return { ok: true }
      if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
      if (payload.action === 'providers') {
        if (failure === 'throw') throw new Error('HTTP 400 unknown-action')
        return {
          ok: false,
          error: { code: 'unknown-action', message: 'unknown action "providers"', retryable: false },
        }
      }
      return { ok: true, snapshot: snapshotFixture(payload.providerId) }
    })
    try {
      const tree = await settleManagement(plugin)
      const text = textOf(tree)
      assert.match(text, /dsh-TokenLens · 词元透镜 · 管理页/)
      assert.doesNotMatch(text, /用量详情渲染失败/, 'the dialog is not replaced by the degraded fallback')
      if (failure === 'throw') {
        assert.match(text, /Host 桥接/, 'a transport failure is explained')
        assert.match(text, /重试/, 'a retryable failure offers the retry button')
      } else {
        assert.match(text, /unknown action "providers"/, 'the Host message is shown')
      }
      backButtonOf(tree).props.onClick()
      const usage = renderDialog(plugin)
      assert.equal(usage.props.title, 'dsh-TokenLens · 词元透镜 · OpenCode')
      assert.match(textOf(usage), /套餐容量/)
      assert.match(textOf(usage), /本机 Token 用量/)
    } finally {
      plugin.dispose()
    }
  }
})

// ---------------------------------------------------------------------------
// Chip label style selector (v0.10.0): short label vs full provider name.
// ---------------------------------------------------------------------------

test('the chip shows the short label by default and the full label after 全名', async () => {
  let settings = {
    labelStyle: 'short',
    defaultView: 'chart',
    defaultScope: 'provider',
    detailsExpanded: 'auto',
    detailsWindow: 'total',
  }
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture({ settings })
    if (payload.action === 'settingsUpdate') {
      settings = { ...settings, ...payload.settings }
      return providersFixture({ settings })
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const shortChip = await settleChip(plugin, 'commandcode')
    assert.equal(textOf(brandOf(shortChip)), 'CC', 'the default chip brand is the short label')

    const management = await settleManagement(plugin, 'commandcode')
    const settingsTree = await switchManageTab(plugin, management, 'settings')
    const shortOption = labelStyleOptionOf(settingsTree, 'short')
    const fullOption = labelStyleOptionOf(settingsTree, 'full')
    assert.ok(shortOption, 'the 插件设置 tab offers the short label')
    assert.ok(fullOption, 'the 插件设置 tab offers the full name')
    assert.equal(shortOption.props['data-active'], 'true')
    assert.equal(fullOption.props['data-active'], 'false')

    fullOption.props.onClick()
    await settle()
    const update = lastCallWith(plugin, 'settingsUpdate')
    assert.deepEqual(
      update,
      {
        action: 'settingsUpdate',
        settings: {
          labelStyle: 'full',
          defaultView: 'chart',
          defaultScope: 'provider',
          detailsExpanded: 'auto',
          detailsWindow: 'total',
          updateCheck: true,
        },
      },
      'choosing 全名 sends the FULL settings object',
    )

    const updated = renderDialog(plugin)
    assert.equal(labelStyleOptionOf(updated, 'full').props['data-active'], 'true', 'the answered style is adopted')
    assert.equal(labelStyleOptionOf(updated, 'short').props['data-active'], 'false')

    backButtonOf(updated).props.onClick()
    const usage = renderDialog(plugin)
    assert.equal(usage.props.title, 'dsh-TokenLens · 词元透镜 · Command Code', 'the usage dialog title is unchanged')
    const fullChip = await settleChip(plugin, 'commandcode')
    assert.equal(textOf(brandOf(fullChip)), 'Command Code', '返回 shows the chip with the full provider name')
  } finally {
    plugin.dispose()
  }
})

test('the management page renders the label-style selector and both labels per provider', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleManagement(plugin)
    // The selector moved to the 插件设置 tab (v0.29.0); the provider cards stay
    // on the 供应商配置 tab.
    assert.equal(providerCardsOf(tree).length > 0, true, 'the provider cards render on the first tab')
    const commandCode = textOf(providerCardOf(tree, 'commandcode'))
    assert.match(commandCode, /短标签：CC/)
    assert.match(commandCode, /全名：Command Code/)
    const openCode = textOf(providerCardOf(tree, 'opencode-go'))
    assert.match(openCode, /短标签：OC/)
    assert.match(openCode, /全名：OpenCode/)
    // The preset adapters live in the collapsed secondary section of 全部 (v0.15.0).
    const allTab = switchProviderFilter(plugin, tree, 'all')
    const expanded = expandPresetSection(plugin, allTab)
    const moonShot = textOf(providerCardOf(expanded, 'moonshot'))
    assert.match(moonShot, /短标签：MS/, 'the wire shortLabel is displayed')
    assert.match(moonShot, /全名：Moonshot Kimi/, 'the wire full label is displayed')

    // The chip-label-style selector lives in the 插件设置 tab.
    const settingsTree = await switchManageTab(plugin, expanded, 'settings')
    const text = textOf(settingsTree)
    assert.match(text, /标签样式/, 'the selector row is labelled in 插件设置')
    assert.match(text, /短标签/)
    assert.match(text, /全名/)
    assert.deepEqual(
      findAll(settingsTree, (element) => element.props?.['data-label-style'] !== undefined).map(
        (option) => option.props['data-label-style'],
      ),
      ['short', 'full'],
      'the selector has exactly two options',
    )
    assert.equal(labelStyleOptionOf(settingsTree, 'short').props['data-active'], 'true', 'short is the default style')
  } finally {
    plugin.dispose()
  }
})

test('a persisted full label style is applied at startup and uses the wire labels', async () => {
  const list = providersFixture({ settings: { labelStyle: 'full' } })
  list.providers = list.providers.map((provider) =>
    provider.providerId === 'commandcode'
      ? { ...provider, label: 'Command Code Pro', shortLabel: 'CCX' }
      : provider,
  )
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return list
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const chip = await settleChip(plugin, 'commandcode')
    assert.equal(
      textOf(brandOf(chip)),
      'Command Code Pro',
      'the persisted full style applies before 管理 is ever opened (wire full label wins)',
    )
    assert.equal(
      plugin.calls.filter((call) => call.payload.action === 'providers').length,
      1,
      'the startup load reads the providers payload once',
    )

    const tree = await settleManagement(plugin, 'commandcode')
    const settingsTree = await switchManageTab(plugin, tree, 'settings')
    assert.equal(labelStyleOptionOf(settingsTree, 'full').props['data-active'], 'true', 'the page starts on the persisted style')
    const row = textOf(providerCardOf(tree, 'commandcode'))
    assert.match(row, /短标签：CCX/)
    assert.match(row, /全名：Command Code Pro/)
  } finally {
    plugin.dispose()
  }
})

test('cached wire short labels win over the local catalog', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') {
      return providersFixture({
        providers: [
          providerEntry({
            providerId: 'commandcode',
            label: 'Command Code Pro',
            shortLabel: 'CCX',
            enabled: true,
            hasKey: true,
            keySource: 'env',
          }),
        ],
      })
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const chip = await settleChip(plugin, 'commandcode')
    assert.equal(textOf(brandOf(chip)), 'CCX', 'the short wire label overrides the local "CC" entry')
  } finally {
    plugin.dispose()
  }
})

test('junk settings and old providers payloads fall back to the short label', async () => {
  const oldCommandCode = {
    providerId: 'commandcode',
    label: 'Command Code',
    kind: 'windows',
    enabled: true,
    hasKey: true,
    keySource: 'none',
    builtin: true,
  }
  const cases = [
    { name: 'old payload without settings', settings: undefined, providers: [oldCommandCode] },
    { name: 'invalid labelStyle', settings: { labelStyle: 'weird' }, providers: [oldCommandCode] },
    { name: 'junk settings', settings: 'junk', providers: [oldCommandCode] },
    { name: 'junk providers and null settings', settings: null, providers: 'nonsense' },
  ]
  for (const scenario of cases) {
    const plugin = loadPlugin((payload) => {
      if (payload.action === 'hello') return { ok: true }
      if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
      if (payload.action === 'providers') {
        return { ok: true, settings: scenario.settings, providers: scenario.providers, storeFile: '' }
      }
      return { ok: true, snapshot: snapshotFixture(payload.providerId) }
    })
    try {
      const chip = await settleChip(plugin, 'commandcode')
      assert.equal(textOf(brandOf(chip)), 'CC', `${scenario.name}: the chip stays on the short label`)
      const tree = await settleManagement(plugin, 'commandcode')
      if (Array.isArray(scenario.providers) && scenario.providers.length > 0) {
        assert.match(
          textOf(providerCardOf(tree, 'commandcode')),
          /短标签：CC/,
          `${scenario.name}: the local short-label fallback fills the row`,
        )
      }
      const settingsTree = await switchManageTab(plugin, tree, 'settings')
      assert.equal(
        labelStyleOptionOf(settingsTree, 'short').props['data-active'],
        'true',
        `${scenario.name}: the selector falls back to short`,
      )
      assert.equal(labelStyleOptionOf(settingsTree, 'full').props['data-active'], 'false')
      assert.doesNotMatch(textOf(settingsTree), /undefined/, `${scenario.name}: no raw undefined leaks into the page`)
    } finally {
      plugin.dispose()
    }
  }
})

test('a failed settingsUpdate shows the error and keeps the previous short label', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture()
    if (payload.action === 'settingsUpdate') {
      return {
        ok: false,
        error: {
          code: 'unsupported-provider',
          message: 'settings.labelStyle must be one of short, full',
          retryable: false,
        },
      }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleManagement(plugin, 'commandcode')
    const settingsTree = await switchManageTab(plugin, tree, 'settings')
    labelStyleOptionOf(settingsTree, 'full').props.onClick()
    const busyTree = renderDialog(plugin)
    assert.match(textOf(busyTree), /保存中…/, 'the saving state is shown while the request is in flight')
    assert.equal(labelStyleOptionOf(busyTree, 'full').props.disabled, true, 'both options are disabled while saving')
    await settle()

    const failed = renderDialog(plugin)
    const text = textOf(failed)
    assert.match(text, /当前模型供应商不受用量插件支持/, 'the localized wire error is shown')
    assert.match(text, /settings.labelStyle must be one of/, 'the Host message is shown too')
    assert.equal(labelStyleOptionOf(failed, 'short').props['data-active'], 'true', 'a failed switch keeps short')
    assert.equal(labelStyleOptionOf(failed, 'full').props['data-active'], 'false')
    assert.equal(labelStyleOptionOf(failed, 'full').props.disabled, false, 'the selector is usable for a retry')

    backButtonOf(failed).props.onClick()
    const chip = await settleChip(plugin, 'commandcode')
    assert.equal(textOf(brandOf(chip)), 'CC', 'the chip keeps the short label after a failed switch')
  } finally {
    plugin.dispose()
  }
})

test('the management page ships matching zh/en dictionary keys', () => {
  const plugin = loadPlugin()
  try {
    const dictionary = plugin.dictionaries['dsh-tokenlens']
    assert.ok(dictionary, 'the locale namespace is registered')
    const required = [
      'manageOpen',
      'manageOpenHint',
      'manageTitle',
      'manageBack',
      'manageBackHint',
      'manageSubtitle',
      'providersLoading',
      'providersEmpty',
      'providersStoreFile',
      'providerKindWindows',
      'providerKindBalance',
      'providerKindUnknown',
      'providerEnabled',
      'providerStatusConfigured',
      'providerStatusMissingKey',
      'providerStatusDisabled',
      'providerStatusTesting',
      'providerStatusOk',
      'providerStatusError',
      'providerKeySource',
      'providerKeyService',
      'providerDshInherited',
      'providerDshUnmanaged',
      'dshSectionTitle',
      'dshSectionHint',
      'dshSectionCount',
      'dshUnsupportedHint',
      'presetSectionTitle',
      'presetSectionHint',
      'presetSectionCount',
      'presetExpand',
      'presetCollapse',
      'providerFilterLabel',
      'filterConfigured',
      'filterBuiltin',
      'filterAll',
      'filterEmptyConfigured',
      'filterEmptyConfiguredHint',
      'builtinSectionTitle',
      'builtinSectionHint',
      'providerConsoleURL',
      'providerConsoleURLPlaceholder',
      'providerSave',
      'providerSaving',
      'providerTest',
      'providerTesting',
      'providerUpdateFailed',
      'providerTestFailed',
      'labelStyleTitle',
      'labelStyleShort',
      'labelStyleFull',
      'labelStyleSaving',
      'labelStyleHint',
      'providerBothLabels',
      'providerShortLabel',
      'providerShortLabelHint',
      'providerShortLabelTooLong',
      'providerFullName',
      'providerFullNameHint',
      'providerFullNameTooLong',
      'providerRestoreNames',
      'providerRestoreNamesHint',
      'customSectionTitle',
      'customSectionCount',
      'customSectionHint',
      'customDelete',
      'customDeleting',
      'customDeleteHint',
      'customProviderBadge',
      'customProviderHint',
      'statsSinceEffective',
      'providerSubscribed',
      'providerNotSubscribed',
      'providerSubscribedHint',
      'providerNotSubscribedHint',
      'statsViewLabel',
      'statsViewData',
      'statsViewChart',
      'statsChartEmpty',
      'statsChartEmptyHint',
      'statsChartTotal',
      'statsChartBarTitle',
      'statsChartReadout',
      'statsLast7Days',
      'manageTabProviders',
      'manageTabSettings',
      'manageTabsLabel',
      'settingsHint',
      'settingsLabelStyle',
      'settingsDefaultView',
      'settingsDefaultScope',
      'settingsScopeProvider',
      'settingsScopeAll',
      'settingsDetailsExpanded',
      'settingsDetailsAuto',
      'settingsDetailsExpandedOption',
      'settingsDetailsCollapsed',
      'settingsResetDefaults',
      'settingsResetDefaultsHint',
      'updateCheckLabel',
      'updateCheckHint',
      'updateCheckOff',
      'updateCheckOn',
      'updateChecking',
      'updateLatest',
      'updateAvailable',
      'updateCheckFailed',
      'updateCheckNow',
      'updateCheckNever',
      'updateOpenNpm',
      'updateDialogLine',
      'updateVersionNew',
      'updateVersionLatest',
      'capacityTokenUsed',
      'capacityTokenEstimate',
      'capacityTokenNoEstimate',
      'capacityTokenEstimateHint',
    ]
    for (const key of required) {
      assert.equal(typeof dictionary.zh[key], 'string', `zh.${key} exists`)
      assert.equal(typeof dictionary.en[key], 'string', `en.${key} exists`)
      assert.notEqual(dictionary.zh[key], '', `zh.${key} is not empty`)
      assert.notEqual(dictionary.en[key], '', `en.${key} is not empty`)
    }
    assert.deepEqual(Object.keys(dictionary.zh).sort(), Object.keys(dictionary.en).sort())
    assert.equal(dictionary.en.manageTitle, 'Provider management')
    // v0.22.0: the provider-scoped effective-window label.
    assert.equal(dictionary.zh.statsSinceEffective, '最近{n}天')
    assert.equal(dictionary.en.statsSinceEffective, 'Last {n}d')
    assert.equal(dictionary.zh.statsLast30Days, '最近30天', 'the all-harness label is unchanged')
    assert.equal(dictionary.en.statsLast30Days, 'Last 30 days')
    // v0.30.0: the rolling 7-day window label.
    assert.equal(dictionary.zh.statsLast7Days, '最近7天')
    assert.equal(dictionary.en.statsLast7Days, 'Last 7 days')
    // v0.23.0: the subscription pill labels + tooltips.
    assert.equal(dictionary.zh.providerSubscribed, '已订阅')
    assert.equal(dictionary.zh.providerNotSubscribed, '未订阅')
    assert.match(dictionary.zh.providerSubscribedHint, /已检测到套餐额度/)
    assert.match(dictionary.zh.providerNotSubscribedHint, /未检测到订阅/)
    assert.equal(dictionary.en.providerSubscribed, 'Subscribed')
    assert.equal(dictionary.en.providerNotSubscribed, 'Not subscribed')
    assert.match(dictionary.en.providerSubscribedHint, /Plan quota detected/)
    assert.match(dictionary.en.providerNotSubscribedHint, /No subscription detected/)
    // v0.24.0: 数据/图表 mode labels + chart summary/tooltip templates.
    assert.equal(dictionary.zh.statsViewData, '数据')
    assert.equal(dictionary.zh.statsViewChart, '图表')
    assert.equal(dictionary.en.statsViewData, 'Data')
    assert.equal(dictionary.en.statsViewChart, 'Chart')
    assert.equal(dictionary.zh.statsChartBarTitle, '{date}: {tokens}')
    assert.equal(dictionary.en.statsChartBarTitle, '{date}: {tokens}')
    // v0.25.0: the live chart readout template.
    assert.equal(dictionary.zh.statsChartReadout, '{date} · {value}（{share}%）')
    assert.equal(dictionary.en.statsChartReadout, '{date} · {value} ({share}%)')
    // v0.29.0: management tabs + 插件设置 labels.
    assert.equal(dictionary.zh.manageTabProviders, '供应商配置')
    assert.equal(dictionary.zh.manageTabSettings, '插件设置')
    assert.equal(dictionary.en.manageTabProviders, 'Provider config')
    assert.equal(dictionary.en.manageTabSettings, 'Plugin settings')
    assert.equal(dictionary.zh.settingsDefaultView, '默认展示模式')
    assert.equal(dictionary.en.settingsDefaultView, 'Default view')
    assert.equal(dictionary.zh.settingsResetDefaults, '恢复默认设置')
    assert.equal(dictionary.en.settingsResetDefaults, 'Restore defaults')
    // 「启动时检查更新」 copy: the default-on toggle labels and the version-line
    // update status (v1.3.1; the footer line is gone).
    assert.equal(dictionary.zh.updateCheckLabel, '启动时检查更新')
    assert.equal(dictionary.en.updateCheckLabel, 'Check for updates at startup')
    assert.equal(dictionary.zh.updateCheckOff, '关闭')
    assert.equal(dictionary.zh.updateCheckOn, '开启')
    assert.equal(dictionary.en.updateCheckOff, 'Off')
    assert.equal(dictionary.en.updateCheckOn, 'On')
    assert.equal(dictionary.zh.updateOpenNpm, '打开 npm')
    assert.equal(dictionary.en.updateOpenNpm, 'Open on npm')
    assert.equal(dictionary.zh.updateVersionNew, '有新版本 v{latest}')
    assert.equal(dictionary.en.updateVersionNew, 'New version v{latest}')
    assert.equal(dictionary.zh.updateVersionLatest, '已是最新版本')
    assert.equal(dictionary.en.updateVersionLatest, 'Up to date')
    // The old footer sentence stays in the dictionary (unused after v1.3.1).
    assert.match(dictionary.zh.updateDialogLine, /发现新版本 v\{latest\}/)
    assert.match(dictionary.en.updateDialogLine, /New version v\{latest\}/)
    assert.match(dictionary.zh.updateCheckHint, /npm registry/)
    assert.match(dictionary.en.updateCheckHint, /npm registry/)
    assert.match(dictionary.zh.updateCheckHint, /默认开启/, 'the privacy hint names the default-on behaviour')
    assert.match(dictionary.en.updateCheckHint, /On by default/)
    assert.equal(dictionary.zh.statsChartTotal, '合计 {value}')
    assert.equal(dictionary.en.statsChartTotal, 'Total {value}')
    assert.notEqual(dictionary.zh.statsChartEmpty, '')
    assert.notEqual(dictionary.en.statsChartEmpty, '')
    // v0.30.13: capacity-card local-token consumption hints.
    assert.equal(dictionary.zh.capacityTokenUsed, '已消耗 {used}')
    assert.equal(dictionary.zh.capacityTokenEstimate, '预计可消耗 {quota}')
    assert.equal(dictionary.zh.capacityTokenNoEstimate, '预计可消耗 —')
    assert.match(dictionary.zh.capacityTokenEstimateHint, /仅供参考/)
    assert.equal(dictionary.en.capacityTokenUsed, 'Consumed {used}')
    assert.equal(dictionary.en.capacityTokenEstimate, 'Est. quota {quota}')
    assert.equal(dictionary.en.capacityTokenNoEstimate, 'Est. quota —')
    assert.match(dictionary.en.capacityTokenEstimateHint, /estimate only/)
    // v0.14.0: the unmanaged-provider hint replaces all credential editing.
    assert.match(dictionary.zh.providerDshUnmanaged, /设置 → 模型服务/)
    assert.match(dictionary.zh.providerDshUnmanaged, /建议路由 id：\{provider\}/)
    assert.match(dictionary.en.providerDshUnmanaged, /Settings → Model services/)
    assert.match(dictionary.en.providerDshUnmanaged, /suggested route id: \{provider\}/)
    // v0.15.0: DSH-discovery sections and the unsupported-route hint.
    assert.match(dictionary.zh.dshSectionTitle, /DSH 模型设置中的供应商/)
    assert.match(dictionary.en.dshSectionTitle, /DSH model settings/)
    assert.match(dictionary.zh.dshUnsupportedHint, /无法自动识别其用量接口/)
    assert.match(dictionary.en.dshUnsupportedHint, /cannot automatically detect its usage API yet/)
    assert.doesNotMatch(dictionary.zh.dshUnsupportedHint, /添加自定义用量适配器/, 'the removed add-custom CTA is gone')
    assert.doesNotMatch(dictionary.en.dshUnsupportedHint, /Add custom usage adapter/, 'the removed add-custom CTA is gone in en')
    assert.match(dictionary.zh.presetSectionTitle, /插件适配器（DSH 未配置）/)
    assert.match(dictionary.en.presetSectionTitle, /Plugin adapters \(not in DSH\)/)
    assert.match(dictionary.zh.presetSectionHint, /设置 → 模型服务/)
    assert.match(dictionary.en.presetSectionHint, /Settings → Model services/)
    // The removed credential/override UI keys are gone from both dictionaries.
    for (const removed of [
      'providerApiKey',
      'providerApiKeyPlaceholder',
      'providerApiKeyConfigured',
      'providerApiKeyMasked',
      'providerApiKeyClear',
      'providerKeyShow',
      'providerKeyHide',
      'providerBaseURL',
      'providerBaseURLPlaceholder',
      'providerOverrideToggle',
      'providerOverrideWarning',
    ]) {
      assert.equal(dictionary.zh[removed], undefined, `zh.${removed} is removed`)
      assert.equal(dictionary.en[removed], undefined, `en.${removed} is removed`)
    }
  } finally {
    plugin.dispose()
  }
})

test('short labels are real abbreviations and the full style restores full names', async () => {
  // Wire labels win when the Host reports them.
  const shortPlugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture({ settings: { labelStyle: 'short' } })
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const shortTree = await settleChip(shortPlugin, 'opencode-go')
    assert.match(textOf(shortTree), /OC5时/, 'short mode uses the OC abbreviation')
    assert.doesNotMatch(textOf(shortTree), /OpenCode5时/, 'short mode does not print the full name as a prefix')
  } finally {
    shortPlugin.dispose()
  }

  const fullPlugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture({ settings: { labelStyle: 'full' } })
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const fullTree = await settleChip(fullPlugin, 'opencode-go')
    assert.match(textOf(fullTree), /OpenCode5时/, 'full mode prints the provider full name')
  } finally {
    fullPlugin.dispose()
  }
})

test('short label falls back to the local abbreviation map when the wire omits it', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') {
      const payloadBase = providersFixture({ settings: { labelStyle: 'short' } })
      const first = payloadBase.providers[0]
      delete first.shortLabel
      return payloadBase
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleChip(plugin, 'opencode-go')
    assert.match(textOf(tree), /OC5时/, 'the local map still gives the OC abbreviation')
  } finally {
    plugin.dispose()
  }
})

test('the dialog uses a balanced no-scrollbar two-row layout', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /\.dsh-tokenlens-chart-layout\{[^}]*display:flex[^}]*flex-direction:column/, 'the layout stacks its two rows')
  assert.match(source, /\.dsh-tokenlens-chart-layout-row\{[^}]*display:flex[^}]*flex-wrap:wrap/, 'each row wraps instead of scrolling')
  assert.match(source, /\.dsh-tokenlens-chart-layout-row>\.dsh-tokenlens-capacity\{[^}]*flex:/, 'the capacity card is sized explicitly')
  assert.match(source, /\.dsh-tokenlens-chart-layout-row>\.dsh-tokenlens-stats\{[^}]*flex:1\.25 1 330px/, 'the token summary is sized explicitly')
  assert.match(source, /\.dsh-tokenlens-chart-layout-row>\.dsh-tokenlens-details\{[^}]*flex:1 1 100%/, 'the details card owns the full second row')
  assert.doesNotMatch(source, /\.dsh-tokenlens-dialog-grid/, 'the old three-column flex-wrap grid is gone')
  assert.match(source, /\.dsh-tokenlens-details\{/, 'the details card has its own style block')
  assert.match(source, /@media \(max-height:800px\)/, 'short screens get a compact density')
  assert.match(source, /@media \(max-height:720px\)/, 'the modal body padding shrinks further on very short screens')
  assert.match(source, /@media \(max-width:680px\)/, 'narrow screens fall back to one column')
  assert.doesNotMatch(source, /\.dsh-tokenlens-dialog\{[^}]*overflow-y:auto/, 'the dialog body must not need an internal scrollbar')
  assert.match(source, /\.dsh-tokenlens-details-toggle\{/, 'the DSH detail blocks have a collapse toggle')
  assert.match(source, /@media \(max-width:560px\)/, 'very narrow windows wrap rows instead of overflowing')
  assert.match(source, /\.dsh-tokenlens-modal\{[^}]*width:min\(1120px/, 'the shell owns an explicit, wider dialog panel')
  assert.match(source, /\.dsh-tokenlens-dialog\{[^}]*width:100%/, 'the dialog content fills the shell panel')
  assert.match(source, /\.dsh-tokenlens-overlay\{[^}]*position:fixed/, 'the shell is a fixed overlay (not a fit-content Modal)')
  // The provider list is a responsive grid: 3 columns in the wide panel, and the
  // old later `display:flex;flex-direction:column` override must be gone.
  assert.match(
    source,
    /\.dsh-tokenlens-providers\{display:grid;grid-template-columns:repeat\(auto-fill,minmax\(300px,1fr\)\)/,
    'provider cards use a responsive grid',
  )
  assert.equal(
    (source.match(/\.dsh-tokenlens-providers\{display:/g) ?? []).length,
    1,
    'exactly one .dsh-tokenlens-providers display rule remains (no override wins over the grid)',
  )
  assert.doesNotMatch(source, /\.dsh-tokenlens-providers\{display:flex/, 'the single-column flex override is gone')
  assert.match(source, /@media \(max-width:680px\)\{\.dsh-tokenlens-providers\{grid-template-columns:minmax\(0,1fr\)\}/, 'the provider grid collapses to one column when narrow')
})

test('the selected model rides along with every usage request (v1.7.2)', async () => {
  const plugin = loadPlugin()
  try {
    await settleChip(plugin, 'commandcode')
    // The dock stub reports `{provider, model: 'm'}` — the Host needs the model to
    // resolve Command Code's per-model monthly allowance.
    assert.ok(
      plugin.calls.some((call) => call.payload.action === 'snapshot' && call.payload.modelId === 'm'),
      'the snapshot request carries the selected model id',
    )
  } finally {
    plugin.dispose()
  }
})

test('the TPS curve carries a Y axis and a hover readout (v1.7.2)', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const section = findElement(tree, (element) => element.props?.['data-speed-section'] === 'true')
    assert.ok(section, 'the speed section renders')

    // A magnitude axis, like the native charts.
    const yAxis = findElement(section, (element) => element.props?.className === 'dsh-tokenlens-speed-yaxis')
    assert.ok(yAxis, 'the curve has a Y axis')
    // v1.7.10: peak / trough / zero, each pinned to its guide line's height.
    const ticks = findAll(
      yAxis,
      (element) => typeof element.props?.className === 'string' && element.props.className.includes('dsh-tokenlens-chart-tick'),
    )
    assert.equal(ticks.length, 3, 'peak / trough / zero')
    assert.equal(textOf(ticks[0]), '100', 'the top tick is the peak rate (µ 100 tok/s in the fixture)')
    assert.equal(textOf(ticks[1]), '60', 'the middle tick is the trough (µ 60 tok/s)')
    assert.equal(textOf(ticks[2]), '0', 'the bottom tick is zero')
    for (const tick of ticks) {
      assert.match(String(tick.props.style?.top), /%$/, 'each tick is positioned at its own value')
    }
    // Peak and trough carry dashed guide lines into the plot.
    const guides = findAll(section, (element) => element.props?.['data-guide'] !== undefined)
    assert.equal(guides.length, 2, 'a guide line for the peak and one for the trough')
    assert.deepEqual(
      guides.map((element) => element.props['data-guide']),
      ['100', '60'],
      'the guides sit at the peak and trough values',
    )
    for (const guide of guides) {
      assert.equal(guide.props['stroke-dasharray'], '2 3', 'the guides are dashed')
    }

    // Hovering the curve must show data instead of only a native tooltip.
    const plot = findElement(section, (element) => element.props?.className === 'dsh-tokenlens-speed-plot')
    assert.ok(plot, 'the plot area renders')
    assert.equal(typeof plot.props.onMouseMove, 'function', 'mouse move is wired')
    assert.equal(typeof plot.props.onMouseLeave, 'function', 'leaving clears the readout')
    assert.equal(typeof plot.props.onPointerMove, 'function', 'pointer move is wired for touch/pen')
    // No readout while nothing is hovered.
    assert.equal(findElement(section, (element) => element.props?.['data-speed-readout'] === 'true'), undefined)
    // The hover itself is state-driven (the store is internal), so the readout is
    // asserted at source level: it exists, it names the day and the division, and
    // it is fed by the same index the crosshair uses.
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(source, /'data-speed-readout': 'true'/, 'a readout element exists')
    assert.match(source, /statsSpeedDetail/, 'the readout shows the division behind the rate')
    assert.match(source, /'data-speed-crosshair': String\(hoverIndex\)/, 'a crosshair follows the hover')
    assert.match(source, /className: 'dsh-tokenlens-speed-dot'/, 'a marker sits on the hovered point')
    assert.match(source, /function setSpeedHover\(/, 'the hover index lives in the store')
  } finally {
    plugin.dispose()
  }
})

test('the credits line keeps only the purchased amount (v1.7.4)', async () => {
  // 「剩余」 and 「本月额度」 were removed on request: the granted number invited
  // confusion with the monthly percentage (which the provider measures against
  // its own pool) and the per-model equivalent made it worse.
  const plugin = loadPlugin()
  try {
    const tree = await settleDialog(plugin, 'commandcode')
    const line = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-credits')
    assert.ok(line, 'the credits line renders')
    const text = textOf(line)
    assert.match(text, /加购 \$0\.00/, 'the purchased amount stays')
    assert.doesNotMatch(text, /剩余/, 'the remaining credits are gone')
    assert.doesNotMatch(text, /本月额度/, 'the granted amount is gone')
    assert.equal(
      findElement(line, (element) => element.props?.['data-model-allowance'] !== undefined),
      undefined,
      'the per-model equivalent is gone too',
    )
  } finally {
    plugin.dispose()
  }
})

test('the repository link sits left of the version (v1.7.6)', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDialog(plugin, 'commandcode')
    const version = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-version')
    assert.ok(version, 'the version row renders')
    const link = findElement(version, (element) => element.props?.['data-repo-link'] === 'true')
    assert.ok(link, 'the row carries a repository link')
    assert.equal(link.props.href, 'https://github.com/senyingxidi/dsh-tokenlens', 'it points at the repository')
    assert.equal(link.props.target, '_blank', 'it opens in a new tab')
    assert.match(String(link.props.rel), /noopener/, 'and cannot reach back through window.opener')
    assert.equal(typeof link.props.title, 'string', 'the link explains itself on hover')
    // It must come BEFORE the version text, not after it.
    const children = version.children ?? []
    const linkIndex = children.findIndex((child) => child?.props?.['data-repo-link'] === 'true')
    const textIndex = children.findIndex(
      (child) => child?.props?.className === 'dsh-tokenlens-version-text',
    )
    assert.ok(linkIndex >= 0 && textIndex >= 0, 'both parts are direct children')
    assert.ok(linkIndex < textIndex, 'the repository link is to the left of the version')
    assert.match(textOf(children[textIndex]), /插件 v\d+\.\d+\.\d+/, 'the version text still renders')
    // The mark is a real inline icon, decorative for assistive tech.
    const svg = findElement(link, (element) => element.type === 'svg')
    assert.ok(svg, 'the link carries an icon')
    assert.equal(svg.props['aria-hidden'], 'true', 'the icon is decorative')
    assert.equal(svg.props.fill, 'none', 'it is stroke-drawn like every other icon')
  } finally {
    plugin.dispose()
  }
})

test('the TPS hover index never survives a view or provider change (v1.7.6)', () => {
  // The hovered index points into a series that a scope/view/provider switch
  // replaces, so it must be cleared with the rest of the chart view state.
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const defaults = source.slice(source.indexOf('function usageViewDefaultsPatch'), source.indexOf('function usageViewDefaultsPatch') + 1400)
  assert.match(defaults, /speedHover: null/, 'a provider switch clears it')
  const scopeTab = source.slice(source.indexOf('statsScope: scope'), source.indexOf('statsScope: scope') + 180)
  assert.match(scopeTab, /speedHover: null/, 'a scope switch clears it')
  assert.match(scopeTab, /hoverDay: null/, 'the shared hovered day clears too (v1.13.0)')
  const viewTab = source.slice(source.indexOf('statsView: view, chartHover: null'), source.indexOf('statsView: view, chartHover: null') + 130)
  assert.match(viewTab, /speedHover: null/, 'a view switch clears it')
})

test('the TPS card always charts the current provider, not the combined series (v1.7.7)', async () => {
  // The card answers "how fast is the model I am using", so the 全部 Harness
  // tab must not swap in the aggregate series (which would read 69.2 here).
  const plugin = loadPlugin()
  try {
    let tree = await settleDataDialog(plugin, 'opencode-go')
    let section = findElement(tree, (element) => element.props?.['data-speed-section'] === 'true')
    assert.match(textOf(section), /均值 77\.8 tok\/s/, 'the provider row series is charted')

    tree = switchToDataDialogAllScope(plugin, tree)
    section = findElement(tree, (element) => element.props?.['data-speed-section'] === 'true')
    assert.match(textOf(section), /均值 77\.8 tok\/s/, 'switching to 全部 Harness does not change it')
    assert.doesNotMatch(textOf(section), /均值 69\.2 tok\/s/, 'the combined series is never used')
  } finally {
    plugin.dispose()
  }
})

test('clicking a point on the TPS curve drills into that day\'s hours (v1.7.7)', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const day = findAll(tree, (element) => element.props?.['data-speed-day'] === '2026-10-24')[0]
    assert.ok(day, 'the day has a clickable hit column')
    assert.equal(typeof day.props.onClick, 'function', 'the column is a drill-down target')

    day.props.onClick()
    const drilled = dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    // v1.7.12: the hourly view is the SAME bar plot the token chart uses, so it
    // renders all 24 slots like that chart does — an unmeasured hour keeps a
    // zero-height slot but is marked as having no sample.
    const drillPlot = findElement(drilled, (element) => element.props?.['data-speed-plot'] === 'true')
    assert.ok(drillPlot, 'the chart switches to the hourly bar plot')
    assert.match(textOf(drilled), /2026-10-24 · 小时级/, 'the header names the drilled day')
    const hourSlots = findAll(drilled, (element) => element.props?.['data-speed-bar'] !== undefined)
    assert.equal(hourSlots.length, 24, 'the hourly plot has one slot per hour, like the token chart')
    const measured = hourSlots.filter((element) => element.props['data-sample-tier'] !== 'none')
    assert.deepEqual(
      measured.map((element) => element.props['data-speed-bar']),
      ['9', '14'],
      'only the hours with samples carry a bar',
    )
    // The shared plot carries its tooltip as a native title attribute (the same
    // way the token chart's bars do).
    assert.match(String(measured[0].props.title), /09:00 · 120\.0 tok\/s/, 'the tooltip names the hour and its rate')

    // The header offers a way back, and clicking the same day toggles out too.
    const back = findElement(drilled, (element) => element.props?.['data-speed-back'] === 'true')
    assert.ok(back, 'a back control exists')
    back.props.onClick()
    const backTree = dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    const backSvg = findElement(backTree, (element) => element.props?.className === 'dsh-tokenlens-speed-svg')
    assert.equal(backSvg.props['data-speed-mode'], 'day', 'it returns to the daily trend')
  } finally {
    plugin.dispose()
  }
})

test('a drilled day without hourly samples explains itself (v1.7.7)', async () => {
  const noHours = statsFixture()
  noHours.providers = noHours.providers.map((row) =>
    row.providerId === 'opencode-go'
      ? { ...row, speed: { byDay: row.speed.byDay.map((entry) => ({ ...entry, hours: null })), total: row.speed.total } }
      : row,
  )
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: noHours }
    if (payload.action === 'providers') return providersFixture()
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const day = findAll(tree, (element) => element.props?.['data-speed-day'] === '2026-10-24')[0]
    day.props.onClick()
    const drilled = dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    assert.ok(
      findElement(drilled, (element) => element.props?.['data-speed-empty'] === 'true'),
      'an empty state replaces the chart',
    )
    assert.match(textOf(drilled), /没有可下钻的小时级样本/, 'and says why')
  } finally {
    plugin.dispose()
  }
})

test('the TPS curve labels intermediate days and bridges hourly gaps (v1.7.10)', async () => {
  // A 12-day series used to show only the first and last date; hourly gaps used
  // to break the line with no explanation.
  const longStats = statsFixture()
  const days = Array.from({ length: 12 }, (_, index) => {
    const date = new Date(Date.UTC(2026, 9, 14 + index))
    const day = date.toISOString().slice(0, 10)
    return { day, outputTokens: 1000, seconds: 10, tps: 100, steps: 1, ttftSeconds: 5, hours: null }
  })
  longStats.speed = { byDay: days, total: { outputTokens: 12000, seconds: 120, tps: 100, steps: 12, ttftSeconds: 60 } }
  longStats.providers = longStats.providers.map((row) =>
    row.providerId === 'opencode-go' ? { ...row, speed: longStats.speed } : row,
  )
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: longStats }
    if (payload.action === 'providers') return providersFixture()
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const section = findElement(tree, (element) => element.props?.['data-speed-section'] === 'true')
    const labels = findAll(section, (element) => element.props?.['data-speed-xlabel'] !== undefined)
    assert.ok(labels.length > 2, `intermediate dates are labelled (got ${labels.length})`)
    assert.ok(labels.length <= 7, 'but not so many that they collide')
    assert.match(textOf(labels[0]), /^\d{2}-\d{2}$/, 'labels are MM-DD')
    assert.equal(
      labels.length,
      chartXLabelIndicesForTest(12).length,
      'the same index picker the token chart uses',
    )

    // Drill into a day whose hours have a hole: 9, 10, 14.
    const gapped = statsFixture()
    const slot = (tps, tokens, seconds, steps = 1) => ({ outputTokens: tokens, seconds, tps, steps, ttftSeconds: 2 })
    const hours = Array.from({ length: 24 }, () => null)
    hours[9] = slot(80, 800, 10, 30)
    hours[10] = slot(90, 900, 10, 8)
    hours[14] = slot(100, 1000, 10, 1)
    gapped.providers = gapped.providers.map((row) =>
      row.providerId === 'opencode-go'
        ? { ...row, speed: { byDay: [{ ...row.speed.byDay[0], hours }], total: row.speed.total } }
        : row,
    )
    const plugin2 = loadPlugin((payload) => {
      if (payload.action === 'hello') return { ok: true }
      if (payload.action === 'stats') return { ok: true, stats: gapped }
      if (payload.action === 'providers') return providersFixture()
      return { ok: true, snapshot: snapshotFixture(payload.providerId) }
    })
    try {
      const gappedTree = await settleDataDialog(plugin2, 'opencode-go')
      const dayColumn = findAll(gappedTree, (element) => element.props?.['data-speed-day'] !== undefined)[0]
      dayColumn.props.onClick()
      const drilled = dialogOf(plugin2).component({ sessionId: 'session-1', t: plugin2.t })

      // v1.7.12: hourly is the token chart's bar plot. Every hour keeps a slot
      // (like that chart), but only measured hours carry a bar; the empty slots
      // are marked so the pointer ignores them.
      const bars = findAll(drilled, (element) => element.props?.['data-speed-bar'] !== undefined)
      assert.equal(bars.length, 24, 'one slot per hour')
      const filled = bars.filter((element) => element.props['data-sample-tier'] !== 'none')
      assert.deepEqual(
        filled.map((element) => element.props['data-speed-bar']),
        ['9', '10', '14'],
        'one bar per measured hour, none for the empty ones',
      )
      assert.equal(
        findAll(drilled, (element) => element.props?.className === 'dsh-tokenlens-speed-line').length,
        0,
        'no curve in hourly mode',
      )
      // The fill encodes sample size, so a 1-step bar cannot look authoritative.
      assert.deepEqual(
        filled.map((element) => element.props['data-sample-tier']),
        ['high', 'mid', 'low'],
        '30 steps solid, 8 mid, 1 outline-only',
      )
      // The bar geometry and grid come from the shared plot, not a private SVG.
      assert.ok(
        findElement(drilled, (element) => element.props?.['data-chart-plot'] === 'true'),
        'the shared chart plot renders',
      )
      assert.ok(
        findAll(drilled, (element) => element.props?.['data-chart-gridline'] !== undefined).length > 0,
        'the shared grid lines are used',
      )
      assert.equal(
        findAll(drilled, (element) => element.props?.['data-guide'] !== undefined).length,
        0,
        'no SVG guide lines: the shared plot draws grid lines instead',
      )
      const legend = findElement(drilled, (element) => element.props?.['data-speed-legend'] === 'true')
      assert.ok(legend, 'the bar fill needs a key')
      assert.equal(
        findAll(legend, (element) => element.props?.className === 'dsh-tokenlens-speed-legend-swatch').length,
        3,
        'three sample tiers are explained',
      )
      const hourLabels = findAll(drilled, (element) => element.props?.['data-speed-xlabel'] !== undefined)
      assert.deepEqual(
        hourLabels.map((element) => textOf(element)),
        ['00:00', '03:00', '06:00', '09:00', '12:00', '15:00', '18:00', '21:00', '23:00'],
        'v1.7.13: every three hours, so any hour is easy to locate',
      )
    } finally {
      plugin2.dispose()
    }
  } finally {
    plugin.dispose()
  }
})

test('the capacity header names the model in use (v1.7.13)', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDialog(plugin, 'commandcode')
    const header = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-provider')
    assert.ok(header, 'the plan/account header renders')
    const model = findElement(header, (element) => element.props?.['data-current-model'] !== undefined)
    assert.ok(model, 'the header carries the current model')
    assert.equal(model.props['data-current-model'], 'm', 'the model reported by the projection')
    assert.match(textOf(model), /模型：m/, 'and shows it')
    assert.equal(String(model.props.title), 'm', 'the full id stays available on hover')
    assert.match(textOf(header), /套餐：/, 'the plan is still there')
  } finally {
    plugin.dispose()
  }
})

test('the 明细 donuts line up and their dots sit on the first label line (v1.7.13)', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // Top alignment: the grid must not stretch groups to the tallest one.
  assert.match(
    source,
    /\.dsh-tokenlens-details-charts-grid\{[^}]*align-items:flex-start/,
    'the donut grid aligns its groups to the top',
  )
  assert.match(
    source,
    /\.dsh-tokenlens-donut-group>\.dsh-tokenlens-breakdown-head\{min-height:18px/,
    'the group header has a fixed height so the rings start at the same y',
  )
  // Legend: the dot belongs to the first line of a wrapped label.
  assert.match(
    source,
    /\.dsh-tokenlens-donut-legend\{[^}]*align-items:start/,
    'legend cells align to the top',
  )
  assert.match(
    source,
    /\.dsh-tokenlens-donut-dot\{[^}]*margin-top:4px/,
    'the dot is nudged onto the first text line',
  )
  // Hourly TPS bars: wider columns, tighter gaps.
  assert.match(
    source,
    /\.dsh-tokenlens-speed-hourly \.dsh-tokenlens-chart-bars\{gap:1px/,
    'the TPS hour histogram closes the inter-bar gap',
  )
  assert.match(
    source,
    /\.dsh-tokenlens-speed-hourly \.dsh-tokenlens-chart-bar\{max-width:none/,
    'and drops the 24px bar cap so the columns fill their slots',
  )
})

test('two rows with the same model id are told apart by their provider (v1.7.14)', async () => {
  // The real case: `deepseek-v4.1-flash` used through OpenCode *and* Command Code
  // showed up twice with nothing to distinguish the rows.
  const stats = statsFixture()
  const modelRow = (providerId, label, total) => ({
    key: `${providerId}/deepseek-v4.1-flash`,
    providerId,
    modelId: 'deepseek-v4.1-flash',
    today: bucket({ total }),
    last7Days: bucket({ total }),
    last30Days: bucket({ total }),
    allTime: bucket({ total }),
    sinceEffective: null,
  })
  stats.models = [modelRow('opencode-go', 'OpenCode', 600), modelRow('commandcode', 'Command Code', 400)]
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats }
    if (payload.action === 'providers') return providersFixture()
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    // Donuts live in 图表 mode, which is what the dialog opens in.
    const chartTree = await settleDialog(plugin, 'opencode-go')
    const group = findElement(chartTree, (element) => element.props?.['data-donut-group'] === 'model-chart')
    assert.ok(group, 'the model donut renders')
    assert.deepEqual(
      findAll(group, (element) => element.props?.['data-breakdown-provider'] !== undefined).map(
        (element) => element.props['data-breakdown-provider'],
      ),
      ['OC', 'CC'],
      'the identical model ids are marked with their provider code',
    )
    // The data-mode table carries the same marker.
    const dataTree = switchToDataView(plugin, chartTree)
    assert.ok(
      findAll(dataTree, (element) => element.props?.['data-breakdown-provider'] !== undefined).length >= 2,
      '数据 mode model rows carry the chip too',
    )
  } finally {
    plugin.dispose()
  }
})

test('short-label donut columns are sized by content (v1.7.24)', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /\.dsh-tokenlens-donut-group\{flex:1 1 260px\}/, 'the base rule still sets the default')
  // A percentage cannot promise "the full provider name fits", so these two take
  // their own content width and the model column absorbs the rest.
  assert.match(
    source,
    /\[data-donut-group=harness-chart\]\{flex:0 1 auto\}/,
    'harness is content-sized',
  )
  assert.match(
    source,
    /\[data-donut-group=provider-chart\]\{flex:0 1 auto\}/,
    'the provider column is content-sized, so no name is ever ellipsized for space',
  )
  assert.match(
    source,
    /\[data-donut-group=model-chart\]\{flex:1 1 0;min-width:250px\}/,
    'the model column takes the remainder and keeps a readable floor',
  )
  // The donut/data side-by-side arrangement must survive.
  assert.match(source, /\.dsh-tokenlens-donut-wrap\{[^}]*flex-wrap:nowrap/, 'the pair never wraps')
  assert.match(source, /\.dsh-tokenlens-donut\{[^}]*flex:none;width:96px/, 'the ring keeps its fixed square')
  assert.match(
    source,
    /\[data-donut-group=provider-chart\] \.dsh-tokenlens-donut-legend-label\{display:block;white-space:nowrap/,
    'provider names stay on one line',
  )
})

test('harness and provider names never wrap in the donut legends (v1.7.23)', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(
    source,
    /\[data-donut-group=harness-chart\] \.dsh-tokenlens-donut-legend-label,\s*\n\.dsh-tokenlens-donut-group\[data-donut-group=provider-chart\] \.dsh-tokenlens-donut-legend-label\{display:block;white-space:nowrap/,
    'both short-label columns pin their label to one line',
  )
  // The model column keeps the 2-line clamp: its ids are long.
  assert.match(
    source,
    /\.dsh-tokenlens-donut-legend-label\{[^}]*-webkit-line-clamp:2/,
    'the base clamp still applies to model ids',
  )
})

test('data-mode name cells keep provider names whole (v1.7.25)', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // Numeric columns are 52px so the name column keeps room for "Command Code".
  assert.match(source, /\.dsh-tokenlens-details-table \.dsh-tokenlens-details-table-col-window\{width:52px\}/, 'narrow numeric columns')
  assert.match(source, /style: \{ width: '52px' \}/, 'the colgroup agrees')
  // break-word wraps between words instead of cutting "Command" into "Comm…".
  assert.match(
    source,
    /td\.dsh-tokenlens-details-table-name\{[^}]*overflow-wrap:break-word/,
    'names break between words, not inside them',
  )
  assert.match(
    source,
    /\.dsh-tokenlens-details-table-name-text\{[^}]*overflow-wrap:break-word/,
    'the clamp box breaks the same way',
  )
})

test('chart readouts stay inside the plot and show their whole text (v1.7.26)', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // Edge-aware anchoring: near either edge the box is pinned to that side.
  assert.match(
    source,
    /function chartReadoutStyle\(index, count\) \{[\s\S]{0,320}?if \(ratio <= 0\.18\) return \{ left: '0%' \}[\s\S]{0,120}?if \(ratio >= 0\.82\) return \{ right: '0%' \}/,
    'the readout anchors to the near edge instead of always centring',
  )
  // Both charts use it: the shared bar plot and the TPS curve.
  const uses = source.match(/chartReadoutStyle\(/g) ?? []
  assert.ok(uses.length >= 3, `both charts use the shared anchoring (found ${uses.length - 1} call sites)`)
  // Wrapping, not ellipsis: a cut-off hover defeats the purpose.
  assert.match(
    source,
    /\.dsh-tokenlens-chart-readout\{[^}]*max-width:calc\(100% - 8px\);white-space:normal;overflow-wrap:break-word/,
    'the readout wraps inside the plot width',
  )
  assert.doesNotMatch(
    source,
    /\.dsh-tokenlens-chart-readout\{[^}]*text-overflow:ellipsis/,
    'and no longer ellipsizes its own content',
  )
})

test('the chip uses a native title and the speed card is full width (v1.7.1)', async () => {
  // Two layout-safety guarantees:
  //  - the chip must not mount a Tooltip bubble, which overflowed a narrow dock,
  //    added a horizontal scrollbar and flickered the conversation area;
  //  - the TPS card must stretch like the details card (flex 1 1 100%).
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(
    source,
    /h\(\s*Tooltip,\s*\{\s*label:\s*(?:tooltip|label)/,
    'the chip no longer wraps itself in the platform Tooltip',
  )
  assert.match(
    source,
    /className: 'dsh-tokenlens-chip',\s*\n\s*title: tooltip,/,
    'the chip carries its detail as a native title instead',
  )
  assert.match(
    source,
    /\.dsh-tokenlens-chart-layout-row>\.dsh-tokenlens-section\[data-speed-section\]\{flex:1 1 100%;min-width:0\}/,
    'the speed card is as wide as the details card',
  )
  assert.match(source, /\.dsh-tokenlens-speed-svg\{[^}]*width:100%/, 'the curve fills its card width')

  // Behaviourally the chip still renders and still opens the dialog.
  const plugin = loadPlugin()
  try {
    const chip = await settleChip(plugin, 'opencode-go')
    const button = findElement(chip, (element) => element.props?.className === 'dsh-tokenlens-chip')
    assert.ok(button, 'the chip renders without a Tooltip wrapper')
    assert.equal(typeof button.props.title, 'string', 'the hover detail is a title string')
  } finally {
    plugin.dispose()
  }
})

test('the output-speed (TPS) trend renders as a line under the details (v1.7.1)', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const section = findElement(tree, (element) => element.props?.['data-speed-section'] === 'true')
    assert.ok(section, 'the speed section renders')
    const text = textOf(section)
    assert.match(text, /输出速度（TPS）/, 'it is labelled')
    assert.match(text, /均值 77\.8 tok\/s/, 'the provider-scoped overall rate is stated')
    // v1.7.8: a hidden drill-down is a dead feature — the hint must say it exists.
    assert.match(text, /点击曲线上的某一天/, 'the daily hint advertises the hourly drill-down')
    // v1.7.9: the decode-only rate excludes the first-token wait, which is then
    // stated explicitly instead of being silently dropped.
    assert.match(text, /纯解码时长/, 'the hint names the decode window it divides by')
    const ttft = findElement(section, (element) => element.props?.['data-speed-ttft'] !== undefined)
    assert.ok(ttft, 'the first-token wait is shown')
    assert.match(textOf(ttft), /首 token 均值 2\.6s/, '55s over 21 steps')

    // v1.7.1: a curve, not bars — one polyline plus a filled area.
    const line = findElement(section, (element) => element.props?.className === 'dsh-tokenlens-speed-line')
    assert.ok(line, 'the trend is a polyline')
    assert.equal(String(line.props.fill), 'none', 'the line itself is not filled')
    const area = findElement(section, (element) => element.props?.className === 'dsh-tokenlens-speed-area')
    assert.ok(area, 'a soft area sits under the curve')
    const svg = findElement(section, (element) => element.props?.className === 'dsh-tokenlens-speed-svg')
    assert.ok(svg, 'the chart is one inline SVG')
    assert.equal(String(svg.props.preserveAspectRatio), 'none', 'it fills the card width without distortion of the box')

    // Each day keeps a transparent hover column carrying the raw numbers.
    const columns = findAll(section, (element) => element.props?.['data-speed-day'] !== undefined)
    assert.equal(columns.length, 2, 'one hover column per day with samples')
    assert.equal(columns[0].props['data-speed-tps'], '100', 'the peak day keeps its rate')
    const tip = findElement(columns[0], (element) => element.type === 'title')
    assert.match(textOf(tip), /2026-10-24 · 100\.0 tok\/s/, 'the tooltip names day + rate')
    assert.match(textOf(tip), /2\.000K 输出 ÷ 20\.0s/, 'the tooltip shows the raw division')
  } finally {
    plugin.dispose()
  }
})

test('a TPS series with no samples says so instead of drawing an empty chart (v1.7.0)', async () => {
  const emptyStats = statsFixture({ speed: { byDay: [], total: { outputTokens: 0, seconds: 0, tps: null, steps: 0 } } })
  // The dialog is in provider scope, so the row's own series is what it reads.
  emptyStats.providers = emptyStats.providers.map((row) => ({ ...row, speed: null }))
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: emptyStats }
    if (payload.action === 'providers') return providersFixture()
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    assert.ok(findElement(tree, (element) => element.props?.['data-speed-empty'] === 'true'), 'an empty state is shown')
    assert.match(textOf(tree), /暂无可计算的速度样本/, 'it explains why')
  } finally {
    plugin.dispose()
  }
})

test('the 数据 view uses the two-row layout: capacity+summary then full-width details', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    // v0.30.0: 数据 mode mirrors 图表 mode's explicit two-row layout.
    const layout = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-chart-layout')
    assert.ok(layout, 'the 数据 view renders the explicit two-row layout')
    assert.equal(
      findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-dialog-grid'),
      undefined,
      'the old three-column flex-wrap grid is gone',
    )
    const rows = findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-chart-layout-row')
    assert.equal(rows.length, 3, 'capacity+summary, then details, then the TPS trend')
    const hasClass = (element, name) =>
      typeof element?.props?.className === 'string' && element.props.className.split(/\s+/).includes(name)
    const capacity = findElement(rows[0], (element) => hasClass(element, 'dsh-tokenlens-capacity'))
    const summary = findElement(rows[0], (element) => hasClass(element, 'dsh-tokenlens-stats'))
    const details = findElement(rows[1], (element) => hasClass(element, 'dsh-tokenlens-details'))
    assert.ok(capacity && summary, 'the first row holds capacity + token summary')
    assert.ok(details, 'the second row holds the details card')
    // v1.7.0: the output-speed trend is its own full-width row UNDER 明细.
    const speed = findElement(rows[2], (element) => element.props?.['data-speed-section'] === 'true')
    assert.ok(speed, 'the third row holds the output-speed (TPS) trend')

    // Left: provider-side capacity, including the last-updated line.
    const capacityText = textOf(capacity)
    assert.match(capacityText, /套餐容量/)
    assert.match(capacityText, /数据来自供应商接口（服务端权威）/)
    assert.match(capacityText, /上次更新：/)
    assert.equal(
      findAll(capacity, (element) => element.props?.['data-window'] !== undefined).length,
      3,
      'the three allowance windows stay in the first row',
    )

    // Middle: the local-token summary (head, subtitle, scope tabs, cards, toggle).
    const summaryText = textOf(summary)
    assert.match(summaryText, /本机 Token 用量/)
    assert.match(summaryText, /本机各 Harness 记录/)
    assert.match(summaryText, /当前供应商 · 全部 Harness/)
    assert.equal(findAll(summary, (element) => element.props?.className === 'dsh-tokenlens-card').length, 3)
    assert.ok(findElement(summary, (element) => element.props?.className === 'dsh-tokenlens-details-toggle'), 'the 更多明细 toggle sits in the summary')
    assert.equal(
      findAll(summary, (element) => element.props?.className === 'dsh-tokenlens-harness-breakdown').length,
      0,
      'the summary row holds the cards, not the breakdown rows',
    )

    // Full-width row 2: the details (按 Harness / 未映射 note / DSH by provider / top models).
    const detailsText = textOf(details)
    assert.match(detailsText, /明细/)
    assert.match(detailsText, /按 Harness/)
    assert.match(detailsText, /DSH 按供应商/)
    assert.match(detailsText, /DSH Top 模型/)
    assert.ok(detailsBlockOf(details, 'harness'), 'the harness column renders in the details row')
    assert.ok(detailsBlockOf(details, 'providers'), 'the DSH provider column renders in the details row')
    assert.ok(detailsBlockOf(details, 'models'), 'the top-model column renders in the details row')
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(
      source,
      /\.dsh-tokenlens-chart-layout-row>\.dsh-tokenlens-details\{[^}]*flex:1 1 100%/,
      'the details row is full width in both modes',
    )
  } finally {
    plugin.dispose()
  }
})

test('the dialog and management page render inline SVG icons and provider avatars', async () => {
  const plugin = loadPlugin()
  try {
    const usage = await settleDataDialog(plugin, 'opencode-go')
    // v1.7.1: the TPS trend is also an inline SVG, but it is a chart (role="img",
    // visible stroke), not a decorative icon — so only icons are audited here.
    const svgs = findAll(
      usage,
      (element) => element.type === 'svg' && element.props?.className === 'dsh-tokenlens-icon',
    )
    assert.ok(svgs.length >= 8, `the dialog carries a set of inline icons (found ${svgs.length})`)
    for (const svg of svgs) {
      assert.equal(svg.props['aria-hidden'], 'true', 'icons are decorative for assistive tech')
      assert.equal(svg.props.stroke, 'currentColor', 'icons inherit the surrounding color')
      assert.equal(svg.props.fill, 'none')
      assert.ok(Number.isFinite(svg.props.width) && svg.props.width >= 12 && svg.props.width <= 16, 'icons are 12–16px')
      assert.equal(svg.props.width, svg.props.height, 'icons are square')
      assert.ok(Array.isArray(svg.children) && svg.children.length >= 1, 'every icon has at least one path')
      assert.ok(
        svg.children.every((path) => path.type === 'path' && typeof path.props?.d === 'string' && path.props.d !== ''),
        'icons are drawn from path data only',
      )
      assert.equal(textOf(svg), '', 'icons never inject text into textOf assertions')
    }
    // The named section-title icons and the two chrome icons are wired up.
    const titles = findAll(usage, (element) => element.props?.className === 'dsh-tokenlens-section-title')
    assert.equal(titles.length, 4, 'capacity / token summary / details / speed each carry a title')
    for (const title of titles) {
      assert.equal(findAll(title, (element) => element.type === 'svg').length, 1, 'each title is prefixed with one icon')
    }
    assert.ok(findElement(manageButtonOf(usage), (element) => element.type === 'svg'), 'the 管理 button gets a gear icon')
    assert.ok(findElement(consoleLinkOf(usage), (element) => element.type === 'svg'), 'the console link gets an external-link icon')
    assert.ok(findElement(usage, (element) => element.props?.className === 'dsh-tokenlens-refresh'), 'the primitives refresh icon remains')

    const management = expandPresetSection(plugin, await settleManagementAll(plugin))
    const cards = providerCardsOf(management)
    const avatars = findAll(management, (element) => element.props?.className === 'dsh-tokenlens-avatar')
    assert.equal(avatars.length, cards.length, 'every provider card shows an avatar badge')
    assert.deepEqual(
      avatars.map((avatar) => textOf(avatar)),
      ['OC', 'CC', 'DS', 'DS', 'OR', 'MS'],
      'the avatar shows the 1–2 character short label',
    )
    for (const avatar of avatars) {
      assert.match(
        String(avatar.props.style?.backgroundColor ?? ''),
        /^hsl\(\d{1,3}, 46%, 34%\)$/,
        'the avatar color is a deterministic provider-id hash',
      )
    }
    assert.ok(
      new Set(avatars.map((avatar) => avatar.props.style.backgroundColor)).size >= 5,
      'different providers get different avatar colors',
    )
    // Re-rendering keeps the same provider → same color mapping.
    const again = renderDialog(plugin)
    assert.deepEqual(
      findAll(again, (element) => element.props?.className === 'dsh-tokenlens-avatar').map((avatar) => [
        avatar.props['data-provider-avatar'],
        avatar.props.style.backgroundColor,
      ]),
      avatars.map((avatar) => [avatar.props['data-provider-avatar'], avatar.props.style.backgroundColor]),
      'the avatar color is stable across renders',
    )
    // Kind badges, status pills and the label-style pills are icon-bearing.
    const kinds = findAll(management, (element) => element.props?.className === 'dsh-tokenlens-kind')
    assert.equal(kinds.length, cards.length)
    for (const kind of kinds) assert.equal(findAll(kind, (element) => element.type === 'svg').length, 1)
    const statuses = findAll(management, (element) => element.props?.className === 'dsh-tokenlens-provider-status')
    assert.equal(statuses.length, cards.length, 'one status pill per provider')
    for (const status of statuses) assert.equal(findAll(status, (element) => element.type === 'svg').length, 1)
    // The label-style pills moved to the 插件设置 tab (v0.29.0) and stay icon-bearing.
    const settingsTree = await switchManageTab(plugin, management, 'settings')
    assert.ok(manageTabOf(settingsTree, 'settings').props['data-active'] === 'true', 'the settings tab is active')
    for (const style of ['short', 'full']) {
      const option = labelStyleOptionOf(settingsTree, style)
      assert.ok(findElement(option, (element) => element.type === 'svg'), `the ${style} label-style pill carries an icon`)
    }
    const backToProviders = await switchManageTab(plugin, settingsTree, 'providers')
    // The editor hint rows and the action buttons (保存 / 测试连接 / 恢复默认名称)
    // carry icons too; no credential control exists any more (v0.14.0).
    const expanded = expandProvider(plugin, backToProviders, 'opencode-go')
    assert.ok(findElement(inheritedNoteOf(expanded, 'opencode-go'), (element) => element.type === 'svg'), 'the inherited note carries an icon')
    const unmanaged = expandProvider(plugin, expanded, 'openrouter')
    assert.ok(findElement(unmanagedHintOf(unmanaged, 'openrouter'), (element) => element.type === 'svg'), 'the unmanaged hint carries an icon')
    const actionButtons = [
      ['dsh-tokenlens-restore-labels', editorButtonOf(unmanaged, 'dsh-tokenlens-restore-labels')],
      ['dsh-tokenlens-save', editorButtonOf(unmanaged, 'dsh-tokenlens-save')],
      ['dsh-tokenlens-test', editorButtonOf(unmanaged, 'dsh-tokenlens-test')],
    ]
    for (const [name, button] of actionButtons) {
      assert.ok(button, `${name} is rendered`)
      assert.ok(findAll(button, (element) => element.type === 'svg').length >= 1, `${name} carries an icon`)
    }
  } finally {
    plugin.dispose()
  }
})

test('the DSH detail blocks collapse behind the details toggle', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const toggle = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-details-toggle')
    assert.ok(toggle, 'the details toggle renders when provider/model details exist')
    assert.ok(detailsBlockOf(tree, 'models'), 'details start expanded on a tall viewport')
    toggle.props.onClick()
    const collapsed = dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    assert.equal(detailsBlockOf(collapsed, 'models'), undefined, 'models hide when collapsed')
    assert.equal(detailsBlockOf(collapsed, 'providers'), undefined, 'the DSH provider split hides when collapsed')
    const again = findElement(collapsed, (element) => element.props?.className === 'dsh-tokenlens-details-toggle')
    assert.ok(again, 'the toggle stays available to expand again')
    again.props.onClick()
    const expanded = dialogOf(plugin).component({ sessionId: 'session-1', t: plugin.t })
    assert.ok(detailsBlockOf(expanded, 'models'), 'expanding restores the details')
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// Every provider inherits Key / endpoint from DSH model settings (v0.14.0):
// no manual override, no credential inputs anywhere.
// ---------------------------------------------------------------------------

test('a DSH-managed provider shows the inherited note and no credential fields', async () => {
  const plugin = loadPlugin()
  try {
    let tree = await settleManagement(plugin)
    tree = expandProvider(plugin, tree, 'opencode-go')

    assert.equal(providerInputOf(tree, 'data-provider-key', 'opencode-go'), undefined, 'no API-key input exists')
    assert.equal(providerInputOf(tree, 'data-provider-baseurl', 'opencode-go'), undefined, 'no Base-URL input exists')
    const note = inheritedNoteOf(tree, 'opencode-go')
    assert.ok(note, 'the compact inherited-info row replaces the removed inputs')
    assert.match(textOf(note), /Key 与接口地址继承自 DSH 模型设置（opencode-go\/opencode），无需在此重复填写/)
    assert.equal(findAll(note, (element) => element.type === 'svg').length, 1, 'the note carries one info icon')
    assert.equal(
      findElement(note, (element) => element.props?.['data-provider-override'] !== undefined),
      undefined,
      'the 「手动覆盖」 toggle is gone',
    )
    assert.equal(editorButtonOf(tree, 'dsh-tokenlens-save').props.disabled, true, 'nothing is dirty on first open')

    // Everything else in the editor keeps working for a managed provider.
    const card = providerCardOf(tree, 'opencode-go')
    assert.ok(providerInputOf(card, 'data-provider-enabled', 'opencode-go'), 'the enable toggle stays')
    assert.match(textOf(card), /已配置/, 'the status pill stays')
    assert.ok(providerInputOf(tree, 'data-provider-shortlabel', 'opencode-go'), 'short-label editing stays')
    assert.ok(providerInputOf(tree, 'data-provider-label', 'opencode-go'), 'full-name editing stays')
    assert.ok(providerInputOf(tree, 'data-provider-consoleurl', 'opencode-go'), 'console-URL editing stays')
    assert.ok(editorButtonOf(tree, 'dsh-tokenlens-save'), '保存 stays')
    assert.ok(editorButtonOf(tree, 'dsh-tokenlens-test'), '测试连接 stays')
    assert.ok(editorButtonOf(tree, 'dsh-tokenlens-restore-labels'), '恢复默认名称 stays')

    // commandcode and deepseek are managed too: each note names its own route.
    tree = expandProvider(plugin, tree, 'commandcode')
    assert.match(textOf(inheritedNoteOf(tree, 'commandcode')), /（commandcode）/)
    tree = expandProvider(plugin, tree, 'deepseek')
    assert.match(textOf(inheritedNoteOf(tree, 'deepseek')), /（deepseek\/deepseek-official）/)
  } finally {
    plugin.dispose()
  }
})

test('an unmanaged provider hints at the DSH model-settings route id (zh + en)', async () => {
  const plugin = loadPlugin()
  try {
    let tree = await settleManagementAll(plugin)
    tree = expandPresetSection(plugin, tree)
    for (const [providerId, label] of [
      ['openrouter', 'OpenRouter'],
      ['moonshot', 'Moonshot Kimi'],
    ]) {
      tree = expandProvider(plugin, tree, providerId)
      const hint = unmanagedHintOf(tree, providerId)
      assert.ok(hint, `${providerId}: the routing hint replaces the removed inputs`)
      assert.match(textOf(hint), /未在 DSH 模型设置中找到该供应商路由/)
      assert.match(textOf(hint), new RegExp(`建议路由 id：${providerId}`))
      assert.match(textOf(hint), /设置 → 模型服务/)
      assert.match(textOf(hint), /会自动复用其 Key 与地址/)
      assert.equal(findAll(hint, (element) => element.type === 'svg').length, 1, 'the hint carries one info icon')
      assert.equal(providerInputOf(tree, 'data-provider-key', providerId), undefined)
      assert.equal(providerInputOf(tree, 'data-provider-baseurl', providerId), undefined)
      assert.equal(inheritedNoteOf(tree, providerId), undefined, 'no inherited note without a DSH route')
      assert.match(textOf(providerCardOf(tree, providerId)), new RegExp(label), 'the card keeps its label')
    }

    // The en locale renders the same instruction through the component's `t` seat.
    const enT = translatorOf(plugin.dictionaries['dsh-tokenlens'].en)
    const enBase = dialogOf(plugin).component({ sessionId: 'session-1', t: enT })
    findElement(
      providerCardOf(enBase, 'openrouter'),
      (element) => element.props?.className === 'dsh-tokenlens-provider-toggle',
    ).props.onClick()
    const enTree = dialogOf(plugin).component({ sessionId: 'session-1', t: enT })
    const enHint = unmanagedHintOf(enTree, 'openrouter')
    assert.ok(enHint, 'the en locale renders the same hint')
    assert.match(textOf(enHint), /No route for this provider was found in the DSH model settings/)
    assert.match(textOf(enHint), /suggested route id: openrouter/)
    assert.match(textOf(enHint), /Settings → Model services/)
  } finally {
    plugin.dispose()
  }
})

test('plugin-only providers show the routing hint with non-credential editing only', async () => {
  const plugin = loadPlugin()
  try {
    let tree = await settleManagementAll(plugin)
    tree = expandPresetSection(plugin, tree)
    tree = expandProvider(plugin, tree, 'openrouter')
    assert.ok(unmanagedHintOf(tree, 'openrouter'), 'the plugin-only provider explains the missing DSH route')
    assert.equal(inheritedNoteOf(tree, 'openrouter'), undefined, 'no inherited note: there is no DSH route')
    assert.equal(providerInputOf(tree, 'data-provider-key', 'openrouter'), undefined)
    assert.equal(providerInputOf(tree, 'data-provider-baseurl', 'openrouter'), undefined)
    // Names and the display-only console URL stay editable.
    assert.ok(providerInputOf(tree, 'data-provider-shortlabel', 'openrouter'))
    assert.ok(providerInputOf(tree, 'data-provider-label', 'openrouter'))
    assert.ok(providerInputOf(tree, 'data-provider-consoleurl', 'openrouter'))

    // deepseek-account is neither DSH-model-managed nor a plugin-only key
    // provider: it keeps the account-service hint only.
    tree = expandProvider(plugin, tree, 'deepseek-account')
    assert.equal(providerInputOf(tree, 'data-provider-key', 'deepseek-account'), undefined)
    assert.equal(providerInputOf(tree, 'data-provider-baseurl', 'deepseek-account'), undefined)
    assert.equal(inheritedNoteOf(tree, 'deepseek-account'), undefined)
    assert.equal(unmanagedHintOf(tree, 'deepseek-account'), undefined)
    assert.match(textOf(providerCardOf(tree, 'deepseek-account')), /使用 DSH 账户服务，无需 API Key/)
  } finally {
    plugin.dispose()
  }
})

test('missing or junk dshManaged hints read as unmanaged and show the routing hint', async () => {
  const scenarios = [
    { name: 'no hints at all', patch: {} },
    { name: 'managed flag without a route id', patch: { dshManaged: true } },
    { name: 'route id without the managed flag', patch: { dshProviderId: 'opencode-go/opencode' } },
    { name: 'junk hints', patch: { dshManaged: 'yes', dshProviderId: 5 } },
  ]
  for (const scenario of scenarios) {
    const entry = providerEntry()
    delete entry.dshManaged
    delete entry.dshProviderId
    Object.assign(entry, scenario.patch)
    const plugin = loadPlugin((payload) => {
      if (payload.action === 'hello') return { ok: true }
      if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
      if (payload.action === 'providers') return { ok: true, storeFile: '', providers: [entry] }
      return { ok: true, snapshot: snapshotFixture(payload.providerId) }
    })
    try {
      let tree = await settleManagement(plugin)
      tree = expandProvider(plugin, tree, 'opencode-go')
      assert.equal(inheritedNoteOf(tree, 'opencode-go'), undefined, `${scenario.name}: no inherited note`)
      const hint = unmanagedHintOf(tree, 'opencode-go')
      assert.ok(hint, `${scenario.name}: the routing hint is shown`)
      assert.match(textOf(hint), /建议路由 id：opencode-go/, `${scenario.name}: the provider id is the suggested route`)
      assert.equal(providerInputOf(tree, 'data-provider-key', 'opencode-go'), undefined)
      assert.equal(providerInputOf(tree, 'data-provider-baseurl', 'opencode-go'), undefined)
    } finally {
      plugin.dispose()
    }
  }
})

test('switching cards keeps every editor credential-free and its hint correct', async () => {
  const plugin = loadPlugin()
  try {
    let tree = await settleManagementAll(plugin)
    tree = expandPresetSection(plugin, tree)
    tree = expandProvider(plugin, tree, 'opencode-go')
    assert.ok(inheritedNoteOf(tree, 'opencode-go'), 'the managed card shows the inherited note')
    // An unsaved name draft survives switching cards (there is no credential
    // state that could leak between editors any more).
    providerInputOf(tree, 'data-provider-shortlabel', 'opencode-go').props.onChange({ target: { value: 'XY' } })
    tree = expandProvider(plugin, renderDialog(plugin), 'commandcode')
    assert.equal(providerInputOf(tree, 'data-provider-key', 'commandcode'), undefined)
    assert.ok(inheritedNoteOf(tree, 'commandcode'), 'the switched-to managed card shows its own note')
    tree = expandProvider(plugin, tree, 'opencode-go')
    assert.equal(
      providerInputOf(tree, 'data-provider-shortlabel', 'opencode-go').props.value,
      'XY',
      'the unsaved draft survives switching cards',
    )
    // The unmanaged provider renders its own hint; closing its card removes the
    // editor entirely instead of revealing any hidden credential row.
    tree = expandProvider(plugin, tree, 'moonshot')
    assert.ok(unmanagedHintOf(tree, 'moonshot'))
    findElement(
      providerCardOf(tree, 'moonshot'),
      (element) => element.props?.className === 'dsh-tokenlens-provider-toggle',
    ).props.onClick()
    tree = renderDialog(plugin)
    assert.equal(providerInputOf(tree, 'data-provider-shortlabel', 'moonshot'), undefined, 'the card is collapsed')
    assert.equal(
      findAll(tree, (element) => element.props?.['data-provider-editor'] !== undefined).length,
      0,
      'no editor (and no credential row) stays mounted',
    )
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// DSH model-settings discovery drives the management page (v0.15.0).
// ---------------------------------------------------------------------------

test('the management page leads with DSH model-settings providers', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleManagement(plugin)
    const dshSection = dshSectionOf(tree)
    assert.ok(dshSection, 'the DSH discovery section renders')
    const dshText = textOf(dshSection)
    assert.match(dshText, /DSH 模型设置中的供应商/)
    assert.match(dshText, /共 5 个/, 'the section counts every DSH route')
    assert.match(dshText, /来自 DSH「设置 → 模型服务」/, 'the section explains the inheritance')
    assert.deepEqual(
      findAll(dshSection, (element) => element.props?.className === 'dsh-tokenlens-provider-card').map(
        (card) => card.props['data-provider'],
      ),
      ['opencode-go', 'commandcode', 'deepseek'],
      'supported routes reuse the editable provider cards in DSH order',
    )
    // A supported DSH route keeps the full editable controls.
    const opencode = providerCardOf(dshSection, 'opencode-go')
    assert.ok(providerInputOf(opencode, 'data-provider-enabled', 'opencode-go'), 'the enable toggle stays')
    assert.ok(findElement(opencode, (element) => element.props?.className === 'dsh-tokenlens-provider-toggle'))
    // Read-only muted rows for DSH routes without a usage adapter, in DSH order.
    const unsupported = findAll(dshSection, (element) => element.props?.['data-dsh-route'] !== undefined)
    assert.deepEqual(
      unsupported.map((row) => row.props['data-dsh-route']),
      ['anthropic/claude', 'zai'],
      'unsupported DSH routes are listed after the supported cards',
    )
    assert.match(textOf(unsupported[0]), /Anthropic/)
    assert.match(textOf(unsupported[0]), /DSH 已配置，但插件暂时无法自动识别其用量接口/)
    for (const row of unsupported) {
      assert.equal(row.props['data-supported'], 'false')
      assert.equal(
        findAll(row, (element) => element.type === 'input' || element.type === 'button' || element.type === 'select')
          .length,
        0,
        'a DSH-only route has no controls',
      )
      assert.equal(findElement(row, (element) => element.props?.['data-provider-editor'] !== undefined), undefined)
    }
    // The preset adapters never mingle into the primary DSH section.
    assert.equal(providerCardOf(dshSection, 'openrouter'), undefined)
    // Section order inside 全部: DSH discovery first, plugin adapters second.
    const allTree = switchProviderFilter(plugin, tree, 'all')
    const view = findElement(allTree, (element) => element.props?.className === 'dsh-tokenlens-manage-view')
    const classOf = (child) => (typeof child?.props?.className === 'string' ? child.props.className : '')
    const indexes = view.children.map(classOf)
    const dshIndex = indexes.findIndex((className) => className.includes('dsh-tokenlens-dsh-section'))
    const presetIndex = indexes.findIndex((className) => className.includes('dsh-tokenlens-preset-section'))
    assert.ok(dshIndex >= 0 && presetIndex > dshIndex, 'the DSH section precedes the preset section')
  } finally {
    plugin.dispose()
  }
})

test('the preset adapter section is collapsed by default and expands on demand', async () => {
  const plugin = loadPlugin()
  try {
    // The preset section lives in the 全部 tab (v0.17.0).
    const tree = await settleManagementAll(plugin)
    const toggle = presetToggleOf(tree)
    assert.ok(toggle, 'the preset section toggle renders')
    assert.equal(toggle.props['aria-expanded'], 'false', 'collapsed by default')
    assert.match(textOf(toggle), /插件适配器（DSH 未配置）/)
    assert.match(textOf(toggle), /共 3 个/)
    assert.match(textOf(toggle), /展开/)
    assert.match(textOf(tree), /配置后，它们会自动移到上方的 DSH 列表/, 'the hint explains how to promote them')
    // Collapsed means the preset cards are not mounted at all.
    assert.equal(providerCardOf(tree, 'openrouter'), undefined)
    assert.equal(providerCardOf(tree, 'moonshot'), undefined)
    assert.equal(providerCardOf(tree, 'deepseek-account'), undefined)

    const expanded = expandPresetSection(plugin, tree)
    assert.equal(presetToggleOf(expanded).props['aria-expanded'], 'true')
    assert.match(textOf(presetToggleOf(expanded)), /收起/)
    assert.deepEqual(
      findAll(presetSectionOf(expanded), (element) => element.props?.className === 'dsh-tokenlens-provider-card').map(
        (card) => card.props['data-provider'],
      ),
      ['deepseek-account', 'openrouter', 'moonshot'],
      'the preset adapters render in Host order inside their own section',
    )
    // The two sections stay separate.
    assert.deepEqual(
      findAll(dshSectionOf(expanded), (element) => element.props?.className === 'dsh-tokenlens-provider-card').map(
        (card) => card.props['data-provider'],
      ),
      ['opencode-go', 'commandcode', 'deepseek'],
    )
    // Collapsing hides them again.
    presetToggleOf(expanded).props.onClick()
    const collapsed = renderDialog(plugin)
    assert.equal(presetToggleOf(collapsed).props['aria-expanded'], 'false')
    assert.equal(providerCardOf(collapsed, 'openrouter'), undefined)
  } finally {
    plugin.dispose()
  }
})

test('a DSH-only route never becomes an editable provider card', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleManagement(plugin)
    const row = dshUnsupportedRowOf(tree, 'anthropic/claude')
    assert.ok(row, 'the DSH-only route is listed')
    assert.equal(row.props['data-supported'], 'false')
    assert.match(textOf(row), /Anthropic/)
    assert.match(textOf(row), /DSH 已配置，但插件暂时无法自动识别其用量接口/)
    // No card, no enable toggle, no status pill: nothing actionable.
    assert.equal(providerCardOf(tree, 'anthropic/claude'), undefined, 'no editable card is created')
    assert.equal(providerInputOf(tree, 'data-provider-enabled', 'anthropic/claude'), undefined)
    assert.equal(providerInputOf(tree, 'data-provider-editor', 'anthropic/claude'), undefined)
    assert.equal(findElement(row, (element) => element.props?.className === 'dsh-tokenlens-provider-status'), undefined)
    assert.equal(findAll(row, (element) => element.type === 'button').length, 0, 'no buttons on a read-only route')
    // Cards exist only for the supported DSH routes.
    assert.equal(providerCardsOf(tree).length, 3)
  } finally {
    plugin.dispose()
  }
})

test('an old Host without dshProviders falls back to the flat preset list', async () => {
  const variants = [
    { name: 'absent', dshProviders: undefined },
    { name: 'junk', dshProviders: 'nonsense' },
  ]
  for (const variant of variants) {
    const plugin = loadPlugin((payload) => {
      if (payload.action === 'hello') return { ok: true }
      if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
      if (payload.action === 'providers') return providersFixture({ dshProviders: variant.dshProviders })
      return { ok: true, snapshot: snapshotFixture(payload.providerId) }
    })
    try {
      const tree = await settleManagement(plugin)
      assert.equal(dshSectionOf(tree), undefined, `${variant.name}: no DSH section without discovery data`)
      assert.equal(presetSectionOf(tree), undefined, `${variant.name}: no preset section either`)
      assert.deepEqual(
        providerCardsOf(tree).map((card) => card.props['data-provider']),
        ['opencode-go', 'commandcode', 'deepseek', 'deepseek-account', 'openrouter', 'moonshot'],
        `${variant.name}: every preset adapter renders in the legacy flat list`,
      )
      assert.ok(providerCardOf(tree, 'openrouter'), `${variant.name}: the legacy list keeps the editable card`)
      assert.match(textOf(tree), /配置文件：/)
    } finally {
      plugin.dispose()
    }
  }
})

// ---------------------------------------------------------------------------
// Custom usage-adapter form (v0.16.0).
// ---------------------------------------------------------------------------

test('deleting a custom adapter sends customProviderDelete and removes its card', async () => {
  const deletes = []
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixtureWithCustomEntry(customProviderEntry())
    if (payload.action === 'customProviderDelete') {
      deletes.push(payload)
      return providersFixture()
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagementAll(plugin)
    assert.equal(customAddButtonOf(tree), undefined, 'no 添加自定义用量适配器 entry point')
    assert.ok(customSectionOf(tree), 'the legacy custom adapter is listed in its own section')
    tree = expandCustomProvider(plugin, tree, 'my-gw')
    customDeleteButtonOf(tree, 'my-gw').props.onClick()
    await settle()

    assert.deepEqual(deletes[0], { action: 'customProviderDelete', providerId: 'my-gw' })
    tree = renderDialog(plugin)
    assert.equal(providerCardOf(tree, 'my-gw'), undefined, 'the deleted adapter disappears from the list')
    assert.equal(customSectionOf(tree), undefined, 'the empty custom section is removed')
  } finally {
    plugin.dispose()
  }
})

test('a custom adapter matching a DSH route is listed in the DSH section', async () => {
  const entry = customProviderEntry({ dshManaged: true, dshProviderId: 'my-gw' })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixtureWithDshCustom(entry)
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagement(plugin)
    const section = dshSectionOf(tree)
    assert.ok(providerCardOf(section, 'my-gw'), 'the custom adapter card lives in the DSH section')
    assert.equal(customSectionOf(tree), undefined, 'no separate custom section for a DSH-matched adapter')
    assert.ok(
      findElement(providerCardOf(section, 'my-gw'), (element) => element.props?.['data-custom-badge'] === 'my-gw'),
      'the card still carries the 自定义 badge',
    )
    tree = expandCustomProvider(plugin, tree, 'my-gw')
    assert.ok(
      findElement(tree, (element) => element.props?.['data-custom-hint'] === 'my-gw'),
      'the editor explains the custom provenance instead of the DSH inheritance note',
    )
    assert.equal(inheritedNoteOf(tree, 'my-gw'), undefined, 'a custom adapter does not show the inherited-Key note')
    assert.equal(findElement(tree, (element) => element.props?.['data-custom-edit'] !== undefined), undefined, 'the obsolete edit form is gone')
    assert.ok(customDeleteButtonOf(tree, 'my-gw'), 'delete stays available in the DSH section')
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// Provider-list filter tabs + management auto-sync (v0.17.0).
// ---------------------------------------------------------------------------

test('the management page defaults to the 已配置 filter tab', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleManagement(plugin)
    assert.deepEqual(
      findAll(tree, (element) => element.props?.['data-provider-filter'] !== undefined).map(
        (option) => option.props['data-provider-filter'],
      ),
      ['configured', 'builtin', 'all'],
      'the three filter tabs render in order',
    )
    assert.equal(providerFilterOf(tree, 'configured').props['data-active'], 'true', '已配置 is the default tab')
    assert.equal(providerFilterOf(tree, 'builtin').props['data-active'], 'false')
    assert.equal(providerFilterOf(tree, 'all').props['data-active'], 'false')
    // Only configured rows render: supported cards + unsupported gray rows.
    assert.deepEqual(
      providerCardsOf(tree).map((card) => card.props['data-provider']),
      ['opencode-go', 'commandcode', 'deepseek'],
    )
    assert.ok(dshSectionOf(tree), 'the DSH section renders inside 已配置')
    assert.ok(dshUnsupportedRowOf(tree, 'anthropic/claude'), 'DSH-only routes stay gray rows')
    assert.equal(providerCardOf(tree, 'openrouter'), undefined, 'presets are not part of 已配置')
    assert.equal(providerCardOf(tree, 'moonshot'), undefined)
    assert.equal(presetSectionOf(tree), undefined, 'the preset section is 全部-only')
    assert.equal(customSectionOf(tree), undefined)
    // The chrome around the list stays reachable.
    assert.ok(manageTabOf(tree, 'providers'), 'the 供应商配置 tab is rendered')
    assert.equal(manageTabOf(tree, 'providers').props['data-active'], 'true', '供应商配置 is the default tab')
    assert.ok(manageTabOf(tree, 'settings'), 'the 插件设置 tab is reachable')
    assert.equal(customAddButtonOf(tree), undefined, 'the 添加自定义用量适配器 button is gone')
    assert.match(textOf(tree), /配置文件：/, 'the store-file hint stays')
    // Switching tabs re-renders the list synchronously.
    const builtin = switchProviderFilter(plugin, tree, 'builtin')
    assert.equal(providerFilterOf(builtin, 'builtin').props['data-active'], 'true')
    assert.equal(providerFilterOf(builtin, 'configured').props['data-active'], 'false')
  } finally {
    plugin.dispose()
  }
})

test('the 内置 filter tab lists every built-in preset adapter', async () => {
  const plugin = loadPlugin()
  try {
    let tree = await settleManagementBuiltin(plugin)
    assert.equal(providerFilterOf(tree, 'builtin').props['data-active'], 'true')
    assert.match(textOf(tree), /内置供应商适配器/)
    assert.equal(dshSectionOf(tree), undefined, 'the DSH section belongs to 已配置/全部')
    assert.equal(customSectionOf(tree), undefined)
    assert.deepEqual(
      providerCardsOf(tree).map((card) => card.props['data-provider']),
      ['opencode-go', 'commandcode', 'deepseek', 'deepseek-account', 'openrouter', 'moonshot'],
      'all built-in presets render in Host order',
    )
    // A DSH-configured builtin may appear in both tabs; its editor is unchanged.
    tree = expandProvider(plugin, tree, 'opencode-go')
    assert.ok(inheritedNoteOf(tree, 'opencode-go'), 'the inherited-Key note still works in 内置')
    tree = expandProvider(plugin, tree, 'openrouter')
    assert.ok(unmanagedHintOf(tree, 'openrouter'), 'an unconfigured preset keeps the DSH-routing hint')
  } finally {
    plugin.dispose()
  }
})

test('the 全部 filter tab is the deduped union with custom adapters last', async () => {
  const custom = customProviderEntry()
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixtureWithCustomEntry(custom)
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagementAll(plugin)
    assert.equal(providerFilterOf(tree, 'all').props['data-active'], 'true')
    tree = expandPresetSection(plugin, tree)
    const cards = providerCardsOf(tree)
    // DSH-configured rows first (DSH order), then unconfigured builtins (Host
    // order), custom-only adapters last.
    assert.deepEqual(
      cards.map((card) => card.props['data-provider']),
      ['opencode-go', 'commandcode', 'deepseek', 'deepseek-account', 'openrouter', 'moonshot', 'my-gw'],
    )
    const ids = cards.map((card) => card.props['data-provider'])
    assert.equal(new Set(ids).size, ids.length, 'the union is deduped by providerId')
    assert.equal(
      cards.filter((card) => card.props['data-provider'] === 'opencode-go').length,
      1,
      'a DSH-configured builtin is listed exactly once in 全部',
    )
    const section = customSectionOf(tree)
    assert.ok(section, 'the custom-adapters section renders below the presets')
    assert.deepEqual(
      findAll(section, (element) => element.props?.className === 'dsh-tokenlens-provider-card').map(
        (card) => card.props['data-provider'],
      ),
      ['my-gw'],
      'custom-only adapters live in their own section',
    )
  } finally {
    plugin.dispose()
  }
})

test('an empty DSH configuration shows the 已配置 empty state and keeps 内置 available', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    // A new Host with no DSH model-settings route configured: an empty array,
    // which is different from an old Host that omits the field entirely.
    if (payload.action === 'providers') return providersFixture({ dshProviders: [] })
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleManagement(plugin)
    assert.equal(providerFilterOf(tree, 'configured').props['data-active'], 'true')
    const empty = configuredEmptyStateOf(tree)
    assert.ok(empty, 'the 已配置 tab renders its empty state')
    assert.match(textOf(empty), /暂无已配置的供应商/)
    assert.match(textOf(empty), /设置 → 模型服务/, 'the empty state explains how to add one')
    assert.equal(providerCardsOf(tree).length, 0, 'no configured cards')
    assert.equal(dshSectionOf(tree), undefined, 'no DSH section without configured routes')
    assert.equal(presetSectionOf(tree), undefined, 'presets do not mingle into 已配置')
    // 内置 still lists the presets.
    const builtin = switchProviderFilter(plugin, tree, 'builtin')
    assert.deepEqual(
      providerCardsOf(builtin).map((card) => card.props['data-provider']),
      ['opencode-go', 'commandcode', 'deepseek', 'deepseek-account', 'openrouter', 'moonshot'],
    )
  } finally {
    plugin.dispose()
  }
})

test('a new DSH provider arriving on a poll/focus refresh appears under 已配置', async () => {
  const extraRoutes = []
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') {
      const base = providersFixture()
      base.dshProviders = [...base.dshProviders, ...extraRoutes]
      return base
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleManagement(plugin)
    assert.equal(dshUnsupportedRowOf(tree, 'poll-route'), undefined)

    // The 15s poll repaints the 已配置 list from the fresh payload.
    const poll = plugin.intervals.find((entry) => entry.ms === 15000)
    assert.ok(poll, 'the management sync poll is installed')
    extraRoutes.push({ providerId: 'poll-route', label: 'Poll Route', supported: false, usageProviderId: null })
    poll.fn()
    await settle()
    const polled = renderDialog(plugin)
    assert.ok(dshUnsupportedRowOf(polled, 'poll-route'), 'the polled payload appears under 已配置')
    assert.match(textOf(dshUnsupportedRowOf(polled, 'poll-route')), /Poll Route/)

    // Returning to the page (window focus) refreshes immediately as well.
    assert.equal(plugin.hasWindowListener('focus'), true, 'the management page listens for window focus')
    extraRoutes.push({ providerId: 'focus-route', label: 'Focus Route', supported: true, usageProviderId: 'focus-route' })
    const before = plugin.calls.filter((call) => call.payload.action === 'providers').length
    plugin.fireWindowEvent('focus')
    await settle()
    assert.equal(
      plugin.calls.filter((call) => call.payload.action === 'providers').length,
      before + 1,
      'window focus triggers one providers refresh',
    )
    const focused = renderDialog(plugin)
    assert.ok(dshUnsupportedRowOf(focused, 'focus-route'), 'the focused refresh repaints the list')
  } finally {
    plugin.dispose()
  }
})

test('the management sync refreshes when the page becomes visible again', async () => {
  const listeners = []
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener: (type, fn) => listeners.push({ type, fn }),
    removeEventListener: (type, fn) => {
      const index = listeners.findIndex((entry) => entry.type === type && entry.fn === fn)
      if (index >= 0) listeners.splice(index, 1)
    },
  }
  try {
    const plugin = loadPlugin()
    try {
      await settleManagement(plugin)
      const providerCalls = () => plugin.calls.filter((call) => call.payload.action === 'providers').length
      const before = providerCalls()
      globalThis.document.visibilityState = 'hidden'
      for (const listener of listeners.filter((entry) => entry.type === 'visibilitychange')) listener.fn()
      await settle()
      assert.equal(providerCalls(), before, 'a hidden page does not refresh the list')
      globalThis.document.visibilityState = 'visible'
      for (const listener of listeners.filter((entry) => entry.type === 'visibilitychange')) listener.fn()
      await settle()
      assert.equal(providerCalls(), before + 1, 'becoming visible refreshes the provider list')
    } finally {
      plugin.dispose()
    }
  } finally {
    delete globalThis.document
  }
})

test('the management sync timer is set up on open and cleared on close/dispose', async () => {
  const plugin = loadPlugin()
  try {
    await settleManagement(plugin)
    const syncTimer = plugin.intervals.find((entry) => entry.ms === 15000)
    assert.ok(syncTimer, 'a 15s providers poll runs while 管理 is open')
    const syncTimerId = plugin.intervals.indexOf(syncTimer) + 1
    assert.equal(plugin.hasWindowListener('focus'), true)

    // 返回 stops the sync (view closed, dialog still open).
    let tree = renderDialog(plugin)
    backButtonOf(tree).props.onClick()
    assert.ok(plugin.clearedIntervals.includes(syncTimerId), '返回 clears the management sync timer')
    assert.equal(plugin.hasWindowListener('focus'), false, '返回 detaches the focus listener')

    // Reopening starts a fresh timer; closing the dialog cleans it up too.
    tree = renderDialog(plugin)
    manageButtonOf(tree).props.onClick()
    await settle()
    const reopenedTimers = plugin.intervals.filter((entry) => entry.ms === 15000)
    assert.equal(reopenedTimers.length, 2, 'reopening installs a new sync timer')
    const reopenedId = plugin.intervals.indexOf(reopenedTimers[1]) + 1
    tree = renderDialog(plugin)
    findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-close').props.onClick()
    assert.ok(plugin.clearedIntervals.includes(reopenedId), 'closing the dialog clears the sync timer')
    assert.equal(plugin.hasWindowListener('focus'), false)

    // Disposal is the last-resort cleanup.
    clickChip(plugin, 'opencode-go')
    await settle()
    tree = renderDialog(plugin)
    manageButtonOf(tree).props.onClick()
    await settle()
    assert.equal(plugin.intervals.filter((entry) => entry.ms === 15000).length, 3)
    plugin.dispose()
    assert.equal(plugin.intervals.filter((entry) => entry.ms === 15000).length, 3, 'poll entries stay recorded')
    assert.equal(plugin.clearedIntervals.length >= 3, true, 'plugin disposal clears the sync timer')
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// Provider-scoped 最近X天 effective window (v0.22.0).
// ---------------------------------------------------------------------------

/** Stats payload with the v0.22.0 effective-window fields for opencode-go. */
function effectiveWindowStats() {
  return statsFixture({
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        subscribed: true,
        effectiveDay: '2026-10-15',
        effectiveDays: 12,
        today: bucket({ total: 11000000 }),
        last30Days: bucket({ total: 999000000 }),
        allTime: bucket({ total: 1200000000 }),
        sinceEffective: bucket({ total: 120000000 }),
        harnesses: {
          dsh: {
            today: bucket({ total: 10000000 }),
            last30Days: bucket({ total: 200000000 }),
            allTime: bucket({ total: 800000000 }),
            sinceEffective: bucket({ total: 100000000 }),
          },
          // Its effective window is empty, so this harness row must be filtered out.
          zcode: {
            today: bucket({ total: 1000000 }),
            last30Days: bucket({ total: 50000000 }),
            allTime: bucket({ total: 400000000 }),
            sinceEffective: bucket({ total: 0 }),
          },
        },
      },
      {
        providerId: 'commandcode',
        label: 'Command Code',
        subscribed: true,
        effectiveDay: '2026-10-20',
        effectiveDays: 7,
        today: bucket({ total: 0 }),
        last30Days: bucket({ total: 500000000 }),
        allTime: bucket({ total: 500000000 }),
        sinceEffective: bucket({ total: 20000000 }),
        harnesses: {},
      },
    ],
    models: [
      {
        key: 'opencode-go/deepseek-v4.1-flash',
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        today: { total: 3000000 },
        last30Days: { total: 900000000 },
        allTime: { total: 1200000000 },
        sinceEffective: { total: 120000000 },
      },
    ],
    zcode: null,
    daily: [
      { day: '2026-10-20', total: { total: 5000000, messages: 0 }, providers: { 'opencode-go': { total: 5000000, messages: 0 } } },
      { day: '2026-10-21', total: { total: 12000000, messages: 0 }, providers: { 'opencode-go': { total: 12000000, messages: 0 } } },
      { day: '2026-10-22', total: { total: 11000000, messages: 0 }, providers: { 'opencode-go': { total: 11000000, messages: 0 } } },
    ],
  })
}

/** The token cards of a rendered dialog as text. */
function tokenCardsOf(tree) {
  return findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-card').map((card) => textOf(card))
}

/** One scope tab (`provider` / `all`) of the token section. */
function scopeTabOf(tree, scope) {
  return findElement(
    tree,
    (element) => element.props?.className === 'dsh-tokenlens-scope-option' && element.props['data-scope'] === scope,
  )
}

test('provider scope shows 最近X天 and reads the sinceEffective buckets', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: effectiveWindowStats() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const text = textOf(tree)
    const cards = tokenCardsOf(tree)
    assert.equal(cards.length, 3)
    assert.match(cards[1], /最近12天/, 'the second card is labelled with the effective day count')
    assert.match(cards[1], /120\.000M/, 'the second card reads sinceEffective')
    assert.doesNotMatch(cards[1], /999\.000M/, 'last30Days does not leak into provider scope')
    assert.doesNotMatch(text, /最近30天/, 'the fixed 30-day label is replaced in provider scope')
    // The harness filter and cells follow the effective window.
    const harnessRows = findAll(tree, (element) => element.props?.['data-harness'] !== undefined)
    assert.deepEqual(
      harnessRows.map((row) => row.props['data-harness']),
      ['dsh'],
      'a harness whose effective window is empty is hidden',
    )
    assert.deepEqual(
      detailsRowCellsOf(tree, 'DSH'),
      [['今日', '10.000M'], ['最近12天', '100.000M'], ['总计', '800.000M']],
      'harness cells use the split sinceEffective bucket',
    )
    // DSH provider rows and top models use their sinceEffective buckets too.
    assert.deepEqual(
      detailsRowCellsOf(tree, 'OpenCode'),
      [['今日', '11.000M'], ['最近12天', '120.000M'], ['总计', '1.200B']],
      'provider rows use their own sinceEffective bucket',
    )
    assert.deepEqual(
      detailsRowCellsOf(tree, 'Command Code'),
      [['今日', '0'], ['最近12天', '20.000M'], ['总计', '500.000M']],
      'another provider row keeps its own effective window',
    )
    assert.deepEqual(
      detailsRowCellsOf(tree, 'deepseek-v4.1-flash'),
      [['今日', '3.000M'], ['最近12天', '120.000M'], ['总计', '1.200B']],
      'model rows show today / sinceEffective / total',
    )
    // The en locale renders the same dynamic label.
    const enT = translatorOf(plugin.dictionaries['dsh-tokenlens'].en)
    const enTree = dialogOf(plugin).component({ sessionId: 'session-1', t: enT })
    assert.match(textOf(enTree), /Last 12d/, 'the en label is Last {n}d')
  } finally {
    plugin.dispose()
  }
})

test('all-harness scope keeps the fixed 最近30天 column', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: effectiveWindowStats() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    assert.match(textOf(tree), /最近12天/, 'provider scope starts on the effective window')
    scopeTabOf(tree, 'all').props.onClick()
    const allTree = renderDialog(plugin)
    const allText = textOf(allTree)
    const cards = tokenCardsOf(allTree)
    assert.equal(cards.length, 3)
    assert.match(cards[1], /最近30天/, 'all-harness scope keeps the fixed 30-day label')
    assert.match(cards[1], /7\.983B/, 'all-harness scope keeps the stats-level last30Days bucket')
    assert.doesNotMatch(allText, /最近12天/, 'the effective-window label does not leak into all-harness scope')
    assert.deepEqual(
      detailsRowCellsOf(allTree, 'deepseek-v4.1-flash'),
      [['最近30天', '900.000M'], ['总计', '1.200B']],
      'models keep the two-column 30-day / total form in all scope',
    )
  } finally {
    plugin.dispose()
  }
})

test('old Host stats fall back to last30Days and the 最近30天 label', async () => {
  // statsFixture() carries no effectiveDay/effectiveDays/sinceEffective fields.
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const text = textOf(tree)
    const cards = tokenCardsOf(tree)
    assert.match(cards[1], /最近30天/, 'without an effective window the fixed label stays')
    assert.match(cards[1], /2\.260B/, 'and the last30Days value is used')
    assert.match(text, /今日 \/ 最近30天 \/ 总计|最近30天/, 'the effective-window headers stay')
    assert.deepEqual(
      detailsRowCellsOf(tree, 'DSH'),
      [['今日', '489.200M'], ['最近30天', '920.000M'], ['总计', '1.800B']],
      'harness cells fall back to last30Days',
    )
    assert.deepEqual(
      detailsRowCellsOf(tree, 'OpenCode'),
      [['今日', '489.200M'], ['最近30天', '2.260B'], ['总计', '3.140B']],
      'provider rows fall back to last30Days',
    )
    // Without a subscription the second column is the model 30-day series.
    assert.deepEqual(
      detailsRowCellsOf(tree, 'deepseek-v4.1-flash'),
      [['今日', '300.000M'], ['最近30天', '500.000M'], ['总计', '662.840M']],
    )
  } finally {
    plugin.dispose()
  }
})

test('pay-as-you-go providers keep the 30-day column', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') {
      const stats = effectiveWindowStats()
      stats.providers[1].subscribed = false
      return { ok: true, stats }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'commandcode')
    const cards = tokenCardsOf(tree)
    assert.match(cards[1], /最近30天/, 'no subscription -> fixed 30-day window')
    assert.match(cards[1], /500\.000M/, 'the last30Days bucket is used')
    assert.doesNotMatch(cards[1], /最近7天/, 'the effective window is not used')
  } finally {
    plugin.dispose()
  }
})

test('junk effective-window hints fall back to the 30-day column', async () => {
  const stats = statsFixture({
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        effectiveDay: 5,
        effectiveDays: '12',
        today: bucket({ total: 11000000 }),
        last30Days: bucket({ total: 220000000 }),
        allTime: bucket({ total: 1200000000 }),
        sinceEffective: 'nonsense',
        harnesses: {
          dsh: {
            today: bucket({ total: 11000000 }),
            last30Days: bucket({ total: 220000000 }),
            allTime: bucket({ total: 1200000000 }),
            sinceEffective: 'nonsense',
          },
        },
      },
    ],
    models: [],
    zcode: null,
  })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const text = textOf(tree)
    assert.match(tokenCardsOf(tree)[1], /最近30天/, 'a junk effectiveDays count keeps the 30-day label')
    assert.match(tokenCardsOf(tree)[1], /220\.000M/, 'junk sinceEffective falls back to last30Days')
    assert.deepEqual(
      detailsRowCellsOf(tree, 'DSH'),
      [['今日', '11.000M'], ['最近30天', '220.000M'], ['总计', '1.200B']],
      'harness cells fall back to last30Days',
    )
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// Subscription badge on management provider cards (v0.23.0).
// ---------------------------------------------------------------------------

/** The 已订阅 / 未订阅 badge of one provider card. */
function subscriptionBadgeOf(tree, providerId) {
  return findElement(tree, (element) => element.props?.['data-provider-subscription'] === providerId)
}

test('every management provider card carries a 已订阅 / 未订阅 badge', async () => {
  const custom = customProviderEntry({ subscribed: true })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixtureWithCustomEntry(custom)
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleManagement(plugin)
    // Built-in / auto-mapped cards in the 已配置 tab.
    const subscribed = subscriptionBadgeOf(tree, 'opencode-go')
    assert.ok(subscribed, 'the auto-mapped DSH card carries the badge')
    assert.equal(subscribed.children.join(''), '已订阅')
    assert.equal(subscribed.props['data-subscribed'], 'true')
    assert.equal(subscribed.props['data-kind'], 'subscribed')
    assert.equal(subscribed.props.title, '已检测到套餐额度')
    assert.match(textOf(providerCardOf(tree, 'opencode-go')), /已订阅/, 'the badge sits on the card metadata line')

    const unsubscribed = subscriptionBadgeOf(tree, 'commandcode')
    assert.equal(unsubscribed.children.join(''), '未订阅')
    assert.equal(unsubscribed.props['data-subscribed'], 'false')
    assert.equal(unsubscribed.props['data-kind'], 'unsubscribed')
    assert.equal(unsubscribed.props.title, '未检测到订阅（余额/按量付费或尚未配置）')

    // Missing `subscribed` on the wire reads as 未订阅.
    const undefinedBadge = subscriptionBadgeOf(tree, 'deepseek')
    assert.equal(undefinedBadge.children.join(''), '未订阅', 'undefined subscribed reads as 未订阅')

    // Preset cards and custom cards carry it too (全部 tab).
    tree = expandPresetSection(plugin, switchProviderFilter(plugin, tree, 'all'))
    assert.equal(subscriptionBadgeOf(tree, 'openrouter').children.join(''), '未订阅')
    const customBadge = subscriptionBadgeOf(tree, 'my-gw')
    assert.ok(customBadge, 'the custom adapter card carries the badge')
    assert.equal(customBadge.children.join(''), '已订阅')
    assert.equal(customBadge.props['data-subscribed'], 'true')
    assert.ok(
      findElement(
        providerCardOf(tree, 'my-gw'),
        (element) => element.props?.['data-custom-badge'] === 'my-gw',
      ),
      'the subscription pill lives next to the 自定义 badge',
    )

    // Every rendered card has exactly one badge, always a short nowrap pill.
    const cards = providerCardsOf(tree)
    const badges = findAll(
      tree,
      (element) =>
        typeof element.props?.className === 'string' &&
        element.props.className.split(/\s+/).includes('dsh-tokenlens-subscription-badge'),
    )
    assert.equal(badges.length, cards.length, 'one badge per provider card')
    for (const badge of badges) {
      assert.match(badge.children.join(''), /^(已订阅|未订阅)$/, 'the pill text stays short')
      assert.ok(
        typeof badge.props.title === 'string' && badge.props.title !== '',
        'every badge has an explanatory tooltip',
      )
    }
    // The pill styling is a nowrap bordered pill, subscribed = positive color.
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(
      source,
      /\.dsh-tokenlens-subscription-badge\{[^}]*white-space:nowrap[^}]*border-radius:999px/,
      'the badge is a nowrap pill',
    )
    assert.match(
      source,
      /\.dsh-tokenlens-subscription-badge\[data-kind=subscribed\]\{[^}]*color:#2e9e5b/,
      'the subscribed state uses the positive color',
    )
    assert.match(
      source,
      /\.dsh-tokenlens-subscription-badge\{[^}]*flex:none/,
      'the pill never shrinks or wraps the metadata line',
    )
  } finally {
    plugin.dispose()
  }
})

test('the subscription badge is localized in en', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleManagement(plugin)
    const enT = translatorOf(plugin.dictionaries['dsh-tokenlens'].en)
    const enTree = dialogOf(plugin).component({ sessionId: 'session-1', t: enT })
    const subscribed = subscriptionBadgeOf(enTree, 'opencode-go')
    assert.equal(subscribed.children.join(''), 'Subscribed')
    assert.equal(subscribed.props.title, 'Plan quota detected')
    const unsubscribed = subscriptionBadgeOf(enTree, 'commandcode')
    assert.equal(unsubscribed.children.join(''), 'Not subscribed')
    assert.equal(
      unsubscribed.props.title,
      'No subscription detected (balance / pay-as-you-go or not configured yet)',
    )
    assert.match(textOf(enTree), /Subscribed/, 'the en pill renders on the card')
    assert.equal(subscriptionBadgeOf(tree, 'opencode-go').props['data-subscribed'], 'true')
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// 数据 / 图表 mode toggle with the daily token bar chart (v0.24.0).
// ---------------------------------------------------------------------------

/** `n` ascending YYYY-MM-DD days ending on `endDay` (UTC). */
function dayList(n, endDay = '2026-10-25') {
  const end = Date.parse(`${endDay}T00:00:00Z`)
  return Array.from({ length: n }, (_, index) =>
    new Date(end - (n - 1 - index) * 86400000).toISOString().slice(0, 10),
  )
}

/**
 * One daily-series entry: `total` tokens for the all-harness series and one
 * provider bucket (default `opencode-go`).
 */
function dailyEntry(day, index, options = {}) {
  const scale = options.scale ?? 1000000
  const providerId = options.providerId ?? 'opencode-go'
  const providerScale = options.providerScale ?? 500000
  const entry = {
    day,
    total: bucket({ total: scale * (index + 1), messages: index + 1 }),
    providers: {},
  }
  entry.providers[providerId] = bucket({ total: providerScale * (index + 1), messages: index + 1 })
  return entry
}

/** A plugin whose stats handler answers `stats`, with the standard providers/snapshots. */
function loadChartPlugin(stats) {
  return loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats }
    if (payload.action === 'providers') return providersFixture()
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
}

/** The right-aligned window values of one details row (v0.30.2). */
function windowValuesOf(row) {
  return findAll(row, (element) => element.props?.['data-window-value'] !== undefined).map((cell) => textOf(cell))
}

/** One 明细 row by its displayed name (harness / provider / model), or undefined. */
function detailsRowOf(tree, name) {
  return findElement(tree, (element) => element.props?.['data-details-row'] === name)
}

/** One 明细 column container (`harness` / `providers` / `models`). */
function detailsBlockOf(tree, block) {
  return findElement(tree, (element) => element.props?.['data-details-block'] === block)
}

/** The single window-label header row of a 明细 column (its `data-window-label` keys). */
function detailsWindowLabelsOf(tree, column) {
  const container = detailsBlockOf(tree, column)
  assert.ok(container, `the ${column} details column renders`)
  const head = findElement(container, (element) => element.props?.className === 'dsh-tokenlens-details-table-head')
  assert.ok(head, `the ${column} column has one label header row`)
  return findAll(head, (element) => element.props?.['data-window-label'] !== undefined).map(
    (label) => label.props['data-window-label'],
  )
}

/** The rendered header label texts of a 明细 column. */
function detailsWindowLabelTextsOf(tree, column) {
  const container = detailsBlockOf(tree, column)
  assert.ok(container, `the ${column} details column renders`)
  const head = findElement(container, (element) => element.props?.className === 'dsh-tokenlens-details-table-head')
  assert.ok(head, `the ${column} column has one label header row`)
  return findAll(head, (element) => element.props?.['data-window-label'] !== undefined).map((label) => textOf(label))
}

/**
 * The cells of one details row as `[header label, value]` pairs. The labels come
 * from the column's SINGLE header row (v0.30.2), so a row never repeats them.
 */
function detailsRowCellsOf(tree, name) {
  const row = detailsRowOf(tree, name)
  assert.ok(row, `the ${name} details row renders`)
  const values = windowValuesOf(row)
  let labels = []
  for (const column of ['harness', 'providers', 'models']) {
    const container = detailsBlockOf(tree, column)
    if (container === undefined) continue
    if (findElement(container, (element) => element.props?.['data-details-row'] === name) === row) {
      labels = detailsWindowLabelTextsOf(tree, column)
      break
    }
  }
  return values.map((value, index) => [labels[index] ?? `#${index}`, value])
}

/** Expand/collapse the DSH-only detail blocks (no-scroll responsive layout). */
function toggleStatsDetailsOf(tree) {
  return findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-details-toggle')
}

/** The window-column header of the legacy wide tables (kept for old assertions). */
function statsViewOptionOf(tree, view) {
  return findElement(tree, (element) => element.props?.['data-stats-view'] === view)
}

/** Switch the token section to 数据 mode; returns the dialog tree after the click. */
function switchToDataView(plugin, tree) {
  const option = statsViewOptionOf(tree, 'data')
  assert.ok(option, 'the 数据 view toggle is rendered')
  if (option.props['data-active'] !== 'true') option.props.onClick()
  return renderDialog(plugin)
}

/** Render the usage dialog and switch the token section to 数据 mode. */
async function settleDataDialog(plugin, providerId = 'opencode-go') {
  const tree = await settleDialog(plugin, providerId)
  return switchToDataView(plugin, tree)
}

/** The client's X-label index picker, mirrored for assertions (count > 10). */
function chartXLabelIndicesForTest(count) {
  if (count <= 10) return Array.from({ length: count }, (_, index) => index)
  const step = Math.max(1, Math.ceil((count - 1) / 5))
  const indices = []
  for (let index = 0; index < count; index += step) indices.push(index)
  if (indices[indices.length - 1] !== count - 1) indices.push(count - 1)
  return indices
}

/** Switch the rendered dialog to 全部 Harness scope and re-render it. */
function switchToDataDialogAllScope(plugin, tree) {
  const allTab = findElement(
    tree,
    (element) => element.props?.className === 'dsh-tokenlens-scope-option' && element.props['data-scope'] === 'all',
  )
  assert.ok(allTab, 'the 全部 Harness scope tab is rendered')
  if (allTab.props['data-active'] !== 'true') allTab.props.onClick()
  return renderDialog(plugin)
}

/** Every chart bar of the daily chart (v0.24.0). */
function chartBarsOf(tree) {
  return findAll(tree, (element) => element.props?.['data-chart-day'] !== undefined)
}

/** The chart summary cell (`total` / `peak`), or undefined. */
function chartSummaryOf(tree, cell) {
  return findElement(tree, (element) => element.props?.['data-chart-summary'] === cell)
}

/** The token cards of a rendered dialog. */
function tokenCardsOfTree(tree) {
  return findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-card').map((card) => textOf(card))
}

/** The chart x-axis labels (their inline position style), in order. */
function chartXLabelsOf(tree) {
  return findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-chart-x-label')
}

test('a short chart centres each date label under its own bar (v1.6.3)', async () => {
  // Reported: with only 3 days of data the dates drifted off their columns,
  // because the first label was pinned to the plot's left edge and the last to
  // its right edge while the bars are centred inside equal flex cells.
  const days = ['2026-11-02', '2026-11-03', '2026-11-04']
  const daily = days.map((day, index) => dailyEntry(day, index * 10))
  const stats = statsFixture({ daily, providers: [{ providerId: 'opencode-go', label: 'OpenCode', bucket: bucket({ total: 1 }) }] })
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'providers') return providersFixture()
    if (payload.action === 'stats') return { ok: true, stats }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    const labels = chartXLabelsOf(tree)
    assert.equal(labels.length, 3, 'one date label per bar')
    // 3 bars -> centres at 16.67%, 50%, 83.33% of the plot width.
    labels.forEach((label, index) => {
      const left = parseFloat(String(label.props.style?.left))
      const expected = ((index + 0.5) / 3) * 100
      assert.ok(
        Math.abs(left - expected) < 1e-9,
        `label ${index} must sit under its bar centre: got ${left}%, expected ${expected}%`,
      )
      assert.equal(label.props.style?.transform, 'translateX(-50%)', 'centred on the bar')
    })
    // The regression specifically: the first label is NOT pinned to 0%.
    assert.ok(parseFloat(String(labels[0].props.style?.left)) > 10, 'the first label is not glued to the left edge')
    assert.ok(parseFloat(String(labels[2].props.style?.left)) < 90, 'the last label is not glued to the right edge')
  } finally {
    plugin.dispose()
  }
})

test('the token section defaults to 图表 mode and 数据 still renders the cards', async () => {
  const days = dayList(45)
  const daily = days.map((day, index) => dailyEntry(day, index))
  const stats = statsFixture({
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        today: bucket({ total: 24500000 }),
        last30Days: bucket({ total: 915000000 }),
        allTime: bucket({ total: 1035000000 }),
        harnesses: {},
      },
    ],
    daily,
    models: [],
    zcode: null,
  })
  const plugin = loadChartPlugin(stats)
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    // v0.28.0: the dialog opens in 图表 mode (daily chart + 明细 donuts).
    assert.equal(statsViewOptionOf(tree, 'chart').props['data-active'], 'true', '图表 is the default mode')
    assert.equal(statsViewOptionOf(tree, 'data').props['data-active'], 'false')
    assert.equal(tokenCardsOfTree(tree).length, 0, 'the cards are hidden in the default chart mode')
    assert.equal(
      findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-details-toggle'),
      undefined,
      'the details toggle is hidden in chart mode',
    )
    assert.ok(findElement(tree, (element) => element.props?.['data-chart'] === 'true'), 'the chart renders on open')
    assert.ok(
      findElement(tree, (element) => element.props?.['data-donut-group'] !== undefined),
      'the 明细 donuts render on open',
    )
    const bars = chartBarsOf(tree)
    assert.equal(bars.length, 30, 'a non-subscribed provider charts the last 30 days')
    // The provider series (500K * index) is used, not the all-harness totals.
    assert.equal(bars[0].props['data-chart-total'], String(500000 * 16))
    assert.equal(bars[bars.length - 1].props['data-chart-total'], String(500000 * 45))
    assert.equal(bars[bars.length - 1].props['data-chart-day'], '2026-10-25')
    assert.equal(bars[bars.length - 1].props.title, '2026-10-25: 22.500M', 'bar title = date: precise tokens')
    assert.equal(bars[0].props.title, '2026-09-26: 8.000M')
    // Bars scale to the max; the largest bar tops out at 100%.
    assert.equal(
      findElement(bars[bars.length - 1], (element) => element.props?.className === 'dsh-tokenlens-chart-bar').props.style
        .height,
      '100%',
    )
    // Summary line: 合计 with 3-decimal formatting (v1.33.9: no 峰值 any more).
    const total = chartSummaryOf(tree, 'total')
    assert.match(textOf(total), /合计 457\.500M/, 'the chart sums the shown window (30 * 8M..22.5M)')
    assert.equal(chartSummaryOf(tree, 'peak'), undefined, 'the peak summary item is gone')
    assert.equal(
      chartSummaryOf(tree, 'cache-hit'),
      undefined,
      'and no cache item appears when the fixture has no cache tokens',
    )

    // Switching to 数据 renders the unchanged cards/details tables.
    statsViewOptionOf(tree, 'data').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(statsViewOptionOf(tree, 'data').props['data-active'], 'true')
    assert.equal(tokenCardsOfTree(tree).length, 3, '数据 mode renders the three token cards')
    assert.ok(
      findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-details-toggle'),
      '数据 mode renders the details toggle',
    )
    assert.equal(chartBarsOf(tree).length, 0, 'the chart is hidden in 数据 mode')
    assert.equal(
      findElement(tree, (element) => element.props?.['data-donut-group'] !== undefined),
      undefined,
      'no donut groups in 数据 mode',
    )
    // And 图表 restores the chart.
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(chartBarsOf(tree).length, 30, '图表 mode restores the chart')
  } finally {
    plugin.dispose()
  }
})

test('provider scope chart follows the subscribed effective window', async () => {
  const days = dayList(40)
  const daily = days.map((day, index) => dailyEntry(day, index, { scale: 2000000, providerScale: 1000000 }))
  const effectiveDay = days[35]
  const stats = statsFixture({
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        subscribed: true,
        effectiveDay,
        effectiveDays: 5,
        today: bucket({ total: 40000000 }),
        last30Days: bucket({ total: 765000000 }),
        allTime: bucket({ total: 820000000 }),
        sinceEffective: bucket({ total: 190000000 }),
        harnesses: {},
      },
    ],
    daily,
    models: [],
    zcode: null,
  })
  const plugin = loadChartPlugin(stats)
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    const bars = chartBarsOf(tree)
    assert.equal(bars.length, 5, 'a subscribed provider charts only its effective window')
    assert.deepEqual(
      bars.map((bar) => bar.props['data-chart-day']),
      days.slice(35),
      'the window starts at the effective day',
    )
    assert.deepEqual(
      bars.map((bar) => bar.props['data-chart-total']),
      ['36000000', '37000000', '38000000', '39000000', '40000000'],
      'provider daily totals are used',
    )
    assert.match(textOf(chartSummaryOf(tree, 'total')), /合计 190\.000M/)
    assert.equal(chartSummaryOf(tree, 'peak'), undefined, 'no peak in the summary (v1.33.9)')
    assert.equal(bars.length, 5, 'the effective window (not 30 days) is charted')
  } finally {
    plugin.dispose()
  }
})

test('provider scope chart keeps the last 30 days for a non-subscribed provider', async () => {
  const days = dayList(40)
  const daily = days.map((day, index) =>
    dailyEntry(day, index, { scale: 2000000, providerId: 'commandcode', providerScale: 3000000 }),
  )
  const stats = statsFixture({
    providers: [
      {
        providerId: 'commandcode',
        label: 'Command Code',
        subscribed: false,
        effectiveDay: days[2],
        effectiveDays: 38,
        today: bucket({ total: 0 }),
        last30Days: bucket({ total: 2850000000 }),
        allTime: bucket({ total: 2925000000 }),
        harnesses: {},
      },
    ],
    daily,
    models: [],
    zcode: null,
  })
  const plugin = loadChartPlugin(stats)
  try {
    let tree = await settleDialog(plugin, 'commandcode')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    const bars = chartBarsOf(tree)
    assert.equal(bars.length, 30, 'a pay-as-you-go provider charts the fixed last 30 days')
    assert.equal(bars[0].props['data-chart-day'], days[10])
    assert.equal(bars[0].props['data-chart-total'], String(3000000 * 11), 'provider daily totals are used')
    assert.equal(bars[29].props['data-chart-total'], String(3000000 * 40))
    assert.match(textOf(chartSummaryOf(tree, 'total')), /合计 2\.295B/)
  } finally {
    plugin.dispose()
  }
})

test('all-harness scope charts the last 30 day totals', async () => {
  const days = dayList(40)
  // Provider buckets deliberately differ from the day totals.
  const daily = days.map((day, index) => dailyEntry(day, index, { scale: 2000000, providerScale: 1000000 }))
  const stats = statsFixture({
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        today: bucket({ total: 40000000 }),
        last30Days: bucket({ total: 765000000 }),
        allTime: bucket({ total: 820000000 }),
        harnesses: {},
      },
    ],
    daily,
    models: [],
    zcode: null,
  })
  const plugin = loadChartPlugin(stats)
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    scopeTabOf(tree, 'all').props.onClick()
    tree = renderDialog(plugin)
    const bars = chartBarsOf(tree)
    assert.equal(bars.length, 30, 'all-harness scope charts the last 30 days')
    assert.deepEqual(
      bars.map((bar) => bar.props['data-chart-total']),
      days.slice(10).map((day, index) => String(2000000 * (index + 11))),
      'the chart reads daily[].total.total, not a provider bucket',
    )
    assert.match(textOf(chartSummaryOf(tree, 'total')), /合计 1\.530B/)
    assert.equal(chartSummaryOf(tree, 'peak'), undefined, 'no peak in the summary (v1.33.9)')
  } finally {
    plugin.dispose()
  }
})

test('chart mode shows a readable empty state when there is no daily data', async () => {
  const stats = statsFixture({ daily: [], models: [], zcode: null })
  const plugin = loadChartPlugin(stats)
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    const empty = findElement(tree, (element) => element.props?.['data-chart-empty'] === 'true')
    assert.ok(empty, 'the chart renders its empty state')
    assert.match(textOf(empty), /暂无每日用量数据/, 'the empty state is readable')
    assert.equal(chartBarsOf(tree).length, 0, 'no bars are invented')
    assert.equal(chartSummaryOf(tree, 'total'), undefined, 'no fake summary line')
    assert.doesNotMatch(textOf(tree), /render failed|渲染失败/, 'the dialog is not degraded')
  } finally {
    plugin.dispose()
  }
})

test('图表 is the default and the toggle resets to it on every open/switch/management return', async () => {
  const days = dayList(35)
  const daily = days.map((day, index) => dailyEntry(day, index))
  const stats = statsFixture({
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        today: bucket({ total: 15000000 }),
        last30Days: bucket({ total: 465000000 }),
        allTime: bucket({ total: 630000000 }),
        harnesses: {},
      },
    ],
    daily,
    models: [],
    zcode: null,
  })
  const plugin = loadChartPlugin(stats)
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    // v0.28.0: the dialog opens in 图表 mode.
    assert.equal(statsViewOptionOf(tree, 'chart').props['data-active'], 'true', 'dialogs open in 图表 mode')
    assert.equal(chartBarsOf(tree).length, 30, 'the daily chart renders on open')
    // en labels for the toggle + chart summary.
    const enT = translatorOf(plugin.dictionaries['dsh-tokenlens'].en)
    const enTree = dialogOf(plugin).component({ sessionId: 'session-1', t: enT })
    assert.equal(textOf(statsViewOptionOf(enTree, 'data')), 'Data')
    assert.equal(textOf(statsViewOptionOf(enTree, 'chart')), 'Chart')
    assert.match(textOf(chartSummaryOf(enTree, 'total')), /Total /)
    assert.equal(chartSummaryOf(enTree, 'peak'), undefined, 'the en summary drops Peak too (v1.33.9)')

    // Regression: switch to 数据, close and reopen the dialog → 图表 again.
    statsViewOptionOf(tree, 'data').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(statsViewOptionOf(tree, 'data').props['data-active'], 'true', '数据 mode is reachable')
    assert.equal(tokenCardsOfTree(tree).length, 3, '数据 mode renders the cards')
    findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-close').props.onClick()
    clickChip(plugin, 'opencode-go')
    await settle()
    tree = renderDialog(plugin)
    assert.equal(statsViewOptionOf(tree, 'chart').props['data-active'], 'true', 'reopening starts in 图表 mode')
    assert.equal(chartBarsOf(tree).length, 30, 'the chart is back after reopening')
    assert.equal(tokenCardsOfTree(tree).length, 0, 'the cards are hidden again after reopening')

    // A provider switch also resets 数据 back to 图表.
    statsViewOptionOf(tree, 'data').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(statsViewOptionOf(tree, 'data').props['data-active'], 'true')
    renderChip(plugin, 'commandcode')
    await settle()
    tree = renderDialog(plugin)
    assert.equal(statsViewOptionOf(tree, 'chart').props['data-active'], 'true', 'provider switch resets to 图表')

    // Returning from 管理 resets 数据 back to 图表 as well.
    statsViewOptionOf(tree, 'data').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(statsViewOptionOf(tree, 'data').props['data-active'], 'true')
    manageButtonOf(tree).props.onClick()
    await settle()
    tree = renderDialog(plugin)
    assert.match(String(tree.props.title), /dsh-TokenLens · 词元透镜 · 管理页/, 'the management page is open')
    backButtonOf(tree).props.onClick()
    tree = renderDialog(plugin)
    assert.equal(statsViewOptionOf(tree, 'chart').props['data-active'], 'true', 'management return resets to 图表')
  } finally {
    plugin.dispose()
  }
})

test('the view toggle sits in the 管理 toolbar', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    const toolbar = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-toolbar')
    assert.ok(toolbar, 'the dialog has a top toolbar')
    const toggle = findElement(toolbar, (element) => element.props?.className === 'dsh-tokenlens-stats-view')
    assert.ok(toggle, 'the 数据/图表 toggle lives in the top toolbar')
    const manage = findElement(toolbar, (element) => element.props?.className === 'dsh-tokenlens-manage')
    assert.ok(manage, 'the 管理 button shares the toolbar')
    const scopeRow = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-scope-row')
    const scopeToggle = scopeRow === undefined ? undefined : findElement(scopeRow, (element) => element.props?.className === 'dsh-tokenlens-stats-view')
    assert.equal(scopeToggle, undefined, 'the toggle no longer sits in the scope row')
  } finally {
    plugin.dispose()
  }
})

test('window rows show the absolute reset date and icons are not clipped', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    const dates = findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-reset-date')
    assert.ok(dates.length >= 1, 'every window row carries an absolute reset date')
    assert.ok(dates.every((node) => typeof textOf(node) === 'string' && textOf(node).length > 0))
    assert.match(textOf(dates[0]), /\d{4}.+\d{1,2}.+\d{1,2}.+\d{1,2}:\d{2}/, 'the date includes a wall-clock time')
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(source, /\.dsh-tokenlens-icon\{[^}]*overflow:visible/, 'icon strokes are not clipped')
    assert.match(source, /\.dsh-tokenlens-icon\{[^}]*display:block/, 'the icon uses its own block box')
    assert.match(source, /\.dsh-tokenlens-reset-date\{[^}]*white-space:nowrap/, 'the date stays on one line')
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// Chart axes + realtime pointer readout (v0.25.0).
// ---------------------------------------------------------------------------

/** A 30-day stats payload for the chart axes/readout tests. */
function chartStats30() {
  const days = dayList(30)
  const daily = days.map((day, index) => {
    const entry = dailyEntry(day, index, { scale: 2000000, providerScale: 1000000 })
    entry.providers.commandcode = bucket({ total: 4000000 * (index + 1), messages: index + 1 })
    return entry
  })
  return statsFixture({
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        today: bucket({ total: 15000000 }),
        last30Days: bucket({ total: 465000000 }),
        allTime: bucket({ total: 465000000 }),
        harnesses: {},
      },
      {
        providerId: 'commandcode',
        label: 'Command Code',
        today: bucket({ total: 0 }),
        last30Days: bucket({ total: 1860000000 }),
        allTime: bucket({ total: 1860000000 }),
        harnesses: {},
      },
    ],
    daily,
    models: [],
    zcode: null,
  })
}

/** The chart plot container (the pointer-move surface), or undefined. */
function chartPlotOf(tree) {
  return findElement(tree, (element) => element.props?.['data-chart-plot'] === 'true')
}

/** The live chart readout, or undefined. */
function chartReadoutOf(tree) {
  return findElement(tree, (element) => element.props?.['data-chart-readout'] === 'true')
}

/** Simulate the pointer entering the centre of bar `index` on a plot element. */
function movePointerTo(plot, index, count, plotWidth = 300) {
  const rect = { left: 40, width: plotWidth, height: 160 }
  plot.props.onMouseMove({
    currentTarget: { getBoundingClientRect: () => rect },
    clientX: 40 + (index + 0.5) * (plotWidth / count),
  })
}

test('the chart renders Y-axis ticks, gridlines and MM-DD X labels', async () => {
  const plugin = loadChartPlugin(chartStats30())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    const yTicks = findAll(tree, (element) => element.props?.['data-chart-tick'] !== undefined)
    assert.equal(yTicks.length, 5, 'five Y-axis ticks including 0 and the max')
    assert.deepEqual(
      yTicks.map((node) => textOf(node)),
      ['30.000M', '22.500M', '15.000M', '7.500M', '0'],
      'tick labels use the precise 3-decimal formatter (max → 0)',
    )
    const gridlines = findAll(tree, (element) => element.props?.['data-chart-gridline'] !== undefined)
    assert.equal(gridlines.length, 5, 'one horizontal gridline per Y tick')
    const xLabels = findAll(tree, (element) => element.props?.['data-chart-axis-day'] !== undefined)
    assert.deepEqual(
      xLabels.map((label) => textOf(label)),
      ['09-26', '10-02', '10-08', '10-14', '10-20', '10-25'],
      'long series gets sensible MM-DD labels including first and last',
    )
    assert.equal(xLabels[0].props['data-chart-axis-day'], '2026-09-26')
    assert.equal(xLabels[xLabels.length - 1].props['data-chart-axis-day'], '2026-10-25')

    // A week-long series labels every single day.
    const thinDays = dayList(7)
    const thinStats = statsFixture({
      providers: [
        {
          providerId: 'opencode-go',
          label: 'OpenCode',
          today: bucket({ total: 7000000 }),
          last30Days: bucket({ total: 28000000 }),
          allTime: bucket({ total: 28000000 }),
          harnesses: {},
        },
      ],
      daily: thinDays.map((day, index) => dailyEntry(day, index, { providerScale: 1000000 })),
      models: [],
      zcode: null,
    })
    const thinPlugin = loadChartPlugin(thinStats)
    try {
      let thinTree = await settleDialog(thinPlugin, 'opencode-go')
      statsViewOptionOf(thinTree, 'chart').props.onClick()
      thinTree = renderDialog(thinPlugin)
      assert.equal(
        findAll(thinTree, (element) => element.props?.['data-chart-axis-day'] !== undefined).length,
        7,
        'a week-long series labels every day',
      )
      assert.deepEqual(
        findAll(thinTree, (element) => element.props?.['data-chart-tick'] !== undefined).map((node) => textOf(node)),
        ['7.000M', '5.250M', '3.500M', '1.750M', '0'],
        'Y ticks scale to the smaller max',
      )
    } finally {
      thinPlugin.dispose()
    }

    // Static: the left gutter / gridlines / no-scrollbar layout rules exist.
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(source, /\.dsh-tokenlens-chart-yaxis\{[^}]*width:58px/, 'the Y-axis owns a fixed left gutter')
    assert.match(source, /\.dsh-tokenlens-chart-gridline\{[^}]*border-top:1px dashed/, 'horizontal gridlines are drawn')
    assert.match(source, /\.dsh-tokenlens-chart-bars\{[^}]*overflow:hidden/, 'the chart never becomes scrollable')
    assert.match(source, /\.dsh-tokenlens-chart-readout\{[^}]*position:absolute/, 'the live readout floats above the bars')
  } finally {
    plugin.dispose()
  }
})

test('pointer movement shows the nearest bar data continuously and mouseleave clears it', async () => {
  const points = dayList(30)
  const plugin = loadChartPlugin(chartStats30())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(chartReadoutOf(tree), undefined, 'no readout before the pointer moves')
    let plot = chartPlotOf(tree)
    assert.ok(plot, 'the plot container accepts pointer movement')

    // Move to the middle of bar #5: the nearest bar is highlighted and the
    // readout shows its date + precise value + share (1M..30M series).
    movePointerTo(plot, 5, 30)
    tree = renderDialog(plugin)
    let readout = chartReadoutOf(tree)
    assert.ok(readout, 'the live readout appears on pointer move')
    assert.equal(textOf(readout), `${points[5]} · 6.000M（1.3%）`, 'nearest bar #5 readout')
    let bars = chartBarsOf(tree)
    assert.equal(bars[5].props['data-chart-hover'], 'true', 'the nearest bar is highlighted')
    assert.equal(bars[4].props['data-chart-hover'], 'false')
    const crosshair = findElement(tree, (element) => element.props?.['data-chart-crosshair'] !== undefined)
    assert.equal(crosshair.props['data-chart-crosshair'], '5', 'a crosshair marks the hovered bar')

    // Moving within another bar updates the readout continuously.
    plot = chartPlotOf(tree)
    movePointerTo(plot, 20, 30)
    tree = renderDialog(plugin)
    readout = chartReadoutOf(tree)
    assert.equal(textOf(readout), `${points[20]} · 21.000M（4.5%）`, 'moving updates the readout')
    bars = chartBarsOf(tree)
    assert.equal(bars[20].props['data-chart-hover'], 'true')
    assert.equal(bars[5].props['data-chart-hover'], 'false', 'only the nearest bar stays highlighted')

    // The rightmost pixel still resolves to the last bar.
    plot = chartPlotOf(tree)
    plot.props.onMouseMove({
      currentTarget: { getBoundingClientRect: () => ({ left: 40, width: 300, height: 160 }) },
      clientX: 339,
    })
    tree = renderDialog(plugin)
    assert.equal(
      findElement(tree, (element) => element.props?.['data-chart-crosshair'] !== undefined).props[
        'data-chart-crosshair'
      ],
      '29',
      'the edge of the plot hits the last bar',
    )

    // Mouse leave clears both the readout and the highlight.
    plot = chartPlotOf(tree)
    plot.props.onMouseLeave()
    tree = renderDialog(plugin)
    assert.equal(chartReadoutOf(tree), undefined, 'the readout disappears on mouse leave')
    assert.equal(
      findAll(tree, (element) => element.props?.['data-chart-hover'] === 'true').length,
      0,
      'no bar stays highlighted after leaving',
    )
    assert.equal(findElement(tree, (element) => element.props?.['data-chart-crosshair'] !== undefined), undefined)
  } finally {
    plugin.dispose()
  }
})

test('chart hover works in both scopes and resets on scope/view/provider changes', async () => {
  const plugin = loadChartPlugin(chartStats30())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    movePointerTo(chartPlotOf(tree), 3, 30)
    tree = renderDialog(plugin)
    assert.match(textOf(chartReadoutOf(tree)), /4\.000M/, 'provider scope reads the provider daily bucket')

    // All-harness scope: hover state resets and the day totals are read instead.
    scopeTabOf(tree, 'all').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(chartReadoutOf(tree), undefined, 'switching scope clears the hover readout')
    movePointerTo(chartPlotOf(tree), 3, 30)
    tree = renderDialog(plugin)
    assert.match(textOf(chartReadoutOf(tree)), /8\.000M/, 'all-harness scope reads the day total')
    assert.doesNotMatch(textOf(chartReadoutOf(tree)), /4\.000M/, 'the provider bucket is not used in all scope')

    // Switching to 数据 and back to 图表 clears the hover again.
    statsViewOptionOf(tree, 'data').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(chartPlotOf(tree), undefined, '数据 mode has no chart')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(chartReadoutOf(tree), undefined, 'the hover is reset when the view changes')

    // A provider switch resets the hover too.
    movePointerTo(chartPlotOf(tree), 4, 30)
    tree = renderDialog(plugin)
    assert.ok(chartReadoutOf(tree), 'hover is active before the provider change')
    renderChip(plugin, 'commandcode')
    await settle()
    tree = renderDialog(plugin)
    assert.equal(chartReadoutOf(tree), undefined, 'switching providers clears the hover readout')
  } finally {
    plugin.dispose()
  }
})

test('the chart readout is localized in en and empty series stay axis-free', async () => {
  const days = dayList(30)
  const plugin = loadChartPlugin(chartStats30())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    movePointerTo(chartPlotOf(tree), 2, 30)
    tree = renderDialog(plugin)
    const enT = translatorOf(plugin.dictionaries['dsh-tokenlens'].en)
    const enTree = dialogOf(plugin).component({ sessionId: 'session-1', t: enT })
    const enReadout = chartReadoutOf(enTree)
    assert.ok(enReadout, 'the en locale renders the live readout')
    assert.equal(textOf(enReadout), `${days[2]} · 3.000M (0.6%)`, 'the en readout uses the en template')
    assert.doesNotMatch(textOf(enReadout), /（/, 'the en readout uses plain parentheses')
    assert.equal(
      findAll(enTree, (element) => element.props?.['data-chart-tick'] !== undefined).length,
      5,
      'axes render in both locales',
    )
    assert.equal(
      findAll(enTree, (element) => element.props?.['data-chart-axis-day'] !== undefined).length,
      6,
      'X-axis labels are language-neutral MM-DD',
    )
  } finally {
    plugin.dispose()
  }

  // Empty series: no axes, no plot, no readout — just the readable empty state.
  const emptyPlugin = loadChartPlugin(statsFixture({ daily: [], models: [], zcode: null }))
  try {
    let tree = await settleDialog(emptyPlugin, 'opencode-go')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(emptyPlugin)
    assert.ok(findElement(tree, (element) => element.props?.['data-chart-empty'] === 'true'))
    assert.equal(chartPlotOf(tree), undefined, 'no plot surface without data')
    assert.equal(findAll(tree, (element) => element.props?.['data-chart-tick'] !== undefined).length, 0)
    assert.equal(findAll(tree, (element) => element.props?.['data-chart-axis-day'] !== undefined).length, 0)
    assert.equal(chartReadoutOf(tree), undefined)
    assert.doesNotMatch(textOf(tree), /render failed|渲染失败/)
  } finally {
    emptyPlugin.dispose()
  }
})

test('chart mode renders the 明细 column with donut share groups', async () => {
  const plugin = loadChartPlugin(effectiveWindowStats())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    assert.ok(findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-section dsh-tokenlens-details'), 'data mode keeps the table details')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    assert.ok(findElement(tree, (element) => element.props?.['data-chart'] === 'true'), 'chart mode keeps the daily trend chart')
    const details = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-section dsh-tokenlens-details')
    assert.ok(details, 'chart mode keeps the details column')
    assert.ok(findAll(tree, (element) => element.props?.['data-breakdown-chart'] !== undefined).length >= 1, 'the breakdown chart groups render')
    assert.ok(findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-chart-layout-row'), 'the breakdown rows are horizontal bars')
  } finally {
    plugin.dispose()
  }
})

test('chart mode lays the details column out as its own row', async () => {
  const plugin = loadChartPlugin(effectiveWindowStats())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    // v0.28.0: dialogs open directly in 图表 mode; v0.30.0 keeps the two-row
    // layout for BOTH views.
    assert.ok(
      findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-chart-layout'),
      'the default 图表 mode uses the explicit two-row layout',
    )
    const rows = findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-chart-layout-row')
    assert.equal(rows.length, 3, 'capacity+chart, then details, then the TPS trend')
    assert.ok(findElement(rows[0], (element) => (element.props?.className ?? '').split(' ').includes('dsh-tokenlens-capacity')), 'the top row starts with capacity')
    assert.ok(findElement(rows[0], (element) => (element.props?.className ?? '').split(' ').includes('dsh-tokenlens-stats')), 'the top row carries the daily chart')
    assert.ok(findElement(rows[1], (element) => element.props?.className === 'dsh-tokenlens-section dsh-tokenlens-details'), 'the second row is the details card')
    assert.ok(
      findElement(rows[2], (element) => element.props?.['data-speed-section'] === 'true'),
      'the third row is the output-speed trend, under 明细',
    )
    assert.ok(
      findAll(tree, (element) => element.props?.['data-donut-group'] !== undefined).length >= 1,
      'the details charts render donut share groups',
    )
    assert.ok(
      findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-donut-svg'),
      'the donut SVG renders',
    )
    assert.equal(
      findAll(tree, (element) => element.props?.['data-breakdown-chart'] !== undefined).length,
      findAll(tree, (element) => element.props?.['data-donut-group'] !== undefined).length,
      'one donut group per breakdown chart group',
    )
    // 数据 mode now uses the same two-row layout (v0.30.0), just with tables.
    tree = switchToDataView(plugin, tree)
    const dataLayout = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-chart-layout')
    assert.ok(dataLayout, '数据 mode keeps the explicit two-row layout')
    assert.equal(
      findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-dialog-grid'),
      undefined,
      'the old three-column grid is gone',
    )
    const dataRows = findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-chart-layout-row')
    assert.equal(dataRows.length, 3, 'capacity+summary, details, then the TPS trend')
    assert.ok(findElement(dataRows[1], (element) => (element.props?.className ?? '').includes('dsh-tokenlens-details')), 'the data details card is the full-width second row')
    assert.ok(
      findElement(dataRows[2], (element) => element.props?.['data-speed-section'] === 'true'),
      '数据 mode carries the TPS trend too',
    )
    assert.equal(findElement(tree, (element) => element.props?.['data-donut-group'] !== undefined), undefined, 'no donut groups in 数据 mode')
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(source, /\.dsh-tokenlens-chart-layout-row>\.dsh-tokenlens-details\{[^}]*flex:1 1 100%/, 'the details row is full width')
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// 明细 donut charts + ranked legends (v0.27.0).
// ---------------------------------------------------------------------------

/** Stats whose three 明细 groups have known, easily asserted proportions. */
function donutStatsFixture() {
  return statsFixture({
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        today: bucket({ total: 0 }),
        last30Days: bucket({ total: 80000000 }),
        allTime: bucket({ total: 80000000 }),
        harnesses: {
          dsh: { today: null, last30Days: bucket({ total: 60000000 }), allTime: bucket({ total: 60000000 }) },
          zcode: { today: null, last30Days: bucket({ total: 20000000 }), allTime: bucket({ total: 20000000 }) },
        },
      },
      {
        providerId: 'commandcode',
        label: 'Command Code',
        today: bucket({ total: 0 }),
        last30Days: bucket({ total: 20000000 }),
        allTime: bucket({ total: 20000000 }),
        harnesses: {},
      },
    ],
    models: [
      {
        key: 'opencode-go/model-a',
        providerId: 'opencode-go',
        modelId: 'model-a',
        today: null,
        last30Days: bucket({ total: 75000000 }),
        allTime: bucket({ total: 75000000 }),
      },
      {
        key: 'opencode-go/model-b',
        providerId: 'opencode-go',
        modelId: 'model-b',
        today: null,
        last30Days: bucket({ total: 25000000 }),
        allTime: bucket({ total: 25000000 }),
      },
    ],
    zcode: null,
  })
}

/** Every donut group of the rendered chart-mode details. */
function donutGroupsOf(tree) {
  return findAll(tree, (element) => element.props?.['data-donut-group'] !== undefined)
}

/** One donut group by its key (`harness-chart` / `provider-chart` / `model-chart`). */
function donutGroupOf(tree, key) {
  return findElement(tree, (element) => element.props?.['data-donut-group'] === key)
}

/** The text of every legend cell of one donut group (title tooltips excluded). */
function legendCellsOf(group, className) {
  return findAll(group, (element) => element.props?.className === className).map((element) =>
    // v1.7.14: a cell may contain element children (the provider chip), so walk
    // the tree instead of String()-ing each child.
    collectText(element.children ?? []).join(''),
  )
}

test('the 明细 donuts render proportional segments, centre totals and ranked legends', async () => {
  const circumference = 2 * Math.PI * 38
  const plugin = loadChartPlugin(donutStatsFixture())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)

    const groups = donutGroupsOf(tree)
    assert.deepEqual(
      groups.map((group) => group.props['data-donut-group']),
      ['harness-chart', 'provider-chart', 'model-chart'],
      'all three groups render donuts',
    )
    // Each group has exactly one donut SVG and one segment per ranked row.
    for (const group of groups) {
      assert.equal(
        findAll(group, (element) => element.props?.className === 'dsh-tokenlens-donut-svg').length,
        1,
        'one donut SVG per group',
      )
      assert.equal(
        findAll(group, (element) => element.props?.['data-donut-segment'] !== undefined).length,
        2,
        'one ring segment per row',
      )
    }

    // Centre totals use the precise 3-decimal formatter.
    assert.equal(textOf(donutGroupOf(tree, 'harness-chart')), textOf(donutGroupOf(tree, 'harness-chart')))
    assert.equal(
      textOf(findElement(donutGroupOf(tree, 'harness-chart'), (element) => element.props?.['data-donut-total'] !== undefined)),
      '80.000M',
      'harness centre total',
    )
    assert.equal(
      textOf(findElement(donutGroupOf(tree, 'provider-chart'), (element) => element.props?.['data-donut-total'] !== undefined)),
      '100.000M',
      'provider centre total',
    )
    assert.equal(
      textOf(findElement(donutGroupOf(tree, 'model-chart'), (element) => element.props?.['data-donut-total'] !== undefined)),
      '100.000M',
      'model centre total',
    )

    // Segments are proportional (dash length = circumference * share) and use
    // the fixed palette.
    const harnessSegments = findAll(
      donutGroupOf(tree, 'harness-chart'),
      (element) => element.props?.['data-donut-segment'] !== undefined,
    )
    const dashLength = (segment) => Number.parseFloat(String(segment.props['stroke-dasharray']).split(' ')[0])
    assert.ok(Math.abs(dashLength(harnessSegments[0]) - circumference * 0.75) < 0.01, 'first segment is 75% of the ring')
    assert.ok(Math.abs(dashLength(harnessSegments[1]) - circumference * 0.25) < 0.01, 'second segment is 25% of the ring')
    assert.equal(harnessSegments[0].props['data-donut-ratio'], '0.7500')
    assert.equal(harnessSegments[0].props.stroke, '#22c55e', 'fixed palette colour #1')
    assert.equal(harnessSegments[1].props.stroke, '#3b82f6', 'fixed palette colour #2')
    assert.equal(harnessSegments[0].props['stroke-width'], 10, 'segments form a ring stroke')

    // Ranked legend beside the donut: label (with title tooltip), 1-decimal
    // percentage and precise value, colours matching the segments.
    const harnessGroup = donutGroupOf(tree, 'harness-chart')
    assert.deepEqual(legendCellsOf(harnessGroup, 'dsh-tokenlens-donut-legend-label'), ['DSH', 'ZCode'], 'ranked by value')
    assert.deepEqual(legendCellsOf(harnessGroup, 'dsh-tokenlens-donut-legend-percent'), ['75.0%', '25.0%'])
    assert.deepEqual(legendCellsOf(harnessGroup, 'dsh-tokenlens-donut-legend-value'), ['60.000M', '20.000M'])
    assert.equal(
      findAll(harnessGroup, (element) => element.props?.className === 'dsh-tokenlens-donut-legend-label')[0].props.title,
      'DSH',
      'the truncated label keeps a full title tooltip',
    )
    assert.deepEqual(
      findAll(harnessGroup, (element) => element.props?.className === 'dsh-tokenlens-donut-dot').map(
        (dot) => dot.props.style.backgroundColor,
      ),
      ['#22c55e', '#3b82f6'],
      'legend dots share the segment palette',
    )

    const providerGroup = donutGroupOf(tree, 'provider-chart')
    assert.deepEqual(legendCellsOf(providerGroup, 'dsh-tokenlens-donut-legend-label'), ['OpenCode', 'Command Code'])
    assert.deepEqual(legendCellsOf(providerGroup, 'dsh-tokenlens-donut-legend-percent'), ['80.0%', '20.0%'])
    assert.deepEqual(legendCellsOf(providerGroup, 'dsh-tokenlens-donut-legend-value'), ['80.000M', '20.000M'])
    const modelGroup = donutGroupOf(tree, 'model-chart')
    // v1.7.14: each model row is prefixed with its provider, so two rows sharing
    // a model id are tellable apart. The chip is a separate node, so assert the
    // chip and the model name separately rather than the concatenation.
    assert.deepEqual(
      findAll(modelGroup, (element) => element.props?.['data-breakdown-provider'] !== undefined).map(
        (element) => element.props['data-breakdown-provider'],
      ),
      ['OC', 'OC'],
      'every model row carries its provider code',
    )
    assert.deepEqual(
      findAll(modelGroup, (element) => element.props?.className === 'dsh-tokenlens-donut-legend-label').map((element) =>
        collectText(element.children ?? []).filter((text) => text !== '(OC)').join(''),
      ),
      ['model-a', 'model-b'],
      'the model name still follows the chip',
    )
    assert.equal(
      findAll(modelGroup, (element) => element.props?.className === 'dsh-tokenlens-donut-legend-label')[0].props.title,
      'OpenCode · model-a',
      'the tooltip spells out provider + model',
    )
    assert.deepEqual(legendCellsOf(modelGroup, 'dsh-tokenlens-donut-legend-percent'), ['75.0%', '25.0%'])
    assert.deepEqual(legendCellsOf(modelGroup, 'dsh-tokenlens-donut-legend-value'), ['75.000M', '25.000M'])

    // No leftover vertical mini bars, and the three groups sit in one row.
    assert.equal(findAll(tree, (element) => element.props?.['data-mini-bar'] !== undefined).length, 0)
    const grid = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-details-charts-grid')
    assert.ok(grid, 'the donut groups share the full-width details grid')
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.doesNotMatch(source, /\.dsh-tokenlens-mini-bar/, 'the old mini-bar styles are gone')
    assert.match(
      source,
      /\.dsh-tokenlens-details-charts-grid>\.dsh-tokenlens-chart-group,\.dsh-tokenlens-details-charts>\.dsh-tokenlens-chart-group\{flex:1 1 260px/,
      'groups share the row at flex 1 1 260px',
    )
    assert.match(source, /\.dsh-tokenlens-donut-legend-label\{[^}]*text-overflow:ellipsis/, 'long legend labels truncate')
    // v1.7.20: the ring and its legend must stay side by side at every column
    // width, so the pair never wraps and the legend's basis never exceeds the
    // space left beside a 96px ring.
    assert.match(
      source,
      /\.dsh-tokenlens-donut-wrap\{[^}]*flex-wrap:nowrap/,
      'the donut+legend pair never wraps',
    )
    assert.match(
      source,
      /\.dsh-tokenlens-donut-legend\{[^}]*flex:1 1 0/,
      'the legend shares the row instead of demanding 150px',
    )
    assert.match(source, /@media \(max-width:680px\)\{\.dsh-tokenlens-donut-wrap/, 'the narrow layout collapses to one column')
  } finally {
    plugin.dispose()
  }
})

test('single-row donuts draw a full ring and empty groups are omitted', async () => {
  const circumference = 2 * Math.PI * 38
  const stats = statsFixture({
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        today: bucket({ total: 0 }),
        last30Days: bucket({ total: 50000000 }),
        allTime: bucket({ total: 50000000 }),
        harnesses: {
          dsh: { today: null, last30Days: bucket({ total: 50000000 }), allTime: bucket({ total: 50000000 }) },
        },
      },
    ],
    models: [],
    zcode: null,
  })
  const plugin = loadChartPlugin(stats)
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    assert.deepEqual(
      donutGroupsOf(tree).map((group) => group.props['data-donut-group']),
      ['harness-chart', 'provider-chart'],
      'the empty model group is omitted',
    )
    for (const group of donutGroupsOf(tree)) {
      const segments = findAll(group, (element) => element.props?.['data-donut-segment'] !== undefined)
      assert.equal(segments.length, 1, 'a single row renders one segment')
      assert.ok(
        Math.abs(Number.parseFloat(String(segments[0].props['stroke-dasharray']).split(' ')[0]) - circumference) < 0.01,
        'a 100% row draws the full ring',
      )
      assert.equal(segments[0].props['data-donut-ratio'], '1.0000')
      assert.deepEqual(legendCellsOf(group, 'dsh-tokenlens-donut-legend-percent'), ['100.0%'])
    }
    // An empty stats payload renders the readable hint instead of empty donuts.
    const emptyPlugin = loadChartPlugin(
      statsFixture({
        today: bucket(),
        last30Days: bucket(),
        allTime: bucket(),
        providers: [],
        harnesses: [],
        models: [],
        daily: [],
        zcode: null,
      }),
    )
    try {
      let emptyTree = await settleDialog(emptyPlugin, 'opencode-go')
      statsViewOptionOf(emptyTree, 'chart').props.onClick()
      emptyTree = renderDialog(emptyPlugin)
      assert.equal(donutGroupsOf(emptyTree).length, 0, 'no donut group without data')
      assert.match(textOf(emptyTree), /没有 Token 使用记录|暂无/, 'the empty hint stays readable')
    } finally {
      emptyPlugin.dispose()
    }
  } finally {
    plugin.dispose()
  }
})

test('chart-mode top models keep every model a data-mode table would show', async () => {
  const plugin = loadChartPlugin(statsFixture())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    const text = textOf(tree)
    assert.match(text, /deepseek-v4\.1-flash/, 'the first top model stays visible')
    assert.match(text, /Kimi-K3/, 'a model from another provider stays visible too')
  } finally {
    plugin.dispose()
  }
})

test('the chart summary adds today and the active window stats', async () => {
  const plugin = loadChartPlugin(effectiveWindowStats())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    const summary = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-chart-summary')
    assert.ok(summary, 'the chart summary renders')
    const summaryText = textOf(summary)
    assert.match(summaryText, /今日 11\.000M/, 'provider scope shows today tokens')
    assert.match(summaryText, /最近12天 120\.000M/, 'provider scope shows the subscribed effective window')
    assert.match(summaryText, /合计/, 'the series total stays')
    assert.doesNotMatch(summaryText, /峰值/, 'the peak is gone (v1.33.9)')
    // All-harness scope uses the fixed 30-day window.
    scopeTabOf(tree, 'all').props.onClick()
    tree = renderDialog(plugin)
    const allSummary = textOf(findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-chart-summary'))
    assert.match(allSummary, /最近30天 7\.983B/, 'all-harness scope keeps the 30-day window')
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// Management tabs + 插件设置 defaults (v0.29.0).
// ---------------------------------------------------------------------------

test('the management page splits into 供应商配置 and 插件设置 tabs', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleManagement(plugin)
    assert.deepEqual(
      findAll(tree, (element) => element.props?.['data-manage-tab'] !== undefined).map(
        (option) => option.props['data-manage-tab'],
      ),
      ['providers', 'settings', 'intelligence'],
      'the three management tabs render in order (v1.15.0)',
    )
    assert.equal(manageTabOf(tree, 'providers').props['data-active'], 'true', '供应商配置 is the default tab')
    assert.equal(manageTabOf(tree, 'settings').props['data-active'], 'false')
    assert.ok(providerCardsOf(tree).length > 0, 'the provider list lives on the first tab')
    assert.equal(
      findElement(tree, (element) => element.props?.['data-settings-panel'] === 'true'),
      undefined,
      'the settings panel is not on the provider tab',
    )

    // Switching tabs re-renders the same modal body synchronously.
    const settingsTree = await switchManageTab(plugin, tree, 'settings')
    assert.equal(manageTabOf(settingsTree, 'settings').props['data-active'], 'true')
    assert.equal(manageTabOf(settingsTree, 'providers').props['data-active'], 'false')
    assert.ok(
      findElement(settingsTree, (element) => element.props?.['data-settings-panel'] === 'true'),
      'the 插件设置 panel renders',
    )
    assert.equal(providerCardsOf(settingsTree).length, 0, 'provider cards stay on 供应商配置')
    // v1.15.0: the AI settings are their own tab, not part of 插件设置.
    assert.equal(
      findElement(settingsTree, (element) => element.props?.['data-intel-settings'] === 'true'),
      undefined,
      'the 模型能力监测 block is not on the settings tab',
    )
    const intelTree = switchManageTab(plugin, settingsTree, 'intelligence')
    assert.equal(manageTabOf(intelTree, 'intelligence').props['data-active'], 'true')
    assert.ok(
      findElement(intelTree, (element) => element.props?.['data-intel-panel'] === 'true'),
      'the 模型能力监测 panel renders on its own tab',
    )
    assert.equal(
      findElement(intelTree, (element) => element.props?.['data-settings-panel'] === 'true'),
      undefined,
      'the plugin settings panel is not shown there',
    )
    for (const field of ['labelStyle', 'defaultView', 'defaultScope', 'detailsExpanded']) {
      assert.ok(settingsRowOf(settingsTree, field), `the ${field} settings row renders`)
    }
    assert.ok(manageTabOf(settingsTree, 'providers'), 'the first tab stays reachable')
    const providersAgain = await switchManageTab(plugin, settingsTree, 'providers')
    assert.ok(providerCardsOf(providersAgain).length > 0, 'switching back restores the provider list')

    // Leaving and reopening the management page resets to 供应商配置.
    backButtonOf(providersAgain).props.onClick()
    const usage = renderDialog(plugin)
    manageButtonOf(usage).props.onClick()
    await settle()
    const reopened = renderDialog(plugin)
    assert.equal(manageTabOf(reopened, 'providers').props['data-active'], 'true', '管理 reopens on 供应商配置')
  } finally {
    plugin.dispose()
  }
})

test('插件设置 shows the current values and saves the FULL settings on every change', async () => {
  let settings = {
    labelStyle: 'short',
    defaultView: 'chart',
    defaultScope: 'provider',
    detailsExpanded: 'auto',
    detailsWindow: 'last7Days',
  }
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture({ settings })
    if (payload.action === 'settingsUpdate') {
      settings = { ...settings, ...payload.settings }
      return providersFixture({ settings })
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleSettingsTab(plugin)
    for (const [field, value] of [
      ['labelStyle', 'short'],
      ['defaultView', 'chart'],
      ['defaultScope', 'provider'],
      ['detailsExpanded', 'auto'],
    ]) {
      assert.ok(settingsRowOf(tree, field), `${field} row exists`)
      assert.equal(
        settingOptionOf(tree, field, value).props['data-active'],
        'true',
        `${field} shows its persisted value`,
      )
    }

    // Every change sends the FULL six-field settings object (v1.2.1 adds the
    // persisted 明细 donut window; v1.3.1 the default-on update check).
    settingOptionOf(tree, 'defaultView', 'data').props.onClick()
    await settle()
    assert.deepEqual(lastCallWith(plugin, 'settingsUpdate'), {
      action: 'settingsUpdate',
      settings: {
        labelStyle: 'short',
        defaultView: 'data',
        defaultScope: 'provider',
        detailsExpanded: 'auto',
        detailsWindow: 'last7Days',
        updateCheck: true,
      },
    })
    tree = renderDialog(plugin)
    assert.equal(settingOptionOf(tree, 'defaultView', 'data').props['data-active'], 'true', 'the answered value is adopted')

    settingOptionOf(tree, 'defaultScope', 'all').props.onClick()
    await settle()
    assert.deepEqual(lastCallWith(plugin, 'settingsUpdate'), {
      action: 'settingsUpdate',
      settings: {
        labelStyle: 'short',
        defaultView: 'data',
        defaultScope: 'all',
        detailsExpanded: 'auto',
        detailsWindow: 'last7Days',
        updateCheck: true,
      },
    })

    settingOptionOf(tree, 'detailsExpanded', 'collapsed').props.onClick()
    await settle()
    assert.deepEqual(lastCallWith(plugin, 'settingsUpdate'), {
      action: 'settingsUpdate',
      settings: {
        labelStyle: 'short',
        defaultView: 'data',
        defaultScope: 'all',
        detailsExpanded: 'collapsed',
        detailsWindow: 'last7Days',
        updateCheck: true,
      },
    })

    settingOptionOf(tree, 'labelStyle', 'full').props.onClick()
    await settle()
    assert.deepEqual(lastCallWith(plugin, 'settingsUpdate'), {
      action: 'settingsUpdate',
      settings: {
        labelStyle: 'full',
        defaultView: 'data',
        defaultScope: 'all',
        detailsExpanded: 'collapsed',
        detailsWindow: 'last7Days',
        updateCheck: true,
      },
    })
    assert.equal(
      plugin.calls.filter((call) => call.payload.action === 'settingsUpdate').length,
      4,
      'each selector change saves once',
    )

    // Back in the usage dialog the new defaults apply: 数据 view, all scope and
    // collapsed details.
    tree = renderDialog(plugin)
    backButtonOf(tree).props.onClick()
    tree = renderDialog(plugin)
    assert.equal(statsViewOptionOf(tree, 'data').props['data-active'], 'true', 'defaultView=data applies on return')
    assert.equal(tokenCardsOfTree(tree).length, 3, 'the 数据 cards render')
    assert.equal(scopeTabOf(tree, 'all').props['data-active'], 'true', 'defaultScope=all applies')
    assert.equal(
      findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-models'),
      undefined,
      'detailsExpanded=collapsed hides the detail blocks',
    )
    // Reopening keeps the persisted defaults.
    findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-close').props.onClick()
    clickChip(plugin, 'opencode-go')
    await settle()
    tree = renderDialog(plugin)
    assert.equal(statsViewOptionOf(tree, 'data').props['data-active'], 'true', 'the 数据 default survives reopening')
  } finally {
    plugin.dispose()
  }
})

test('插件设置 renders settingsUpdate errors and 恢复默认设置 sends the defaults', async () => {
  let fail = true
  let settings = {
    labelStyle: 'short',
    defaultView: 'chart',
    defaultScope: 'provider',
    detailsExpanded: 'auto',
    detailsWindow: 'last7Days',
  }
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return providersFixture({ settings })
    if (payload.action === 'settingsUpdate') {
      if (fail) {
        return {
          __httpStatus: 500,
          __body: {
            ok: false,
            error: {
              code: 'unsupported-provider',
              message: 'settings.defaultView must be one of chart, data',
              retryable: false,
            },
          },
        }
      }
      settings = { ...settings, ...payload.settings }
      return providersFixture({ settings })
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleSettingsTab(plugin)
    settingOptionOf(tree, 'defaultView', 'data').props.onClick()
    await settle()
    tree = renderDialog(plugin)
    const error = findElement(tree, (element) => element.props?.['data-settings-error'] === 'true')
    assert.ok(error, 'the inline error banner renders')
    assert.match(textOf(error), /当前模型供应商不受用量插件支持/, 'the localized error is shown')
    assert.match(textOf(error), /settings.defaultView must be one of/, 'the Host message is shown')
    assert.equal(settingOptionOf(tree, 'defaultView', 'chart').props['data-active'], 'true', 'the failed change is not adopted')
    assert.equal(settingOptionOf(tree, 'defaultView', 'data').props.disabled, false, 'the selector is usable for a retry')

    // 「恢复默认设置」 sends the full Host defaults in one payload (v1.2.1: the
    // persisted 明细 window is part of the defaults; v1.3.1: update check on).
    fail = false
    findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-settings-reset').props.onClick()
    await settle()
    assert.deepEqual(lastCallWith(plugin, 'settingsUpdate'), {
      action: 'settingsUpdate',
      settings: {
        labelStyle: 'full',
        defaultView: 'chart',
        defaultScope: 'provider',
        detailsExpanded: 'auto',
        detailsWindow: 'total',
        updateCheck: true,
      },
    })
    tree = renderDialog(plugin)
    assert.equal(settingOptionOf(tree, 'labelStyle', 'full').props['data-active'], 'true', 'the defaults are adopted')
    assert.equal(settingOptionOf(tree, 'defaultView', 'chart').props['data-active'], 'true')
    assert.equal(
      findElement(tree, (element) => element.props?.['data-settings-error'] === 'true'),
      undefined,
      'a successful save clears the error banner',
    )
    assert.match(textOf(tree), /配置文件：/, 'the store path is shown in 插件设置')
  } finally {
    plugin.dispose()
  }
})

test('the 模型能力监测 tab saves the AA key and the official target (v1.32.0)', async () => {
  let intel = {
    aaConfigured: false,
    aaKeyRef: 'AA_API_KEY',
    baseline: { available: false, indexVersion: '', stale: true, error: null },
    official: { enabled: false, configured: false, baseURL: '', modelId: '', hasKey: false, runnable: false, last: null },
  }
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') return { ...providersFixture(), intelligence: intel }
    if (payload.action === 'intelligenceUpdate') {
      const patch = payload.intelligence ?? {}
      intel = {
        ...intel,
        aaConfigured: patch.aaApiKey === null ? false : patch.aaApiKey !== undefined ? true : intel.aaConfigured,
        official: { ...intel.official, ...(patch.official ?? {}), configured: true, runnable: true },
      }
      return { ...providersFixture(), intelligence: intel }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleIntelligenceTab(plugin)
    assert.ok(findElement(tree, (element) => element.props?.['data-intel-panel'] === 'true'), 'the panel renders')
    assert.ok(findElement(tree, (element) => element.props?.['data-intel-settings'] === 'true'), 'the block renders')
    // The AA baseline keeps its own section with a write-only key.
    assert.ok(findElement(tree, (element) => element.props?.['data-intel-section'] === 'aa'), 'the baseline section renders')
    assert.ok(findElement(tree, (element) => element.props?.['data-intel-section'] === 'official'), 'the official section renders')
    assert.equal(
      findElement(tree, (element) => element.props?.['data-intel-section'] === 'probe'),
      undefined,
      'the removed canary-probe section no longer renders',
    )
    const keyInput = findElement(tree, (element) => element.props?.['data-intel-field'] === 'aaApiKey')
    assert.equal(keyInput.props.type, 'password', 'the AA key is write-only')
    assert.equal(keyInput.props.value, '', 'a saved key is never echoed back')
    // The official endpoint fields and its on/off switch still work.
    findElement(tree, (element) => element.props?.['data-intel-field'] === 'officialBaseURL').props.onChange({
      target: { value: 'https://api.deepseek.com/v1' },
    })
    tree = renderDialog(plugin)
    findElement(tree, (element) => element.props?.['data-intel-field'] === 'officialModelId').props.onChange({
      target: { value: 'deepseek-v4.1-flash' },
    })
    tree = renderDialog(plugin)
    findElement(tree, (element) => element.props?.['data-intel-save'] === 'true').props.onClick()
    await settle()
    const call = [...plugin.calls]
      .reverse()
      .map((entry) => entry.payload)
      .find((payload) => payload.action === 'intelligenceUpdate' && payload.intelligence?.official?.baseURL === 'https://api.deepseek.com/v1')
    assert.ok(call, 'the explicit save posts the official endpoint')
    assert.equal(call.intelligence.official.modelId, 'deepseek-v4.1-flash')
    assert.equal('probe' in call.intelligence, false, 'the probe payload is gone')
    tree = renderDialog(plugin)
    assert.match(textOf(tree), /已保存/)
  } finally {
    plugin.dispose()
  }
})

test('the dialog applies the configured default scope and details expansion', async () => {
  // collapsed details + all-harness scope, opening in 数据 so the tables render.
  const collapsedPlugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') {
      return providersFixture({
        settings: { labelStyle: 'short', defaultView: 'data', defaultScope: 'all', detailsExpanded: 'collapsed' },
      })
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(collapsedPlugin, 'opencode-go')
    assert.equal(statsViewOptionOf(tree, 'data').props['data-active'], 'true', 'defaultView=data applies')
    assert.equal(scopeTabOf(tree, 'all').props['data-active'], 'true', 'defaultScope=all applies')
    const toggle = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-details-toggle')
    assert.ok(toggle, 'the details toggle still renders')
    assert.equal(toggle.props['aria-expanded'], false, 'detailsExpanded=collapsed starts collapsed')
    assert.equal(
      detailsBlockOf(tree, 'models'),
      undefined,
      'the model details are hidden',
    )
    // The manual toggle still overrides the default for this dialog.
    toggle.props.onClick()
    tree = renderDialog(collapsedPlugin)
    assert.ok(
      detailsBlockOf(tree, 'models'),
      'the user can still expand the details manually',
    )
  } finally {
    collapsedPlugin.dispose()
  }

  // expanded details: the detail blocks start visible even on short viewports.
  const expandedPlugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') {
      return providersFixture({
        settings: { labelStyle: 'short', defaultView: 'data', defaultScope: 'provider', detailsExpanded: 'expanded' },
      })
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(expandedPlugin, 'opencode-go')
    assert.equal(
      findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-details-toggle').props['aria-expanded'],
      true,
      'detailsExpanded=expanded starts expanded',
    )
    assert.ok(
      detailsBlockOf(tree, 'models'),
      'the model details render by default',
    )
  } finally {
    expandedPlugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// 最近7天 window (v0.30.0).
// ---------------------------------------------------------------------------

/** Stats with the optional rolling 7-day buckets on every row the UI reads. */
function weeklyStatsFixture(overrides = {}) {
  const dshToday = bucket({ total: 6000000, messages: 60 })
  const dshWeek = bucket({ total: 40000000, messages: 400 })
  const dshMonth = bucket({ total: 150000000, messages: 1500 })
  const dshAll = bucket({ total: 400000000, messages: 4000 })
  const zcodeToday = bucket({ total: 4000000, messages: 40 })
  const zcodeWeek = bucket({ total: 30000000, messages: 300 })
  const zcodeMonth = bucket({ total: 50000000, messages: 500 })
  const zcodeAll = bucket({ total: 100000000, messages: 1000 })
  return statsFixture({
    today: bucket({ total: 15000000, messages: 150 }),
    last7Days: bucket({ total: 70000000, messages: 700 }),
    last30Days: bucket({ total: 200000000, messages: 2000 }),
    allTime: bucket({ total: 500000000, messages: 5000 }),
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        today: bucket({ total: 10000000, messages: 100 }),
        last7Days: bucket({ total: 70000000, messages: 700 }),
        last30Days: bucket({ total: 200000000, messages: 2000 }),
        allTime: bucket({ total: 500000000, messages: 5000 }),
        harnesses: {
          dsh: { today: dshToday, last7Days: dshWeek, last30Days: dshMonth, allTime: dshAll },
          zcode: { today: zcodeToday, last7Days: zcodeWeek, last30Days: zcodeMonth, allTime: zcodeAll },
        },
      },
      {
        providerId: 'commandcode',
        label: 'Command Code',
        today: bucket({ total: 5000000, messages: 50 }),
        last7Days: bucket({ total: 35000000, messages: 350 }),
        last30Days: bucket({ total: 120000000, messages: 1200 }),
        allTime: bucket({ total: 300000000, messages: 3000 }),
        harnesses: {},
      },
    ],
    harnesses: [
      { harnessId: 'dsh', label: 'DSH', today: dshToday, last7Days: dshWeek, last30Days: dshMonth, allTime: dshAll },
      { harnessId: 'zcode', label: 'ZCode', today: zcodeToday, last7Days: zcodeWeek, last30Days: zcodeMonth, allTime: zcodeAll },
    ],
    models: [
      {
        key: 'opencode-go/model-x',
        providerId: 'opencode-go',
        modelId: 'model-x',
        today: bucket({ total: 3000000 }),
        last7Days: bucket({ total: 20000000 }),
        last30Days: bucket({ total: 90000000 }),
        allTime: bucket({ total: 250000000 }),
      },
    ],
    daily: [],
    zcode: null,
    ...overrides,
  })
}

/** The rendered text of every token card, in order. */
function cardTextsOf(tree) {
  return findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-card').map((card) => textOf(card))
}

/** The header labels of one breakdown block (`harness` / `providers` / `models`). */
function breakdownHeaderOf(tree, className) {
  const block = findElement(tree, (element) =>
    (element.props?.className ?? '').split(' ').includes(className),
  )
  const head = findElement(block, (element) => (element.props?.className ?? '').split(' ').includes('dsh-tokenlens-breakdown-head'))
  return head === undefined ? '' : textOf(head)
}

test('数据 mode shows 今日 / 最近7天 / 最近X天 / 总计 cards and table columns', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: weeklyStatsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDataDialog(plugin, 'opencode-go')
    const cards = cardTextsOf(tree)
    assert.equal(cards.length, 4, 'the 7-day card joins today / second window / total')
    assert.match(cards[0], /今日10\.000M/, 'today card keeps 3-decimal formatting')
    assert.match(cards[1], /最近7天70\.000M/, 'the 7-day card reads the provider 7-day bucket')
    assert.match(cards[1], /700/, 'the 7-day card shows its request count')
    assert.match(cards[2], /最近30天200\.000M/, 'the second card keeps the 30-day window')
    assert.match(cards[3], /总计500\.000M/)
    assert.deepEqual(
      detailsRowCellsOf(tree, 'DSH'),
      [['今日', '6.000M'], ['最近7天', '40.000M'], ['最近30天', '150.000M'], ['总计', '400.000M']],
      'harness cells include 7 days',
    )
    assert.deepEqual(
      detailsRowCellsOf(tree, 'ZCode'),
      [['今日', '4.000M'], ['最近7天', '30.000M'], ['最近30天', '50.000M'], ['总计', '100.000M']],
    )
    assert.deepEqual(
      detailsRowCellsOf(tree, 'OpenCode'),
      [['今日', '10.000M'], ['最近7天', '70.000M'], ['最近30天', '200.000M'], ['总计', '500.000M']],
      'provider rows include 7 days',
    )
    assert.deepEqual(
      detailsRowCellsOf(tree, 'Command Code'),
      [['今日', '5.000M'], ['最近7天', '35.000M'], ['最近30天', '120.000M'], ['总计', '300.000M']],
    )
    assert.deepEqual(
      detailsRowCellsOf(tree, 'model-x'),
      [['今日', '3.000M'], ['最近7天', '20.000M'], ['最近30天', '90.000M'], ['总计', '250.000M']],
      'model cells include 7 days',
    )

    // All-harness scope: the cards use the stats-level buckets and the model
    // table becomes 最近7天 / 最近30天 / 总计.
    scopeTabOf(tree, 'all').props.onClick()
    tree = renderDialog(plugin)
    const allCards = cardTextsOf(tree)
    assert.equal(allCards.length, 4)
    assert.match(allCards[0], /今日15\.000M/)
    assert.match(allCards[1], /最近7天70\.000M/)
    assert.match(allCards[2], /最近30天200\.000M/)
    assert.match(allCards[3], /总计500\.000M/)
    assert.deepEqual(
      detailsRowCellsOf(tree, 'model-x'),
      [['最近7天', '20.000M'], ['最近30天', '90.000M'], ['总计', '250.000M']],
      'all-scope model cells include 7 days',
    )
    // en label parity.
    const enT = translatorOf(plugin.dictionaries['dsh-tokenlens'].en)
    const enTree = dialogOf(plugin).component({ sessionId: 'session-1', t: enT })
    assert.match(textOf(enTree), /Last 7 days/, 'the en label is Last 7 days')
    assert.match(textOf(enTree), /Last 30 days/)
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// Data-mode 明细: one row of three compact columns (v0.30.1).
// ---------------------------------------------------------------------------

test('数据 mode 明细 stacks three full-width breakdown blocks vertically', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: weeklyStatsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    // v0.30.0 layout: ONE columns wrapper with three full-width blocks.
    const wrapper = findElement(tree, (element) => element.props?.['data-details-columns'] === 'true')
    assert.ok(wrapper, 'the 明细 card has one columns wrapper')
    assert.equal(wrapper.children.length, 3, 'the columns wrapper holds exactly three blocks')
    const blocks = findAll(tree, (element) => element.props?.['data-details-block'] !== undefined)
    assert.deepEqual(
      blocks.map((block) => block.props['data-details-block']),
      ['harness', 'providers', 'models'],
      'the three groups stack vertically in order',
    )
    assert.equal(
      findAll(tree, (element) => (element.props?.className ?? '') === 'dsh-tokenlens-details-columns').length,
      1,
      'the one-row three-column wrapper is present',
    )
    assert.deepEqual(wrapper.props.style?.gridTemplateColumns, 'minmax(320px,1fr) minmax(0,1.15fr) minmax(0,1.35fr)', 'the wrapper uses the deterministic three-column grid')
    assert.equal(
      findAll(tree, (element) => element.props?.['data-details-column'] !== undefined).length,
      0,
      'no column containers remain',
    )
    // Each block owns its icon/title head and exactly one full-width table.
    const titles = blocks.map((block) => {
      const head = findElement(block, (element) => (element.props?.className ?? '').split(' ').includes('dsh-tokenlens-breakdown-head'))
      assert.ok(head, 'each block carries a group head')
      const tables = findAll(block, (element) => element.props?.['data-details-table'] === 'true')
      assert.equal(tables.length, 1, 'each block owns exactly one real table')
      assert.equal(tables[0].type, 'table')
      return textOf(head)
    })
    assert.deepEqual(titles, ['按 Harness', 'DSH 按供应商', 'DSH Top 模型'])
    assert.equal(findAll(tree, (element) => element.props?.['data-details-table'] === 'true').length, 3)
    // Each table has exactly ONE window-label header row with full labels.
    assert.deepEqual(detailsWindowLabelTextsOf(tree, 'harness'), ['今日', '最近7天', '最近30天', '总计'])
    assert.deepEqual(detailsWindowLabelTextsOf(tree, 'providers'), ['今日', '最近7天', '最近30天', '总计'])
    assert.deepEqual(detailsWindowLabelTextsOf(tree, 'models'), ['今日', '最近7天', '最近30天', '总计'])
    for (const block of blocks) {
      const heads = findAll(block, (element) => element.props?.className === 'dsh-tokenlens-details-table-head')
      assert.equal(heads.length, 1, 'one label header row per block')
      const rows = findAll(block, (element) =>
        (element.props?.className ?? '').split(' ').includes('dsh-tokenlens-details-table-row'),
      )
      assert.ok(rows.length > 0, 'each block has data rows')
      for (const row of rows) {
        assert.equal(findAll(row, (element) => element.props?.['data-window-label'] !== undefined).length, 0, 'rows never repeat the window labels')
      }
    }
    // Rows carry only the four aligned values.
    const harnessRows = findAll(blocks[0], (element) => element.props?.['data-harness'] !== undefined)
    assert.equal(harnessRows.length, 2, 'the harness block lists DSH + ZCode')
    assert.deepEqual(windowValuesOf(harnessRows[0]), ['6.000M', '40.000M', '150.000M', '400.000M'])
    const providerRows = findAll(blocks[1], (element) =>
      (element.props?.className ?? '').split(' ').includes('dsh-tokenlens-details-table-row'),
    )
    assert.equal(providerRows.length, 2, 'the provider block lists both providers')
    assert.deepEqual(windowValuesOf(providerRows[0]), ['10.000M', '70.000M', '200.000M', '500.000M'])
    const modelRows = findAll(blocks[2], (element) =>
      (element.props?.className ?? '').split(' ').includes('dsh-tokenlens-model-row'),
    )
    assert.equal(modelRows.length, 1, 'the model block lists the top model')
    assert.deepEqual(windowValuesOf(modelRows[0]), ['3.000M', '20.000M', '90.000M', '250.000M'])
    // Request counts moved into the row tooltip instead of cluttering the row.
    const harnessNameCell = findElement(
      harnessRows[0],
      (element) => element.props?.className === 'dsh-tokenlens-details-table-name',
    )
    assert.match(String(harnessNameCell.props.title), /共 4,000 次请求/, 'the harness request count lives in the tooltip')
    assert.equal(harnessRows[0].type, 'tr', 'each item is ONE table row')
    assert.equal(harnessRows[0].props.className.includes('dsh-tokenlens-details-table-row'), true)
    assert.equal(harnessRows[0].children.length, 5, 'one row = name td + four value tds')
    const nameTd = harnessRows[0].children[0]
    assert.equal(nameTd.type, 'td')
    assert.equal(nameTd.props.colSpan, undefined, 'item rows never use a colspan name row')
    assert.deepEqual(
      harnessRows[0].children.slice(1).map((cell) => cell.props.className),
      ['dsh-tokenlens-details-table-cell', 'dsh-tokenlens-details-table-cell', 'dsh-tokenlens-details-table-cell', 'dsh-tokenlens-details-table-cell'],
    )
    assert.doesNotMatch(windowValuesOf(harnessRows[0]).join(''), /次请求/, 'the request count is not repeated inline')
    const nameSpan = findElement(harnessRows[0], (element) => element.props?.className === 'dsh-tokenlens-details-table-name')
    assert.match(nameSpan.props.title, /DSH/, 'the truncated name keeps a full-name tooltip')
    // en header labels use the short forms (Today / 7d / 30d / Total).
    const enT = translatorOf(plugin.dictionaries['dsh-tokenlens'].en)
    const enTree = dialogOf(plugin).component({ sessionId: 'session-1', t: enT })
    assert.deepEqual(detailsWindowLabelTextsOf(enTree, 'harness'), ['Today', 'Last 7 days', 'Last 30 days', 'All time'])
    // The old wide value cells and per-row labelled grids are gone.
    assert.equal(findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-breakdown-value').length, 0)
    assert.equal(findAll(tree, (element) => element.props?.className === 'dsh-tokenlens-model-value').length, 0)
    assert.equal(findAll(tree, (element) => element.props?.['data-window-cell'] !== undefined).length, 0)
    // Static layout rules: a simple vertical stack of full-width blocks; the
    // old three-column grid/wrapper is gone.
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(
      source,
      /\.dsh-tokenlens-details-stack\{display:flex;flex-direction:column;gap:10px;min-width:0\}/,
      'the columns wrapper is a vertical flex column',
    )
    assert.match(
      source,
      /\.dsh-tokenlens-details-block\{display:flex;flex-direction:column;gap:3px;min-width:0\}/,
      'each block stacks its head and table',
    )
    assert.match(
      source,
      /\.dsh-tokenlens-details-table\{width:100%;min-width:100%;table-layout:fixed;border-collapse:collapse/,
      'the tables use fixed HTML table layout so columns always align',
    )
    assert.match(source, /\.dsh-tokenlens-details-columns\{[^}]*display:grid[^}]*grid-template-columns:minmax\(0,1fr\)/, 'the columns wrapper is a grid')
    assert.match(source, /minmax\(320px,1fr\) minmax\(0,1\.15fr\) minmax\(0,1\.35fr\)/, 'the grid ratios are present')
    assert.match(source, /\.dsh-tokenlens-details-table \.dsh-tokenlens-details-table-col-window\{width:52px\}/, 'window columns are 52px')
    assert.match(
      source,
      /\.dsh-tokenlens-details-table-name-text\{[^}]*display:-webkit-box[^}]*line-clamp:2/,
      'long names clamp to two lines',
    )
    assert.match(source, /\.dsh-tokenlens-details-table td\.dsh-tokenlens-details-table-cell\{[^}]*text-align:right/, 'values are right-aligned')
    assert.match(source, /\.dsh-tokenlens-details-table-label\{[^}]*text-align:right/, 'the single header labels right-align over their values')
    assert.doesNotMatch(source, /dsh-tokenlens-details-table-name-row/, 'the dead name-row CSS is gone')
    assert.doesNotMatch(source, /dsh-tokenlens-details-table-value-row/, 'the dead value-row CSS is gone')
  } finally {
    plugin.dispose()
  }
})

test('collapsing 更多明细 keeps the harness block and hides the other two', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: weeklyStatsFixture() }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDataDialog(plugin, 'opencode-go')
    assert.equal(
      findAll(tree, (element) => element.props?.['data-details-block'] !== undefined).length,
      3,
      'expanded details show all three stacked blocks',
    )
    toggleStatsDetailsOf(tree).props.onClick()
    tree = renderDialog(plugin)
    assert.equal(toggleStatsDetailsOf(tree).props['aria-expanded'], false, 'the toggle reads collapsed')
    assert.deepEqual(
      findAll(tree, (element) => element.props?.['data-details-block'] !== undefined).map(
        (block) => block.props['data-details-block'],
      ),
      ['harness'],
      'only the 按 Harness block stays visible',
    )
    assert.ok(
      findElement(tree, (element) => element.props?.['data-harness'] === 'dsh'),
      'the harness rows remain readable when collapsed',
    )
    // Expanding restores all three blocks.
    toggleStatsDetailsOf(tree).props.onClick()
    tree = renderDialog(plugin)
    assert.equal(
      findAll(tree, (element) => element.props?.['data-details-block'] !== undefined).length,
      3,
      'expanding restores the three blocks',
    )
  } finally {
    plugin.dispose()
  }
})

test('chart-mode summary includes the 最近7天 item', async () => {
  const days = dayList(30)
  const plugin = loadChartPlugin(
    weeklyStatsFixture({ daily: days.map((day, index) => dailyEntry(day, index)) }),
  )
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    assert.equal(statsViewOptionOf(tree, 'chart').props['data-active'], 'true', 'chart mode is the default')
    const summary = findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-chart-summary')
    assert.ok(summary, 'the chart summary renders')
    const cells = findAll(summary, (element) => element.props?.['data-chart-summary'] !== undefined)
    assert.deepEqual(
      cells.map((cell) => cell.props['data-chart-summary']),
      ['today', 'week', 'window', 'total'],
      'the summary reads 今日 / 最近7天 / 当前窗口 / 合计 (the cache item only when there is cache data)',
    )
    assert.match(textOf(cells[0]), /今日 10\.000M/)
    assert.match(textOf(cells[1]), /最近7天 70\.000M/, 'the 7-day summary item uses the provider 7-day bucket')
    assert.match(textOf(cells[2]), /最近30天 200\.000M/)
    assert.match(textOf(cells[3]), /合计/)
    // en parity for the new summary item.
    const enT = translatorOf(plugin.dictionaries['dsh-tokenlens'].en)
    const enTree = dialogOf(plugin).component({ sessionId: 'session-1', t: enT })
    assert.match(textOf(enTree), /Last 7 days 70\.000M/, 'the en summary uses Last 7 days')
  } finally {
    plugin.dispose()
  }
})

test('old Host stats without last7Days keep three aligned value columns', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    assert.match(textOf(tree), /今日/)
    assert.doesNotMatch(textOf(tree), /最近7天/, 'no 7-day card/column without a last7Days bucket')
    assert.equal(cardTextsOf(tree).length, 3, 'the old three-card layout stays')
    // Old Host tables keep their three labelled windows in the single header row.
    const dshRow = detailsRowOf(tree, 'DSH')
    assert.ok(dshRow, 'the harness row renders')
    assert.equal(dshRow.type, 'tr', 'each item is ONE real table row')
    assert.equal(dshRow.children.length, 1 + 3, 'name td + three value tds')
    assert.equal(windowValuesOf(dshRow).length, 3, 'the old host rows keep three aligned values')
    const harnessColumn = detailsBlockOf(tree, 'harness')
    const ths = findAll(harnessColumn, (element) => element.type === 'th')
    assert.equal(ths.length, 1 + 3, 'spacer th + three window th labels')
    assert.equal(
      findAll(dshRow, (element) => element.type === 'td' && element.props?.['data-window-value'] !== undefined).length,
      3,
      'three aligned value tds on an old Host',
    )
    assert.deepEqual(detailsWindowLabelTextsOf(tree, 'harness'), ['今日', '最近30天', '总计'])
    assert.deepEqual(detailsWindowLabelsOf(tree, 'harness'), ['today', 'second', 'total'])
    assert.deepEqual(detailsRowCellsOf(tree, 'DSH'), [
      ['今日', '489.200M'],
      ['最近30天', '920.000M'],
      ['总计', '1.800B'],
    ])
    assert.deepEqual(detailsWindowLabelTextsOf(tree, 'models'), ['今日', '最近30天', '总计'])
    // Chart summary: no week cell on an old Host.
    const statsView = statsViewOptionOf(tree, 'chart')
    statsView.props.onClick()
    const chartTree = renderDialog(plugin)
    assert.equal(
      findElement(chartTree, (element) => element.props?.['data-chart-summary'] === 'week'),
      undefined,
      'the chart summary omits the week item',
    )
    assert.doesNotMatch(textOf(chartTree), /最近7天/)
  } finally {
    plugin.dispose()
  }
})

test('detail rows are real one-row HTML table rows with aligned th/td columns', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    // Three REAL <table> elements, one per 明细 column (v0.30.7/v0.30.8).
    const tables = findAll(tree, (element) => element.props?.['data-details-table'] === 'true')
    assert.equal(tables.length, 3, 'three real <table> elements render')
    for (const table of tables) {
      assert.equal(table.type, 'table', 'the container is a real table element')
      assert.ok(findElement(table, (element) => element.type === 'colgroup'), 'each table has a colgroup')
      const cols = findAll(table, (element) => element.type === 'col')
      const ths = findAll(table, (element) => element.type === 'th')
      const headLabels = ths.filter((th) => th.props['data-window-label'] !== undefined)
      assert.equal(cols.length, 1 + headLabels.length, 'one name col + one window col per window')
      assert.equal(cols[0].props.className, 'dsh-tokenlens-details-table-col-name', 'the first col is the auto name column')
      assert.equal(cols[1].props.className, 'dsh-tokenlens-details-table-col-window')
      assert.equal(cols[1].props.style.width, '52px', 'window columns are 52px wide')
      // thead: a spacer th + one label th per window
      const thead = findElement(table, (element) => element.type === 'thead')
      assert.ok(thead, 'each table has a thead')
      assert.equal(ths[0].props.className, 'dsh-tokenlens-details-table-spacer', 'the header starts with the spacer th')
      assert.equal(ths.length, 1 + headLabels.length, 'one th per column including the spacer')
      // Each item is ONE <tr>: name td + one value td per window.
      const tbodies = findAll(table, (element) => element.type === 'tbody')
      assert.equal(tbodies.length, 1, 'one tbody holds all rows')
      const itemRows = findAll(tbodies[0], (element) => element.type === 'tr' && element.props?.['data-details-row'] !== undefined)
      assert.ok(itemRows.length > 0, 'each table has data rows')
      for (const item of itemRows) {
        assert.ok((item.props?.className ?? '').split(' ').includes('dsh-tokenlens-details-table-row'), 'items are table rows')
        const tds = findAll(item, (element) => element.type === 'td')
        assert.equal(tds.length, 1 + headLabels.length, 'name td + one value td per window')
        assert.equal(tds[0].props.className, 'dsh-tokenlens-details-table-name', 'the first td is the name')
        assert.equal(tds[0].props.colSpan, undefined, 'item rows never use a colspan name row')
        assert.ok(typeof tds[0].props.title === 'string' && tds[0].props.title.length > 0, 'the name td keeps a tooltip')
        assert.deepEqual(
          tds.slice(1).map((td) => td.props.className),
          headLabels.map(() => 'dsh-tokenlens-details-table-cell'),
        )
        assert.deepEqual(
          tds.slice(1).map((td) => td.props['data-window-value']),
          headLabels.map((_, index) => String(index)),
        )
      }
    }
    // Notes/subheads (all-harness ZCode ownership rows) are single colspan rows.
    scopeTabOf(tree, 'all').props.onClick()
    const allTree = renderDialog(plugin)
    const noteRows = findAll(
      allTree,
      (element) => element.type === 'tr' && findElement(element, (cell) => cell.type === 'td'),
    )
    const noteCells = findAll(
      allTree,
      (element) =>
        element.type === 'td' && (element.props?.className ?? '').split(' ').includes('dsh-tokenlens-details-table-note'),
    )
    assert.ok(noteCells.length > 0, 'the ZCode notes render as table cells')
    for (const cell of noteCells) {
      assert.ok(cell.props.colSpan >= 2, 'a note row spans the whole table')
    }
    const subheads = noteCells.filter((cell) => (cell.props.className ?? '').includes('dsh-tokenlens-details-subhead'))
    assert.ok(subheads.length > 0, 'the unmapped subhead is a colspan row')
    assert.ok(noteRows.length >= noteCells.length, 'notes live in real table rows')
    // Static: fixed table layout + vertical stack blocks + 2-line name clamp.
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(source, /\.dsh-tokenlens-details-table\{width:100%;min-width:100%;table-layout:fixed;border-collapse:collapse/, 'fixed table layout + collapsed borders')
    assert.match(source, /\.dsh-tokenlens-details-table \.dsh-tokenlens-details-table-col-window\{width:52px\}/, 'window cols are fixed at 52px')
    assert.match(source, /\.dsh-tokenlens-details-stack\{display:flex;flex-direction:column;gap:10px;min-width:0\}/, 'the blocks stack vertically')
    assert.match(source, /\.dsh-tokenlens-details-block\{display:flex;flex-direction:column;gap:3px;min-width:0\}/, 'each block is a head + table column')
    assert.match(source, /\.dsh-tokenlens-details-columns\{[^}]*display:grid/, 'the columns wrapper CSS is present')
    assert.match(source, /minmax\(320px,1fr\) minmax\(0,1\.15fr\) minmax\(0,1\.35fr\)/, 'the grid ratios are present')
    assert.match(source, /line-clamp:2/, 'names clamp to two lines')
    assert.doesNotMatch(source, /dsh-tokenlens-details-table-name-row/, 'no dead name-row CSS')
    assert.doesNotMatch(source, /dsh-tokenlens-details-table-value-row/, 'no dead value-row CSS')
    assert.doesNotMatch(source, /\.dsh-tokenlens-details-table\{display:grid/, 'the grid emulation is gone')
    assert.doesNotMatch(source, /dsh-tokenlens-details-table-row\{display:contents/, 'the display:contents row override is gone')
  } finally {
    plugin.dispose()
  }
})

test('the name column has a header and the three columns have dividers', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDataDialog(plugin, 'opencode-go')
    const firstTable = findElement(tree, (element) => element.type === 'table')
    const nameTh = findElement(firstTable, (element) => (element.props?.className ?? '') === 'dsh-tokenlens-details-table-spacer')
    assert.ok(nameTh, 'the name column has a header cell')
    assert.equal(textOf(nameTh), 'Harness', 'the harness name column carries its header label')
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(source, /\.dsh-tokenlens-details-columns>\.dsh-tokenlens-details-block\+\.dsh-tokenlens-details-block\{[^}]*border-left:1px solid/, 'a divider separates the columns')
    assert.match(source, /\.dsh-tokenlens-details-columns>\.dsh-tokenlens-details-block\+\.dsh-tokenlens-details-block\{[^}]*padding-left:14px/, 'the divider keeps a gutter')
    assert.match(source, /statsNameColHarness: 'Harness'/, 'zh harness header exists')
    assert.match(source, /statsNameColProvider: '供应商'/, 'zh provider header exists')
    assert.match(source, /statsNameColModel: '模型'/, 'zh model header exists')
    assert.match(source, /statsNameColProvider: 'Provider'/, 'en provider header exists')
    assert.match(source, /statsNameColModel: 'Model'/, 'en model header exists')
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// Capacity card: local-token consumption + estimated quota per window (v0.30.13).
// ---------------------------------------------------------------------------

/** The visible text of one capacity-token line (title tooltips excluded). */
function capacityTokensTextOf(line) {
  return (line.children ?? []).map((child) => String(child)).join('')
}

/** One capacity-card local-token segment by window id (`rolling`/`weekly`/`monthly`). */
function capacityTokensOf(tree, windowId) {
  return findElement(tree, (element) => element.props?.['data-capacity-tokens'] === windowId)
}

/** One capacity window row by id. */
function capacityRowOf(tree, windowId) {
  return findElement(tree, (element) => element.props?.['data-window'] === windowId)
}

/** The reset/renewal line (`.dsh-tokenlens-row-foot`) of one capacity window row. */
function capacityRowFootOf(tree, windowId) {
  const row = capacityRowOf(tree, windowId)
  return row === undefined ? undefined : findElement(row, (element) => element.props?.className === 'dsh-tokenlens-row-foot')
}

/** Concatenated visible text of an element's children (title tooltips excluded). */
function visibleChildrenTextOf(node) {
  if (node === null || node === undefined) return ''
  return (node.children ?? [])
    .filter((child) => child !== null && child !== undefined)
    .map((child) => (typeof child === 'string' ? child : visibleChildrenTextOf(child)))
    .join('')
}

/** Snapshot for opencode-go whose window percentages are the given values. */
function capacitySnapshotFixture(percents = [10, 25, 50]) {
  const snapshot = snapshotFixture('opencode-go')
  snapshot.windows = {
    rolling: windowFixture(percents[0], 2.5),
    weekly: windowFixture(percents[1], 30),
    monthly: windowFixture(percents[2], 9 * 24),
  }
  return snapshot
}

/** Stats whose opencode-go provider row carries known local-window totals. */
function capacityStatsFixture() {
  const base = statsFixture()
  return {
    ...base,
    providers: [
      {
        ...base.providers[0],
        fiveHours: bucket({ total: 1000, messages: 10 }),
        last7Days: bucket({ total: 7000, messages: 70 }),
        last30Days: bucket({ total: 30000, messages: 300 }),
      },
      ...base.providers.slice(1),
    ],
  }
}

/**
 * A stats fixture whose open-design hour histograms are known, so the window
 * slicing can be asserted exactly. `hours` maps a local day -> 24 token slots.
 */
function anchoredWindowStats(providerId, day, hours, bucketTotals = {}) {
  const base = statsFixture()
  const provider = base.providers.find((row) => row.providerId === providerId) ?? base.providers[0]
  return {
    ...base,
    providers: [
      {
        ...provider,
        providerId,
        fiveHours: bucket({ total: bucketTotals.fiveHours ?? 999_999 }),
        last7Days: bucket({ total: bucketTotals.last7Days ?? 888_888 }),
        last30Days: bucket({ total: bucketTotals.last30Days ?? 777_777 }),
      },
      ...base.providers.filter((row) => row.providerId !== providerId),
    ],
    daily: [{ day, total: { total: hours.reduce((sum, n) => sum + n, 0), messages: hours.length }, providers: { [providerId]: { total: hours.reduce((sum, n) => sum + n, 0), messages: hours.length, hours } } }],
  }
}

test('a reset open-design window stops reporting the previous window consumption (v1.5.2)', async () => {
  // Regression: the dialog sliced "the last 5 hours" / "the last 7 days" from the
  // local counters instead of the Design Plan window's own bounds. After a reset
  // the OLD consumption was still summed, so 已消耗 stayed high and the
  // estimated quota jumped (measured: 96.4% -> 7.3% made it 766M -> 10.1B).
  const day = '2026-11-02'
  // Local hour slots 13..17 belong to the OLD window; 20..21 to the NEW one.
  const hours = new Array(24).fill(0)
  hours[13] = 100_000
  hours[14] = 200_000
  hours[20] = 7_000
  hours[21] = 3_000
  // The reset window starts at 20:00 local and ends 25:00 (01:00 next day).
  const startedAt = new Date(2026, 10, 2, 20, 0, 0).toISOString()
  const resetsAt = new Date(2026, 10, 3, 1, 0, 0).toISOString()
  const snapshot = snapshotFixture('open-design')
  snapshot.windows = {
    rolling: {
      ...windowFixture(7.3, 4.5),
      startedAt,
      resetsAt,
      remainingMs: Date.parse(resetsAt) - Date.now(),
    },
    weekly: windowFixture(35, 48),
    monthly: null,
  }

  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'providers') return providersFixture()
    if (payload.action === 'stats') return { ok: true, stats: anchoredWindowStats('open-design', day, hours) }
    return { ok: true, snapshot }
  })
  try {
    const tree = await settleDialog(plugin, 'open-design')
    const segment = capacityTokensOf(tree, 'rolling')
    assert.ok(segment, 'the rolling row renders the local-token segment')
    // 7_000 + 3_000 = 10_000 tokens inside the new window; the 300_000 from the
    // previous window must NOT be counted.
    assert.equal(
      capacityTokensTextOf(segment),
      ' · 已消耗 10.000K · 预计可消耗 136.986K',
      `stale consumption leaked into the reset window: ${capacityTokensTextOf(segment)}`,
    )
  } finally {
    plugin.dispose()
  }
})

test('a weekly window that resets mid-period also re-slices from its own start (v1.5.2)', async () => {
  // Same family of bug: the weekly row used `last7Days`, which is a trailing
  // calendar slice, not the anchored 7-day window.
  const monday = '2026-11-02'
  const hours = new Array(24).fill(0)
  hours[0] = 50_000
  hours[23] = 5_000
  const snapshot = snapshotFixture('open-design')
  snapshot.windows = {
    rolling: windowFixture(7, 4.5),
    // The window starts at 06:00 local, so only slots 6..22 are inside it.
    weekly: {
      ...windowFixture(20, 48),
      startedAt: new Date(2026, 10, 2, 6, 0, 0).toISOString(),
      resetsAt: new Date(2026, 10, 9, 6, 0, 0).toISOString(),
    },
    monthly: null,
  }
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'providers') return providersFixture()
    if (payload.action === 'stats') return { ok: true, stats: anchoredWindowStats('open-design', monday, hours) }
    return { ok: true, snapshot }
  })
  try {
    const tree = await settleDialog(plugin, 'open-design')
    const segment = capacityTokensOf(tree, 'weekly')
    // The 00:00 slot (50_000) is OUTSIDE the 06:00-anchored window, while 23:00
    // (5_000) is inside it. The trailing `last7Days` bucket is 888_888, so seeing
    // exactly 5.000K proves the anchor slice was used, not the calendar bucket.
    assert.equal(
      capacityTokensTextOf(segment),
      ' · 已消耗 5.000K · 预计可消耗 25.000K',
      `the weekly row still used the trailing bucket: ${capacityTokensTextOf(segment)}`,
    )
  } finally {
    plugin.dispose()
  }
})

test('capacity card shows local consumption and estimated quota per window (data + chart)', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: capacityStatsFixture() }
    if (payload.action === 'providers') return providersFixture()
    return {
      ok: true,
      snapshot:
        payload.providerId === 'opencode-go' ? capacitySnapshotFixture() : snapshotFixture(payload.providerId),
    }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    // 图表 is the default view; the shared capacity card renders the lines.
    assert.equal(statsViewOptionOf(tree, 'chart').props['data-active'], 'true')
    const cases = [
      ['rolling', '已消耗 1.000K · 预计可消耗 10.000K'],
      ['weekly', '已消耗 7.000K · 预计可消耗 28.000K'],
      ['monthly', '已消耗 30.000K · 预计可消耗 60.000K'],
    ]
    for (const [id, expected] of cases) {
      const segment = capacityTokensOf(tree, id)
      assert.ok(segment, `the ${id} row carries the inline local-token segment`)
      assert.equal(segment.type, 'span', 'the segment is an inline span, not a block row')
      assert.equal(segment.props.className, 'dsh-tokenlens-capacity-tokens')
      assert.equal(capacityTokensTextOf(segment), ` · ${expected}`)
      assert.equal(segment.props.title, '本机 Token 记录 ÷ 当前套餐百分比估算，仅供参考')
      const row = capacityRowOf(tree, id)
      const foot = capacityRowFootOf(tree, id)
      assert.ok(foot, `the ${id} row keeps its reset line`)
      assert.ok(foot.children.includes(segment), 'the segment sits on the reset/renewal line')
      assert.equal(row.children.includes(segment), false, 'no separate token block row remains')
      const footText = visibleChildrenTextOf(foot)
      assert.ok(footText.includes('后重置'), 'the line keeps the reset text')
      assert.ok(footText.includes(expected), 'the estimate stays on the reset line')
      assert.ok(footText.indexOf(expected) > footText.indexOf('后重置'), 'the estimate sits to the right of the reset text')
      const dateSpan = foot.children.find((child) => child?.props?.className === 'dsh-tokenlens-reset-date')
      if (dateSpan !== undefined) {
        assert.ok(footText.indexOf(expected) > footText.indexOf(textOf(dateSpan)), 'the estimate sits to the right of the reset date')
      }
    }
    // The 数据 view keeps the same shared capacity card/lines.
    statsViewOptionOf(tree, 'data').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(statsViewOptionOf(tree, 'data').props['data-active'], 'true')
    for (const [id, expected] of cases) {
      const segment = capacityTokensOf(tree, id)
      assert.equal(capacityTokensTextOf(segment), ` · ${expected}`)
      assert.ok(
        capacityRowFootOf(tree, id).children.includes(segment),
        '数据 mode also keeps the inline segment on the reset line',
      )
    }
    // en locale + tooltip.
    const enT = translatorOf(plugin.dictionaries['dsh-tokenlens'].en)
    const enTree = dialogOf(plugin).component({ sessionId: 'session-1', t: enT })
    assert.equal(
      capacityTokensTextOf(capacityTokensOf(enTree, 'rolling')),
      ' · Consumed 1.000K · Est. quota 10.000K',
    )
    assert.equal(
      capacityTokensOf(enTree, 'rolling').props.title,
      'Local token records ÷ current plan percentage; estimate only',
    )
    // Compact CSS so the card does not grow.
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(
      source,
      /\.dsh-tokenlens-capacity-tokens\{font-size:10px;line-height:1\.4;color:var\(--dsw-alias-label-tertiary\);overflow-wrap:anywhere;font-variant-numeric:tabular-nums\}/,
      'the line stays compact',
    )
  } finally {
    plugin.dispose()
  }
})

test('capacity card falls back to a dash on zero/unknown percent and tolerates missing stats', async () => {
  const zeroPercent = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: capacityStatsFixture() }
    if (payload.action === 'providers') return providersFixture()
    return {
      ok: true,
      snapshot:
        payload.providerId === 'opencode-go'
          ? capacitySnapshotFixture([0, 25, 50])
          : snapshotFixture(payload.providerId),
    }
  })
  try {
    const tree = await settleDialog(zeroPercent, 'opencode-go')
    assert.equal(capacityTokensTextOf(capacityTokensOf(tree, 'rolling')), ' · 已消耗 1.000K · 预计可消耗 —')
    assert.equal(capacityTokensTextOf(capacityTokensOf(tree, 'weekly')), ' · 已消耗 7.000K · 预计可消耗 28.000K')
    assert.equal(capacityTokensTextOf(capacityTokensOf(tree, 'monthly')), ' · 已消耗 30.000K · 预计可消耗 60.000K')
    assert.ok(
      capacityRowFootOf(tree, 'rolling').children.includes(capacityTokensOf(tree, 'rolling')),
      'a zero percent keeps the segment inline on the reset line',
    )
  } finally {
    zeroPercent.dispose()
  }

  const noStats = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: null }
    if (payload.action === 'providers') return providersFixture()
    return {
      ok: true,
      snapshot:
        payload.providerId === 'opencode-go' ? capacitySnapshotFixture() : snapshotFixture(payload.providerId),
    }
  })
  try {
    const tree = await settleDialog(noStats, 'opencode-go')
    for (const id of ['rolling', 'weekly', 'monthly']) {
      assert.equal(
        capacityTokensTextOf(capacityTokensOf(tree, id)),
        ' · 已消耗 0 · 预计可消耗 —',
        `${id}: missing stats renders zero`,
      )
      assert.ok(
        capacityRowFootOf(tree, id).children.includes(capacityTokensOf(tree, id)),
        `${id}: missing stats keeps the segment inline`,
      )
    }
    assert.doesNotMatch(textOf(tree), /render failed|渲染失败/)
  } finally {
    noStats.dispose()
  }
})

test('chart-mode details groups get the same dividers and wrapping labels', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDialog(plugin)
    const groups = findAll(tree, (element) => (element.props?.className ?? '').includes('dsh-tokenlens-chart-group'))
    assert.ok(groups.length >= 3, 'chart mode renders three breakdown groups')
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(
      source,
      /\.dsh-tokenlens-details-charts-grid>\.dsh-tokenlens-chart-group\+\.dsh-tokenlens-chart-group[^{]*\{[^}]*border-left:1px solid/,
      'a divider separates the chart groups',
    )
    assert.match(
      source,
      /\.dsh-tokenlens-details-charts-grid>\.dsh-tokenlens-chart-group\+\.dsh-tokenlens-chart-group[^{]*\{[^}]*padding-left:14px/,
      'the chart divider keeps a gutter',
    )
    assert.match(
      source,
      /\.dsh-tokenlens-donut-legend-label\{[^}]*white-space:normal[^}]*line-clamp:2/,
      'chart legend labels may wrap to two lines',
    )
  } finally {
    plugin.dispose()
  }
})

test('chart legend percent/value columns share one grid and right-align', async () => {
  const plugin = loadPlugin()
  try {
    const tree = await settleDialog(plugin)
    assert.ok(findAll(tree, (element) => (element.props?.className ?? '') === 'dsh-tokenlens-donut-legend').length >= 3)
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(
      source,
      /\.dsh-tokenlens-donut-legend\{[^}]*display:grid[^}]*grid-template-columns:auto minmax\(0,1fr\) auto auto/,
      'the legend shares one grid for all rows',
    )
    assert.match(source, /\.dsh-tokenlens-donut-legend-row\{[^}]*display:contents/, 'legend rows expose their cells to the shared grid')
    assert.match(source, /\.dsh-tokenlens-donut-legend-percent\{[^}]*text-align:right/, 'percent values right-align')
    assert.match(source, /\.dsh-tokenlens-donut-legend-value\{[^}]*text-align:right/, 'token values right-align')
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// Experimental: per-workspace token badge in the sidebar (guarded decorator).
// ---------------------------------------------------------------------------

test('the sidebar workspace-token decorator is guarded and source-marked', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // Selector + DOM decorator contract (no real DOM is touched in node tests).
  assert.match(source, /\[data-row-key\^="workspace:"\]/, 'it targets the sidebar workspace rows')
  assert.match(source, /new MutationObserver\(/, 'a MutationObserver watches the sidebar')
  assert.match(source, /observer\.observe\(document\.body, \{ childList: true, subtree: true \}\)/, 'it observes the whole body')
  assert.match(source, /WORKSPACE_OBSERVER_DEBOUNCE_MS = 150/, 'mutations are debounced')
  assert.match(source, /clearTimeout\(debounceTimer\)/, 'the debounce timer is cleared on dispose')
  assert.match(source, /data-tokenlens-workspace-tokens/, 'the badge/row carries the marker attribute')
  assert.match(source, /setWorkspaceBadgeValue\(badge, formatTokensPrecise\(entry\.total\)\)/, 'the badge value goes through the icon helper')
  assert.match(source, /dsh-tokenlens-workspace-tokens-value/, 'the badge keeps a value span next to the icon')
  assert.match(source, /createElementNS\('http:\/\/www\.w3\.org\/2000\/svg'/, 'the badge icon is an inline svg')
  assert.match(source, /WORKSPACE_BADGE_CLASS = 'dsh-tokenlens-workspace-tokens'/, 'the badge class is stable (no hashed classes)')
  assert.match(source, /row\.insertBefore\(badge, last\)/, 'the badge is inserted before the row actions')
  assert.match(source, /setWorkspaceBadgeValue\(badge, formatTokensPrecise\(entry\.total\)\)/, 'the badge text uses the 3-decimal formatter')
  assert.match(source, /statsRequests/, 'the tooltip includes the request count')
  assert.match(source, /entry\.messages/, 'the tooltip reads the workspace messages')
  assert.match(source, /workspaceId === 'ungrouped'/, 'ungrouped rows are skipped')
  // Fetch/poll wiring + cleanup through ctx.effect.
  assert.match(source, /setInterval\(poll, WORKSPACE_STATS_INTERVAL_MS\)/, 'stats are polled on an interval')
  assert.match(source, /clearInterval\(timer\)/, 'the poll is cleared on dispose')
  assert.match(source, /'dsh-tokenlens: workspace tokens stats poll'/, 'the poll is registered through ctx.effect')
  assert.match(source, /'dsh-tokenlens: workspace token badges'/, 'the decorator is registered through ctx.effect')
  assert.match(source, /observer\.disconnect\(\)/, 'the observer disconnects on dispose')
  // Guarded degradation: no document/MutationObserver means a no-op.
  assert.match(source, /typeof document === 'undefined'/, 'it degrades when there is no document')
  assert.match(source, /typeof MutationObserver !== 'function'/, 'it degrades when MutationObserver is missing')
  assert.match(source, /never let the sidebar break the dialog/, 'failures are swallowed (decorative only)')
  // Normalized stats contract + compact CSS.
  assert.match(source, /Array\.isArray\(raw\.workspaces\)/, 'stats.workspaces is normalized')
  assert.match(source, /per-workspace all-time totals for the sidebar badge/, 'the normalized stats expose workspaces')
  assert.match(
    source,
    /\.dsh-tokenlens-workspace-tokens\{display:inline-flex;align-items:center;gap:3px;margin-left:auto;[^}]*max-width:104px\}/,
    'the badge CSS is compact and right-aligned next to the actions',
  )
  // Workspace hover-card tokens (today / 7d / 30d / total).
  assert.match(source, /\[class\*="hoverContent"\]/, 'it scans the hover-card containers by stable class fragment')
  assert.match(source, /\[class\*="hoverPath"\]/, 'a path element marks a workspace hover card')
  assert.match(source, /\[class\*="hoverTitle"\]/, 'the workspace title is read from the hover card')
  assert.match(source, /dsh-tokenlens-workspace-hover-tokens/, 'the hover stats container has a stable class')
  assert.match(source, /data-tokenlens-workspace-hover/, 'the hover card/container carries the marker attribute')
  assert.match(source, /refreshWorkspaceHoverCards\(\)/, 'the hover pass joins the debounced refresh')
  assert.match(source, /workspaceHoverEntryOf\(stats, title, pathText\)/, 'it matches by trimmed title then unique path suffix')
  assert.match(source, /workspacePathSuffixOf\(/, 'path-suffix matching helper exists')
  // v1.2.2: tolerate a title that differs from the Host label (default workspace)
  // and old Hosts whose wire path is empty.
  assert.match(source, /trim\(\)\.toLowerCase\(\)/, 'the hover title match is case-insensitive')
  assert.match(
    source,
    /entryPath === '' && entryLabel !== '' && entryLabel === suffix/,
    'an empty wire path falls back to the folder-name label',
  )
  for (const key of ['statsToday', 'statsLast7Days', 'statsLast30Days']) {
    assert.match(source, new RegExp(`\\['${key}', workspaceBucketTotal\\(entry\\.`), `hover stats use the ${key} label`)
  }
  assert.match(source, /\['statsAllTime', Number\.isFinite\(entry\.total\)/, 'hover stats use the all-time total label')
  assert.match(source, /formatTokensPrecise\(value\)/, 'hover values use the 3-decimal formatter')
  assert.match(source, /today: normalizeWorkspaceBucket\(entry\.today\)/, 'workspace today bucket is normalized with numeric defaults')
  assert.match(source, /last7Days: normalizeWorkspaceBucket\(entry\.last7Days\)/, 'workspace 7-day bucket is normalized')
  assert.match(source, /last30Days: normalizeWorkspaceBucket\(entry\.last30Days\)/, 'workspace 30-day bucket is normalized')
  assert.match(source, /function normalizeWorkspaceBucket\(raw\) \{/, 'the workspace bucket normalizer exists')
  assert.match(
    source,
    /\.dsh-tokenlens-workspace-hover-tokens\{display:flex;flex-direction:column;gap:2px;color:#cfd3d6;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums/,
    'the hover stats row wraps with the requested muted styling',
  )
  assert.match(source, /\.dsh-tokenlens-workspace-hover-token\{display:flex;align-items:baseline;justify-content:space-between;/, 'each hover stat stays on one line')
  assert.match(source, /\.dsh-tokenlens-workspace-hover-label\{opacity:\.7;margin-right:3px\}/, 'the hover labels are muted')
  assert.match(source, /one odd hover card must not stop the others/, 'hover decorator failures are isolated')
})

// ---------------------------------------------------------------------------
// Chart drill-down: click a day bar → that day's 0..23 hour bars (v0.31.0).
// ---------------------------------------------------------------------------

/**
 * A daily series whose entries ALSO carry the Host's 0..23 hour histograms.
 * The whole day lands on `allPeakHour`, the whole provider slice on
 * `providerPeakHour`, so the two scopes read visibly different bars while both
 * histograms sum to their buckets (like the real wire contract).
 */
function hourlyChartStats(options = {}) {
  const count = options.days ?? 30
  const allPeakHour = options.allPeakHour ?? 14
  const providerPeakHour = options.providerPeakHour ?? 9
  const daily = dayList(count).map((day, index) => {
    const entry = dailyEntry(day, index)
    const dayHours = Array.from({ length: 24 }, () => 0)
    dayHours[allPeakHour] = 1000000 * (index + 1)
    entry.hours = dayHours
    const providerHours = Array.from({ length: 24 }, () => 0)
    providerHours[providerPeakHour] = 500000 * (index + 1)
    entry.providers['opencode-go'].hours = providerHours
    return entry
  })
  return statsFixture({
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        today: bucket({ total: 15000000 }),
        last30Days: bucket({ total: 465000000 }),
        allTime: bucket({ total: 465000000 }),
        harnesses: {},
      },
    ],
    daily,
    models: [],
    zcode: null,
  })
}

/** The 24-hour drill-down container, or undefined when the daily trend renders. */
function hourDrilldownOf(tree) {
  return findElement(tree, (element) => element.props?.['data-chart-drilldown'] === 'true')
}

/** Every hour bar of the drilled chart, in 0..23 order. */
function hourBarsOf(tree) {
  return findAll(tree, (element) => element.props?.['data-chart-hour'] !== undefined)
}

/** The back button of the hourly drill-down, or undefined. */
function hourBackButtonOf(tree) {
  return findElement(tree, (element) => element.props?.['data-chart-back'] !== undefined)
}

/** The texts of the 明细 donut window pills, in display order. */
function detailsWindowPillTexts(tree) {
  return findAll(
    tree,
    (element) =>
      element.props?.className === 'dsh-tokenlens-scope-option' &&
      element.props?.['data-details-window'] !== undefined,
  ).map((pill) => textOf(pill))
}

/** One 明细 donut window pill (`today` / `last7Days` / `second` / `total`). */
function detailsWindowPillOf(tree, key) {
  return findElement(
    tree,
    (element) =>
      element.props?.className === 'dsh-tokenlens-scope-option' &&
      element.props['data-details-window'] === key,
  )
}

/** The centre total text of one donut group, or undefined when it is omitted. */
function donutTotalOf(tree, key) {
  const group = donutGroupOf(tree, key)
  if (group === undefined) return undefined
  const centre = findElement(group, (element) => element.props?.['data-donut-total'] !== undefined)
  return centre === undefined ? undefined : textOf(centre)
}

test('clicking a day bar drills into the 24-hour chart and back restores the daily trend', async () => {
  const days = dayList(30)
  const plugin = loadChartPlugin(hourlyChartStats())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    assert.equal(statsViewOptionOf(tree, 'chart').props['data-active'], 'true', 'chart mode is the default')
    // The all-harness scope charts the day totals (the provider slice is charted
    // by the dedicated provider-scope test below).
    scopeTabOf(tree, 'all').props.onClick()
    tree = renderDialog(plugin)
    let bars = chartBarsOf(tree)
    assert.equal(bars.length, 30, 'the daily trend renders before any drill-down')
    assert.equal(bars[29].props['data-chart-drillable'], 'true', 'a day with hours is drillable')
    assert.equal(bars[29].props.role, 'button', 'a drillable day bar is a real button')
    assert.equal(bars[29].props.tabIndex, 0, 'a drillable day bar is focusable')
    assert.equal(bars[29].props['aria-pressed'], 'false', 'no day is selected yet')
    assert.equal(hourDrilldownOf(tree), undefined)

    // Click the last day: 2026-10-25 with 30M tokens, all of it at 14:00.
    bars[29].props.onClick()
    tree = renderDialog(plugin)
    const drill = hourDrilldownOf(tree)
    assert.ok(drill, 'the chart switches to the hourly view')
    assert.equal(drill.props['data-chart-drill-day'], days[29])
    assert.equal(chartBarsOf(tree).length, 0, 'the daily trend is replaced while drilled')
    const hourBars = hourBarsOf(tree)
    assert.equal(hourBars.length, 24, '24 hour bars render (00:00 .. 23:00)')
    assert.deepEqual(
      hourBars.map((bar) => bar.props['data-chart-hour']),
      Array.from({ length: 24 }, (_, hour) => String(hour)),
      'the bars are the local hours in order',
    )
    assert.equal(hourBars[14].props['data-chart-total'], '30000000', 'the peak hour carries the day tokens')
    assert.equal(hourBars[13].props['data-chart-total'], '0')
    assert.equal(hourBars[14].props.title, '10-25 14:00 · 30.000M', 'MM-DD HH:00 token tooltip')
    // The hour axis and the Y axis reuse the daily chart implementation.
    assert.deepEqual(
      findAll(tree, (element) => element.props?.['data-chart-axis-hour'] !== undefined).map((node) => textOf(node)),
      ['00:00', '05:00', '10:00', '15:00', '20:00', '23:00'],
      'the X axis labels hours as HH:00',
    )
    assert.deepEqual(
      findAll(tree, (element) => element.props?.['data-chart-tick'] !== undefined).map((node) => textOf(node)),
      ['30.000M', '22.500M', '15.000M', '7.500M', '0'],
      'the shared Y axis ticks scale to the day maximum',
    )
    // The header names the drilled day and offers the back button.
    const title = findElement(tree, (element) => element.props?.['data-chart-hour-title'] !== undefined)
    assert.ok(title, 'the drilled view names its day')
    assert.match(textOf(title), /按小时 · 2026-10-25/, 'the header states the drilled date')
    assert.ok(hourBackButtonOf(tree), 'a back button is offered')
    // Summary: the day total and its peak hour (existing formatters).
    assert.match(textOf(chartSummaryOf(tree, 'hour-total')), /合计 30\.000M/)
    assert.equal(chartSummaryOf(tree, 'hour-peak'), undefined, 'the hourly summary keeps only the total (v1.33.9)')
    // Hover still works: the readout prefixes the drilled day with the hour.
    movePointerTo(chartPlotOf(tree), 14, 24)
    tree = renderDialog(plugin)
    const readout = chartReadoutOf(tree)
    assert.ok(readout, 'the hour chart keeps the live pointer readout')
    assert.equal(textOf(readout), '10-25 14:00 · 30.000M（100%）')
    // Moving to an empty hour reports the drilled day + that hour too.
    movePointerTo(chartPlotOf(tree), 7, 24)
    tree = renderDialog(plugin)
    assert.match(textOf(chartReadoutOf(tree)), /^10-25 07:00 · 0（0%）$/)

    // Back restores the daily trend and clears the selection.
    hourBackButtonOf(tree).props.onClick()
    tree = renderDialog(plugin)
    assert.equal(hourDrilldownOf(tree), undefined, 'back returns to the daily trend')
    assert.equal(chartBarsOf(tree).length, 30, 'the daily bars are back')
    assert.ok(findElement(tree, (element) => element.props?.['data-chart'] === 'true'))
    assert.ok(
      chartBarsOf(tree).every((bar) => bar.props['aria-pressed'] === 'false'),
      'no day stays selected after going back',
    )

    // Clicking the SAME day twice toggles back to the daily trend as well (the
    // captured handler is live: the second call sees the stored selection).
    bars = chartBarsOf(tree)
    bars[29].props.onClick()
    bars[29].props.onClick()
    tree = renderDialog(plugin)
    assert.equal(hourDrilldownOf(tree), undefined, 'clicking the same day again returns to the daily trend')
    assert.equal(chartBarsOf(tree).length, 30)
  } finally {
    plugin.dispose()
  }
})

test('the day bars are keyboard accessible and Enter / Space drill in', async () => {
  const days = dayList(30)
  const plugin = loadChartPlugin(hourlyChartStats())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    let bars = chartBarsOf(tree)
    bars[10].props.onKeyDown({ key: 'Enter' })
    tree = renderDialog(plugin)
    assert.equal(hourDrilldownOf(tree)?.props['data-chart-drill-day'], days[10], 'Enter drills into the focused day')
    assert.equal(hourBarsOf(tree).length, 24)

    hourBackButtonOf(tree).props.onClick()
    tree = renderDialog(plugin)
    bars = chartBarsOf(tree)
    bars[11].props.onKeyDown({ key: ' ' })
    tree = renderDialog(plugin)
    assert.equal(hourDrilldownOf(tree)?.props['data-chart-drill-day'], days[11], 'Space drills into the focused day')

    // Any other key must not drill in.
    hourBackButtonOf(tree).props.onClick()
    tree = renderDialog(plugin)
    bars = chartBarsOf(tree)
    bars[12].props.onKeyDown({ key: 'Tab' })
    tree = renderDialog(plugin)
    assert.equal(hourDrilldownOf(tree), undefined, 'only Enter / Space activate a day bar')

    // The en locale renders the localized header / back label.
    const enT = translatorOf(plugin.dictionaries['dsh-tokenlens'].en)
    bars = chartBarsOf(tree)
    bars[20].props.onClick()
    const enTree = dialogOf(plugin).component({ sessionId: 'session-1', t: enT })
    assert.match(textOf(findElement(enTree, (element) => element.props?.['data-chart-hour-title'] !== undefined)), /By hour · /)
    assert.match(textOf(hourBackButtonOf(enTree)), /Back to daily/)
  } finally {
    plugin.dispose()
  }
})

test('old payloads without hours stay non-interactive and hostile histograms degrade safely', async () => {
  // (a) A pre-v1.2.0 payload: the chart renders exactly as before, no buttons.
  const legacyPlugin = loadChartPlugin(chartStats30())
  try {
    let tree = await settleDialog(legacyPlugin, 'opencode-go')
    const bars = chartBarsOf(tree)
    assert.equal(bars.length, 30, 'the legacy daily chart still renders')
    for (const bar of bars) {
      assert.equal(bar.props['data-chart-drillable'], 'false', 'a day without hours is not drillable')
      assert.equal(bar.props.role, undefined, 'no button role without hour data')
      assert.equal(bar.props.tabIndex, undefined, 'no focus stop without hour data')
      assert.equal(bar.props['aria-pressed'], undefined)
      assert.equal(bar.props.onClick, undefined, 'no click handler is invented')
    }
    assert.equal(hourDrilldownOf(tree), undefined)
    assert.equal(
      findAll(tree, (element) => element.props?.['data-chart-axis-hour'] !== undefined).length,
      0,
      'no hour axis is invented',
    )
  } finally {
    legacyPlugin.dispose()
  }

  // (b) Hostile / partial histograms: wrong length is unsupported, non-finite
  // and negative slots degrade to 0, and a provider split may lack its own hours.
  const stats = hourlyChartStats({ days: 3 })
  stats.daily[0].hours = [0, 1, 2] // wrong length → not drillable
  stats.daily[1].hours = Array.from({ length: 24 }, (_, hour) => {
    if (hour === 5) return 'oops'
    if (hour === 6) return Infinity
    if (hour === 7) return -3
    return hour * 1000
  })
  stats.daily[1].providers['opencode-go'].hours = Array.from({ length: 24 }, (_, hour) =>
    hour === 5 ? 'x' : hour * 100,
  )
  delete stats.daily[0].providers['opencode-go'].hours // provider split without hours
  delete stats.daily[2].providers['opencode-go'].hours // provider split without hours
  const plugin = loadChartPlugin(stats)
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    let bars = chartBarsOf(tree)
    assert.equal(bars[0].props['data-chart-drillable'], 'false', 'a wrong-length histogram is not drillable')
    assert.equal(bars[1].props['data-chart-drillable'], 'true', 'a length-24 histogram is drillable')
    assert.equal(bars[2].props['data-chart-drillable'], 'false', 'the provider scope needs the provider histogram')

    // Provider scope reads the provider histogram: hour 5 (0) has no data, while
    // the day histogram would put all of it on hour 14.
    bars[1].props.onClick()
    tree = renderDialog(plugin)
    let hours = hourBarsOf(tree)
    assert.equal(hours.length, 24)
    assert.equal(hours[5].props['data-chart-total'], '0', 'a non-finite slot degrades to 0')
    assert.equal(hours[14].props['data-chart-total'], '1400')
    hourBackButtonOf(tree).props.onClick()
    tree = renderDialog(plugin)

    // All-harness scope charts the day histogram: hostile slots become 0 too.
    scopeTabOf(tree, 'all').props.onClick()
    tree = renderDialog(plugin)
    bars = chartBarsOf(tree)
    assert.equal(bars[0].props['data-chart-drillable'], 'false', 'a wrong-length day histogram is not drillable')
    assert.equal(bars[2].props['data-chart-drillable'], 'true', 'a provider-split gap does not hide the day histogram')
    bars[1].props.onClick()
    tree = renderDialog(plugin)
    hours = hourBarsOf(tree)
    assert.equal(hours[5].props['data-chart-total'], '0', 'a string slot degrades to 0')
    assert.equal(hours[6].props['data-chart-total'], '0', 'Infinity degrades to 0')
    assert.equal(hours[7].props['data-chart-total'], '0', 'a negative slot degrades to 0')
    assert.equal(hours[8].props['data-chart-total'], '8000', 'finite slots are preserved')
  } finally {
    plugin.dispose()
  }
})

test('a drilled day whose histogram is all zeros shows the hour empty hint', async () => {
  const stats = hourlyChartStats({ days: 3 })
  // A Host inconsistency: a non-zero daily total with an all-zero histogram.
  stats.daily[2].hours = Array.from({ length: 24 }, () => 0)
  const plugin = loadChartPlugin(stats)
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    scopeTabOf(tree, 'all').props.onClick()
    tree = renderDialog(plugin)
    const bars = chartBarsOf(tree)
    bars[2].props.onClick()
    tree = renderDialog(plugin)
    assert.ok(hourDrilldownOf(tree), 'the drilled header still renders')
    assert.equal(hourBarsOf(tree).length, 0, 'no fake 24 zero bars are drawn')
    const empty = findElement(tree, (element) => element.props?.['data-chart-hour-empty'] === 'true')
    assert.ok(empty, 'the hour empty state renders')
    assert.match(textOf(empty), /该日没有小时级数据/, 'the hour empty state explains the missing data')
    // The back button works from the empty hour view too.
    hourBackButtonOf(tree).props.onClick()
    tree = renderDialog(plugin)
    assert.equal(hourDrilldownOf(tree), undefined)
    assert.equal(chartBarsOf(tree).length, 3)
  } finally {
    plugin.dispose()
  }
})

test('provider scope drills with the provider histogram, all-harness scope with the day histogram', async () => {
  const plugin = loadChartPlugin(hourlyChartStats())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    // Provider scope (default): the day's 15M is split over the provider's hours
    // (peak 09:00), not the day histogram (peak 14:00).
    let bars = chartBarsOf(tree)
    bars[29].props.onClick()
    tree = renderDialog(plugin)
    let hours = hourBarsOf(tree)
    assert.equal(hours[9].props['data-chart-total'], '15000000', 'provider scope uses providers[pid].hours')
    assert.equal(hours[14].props['data-chart-total'], '0', 'the day histogram is not used in provider scope')
    assert.match(textOf(chartSummaryOf(tree, 'hour-total')), /合计 15\.000M/)

    // Switching the scope while drilled returns to the daily trend (selection reset).
    scopeTabOf(tree, 'all').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(hourDrilldownOf(tree), undefined, 'a scope switch clears the drill-down')
    bars = chartBarsOf(tree)
    assert.equal(bars[29].props['data-chart-total'], '30000000', 'all-harness scope reads the day totals')

    // All-harness scope: the day histogram (peak 14:00) is charted.
    bars[29].props.onClick()
    tree = renderDialog(plugin)
    hours = hourBarsOf(tree)
    assert.equal(hours[14].props['data-chart-total'], '30000000', 'all-harness scope uses daily[].hours')
    assert.equal(hours[9].props['data-chart-total'], '0', 'the provider histogram is not used in all scope')
    assert.match(textOf(chartSummaryOf(tree, 'hour-total')), /合计 30\.000M/)
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// 明细 donut window switch: 今日 / 最近7天 / 最近X天 / 总计 (v0.31.0).
// ---------------------------------------------------------------------------

test('the 明细 donut window switch re-aggregates 今日 / 最近7天 / 最近X天 / 总计', async () => {
  const plugin = loadChartPlugin(weeklyStatsFixture())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    // The pills mirror the data-mode columns; 总计 is the default.
    assert.deepEqual(
      detailsWindowPillTexts(tree),
      ['今日', '最近7天', '最近30天', '总计'],
      'the four windows render in column order',
    )
    assert.equal(detailsWindowPillOf(tree, 'total').props['data-active'], 'true', '总计 is the default window')
    assert.ok(
      findElement(tree, (element) => element.props?.['data-details-window-switch'] === 'true'),
      'the switch row sits under the details title',
    )
    assert.equal(detailsWindowPillOf(tree, 'total').props['aria-pressed'], 'true')
    assert.equal(detailsWindowPillOf(tree, 'today').props['aria-pressed'], 'false')
    assert.equal(
      findElement(
        tree,
        (element) =>
          (element.props?.className ?? '').includes('dsh-tokenlens-details') &&
          element.props?.['data-details-window'] !== undefined,
      ).props['data-details-window'],
      'total',
      'the rendered details card names its active window',
    )

    // 总计: harness / provider / model donuts aggregate allTime.
    assert.equal(donutTotalOf(tree, 'harness-chart'), '500.000M')
    assert.deepEqual(legendCellsOf(donutGroupOf(tree, 'harness-chart'), 'dsh-tokenlens-donut-legend-value'), [
      '400.000M',
      '100.000M',
    ])
    assert.deepEqual(
      findAll(
        donutGroupOf(tree, 'harness-chart'),
        (element) => element.props?.['data-donut-segment'] !== undefined,
      ).map((segment) => segment.props['data-donut-value']),
      ['400000000', '100000000'],
      'the segment values are the all-time buckets',
    )
    assert.equal(donutTotalOf(tree, 'provider-chart'), '800.000M')
    assert.equal(donutTotalOf(tree, 'model-chart'), '250.000M')

    // 今日.
    detailsWindowPillOf(tree, 'today').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(detailsWindowPillOf(tree, 'today').props['data-active'], 'true')
    assert.equal(detailsWindowPillOf(tree, 'total').props['data-active'], 'false')
    assert.equal(donutTotalOf(tree, 'harness-chart'), '10.000M', 'the harness donut reads the 今日 buckets')
    assert.deepEqual(
      findAll(
        donutGroupOf(tree, 'harness-chart'),
        (element) => element.props?.['data-donut-segment'] !== undefined,
      ).map((segment) => segment.props['data-donut-value']),
      ['6000000', '4000000'],
      'the segment values switch to the 今日 buckets',
    )
    assert.deepEqual(legendCellsOf(donutGroupOf(tree, 'harness-chart'), 'dsh-tokenlens-donut-legend-percent'), [
      '60.0%',
      '40.0%',
    ])
    assert.equal(donutTotalOf(tree, 'provider-chart'), '15.000M')
    assert.equal(donutTotalOf(tree, 'model-chart'), '3.000M')

    // 最近7天.
    detailsWindowPillOf(tree, 'last7Days').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(detailsWindowPillOf(tree, 'last7Days').props['data-active'], 'true')
    assert.equal(donutTotalOf(tree, 'harness-chart'), '70.000M')
    assert.deepEqual(legendCellsOf(donutGroupOf(tree, 'harness-chart'), 'dsh-tokenlens-donut-legend-value'), [
      '40.000M',
      '30.000M',
    ])
    assert.equal(donutTotalOf(tree, 'provider-chart'), '105.000M')
    assert.equal(donutTotalOf(tree, 'model-chart'), '20.000M')

    // 最近X天 / 最近30天.
    detailsWindowPillOf(tree, 'second').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(detailsWindowPillOf(tree, 'second').props['data-active'], 'true')
    assert.equal(donutTotalOf(tree, 'harness-chart'), '200.000M')
    assert.equal(donutTotalOf(tree, 'provider-chart'), '320.000M')
    assert.equal(donutTotalOf(tree, 'model-chart'), '90.000M')

    // Switching the stats scope keeps a still-valid window selection.
    scopeTabOf(tree, 'all').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(detailsWindowPillOf(tree, 'second').props['data-active'], 'true', 'the second window survives a scope switch')
    assert.equal(donutTotalOf(tree, 'harness-chart'), '200.000M')

    // 数据 / 图表 round-trip keeps the selection too.
    tree = switchToDataView(plugin, tree)
    assert.equal(
      findElement(tree, (element) => element.props?.['data-details-window-switch'] === 'true'),
      undefined,
      'the donut window switch is chart-mode only',
    )
    statsViewOptionOf(tree, 'chart').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(detailsWindowPillOf(tree, 'second').props['data-active'], 'true', 'the window survives a data/chart round-trip')

    // v1.2.1: the window choice is a persisted setting, so reopening the dialog
    // keeps the last chosen window instead of snapping back to 总计.
    findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-close').props.onClick()
    clickChip(plugin, 'opencode-go')
    await settle()
    tree = renderDialog(plugin)
    assert.equal(detailsWindowPillOf(tree, 'second').props['data-active'], 'true', 'a reopen keeps the last chosen window')
  } finally {
    plugin.dispose()
  }
})

test('the 明细 window switch renders the dynamic second-window label and hides absent windows', async () => {
  // A subscribed provider labels the second window 最近{n}天.
  const subscribedPlugin = loadChartPlugin(effectiveWindowStats())
  try {
    const tree = await settleDialog(subscribedPlugin, 'opencode-go')
    assert.deepEqual(detailsWindowPillTexts(tree), ['今日', '最近12天', '总计'], 'no 7-day pill on a Host without it')
    assert.equal(detailsWindowPillOf(tree, 'last7Days'), undefined)
    assert.equal(detailsWindowPillOf(tree, 'second').props['data-active'], 'false')
    detailsWindowPillOf(tree, 'second').props.onClick()
    const secondTree = renderDialog(subscribedPlugin)
    assert.equal(detailsWindowPillOf(secondTree, 'second').props['data-active'], 'true')
    // Provider-scope harness donut aggregates the effective window (DSH only).
    assert.equal(donutTotalOf(secondTree, 'harness-chart'), '100.000M', 'the second pill reads sinceEffective')
  } finally {
    subscribedPlugin.dispose()
  }

  // An old Host without last7Days / last30Days hides both optional pills.
  const oldStats = statsFixture({
    last30Days: null,
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        today: bucket({ total: 1000000 }),
        last30Days: null,
        allTime: bucket({ total: 5000000 }),
        harnesses: {},
      },
    ],
    models: [],
    zcode: null,
    daily: [],
  })
  const oldPlugin = loadChartPlugin(oldStats)
  try {
    const tree = await settleDialog(oldPlugin, 'opencode-go')
    assert.deepEqual(detailsWindowPillTexts(tree), ['今日', '总计'], 'only the windows the Host reports are offered')
    assert.equal(detailsWindowPillOf(tree, 'last7Days'), undefined)
    assert.equal(detailsWindowPillOf(tree, 'second'), undefined)
    assert.equal(detailsWindowPillOf(tree, 'total').props['data-active'], 'true', '总计 stays the default')
    assert.equal(donutTotalOf(tree, 'provider-chart'), '5.000M', 'the default total reads allTime')
    // A stored choice that vanishes falls back to 总计 instead of breaking.
    detailsWindowPillOf(tree, 'today').props.onClick()
    const todayTree = renderDialog(oldPlugin)
    assert.equal(donutTotalOf(todayTree, 'provider-chart'), '1.000M')
  } finally {
    oldPlugin.dispose()
  }
})

test('an all-zero donut window keeps the readable empty hint', async () => {
  const plugin = loadChartPlugin(donutStatsFixture())
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    assert.equal(donutGroupsOf(tree).length, 3, '总计 renders all three donuts')
    detailsWindowPillOf(tree, 'today').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(detailsWindowPillOf(tree, 'today').props['data-active'], 'true')
    assert.equal(donutGroupsOf(tree).length, 0, 'an all-zero window renders no donut at all')
    assert.match(textOf(tree), /还没有 Token 使用记录|暂无/, 'the empty hint stays readable')
    // The en locale labels the four pills.
    const enT = translatorOf(plugin.dictionaries['dsh-tokenlens'].en)
    const enTree = dialogOf(plugin).component({ sessionId: 'session-1', t: enT })
    assert.deepEqual(detailsWindowPillTexts(enTree), ['Today', 'Last 30 days', 'All time'])
    // Back to a non-empty window restores the donuts.
    detailsWindowPillOf(tree, 'total').props.onClick()
    tree = renderDialog(plugin)
    assert.equal(donutGroupsOf(tree).length, 3)
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// 明细 window persistence (v1.2.1): the choice is saved to the plugin settings.
// ---------------------------------------------------------------------------

/** The display defaults (+ the default-on startup update check) this section's settings-aware Hosts start from. */
function persistedSettingsFixture(overrides = {}) {
  return {
    labelStyle: 'short',
    defaultView: 'chart',
    defaultScope: 'provider',
    detailsExpanded: 'auto',
    detailsWindow: 'total',
    updateCheck: true,
    ...overrides,
  }
}

/**
 * A plugin whose Host persists display settings in `state.settings` (the way
 * providers.json does) and answers providers / settingsUpdate from that state.
 * `answerSettingsUpdate` may substitute the answer, e.g. a stale echo.
 */
function loadPersistedSettingsPlugin(state, answerSettingsUpdate = null) {
  return loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: weeklyStatsFixture() }
    if (payload.action === 'providers') return providersFixture({ settings: state.settings })
    if (payload.action === 'settingsUpdate') {
      if (answerSettingsUpdate !== null) return answerSettingsUpdate(payload, state)
      state.settings = { ...state.settings, ...payload.settings }
      return providersFixture({ settings: state.settings })
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
}

test('the 明细 window choice is saved to the settings and restored on reopen / restart', async () => {
  const state = { settings: persistedSettingsFixture() }
  const plugin = loadPersistedSettingsPlugin(state)
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    assert.equal(detailsWindowPillOf(tree, 'total').props['data-active'], 'true', 'no saved choice means 总计')

    // Clicking 今日 saves the FULL five-field settings object.
    detailsWindowPillOf(tree, 'today').props.onClick()
    await settle()
    assert.deepEqual(lastCallWith(plugin, 'settingsUpdate'), {
      action: 'settingsUpdate',
      settings: persistedSettingsFixture({ detailsWindow: 'today' }),
    })
    assert.equal(state.settings.detailsWindow, 'today', 'the Host persisted the window choice')
    tree = renderDialog(plugin)
    assert.equal(detailsWindowPillOf(tree, 'today').props['data-active'], 'true')
    assert.equal(donutTotalOf(tree, 'harness-chart'), '10.000M', 'the donuts aggregate the 今日 buckets')

    // Closing and reopening the dialog keeps the choice.
    findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-close').props.onClick()
    clickChip(plugin, 'opencode-go')
    await settle()
    tree = renderDialog(plugin)
    assert.equal(detailsWindowPillOf(tree, 'today').props['data-active'], 'true', 'a reopen restores 今日')
  } finally {
    plugin.dispose()
  }

  // A fresh bundle (DSH restarted) bootstraps the saved choice from the Host.
  const restarted = loadPersistedSettingsPlugin(state)
  try {
    const tree = await settleDialog(restarted, 'opencode-go')
    assert.equal(state.settings.detailsWindow, 'today')
    assert.equal(detailsWindowPillOf(tree, 'today').props['data-active'], 'true', 'a restart restores 今日')
    assert.equal(donutTotalOf(tree, 'harness-chart'), '10.000M', 'and the donuts render that window')
  } finally {
    restarted.dispose()
  }
})

test('a saved 明细 window the Host cannot render falls back to 总计', async () => {
  // An old Host payload without last7Days / last30Days buckets.
  const oldStats = statsFixture({
    last30Days: null,
    providers: [
      {
        providerId: 'opencode-go',
        label: 'OpenCode',
        today: bucket({ total: 1000000 }),
        last30Days: null,
        allTime: bucket({ total: 5000000 }),
        harnesses: {},
      },
    ],
    models: [],
    zcode: null,
    daily: [],
  })
  const state = { settings: persistedSettingsFixture({ detailsWindow: 'last7Days' }) }
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true }
    if (payload.action === 'stats') return { ok: true, stats: oldStats }
    if (payload.action === 'providers') return providersFixture({ settings: state.settings })
    if (payload.action === 'settingsUpdate') {
      state.settings = { ...state.settings, ...payload.settings }
      return providersFixture({ settings: state.settings })
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    assert.equal(detailsWindowPillOf(tree, 'last7Days'), undefined, 'the absent 7-day window keeps its pill hidden')
    assert.equal(
      detailsWindowPillOf(tree, 'total').props['data-active'],
      'true',
      'an unavailable saved window falls back to 总计 without crashing',
    )
    assert.equal(donutTotalOf(tree, 'provider-chart'), '5.000M', 'the donuts read the 总计 bucket')
  } finally {
    plugin.dispose()
  }
})

test('a settingsUpdate answer never overwrites a freshly clicked 明细 window', async () => {
  const state = { settings: persistedSettingsFixture() }
  // The Host saves the payload but answers with the pre-click document (a stale
  // echo, as a slow earlier request would). The client must not repaint the pill.
  const plugin = loadPersistedSettingsPlugin(state, (payload, current) => {
    current.settings = { ...current.settings, ...payload.settings }
    return providersFixture({ settings: persistedSettingsFixture({ detailsWindow: 'total' }) })
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    detailsWindowPillOf(tree, 'today').props.onClick()
    await settle()
    assert.equal(state.settings.detailsWindow, 'today', 'the click reached the Host')
    assert.equal(
      detailsWindowPillOf(renderDialog(plugin), 'today').props['data-active'],
      'true',
      'the stale answer does not repaint the clicked pill back to 总计',
    )
  } finally {
    plugin.dispose()
  }
})

test('a click during an in-flight settings save is retried once after 200ms', async () => {
  const state = { settings: persistedSettingsFixture() }
  const plugin = loadPersistedSettingsPlugin(state)
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    // Two quick clicks: the 今日 save is still in flight when 最近7天 lands.
    detailsWindowPillOf(tree, 'today').props.onClick()
    tree = renderDialog(plugin)
    detailsWindowPillOf(tree, 'last7Days').props.onClick()
    const retries = plugin.timeouts.filter((timeout) => timeout.ms === 200)
    assert.equal(retries.length, 1, 'exactly one 200ms retry timer is armed')
    assert.equal(
      plugin.calls.filter((call) => call.payload.action === 'settingsUpdate').length,
      1,
      'the busy click does not start a second request',
    )
    await settle()
    assert.equal(state.settings.detailsWindow, 'today', 'the first save answered')

    // The retry timer fires later: the LAST click is saved, not lost.
    retries[0].fn()
    await settle()
    assert.equal(state.settings.detailsWindow, 'last7Days', 'the retry persists the last clicked window')
    tree = renderDialog(plugin)
    assert.equal(detailsWindowPillOf(tree, 'last7Days').props['data-active'], 'true')
    assert.equal(lastCallWith(plugin, 'settingsUpdate').settings.detailsWindow, 'last7Days')
  } finally {
    plugin.dispose()
  }
})

// ---------------------------------------------------------------------------
// 「启动时检查更新」 UI (update check): settings block, status line, version line.
// ---------------------------------------------------------------------------

/** One UpdateInfo object as the Host serves it (see the wire contract). */
function updateInfoFixture(overrides = {}) {
  return {
    current: '1.3.0',
    latest: '1.4.0',
    available: true,
    checkedAt: '2026-11-02T03:00:00.000Z',
    error: null,
    ...overrides,
  }
}

/** The npm package page every update link must point at. */
const NPM_PACKAGE_PAGE = 'https://www.npmjs.com/package/dsh-tokenlens'

/**
 * A Host whose settings persist across requests, whose `providers` payload may
 * carry a last `update` result, and whose `updateCheck` answers `answerUpdateCheck`
 * (an envelope, or a promise for the in-flight state). Every check call is kept
 * in `updateCheckCalls` for assertions.
 */
function loadUpdatePlugin(options = {}) {
  const state = { settings: { ...persistedSettingsFixture(), ...(options.settings ?? {}) } }
  const updateCheckCalls = []
  const plugin = loadPlugin(async (payload) => {
    if (payload.action === 'hello') {
      const hello = { ok: true, version: '1.3.0' }
      if (options.helloUpdate !== undefined) hello.update = options.helloUpdate
      return hello
    }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') {
      const answer = providersFixture({ settings: state.settings })
      if (options.providersUpdate !== undefined) answer.update = options.providersUpdate
      if (options.updatePackageUrl !== undefined) answer.updatePackageUrl = options.updatePackageUrl
      return answer
    }
    if (payload.action === 'settingsUpdate') {
      state.settings = { ...state.settings, ...payload.settings }
      return providersFixture({ settings: state.settings })
    }
    if (payload.action === 'updateCheck') {
      updateCheckCalls.push(payload)
      if (typeof options.answerUpdateCheck === 'function') return options.answerUpdateCheck(payload, state)
      return { ok: true, update: updateInfoFixture() }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  return { plugin, state, updateCheckCalls }
}

/** Load a Host and render the 插件设置 tab (the update block lives there). */
async function renderUpdateTab(options = {}) {
  const context = loadUpdatePlugin(options)
  const tree = await settleSettingsTab(context.plugin)
  return { ...context, tree }
}

/** The 「更新检查」 block of the 插件设置 tab. */
function updateSectionOf(tree) {
  return findElement(tree, (element) => element.props?.['data-update-section'] === 'true')
}

/** One off/on option of the updateCheck settings row (`data-value` is stringified). */
function updateCheckOptionOf(tree, on) {
  return findElement(
    tree,
    (element) => element.props?.['data-setting'] === 'updateCheck' && element.props?.['data-value'] === String(on),
  )
}

/** The last-check status line; its `data-update-status` names the branch. */
function updateStatusOf(tree) {
  return findElement(tree, (element) => element.props?.['data-update-status'] !== undefined)
}

/** The 「立即检查」 button of the 更新检查 block. */
function updateCheckNowOf(tree) {
  return findElement(tree, (element) => element.props?.['data-update-check-now'] === 'true')
}

/** The npm anchor of the status row or the plugin-version line. */
function updateNpmLinkOf(tree) {
  return findElement(tree, (element) => element.type === 'a' && element.props?.['data-update-link'] === 'true')
}

/** The plugin-version line of the usage dialog body. */
function versionLineOf(tree) {
  return findElement(tree, (element) => element.props?.className === 'dsh-tokenlens-version')
}

/** The update status appended to the plugin-version line, or undefined. */
function versionUpdateOf(tree) {
  return findElement(tree, (element) => element.props?.['data-update-version-status'] !== undefined)
}

test('插件设置 shows the update-check toggle and saves it with the rest of the settings', async () => {
  const view = await renderUpdateTab()
  try {
    const section = updateSectionOf(view.tree)
    assert.ok(section, 'the 更新检查 block renders in 插件设置')
    assert.match(textOf(section), /启动时检查更新/, 'the toggle label is shown')
    assert.match(textOf(section), /默认开启/, 'the privacy hint names the default-on behaviour')
    assert.match(textOf(section), /npm registry/, 'the privacy hint names the registry')
    assert.equal(updateCheckOptionOf(view.tree, true).props['data-active'], 'true', 'the persisted on state is active')
    assert.equal(updateCheckOptionOf(view.tree, false).props['data-active'], 'false')
    assert.equal(updateCheckOptionOf(view.tree, true).props.disabled, false, 'the toggle is not blocked by a check')

    // 关闭 saves the FULL settings object (the other five fields included).
    updateCheckOptionOf(view.tree, false).props.onClick()
    await settle()
    assert.deepEqual(lastCallWith(view.plugin, 'settingsUpdate'), {
      action: 'settingsUpdate',
      settings: {
        labelStyle: 'short',
        defaultView: 'chart',
        defaultScope: 'provider',
        detailsExpanded: 'auto',
        detailsWindow: 'total',
        updateCheck: false,
      },
    })
    let tree = renderDialog(view.plugin)
    assert.equal(updateCheckOptionOf(tree, false).props['data-active'], 'true', 'the answered off state is adopted')

    // 开启 saves true without waiting for the silent check.
    updateCheckOptionOf(tree, true).props.onClick()
    await settle()
    assert.equal(lastCallWith(view.plugin, 'settingsUpdate').settings.updateCheck, true)
    tree = renderDialog(view.plugin)
    assert.equal(updateCheckOptionOf(tree, true).props['data-active'], 'true')
  } finally {
    view.plugin.dispose()
  }
})

test('「启动时检查更新」 defaults to ON when the Host payload omits the field', async () => {
  // providersFixture() carries no updateCheck at all, like an old Host payload:
  // the client must fall back to the default (on), not to off.
  const plugin = loadPlugin()
  try {
    const tree = await settleSettingsTab(plugin)
    assert.equal(updateCheckOptionOf(tree, true).props['data-active'], 'true', 'an omitted field means ON')
    assert.equal(updateCheckOptionOf(tree, false).props['data-active'], 'false')

    // Explicitly switching it off is still honored and persisted with the full
    // six-field settings object.
    updateCheckOptionOf(tree, false).props.onClick()
    await settle()
    assert.deepEqual(lastCallWith(plugin, 'settingsUpdate'), {
      action: 'settingsUpdate',
      settings: {
        labelStyle: 'short',
        defaultView: 'chart',
        defaultScope: 'provider',
        detailsExpanded: 'auto',
        detailsWindow: 'total',
        updateCheck: false,
      },
    })
    const updated = renderDialog(plugin)
    assert.equal(updateCheckOptionOf(updated, false).props['data-active'], 'true', 'the answered off state is adopted')
  } finally {
    plugin.dispose()
  }
})

test('the 更新检查 status line covers never / available / up-to-date / failed / checking', async () => {
  // No result yet: 尚未检查. The setting is off so no silent check starts.
  let view = await renderUpdateTab({ settings: { updateCheck: false } })
  try {
    const status = updateStatusOf(view.tree)
    assert.equal(status.props['data-update-status'], 'never', 'no update result means the never branch')
    assert.match(textOf(status), /尚未检查/)
    assert.equal(updateNpmLinkOf(status), undefined, 'no npm link without an available version')
  } finally {
    view.plugin.dispose()
  }

  // An available update: the version sentence plus the npm link.
  view = await renderUpdateTab({ providersUpdate: updateInfoFixture() })
  try {
    const status = updateStatusOf(view.tree)
    assert.equal(status.props['data-update-status'], 'available')
    assert.match(textOf(status), /发现新版本 v1\.4\.0（当前 v1\.3\.0）/)
    const link = updateNpmLinkOf(status)
    assert.ok(link, 'the npm link renders next to an available update')
    assert.equal(link.props.href, NPM_PACKAGE_PAGE)
    assert.equal(link.props.target, '_blank')
    assert.match(String(link.props.rel), /noreferrer/)
    assert.match(textOf(link), /打开 npm/)
  } finally {
    view.plugin.dispose()
  }

  // latest <= current: 已是最新版本.
  view = await renderUpdateTab({
    providersUpdate: updateInfoFixture({ latest: '1.3.0', available: false }),
  })
  try {
    const status = updateStatusOf(view.tree)
    assert.equal(status.props['data-update-status'], 'latest')
    assert.match(textOf(status), /已是最新版本 v1\.3\.0/)
    assert.equal(updateNpmLinkOf(status), undefined)
  } finally {
    view.plugin.dispose()
  }

  // A check that failed inside the Host: 检查失败 (retryable ⇒ 重试).
  view = await renderUpdateTab({
    providersUpdate: updateInfoFixture({
      latest: null,
      available: false,
      error: { code: 'network', message: 'registry unreachable', retryable: true },
    }),
  })
  try {
    const status = updateStatusOf(view.tree)
    assert.equal(status.props['data-update-status'], 'error')
    assert.match(textOf(status), /检查失败/)
    assert.ok(findElement(status, (element) => element.props?.['data-update-retry'] === 'true'), 'a retryable failure offers 重试')
    assert.equal(updateCheckNowOf(view.tree).props.disabled, false, 'the failure leaves 立即检查 usable')
  } finally {
    view.plugin.dispose()
  }

  // Defensive normalization: a version-less / hostile update never claims one.
  view = await renderUpdateTab({ providersUpdate: { available: true, current: 42, latest: {} } })
  try {
    assert.equal(updateStatusOf(view.tree).props['data-update-status'], 'never')
  } finally {
    view.plugin.dispose()
  }

  // An in-flight check: 正在检查 and a disabled button until the answer lands.
  // The setting is off so the management page does not start its own check.
  let resolveCheck
  view = await renderUpdateTab({
    settings: { updateCheck: false },
    answerUpdateCheck: () => new Promise((resolve) => {
      resolveCheck = resolve
    }),
  })
  try {
    updateCheckNowOf(view.tree).props.onClick()
    let checkingTree = renderDialog(view.plugin)
    const checking = updateStatusOf(checkingTree)
    assert.equal(checking.props['data-update-status'], 'checking')
    assert.match(textOf(checking), /正在检查/)
    assert.equal(updateCheckNowOf(checkingTree).props.disabled, true, 'the button is disabled while checking')
    resolveCheck({ ok: true, update: updateInfoFixture() })
    await settle()
    checkingTree = renderDialog(view.plugin)
    assert.equal(updateStatusOf(checkingTree).props['data-update-status'], 'available', 'the answer replaces the checking state')
  } finally {
    view.plugin.dispose()
  }
})

test('「立即检查」 calls the updateCheck bridge action and adopts the answer', async () => {
  // The setting is off so the only updateCheck call is the one this test clicks.
  const view = await renderUpdateTab({
    settings: { updateCheck: false },
    answerUpdateCheck: () => ({ ok: true, update: updateInfoFixture() }),
  })
  try {
    assert.equal(updateStatusOf(view.tree).props['data-update-status'], 'never')
    updateCheckNowOf(view.tree).props.onClick()
    await settle()
    assert.deepEqual(view.updateCheckCalls, [{ action: 'updateCheck' }], 'one updateCheck bridge call')
    const tree = renderDialog(view.plugin)
    const status = updateStatusOf(tree)
    assert.equal(status.props['data-update-status'], 'available', 'the answered update is adopted')
    assert.match(textOf(status), /发现新版本 v1\.4\.0/)
  } finally {
    view.plugin.dispose()
  }
})

test('a failed 「立即检查」 shows the existing management error and keeps the last result', async () => {
  let fail = true
  const view = await renderUpdateTab({
    // The setting is off so the click is the only updateCheck call.
    settings: { updateCheck: false },
    answerUpdateCheck: () =>
      fail
        ? {
            __httpStatus: 500,
            __body: {
              ok: false,
              error: { code: 'http', message: 'registry returned 503', retryable: true },
            },
          }
        : { ok: true, update: updateInfoFixture() },
  })
  try {
    updateCheckNowOf(view.tree).props.onClick()
    await settle()
    let tree = renderDialog(view.plugin)
    const error = findElement(tree, (element) => element.props?.['data-settings-error'] === 'true')
    assert.ok(error, 'the management error banner renders')
    assert.match(textOf(error), /用量服务返回了错误/, 'the wire error is localized')
    assert.match(textOf(error), /registry returned 503/, 'the Host message is shown')
    assert.equal(updateStatusOf(tree).props['data-update-status'], 'never', 'the failed call does not invent a result')
    assert.equal(updateCheckNowOf(tree).props.disabled, false, 'the button is usable for a retry')

    // A successful retry retires the stale banner and paints the result.
    fail = false
    updateCheckNowOf(tree).props.onClick()
    await settle()
    tree = renderDialog(view.plugin)
    assert.equal(
      findElement(tree, (element) => element.props?.['data-settings-error'] === 'true'),
      undefined,
      'a successful retry clears the check-failure banner',
    )
    assert.equal(updateStatusOf(tree).props['data-update-status'], 'available')
  } finally {
    view.plugin.dispose()
  }
})

test('an in-flight Host check answered as update:null is retried once instead of erroring', async () => {
  let calls = 0
  const view = loadUpdatePlugin({
    settings: { updateCheck: true },
    answerUpdateCheck: () => {
      calls += 1
      // The Host's first-ever check is still running: its single-flight answers
      // the last result (null) immediately.
      return calls === 1 ? { ok: true, update: null } : { ok: true, update: updateInfoFixture() }
    },
  })
  try {
    const tree = await settleSettingsTab(view.plugin)
    assert.equal(view.updateCheckCalls.length, 1)
    assert.equal(
      findElement(tree, (element) => element.props?.['data-settings-error'] === 'true'),
      undefined,
      'a null answer is not reported as a malformed response',
    )
    assert.equal(updateStatusOf(tree).props['data-update-status'], 'checking', 'the check stays in flight')

    // The one delayed retry resolves it without a second user action. (The
    // startup result-refresh timer shares the 1200ms delay; the check retry is
    // armed later, so take the last one.)
    const retries = view.plugin.timeouts.filter((timeout) => timeout.ms === 1200)
    assert.ok(retries.length >= 1, 'a single delayed retry is armed')
    retries[retries.length - 1].fn()
    await settle()
    assert.equal(view.updateCheckCalls.length, 2, 'exactly one retry')
    const done = renderDialog(view.plugin)
    assert.equal(updateStatusOf(done).props['data-update-status'], 'available', 'the retried answer is adopted')
  } finally {
    view.plugin.dispose()
  }
})

test('a startup result that lands after hello is read by one delayed providers refresh', async () => {
  let hostUpdate = null
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true, version: '1.3.0', update: hostUpdate }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') {
      return { ...providersFixture({ settings: persistedSettingsFixture({ updateCheck: true }) }), update: hostUpdate }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleDialog(plugin, 'opencode-go')
    assert.equal(versionUpdateOf(tree), undefined, 'the first bootstrap answered before the result existed')

    // The Host's own startup check finishes after hello + bootstrap.
    hostUpdate = updateInfoFixture()
    const refresh = plugin.timeouts.find((timeout) => timeout.ms === 1200)
    assert.ok(refresh, 'one delayed providers refresh is armed at startup')
    refresh.fn()
    await settle()
    tree = await settleDialog(plugin, 'opencode-go')
    assert.equal(
      versionUpdateOf(tree).props['data-update-version-status'],
      'available',
      'the delayed refresh surfaces the version-line status without the management page',
    )
  } finally {
    plugin.dispose()
  }
})

test('turning the startup check on surfaces the Host result shortly after, without a registry call', async () => {
  let hostUpdate = null
  let hostSetting = false
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true, version: '1.3.0', update: hostUpdate }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') {
      return {
        ...providersFixture({ settings: persistedSettingsFixture({ updateCheck: hostSetting }) }),
        update: hostUpdate,
        updatePackageUrl: undefined,
      }
    }
    if (payload.action === 'settingsUpdate') {
      hostSetting = payload.settings.updateCheck === true
      // The Host starts its background check after saving; this answer still
      // carries no result, exactly like the real single-flight behaviour.
      return {
        ...providersFixture({ settings: persistedSettingsFixture({ updateCheck: hostSetting }) }),
        update: hostUpdate,
      }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    let tree = await settleSettingsTab(plugin)
    assert.equal(updateCheckOptionOf(tree, false).props['data-active'], 'true')
    updateCheckOptionOf(tree, true).props.onClick()
    await settle()
    tree = renderDialog(plugin)
    assert.equal(updateStatusOf(tree).props['data-update-status'], 'never', 'the settings answer has no result yet')

    // The Host check finishes a moment later; the delayed local providers read
    // picks it up without the client asking the registry itself.
    hostUpdate = updateInfoFixture()
    const refresh = plugin.timeouts.filter((timeout) => timeout.ms === 1200)
    assert.ok(refresh.length >= 1, 'a delayed providers refresh is armed')
    refresh[refresh.length - 1].fn()
    await settle()
    assert.equal(
      actions(plugin).filter((action) => action === 'updateCheck').length,
      0,
      'the client never called the registry action',
    )
    tree = renderDialog(plugin)
    assert.equal(updateStatusOf(tree).props['data-update-status'], 'available', 'the delayed read adopts the result')
  } finally {
    plugin.dispose()
  }
})

test('the management page runs ONE silent check while the default-on setting is enabled', async () => {
  const view = loadUpdatePlugin() // default: 「启动时检查更新」 is ON
  try {
    let tree = await settleSettingsTab(view.plugin)
    assert.equal(view.updateCheckCalls.length, 1, 'opening the page checks once')
    assert.equal(updateStatusOf(tree).props['data-update-status'], 'available', 'the silent result is shown')

    // Reopening the management page / refreshing the list never checks again.
    backButtonOf(tree).props.onClick()
    tree = renderDialog(view.plugin)
    manageButtonOf(tree).props.onClick()
    await settle()
    tree = renderDialog(view.plugin)
    assert.equal(view.updateCheckCalls.length, 1, 'the one-shot guard prevents a second silent check')
    // 管理 reopens on 供应商配置; switch back to 插件设置 for the status row.
    tree = switchManageTab(view.plugin, tree, 'settings')
    assert.equal(updateStatusOf(tree).props['data-update-status'], 'available')
    assert.equal(view.updateCheckCalls.length, 1, 'switching the tab does not check either')
  } finally {
    view.plugin.dispose()
  }

  // With the setting off the page must stay silent.
  const off = loadUpdatePlugin({ settings: { updateCheck: false } })
  try {
    await settleSettingsTab(off.plugin)
    assert.equal(off.updateCheckCalls.length, 0, 'an off setting never checks on open')
  } finally {
    off.plugin.dispose()
  }
})

test('the plugin version line shows the update status (available / up to date / silent)', async () => {
  // An available release: 「 · 有新版本 vX」 next to the version, the phrase is a
  // real link to the npm page.
  const available = loadUpdatePlugin({ helloUpdate: updateInfoFixture() })
  try {
    const tree = await settleDialog(available.plugin, 'opencode-go')
    const line = versionLineOf(tree)
    assert.ok(line, 'the plugin-version line renders')
    assert.match(textOf(line), /插件 v1\.3\.0/, 'the plugin version comes from the hello envelope')
    assert.match(textOf(line), /有新版本 v1\.4\.0/, 'the available version is appended to the version line')
    const status = versionUpdateOf(tree)
    assert.equal(status.props['data-update-version-status'], 'available')
    const link = updateNpmLinkOf(status)
    assert.ok(link, 'the new version number is a real link')
    assert.match(textOf(link), /^v1\.4\.0/, 'the version number itself is the link text')
    assert.equal(link.props.href, NPM_PACKAGE_PAGE)
    assert.equal(link.props.target, '_blank')
    assert.match(String(link.props.rel), /noreferrer/)
    // The old footer line is gone (v1.3.1 moved the status to the version line).
    assert.equal(
      findElement(tree, (element) => element.props?.['data-update-line'] === 'true'),
      undefined,
      'the footer no longer repeats the update',
    )

    // The en copy renders the same version-line status.
    const enT = translatorOf(available.plugin.dictionaries['dsh-tokenlens'].en)
    const enLine = versionLineOf(dialogOf(available.plugin).component({ sessionId: 'session-1', t: enT }))
    assert.match(textOf(enLine), /Plugin v1\.3\.0/)
    assert.match(textOf(enLine), /New version v1\.4\.0/)
  } finally {
    available.plugin.dispose()
  }

  // Up to date: 「 · 已是最新版本」, no link.
  const upToDate = loadUpdatePlugin({ helloUpdate: updateInfoFixture({ latest: '1.3.0', available: false }) })
  try {
    const tree = await settleDialog(upToDate.plugin, 'opencode-go')
    assert.equal(versionUpdateOf(tree).props['data-update-version-status'], 'latest')
    assert.match(textOf(versionLineOf(tree)), /已是最新版本/)
    assert.equal(updateNpmLinkOf(tree), undefined, 'an up-to-date result adds no link')
  } finally {
    upToDate.plugin.dispose()
  }

  // A failed check shows nothing (never a misleading status).
  const failed = loadUpdatePlugin({
    helloUpdate: updateInfoFixture({
      latest: null,
      available: false,
      error: { code: 'network', message: 'registry unreachable', retryable: true },
    }),
  })
  try {
    const tree = await settleDialog(failed.plugin, 'opencode-go')
    assert.equal(versionUpdateOf(tree), undefined, 'a check error adds no version status')
  } finally {
    failed.plugin.dispose()
  }

  // No result at all (old Host / not checked yet): nothing, no crash.
  const none = loadPlugin()
  try {
    const tree = await settleDialog(none, 'opencode-go')
    assert.equal(versionUpdateOf(tree), undefined, 'no update result adds no version status')
  } finally {
    none.dispose()
  }

  // The user explicitly disabled the setting: stay silent even with a result.
  const disabled = loadUpdatePlugin({ helloUpdate: updateInfoFixture(), settings: { updateCheck: false } })
  try {
    const tree = await settleDialog(disabled.plugin, 'opencode-go')
    assert.equal(versionUpdateOf(tree), undefined, 'a disabled setting hides the version status')
  } finally {
    disabled.plugin.dispose()
  }

  // A providers payload carrying the result also feeds the version line, and the
  // Host-advertised npm page wins for the link.
  const advertised = loadUpdatePlugin({
    providersUpdate: updateInfoFixture(),
    updatePackageUrl: 'https://npm.example.test/dsh-tokenlens',
  })
  try {
    const tree = await settleDialog(advertised.plugin, 'opencode-go')
    const link = updateNpmLinkOf(versionUpdateOf(tree))
    assert.equal(link.props.href, 'https://npm.example.test/dsh-tokenlens', 'the advertised npm page wins')
  } finally {
    advertised.plugin.dispose()
  }
})

test('a stale hello version is refreshed by the providers payload version', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') return { ok: true, version: '1.3.0' }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') {
      return { ...providersFixture({ settings: persistedSettingsFixture({ updateCheck: false }) }), version: '1.3.2' }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    assert.match(textOf(versionLineOf(tree)), /插件 v1\.3\.2/, 'the answered Host version wins over the stale hello')
  } finally {
    plugin.dispose()
  }
})

test('a newer check current version refreshes the stale hello label', async () => {
  const plugin = loadPlugin((payload) => {
    if (payload.action === 'hello') {
      return {
        ok: true,
        version: '1.3.0',
        update: updateInfoFixture({ current: '1.3.2', latest: '1.3.2', available: false }),
      }
    }
    if (payload.action === 'stats') return { ok: true, stats: statsFixture() }
    if (payload.action === 'providers') {
      return { ...providersFixture({ settings: persistedSettingsFixture({ updateCheck: true }) }) }
    }
    return { ok: true, snapshot: snapshotFixture(payload.providerId) }
  })
  try {
    const tree = await settleDialog(plugin, 'opencode-go')
    assert.match(textOf(versionLineOf(tree)), /插件 v1\.3\.2/, 'update.current is the fresher Host version')
    assert.match(textOf(versionLineOf(tree)), /已是最新版本/)
  } finally {
    plugin.dispose()
  }
})
