/**
 * dsh-tokenlens — Host half (v2, provider-aware).
 *
 * Serves plan usage for the provider the user currently selected:
 *
 *   - `opencode-go`  — OpenCode / Go Plus allowance windows (percentages);
 *   - `commandcode`  — Command Code 5-hour/weekly dollars + monthly credits;
 *   - `deepseek`     — DeepSeek platform balance (no allowance windows).
 *
 * Three consumers, one cache:
 *
 *   - the browser half over a Connection Fetch route (`POST /api/tokenlens`)
 *     paints the composer chip and the detail dialog (usage + token statistics);
 *   - the agent through the `tokenlens_usage` tool;
 *   - other plugins through the `planUsage` service (also exposed as
 *     `tokenlens`).
 *
 * The Host is the only half that touches the credential store and the network.
 * Wire snapshots never carry a key, only its reference and source.
 */
import { buildSnapshot, asCacheHit, asStaleCache, classifyStatus, errorToWire, isFresh, UsageError } from './lib/go-usage.mjs'
import { ADAPTERS, PROVIDER_DEFAULTS, adapterFor, canonicalProviderId, providerConfig } from './lib/providers.mjs'
import { DEFAULT_KEY_REF, dshHomeOf, resolveApiKey } from './lib/key-source.mjs'
import { createUsageStats } from './lib/usage-stats.mjs'
import { buildIntelligence } from './lib/intelligence.mjs'
import { createAaBaseline } from './lib/aa-baseline.mjs'
// v1.32.0: the canary PROBE was removed. `lib/canary.mjs` stays because the
// on-demand 官方对照 still needs the same graded task set.
import { CANARY_ANCHOR_IDS, CANARY_BASE_URLS, canaryItemsFor, canarySetVersionFor, runCanary } from './lib/canary.mjs'
import { defaultIntelligenceFile, loadIntelligenceStore, saveIntelligenceStore } from './lib/intelligence-store.mjs'
import { FINGERPRINT_VERSION, collectFingerprint, compareFingerprint } from './lib/fingerprint.mjs'
import { pairRecord } from './lib/official.mjs'
import { defaultPairFile, latestPairFor, loadPairs, recordPair, savePairs } from './lib/pair-store.mjs'
import {
  defaultFingerprintFile,
  fingerprintOf,
  loadFingerprints,
  recordFingerprint,
  saveFingerprints,
} from './lib/fingerprint-store.mjs'
import {
  DEFAULT_SETTINGS,
  DETAILS_DEFAULTS,
  DETAILS_WINDOWS,
  DISPLAY_VIEWS,
  LABEL_STYLES,
  STATS_SCOPES,
  WORKSPACE_ID_MAX,
  defaultProviderStoreFile,
  isWorkspaceId,
  loadProviderStore,
  mergeProviderOverride,
  sanitizeSettings,
  saveProviderStore,
} from './lib/provider-store.mjs'
import { makeCustomAdapter, sanitizeUsageBaseURL, validateCustomProvider } from './lib/custom-provider.mjs'
import { capsForModels, designPlanCostUsd } from './lib/design-plan-cost.mjs'
import {
  DESIGN_PLAN_RATES_RETRY_MS,
  DESIGN_PLAN_RATES_TTL_MS,
  DESIGN_PLAN_RATES_URL,
  defaultDesignPlanRatesFile,
  designPlanRatesAreFresh,
  fetchDesignPlanRates,
  loadDesignPlanRates,
  saveDesignPlanRates,
} from './lib/design-plan-rates.mjs'
import {
  defaultDesignPlanLedgerFile,
  loadLedger,
  observeDesignPlan,
  saveLedger,
  summarizeDesignPlan,
} from './lib/design-plan-ledger.mjs'
import { redactEndpoint, redactPaths, redactTextPaths } from './lib/redact.mjs'
import { UPDATE_CHECK_URL, UPDATE_PACKAGE_URL, buildUpdateInfo, parseLatestVersion } from './lib/update-check.mjs'

/**
 * The one browser-facing route this plugin owns.
 *
 * It lives under `/api`, the prefix route `@deepseek-ai/dsh-client-connection`
 * mounts: that route applies the Host/Origin fence and browser authentication
 * before dispatching to a registered exact Fetch path.
 */
export const BRIDGE = '/api/tokenlens'

/** Every action the browser bridge accepts. */
export const ACTIONS = [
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
  // v1.9.0: manual "measure now" for the canary probe.
  // v1.11.0: the management page's AI-settings save (AA key + official target).
  'intelligenceUpdate',
  // v1.34.4: manual "refresh now" for the public AA baseline.
  'baselineRefresh',
  // v1.33.0: the DeepSeek account balance for the sidebar foot. Its own action
  // because it must NOT touch the provider the dialog is showing (a `snapshot`
  // would rewrite the remembered provider and hijack the chip).
  'accountBalance',
]

/** The tool-facing subset (a model has no reason to announce a browser). */
export const TOOL_ACTIONS = ['snapshot', 'refresh', 'stats', 'diagnostics', 'status', 'updateCheck']

/** Optional services; every one is probed with `ctx.get` at use time. */
export const inject = []

/** Plugin name, for diagnostics and status files. */
export const PLUGIN_NAME = 'dsh-tokenlens'

/** Plugin version; mirrors package.json (kept here so diagnostics need no fs read). */
export const PLUGIN_VERSION = '1.35.0'

/**
 * Providers whose monthly allowance depends on the SELECTED model (v1.7.6).
 *
 * Only these need their cached snapshot dropped when the picker changes: for
 * everyone else a model switch does not alter a single number, so refetching
 * would be pure waste.
 */
const MODEL_SENSITIVE_ALLOWANCE = new Set(['commandcode'])

/** Env var that holds a free Artificial Analysis key unless overridden (v1.8.0). */
const DEFAULT_INTELLIGENCE_API_KEY_REF = 'AA_API_KEY'

/** Documented defaults; every field of the raw row config is optional. */
const DEFAULTS = {
  enabled: true,
  defaultProvider: 'opencode-go',
  minRefreshIntervalMs: 20_000,
  timeoutMs: 15_000,
  pollIntervalMs: 120_000,
  statusFile: '',
  // Empty selects $DSH_HOME/dsh-tokenlens/providers.json.
  providerStoreFile: '',
  // Empty selects $DSH_HOME/dsh-tokenlens/design-plan-ledger.json.
  designPlanLedgerFile: '',
  // Live Design Plan multipliers (v1.35.0): empty selects the official rates
  // page and $DSH_HOME/dsh-tokenlens/design-plan-rates.json.
  designPlanRatesFile: '',
  designPlanRatesUrl: '',
  designPlanRatesTtlMs: DESIGN_PLAN_RATES_TTL_MS,
  stats: {
    enabled: true,
    ttlMs: 30_000,
    cacheFile: '',
    dshHome: '',
    harnesses: { dsh: true, zcode: true, opencode: true, workbuddy: true, qoder: true },
    // Hide a harness whose local store is gone (uninstalled) instead of showing
    // a permanent zero row. Temporary read errors still surface an error row.
    showUninstalled: false,
    zcode: {
      dbPath: '',
      // ZCode provider ids that are known to be a DSH provider route.
      providerAliases: { 'opencode-go-chat': 'opencode-go' },
    },
    opencode: {
      dbPath: '',
      // OpenCode CLI provider ids are its own routes (zen/custom); map any that
      // are known to be a DSH provider route here. Empty by default.
      providerAliases: {},
    },
    workbuddy: {
      root: '',
      // WorkBuddy stores no provider id (model ids only), so these stay unmapped.
      providerAliases: {},
    },
    qoder: {
      home: '',
      // Qoder custom providers are resolved from settings.json base URLs
      // (api.commandcode.ai → commandcode) before these aliases apply.
      providerAliases: {},
    },
    // v1.8.0: the model health card. Passive signals need no key at all; the
    // public baseline (Artificial Analysis' Intelligence Index, attribution
    // required) is only fetched when a free AA key is configured.
    intelligence: {
      enabled: true,
      apiKey: '',
      apiKeyRef: 'AA_API_KEY',
      maxModels: 4,
      // v1.31.2: the official endpoint used by the "official comparison" run.
      // OFF by default: it spends tokens and needs a separate official key.
      official: {
        enabled: false,
        baseURL: '',
        modelId: '',
        apiKey: '',
        apiKeyRef: 'OFFICIAL_API_KEY',
      },
    },
  },
  providers: {},
}

/** Merge the raw loader-row config over the defaults. */
export function normalize(raw) {
  const value = raw !== null && typeof raw === 'object' ? raw : {}
  const text = (input, fallback) =>
    typeof input === 'string' && input.trim() !== '' ? input.trim() : fallback
  const nonNegative = (input, fallback) =>
    Number.isSafeInteger(input) && input >= 0 ? input : fallback
  const positive = (input, fallback) =>
    Number.isSafeInteger(input) && input > 0 ? input : fallback

  const configured = value.providers !== null && typeof value.providers === 'object' ? value.providers : {}
  const providers = {}
  for (const id of Object.keys(PROVIDER_DEFAULTS)) {
    const merged = providerConfig(id, configured[id])
    // v1 compatibility: the flat fields configured the OpenCode route.
    if (id === 'opencode-go') {
      const legacy = {
        baseURL: value.baseURL,
        usagePath: value.usagePath,
        apiKeyRef: value.apiKeyRef,
        apiKey: value.apiKey,
      }
      for (const [key, entry] of Object.entries(legacy)) {
        if (typeof entry === 'string' && entry.trim() !== '') merged[key] = entry.trim()
      }
    }
    merged.enabled = merged.enabled !== false
    providers[id] = merged
  }

  const statsRaw = value.stats !== null && typeof value.stats === 'object' ? value.stats : {}
  const harnessesRaw =
    statsRaw.harnesses !== null && typeof statsRaw.harnesses === 'object' ? statsRaw.harnesses : {}
  const zcodeRaw = statsRaw.zcode !== null && typeof statsRaw.zcode === 'object' ? statsRaw.zcode : {}
  const opencodeRaw =
    statsRaw.opencode !== null && typeof statsRaw.opencode === 'object' ? statsRaw.opencode : {}
  const workbuddyRaw =
    statsRaw.workbuddy !== null && typeof statsRaw.workbuddy === 'object' ? statsRaw.workbuddy : {}
  const qoderRaw = statsRaw.qoder !== null && typeof statsRaw.qoder === 'object' ? statsRaw.qoder : {}
  const intelligenceRaw =
    statsRaw.intelligence !== null && typeof statsRaw.intelligence === 'object' ? statsRaw.intelligence : {}
  const requestedDefault = text(value.defaultProvider, DEFAULTS.defaultProvider)
  const defaultProvider =
    providers[requestedDefault]?.enabled === true ? requestedDefault : firstEnabledProvider(providers)

  return {
    enabled: value.enabled !== false,
    defaultProvider,
    minRefreshIntervalMs: nonNegative(value.minRefreshIntervalMs, DEFAULTS.minRefreshIntervalMs),
    timeoutMs: positive(value.timeoutMs, DEFAULTS.timeoutMs),
    pollIntervalMs: nonNegative(value.pollIntervalMs, DEFAULTS.pollIntervalMs),
    statusFile: typeof value.statusFile === 'string' ? value.statusFile : DEFAULTS.statusFile,
    providerStoreFile:
      typeof value.providerStoreFile === 'string' ? value.providerStoreFile : DEFAULTS.providerStoreFile,
    designPlanLedgerFile:
      typeof value.designPlanLedgerFile === 'string'
        ? value.designPlanLedgerFile
        : DEFAULTS.designPlanLedgerFile,
    designPlanRatesFile:
      typeof value.designPlanRatesFile === 'string' ? value.designPlanRatesFile : DEFAULTS.designPlanRatesFile,
    designPlanRatesUrl:
      typeof value.designPlanRatesUrl === 'string' ? value.designPlanRatesUrl : DEFAULTS.designPlanRatesUrl,
    designPlanRatesTtlMs: nonNegative(value.designPlanRatesTtlMs, DEFAULTS.designPlanRatesTtlMs),
    stats: {
      enabled: statsRaw.enabled !== false,
      ttlMs: nonNegative(statsRaw.ttlMs, DEFAULTS.stats.ttlMs),
      cacheFile: typeof statsRaw.cacheFile === 'string' ? statsRaw.cacheFile : DEFAULTS.stats.cacheFile,
      dshHome: typeof statsRaw.dshHome === 'string' ? statsRaw.dshHome : DEFAULTS.stats.dshHome,
      showUninstalled: statsRaw.showUninstalled === true,
      // Which local harnesses feed the token statistics. Every external harness
      // is read-only and degrades to an "unavailable" row when its store is
      // absent (e.g. an uninstalled harness or a moved database).
      harnesses: {
        dsh: harnessesRaw.dsh !== false,
        zcode: harnessesRaw.zcode !== false,
        opencode: harnessesRaw.opencode !== false,
        workbuddy: harnessesRaw.workbuddy !== false,
        qoder: harnessesRaw.qoder !== false,
      },
      zcode: {
        dbPath: typeof zcodeRaw.dbPath === 'string' ? zcodeRaw.dbPath : DEFAULTS.stats.zcode.dbPath,
        providerAliases: normalizeAliases(zcodeRaw.providerAliases, DEFAULTS.stats.zcode.providerAliases),
      },
      opencode: {
        dbPath: typeof opencodeRaw.dbPath === 'string' ? opencodeRaw.dbPath : DEFAULTS.stats.opencode.dbPath,
        providerAliases: normalizeAliases(
          opencodeRaw.providerAliases,
          DEFAULTS.stats.opencode.providerAliases,
        ),
      },
      workbuddy: {
        root: typeof workbuddyRaw.root === 'string' ? workbuddyRaw.root : DEFAULTS.stats.workbuddy.root,
        providerAliases: normalizeAliases(
          workbuddyRaw.providerAliases,
          DEFAULTS.stats.workbuddy.providerAliases,
        ),
      },
      qoder: {
        home: typeof qoderRaw.home === 'string' ? qoderRaw.home : DEFAULTS.stats.qoder.home,
        providerAliases: normalizeAliases(qoderRaw.providerAliases, DEFAULTS.stats.qoder.providerAliases),
      },
      // v1.8.0: the model health card (passive signals) and its optional public
      // baseline. `apiKey` is a literal key, `apiKeyRef` names an env var; the
      // card works without either (it simply shows no public baseline).
      intelligence: {
        enabled: intelligenceRaw.enabled !== false,
        apiKey: typeof intelligenceRaw.apiKey === 'string' ? intelligenceRaw.apiKey.trim() : '',
        apiKeyRef:
          typeof intelligenceRaw.apiKeyRef === 'string' && intelligenceRaw.apiKeyRef.trim() !== ''
            ? intelligenceRaw.apiKeyRef.trim()
            : DEFAULT_INTELLIGENCE_API_KEY_REF,
        maxModels: Number.isSafeInteger(intelligenceRaw.maxModels) && intelligenceRaw.maxModels > 0
          ? Math.min(8, intelligenceRaw.maxModels)
          : DEFAULTS.stats.intelligence.maxModels,
        official: normalizeOfficial(intelligenceRaw.official),
      },
    },
    providers,
  }
}

/**
 * The official-comparison config (v1.31.2).
 *
 * `baseURL` / `modelId` / the key are explicit: guessing an "official" host for
 * an arbitrary relay would silently compare against the wrong thing.
 */
function normalizeOfficial(raw) {
  const value = raw !== null && typeof raw === 'object' ? raw : {}
  const official = DEFAULTS.stats.intelligence.official
  const text = (input, fallback) => (typeof input === 'string' ? input.trim() : fallback)
  return {
    enabled: value.enabled === true,
    baseURL: text(value.baseURL, official.baseURL),
    modelId: text(value.modelId, official.modelId),
    apiKey: text(value.apiKey, official.apiKey),
    apiKeyRef: text(value.apiKeyRef, official.apiKeyRef) || official.apiKeyRef,
  }
}

/** A `{ harnessProviderId: dshProviderId }` map, defaults included. */
function normalizeAliases(raw, defaults = {}) {
  const aliases = { ...defaults }
  if (raw !== null && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof key === 'string' && key.trim() !== '' && typeof value === 'string' && value.trim() !== '') {
        aliases[key.trim()] = value.trim()
      }
    }
  }
  return aliases
}

/** The first enabled supported provider, or null when every one is disabled. */
function firstEnabledProvider(providers) {
  for (const id of Object.keys(PROVIDER_DEFAULTS)) {
    if (providers[id]?.enabled === true) return id
  }
  return null
}

/** The user-agent the plugin introduces itself with (upstream asks for a stable id). */
const USER_AGENT = `dsh-tokenlens/${PLUGIN_VERSION}`

/**
 * Plugin body.
 * @param ctx - Host context owning this plugin instance.
 * @param rawConfig - the Loader row's raw `config`.
 */
export function apply(ctx, rawConfig) {
  const config = normalize(rawConfig)
  if (!config.enabled) return

  const log = (level, message) => {
    try {
      const logger = ctx.get('logger')
      if (logger !== null && logger !== undefined && typeof logger[level] === 'function') {
        logger[level](`dsh-tokenlens: ${message}`)
      }
    } catch {
      /* logging never breaks the plugin */
    }
  }
  const warn = (message) => log('warn', message)

  /** Scrub absolute paths out of free-form error strings before they leave the Host. */
  function scrubMessagePaths(value, depth = 0) {
    if (depth > 12) return value
    if (typeof value === 'string') return redactTextPaths(value)
    if (Array.isArray(value)) return value.map((entry) => scrubMessagePaths(entry, depth + 1))
    if (value !== null && typeof value === 'object') {
      const out = {}
      for (const [key, entry] of Object.entries(value)) out[key] = scrubMessagePaths(entry, depth + 1)
      return out
    }
    return value
  }

  /** Live state, surfaced through `diagnostics` so a check needs no log file. */
  const state = {
    caches: new Map(), // providerId 鈫?{ snapshot, fetchedAtMs }
    flights: new Map(), // providerId 鈫?shared single-flight promise
    lastErrors: new Map(), // providerId 鈫?wire error of the last failed attempt
    lastAttempts: new Map(), // providerId 鈫?ISO of the last upstream attempt
    keys: new Map(), // providerId 鈫?{ ref, source, detail } (never the secret)
    requestCounts: new Map(), // providerId 鈫?successful reads
    subscribers: new Set(),
    // v1.7.2: the model the browser last reported per provider, so per-model
    // monthly allowances resolve without a round-trip of their own.
    selectedModels: new Map(),
    // v1.7.2: providerId → local day ('YYYY-MM-DD') the current plan period
    // started, used to anchor the 「最近X天（套餐购买日起算）」 statistics window.
    subscriptionStarts: new Map(),
    client: null, // last browser `hello`
    // Optional startup update check (settings.updateCheck): the last result
    // `{current, latest, available, checkedAt, error}` or null before the first
    // check. Never fetched unless the user enables the setting.
    update: null,
    updateChecking: false,
    bridge: { found: false, registered: false, path: BRIDGE, error: null },
    poll: { timer: null },
    status: { timer: null },
    disposed: false,
  }

  // ---- status file ---------------------------------------------------------

  /**
   * Optional JSON status file.
   *
   * A live Host plugin has no channel back to whoever is watching it: the tool
   * only becomes callable on the next agent step, and the browser route needs
   * the page's own authentication. One small JSON file per life event makes
   * activation, bridge registration and refresh failures inspectable from
   * outside the process.
   */
  let statusLatest = null
  async function flushStatus() {
    if (config.statusFile === '' || state.disposed) return
    try {
      const { mkdir, writeFile, rename } = await import('node:fs/promises')
      const { dirname } = await import('node:path')
      const target = config.statusFile
      const temporary = `${target}.${process.pid}.${Date.now().toString(36)}.tmp`
      await mkdir(dirname(target), { recursive: true })
      await writeFile(temporary, JSON.stringify(redactPaths(statusLatest), null, 2), { encoding: 'utf8', mode: 0o600 })
      try {
        await rename(temporary, target)
      } catch (error) {
        try {
          const { unlink } = await import('node:fs/promises')
          await unlink(temporary)
        } catch {
          /* best-effort cleanup */
        }
        throw error
      }
    } catch (error) {
      warn(`cannot write the status file: ${String(error?.message ?? error)}`)
    }
  }

  /** Record one status payload; the physical write is coalesced. */
  function noteStatus(phase, extra = {}) {
    const cached = state.caches.get(activeProviderId())
    statusLatest = {
      plugin: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      at: new Date().toISOString(),
      pid: process.pid,
      phase,
      bridge: { ...state.bridge },
      defaultProvider: config.defaultProvider,
      activeProvider: activeProviderId(),
      providerStoreFile,
      providerStoreSettings: sanitizeSettings(providerStore.settings),
      customProviderCount: Object.keys(customProviderDefs()).length,
      client: state.client,
      subscribers: state.subscribers.size,
      poll: { running: state.poll.timer !== null, intervalMs: config.pollIntervalMs },
      lastError: state.lastErrors.get(activeProviderId()) ?? null,
      // Persistent usage summary: a later phase (stats, client) must not erase
      // the last known windows from the diagnostics file.
      snapshot:
        cached === undefined
          ? null
          : {
              provider: cached.snapshot.provider,
              plan: cached.snapshot.plan,
              windows: cached.snapshot.windows,
              balance: cached.snapshot.balance,
              credits: cached.snapshot.credits,
              fetchedAt: cached.snapshot.fetchedAt,
            },
      ...extra,
    }
    if (config.statusFile === '') return
    if (state.status.timer !== null) return
    state.status.timer = setTimeout(() => {
      state.status.timer = null
      void flushStatus()
    }, 120)
    state.status.timer.unref?.()
  }

  // ---- provider plumbing ---------------------------------------------------

  const providerStoreFile =
    config.providerStoreFile !== '' ? config.providerStoreFile : defaultProviderStoreFile(dshHomeOf(process.env))
  let providerStore = loadProviderStore(providerStoreFile)

  // Design Plan period ledger (v1.5.0): OpenDesign serves rolling 5h/7d windows
  // but no period-usage endpoint, so the Host accumulates what it observes.
  const designPlanLedgerFile =
    config.designPlanLedgerFile !== ''
      ? config.designPlanLedgerFile
      : defaultDesignPlanLedgerFile(dshHomeOf(process.env))
  let designPlanLedger = loadLedger(designPlanLedgerFile)

  // Live Design Plan multipliers (v1.35.0). The cache is re-read at most once
  // per TTL; a failed fetch keeps the previous cache (or the bundled table) and
  // waits for the retry backoff.
  const designPlanRatesFile =
    config.designPlanRatesFile !== ''
      ? config.designPlanRatesFile
      : defaultDesignPlanRatesFile(dshHomeOf(process.env))
  const designPlanRatesUrl =
    config.designPlanRatesUrl !== '' ? config.designPlanRatesUrl : DESIGN_PLAN_RATES_URL
  let designPlanRates = loadDesignPlanRates(designPlanRatesFile)
  let designPlanRatesRetryAt = 0
  let designPlanRatesInFlight = null

  /**
   * Fold one OpenDesign observation into the period ledger.
   *
   * `designPlan` is the provider read's extra context (period bounds + credits
   * rate + the upstream window rows); it is absent for every other provider and
   * whenever the quota route was unreadable, in which case nothing is recorded.
   */
  function recordDesignPlan(designPlan, now) {
    if (designPlan === null || typeof designPlan !== 'object') return
    const folded = observeDesignPlan(designPlanLedger, {
      periodStart: designPlan.periodStart,
      periodEnd: designPlan.periodEnd,
      creditsPerUsd: designPlan.creditsPerUsd,
      windows: designPlan.windows,
      now,
    })
    if (!folded.changed) return
    try {
      designPlanLedger = saveLedger(designPlanLedgerFile, folded.ledger)
      noteStatus('design-plan-ledger', { designPlanLedgerFile })
    } catch (error) {
      // A ledger write must never break a usage read: keep the in-memory fold.
      designPlanLedger = folded.ledger
      warn(`design plan ledger write failed: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * The period estimate for the open-design snapshot, or null.
   *
   * v1.6.0: the dollar figure is the documented LIST-PRICE value of the tokens
   * this period consumed, not `usedCredits / creditsPerUsd`. The latter assumes
   * a 1x burn rate while the documented multipliers range 0.25x–4x, which made
   * the number incomparable with the published caps (2x too low for DeepSeek
   * V4.1 Flash, 4x too high for GPT-6 Luna). The token usage comes from the
   * same local session-log stats the rest of the dialog uses.
   */
  async function designPlanSummaryFor(providerId, designPlan, now = Date.now()) {
    if (canonicalProviderId(providerId) !== 'open-design') return null
    const periodStart = designPlan?.periodStart
    if (typeof periodStart !== 'string' || periodStart === '') return null
    const pricing = await designPlanPricing()
    // v1.34.9: `now` lets the ledger decide which weekly windows SHOULD have
    // been observed so far, so a middle gap (plugin not running for a week)
    // marks the estimate incomplete instead of claiming full coverage.
    return summarizeDesignPlan(designPlanLedger, periodStart, { ...(pricing ?? {}), now })
  }

  /**
   * Live Design Plan multipliers from the official model-credits page (v1.35.0).
   *
   * The bundled table carries the current limited-time 0.42x for
   * `deepseek-v4.1-flash-1214`; when that promotion ends and the page says 0.5x
   * again, this sync picks the new value up without a plugin release. The HTML
   * is fetched at most once per TTL; a failed fetch keeps the last good cache
   * (or the bundled table) and retries after `DESIGN_PLAN_RATES_RETRY_MS`.
   * Returns the live `rates` map or `null` (bundled table applies).
   */
  async function ensureDesignPlanRates() {
    const now = Date.now()
    if (designPlanRatesAreFresh(designPlanRates, now, config.designPlanRatesTtlMs)) {
      return designPlanRates.rates
    }
    if (now < designPlanRatesRetryAt) return designPlanRates?.rates ?? null
    if (designPlanRatesInFlight !== null) {
      try {
        const doc = await designPlanRatesInFlight
        return doc?.rates ?? designPlanRates?.rates ?? null
      } catch {
        return designPlanRates?.rates ?? null
      }
    }
    designPlanRatesInFlight = fetchDesignPlanRates(designPlanRatesUrl)
    try {
      const doc = await designPlanRatesInFlight
      designPlanRates = doc
      designPlanRatesRetryAt = 0
      try {
        saveDesignPlanRates(designPlanRatesFile, doc)
      } catch (error) {
        log('warn', `design-plan rates cache write failed: ${String(error?.message ?? error)}`)
      }
      noteStatus('design-plan-rates', {
        fetchedAt: doc.fetchedAt,
        models: Object.keys(doc.rates).length,
      })
      log('info', `design-plan rates synced: ${Object.keys(doc.rates).length} models`)
      return doc.rates
    } catch (error) {
      designPlanRatesRetryAt = Date.now() + DESIGN_PLAN_RATES_RETRY_MS
      log('warn', `design-plan rates sync failed: ${String(error?.message ?? error)}`)
      return designPlanRates?.rates ?? null
    } finally {
      designPlanRatesInFlight = null
    }
  }

  /**
   * The documented-price context of the current billing period.
   *
   * Reads the per-model token buckets for `open-design` from the local stats
   * (scoped to this period by the day histograms' own totals) and converts them
   * with the documented list prices, then derives the effective multiplier the
   * account is burning at. Multipliers come from the live sync when available,
   * falling back to the bundled table; unit prices stay in the bundled table.
   * Every failure degrades to `null`s, never to a throw: a pricing problem must
   * not hide the credits/balance the Host already has.
   */
  async function designPlanPricing() {
    if (statsService === null) return null
    let stats = null
    try {
      stats = await statsService.get({ fresh: false })
    } catch {
      return null
    }
    // v1.35.0: live multipliers (0.42x promo → 0.5x once it ends, …). Awaiting
    // here means a stale cache triggers at most one page read per TTL; while
    // offline the last good cache or the bundled table still answers.
    const liveRates = await ensureDesignPlanRates()
    // `last30Days` is the closest wire window to a billing period (this account's
    // is 2026-11-02 → 12-02) and it carries the per-token-kind split the
    // documented prices need.
    const models = Object.create(null)
    for (const entry of Array.isArray(stats?.models) ? stats.models : []) {
      if (canonicalProviderId(entry?.providerId) !== 'open-design') continue
      const modelId = typeof entry.modelId === 'string' ? entry.modelId : ''
      if (modelId === '') continue
      const bucket = models[modelId] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      bucket.input += typeof entry.last30Days?.input === 'number' ? entry.last30Days.input : 0
      bucket.output += typeof entry.last30Days?.output === 'number' ? entry.last30Days.output : 0
      bucket.cacheRead += typeof entry.last30Days?.cacheRead === 'number' ? entry.last30Days.cacheRead : 0
      bucket.cacheWrite += typeof entry.last30Days?.cacheWrite === 'number' ? entry.last30Days.cacheWrite : 0
      models[modelId] = bucket
    }
    // v1.35.0: price/multiplier lookups honor the live rates map (overrides
    // only replace the multiplier; unit prices always come from the table).
    const cost = designPlanCostUsd(models, liveRates)
    // v1.6.1: weight the multiplier by actual per-model consumption, not the
    // worst one. v1.34.9: the dollar cap is NO LONGER taken from this Go-tier
    // helper — summarizeDesignPlan derives it from the account's own observed
    // weekly credits (Go Plus: 200,000/week → 800,000/month) and this effective
    // multiplier. Passing the old monthlyCapUsd here was what showed Go's $120
    // ceiling on a Go Plus account.
    const caps = capsForModels(Object.keys(models), cost.mixes, liveRates)
    return {
      listPriceUsd: cost.priced === true ? cost.usd : null,
      multiplier: caps.multiplier,
      unpricedModels: cost.unpricedModels,
      partial: cost.unpricedModels.length > 0,
    }
  }

  /**
   * Fill the `monthly` window from the period estimate (v1.5.1).
   *
   * Open Design reports only rolling 5h/7d windows, so `windows.monthly` is
   * always null upstream — yet the dialog already knows how to render a monthly
   * row (label, bar, reset countdown) and the chip already knows how to show a
   * monthly percentage. Rather than inventing a parallel UI, place the estimate
   * in the slot it belongs to. The `designPlan` field stays on the wire as the
   * machine-readable source, including its `complete` coverage flag; the client
   * uses it to qualify the number as an estimate.
   *
   * The percentage is `usedCredits / (weeklyLimit * 4)`; the ×4 is the published
   * monthly-to-weekly ratio (see design-plan-ledger.mjs) and the only derived
   * step. Without a usable weekly limit there is no honest denominator, so the
   * monthly slot stays empty instead of showing a made-up percentage.
   */
  function withMonthlyWindow(windows, designPlan) {
    if (designPlan === null || designPlan.percent === null) return windows
    const base = windows !== null && typeof windows === 'object' ? windows : { rolling: null, weekly: null }
    return {
      ...base,
      monthly: {
        id: 'monthly',
        percent: designPlan.percent,
        // A partial estimate must not raise an alarm: only a complete period is
        // allowed to reach the warning/critical thresholds downstream.
        status: designPlan.complete === true ? 'ok' : 'unknown',
        resetsAt: designPlan.periodEnd === '' ? null : designPlan.periodEnd,
        remainingMs:
          designPlan.periodEnd === '' ? null : Math.max(0, Date.parse(designPlan.periodEnd) - Date.now()),
      },
    }
  }

  /** Built-in defaults + profile config + management-page overrides. */
  function effectiveProviderConfig(providerId) {
    const id = canonicalProviderId(providerId)
    if (PROVIDER_DEFAULTS[id] === undefined) return undefined
    return providerConfig(id, mergeProviderOverride(config.providers[id], providerStore.providers[id]))
  }

  /** The custom provider definitions stored in providers.json. */
  function customProviderDefs() {
    return providerStore.customProviders ?? {}
  }

  /** The effective custom definition (store + display overrides), or undefined. */
  function effectiveCustomProvider(providerId) {
    if (typeof providerId !== 'string') return undefined
    const id = providerId.trim().toLowerCase()
    const def = customProviderDefs()[id]
    if (def === undefined) return undefined
    const overrides = providerStore.providers[id] ?? {}
    return {
      ...def,
      enabled: overrides.enabled !== false,
      label: typeof overrides.label === 'string' && overrides.label !== '' ? overrides.label : def.label,
      shortLabel:
        typeof overrides.shortLabel === 'string' && overrides.shortLabel !== '' ? overrides.shortLabel : def.shortLabel,
      consoleUrl:
        typeof overrides.consoleUrl === 'string' && overrides.consoleUrl !== '' ? overrides.consoleUrl : def.consoleUrl,
    }
  }

  /** Route a provider id to a built-in or custom adapter. */
  function adapterForProvider(providerId) {
    const custom = effectiveCustomProvider(providerId)
    if (custom !== undefined) return makeCustomAdapter(custom)
    const mapping = dshRouteMapping(String(providerId))
    if (mapping !== null) return adapterFor(mapping.adapterId)
    return adapterFor(canonicalProviderId(providerId))
  }

  /** Whether a provider has a usable credential (never exposes the secret). */
  async function providerKeyInfo(provider) {
    if (typeof provider.apiKeyRef === 'string' && provider.apiKeyRef.trim() !== '') {
      try {
        const key = await resolveApiKey({
          config: { apiKeyRef: provider.apiKeyRef, apiKey: provider.apiKey ?? '' },
          credentials: ctx.get('credentials'),
          env: process.env,
        })
        return { hasKey: typeof key.value === 'string' && key.value !== '', keySource: key.source, ref: key.ref }
      } catch {
        return { hasKey: false, keySource: 'none', ref: provider.apiKeyRef }
      }
    }
    if (provider.service !== undefined) return { hasKey: true, keySource: 'service', ref: '' }
    return { hasKey: false, keySource: 'none', ref: '' }
  }

  /** DSH llm route ids that back a usage provider (for the management page). */
  const DSH_ROUTE_IDS = {
    'opencode-go': ['opencode-go', 'opencode'],
    commandcode: ['commandcode'],
    deepseek: ['deepseek', 'deepseek-official'],
  }

  /**
   * Host signatures that identify a provider usage API from the model base URL
   * recorded in DSH model settings. This is what lets a newly configured
   * provider inherit a built-in usage adapter without any manual setup.
   */
  const AUTO_HOST_HINTS = [
    { pattern: /(^|\.)openrouter\.ai$/i, adapterId: 'openrouter' },
    { pattern: /(^|\.)moonshot\.(ai|cn)$/i, adapterId: 'moonshot' },
    { pattern: /(^|\.)siliconflow\.(cn|com)$/i, adapterId: 'siliconflow' },
    { pattern: /(^|\.)stepfun\.(com|ai)$/i, adapterId: 'stepfun' },
    { pattern: /(^|\.)novita\.ai$/i, adapterId: 'novita' },
    { pattern: /(^|\.)hyperbolic\.(xyz|ai)$/i, adapterId: 'hyperbolic' },
    { pattern: /(^|\.)deepinfra\.com$/i, adapterId: 'deepinfra' },
    { pattern: /(^|\.)bigmodel\.cn$/i, adapterId: 'zhipu-cn' },
    { pattern: /(^|\.)z\.ai$/i, adapterId: 'zai' },
    { pattern: /(^|\.)minimax\.(io|com|chat)$/i, adapterId: 'minimax' },
    { pattern: /(^|\.)deepseek\.com$/i, adapterId: 'deepseek' },
    { pattern: /(^|\.)commandcode\.ai$/i, adapterId: 'commandcode' },
    { pattern: /(^|\.)opencode\.ai$/i, adapterId: 'opencode-go' },
  ]

  /**
   * The provider profiles *actually configured* in DSH model settings.
   *
   * `ctx.llm.listProviders()` also contains routes registered dynamically by
   * other plugins (free-channel packs etc.), which are not user-configured.
   * The settings page derives "configured" from the llm-pi-ai profile
   * (`providers.<id>` entries); read the same source via configEditor.
   * Returns `null` when the composition has no configEditor (older Host).
   */
  function configuredDshProfiles() {
    try {
      const editor = ctx.get('configEditor')
      if (editor === null || editor === undefined || typeof editor.configuration !== 'function') return null
      const rows = editor.configuration()
      if (!Array.isArray(rows)) return null
      const profiles = new Map()
      let found = false
      for (const row of rows) {
        const options = row?.entry?.options ?? {}
        if (options.name !== '@deepseek-ai/dsh-llm-pi-ai' && options.id !== 'llm-pi-ai') continue
        found = true
        const providers = options.config?.providers
        if (providers === null || typeof providers !== 'object') continue
        for (const [id, profile] of Object.entries(providers)) {
          if (typeof id !== 'string' || id === '') continue
          const value = profile !== null && typeof profile === 'object' ? profile : {}
          profiles.set(id, {
            providerId: id,
            displayName: typeof value.displayName === 'string' && value.displayName !== '' ? value.displayName : '',
            apiKeyEnv: typeof value.apiKeyEnv === 'string' ? value.apiKeyEnv : '',
            baseURL: typeof value.baseURL === 'string' ? value.baseURL : '',
            api: typeof value.api === 'string' ? value.api : '',
          })
        }
      }
      if (!found) return null
      // The DeepSeek account service is a configured provider too (账号与余额).
      if (ctx.get('deepseekAccount') !== undefined && !profiles.has('deepseek-account')) {
        profiles.set('deepseek-account', { providerId: 'deepseek-account', displayName: 'DeepSeek Account', apiKeyEnv: '', baseURL: '', api: '' })
      }
      return profiles
    } catch {
      return null
    }
  }

  /** Hostname of a profile base URL, or an empty string. */
  function hostOf(value) {
    if (typeof value !== 'string' || value === '') return ''
    try {
      return new URL(value).hostname.toLowerCase()
    } catch {
      return ''
    }
  }

  /**
   * Resolve how a configured DSH route reads its usage: a built-in adapter id
   * chosen by the route id itself or by the model base URL host. `null` when
   * the provider exposes no usage API the plugin understands.
   */
  function dshRouteMapping(routeId, profiles) {
    const configured = profiles ?? configuredDshProfiles()
    const profile = configured?.get(routeId)
    if (profile === undefined) return null
    const direct = canonicalProviderId(routeId)
    if (PROVIDER_DEFAULTS[direct] !== undefined && ADAPTERS[direct] !== undefined) {
      return { adapterId: direct, profile, viaHost: false }
    }
    const host = hostOf(profile.baseURL)
    for (const hint of AUTO_HOST_HINTS) {
      if (hint.pattern.test(host) && ADAPTERS[hint.adapterId] !== undefined) {
        return { adapterId: hint.adapterId, profile, viaHost: true }
      }
    }
    return null
  }

  /**
   * Effective provider config for a configured DSH route (including routes
   * whose id is not one of the built-in provider ids, e.g. a custom route named
   * `my-openrouter` that points at openrouter.ai).
   */
  function dshRouteProviderConfig(routeId, profiles) {
    const mapping = dshRouteMapping(routeId, profiles)
    if (mapping === null) return undefined
    const base = effectiveProviderConfig(mapping.adapterId)
    if (base === undefined) return undefined
    const profile = mapping.profile
    const merged = {
      ...base,
      id: routeId,
      label: profile.displayName !== '' ? profile.displayName : base.label,
      ...(profile.apiKeyEnv !== '' ? { apiKeyRef: profile.apiKeyEnv } : {}),
    }
    return mergeProviderOverride(merged, providerStore.providers[routeId] ?? {})
  }

  /** Clone of the configured profiles, if the Host can read them. */
  function configuredDshRouteIds() {
    const profiles = configuredDshProfiles()
    if (profiles === null) return null
    return new Set(profiles.keys())
  }

  /** Whether a registered llm route corresponds to one configured profile id. */
  function routeIsConfigured(routeId, configured) {
    if (configured.has(routeId)) return true
    for (const candidates of Object.values(DSH_ROUTE_IDS)) {
      if (!candidates.includes(routeId)) continue
      if (candidates.some((candidate) => configured.has(candidate))) return true
    }
    return false
  }

  /** The routes DSH model settings actually expose, in registration order. */
  function dshRouteEntries() {
    try {
      const llm = ctx.get('llm')
      if (llm === null || llm === undefined || typeof llm.listProviders !== 'function') return []
      const routes = (llm.listProviders() ?? [])
        .filter((entry) => typeof entry?.id === 'string' && entry.id !== '')
        .map((entry) => ({ id: entry.id, name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : entry.id }))
      // Only routes backed by a DSH model-settings profile count as
      // "configured"; dynamically registered plugin channels do not.
      const configured = configuredDshRouteIds()
      if (configured === null) return routes
      return routes.filter((route) => routeIsConfigured(route.id, configured))
    } catch {
      return []
    }
  }

  /** Whether the composition exposes DSH model settings for this provider. */
  function dshRouteFor(providerId, dshIds) {
    const candidates = DSH_ROUTE_IDS[providerId] ?? [providerId]
    return candidates.find((id) => dshIds.has(id)) ?? null
  }

  /** The management-page overview: every built-in provider with its runtime state. */
  async function providersPayload() {
    const dshRoutes = dshRouteEntries()
    const dshIds = new Set(dshRoutes.map((route) => route.id))
    const dshProfiles = configuredDshProfiles()
    // Drop cached snapshots when the DSH model-settings profiles change, so a
    // deleted/edited provider never keeps serving stale usage numbers.
    const signature =
      dshProfiles === null
        ? ''
        : JSON.stringify(
            [...dshProfiles.values()].map((profile) => [profile.providerId, profile.apiKeyEnv, profile.baseURL]),
          )
    if (state.dshProfilesSignature !== undefined && state.dshProfilesSignature !== signature) {
      state.caches.clear()
      state.flights.clear()
      state.lastErrors.clear()
    }
    state.dshProfilesSignature = signature
    const providers = []
    for (const id of Object.keys(PROVIDER_DEFAULTS)) {
      const provider = effectiveProviderConfig(id)
      let key = await providerKeyInfo(provider)
      if (id === 'volcengine') {
        const secret = await resolveApiKey({
          config: { apiKeyRef: provider.secretAccessKeyRef ?? 'VOLCENGINE_SECRET_ACCESS_KEY' },
          credentials: ctx.get('credentials'),
          env: process.env,
        })
        key = { ...key, hasKey: key.hasKey && typeof secret.value === 'string' && secret.value !== '' }
      }
      // v1.3.5: only adapters whose defaults declare a workspace (Open Design)
      // advertise the field, so the management page renders it exactly there.
      const supportsWorkspaceId = Object.prototype.hasOwnProperty.call(PROVIDER_DEFAULTS[id], 'workspaceId')
      // v1.6.5: cookie-authenticated consoles (Xiaomi MiMo) advertise the same
      // write-only secret field, but label it as a cookie so the hint can explain
      // why a key will not work and that it expires daily.
      const supportsConsoleCookie = PROVIDER_DEFAULTS[id].supportsConsoleCookie === true
      providers.push({
        providerId: id,
        label: provider.label,
        shortLabel: provider.shortLabel ?? provider.label,
        kind: ADAPTERS[id]?.kind ?? provider.kind ?? 'unknown',
        enabled: provider.enabled !== false,
        hasKey: key.hasKey,
        keySource: key.keySource,
        apiKeyRef: provider.apiKeyRef ?? '',
        baseURL: provider.baseURL ?? '',
        consoleUrl: provider.consoleUrl ?? '',
        ...(supportsWorkspaceId
          ? { workspaceId: typeof provider.workspaceId === 'string' ? provider.workspaceId : '' }
          : {}),
        ...(supportsConsoleCookie ? { supportsConsoleCookie: true } : {}),
        builtin: true,
        // Configured through DSH model settings: the management page should
        // inherit the key/base URL instead of asking for them again.
        dshManaged: dshRouteFor(id, dshIds) !== null,
        dshProviderId: dshRouteFor(id, dshIds),
        // The same detection the stats payload uses: a plan id or a real
        // percentage window, not merely a metadata kind badge.
        subscribed: providerHasSubscription(id),
      })
    }
    // DSH model settings are the source of truth: report every configured
    // route (supported by a usage adapter or not) so the management page can
    // list DSH providers first and keep preset adapters secondary.
    // User-declared custom adapters (management page).
    for (const [id, def] of Object.entries(customProviderDefs())) {
      const provider = effectiveCustomProvider(id)
      if (provider === undefined) continue
      const key = await providerKeyInfo({ ...provider, apiKeyRef: provider.apiKeyRef ?? '' })
      providers.push({
        providerId: id,
        label: provider.label,
        shortLabel: provider.shortLabel ?? provider.label,
        kind: provider.kind,
        enabled: provider.enabled !== false,
        hasKey: key.hasKey,
        keySource: key.keySource,
        apiKeyRef: provider.apiKeyRef ?? '',
        baseURL: provider.baseURL ?? '',
        consoleUrl: provider.consoleUrl ?? '',
        builtin: false,
        custom: true,
        dshManaged: dshIds.has(id),
        dshProviderId: dshIds.has(id) ? id : null,
        subscribed: providerHasSubscription(id),
        note: def.note ?? '',
        // The declaration (no secrets: only a credential *reference* name) so
        // the edit form can prefill all path fields after a page reload.
        definition: def,
      })
    }

    // Auto-mapped routes without a built-in provider entry become virtual
    // providers: a DSH route id whose usage is served by a built-in adapter
    // (by id or by model base-URL host), so no manual adapter is required.
    for (const route of dshRoutes) {
      if (providers.some((provider) => provider.dshProviderId === route.id)) continue
      const provider = dshRouteProviderConfig(route.id, dshProfiles)
      if (provider === undefined) continue
      const key = await providerKeyInfo(provider)
      providers.push({
        providerId: route.id,
        label: provider.label,
        shortLabel: provider.shortLabel ?? provider.label,
        kind: ADAPTERS[canonicalProviderId(route.id)]?.kind ?? dshRouteMapping(route.id, dshProfiles)?.adapterId
          ? ADAPTERS[dshRouteMapping(route.id, dshProfiles).adapterId]?.kind ?? 'unknown'
          : 'unknown',
        enabled: provider.enabled !== false,
        hasKey: key.hasKey,
        keySource: key.keySource,
        apiKeyRef: provider.apiKeyRef ?? '',
        baseURL: provider.baseURL ?? '',
        consoleUrl: provider.consoleUrl ?? '',
        builtin: false,
        autoMapped: true,
        dshManaged: true,
        dshProviderId: route.id,
        subscribed: providerHasSubscription(route.id),
      })
    }

    const dshProviders = dshRoutes.map((route) => {
      const usageProvider = providers.find((provider) => provider.dshProviderId === route.id)
      const mapping = dshRouteMapping(route.id, dshProfiles)
      return {
        providerId: route.id,
        label: route.name,
        supported: usageProvider !== undefined,
        usageProviderId: usageProvider?.providerId ?? null,
        autoMapped: mapping !== null && usageProvider?.builtin !== true,
        adapterId: mapping?.adapterId ?? null,
        reason: usageProvider === undefined ? 'no-usage-adapter' : null,
      }
    })

    // v1.32.0: the relay route used by 官方对照 (the canary probe was removed).
    const relayStats = statsService !== null && typeof statsService.peek === 'function' ? statsService.peek() : null
    const relay = relayTarget(relayStats)

    return {
      ok: true,
      // The running Host version: a page whose `hello` was answered before a
      // plugin update can adopt the new version from this payload (v1.3.2).
      version: PLUGIN_VERSION,
      providers,
      dshProviders,
      settings: sanitizeSettings(providerStore.settings),
      // Update check result (settings.updateCheck): null until the first check.
      update: state.update,
      updatePackageUrl: UPDATE_PACKAGE_URL,
      storeFile: redactPaths(providerStoreFile),
      storeFileDisplay: redactPaths(providerStoreFile),
      // v1.11.0: the AI-settings block. The AA key itself never travels: only
      // `hasKey` does, the same contract the provider credentials follow.
      intelligence: {
        aaConfigured: aaBaseline.hasKey(),
        aaKeyRef: config.stats.intelligence.apiKeyRef,
        baseline: aaBaseline.status(),
        official: {
          enabled: config.stats.intelligence.official.enabled,
          baseURL: config.stats.intelligence.official.baseURL,
          modelId: config.stats.intelligence.official.modelId,
          hasKey: config.stats.intelligence.official.apiKey !== '',
          keyRef: config.stats.intelligence.official.apiKeyRef,
          // The official run only needs its own key and endpoint; the relay side
          // is resolved from the conversation route when the run starts.
          runnable:
            config.stats.intelligence.official.baseURL !== '' &&
            config.stats.intelligence.official.modelId !== '' &&
            (config.stats.intelligence.official.apiKey !== '' || config.stats.intelligence.official.apiKeyRef !== ''),
          last: latestPairFor(pairs, relay.providerId, relay.modelId) ?? null,
        },
      },
    }
  }

  /** Persist one management-page edit and invalidate that provider's caches. */
  function applyProviderUpdate(providerId, update) {
    const id = canonicalProviderId(providerId)
    if (PROVIDER_DEFAULTS[id] === undefined && effectiveCustomProvider(id) === undefined && dshRouteProviderConfig(String(providerId)) === undefined) {
      throw new UsageError('unsupported-provider', `provider ${JSON.stringify(providerId)} is not configured`, {
        retryable: false,
      })
    }
    const patch = {}
    if (typeof update?.enabled === 'boolean') patch.enabled = update.enabled
    if (typeof update?.apiKey === 'string') patch.apiKey = update.apiKey.trim()
    if (typeof update?.apiKeyRef === 'string') patch.apiKeyRef = update.apiKeyRef.trim()
    if (typeof update?.workspaceId === 'string') {
      const workspaceId = update.workspaceId.trim()
      if (workspaceId !== '' && !isWorkspaceId(workspaceId)) {
        throw new UsageError(
          'parse',
          `provider workspaceId must be 1-${WORKSPACE_ID_MAX} identifier characters (letters, digits, . _ : @ -)`,
          { retryable: false },
        )
      }
      patch.workspaceId = workspaceId
    }
    if (typeof update?.baseURL === 'string') {
      const rawBaseURL = update.baseURL.trim()
      patch.baseURL = rawBaseURL === '' ? '' : sanitizeUsageBaseURL(rawBaseURL)
    }
    if (typeof update?.consoleUrl === 'string') patch.consoleUrl = update.consoleUrl.trim()
    if (typeof update?.label === 'string') {
      const label = update.label.trim()
      if (label !== '' && label.length > 40) {
        throw new UsageError('parse', 'provider label must be 40 characters or fewer', { retryable: false })
      }
      patch.label = label
    }
    if (typeof update?.shortLabel === 'string') {
      const shortLabel = update.shortLabel.trim()
      if (shortLabel !== '' && shortLabel.length > 12) {
        throw new UsageError('parse', 'provider shortLabel must be 12 characters or fewer', { retryable: false })
      }
      patch.shortLabel = shortLabel
    }
    const existing = { ...(providerStore.providers[id] ?? {}) }
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue
      if (value === '') delete existing[key]
      else existing[key] = value
    }
    const nextProviders = { ...providerStore.providers }
    if (Object.keys(existing).length === 0) delete nextProviders[id]
    else nextProviders[id] = existing
    // Only adopt the new in-memory store after the atomic write succeeded;
    // otherwise a failed save would leave an unsaved override active.
    providerStore = saveProviderStore(providerStoreFile, { ...providerStore, providers: nextProviders })
    state.caches.delete(id)
    state.flights.delete(id)
    state.lastErrors.delete(id)
    warn(`provider ${id} updated from the management page`)
    return id
  }


  /** Whether the plugin can report usage for a picker/provider id. */
  function providerUsable(providerId) {
    const custom = effectiveCustomProvider(providerId)
    if (custom !== undefined) return custom.enabled !== false
    const dshProvider = dshRouteProviderConfig(String(providerId))
    if (dshProvider !== undefined) return dshProvider.enabled !== false
    const id = canonicalProviderId(providerId)
    const provider = effectiveProviderConfig(id)
    return adapterFor(id) !== undefined && provider !== undefined && provider.enabled !== false
  }

  /** The Host default model selection, when the composition exposes it. */
  function defaultModelProvider() {
    try {
      const service = ctx.get('agentDefaultModel')
      const selection = service?.currentSelection?.()
      const picked = selection?.provider
      if (typeof picked === 'string' && providerUsable(picked)) return canonicalProviderId(picked)
    } catch {
      /* agent-default-model is optional */
    }
    return config.defaultProvider
  }

  /** The provider the operator is looking at: the browser's pick, the default model, then config. */
  function activeProviderId() {
    const picked = state.client?.providerId
    if (typeof picked === 'string' && providerUsable(picked)) return canonicalProviderId(picked)
    return defaultModelProvider()
  }

  function providerLabel(providerId) {
    const id = canonicalProviderId(providerId)
    return (
      dshRouteProviderConfig(String(providerId))?.label ??
      effectiveProviderConfig(id)?.label ??
      PROVIDER_DEFAULTS[id]?.label ??
      effectiveCustomProvider(providerId)?.label ??
      id
    )
  }

  function providerInfo(providerId) {
    const id = canonicalProviderId(providerId)
    const adapter = adapterForProvider(id)
    return {
      id,
      label: providerLabel(id),
      kind: adapter?.kind ?? 'unknown',
    }
  }

  /** Classify one HTTP exchange into a payload, or throw a typed UsageError. */
  async function requestJson(url, options = {}) {
    const method = typeof options.method === 'string' ? options.method : 'GET'
    const headers = { accept: 'application/json', 'user-agent': USER_AGENT, ...(options.headers ?? {}) }
    if (typeof options.bearer === 'string' && options.bearer !== '') headers.authorization = `Bearer ${options.bearer}`
    let response
    try {
      response = await fetch(url, {
        method,
        headers,
        ...(options.body === undefined ? {} : { body: options.body }),
        signal: AbortSignal.timeout(config.timeoutMs),
      })
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new UsageError('timeout', `the usage request timed out after ${config.timeoutMs} ms`, {
          retryable: true,
        })
      }
      throw new UsageError('network', `cannot reach the usage endpoint (${redactEndpoint(url)}): ${String(error?.message ?? error)}`, {
        retryable: true,
      })
    }
    if (!response.ok) {
      const { code, retryable } = classifyStatus(response.status)
      throw new UsageError(code, `the usage endpoint answered HTTP ${response.status}`, { retryable, status: response.status })
    }
    try {
      return await response.json()
    } catch {
      throw new UsageError('parse', 'the usage endpoint did not return JSON', { retryable: false })
    }
  }

  /** The built-in adapters' convenience wrapper: GET with a Bearer token. */
  async function fetchJson(url, keyValue) {
    return requestJson(url, { bearer: keyValue })
  }

  // Single-flight guard for the optional update check (see runUpdateCheck).
  let updateFlight = null

  /**
   * Ask the npm registry for the published `latest` version and remember the
   * comparison result. This is the plugin's only non-provider outbound request
   * and it only ever happens when the user enabled `settings.updateCheck`
   * (startup / toggling it on) or presses "check now" on the management page.
   *
   * Single-flight: a concurrent call awaits the same in-flight check instead of
   * answering `null`, and the function never throws — an offline machine or an
   * upstream failure is stored as an error state so the UI can explain it.
   */
  async function runUpdateCheck() {
    if (updateFlight !== null) return updateFlight
    updateFlight = (async () => {
      state.updateChecking = true
      let latest = null
      let failure = null
      try {
        const payload = await requestJson(UPDATE_CHECK_URL)
        latest = parseLatestVersion(payload)
        if (latest === null) {
          throw new UsageError('parse', 'the npm registry response has no usable version', { retryable: false })
        }
      } catch (error) {
        failure = errorToWire(error)
      } finally {
        state.updateChecking = false
      }
      state.update = buildUpdateInfo(PLUGIN_VERSION, latest, new Date().toISOString(), failure)
      noteStatus('update-check')
      announce()
      if (failure !== null) {
        warn(`update check failed: ${failure.code}: ${failure.message}`)
      } else if (state.update.available === true) {
        log('info', `update available: ${state.update.latest} (running ${PLUGIN_VERSION})`)
      }
      return state.update
    })()
    try {
      return await updateFlight
    } finally {
      updateFlight = null
    }
  }

  /** Read one provider's usage: resolve its key (when it has one), call its adapter. */
  async function readProvider(providerId, now) {
    const id = canonicalProviderId(providerId)
    const adapter = adapterForProvider(id)
    if (adapter === undefined) {
      throw new UsageError(
        'unsupported-provider',
        `provider ${JSON.stringify(providerId)} has no usage adapter`,
        { retryable: false },
      )
    }
    const custom = effectiveCustomProvider(id)
    const mapping = dshRouteMapping(String(providerId))
    let provider = custom ?? dshRouteProviderConfig(String(providerId)) ?? effectiveProviderConfig(id)
    // v1.7.2: the model the browser reported decides per-model allowances.
    const selectedModel = state.selectedModels?.get(id) ?? ''
    if (selectedModel !== '' && provider !== undefined) {
      provider = { ...provider, selectedModel }
    }
    if (provider === undefined || provider.enabled === false) {
      throw new UsageError('disabled', `provider ${JSON.stringify(providerId)} is disabled`, {
        retryable: false,
      })
    }
    if (typeof provider.baseURL === 'string' && provider.baseURL.trim() !== '') {
      try {
        provider = { ...provider, baseURL: sanitizeUsageBaseURL(provider.baseURL) }
      } catch {
        throw new UsageError('parse', `provider ${JSON.stringify(id)} has an unsafe baseURL (https required)`, {
          retryable: false,
        })
      }
    }
    const adapterId = mapping?.adapterId ?? id
    let keyInfo = { ref: '', source: 'service', detail: `${provider.service ?? 'service'} service` }
    let keyValue = ''
    if (adapterId === 'volcengine') {
      const accessRef = provider.apiKeyRef || 'VOLCENGINE_ACCESS_KEY_ID'
      const secretRef = provider.secretAccessKeyRef || 'VOLCENGINE_SECRET_ACCESS_KEY'
      const access = await resolveApiKey({
        config: { apiKeyRef: accessRef },
        credentials: ctx.get('credentials'),
        env: process.env,
      })
      const secret = await resolveApiKey({
        config: { apiKeyRef: secretRef },
        credentials: ctx.get('credentials'),
        env: process.env,
      })
      const accessValue = typeof access.value === 'string' ? access.value : ''
      const secretValue = typeof secret.value === 'string' ? secret.value : ''
      if (accessValue === '' || secretValue === '') {
        throw new UsageError('missing-key', `Volcengine quota needs ${accessRef} and ${secretRef}`, { retryable: false })
      }
      provider = { ...provider, accessKeyId: accessValue, secretAccessKey: secretValue }
      keyInfo = { ref: accessRef, source: access.source, detail: access.detail }
    } else if (adapterId === 'open-design') {
      // v1.5.3: the workspace id is OPTIONAL. A Control Key identifies its own
      // active workspace, so the adapter discovers it when none is configured;
      // an explicit value (management page / config / env) always wins for
      // accounts with several workspaces.
      const workspaceId =
        String(provider.workspaceId ?? '').trim() || String(process.env.OPENDESIGN_WORKSPACE_ID ?? '').trim()
      const refs = []
      for (const ref of [provider.controlKeyRef, 'OPENDESIGN_CONTROL_KEY', 'VELA_CONTROL_KEY']) {
        if (typeof ref === 'string' && ref.trim() !== '' && !refs.includes(ref.trim())) refs.push(ref.trim())
      }
      // The management page's per-provider key field holds the Control Key here
      // (the inference API key cannot query billing).
      let controlKey = typeof provider.apiKey === 'string' ? provider.apiKey.trim() : ''
      let controlRef = refs[0] ?? 'OPENDESIGN_CONTROL_KEY'
      let controlSource = controlKey === '' ? 'none' : 'config'
      let controlDetail = controlKey === '' ? 'no OpenDesign control key found' : 'plugin config'
      if (controlKey === '') {
        for (const ref of refs) {
          const resolved = await resolveApiKey({
            config: { apiKeyRef: ref },
            credentials: ctx.get('credentials'),
            env: process.env,
          })
          const value = typeof resolved.value === 'string' ? resolved.value.trim() : ''
          if (value === '') continue
          controlKey = value
          controlRef = resolved.ref ?? ref
          controlSource = resolved.source
          controlDetail = resolved.detail
          break
        }
      }
      if (controlKey === '') {
        throw new UsageError(
          'missing-key',
          `OpenDesign quota needs a Control Key (${refs.join(' / ')}); the Cloud API Keys inference key cannot read billing`,
          { retryable: false },
        )
      }
      // An empty workspaceId is fine: the adapter resolves it from the key.
      provider = { ...provider, workspaceId, controlKey }
      keyInfo = { ref: controlRef, source: controlSource, detail: controlDetail }
    } else if (PROVIDER_DEFAULTS[id]?.supportsConsoleCookie === true) {
      // v1.6.5: Xiaomi MiMo's quota console takes a browser session cookie, not a
      // key (the inference key answers 401 with a `loginUrl`). Resolution mirrors
      // the Open Design Control Key: the management page's write-only secret slot
      // first, then the named ref, then the env var.
      const refs = []
      for (const ref of [provider.consoleCookieRef, 'XIAOMI_MIMO_COOKIE']) {
        if (typeof ref === 'string' && ref.trim() !== '' && !refs.includes(ref.trim())) refs.push(ref.trim())
      }
      let cookie = typeof provider.apiKey === 'string' ? provider.apiKey.trim() : ''
      let cookieRef = refs[0] ?? 'XIAOMI_MIMO_COOKIE'
      let cookieSource = cookie === '' ? 'none' : 'config'
      let cookieDetail = cookie === '' ? 'no Xiaomi MiMo console cookie configured' : 'plugin config'
      if (cookie === '') {
        for (const ref of refs) {
          const resolved = await resolveApiKey({
            config: { apiKeyRef: ref },
            credentials: ctx.get('credentials'),
            env: process.env,
          })
          const value = typeof resolved.value === 'string' ? resolved.value.trim() : ''
          if (value === '') continue
          cookie = value
          cookieRef = resolved.ref ?? ref
          cookieSource = resolved.source
          cookieDetail = resolved.detail
          break
        }
      }
      // An empty cookie is passed through: the adapter raises the actionable
      // `missing-key` message that names the console and the 24h lifetime.
      provider = { ...provider, consoleCookie: cookie }
      keyInfo = { ref: cookieRef, source: cookieSource, detail: cookieDetail }
    } else if (typeof provider.apiKeyRef === 'string' && provider.apiKeyRef.trim() !== '') {
      const key = await resolveApiKey({
        config: { apiKeyRef: provider.apiKeyRef, apiKey: provider.apiKey ?? '' },
        credentials: ctx.get('credentials'),
        env: process.env,
      })
      keyInfo = { ref: key.ref, source: key.source, detail: key.detail }
      keyValue = typeof key.value === 'string' ? key.value : ''
      if (keyValue === '') {
        throw new UsageError('missing-key', `no credential is configured for ${key.ref}`, {
          retryable: false,
        })
      }
    }
    state.keys.set(id, keyInfo)
    const started = Date.now()
    const result = await adapter.read({
      providerId: mapping?.adapterId ?? id,
      provider,
      fetchJson: (url) => fetchJson(url, keyValue),
      httpJson: (url, options) => requestJson(url, options),
      services: { account: ctx.get('deepseekAccount') },
      now,
    })
    return { result, keyInfo, latencyMs: Date.now() - started, fetchedAtMs: Date.now() }
  }

  /**
   * Provider-owned web pages the dialog links to. They follow the selected
   * provider, so the footer link never points at the wrong console:
   *
   *   - OpenCode → https://opencode.ai/console
   *   - Command Code → https://commandcode.ai/<userName>/settings/usage when the
   *     account name is known (that page is the plan-usage card), else home
   *   - DeepSeek / DeepSeek Account → https://platform.deepseek.com/usage
   *
   * A profile override wins: `providers.<id>.consoleUrl`.
   */
  function consoleLinks(providerId, result) {
    const id = canonicalProviderId(providerId)
    const custom = effectiveCustomProvider(id)
    const provider = custom ?? dshRouteProviderConfig(String(providerId)) ?? effectiveProviderConfig(id)
    if (provider === undefined) return null
    let consoleUrl =
      typeof provider.consoleUrl === 'string' && provider.consoleUrl !== '' ? provider.consoleUrl : null
    const userName = result?.account?.userName
    if (
      id === 'commandcode' &&
      typeof userName === 'string' &&
      userName !== '' &&
      provider.consoleUrl === PROVIDER_DEFAULTS.commandcode.consoleUrl
    ) {
      consoleUrl = `https://commandcode.ai/${encodeURIComponent(userName)}/settings/usage`
    }
    return consoleUrl === null ? null : { console: consoleUrl }
  }

  async function snapshotFromResult(providerId, read, now) {
    // v1.5.0: the Design Plan period estimate. The ledger observes every read
    // (refreshes and background polls), then the current period is summarized
    // into the snapshot so the dialog can show it without a second round-trip.
    recordDesignPlan(read.result.designPlan ?? null, now)
    const designPlan = await designPlanSummaryFor(providerId, read.result.designPlan, now)
    // v1.7.2: remember when the current plan period began, so the local token
    // statistics can be anchored to the purchase date ("套餐购买日起算") instead of
    // to the first day this machine happened to record that provider.
    rememberPeriodStart(providerId, read.result)
    return buildSnapshot({
      provider: providerInfo(providerId),
      plan: read.result.plan ?? null,
      windows: withMonthlyWindow(read.result.windows ?? null, designPlan),
      balance: read.result.balance ?? null,
      credits: read.result.credits ?? null,
      account: read.result.account ?? null,
      links: consoleLinks(providerId, read.result),
      // Only open-design reports a period estimate (see design-plan-ledger.mjs).
      ...(designPlan === null ? {} : { designPlan }),
      fetchedAtMs: read.fetchedAtMs,
      now,
      latencyMs: read.latencyMs,
      source: 'api',
      key: read.keyInfo,
    })
  }

  function announce() {
    for (const listener of [...state.subscribers]) {
      try {
        listener()
      } catch {
        /* a broken observer never breaks the plugin */
      }
    }
  }

  /** Force one provider read; failures keep that provider's previous snapshot as stale cache. */
  async function performRefresh(providerId) {
    if (providerId === null) {
      const error = errorToWire(new UsageError('disabled', 'no usable provider is enabled', { retryable: false }))
      return { ok: false, error, snapshot: null }
    }
    const canonicalId = canonicalProviderId(String(providerId))
    state.lastAttempts.set(canonicalId, new Date().toISOString())
    try {
      const read = await readProvider(canonicalId, Date.now())
      const snapshot = await snapshotFromResult(canonicalId, read, Date.now())
      state.caches.set(canonicalId, { snapshot, fetchedAtMs: read.fetchedAtMs })
      state.lastErrors.delete(canonicalId)
      state.requestCounts.set(canonicalId, (state.requestCounts.get(canonicalId) ?? 0) + 1)
      announce()
      noteStatus('refresh', {
        provider: canonicalId,
        snapshot: {
          fetchedAt: snapshot.fetchedAt,
          provider: snapshot.provider,
          plan: snapshot.plan,
          windows: snapshot.windows,
          balance: snapshot.balance,
          credits: snapshot.credits,
        },
        lastError: null,
      })
      log('info', `usage refreshed for ${canonicalId}`)
      return { ok: true, snapshot }
    } catch (error) {
      const wire = errorToWire(error)
      state.lastErrors.set(canonicalId, wire)
      announce()
      const cached = state.caches.get(canonicalId) ?? null
      const snapshot = cached === null ? null : asStaleCache(cached.snapshot, Date.now())
      noteStatus('refresh-failed', { provider: canonicalId, lastError: wire })
      warn(`usage refresh failed for ${canonicalId}: ${wire.code}: ${wire.message}`)
      return { ok: false, error: wire, snapshot }
    }
  }

  /**
   * Read one provider's usage through the cache.
   *
   * @param providerId - provider id, or null for "no usable provider".
   * @param options.force - bypass the cache TTL and always ask upstream.
   * @returns `{ ok: true, snapshot }` or `{ ok: false, error, snapshot }`.
   */
  async function get(providerId, options = {}) {
    if (providerId === null) {
      const error = errorToWire(new UsageError('disabled', 'no usable provider is enabled', { retryable: false }))
      return { ok: false, error, snapshot: null }
    }
    const canonicalId = canonicalProviderId(String(providerId))
    const cached = state.caches.get(canonicalId)
    if (cached !== undefined && options.force !== true) {
      const now = Date.now()
      if (isFresh(cached.snapshot, now, config.minRefreshIntervalMs)) {
        return { ok: true, snapshot: asCacheHit(cached.snapshot, now) }
      }
    }
    const flight = state.flights.get(canonicalId)
    if (flight !== undefined) return await flight
    const started = performRefresh(canonicalId)
    state.flights.set(canonicalId, started)
    try {
      return await started
    } finally {
      if (state.flights.get(canonicalId) === started) state.flights.delete(canonicalId)
    }
  }

  // ---- background poll -----------------------------------------------------

  /** Start the background poll once a browser is connected (no browser, no timer). */
  function ensurePoll() {
    if (config.pollIntervalMs <= 0 || state.poll.timer !== null || state.disposed) return
    state.poll.timer = setInterval(() => {
      const providerId = activeProviderId()
      if (providerId !== null) void get(providerId, { force: true })
    }, config.pollIntervalMs)
    state.poll.timer.unref?.()
    noteStatus('poll-start', { pollIntervalMs: config.pollIntervalMs })
  }

  // ---- token statistics ----------------------------------------------------

  /**
   * Canonical provider id → installed model ids.
   *
   * Used to attribute a harness's own provider ids (ZCode uuids,
   * `opencode-go-chat`, …) onto a DSH provider: when a ZCode model id appears in
   * exactly one DSH provider's catalog, that row belongs to that provider.
   * `ctx.llm.listProviders()` is synchronous but `listModels()` returns a Promise,
   * so this helper is async. The `llm` service is optional; without it only the
   * configured aliases apply.
   */
  async function providerModelCatalog() {
    const catalog = {}
    try {
      const llm = ctx.get('llm')
      if (llm === null || llm === undefined || typeof llm.listProviders !== 'function') return catalog
      const providers = await Promise.resolve(llm.listProviders())
      if (!Array.isArray(providers)) return catalog
      for (const provider of providers) {
        const rawId = provider?.id
        const id = canonicalProviderId(rawId)
        if (typeof id !== 'string' || id === '') continue
        const models = typeof llm.listModels === 'function' ? await Promise.resolve(llm.listModels(rawId)) : []
        if (!Array.isArray(models)) continue
        catalog[id] = models
          .map((model) => (typeof model === 'string' ? model : model?.id))
          .filter((model) => typeof model === 'string' && model !== '')
      }
    } catch (error) {
      log('warn', `could not read the provider model catalog: ${String(error?.message ?? error)}`)
    }
    return catalog
  }

  const statsService = config.stats.enabled    ? createUsageStats({
        dshHome: config.stats.dshHome !== '' ? config.stats.dshHome : dshHomeOf(process.env),
        config,
        providerCatalog: providerModelCatalog,
        log: { info: (message) => log('info', message), warn },
      })
    : null

  /**
   * The public baseline cache (v1.8.0). Created even when the card is disabled
   * (cheap until used); it only touches the network when a key is configured and
   * the on-disk snapshot is older than a day.
   */
  const statsHome = config.stats.dshHome !== '' ? config.stats.dshHome : dshHomeOf(process.env)

  /**
   * Settings the management page owns (v1.11.0): the optional AA key and the
   * probe target. They live in their own file because the key is a secret that
   * must never travel back to the browser.
   */
  const intelligenceFile = defaultIntelligenceFile(statsHome)
  let intelligenceStore = loadIntelligenceStore(intelligenceFile) ?? { aaApiKey: '' }
  if (typeof intelligenceStore.aaApiKey === 'string' && intelligenceStore.aaApiKey !== '') {
    config.stats.intelligence.apiKey = intelligenceStore.aaApiKey
  }
  // Only a file that actually exists overrides the profile config: a missing
  // store leaves every profile value in place.
  if (intelligenceStore.official !== null && typeof intelligenceStore.official === 'object') {
    config.stats.intelligence.official = normalizeOfficial({
      ...config.stats.intelligence.official,
      ...intelligenceStore.official,
    })
  }

  const aaBaseline = createAaBaseline({
    dshHome: statsHome,
    config: config.stats.intelligence,
    env: process.env,
    log: { warn: (message) => log('warn', message) },
  })

  /**
   * The zero-cost channel fingerprint (v1.31.0): `/models`, an invalid request
   * and a single-token completion. Collected after each probe run and on demand;
   * its only token cost is the one-token call (a handful of tokens).
   */
  const fingerprintFile = defaultFingerprintFile(statsHome)
  const fingerprints = loadFingerprints(fingerprintFile)
  const fingerprintState = { running: false, last: null, lastError: null }

  /**
   * Official comparison (v1.31.2): on-demand dual runs of the 4 anchor tasks
   * against a separately configured official endpoint.
   */
  const pairsFile = defaultPairFile(statsHome)
  const pairs = loadPairs(pairsFile)
  const officialState = { running: false, last: null, lastError: null, at: null }

  /** The local `YYYY-MM-DD` of an ISO instant (the plan's calendar day). */
  function localDayOf(iso) {
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return ''
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  }

  /**
   * The relay route 官方对照 compares against (v1.32.0).
   *
   * The canary probe used to provide this: whatever route the conversation is
   * actually on, resolved to its DSH inference base URL and credential reference.
   * The comparison still needs exactly that, so the resolution lives on without
   * the probe scheduler, storage or score.
   */
  function relayTarget(stats) {
    const models = Array.isArray(stats?.models) ? stats.models : []
    const first = models.find((row) => typeof row?.key === 'string' && row.key.includes('/')) ?? null
    const firstProvider = first === null ? '' : first.key.slice(0, first.key.indexOf('/'))
    const clientProvider = typeof state.client?.providerId === 'string' ? state.client.providerId.trim() : ''
    const clientModel =
      state.selectedModels.get(canonicalProviderId(clientProvider)) ??
      (typeof state.client?.modelId === 'string' ? state.client.modelId : '')
    const providerId = clientProvider !== '' ? clientProvider : firstProvider
    let modelId = clientProvider !== '' ? clientModel : ''
    if (modelId === '') {
      // No conversation model reported yet: borrow the busiest row of the same
      // provider (its id is the string that provider expects).
      const sameProvider = models.find(
        (row) => typeof row?.key === 'string' && (providerId === '' || row.key.startsWith(`${providerId}/`)),
      )
      modelId = sameProvider === undefined || sameProvider === null ? '' : sameProvider.key.slice(sameProvider.key.indexOf('/') + 1)
    }
    // Endpoint resolution: the DSH route's own inference base URL (what the
    // conversation itself talks to), then the known official hosts.
    const profiles = configuredDshProfiles()
    const canonical = canonicalProviderId(providerId)
    const profile = profiles?.get(providerId) ?? profiles?.get(canonical) ?? null
    const profileBase = typeof profile?.baseURL === 'string' ? profile.baseURL.trim() : ''
    const baseURL = profileBase !== '' ? profileBase : (CANARY_BASE_URLS[canonical] ?? CANARY_BASE_URLS[providerId] ?? '')
    const providerConfig = config.providers[canonical] ?? config.providers[providerId] ?? {}
    const apiKey = providerConfig.apiKey ?? ''
    const apiKeyRef =
      typeof profile?.apiKeyEnv === 'string' && profile.apiKeyEnv !== '' ? profile.apiKeyEnv : (providerConfig.apiKeyRef ?? '')
    return { providerId, modelId, baseURL, apiKey, apiKeyRef }
  }

  /**
   * Why a route cannot carry a probe, or null when it can (v1.34.0).
   *
   * Both the fingerprint and the official comparison refuse to run without a
   * model and an inference endpoint. They used to refuse SILENTLY: the Host
   * answered `{ ok: true, ran: false, reason: 'no-route' }` and the card showed
   * nothing at all, which reads as "the button is broken". Naming the reason
   * here lets the card say what is missing.
   */
  function routeBlockedReason(route) {
    if (route === null || route === undefined || typeof route !== 'object') return 'no-route'
    if (typeof route.baseURL !== 'string' || route.baseURL === '') return 'no-base-url'
    if (typeof route.modelId !== 'string' || route.modelId === '') return 'no-model'
    return null
  }

  /**
   * Collect one channel fingerprint for the conversation's current route.
   *
   * The first successful sample becomes the baseline; later samples are compared
   * against it and the change list is what the card shows. A network failure is
   * recorded as `lastError` and does not throw.
   */
  async function observeFingerprint(route) {
    if (fingerprintState.running) return null
    if (route === null || route === undefined || route.modelId === '' || route.baseURL === '') {
      fingerprintState.lastError = 'no-route'
      return null
    }
    fingerprintState.running = true
    try {
      const key = await resolveApiKey({
        config: { apiKey: route.apiKey, apiKeyRef: route.apiKeyRef },
        credentials: ctx.get('credentials'),
        env: process.env,
      })
      if (typeof key.value !== 'string' || key.value.trim() === '') {
        fingerprintState.lastError = 'missing-key'
        return null
      }
      const entry = await collectFingerprint({
        baseURL: route.baseURL,
        apiKey: key.value,
        model: route.modelId,
        providerId: route.providerId,
      })
      const outcome = recordFingerprint(fingerprints, entry, compareFingerprint, {})
      saveFingerprints(fingerprintFile, fingerprints)
      fingerprintState.last = { entry, outcome }
      fingerprintState.lastError = null
      noteStatus('fingerprint', { status: outcome.status, at: entry.at })
      return outcome
    } catch (error) {
      fingerprintState.lastError = String(error?.code ?? error?.message ?? error)
      warn(`channel fingerprint failed: ${fingerprintState.lastError}`)
      return null
    } finally {
      fingerprintState.running = false
    }
  }

  /**
   * Run one official comparison (v1.31.2): the 4 anchor tasks on the relay and on
   * the configured official endpoint, then compare the graded results.
   *
   * Only anchors are used: they never change between rotations, so the pair stays
   * comparable even when the monthly set has moved on.
   */
  async function runOfficialPair(stats) {
    if (officialState.running) return { ok: false, reason: 'running' }
    const plan = relayTarget(stats)
    // v1.34.1: name the missing piece (endpoint vs model) instead of a generic
    // "no relay target", so the card can tell the user what to fix.
    const blocked = routeBlockedReason(plan)
    if (blocked !== null) return { ok: false, reason: blocked }
    const cfg = config.stats.intelligence.official
    if (cfg.enabled !== true) return { ok: false, reason: 'official-disabled' }
    if (cfg.baseURL === '' || cfg.modelId === '') return { ok: false, reason: 'official-unconfigured' }
    officialState.running = true
    try {
      const relayKey = await resolveApiKey({
        config: { apiKey: plan.apiKey, apiKeyRef: plan.apiKeyRef },
        credentials: ctx.get('credentials'),
        env: process.env,
      })
      const officialKey = await resolveApiKey({
        config: { apiKey: cfg.apiKey, apiKeyRef: cfg.apiKeyRef },
        credentials: ctx.get('credentials'),
        env: process.env,
      })
      if (typeof relayKey.value !== 'string' || relayKey.value.trim() === '') return { ok: false, reason: 'missing-relay-key' }
      if (typeof officialKey.value !== 'string' || officialKey.value.trim() === '') return { ok: false, reason: 'missing-official-key' }

      // v1.32.4: check the configured model against the endpoint's own list
      // BEFORE spending tokens — a wrong case/spelling used to fail every run
      // with an opaque `probe-http-400`, and the card never said why.
      const known = await listEndpointModels(cfg.baseURL, officialKey.value)
      if (known !== null && known.length > 0 && !known.includes(cfg.modelId)) {
        const near =
          known.find((id) => id.toLowerCase() === cfg.modelId.toLowerCase()) ??
          known.find((id) => id.toLowerCase().includes(cfg.modelId.toLowerCase().slice(0, 5))) ??
          null
        const message =
          near === null
            ? `官方端点没有模型「${cfg.modelId}」，可用：${known.slice(0, 6).join(' / ')}`
            : `官方端点把模型叫「${near}」，不是「${cfg.modelId}」`
        officialState.lastError = message
        return { ok: false, reason: message }
      }

      // Anchors only: they never change, so a pair stays comparable month to month.
      const items = canaryItemsFor(new Date()).filter((item) => CANARY_ANCHOR_IDS.includes(item.id))
      const setVersion = canarySetVersionFor(new Date())
      const options = { items, setVersion, timeoutMs: 90_000, budgetTokens: 60_000, samples: 3 }

      const relayStarted = Date.now()
      const relay = await runCanary({ ...options, baseURL: plan.baseURL, apiKey: relayKey.value, model: plan.modelId })
      const relayLatencyMs = Date.now() - relayStarted
      const officialStarted = Date.now()
      const official = await runCanary({ ...options, baseURL: cfg.baseURL, apiKey: officialKey.value, model: cfg.modelId })
      const officialLatencyMs = Date.now() - officialStarted

      const pair = pairRecord({
        at: new Date().toISOString(),
        providerId: plan.providerId,
        modelId: plan.modelId,
        officialProviderId: 'official',
        officialModelId: cfg.modelId,
        relay: { ...relay, latencyMs: relayLatencyMs },
        official: { ...official, latencyMs: officialLatencyMs },
      })
      recordPair(pairs, pair)
      savePairs(pairsFile, pairs)
      officialState.last = pair
      officialState.lastError = null
      officialState.at = pair.at
      noteStatus('official', { at: pair.at, status: pair.comparison.status, agreement: pair.comparison.agreement })
      warn(`official comparison: ${pair.comparison.status} agreement=${pair.comparison.agreement}`)
      return { ok: true, pair }
    } catch (error) {
      // v1.32.4: keep the upstream's own words — `probe-http-400` alone cannot
      // be acted on, while "The supported API model names are …" can.
      const detail = typeof error?.detail === 'string' && error.detail.trim() !== '' ? error.detail.trim() : ''
      officialState.lastError = detail !== '' ? detail.slice(0, 300) : String(error?.code ?? error?.message ?? error)
      warn(`official comparison failed: ${officialState.lastError}`)
      return { ok: false, reason: officialState.lastError }
    } finally {
      officialState.running = false
    }
  }

  /**
   * The model ids an OpenAI-compatible endpoint advertises (v1.32.4): a free
   * `GET /models`, used to spell-check the configured official model. Returns
   * null when the list cannot be read, so callers never block on it.
   */
  async function listEndpointModels(baseURL, apiKey) {
    try {
      const response = await fetch(`${String(baseURL).replace(/\/+$/, '')}/models`, {
        method: 'GET',
        headers: { authorization: `Bearer ${apiKey}` },
        signal: typeof globalThis.AbortSignal?.timeout === 'function' ? globalThis.AbortSignal.timeout(15_000) : undefined,
      })
      if (response.ok !== true) return null
      const payload = await response.json()
      const ids = Array.isArray(payload?.data)
        ? payload.data.map((entry) => String(entry?.id ?? '')).filter((id) => id !== '')
        : []
      return ids.length === 0 ? null : ids
    } catch {
      return null
    }
  }

  /** What the card sees for the official comparison. */
  function officialStatus(route = null) {
    const cfg = config.stats.intelligence.official
    const providerId = typeof route?.providerId === 'string' ? route.providerId : ''
    // v1.34.0: scope the pair to the provider the dialog is showing. The newest
    // pair on disk may belong to a DIFFERENT route, and rendering it here read as
    // "this route was already compared" when it never was. An empty providerId
    // keeps the old global behaviour (callers without a route).
    // Compare CANONICAL ids: the route may report `deepseek-official` while an
    // older pair was stored under `deepseek` (the alias), and those describe the
    // same provider.
    const canonicalRoute = canonicalProviderId(providerId)
    const sameProvider = (pair) =>
      providerId === '' || canonicalProviderId(String(pair?.providerId ?? '')) === canonicalRoute
    const scoped = pairs.pairs.filter(sameProvider)
    const live = officialState.last !== null && sameProvider(officialState.last) ? officialState.last : null
    const last = live ?? (scoped.length === 0 ? null : scoped[scoped.length - 1])
    // v1.33.5: the pair now records what each endpoint REPORTED (`official.model`
    // / `relay.model`), so this is an observation instead of an echo of the
    // configured id. The configured name stays as the fallback for old records.
    const reportedOfficial =
      typeof last?.official?.model === 'string' && last.official.model !== '' ? last.official.model : ''
    const reportedRelay =
      typeof last?.relay?.model === 'string' && last.relay.model !== '' ? last.relay.model : ''
    const identity = last?.comparison?.identity ?? null
    return {
      enabled: cfg.enabled,
      configured: cfg.baseURL !== '' && cfg.modelId !== '',
      running: officialState.running,
      last,
      recent: scoped.slice(-6),
      // v1.32.4: the card must SHOW why a run failed (a silent `ok:false` left
      // the row saying "还未对照" forever, e.g. a rejected model name).
      error: officialState.lastError,
      // The model the official endpoint actually reports, once a run succeeded.
      servedModel: reportedOfficial !== '' ? reportedOfficial : cfg.modelId,
      // v1.33.5: the same-instant, same-prompt identity comparison (relay vs
      // official) — the横向 counterpart of the fingerprint's纵向 baseline check.
      relayModel: reportedRelay,
      identity,
      // v1.34.0: '' when the relay side can be probed; otherwise why not.
      blocked: routeBlockedReason(route),
    }
  }

  /** What the card sees: the baseline, the latest sample and their comparison. */
  function fingerprintStatus(route) {
    const providerId = typeof route?.providerId === 'string' ? route.providerId : ''
    const modelId = typeof route?.modelId === 'string' ? route.modelId : ''
    const stored = providerId === '' ? null : fingerprintOf(fingerprints, providerId, modelId)
    const last = fingerprintState.last
    // v1.31.8: after a Host restart the in-memory comparison is gone, so derive it
    // again from the stored baseline + latest sample. Drift must survive a restart
    // (and carry the exact field changes the card shows).
    const storedLatest = stored?.recent?.[stored.recent.length - 1] ?? null
    const derived =
      last === null && stored !== null && stored.baseline !== null && storedLatest !== null
        ? compareFingerprint(storedLatest, stored.baseline)
        : null
    // v1.32.3: the card always names the model in use — the model the endpoint
    // REPORTS (`oneToken.model`) is the truth; the requested id is the fallback.
    const latestEntry = last?.entry ?? storedLatest ?? null
    const servedModel =
      typeof latestEntry?.oneToken?.model === 'string' && latestEntry.oneToken.model !== ''
        ? latestEntry.oneToken.model
        : ''
    const baselineModel =
      typeof stored?.baseline?.oneToken?.model === 'string' ? stored.baseline.oneToken.model : ''
    return {
      enabled: true,
      version: FINGERPRINT_VERSION,
      running: fingerprintState.running,
      providerId,
      modelId,
      // What is answering right now ('' until the first sample).
      servedModel,
      // What the stored baseline answered ('' when there is no baseline).
      baselineModel,
      status: last?.outcome?.status ?? derived?.status ?? (stored?.baseline === null || stored === null ? 'unknown' : 'match'),
      changes: last?.outcome?.changes ?? derived?.changes ?? [],
      last: latestEntry,
      baseline: stored?.baseline ?? null,
      recent: stored?.recent ?? [],
      costTokens: fingerprints.totals?.tokens ?? 0,
      runs: fingerprints.totals?.runs ?? 0,
      error: fingerprintState.lastError,
      // v1.34.0: '' when the route can be probed; otherwise why it cannot.
      blocked: routeBlockedReason(route),
      // The id we ASK for, so the card can tell "renamed" from "not served".
      requestedModel: modelId,
    }
  }


  /** Token statistics for the dialog: today + all-time totals. */
  /**
   * Remember the local day the current plan period started (v1.7.2).
   *
   * The token statistics window is 「最近X天（套餐购买日起算）」, so it must start at
   * the plan's period start — not at the first day this machine recorded the
   * provider. Both providers that report a plan also report a period bound:
   * Command Code in `subscription.data.currentPeriodStart`, Open Design in its
   * Design Plan `periodStart`.
   */
  function rememberPeriodStart(providerId, result) {
    const raw =
      (typeof result?.period?.start === 'string' ? result.period.start : '') ||
      (typeof result?.designPlan?.periodStart === 'string' ? result.designPlan.periodStart : '')
    if (raw === '') return
    const at = Date.parse(raw)
    if (!Number.isFinite(at)) return
    const date = new Date(at)
    const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    const id = canonicalProviderId(String(providerId))
    if (state.subscriptionStarts.get(id) === day) return
    state.subscriptionStarts.set(id, day)
    noteStatus('subscription-period', { providerId: id, periodStartDay: day })
  }

  /** Whether the last snapshot of this provider represents a subscription/plan. */
  function providerHasSubscription(providerId) {
    const cached = state.caches.get(canonicalProviderId(String(providerId)))
    const snapshot = cached?.snapshot
    if (snapshot === null || snapshot === undefined || snapshot.ok !== true) return false
    // A paid plan id is the strongest signal.
    if (snapshot.plan !== null && snapshot.plan !== undefined) return true
    if (snapshot.windows === null || snapshot.windows === undefined) return false
    // Percentage windows only exist for plan quotas; a free/empty Command Code
    // snapshot has window objects with null percentages and must stay on 30 days.
    return Object.values(snapshot.windows).some(
      (window) => window !== null && window !== undefined && Number.isFinite(window.percent),
    )
  }


  /**
   * The main directory of one workspace registry entry.
   *
   * v0.4.0 removed `Workspace.path`: a workspace now owns an environment
   * (`defaultEnvironmentId`) whose main directory is the first resource. Read
   * it through `registry.environments.mainDirectory(id)`, falling back to the
   * legacy `path` field so older DSH versions keep working (v1.34.8).
   */
  function workspaceMainDirectory(registry, workspace) {
    try {
      const environments = registry?.environments
      const environmentId = workspace?.defaultEnvironmentId
      if (
        environments !== null &&
        environments !== undefined &&
        typeof environments.mainDirectory === 'function' &&
        typeof environmentId === 'string' &&
        environmentId !== ''
      ) {
        const directory = environments.mainDirectory(environmentId)
        if (typeof directory === 'string' && directory !== '') return directory
      }
    } catch {
      /* the environment table may not know this id; try the legacy field */
    }
    return typeof workspace?.path === 'string' ? workspace.path : ''
  }

  /** Attach workspace ids/titles to the per-cwd local token totals. */
  function decorateWorkspaces(stats) {
    if (stats === null || typeof stats !== 'object' || !Array.isArray(stats.workspaces)) return stats
    let registry = null
    try {
      registry = ctx.get('workspaceRegistry') ?? null
    } catch {
      registry = null
    }
    let list = []
    try {
      const raw = registry !== null && typeof registry.list === 'function' ? registry.list() : []
      if (Array.isArray(raw)) list = raw
    } catch {
      list = []
    }
    const normalize = (value) => String(value ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
    const basename = (value) => {
      const parts = String(value ?? '').split(/[\\/]/).filter((part) => part !== '')
      return parts.length === 0 ? String(value ?? '') : parts[parts.length - 1]
    }
    const merged = new Map()
    for (const row of stats.workspaces) {
      const cwd = typeof row?.cwd === 'string' ? row.cwd : ''
      if (cwd === '') continue
      const normalized = normalize(cwd)
      let match = null
      let bestLength = -1
      for (const workspace of list) {
        const rawPath = workspaceMainDirectory(registry, workspace)
        if (rawPath === '') continue
        const candidate = normalize(rawPath)
        if (normalized !== candidate && !normalized.startsWith(candidate + '/')) continue
        if (candidate.length > bestLength) {
          bestLength = candidate.length
          match = workspace
        }
      }
      const workspaceId = match !== null && match.id !== undefined ? String(match.id) : null
      const key = workspaceId ?? normalized
      const title =
        match !== null && typeof match.title === 'string' && match.title !== '' ? match.title : basename(cwd)
      const existing = merged.get(key)
      const messages = Number.isFinite(row.messages) ? row.messages : 0
      const windowOf = (value) => ({
        total: Number.isFinite(value?.total) ? value.total : 0,
        messages: Number.isFinite(value?.messages) ? value.messages : 0,
      })
      if (existing === undefined) {
        merged.set(key, {
          workspaceId,
          label: title,
          path: cwd,
          today: windowOf(row.today),
          last7Days: windowOf(row.last7Days),
          last30Days: windowOf(row.last30Days),
          total: Number.isFinite(row.total) ? row.total : 0,
          messages,
        })
      } else {
        for (const bucket of ['today', 'last7Days', 'last30Days']) {
          existing[bucket].total += Number.isFinite(row[bucket]?.total) ? row[bucket].total : 0
          existing[bucket].messages += Number.isFinite(row[bucket]?.messages) ? row[bucket].messages : 0
        }
        existing.total += Number.isFinite(row.total) ? row.total : 0
        existing.messages += messages
      }
    }
    return { ...stats, workspaces: [...merged.values()].sort((a, b) => b.total - a.total) }
  }

  /** Stats payload boundary: drop local absolute paths before they leave the Host. */
  function sanitizeStatsForWire(stats) {
    if (stats === null || typeof stats !== 'object') return stats
    const out = redactPaths(stats)
    const harnesses = ['zcode', 'opencode', 'workbuddy', 'qoder']
    for (const id of harnesses) {
      if (out[id] === null || typeof out[id] !== 'object') continue
      const { dbPath, root, home, ...rest } = out[id]
      out[id] = rest
    }
    if (out.scan !== null && typeof out.scan === 'object') {
      const { cacheFile, failures, ...rest } = out.scan
      out.scan = {
        ...rest,
        failures: Array.isArray(failures)
          ? failures.map(({ path, ...entry }) => entry)
          : [],
      }
    }
    if (Array.isArray(out.workspaces)) {
      // Only the basename crosses the wire: the client matches a workspace hover
      // card by its folder name (the full cwd stays Host-only). v1.2.2 fixes a
      // double-map bug that always emptied this field, which made hover cards
      // without an exact title match show no token stats.
      out.workspaces = out.workspaces.map(({ cwd, path, ...row }) => {
        const full = typeof path === 'string' && path !== '' ? path : typeof cwd === 'string' ? cwd : ''
        const parts = full.split(/[\\/]+/).filter((part) => part !== '')
        return { ...row, path: parts.length === 0 ? '' : parts[parts.length - 1] }
      })
    }
    return scrubMessagePaths(out)
  }

  /**
   * The subscription-anchor set the last stats result was computed with (v1.7.6).
   *
   * Empty until a plan period start is known; a change invalidates the cached
   * stats result so the 最近X天 window is anchored immediately.
   */
  let statsAnchorSignature = '[]'

  /**
   * Attach the model health payload (v1.8.0).
   *
   * The scoring itself is pure and local; the only network touch is the optional
   * AA baseline refresh, which is fired in the background so the dialog never
   * waits for it. A failure of either half leaves the statistics untouched: the
   * health card is additive, not load-bearing.
   */
  function withIntelligence(stats) {
    if (stats === null || typeof stats !== 'object') return stats
    if (config.stats.intelligence.enabled !== true) return stats
    if (aaBaseline.hasKey()) {
      void aaBaseline.refreshIfStale().catch(() => {})
    }
    try {
      const snapshot = aaBaseline.snapshot()
      // v1.34.0: one resolution per payload — the fingerprint and the official
      // row must describe the SAME route, and it is also what names the reason
      // when that route cannot be probed.
      const route = relayTarget(stats)
      return {
        ...stats,
        intelligence: {
          ...buildIntelligence({
            enabled: true,
            modelSpeed: stats.modelSpeed,
            modelSpeedHours: stats.modelSpeedHours,
            models: stats.models,
            aaModels: Array.isArray(snapshot?.models) ? snapshot.models : [],
            // `hasKey` is not a secret: it lets the card distinguish "not
            // configured" from "configured but the refresh failed".
            baseline: { ...aaBaseline.status(), hasKey: aaBaseline.hasKey() },
            maxModels: config.stats.intelligence.maxModels,
          }),
          fingerprint: fingerprintStatus(route),
          official: officialStatus(route),
        },
      }
    } catch (error) {
      warn(`model health scoring failed: ${String(error?.message ?? error)}`)
      return stats
    }
  }

  async function getStats(options = {}) {
    if (statsService === null) {
      return {
        ok: false,
        error: errorToWire(new UsageError('stats-unavailable', 'token statistics are disabled', { retryable: false })),
      }
    }
    try {
      const starts = Object.fromEntries(state.subscriptionStarts)
      // v1.7.6: a cached stats result computed BEFORE a plan period start was
      // known would keep the un-anchored window until the TTL expired. Recompute
      // once whenever the anchor set changes, so the window is right immediately.
      const signature = JSON.stringify(Object.entries(starts).sort())
      const anchorChanged = signature !== statsAnchorSignature
      const stats = await statsService.get({
        fresh: options.fresh === true || (signature !== '[]' && anchorChanged),
        // v1.7.2: anchor each subscription provider's window to its plan start.
        subscriptionStarts: starts,
      })
      if (signature !== '[]') statsAnchorSignature = signature
      // v0.22.1: only subscription-backed providers use the 最近X天 window;
      // pay-as-you-go/balance providers keep the fixed 最近30天 column.
      const decorated =
        stats !== null && typeof stats === 'object' && Array.isArray(stats.providers)
          ? {
              ...decorateWorkspaces(stats),
              providers: stats.providers.map((provider) => ({
                ...provider,
                subscribed: providerHasSubscription(provider.providerId),
              })),
            }
          : stats
      return { ok: true, stats: sanitizeStatsForWire(withIntelligence(decorated)) }
    } catch (error) {
      const wire = errorToWire(error)
      warn(`token statistics failed: ${wire.code}: ${wire.message}`)
      return { ok: false, error: wire }
    }
  }

  // ---- diagnostics ---------------------------------------------------------

  /** Secret-free description of the plugin's configuration and live state. */
  function diagnostics() {
    const now = Date.now()
    const providers = {}
    for (const [id, provider] of Object.entries(config.providers)) {
      const cache = state.caches.get(id)
      providers[id] = {
        id,
        label: providerLabel(id),
        kind: ADAPTERS[id]?.kind ?? 'unknown',
        enabled: provider.enabled,
        apiKeyRef: provider.apiKeyRef,
        key: state.keys.get(id) ?? null,
        requests: state.requestCounts.get(id) ?? 0,
        lastAttempt: state.lastAttempts.get(id) ?? null,
        lastError: state.lastErrors.get(id) ?? null,
        cache:
          cache === undefined
            ? null
            : {
                fetchedAt: cache.snapshot.fetchedAt,
                ageMs: Math.max(0, now - cache.fetchedAtMs),
                windows: cache.snapshot.windows,
                plan: cache.snapshot.plan,
                balance: cache.snapshot.balance,
                credits: cache.snapshot.credits,
              },
      }
    }
    const payload = {
      plugin: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      pid: process.pid,
      runtime: `node ${process.versions.node}`,
      at: new Date(now).toISOString(),
      config: {
        enabled: config.enabled,
        defaultProvider: config.defaultProvider,
        minRefreshIntervalMs: config.minRefreshIntervalMs,
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        statusFile: config.statusFile,
        stats: {
          enabled: config.stats.enabled,
          ttlMs: config.stats.ttlMs,
          showUninstalled: config.stats.showUninstalled,
          // v1.8.0: the health card and the public-baseline cache state.
          intelligence: {
            enabled: config.stats.intelligence.enabled,
            hasKey: aaBaseline.hasKey(),
            baseline: aaBaseline.status(),
          },
          harnesses: { ...config.stats.harnesses },
          zcode: { dbPath: config.stats.zcode.dbPath },
          opencode: { dbPath: config.stats.opencode.dbPath },
          workbuddy: { root: config.stats.workbuddy.root },
          qoder: { home: config.stats.qoder.home },
        },
      },
      activeProvider: activeProviderId(),
      client: state.client,
      bridge: { ...state.bridge },
      update: state.update,
      providers,
      stats: statsService?.diagnostics?.() ?? null,
      subscribers: state.subscribers.size,
      poll: { running: state.poll.timer !== null, intervalMs: config.pollIntervalMs },
    }
    return scrubMessagePaths(redactPaths(payload))
  }

  // ---- service -------------------------------------------------------------

  const service = {
    /** Usage for one provider (defaults to the active one). */
    get: (options = {}) =>
      get(
        typeof options.providerId === 'string' && options.providerId !== ''
          ? options.providerId
          : activeProviderId(),
        options,
      ),
    refresh: (options = {}) =>
      get(
        typeof options.providerId === 'string' && options.providerId !== ''
          ? options.providerId
          : activeProviderId(),
        { force: true },
      ),
    snapshot: async (options = {}) => {
      const result = await service.get(options)
      return result.snapshot
    },
    stats: getStats,
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      state.subscribers.add(listener)
      return () => state.subscribers.delete(listener)
    },
    diagnostics,
    config: () => ({
      ...config,
      // Provider config may carry a literal apiKey from a profile override;
      // other composed plugins only need the non-secret shape.
      providers: Object.fromEntries(
        Object.entries(config.providers).map(([id, provider]) => [
          id,
          { ...provider, apiKey: undefined },
        ]),
      ),
    }),
  }
  ctx.provide('planUsage', service)
  // v1 compatibility: the plugin used to expose only the OpenCode route.
  ctx.provide('tokenlens', service)

  ctx.effect(
    () => () => {
      state.disposed = true
      if (state.poll.timer !== null) clearInterval(state.poll.timer)
      if (state.status.timer !== null) clearTimeout(state.status.timer)
      state.poll.timer = null
      state.status.timer = null
      state.subscribers.clear()
    },
    'dsh-tokenlens: lifecycle',
  )

  // ---- browser bridge ------------------------------------------------------

  /** A JSON `Response` with caching disabled. */
  function json(value, status = 200) {
    return new Response(JSON.stringify(value ?? null), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  try {
    ctx.inject(['connection'], (scope) => {
      try {
        state.bridge.found = true
        scope.effect(() => {
          const dispose = scope.connection.fetch.register({
            path: BRIDGE,
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: (request) => handleBridge(request),
          })
          state.bridge.registered = true
          log('info', `browser bridge registered at ${BRIDGE}`)
          noteStatus('bridge', {})
          return dispose
        })
      } catch (error) {
        state.bridge.error = String(error?.message ?? error)
        warn(`browser bridge unavailable: ${state.bridge.error}`)
        noteStatus('bridge', { error: state.bridge.error })
      }
    })
  } catch (error) {
    state.bridge.error = String(error?.message ?? error)
    warn(`connection service unavailable: ${state.bridge.error}`)
    noteStatus('bridge', { error: state.bridge.error })
  }

  /** The provider a bridge request names, falling back to the active one. */
  function requestProvider(body) {
    const named = body?.providerId
    if (typeof named === 'string' && named.trim() !== '') return named.trim()
    return activeProviderId()
  }

  /** Keep the active provider on the selection the browser last reported. */
  function rememberRequestedProvider(body) {
    const named = body?.providerId
    if (typeof named !== 'string' || named.trim() === '') return
    const providerId = named.trim()
    if (state.client?.providerId === providerId) return
    state.client = { ...(state.client ?? {}), providerId, at: state.client?.at ?? new Date().toISOString() }
    noteStatus('client-provider', { client: state.client })
    // The chip is polling for a provider now: the background refresh must follow it.
    ensurePoll()
  }

  /**
   * Remember the model the user picked, per provider (v1.7.2).
   *
   * The monthly allowance depends on it (Command Code's GOAT gives DeepSeek
   * V4.1 Flash $100 while its credit pool is $70), so a model switch must also
   * drop the cached snapshot — otherwise the chip would keep showing the old
   * allowance until the next poll.
   *
   * v1.7.6: only for providers whose allowance is actually model-sensitive.
   * Invalidating on every provider made switching models on DeepSeek/OpenCode
   * throw away a perfectly good snapshot and refetch it.
   */
  function rememberRequestedModel(body, providerId) {
    const modelId = typeof body?.modelId === 'string' ? body.modelId.trim() : ''
    if (modelId === '') return
    const id = canonicalProviderId(providerId)
    if (state.selectedModels.get(id) === modelId) return
    state.selectedModels.set(id, modelId)
    if (MODEL_SENSITIVE_ALLOWANCE.has(id)) {
      state.caches.delete(id)
      state.flights.delete(id)
    }
    noteStatus('client-model', { providerId: id, modelId })
  }

  /** One JSON request/response exchange with the browser half. */
  async function handleBridge(request) {
    let body
    try {
      body = await request.json()
    } catch {
      return json(
        { ok: false, error: { code: 'internal', message: 'the request body is not JSON', retryable: false } },
        400,
      )
    }
    const action = typeof body?.action === 'string' ? body.action : 'snapshot'
    try {
      if (action === 'hello') {
        const providerId = typeof body?.providerId === 'string' && body.providerId.trim() !== ''
          ? body.providerId.trim()
          : null
        state.client = {
          origin: typeof body?.origin === 'string' ? body.origin : undefined,
          locale: typeof body?.locale === 'string' ? body.locale : undefined,
          primitives: Number.isSafeInteger(body?.primitives) ? body.primitives : undefined,
          providerId,
          at: new Date().toISOString(),
        }
        // The chip is on screen: keep the shared cache warm from now on.
        ensurePoll()
        // Token statistics are only requested when the dialog opens; warming the
        // cache now makes that first open immediate and puts the scan outcome in
        // the status file for outside inspection.
        if (statsService !== null) {
          void getStats().then((result) => {
            noteStatus('stats', {
              stats: result.ok
                ? {
                    generatedAt: result.stats.generatedAt,
                    day: result.stats.day,
                    todayTotal: result.stats.today.total,
                    last30DaysTotal: result.stats.last30Days.total,
                    allTimeTotal: result.stats.allTime.total,
                    sessions: result.stats.scan.sessions,
                    scanned: result.stats.scan.scanned,
                    reused: result.stats.scan.reused,
                    durationMs: result.stats.scan.durationMs,
                    // Provider-scoped totals across harnesses (30d) — the value
                    // the dialog shows for the selected provider.
                    providers: Object.fromEntries(
                      (result.stats.providers ?? []).map((provider) => [
                        provider.providerId,
                        {
                          last30Days: provider.last30Days.total,
                          allTime: provider.allTime.total,
                          harnesses: Object.keys(provider.harnesses ?? {}),
                        },
                      ]),
                    ),
                    harnesses: Object.fromEntries(
                      (result.stats.harnesses ?? []).map((harness) => [
                        harness.harnessId,
                        { today: harness.today.total, last30Days: harness.last30Days.total, allTime: harness.allTime.total, error: harness.error?.code ?? null },
                      ]),
                    ),
                    unmappedCount: (result.stats.zcode?.unmapped ?? []).length,
                    missingHarnesses: result.stats.missingHarnesses ?? [],
                  }
                : null,
              statsError: result.ok ? null : result.error,
            })
          })
        }
        noteStatus('client', { client: state.client })
        log('info', `browser half connected from ${String(state.client.origin ?? 'unknown origin')} (${providerId ?? 'default provider'})`)
        // Answer with a snapshot too, so the first paint needs one round trip.
        const first = await get(requestProvider(body))
        return json({
          ok: true,
          plugin: PLUGIN_NAME,
          version: PLUGIN_VERSION,
          bridge: BRIDGE,
          pid: process.pid,
          update: state.update,
          ...first,
        })
      }
      if (action === 'snapshot' || action === 'status') {
        rememberRequestedProvider(body)
        rememberRequestedModel(body, requestProvider(body))
        return json(await get(requestProvider(body)))
      }
      if (action === 'refresh') {
        rememberRequestedProvider(body)
        rememberRequestedModel(body, requestProvider(body))
        return json(await get(requestProvider(body), { force: true }))
      }
      if (action === 'stats') {
        // v1.12.1: the dialog reports the selected model with its stats request,
        // so the probe's "follow" target is known even when no usage snapshot has
        // been requested since the page loaded.
        rememberRequestedProvider(body)
        if (typeof body?.modelId === 'string' && body.modelId.trim() !== '') {
          rememberRequestedModel(body, requestProvider(body) ?? '')
        }
        return json(await getStats({ fresh: body?.fresh === true }))
      }
      if (action === 'intelligenceUpdate') {
        const patch = body?.intelligence !== null && typeof body?.intelligence === 'object' ? body.intelligence : {}
        const next = {
          aaApiKey: typeof intelligenceStore.aaApiKey === 'string' ? intelligenceStore.aaApiKey : '',
          official: {
            enabled: config.stats.intelligence.official.enabled,
            baseURL: config.stats.intelligence.official.baseURL,
            modelId: config.stats.intelligence.official.modelId,
            apiKey: intelligenceStore.official?.apiKey ?? '',
          },
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'aaApiKey')) {
          if (patch.aaApiKey === null) next.aaApiKey = ''
          else if (typeof patch.aaApiKey === 'string' && patch.aaApiKey.trim().length <= 200) {
            next.aaApiKey = patch.aaApiKey.trim()
          } else {
            throw new UsageError('parse', 'intelligence.aaApiKey must be a string of at most 200 characters or null', {
              retryable: false,
            })
          }
        }
        if (patch.official !== null && typeof patch.official === 'object') {
          const source = patch.official
          if (typeof source.enabled === 'boolean') next.official.enabled = source.enabled
          if (typeof source.baseURL === 'string') {
            const url = source.baseURL.trim()
            if (url !== '' && !/^https?:\/\//i.test(url)) {
              throw new UsageError('parse', 'official.baseURL must start with http:// or https://', { retryable: false })
            }
            next.official.baseURL = url
          }
          if (typeof source.modelId === 'string') next.official.modelId = source.modelId.trim()
          if (source.apiKey === null) next.official.apiKey = ''
          else if (typeof source.apiKey === 'string' && source.apiKey.trim().length <= 200) {
            next.official.apiKey = source.apiKey.trim()
          } else if (source.apiKey !== undefined) {
            throw new UsageError('parse', 'intelligence.official.apiKey must be a string of at most 200 characters or null', {
              retryable: false,
            })
          }
        }
        intelligenceStore = saveIntelligenceStore(intelligenceFile, next)
        config.stats.intelligence.apiKey = intelligenceStore.aaApiKey
        config.stats.intelligence.official = normalizeOfficial({
          ...config.stats.intelligence.official,
          ...intelligenceStore.official,
        })
        aaBaseline.resetError()
        if (aaBaseline.hasKey()) void aaBaseline.refreshIfStale()
        warn('intelligence settings updated from the management page')
        return json(await providersPayload())
      }
      if (action === 'baselineRefresh') {
        // v1.34.4: manual "refresh now" for the public AA baseline. The automatic
        // refresh only fires once per 24 h (AA's free tier is 100 requests/24 h),
        // so this is how a user pulls a newer index immediately.
        if (!aaBaseline.hasKey()) {
          return json({
            ok: false,
            error: { code: 'missing-key', message: 'public baseline needs an AA API key', retryable: false },
            baseline: { ...aaBaseline.status(), hasKey: false },
          })
        }
        await aaBaseline.refreshIfStale(true)
        const status = aaBaseline.status()
        return json({
          ok: status.error === null,
          ...(status.error === null
            ? {}
            : { error: { code: 'aa-refresh-failed', message: status.error, retryable: true } }),
          baseline: { ...status, hasKey: true },
        })
      }
      if (action === 'accountBalance') {
        // v1.33.0: the sidebar-foot balance. Deliberately NOT `snapshot`: that
        // would rewrite the remembered provider and hijack the composer chip.
        const result = await get('deepseek-account', { force: body?.fresh === true })
        return json({
          ok: result.ok === true,
          ...(result.ok === true ? {} : { error: result.error }),
          balance: result.snapshot?.balance ?? null,
          available: result.snapshot?.available !== false,
          at: result.snapshot?.fetchedAt ?? null,
        })
      }
      if (action === 'officialRun') {
        // v1.31.2: on-demand only — this one DOES spend a few hundred tokens,
        // so nothing schedules it automatically.
        if (statsService === null) {
          return json({ ok: false, error: { code: 'stats-unavailable', message: 'token statistics are disabled', retryable: false } })
        }
        const current = await statsService.get({})
        const outcome = await runOfficialPair(current)
        return json({ ok: outcome.ok === true, reason: outcome.reason ?? null, official: officialStatus() })
      }
      if (action === 'fingerprintRun') {
        // v1.31.0: manual "check now" — costs a handful of tokens at most.
        if (statsService === null) {
          return json({ ok: false, error: { code: 'stats-unavailable', message: 'token statistics are disabled', retryable: false } })
        }
        const current = await statsService.get({})
        const route = relayTarget(current)
        const blocked = routeBlockedReason(route)
        if (blocked !== null) {
          return json({ ok: true, ran: false, reason: blocked, fingerprint: fingerprintStatus(route) })
        }
        const outcome = await observeFingerprint(route)
        return json({ ok: true, ran: outcome !== null, reason: outcome === null ? fingerprintState.lastError : null, fingerprint: fingerprintStatus(route) })
      }
      if (action === 'providers') return json(await providersPayload())
      if (action === 'updateCheck') return json({ ok: true, update: await runUpdateCheck() })
      if (action === 'customProviderSave') {
        const def = validateCustomProvider(body?.provider ?? body)
        if (PROVIDER_DEFAULTS[def.providerId] !== undefined || ADAPTERS[def.providerId] !== undefined) {
          throw new UsageError('parse', 'custom provider id collides with a built-in provider', { retryable: false })
        }
        providerStore = saveProviderStore(providerStoreFile, {
          ...providerStore,
          customProviders: { ...(providerStore.customProviders ?? {}), [def.providerId]: def },
        })
        state.caches.delete(def.providerId)
        state.flights.delete(def.providerId)
        state.lastErrors.delete(def.providerId)
        warn(`custom usage adapter ${def.providerId} saved`)
        return json(await providersPayload())
      }
      if (action === 'customProviderDelete') {
        const rawId = typeof body?.providerId === 'string' ? body.providerId.trim().toLowerCase() : ''
        const customProviders = { ...(providerStore.customProviders ?? {}) }
        delete customProviders[rawId]
        providerStore = saveProviderStore(providerStoreFile, { ...providerStore, customProviders })
        state.caches.delete(rawId)
        state.flights.delete(rawId)
        state.lastErrors.delete(rawId)
        warn(`custom usage adapter ${rawId} deleted`)
        return json(await providersPayload())
      }
      if (action === 'settingsUpdate') {
        const incoming = body?.settings !== null && typeof body?.settings === 'object' ? body.settings : {}
        const current = sanitizeSettings(providerStore.settings)
        const next = { ...current }
        if (Object.prototype.hasOwnProperty.call(incoming, 'labelStyle')) {
          if (!LABEL_STYLES.includes(incoming.labelStyle)) {
            throw new UsageError('unsupported-provider', `settings.labelStyle must be one of ${LABEL_STYLES.join(', ')}`, {
              retryable: false,
            })
          }
          next.labelStyle = incoming.labelStyle
        }
        if (Object.prototype.hasOwnProperty.call(incoming, 'defaultView')) {
          if (!DISPLAY_VIEWS.includes(incoming.defaultView)) {
            throw new UsageError('unsupported-provider', `settings.defaultView must be one of ${DISPLAY_VIEWS.join(', ')}`, {
              retryable: false,
            })
          }
          next.defaultView = incoming.defaultView
        }
        if (Object.prototype.hasOwnProperty.call(incoming, 'defaultScope')) {
          if (!STATS_SCOPES.includes(incoming.defaultScope)) {
            throw new UsageError('unsupported-provider', `settings.defaultScope must be one of ${STATS_SCOPES.join(', ')}`, {
              retryable: false,
            })
          }
          next.defaultScope = incoming.defaultScope
        }
        if (Object.prototype.hasOwnProperty.call(incoming, 'detailsExpanded')) {
          if (!DETAILS_DEFAULTS.includes(incoming.detailsExpanded)) {
            throw new UsageError('unsupported-provider', `settings.detailsExpanded must be one of ${DETAILS_DEFAULTS.join(', ')}`, {
              retryable: false,
            })
          }
          next.detailsExpanded = incoming.detailsExpanded
        }
        if (Object.prototype.hasOwnProperty.call(incoming, 'detailsWindow')) {
          if (!DETAILS_WINDOWS.includes(incoming.detailsWindow)) {
            throw new UsageError('unsupported-provider', `settings.detailsWindow must be one of ${DETAILS_WINDOWS.join(', ')}`, {
              retryable: false,
            })
          }
          next.detailsWindow = incoming.detailsWindow
        }
        if (Object.prototype.hasOwnProperty.call(incoming, 'updateCheck')) {
          if (typeof incoming.updateCheck !== 'boolean') {
            throw new UsageError('unsupported-provider', 'settings.updateCheck must be a boolean', {
              retryable: false,
            })
          }
          next.updateCheck = incoming.updateCheck
        }
        providerStore = saveProviderStore(providerStoreFile, {
          ...providerStore,
          settings: next,
        })
        noteStatus('settings-update', { providerStoreFile })
        // Turning the optional update check ON runs one check right away, so the
        // management page can show a result instead of waiting for a restart. A
        // full-settings save while it is already on must not re-request npm.
        if (incoming.updateCheck === true && current.updateCheck !== true) void runUpdateCheck()
        return json(await providersPayload())
      }
      if (action === 'providerUpdate') {
        const providerId = typeof body?.providerId === 'string' ? body.providerId : ''
        const update = body?.update !== null && typeof body?.update === 'object' ? body.update : {}
        applyProviderUpdate(providerId, update)
        noteStatus('provider-update', { providerStoreFile })
        return json(await providersPayload())
      }
      if (action === 'providerTest') {
        const providerId = requestProvider(body)
        const result = await get(providerId, { force: true })
        return json(result)
      }
      if (action === 'diagnostics') return json({ ok: true, diagnostics: diagnostics() })
      return json(
        {
          ok: false,
          error: {
            code: 'unknown-action',
            message: `unknown action ${JSON.stringify(action)}`,
            retryable: false,
          },
          actions: ACTIONS,
        },
        400,
      )
    } catch (error) {
      const wire = errorToWire(error)
      warn(`bridge action "${action}" failed: ${wire.code}: ${wire.message}`)
      return json({ ok: false, error: wire, snapshot: state.caches.get(activeProviderId())?.snapshot ?? null }, 500)
    }
  }

  // ---- agent tool ----------------------------------------------------------

  const tools = ctx.get('tools')
  if (tools !== undefined) {
    ctx.effect(() =>
      tools.register({
        name: 'tokenlens_usage',
        description:
          'Read the current AI provider plan usage and the local token statistics. ' +
          'Usage is provider-aware: OpenCode/Go Plus reports 5-hour/weekly/monthly allowance percentages; ' +
          'Command Code reports 5-hour/weekly dollar windows plus monthly credits; DeepSeek reports the account balance. ' +
          'Token statistics are computed from this machine\'s DSH session logs (today + all time, per provider/model). ' +
          'Actions: "snapshot" reads the cached usage (refreshing when stale), "refresh" forces an upstream read, ' +
          '"stats" reads today/all-time token totals, "diagnostics" reports plugin/key/bridge state without secrets.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: TOOL_ACTIONS,
              description: 'snapshot (default) reads usage; refresh forces a fresh read; stats reads token totals; diagnostics reports plugin state.',
            },
            providerId: {
              type: 'string',
              description: 'Provider whose usage to read (opencode-go, commandcode, deepseek); defaults to the active provider.',
            },
          },
          required: [],
        },
        output: {
          schema: { type: 'object', description: 'A usage snapshot, token statistics, or a diagnostics report.' },
          render: (_args, value) => [
            { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
          ],
        },
        async execute(args) {
          const action = typeof args?.action === 'string' ? args.action : 'snapshot'
          if (!TOOL_ACTIONS.includes(action)) {
            return jsonSafe({
              ok: false,
              error: { code: 'unknown-action', message: `unknown action ${JSON.stringify(action)}`, retryable: false },
              actions: TOOL_ACTIONS,
            })
          }
          const providerId =
            typeof args?.providerId === 'string' && args.providerId.trim() !== ''
              ? args.providerId.trim()
              : activeProviderId()
          if (action === 'diagnostics') return jsonSafe({ ok: true, diagnostics: diagnostics() })
          if (action === 'stats') return jsonSafe(await getStats())
          // v1.3.5 fix: `updateCheck` is in TOOL_ACTIONS, so it must dispatch to
          // the registry check instead of falling through to a usage read (which
          // used to answer the active provider's error instead of UpdateInfo).
          if (action === 'updateCheck') return jsonSafe({ ok: true, update: await runUpdateCheck() })
          if (action === 'refresh') return jsonSafe(await get(providerId, { force: true }))
          return jsonSafe(await get(providerId))
        },
      }),
    )
  }

  noteStatus('activate', { pollIntervalMs: config.pollIntervalMs })
  // Startup update check: one plain npm-registry request unless the user turned
  // `settings.updateCheck` off (default on since v1.3.1). Failures are recorded
  // and never break activation.
  if (sanitizeSettings(providerStore.settings).updateCheck === true) {
    void runUpdateCheck()
  }
  log(
    'info',
    `ready (providers ${Object.keys(config.providers).filter((id) => config.providers[id].enabled).join(', ') || 'none'}, cache ${config.minRefreshIntervalMs} ms, poll ${config.pollIntervalMs} ms)`,
  )
}

/** Round-trip a tool value through JSON: tool results must be lossless JSON. */
function jsonSafe(value) {
  return JSON.parse(JSON.stringify(value) ?? 'null')
}
