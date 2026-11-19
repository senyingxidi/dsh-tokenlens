/**
 * dsh-tokenlens — client half (protocol v2, provider-aware).
 *
 * Adds a compact plan-usage chip to the composer dock and, on click, a detail
 * dialog in the composer overlay slot. The chip follows the AI provider the user
 * selected in the current session: allowance-window providers (OpenCode,
 * Command Code) show their three percentages, balance providers (DeepSeek) show
 * the account balance. The dialog shows the provider/plan header, allowance rows
 * or a balance card, Command Code credits, and today/all-time token statistics
 * folded from the local session logs.
 *
 * Two deliberate choices, both copied from dsh-session-rollback because
 * it is the proven shape on this platform:
 *
 *   - There is no build step: the bundle is a plain script that registers a
 *     factory on `window.__ModuleLoader__`, and it may require only the platform
 *     seed modules (`react`, `react-dom`, `@deepseek-ai/dsh-client-ui-primitives`).
 *   - The Host half is reached over a Connection Fetch route rather than
 *     `ctx.remote`, because that facade is assembled from build-time generated
 *     artifacts and a runtime plugin cannot add a method to it. The URL is
 *     document-relative (`api/tokenlens`) so the same code works under
 *     the desktop shell's `dsh-app://app/` document and under a `dsh web` tab.
 *
 * The provider id comes from the session-scoped slot's `useProjection` prop
 * (`modelSelection` → `next`/`lastUsed` → `provider`). That is the simple path:
 * `ctx.modelDirectories` would need a session id and scope plumbing. When the
 * hook is absent the client sends no providerId and the Host falls back to its
 * configured default provider.
 *
 * Rendering is defensive by doctrine: both entries are injected into shipped
 * seats, and a throw inside one of them would break the composer. Wire data is
 * normalized field by field, all data logic lives in try/catch-safe builders,
 * and the dialog falls back to a one-line "render failed" body it can close.
 */
window.__ModuleLoader__.load({
  id: 'dsh-tokenlens',
  factory(require) {
    const React = require('react')
    // `@deepseek-ai/dsh-client-ui-primitives` and `react-dom` are platform seed
    // words in the shell's module table, so they need no `dsh.client.external`.
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const { Modal, Button, Tooltip, IconRefreshOutlineRegular } = primitives
    // v1.7.0: the dialog is portalled to <body>. Rendering it inside the
    // `conversation.input.overlay` slot stopped reaching the viewport in DSH
    // 0.2.2-rc.1: an ancestor there establishes a containing block (transform /
    // filter / contain), so `position: fixed` resolved against the conversation
    // area and the dialog could only appear at its bottom. `createPortal` escapes
    // that ancestor entirely. Tolerated as optional so a Host without react-dom
    // (and the Node test harness) simply renders inline as before.
    let ReactDOM = null
    try {
      ReactDOM = require('react-dom')
    } catch {
      ReactDOM = null
    }

    const h = React.createElement

    /** Locale namespace, owned seats, and the Host route this plugin calls. */
    const NS = 'dsh-tokenlens'
    const DOCK_SLOT = 'conversation.composer.dock'
    const DIALOG_SLOT = 'conversation.input.overlay'
    const CELL = 'dsh-tokenlens'
    const ROUTE = '/api/tokenlens'.slice(1)
    const STYLE_ID = 'dsh-tokenlens-styles'
    /** Legacy fallback: used only when a snapshot carries no provider `links`. */
    const LEGACY_CONSOLE_URL = 'https://opencode.ai/console'
    /** Allowance-window ids in display order (see PROTOCOL.md). */
    const WINDOW_ORDER = ['rolling', 'weekly', 'monthly']
    /** Error codes that make the chip disappear entirely (PROTOCOL.md). */
    const HIDDEN_CODES = new Set(['missing-key', 'unsupported-provider', 'disabled'])
    /** Background poll cadence while the plugin is active. */
    const POLL_INTERVAL_MS = 60000
    /** Opening the dialog refreshes usage older than this. */
    const OPEN_REFRESH_MS = 30000
    /** Re-reading stats older than this when the dialog opens. */
    const STATS_TTL_MS = 60000
    /** Re-reading the provider management list older than this when it opens. */
    const PROVIDERS_TTL_MS = 30000
    /** Auto-sync cadence of the provider list while the management page is open (v0.17.0). */
    const MANAGEMENT_SYNC_MS = 15000
    /** Retry delay of a 明细-window save blocked by an in-flight settings request (v1.2.1). */
    const DETAILS_WINDOW_SAVE_RETRY_MS = 200
    /**
     * Delays of the network-free providers re-reads while 「启动时检查更新」 is on
     * and no result exists yet: the Host's own startup / toggle check runs in
     * the background, so hello or a settings answer can win the race. Two
     * attempts cover a normal registry round-trip without ever asking the
     * registry twice; the management page's silent check covers the rest.
     */
    const UPDATE_RESULT_REFRESH_MS = [1200, 4000]
    /** How many per-provider / per-model stats rows the dialog lists. */
    const MAX_PROVIDER_ROWS = 5
    const MAX_MODEL_ROWS = 3
    /** Host-enforced name limits (v0.12.0): an empty override restores the built-in name. */
    const PROVIDER_SHORT_LABEL_MAX = 12
    const PROVIDER_LABEL_MAX = 40
    /** Backoff for a bridge that is not reachable yet (Host half still loading). */
    const BRIDGE_RETRY_DELAYS_MS = [1000, 2500, 5000, 10000, 20000]
    /** The upstream status value that means "this window is healthy". */
    const OK_STATUS = 'ok'
    /** Canonical provider labels, used when a snapshot is not (yet) available. */
    const PROVIDER_LABELS = {
      'opencode-go': 'OpenCode',
      commandcode: 'Command Code',
      deepseek: 'DeepSeek',
      'deepseek-official': 'DeepSeek',
      'deepseek-account': 'DeepSeek Account',
      openrouter: 'OpenRouter',
      moonshot: 'Moonshot / Kimi',
      siliconflow: 'SiliconFlow',
      stepfun: 'StepFun',
      novita: 'Novita',
      hyperbolic: 'Hyperbolic',
      deepinfra: 'DeepInfra',
      zai: 'Z.ai GLM Coding Plan',
      minimax: 'MiniMax Coding Plan',
    }
    /** Compact chip labels per provider (the chip stays narrow). */
    const PROVIDER_SHORT_LABELS = {
      'opencode-go': 'OC',
      commandcode: 'CC',
      deepseek: 'DS',
      'deepseek-official': 'DS',
      'deepseek-account': 'DSA',
      openrouter: 'OR',
      moonshot: 'MS',
      siliconflow: 'SF',
      stepfun: 'ST',
      novita: 'NV',
      hyperbolic: 'HB',
      deepinfra: 'DI',
      zai: 'ZAI',
      minimax: 'MM',
    }
    /** Picker ids the Host's adapter canonicalizes (snapshot.provider.id is canonical). */
    const PROVIDER_ID_ALIASES = { 'deepseek-official': 'deepseek', opencode: 'opencode-go' }
    /** Nicer names for known local harnesses (wire labels win; raw ids fall back). */
    const HARNESS_LABELS = {
      dsh: 'DSH',
      zcode: 'ZCode',
      opencode: 'OpenCode CLI',
      'opencode-cli': 'OpenCode CLI',
      codex: 'Codex',
    }
    /** Currency symbols for the common provider currencies. */
    const CURRENCY_SYMBOLS = { CNY: '¥', USD: '$', EUR: '€', GBP: '£', JPY: '¥' }
    /** Fixed segment palette of the 明细 donut charts (v0.27.0, color-blind friendly order). */
    const DONUT_PALETTE = ['#22c55e', '#3b82f6', '#f59e0b', '#a855f7', '#06b6d4', '#f97316']
    /**
     * Host-side display defaults (v0.29.0; the five fields include the v1.2.1
     * 明细 donut window). 「恢复默认设置」 sends exactly these; must stay in sync
     * with DEFAULT_SETTINGS in lib/provider-store.mjs.
     */
    const DEFAULT_PLUGIN_SETTINGS = {
      labelStyle: 'full',
      defaultView: 'chart',
      defaultScope: 'provider',
      detailsExpanded: 'auto',
      detailsWindow: 'total',
      // 「启动时检查更新」 is persisted too. ON by default (v1.3.1) so users learn
      // about new releases; switching it off keeps the plugin fully local-only.
      // Every other value (an old Host omitting the field included) means ON.
      updateCheck: true,
    }
    /** The npm package page the 「打开 npm」 update links point at. */
    const NPM_PACKAGE_URL = 'https://www.npmjs.com/package/dsh-tokenlens'
    /** The source repository, linked to the left of the version (v1.7.6). */
    const REPO_URL = 'https://github.com/senyingxidi/dsh-tokenlens'
    /** v1.15.3: where the user gets the free Artificial Analysis key. */
    const AA_KEY_URL = 'https://artificialanalysis.ai/api-key-management-redirect'

    const zh = {
      title: '词元透镜（dsh-TokenLens）',
      chipHint: '当前模型供应商的套餐用量，点击查看详情',
      chipUnavailable: '用量读取失败',
      chipNeedsConfig: '待配置',
      chipStatsOnly: '仅本机统计',
      chipNoUsage: '暂无用量',
      chipRolling: '5时',
      chipWeekly: '周',
      chipMonthly: '月',
      rowRolling: '5 小时',
      rowWeekly: '本周',
      rowMonthly: '本月',
      percent: '{percent}%',
      unknownPercent: '—',
      barLabel: '{window}已用 {percent}',
      resetIn: '{time}后重置',
      resettingNow: '即将重置',
      resetUnknown: '重置时间未知',
      durationDay: '{n} 天',
      durationHour: '{n} 小时',
      durationMinute: '{n} 分',
      durationSecond: '{n} 秒',
      statusPrefix: '上游状态：{status}',
      planPrefix: '套餐：{plan}',
      accountPrefix: '账户：{name}',
      modelPrefix: '模型：{model}',
      balanceLabel: '账户余额',
      balanceGranted: '赠送 {amount}',
      balanceToppedUp: '充值 {amount}',
      balanceWallets: '钱包：{amounts}',
      balanceBonus: '奖励：{amounts}',
      creditsPurchased: '加购 {amount}',
      refresh: '刷新',
      refreshing: '正在刷新…',
      retry: '重试',
      close: '关闭',
      consoleLink: '打开 opencode.ai 控制台',
      consoleLinkProvider: '打开 {provider} 控制台',
      consoleLinkCommandCode: '打开 Command Code 用量页',
      consoleLinkDeepSeek: '打开 DeepSeek 平台',
      updatedAt: '上次更新：{time}',
      updatedAgo: '（{age}）',
      ageJustNow: '刚刚',
      ageMinutes: '{n} 分钟前',
      ageHours: '{n} 小时前',
      ageDays: '{n} 天前',
      stale: '数据可能已过期',
      loading: '正在读取用量…',
      statsTitle: '本机 Token 用量',
      statsSubtitle: '本机各 Harness 记录（不是供应商侧额度）',
      statsSubtitleList: '{base}：{list}',
      statsSubtitleMore: ' 等 {n} 个',
      statsTabProvider: '当前供应商 · 全部 Harness',
      statsTabAll: '全部 Harness',
      statsScopeLabel: '统计范围',
      statsCombinedLabel: '全部 Harness 合计',
      statsProviderScopeLabel: '当前供应商 · 全部 Harness：{provider}',
      statsProviderFallback: '当前供应商（{provider}）没有本机记录，显示全部 Harness 合计',
      statsDshTotalLabel: 'DSH 合计',
      statsLast30Days: '最近30天',
      statsSpeedTitle: '输出速度（TPS）',
      statsSpeedHint:
        '输出 Token ÷ 纯解码时长（首个 token 到达 → 消息结束），与 DSH 会话统计同口径；首 token 等待单独列出。点击曲线上的某一天可查看该日的小时级速度',
      statsSpeedTtft: '首 token 均值 {seconds}s',
      statsSpeedTotal: '均值 {tps} tok/s',
      statsSpeedPeak: '峰值 {tps} tok/s',
      statsSpeedEmpty: '暂无可计算的速度样本（需要 step 计时数据）',
      statsSpeedNoSampleDay: '{day} · 当日没有速度样本（健康卡仍会显示当日数据）',
      statsSpeedHourTitle: '{date} · 小时级',
      statsSpeedHourHint:
        '同一天按本地小时切分：每根柱子是该小时的平均速度，没有柱子的时段表示当时没有样本（未测量），柱子颜色越浅表示参与计算的 step 越少',
      statsSpeedSamples: '样本量',
      statsSpeedSamplesHigh: '≥20 step',
      statsSpeedSamplesMid: '3–19',
      statsSpeedSamplesLowLabel: '1–2（参考）',
      statsSpeedSamplesLow: '仅 {steps} 个 step，仅供参考',
      statsSpeedHourNoSample: '{hour} 没有样本',
      statsSpeedPeakHours: '峰值 {tps} tok/s（{hour}）',
      statsSpeedHourEmpty: '该日没有可下钻的小时级样本',
      statsSpeedHourBarTitle: '{hour} · {tps} tok/s（{tokens} 输出 ÷ {seconds}s）',
      statsSpeedHourAria: '{date} 的小时级输出速度',
      statsSpeedBack: '返回日视图',
      statsSpeedBarTitle: '{date} · {tps} tok/s（{tokens} 输出 ÷ {seconds}s）',
      statsSpeedDetail: '{tokens} 输出 ÷ {seconds}s',
      // v1.8.0: model health card (passive signals, not an intelligence test).
      intelTitle: '模型健康曲线',
      intelHint:
        '由本机行为信号推算：解码速度、首 token 等待、每请求输出长度，各自与本模型自己的历史基线比较。它不是智力测验，只回答「最近是否变慢、变懒、变卡」',
      intelAttribution: '公开基线：{source} · {version}',
      intelAttributionStale: '公开基线：{source} · {version} · 已过期',
      intelAttributionNone: '未配置公开基线（可选：设置 AA_API_KEY）',
      intelAttributionError: '公开基线暂不可用',
      intelScore: '健康分',
      intelLevelNormal: '正常',
      intelLevelWatch: '观察',
      intelLevelLow: '偏低',
      intelLevelInsufficient: '数据不足',
      intelLevelHintNormal: '健康分 ≥85：解码速度 / 首 token / 每请求输出 三个信号与自身历史基线持平。',
      intelLevelHintWatch: '健康分 70–84：至少一项信号比基线低 15–30%，可能只是当天波动，建议隔天复测。',
      intelLevelHintLow: '健康分 <70：至少一项信号比基线低 30% 以上，常见于限流、排队或通道降级。',
      intelLevelHintInsufficient: '样本不足：需要至少 3 天、每天至少 3 步带计时的样本才会给分。',
      intelDeltaBetter: '健康 ↑{delta}',
      intelDeltaWorse: '健康 ↓{delta}',
      intelDeltaSame: '健康 持平',
      intelDeltaNone: '健康 —',
      intelBaselineScore: 'AA {score}',
      intelBaselineTooltip: 'Artificial Analysis 综合分（只描述模型本身，不描述你的通道）',
      intelModels: '模型',
      // v1.9.0: the canary probe row.
      intelProbeTitle: '金丝雀探针',
      intelProbeOff: '未启用（可选：在你的通道上跑 12 道固定题，产生少量 token 费用）',
      intelProbeUnconfigured: '未配置可用的推理端点',
      intelProbeNoModel: '没有可测的模型',
      intelProbeRun: '立即测一次',
      intelProbeRunning: '测量中…',
      intelProbeLast: '{time} · {score}/100',
      intelProbeLastPlanned: '计划 {planned} · 实际 {time} · {score}/100',
      intelProbeNever: '还没有探针记录',
      intelProbeOldSet: '旧题集 {version}',
      intelProbeForeign: '当前供应商暂无探针记录（最近一次来自 {provider}）',
      intelProbeFailed: '上次失败：{error}',
      intelProbeRecords: '{n} 次记录',
      intelOfficialTitle: '官方对照',
      intelOfficialRun: '立即对照',
      intelOfficialMatch: '一致 {n}%',
      intelOfficialSoft: '轻微差异 {n}%',
      intelOfficialSuspect: '可疑 {n}%',
      intelOfficialNever: '还未对照',
      intelOfficialPass: '通过率 {n}%',
      intelOfficialLatency: '延迟 {n}%',
      intelOfficialNotConfigured: '未配置（管理 → 模型能力监测）',
      intelOfficialHint: '用同一套锚题同时打中转与官方端点，比对一致率、通过率差与延迟差；仅在点击「立即对照」时花费 token',
      intelFpTitle: '通道校验',
      intelFpMatch: '指纹一致',
      intelFpDrift: '指纹变化',
      intelFpUnknown: '指纹未知',
      intelFpRun: '核对一次',
      intelFpCost: '累计 {n} token',
      intelFpChanges: '变化项：{items}',
      intelFpChangesLine: '变化：{items}',
      intelFpChangeItem: '{key} {from} → {to}',
      intelFpKeyModel: '模型',
      intelFpKeyFingerprint: '系统指纹',
      intelFpKeyTokenizer: '分词器',
      intelFpKeyServer: '服务器',
      intelFpKeyRequestId: '请求 ID',
      intelFpKeyModels: '模型列表',
      intelFpKeyOneToken: '单 token 请求',
      intelFpSpot: '抽查清单',
      intelFpSpotTitle: '抽查清单（复制到官方 chat 核对，0 token）',
      intelFpSpotEmpty: '最近一次探针没有失败题',
      intelFpSpotCopy: '复制题目',
      intelFpSpotCopied: '已复制',
      intelFpSpotClose: '关闭',
      intelFpSpotOpen: '打开官方 chat',
      intelProbeHint: '固定锚题 + 每月轮换参数化题，程序判分；同轮次内分数可跨天比较',
      intelProbeRotation: '轮次 r{n}',
      intelProbeRotationDays: '轮次 r{n} · {days} 天后换题',
      intelProbeRotationHours: '轮次 r{n} · {hours} 小时后换题',
      intelProbeRotationMinutes: '轮次 r{n} · {minutes} 分钟后换题',
      intelProbeRotationNow: '轮次 r{n} · 即将换题',
      intelSettingsRotation: '轮换周期',
      intelRotationHour: '每小时',
      intelRotationDay: '每天',
      intelRotationWeek: '每周',
      intelRotationMonth: '每月',
      intelRotationYear: '每年',
      intelProbeRotationHint: '题集版本 {version}：4 道固定锚题 + 8 道按月换参数的题，换题后曲线自动分段',
      intelProbeError: '无法启动：{error}',
      intelSettingsTitle: '模型能力监测',
      intelSettingsAaTitle: '公开基线（Artificial Analysis）',
      intelSettingsAaGet: '获取免费 Key ↗',
      intelSettingsAaGetHint: '打开 Artificial Analysis 的 API Key 管理页（免费注册，免费档 100 次/24 小时）',
      intelSettingsAaHint: '只拉取模型列表与综合分，用于卡片右上角的 AA 参考分；Key 只存在本机，不会回传浏览器。',
      intelSettingsOfficialTitle: '官方对照（可选）',
      intelSettingsOfficialHint: '用同一套锚题同时打中转与官方端点，比对一致率、通过率差与延迟差；只在你手动触发时花费 token。',
      intelSettingsOfficialEnable: '启用官方对照',
      intelSettingsOfficialBaseURL: '官方端点',
      intelSettingsOfficialModel: '官方模型',
      intelSettingsOfficialKey: '官方 API Key',
      intelSettingsOfficialKeyPh: '粘贴官方平台的 Key',
      intelSettingsOfficialReady: '官方对照：可运行',
      intelSettingsOfficialBlocked: '官方对照：缺少端点 / 模型 / Key',
      intelSettingsProbeTitle: '金丝雀探针',
      intelSettingsAaKey: 'AA 免费 Key',
      intelSettingsAaKeyPh: '粘贴 artificialanalysis.ai 的免费 Key',
      intelSettingsAaKeySaved: '已保存（留空则不改动）',
      intelSettingsAaOn: '公开基线：已配置（{ref}）',
      intelSettingsAaOff: '公开基线：未配置',
      intelSettingsBaseline: 'AA 指数 {version}',
      intelSettingsProbeEnable: '启用金丝雀探针（会花你自己的 token）',
      intelSettingsProvider: '探针供应商',
      intelSettingsModel: '探针模型',
      intelSettingsBaseURL: '推理端点',
      intelSettingsInterval: '间隔（小时）',
      intelSettingsAtHour: '初始检测时间',
      intelSettingsAtHourOff: '不指定（按间隔）',
      intelSettingsSchedule: '按当前设置，今天检测：{slots}',
      intelSettingsRuns: '每天最多次数',
      intelSettingsProbeReady: '探针：可运行',
      intelSettingsProbeReason: '探针：{reason}',
      intelSettingsNoModel: '没有可测模型（先在对话里选用一次该模型，或切到「固定模型」）',
      intelSettingsNoEndpoint: '缺少推理端点（须显式填写）',
      intelSettingsOff: '未启用',
      intelSettingsSave: '保存',
      intelSettingsClear: '清除 Key',
      intelSettingsSaved: '已保存',
      intelSettingsMode: '目标模型',
      intelSettingsModeFollow: '跟随对话中的模型',
      intelSettingsModeFixed: '固定模型',
      intelSettingsTarget: '当前将测：{provider} / {model}（切换对话中的模型后会自动跟随）',
      intelSettingsBaseURLAuto: '留空 = 自动使用该通道的推理端点',
      intelSettingsHint: 'Key 只存在本机（0600），不会回传浏览器；跟随模式直接复用 DSH 模型设置里该通道的推理端点与 Key，内置端点只作为兜底（deepseek / openrouter / moonshot / siliconflow / stepfun）。填了「初始检测时间」后从该本地时刻起按间隔排班（例如 4 小时 + 10 点 = 10/14/18/22，错过会在下次打开弹窗时补跑），-1 则从上次成功时间起算间隔。',
      intelHoverProbe: '探针 {score}',
      intelHoverProbeOnly: '{day} · 无被动样本',
      intelHealthLegend: '健康分',
      intelProbeLegend: '探针分',
      intelProbeDrop: '探针 ↓{delta}',
      intelProbeRise: '探针 ↑{delta}',
      intelAaLabel: 'AA',
      intelVerdictLabel: '结论',
      intelVerdictNormal: '未见降智',
      intelVerdictWatch: '待观察',
      intelVerdictBehavior: '疑似限流（非降智）',
      intelVerdictCapability: '疑似降智',
      intelVerdictBoth: '疑似降智（双重）',
      intelVerdictLow: '行为偏低',
      intelVerdictUnknown: '数据不足',
      intelVerdictHintNormal: '健康分与探针分都在正常区间：这条通道的行为与能力都没有明显退化。',
      intelVerdictHintWatch: '至少一项落在观察区间，建议隔天复测；单项波动通常不是降智。',
      intelVerdictHintBehavior: '健康分偏低但探针分正常：更像限流 / 排队 / 回答变短等行为问题，模型能力本身未见下降。',
      intelVerdictHintCapability: '健康分正常但探针分偏低：能力可能被降级或替换（中转站常见），建议对比题集明细与模型指纹。',
      intelVerdictHintBoth: '两项同时下降：先排查网络与套餐限流，再对比模型指纹与 AA 基线是否变化。',
      intelVerdictHintLow: '健康分偏低（暂无探针分数）：先多积累几天带计时的样本。',
      intelVerdictHintUnknown: '健康样本或探针记录还不够，暂时无法判断。',
      intelProbeLevelHint: '探针分 ≥85 正常、70–84 观察、<70 偏低（阈值与健康分相同）',
      intelProbeLevelHintNormal: '探针分 ≥85：12 道固定题在你的通道上基本全过，模型能力正常。',
      intelProbeLevelHintWatch: '探针分 70–84：有 1–2 道固定题失败，可能是个别能力退化或题目环境抖动，建议隔天复测。',
      intelProbeLevelHintLow: '探针分 <70：多道固定题失败，能力可能被降级或替换，请结合失败题明细与模型指纹判断。',
      intelSpeedLegend: '输出速度（TPS）',
      intelProbeChip: '探针 {score}',
      intelProbeAllPass: '12 道题全部通过',
      intelProbeFailedItems: '未通过：{items}',
      intelOtherProviders: '当前供应商暂无带计时的样本，下面显示其它供应商的模型',
      intelEmpty: '还没有可评估的模型',
      intelEmptyHint: '需要至少 3 天、每天 3 个带计时数据的 step；闲聊式的零散请求不会出现在这里',
      intelSignalTps: '解码速度',
      intelSignalTtft: '首 token',
      intelSignalOut: '每请求输出',
      intelBaselineLabel: '基线 {value}',
      intelLatestLabel: '最近 {value}',
      intelScoreDay:
        '当天（{day}）小时级样本的平均分：每小时先按 解码速度 0.4 + 首 token 0.35 + 每请求输出 0.25 求加权比值（各自相对自身历史中位数、封顶 100），再取当天各小时的平均；当天没有小时样本时回退到日分数',
      intelProbeScoreHint:
        '当天探针运行的平均分：12 道固定题全自动判分的加权通过率（0–100），同一题集版本内可比；当天没有运行时回退到最近一次',
      intelProbeTodayRuns: '今天 {n} 个小时刻度：{list}',
      intelHoverProbeAvg: '探针 {score}（{n} 次均）',
      intelProbeAverage: '均{n}段',
      intelScoreAsof: '截至 {day}',
      intelDrillTitle: '{day} · 小时级健康分（全天 {daily}）',
      intelDrillBack: '返回日视图',
      intelDrillNoData: '该日暂无小时级样本（需 Host v1.19.0 并重启 DSH 后生成）',
      intelDays: '{n} 天样本',
      intelSteps: '{n} step',
      intelHeadlineAverage: '今日小时均值',
      intelHeadlineAverageHint: '顶部数字是今天各小时得分的平均值；曲线上的点是当天的日得分（三项都有，小时级只有两项）',
      intelHoverParts: '明细：每请求 {output} · TPS {tps} · 首token {ttft}',
      intelHoverReadout: '{day} · 健康分 {score} · {tps} tok/s · 首 token {ttft}s · 每请求 {out} tok',
      intelHoverNoScore: '{day} · 样本不足（{steps} step）',
      intelGradeHigh: '参考线 {value}',
      intelAria: '模型健康分曲线',
      statsLast7Days: '最近7天',
      stats7DaysShort: '7天',
      statsDaysShort: '{n}天',
      statsSinceEffective: '最近{n}天',
      statsViewLabel: '展示方式',
      statsViewData: '数据',
      statsViewChart: '图表',
      statsChartEmpty: '暂无每日用量数据',
      statsChartEmptyHint: '本地 Harness 尚未产生按日统计',
      statsChartTotal: '合计 {value}',
      statsChartPeak: '峰值 {value}（{day}）',
      statsChartBarTitle: '{date}: {tokens}',
      statsChartReadout: '{date} · {value}（{share}%）',
      statsChartBack: '← 返回日趋势',
      statsChartBackHint: '返回每日趋势图',
      statsChartHourTitle: '按小时 · {date}',
      statsChartHourBarTitle: '{date} {hour} · {tokens}',
      statsChartHourEmpty: '该日没有小时级数据',
      statsWindowLabel: '明细统计窗口',
      statsByHarness: '按 Harness',
      statsHarnessUnavailable: '不可用',
      statsHarnessRetryHint: '检查本机 Harness 数据源后点刷新重试',
      statsUnmapped: '未归属到 DSH 供应商的本机用量',
      statsUnmappedHint: '仅计入全部 Harness 合计',
      statsMoreDetails: '更多明细（DSH 按供应商 / Top 模型）',
      statsLessDetails: '收起明细',
      statsDetailsTitle: '明细',
      statsMissingHarnesses: '已卸载/无数据的 Harness：{list}',
      statsMissingHarnessesHint: '根据本机数据目录自动检测，不参与统计；重新安装后会自动恢复',
      statsProviderHarnessEmpty: '该供应商最近 30 天在本机各 Harness 没有用量',
      statsHarnessMissing: '未安装',
      statsHarnessMissingHint: '本地数据源不存在',
      capacityTitle: '套餐容量',
      capacitySource: '数据来自供应商接口（服务端权威）',
      capacityTokenUsed: '已消耗 {used}',
      capacityTokenEstimate: '预计可消耗 {quota}',
      capacityTokenNoEstimate: '预计可消耗 —',
      capacityTokenEstimateHint: '本机 Token 记录 ÷ 当前套餐百分比估算，仅供参考',
      pluginVersion: '插件 v{version}',
      repoLink: 'GitHub',
      repoLinkHint: '在 GitHub 上打开 dsh-TokenLens 仓库（源码、更新日志、问题反馈）',
      statsToday: '今日',
      statsAllTime: '总计',
      statsInput: '输入',
      statsOutput: '输出',
      statsCacheRead: '缓存读',
      statsRequests: '共 {n} 次请求',
      statsByProvider: 'DSH 按供应商',
      statsTodayCol: '今日',
      statsAllTimeCol: '总计',
      statsTopModels: 'DSH Top 模型',
      statsNameCol: '名称',
      statsNameColHarness: 'Harness',
      statsNameColProvider: '供应商',
      statsNameColModel: '模型',
      statsGenerated: '统计生成：{time}',
      statsLoading: '正在统计本地会话…',
      statsEmpty: '还没有 Token 使用记录',
      errorMissingKey: '没有找到该供应商的 API Key',
      errorUnsupportedProvider: '当前模型供应商不受用量插件支持',
      errorDisabled: '插件或该供应商已被停用',
      errorUnauthorized: 'API Key 无效或已过期',
      errorForbidden: '没有权限读取该套餐用量',
      errorNetwork: '无法连接用量服务（网络错误）',
      errorTimeout: '请求用量服务超时',
      errorHttp: '用量服务返回了错误',
      errorParse: '无法解析用量服务的返回内容',
      errorRateLimited: '请求过于频繁，请稍后再试',
      errorStatsUnavailable: 'Token 统计不可用',
      errorInternal: '用量插件内部错误',
      errorBridge: '无法连接 DSH 的 Host 桥接（Host 半可能还没加载）',
      errorGeneric: '读取用量失败（{code}）',
      buildFailed: '用量详情渲染失败：{message}',
      manageOpen: '管理',
      manageOpenHint: '查看供应商如何继承 DSH 模型设置，编辑名称与控制台地址，并测试连接',
      manageTitle: '供应商管理',
      appTitleShort: '词元透镜',
      appTitleFull: 'dsh-TokenLens · 词元透镜',
      managePageLabel: '管理页',
      manageBack: '← 返回',
      manageBackHint: '返回用量详情',
      manageSubtitle: '展开供应商即可编辑；开关立即生效，保存只提交修改过的字段',
      providersLoading: '正在读取供应商配置…',
      providersEmpty: 'Host 没有返回任何供应商',
      providersStoreFile: '配置文件：{file}',
      providerKindWindows: '额度窗口',
      providerKindBalance: '余额',
      providerKindUnknown: '未知类型',
      providerEnabled: '启用',
      providerEnableHint: '启用或停用 {provider}',
      providerBuiltin: '内置',
      providerSubscribed: '已订阅',
      providerNotSubscribed: '未订阅',
      providerSubscribedHint: '已检测到套餐额度',
      providerNotSubscribedHint: '未检测到订阅（余额/按量付费或尚未配置）',
      providerStatusConfigured: '已配置',
      providerStatusMissingKey: '缺 Key',
      providerStatusDisabled: '已停用',
      providerStatusTesting: '测试中…',
      providerStatusOk: '可用',
      providerStatusError: '错误',
      providerKeySource: '来源：{source}',
      providerKeyService: '使用 DSH 账户服务，无需 API Key',
      providerDshInherited: 'Key 与接口地址继承自 DSH 模型设置（{provider}），无需在此重复填写',
      providerDshUnmanaged:
        '未在 DSH 模型设置中找到该供应商路由；请先在 DSH「设置 → 模型服务」中添加/登录该供应商（建议路由 id：{provider}），插件会自动复用其 Key 与地址',
      dshSectionTitle: 'DSH 模型设置中的供应商',
      dshSectionHint: '来自 DSH「设置 → 模型服务」；插件直接复用其 Key 与接口地址',
      dshSectionCount: '共 {n} 个',
      dshUnsupportedHint: 'DSH 已配置，但插件暂时无法自动识别其用量接口',
      presetSectionTitle: '插件适配器（DSH 未配置）',
      presetSectionHint: '这些是插件内置的适配器；在 DSH「设置 → 模型服务」中配置后，它们会自动移到上方的 DSH 列表',
      presetSectionCount: '共 {n} 个',
      presetExpand: '展开',
      presetCollapse: '收起',
      providerConsoleURL: '控制台地址（Console URL）',
      providerConsoleURLPlaceholder: '留空则使用内置默认地址',
      providerWorkspaceId: '工作区 ID（Workspace ID，可选）',
      providerWorkspaceIdHint: '可留空——插件会用 Control Key 自动识别你的工作区；仅在账号有多个工作区、需要指定其中一个时才填',
      providerWorkspaceIdPlaceholder: '留空自动识别；或粘贴工作区 ID / 控制台地址',
      providerWorkspaceIdTooLong: '工作区 ID 最多 120 个字符',
      providerControlKey: 'Control Key',
      providerControlKeyHint: '本机 Open Design 登录后写在 ~/.amr/config.json 的 profiles.prod.controlKey；不是 Cloud API Keys 页的推理 Key',
      providerControlKeyPlaceholder: '粘贴 Control Key（保存后不再显示）',
      providerControlKeySaved: '已保存；要替换请重新粘贴',
      providerConsoleCookie: '控制台 Cookie',
      providerConsoleCookieHint:
        '登录 platform.xiaomimimo.com 后，从浏览器开发者工具复制完整的 Cookie 请求头（含 api-platform_serviceToken 与 userId）。推理 Key 读不到额度接口；Cookie 约 24 小时后过期，过期后重新粘贴即可',
      providerConsoleCookiePlaceholder: '粘贴控制台 Cookie（保存后不再显示）',
      providerConsoleCookieSaved: '已保存；过期后重新粘贴以刷新',
      configureProvider: '去配置',
      errorOpenDesignConfig: 'Open Design 额度查询需要工作区 ID 与 Control Key（不是推理 Key）',
      designPlanLabel: '本期 Design Plan 累计',
      designPlanHint:
        '按官方定价表的模型单价换算本机实际消耗的 Token（不是 usedCredits ÷ 汇率）。Open Design 没有月度用量接口，此值由插件在本机累计观测到的 7 天窗口得出，仅供参考',
      designPlanMultiplier: '按 {multiplier}× 倍率模型计价',
      designPlanWalletShare: '另有 {amount} 由账户余额支付，未计入',
      designPlanPartialPricing: '含未收录价格的模型，金额为下限',
      designPlanComplete: '已覆盖本账期全部窗口',
      designPlanPartial: '仅统计已观测的 {count} 个窗口',
      providerSave: '保存',
      providerSaving: '保存中…',
      providerTest: '测试连接',
      providerTesting: '测试中…',
      providerUpdateFailed: '更新供应商失败',
      providerTestFailed: '测试连接失败',
      labelStyleTitle: '提词器名称：',
      labelStyleShort: '短标签',
      labelStyleFull: '全名',
      labelStyleSaving: '保存中…',
      labelStyleHint: '选择输入框上方用量提词器显示短标签还是供应商全名',
      manageTabProviders: '供应商配置',
      manageTabSettings: '插件设置',
      manageTabIntelligence: '模型能力监测',
      intelligencePanelHint:
        '公开基线（可选）与金丝雀探针都只影响这张健康卡片：基线给一个业界参考分，探针用你自己的通道跑固定锚题 + 每月自动换参数的题集。两者都不读你的对话内容。',
      intelligencePanelUnsupported: '当前 Host 版本不提供这些设置（需要 v1.11.0 以上）。',
      manageTabsLabel: '管理分区',
      settingsHint: '修改后立即保存；默认值在下次打开用量详情时生效',
      settingsLabelStyle: '标签样式',
      settingsDefaultView: '默认展示模式',
      settingsDefaultScope: '默认统计范围',
      settingsScopeProvider: '当前供应商',
      settingsScopeAll: '全部 Harness',
      settingsDetailsExpanded: '明细默认展开',
      settingsDetailsAuto: '自动',
      settingsDetailsExpandedOption: '展开',
      settingsDetailsCollapsed: '收起',
      settingsResetDefaults: '恢复默认设置',
      settingsResetDefaultsHint: '恢复为插件默认的显示设置',
      updateCheckLabel: '启动时检查更新',
      updateCheckHint: '默认开启：开启时访问 npm registry 检查新版本；关闭后插件完全本地运行',
      updateCheckOff: '关闭',
      updateCheckOn: '开启',
      updateChecking: '正在检查…',
      updateLatest: '已是最新版本 v{version}',
      updateAvailable: '发现新版本 v{latest}（当前 v{current}）',
      updateCheckFailed: '检查失败',
      updateCheckNow: '立即检查',
      updateCheckNever: '尚未检查',
      updateOpenNpm: '打开 npm',
      // The update status now lives on the plugin-version line of the dialog
      // body (footer line removed); these two key the version-line suffix.
      updateVersionNew: '有新版本 v{latest}',
      updateVersionLatest: '已是最新版本',
      // Kept for compatibility (the footer line is no longer rendered).
      updateDialogLine: '发现新版本 v{latest} · 打开 npm',
      providerBothLabels: '短标签：{short} · 全名：{full}',
      providerShortLabel: '短标签',
      providerShortLabelHint: '1–12 字符',
      providerShortLabelTooLong: '短标签最多 12 个字符',
      providerFullName: '全名',
      providerFullNameHint: '1–40 字符',
      providerFullNameTooLong: '全名最多 40 个字符',
      providerRestoreNames: '恢复默认名称',
      providerRestoreNamesHint: '清空自定义名称，恢复内置默认名称',
      customSectionTitle: '自定义适配器',
      customSectionCount: '共 {n} 个',
      customSectionHint: '通过声明的接口与 JSON 字段路径读取用量；未匹配 DSH 路由时显示在这里',
      customDelete: '删除',
      customDeleting: '删除中…',
      customDeleteHint: '删除这个自定义用量适配器',
      customProviderBadge: '自定义',
      customProviderHint: '自定义适配器：按声明的接口与 JSON 字段路径读取用量',
      providerFilterLabel: '供应商来源',
      filterConfigured: '已配置',
      filterBuiltin: '内置',
      filterAll: '全部',
      filterEmptyConfigured: '暂无已配置的供应商',
      filterEmptyConfiguredHint: '在 DSH「设置 → 模型服务」中添加供应商后，会自动出现在这里',
      builtinSectionTitle: '内置供应商适配器',
      builtinSectionHint: '插件内置的预设适配器；在 DSH「设置 → 模型服务」中配置后也会同时出现在「已配置」',
    }
    const en = {
      title: 'dsh-TokenLens',
      chipHint: 'Plan usage for the selected provider — click for details',
      chipUnavailable: 'Usage unavailable',
      chipNeedsConfig: 'Needs setup',
      chipStatsOnly: 'Local stats only',
      chipNoUsage: 'No usage',
      chipRolling: '5h',
      chipWeekly: 'wk',
      chipMonthly: 'mo',
      rowRolling: '5 hours',
      rowWeekly: 'This week',
      rowMonthly: 'This month',
      percent: '{percent}%',
      unknownPercent: '—',
      barLabel: '{window} used {percent}',
      resetIn: 'Resets in {time}',
      resettingNow: 'Resetting now',
      resetUnknown: 'Reset time unknown',
      durationDay: '{n}d',
      durationHour: '{n}h',
      durationMinute: '{n}m',
      durationSecond: '{n}s',
      statusPrefix: 'Upstream: {status}',
      planPrefix: 'Plan: {plan}',
      accountPrefix: 'Account: {name}',
      modelPrefix: 'Model: {model}',
      balanceLabel: 'Account balance',
      balanceGranted: 'Granted {amount}',
      balanceToppedUp: 'Topped up {amount}',
      balanceWallets: 'Wallets: {amounts}',
      balanceBonus: 'Bonus: {amounts}',
      creditsPurchased: 'Purchased {amount}',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      retry: 'Retry',
      close: 'Close',
      consoleLink: 'Open opencode.ai console',
      consoleLinkProvider: 'Open {provider} console',
      consoleLinkCommandCode: 'Open Command Code usage',
      consoleLinkDeepSeek: 'Open DeepSeek platform',
      updatedAt: 'Updated {time}',
      updatedAgo: ' ({age})',
      ageJustNow: 'just now',
      ageMinutes: '{n}m ago',
      ageHours: '{n}h ago',
      ageDays: '{n}d ago',
      stale: 'Data may be stale',
      loading: 'Reading usage…',
      statsTitle: 'Local token usage',
      statsSubtitle: 'Local records from every harness on this machine — not provider-side allowance',
      statsSubtitleList: '{base}: {list}',
      statsSubtitleMore: ' +{n} more',
      statsTabProvider: 'Current provider · all harnesses',
      statsTabAll: 'All harnesses',
      statsScopeLabel: 'Scope',
      statsCombinedLabel: 'All harnesses combined',
      statsProviderScopeLabel: 'Current provider · all harnesses: {provider}',
      statsProviderFallback: 'No local records for the current provider ({provider}) — showing all-harness totals',
      statsDshTotalLabel: 'DSH total',
      statsLast30Days: 'Last 30 days',
      statsSpeedTitle: 'Output speed (TPS)',
      statsSpeedHint:
        'Output tokens ÷ pure decode time (first token → message end), the same pairing as the harness session stats; the first-token wait is listed separately. Click a day on the curve for that day’s hourly speed',
      statsSpeedTtft: 'first token avg {seconds}s',
      statsSpeedTotal: 'avg {tps} tok/s',
      statsSpeedPeak: 'peak {tps} tok/s',
      statsSpeedEmpty: 'No speed samples yet (needs step timing data)',
      statsSpeedNoSampleDay: '{day} · no speed sample that day (the health card still shows it)',
      statsSpeedHourTitle: '{date} · hourly',
      statsSpeedHourHint:
        'The same day split by local hour: each bar is that hour’s average rate, an hour without a bar had no samples (nothing measured), and a paler bar was computed from fewer steps',
      statsSpeedSamples: 'samples',
      statsSpeedSamplesHigh: '≥20 steps',
      statsSpeedSamplesMid: '3–19',
      statsSpeedSamplesLowLabel: '1–2 (indicative)',
      statsSpeedSamplesLow: 'only {steps} steps, indicative',
      statsSpeedHourNoSample: '{hour} had no samples',
      statsSpeedPeakHours: 'peak {tps} tok/s ({hour})',
      statsSpeedHourEmpty: 'No hourly samples to drill into for this day',
      statsSpeedHourBarTitle: '{hour} · {tps} tok/s ({tokens} output ÷ {seconds}s)',
      statsSpeedHourAria: 'Hourly output speed for {date}',
      statsSpeedBack: 'Back to daily',
      statsSpeedBarTitle: '{date} · {tps} tok/s ({tokens} output ÷ {seconds}s)',
      statsSpeedDetail: '{tokens} output ÷ {seconds}s',
      // v1.8.0: model health card (passive signals, not an intelligence test).
      intelTitle: 'Model health',
      intelHint:
        'Derived from local behaviour: decode speed, first-token wait and output per request, each against this model\'s own history. It is not an intelligence test — it answers "did it get slower, lazier or flakier".',
      intelAttribution: 'Baseline: {source} · {version}',
      intelAttributionStale: 'Baseline: {source} · {version} · stale',
      intelAttributionNone: 'No public baseline (optional: set AA_API_KEY)',
      intelAttributionError: 'Public baseline unavailable',
      intelScore: 'Health',
      intelLevelNormal: 'Normal',
      intelLevelWatch: 'Watch',
      intelLevelLow: 'Low',
      intelLevelInsufficient: 'Collecting',
      intelLevelHintNormal: 'Health ≥85: decode speed, first token and output per request all sit at the model\'s own baseline.',
      intelLevelHintWatch: 'Health 70-84: at least one signal is 15-30% below baseline; could be a one-day wobble, re-check tomorrow.',
      intelLevelHintLow: 'Health <70: at least one signal is over 30% below baseline — typical of rate limiting, queueing or a degraded route.',
      intelLevelHintInsufficient: 'Not enough samples: at least 3 days with 3+ timed steps each are needed before a score appears.',
      intelDeltaBetter: 'health ↑{delta}',
      intelDeltaWorse: 'health ↓{delta}',
      intelDeltaSame: 'health flat',
      intelDeltaNone: 'health —',
      intelBaselineScore: 'AA {score}',
      intelBaselineTooltip: 'Artificial Analysis composite score (describes the model, not your route)',
      intelModels: 'Models',
      intelProbeTitle: 'Canary probe',
      intelProbeOff: 'Off (optional: runs 12 fixed tasks on your route and spends a few tokens)',
      intelProbeUnconfigured: 'No usable inference endpoint configured',
      intelProbeNoModel: 'No model to probe',
      intelProbeRun: 'Measure now',
      intelProbeRunning: 'Measuring…',
      intelProbeLast: '{time} · {score}/100',
      intelProbeLastPlanned: 'planned {planned} · ran {time} · {score}/100',
      intelProbeNever: 'No probe run yet',
      intelProbeOldSet: 'older set {version}',
      intelProbeForeign: 'No probe run for this provider (the latest one came from {provider})',
      intelProbeFailed: 'Last run failed: {error}',
      intelProbeRecords: '{n} runs',
      intelOfficialTitle: 'Official comparison',
      intelOfficialRun: 'Compare now',
      intelOfficialMatch: 'match {n}%',
      intelOfficialSoft: 'minor drift {n}%',
      intelOfficialSuspect: 'suspicious {n}%',
      intelOfficialNever: 'no comparison yet',
      intelOfficialPass: 'pass delta {n}%',
      intelOfficialLatency: 'latency {n}%',
      intelOfficialNotConfigured: 'not configured (Manage → Model monitoring)',
      intelOfficialHint: 'Runs the same anchor tasks against the relay and the official endpoint; tokens are spent only when you press Compare now',
      intelFpTitle: 'Channel check',
      intelFpMatch: 'fingerprint matches',
      intelFpDrift: 'fingerprint changed',
      intelFpUnknown: 'no baseline yet',
      intelFpRun: 'Check now',
      intelFpCost: '{n} tokens total',
      intelFpChanges: 'Changed: {items}',
      intelFpChangesLine: 'Changed: {items}',
      intelFpChangeItem: '{key} {from} → {to}',
      intelFpKeyModel: 'model',
      intelFpKeyFingerprint: 'system fingerprint',
      intelFpKeyTokenizer: 'tokenizer',
      intelFpKeyServer: 'server',
      intelFpKeyRequestId: 'request id',
      intelFpKeyModels: 'model list',
      intelFpKeyOneToken: 'one-token call',
      intelFpSpot: 'Spot-check list',
      intelFpSpotTitle: 'Spot-check list (paste into the official chat, 0 tokens)',
      intelFpSpotEmpty: 'The last probe had no failed tasks',
      intelFpSpotCopy: 'Copy prompt',
      intelFpSpotCopied: 'Copied',
      intelFpSpotClose: 'Close',
      intelFpSpotOpen: 'Open official chat',
      intelProbeHint: 'Fixed anchors + monthly regenerated tasks, code-graded; scores compare within one rotation',
      intelProbeRotation: 'run {n}',
      intelProbeRotationDays: 'run {n} · rotates in {days}d',
      intelProbeRotationHours: 'run {n} · rotates in {hours}h',
      intelProbeRotationMinutes: 'run {n} · rotates in {minutes}m',
      intelProbeRotationNow: 'run {n} · rotating now',
      intelSettingsRotation: 'Rotation period',
      intelRotationHour: 'Hourly',
      intelRotationDay: 'Daily',
      intelRotationWeek: 'Weekly',
      intelRotationMonth: 'Monthly',
      intelRotationYear: 'Yearly',
      intelProbeRotationHint: 'Set {version}: 4 fixed anchors + 8 tasks regenerated monthly; the curve splits on rotation',
      intelProbeError: 'Could not start: {error}',
      intelSettingsTitle: 'Model capability monitoring',
      intelSettingsAaTitle: 'Public baseline (Artificial Analysis)',
      intelSettingsAaGet: 'Get a free key ↗',
      intelSettingsAaGetHint: 'Open the Artificial Analysis API key page (free signup, 100 requests per 24 h)',
      intelSettingsAaHint: 'Fetches only the model list and composite score for the card corner badge; the key stays on this machine and never travels back to the browser.',
      intelSettingsOfficialTitle: 'Official comparison (optional)',
      intelSettingsOfficialHint: 'Runs the same anchor tasks against the relay and the official endpoint; tokens are spent only when you trigger it.',
      intelSettingsOfficialEnable: 'Enable the official comparison',
      intelSettingsOfficialBaseURL: 'Official endpoint',
      intelSettingsOfficialModel: 'Official model',
      intelSettingsOfficialKey: 'Official API key',
      intelSettingsOfficialKeyPh: 'Paste the key from the official platform',
      intelSettingsOfficialReady: 'Official comparison: ready',
      intelSettingsOfficialBlocked: 'Official comparison: endpoint / model / key missing',
      intelSettingsProbeTitle: 'Canary probe',
      intelSettingsAaKey: 'AA free key',
      intelSettingsAaKeyPh: 'Paste the free key from artificialanalysis.ai',
      intelSettingsAaKeySaved: 'Saved (leave empty to keep)',
      intelSettingsAaOn: 'Public baseline: configured ({ref})',
      intelSettingsAaOff: 'Public baseline: not configured',
      intelSettingsBaseline: 'AA index {version}',
      intelSettingsProbeEnable: 'Enable the canary probe (spends your tokens)',
      intelSettingsProvider: 'Probe provider',
      intelSettingsModel: 'Probe model',
      intelSettingsBaseURL: 'Inference endpoint',
      intelSettingsInterval: 'Interval (hours)',
      intelSettingsAtHour: 'First check time',
      intelSettingsAtHourOff: 'Not set (use interval)',
      intelSettingsSchedule: "Today's checks with these settings: {slots}",
      intelSettingsRuns: 'Max runs per day',
      intelSettingsProbeReady: 'Probe: ready',
      intelSettingsProbeReason: 'Probe: {reason}',
      intelSettingsNoModel: 'no model to probe (use the model once in a conversation, or pin one)',
      intelSettingsNoEndpoint: 'missing inference endpoint (set it explicitly)',
      intelSettingsOff: 'off',
      intelSettingsSave: 'Save',
      intelSettingsClear: 'Clear key',
      intelSettingsSaved: 'Saved',
      intelSettingsMode: 'Target model',
      intelSettingsModeFollow: 'Follow the conversation model',
      intelSettingsModeFixed: 'Pin a model',
      intelSettingsTarget: 'Currently probing: {provider} / {model} (follows model switches automatically)',
      intelSettingsBaseURLAuto: 'Empty = use this route\'s inference endpoint',
      intelSettingsHint: 'The key stays on this machine (0600) and is never sent back to the browser. Follow mode reuses the route\'s inference endpoint and key from DSH model settings; the built-in endpoints (deepseek / openrouter / moonshot / siliconflow / stepfun) are only a fallback. The first-check hour (0-23) anchors the schedule from that local time (for example 4 h + 10:00 = 10/14/18/22) and catches up on the next dialog open; -1 counts the interval from the last successful run.',
      intelHoverProbe: 'probe {score}',
      intelHoverProbeOnly: '{day} · no passive sample',
      intelHealthLegend: 'Health',
      intelProbeLegend: 'Probe',
      intelProbeDrop: 'probe ↓{delta}',
      intelProbeRise: 'probe ↑{delta}',
      intelAaLabel: 'AA',
      intelVerdictLabel: 'Verdict',
      intelVerdictNormal: 'No downgrade',
      intelVerdictWatch: 'Watch',
      intelVerdictBehavior: 'Rate limited (not a downgrade)',
      intelVerdictCapability: 'Possible downgrade',
      intelVerdictBoth: 'Possible downgrade (both)',
      intelVerdictLow: 'Low behaviour',
      intelVerdictUnknown: 'Not enough data',
      intelVerdictHintNormal: 'Both the health score and the probe are in their normal range: no visible regression in behaviour or capability.',
      intelVerdictHintWatch: 'At least one score sits in the watch band; re-measure tomorrow — a single wobble is not a downgrade.',
      intelVerdictHintBehavior: 'Health low but probe fine: rate limiting / queueing / shorter answers, not a capability drop.',
      intelVerdictHintCapability: 'Health fine but probe low: capability may be degraded or swapped (common with relays); compare the task details and the fingerprint.',
      intelVerdictHintBoth: 'Both dropped: check network and quota first, then compare the fingerprint and the AA baseline.',
      intelVerdictHintLow: 'Health low with no probe score yet: collect a few more timed samples first.',
      intelVerdictHintUnknown: 'Not enough health samples or probe runs to judge yet.',
      intelProbeLevelHint: 'Probe ≥85 normal, 70-84 watch, <70 low (same thresholds as the health score)',
      intelProbeLevelHintNormal: 'Probe ≥85: the 12 fixed tasks pass through your route — capability looks normal.',
      intelProbeLevelHintWatch: 'Probe 70-84: one or two fixed tasks failed; could be one weak area or task-env noise — re-check tomorrow.',
      intelProbeLevelHintLow: 'Probe <70: several fixed tasks failed; capability may be degraded or swapped — check the failed tasks and the fingerprint.',
      intelSpeedLegend: 'Output speed (TPS)',
      intelProbeChip: 'probe {score}',
      intelProbeAllPass: 'all 12 tasks passed',
      intelProbeFailedItems: 'failed: {items}',
      intelOtherProviders: 'No timed samples for the selected provider; showing other providers',
      intelEmpty: 'No model can be scored yet',
      intelEmptyHint: 'Needs at least 3 days with 3 timed steps each; casual one-off requests never show up here',
      intelSignalTps: 'Decode speed',
      intelSignalTtft: 'First token',
      intelSignalOut: 'Output / request',
      intelBaselineLabel: 'baseline {value}',
      intelLatestLabel: 'latest {value}',
      intelScoreDay:
        'Average of today\'s ({day}) hourly samples: each hour scores 0.4 decode speed + 0.35 first token + 0.25 output per request against this model\'s own historical median (capped at 100), then the day averages its hours; falls back to the day score when no hourly samples exist',
      intelProbeScoreHint:
        "Average of today's probe runs: weighted pass rate of 12 fixed, code-graded tasks (0-100), comparable within one question-set version; falls back to the latest run when none ran today",
      intelProbeTodayRuns: "today's {n} hourly marks: {list}",
      intelHoverProbeAvg: 'probe {score} (avg of {n})',
      intelProbeAverage: 'avg of {n} marks',
      intelScoreAsof: 'as of {day}',
      intelDrillTitle: '{day} · hourly health (whole day {daily})',
      intelDrillBack: 'Back to daily',
      intelDrillNoData: 'No hourly samples for that day yet (needs Host v1.19.0 and a DSH restart)',
      intelDays: '{n} days',
      intelSteps: '{n} steps',
      intelHeadlineAverage: 'today’s hourly avg',
      intelHeadlineAverageHint: 'The headline averages today’s hourly scores; the chart point is that day’s daily score (three inputs vs two per hour).',
      intelHoverParts: 'parts: request {output} · TPS {tps} · first token {ttft}',
      intelHoverReadout: '{day} · health {score} · {tps} tok/s · first token {ttft}s · {out} tok/request',
      intelHoverNoScore: '{day} · too few samples ({steps} steps)',
      intelGradeHigh: 'guide {value}',
      intelAria: 'Model health score curve',
      statsLast7Days: 'Last 7 days',
      stats7DaysShort: '7d',
      statsDaysShort: '{n}d',
      statsSinceEffective: 'Last {n}d',
      statsViewLabel: 'View',
      statsViewData: 'Data',
      statsViewChart: 'Chart',
      statsChartEmpty: 'No daily usage data yet',
      statsChartEmptyHint: 'The local harnesses have not recorded daily statistics yet',
      statsChartTotal: 'Total {value}',
      statsChartPeak: 'Peak {value} ({day})',
      statsChartBarTitle: '{date}: {tokens}',
      statsChartReadout: '{date} · {value} ({share}%)',
      statsChartBack: '← Back to daily',
      statsChartBackHint: 'Back to the daily trend chart',
      statsChartHourTitle: 'By hour · {date}',
      statsChartHourBarTitle: '{date} {hour} · {tokens}',
      statsChartHourEmpty: 'No hourly data for this day',
      statsWindowLabel: 'Details window',
      statsByHarness: 'By harness',
      statsHarnessUnavailable: 'Unavailable',
      statsHarnessRetryHint: 'Check the harness data source, then click Refresh to retry',
      statsUnmapped: 'Local usage not attributed to a DSH provider',
      statsUnmappedHint: 'Counts only toward all-harness totals',
      statsMoreDetails: 'More details (DSH providers / top models)',
      statsLessDetails: 'Hide details',
      statsDetailsTitle: 'Details',
      statsMissingHarnesses: 'Hidden harnesses (uninstalled or no local data): {list}',
      statsMissingHarnessesHint: 'Detected from local data directories; excluded from totals and restored automatically after reinstall',
      statsProviderHarnessEmpty: 'No usage for this provider in the last 30 days across local harnesses',
      statsHarnessMissing: 'Not installed',
      statsHarnessMissingHint: 'Local data store is missing',
      capacityTitle: 'Plan capacity',
      capacitySource: 'From the provider API (server-authoritative)',
      capacityTokenUsed: 'Consumed {used}',
      capacityTokenEstimate: 'Est. quota {quota}',
      capacityTokenNoEstimate: 'Est. quota —',
      capacityTokenEstimateHint: 'Local token records ÷ current plan percentage; estimate only',
      pluginVersion: 'Plugin v{version}',
      repoLink: 'GitHub',
      repoLinkHint: 'Open the dsh-TokenLens repository on GitHub (source, changelog, issues)',
      statsToday: 'Today',
      statsAllTime: 'All time',
      statsInput: 'Input',
      statsOutput: 'Output',
      statsCacheRead: 'Cache read',
      statsRequests: '{n} requests',
      statsByProvider: 'DSH by provider',
      statsTodayCol: 'Today',
      statsAllTimeCol: 'All time',
      statsTopModels: 'DSH top models',
      statsNameCol: 'Name',
      statsNameColHarness: 'Harness',
      statsNameColProvider: 'Provider',
      statsNameColModel: 'Model',
      statsGenerated: 'Generated {time}',
      statsLoading: 'Scanning local sessions…',
      statsEmpty: 'No token usage recorded yet',
      errorMissingKey: 'No API key is configured for this provider',
      errorUnsupportedProvider: 'The selected provider is not supported by this usage plugin',
      errorDisabled: 'The plugin or this provider is disabled',
      errorUnauthorized: 'The API key is invalid or expired',
      errorForbidden: 'This account may not read the usage',
      errorNetwork: 'Could not reach the usage service (network error)',
      errorTimeout: 'The usage request timed out',
      errorHttp: 'The usage service returned an error',
      errorParse: 'Could not parse the response from the usage service',
      errorRateLimited: 'Too many requests — try again shortly',
      errorStatsUnavailable: 'Token statistics are unavailable',
      errorInternal: 'Internal error in the usage plugin',
      errorBridge: 'The DSH Host bridge is unreachable (the Host half may still be loading)',
      errorGeneric: 'Reading usage failed ({code})',
      buildFailed: 'Could not render the usage details: {message}',
      manageOpen: 'Manage',
      manageOpenHint: 'Review how providers inherit the DSH model settings, edit names and console URLs, and test connections',
      manageTitle: 'Provider management',
      appTitleShort: 'dsh-TokenLens',
      appTitleFull: 'dsh-TokenLens · 词元透镜',
      managePageLabel: 'Management',
      manageBack: '← Back',
      manageBackHint: 'Back to usage details',
      manageSubtitle: 'Expand a provider to edit it; toggles apply immediately and Save submits only changed fields',
      providersLoading: 'Loading provider settings…',
      providersEmpty: 'The Host returned no providers',
      providersStoreFile: 'Settings file: {file}',
      providerKindWindows: 'Quota windows',
      providerKindBalance: 'Balance',
      providerKindUnknown: 'Unknown kind',
      providerEnabled: 'Enabled',
      providerEnableHint: 'Enable or disable {provider}',
      providerBuiltin: 'Built-in',
      providerSubscribed: 'Subscribed',
      providerNotSubscribed: 'Not subscribed',
      providerSubscribedHint: 'Plan quota detected',
      providerNotSubscribedHint: 'No subscription detected (balance / pay-as-you-go or not configured yet)',
      providerStatusConfigured: 'Configured',
      providerStatusMissingKey: 'Missing key',
      providerStatusDisabled: 'Disabled',
      providerStatusTesting: 'Testing…',
      providerStatusOk: 'Available',
      providerStatusError: 'Error',
      providerKeySource: 'Source: {source}',
      providerKeyService: 'Uses the DSH account service — no API key needed',
      providerDshInherited: 'The API key and base URL are inherited from the DSH model settings ({provider}) — no need to fill them in here',
      providerDshUnmanaged:
        'No route for this provider was found in the DSH model settings. Add or sign in to it under DSH "Settings → Model services" first (suggested route id: {provider}); the plugin will then reuse its key and endpoint automatically',
      dshSectionTitle: 'Providers in DSH model settings',
      dshSectionHint: 'From DSH "Settings → Model services"; the plugin reuses their key and endpoint',
      dshSectionCount: '{n} total',
      dshUnsupportedHint: 'Configured in DSH, but the plugin cannot automatically detect its usage API yet',
      presetSectionTitle: 'Plugin adapters (not in DSH)',
      presetSectionHint:
        'These built-in adapter presets move to the DSH list above once they are configured under DSH "Settings → Model services"',
      presetSectionCount: '{n} total',
      presetExpand: 'Expand',
      presetCollapse: 'Collapse',
      providerConsoleURL: 'Console URL',
      providerWorkspaceId: 'Workspace ID (optional)',
      providerWorkspaceIdHint:
        'Leave empty — the plugin finds your workspace from the Control Key. Fill it only when the account has several workspaces and you need a specific one.',
      providerWorkspaceIdPlaceholder: 'Auto-detected; or paste a workspace ID / console URL',
      providerWorkspaceIdTooLong: 'The workspace ID may be at most 120 characters',
      providerControlKey: 'Control Key',
      providerControlKeyHint: 'Written to ~/.amr/config.json as profiles.prod.controlKey after signing in to Open Design; not the inference key from the Cloud API Keys page',
      providerControlKeyPlaceholder: 'Paste the Control Key (never shown again after saving)',
      providerControlKeySaved: 'Saved; paste again to replace it',
      providerConsoleCookie: 'Console cookie',
      providerConsoleCookieHint:
        'Sign in at platform.xiaomimimo.com, then copy the full Cookie request header from your browser devtools (it carries api-platform_serviceToken and userId). The inference key cannot read the quota API, and the cookie expires after about 24 hours — just paste a fresh one when it does',
      providerConsoleCookiePlaceholder: 'Paste the console cookie (never shown again after saving)',
      providerConsoleCookieSaved: 'Saved; paste a fresh one when it expires',
      configureProvider: 'Configure',
      errorOpenDesignConfig: 'Open Design quota needs a workspace ID and a Control Key (not an inference key)',
      designPlanLabel: 'Period Design Plan',
      designPlanHint:
        'Priced from the official per-model rates over the tokens this machine actually consumed (not usedCredits ÷ rate). Open Design serves no period-usage endpoint, so the window total is accumulated locally; treat it as an estimate.',
      designPlanMultiplier: 'priced at the {multiplier}× model rate',
      designPlanWalletShare: 'a further {amount} was paid from the balance and is not counted',
      designPlanPartialPricing: 'includes models with no documented price; the amount is a lower bound',
      designPlanComplete: 'covers every window of this period',
      designPlanPartial: 'only {count} observed window(s)',
      providerConsoleURLPlaceholder: 'Leave empty for the built-in default',
      providerSave: 'Save',
      providerSaving: 'Saving…',
      providerTest: 'Test connection',
      providerTesting: 'Testing…',
      providerUpdateFailed: 'Updating the provider failed',
      providerTestFailed: 'The connection test failed',
      labelStyleTitle: 'Chip name:',
      labelStyleShort: 'Short label',
      labelStyleFull: 'Full name',
      labelStyleSaving: 'Saving…',
      labelStyleHint: 'Choose whether the usage chip above the composer shows the short label or the full provider name',
      manageTabProviders: 'Provider config',
      manageTabSettings: 'Plugin settings',
      manageTabIntelligence: 'Model monitoring',
      intelligencePanelHint:
        'Both settings only affect the health card: the baseline gives an industry reference score, the probe runs fixed anchors plus a parameterised set that rotates monthly through your own route. Neither reads your conversations.',
      intelligencePanelUnsupported: 'This Host version does not expose these settings (needs v1.11.0+).',
      manageTabsLabel: 'Management sections',
      settingsHint: 'Changes save immediately; the defaults apply the next time the usage dialog opens',
      settingsLabelStyle: 'Label style',
      settingsDefaultView: 'Default view',
      settingsDefaultScope: 'Default stats scope',
      settingsScopeProvider: 'Current provider',
      settingsScopeAll: 'All harnesses',
      settingsDetailsExpanded: 'Details default',
      settingsDetailsAuto: 'Auto',
      settingsDetailsExpandedOption: 'Expanded',
      settingsDetailsCollapsed: 'Collapsed',
      settingsResetDefaults: 'Restore defaults',
      settingsResetDefaultsHint: 'Restore the plugin default display settings',
      updateCheckLabel: 'Check for updates at startup',
      updateCheckHint: 'On by default: contacts the npm registry to check for a new version; switch it off to keep the plugin fully local',
      updateCheckOff: 'Off',
      updateCheckOn: 'On',
      updateChecking: 'Checking…',
      updateLatest: 'Up to date: v{version}',
      updateAvailable: 'New version v{latest} available (current v{current})',
      updateCheckFailed: 'Update check failed',
      updateCheckNow: 'Check now',
      updateCheckNever: 'Not checked yet',
      updateOpenNpm: 'Open on npm',
      // The update status now lives on the plugin-version line of the dialog
      // body (footer line removed); these two key the version-line suffix.
      updateVersionNew: 'New version v{latest}',
      updateVersionLatest: 'Up to date',
      // Kept for compatibility (the footer line is no longer rendered).
      updateDialogLine: 'New version v{latest} · Open on npm',
      providerBothLabels: 'Short label: {short} · Full name: {full}',
      providerShortLabel: 'Short label',
      providerShortLabelHint: '1–12 characters',
      providerShortLabelTooLong: 'The short label may be at most 12 characters',
      providerFullName: 'Full name',
      providerFullNameHint: '1–40 characters',
      providerFullNameTooLong: 'The full name may be at most 40 characters',
      providerRestoreNames: 'Restore default names',
      providerRestoreNamesHint: 'Clear the custom names and restore the built-in defaults',
      customSectionTitle: 'Custom adapters',
      customSectionCount: '{n} total',
      customSectionHint: 'Reads usage from a declared API endpoint and JSON field paths; listed here when no DSH route matches',
      customDelete: 'Delete',
      customDeleting: 'Deleting…',
      customDeleteHint: 'Delete this custom usage adapter',
      customProviderBadge: 'Custom',
      customProviderHint: 'Custom adapter: reads usage from the declared API endpoint and JSON field paths',
      providerFilterLabel: 'Provider source',
      filterConfigured: 'Configured',
      filterBuiltin: 'Built-in',
      filterAll: 'All',
      filterEmptyConfigured: 'No configured providers yet',
      filterEmptyConfiguredHint: 'Add providers under DSH "Settings → Model services" and they will appear here automatically',
      builtinSectionTitle: 'Built-in provider adapters',
      builtinSectionHint: 'Built-in preset adapters; configuring one under DSH "Settings → Model services" also lists it under Configured',
    }

    /** Interpolate `{name}` placeholders. */
    function fill(template, params) {
      return String(template).replace(/\{(\w+)\}/g, (_, key) =>
        params !== undefined && params[key] !== undefined ? String(params[key]) : `{${key}}`,
      )
    }

    /** The framework-bound `t` seat captured in `apply`, used only as a fallback. */
    let boundTranslate = null
    /** The app locale reported to the Host in `hello` (diagnostics only). */
    let appLocale = ''

    /** Fallback translator for the (unexpected) case a component gets no `t`. */
    function fallbackTranslate(key, params) {
      const template = typeof boundTranslate === 'function' ? boundTranslate(key) : undefined
      const source = typeof template === 'string' && template !== '' ? template : (zh[key] ?? en[key] ?? key)
      return params === undefined ? source : fill(source, params)
    }

    /** The `t` seat of one component: the framework's, else the captured one. */
    function tOf(props) {
      return typeof props?.t === 'function' ? props.t : fallbackTranslate
    }

    // ---------------------------------------------------------------------
    // Inline icons (dependency-free; no text nodes, so `textOf` stays clean).
    // ---------------------------------------------------------------------

    /**
     * 16×16 stroke icons: name → path `d` list. `stroke` is `currentColor`, so
     * an icon inherits the color of the title / button / pill that hosts it.
     * The list is deliberately small and local: the bundle may import no asset
     * and no icon package.
     */
    const ICON_PATHS = {
      gauge: ['M2.5 12.5a5.5 5.5 0 1 1 11 0', 'M8 9.6 10.6 6.2', 'M8 12.5h.01'],
      chart: ['M3 13V8.2', 'M6.4 13V5', 'M9.8 13V9.6', 'M13.2 13V3.2', 'M2.4 13h11.2'],
      list: ['M3 4.2h.01', 'M6.4 4.2H13.2', 'M3 8h.01', 'M6.4 8H13.2', 'M3 11.8h.01', 'M6.4 11.8H13.2'],
      server: ['M2.8 3.2h10.4v3.4H2.8z', 'M2.8 9.4h10.4v3.4H2.8z', 'M4.8 4.9h.01', 'M4.8 11.1h.01'],
      cube: ['M8 2.4 13.4 5.4v5.2L8 13.6 2.6 10.6V5.4z', 'M2.8 5.6 8 8.5l5.2-2.9', 'M8 8.5v4.9'],
      layers: ['M8 2.4 13.4 5.2 8 8 2.6 5.2z', 'M2.8 7.9 8 10.7l5.2-2.8', 'M2.8 10.6 8 13.4l5.2-2.8'],
      gear: [
        'M8 6.1a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8Z',
        'M8 2v1.3',
        'M8 12.7V14',
        'M2 8h1.3',
        'M12.7 8H14',
        'M3.7 3.7l.9.9',
        'M11.4 11.4l.9.9',
        'M12.3 3.7l-.9.9',
        'M4.6 11.4l-.9.9',
      ],
      external: ['M6.6 3.4H3.9a.9.9 0 0 0-.9.9v7.8a.9.9 0 0 0 .9.9h7.8a.9.9 0 0 0 .9-.9V9.4', 'M9.4 2.5h4.1v4.1', 'M8.1 7.9 13.4 2.6'],
      windows: ['M2.6 3.4h10.8v9.2H2.6z', 'M8 3.4v9.2', 'M2.6 7.9h10.8'],
      coin: ['M8 2.4a5.6 5.6 0 1 0 0 11.2A5.6 5.6 0 0 0 8 2.4Z', 'M8 5.2v5.6', 'M6.3 6.6h3.4', 'M6.3 9.4h3.4'],
      check: ['M3 8.4 6.2 11.4 13 4.4'],
      // v1.7.6: the repository mark, drawn stroke-only like every other icon.
      github: [
        'M8 2.4a5.6 5.6 0 0 0-1.7 10.9c.3.1.4-.1.4-.3v-1c-1.5.3-1.9-.7-1.9-.7-.2-.6-.6-.7-.6-.7-.5-.4 0-.4 0-.4.5 0 .8.5.8.5.5.9 1.3.6 1.7.5 0-.4.2-.7.3-.8-1.3-.1-2.6-.6-2.6-2.7 0-.6.2-1.1.6-1.5-.1-.1-.2-.7 0-1.4 0 0 .5-.2 1.6.6a5.4 5.4 0 0 1 2.8 0c1.1-.8 1.6-.6 1.6-.6.3.7.1 1.3.1 1.4.3.4.5.9.5 1.5 0 2.1-1.3 2.6-2.6 2.7.2.2.4.5.4 1v1.5c0 .2.1.4.4.3A5.6 5.6 0 0 0 8 2.4Z',
      ],
      alert: ['M8 2.5 14 13.2H2z', 'M8 6.2v3.2', 'M8 11.3h.01'],
      spinner: ['M8 2.5a5.5 5.5 0 1 1-5.5 5.5', 'M8 5.5v2.8'],
      ban: ['M3.2 3.2 12.8 12.8', 'M8 2.4a5.6 5.6 0 1 0 0 11.2A5.6 5.6 0 0 0 8 2.4Z'],
      key: ['M5.6 8.8a2.9 2.9 0 1 0 0-5.8 2.9 2.9 0 0 0 0 5.8Z', 'M7.8 6.7 13.2 12.1', 'M11.1 10 12.3 8.8', 'M12.1 11 13.2 9.9'],
      tag: ['M2.6 2.6h4.9l5.9 5.9-4.9 4.9-5.9-5.9z', 'M5.3 5.3h.01'],
      text: ['M2.8 4.2h10.4', 'M2.8 8h7.4', 'M2.8 11.8h9.2'],
      save: ['M3.1 3.1h7.5L13 5.4v7.5H3.1z', 'M5.6 3.1v3.1h4.6V3.1', 'M5.6 12.9V9.7h4.8v3.2'],
      trash: ['M3.4 4.4h9.2', 'M6 4.4V2.9h4v1.5', 'M4.5 4.4 5.2 13.1h5.6l.7-8.7', 'M6.7 7v3.6', 'M9.3 7v3.6'],
      bolt: ['M8.9 2 4.4 8.9h2.7L7.1 14l4.5-6.9H8.9z'],
      // v1.8.0: the health card mark (a heartbeat line).
      pulse: ['M2 8.4h2.6', 'M4.6 8.4 6.4 4.6 8.9 11.6 10.6 8.4H14'],
      plus: ['M8 3.2v9.6', 'M3.2 8h9.6'],
      edit: ['M3.2 12.8h2.4L13 5.4l-2.4-2.4L3.2 10.4z', 'M9.3 3.3l2.4 2.4'],
      info: ['M8 2.4a5.6 5.6 0 1 0 0 11.2A5.6 5.6 0 0 0 8 2.4Z', 'M8 7.2v4', 'M8 5.1h.01'],
    }

    /**
     * One inline SVG icon element (12–16px stroke icon, `aria-hidden`).
     *
     * It returns an SVG *element* rather than a component so the rendered tree
     * really contains `<svg>`/`<path>` nodes (a hook-less test renderer or the
     * real React renderer both see them). Because the element carries no text
     * child, the existing `textOf` assertions keep matching exactly.
     */
    function Icon(name, size) {
      const paths = ICON_PATHS[name]
      if (!Array.isArray(paths) || paths.length === 0) return null
      const px = Number.isFinite(size) ? Math.min(16, Math.max(12, size)) : 14
      return h(
        'svg',
        {
          className: 'dsh-tokenlens-icon',
          viewBox: '0 0 16 16',
          width: px,
          height: px,
          style: { flex: '0 0 auto', width: `${px}px`, height: `${px}px`, minWidth: `${px}px`, overflow: 'visible' },
          fill: 'none',
          stroke: 'currentColor',
          'stroke-width': 1.4,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        paths.map((d, index) => h('path', { key: index, d })),
      )
    }

    // ---------------------------------------------------------------------
    // Formatting helpers (pure; hostile input must never throw).
    // ---------------------------------------------------------------------

    /** 0..100 number or null. */
    function clampPercent(value) {
      let numeric = value
      if (typeof numeric === 'string' && numeric.trim() !== '') numeric = Number(numeric)
      if (typeof numeric !== 'number' || !Number.isFinite(numeric)) return null
      return Math.min(100, Math.max(0, numeric))
    }

    /** A finite non-negative number or null. */
    function numberOrNull(value) {
      const numeric = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
      return typeof numeric === 'number' && Number.isFinite(numeric) && numeric >= 0 ? numeric : null
    }

    /** A non-empty string or ''. */
    function stringOrEmpty(value) {
      return typeof value === 'string' ? value : ''
    }

    /** Percent text: `2%`, `2.5%`, or the em dash for unknown. */
    function formatPercent(value, t) {
      if (!Number.isFinite(value)) return t('unknownPercent')
      const rounded = Math.round(value * 10) / 10
      const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
      return t('percent', { percent: text })
    }

    /** Bar width as a percentage number. */
    function barWidth(value) {
      return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0
    }

    /** Drop trailing zeroes from a fixed-point string: `2.00` → `2`, `268.50` → `268.5`. */
    function trimZeroes(text) {
      return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text
    }

    /** Compact token count: `812`, `268.5M`, `2.98B`. */
    function formatTokensCompact(value) {
      if (!Number.isFinite(value) || value <= 0) return '0'
      if (value >= 1e9) return `${trimZeroes((value / 1e9).toFixed(2))}B`
      if (value >= 1e6) return `${trimZeroes((value / 1e6).toFixed(1))}M`
      if (value >= 1e3) return `${trimZeroes((value / 1e3).toFixed(1))}K`
      return String(Math.round(value))
    }

    /**
     * Precise local-token count (v0.12.1): every number in the local-token
     * section keeps EXACTLY three decimal places once it is scaled, e.g. `812`,
     * `1.234K`, `448.902M`, `2.882B`, `3.000B` (trailing zeros stay).
     *
     * This is deliberately separate from {@link formatTokensCompact}: request /
     * message counts keep their compact, trimmed style and must not change.
     */
    function formatTokensPrecise(value) {
      if (!Number.isFinite(value) || value <= 0) return '0'
      if (value < 1e3) return String(Math.round(value))
      const units = [
        [1e12, 'T'],
        [1e9, 'B'],
        [1e6, 'M'],
        [1e3, 'K'],
      ]
      for (let index = 0; index < units.length; index += 1) {
        const [scale, suffix] = units[index]
        if (value < scale) continue
        const scaled = value / scale
        // Three-decimal rounding may carry into the next unit (999,999,999 → 1.000B).
        if (scaled >= 999.9995 && index > 0) {
          const [largerScale, largerSuffix] = units[index - 1]
          return `${(value / largerScale).toFixed(3)}${largerSuffix}`
        }
        return `${scaled.toFixed(3)}${suffix}`
      }
      return String(Math.round(value))
    }

    /** Request/message counts: localized below 10k, compact above. */
    function formatCount(value) {
      if (!Number.isFinite(value) || value <= 0) return '0'
      if (value >= 10000) return formatTokensCompact(value)
      try {
        return Math.round(value).toLocaleString()
      } catch {
        return String(Math.round(value))
      }
    }

    /** Money text: `¥2.26`, `$4.50`; unknown currencies fall back to Intl. */
    function formatMoney(amount, currency) {
      if (!Number.isFinite(amount)) return '—'
      const code = typeof currency === 'string' && currency !== '' ? currency.toUpperCase() : ''
      const symbol = CURRENCY_SYMBOLS[code]
      if (symbol !== undefined) return `${symbol}${amount.toFixed(2)}`
      try {
        return new Intl.NumberFormat(undefined, {
          style: 'currency',
          currency: code === '' ? 'USD' : code,
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(amount)
      } catch {
        return `${amount.toFixed(2)}${code === '' ? '' : ` ${code}`}`
      }
    }

    /**
     * Severity of one window: <70 normal, 70–89 warning, >=90 critical.
     * A non-ok upstream status is critical whatever the percentage says.
     */
    function levelOf(percent, status) {
      if (typeof status === 'string' && status !== '' && status !== OK_STATUS && status !== 'unknown') return 'critical'
      if (!Number.isFinite(percent)) return 'unknown'
      if (percent >= 90) return 'critical'
      if (percent >= 70) return 'warning'
      return 'normal'
    }

    const LEVEL_RANK = { unknown: 0, normal: 1, warning: 2, critical: 3 }

    /** The worse of two levels. */
    function worseLevel(a, b) {
      return (LEVEL_RANK[b] ?? 0) > (LEVEL_RANK[a] ?? 0) ? b : a
    }

    /** A reset countdown, live-ticking against `now`. */
    function formatReset(remainingMs, t) {
      if (!Number.isFinite(remainingMs)) return t('resetUnknown')
      if (remainingMs <= 0) return t('resettingNow')
      const total = Math.ceil(remainingMs / 1000)
      const days = Math.floor(total / 86400)
      const hours = Math.floor((total % 86400) / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      const seconds = total % 60
      const parts = []
      if (days > 0) parts.push(t('durationDay', { n: days }))
      if (hours > 0) parts.push(t('durationHour', { n: hours }))
      if (minutes > 0 && days === 0) parts.push(t('durationMinute', { n: minutes }))
      if (parts.length === 0) parts.push(t('durationSecond', { n: Math.max(1, seconds) }))
      return t('resetIn', { time: parts.join(' ') })
    }

    /** Local wall-clock text for an ISO timestamp. */
    function formatClock(iso) {
      if (typeof iso !== 'string' || iso === '') return ''
      const ms = Date.parse(iso)
      if (!Number.isFinite(ms)) return ''
      try {
        return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      } catch {
        return ''
      }
    }

    /** A coarse "how long ago" label. */
    function formatAge(ageMs, t) {
      if (!Number.isFinite(ageMs) || ageMs < 60000) return t('ageJustNow')
      const minutes = Math.floor(ageMs / 60000)
      if (minutes < 60) return t('ageMinutes', { n: minutes })
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return t('ageHours', { n: hours })
      return t('ageDays', { n: Math.floor(hours / 24) })
    }

    /** Reset time for one window, counting down from the message's `now`. */
    function remainingOf(window, loadedAt, now) {
      const resetsMs = typeof window.resetsAt === 'string' && window.resetsAt !== '' ? Date.parse(window.resetsAt) : NaN
      if (Number.isFinite(resetsMs)) return Math.max(0, resetsMs - now)
      if (Number.isFinite(window.remainingMs)) {
        const anchor = Number.isFinite(loadedAt) && loadedAt > 0 ? loadedAt : now
        return Math.max(0, window.remainingMs - (now - anchor))
      }
      return null
    }

    /** The wall-clock reset moment as `YYYY/MM/DD HH:mm` (local), or null. */
    function resetDateOf(window, loadedAt, now) {
      if (window === null || typeof window !== 'object') return null
      let ms = typeof window.resetsAt === 'string' && window.resetsAt !== '' ? Date.parse(window.resetsAt) : NaN
      if (!Number.isFinite(ms) && Number.isFinite(window.remainingMs)) {
        const anchor = Number.isFinite(loadedAt) && loadedAt > 0 ? loadedAt : now
        ms = anchor + window.remainingMs
      }
      if (!Number.isFinite(ms)) return null
      try {
        return new Date(ms).toLocaleString(undefined, {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        })
      } catch {
        return null
      }
    }

    // ---------------------------------------------------------------------
    // Wire normalization (defensive: every field may be missing or wrong).
    // ---------------------------------------------------------------------

    /** Normalize a wire window; `null` stays `null` (the provider cannot report it). */
    function normalizeWindow(id, raw) {
      if (raw === null || typeof raw !== 'object') return null
      return {
        id,
        percent: clampPercent(raw.percent),
        status: typeof raw.status === 'string' && raw.status !== '' ? raw.status : 'unknown',
        resetsAt: typeof raw.resetsAt === 'string' ? raw.resetsAt : null,
        remainingMs: Number.isFinite(raw.remainingMs) ? raw.remainingMs : null,
        // v1.5.2: the window instance's own start (an anchored Design Plan window
        // does not begin "N hours ago"), so the local token slice is aligned with
        // the allowance the percentage describes.
        startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : null,
        // Provider-native capacity (e.g. Command Code USD): shown only when all
        // three fields are usable, so an unsized window never renders "$undefined".
        used: numberOrNull(raw.used),
        cap: numberOrNull(raw.cap),
        unit: typeof raw.unit === 'string' && raw.unit !== '' ? raw.unit : '',
      }
    }

    /** A provider description from the wire. */
    function normalizeProvider(raw) {
      const source = raw !== null && typeof raw === 'object' ? raw : {}
      const id = stringOrEmpty(source.id)
      const label = stringOrEmpty(source.label) || PROVIDER_LABELS[id] || id
      const kind = source.kind === 'windows' || source.kind === 'balance' ? source.kind : 'unknown'
      return { id, label, kind }
    }

    /** A plan description (`{id,label}`) or null. */
    function normalizePlan(raw) {
      if (raw === null || typeof raw !== 'object') return null
      const label = stringOrEmpty(raw.label) || stringOrEmpty(raw.id)
      if (label === '') return null
      return { id: stringOrEmpty(raw.id), label }
    }

    /** The `{amount, currency, granted, toppedUp}` balance (+ wallets for account providers), or null. */
    function normalizeBalance(raw) {
      if (raw === null || typeof raw !== 'object') return null
      const amount = numberOrNull(raw.amount)
      if (amount === null) return null
      const walletList = (list) =>
        Array.isArray(list)
          ? list
              .filter((entry) => entry !== null && typeof entry === 'object')
              .map((entry) => ({ currency: stringOrEmpty(entry.currency), amount: numberOrNull(entry.amount) }))
              .filter((entry) => entry.amount !== null)
          : []
      return {
        amount,
        currency: stringOrEmpty(raw.currency),
        granted: numberOrNull(raw.granted),
        toppedUp: numberOrNull(raw.toppedUp),
        wallets: walletList(raw.wallets),
        bonus: walletList(raw.bonus),
      }
    }

    /** The `{remaining, granted, purchased}` credits, or null when nothing is known. */
    function normalizeCredits(raw) {
      if (raw === null || typeof raw !== 'object') return null
      const credits = {
        remaining: numberOrNull(raw.remaining),
        granted: numberOrNull(raw.granted),
        purchased: numberOrNull(raw.purchased),
        // v1.7.3: the per-model allowance is ADVERTISING, not the meter's
        // denominator — the console measures the monthly percentage against the
        // credit pool. It is kept only so the card can explain the difference.
        poolUsd: numberOrNull(raw.poolUsd),
        allowanceUsd: numberOrNull(raw.allowanceUsd),
        allowanceModel: typeof raw.allowanceModel === 'string' && raw.allowanceModel !== '' ? raw.allowanceModel : null,
        allowanceBasis: typeof raw.allowanceBasis === 'string' ? raw.allowanceBasis : null,
      }
      if (credits.remaining === null && credits.granted === null && credits.purchased === null) return null
      return credits
    }

    /** The `{name, userName}` account display info, or null. */
    function normalizeAccount(raw) {
      if (raw === null || typeof raw !== 'object') return null
      const name = stringOrEmpty(raw.name)
      const userName = stringOrEmpty(raw.userName)
      if (name === '' && userName === '') return null
      return { name, userName }
    }

    /** The `{console}` provider web links (v0.5.2 wire), or null when unknown. */
    function normalizeLinks(raw) {
      if (raw === null || typeof raw !== 'object') return null
      const url = typeof raw.console === 'string' ? raw.console.trim() : ''
      // Only real web URLs: a junk/protocol-relative value must never become an
      // anchor href (no `javascript:` and no relative navigation).
      if (!/^https?:\/\//i.test(url)) return null
      return { console: url }
    }

    /**
     * The open-design period estimate (v1.5.0), or null.
     *
     * Open Design serves no period-usage endpoint, so the Host accumulates the
     * weekly windows it observes. Everything here is optional: an older Host
     * omits the field entirely and renders no line.
     */
    function normalizeDesignPlan(raw) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
      const usedCredits = numberOrNull(raw.usedCredits)
      if (usedCredits === null || usedCredits <= 0) return null
      const windows = Number.isFinite(raw.windows) && raw.windows > 0 ? Math.round(raw.windows) : 0
      const estimatedUsd = numberOrNull(raw.estimatedUsd)
      const limitPerWindow = numberOrNull(raw.limitPerWindow)
      // v1.6.0 documented-price context: the cap the model mix entitles and the
      // share of it consumed. Both are optional (an older Host omits them).
      const monthlyCapUsd = numberOrNull(raw.monthlyCapUsd)
      const capPercent = numberOrNull(raw.capPercent)
      const multiplier = numberOrNull(raw.multiplier)
      return {
        periodStart: stringOrEmpty(raw.periodStart),
        periodEnd: stringOrEmpty(raw.periodEnd),
        usedCredits,
        estimatedUsd,
        windows,
        complete: raw.complete === true,
        since: stringOrEmpty(raw.since),
        limitPerWindow: limitPerWindow !== null && limitPerWindow > 0 ? limitPerWindow : null,
        monthlyCapUsd: monthlyCapUsd !== null && monthlyCapUsd > 0 ? monthlyCapUsd : null,
        capPercent,
        multiplier: multiplier !== null && multiplier > 0 ? multiplier : null,
        // v1.6.4: the wallet-inclusive local token estimate, shown only as context
        // next to the Design-Plan-only figure (they differ by wallet-paid calls).
        localPricedUsd: numberOrNull(raw.localPricedUsd),
        // v1.6.2: some consumed model had no documented price, so the dollar
        // figure is a lower bound and must not read as complete.
        partial: raw.partial === true,
      }
    }

    /** The whole wire snapshot, or null. */
    function normalizeSnapshot(raw) {
      if (raw === null || typeof raw !== 'object') return null
      const windows = raw.windows !== null && typeof raw.windows === 'object' ? raw.windows : null
      const normalizedWindows =
        windows === null
          ? null
          : {
              rolling: normalizeWindow('rolling', windows.rolling),
              weekly: normalizeWindow('weekly', windows.weekly),
              monthly: normalizeWindow('monthly', windows.monthly),
            }
      return {
        version: Number.isFinite(raw.version) ? raw.version : 0,
        provider: normalizeProvider(raw.provider),
        plan: normalizePlan(raw.plan),
        windows: normalizedWindows,
        balance: normalizeBalance(raw.balance),
        credits: normalizeCredits(raw.credits),
        account: normalizeAccount(raw.account),
        links: normalizeLinks(raw.links),
        // v1.5.0: open-design only; absent everywhere else.
        designPlan: normalizeDesignPlan(raw.designPlan),
        fetchedAt: stringOrEmpty(raw.fetchedAt),
        ageMs: Number.isFinite(raw.ageMs) ? raw.ageMs : null,
        stale: raw.stale === true,
        source: stringOrEmpty(raw.source),
      }
    }

    /** One provider from the management list, or null when it has no usable id. */
    function normalizeProviderEntry(raw) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
      const providerId = (stringOrEmpty(raw.providerId) || stringOrEmpty(raw.id)).trim()
      if (providerId === '') return null
      const label = (stringOrEmpty(raw.label) || PROVIDER_LABELS[providerId] || providerId).trim()
      // v0.10.0 wire carries the compact brand too; an old Host omits it, so fall
      // back to the local catalog (and finally to the full label).
      const wireShort = (stringOrEmpty(raw.shortLabel) || '').trim()
      const mappedShort = PROVIDER_SHORT_LABELS[canonicalProviderId(providerId)] ?? PROVIDER_SHORT_LABELS[providerId]
      const shortLabel = wireShort !== '' ? wireShort : (mappedShort ?? (label === '' ? providerId : label))
      // v0.13.0: the Host flags providers whose route already lives in the DSH
      // model settings (`dshManaged`, plus the route id for the hint). Both the
      // flag and a usable route id are required; a missing hint (an older Host, or
      // a partial payload) reads as "not managed", and the editor then explains
      // how to add that route instead of offering any credential input.
      const wireDshProviderId = (stringOrEmpty(raw.dshProviderId) || '').trim()
      const dshManaged = raw.dshManaged === true && wireDshProviderId !== ''
      // v1.3.5: workspace-scoped adapters (Open Design) carry the workspace id a
      // user may set on this page. Absent on every other provider (and on an
      // older Host), where it normalizes to '' and no field renders.
      const workspaceId = (stringOrEmpty(raw.workspaceId) || '').trim()
      // v0.16.0: user-declared custom adapters are flagged `custom:true` (and are
      // no longer builtin). The Host currently returns only the display/credential
      // hints, so the optional declaration tail is normalized defensively: a Host
      // that later echoes the definition makes the edit form prefilled for free.
      return {
        providerId,
        label: label === '' ? providerId : label,
        shortLabel,
        kind: raw.kind === 'windows' || raw.kind === 'balance' ? raw.kind : 'unknown',
        enabled: raw.enabled !== false,
        hasKey: raw.hasKey === true,
        keySource: (stringOrEmpty(raw.keySource) || 'none').trim(),
        consoleUrl: stringOrEmpty(raw.consoleUrl).trim(),
        builtin: raw.builtin === true,
        custom: raw.custom === true,
        // v0.23.0: the Host detects a plan/quota subscription from the last
        // successful snapshot (a plan id or a real numeric percentage window).
        // Anything but an explicit `true` reads as "not subscribed".
        subscribed: raw.subscribed === true,
        note: stringOrEmpty(raw.note).trim(),
        apiKeyRef: stringOrEmpty(raw.apiKeyRef).trim(),
        baseURL: stringOrEmpty(raw.baseURL).trim(),
        usagePath: stringOrEmpty(raw.usagePath).trim(),
        amountPath: stringOrEmpty(raw.amountPath).trim(),
        currency: stringOrEmpty(raw.currency).trim(),
        grantedPath: stringOrEmpty(raw.grantedPath).trim(),
        toppedUpPath: stringOrEmpty(raw.toppedUpPath).trim(),
        percentScale: raw.percentScale === 'fraction' ? 'fraction' : 'percent',
        windows: normalizeCustomWindows(raw.windows),
        dshManaged,
        dshProviderId: dshManaged ? wireDshProviderId : '',
        // v1.3.5: the Host only sends this field for adapters that use it; its
        // mere presence is the capability flag that renders the input.
        workspaceId,
        supportsWorkspaceId: Object.prototype.hasOwnProperty.call(raw, 'workspaceId'),
        // v1.6.5: cookie-authenticated consoles (Xiaomi MiMo) reuse the same
        // write-only secret slot, labelled as a cookie instead of a key.
        supportsConsoleCookie: raw.supportsConsoleCookie === true,
      }
    }

    /** The `{rolling,weekly,monthly}` percent/reset paths of a custom windows adapter, or null. */
    function normalizeCustomWindows(raw) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
      const windows = {}
      let found = false
      for (const id of WINDOW_ORDER) {
        const entry = raw[id]
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
        const percentPath = stringOrEmpty(entry.percentPath).trim()
        if (percentPath === '') continue
        windows[id] = { percentPath, resetPath: stringOrEmpty(entry.resetPath).trim() }
        found = true
      }
      return found ? windows : null
    }

    /** The chip-brand style of the providers payload; junk/absent values mean `short`. */
    function normalizeLabelStyle(raw) {
      return raw === 'full' ? 'full' : 'short'
    }

    /** One `defaultView` setting: 'chart' | 'data' (junk means the chart default). */
    function normalizeDisplayView(raw) {
      return raw === 'data' ? 'data' : 'chart'
    }

    /** One `defaultScope` setting: 'provider' | 'all' (junk means the provider default). */
    function normalizeDisplayScope(raw) {
      return raw === 'all' ? 'all' : 'provider'
    }

    /** One `detailsExpanded` setting: 'auto' | 'expanded' | 'collapsed'. */
    function normalizeDetailsExpanded(raw) {
      return raw === 'expanded' || raw === 'collapsed' ? raw : 'auto'
    }

    /** One `detailsWindow` setting: 'today' | 'last7Days' | 'second' | 'total' (junk means 总计). */
    function normalizeDetailsWindow(raw) {
      return raw === 'today' || raw === 'last7Days' || raw === 'second' ? raw : 'total'
    }

    /**
     * The five display settings plus 「启动时检查更新」 of the `providers`
     * payload, every field normalized to a usable value so old Hosts keep the
     * previous defaults.
     */
    function normalizePluginSettings(raw) {
      const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      return {
        labelStyle: normalizeLabelStyle(source.labelStyle),
        defaultView: normalizeDisplayView(source.defaultView),
        defaultScope: normalizeDisplayScope(source.defaultScope),
        detailsExpanded: normalizeDetailsExpanded(source.detailsExpanded),
        detailsWindow: normalizeDetailsWindow(source.detailsWindow),
        // The startup update check is ON by default (v1.3.1): only an explicit
        // boolean is honored, so an old Host that omits the field stays on.
        updateCheck:
          typeof source.updateCheck === 'boolean' ? source.updateCheck : DEFAULT_PLUGIN_SETTINGS.updateCheck,
      }
    }

    /**
     * The optional `update` object of the hello / providers envelope: the last
     * known update check result, or null when the Host never checked.
     *
     * Defensive by design — the update UI must never throw on hostile wire
     * data. String fields collapse to `''`/null, `available` is only claimed
     * when it is literally `true` *and* names a version, and a wire error keeps
     * the shared normalized error shape.
     */
    function normalizeUpdate(raw) {
      if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null
      const current = stringOrEmpty(raw.current).trim()
      const latestText = stringOrEmpty(raw.latest).trim()
      const latest = latestText === '' ? null : latestText
      return {
        current,
        latest,
        available: raw.available === true && latest !== null,
        checkedAt: stringOrEmpty(raw.checkedAt).trim(),
        error: raw.error === null || raw.error === undefined ? null : normalizeError(raw.error),
      }
    }

    /** Whether two normalized update infos are render-identical (avoids store churn). */
    function sameUpdate(a, b) {
      if (a === b) return true
      if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
      if (a.current !== b.current || a.latest !== b.latest || a.available !== b.available || a.checkedAt !== b.checkedAt) {
        return false
      }
      if (a.error === null || b.error === null) return a.error === b.error
      return (
        a.error.code === b.error.code &&
        a.error.message === b.error.message &&
        a.error.retryable === b.error.retryable
      )
    }

    /**
     * One route discovered in the DSH model settings (v0.15.0), or null when it
     * has no usable id. `supported` plus a `usageProviderId` means the plugin has
     * a usage adapter for this route; a route without one is listed read-only.
     */
    function normalizeDshProviderEntry(raw) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
      const providerId = (stringOrEmpty(raw.providerId) || stringOrEmpty(raw.id)).trim()
      if (providerId === '') return null
      const label = (stringOrEmpty(raw.label) || providerId).trim()
      const usageProviderId = (stringOrEmpty(raw.usageProviderId) || '').trim()
      const supported = raw.supported === true && usageProviderId !== ''
      return {
        providerId,
        label: label === '' ? providerId : label,
        supported,
        usageProviderId: supported ? usageProviderId : '',
      }
    }

    /** Dedupe a provider list by `providerId` (last entry wins, first position kept). */
    function dedupeByProviderId(items) {
      const byId = new Map()
      for (const item of items) {
        if (item === null || item === undefined || typeof item !== 'object') continue
        const providerId = stringOrEmpty(item.providerId).trim()
        if (providerId === '') continue
        byId.set(providerId, item)
      }
      return [...byId.values()]
    }

    /**
     * The `{providers, dshProviders, settings, storeFile}` management payload;
     * junk lists collapse to empty. `labelCatalog` caches the wire labels per
     * provider so the chip can resolve a brand before the page is ever opened.
     * `dshProviders` (v0.15.0) is every route in the DSH model settings; an old
     * Host omits it and the page falls back to the flat preset list.
     */
    /** The management-page AI settings (v1.11.0); no secret is ever included. */
    function normalizeIntelligenceSettings(raw) {
      if (raw === null || raw === undefined || typeof raw !== 'object') return null
      const probe = raw.probe !== null && typeof raw.probe === 'object' ? raw.probe : {}
      const baseline = raw.baseline !== null && typeof raw.baseline === 'object' ? raw.baseline : {}
      const num = (value, fallback) => (Number.isFinite(value) ? value : fallback)
      return {
        aaConfigured: raw.aaConfigured === true,
        aaKeyRef: stringOrEmpty(raw.aaKeyRef),
        baseline: {
          available: baseline.available === true,
          indexVersion: stringOrEmpty(baseline.indexVersion),
          stale: baseline.stale === true,
          error: baseline.error === null || baseline.error === undefined ? null : stringOrEmpty(baseline.error) || 'error',
        },
        probe: {
          enabled: probe.enabled === true,
          mode: stringOrEmpty(probe.mode) === 'fixed' ? 'fixed' : 'follow',
          target: {
            providerId: stringOrEmpty(probe.target?.providerId),
            modelId: stringOrEmpty(probe.target?.modelId),
          },
          providerId: stringOrEmpty(probe.providerId),
          modelId: stringOrEmpty(probe.modelId),
          baseURL: stringOrEmpty(probe.baseURL),
          intervalHours: num(probe.intervalHours, 24),
          atHour: num(probe.atHour, -1),
          maxRunsPerDay: num(probe.maxRunsPerDay, 1),
          // v1.31.7: the rotation unit must survive the settings payload round-trip,
          // otherwise the page rebuilds the draft from "month" after every save.
          rotationUnit: ['hour', 'day', 'week', 'month', 'year'].includes(probe.rotationUnit)
            ? probe.rotationUnit
            : 'month',
          runnable: probe.runnable === true,
          reason: stringOrEmpty(probe.reason),
        },
        // v1.31.2: the official endpoint used by the on-demand comparison.
        official: {
          enabled: raw.official?.enabled === true,
          configured: raw.official?.configured === true,
          baseURL: stringOrEmpty(raw.official?.baseURL),
          modelId: stringOrEmpty(raw.official?.modelId),
          hasKey: raw.official?.hasKey === true,
          runnable: raw.official?.runnable === true,
        },
      }
    }

    function normalizeProvidersPayload(raw) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
      const list = Array.isArray(raw.providers) ? raw.providers : []
      const providers = []
      const labelCatalog = {}
      for (const entry of list) {
        const provider = normalizeProviderEntry(entry)
        if (provider === null) continue
        providers.push(provider)
        labelCatalog[provider.providerId] = { label: provider.label, shortLabel: provider.shortLabel }
        const canonical = canonicalProviderId(provider.providerId)
        if (typeof canonical === 'string' && canonical !== '' && labelCatalog[canonical] === undefined) {
          labelCatalog[canonical] = { label: provider.label, shortLabel: provider.shortLabel }
        }
      }
      const dshProviders = Array.isArray(raw.dshProviders)
        ? raw.dshProviders.map((entry) => normalizeDshProviderEntry(entry)).filter((entry) => entry !== null)
        : []
      const settings = raw.settings !== null && typeof raw.settings === 'object' ? raw.settings : {}
      // The update check result travels with every providers payload; `hasUpdate`
      // distinguishes "the Host said null" from "an old Host omitted the field",
      // so a hello-provided result is never wiped by a payload without it.
      const hasUpdate = Object.prototype.hasOwnProperty.call(raw, 'update')
      return {
        // v0.17.0 identity: dedupe by providerId, last-wins, so the filter tabs
        // never list the same provider twice even if the Host sends a duplicate.
        providers: dedupeByProviderId(providers),
        dshProviders: dedupeByProviderId(dshProviders),
        // Whether this Host knows about DSH model-settings discovery at all. A
        // present-but-empty array means "new Host, no DSH routes configured", so
        // the page shows the 已配置 empty state instead of the legacy flat list.
        hasDshProviders: Array.isArray(raw.dshProviders),
        storeFile: stringOrEmpty(raw.storeFile).trim(),
        storeFileDisplay: stringOrEmpty(raw.storeFileDisplay).trim(),
        settings: normalizePluginSettings(settings),
        update: hasUpdate ? normalizeUpdate(raw.update) : null,
        hasUpdate,
        // v1.11.0: the AI-settings block (AA key presence + probe target).
        intelligence: normalizeIntelligenceSettings(raw.intelligence),
        // v1.3.2: the running Host version. A page whose one-time `hello` was
        // answered before a plugin update can adopt the new value from here.
        version: stringOrEmpty(raw.version).trim(),
        // Optional: the Host may advertise the npm page its links should open.
        updatePackageUrl: stringOrEmpty(raw.updatePackageUrl).trim(),
        labelCatalog,
      }
    }

    /** Whether this provider reads a DSH-managed account instead of a stored API key. */
    function providerUsesAccountService(provider) {
      return (
        provider !== null &&
        typeof provider === 'object' &&
        (provider.providerId === 'deepseek-account' || provider.keySource === 'service')
      )
    }

    /**
     * Whether the provider's key + base URL are inherited from a route already
     * configured in the DSH model settings (v0.13.0). Such a provider needs no
     * key or endpoint in this page, and missing hints read as "not managed".
     */
    function providerUsesDshModelSettings(provider) {
      return (
        provider !== null &&
        typeof provider === 'object' &&
        provider.dshManaged === true &&
        typeof provider.dshProviderId === 'string' &&
        provider.dshProviderId.trim() !== ''
      )
    }

    /** One stats bucket, all six counters. */
    function normalizeBucket(raw) {
      const source = raw !== null && typeof raw === 'object' ? raw : {}
      const bucket = {
        input: numberOrNull(source.input) ?? 0,
        output: numberOrNull(source.output) ?? 0,
        cacheRead: numberOrNull(source.cacheRead) ?? 0,
        cacheWrite: numberOrNull(source.cacheWrite) ?? 0,
        total: numberOrNull(source.total) ?? 0,
        messages: numberOrNull(source.messages) ?? 0,
      }
      if (bucket.total === 0) {
        const summed = bucket.input + bucket.output + bucket.cacheRead + bucket.cacheWrite
        if (summed > 0) bucket.total = summed
      }
      return bucket
    }

    /** A nullable bucket: `null` when the wire omits it (older Hosts, absent splits). */
    function normalizeOptionalBucket(raw) {
      return raw !== null && raw !== undefined && typeof raw === 'object' ? normalizeBucket(raw) : null
    }

    /** A `{today, last7Days, last30Days, allTime, sinceEffective}` triple, each field possibly absent. */
    function normalizeWindowTriple(raw) {
      const source = raw !== null && typeof raw === 'object' ? raw : {}
      return {
        today: normalizeOptionalBucket(source.today),
        // v0.30.0: the rolling 7-day window, optional on old Hosts.
        last7Days: normalizeOptionalBucket(source.last7Days),
        last30Days: normalizeOptionalBucket(source.last30Days),
        allTime: normalizeOptionalBucket(source.allTime),
        // v0.22.0: the provider's local effective window (from its first record).
        sinceEffective: normalizeOptionalBucket(source.sinceEffective),
      }
    }

    /**
     * The local 0..23 hour histogram of one daily entry (v1.2.0), or null when
     * the wire omits it (old Hosts). Anything but a length-24 array is treated
     * as unsupported; a non-finite / negative slot degrades to 0 so hostile data
     * can never poison the chart.
     */
    function normalizeHourHistogram(raw) {
      if (!Array.isArray(raw) || raw.length !== 24) return null
      return raw.map((value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0))
    }

    /** One provider attribution row (stats v3 aggregates DSH + ZCode per provider). */
    function normalizeProviderRow(entry) {
      const providerId = stringOrEmpty(entry.providerId)
      const today = normalizeOptionalBucket(entry.today)
      // v0.30.13: the Host reports the rolling 5-hour window on every provider row.
      const fiveHours = normalizeOptionalBucket(entry.fiveHours)
      const last7Days = normalizeOptionalBucket(entry.last7Days)
      const last30Days = normalizeOptionalBucket(entry.last30Days)
      const allTime = normalizeOptionalBucket(entry.allTime)
      // v0.22.0 provider-scoped window: the Host reports the effective day and
      // the inclusive day count, plus the matching token bucket.
      const sinceEffective = normalizeOptionalBucket(entry.sinceEffective)
      const effectiveDay = stringOrEmpty(entry.effectiveDay).trim()
      const effectiveDays = Number.isFinite(entry.effectiveDays) && entry.effectiveDays >= 1
        ? Math.floor(entry.effectiveDays)
        : null
      const splits = entry.harnesses !== null && typeof entry.harnesses === 'object' ? entry.harnesses : {}
      // The harness set is arbitrary: keep every split key the Host sent.
      const harnesses = {}
      for (const [harnessId, split] of Object.entries(splits)) {
        if (harnessId === '' || split === null || typeof split !== 'object') continue
        harnesses[harnessId] = normalizeWindowTriple(split)
      }
      // A legacy (v1/v2) provider row is DSH-only: give it the DSH split so the
      // provider-scope harness breakdown can still name where the tokens came from.
      if (Object.keys(harnesses).length === 0) {
        harnesses.dsh = { today, fiveHours, last7Days, last30Days, allTime, sinceEffective }
      }
      return {
        providerId,
        label: stringOrEmpty(entry.label) || PROVIDER_LABELS[providerId] || providerId,
        today,
        fiveHours,
        last7Days,
        last30Days,
        allTime,
        sinceEffective,
        effectiveDay,
        effectiveDays,
        // v0.22.1: only subscription-backed providers use the 最近X天 window.
        subscribed: entry.subscribed === true,
        harnesses,
        // v1.7.0: this provider's own output-speed series.
        speed: normalizeSpeed(entry.speed),
      }
    }

    /** The display label of one harness: wire label first, known names, then the raw id. */
    function harnessLabel(harnessId, wireLabel) {
      const fromWire = stringOrEmpty(wireLabel)
      if (fromWire !== '') return fromWire
      if (typeof harnessId === 'string' && HARNESS_LABELS[harnessId] !== undefined) return HARNESS_LABELS[harnessId]
      return typeof harnessId === 'string' && harnessId !== '' ? harnessId : '—'
    }

    /** One harness row (any harness id) with its three windows. */
    function normalizeHarness(raw, fallbackId) {
      const source = raw !== null && typeof raw === 'object' ? raw : {}
      const harnessId = stringOrEmpty(source.harnessId) || fallbackId
      return {
        harnessId,
        label: harnessLabel(harnessId, source.label),
        today: normalizeOptionalBucket(source.today),
        last7Days: normalizeOptionalBucket(source.last7Days),
        last30Days: normalizeOptionalBucket(source.last30Days),
        allTime: normalizeOptionalBucket(source.allTime),
        // Defensive: the Host currently puts the effective window on the provider
        // splits, but a top-level harness row may carry it in the future.
        sinceEffective: normalizeOptionalBucket(source.sinceEffective),
        missing: source.missing === true || source.error?.code === 'harness-missing',
        error:
          source.error !== null && source.error !== undefined && typeof source.error === 'object'
            ? normalizeError(source.error)
            : null,
      }
    }

    /** The whole stats payload, or null. Handles v1/v2 (DSH-ish) and v3 (provider-scoped). */
    /**
     * One output-speed (TPS) series (v1.7.0): `{byDay, total}` or null.
     *
     * `tps` is output tokens over the model's own request time, so a day whose
     * `seconds` is not positive is dropped rather than shown as an infinite rate.
     */
    function normalizeSpeed(raw) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
      const byDay = Array.isArray(raw.byDay)
        ? raw.byDay
            .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.day === 'string')
            .map((entry) => {
              // v1.7.7: the day's 24 local-hour slots (null where there is no
              // sample), used by the click-to-drill-down hourly view.
              const hours = Array.isArray(entry.hours)
                ? entry.hours.map((cell) => {
                    if (cell === null || typeof cell !== 'object') return null
                    const tps = numberOrNull(cell.tps)
                    if (tps === null || tps < 0) return null
                    return {
                      outputTokens: numberOrNull(cell.outputTokens) ?? 0,
                      seconds: numberOrNull(cell.seconds) ?? 0,
                      tps,
                      steps: numberOrNull(cell.steps) ?? 0,
                      ttftSeconds: numberOrNull(cell.ttftSeconds) ?? 0,
                    }
                  })
                : null
              return {
                day: entry.day,
                outputTokens: numberOrNull(entry.outputTokens) ?? 0,
                seconds: numberOrNull(entry.seconds) ?? 0,
                tps: numberOrNull(entry.tps),
                steps: numberOrNull(entry.steps) ?? 0,
                // v1.7.9: the first-token wait the decode-only rate excludes.
                ttftSeconds: numberOrNull(entry.ttftSeconds) ?? 0,
                hours: hours === null ? null : hours.slice(0, 24),
              }
            })
            .filter((entry) => entry.tps !== null && entry.tps >= 0)
        : []
      const totalRaw = raw.total !== null && typeof raw.total === 'object' ? raw.total : {}
      return {
        byDay,
        total: {
          outputTokens: numberOrNull(totalRaw.outputTokens) ?? 0,
          seconds: numberOrNull(totalRaw.seconds) ?? 0,
          tps: numberOrNull(totalRaw.tps),
          steps: numberOrNull(totalRaw.steps) ?? 0,
          ttftSeconds: numberOrNull(totalRaw.ttftSeconds) ?? 0,
        },
      }
    }

    /** The four health levels the Host may report (v1.8.0). */
    const INTEL_LEVELS = new Set(['normal', 'watch', 'low', 'insufficient'])

    /**
     * The model health payload (v1.8.0): passive signals per model plus the
     * optional Artificial Analysis reference. Every field is optional and a
     * malformed row is dropped, so an older Host (no `intelligence`) simply
     * renders no card.
     */
    function normalizeIntelligence(raw) {
      if (raw === null || raw === undefined || typeof raw !== 'object') return null
      const num = (value) => (Number.isFinite(value) ? value : null)
      const partsOf = (raw) => {
        if (raw === null || typeof raw !== 'object') return null
        const parts = {
          tps: num(raw.tps),
          ttftSeconds: num(raw.ttftSeconds),
          outputPerRequest: num(raw.outputPerRequest),
        }
        return parts.tps === null && parts.ttftSeconds === null && parts.outputPerRequest === null ? null : parts
      }
      const daysOf = (list) =>
        Array.isArray(list)
          ? list
              .filter(
                (entry) =>
                  entry !== null && typeof entry === 'object' && typeof entry.day === 'string' && entry.day !== '',
              )
              .map((entry) => ({
                day: entry.day,
                score: num(entry.score),
                tps: num(entry.tps),
                ttftSeconds: num(entry.ttftSeconds),
                outputPerRequest: num(entry.outputPerRequest),
                steps: Number.isFinite(entry.steps) ? entry.steps : 0,
                // v1.31.3: the three sub-scores behind `score`, for the hover
                // breakdown (absent on older Hosts).
                parts: partsOf(entry.parts),
              }))
              .sort((left, right) => (left.day < right.day ? -1 : left.day > right.day ? 1 : 0))
          : []
      /** Per-hour scores keyed by day (v1.19.0); {} when an older Host has none. */
      const hoursOf = (source) => {
        const out = {}
        if (source === null || typeof source !== 'object' || Array.isArray(source)) return out
        for (const [day, list] of Object.entries(source)) {
          if (!Array.isArray(list)) continue
          const slots = list
            .filter((item) => item !== null && typeof item === 'object' && Number.isFinite(item.hour))
            .map((item) => {
              const raw = Math.trunc(item.hour)
              // v1.19.5: an older Host sends EPOCH hours. Clamping them to 0..23
              // collapsed every sample into 23:00 (one lone dot); convert to the
              // local clock instead so the hourly view is right either way.
              return {
                hour: raw > 23 ? new Date(raw * 3600_000).getHours() : Math.max(0, Math.min(23, raw)),
                score: num(item.score),
                tps: num(item.tps),
                ttftSeconds: num(item.ttftSeconds),
                steps: Number.isFinite(item.steps) ? item.steps : 0,
                parts: partsOf(item.parts),
              }
            })
          // Two epoch hours can fold into one local hour; keep the busiest slot.
          const byHour = new Map()
          for (const slot of slots) {
            const previous = byHour.get(slot.hour)
            if (previous === undefined || slot.steps > previous.steps) byHour.set(slot.hour, slot)
          }
          const merged = [...byHour.values()].sort((left, right) => left.hour - right.hour)
          if (merged.length > 0) out[day] = merged
        }
        return out
      }
      const rows = Array.isArray(raw.rows)
        ? raw.rows
            .filter((entry) => entry !== null && typeof entry === 'object')
            .map((entry) => {
              const summary = entry.summary !== null && typeof entry.summary === 'object' ? entry.summary : {}
              const base = entry.baseline !== null && typeof entry.baseline === 'object' ? entry.baseline : {}
              const aa =
                entry.aa !== null && typeof entry.aa === 'object' && Number.isFinite(entry.aa.score)
                  ? {
                      score: entry.aa.score,
                      name: stringOrEmpty(entry.aa.name),
                      slug: stringOrEmpty(entry.aa.slug),
                    }
                  : null
              return {
                key: stringOrEmpty(entry.key),
                providerId: stringOrEmpty(entry.providerId),
                modelId: stringOrEmpty(entry.modelId),
                label: stringOrEmpty(entry.label) || stringOrEmpty(entry.modelId) || stringOrEmpty(entry.key),
                aa,
                baseline: {
                  tps: num(base.tps),
                  ttftSeconds: num(base.ttftSeconds),
                  outputPerRequest: num(base.outputPerRequest),
                },
                days: daysOf(entry.days),
                // v1.19.0: per-hour scores for the drill-down, when the Host
                // sends them (older Hosts simply have no hourly view).
                hours: hoursOf(entry.hours),
                summary: {
                  level: INTEL_LEVELS.has(summary.level) ? summary.level : 'insufficient',
                  score: num(summary.score),
                  // v1.17.0: the day the headline score belongs to (the latest).
                  scoreDay: stringOrEmpty(summary.scoreDay),
                  delta: num(summary.delta),
                  days: Number.isFinite(summary.days) ? summary.days : 0,
                  steps: Number.isFinite(summary.steps) ? summary.steps : 0,
                  lastDay: stringOrEmpty(summary.lastDay),
                },
              }
            })
            .filter((entry) => entry.key !== '')
        : []
      const baseline = raw.baseline !== null && typeof raw.baseline === 'object' ? raw.baseline : {}
      const probeRaw = raw.probe !== null && typeof raw.probe === 'object' ? raw.probe : null
      const runOf = (value) =>
        value !== null && typeof value === 'object'
          ? {
              at: stringOrEmpty(value.at),
              score: num(value.score),
              tokens: Number.isFinite(value.tokens) ? value.tokens : 0,
              error: value.error === null || value.error === undefined ? null : stringOrEmpty(value.error) || 'error',
              fingerprint: stringOrEmpty(value.fingerprint),
              // v1.23.1: which route produced this run ('' on older records).
              providerId: stringOrEmpty(value.providerId ?? value.provider),
              modelId: stringOrEmpty(value.modelId ?? value.model),
              items: Array.isArray(value.items)
                ? value.items
                    .filter((item) => item !== null && typeof item === 'object' && typeof item.id === 'string')
                    .map((item) => ({ id: item.id, pass: item.pass === true }))
                : [],
            }
          : null
      const probe =
        probeRaw === null
          ? null
          : {
              enabled: probeRaw.enabled === true,
              configured: probeRaw.configured === true,
              reason: stringOrEmpty(probeRaw.reason),
              providerId: stringOrEmpty(probeRaw.providerId),
              modelId: stringOrEmpty(probeRaw.modelId),
              setVersion: stringOrEmpty(probeRaw.setVersion),
              running: probeRaw.running === true,
              runsToday: Number.isFinite(probeRaw.runsToday) ? probeRaw.runsToday : 0,
              // v1.20.2: the slot the scheduler considered due.
              plannedAt: stringOrEmpty(probeRaw.plannedAt),
              // v1.30.0: the current question rotation (anchors + seeded items).
              rotation:
                probeRaw.rotation !== null && typeof probeRaw.rotation === 'object'
                  ? {
                      index: Number.isFinite(probeRaw.rotation.index) ? probeRaw.rotation.index : null,
                      version: stringOrEmpty(probeRaw.rotation.version),
                      nextRotationAt: stringOrEmpty(probeRaw.rotation.nextRotationAt),
                    }
                  : null,
              maxRunsPerDay: Number.isFinite(probeRaw.maxRunsPerDay) ? probeRaw.maxRunsPerDay : 1,
              // v1.31.6: the task-rotation unit (hour/day/week/month/year).
              rotationUnit: ['hour', 'day', 'week', 'month', 'year'].includes(probeRaw.rotationUnit)
                ? probeRaw.rotationUnit
                : 'month',
              lastRun: runOf(probeRaw.lastRun),
              recent: Array.isArray(probeRaw.recent)
                ? probeRaw.recent
                    .filter((entry) => entry !== null && typeof entry === 'object' && Number.isFinite(entry.score))
                    .slice(-20)
                    .map((entry) => ({
                      at: stringOrEmpty(entry.at),
                      score: entry.score,
                      setVersion: stringOrEmpty(entry.setVersion),
                      providerId: stringOrEmpty(entry.providerId),
                      modelId: stringOrEmpty(entry.modelId ?? entry.model),
                    }))
                : [],
              // v1.31.0: failed tasks with their prompt text, for the copy-paste
              // spot-check list (nothing is sent from the card).
              spotCheck: Array.isArray(probeRaw.spotCheck)
                ? probeRaw.spotCheck
                    .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.id === 'string')
                    .map((entry) => ({
                      id: entry.id,
                      detail: stringOrEmpty(entry.detail),
                      prompt: stringOrEmpty(entry.prompt),
                    }))
                    .filter((entry) => entry.prompt !== '')
                : [],
              error: probeRaw.error === null || probeRaw.error === undefined ? null : stringOrEmpty(probeRaw.error) || 'error',
            }
      const pairRaw = raw.official !== null && typeof raw.official === 'object' ? raw.official : null
      const pairOf = (value) => {
        if (value === null || typeof value !== 'object') return null
        const comparison = value.comparison !== null && typeof value.comparison === 'object' ? value.comparison : null
        return {
          at: stringOrEmpty(value.at),
          modelId: stringOrEmpty(value.modelId),
          officialModelId: stringOrEmpty(value.officialModelId),
          relayScore: num(value.relay?.score),
          officialScore: num(value.official?.score),
          comparison:
            comparison === null
              ? null
              : {
                  status: ['match', 'soft', 'suspect', 'no-data'].includes(comparison.status) ? comparison.status : 'no-data',
                  agreement: num(comparison.agreement),
                  passDelta: num(comparison.passDelta),
                  latencyDeltaPct: num(comparison.latencyDeltaPct),
                },
        }
      }
      const official =
        pairRaw === null
          ? null
          : {
              enabled: pairRaw.enabled === true,
              configured: pairRaw.configured === true,
              running: pairRaw.running === true,
              last: pairOf(pairRaw.last),
              recent: Array.isArray(pairRaw.recent) ? pairRaw.recent.map(pairOf).filter(Boolean) : [],
              error: pairRaw.error === null || pairRaw.error === undefined ? null : stringOrEmpty(pairRaw.error) || 'error',
            }
      const fingerprintRaw = raw.fingerprint !== null && typeof raw.fingerprint === 'object' ? raw.fingerprint : null
      const fingerprint =
        fingerprintRaw === null
          ? null
          : {
              enabled: fingerprintRaw.enabled === true,
              status: ['match', 'drift', 'unknown'].includes(fingerprintRaw.status) ? fingerprintRaw.status : 'unknown',
              changes: Array.isArray(fingerprintRaw.changes)
                ? fingerprintRaw.changes
                    .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.key === 'string')
                    .map((entry) => ({
                      key: entry.key,
                      from: stringOrEmpty(entry.from),
                      to: stringOrEmpty(entry.to),
                    }))
                : [],
              costTokens: Number.isFinite(fingerprintRaw.costTokens) ? fingerprintRaw.costTokens : 0,
              runs: Number.isFinite(fingerprintRaw.runs) ? fingerprintRaw.runs : 0,
              running: fingerprintRaw.running === true,
              error: fingerprintRaw.error === null || fingerprintRaw.error === undefined ? null : stringOrEmpty(fingerprintRaw.error) || 'error',
            }
      return {
        enabled: raw.enabled !== false,
        attribution: stringOrEmpty(raw.attribution) || 'Artificial Analysis',
        probe,
        fingerprint,
        official,
        baseline: {
          available: baseline.available === true,
          hasKey: baseline.hasKey === true,
          source: stringOrEmpty(baseline.source),
          indexVersion: stringOrEmpty(baseline.indexVersion),
          fetchedAt: stringOrEmpty(baseline.fetchedAt),
          ageMs: num(baseline.ageMs),
          stale: baseline.stale === true,
          error: baseline.error === null || baseline.error === undefined ? null : stringOrEmpty(baseline.error) || 'error',
        },
        rows,
      }
    }

    function normalizeStats(raw) {
      if (raw === null || typeof raw !== 'object') return null
      const version = Number.isFinite(raw.version) ? raw.version : 1
      const today = normalizeOptionalBucket(raw.today)
      const last7Days = normalizeOptionalBucket(raw.last7Days)
      const last30Days = normalizeOptionalBucket(raw.last30Days)
      const allTime = normalizeOptionalBucket(raw.allTime)
      const providers = Array.isArray(raw.providers)
        ? raw.providers
            .filter((entry) => entry !== null && typeof entry === 'object')
            .map((entry) => normalizeProviderRow(entry))
        : []
      const models = Array.isArray(raw.models)
        ? raw.models
            .filter((entry) => entry !== null && typeof entry === 'object')
            .map((entry) => ({
              key: stringOrEmpty(entry.key),
              providerId: stringOrEmpty(entry.providerId),
              modelId: stringOrEmpty(entry.modelId) || stringOrEmpty(entry.key) || '—',
              today: normalizeOptionalBucket(entry.today),
              last7Days: normalizeOptionalBucket(entry.last7Days),
              last30Days: normalizeOptionalBucket(entry.last30Days),
              allTime: normalizeOptionalBucket(entry.allTime),
              // v0.22.0: model rows follow the provider's effective window.
              sinceEffective: normalizeOptionalBucket(entry.sinceEffective),
            }))
        : []
      // v2/v3 carry a harness list. A v1 payload (no `harnesses` key) is DSH-only,
      // so synthesize the single DSH row from the old top-level buckets: older
      // Hosts keep rendering, with the harness breakdown showing just DSH.
      const harnesses = Array.isArray(raw.harnesses)
        ? raw.harnesses
            .filter((entry) => entry !== null && typeof entry === 'object')
            .map((entry) => normalizeHarness(entry, ''))
        : [{ harnessId: 'dsh', label: 'DSH', today, last7Days, last30Days, allTime, sinceEffective: null, error: null }]
      const zcodeSource = raw.zcode !== null && raw.zcode !== undefined && typeof raw.zcode === 'object' ? raw.zcode : null
      const mapProviderRows = (list) =>
        Array.isArray(list)
          ? list
              .filter((entry) => entry !== null && typeof entry === 'object')
              .map((entry) => normalizeProviderRow(entry))
          : []
      // v0.24.0: the Host reports a per-day token series (ascending, <=120 days)
      // for the chart mode. Every field is normalized defensively.
      // v1.2.0: each day (and each provider split of that day) may also carry
      // the local 0..23 hour histogram used by the chart drill-down.
      const daily = Array.isArray(raw.daily)
        ? raw.daily
            .filter((entry) => entry !== null && typeof entry === 'object')
            .map((entry) => {
              const providerRaw =
                entry.providers !== null && typeof entry.providers === 'object' && !Array.isArray(entry.providers)
                  ? entry.providers
                  : {}
              const dailyProviders = {}
              for (const [providerId, bucketRaw] of Object.entries(providerRaw)) {
                if (providerId === '' || bucketRaw === null || typeof bucketRaw !== 'object') continue
                dailyProviders[providerId] = {
                  ...normalizeBucket(bucketRaw),
                  hours: normalizeHourHistogram(bucketRaw.hours),
                }
              }
              const day = stringOrEmpty(entry.day).trim()
              return {
                day,
                total: normalizeOptionalBucket(entry.total),
                hours: normalizeHourHistogram(entry.hours),
                providers: dailyProviders,
              }
            })
            .filter((entry) => entry.day !== '')
            .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
        : []
      const zcode =
        zcodeSource === null
          ? null
          : {
              available: zcodeSource.available === true,
              error:
                zcodeSource.error !== null && zcodeSource.error !== undefined && typeof zcodeSource.error === 'object'
                  ? normalizeError(zcodeSource.error)
                  : null,
              rows: Number.isFinite(zcodeSource.rows) ? zcodeSource.rows : null,
              cached: zcodeSource.cached === true,
              // v3 splits mapped/unmapped; v2 had a single `providers` list.
              mappedProviders: mapProviderRows(zcodeSource.mappedProviders ?? zcodeSource.providers),
              unmapped: mapProviderRows(zcodeSource.unmapped),
            }
      // Experimental (sidebar badge): per-workspace DSH usage. Each row carries
      // today / 最近7天 / 最近30天 buckets plus the all-time total/messages.
      const workspaces = Array.isArray(raw.workspaces)
        ? raw.workspaces
            .filter((entry) => entry !== null && typeof entry === 'object')
            .map((entry) => ({
              workspaceId:
                entry.workspaceId === null || entry.workspaceId === undefined ? null : stringOrEmpty(entry.workspaceId),
              label: stringOrEmpty(entry.label),
              path: stringOrEmpty(entry.path),
              today: normalizeWorkspaceBucket(entry.today),
              last7Days: normalizeWorkspaceBucket(entry.last7Days),
              last30Days: normalizeWorkspaceBucket(entry.last30Days),
              total: Number.isFinite(entry.total) ? entry.total : 0,
              messages: Number.isFinite(entry.messages) ? entry.messages : 0,
            }))
        : []
      return {
        version,
        generatedAt: stringOrEmpty(raw.generatedAt),
        timezone: stringOrEmpty(raw.timezone),
        day: stringOrEmpty(raw.day),
        last30DaysStart: stringOrEmpty(raw.last30DaysStart),
        today,
        last7Days,
        last30Days,
        allTime,
        harnesses,
        // Enabled harnesses whose local store is gone (uninstalled). The Host
        // omits their rows by default, so the dialog can explain the absence.
        missingHarnesses: Array.isArray(raw.missingHarnesses)
          ? raw.missingHarnesses.filter((entry) => typeof entry === 'string' && entry !== '')
          : [],
        providers,
        models,
        // Experimental: per-workspace all-time totals for the sidebar badge.
        workspaces,
        // v0.24.0 daily series for the chart mode (may be empty on old Hosts).
        daily,
        // v1.7.0: output-speed (TPS) series across every harness.
        speed: normalizeSpeed(raw.speed),
        // v1.8.0: the model health card payload (null on older Hosts).
        intelligence: normalizeIntelligence(raw.intelligence),
        zcode,
      }
    }

    /** One harness row by id, or null. */
    function harnessOf(stats, harnessId) {
      if (stats === null) return null
      return stats.harnesses.find((harness) => harness.harnessId === harnessId) ?? null
    }

    /** Localized label for a window id. */
    function rowLabel(id, t) {
      if (id === 'rolling') return t('rowRolling')
      if (id === 'weekly') return t('rowWeekly')
      return t('rowMonthly')
    }

    /** Localized compact chip label for a window id. */
    function chipLabelFor(id, t) {
      if (id === 'rolling') return t('chipRolling')
      if (id === 'weekly') return t('chipWeekly')
      return t('chipMonthly')
    }

    /** The provider display label: wire label first, then a known catalog label. */
    function providerLabelOf(snapshot, providerId) {
      const wireLabel = snapshot?.provider?.label
      if (typeof wireLabel === 'string' && wireLabel !== '') return wireLabel
      const id = snapshot?.provider?.id !== undefined && snapshot?.provider?.id !== '' ? snapshot.provider.id : providerId
      if (typeof id === 'string' && id !== '') return PROVIDER_LABELS[id] ?? id
      return ''
    }

    /**
     * Local tokens spent inside one allowance window (v1.5.2).
     *
     * A Design Plan window is ANCHORED: it starts at the subscription anchor and
     * resets every N hours, so it is not "the last N hours" (the old behaviour,
     * which kept showing pre-reset consumption after a reset and inflated the
     * estimated quota ~13x). The window's own `startedAt` / `resetsAt` bound the
     * slice, folded from the per-day, per-provider hour histograms.
     *
     * @returns the token total, or `null` when the range cannot be resolved (an
     *   old Host without `startedAt`, or no histogram), in which case the caller
     *   falls back to the rolling bucket.
     */
    function localTokensInWindow(stats, statsRow, providerId, window) {
      if (stats === null || statsRow === null || window === null) return null
      const startMs = typeof window.startedAt === 'string' ? Date.parse(window.startedAt) : NaN
      const endMs = typeof window.resetsAt === 'string' ? Date.parse(window.resetsAt) : NaN
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null
      const daily = stats.daily
      if (!Array.isArray(daily) || daily.length === 0) return null
      let total = null
      for (const entry of daily) {
        // A day bucket only contributes whole hours through `hours`; resolve the
        // day's local midnight, then walk its 24 slots.
        const dayStartMs = localDayStartMs(entry.day)
        if (!Number.isFinite(dayStartMs)) continue
        const providerHours = entry.providers?.[providerId]?.hours ?? null
        const hours = Array.isArray(providerHours) ? providerHours : null
        if (hours === null) continue
        for (let slot = 0; slot < hours.length && slot < 24; slot += 1) {
          const hourStart = dayStartMs + slot * 3600000
          const hourEnd = hourStart + 3600000
          // An hour counts only when the whole slot lies inside the window; a
          // window boundary mid-hour would otherwise need a proportional guess.
          if (hourStart < startMs || hourEnd > endMs) continue
          total = (total ?? 0) + (Number.isFinite(hours[slot]) ? hours[slot] : 0)
        }
      }
      return total
    }

    /** Local midnight (epoch ms) of a `YYYY-MM-DD` day key, or NaN. */
    function localDayStartMs(day) {
      if (typeof day !== 'string') return Number.NaN
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
      if (match === null) return Number.NaN
      const ms = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime()
      return Number.isFinite(ms) ? ms : Number.NaN
    }

    /**
     * The local tokens consumed inside one allowance window.
     *
     * Prefers the window-anchored slice; falls back to the rolling provider
     * bucket only when the window bounds are unavailable (an older Host).
     */
    function windowLocalUsed(stats, statsRow, providerId, window) {
      const anchored = localTokensInWindow(stats, statsRow, providerId, window)
      if (anchored !== null) return anchored
      const id = window?.id ?? ''
      if (id === 'rolling') return statsRow?.fiveHours?.total ?? 0
      if (id === 'weekly') return statsRow?.last7Days?.total ?? 0
      if (id === 'monthly') return statsRow?.last30Days?.total ?? 0
      return 0
    }

    /** The `{short, full}` labels of a provider (v0.10.0).
     *
     * Wire labels cached from the providers payload win, then the local catalog,
     * then the snapshot / raw id. Both fields are always usable strings, so the
     * chip never renders an empty brand.
     */
    function providerLabelsFor(snapshot, providerId, labelCatalog) {
      const rawId =
        snapshot?.provider?.id !== undefined && snapshot?.provider?.id !== '' ? snapshot.provider.id : providerId
      const id = typeof rawId === 'string' ? rawId : ''
      const canonical = typeof id === 'string' && id !== '' ? canonicalProviderId(id) : ''
      const catalog = labelCatalog !== null && typeof labelCatalog === 'object' ? labelCatalog : {}
      const entry =
        (canonical !== '' && catalog[canonical] !== undefined && catalog[canonical] !== null ? catalog[canonical] : null) ??
        (id !== '' && catalog[id] !== undefined && catalog[id] !== null ? catalog[id] : null)
      const wireFull = typeof entry?.label === 'string' && entry.label !== '' ? entry.label : ''
      const wireShort = typeof entry?.shortLabel === 'string' && entry.shortLabel !== '' ? entry.shortLabel : ''
      const snapshotFull = typeof snapshot?.provider?.label === 'string' ? snapshot.provider.label : ''
      const mappedFull =
        (canonical !== '' ? PROVIDER_LABELS[canonical] : undefined) ?? (id !== '' ? PROVIDER_LABELS[id] : undefined)
      const full = wireFull || snapshotFull || mappedFull || id || '—'
      const mappedShort =
        (canonical !== '' ? PROVIDER_SHORT_LABELS[canonical] : undefined) ??
        (id !== '' ? PROVIDER_SHORT_LABELS[id] : undefined)
      const short = wireShort || mappedShort || full
      return { short, full }
    }

    /** The composer-chip brand for the chosen label style (v0.10.0, default `short`). */
    function providerBrand(state, snapshot) {
      const labels = providerLabelsFor(snapshot, state?.providerId, state?.labelCatalog)
      return state?.labelStyle === 'full' ? labels.full : labels.short
    }

    /** The provider's console/usage URL from the wire snapshot, or '' when unknown. */
    function consoleUrlFor(snapshot) {
      const url = snapshot?.links?.console
      return typeof url === 'string' && url !== '' ? url : ''
    }

    /** The provider-aware label of the footer console link. */
    function consoleLabelFor(snapshot, providerId, t) {
      const rawId = snapshot?.provider?.id !== undefined && snapshot?.provider?.id !== '' ? snapshot.provider.id : providerId
      const id = canonicalProviderId(rawId)
      if (id === 'commandcode') return t('consoleLinkCommandCode')
      if (id === 'deepseek' || id === 'deepseek-account') return t('consoleLinkDeepSeek')
      const label = providerLabelOf(snapshot, providerId)
      if (label !== '') return t('consoleLinkProvider', { provider: label })
      return t('consoleLink')
    }

    /** `5 小时 8% · 本周 24% · 本月 32%` — the windows chip's hover detail. */
    function windowsSummaryText(windows, t) {
      return WINDOW_ORDER.map((id) => `${rowLabel(id, t)} ${formatPercent(windows?.[id]?.percent ?? null, t)}`).join(' · ')
    }

    /** Localized copy for one wire error code. */
    function describeError(error, t) {
      const code = typeof error?.code === 'string' ? error.code : 'internal'
      switch (code) {
        case 'missing-key':
          return t('errorMissingKey')
        case 'unsupported-provider':
          return t('errorUnsupportedProvider')
        case 'disabled':
          return t('errorDisabled')
        case 'unauthorized':
          return t('errorUnauthorized')
        case 'forbidden':
          return t('errorForbidden')
        case 'network':
          return t('errorNetwork')
        case 'timeout':
          return t('errorTimeout')
        case 'http':
          return t('errorHttp')
        case 'parse':
          return t('errorParse')
        case 'rate-limited':
          return t('errorRateLimited')
        case 'stats-unavailable':
          return t('errorStatsUnavailable')
        case 'bridge':
          return t('errorBridge')
        case 'internal':
          return t('errorInternal')
        default:
          return t('errorGeneric', { code })
      }
    }

    // ---------------------------------------------------------------------
    // Host bridge + shared store.
    // ---------------------------------------------------------------------

    /**
     * One request to the Host half.
     *
     * The URL is document-relative on purpose: the desktop shell serves the page
     * from `dsh-app://app/` and forwards every non-asset path to the Host with
     * the authentication cookie, while a browser tab at the `dsh web` URL
     * resolves the same path against that origin. The route rides Connection's
     * `/api` fence, so it needs no header or token of ours.
     */
    async function call(payload) {
      let response
      try {
        response = await fetch(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
      } catch (error) {
        throw new Error(`bridge unreachable: ${String(error?.message ?? error)}`)
      }
      const text = await response.text()
      if (response.ok !== true) {
        // Keep the whole body on the error: the Host answers validation failures
        // (e.g. a label longer than 40 chars) with HTTP 500 *and* a cached
        // snapshot, so the JSON envelope can be longer than the message preview.
        // `managementErrorOf` parses `error.body` to recover the wire error and
        // render its localized message instead of a truncated JSON blob.
        const failure = new Error(text.slice(0, 200) || `HTTP ${response.status}`)
        failure.body = text
        failure.status = response.status
        throw failure
      }
      try {
        return JSON.parse(text)
      } catch {
        throw new Error(text.slice(0, 200) || 'empty bridge response')
      }
    }

    /** The page origin, for the Host's status diagnostics. */
    function shellOrigin() {
      try {
        return typeof location === 'undefined' ? '' : String(location.origin ?? '')
      } catch {
        return ''
      }
    }

    /** Whether a wire error must hide the chip (silent, per PROTOCOL.md). */
    function isHidden(error) {
      return error !== null && typeof error === 'object' && HIDDEN_CODES.has(error.code)
    }

    /** Normalize a wire error so the render code can trust it. */
    function normalizeError(raw) {
      const source = raw !== null && typeof raw === 'object' ? raw : {}
      const code = typeof source.code === 'string' && source.code !== '' ? source.code : 'internal'
      const knownRetryable =
        code !== 'missing-key' &&
        code !== 'unsupported-provider' &&
        code !== 'disabled' &&
        code !== 'unauthorized' &&
        code !== 'forbidden' &&
        code !== 'parse' &&
        code !== 'stats-unavailable'
      return {
        code,
        message: typeof source.message === 'string' ? source.message : '',
        status: Number.isSafeInteger(source.status) ? source.status : undefined,
        retryable: typeof source.retryable === 'boolean' ? source.retryable : knownRetryable,
      }
    }

    /** The transport-level failure shape (route missing, page not authorized, …). */
    function transportError(error) {
      return { code: 'bridge', message: String(error?.message ?? error ?? 'unknown bridge error'), retryable: true }
    }

    /** The provider-management page state (v0.9.0), kept apart from usage. */
    function defaultManagementState() {
      return {
        /** idle | loading | ready | error (of the provider LIST read). */
        phase: 'idle',
        providers: [],
        /** Every route in the DSH model settings (v0.15.0); empty on an old Host. */
        dshProviders: [],
        /** Whether the Host sent a `dshProviders` array at all (v0.17.0 capability flag). */
        hasDshProviders: false,
        /** Whether the secondary 「插件适配器」 section is expanded (collapsed by default). */
        presetOpen: false,
        /** The provider-list filter tab (v0.17.0): 'configured' | 'builtin' | 'all'. */
        filter: 'configured',
        /** The management section tab (v0.29.0): 'providers' | 'settings'. */
        tab: 'providers',
        storeFile: '',
        storeFileDisplay: '',
        error: null,
        loadedAt: 0,
        inFlight: false,
        /** The provider whose editor is expanded (one at a time). */
        editingId: null,
        /** Editor drafts per provider: `{consoleUrl, shortLabel, label}` (credentials never leave the Host). */
        drafts: {},
        /** In-flight action per provider: `saving` | `testing`. */
        busy: {},
        /** Test-connection outcome per provider: `{phase:'testing'}` / `{phase:'ok', snapshot}` / `{phase:'error', error}`. */
        rowTest: {},
        /** Last mutation error per provider (a normalized wire error). */
        rowError: {},
        /** In-flight state of the global chip-label style selector (v0.10.0). */
        settingsBusy: false,
        /** Last settingsUpdate failure (a normalized wire error). */
        settingsError: null,
        /** v1.11.0: AA key presence + probe target (never the key itself). */
        intelligence: null,
        /** Local edits of that block (`probe` fields + a write-only AA key). */
        intelDraft: {
          aaApiKey: '',
          probe: {
            enabled: false,
            mode: 'follow',
            providerId: '',
            modelId: '',
            baseURL: '',
            intervalHours: 24,
            atHour: -1,
            maxRunsPerDay: 1,
            rotationUnit: 'month',
          },
          official: { enabled: false, baseURL: '', modelId: '', apiKey: '' },
        },
        /** Whether the draft was edited since the last answered payload. */
        intelDirty: false,
        intelBusy: false,
        /** 'saved' or a normalized wire error. */
        intelMessage: null,
      }
    }

    const createStore = () => {
      let state = {
        // Provider reported by the session projection; null = "Host default".
        providerId: null,
        // v1.7.2: model reported by the same projection. Command Code's monthly
        // allowance depends on it ($100 on GOAT for DeepSeek V4.1 Flash), so the
        // Host needs it with every usage request.
        modelId: null,
        // Usage for the current provider.
        phase: 'idle', // idle | loading | ready | error
        snapshot: null,
        error: null,
        loadedAt: 0,
        lastAttemptAt: 0,
        inFlight: false,
        busyAction: null, // 'snapshot' | 'refresh' | null
        // Token statistics (global; independent loading/error state).
        statsPhase: 'idle', // idle | loading | ready | error
        stats: null,
        statsError: null,
        statsLoadedAt: 0,
        statsLastAttemptAt: 0,
        statsInFlight: false,
        // Scope of the local token cards: 'provider' = the selected provider's
        // cross-harness row; 'all' = all-harness totals. v0.29.0: initial and
        // reset values come from the persisted defaultScope setting.
        statsScope: DEFAULT_PLUGIN_SETTINGS.defaultScope,
        // v0.28.0 presentation of the token section: 'chart' (daily chart +
        // 明细 donuts) or 'data' (cards/details tables). v0.29.0: initial and
        // reset values come from the persisted defaultView setting.
        statsView: DEFAULT_PLUGIN_SETTINGS.defaultView,
        // v0.25.0 chart hover: the nearest bar index under the pointer, or null.
        // Reset on mouse leave and whenever the scope/view/provider changes.
        chartHover: null,
        // v1.7.2: the hovered point of the output-speed (TPS) curve.
        speedHover: null,
        // v1.13.0: the day both cards are hovered on. The TPS card and the model
        // health card share one X axis, so one hover drives both readouts.
        hoverDay: null,
        // v1.7.7: the day whose 24 local hours the TPS card charts, or null
        // (daily trend). Clicking a point on the curve toggles it.
        speedDay: null,
        // v1.8.0: the model the health card charts (`provider/model`) and the
        // day index its curve is hovered on.
        intelModel: null,
        intelHover: null,
        // v1.19.0: the day the health card is drilled into ('' = daily view).
        intelDay: '',
        // v1.9.0: a manual canary run is in flight (the Host runs it in the
        // background, so this only disables the button while polling).
        probeInFlight: false,
        probeError: null,
        // v1.31.0: channel-fingerprint check in flight / spot-check list open.
        fingerprintInFlight: false,
        fpSpotOpen: false,
        // v1.31.2: the official dual-run is on demand only (it spends tokens).
        officialInFlight: false,
        // v1.2.0 chart drill-down: the clicked day whose 0..23 hour histogram
        // is charted instead of the daily trend, or null (daily trend).
        chartDay: null,
        // v1.2.0 明细 donut window: 'today' | 'last7Days' | 'second' | 'total'.
        // v1.2.1: persisted setting (the last choice survives reopening the dialog
        // and restarting DSH; the startup bootstrap loads it back).
        detailsWindow: DEFAULT_PLUGIN_SETTINGS.detailsWindow,
        // Provider management page (v0.9.0).
        view: 'usage', // 'usage' | 'management'
        management: defaultManagementState(),
        // Chip brand style (v0.10.0): 'short' (default) or the provider's full label.
        labelStyle: 'short',
        // v0.29.0 display defaults loaded from the `providers` settings payload.
        // The usage dialog's initial/reset state derives from these.
        defaultView: DEFAULT_PLUGIN_SETTINGS.defaultView,
        defaultScope: DEFAULT_PLUGIN_SETTINGS.defaultScope,
        detailsExpanded: DEFAULT_PLUGIN_SETTINGS.detailsExpanded,
        // Wire labels cached from the providers payload, keyed by providerId:
        // `{[providerId]: {label, shortLabel}}` — lets the chip resolve a brand
        // (and honor a persisted 'full' style) before the 管理 page is opened.
        labelCatalog: {},
        // Plugin version from the hello envelope (dialog footnote).
        pluginVersion: '',
        // 「启动时检查更新」 (persisted setting) and the last check result the
        // hello / providers envelope reported, plus the in-flight flag of an
        // explicit 「立即检查」. The flag is deliberately independent from
        // `management.settingsBusy`: a check never blocks a settings save.
        updateCheck: DEFAULT_PLUGIN_SETTINGS.updateCheck,
        update: null,
        updateChecking: false,
        // The canonical npm page the update links open; the Host may advertise
        // its own (newer bundles may move the package), this is the fallback.
        updatePackageUrl: NPM_PACKAGE_URL,
        // Extra DSH-only detail blocks (provider split / top models). Collapsed by
        // default on short screens so the dialog fits without a scrollbar.
        showDetails:
          typeof window === 'undefined' || !Number.isFinite(window.innerHeight)
            ? true
            : window.innerHeight >= 820,
        // Dialog.
        dialogOpen: false,
        dialogSessionId: null,
      }
      const listeners = new Set()
      return {
        get: () => state,
        set(patch) {
          state = { ...state, ...patch }
          for (const listener of [...listeners]) {
            try {
              listener()
            } catch {
              /* a subscriber must not break the store */
            }
          }
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    }
    const store = createStore()

    /** Bumped whenever the selected provider changes; stale responses are dropped. */
    let usageEpoch = 0

    /**
     * The display settings currently in effect: the five v0.29.0 defaults (the
     * v1.2.1 明细 donut window included) plus 「启动时检查更新」.
     */
    function currentPluginSettings() {
      const state = store.get()
      return {
        labelStyle: state.labelStyle === 'full' ? 'full' : 'short',
        defaultView: normalizeDisplayView(state.defaultView),
        defaultScope: normalizeDisplayScope(state.defaultScope),
        detailsExpanded: normalizeDetailsExpanded(state.detailsExpanded),
        detailsWindow: normalizeDetailsWindow(state.detailsWindow),
        updateCheck: state.updateCheck === true,
      }
    }

    /**
     * Whether the 明细 blocks start expanded: `expanded`/`collapsed` override the
     * legacy window-height heuristic of the `auto` default (v0.29.0).
     */
    function showDetailsFor(detailsExpanded) {
      if (detailsExpanded === 'expanded') return true
      if (detailsExpanded === 'collapsed') return false
      return typeof window === 'undefined' || !Number.isFinite(window.innerHeight)
        ? true
        : window.innerHeight >= 820
    }

    /** The usage-view fields the dialog resets to from the persisted settings. */
    function usageViewDefaultsPatch() {
      const settings = currentPluginSettings()
      return {
        statsView: settings.defaultView,
        statsScope: settings.defaultScope,
        showDetails: showDetailsFor(settings.detailsExpanded),
        // v1.2.1: the 明细 donut window is a persisted setting, so reopening the
        // dialog or switching provider keeps the last saved choice instead of
        // always snapping back to 总计 (detailsWindowOf still falls back when the
        // chosen window is absent from the stats payload).
        detailsWindow: settings.detailsWindow,
        chartHover: null,
        chartDay: null,
        // v1.13.0: the shared hovered day resets with the view like the others.
        hoverDay: null,
        intelHover: null,
        intelDay: '',
        // v1.7.6: the TPS hover index is view state like the chart's, so it must
        // not survive a provider switch (the series behind it changed).
        speedHover: null,
        // v1.7.7: an hourly TPS drill-down belongs to one provider's series, so a
        // provider switch returns to the daily trend.
        speedDay: null,
      }
    }

    /** Merge a patch into the management sub-state (usage state is untouched). */
    function patchManagement(patch) {
      const current = store.get().management
      store.set({ management: { ...current, ...patch } })
    }

    /** A copy of one keyed map with `key` set. */
    function mapWith(map, key, value) {
      return { ...map, [key]: value }
    }

    /** A copy of one keyed map without `key`. */
    function mapWithout(map, key) {
      const next = { ...map }
      delete next[key]
      return next
    }

    /** Build a bridge payload, omitting the provider when the Host should pick. */
    function usagePayload(action, providerId) {
      const base = providerId === null || providerId === undefined ? { action } : { action, providerId }
      // v1.7.2: the selected model rides along — Command Code's monthly allowance
      // depends on it (GOAT gives DeepSeek V4.1 Flash $100, its pool is $70).
      const modelId = store.get().modelId
      return typeof modelId === 'string' && modelId !== '' ? { ...base, modelId } : base
    }

    /** Build a stats payload (stats are global but the call reports the provider too). */
    function statsPayload(providerId, fresh, modelId) {
      const payload =
        providerId === null || providerId === undefined ? { action: 'stats' } : { action: 'stats', providerId }
      // v1.12.1: the dialog's stats request also reports the selected model, so
      // the probe's "follow" target stays current even when no usage snapshot
      // has been requested since the page loaded.
      if (typeof modelId === 'string' && modelId !== '') payload.modelId = modelId
      if (fresh === true) payload.fresh = true
      return payload
    }

    /** Open the detail dialog (remembering the session that asked, when known). */
    function openDialog(sessionId) {
      store.set({
        dialogOpen: true,
        dialogSessionId: typeof sessionId === 'string' ? sessionId : null,
        view: 'usage',
        // v0.29.0: the token section starts from the persisted display defaults
        // (defaultView / defaultScope / detailsExpanded).
        ...usageViewDefaultsPatch(),
      })
    }

    /** Close the detail dialog (the next open starts on the usage view). */
    function closeDialog() {
      // Pre-reset so the next open paints with the persisted defaults immediately.
      store.set({ dialogOpen: false, view: 'usage', ...usageViewDefaultsPatch() })
      stopManagementSync()
    }

    /**
     * Ask the Host for the current provider's snapshot (or a forced refresh).
     *
     * Returns a small outcome tag: `ok` / `envelope` (a wire error answered the
     * request) / `transport` (the route itself is unreachable) / `busy` /
     * `stale` (the provider changed while the request was in flight).
     * Never throws.
     */
    async function requestUsage(action) {
      const before = store.get()
      if (before.inFlight === true) return { kind: 'busy' }
      const providerId = before.providerId
      const epoch = usageEpoch
      store.set({
        inFlight: true,
        busyAction: action,
        lastAttemptAt: Date.now(),
        ...(before.snapshot === null ? { phase: 'loading' } : {}),
      })
      let data
      try {
        data = await call(usagePayload(action, providerId))
      } catch (error) {
        if (epoch !== usageEpoch) return { kind: 'stale' }
        const current = store.get()
        store.set({
          inFlight: false,
          busyAction: null,
          error: transportError(error),
          phase: current.snapshot === null ? 'error' : 'ready',
        })
        return { kind: 'transport' }
      }
      // A provider switch happened while this request was in flight: its answer
      // belongs to the old selection and must not paint over the new one.
      if (epoch !== usageEpoch) return { kind: 'stale' }
      const current = store.get()
      if (data !== null && typeof data === 'object' && typeof data.ok === 'boolean') {
        if (data.ok === true && data.snapshot !== null && typeof data.snapshot === 'object') {
          store.set({
            inFlight: false,
            busyAction: null,
            error: null,
            snapshot: data.snapshot,
            phase: 'ready',
            loadedAt: Date.now(),
          })
          return { kind: 'ok' }
        }
        if (data.ok === false) {
          store.set({
            inFlight: false,
            busyAction: null,
            error: normalizeError(data.error),
            // The Host may return a stale snapshot together with the error; keep
            // the previous one otherwise so a transient failure does not blank
            // the numbers the user was reading.
            snapshot:
              data.snapshot !== null && typeof data.snapshot === 'object' ? data.snapshot : current.snapshot,
            phase: 'error',
          })
          return { kind: 'envelope' }
        }
      }
      store.set({
        inFlight: false,
        busyAction: null,
        error: { code: 'internal', message: 'unexpected bridge response', retryable: true },
        phase: current.snapshot === null ? 'error' : 'ready',
      })
      return { kind: 'transport' }
    }

    /**
     * Ask the Host for today/all-time token statistics.
     *
     * Stats have their own loading/error state: a stats failure must never hide
     * the usage content that is already on screen. Never throws.
     */
    async function requestStats(options = {}) {
      const before = store.get()
      if (before.statsInFlight === true) return { kind: 'busy' }
      store.set({
        statsInFlight: true,
        statsLastAttemptAt: Date.now(),
        ...(before.stats === null ? { statsPhase: 'loading' } : {}),
      })
      let data
      try {
        data = await call(statsPayload(store.get().providerId, options.fresh === true, store.get().modelId))
      } catch (error) {
        store.set({ statsInFlight: false, statsError: transportError(error), statsPhase: 'error' })
        return { kind: 'transport' }
      }
      if (data !== null && typeof data === 'object' && typeof data.ok === 'boolean') {
        if (data.ok === true && data.stats !== null && typeof data.stats === 'object') {
          store.set({
            statsInFlight: false,
            statsError: null,
            stats: data.stats,
            statsPhase: 'ready',
            statsLoadedAt: Date.now(),
          })
          return { kind: 'ok' }
        }
        if (data.ok === false) {
          store.set({ statsInFlight: false, statsError: normalizeError(data.error), statsPhase: 'error' })
          return { kind: 'envelope' }
        }
      }
      store.set({
        statsInFlight: false,
        statsError: { code: 'internal', message: 'unexpected stats response', retryable: true },
        statsPhase: 'error',
      })
      return { kind: 'transport' }
    }

    /**
     * Ask the Host to start one canary run, then re-read statistics until the
     * run appears (v1.9.0).
     *
     * The Host answers immediately and runs in the background because a full
     * set takes tens of seconds; polling stops as soon as the probe reports it is
     * no longer running, and gives up after six minutes so a dead endpoint cannot
     * spin forever.
     */
    async function requestProbeRun() {
      if (store.get().probeInFlight === true) return
      store.set({ probeInFlight: true, probeError: null })
      try {
        const data = await call({ action: 'probeRun' })
        if (data === null || typeof data !== 'object' || data.ok !== true) {
          store.set({ probeError: normalizeError(data?.error) })
          return
        }
        if (data.started !== true) {
          store.set({
            probeError: { code: String(data.reason ?? 'probe'), message: `probe not started: ${String(data.reason ?? 'unknown')}` },
          })
          return
        }
        for (let attempt = 0; attempt < 90; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 4000))
          const result = await requestStats({ fresh: true })
          const probe = store.get().stats?.intelligence?.probe ?? null
          if (result.kind === 'ok' && probe !== null && probe.running !== true) return
        }
      } catch (error) {
        store.set({ probeError: transportError(error) })
      } finally {
        store.set({ probeInFlight: false })
      }
    }

    /**
     * Run one zero-cost channel fingerprint (v1.31.0): `/models`, an invalid
     * request and a single-token completion. Never throws.
     */
    async function requestFingerprint() {
      if (store.get().fingerprintInFlight === true) return
      store.set({ fingerprintInFlight: true })
      try {
        const data = await call({ action: 'fingerprintRun' })
        if (data === null || typeof data !== 'object' || data.ok !== true) {
          store.set({ probeError: normalizeError(data?.error) })
          return
        }
        void refreshStats()
      } catch (error) {
        store.set({ probeError: transportError(error) })
      } finally {
        store.set({ fingerprintInFlight: false })
      }
    }

    /**
     * One official dual-run (v1.31.2). Spends a few hundred tokens, so it is only
     * ever called from the explicit button. Never throws.
     */
    async function requestOfficialRun() {
      if (store.get().officialInFlight === true) return
      store.set({ officialInFlight: true })
      try {
        const data = await call({ action: 'officialRun' })
        if (data === null || typeof data !== 'object' || data.ok !== true) {
          store.set({ probeError: normalizeError(data?.error) })
          return
        }
        void refreshStats()
      } catch (error) {
        store.set({ probeError: transportError(error) })
      } finally {
        store.set({ officialInFlight: false })
      }
    }

    // ---------------------------------------------------------------------
    // Provider management bridge actions (v0.9.0). Never throw.
    // ---------------------------------------------------------------------

    /**
     * A failed management call still carries the Host's wire error when the
     * route answered with a JSON body on a non-2xx status; recover its code so
     * the row shows the real reason instead of a raw JSON string.
     */
    function managementErrorOf(error) {
      const body = typeof error?.body === 'string' && error.body !== '' ? error.body : ''
      const text = body !== '' ? body : String(error?.message ?? '')
      if (text.startsWith('{')) {
        try {
          const parsed = JSON.parse(text)
          if (parsed !== null && typeof parsed === 'object' && parsed.ok === false) return normalizeError(parsed.error)
        } catch {
          /* truncated or non-JSON: fall back to the transport shape */
        }
      }
      return transportError(error)
    }

    /**
     * Adopt the display settings and wire label cache of a providers payload
     * (v0.10.0, extended v0.29.0 with the plugin display defaults).
     *
     * `options.adoptDetailsWindow` is only set by the startup bootstrap: the
     * persisted 明细 window must be loaded once, but a plain settingsUpdate
     * answer must never repaint a just-clicked pill (the answer of an earlier
     * save would otherwise overwrite the last of a fast click series, v1.2.1).
     * The management list itself is applied by the caller, so a read-only
     * startup load can reuse this without touching the page state.
     */
    function adoptProvidersMeta(parsed, options = {}) {
      if (parsed === null || typeof parsed !== 'object') return
      const current = store.get()
      const patch = {}
      const settings = normalizePluginSettings(parsed.settings)
      if (current.labelStyle !== settings.labelStyle) patch.labelStyle = settings.labelStyle
      if (current.defaultView !== settings.defaultView) patch.defaultView = settings.defaultView
      if (current.defaultScope !== settings.defaultScope) patch.defaultScope = settings.defaultScope
      if (current.detailsExpanded !== settings.detailsExpanded) patch.detailsExpanded = settings.detailsExpanded
      if (options.adoptDetailsWindow === true && current.detailsWindow !== settings.detailsWindow) {
        patch.detailsWindow = settings.detailsWindow
      }
      // 「启动时检查更新」 is adopted on every answer (it is the persisted value
      // echoing back); the answered checkbox state must win after a toggle.
      if (current.updateCheck !== settings.updateCheck) patch.updateCheck = settings.updateCheck
      // A payload that carries `update` (even as null) is authoritative for the
      // last check result; one that omits it (old Host) keeps what hello said.
      if (parsed.hasUpdate === true && !sameUpdate(current.update, parsed.update)) {
        patch.update = parsed.update
      }
      // The Host-advertised npm page travels with the same payload.
      if (parsed.updatePackageUrl !== '' && current.updatePackageUrl !== parsed.updatePackageUrl) {
        patch.updatePackageUrl = parsed.updatePackageUrl
      }
      // v1.3.2: the answered Host version refreshes a stale hello version (the
      // page may have loaded before a plugin update/recomposition). Never
      // downgrade: hello and this answer race, and the newest version wins.
      if (parsed.version !== '' && newerVersionOf(current.pluginVersion, parsed.version) === parsed.version) {
        if (current.pluginVersion !== parsed.version) patch.pluginVersion = parsed.version
      }
      if (parsed.labelCatalog !== null && typeof parsed.labelCatalog === 'object') {
        const catalog = { ...current.labelCatalog, ...parsed.labelCatalog }
        if (Object.keys(catalog).length > 0) patch.labelCatalog = catalog
      }
      if (Object.keys(patch).length > 0) store.set(patch)
    }

    /**
     * Read the providers payload once at controller startup (v0.10.0).
     *
     * Only the display style, the persisted 明细 window and the wire label
     * cache are adopted: the chip must honor a persisted 'full' style and the
     * dialog must restore the saved donut window before the 管理 page is ever
     * opened, while the page keeps its own lazy load. Silent on failure — an
     * old Host without the action (or an unreachable bridge) keeps the defaults.
     */
    async function bootstrapProviders() {
      let data
      try {
        data = await call({ action: 'providers' })
      } catch {
        return { kind: 'transport' }
      }
      if (data === null || typeof data !== 'object' || data.ok !== true) return { kind: 'envelope' }
      const parsed = normalizeProvidersPayload(data)
      if (parsed === null) return { kind: 'transport' }
      adoptProvidersMeta(parsed, { adoptDetailsWindow: true })
      return { kind: 'ok' }
    }

    /** Read the provider list for the management page. Never throws. */
    async function requestProviders() {
      const before = store.get().management
      if (before.inFlight === true) return { kind: 'busy' }
      const hasList = before.providers.length > 0 || before.dshProviders.length > 0
      patchManagement(hasList ? { inFlight: true } : { inFlight: true, phase: 'loading', error: null })
      let data
      try {
        data = await call({ action: 'providers' })
      } catch (error) {
        patchManagement({ inFlight: false, phase: 'error', error: managementErrorOf(error) })
        return { kind: 'transport' }
      }
      if (data !== null && typeof data === 'object' && typeof data.ok === 'boolean') {
        if (data.ok === true) {
          const parsed = normalizeProvidersPayload(data)
          if (parsed !== null) adoptProvidersMeta(parsed)
          // The AI-settings draft seeds itself from the Host once; an unsaved
          // edit is never overwritten by a background provider refresh.
          const intel = parsed !== null ? parsed.intelligence : null
          const current = store.get().management
          const reseed = intel !== null && current.intelDirty !== true
          patchManagement({
            inFlight: false,
            phase: 'ready',
            error: null,
            providers: parsed !== null ? parsed.providers : [],
            dshProviders: parsed !== null ? parsed.dshProviders : [],
            hasDshProviders: parsed !== null ? parsed.hasDshProviders === true : false,
            storeFile: parsed !== null ? parsed.storeFile : '',
            storeFileDisplay: parsed !== null ? parsed.storeFileDisplay : '',
            loadedAt: Date.now(),
            intelligence: intel,
            ...(reseed
              ? {
                  intelDraft: {
                    aaApiKey: '',
                    probe: {
                      enabled: intel.probe.enabled,
                      mode: intel.probe.mode,
                      providerId: intel.probe.providerId,
                      modelId: intel.probe.modelId,
                      baseURL: intel.probe.baseURL,
                      intervalHours: intel.probe.intervalHours,
                      atHour: intel.probe.atHour,
                      maxRunsPerDay: intel.probe.maxRunsPerDay,
                      rotationUnit: intel.probe.rotationUnit ?? 'month',
                    },
                    official: {
                      enabled: intel.official.enabled,
                      baseURL: intel.official.baseURL,
                      modelId: intel.official.modelId,
                      apiKey: '',
                    },
                  },
                }
              : {}),
          })
          // 「启动时检查更新」: the first management-page load runs one silent
          // check when the setting is on and no result is known yet.
          maybeAutoUpdateCheck()
          return { kind: 'ok' }
        }
        patchManagement({ inFlight: false, phase: 'error', error: normalizeError(data.error) })
        return { kind: 'envelope' }
      }
      patchManagement({
        inFlight: false,
        phase: 'error',
        error: { code: 'internal', message: 'unexpected providers response', retryable: true },
      })
      return { kind: 'transport' }
    }

    /**
     * Save the AI-settings block (v1.11.0): the optional AA key and the probe
     * target. Never throws; the outcome lands on `intelMessage`.
     */
    async function requestIntelligenceUpdate(patch) {
      const management = store.get().management
      if (management.intelBusy === true) return
      patchManagement({ intelBusy: true, intelMessage: null })
      let data
      try {
        data = await call({ action: 'intelligenceUpdate', intelligence: patch })
      } catch (error) {
        patchManagement({ intelBusy: false, intelMessage: managementErrorOf(error) })
        return
      }
      if (data === null || typeof data !== 'object' || data.ok !== true) {
        patchManagement({ intelBusy: false, intelMessage: normalizeError(data?.error) })
        return
      }
      const parsed = normalizeProvidersPayload(data)
      const intel = parsed !== null ? parsed.intelligence : null
      patchManagement({
        intelBusy: false,
        intelMessage: 'saved',
        intelDirty: false,
        intelligence: intel,
        ...(intel === null
          ? {}
          : {
              intelDraft: {
                // The saved key is never echoed back, so the input stays empty
                // and the placeholder reports "already saved".
                aaApiKey: '',
                probe: {
                  enabled: intel.probe.enabled,
                  mode: intel.probe.mode,
                  providerId: intel.probe.providerId,
                  modelId: intel.probe.modelId,
                  baseURL: intel.probe.baseURL,
                  intervalHours: intel.probe.intervalHours,
                  atHour: intel.probe.atHour,
                  maxRunsPerDay: intel.probe.maxRunsPerDay,
                  rotationUnit: intel.probe.rotationUnit ?? 'month',
                },
                official: {
                  enabled: intel.official.enabled,
                  baseURL: intel.official.baseURL,
                  modelId: intel.official.modelId,
                  apiKey: '',
                },
              },
            }),
      })
    }

    /**
     * Persist one provider edit (enable toggle, names, console URL) and adopt the
     * provider list the Host answers with. Never throws; failures land on the
     * row instead of the whole page.
     */
    async function requestProviderUpdate(providerId, update) {
      const before = store.get().management
      if (before.busy[providerId] !== undefined) return { kind: 'busy' }
      patchManagement({
        busy: mapWith(before.busy, providerId, 'saving'),
        rowError: mapWith(before.rowError, providerId, null),
      })
      let data
      try {
        data = await call({ action: 'providerUpdate', providerId, update })
      } catch (error) {
        const current = store.get().management
        patchManagement({
          busy: mapWithout(current.busy, providerId),
          rowError: mapWith(current.rowError, providerId, managementErrorOf(error)),
        })
        return { kind: 'transport' }
      }
      const current = store.get().management
      if (data !== null && typeof data === 'object' && typeof data.ok === 'boolean') {
        if (data.ok === true) {
          const parsed = normalizeProvidersPayload(data)
          if (parsed !== null) {
            adoptProvidersMeta(parsed)
            // A successful save drops the saved endpoint draft so the next editor
            // seeds itself from the answered list. An enabled-only toggle keeps any
            // unsaved draft. A name-only save or 恢复默认名称 resets just the two
            // name fields, so an unsaved console-URL draft survives it.
            const hasField = (field) =>
              update !== null && typeof update === 'object' && Object.prototype.hasOwnProperty.call(update, field)
            const clearedDraft = hasField('consoleUrl')
            const resetNames = !clearedDraft && (hasField('shortLabel') || hasField('label'))
            const resetWorkspace = hasField('workspaceId')
            // v1.3.9: a saved secret is never echoed back, so the typed value is
            // dropped after the Host confirms it (the placeholder then reports
            // "already saved" through the answered hasKey flag).
            const resetSecret = hasField('apiKey')
            const rowTest = { ...current.rowTest }
            delete rowTest[providerId]
            // Adopt the answered list; a Host that omits it must not blank the page.
            const adoptsList = Array.isArray(data.providers)
            let nextDrafts = current.drafts
            if (clearedDraft) {
              nextDrafts = mapWithout(current.drafts, providerId)
            } else if (resetNames || resetWorkspace || resetSecret) {
              const draft = current.drafts[providerId]
              const answered = adoptsList
                ? parsed.providers.find((entry) => entry.providerId === providerId)
                : undefined
              if (draft !== undefined && draft !== null && typeof draft === 'object') {
                const next = { ...draft }
                if (resetNames) {
                  next.shortLabel = answered !== undefined ? answered.shortLabel : draft.shortLabel
                  next.label = answered !== undefined ? answered.label : draft.label
                }
                // v1.3.5: a saved workspace id re-seeds from the answered list,
                // so a normalized (trimmed) value replaces the raw draft.
                if (resetWorkspace) {
                  next.workspaceId =
                    answered !== undefined && typeof answered.workspaceId === 'string'
                      ? answered.workspaceId
                      : draft.workspaceId
                }
                if (resetSecret) next.apiKey = ''
                nextDrafts = mapWith(current.drafts, providerId, next)
              }
            }
            patchManagement({
              busy: mapWithout(current.busy, providerId),
              providers: adoptsList ? parsed.providers : current.providers,
              // v0.15.0: the DSH discovery list travels with every providers
              // payload; a Host that omits it keeps the current one.
              dshProviders: Array.isArray(data.dshProviders) ? parsed.dshProviders : current.dshProviders,
              hasDshProviders: Array.isArray(data.dshProviders) ? true : current.hasDshProviders === true,
              storeFile: adoptsList ? parsed.storeFile : current.storeFile,
              storeFileDisplay: adoptsList ? parsed.storeFileDisplay : current.storeFileDisplay,
              phase: 'ready',
              error: null,
              loadedAt: Date.now(),
              drafts: nextDrafts,
              rowTest,
              rowError: mapWith(current.rowError, providerId, null),
            })
            return { kind: 'ok' }
          }
        }
        if (data.ok === false) {
          patchManagement({
            busy: mapWithout(current.busy, providerId),
            rowError: mapWith(current.rowError, providerId, normalizeError(data.error)),
          })
          return { kind: 'envelope' }
        }
      }
      patchManagement({
        busy: mapWithout(current.busy, providerId),
        rowError: mapWith(current.rowError, providerId, {
          code: 'internal',
          message: 'unexpected providerUpdate response',
          retryable: true,
        }),
      })
      return { kind: 'transport' }
    }

    /**
     * Persist one display-settings change (v0.29.0): the FULL five-field settings
     * object is always sent (the v1.2.1 明细 window included), because the Host
     * accepts any subset but the page keeps a single source of truth. The
     * answered payload's settings, wire labels and provider list are adopted.
     * Never throws.
     */
    async function requestSettingsUpdate(settings) {
      const next = normalizePluginSettings(settings)
      const before = store.get().management
      if (before.settingsBusy === true) return { kind: 'busy' }
      patchManagement({ settingsBusy: true, settingsError: null })
      let data
      try {
        data = await call({ action: 'settingsUpdate', settings: next })
      } catch (error) {
        patchManagement({ settingsBusy: false, settingsError: managementErrorOf(error) })
        return { kind: 'transport' }
      }
      const current = store.get().management
      if (data !== null && typeof data === 'object' && typeof data.ok === 'boolean') {
        if (data.ok === true) {
          const parsed = normalizeProvidersPayload(data)
          if (parsed !== null) adoptProvidersMeta(parsed)
          const adoptsList = parsed !== null && Array.isArray(data.providers)
          patchManagement({
            settingsBusy: false,
            settingsError: null,
            ...(adoptsList
              ? {
                  providers: parsed.providers,
                  // v0.15.0: adopt the DSH discovery list when the Host sends it.
                  dshProviders: Array.isArray(data.dshProviders) ? parsed.dshProviders : current.dshProviders,
                  hasDshProviders: Array.isArray(data.dshProviders) ? true : current.hasDshProviders === true,
                  storeFile: parsed.storeFile,
                  storeFileDisplay: parsed.storeFileDisplay,
                  phase: 'ready',
                  error: null,
                  loadedAt: Date.now(),
                }
              : {}),
          })
          // Turning 「启动时检查更新」 on makes the Host run one check right away;
          // its answer may still be in flight, so read the local result shortly
          // after (no extra registry request).
          if (store.get().updateCheck === true && store.get().update === null) scheduleUpdateResultRefresh()
          return { kind: 'ok' }
        }
        patchManagement({ settingsBusy: false, settingsError: normalizeError(data.error) })
        return { kind: 'envelope' }
      }
      patchManagement({
        settingsBusy: false,
        settingsError: { code: 'internal', message: 'unexpected settingsUpdate response', retryable: true },
      })
      return { kind: 'transport' }
    }

    /** Pending retry timer of the 明细-window save (a single timer, v1.2.1). */
    let detailsWindowSaveTimer = null

    /**
     * Persist the 明细 donut window choice (v1.2.1).
     *
     * The store field is also the persisted setting value, so a pill click saves
     * the FULL current settings through `settingsUpdate`. When another settings
     * request is still in flight, one 200ms retry timer keeps the LAST click of a
     * fast series (the earlier answer must not overwrite it: adoptProvidersMeta
     * ignores detailsWindow for non-bootstrap answers). The bridge answers
     * locally within a few milliseconds, so a single retry is enough. The Host's
     * answer then refreshes the provider list as usual.
     */
    function persistDetailsWindow() {
      if (detailsWindowSaveTimer !== null) {
        window.clearTimeout(detailsWindowSaveTimer)
        detailsWindowSaveTimer = null
      }
      if (store.get().management.settingsBusy === true) {
        detailsWindowSaveTimer = window.setTimeout(() => {
          detailsWindowSaveTimer = null
          if (store.get().management.settingsBusy === true) return
          void requestSettingsUpdate(currentPluginSettings())
        }, DETAILS_WINDOW_SAVE_RETRY_MS)
        return
      }
      void requestSettingsUpdate(currentPluginSettings())
    }

    /** Change one display setting; the other four keep their current values. */
    function savePluginSetting(field, value) {
      if (store.get().management.settingsBusy === true) return
      const next = { ...currentPluginSettings(), [field]: value }
      void requestSettingsUpdate(next)
    }

    /** 「恢复默认设置」: send the Host-side display defaults as one full payload. */
    function resetPluginSettings() {
      if (store.get().management.settingsBusy === true) return
      // v1.2.1: reset the persisted 明细 window locally too — a plain
      // settingsUpdate answer intentionally does not adopt that field.
      store.set({ detailsWindow: DEFAULT_PLUGIN_SETTINGS.detailsWindow })
      void requestSettingsUpdate({ ...DEFAULT_PLUGIN_SETTINGS })
    }

    /** Guards the one silent check the management page may start after opening. */
    let autoUpdateCheckStarted = false
    /** Whether the settings error banner currently shows an update-check failure. */
    let updateCheckErrorShown = false
    /** One delayed retry when the Host says "a check is already running". */
    const UPDATE_CHECK_RETRY_MS = 1200
    let updateCheckRetryTimer = null

    /**
     * Run one update check (「立即检查」, and the management page's one silent
     * startup check when 「启动时检查更新」 is on).
     *
     * `updateChecking` is an independent flag, never `settingsBusy`: a check may
     * not block a settings save (and vice versa). A Host-level failure travels
     * inside `update.error` (the status row renders 检查失败); a transport or
     * envelope failure uses the management page's existing error banner. Never
     * throws.
     */
    async function requestUpdateCheck(options = {}) {
      const retried = options.retried === true
      if (store.get().updateChecking === true) return { kind: 'busy' }
      store.set({ updateChecking: true })
      let data
      try {
        data = await call({ action: 'updateCheck' })
      } catch (error) {
        store.set({ updateChecking: false })
        updateCheckErrorShown = true
        patchManagement({ settingsError: managementErrorOf(error) })
        return { kind: 'transport' }
      }
      if (data !== null && typeof data === 'object' && typeof data.ok === 'boolean') {
        if (data.ok === true) {
          const update = normalizeUpdate(data.update)
          if (update !== null) {
            store.set({ updateChecking: false, update })
            // A successful retry retires the banner of the failed one instead of
            // leaving a stale check failure above a fresh result.
            if (updateCheckErrorShown === true) {
              updateCheckErrorShown = false
              patchManagement({ settingsError: null })
            }
            return { kind: 'ok' }
          }
          // A first-ever check that is already in flight comes back as
          // `{ok:true, update:null}` (the Host's single-flight returns the last
          // result). Retry once after a short delay instead of reporting a bad
          // response; a result that arrived meanwhile (management sync) retires
          // the retry.
          if (!retried) {
            if (updateCheckRetryTimer !== null) window.clearTimeout(updateCheckRetryTimer)
            updateCheckRetryTimer = window.setTimeout(() => {
              updateCheckRetryTimer = null
              store.set({ updateChecking: false })
              if (store.get().update !== null) return
              void requestUpdateCheck({ retried: true })
            }, UPDATE_CHECK_RETRY_MS)
            return { kind: 'pending' }
          }
          store.set({ updateChecking: false })
          return { kind: 'pending' }
        }
        store.set({ updateChecking: false })
        updateCheckErrorShown = true
        patchManagement({ settingsError: normalizeError(data.error) })
        return { kind: 'envelope' }
      }
      store.set({ updateChecking: false })
      updateCheckErrorShown = true
      patchManagement({
        settingsError: { code: 'internal', message: 'unexpected updateCheck response', retryable: true },
      })
      return { kind: 'transport' }
    }

    /**
     * The management page's ONE silent check: only while the setting is on and
     * no result is known yet. The module-level flag makes a re-open, a tab
     * switch or a provider-list refresh impossible to turn into a second check.
     */
    function maybeAutoUpdateCheck() {
      if (autoUpdateCheckStarted === true) return
      const state = store.get()
      if (state.updateCheck !== true || state.update !== null) return
      autoUpdateCheckStarted = true
      void requestUpdateCheck()
    }

    /** The pending network-free providers re-read (see UPDATE_RESULT_REFRESH_MS). */
    let updateResultRefreshTimer = null
    let updateResultRefreshAttempt = 0

    /**
     * Read the local providers payload once more after the Host's background
     * update check had time to finish (`updateCheck` on, no result known yet).
     *
     * This never asks the npm registry itself — it only re-reads the Host state
     * that the Host's own startup / toggle check fills in. No-op once a result
     * exists or the setting is off, so it can be armed from several places.
     */
    function scheduleUpdateResultRefresh() {
      if (updateResultRefreshTimer !== null) return
      const delay = UPDATE_RESULT_REFRESH_MS[updateResultRefreshAttempt]
      if (delay === undefined) return
      updateResultRefreshAttempt += 1
      updateResultRefreshTimer = window.setTimeout(() => {
        updateResultRefreshTimer = null
        const state = store.get()
        if (state.updateCheck !== true || state.update !== null) {
          updateResultRefreshAttempt = 0
          return
        }
        void bootstrapProviders().then(() => {
          if (store.get().update !== null) {
            updateResultRefreshAttempt = 0
            return
          }
          scheduleUpdateResultRefresh()
        })
      }, delay)
    }

    /** Force one upstream read for a provider and keep the row outcome. Never throws. */
    async function requestProviderTest(providerId) {
      const before = store.get().management
      if (before.busy[providerId] !== undefined) return { kind: 'busy' }
      patchManagement({
        busy: mapWith(before.busy, providerId, 'testing'),
        rowTest: mapWith(before.rowTest, providerId, { phase: 'testing' }),
        rowError: mapWith(before.rowError, providerId, null),
      })
      let data
      try {
        data = await call({ action: 'providerTest', providerId })
      } catch (error) {
        const current = store.get().management
        patchManagement({
          busy: mapWithout(current.busy, providerId),
          rowTest: mapWith(current.rowTest, providerId, { phase: 'error', error: managementErrorOf(error) }),
        })
        return { kind: 'transport' }
      }
      const current = store.get().management
      if (data !== null && typeof data === 'object' && typeof data.ok === 'boolean') {
        if (data.ok === true) {
          patchManagement({
            busy: mapWithout(current.busy, providerId),
            rowTest: mapWith(current.rowTest, providerId, {
              phase: 'ok',
              snapshot: data.snapshot !== undefined ? data.snapshot : null,
            }),
          })
          return { kind: 'ok' }
        }
        patchManagement({
          busy: mapWithout(current.busy, providerId),
          rowTest: mapWith(current.rowTest, providerId, { phase: 'error', error: normalizeError(data.error) }),
        })
        return { kind: 'envelope' }
      }
      patchManagement({
        busy: mapWithout(current.busy, providerId),
        rowTest: mapWith(current.rowTest, providerId, {
          phase: 'error',
          error: { code: 'internal', message: 'unexpected providerTest response', retryable: true },
        }),
      })
      return { kind: 'transport' }
    }

    /**
     * Adopt a successful providers payload after a custom-adapter mutation
     * (v0.16.0): list, DSH discovery and store file in one patch.
     */
    function adoptProvidersList(data) {
      const parsed = normalizeProvidersPayload(data)
      if (parsed === null) return null
      adoptProvidersMeta(parsed)
      const current = store.get().management
      patchManagement({
        providers: parsed.providers,
        dshProviders: Array.isArray(data.dshProviders) ? parsed.dshProviders : current.dshProviders,
        hasDshProviders: Array.isArray(data.dshProviders) ? true : current.hasDshProviders === true,
        storeFile: parsed.storeFile,
        phase: 'ready',
        error: null,
        loadedAt: Date.now(),
      })
      return parsed
    }

    /** Delete one custom usage adapter (v0.16.0). Never throws. */
    async function requestCustomProviderDelete(providerId) {
      const before = store.get().management
      if (before.busy[providerId] !== undefined) return { kind: 'busy' }
      patchManagement({
        busy: mapWith(before.busy, providerId, 'deleting'),
        rowError: mapWith(before.rowError, providerId, null),
      })
      let data
      try {
        data = await call({ action: 'customProviderDelete', providerId })
      } catch (error) {
        const current = store.get().management
        patchManagement({
          busy: mapWithout(current.busy, providerId),
          rowError: mapWith(current.rowError, providerId, managementErrorOf(error)),
        })
        return { kind: 'transport' }
      }
      const current = store.get().management
      if (data !== null && typeof data === 'object' && data.ok === true) {
        adoptProvidersList(data)
        const after = store.get().management
        patchManagement({
          busy: mapWithout(after.busy, providerId),
          editingId: after.editingId === providerId ? null : after.editingId,
        })
        return { kind: 'ok' }
      }
      const failure =
        data !== null && typeof data === 'object' && data.ok === false
          ? normalizeError(data.error)
          : { code: 'internal', message: 'unexpected customProviderDelete response', retryable: true }
      patchManagement({
        busy: mapWithout(current.busy, providerId),
        rowError: mapWith(current.rowError, providerId, failure),
      })
      return { kind: 'envelope' }
    }

    // ---------------------------------------------------------------------
    // Provider management page events (all state lives in the shared store).
    // ---------------------------------------------------------------------

    /** The running management-page auto-sync controller, if any (v0.17.0). */
    let managementSyncDisposer = null

    /**
     * Start the provider-list auto-sync while the management page is open
     * (v0.17.0): poll every 15s, and refresh as soon as the page becomes visible
     * again or the window regains focus. Idempotent; the disposer is what
     * {@link stopManagementSync} calls.
     */
    function startManagementSync() {
      if (managementSyncDisposer !== null) return
      let timer = null
      const refreshIfVisible = () => {
        if (!isVisible()) return
        void requestProviders()
      }
      if (typeof window !== 'undefined' && typeof window.setInterval === 'function') {
        timer = window.setInterval(refreshIfVisible, MANAGEMENT_SYNC_MS)
      }
      const onVisibilityChange = () => {
        if (isVisible()) void requestProviders()
      }
      const onFocus = () => {
        void requestProviders()
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityChange)
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('focus', onFocus)
      }
      managementSyncDisposer = () => {
        if (timer !== null && typeof window !== 'undefined' && typeof window.clearInterval === 'function') {
          window.clearInterval(timer)
        }
        timer = null
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibilityChange)
        }
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('focus', onFocus)
        }
      }
    }

    /** Stop the management-page auto-sync (view closed, dialog closed or plugin disposed). */
    function stopManagementSync() {
      if (managementSyncDisposer === null) return
      const disposer = managementSyncDisposer
      managementSyncDisposer = null
      try {
        disposer()
      } catch {
        /* stopping the timer must never break a caller */
      }
    }

    /** Switch the provider-list filter tab (v0.17.0). */
    function setProviderFilter(filter) {
      const next = filter === 'builtin' || filter === 'all' ? filter : 'configured'
      if (store.get().management.filter !== next) patchManagement({ filter: next })
    }

    /** Switch the dialog body to the provider management page (loading lazily). */
    function openManagement() {
      store.set({ view: 'management' })
      // Every visit starts on the 供应商配置 tab and the 已配置 filter, with the
      // secondary preset section collapsed and any half-filled custom-adapter form
      // closed. While the page stays open the list auto-syncs so new DSH
      // model-settings routes appear by themselves.
      patchManagement({ tab: 'providers', presetOpen: false, filter: 'configured' })
      startManagementSync()
      const current = store.get().management
      const stale = current.loadedAt === 0 || Date.now() - current.loadedAt >= PROVIDERS_TTL_MS
      if (current.inFlight !== true && stale) void requestProviders()
      // A fresh check when the setting is already known and no result exists
      // (the requestProviders answer triggers the same one-shot path otherwise).
      maybeAutoUpdateCheck()
    }

    /** Switch back to the usage page (the modal chrome stays). */
    function closeManagement() {
      // Returning from 管理 resets the token section to the persisted defaults.
      store.set({ view: 'usage', ...usageViewDefaultsPatch() })
      stopManagementSync()
    }

    /** Switch the management section tab: 'providers' | 'settings' | 'intelligence' (v1.15.0). */
    function setManagementTab(tab) {
      const next = tab === 'settings' ? 'settings' : tab === 'intelligence' ? 'intelligence' : 'providers'
      if (store.get().management.tab !== next) patchManagement({ tab: next })
    }

    /** Expand/collapse the secondary 「插件适配器（DSH 未配置）」 section (v0.15.0). */
    function togglePresetSection() {
      const current = store.get().management
      patchManagement({ presetOpen: current.presetOpen !== true })
    }

    /** The editor draft of one provider, seeded from the current wire values. */
    function providerDraftOf(provider, management) {
      const draft = management.drafts[provider.providerId]
      if (draft !== undefined && draft !== null && typeof draft === 'object') return draft
      return {
        consoleUrl: provider.consoleUrl,
        shortLabel: provider.shortLabel,
        label: provider.label,
        workspaceId: typeof provider.workspaceId === 'string' ? provider.workspaceId : '',
        // A secret is never seeded from the wire: it starts empty and only
        // carries what the user just typed (v1.3.9).
        apiKey: '',
      }
    }

    /**
     * Only the non-credential fields the user actually changed. The API key and
     * base URL are never edited here (v0.14.0): every provider inherits them from
     * the DSH model settings, so a providerUpdate from this page can only carry
     * an enable flag, the two names or the display-only console URL.
     */
    function providerUpdatePatch(provider, draft) {
      const source = draft !== null && typeof draft === 'object' ? draft : {}
      const update = {}
      const consoleUrl = typeof source.consoleUrl === 'string' ? source.consoleUrl.trim() : provider.consoleUrl
      if (consoleUrl !== provider.consoleUrl) update.consoleUrl = consoleUrl
      // v0.12.0 name overrides: only changed names are sent; an empty string clears
      // the override in providers.json and restores the built-in name on the Host.
      const shortLabel = typeof source.shortLabel === 'string' ? source.shortLabel.trim() : provider.shortLabel
      if (shortLabel !== provider.shortLabel) update.shortLabel = shortLabel
      const label = typeof source.label === 'string' ? source.label.trim() : provider.label
      if (label !== provider.label) update.label = label
      // v1.3.5: the workspace id of a workspace-scoped adapter; an empty string
      // clears the override so the Host falls back to its env var.
      // v1.6.5: a console-cookie adapter (Xiaomi MiMo) has no workspace id but
      // uses the same write-only secret slot, so it must send `apiKey` too.
      if (provider.supportsWorkspaceId === true || provider.supportsConsoleCookie === true) {
        if (provider.supportsWorkspaceId === true) {
          const wireWorkspaceId = typeof provider.workspaceId === 'string' ? provider.workspaceId : ''
          const workspaceId = typeof source.workspaceId === 'string' ? source.workspaceId.trim() : wireWorkspaceId
          if (workspaceId !== wireWorkspaceId) update.workspaceId = workspaceId
        }
        // v1.3.9: the Control Key is write-only. A typed value is sent once; an
        // empty draft means "leave the stored secret alone", never "clear it".
        const apiKey = typeof source.apiKey === 'string' ? source.apiKey.trim() : ''
        if (apiKey !== '') update.apiKey = apiKey
      }
      return update
    }

    /** Expand/collapse the editor of one provider (expanding seeds its drafts). */
    function toggleProviderEditor(provider) {
      const current = store.get().management
      if (current.editingId === provider.providerId) {
        patchManagement({ editingId: null })
        return
      }
      const seeded =
        current.drafts[provider.providerId] !== undefined &&
        current.drafts[provider.providerId] !== null &&
        typeof current.drafts[provider.providerId] === 'object'
      patchManagement({
        editingId: provider.providerId,
        drafts: seeded
          ? current.drafts
          : mapWith(current.drafts, provider.providerId, {
              consoleUrl: provider.consoleUrl,
              shortLabel: provider.shortLabel,
              label: provider.label,
              workspaceId: typeof provider.workspaceId === 'string' ? provider.workspaceId : '',
              apiKey: '',
            }),
      })
    }

    /**
     * Accept a pasted console URL and pull the workspace id out of it (v1.3.9):
     * beginners copy the whole address bar, so `…?workspaceId=abc&x=1` must
     * reduce to `abc` instead of being rejected for containing slashes.
     */
    function extractWorkspaceId(raw) {
      const text = typeof raw === 'string' ? raw.trim() : ''
      if (text === '') return ''
      const match = /[?&]workspaceId=([^&#\s]+)/i.exec(text)
      if (match === null) return text
      try {
        return decodeURIComponent(match[1])
      } catch {
        return match[1]
      }
    }

    /** Record one typed editor value (names, the display-only console URL, the workspace id, a typed secret). */
    function updateProviderDraft(provider, field, value) {
      if (field !== 'consoleUrl' && field !== 'shortLabel' && field !== 'label' && field !== 'workspaceId' && field !== 'apiKey') {
        return
      }
      // v1.6.5: a console-cookie adapter (Xiaomi MiMo) writes the same write-only
      // secret slot, so it must be allowed to update `apiKey` as well.
      if (
        (field === 'workspaceId' || field === 'apiKey') &&
        provider.supportsWorkspaceId !== true &&
        provider.supportsConsoleCookie !== true
      ) {
        return
      }
      if (provider === null || provider === undefined) return
      const current = store.get().management
      const draft = providerDraftOf(provider, current)
      patchManagement({
        drafts: mapWith(current.drafts, provider.providerId, {
          ...draft,
          // v1.3.9: a pasted console URL is reduced to its workspace id as the
          // user types, so the save never posts a URL or gets rejected.
          [field]: field === 'workspaceId' ? extractWorkspaceId(value) : typeof value === 'string' ? value : '',
        }),
      })
    }

    /** The enable/disable toggle: one providerUpdate carrying only `{enabled}`. */
    function setProviderEnabled(provider, next) {
      if (provider === null || provider === undefined) return
      void requestProviderUpdate(provider.providerId, { enabled: next === true })
    }

    /** The save button: one providerUpdate carrying only the changed fields. */
    function saveProviderDraft(provider) {
      if (provider === null || provider === undefined) return
      const current = store.get().management
      const draft = providerDraftOf(provider, current)
      const update = providerUpdatePatch(provider, draft)
      if (Object.keys(update).length === 0) return
      void requestProviderUpdate(provider.providerId, update)
    }

    /**
     * 「恢复默认名称」(v0.12.0): clear both name overrides in one providerUpdate.
     * Empty strings mean "no override", so the Host answers the built-in names.
     */
    function restoreProviderNames(provider) {
      if (provider === null || provider === undefined) return
      void requestProviderUpdate(provider.providerId, { shortLabel: '', label: '' })
    }

    /** Store the plugin version and the last update check result of the hello envelope. */
    function applyHelloInfo(data) {
      if (data === null || typeof data !== 'object') return
      const patch = {}
      if (typeof data.version === 'string' && data.version !== '') {
        // v1.3.2: hello and the startup providers bootstrap race; only the
        // newest known Host version wins (a stale hello must not downgrade the
        // label after an in-place plugin update).
        const known = store.get().pluginVersion
        if (newerVersionOf(known, data.version) === data.version && known !== data.version) {
          patch.pluginVersion = data.version
        }
      }
      // `update` is optional on the wire: only an explicit field (null included)
      // replaces what the store already knows.
      if (Object.prototype.hasOwnProperty.call(data, 'update')) {
        const update = normalizeUpdate(data.update)
        if (!sameUpdate(store.get().update, update)) patch.update = update
      }
      if (Object.keys(patch).length > 0) store.set(patch)
    }

    /** Announce this browser half to the Host (also records the current provider). */
    function announce(providerId) {
      const payload = usagePayload('hello', providerId)
      payload.origin = shellOrigin()
      payload.primitives = Object.keys(primitives).length
      if (appLocale !== '') payload.locale = appLocale
      try {
        void call(payload)
          .then((data) => applyHelloInfo(data))
          .catch(() => undefined)
      } catch {
        /* never let the announcement break activation */
      }
    }

    /** The adapter id behind a picker id (mirrors the Host's alias table for comparisons). */
    function canonicalProviderId(providerId) {
      return typeof providerId === 'string' && PROVIDER_ID_ALIASES[providerId] !== undefined
        ? PROVIDER_ID_ALIASES[providerId]
        : providerId
    }

    /**
     * Report the provider selected in the session.
     *
     * Ignored while the projection has not reported one (the Host then uses its
     * default provider). A change drops the previous provider's snapshot before
     * refetching, so stale percentages never paint under a new provider label.
     */
    function syncProvider(providerId) {
      const next = typeof providerId === 'string' && providerId !== '' ? providerId : null
      const current = store.get()
      if (current.providerId === next) return
      // The same provider may already be on screen (the first request went to the
      // Host default, which happens to equal the user's pick): just remember it.
      // A picker id the Host canonicalizes (`deepseek-official` → `deepseek`)
      // compares equal to the canonical id the snapshot carries.
      const shownProvider = current.snapshot !== null ? normalizeSnapshot(current.snapshot)?.provider?.id : ''
      if (
        next !== null &&
        shownProvider !== '' &&
        canonicalProviderId(shownProvider) === canonicalProviderId(next)
      ) {
        store.set({ providerId: next, ...usageViewDefaultsPatch() })
        announce(next)
        return
      }
      usageEpoch += 1
      store.set({
        providerId: next,
        snapshot: null,
        error: null,
        phase: next === null ? 'idle' : 'loading',
        loadedAt: 0,
        inFlight: false,
        busyAction: null,
        lastAttemptAt: 0,
        // Provider switches reset the token section to the persisted defaults.
        ...usageViewDefaultsPatch(),
      })
      announce(next)
      void requestUsage('snapshot')
    }

    /**
     * Sync BOTH halves of the session selection (v1.7.2).
     *
     * The provider decides which adapter runs; the model decides Command Code's
     * per-model monthly allowance. A model switch must therefore refetch even
     * when the provider did not move, or the chip would keep the old allowance
     * until the next poll.
     */
    function syncSelection(providerId, modelId) {
      const nextModel = typeof modelId === 'string' && modelId !== '' ? modelId : null
      const before = store.get()
      const modelChanged = before.modelId !== nextModel
      if (modelChanged) store.set({ modelId: nextModel })
      syncProvider(providerId)
      const after = store.get()
      // v1.7.6: only Command Code's allowance follows the model, so only its
      // snapshots are worth refetching on a switch (see index.js
      // MODEL_SENSITIVE_ALLOWANCE). Everyone else keeps the cached snapshot.
      const modelSensitive =
        after.providerId !== null && canonicalProviderId(after.providerId) === 'commandcode'
      if (modelChanged && modelSensitive && after.inFlight !== true) {
        void requestUsage('snapshot')
      }
    }

    /** The refresh button: usage first, then a fresh stats scan, independently. */
    async function refreshAll() {
      await requestUsage('refresh')
      await requestStats({ fresh: true })
    }

    // ---------------------------------------------------------------------
    // The client-side controller: announce, load, poll, catch up on visibility.
    // ---------------------------------------------------------------------

    /** `document.visibilityState === 'visible'`; a missing document counts as visible. */
    function isVisible() {
      try {
        return typeof document === 'undefined' || document.visibilityState !== 'hidden'
      } catch {
        return true
      }
    }

    /**
     * Start the data controller and return its disposer.
     *
     * Lifecycle: one `hello` announcement (proves this bundle loaded and the
     * route is reachable), an immediate snapshot read for the Host's default
     * provider (replaced by the projection's pick when the chip mounts), a 60s
     * poll while the page is visible, and a catch-up read when a hidden page
     * becomes visible again. A transport-level failure (the Host route is not
     * registered yet) is retried with backoff instead of waiting a full poll
     * interval, because the Host half of a freshly installed bundle may apply a
     * moment after the page.
     */
    function startController() {
      let disposed = false
      let pollTimer = null
      let retryTimer = null
      let retryAttempt = 0

      const scheduleRetry = () => {
        if (disposed || retryTimer !== null || retryAttempt >= BRIDGE_RETRY_DELAYS_MS.length) return
        const delay = BRIDGE_RETRY_DELAYS_MS[retryAttempt]
        retryAttempt += 1
        retryTimer = window.setTimeout(() => {
          retryTimer = null
          void poll()
        }, delay)
      }

      async function poll() {
        if (disposed || !isVisible()) return
        const outcome = await requestUsage('snapshot')
        if (disposed) return
        if (outcome.kind === 'transport') scheduleRetry()
        else if (outcome.kind === 'ok' || outcome.kind === 'envelope') retryAttempt = 0
      }

      function onVisibilityChange() {
        if (!isVisible()) return
        const state = store.get()
        const last = Math.max(state.loadedAt, state.lastAttemptAt)
        if (Date.now() - last >= POLL_INTERVAL_MS) void poll()
      }

      announce(null)
      void poll()
      // v0.10.0: learn the persisted chip label style + wire labels once, without
      // touching the management page state (silent when an old Host answers nothing).
      void bootstrapProviders()
      // The Host runs its optional startup update check in the background; the
      // hello / bootstrap answers above can win the race and carry no result yet.
      // Re-read the (local, no-network) providers payload shortly after so the
      // dialog footer can show the result without opening the management page.
      scheduleUpdateResultRefresh()
      pollTimer = window.setInterval(() => {
        void poll()
      }, POLL_INTERVAL_MS)
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityChange)
      }

      return () => {
        disposed = true
        if (pollTimer !== null) window.clearInterval(pollTimer)
        if (retryTimer !== null) window.clearTimeout(retryTimer)
        // Pending update-check timers must not fire into a disposed controller.
        updateResultRefreshAttempt = 0
        if (updateResultRefreshTimer !== null) {
          window.clearTimeout(updateResultRefreshTimer)
          updateResultRefreshTimer = null
        }
        if (updateCheckRetryTimer !== null) {
          window.clearTimeout(updateCheckRetryTimer)
          updateCheckRetryTimer = null
        }
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibilityChange)
        }
      }
    }

    // ---------------------------------------------------------------------
    // Styles (one injected <style>; theme tokens from ui-theme).
    // ---------------------------------------------------------------------

    const CSS = `
.dsh-tokenlens-anchor{min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));display:inline-flex}
.dsh-tokenlens-chip{box-sizing:border-box;border-radius:var(--dsw-radius-sm);max-width:100%;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;background:0 0;border:none;align-items:center;gap:6px;padding:1px 8px;display:inline-flex;cursor:pointer}
.dsh-tokenlens-chip:hover,.dsh-tokenlens-chip:focus-visible{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);outline:none}
.dsh-tokenlens-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.dsh-tokenlens-dot[data-level=normal]{background:#2e9e5b}
.dsh-tokenlens-dot[data-level=warning]{background:#d98a1f}
.dsh-tokenlens-dot[data-level=critical]{background:var(--dsw-alias-label-error,#d9534f)}
.dsh-tokenlens-brand{font-weight:600;color:var(--dsw-alias-label-secondary)}
/* Experimental: per-workspace token badge in the left sidebar workspace rows. */
.dsh-tokenlens-workspace-tokens{display:inline-flex;align-items:center;gap:3px;margin-left:auto;flex:none;font-size:10px;line-height:1.4;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:104px}
.dsh-tokenlens-workspace-tokens>svg{flex:none;width:11px;height:11px;opacity:.72}
.dsh-tokenlens-workspace-tokens-value{min-width:0;overflow:hidden;text-overflow:ellipsis}
/* Experimental: token stats inside the floating workspace hover card. */
.dsh-tokenlens-workspace-hover-tokens{display:flex;flex-direction:column;gap:2px;color:#cfd3d6;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;margin-top:6px;min-width:0}
.dsh-tokenlens-workspace-hover-token{display:flex;align-items:baseline;justify-content:space-between;gap:12px;white-space:nowrap}
.dsh-tokenlens-workspace-hover-label{opacity:.7;margin-right:3px}
.dsh-tokenlens-sep{color:var(--dsw-alias-separator-primary,rgba(127,127,127,.45));margin:0 1px}
.dsh-tokenlens-metric{color:inherit}
.dsh-tokenlens-money{font-variant-numeric:tabular-nums}
.dsh-tokenlens-overlay{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box;background:rgba(0,0,0,.48)}
.dsh-tokenlens-modal{box-sizing:border-box;width:min(1120px,calc(100vw - 24px));max-height:calc(100vh - 24px);display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.28));border-radius:12px;background:var(--dsw-alias-bg-elevated,#202124);color:var(--dsw-alias-label-primary,#f2f2f2);box-shadow:0 18px 60px rgba(0,0,0,.45)}
.dsh-tokenlens-modal-head{align-items:center;gap:8px;display:flex;justify-content:space-between;padding:8px 12px;border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.2));flex:none}
.dsh-tokenlens-modal-title{font-size:15px;font-weight:600;line-height:1.4;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-tokenlens-modal-close{border:0;background:0 0;color:var(--dsw-alias-label-tertiary,#aaa);font-size:20px;line-height:1;padding:0 4px;cursor:pointer;border-radius:6px}
.dsh-tokenlens-modal-close:hover{color:var(--dsw-alias-label-primary,#fff);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}
/* v1.23.2: the usage dialog scrolls inside the modal body, so a short screen can
   always reach the last card; the management page keeps its own inner scroller. */
.dsh-tokenlens-modal-body{padding:10px 12px;min-height:0;flex:1 1 auto;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable}
.dsh-tokenlens-modal-body:has(> .dsh-tokenlens-dialog-manage){overflow:hidden}
.dsh-tokenlens-dialog-manage{max-height:100%;min-height:0;overflow-y:auto;overscroll-behavior:contain}
.dsh-tokenlens-modal-foot{align-items:center;gap:8px;flex-wrap:wrap;display:flex;justify-content:flex-end;padding:8px 12px;border-top:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.2));flex:none}
@media (max-width:680px){.dsh-tokenlens-overlay{padding:8px}.dsh-tokenlens-modal{width:calc(100vw - 16px);max-height:calc(100vh - 16px)}.dsh-tokenlens-modal-body{padding:8px 10px}.dsh-tokenlens-modal-foot{padding:8px 10px}}
@media (max-height:720px){.dsh-tokenlens-modal-head{padding:6px 10px}.dsh-tokenlens-modal-body{padding:7px 10px}.dsh-tokenlens-modal-foot{padding:6px 10px}.dsh-tokenlens-modal-title{font-size:14px}}
@media (max-height:620px){.dsh-tokenlens-modal-head{padding:5px 10px}.dsh-tokenlens-modal-body{padding:6px 8px}.dsh-tokenlens-modal-foot{padding:5px 10px;gap:6px}}
.dsh-tokenlens-dialog{display:flex;flex-direction:column;gap:8px;min-width:0;box-sizing:border-box;width:100%;max-width:100%}
/* v1.24.0 (plan B): one card holding both charts — flatten the nested frames. */
.dsh-tokenlens-perf{display:flex;flex-direction:column;gap:6px;min-width:0;padding:8px 10px}
/* v1.26.1: the merged card must claim the full row like the old speed card did
   (row > [data-speed-section]); without this it shrinks to its content width. */
.dsh-tokenlens-chart-layout-row>.dsh-tokenlens-perf{flex:1 1 100%;min-width:0}
/* v1.30.4: drilling in must not change the card height — the TPS head gains a
   back button in hour mode, so pin that row to one line. */
.dsh-tokenlens-perf>.dsh-tokenlens-section[data-speed-section]>.dsh-tokenlens-section-head{flex-wrap:nowrap;white-space:nowrap;min-height:18px;overflow:hidden}
.dsh-tokenlens-perf>.dsh-tokenlens-section[data-speed-section]>.dsh-tokenlens-section-head>*{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-tokenlens-perf>.dsh-tokenlens-section[data-speed-section]>.dsh-tokenlens-section-head>button{flex:0 0 auto;overflow:visible}
.dsh-tokenlens-intel-readout{min-height:15px}
.dsh-tokenlens-perf>.dsh-tokenlens-section{padding:0;border:0;border-radius:0;background:none;box-shadow:none;gap:6px}
.dsh-tokenlens-perf-divider{border-top:1px dashed var(--dsw-alias-border-subtle,rgba(127,127,127,.28));margin:1px 0 0}
/* v1.24.1: one card, one hierarchy — the health card keeps the main title, the
   TPS block reads as its subsection. */
.dsh-tokenlens-perf>[data-speed-section]>.dsh-tokenlens-section-head .dsh-tokenlens-section-title{font-size:12px;font-weight:500}
.dsh-tokenlens-perf>[data-intel]>.dsh-tokenlens-section-head .dsh-tokenlens-section-title{font-size:13px}
.dsh-tokenlens-providers{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:8px;align-items:start}
.dsh-tokenlens-providers>*{min-width:0}
@media (max-width:680px){.dsh-tokenlens-providers{grid-template-columns:minmax(0,1fr)}}
.dsh-tokenlens-details-toggle{align-self:flex-start;display:inline-flex;align-items:center;gap:4px;background:none;border:0;padding:1px 0;color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);cursor:pointer;text-decoration:underline;text-underline-offset:2px}@media (max-width:560px){.dsh-tokenlens-dialog,.dsh-tokenlens-manage-view{width:100%;box-sizing:border-box;min-width:0;overflow-x:hidden}.dsh-tokenlens-section-head{flex-wrap:wrap;row-gap:2px}.dsh-tokenlens-section-title{flex:1 1 auto;min-width:0}.dsh-tokenlens-section-meta{white-space:normal;overflow-wrap:anywhere;text-align:left}.dsh-tokenlens-toolbar{flex-wrap:wrap;justify-content:flex-start;row-gap:4px}.dsh-tokenlens-scope-row{flex-wrap:wrap;gap:4px}.dsh-tokenlens-cards,.dsh-tokenlens-card,.dsh-tokenlens-card-head,.dsh-tokenlens-card-row{min-width:0}.dsh-tokenlens-card-head{flex-wrap:wrap}.dsh-tokenlens-harness-row{flex-wrap:wrap;gap:2px 8px}.dsh-tokenlens-harness-name{min-width:0;flex:1 1 100%}.dsh-tokenlens-harness-meta{margin-left:0;white-space:normal}.dsh-tokenlens-harness-providers{padding-left:0}.dsh-tokenlens-breakdown-head,.dsh-tokenlens-breakdown-row,.dsh-tokenlens-model-row,.dsh-tokenlens-harness-provider-row,.dsh-tokenlens-row-head{flex-wrap:wrap;gap:2px 8px}.dsh-tokenlens-breakdown-value,.dsh-tokenlens-model-value,.dsh-tokenlens-harness-provider-value,.dsh-tokenlens-harness-value{white-space:normal;overflow-wrap:anywhere}.dsh-tokenlens-subtitle{margin-top:0}.dsh-tokenlens-console{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}}
.dsh-tokenlens-provider{align-items:center;flex-wrap:wrap;gap:6px 10px;display:flex;font-size:var(--dsw-alias-font-size-sm,12px);color:var(--dsw-alias-label-tertiary)}
.dsh-tokenlens-plan{border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:999px;padding:1px 8px;color:var(--dsw-alias-label-secondary)}
.dsh-tokenlens-account{color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dsh-tokenlens-rows{display:flex;flex-direction:column;gap:10px}
.dsh-tokenlens-row{display:flex;flex-direction:column;gap:4px;min-width:0}
.dsh-tokenlens-row-head{align-items:baseline;gap:8px;display:flex;justify-content:space-between}
.dsh-tokenlens-row-label{color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size,14px);line-height:1.4}
.dsh-tokenlens-percent{font-variant-numeric:tabular-nums;font-weight:600;font-size:var(--dsh-content-font-size,14px);line-height:1.4;color:var(--dsw-alias-label-primary)}
.dsh-tokenlens-percent[data-level=warning]{color:#d98a1f}
.dsh-tokenlens-percent[data-level=critical]{color:var(--dsw-alias-label-error,#d9534f)}
.dsh-tokenlens-bar{position:relative;height:6px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));overflow:hidden}
.dsh-tokenlens-bar-fill{position:absolute;inset:0 auto 0 0;min-width:2px;border-radius:999px;background:#2e9e5b;transition:width .25s ease}
.dsh-tokenlens-bar-fill[data-level=warning]{background:#d98a1f}
.dsh-tokenlens-bar-fill[data-level=critical]{background:var(--dsw-alias-label-error,#d9534f)}
.dsh-tokenlens-bar-fill[data-level=unknown]{background:var(--dsw-alias-label-tertiary);opacity:.35}
.dsh-tokenlens-chart-layout{display:flex;flex-direction:column;gap:10px;min-width:0}
.dsh-tokenlens-chart-layout-row{display:flex;flex-wrap:wrap;gap:10px;min-width:0}
.dsh-tokenlens-chart-layout-row>.dsh-tokenlens-capacity{flex:0.85 1 260px}
.dsh-tokenlens-chart-layout-row>.dsh-tokenlens-stats{flex:1.25 1 330px;min-width:0}
.dsh-tokenlens-chart-layout-row>.dsh-tokenlens-details{flex:1 1 100%;min-width:0}
/* v1.7.1: the TPS trend is a full-width row, exactly like the details card. */
.dsh-tokenlens-chart-layout-row>.dsh-tokenlens-section[data-speed-section]{flex:1 1 100%;min-width:0}
.dsh-tokenlens-speed-svg{display:block;width:100%;height:96px;overflow:visible}
/* v1.7.2: Y axis + hover readout for the TPS curve. */
.dsh-tokenlens-speed-body{display:flex;gap:6px;align-items:stretch;min-width:0}
/* v1.7.10: the axis labels are absolutely positioned against the plotted points. */
.dsh-tokenlens-speed-yaxis{position:relative;display:block;min-width:26px;color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:1;font-variant-numeric:tabular-nums;flex:0 0 auto}
.dsh-tokenlens-speed-ytick{position:absolute;right:0;transform:translateY(-50%);max-width:100%}
.dsh-tokenlens-speed-plot{position:relative;flex:1 1 auto;min-width:0}
.dsh-tokenlens-speed-dot{position:absolute;width:6px;height:6px;margin:-3px 0 0 -3px;border-radius:50%;background:#2e9e5b;box-shadow:0 0 0 2px var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.35));pointer-events:none}
/* v1.7.7: the daily curve is clickable (drills into that day's hours). */
.dsh-tokenlens-speed-svg[data-speed-mode=day] rect[data-speed-day]{cursor:pointer}
.dsh-tokenlens-link-button{border:0;background:none;padding:0 0 0 6px;color:var(--dsw-alias-label-secondary,currentColor);font:inherit;font-size:11px;line-height:inherit;text-decoration:underline;cursor:pointer}
.dsh-tokenlens-link-button:hover,.dsh-tokenlens-link-button:focus-visible{color:var(--dsw-alias-label-primary,currentColor)}
.dsh-tokenlens-speed-axis{position:relative;height:13px;color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:1.2;font-variant-numeric:tabular-nums;min-width:0}
.dsh-tokenlens-speed-axis>span{position:absolute;top:0;transform:translateX(-50%);white-space:nowrap}
/* v1.7.12: hourly TPS reuses the token chart's bar markup; the fill encodes how
   many steps built the bar (a 1-step rate is noise, not a fact). */
.dsh-tokenlens-chart-bar-wrap[data-sample-tier=mid] .dsh-tokenlens-chart-bar{opacity:.55}
.dsh-tokenlens-chart-bar-wrap[data-sample-tier=low] .dsh-tokenlens-chart-bar{opacity:.3;outline:1px dashed rgba(46,158,91,.75);outline-offset:1px}
/* v1.7.13: the TPS hour chart packs 24 slots into a shorter card; widen the bars by
   collapsing the inter-bar gap and dropping the 24px cap, so the plot reads as a
   histogram rather than 24 thin spikes. */
.dsh-tokenlens-speed-hourly .dsh-tokenlens-chart-bars{gap:1px;padding:2px 0 0}
.dsh-tokenlens-speed-hourly .dsh-tokenlens-chart-bar{max-width:none;border-radius:1px 1px 0 0}
.dsh-tokenlens-speed-legend{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;justify-content:flex-end;color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:1.4;margin-top:-2px}
.dsh-tokenlens-speed-legend-title{opacity:.85}
.dsh-tokenlens-speed-legend-item{display:inline-flex;align-items:center;gap:3px;white-space:nowrap}
.dsh-tokenlens-speed-legend-swatch{display:inline-block;width:8px;height:8px;border-radius:2px;background:#2e9e5b}
.dsh-tokenlens-speed-legend-swatch[data-sample-tier=mid]{background:rgba(46,158,91,.5)}
.dsh-tokenlens-speed-legend-swatch[data-sample-tier=low]{background:rgba(46,158,91,.14);border:1px dashed #2e9e5b;box-sizing:border-box}
.dsh-tokenlens-speed-axis>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* v1.8.0: the model health card (passive signals; its own full-width row). */
.dsh-tokenlens-chart-layout-row>.dsh-tokenlens-section[data-intel-level]{flex:1 1 100%;min-width:0}
.dsh-tokenlens-intel-baseline{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;white-space:normal;overflow-wrap:anywhere;text-align:right;min-width:0}
.dsh-tokenlens-intel-baseline[data-intel-baseline=none]{opacity:.8}
.dsh-tokenlens-intel-summary{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 10px;min-width:0}
.dsh-tokenlens-intel-score{display:inline-flex;align-items:baseline;gap:1px;color:var(--dsw-alias-label-primary,currentColor);font-variant-numeric:tabular-nums}
.dsh-tokenlens-intel-score-value{font-size:22px;font-weight:600;line-height:1.1}
.dsh-tokenlens-intel-score-tag{font-size:9px;line-height:1;padding:2px 5px;border-radius:999px;color:var(--dsw-alias-label-tertiary);border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));white-space:nowrap;align-self:center;margin-left:4px}
.dsh-tokenlens-intel-score-unit{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dsh-tokenlens-intel-score-tag{font-size:9px;line-height:1;padding:2px 5px;border-radius:999px;color:var(--dsw-alias-label-tertiary);border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));white-space:nowrap;align-self:center;margin-left:4px}
.dsh-tokenlens-intel-meta{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;min-width:0}
.dsh-tokenlens-intel-level{border:1px solid currentColor;border-radius:999px;padding:0 6px;font-size:10px;line-height:16px;white-space:nowrap}
.dsh-tokenlens-intel-level.is-normal{color:#2e9e5b}
.dsh-tokenlens-intel-level.is-watch{color:#c98a1b}
.dsh-tokenlens-intel-level.is-low{color:#d05545}
.dsh-tokenlens-intel-level.is-insufficient{opacity:.75}
.dsh-tokenlens-intel-aa{border:1px dashed currentColor;border-radius:999px;padding:0 6px;font-size:10px;line-height:16px;white-space:nowrap;opacity:.8}
/* v1.15.2: health and probe are two baseline-aligned groups; a 1px divider
   separates them and each group keeps its own verdict/trend inside. */
.dsh-tokenlens-intel-group{display:inline-flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;min-width:0}
.dsh-tokenlens-intel-group-probe{padding-left:10px;margin-left:2px;border-left:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24))}
/* v1.16.1: the AA block after the probe, the health delta pill, and the label. */
.dsh-tokenlens-intel-group-aa{padding-left:10px;margin-left:2px;border-left:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24))}
.dsh-tokenlens-intel-score-label{align-self:center;margin-right:3px;font-size:11px;line-height:1;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dsh-tokenlens-intel-asof{align-self:center;margin-left:4px;font-size:11px;line-height:1;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
/* v1.25.0: the overlaid TPS scale on the right edge, plus its legend swatch. */
.dsh-tokenlens-intel-tpsaxis{position:absolute;top:0;right:0;width:22px;pointer-events:none;color:#56b4e9;font-size:9px;line-height:1;font-variant-numeric:tabular-nums}
.dsh-tokenlens-intel-tpsaxis>span{position:absolute;right:0;transform:translateY(-50%);opacity:.9}
.dsh-tokenlens-intel-legend-swatch[data-kind=tps]{background:#56b4e9}
/* v1.25.0 (plan A): the old TPS plot is hidden; only its meta row stays. */
/* v1.28.1: hide EVERYTHING in the TPS block except its head (title + averages) —
   the old rule only caught the daily plot, so the hourly TPS chart still showed
   up as a second bar chart under the merged curve. */
.dsh-tokenlens-perf>.dsh-tokenlens-section[data-speed-section]>:not(.dsh-tokenlens-section-head){display:none}
.dsh-tokenlens-intel-delta{font-size:12px;line-height:18px;border-radius:999px;padding:0 7px;white-space:nowrap;font-variant-numeric:tabular-nums;cursor:help}
.dsh-tokenlens-intel-delta.is-down{color:#d05545;background:rgba(208,85,69,.12)}
.dsh-tokenlens-intel-delta.is-up{color:#2e9e5b;background:rgba(46,158,91,.12)}
.dsh-tokenlens-intel-delta.is-same,.dsh-tokenlens-intel-delta.is-none{color:var(--dsw-alias-label-tertiary);background:rgba(127,127,127,.12)}
.dsh-tokenlens-intel-bubble{z-index:3;pointer-events:none;max-width:calc(100% - 8px)}
.dsh-tokenlens-intel-bar{opacity:.95}
.dsh-tokenlens-intel-back{margin-left:8px;padding:0 6px;font-size:11px;line-height:18px;border-radius:4px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.4));background:transparent;color:inherit;cursor:pointer}
.dsh-tokenlens-intel-back:hover{background:rgba(127,127,127,.12)}
.dsh-tokenlens-intel-delta,.dsh-tokenlens-intel-days{white-space:nowrap}
.dsh-tokenlens-intel-models{display:flex;flex-wrap:wrap;align-items:center;gap:4px;min-width:0}
.dsh-tokenlens-intel-models-label{color:var(--dsw-alias-label-tertiary);font-size:10px;margin-right:2px}
.dsh-tokenlens-intel-model{border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));background:none;color:var(--dsw-alias-label-secondary,currentColor);border-radius:999px;padding:1px 8px;font:inherit;font-size:11px;line-height:16px;cursor:pointer;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-tokenlens-intel-model.is-active{border-color:currentColor;color:var(--dsw-alias-label-primary,currentColor);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}
.dsh-tokenlens-intel-plot{display:flex;flex-direction:column;gap:2px;min-width:0}
.dsh-tokenlens-intel-readout{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;min-height:15px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
/* v1.14.0: the health plot shares the TPS card's frame (Y axis + date row), so
   the two plot areas are identical and dates line up vertically. */
.dsh-tokenlens-intel-body{display:flex;gap:6px;align-items:stretch;min-width:0}
/* v1.26.2: reserve a column on the right for the TPS scale so the violet probe
   tick (and the last data point) never sits on top of its labels. */
.dsh-tokenlens-intel-plotarea{flex:1 1 auto;min-width:0;position:relative;padding-right:22px}
.dsh-tokenlens-intel-axis{margin-top:1px}
/* v1.15.3: title + 「?」 help, and section blocks in the settings tab. */
.dsh-tokenlens-intel-title-wrap{display:inline-flex;align-items:center;gap:5px;min-width:0}
.dsh-tokenlens-intel-help{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border-radius:50%;border:1px solid currentColor;font-size:10px;line-height:1;color:var(--dsw-alias-label-tertiary);cursor:help;opacity:.8;flex:0 0 auto}
/* v1.16.2: the verdict is a full-size statement after the AA block. */
.dsh-tokenlens-intel-verdict-wrap{display:inline-flex;align-items:baseline;gap:6px;padding-left:10px;margin-left:2px;border-left:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));cursor:help;min-width:0}
.dsh-tokenlens-intel-verdict-value{font-size:22px;line-height:1.1;font-weight:600;white-space:nowrap}
.dsh-tokenlens-intel-verdict-value.is-normal{color:#2e9e5b}
.dsh-tokenlens-intel-verdict-value.is-watch,.dsh-tokenlens-intel-verdict-value.is-behavior{color:#c98a1b}
.dsh-tokenlens-intel-verdict-value.is-capability,.dsh-tokenlens-intel-verdict-value.is-both,.dsh-tokenlens-intel-verdict-value.is-low{color:#d05545}
.dsh-tokenlens-intel-verdict-value.is-unknown{color:var(--dsw-alias-label-tertiary)}
.dsh-tokenlens-intel-section{display:flex;flex-direction:column;gap:6px;min-width:0;padding-top:6px;border-top:1px dashed var(--dsw-alias-border-subtle,rgba(127,127,127,.24))}
.dsh-tokenlens-intel-section:first-child{border-top:0;padding-top:0}
.dsh-tokenlens-intel-section-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:4px 10px;min-width:0}
.dsh-tokenlens-intel-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;min-width:0}
.dsh-tokenlens-field-hint{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary);margin-top:2px}
@media (max-width:560px){.dsh-tokenlens-intel-grid{grid-template-columns:1fr}}
.dsh-tokenlens-intel-svg{display:block;width:100%;height:156px;color:#2e9e5b;overflow:visible}
/* v1.20.9: hourly bars reuse the TPS card's flex-bar layout verbatim. */
.dsh-tokenlens-intel-bars{display:flex;align-items:flex-end;gap:2px;box-sizing:border-box;height:160px;min-width:0;padding:2px 1px 0;border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));position:relative;z-index:1;overflow:hidden}
.dsh-tokenlens-intel-slot{flex:1 1 0;min-width:0;height:100%;display:flex;align-items:flex-end;justify-content:center;cursor:pointer}
/* v1.21.1: HTML bars have no SVG color to inherit, so colour them by level
   explicitly (the SVG view keeps using currentColor). */
.dsh-tokenlens-intel-bar-fill{width:100%;background:#2e9e5b;border-radius:2px 2px 0 0;opacity:.95}
.dsh-tokenlens-intel[data-intel-level=watch] .dsh-tokenlens-intel-bar-fill{background:#c98a1b}
.dsh-tokenlens-intel[data-intel-level=low] .dsh-tokenlens-intel-bar-fill{background:#d05545}
/* v1.21.3: the bars carry z-index 1 (TPS layout), so the overlay needs 2 or the
   violet probe line/tick hides behind every bar it crosses. */
.dsh-tokenlens-intel-overlay{position:absolute;left:0;top:0;width:100%;height:160px;pointer-events:none;z-index:2}
/* v1.30.4: the curve hue is FIXED per series (colour is identity, not a status
   light) — the level already shows on the score chip. Keeps the three lines
   distinguishable for red-green colour blindness. */
.dsh-tokenlens-intel-signals{display:flex;flex-wrap:wrap;gap:4px 14px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.45;min-width:0}
.dsh-tokenlens-intel-signal{display:inline-flex;align-items:baseline;gap:4px;min-width:0;white-space:nowrap}
.dsh-tokenlens-intel-signal-label{opacity:.85}
.dsh-tokenlens-intel-signal-value{color:var(--dsw-alias-label-secondary,currentColor);font-variant-numeric:tabular-nums}
.dsh-tokenlens-intel-signal-base{opacity:.75;font-variant-numeric:tabular-nums}
.dsh-tokenlens-intel-hint{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.45}
/* v1.9.0: the canary probe row. */
.dsh-tokenlens-intel-probe{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;min-width:0;border-top:1px dashed var(--dsw-alias-border-subtle,rgba(127,127,127,.24));padding-top:6px;margin-top:2px}
.dsh-tokenlens-intel-probe-title{color:var(--dsw-alias-label-secondary,currentColor);font-size:11px;font-weight:600;white-space:nowrap}
/* v1.31.0: the zero-cost channel fingerprint row + spot-check panel. */
/* v1.31.2: the official comparison row. */
.dsh-tokenlens-intel-official{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary);border-top:1px dashed var(--dsw-alias-border-subtle,rgba(127,127,127,.24));padding-top:6px;margin-top:2px}
.dsh-tokenlens-intel-official-label{color:var(--dsw-alias-label-tertiary)}
.dsh-tokenlens-intel-official-dot{width:6px;height:6px;border-radius:50%;background:#7a7a7a;flex:0 0 auto}
.dsh-tokenlens-intel-official[data-intel-official=match] .dsh-tokenlens-intel-official-dot{background:#2e9e5b}
.dsh-tokenlens-intel-official[data-intel-official=suspect] .dsh-tokenlens-intel-official-dot{background:#d05545}
.dsh-tokenlens-intel-official[data-intel-official=soft] .dsh-tokenlens-intel-official-dot{background:#c98a1b}
.dsh-tokenlens-intel-official-state.is-match{color:#2e9e5b}
.dsh-tokenlens-intel-official-state.is-soft{color:#c98a1b}
.dsh-tokenlens-intel-official-state.is-suspect{color:#d05545}
.dsh-tokenlens-intel-official-meta{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsh-tokenlens-intel-fp{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary);border-top:1px dashed var(--dsw-alias-border-subtle,rgba(127,127,127,.24));padding-top:6px;margin-top:2px}
.dsh-tokenlens-intel-fp-label{color:var(--dsw-alias-label-tertiary)}
.dsh-tokenlens-intel-fp-dot{width:6px;height:6px;border-radius:50%;background:#7a7a7a;flex:0 0 auto}
.dsh-tokenlens-intel-fp[data-intel-fingerprint=match] .dsh-tokenlens-intel-fp-dot{background:#2e9e5b}
.dsh-tokenlens-intel-fp[data-intel-fingerprint=drift] .dsh-tokenlens-intel-fp-dot{background:#d05545}
.dsh-tokenlens-intel-fp-state.is-match{color:#2e9e5b}
.dsh-tokenlens-intel-fp-state.is-drift{color:#d05545}
.dsh-tokenlens-intel-fp-state.is-unknown{color:var(--dsw-alias-label-tertiary)}
.dsh-tokenlens-intel-fp-meta{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsh-tokenlens-intel-fp-wrap{display:flex;flex-direction:column;gap:6px}
.dsh-tokenlens-intel-fp-detail{font-size:10px;line-height:1.5;color:#d05545;overflow-wrap:anywhere}
.dsh-tokenlens-intel-fp-spot{display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:8px;padding:8px;min-width:0}
.dsh-tokenlens-intel-fp-spot-title{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dsh-tokenlens-intel-fp-item{display:flex;flex-direction:column;gap:4px;min-width:0}
.dsh-tokenlens-intel-fp-item-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-secondary,currentColor)}
.dsh-tokenlens-intel-fp-prompt{max-height:120px;overflow:auto;white-space:pre-wrap;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:10px;line-height:1.5;background:rgba(127,127,127,.08);border-radius:4px;padding:6px;margin:0}
.dsh-tokenlens-intel-probe-rotation{font-size:10px;line-height:1.4;color:var(--dsw-alias-label-tertiary);white-space:nowrap;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:999px;padding:0 6px}
.dsh-tokenlens-intel-probe-score{color:var(--dsw-alias-label-secondary,currentColor);font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap}
.dsh-tokenlens-intel-probe-records{color:var(--dsw-alias-label-tertiary);font-size:10px;white-space:nowrap}
.dsh-tokenlens-intel-probe .dsh-tokenlens-link-button{padding:0;font-size:11px}
.dsh-tokenlens-intel-spark{width:96px;height:14px;flex:0 0 auto;color:#e69f00;opacity:.85}
.dsh-tokenlens-intel-probe .dsh-tokenlens-intel-hint{flex:1 1 100%;min-width:0}
.dsh-tokenlens-intel-probe-delta{font-size:12px;line-height:18px;border-radius:999px;padding:0 7px;white-space:nowrap;font-variant-numeric:tabular-nums}
.dsh-tokenlens-intel-probe-delta.is-down{color:#d05545;background:rgba(208,85,69,.12)}
.dsh-tokenlens-intel-probe-delta.is-up{color:#2e9e5b;background:rgba(46,158,91,.12)}
/* v1.21.2: the legend is a strip ABOVE the chart now. */
.dsh-tokenlens-intel-legend{display:flex;flex-wrap:wrap;gap:3px 12px;color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:1.4;margin:0 0 4px}
.dsh-tokenlens-intel-legend-item{display:inline-flex;align-items:center;gap:3px;white-space:nowrap}
.dsh-tokenlens-intel-legend-swatch{display:inline-block;width:8px;height:2px;border-radius:1px;background:#2e9e5b}
.dsh-tokenlens-intel-legend-swatch[data-kind=probe]{background:#e69f00;border-top:1px dashed #e69f00}
@media (max-width:680px){.dsh-tokenlens-chart-layout-row>*{flex-basis:100%!important}}
.dsh-tokenlens-details-charts{min-width:0}
/* Data-mode 明细: three FULL-WIDTH blocks stacked vertically (v0.30.0 layout). */
.dsh-tokenlens-details-columns{display:grid;grid-template-columns:minmax(0,1fr);gap:10px 14px;align-items:start;min-width:0}
.dsh-tokenlens-details-columns>.dsh-tokenlens-details-block{min-width:0}
.dsh-tokenlens-details-columns>.dsh-tokenlens-details-block+.dsh-tokenlens-details-block{border-left:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));padding-left:14px}
@media (max-width:760px){.dsh-tokenlens-details-columns{grid-template-columns:minmax(0,1fr)!important}.dsh-tokenlens-details-columns>.dsh-tokenlens-details-block+.dsh-tokenlens-details-block{border-left:0;padding-left:0;border-top:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));padding-top:10px}}
.dsh-tokenlens-details-stack{display:flex;flex-direction:column;gap:10px;min-width:0}
.dsh-tokenlens-details-block{display:flex;flex-direction:column;gap:3px;min-width:0}
.dsh-tokenlens-details-block .dsh-tokenlens-breakdown-head{margin:0;padding:0;min-width:0}
.dsh-tokenlens-details-table{width:100%;min-width:100%;table-layout:fixed;border-collapse:collapse;font-variant-numeric:tabular-nums}
.dsh-tokenlens-details-table .dsh-tokenlens-details-table-col-window{width:52px}
.dsh-tokenlens-details-table thead .dsh-tokenlens-details-table-label{color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);font-weight:400;line-height:1.5;text-align:right;padding:1px 2px;border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.18));white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-tokenlens-details-table thead .dsh-tokenlens-details-table-spacer{color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);font-weight:400;line-height:1.5;text-align:left;padding:1px 2px;border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.18));white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-tokenlens-details-table tbody tr{border-top:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.14))}
.dsh-tokenlens-details-table tbody tr:first-child{border-top:0}
.dsh-tokenlens-details-table td{padding:1px 2px;vertical-align:top;line-height:1.35}
.dsh-tokenlens-details-table td.dsh-tokenlens-details-table-name{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.3;white-space:normal;overflow-wrap:break-word;min-width:0}
.dsh-tokenlens-details-table-name-text{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:normal;overflow-wrap:break-word}
.dsh-tokenlens-details-table td.dsh-tokenlens-details-table-cell{color:var(--dsw-alias-label-secondary);font-size:10px;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-right:2px}
.dsh-tokenlens-details-table td.dsh-tokenlens-details-table-note{font-size:10px;line-height:1.45;padding:2px;overflow-wrap:anywhere;white-space:normal}
.dsh-tokenlens-details-table tr.dsh-tokenlens-harness-error-row .dsh-tokenlens-harness-hint{display:block;margin-top:1px}
.dsh-tokenlens-details-subhead{color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:1.4;padding-top:2px;border-top:1px dashed var(--dsw-alias-border-subtle,rgba(127,127,127,.24))}
.dsh-tokenlens-details-block .dsh-tokenlens-harness-hint,.dsh-tokenlens-details-block .dsh-tokenlens-unmapped-hint{font-size:10px;line-height:1.45;overflow-wrap:anywhere}
.dsh-tokenlens-details-block .dsh-tokenlens-harness-unavailable{font-size:10px;white-space:nowrap}
.dsh-tokenlens-details-charts-grid{display:flex;flex-wrap:wrap;gap:10px 18px;min-width:0;align-items:flex-start}
/* v1.7.13: the three donut charts start at the same y. The groups used to stretch
   to the tallest one, so a longer legend (or a wrapping title) pushed that group's
   ring down and the three rings stopped lining up. */
.dsh-tokenlens-donut-group>.dsh-tokenlens-breakdown-head{min-height:18px;align-items:flex-start}
.dsh-tokenlens-donut-group>.dsh-tokenlens-donut-wrap{align-items:flex-start}
/* 明细 donut share charts + ranked legends (v0.27.0). */
.dsh-tokenlens-details-charts-grid>.dsh-tokenlens-chart-group,.dsh-tokenlens-details-charts>.dsh-tokenlens-chart-group{flex:1 1 260px;min-width:0}
.dsh-tokenlens-details-charts-grid>.dsh-tokenlens-chart-group+.dsh-tokenlens-chart-group,.dsh-tokenlens-details-charts>.dsh-tokenlens-chart-group+.dsh-tokenlens-chart-group{border-left:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));padding-left:14px}
.dsh-tokenlens-details-charts .dsh-tokenlens-chart-group{margin-top:2px}
.dsh-tokenlens-details-charts{display:flex;flex-wrap:wrap;gap:6px 18px}
.dsh-tokenlens-details-charts>.dsh-tokenlens-section-head{flex:1 1 100%}
.dsh-tokenlens-chart-group{display:flex;flex-direction:column;gap:4px;min-width:0}
.dsh-tokenlens-donut-group{flex:1 1 260px}
/* v1.7.24: the two short-label columns are sized by CONTENT, not by a percentage.
   A fixed ratio cannot promise "show the full provider name": at 37% the legend
   still had ~50px for the label and "Command Code" became "Comm…". With
   flex:0 1 auto (basis = content, default min-width = min-content) each of them
   is exactly as wide as its longest entry needs, and the model column — which
   holds long ids and clamps to two lines — absorbs the rest. */
.dsh-tokenlens-details-charts-grid>.dsh-tokenlens-donut-group[data-donut-group=harness-chart]{flex:0 1 auto}
.dsh-tokenlens-details-charts-grid>.dsh-tokenlens-donut-group[data-donut-group=provider-chart]{flex:0 1 auto}
.dsh-tokenlens-details-charts-grid>.dsh-tokenlens-donut-group[data-donut-group=model-chart]{flex:1 1 0;min-width:250px}
/* v1.7.18: a GENTLE asymmetry — the harness labels are short (DSH, ZCode) and the
   model ids are long, so the harness column gives a little width to the model
   column. Kept well under v1.7.16's 0.85/1.9 split, which read as a lopsided grid;
   the provider column keeps the base width. */
.dsh-tokenlens-details-charts-grid>.dsh-tokenlens-donut-group[data-donut-group=harness-chart]{flex:0.8 1 200px}
.dsh-tokenlens-details-charts-grid>.dsh-tokenlens-donut-group[data-donut-group=model-chart]{flex:1.35 1 320px}
/* v1.7.20: the donut keeps its fixed 96px square and the legend takes whatever is
   left — flex-wrap:nowrap makes that a guarantee. The legend's old basis of 150px
   was WIDER than the space left in a ~320px column (96 ring + 10 gap), so the flex
   line overflowed and the legend dropped BELOW the ring; with basis 0 it always
   shares the row and its label ellipsizes instead. */
.dsh-tokenlens-donut-wrap{display:flex;align-items:center;gap:10px;flex-wrap:nowrap;min-width:0;max-width:100%}
.dsh-tokenlens-donut{position:relative;flex:none;width:96px;height:96px;display:flex;align-items:center;justify-content:center}
.dsh-tokenlens-donut-svg{display:block;width:96px;height:96px;overflow:visible}
.dsh-tokenlens-donut-segment{transition:stroke-width .15s ease}
.dsh-tokenlens-donut-segment:hover{stroke-width:12}
.dsh-tokenlens-donut-center{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;min-width:0}
.dsh-tokenlens-donut-total{color:var(--dsw-alias-label-primary);font-size:11px;font-weight:600;line-height:1.2;font-variant-numeric:tabular-nums;max-width:72px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:center}
.dsh-tokenlens-donut-legend{display:grid;grid-template-columns:auto minmax(0,1fr) auto auto;gap:2px 6px;align-items:start;flex:1 1 0;min-width:0;overflow:hidden}
.dsh-tokenlens-donut-legend-row{display:contents;font-size:11px;line-height:1.4}
/* v1.7.13: the dot marks the FIRST line of the label. Centring used to drop it into
   the middle of a wrapped two-line model name. */
.dsh-tokenlens-donut-dot{flex:none;width:8px;height:8px;border-radius:50%;margin-top:4px}
.dsh-tokenlens-donut-legend-label{color:var(--dsw-alias-label-secondary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:normal;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
/* v1.7.23: the harness and provider names are short words — they must stay on ONE
   line. They used to inherit the 2-line clamp plus character-level wrapping, so a
   squeezed cell broke "Command Code" into "Co / m…". The model column keeps the
   clamp: its ids are long and a second line is the useful thing there. */
.dsh-tokenlens-donut-group[data-donut-group=harness-chart] .dsh-tokenlens-donut-legend-label,
.dsh-tokenlens-donut-group[data-donut-group=provider-chart] .dsh-tokenlens-donut-legend-label{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;overflow-wrap:normal}
/* v1.7.14/15: the provider code that follows a model name, e.g. (OC). It is a
   suffix so the model stays the first thing the eye lands on; the full provider
   name lives on the row's title. */
.dsh-tokenlens-breakdown-provider{display:inline-block;margin-left:3px;font-size:10px;line-height:1.3;font-weight:600;letter-spacing:.02em;color:var(--dsw-alias-label-tertiary);white-space:nowrap;vertical-align:1px}
.dsh-tokenlens-donut-legend-percent{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap;text-align:right}
.dsh-tokenlens-donut-legend-value{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap;text-align:right}
@media (max-width:680px){.dsh-tokenlens-donut-wrap{align-items:flex-start}.dsh-tokenlens-details-charts-grid>.dsh-tokenlens-chart-group,.dsh-tokenlens-details-charts>.dsh-tokenlens-chart-group{flex-basis:100%}.dsh-tokenlens-details-charts-grid>.dsh-tokenlens-chart-group+.dsh-tokenlens-chart-group,.dsh-tokenlens-details-charts>.dsh-tokenlens-chart-group+.dsh-tokenlens-chart-group{border-left:0;padding-left:0;border-top:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));padding-top:8px}}
.dsh-tokenlens-reset-date{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;white-space:nowrap}
.dsh-tokenlens-row-foot{flex-wrap:wrap;align-items:baseline;gap:4px 10px;display:flex;color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5}
.dsh-tokenlens-status{color:#d98a1f}
.dsh-tokenlens-status[data-level=critical]{color:var(--dsw-alias-label-error,#d9534f)}
.dsh-tokenlens-balance{border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.06));padding:10px 12px;display:flex;flex-direction:column;gap:3px}
.dsh-tokenlens-balance-label{color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.4}
.dsh-tokenlens-balance-amount{color:var(--dsw-alias-label-primary);font-size:22px;font-weight:600;line-height:1.25;font-variant-numeric:tabular-nums}
.dsh-tokenlens-balance-foot{color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5;flex-wrap:wrap;gap:4px 10px;display:flex}
.dsh-tokenlens-credits{color:var(--dsw-alias-label-secondary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5;flex-wrap:wrap;gap:4px 10px;display:flex}
.dsh-tokenlens-banner{border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:var(--dsw-radius-sm);padding:8px 10px;display:flex;flex-direction:column;gap:6px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.06))}
.dsh-tokenlens-banner-title{color:var(--dsw-alias-label-error,#d9534f);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5;font-weight:600}
.dsh-tokenlens-banner-detail{color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5;overflow-wrap:anywhere}
.dsh-tokenlens-banner-hint{align-items:center;display:flex;gap:8px;flex-wrap:wrap;color:var(--dsw-alias-label-secondary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5}
.dsh-tokenlens-banner-hint-text{min-width:0;overflow-wrap:anywhere}
.dsh-tokenlens-configure-provider{flex:none}
.dsh-tokenlens-banner-actions{align-items:center;display:flex;gap:8px}
.dsh-tokenlens-meta{align-items:baseline;gap:8px;display:flex;justify-content:space-between;color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5}
.dsh-tokenlens-stale{color:#d98a1f;white-space:nowrap}
.dsh-tokenlens-loading,.dsh-tokenlens-hint{color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5}
.dsh-tokenlens-capacity-money{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dsh-tokenlens-capacity-tokens{font-size:10px;line-height:1.4;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.dsh-tokenlens-section{box-sizing:border-box;margin-top:0;padding:9px 11px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.22));border-radius:10px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.05));display:flex;flex-direction:column;gap:7px;min-width:0}
.dsh-tokenlens-section-head{align-items:center;gap:6px 8px;display:flex;justify-content:space-between;flex-wrap:wrap;min-width:0}
.dsh-tokenlens-section-title{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:1.4;flex:none;display:inline-flex;align-items:center;gap:5px}
.dsh-tokenlens-section-meta{color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.4;white-space:normal;text-align:right;min-width:0}
.dsh-tokenlens-source{white-space:normal;text-align:right;min-width:0}
.dsh-tokenlens-details{gap:8px}
.dsh-tokenlens-head-label{display:inline-flex;align-items:center;gap:5px;min-width:0}
.dsh-tokenlens-subtitle{color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5;margin-top:-4px}
.dsh-tokenlens-scope-row{display:flex;align-items:center;gap:6px;min-width:0}
.dsh-tokenlens-scope{display:inline-flex;align-items:center;gap:2px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:999px;padding:1px}
.dsh-tokenlens-scope-option{font:inherit;font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.4;padding:1px 10px;border:none;border-radius:999px;background:0 0;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.dsh-tokenlens-scope-option:hover:not(:disabled){color:var(--dsw-alias-label-secondary)}
.dsh-tokenlens-scope-option[data-active=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-tokenlens-scope-option:disabled{opacity:.45;cursor:default}
/* 数据 / 图表 segmented toggle (v0.24.0). */
.dsh-tokenlens-stats-view{display:inline-flex;align-items:center;gap:2px;margin-left:0;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:999px;padding:1px;flex:none}
.dsh-tokenlens-stats-view-option{font:inherit;font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.4;padding:1px 9px;border:none;border-radius:999px;background:0 0;color:var(--dsw-alias-label-tertiary);cursor:pointer;display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
.dsh-tokenlens-stats-view-option:hover{color:var(--dsw-alias-label-secondary)}
.dsh-tokenlens-stats-view-option[data-active=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-tokenlens-stats-view-option:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-strong,rgba(127,127,127,.5))}
/* Daily token bar chart (v0.25.0): axes, gridlines and a live pointer readout;
   pure CSS bars, no dependencies, no scrollbar. */
.dsh-tokenlens-stats-chart{flex:2 1 520px}
.dsh-tokenlens-chart{display:flex;flex-direction:column;gap:6px;min-width:0;max-width:100%}
.dsh-tokenlens-chart-body{display:flex;align-items:flex-start;gap:6px;min-width:0;max-width:100%}
.dsh-tokenlens-chart-yaxis{box-sizing:border-box;flex:none;width:58px;height:162px;padding-top:2px;display:flex;flex-direction:column;justify-content:space-between;align-items:flex-end;color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:1;font-variant-numeric:tabular-nums;overflow:hidden}
.dsh-tokenlens-chart-tick{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.dsh-tokenlens-chart-plot{position:relative;flex:1 1 auto;min-width:0;max-width:100%;display:flex;flex-direction:column;gap:2px}
.dsh-tokenlens-chart-grid{position:absolute;left:0;right:0;top:2px;height:160px;display:flex;flex-direction:column;justify-content:space-between;pointer-events:none;z-index:0}
.dsh-tokenlens-chart-gridline{height:0;border-top:1px dashed var(--dsw-alias-border-subtle,rgba(127,127,127,.2))}
.dsh-tokenlens-chart-gridline:first-child{border-top-style:solid}
.dsh-tokenlens-chart-bars{position:relative;z-index:1;box-sizing:border-box;display:flex;align-items:flex-end;gap:2px;height:160px;min-width:0;max-width:100%;padding:2px 1px 0;border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));overflow:hidden}
.dsh-tokenlens-chart-bar-wrap{flex:1 1 0;min-width:0;height:100%;display:flex;align-items:flex-end;justify-content:center;cursor:default}
.dsh-tokenlens-chart-bar{width:100%;max-width:24px;min-height:0;border-radius:2px 2px 0 0;background:#2e9e5b;transition:height .2s ease,filter .15s ease}
.dsh-tokenlens-chart-bar[data-empty=true]{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}
.dsh-tokenlens-chart-bar-wrap:hover .dsh-tokenlens-chart-bar{filter:brightness(1.18)}
.dsh-tokenlens-chart-bar-wrap[data-chart-hover=true] .dsh-tokenlens-chart-bar{background:#40c877;filter:brightness(1.12);box-shadow:0 0 0 1px rgba(64,200,119,.55)}
.dsh-tokenlens-chart-crosshair{position:absolute;top:2px;height:160px;z-index:2;pointer-events:none;border-left:1px dashed #d98a1f;opacity:.7}
/* v1.7.26: the readout may wrap instead of being ellipsized. The TPS line carries
   hour + rate + tokens ÷ seconds + first-token wait, which is wider than the plot;
   cutting it with "…" hid the very numbers the hover exists to show. It stays
   inside the plot because it is edge-anchored (see chartReadoutStyle) and capped
   at the plot width. */
.dsh-tokenlens-chart-readout{position:absolute;top:4px;z-index:3;pointer-events:none;max-width:calc(100% - 8px);white-space:normal;overflow-wrap:break-word;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.3));border-radius:6px;background:var(--dsw-alias-bg-elevated,#202124);color:var(--dsw-alias-label-primary);font-size:11px;line-height:1.4;padding:2px 6px;box-shadow:0 2px 8px rgba(0,0,0,.25);font-variant-numeric:tabular-nums}
.dsh-tokenlens-chart-xaxis{position:relative;flex:none;height:14px;min-width:0;max-width:100%;overflow:visible}
.dsh-tokenlens-chart-x-label{position:absolute;top:2px;color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:1.2;white-space:nowrap;font-variant-numeric:tabular-nums}
.dsh-tokenlens-chart-summary{display:flex;flex-wrap:wrap;gap:4px 12px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;min-width:0}
.dsh-tokenlens-chart-summary>span{font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.dsh-tokenlens-chart-empty{box-sizing:border-box;min-height:140px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;border:1px dashed var(--dsw-alias-border-subtle,rgba(127,127,127,.28));border-radius:8px;padding:10px;text-align:center;min-width:0}
.dsh-tokenlens-chart-empty-hint{opacity:.8;font-size:11px}
/* Hourly drill-down of the daily chart (v1.2.0): clickable/focusable day bars,
   a selected-day ring, and the back + title row above the hour bars. */
.dsh-tokenlens-chart-bar-wrap-clickable{cursor:pointer}
.dsh-tokenlens-chart-bar-wrap-clickable:focus-visible{outline:2px solid #2e9e5b;outline-offset:1px;border-radius:3px}
.dsh-tokenlens-chart-bar-wrap[data-chart-selected=true] .dsh-tokenlens-chart-bar{background:#1d6b3d;box-shadow:0 0 0 1px rgba(64,200,119,.9)}
.dsh-tokenlens-chart-drilldown{gap:4px}
.dsh-tokenlens-chart-drill-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.dsh-tokenlens-chart-back{font:inherit;font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.4;padding:1px 8px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:999px;background:0 0;color:var(--dsw-alias-label-tertiary);cursor:pointer;flex:none}
.dsh-tokenlens-chart-back:hover{color:var(--dsw-alias-label-secondary)}
.dsh-tokenlens-chart-back:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-strong,rgba(127,127,127,.5))}
.dsh-tokenlens-chart-drill-title{color:var(--dsw-alias-label-secondary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.4;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}
/* 明细 donut window switch (v1.2.0): one pill row under the details title. */
.dsh-tokenlens-details-window{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.dsh-tokenlens-version{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.5;text-align:right;opacity:.75;overflow-wrap:anywhere;display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap}
/* v1.7.6: the repository link sits left of the version text. */
.dsh-tokenlens-repo{display:inline-flex;align-items:center;gap:4px;color:inherit;text-decoration:none;flex:0 0 auto;border-radius:var(--dsw-radius-sm);transition:color .12s ease,opacity .12s ease}
.dsh-tokenlens-repo:hover,.dsh-tokenlens-repo:focus-visible{color:var(--dsw-alias-label-primary,currentColor);opacity:1;text-decoration:underline}
.dsh-tokenlens-version-text{flex:0 0 auto}
/* v1.7.9: the first-token wait sits beside the rate, visually secondary. */
.dsh-tokenlens-speed-ttft{margin-left:8px;opacity:.8;white-space:nowrap}
/* Update status on the plugin-version line (dialog body): wraps on narrow screens. */
.dsh-tokenlens-version-update{white-space:normal;overflow-wrap:anywhere}
.dsh-tokenlens-version .dsh-tokenlens-update-link{color:inherit;font-size:inherit;vertical-align:baseline}
.dsh-tokenlens-version .dsh-tokenlens-update-link .dsh-tokenlens-icon{margin-left:2px;vertical-align:-1px}
.dsh-tokenlens-cards{gap:6px;flex-wrap:wrap;display:flex}
.dsh-tokenlens-cards-caption{color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.4;margin-bottom:-3px}
.dsh-tokenlens-harness-breakdown{display:flex;flex-direction:column;gap:4px}
.dsh-tokenlens-harness{display:flex;flex-direction:column;gap:1px}
.dsh-tokenlens-harness-row{align-items:baseline;gap:8px;display:flex;color:var(--dsw-alias-label-secondary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5}
.dsh-tokenlens-harness-name{color:var(--dsw-alias-label-primary);font-weight:600;min-width:3.5em}
.dsh-tokenlens-harness-value{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}
.dsh-tokenlens-harness-value[data-muted=true]{color:var(--dsw-alias-label-tertiary);opacity:.7}
.dsh-tokenlens-unmapped{display:flex;flex-direction:column;gap:1px;margin-top:2px}
.dsh-tokenlens-unmapped-hint{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;opacity:.8;margin-top:1px}
.dsh-tokenlens-harness-meta{color:var(--dsw-alias-label-tertiary);margin-left:auto;white-space:nowrap}
.dsh-tokenlens-harness-unavailable{color:var(--dsw-alias-label-tertiary);font-style:italic;opacity:.7}
.dsh-tokenlens-harness-hint{color:var(--dsw-alias-label-tertiary);opacity:.75;font-size:11px;line-height:1.4;margin-left:auto;text-align:right;white-space:normal;min-width:0}
.dsh-tokenlens-harness-providers{display:flex;flex-direction:column;gap:1px;padding-left:calc(3.5em + 8px);opacity:.75}
.dsh-tokenlens-harness-provider-row{display:flex;justify-content:space-between;gap:8px;font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary)}
.dsh-tokenlens-harness-provider-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dsh-tokenlens-harness-provider-value{font-variant-numeric:tabular-nums;white-space:nowrap}
.dsh-tokenlens-card{box-sizing:border-box;flex:1 1 104px;min-width:104px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:8px;padding:7px 9px;display:flex;flex-direction:column;gap:2px}
.dsh-tokenlens-card-head{align-items:baseline;gap:6px;display:flex;justify-content:space-between;color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.4}
.dsh-tokenlens-card-total{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;font-variant-numeric:tabular-nums}
.dsh-tokenlens-card-row{gap:6px;display:flex;justify-content:space-between;color:var(--dsw-alias-label-secondary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.45}
.dsh-tokenlens-card-row-value{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsh-tokenlens-card-requests{margin-top:1px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.45}
.dsh-tokenlens-breakdown{display:flex;flex-direction:column;gap:2px}
.dsh-tokenlens-breakdown-head{align-items:baseline;gap:8px;display:flex;justify-content:space-between;color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5;margin-bottom:2px}
.dsh-tokenlens-breakdown-row{gap:8px;display:flex;justify-content:space-between;color:var(--dsw-alias-label-secondary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5}
.dsh-tokenlens-breakdown-value{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.dsh-tokenlens-models{display:flex;flex-direction:column;gap:2px}
.dsh-tokenlens-model-row{gap:8px;display:flex;justify-content:space-between;color:var(--dsw-alias-label-secondary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5}
.dsh-tokenlens-model-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--dsw-alias-font-family-mono,ui-monospace,monospace)}
.dsh-tokenlens-model-value{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.dsh-tokenlens-footer{align-items:center;gap:8px;flex-wrap:wrap;display:flex;justify-content:flex-end}
.dsh-tokenlens-console{color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);text-decoration:underline;text-underline-offset:2px;margin-right:auto;display:inline-flex;align-items:center;gap:4px}
.dsh-tokenlens-console:hover{color:var(--dsw-alias-label-secondary)}
/* Provider management page (v0.9.0). */
.dsh-tokenlens-toolbar{align-items:center;display:flex;gap:8px;justify-content:flex-end;min-width:0}
.dsh-tokenlens-toolbar-back{justify-content:flex-start}
.dsh-tokenlens-toolbar-title{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:1.4;margin-right:auto}
.dsh-tokenlens-manage,.dsh-tokenlens-back{box-sizing:border-box;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:999px;background:0 0;color:var(--dsw-alias-label-secondary);font:inherit;font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.4;padding:2px 10px;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;gap:5px}
.dsh-tokenlens-manage:hover,.dsh-tokenlens-back:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-tokenlens-manage:focus-visible,.dsh-tokenlens-back:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-strong,rgba(127,127,127,.5))}
.dsh-tokenlens-manage-view{display:flex;flex-direction:column;gap:8px;min-width:0}
.dsh-tokenlens-manage-view>.dsh-tokenlens-subtitle{margin-top:-2px}
/* Collapsed cards share one min-height, and the grid is top-aligned
   (align-items:start) instead of stretched, so opening one card's editor grows
   only that card; its neighbours keep their normal collapsed height instead of
   stretching into a tall empty row. */
.dsh-tokenlens-provider-card{box-sizing:border-box;min-height:84px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:8px;padding:8px 9px;display:flex;flex-direction:column;gap:4px;min-width:0}
.dsh-tokenlens-provider-card[data-editing=true]{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.06))}
/* Deterministic five-column header: avatar | name | kind | status | enable. Badge
   columns never wrap, so every card's status pill stays on one row. */
.dsh-tokenlens-provider-head{display:grid;grid-template-columns:auto minmax(0,1fr) auto auto auto;align-items:center;gap:4px 6px;min-width:0}
.dsh-tokenlens-provider-toggle{align-items:center;background:0 0;border:none;padding:0;color:inherit;font:inherit;display:flex;min-width:0;overflow:hidden;text-align:left;cursor:pointer}
.dsh-tokenlens-provider-toggle:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-strong,rgba(127,127,127,.5));border-radius:var(--dsw-radius-sm)}
.dsh-tokenlens-avatar{flex:none;width:22px;height:22px;border-radius:7px;display:inline-flex;align-items:center;justify-content:center;font-size:9px;font-weight:700;line-height:1;letter-spacing:.02em;color:#fff;background:#5a6472;text-transform:uppercase}
.dsh-tokenlens-provider-name{color:var(--dsw-alias-label-primary);font-weight:600;font-size:13px;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dsh-tokenlens-kind{flex:none;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:999px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;padding:0 7px;white-space:nowrap;display:inline-flex;align-items:center;gap:4px}
.dsh-tokenlens-kind[data-kind=windows]{color:#2e9e5b;border-color:rgba(46,158,91,.45)}
.dsh-tokenlens-kind[data-kind=balance]{color:#d98a1f;border-color:rgba(217,138,31,.45)}
.dsh-tokenlens-builtin{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;opacity:.75;white-space:nowrap;margin-left:auto}
/* Subscription badge (v0.23.0): short nowrap pill in the card metadata line. */
.dsh-tokenlens-subscription-badge{box-sizing:border-box;flex:none;display:inline-flex;align-items:center;white-space:nowrap;border:1px solid currentColor;border-radius:999px;padding:0 6px;font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary);opacity:.8}
.dsh-tokenlens-subscription-badge[data-kind=subscribed]{color:#2e9e5b;opacity:1}
.dsh-tokenlens-subscription-badge[data-kind=unsubscribed]{color:var(--dsw-alias-label-tertiary);opacity:.75}
.dsh-tokenlens-enabled-wrap{flex:none;align-items:center;gap:4px;display:inline-flex;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;cursor:pointer;white-space:nowrap}
.dsh-tokenlens-enabled{accent-color:var(--dsw-alias-label-primary,#333);margin:0;width:14px;height:14px;cursor:pointer}
.dsh-tokenlens-enabled-label{color:var(--dsw-alias-label-tertiary)}
.dsh-tokenlens-provider-status{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;white-space:nowrap;display:inline-flex;align-items:center;gap:4px;border:1px solid currentColor;border-radius:999px;padding:0 7px;opacity:.92}
.dsh-tokenlens-provider-status[data-state=configured],.dsh-tokenlens-provider-status[data-state=ok]{color:#2e9e5b}
.dsh-tokenlens-provider-status[data-state=error]{color:var(--dsw-alias-label-error,#d9534f)}
.dsh-tokenlens-provider-status[data-state=missing-key]{color:#d98a1f}
.dsh-tokenlens-provider-status[data-state=testing]{color:var(--dsw-alias-label-secondary)}
.dsh-tokenlens-provider-message{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.5;overflow-wrap:anywhere}
.dsh-tokenlens-provider-message[data-kind=error]{color:var(--dsw-alias-label-error,#d9534f)}
.dsh-tokenlens-provider-message[data-kind=ok]{color:#2e9e5b}
.dsh-tokenlens-editor{display:flex;flex-direction:column;gap:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));margin-top:auto}
.dsh-tokenlens-field{display:flex;flex-direction:column;gap:3px;min-width:0}
.dsh-tokenlens-field-head{align-items:flex-start;flex-direction:column;display:flex;gap:1px;justify-content:flex-start;min-width:0}
.dsh-tokenlens-field-label{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.4}
.dsh-tokenlens-field-hint{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;white-space:normal;overflow-wrap:anywhere;text-align:left;max-width:100%}
.dsh-tokenlens-field-error{color:var(--dsw-alias-label-error,#d9534f)}
.dsh-tokenlens-input{box-sizing:border-box;width:100%;min-width:0;max-width:100%;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-primary);font:inherit;font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.5;padding:3px 8px}
.dsh-tokenlens-input:disabled{opacity:.55;cursor:not-allowed}
.dsh-tokenlens-input:focus-visible{outline:none;border-color:var(--dsw-alias-border-strong,rgba(127,127,127,.6))}
.dsh-tokenlens-account-hint{color:var(--dsw-alias-label-tertiary)}
/* Every provider inherits its credentials (v0.14.0): a compact note replaces the
   removed key/Base-URL inputs. Managed providers point at their DSH route; every
   other provider gets a hint naming the route id it should be added under. */
.dsh-tokenlens-dsh-inherited{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.06));padding:5px 8px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4}
.dsh-tokenlens-dsh-inherited-text{flex:1 1 auto;min-width:0;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary)}
.dsh-tokenlens-dsh-inherited>.dsh-tokenlens-icon{flex:0 0 auto;display:block;overflow:visible;margin-top:1px}
.dsh-tokenlens-dsh-unmanaged{display:flex;align-items:flex-start;gap:6px;min-width:0;border:1px solid rgba(217,138,31,.4);border-radius:var(--dsw-radius-sm);background:rgba(217,138,31,.08);padding:5px 8px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.45}
.dsh-tokenlens-dsh-unmanaged-text{flex:1 1 auto;min-width:0;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary)}
.dsh-tokenlens-dsh-unmanaged>.dsh-tokenlens-icon{margin-top:1px;flex:none;color:#d98a1f}
.dsh-tokenlens-inline-btn{box-sizing:border-box;flex:none;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:999px;background:0 0;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:1.4;padding:2px 8px;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;gap:4px}
.dsh-tokenlens-inline-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-tokenlens-inline-btn:disabled{opacity:.45;cursor:default}
.dsh-tokenlens-inline-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-strong,rgba(127,127,127,.5))}
.dsh-tokenlens-editor-actions{align-items:center;display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end}
.dsh-tokenlens-empty{color:var(--dsw-alias-label-tertiary)}
.dsh-tokenlens-provider-store-file{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;opacity:.75;overflow-wrap:anywhere}
/* DSH-driven management page (v0.15.0): primary DSH discovery section + the
   secondary collapsed preset-adapter section. */
.dsh-tokenlens-manage-section{display:flex;flex-direction:column;gap:6px;min-width:0}
.dsh-tokenlens-dsh-route{grid-column:1/-1;display:flex;align-items:flex-start;gap:6px;min-width:0;border:1px dashed var(--dsw-alias-border-subtle,rgba(127,127,127,.3));border-radius:8px;padding:6px 9px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.45;background:transparent}
.dsh-tokenlens-dsh-route>.dsh-tokenlens-icon{margin-top:1px;flex:none;opacity:.8}
.dsh-tokenlens-dsh-route-body{display:flex;flex-direction:column;gap:1px;min-width:0}
.dsh-tokenlens-dsh-route-name{color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:600;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dsh-tokenlens-dsh-route-hint{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;overflow-wrap:anywhere}
.dsh-tokenlens-preset-section{display:flex;flex-direction:column;gap:5px;min-width:0;border-top:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.18));padding-top:7px}
.dsh-tokenlens-preset-toggle{gap:5px;flex-wrap:wrap;text-decoration:none}
.dsh-tokenlens-preset-count,.dsh-tokenlens-preset-action{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4}
.dsh-tokenlens-preset-action{text-decoration:underline;text-underline-offset:2px}
.dsh-tokenlens-preset-hint{margin-top:-1px}
/* Custom usage adapters (v0.16.0): add button, inline form card and section. */
.dsh-tokenlens-custom-hint{display:flex;align-items:flex-start;gap:6px;flex-wrap:wrap;color:var(--dsw-alias-label-tertiary);min-width:0}
.dsh-tokenlens-custom-hint-text{flex:1 1 auto;min-width:0;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary)}
.dsh-tokenlens-custom-note{flex:1 1 100%;min-width:0;overflow-wrap:anywhere;color:var(--dsw-alias-label-tertiary);font-size:11px}
.dsh-tokenlens-custom-badge{color:#d98a1f;opacity:1}
.dsh-tokenlens-custom-section{display:flex;flex-direction:column;gap:6px;min-width:0;border-top:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.18));padding-top:7px}
/* Provider-list filter tabs (v0.17.0). */
.dsh-tokenlens-filter-row{display:flex;align-items:center;min-width:0}
.dsh-tokenlens-filter-option{display:inline-flex;align-items:center;gap:4px;font-size:12px}
.dsh-tokenlens-filter-empty{display:flex;flex-direction:column;gap:2px;min-width:0}
.dsh-tokenlens-filter-empty-hint{opacity:.8;font-size:11px}
.dsh-tokenlens-builtin-section{display:flex;flex-direction:column;gap:6px;min-width:0}
/* Chip label-style selector (v0.10.0). */
.dsh-tokenlens-label-style{align-items:center;flex-wrap:wrap;gap:6px 10px;display:flex;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.06));padding:6px 10px;min-width:0}
.dsh-tokenlens-label-style-label{color:var(--dsw-alias-label-secondary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.4;white-space:nowrap;display:inline-flex;align-items:center;gap:5px}
.dsh-tokenlens-label-style .dsh-tokenlens-scope-option:disabled{opacity:.55}
/* Management section tabs + 插件设置 (v0.29.0). */
.dsh-tokenlens-manage-tabs{display:flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0;padding-bottom:4px;border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.18))}
.dsh-tokenlens-manage-tab{font:inherit;font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.4;padding:2px 10px;border:1px solid transparent;border-radius:999px;background:0 0;color:var(--dsw-alias-label-tertiary);cursor:pointer;display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
.dsh-tokenlens-manage-tab:hover{color:var(--dsw-alias-label-secondary)}
.dsh-tokenlens-manage-tab[data-active=true]{border-color:var(--dsw-alias-border-subtle,rgba(127,127,127,.24));background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.06));color:var(--dsw-alias-label-primary)}
.dsh-tokenlens-manage-tab:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-strong,rgba(127,127,127,.5))}
.dsh-tokenlens-settings{display:flex;flex-direction:column;gap:8px;min-width:0;max-width:100%}
.dsh-tokenlens-settings-row{display:grid;grid-template-columns:minmax(96px,160px) minmax(0,1fr);align-items:center;gap:6px 12px;min-width:0}
/* v1.11.0: the 「模型能力监测」 settings block. */
.dsh-tokenlens-intel-settings{display:flex;flex-direction:column;gap:6px;min-width:0;border-top:1px dashed var(--dsw-alias-border-subtle,rgba(127,127,127,.24));padding-top:8px;margin-top:2px}
.dsh-tokenlens-intel-settings .dsh-tokenlens-subtitle{display:flex;align-items:center;gap:5px;margin:0}
.dsh-tokenlens-intel-settings .dsh-tokenlens-field{display:flex;flex-direction:column;gap:3px;min-width:0}
.dsh-tokenlens-settings-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:1.4;color:var(--dsw-alias-label-secondary,currentColor);cursor:pointer;min-width:0}
.dsh-tokenlens-settings-check input{margin:0;flex:0 0 auto}
.dsh-tokenlens-settings-label{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.4;min-width:0}
.dsh-tokenlens-settings-options{display:inline-flex;flex-wrap:wrap;align-items:center;gap:2px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.24));border-radius:999px;padding:1px;width:fit-content;max-width:100%;min-width:0}
.dsh-tokenlens-settings-options .dsh-tokenlens-settings-option{display:inline-flex;align-items:center;gap:4px}
.dsh-tokenlens-settings-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px;min-width:0}
@media (max-width:560px){.dsh-tokenlens-settings-row{grid-template-columns:minmax(0,1fr)}}
/* Update check block (update UI): toggle row, privacy hint, status line + 立即检查. */
.dsh-tokenlens-update-section{display:flex;flex-direction:column;gap:6px;min-width:0;margin-top:2px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.18))}
.dsh-tokenlens-update-hint{opacity:.8;font-size:11px}
.dsh-tokenlens-update-status{align-items:center;flex-wrap:wrap;display:flex;gap:5px;min-width:0;color:var(--dsw-alias-label-secondary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.4;overflow-wrap:anywhere}
.dsh-tokenlens-update-status[data-kind=error]{color:var(--dsw-alias-label-error,#d9534f)}
.dsh-tokenlens-update-status[data-kind=available]{color:var(--dsw-alias-label-primary)}
.dsh-tokenlens-update-error-detail{opacity:.85;min-width:0;overflow-wrap:anywhere}
.dsh-tokenlens-update-retry{font:inherit;font-size:11px;line-height:inherit;padding:0;border:0;background:0 0;color:inherit;cursor:pointer;text-decoration:underline;text-underline-offset:2px}
.dsh-tokenlens-update-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;min-width:0}
.dsh-tokenlens-update-link{display:inline-flex;align-items:center;gap:4px;color:var(--dsw-alias-label-secondary);font-size:inherit;text-decoration:underline;text-underline-offset:2px;min-width:0}
.dsh-tokenlens-update-link:hover,.dsh-tokenlens-update-retry:hover{color:var(--dsw-alias-label-primary)}
.dsh-tokenlens-update-link:focus-visible,.dsh-tokenlens-update-retry:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-strong,rgba(127,127,127,.5));border-radius:2px}
.dsh-tokenlens-update-line{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px 6px;min-width:0;margin-right:auto;color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-alias-font-size-sm,12px);line-height:1.4}
.dsh-tokenlens-update-line .dsh-tokenlens-update-link{color:inherit}
.dsh-tokenlens-provider-labels{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;overflow-wrap:anywhere;display:flex;flex-wrap:wrap;align-items:flex-start;gap:4px}
.dsh-tokenlens-provider-labels .dsh-tokenlens-icon{margin-top:1px}
/* Inline icons: currentColor stroke, never a text node (keeps textOf stable). */
.dsh-tokenlens-icon{flex:none;display:block;vertical-align:0;overflow:visible;color:inherit;pointer-events:none}
.dsh-tokenlens-toolbar .dsh-tokenlens-manage{font-size:12px}
/* Responsive density: last so the compact rules win over the base ones. */
/* v1.23.2: on a short screen the charts shrink instead of pushing the last card
   out of reach (the body scrolls, this just keeps more of it visible). */
@media (max-height:900px){.dsh-tokenlens-intel-svg{height:130px}.dsh-tokenlens-intel-bars{height:120px}.dsh-tokenlens-intel-overlay{height:120px}.dsh-tokenlens-chart-bars,.dsh-tokenlens-chart-grid,.dsh-tokenlens-chart-crosshair{height:118px}.dsh-tokenlens-chart-yaxis{height:120px}.dsh-tokenlens-speed-svg{height:80px}}
@media (max-height:800px){.dsh-tokenlens-dialog{gap:6px}.dsh-tokenlens-section{padding:7px 9px;gap:6px}.dsh-tokenlens-section-head{gap:4px 6px}.dsh-tokenlens-cards{gap:5px}.dsh-tokenlens-card{padding:6px 8px}.dsh-tokenlens-card-row{line-height:1.4}.dsh-tokenlens-subtitle{font-size:11px}.dsh-tokenlens-balance{padding:8px 10px}.dsh-tokenlens-balance-amount{font-size:19px}.dsh-tokenlens-chart-bars,.dsh-tokenlens-chart-grid,.dsh-tokenlens-chart-crosshair{height:100px}.dsh-tokenlens-chart-yaxis{height:102px}.dsh-tokenlens-intel-bars,.dsh-tokenlens-intel-overlay{height:100px}.dsh-tokenlens-intel-svg{height:110px}}
@media (max-width:680px){.dsh-tokenlens-details-toggle{align-self:stretch}}
`

    /** Install the stylesheet once, keyed so a reload replaces it rather than stacking. */
    function installStyles() {
      if (
        typeof document === 'undefined' ||
        typeof document.querySelector !== 'function' ||
        typeof document.createElement !== 'function' ||
        document.head === null ||
        document.head === undefined
      ) {
        return undefined
      }
      const existing = document.querySelector(`style[data-dsh-plugin="${STYLE_ID}"]`)
      if (existing !== null) {
        // HMR re-evaluates this bundle while the <style> tag from the previous
        // generation is still in <head>; returning it unchanged kept a STALE
        // stylesheet alive (new classes/rules never loaded, old layout bugs
        // persisted until a full page reload). Always refresh its contents.
        existing.textContent = CSS
        return existing
      }
      const style = document.createElement('style')
      style.setAttribute('data-dsh-plugin', STYLE_ID)
      style.textContent = CSS
      document.head.appendChild(style)
      return style
    }

    // ---------------------------------------------------------------------
    // Shared hooks.
    // ---------------------------------------------------------------------

    /** Subscribe a component to the shared store. */
    function useUsage() {
      const [state, setState] = React.useState(store.get())
      React.useEffect(() => {
        setState(store.get())
        return store.subscribe(() => setState(store.get()))
      }, [])
      return state
    }

    /** The provider selected in this session, from the slot's `useProjection` prop. */
    function useSelectedProvider(props) {
      const useProjection = props?.useProjection
      if (typeof useProjection !== 'function') return null
      // Call the slot hook outside try/catch: swallowing a hook throw would
      // change the hook order on the next render (React error 310).
      const model = useProjection('modelSelection')
      try {
        const selection = model?.next ?? model?.lastUsed
        const provider = selection?.provider
        return typeof provider === 'string' && provider !== '' ? provider : null
      } catch {
        return null
      }
    }

    /**
     * The MODEL selected in this session (v1.7.2).
     *
     * The projection's selection is `{provider, model, reasoningEffort?}`, so the
     * same read that yields the provider also yields the model id — which is what
     * decides Command Code's per-model monthly allowance.
     */
    function useSelectedModel(props) {
      const useProjection = props?.useProjection
      if (typeof useProjection !== 'function') return null
      const model = useProjection('modelSelection')
      try {
        const selection = model?.next ?? model?.lastUsed
        const id = selection?.model
        return typeof id === 'string' && id !== '' ? id : null
      } catch {
        return null
      }
    }

    /** Keep the shared store's provider in sync with the session selection. */
    function useProviderSync(props) {
      const providerId = useSelectedProvider(props)
      const modelId = useSelectedModel(props)
      React.useEffect(() => {
        syncSelection(providerId, modelId)
      }, [providerId, modelId])
      return providerId
    }

    // ---------------------------------------------------------------------
    // The compositor dock chip.
    // ---------------------------------------------------------------------

    /**
     * Whether this state is a workspace-scoped provider (Open Design) that is
     * missing its configuration. Such a provider keeps a chip as the only entry
     * point to the guidance in the dialog (v1.3.5), because 「没有 API Key」 hides
     * the chip by protocol and would leave the user with no way in.
     */
    function needsWorkspaceConfigEntry(state) {
      if (normalizeSnapshot(state.snapshot) !== null) return false
      if (state.error === null || typeof state.error !== 'object' || state.error.code !== 'missing-key') return false
      const rawId = state.providerId !== null ? state.providerId : (state.snapshot?.provider?.id ?? null)
      return canonicalProviderId(rawId) === 'open-design'
    }

    /**
     * Whether this state is a provider the plugin has NO usage adapter for
     * (v1.6.5).
     *
     * `unsupported-provider` hides the chip by protocol, but the chip is also the
     * ONLY entry point to the local-token statistics — and those are collected
     * for every harness, adapter or not. Hiding it therefore made real data
     * unreachable: selecting e.g. `xiaomi-token-plan-cn` showed nothing at all
     * even though `usage-cache.json` held 319M tokens for it (GitHub issue #1).
     * Such a provider keeps a chip that says 仅本机统计 and opens the dialog,
     * whose stats sections do not depend on a snapshot.
     */
    function needsStatsEntry(state) {
      if (normalizeSnapshot(state.snapshot) !== null) return false
      return (
        state.error !== null && typeof state.error === 'object' && state.error.code === 'unsupported-provider'
      )
    }

    /** Whether the chip must stay silent for this state. */
    function chipHidden(state) {
      if (!isHidden(state.error)) return false
      if (needsStatsEntry(state) === true) return false
      return needsWorkspaceConfigEntry(state) !== true
    }

    /** Severity of the chip dot: worst window, balance/unknown mapped to normal. */
    function chipLevel(snapshot, state) {
      let level = 'unknown'
      if (snapshot !== null && snapshot.provider.kind === 'windows' && snapshot.windows !== null) {
        for (const id of WINDOW_ORDER) {
          const window = snapshot.windows[id]
          level = worseLevel(level, window === null ? 'unknown' : levelOf(window.percent, window.status))
        }
        if (LEVEL_RANK[level] === 0) level = 'normal'
      } else if (snapshot !== null) {
        level = 'normal'
      }
      if (state.error !== null || snapshot?.stale === true) level = worseLevel(level, 'warning')
      return level
    }

    /** The money/mixed chip body for one snapshot. */
    function chipPieces(snapshot, providerId, t) {
      const pieces = []
      const windows = snapshot?.windows ?? null
      if (snapshot !== null && snapshot.provider.kind === 'balance' && snapshot.balance !== null) {
        pieces.push(
          h(
            'span',
            { key: 'balance', className: 'dsh-tokenlens-metric dsh-tokenlens-money' },
            formatMoney(snapshot.balance.amount, snapshot.balance.currency),
          ),
        )
      } else if (snapshot !== null && snapshot.provider.kind === 'windows') {
        WINDOW_ORDER.forEach((id, index) => {
          if (index > 0) pieces.push(h('span', { key: `sep-${id}`, className: 'dsh-tokenlens-sep', 'aria-hidden': true }, '·'))
          pieces.push(
            h(
              'span',
              { key: `metric-${id}`, className: 'dsh-tokenlens-metric' },
              `${chipLabelFor(id, t)} ${formatPercent(windows?.[id]?.percent ?? null, t)}`,
            ),
          )
        })
      } else {
        pieces.push(h('span', { key: 'none', className: 'dsh-tokenlens-metric' }, t('chipNoUsage')))
      }
      return pieces
    }

    /** The chip's hover detail. */
    function chipTooltip(snapshot, providerId, t) {
      const providerLabel = providerLabelOf(snapshot, providerId) || t('title')
      if (snapshot !== null && snapshot.provider.kind === 'balance' && snapshot.balance !== null) {
        const parts = [formatMoney(snapshot.balance.amount, snapshot.balance.currency)]
        if (snapshot.balance.granted !== null && snapshot.balance.granted > 0) {
          parts.push(t('balanceGranted', { amount: formatMoney(snapshot.balance.granted, snapshot.balance.currency) }))
        }
        if (snapshot.balance.toppedUp !== null && snapshot.balance.toppedUp > 0) {
          parts.push(t('balanceToppedUp', { amount: formatMoney(snapshot.balance.toppedUp, snapshot.balance.currency) }))
        }
        return `${providerLabel} · ${parts.join(' · ')}`
      }
      if (snapshot !== null && snapshot.provider.kind === 'windows') {
        const summary = `${providerLabel} · ${windowsSummaryText(snapshot.windows, t)}`
        // A windows provider may also carry a wallet balance (OpenDesign): keep the
        // chip body unchanged and append the money to the hover detail only.
        if (snapshot.balance !== null) {
          return `${summary} · ${formatMoney(snapshot.balance.amount, snapshot.balance.currency)}`
        }
        return summary
      }
      return `${providerLabel} · ${t('chipNoUsage')}`
    }

    /** The chip when there is data. */
    function buildChip(state, t, sessionId) {
      const snapshot = normalizeSnapshot(state.snapshot)
      const brand = providerBrand(state, snapshot)
      const tooltip = chipTooltip(snapshot, state.providerId, t)
      // v1.7.1: a NATIVE title, not the platform Tooltip. On an unmaximized
      // window the Tooltip's bubble rendered at the chip's right edge, overflowed
      // the dock and produced a horizontal scrollbar on the conversation area;
      // that scrollbar shifted the layout, which re-triggered the hover and
      // flickered the whole area. A native title draws nothing in the DOM, so it
      // cannot affect layout at all. The text is unchanged.
      return h(
        'span',
        { className: 'dsh-tokenlens-anchor', 'data-composer-stat': 'tokenlens' },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-tokenlens-chip',
            title: tooltip,
            'aria-label': t('chipHint'),
            'aria-haspopup': 'dialog',
            onClick: () => openDialog(sessionId),
          },
          h('span', { className: 'dsh-tokenlens-dot', 'data-level': chipLevel(snapshot, state), 'aria-hidden': true }),
          h('span', { className: 'dsh-tokenlens-brand' }, brand),
          chipPieces(snapshot, state.providerId, t),
        ),
      )
    }

    /** The chip when the route has failed and there is no data yet. */
    function buildUnavailableChip(state, t, sessionId) {
      const brand = providerBrand(state, null)
      // A workspace-scoped provider missing its configuration reads as 「待配置」
      // instead of a read failure: nothing upstream failed, setup is incomplete.
      const needsConfig = needsWorkspaceConfigEntry(state)
      // v1.6.5: an adapter-less provider is not a failure either — the plugin
      // simply has no quota endpoint for it, while its local token statistics are
      // real. Say 「仅本机统计」 so the chip reads as an entry point, not an error.
      const statsOnly = needsStatsEntry(state)
      const label = needsConfig ? t('chipNeedsConfig') : statsOnly ? t('chipStatsOnly') : t('chipUnavailable')
      return h(
        'span',
        { className: 'dsh-tokenlens-anchor', 'data-composer-stat': 'tokenlens' },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-tokenlens-chip',
            // v1.7.1: native title, for the same reason as the normal chip — a
            // Tooltip bubble here could overflow a narrow dock and add a
            // horizontal scrollbar that made the conversation area flicker.
            title: label,
            'aria-label': label,
            'aria-haspopup': 'dialog',
            ...(needsConfig ? { 'data-needs-config': 'true' } : {}),
            ...(statsOnly ? { 'data-stats-only': 'true' } : {}),
            onClick: () => openDialog(sessionId),
          },
          h('span', { className: 'dsh-tokenlens-dot', 'data-level': statsOnly ? 'normal' : 'warning', 'aria-hidden': true }),
          h('span', { className: 'dsh-tokenlens-brand' }, brand),
          h('span', { className: 'dsh-tokenlens-metric' }, label),
        ),
      )
    }

    /** Build the chip; never throws. */
    function buildChipSafe(state, t, sessionId) {
      if (chipHidden(state)) return null
      if (normalizeSnapshot(state.snapshot) === null) {
        return state.error === null ? null : buildUnavailableChip(state, t, sessionId)
      }
      return buildChip(state, t, sessionId)
    }

    /** The composer-dock entry. */
    const UsageChip = React.memo(function UsageChip(props) {
      const state = useUsage()
      useProviderSync(props)
      const t = tOf(props)
      try {
        return buildChipSafe(state, t, props?.sessionId)
      } catch {
        // A broken chip must not take the composer down with it.
        return null
      }
    })

    // ---------------------------------------------------------------------
    // The detail dialog (session-scoped composer overlay).
    // ---------------------------------------------------------------------

    /** A 1s clock that runs only while the dialog is open. */
    function useDialogClock(active) {
      const [now, setNow] = React.useState(() => Date.now())
      React.useEffect(() => {
        if (active !== true) return undefined
        setNow(Date.now())
        const timer = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(timer)
      }, [active])
      return now
    }

    /** Whether a mounted overlay should render the dialog (the click's session owns it). */
    function dialogOwnedBy(props, state) {
      if (state.dialogSessionId === null) return true
      return typeof props?.sessionId !== 'string' || props.sessionId === state.dialogSessionId
    }

    /** One allowance-window row: label + percent, bar, reset countdown, status. */
    function buildWindowRow(id, window, state, now, t, statsRow = null, stats = null, snapshotProviderId = '') {
      const label = rowLabel(id, t)
      const level = window === null ? 'unknown' : levelOf(window.percent, window.status)
      const percentText = formatPercent(window?.percent ?? null, t)
      const remaining = window === null ? null : remainingOf(window, state.loadedAt, now)
      const resetDate = window === null ? null : resetDateOf(window, state.loadedAt, now)
      // v0.30.13: local-token consumption + estimated consumable quota. The used
      // number comes from the selected provider's local stats buckets; the quota
      // is only an estimate derived from the provider-reported percentage.
      // v1.5.2: slice from the window's OWN bounds, so a reset window starts from
      // zero instead of replaying the previous window's consumption.
      const providerId = statsRow?.providerId ?? snapshotProviderId ?? ''
      const localUsed = windowLocalUsed(stats, statsRow, providerId, window)
      const percent = window !== null && Number.isFinite(window.percent) ? window.percent : null
      const quota = percent !== null && percent > 0 && localUsed > 0 ? localUsed / (percent / 100) : null
      // v0.30.13 follow-up: the estimate is INLINE on the existing reset line
      // (`{resetText} · 已消耗 X · 预计可消耗 Y`), never its own block row, so
      // the capacity card keeps its height.
      const tokensText = `${t('capacityTokenUsed', { used: formatTokensPrecise(localUsed) })} · ${
        quota === null
          ? t('capacityTokenNoEstimate')
          : t('capacityTokenEstimate', { quota: formatTokensPrecise(quota) })
      }`
      const resetText = window === null ? '' : formatReset(remaining, t)
      const tokensSpan =
        window === null
          ? null
          : h(
              'span',
              {
                key: 'tokens',
                className: 'dsh-tokenlens-capacity-tokens',
                'data-capacity-tokens': id,
                title: t('capacityTokenEstimateHint'),
              },
              resetText === '' ? tokensText : ` · ${tokensText}`,
            )
      // v1.7.5: the provider-native money line ($used / $cap) is NOT rendered.
      // Command Code's 5-hour / weekly / monthly rows already state the percentage
      // and the local-token estimate, and the dollar figures only invited
      // comparison with the credits card. The only money left on the card is 加购.
      const upstreamStatus =
        window !== null &&
        typeof window.status === 'string' &&
        window.status !== '' &&
        window.status !== OK_STATUS &&
        window.status !== 'unknown'
          ? h('span', { className: 'dsh-tokenlens-status', 'data-level': level }, t('statusPrefix', { status: window.status }))
          : null
      return h(
        'div',
        { key: id, className: 'dsh-tokenlens-row', 'data-window': id },
        h(
          'div',
          { className: 'dsh-tokenlens-row-head' },
          h('span', { className: 'dsh-tokenlens-row-label' }, label),
          h('span', { className: 'dsh-tokenlens-percent', 'data-level': level }, percentText),
          // Fallback when no reset text exists: same row as the percent content.
          resetText === '' ? tokensSpan : null,
        ),
        h(
          'div',
          {
            className: 'dsh-tokenlens-bar',
            role: 'progressbar',
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-valuenow': window !== null && Number.isFinite(window.percent) ? window.percent : undefined,
            'aria-label': t('barLabel', { window: label, percent: percentText }),
          },
          h('span', {
            className: 'dsh-tokenlens-bar-fill',
            'data-level': level,
            style: { width: `${barWidth(window?.percent ?? null)}%` },
          }),
        ),
        h(
          'div',
          { className: 'dsh-tokenlens-row-foot' },
          resetText === '' ? null : h('span', { className: 'dsh-tokenlens-reset' }, resetText),
          resetDate === null ? null : h('span', { className: 'dsh-tokenlens-reset-date', title: resetDate }, resetDate),
          resetText === '' ? null : tokensSpan,
          upstreamStatus,
        ),
      )
    }

    /**
     * The wallet-balance row of a windows provider (OpenDesign).
     *
     * Some providers report allowance windows AND an independent account balance:
     * a `windows` snapshot may therefore carry a non-null `balance`. The row reuses
     * the window row's label/value layout so it reads as part of the same card, and
     * the shared narrow-screen wrapping of `.dsh-tokenlens-row-head` keeps it in view.
     */
    function buildCapacityBalanceRow(balance, t) {
      if (balance === null) return null
      return h(
        'div',
        { key: 'balance', className: 'dsh-tokenlens-row', 'data-capacity-balance': 'true' },
        h(
          'div',
          { className: 'dsh-tokenlens-row-head' },
          h('span', { className: 'dsh-tokenlens-row-label' }, t('balanceLabel')),
          h(
            'span',
            { className: 'dsh-tokenlens-percent dsh-tokenlens-capacity-money' },
            formatMoney(balance.amount, balance.currency),
          ),
        ),
      )
    }

    /**
     * The open-design period estimate row (v1.5.0, priced in v1.6.0).
     *
     * Open Design has no period-usage endpoint, so this is the Host's local
     * accumulation of the observed windows. The dollar figure is the DOCUMENTED
     * LIST-PRICE value of the tokens consumed this period, which makes it
     * comparable with the published caps — that is what "can I use $120?" turns
     * on. The denominator is the cap those model multipliers entitle the account
     * to (0.5x models unlock the full $120; 1x unlocks $60).
     */
    function buildDesignPlanRow(designPlan, t) {
      if (designPlan === null) return null
      const parts = []
      const hasUsd = designPlan.estimatedUsd !== null
      if (hasUsd) {
        // "$27.31 / $120" — the numerator is documented list-price usage, the
        // denominator the documented cap for this model mix.
        const value =
          designPlan.monthlyCapUsd !== null
            ? `${formatMoney(designPlan.estimatedUsd, 'USD')} / ${formatMoney(designPlan.monthlyCapUsd, 'USD')}`
            : formatMoney(designPlan.estimatedUsd, 'USD')
        parts.push(
          h('span', { key: 'usd', className: 'dsh-tokenlens-percent dsh-tokenlens-capacity-money' }, value),
        )
        if (designPlan.capPercent !== null) {
          parts.push(
            h(
              'span',
              { key: 'cap', className: 'dsh-tokenlens-percent', 'data-level': levelOf(designPlan.capPercent, 'ok') },
              formatPercent(designPlan.capPercent, t),
            ),
          )
        }
      } else {
        parts.push(
          h(
            'span',
            { key: 'credits', className: 'dsh-tokenlens-percent dsh-tokenlens-capacity-money' },
            formatTokensPrecise(designPlan.usedCredits),
          ),
        )
      }
      const notes = []
      // Say WHICH multiplier set the cap, since that is why the ceiling is not
      // always $120 (the pricing table: 0.5x→$120, 1x→$60, 2x→$30, 4x→$15).
      if (designPlan.multiplier !== null) {
        notes.push(t('designPlanMultiplier', { multiplier: designPlan.multiplier }))
      }
      // v1.6.4: when the wallet-inclusive local estimate is HIGHER than the
      // Design-Plan figure, the difference was paid from the account balance and
      // must not be presented as Design Plan consumption.
      if (designPlan.localPricedUsd !== null && designPlan.estimatedUsd !== null) {
        const walletShare = designPlan.localPricedUsd - designPlan.estimatedUsd
        if (walletShare > 0.005) {
          notes.push(t('designPlanWalletShare', { amount: formatMoney(walletShare, 'USD') }))
        }
      }
      // v1.6.2: a model without a documented price makes the figure a lower bound.
      // Say it rather than letting the number read as complete.
      if (designPlan.partial === true) notes.push(t('designPlanPartialPricing'))
      if (designPlan.complete === true) notes.push(t('designPlanComplete'))
      else if (designPlan.windows > 0) notes.push(t('designPlanPartial', { count: designPlan.windows }))
      return h(
        'div',
        {
          key: 'design-plan',
          className: 'dsh-tokenlens-row',
          'data-capacity-designplan': 'true',
          title: t('designPlanHint'),
        },
        h(
          'div',
          { className: 'dsh-tokenlens-row-head' },
          h('span', { className: 'dsh-tokenlens-row-label' }, t('designPlanLabel')),
          parts,
        ),
        notes.length > 0
          ? h(
              'div',
              { className: 'dsh-tokenlens-capacity-tokens', 'data-kind': designPlan.complete === true ? 'complete' : 'partial' },
              notes.join(' · '),
            )
          : null,
      )
    }

    /**
     * The plan/model header line, or null when nothing is known.
     *
     * v1.7.16: the account name is no longer shown here — the card is about the
     * plan and the model in use, and the account added a third item that pushed
     * the line into wrapping. It stays on the wire for diagnostics.
     */
    function buildProviderHeader(snapshot, t, modelId) {
      if (snapshot === null) return null
      const parts = []
      const plan = snapshot.plan
      if (plan !== null && plan.label !== '') {
        parts.push(h('span', { key: 'plan', className: 'dsh-tokenlens-plan' }, t('planPrefix', { plan: plan.label })))
      }
      const model = typeof modelId === 'string' ? modelId.trim() : ''
      if (model !== '') {
        parts.push(
          h(
            'span',
            { key: 'model', className: 'dsh-tokenlens-model', 'data-current-model': model, title: model },
            t('modelPrefix', { model }),
          ),
        )
      }
      // A provider that reports NEITHER a plan nor a model still gets its account
      // as the only identifier (balance providers such as DeepSeek).
      if (parts.length === 0) {
        const account = snapshot.account
        const name =
          account === null
            ? ''
            : account.userName !== ''
              ? account.userName
              : account.name
        if (name !== '') {
          parts.push(
            h('span', { key: 'account', className: 'dsh-tokenlens-account' }, t('accountPrefix', { name })),
          )
        }
      }
      if (parts.length === 0) return null
      return h('div', { key: 'provider', className: 'dsh-tokenlens-provider' }, parts)
    }

    /** The account-balance card for balance providers. */
    function buildBalanceCard(snapshot, t) {
      const balance = snapshot.balance
      if (balance === null) return null
      const feet = []
      if (balance.granted !== null && balance.granted > 0) {
        feet.push(
          h('span', { key: 'granted' }, t('balanceGranted', { amount: formatMoney(balance.granted, balance.currency) })),
        )
      }
      if (balance.toppedUp !== null && balance.toppedUp > 0) {
        feet.push(
          h('span', { key: 'topped' }, t('balanceToppedUp', { amount: formatMoney(balance.toppedUp, balance.currency) })),
        )
      }
      if (balance.wallets.length > 0) {
        const amounts = balance.wallets.map((wallet) => formatMoney(wallet.amount, wallet.currency)).join(' · ')
        feet.push(h('span', { key: 'wallets' }, t('balanceWallets', { amounts })))
      }
      if (balance.bonus.length > 0) {
        const amounts = balance.bonus.map((wallet) => formatMoney(wallet.amount, wallet.currency)).join(' · ')
        feet.push(h('span', { key: 'bonus' }, t('balanceBonus', { amounts })))
      }
      return h(
        'div',
        { key: 'balance', className: 'dsh-tokenlens-balance' },
        h('div', { className: 'dsh-tokenlens-balance-label' }, t('balanceLabel')),
        h('div', { className: 'dsh-tokenlens-balance-amount' }, formatMoney(balance.amount, balance.currency)),
        feet.length === 0 ? null : h('div', { className: 'dsh-tokenlens-balance-foot' }, feet),
      )
    }

    /** The Command Code credits line (v1.7.4: the purchased amount only). */
    function buildCreditsLine(snapshot, t) {
      const credits = snapshot.credits
      if (credits === null) return null
      const parts = []
      // v1.7.4: 「剩余」 and 「本月额度」 were dropped on request — the remaining
      // credits already appear nowhere else useful, and the granted/allowance
      // pair invited confusion with the monthly percentage (which the provider
      // measures against its own pool). Only the purchased amount is kept.
      if (credits.purchased !== null) {
        parts.push(
          h('span', { key: 'purchased' }, t('creditsPurchased', { amount: formatMoney(credits.purchased, 'USD') })),
        )
      }
      if (parts.length === 0) return null
      return h('div', { key: 'credits', className: 'dsh-tokenlens-credits' }, parts)
    }

    /** The error banner, with a retry button unless the Host says it cannot help. */
    function buildErrorBanner(error, t, onRetry, key, extraChildren) {
      const localized = describeError(error, t)
      const detail = typeof error?.message === 'string' ? error.message.trim() : ''
      const showDetail = detail !== '' && detail !== localized
      const actions = []
      if (error.retryable !== false) {
        actions.push(
          h(Button, { key: 'retry', variant: 'outline', className: 'dsh-tokenlens-retry', onClick: onRetry }, t('retry')),
        )
      }
      const extras = Array.isArray(extraChildren) ? extraChildren.filter((child) => child !== null && child !== undefined) : []
      return h(
        'div',
        { key: key ?? 'error', className: 'dsh-tokenlens-banner', 'data-kind': 'error', role: 'alert' },
        h('div', { className: 'dsh-tokenlens-banner-title' }, localized),
        showDetail ? h('div', { className: 'dsh-tokenlens-banner-detail' }, detail) : null,
        extras.length > 0 ? h('div', { className: 'dsh-tokenlens-banner-hint' }, extras) : null,
        actions.length > 0 ? h('div', { className: 'dsh-tokenlens-banner-actions' }, actions) : null,
      )
    }

    /**
     * The extra guidance a workspace-scoped provider (Open Design) gets when its
     * configuration is incomplete: the reason in product terms plus a jump to the
     * management page, where the workspace id and the Control Key hint live.
     */
    function buildWorkspaceConfigHint(state, error, t) {
      if (error === null || typeof error !== 'object' || error.code !== 'missing-key') return []
      const rawId = state.providerId !== null ? state.providerId : (state.snapshot?.provider?.id ?? null)
      if (canonicalProviderId(rawId) !== 'open-design') return []
      return [
        h('span', { key: 'text', className: 'dsh-tokenlens-banner-hint-text' }, t('errorOpenDesignConfig')),
        h(
          Button,
          {
            key: 'configure',
            variant: 'outline',
            className: 'dsh-tokenlens-configure-provider',
            onClick: () => openManagement(),
          },
          t('configureProvider'),
        ),
      ]
    }

    /** The usage "last updated" line plus a stale marker. */
    function buildMeta(state, snapshot, now, t) {
      if (snapshot === null) return null
      const fetchedMs = snapshot.fetchedAt !== '' ? Date.parse(snapshot.fetchedAt) : NaN
      const ageMs = Number.isFinite(fetchedMs) ? Math.max(0, now - fetchedMs) : snapshot.ageMs
      const clock = formatClock(snapshot.fetchedAt)
      let text = ''
      if (clock !== '') text = t('updatedAt', { time: clock })
      if (Number.isFinite(ageMs)) text += t('updatedAgo', { age: formatAge(ageMs, t) })
      const stale = state.error !== null || snapshot.stale === true
      return h(
        'div',
        { key: 'meta', className: 'dsh-tokenlens-meta' },
        h('span', { className: 'dsh-tokenlens-meta-text' }, text),
        stale ? h('span', { className: 'dsh-tokenlens-stale' }, t('stale')) : null,
      )
    }

    /** One time-window card of the token statistics. */
    function buildStatsCard(key, bucket, label, t) {
      const read = (field) => (bucket === null ? '—' : formatTokensPrecise(bucket[field]))
      return h(
        'div',
        { key, className: 'dsh-tokenlens-card' },
        h(
          'div',
          { className: 'dsh-tokenlens-card-head' },
          h('span', null, label),
          h('span', { className: 'dsh-tokenlens-card-total' }, read('total')),
        ),
        h(
          'div',
          { className: 'dsh-tokenlens-card-row' },
          h('span', null, t('statsInput')),
          h('span', { className: 'dsh-tokenlens-card-row-value' }, read('input')),
        ),
        h(
          'div',
          { className: 'dsh-tokenlens-card-row' },
          h('span', null, t('statsOutput')),
          h('span', { className: 'dsh-tokenlens-card-row-value' }, read('output')),
        ),
        h(
          'div',
          { className: 'dsh-tokenlens-card-row' },
          h('span', null, t('statsCacheRead')),
          h('span', { className: 'dsh-tokenlens-card-row-value' }, read('cacheRead')),
        ),
        h(
          'div',
          { className: 'dsh-tokenlens-card-requests' },
          bucket === null ? '—' : t('statsRequests', { n: formatCount(bucket.messages) }),
        ),
      )
    }

    /** The stats row for the current provider (cross-harness), or null. */
    function currentProviderStatsRow(stats, providerId) {
      if (stats === null) return null
      const id = canonicalProviderId(providerId)
      if (typeof id !== 'string' || id === '') return null
      return stats.providers.find((row) => canonicalProviderId(row.providerId) === id) ?? null
    }

    /** The effective local-usage scope: provider-scoped cards by default. */
    function resolveStatsScope(state, stats) {
      if (stats === null) return 'provider'
      return state.statsScope === 'all' ? 'all' : 'provider'
    }

    /** The 当前供应商 · 全部 Harness / 全部 Harness switch of the local-usage section. */
    function buildScopeSwitch(state, stats, effective, t) {
      const option = (scope, label) =>
        h(
          'button',
          {
            key: scope,
            type: 'button',
            className: 'dsh-tokenlens-scope-option',
            'data-scope': scope,
            'data-active': effective === scope ? 'true' : 'false',
            disabled: stats === null,
            onClick: () =>
          store.set({ statsScope: scope, chartHover: null, chartDay: null, speedHover: null, hoverDay: null, intelHover: null }),
          },
          label,
        )
      return h(
        'div',
        { className: 'dsh-tokenlens-scope', role: 'group', 'aria-label': t('statsScopeLabel') },
        option('provider', t('statsTabProvider')),
        option('all', t('statsTabAll')),
      )
    }

    /** The 数据 / 图表 segmented toggle of the token section (v0.24.0). */
    function buildStatsViewToggle(state, t) {
      const active = state.statsView === 'chart' ? 'chart' : 'data'
      const option = (view, label, iconName) =>
        h(
          'button',
          {
            key: view,
            type: 'button',
            className: 'dsh-tokenlens-stats-view-option',
            'data-stats-view': view,
            'data-active': active === view ? 'true' : 'false',
            'aria-pressed': active === view ? 'true' : 'false',
            onClick: () => {
              if (active !== view) {
          store.set({ statsView: view, chartHover: null, chartDay: null, speedHover: null, hoverDay: null, intelHover: null })
        }
            },
          },
          Icon(iconName, 12),
          label,
        )
      return h(
        'div',
        {
          key: 'stats-view',
          className: 'dsh-tokenlens-stats-view',
          role: 'group',
          'aria-label': t('statsViewLabel'),
        },
        option('data', t('statsViewData'), 'list'),
        option('chart', t('statsViewChart'), 'chart'),
      )
    }

    /**
     * The daily provider ids the chart's provider scope matches (v0.24.0).
     *
     * Both the stats row id and the session-selected id are matched, in exact and
     * canonical form, so `deepseek-official` and `deepseek` find the same bucket.
     */
    function chartDailyProviderIds(ctx) {
      const wanted = []
      if (ctx.currentRow !== null && typeof ctx.currentRow.providerId === 'string' && ctx.currentRow.providerId !== '') {
        wanted.push(ctx.currentRow.providerId)
      }
      if (typeof ctx.selectedProviderId === 'string' && ctx.selectedProviderId !== '') {
        wanted.push(ctx.selectedProviderId)
      }
      return { wanted, canonicalWanted: new Set(wanted.map((id) => canonicalProviderId(id))) }
    }

    /** The daily provider bucket of one day in provider scope, or null. */
    function chartDailyProviderBucket(ctx, entry) {
      const { wanted, canonicalWanted } = chartDailyProviderIds(ctx)
      for (const [key, bucket] of Object.entries(entry.providers)) {
        if (wanted.includes(key) || canonicalWanted.has(canonicalProviderId(key))) return bucket ?? null
      }
      return null
    }

    /** The 24-hour histogram of one chart point, or null when unsupported. */
    function chartHoursOfPoint(point) {
      return point !== null && point !== undefined && Array.isArray(point.hours) && point.hours.length === 24
        ? point.hours
        : null
    }

    /** The `HH:00` label of one local hour of the drill-down chart (v1.2.0). */
    function chartHourLabel(hour) {
      return `${String(hour).padStart(2, '0')}:00`
    }

    /** Enter / Space activate a focusable chart bar (v1.2.0). */
    function isChartActivationKey(event) {
      const key = typeof event?.key === 'string' ? event.key : ''
      return key === 'Enter' || key === ' ' || key === 'Spacebar'
    }

    /**
     * Toggle the chart drill-down (v1.2.0): clicking a day charts its 0..23 hour
     * histogram; clicking the SAME day again returns to the daily trend.
     */
    function activateChartDay(day) {
      if (typeof day !== 'string' || day === '') return
      const next = store.get().chartDay === day ? null : day
      store.set({ chartDay: next, chartHover: null })
    }

    /** Leave the hourly drill-down and chart the daily trend again (v1.2.0). */
    function clearChartDay() {
      if (store.get().chartDay !== null) store.set({ chartDay: null, chartHover: null })
    }

    /**
     * The daily series of the chart (v0.24.0; v1.2.0 adds the day histograms).
     *
     * Provider scope reads the selected provider's daily bucket and limits the
     * window to the provider's effective day when it is subscription-backed
     * (fallback: the last 30 days). The all-harness scope uses the day totals of
     * the last 30 days. Every point also carries its 0..23 hour histogram
     * (`hours`, or null on old Hosts) so the chart can drill into one day.
     */
    function chartSeriesOf(ctx) {
      const stats = ctx.stats
      if (stats === null) return []
      const daily = stats.daily
      if (ctx.scope === 'all') {
        return daily.slice(-30).map((entry) => ({
          day: entry.day,
          total: entry.total?.total ?? 0,
          hours: entry.hours ?? null,
        }))
      }
      const series = daily.map((entry) => {
        const bucket = chartDailyProviderBucket(ctx, entry)
        return { day: entry.day, total: bucket?.total ?? 0, hours: bucket?.hours ?? null }
      })
      const effectiveDay = ctx.currentRow !== null ? ctx.currentRow.effectiveDay : ''
      if (ctx.subscribed && typeof effectiveDay === 'string' && effectiveDay !== '') {
        return series.filter((point) => point.day >= effectiveDay)
      }
      return series.slice(-30)
    }

    /** The 5 Y-axis ticks of the chart, max → 0, as `{ratio, value, text}`. */
    /**
     * Where a chart readout is anchored (v1.7.26).
     *
     * Centring it on its column pushed it out of the plot near the edges — the TPS
     * readout is wide enough that hovering 21:00 cut its tail off at the card
     * border. Within the outer ~18% of the plot the box is pinned to that side
     * instead, so it always stays inside.
     */
    function chartReadoutStyle(index, count) {
      const ratio = count > 0 ? (index + 0.5) / count : 0.5
      if (ratio <= 0.18) return { left: '0%' }
      if (ratio >= 0.82) return { right: '0%' }
      return { left: `${ratio * 100}%`, transform: 'translateX(-50%)' }
    }

    function chartAxisTicks(max, tickText) {
      return [1, 0.75, 0.5, 0.25, 0].map((ratio) => ({
        ratio,
        value: max * ratio,
        // v1.7.12: an injection point for charts whose unit is not tokens (tok/s).
        text: typeof tickText === 'function' ? tickText(max * ratio) : formatTokensPrecise(max * ratio),
      }))
    }

    /** The MM-DD axis label of one `YYYY-MM-DD` day (raw fallback). */
    function chartDayLabel(day) {
      const text = typeof day === 'string' ? day : ''
      return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text.slice(5) : text
    }

    /**
     * The X-axis label indices: every day for <=10 points, otherwise roughly six
     * evenly spaced labels that always include the first and the last day.
     */
    function chartXLabelIndices(count) {
      if (!Number.isFinite(count) || count <= 0) return []
      if (count <= 10) return Array.from({ length: count }, (_, index) => index)
      const step = Math.max(1, Math.ceil((count - 1) / 5))
      const indices = []
      for (let index = 0; index < count; index += step) indices.push(index)
      if (indices[indices.length - 1] !== count - 1) indices.push(count - 1)
      return indices
    }

    /**
     * The nearest bar index for a pointer event on the plot (v0.25.0), or null
     * when the event carries no usable geometry. Accepts a real DOM event
     * (`currentTarget.getBoundingClientRect()` + `clientX`) and a simplified test
     * event (`offsetX`/`clientX` + `currentTarget.clientWidth`).
     */
    function chartIndexFromEvent(event, count) {
      if (!Number.isFinite(count) || count <= 0) return null
      try {
        const target = event?.currentTarget
        const rect =
          target !== null && target !== undefined && typeof target.getBoundingClientRect === 'function'
            ? target.getBoundingClientRect()
            : null
        let width = rect !== null && Number.isFinite(rect.width) ? rect.width : null
        if (width === null || width <= 0) {
          const fallbackWidth = Number.isFinite(target?.clientWidth) ? target.clientWidth : null
          if (fallbackWidth !== null && fallbackWidth > 0) width = fallbackWidth
        }
        if (width === null || width <= 0) return null
        let offset = null
        if (rect !== null && Number.isFinite(event?.clientX) && Number.isFinite(rect.left)) {
          offset = event.clientX - rect.left
        } else if (Number.isFinite(event?.offsetX)) {
          offset = event.offsetX
        } else if (Number.isFinite(event?.clientX)) {
          offset = event.clientX
        }
        if (offset === null || !Number.isFinite(offset)) return null
        const ratio = Math.min(0.999999, Math.max(0, offset / width))
        return Math.min(count - 1, Math.floor(ratio * count))
      } catch {
        return null
      }
    }

    /** Record/clear the chart hover index without redundant store writes (v0.25.0). */
    function setChartHover(index) {
      const next = Number.isInteger(index) && index >= 0 ? index : null
      if (store.get().chartHover !== next) store.set({ chartHover: next })
    }

    /** The hovered point of the output-speed curve (v1.7.2). */
    function setSpeedHover(index) {
      const next = Number.isInteger(index) && index >= 0 ? index : null
      if (store.get().speedHover !== next) store.set({ speedHover: next })
    }

    /**
     * Hover one DAY on the shared axis (v1.13.0): the TPS card and the health
     * card both light up that day and show their own numbers for it.
     */
    /**
     * Drill the merged card into one day's hours (v1.19.0; synced to the TPS
     * layer since v1.24.1). Passing '' returns BOTH layers to the daily view.
     */
    function setIntelDay(day) {
      const next = typeof day === 'string' ? day : ''
      store.set({
        intelDay: next,
        speedDay: next === '' ? null : next,
        speedHover: null,
      })
    }

    function setHoverDay(day) {
      const next = typeof day === 'string' && day !== '' ? day : null
      const current = store.get()
      if (current.hoverDay === next && current.speedHover === null && current.intelHover === null) return
      store.set({ hoverDay: next, speedHover: null, intelHover: null })
    }

    /** Index of `day` in a day-carrying series, or null (v1.13.0). */
    function dayIndexOf(series, day) {
      if (typeof day !== 'string' || day === '' || !Array.isArray(series)) return null
      for (let index = 0; index < series.length; index += 1) {
        const entry = series[index]
        if (entry !== null && entry !== undefined && entry.day === day) return index
      }
      return null
    }

    /** Index of `day` on a plain day-string axis (gaps included), or null. */
    function axisIndexOf(axis, day) {
      if (typeof day !== 'string' || day === '' || !Array.isArray(axis)) return null
      const index = axis.indexOf(day)
      return index < 0 ? null : index
    }

    /** The hovered day of the model health curve (v1.8.0, day-shared since v1.13.0). */
    function setIntelHover(day) {
      setHoverDay(day)
    }

    /** Pick which model the health card charts (v1.8.0). */
    function selectIntelModel(key) {
      if (typeof key !== 'string' || key === '') return
      if (store.get().intelModel === key) return
      store.set({ intelModel: key, intelHover: null })
    }

    /**
     * Drill the TPS card into one day's 24 local hours (v1.7.7), or back out.
     *
     * Toggling mirrors the token chart's `activateChartDay`: clicking the already
     * active day returns to the daily trend, so no separate "back" button is
     * needed — but one is still offered in the header for discoverability.
     */
    function activateSpeedDay(day) {
      if (typeof day !== 'string' || day === '') return
      const next = store.get().speedDay === day ? null : day
      // v1.24.1: the merged card drills both layers together — picking a day on
      // the TPS chart shows the same day's hours on the health chart.
      store.set({ speedDay: next, speedHover: null, intelDay: next === null ? '' : next })
    }

    /** Leave the hourly TPS drill-down and chart the daily trend again (v1.7.7). */
    function clearSpeedDay() {
      if (store.get().speedDay !== null) store.set({ speedDay: null, speedHover: null, intelDay: '' })
    }

    /** The active today bucket of the current stats scope (v0.27.2). */
    function todayBucketOf(ctx) {
      return ctx.providerScoped ? ctx.currentRow?.today ?? null : ctx.stats?.today ?? null
    }

    /** The active second-window bucket (最近X天 or 最近30天) of the current scope. */
    function windowBucketOf(ctx) {
      const source = ctx.providerScoped ? ctx.currentRow : ctx.stats
      return typeof ctx.secondBucketOf === 'function' ? ctx.secondBucketOf(source) : null
    }

    /** The active rolling 7-day bucket of the current scope (v0.30.0). */
    function weekBucketOf(ctx) {
      return ctx.providerScoped ? ctx.currentRow?.last7Days ?? null : ctx.stats?.last7Days ?? null
    }

    /**
     * The shared pure-CSS bar plot of the chart modes (v0.25.0; v1.2.0 reuses
     * it for the hourly drill-down): Y-axis ticks, gridlines, bars, the X-axis
     * labels, the crosshair and the live pointer readout. Pure DOM, no deps.
     *
     * `spec.bar(point, index, meta)` returns the wrapper element of one bar
     * (`meta.max` / `meta.hovered` drive its height and highlight),
     * `spec.xLabel(point, index)` returns `{text, attrs}` for the X axis, and
     * `spec.readout(hovered, share)` returns the live readout text.
     */
    /**
     * The pure-CSS bar plot shared by the token charts (v0.25.0).
     *
     * v1.7.12: the hover state and the Y-axis text are now injectable, so the
     * output-speed card can reuse this exact plot (same bar geometry, grid lines,
     * labels and readout as 「本机 Token 用量」) without sharing the token chart's
     * hover index — two charts in one dialog must not highlight each other.
     */
    function buildChartPlot(state, points, spec) {
      // v1.21.0: a caller may pin the scale (`spec.max`), which the health card
      // uses to keep its fixed 0..100 score axis.
      const max = Number.isFinite(spec.max) && spec.max > 0 ? spec.max : Math.max(...points.map((point) => point.total), 1)
      const total = points.reduce((sum, point) => sum + point.total, 0)
      const hoverSource = spec.hoverIndex === undefined ? state.chartHover : spec.hoverIndex
      const hoverIndex =
        Number.isInteger(hoverSource) && hoverSource >= 0 && hoverSource < points.length ? hoverSource : null
      const hovered = hoverIndex === null ? null : points[hoverIndex]
      const hoverShare = hovered === null || total <= 0 ? 0 : Math.round((hovered.total / total) * 1000) / 10
      const setHover = typeof spec.onHover === 'function' ? spec.onHover : setChartHover
      const handleMove = (event) => {
        const index = chartIndexFromEvent(event, points.length)
        if (index !== null && (spec.skipEmptyHover !== true || points[index].total > 0)) setHover(index)
      }
      const handleLeave = () => setHover(null)
      const ticks = chartAxisTicks(max, spec.tickText)
      const gridLines = ticks.map((tick) =>
        h('div', {
          key: `grid-${tick.ratio}`,
          className: 'dsh-tokenlens-chart-gridline',
          'data-chart-gridline': String(tick.ratio),
          'aria-hidden': 'true',
        }),
      )
      const yTicks = ticks.map((tick) =>
        h(
          'span',
          {
            key: `tick-${tick.ratio}`,
            className: 'dsh-tokenlens-chart-tick',
            'data-chart-tick': String(tick.ratio),
          },
          tick.text,
        ),
      )
      const bars = points.map((point, index) => spec.bar(point, index, { max, hovered: index === hoverIndex }))
      // v1.6.3: centre every label under ITS OWN bar. The bars are a flex row of
      // equal cells, so bar i is centred at (i + 0.5) / count of the plot width.
      // The old code pinned the first label to the left edge and the last to the
      // right edge, which only lines up when the bars fill the whole width: with
      // 3 bars the first label sat at 0% while its bar was centred at 16.7%, and
      // the last sat at 100% while its bar was at 83.3% — the dates drifted off
      // their columns (reported for a 3-day series).
      const xLabels = (Array.isArray(spec.labelIndices) ? spec.labelIndices : chartXLabelIndices(points.length)).map((index) => {
        const point = points[index]
        const label = spec.xLabel(point, index)
        const style = { left: `${((index + 0.5) / points.length) * 100}%`, transform: 'translateX(-50%)' }
        return h(
          'span',
          {
            key: `x-${index}`,
            className: 'dsh-tokenlens-chart-x-label',
            ...(label.attrs === null || label.attrs === undefined ? {} : label.attrs),
            style,
          },
          label.text,
        )
      })
      const crosshair =
        hoverIndex === null
          ? null
          : h('div', {
              key: 'crosshair',
              className: 'dsh-tokenlens-chart-crosshair',
              'data-chart-crosshair': String(hoverIndex),
              'aria-hidden': 'true',
              style: { left: `${((hoverIndex + 0.5) / points.length) * 100}%` },
            })
      const readoutStyle = hovered === null ? undefined : chartReadoutStyle(hoverIndex, points.length)
      const readout =
        hovered === null
          ? null
          : h(
              'div',
              {
                key: 'readout',
                className: 'dsh-tokenlens-chart-readout',
                'data-chart-readout': 'true',
                role: 'status',
                style: readoutStyle,
              },
              spec.readout(hovered, hoverShare),
            )
      return h(
        'div',
        { key: 'body', className: 'dsh-tokenlens-chart-body' },
        h('div', { key: 'y-axis', className: 'dsh-tokenlens-chart-yaxis', 'aria-hidden': 'true' }, yTicks),
        h(
          'div',
          {
            key: 'plot',
            className: 'dsh-tokenlens-chart-plot',
            'data-chart-plot': 'true',
            onMouseMove: handleMove,
            onMouseLeave: handleLeave,
            onPointerMove: handleMove,
            onPointerLeave: handleLeave,
          },
          h('div', { key: 'grid', className: 'dsh-tokenlens-chart-grid', 'aria-hidden': 'true' }, gridLines),
          h('div', { key: 'bars', className: 'dsh-tokenlens-chart-bars' }, bars),
          // v1.21.0: an optional absolute overlay (guides / probe line); it never
          // captures pointer events, so hovering and clicking the bars still work.
          spec.overlay === undefined || spec.overlay === null ? null : spec.overlay,
          crosshair,
          readout,
          h('div', { key: 'xaxis', className: 'dsh-tokenlens-chart-xaxis', 'aria-hidden': 'true' }, xLabels),
        ),
      )
    }

    /**
     * One bar of the daily trend chart (v0.25.0). A day whose entry carries the
     * 0..23 hour histogram is ALSO a real button (v1.2.0): focusable, Enter /
     * Space activate it, `aria-pressed` marks the drilled day. A day without
     * hours is not drillable and keeps the old non-interactive bar.
     */
    function buildDailyChartBar(state, t, point, meta) {
      const height = point.total > 0 ? Math.max(2, Math.round((point.total / meta.max) * 1000) / 10) : 0
      const drillable = chartHoursOfPoint(point) !== null
      const selected = drillable && state.chartDay === point.day
      const attrs = {
        key: point.day,
        className: drillable
          ? 'dsh-tokenlens-chart-bar-wrap dsh-tokenlens-chart-bar-wrap-clickable'
          : 'dsh-tokenlens-chart-bar-wrap',
        'data-chart-day': point.day,
        'data-chart-total': String(point.total),
        'data-chart-hover': meta.hovered ? 'true' : 'false',
        'data-chart-drillable': drillable ? 'true' : 'false',
        'data-chart-selected': selected ? 'true' : 'false',
        title: t('statsChartBarTitle', {
          date: point.day,
          tokens: formatTokensPrecise(point.total),
        }),
      }
      if (drillable) {
        attrs.role = 'button'
        attrs.tabIndex = 0
        attrs['aria-pressed'] = selected ? 'true' : 'false'
        attrs['aria-label'] = t('statsChartBarTitle', {
          date: point.day,
          tokens: formatTokensPrecise(point.total),
        })
        attrs.onClick = () => activateChartDay(point.day)
        attrs.onKeyDown = (event) => {
          if (!isChartActivationKey(event)) return
          if (typeof event?.preventDefault === 'function') event.preventDefault()
          activateChartDay(point.day)
        }
      }
      return h(
        'div',
        attrs,
        h('div', {
          className: 'dsh-tokenlens-chart-bar',
          'data-empty': point.total > 0 ? 'false' : 'true',
          'data-height': String(height),
          style: { height: `${height}%` },
        }),
      )
    }

    /**
     * The drilled day view (v1.2.0): one day's 00:00–23:00 token bars, with a
     * back button to the daily trend. It reuses the shared plot (axes, pointer
     * readout, tooltips) and the existing summary formatters.
     */
    function buildHourChart(state, point, hours, t) {
      const dayLabel = chartDayLabel(point.day)
      const hourPoints = hours.map((value, hour) => ({ hour, total: value }))
      const total = hourPoints.reduce((sum, hourPoint) => sum + hourPoint.total, 0)
      const head = h(
        'div',
        { key: 'drill-head', className: 'dsh-tokenlens-chart-drill-head', 'data-chart-drill-head': 'true' },
        h(
          'button',
          {
            key: 'back',
            type: 'button',
            className: 'dsh-tokenlens-chart-back',
            'data-chart-back': point.day,
            title: t('statsChartBackHint'),
            'aria-label': t('statsChartBack'),
            onClick: () => clearChartDay(),
          },
          t('statsChartBack'),
        ),
        h(
          'span',
          { key: 'title', className: 'dsh-tokenlens-chart-drill-title', 'data-chart-hour-title': point.day },
          t('statsChartHourTitle', { date: point.day }),
        ),
      )
      const containerAttrs = {
        key: 'chart',
        className: 'dsh-tokenlens-chart dsh-tokenlens-chart-drilldown',
        'data-chart': 'true',
        'data-chart-drilldown': 'true',
        'data-chart-drill-day': point.day,
      }
      if (total <= 0) {
        // A hosted histogram that is all zeros carries no data: say so instead of
        // inventing an empty 24-bar chart (old Hosts never get this far: their
        // bars are not drillable at all).
        return h(
          'div',
          containerAttrs,
          head,
          h(
            'div',
            { key: 'empty', className: 'dsh-tokenlens-chart-empty', 'data-chart-hour-empty': 'true' },
            h('span', { key: 'title', className: 'dsh-tokenlens-hint' }, t('statsChartHourEmpty')),
          ),
        )
      }
      let peak = hourPoints[0]
      for (const hourPoint of hourPoints) {
        if (hourPoint.total > peak.total) peak = hourPoint
      }
      const body = buildChartPlot(state, hourPoints, {
        bar: (hourPoint, index, meta) => {
          const height = hourPoint.total > 0 ? Math.max(2, Math.round((hourPoint.total / meta.max) * 1000) / 10) : 0
          return h(
            'div',
            {
              key: `hour-${hourPoint.hour}`,
              className: 'dsh-tokenlens-chart-bar-wrap',
              'data-chart-hour': String(hourPoint.hour),
              'data-chart-total': String(hourPoint.total),
              'data-chart-hover': meta.hovered ? 'true' : 'false',
              title: t('statsChartHourBarTitle', {
                date: dayLabel,
                hour: chartHourLabel(hourPoint.hour),
                tokens: formatTokensPrecise(hourPoint.total),
              }),
            },
            h('div', {
              className: 'dsh-tokenlens-chart-bar',
              'data-empty': hourPoint.total > 0 ? 'false' : 'true',
              'data-height': String(height),
              style: { height: `${height}%` },
            }),
          )
        },
        xLabel: (hourPoint) => ({
          text: chartHourLabel(hourPoint.hour),
          attrs: { 'data-chart-axis-hour': String(hourPoint.hour) },
        }),
        readout: (hovered, share) =>
          t('statsChartReadout', {
            date: `${dayLabel} ${chartHourLabel(hovered.hour)}`,
            value: formatTokensPrecise(hovered.total),
            share: String(share),
          }),
      })
      return h(
        'div',
        containerAttrs,
        head,
        body,
        h(
          'div',
          { key: 'summary', className: 'dsh-tokenlens-chart-summary' },
          h(
            'span',
            { key: 'total', 'data-chart-summary': 'hour-total' },
            t('statsChartTotal', { value: formatTokensPrecise(total) }),
          ),
          h(
            'span',
            { key: 'peak', 'data-chart-summary': 'hour-peak' },
            t('statsChartPeak', { value: formatTokensPrecise(peak.total), day: chartHourLabel(peak.hour) }),
          ),
        ),
      )
    }

    /** The pure-CSS daily bar chart: axes + live pointer readout (v0.25.0; no deps). */
    function buildDailyChart(state, ctx, t) {
      const points = chartSeriesOf(ctx)
      const total = points.reduce((sum, point) => sum + point.total, 0)
      if (points.length === 0 || total === 0) {
        return h(
          'div',
          { key: 'chart', className: 'dsh-tokenlens-chart', 'data-chart': 'true', 'data-chart-empty-series': 'true' },
          h(
            'div',
            { key: 'empty', className: 'dsh-tokenlens-chart-empty', 'data-chart-empty': 'true' },
            h('span', { key: 'title', className: 'dsh-tokenlens-hint' }, t('statsChartEmpty')),
            h(
              'span',
              { key: 'hint', className: 'dsh-tokenlens-hint dsh-tokenlens-chart-empty-hint' },
              t('statsChartEmptyHint'),
            ),
          ),
        )
      }
      // v1.2.0: a drilled day replaces the daily trend with its 24-hour
      // histogram. A stale selection (day gone / no hours) silently falls back to
      // the daily trend instead of charting a fabricated hour series.
      const drillPoint =
        typeof state.chartDay === 'string' && state.chartDay !== ''
          ? (points.find((point) => point.day === state.chartDay) ?? null)
          : null
      const drillHours = drillPoint === null ? null : chartHoursOfPoint(drillPoint)
      if (drillPoint !== null && drillHours !== null) return buildHourChart(state, drillPoint, drillHours, t)
      let peak = points[0]
      for (const point of points) {
        if (point.total > peak.total) peak = point
      }
      const body = buildChartPlot(state, points, {
        bar: (point, index, meta) => buildDailyChartBar(state, t, point, meta),
        xLabel: (point) => ({
          text: chartDayLabel(point.day),
          attrs: { 'data-chart-axis-day': point.day },
        }),
        readout: (hovered, share) =>
          t('statsChartReadout', {
            date: hovered.day,
            value: formatTokensPrecise(hovered.total),
            share: String(share),
          }),
      })
      return h(
        'div',
        { key: 'chart', className: 'dsh-tokenlens-chart', 'data-chart': 'true' },
        body,
        h(
          'div',
          { key: 'summary', className: 'dsh-tokenlens-chart-summary' },
          h(
            'span',
            { key: 'today', 'data-chart-summary': 'today' },
            `${t('statsToday')} ${formatTokensPrecise(todayBucketOf(ctx)?.total ?? 0)}`,
          ),
          ctx.hasWeek
            ? h(
                'span',
                { key: 'week', 'data-chart-summary': 'week' },
                `${t('statsLast7Days')} ${formatTokensPrecise(weekBucketOf(ctx)?.total ?? 0)}`,
              )
            : null,
          h(
            'span',
            { key: 'window', 'data-chart-summary': 'window' },
            `${ctx.secondLabel} ${formatTokensPrecise(windowBucketOf(ctx)?.total ?? 0)}`,
          ),
          h(
            'span',
            { key: 'total', 'data-chart-summary': 'total' },
            t('statsChartTotal', { value: formatTokensPrecise(total) }),
          ),
          h(
            'span',
            { key: 'peak', 'data-chart-summary': 'peak' },
            t('statsChartPeak', { value: formatTokensPrecise(peak.total), day: peak.day }),
          ),
        ),
      )
    }

    /** Expand/collapse the DSH-only detail blocks (no-scroll responsive layout). */
    function toggleStatsDetails() {
      store.set({ showDetails: store.get().showDetails !== true })
    }

    /**
     * Detach `node` from the slot's ancestor chain by rendering it into <body>
     * (v1.7.0).
     *
     * The `conversation.input.overlay` slot lives inside the conversation area,
     * and in DSH 0.2.2-rc.1 an ancestor there establishes a containing block, so
     * the overlay's `position: fixed` resolved against that ancestor and the
     * dialog could only appear at the bottom of the conversation. Portalling
     * detaches it so it centres on the viewport. Returns the node unchanged when
     * react-dom or a DOM is unavailable (the Node test harness), so the rendered
     * tree keeps its shape there.
     */
    function portalize(node) {
      const canPortal =
        ReactDOM !== null &&
        typeof ReactDOM.createPortal === 'function' &&
        typeof document !== 'undefined' &&
        document !== null &&
        document.body !== undefined &&
        document.body !== null
      if (!canPortal) return node
      return ReactDOM.createPortal(node, document.body)
    }

    /**
     * The dialog shell: a fixed overlay with an explicitly sized panel.
     *
     * The primitives Modal sizes itself to its content (fit-content); a wide
     * dialog would then be squeezed by the two-column content's min-content
     * width. This shell owns the width/height so the layout can use the whole
     * viewport and never needs an internal scrollbar.
     */
    function DialogShell(props) {
      const { title, closeLabel, footer, onClose, children } = props
      React.useEffect(() => {
        if (typeof document === 'undefined') return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') {
            try {
              onClose?.()
            } catch {
              /* closing must never throw */
            }
          }
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])
      const close = () => {
        try {
          onClose?.()
        } catch {
          /* closing must never throw */
        }
      }
      // v1.7.0: portal to <body> so the overlay centres on the viewport instead
      // of resolving `position: fixed` against the conversation area.
      return portalize(
        h(
          'div',
          {
            className: 'dsh-tokenlens-overlay',
            role: 'presentation',
            onMouseDown: (event) => {
              if (event.target === event.currentTarget) close()
            },
          },
        h(
          'div',
          {
            className: 'dsh-tokenlens-modal',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': title,
          },
          h(
            'div',
            { className: 'dsh-tokenlens-modal-head' },
            h('span', { className: 'dsh-tokenlens-modal-title' }, title),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-tokenlens-modal-close',
                'aria-label': closeLabel,
                onClick: close,
              },
              '×',
            ),
          ),
          h('div', { className: 'dsh-tokenlens-modal-body' }, children),
          footer === undefined || footer === null ? null : h('div', { className: 'dsh-tokenlens-modal-foot' }, footer),
        ),
        ),
      )
    }

    /** The caption above the cards naming exactly what they aggregate. */
    function statsCardsCaption(stats, scope, currentRow, providerLabel, t) {
      if (stats === null) return ''
      if (scope === 'all') return stats.version >= 2 ? t('statsCombinedLabel') : t('statsDshTotalLabel')
      if (currentRow !== null) return t('statsProviderScopeLabel', { provider: currentRow.label })
      return t('statsProviderFallback', { provider: providerLabel || '—' })
    }

    /**
     * The token-section subtitle: a generic line plus the ACTIVE harness names
     * (the Host's harness list is arbitrary and grows, so nothing is assumed).
     */
    function statsSubtitleText(stats, t) {
      const base = t('statsSubtitle')
      if (stats === null) return base
      const labels = stats.harnesses.map((harness) => harness.label).filter((label) => typeof label === 'string' && label !== '')
      if (labels.length === 0) return base
      const shown = labels.slice(0, 4)
      const more = labels.length > shown.length ? t('statsSubtitleMore', { n: labels.length }) : ''
      return t('statsSubtitleList', { base, list: shown.join(' + ') + more })
    }

    /** The harness rows for the active scope (provider split or all-harness). */
    function scopedHarnessRows(ctx) {
      const { stats, scope, currentRow } = ctx
      if (scope === 'all' || currentRow === null) {
        return stats.harnesses.map((harness) => ({
          harnessId: harness.harnessId,
          label: harness.label,
          buckets: {
            today: harness.today,
            last7Days: harness.last7Days,
            last30Days: harness.last30Days,
            allTime: harness.allTime,
            sinceEffective: harness.sinceEffective,
          },
          present:
            harness.today !== null ||
            harness.last7Days !== null ||
            harness.last30Days !== null ||
            harness.allTime !== null,
          missing: harness.missing === true,
          error: harness.error,
        }))
      }
      // Provider scope: each harness's contribution to this cross-harness row.
      // The harness set is arbitrary: follow the Host's harness order, then add
      // any extra split keys the provider row carries (defensive).
      const rows = []
      const seen = new Set()
      const pushHarness = (harnessId) => {
        if (seen.has(harnessId)) return
        seen.add(harnessId)
        const harness = stats.harnesses.find((entry) => entry.harnessId === harnessId) ?? null
        const split = Object.prototype.hasOwnProperty.call(currentRow.harnesses, harnessId)
          ? currentRow.harnesses[harnessId]
          : null
        rows.push({
          harnessId,
          label: harness !== null ? harness.label : harnessLabel(harnessId, ''),
          buckets: split,
          present: split !== null,
          missing: harness !== null && harness.missing === true,
          error: harness !== null ? harness.error : null,
        })
      }
      for (const harness of stats.harnesses) pushHarness(harness.harnessId)
      for (const harnessId of Object.keys(currentRow.harnesses)) pushHarness(harnessId)
      // The user rule: in provider scope, a harness with no usage in the
      // provider's effective window is not shown at all (no muted placeholder row).
      return rows.filter((row) => {
        if (row.buckets === null) return false
        if (ctx.hasMonth) return (ctx.secondBucketOf(row.buckets)?.total ?? 0) > 0
        return (row.buckets.allTime?.total ?? 0) > 0
      })
    }

    /** The short header label of the rolling 7-day window in the compact tables. */
    function detailsWeekLabel(t) {
      return t('statsLast7Days')
    }

    /** The full header label of the second window (最近X天 or 最近30天). */
    function detailsSecondLabel(ctx, t) {
      if (ctx.subscribed && Number.isFinite(ctx.effectiveDays) && ctx.effectiveDays >= 1) {
        return t('statsSinceEffective', { n: Math.floor(ctx.effectiveDays) })
      }
      return t('statsLast30Days')
    }

    /**
     * The 明细 donut windows in display order (v1.2.0): 今日 → 最近7天 →
     * 最近X天/最近30天 → 总计. Old Hosts omit the 7-day / second windows, so their
     * pills are hidden (never disabled ghosts of a window that cannot exist).
     */
    function detailsWindowChoices(ctx, t) {
      const choices = [{ key: 'today', label: t('statsTodayCol') }]
      if (ctx.hasWeek) choices.push({ key: 'last7Days', label: t('statsLast7Days') })
      if (ctx.hasMonth) choices.push({ key: 'second', label: detailsSecondLabel(ctx, t) })
      choices.push({ key: 'total', label: t('statsAllTimeCol') })
      return choices
    }

    /**
     * The active 明细 donut window (v1.2.1): the stored choice while that window
     * still exists, else 总计. Since v1.2.1 the choice is also persisted to the
     * plugin settings (the startup bootstrap loads it back), so reopening the
     * dialog / restarting DSH restores it.
     */
    function detailsWindowOf(state, ctx) {
      const key = typeof state.detailsWindow === 'string' ? state.detailsWindow : 'total'
      if (key === 'today') return 'today'
      if (key === 'last7Days') return ctx.hasWeek ? 'last7Days' : 'total'
      if (key === 'second') return ctx.hasMonth ? 'second' : 'total'
      return 'total'
    }

    /**
     * The bucket of one 明细 row for a donut window (v1.2.0). Harness/provider
     * rows carry the four stats windows directly; model rows use the caller's
     * second-window accessor (`secondModelOf`) for the effective-window column.
     */
    function detailsWindowBucketOf(windowKey, buckets, secondBucketOf) {
      if (buckets === null || buckets === undefined) return null
      if (windowKey === 'today') return buckets.today ?? null
      if (windowKey === 'last7Days') return buckets.last7Days ?? null
      if (windowKey === 'second') {
        return typeof secondBucketOf === 'function' ? secondBucketOf(buckets) : buckets.last30Days ?? null
      }
      return buckets.allTime ?? null
    }

    /** The token total of one 明细 row for a donut window (v1.2.0). */
    function detailsWindowTotalOf(windowKey, buckets, secondBucketOf) {
      const bucket = detailsWindowBucketOf(windowKey, buckets, secondBucketOf)
      return bucket === null ? 0 : bucket.total ?? 0
    }

    /** The window pill row under the 明细 donut title (v1.2.0; saved since v1.2.1). */
    function buildDetailsWindowSwitch(state, ctx, t) {
      const active = detailsWindowOf(state, ctx)
      const option = (key, label) =>
        h(
          'button',
          {
            key,
            type: 'button',
            className: 'dsh-tokenlens-scope-option',
            'data-details-window': key,
            'data-active': active === key ? 'true' : 'false',
            'aria-pressed': active === key ? 'true' : 'false',
            onClick: () => {
              if (active !== key) {
                store.set({ detailsWindow: key })
                persistDetailsWindow()
              }
            },
          },
          label,
        )
      return h(
        'div',
        { key: 'details-window', className: 'dsh-tokenlens-details-window', 'data-details-window-switch': 'true' },
        h(
          'div',
          { key: 'scope', className: 'dsh-tokenlens-scope', role: 'group', 'aria-label': t('statsWindowLabel') },
          detailsWindowChoices(ctx, t).map((choice) => option(choice.key, choice.label)),
        ),
      )
    }

    /**
     * The compact 明细 table columns of one group (v0.30.2). Harness/provider
     * rows start at 今日; the all-harness top-model table starts at the
     * 7-day/30-day windows. Old Hosts omit the 7-day column entirely.
     */
    function detailsTableColumns(ctx, t, kind) {
      const columns = []
      if (!(kind === 'model' && !ctx.providerScoped)) {
        columns.push({ key: 'today', label: t('statsTodayCol') })
      }
      if (ctx.hasWeek) columns.push({ key: 'week', label: detailsWeekLabel(t) })
      if (ctx.hasMonth) columns.push({ key: 'second', label: detailsSecondLabel(ctx, t) })
      columns.push({ key: 'total', label: t('statsAllTimeCol') })
      return columns
    }

    /** The delivered 3-decimal window values, in the same order as the columns. */
    function detailsTableValues(buckets, ctx, secondBucketOf, kind) {
      const read = (bucket) => formatTokensPrecise(bucket === null || bucket === undefined ? 0 : bucket.total)
      const missing = buckets === null || buckets === undefined
      const values = []
      if (!(kind === 'model' && !ctx.providerScoped)) values.push(missing ? '—' : read(buckets.today))
      if (ctx.hasWeek) values.push(missing ? '—' : read(buckets.last7Days))
      if (ctx.hasMonth) {
        if (missing) {
          values.push('—')
        } else {
          const second = typeof secondBucketOf === 'function' ? secondBucketOf(buckets) : buckets.last30Days
          values.push(second === null || second === undefined ? '—' : read(second))
        }
      }
      values.push(missing ? '—' : read(buckets.allTime))
      return values
    }

    /** The window `<col>` elements: an auto name column + one 52px column per window. */
    function buildDetailsTableColgroup(columns) {
      return h(
        'colgroup',
        { key: 'colgroup' },
        h('col', { key: 'name', className: 'dsh-tokenlens-details-table-col-name' }),
        columns.map((column) =>
          // v1.7.25: 64px -> 52px. Three tables sit side by side, so every pixel the
          // numeric columns take comes straight out of the name column: at 64px a
          // provider name had ~40px and rendered as "Comm…".
          h('col', { key: column.key, className: 'dsh-tokenlens-details-table-col-window', style: { width: '52px' } }),
        ),
      )
    }

    /** The single `<thead>` of one details table: spacer + one label per window. */
    function buildDetailsTableHead(columns, nameHeader) {
      return h(
        'thead',
        { key: 'head', className: 'dsh-tokenlens-details-table-head', style: { display: 'table-header-group' } },
        h(
          'tr',
          { style: { display: 'table-row' } },
          h('th', {
            key: 'spacer',
            className: 'dsh-tokenlens-details-table-spacer',
            scope: 'col',
            style: {
              display: 'table-cell',
              textAlign: 'left',
              color: 'var(--dsw-alias-label-tertiary)',
              fontSize: '12px',
              fontWeight: 400,
              lineHeight: 1.5,
              padding: '0 2px 1px',
              borderBottom: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.18))',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            },
          }, nameHeader),
          columns.map((column) =>
            h(
              'th',
              { key: column.key, className: 'dsh-tokenlens-details-table-label', 'data-window-label': column.key, scope: 'col' },
              column.label,
            ),
          ),
        ),
      )
    }

    /** The compact 明细 table of one column: real `<table>` with header + one-row items. */
    function buildDetailsTable(columns, rows, extraClassName, nameHeader) {
      const className = `dsh-tokenlens-details-table${extraClassName === undefined ? '' : ` ${extraClassName}`}`
      return h('table', { className, 'data-details-table': 'true', style: { display: 'table', width: '100%', tableLayout: 'fixed', borderCollapse: 'collapse' } }, [
        buildDetailsTableColgroup(columns),
        buildDetailsTableHead(columns, nameHeader),
        h('tbody', { key: 'body', className: 'dsh-tokenlens-details-table-body', style: { display: 'table-row-group' } }, rows),
      ])
    }

    /**
     * One data item as ONE `<tr>` (v0.30.8): a name cell (up to two lines, title
     * tooltip) followed by one right-aligned value cell per window, so the header
     * labels and the values are literally the same table columns.
     */
    /**
     * The provider that served a model id (v1.7.14).
     *
     * The same model id can be reached through several providers — `deepseek-v4.1-flash`
     * appears twice in one list when it was used through OpenCode *and* Command
     * Code — so a model name alone is ambiguous. The label comes from the stats
     * provider rows (wire label), then the built-in catalog, then the raw id.
     */
    function providerDisplayLabelOf(stats, providerId) {
      const id = stringOrEmpty(providerId)
      if (id === '') return ''
      const rows = stats === null || !Array.isArray(stats.providers) ? [] : stats.providers
      const exact = rows.find((row) => row.providerId === id)
      if (exact !== undefined) return exact.label
      const canonical = canonicalProviderId(id)
      const aliased = rows.find((row) => canonicalProviderId(row.providerId) === canonical)
      if (aliased !== undefined) return aliased.label
      return PROVIDER_LABELS[id] ?? PROVIDER_LABELS[canonical] ?? id
    }

    /**
     * A compact provider code (v1.7.15): OC / CC / DS …
     *
     * The catalog short labels win; an unknown provider gets its initials. The
     * full name stays on the row's hover title.
     */
    function providerShortCodeOf(stats, providerId) {
      const id = stringOrEmpty(providerId)
      if (id === '') return ''
      const known = PROVIDER_SHORT_LABELS[id] ?? PROVIDER_SHORT_LABELS[canonicalProviderId(id)]
      if (typeof known === 'string' && known !== '') return known
      const full = providerDisplayLabelOf(stats, id)
      if (full === '') return ''
      const words = full.split(/[\s/·_-]+/).filter((word) => word !== '')
      if (words.length >= 2) return words.slice(0, 3).map((word) => word[0].toUpperCase()).join('')
      return full.slice(0, 3).toUpperCase()
    }

    /**
     * The provider marker that follows a model name (v1.7.14, short code in
     * v1.7.15): `deepseek-v4.1-flash (OC)`.
     *
     * It comes AFTER the name so the model stays the first thing the eye lands
     * on, and it is only the code — the full provider name lives on the row's
     * `title` (`OpenCode · deepseek-v4.1-flash`).
     */
    function buildProviderChip(code) {
      const text = stringOrEmpty(code)
      if (text === '') return null
      return h(
        'span',
        {
          key: 'provider',
          className: 'dsh-tokenlens-breakdown-provider',
          'data-breakdown-provider': text,
        },
        `(${text})`,
      )
    }

    function buildDetailsTableItem(name, values, options = {}) {
      const extras = options.attrs !== null && typeof options.attrs === 'object' ? options.attrs : {}
      const title = options.title === undefined ? name : options.title
      return h(
        'tr',
        {
          key: options.key === undefined ? name : options.key,
          className: 'dsh-tokenlens-details-table-row',
          'data-details-row': name,
          style: { display: 'table-row' },
          ...extras,
        },
        h(
          'td',
          { className: 'dsh-tokenlens-details-table-name', title, style: { display: 'table-cell', textAlign: 'left' } },
          h(
            'div',
            { className: 'dsh-tokenlens-details-table-name-text' },
            options.prefix === undefined || options.prefix === null ? name : [options.prefix, name],
            options.suffix === undefined || options.suffix === null ? null : options.suffix,
          ),
        ),
        values.map((value, index) =>
          h(
            'td',
            { key: `cell-${index}`, className: 'dsh-tokenlens-details-table-cell', 'data-window-value': String(index), style: { display: 'table-cell', textAlign: 'right' } },
            value,
          ),
        ),
      )
    }

    /** A single full-width `<tr>` note/subhead/error row inside the same table. */
    function buildDetailsTableNoteRow(key, colSpan, className, children, attrs) {
      const extras = attrs !== null && typeof attrs === 'object' ? attrs : {}
      return h(
        'tr',
        { key, className: 'dsh-tokenlens-details-table-row', style: { display: 'table-row' }, ...extras },
        h('td', { className: `dsh-tokenlens-details-table-note${className === undefined ? '' : ` ${className}`}`, colSpan, style: { display: 'table-cell' } }, children),
      )
    }

    /** A muted caption row between compact table items (ZCode mapped/unmapped). */
    function buildDetailsSubhead(key, label, colSpan) {
      return buildDetailsTableNoteRow(key, colSpan, 'dsh-tokenlens-details-subhead', label)
    }

    /** One harness row of the 「按 Harness」column (ZCode gets an error state). */
    function buildHarnessBlock(row, ctx, t) {
      const missing = row.missing === true
      const errored = row.error !== null && !missing
      const muted = !row.present || errored || missing
      const columns = detailsTableColumns(ctx, t, 'standard')
      if (missing || errored) {
        return buildDetailsTableNoteRow(
          'row',
          columns.length + 1,
          'dsh-tokenlens-harness-error-row',
          [
            h('span', { key: 'name', className: 'dsh-tokenlens-details-table-name', title: row.label }, row.label),
            h(
              'span',
              { key: 'state', className: 'dsh-tokenlens-harness-unavailable' },
              missing ? t('statsHarnessMissing') : t('statsHarnessUnavailable'),
            ),
            h(
              'span',
              { key: 'hint', className: 'dsh-tokenlens-harness-hint' },
              missing ? t('statsHarnessMissingHint') : t('statsHarnessRetryHint'),
            ),
          ],
          {
            className: 'dsh-tokenlens-details-table-row dsh-tokenlens-harness-row dsh-tokenlens-harness-error-row',
            'data-harness': row.harnessId,
            'data-details-row': row.label,
            'data-muted': 'true',
          },
        )
      }
      const requests = t('statsRequests', { n: formatCount(row.buckets?.allTime?.messages ?? 0) })
      return buildDetailsTableItem(row.label, detailsTableValues(row.buckets, ctx, ctx.secondBucketOf), {
        title: `${row.label} · ${requests}`,
        attrs: {
          className: 'dsh-tokenlens-details-table-row dsh-tokenlens-harness-row',
          'data-harness': row.harnessId,
          'data-muted': muted ? 'true' : 'false',
        },
      })
    }

    /** The 「按 Harness」column body, following the active scope (+ ZCode notes). */
    function harnessColumnChildren(ctx, t) {
      const { stats, scope } = ctx
      const rows = scopedHarnessRows(ctx)
      if (rows.length === 0) {
        if (ctx.providerScoped) {
          return [h('div', { key: 'empty', className: 'dsh-tokenlens-unmapped-hint' }, t('statsProviderHarnessEmpty'))]
        }
        return []
      }
      const columns = detailsTableColumns(ctx, t, 'standard')
      const colSpan = columns.length + 1
      const tableChildren = rows.map((row) => buildHarnessBlock(row, ctx, t))
      if (stats.missingHarnesses.length > 0) {
        tableChildren.push(
          buildDetailsTableNoteRow('missing-harnesses', colSpan, 'dsh-tokenlens-unmapped', [
            h(
              'div',
              { key: 'hint', className: 'dsh-tokenlens-harness-hint' },
              t('statsMissingHarnesses', {
                list: stats.missingHarnesses.map((id) => harnessLabel(id, '')).join(' / '),
              }),
            ),
            h('div', { key: 'detail', className: 'dsh-tokenlens-unmapped-hint' }, t('statsMissingHarnessesHint')),
          ]),
        )
      }
      // The mapped/unmapped provider detail is a ZCode-ownership explanation and
      // only makes sense in the all-harness scope. Same-shaped compact rows.
      if (scope === 'all' && stats.zcode !== null) {
        if (stats.zcode.available) {
          const mapped = stats.zcode.mappedProviders.slice(0, MAX_MODEL_ROWS)
          if (mapped.length > 0) {
            mapped.forEach((provider) => {
              tableChildren.push(
                buildDetailsTableItem(provider.label, detailsTableValues(provider, ctx, ctx.secondBucketOf), {
                  key: provider.providerId,
                  attrs: { className: 'dsh-tokenlens-details-table-row dsh-tokenlens-harness-provider-row' },
                }),
              )
            })
          }
        }
        const unmapped = stats.zcode.unmapped.slice(0, 2)
        if (unmapped.length > 0) {
          tableChildren.push(buildDetailsSubhead('unmapped-head', t('statsUnmapped'), colSpan))
          unmapped.forEach((provider) => {
            tableChildren.push(
              buildDetailsTableItem(provider.label, detailsTableValues(provider, ctx, ctx.secondBucketOf), {
                key: provider.providerId,
                attrs: {
                  className: 'dsh-tokenlens-details-table-row dsh-tokenlens-harness-provider-row',
                  'data-unmapped': 'true',
                },
              }),
            )
          })
          tableChildren.push(
            buildDetailsTableNoteRow('unmapped-hint', colSpan, 'dsh-tokenlens-unmapped-hint', t('statsUnmappedHint')),
          )
        }
      }
      return [
        h(
          'div',
          { key: 'head', className: 'dsh-tokenlens-breakdown-head' },
          h(
            'span',
            { className: 'dsh-tokenlens-head-label' },
            Icon('list', 13),
            h('span', { key: 'label' }, t('statsByHarness')),
          ),
        ),
        buildDetailsTable(columns, tableChildren, undefined, t('statsNameColHarness')),
      ]
    }

    /**
     * Section 1: the server-side plan capacity in provider-native units.
     *
     * OpenCode reports percentages only; Command Code adds the native dollar
     * capacity on each window (`used / cap`); DeepSeek providers report a balance
     * card. This section is explicitly labelled as provider-API data so it cannot
     * be mistaken for the local session counters in section 2.
     */
    function buildCapacitySection(state, now, t) {
      const snapshot = normalizeSnapshot(state.snapshot)
      // v0.30.13: the local stats provider row powers the per-window consumed /
      // estimated-quota line. Missing stats (null/loading) simply render zeros.
      const stats = normalizeStats(state.stats)
      const wantedProviderId = state.providerId !== null ? state.providerId : (snapshot?.provider?.id ?? null)
      let statsRow = currentProviderStatsRow(stats, wantedProviderId)
      if (statsRow === null && stats !== null && snapshot !== null) {
        const providerLabel = snapshot.provider?.label ?? ''
        if (providerLabel !== '') {
          statsRow = stats.providers.find((row) => row.label === providerLabel) ?? null
        }
      }
      const section = [
        h(
          'div',
          { key: 'head', className: 'dsh-tokenlens-section-head' },
          h(
            'span',
            { className: 'dsh-tokenlens-section-title' },
            Icon('gauge', 14),
            h('span', { key: 'label' }, t('capacityTitle')),
          ),
          h('span', { className: 'dsh-tokenlens-section-meta dsh-tokenlens-source' }, t('capacitySource')),
        ),
      ]
      if (state.error !== null) {
        section.push(
          buildErrorBanner(
            state.error,
            t,
            () => {
              void requestUsage('refresh')
            },
            'usage-error',
            buildWorkspaceConfigHint(state, state.error, t),
          ),
        )
      }
      if (snapshot !== null) {
        const header = buildProviderHeader(snapshot, t, state.modelId)
        if (header !== null) section.push(header)
        if (snapshot.provider.kind === 'balance') {
          const card = buildBalanceCard(snapshot, t)
          if (card !== null) section.push(card)
          else section.push(h('div', { key: 'no-balance', className: 'dsh-tokenlens-hint' }, t('chipNoUsage')))
        } else if (snapshot.provider.kind === 'windows') {
          // A windows provider may ALSO report an independent wallet balance
          // (OpenDesign): show it as one extra row of the same capacity card,
          // after the allowance windows (or after the "no usage" hint). The same
          // applies to the local period estimate (v1.5.0).
          const balanceRow = buildCapacityBalanceRow(snapshot.balance, t)
          const designPlanRow = buildDesignPlanRow(snapshot.designPlan, t)
          if (snapshot.windows !== null) {
            const rows = WINDOW_ORDER.map((id) =>
              buildWindowRow(id, snapshot.windows[id], state, now, t, statsRow, stats, snapshot.provider.id),
            )
            if (balanceRow !== null) rows.push(balanceRow)
            if (designPlanRow !== null) rows.push(designPlanRow)
            section.push(h('div', { key: 'rows', className: 'dsh-tokenlens-rows' }, rows))
          } else {
            section.push(h('div', { key: 'no-windows', className: 'dsh-tokenlens-hint' }, t('chipNoUsage')))
            if (balanceRow !== null) section.push(balanceRow)
            if (designPlanRow !== null) section.push(designPlanRow)
          }
        } else {
          section.push(h('div', { key: 'no-kind', className: 'dsh-tokenlens-hint' }, t('chipNoUsage')))
        }
        const credits = buildCreditsLine(snapshot, t)
        if (credits !== null) section.push(credits)
        const meta = buildMeta(state, snapshot, now, t)
        if (meta !== null) section.push(meta)
      } else if (state.error === null) {
        section.push(h('div', { key: 'loading', className: 'dsh-tokenlens-loading' }, t('loading')))
      }
      return h('div', { key: 'capacity', className: 'dsh-tokenlens-section dsh-tokenlens-capacity' }, section)
    }

    /**
     * The shared local-stats context of the two stats columns (summary + details).
     *
     * v0.22.0: provider scope uses the provider's LOCAL EFFECTIVE WINDOW as the
     * second column — `sinceEffective`, labelled 最近{effectiveDays}天 — while the
     * all-harness scope keeps the fixed 最近30天 column. Old Hosts without the new
     * fields fall back to `last30Days` and keep the 最近30天 label.
     */
    function statsContextOf(state, t) {
      const stats = normalizeStats(state.stats)
      const currentRow = currentProviderStatsRow(stats, state.providerId)
      const scope = resolveStatsScope(state, stats)
      const providerScoped = scope === 'provider' && currentRow !== null
      // Subscription-backed providers show 最近{effectiveDays}天; pay-as-you-go /
      // balance providers keep the fixed 最近30天 window (v0.22.1).
      const subscribed = providerScoped && currentRow.subscribed === true
      const effectiveDays =
        subscribed && Number.isFinite(currentRow.effectiveDays) && currentRow.effectiveDays >= 1
          ? Math.floor(currentRow.effectiveDays)
          : null
      const secondLabel =
        subscribed && effectiveDays !== null
          ? t('statsSinceEffective', { n: effectiveDays })
          : t('statsLast30Days')
      const secondBucketOf = subscribed
        ? (buckets) => buckets?.sinceEffective ?? buckets?.last30Days ?? null
        : (buckets) => buckets?.last30Days ?? null
      // Model rows: provider scope uses the effective total for subscription
      // providers, and the legacy 30-day series otherwise.
      const secondModelOf = subscribed
        ? (model) => model?.sinceEffective ?? model?.allTime ?? null
        : (model) => model?.last30Days ?? null
      const hasMonth = providerScoped
        ? subscribed
          ? currentRow.sinceEffective !== null || currentRow.last30Days !== null
          : currentRow.last30Days !== null
        : stats !== null && stats.last30Days !== null
      // v0.30.0: the optional rolling 7-day window. Old Hosts omit it and every
      // 7-day card/column/summary item is then left out entirely.
      const hasWeek = providerScoped
        ? currentRow.last7Days !== null
        : stats !== null && stats.last7Days !== null
      return {
        stats,
        currentRow,
        scope,
        providerScoped,
        subscribed,
        hasMonth,
        hasWeek,
        effectiveDays,
        secondLabel,
        secondBucketOf,
        secondModelOf,
        // v0.24.0: the chart looks up daily provider buckets by the selected id.
        selectedProviderId: state.providerId,
      }
    }

    /**
     * Section 2 (middle column): local DSH + ZCode token records, PROVIDER-SCOPED
     * by default.
     *
     * The default cards show the selected provider's tokens across every local
     * harness (DSH + ZCode); the second tab shows the all-harness totals. The
     * second window is 最近{effectiveDays}天 in provider scope (v0.22.0) and
     * 最近30天 in all-harness scope, with a two-window fallback for older Hosts.
     */
    function buildStatsSummary(state, ctx, t) {
      const { stats, currentRow, scope, hasMonth } = ctx
      // Provider scope uses the cross-harness provider row; when the provider has
      // no local records the cards fall back to the all-harness totals.
      const providerScoped = ctx.providerScoped
      const scopedToday = providerScoped ? currentRow.today : stats?.today ?? null
      const scopedWeek = providerScoped ? currentRow.last7Days : stats?.last7Days ?? null
      const scopedMonth = providerScoped ? ctx.secondBucketOf(currentRow) : stats?.last30Days ?? null
      const scopedAll = providerScoped ? currentRow.allTime : stats?.allTime ?? null
      const snapshot = normalizeSnapshot(state.snapshot)
      const providerLabel = currentRow !== null ? currentRow.label : providerLabelOf(snapshot, state.providerId)
      const generated = stats !== null ? formatClock(stats.generatedAt) : ''
      const section = [
        h(
          'div',
          { key: 'head', className: 'dsh-tokenlens-section-head' },
          h(
            'span',
            { className: 'dsh-tokenlens-section-title' },
            Icon('chart', 14),
            h('span', { key: 'label' }, t('statsTitle')),
          ),
          generated === '' ? null : h('span', { className: 'dsh-tokenlens-section-meta' }, t('statsGenerated', { time: generated })),
        ),
        h('div', { key: 'subtitle', className: 'dsh-tokenlens-subtitle' }, statsSubtitleText(stats, t)),
        h(
          'div',
          { key: 'scope', className: 'dsh-tokenlens-scope-row' },
          buildScopeSwitch(state, stats, scope, t),
        ),
      ]
      if (state.statsError !== null) {
        section.push(
          buildErrorBanner(
            state.statsError,
            t,
            () => {
              void requestStats({ fresh: true })
            },
            'stats-error',
          ),
        )
      }
      const chartView = state.statsView === 'chart'
      if (stats !== null) {
        if (chartView) {
          // v0.24.0: 图表 mode replaces the cards/details with the daily chart.
          try {
            section.push(buildDailyChart(state, ctx, t))
          } catch {
            section.push(h('div', { key: 'chart-error', className: 'dsh-tokenlens-hint' }, t('statsEmpty')))
          }
        } else {
          const totalOf = (bucket) => (bucket === null ? 0 : bucket.total)
          const empty =
            totalOf(stats.today) === 0 &&
            totalOf(stats.last7Days) === 0 &&
            totalOf(stats.last30Days) === 0 &&
            totalOf(stats.allTime) === 0 &&
            stats.harnesses.length === 0 &&
            stats.providers.length === 0 &&
            stats.models.length === 0 &&
            stats.daily.length === 0
          if (empty) {
            section.push(h('div', { key: 'empty', className: 'dsh-tokenlens-hint' }, t('statsEmpty')))
          } else {
            const caption = statsCardsCaption(stats, scope, currentRow, providerLabel, t)
            if (caption !== '') {
              section.push(h('div', { key: 'cards-caption', className: 'dsh-tokenlens-cards-caption' }, caption))
            }
            const cards = [buildStatsCard('today', scopedToday, t('statsToday'), t)]
            if (ctx.hasWeek) cards.push(buildStatsCard('week', scopedWeek, t('statsLast7Days'), t))
            if (hasMonth) cards.push(buildStatsCard('month', scopedMonth, ctx.secondLabel, t))
            cards.push(buildStatsCard('all', scopedAll, t('statsAllTime'), t))
            section.push(h('div', { key: 'cards', className: 'dsh-tokenlens-cards' }, cards))
            if (stats.providers.length > 0 || stats.models.length > 0) {
              section.push(
                h(
                  'button',
                  {
                    key: 'details-toggle',
                    type: 'button',
                    className: 'dsh-tokenlens-details-toggle',
                    'aria-expanded': state.showDetails === true,
                    onClick: () => toggleStatsDetails(),
                  },
                  Icon('layers', 13),
                  state.showDetails === true ? t('statsLessDetails') : t('statsMoreDetails'),
                ),
              )
            }

            // The right column owns the harness / provider / model detail blocks.
          }
        }
      } else if (state.statsError === null) {
        section.push(h('div', { key: 'loading', className: 'dsh-tokenlens-loading' }, t('statsLoading')))
      }
      return h(
        'div',
        {
          key: 'stats',
          className: `dsh-tokenlens-section dsh-tokenlens-stats${chartView ? ' dsh-tokenlens-stats-chart' : ''}`,
        },
        section,
      )
    }

    /**
     * Section 3 (right column): the 明细 blocks.
     *
     * The harness breakdown (with its unmapped note) is always listed, because it
     * explains WHERE the middle column's tokens came from. The DSH-only provider
     * split and top-model blocks follow the shared 更多明细 toggle, so a short
     * screen keeps the whole dialog inside the panel without a scrollbar.
     *
     * v0.22.0: in provider scope every block's second column is the provider's
     * effective window (sinceEffective) and the header reads 今日 / 最近X天 / 总计;
     * the all-harness scope keeps the fixed 最近30天 columns.
     */
    /** The wide chart section shown in the 明细 column (v0.25.1). */
    function buildStatsChartSection(state, ctx, t) {
      const { stats, scope } = ctx
      const generated = stats !== null ? formatClock(stats.generatedAt) : ''
      const section = [
        h(
          'div',
          { key: 'head', className: 'dsh-tokenlens-section-head' },
          h(
            'span',
            { className: 'dsh-tokenlens-section-title' },
            Icon('chart', 14),
            h('span', { key: 'label' }, t('statsTitle')),
          ),
          generated === '' ? null : h('span', { className: 'dsh-tokenlens-section-meta' }, t('statsGenerated', { time: generated })),
        ),
        h('div', { key: 'subtitle', className: 'dsh-tokenlens-subtitle' }, statsSubtitleText(stats, t)),
        h(
          'div',
          { key: 'scope', className: 'dsh-tokenlens-scope-row' },
          buildScopeSwitch(state, stats, scope, t),
        ),
      ]
      if (state.statsError !== null) {
        section.push(
          buildErrorBanner(
            state.statsError,
            t,
            () => {
              void requestStats({ fresh: true })
            },
            'stats-error',
          ),
        )
      }
      if (stats !== null) section.push(buildDailyChart(state, ctx, t))
      return h(
        'div',
        { key: 'chart-section', className: 'dsh-tokenlens-section dsh-tokenlens-stats dsh-tokenlens-chart-section' },
        section,
      )
    }

    /** One donut + ranked legend group of the 明细 row (v0.27.0). */
    function buildBreakdownDonutGroup(key, title, iconName, rows, t) {
      const top = rows
        .filter((row) => Number.isFinite(row.value) && row.value > 0)
        .sort((left, right) => right.value - left.value)
        .slice(0, 12)
      const total = top.reduce((sum, row) => sum + row.value, 0)
      if (top.length === 0 || total <= 0) return null
      const center = 48
      const radius = 38
      const circumference = 2 * Math.PI * radius
      let offset = 0
      const segments = top.map((row, index) => {
        const ratio = row.value / total
        const length = circumference * ratio
        const color = DONUT_PALETTE[index % DONUT_PALETTE.length]
        const dasharray =
          ratio >= 0.9995
            ? `${circumference} ${circumference}`
            : `${Math.max(0.01, length)} ${Math.max(0.01, circumference - length)}`
        const segment = h('circle', {
          key: `segment-${index}`,
          className: 'dsh-tokenlens-donut-segment',
          'data-donut-segment': String(index),
          'data-donut-label': row.label,
          'data-donut-value': String(row.value),
          'data-donut-ratio': ratio.toFixed(4),
          'data-donut-color': color,
          cx: center,
          cy: center,
          r: radius,
          fill: 'none',
          stroke: color,
          'stroke-width': 10,
          'stroke-dasharray': dasharray,
          'stroke-dashoffset': String(-offset),
          transform: `rotate(-90 ${center} ${center})`,
        })
        offset += length
        return segment
      })
      const legend = top.map((row, index) =>
        h(
          'div',
          { key: `legend-${index}`, className: 'dsh-tokenlens-donut-legend-row' },
          h('span', {
            className: 'dsh-tokenlens-donut-dot',
            style: { backgroundColor: DONUT_PALETTE[index % DONUT_PALETTE.length] },
            'aria-hidden': 'true',
          }),
          (() => {
            // v1.7.14/15: `deepseek-v4.1-flash (OC)` — the marker follows the name
            // so two rows with the same model id are still tellable apart.
            const chip = buildProviderChip(row.providerCode)
            return h(
              'span',
              {
                className: 'dsh-tokenlens-donut-legend-label',
                title:
                  row.providerLabel === undefined || row.providerLabel === ''
                    ? row.label
                    : `${row.providerLabel} · ${row.label}`,
              },
              chip === null ? row.label : [row.label, chip],
            )
          })(),
          h(
            'span',
            { className: 'dsh-tokenlens-donut-legend-percent' },
            t('percent', { percent: ((row.value / total) * 100).toFixed(1) }),
          ),
          h('span', { className: 'dsh-tokenlens-donut-legend-value' }, formatTokensPrecise(row.value)),
        ),
      )
      return h(
        'div',
        {
          key,
          className: 'dsh-tokenlens-chart-group dsh-tokenlens-donut-group',
          'data-breakdown-chart': key,
          'data-donut-group': key,
        },
        h(
          'div',
          { className: 'dsh-tokenlens-breakdown-head' },
          h('span', { className: 'dsh-tokenlens-head-label' }, Icon(iconName, 13), h('span', { key: 'label' }, title)),
        ),
        h(
          'div',
          { className: 'dsh-tokenlens-donut-wrap' },
          h(
            'div',
            { className: 'dsh-tokenlens-donut', 'data-donut': key },
            h(
              'svg',
              {
                className: 'dsh-tokenlens-donut-svg',
                viewBox: '0 0 96 96',
                width: 96,
                height: 96,
                'aria-hidden': 'true',
                focusable: 'false',
              },
              segments,
            ),
            h(
              'div',
              { className: 'dsh-tokenlens-donut-center' },
              h(
                'span',
                { className: 'dsh-tokenlens-donut-total', 'data-donut-total': key },
                formatTokensPrecise(total),
              ),
            ),
          ),
          h('div', { className: 'dsh-tokenlens-donut-legend' }, legend),
        ),
      )
    }

    /**
     * The 明细 column in chart mode: donut share charts + ranked legends.
     *
     * v1.2.0: a 今日 / 最近7天 / 最近X天 / 总计 window switch under the title picks
     * which stats window the three donuts aggregate (default 总计). The pills of
     * windows an old Host does not report are hidden; the state lives in the store
     * and, since v1.2.1, is persisted to the plugin settings.
     */
    function buildStatsDetailsCharts(state, ctx, t) {
      const { stats } = ctx
      if (stats === null) return null
      const windowKey = detailsWindowOf(state, ctx)
      const children = [
        h(
          'div',
          { key: 'head', className: 'dsh-tokenlens-section-head' },
          h(
            'span',
            { key: 'title', className: 'dsh-tokenlens-section-title' },
            Icon('layers', 14),
            h('span', { key: 'label' }, t('statsDetailsTitle')),
          ),
        ),
        buildDetailsWindowSwitch(state, ctx, t),
      ]
      const groups = []
      const harnessRows = scopedHarnessRows(ctx).map((row) => ({
        label: row.label,
        value: detailsWindowTotalOf(windowKey, row.buckets, ctx.secondBucketOf),
      }))
      const harnessChart = buildBreakdownDonutGroup('harness-chart', t('statsByHarness'), 'list', harnessRows, t)
      if (harnessChart !== null) groups.push(harnessChart)
      const providerRows = stats.providers.map((provider) => ({
        label: provider.label,
        value: detailsWindowTotalOf(windowKey, provider, ctx.secondBucketOf),
      }))
      const providerChart = buildBreakdownDonutGroup('provider-chart', t('statsByProvider'), 'server', providerRows, t)
      if (providerChart !== null) groups.push(providerChart)
      // The data-mode 明细 lists every top model (each row is annotated with its
      // own provider); the chart mode must not filter by the selected provider or
      // models from other providers silently disappear from the donut (v0.27.1).
      const modelRows = stats.models.map((model) => ({
        label: model.modelId,
        value: detailsWindowTotalOf(windowKey, model, ctx.secondModelOf),
        // v1.7.14/15: a model id shared by several providers is ambiguous — mark
        // it with the provider's short code, full name on the row title.
        providerLabel: providerDisplayLabelOf(stats, model.providerId),
        providerCode: providerShortCodeOf(stats, model.providerId),
      }))
      const modelChart = buildBreakdownDonutGroup('model-chart', t('statsTopModels'), 'cube', modelRows, t)
      if (modelChart !== null) groups.push(modelChart)
      if (groups.length > 0) {
        children.push(h('div', { key: 'charts', className: 'dsh-tokenlens-details-charts-grid' }, groups))
      } else {
        // An all-zero window renders no donut at all: keep the readable hint.
        children.push(h('div', { key: 'empty', className: 'dsh-tokenlens-hint' }, t('statsEmpty')))
      }
      return h(
        'div',
        {
          key: 'details',
          className: 'dsh-tokenlens-section dsh-tokenlens-details',
          'data-details-window': windowKey,
        },
        children,
      )
    }

    /**
     * The output-speed (TPS) trend card (v1.7.0, reworked in v1.7.7).
     *
     * Always the CURRENT provider's series (v1.7.7): the user reads this card as
     * "how fast is the model I am using right now", so it deliberately ignores
     * the 当前供应商 / 全部 Harness switch above it.
     *
     * `tps` is output tokens over the model's OWN request time (`step/start` to
     * `assistant/message`), so a step's tool calls do not dilute it — but
     * reasoning tokens are included in "output", which the hint says.
     *
     * Clicking a point drills into that day's 24 local hours (v1.7.7), the same
     * interaction the token chart uses for its daily bars.
     */
    function buildSpeedSection(state, ctx, t, axisDays) {
      // v1.7.7: always provider-scoped, whatever the scope tabs say.
      const series = ctx.currentRow?.speed ?? null
      const byDay = series === null ? [] : series.byDay
      const drilledDay = typeof state.speedDay === 'string' ? state.speedDay : null
      const drilled = drilledDay === null ? null : byDay.find((entry) => entry.day === drilledDay) ?? null
      // v1.7.7: being drilled into a day is a MODE, independent of whether that
      // day actually carries hourly samples — otherwise a day without them would
      // silently fall back to the daily chart instead of saying so.
      const hourlyMode = drilledDay !== null && drilled !== null
      const hourly = hourlyMode && Array.isArray(drilled.hours) ? drilled.hours : null
      // v1.13.0: in daily mode the TPS card draws on the axis shared with the
      // health card (a day with no TPS sample keeps its slot as a gap).
      const sharedAxis = Array.isArray(axisDays) && axisDays.length > 0 ? axisDays : null
      const byDayOf = new Map(byDay.map((entry) => [entry.day, entry]))
      const pointsSeries = hourlyMode
        ? hourly ?? []
        : sharedAxis !== null
          ? sharedAxis.map((day) => byDayOf.get(day) ?? null)
          : byDay
      const dailyMode = !hourlyMode
      const dayAt = (index) =>
        dailyMode ? (sharedAxis !== null ? sharedAxis[index] : pointsSeries[index]?.day) ?? null : null

      const head = h(
        'div',
        { key: 'head', className: 'dsh-tokenlens-section-head' },
        h(
          'span',
          { className: 'dsh-tokenlens-section-title' },
          Icon('chart', 14),
          t('statsSpeedTitle'),
        ),
        // While drilled in, the header says which day and offers a way back.
        hourly === null
          ? series !== null && series.total.tps !== null
            ? h(
                'span',
                { className: 'dsh-tokenlens-hint', 'data-speed-total': String(series.total.tps) },
                t('statsSpeedTotal', { tps: series.total.tps.toFixed(1) }),
                // v1.7.9: the wait the decode-only rate leaves out, stated rather
                // than hidden — it is often several seconds per step.
                series.total.steps > 0 && series.total.ttftSeconds > 0
                  ? h(
                      'span',
                      {
                        key: 'ttft',
                        className: 'dsh-tokenlens-speed-ttft',
                        'data-speed-ttft': String(series.total.ttftSeconds),
                      },
                      t('statsSpeedTtft', {
                        seconds: (series.total.ttftSeconds / series.total.steps).toFixed(1),
                      }),
                    )
                  : null,
              )
            : null
          : h(
              'span',
              { key: 'drill', className: 'dsh-tokenlens-hint', 'data-speed-drill': drilled.day },
              t('statsSpeedHourTitle', { date: drilled.day }),
              h(
                'button',
                {
                  key: 'back',
                  type: 'button',
                  className: 'dsh-tokenlens-link-button',
                  'data-speed-back': 'true',
                  onClick: () => clearSpeedDay(),
                },
                t('statsSpeedBack'),
              ),
            ),
      )

      const plotOf = () => {
        if (pointsSeries.length === 0) {
          return h(
            'div',
            { key: 'empty', className: 'dsh-tokenlens-chart-empty', 'data-speed-empty': 'true' },
            h('span', { key: 'hint', className: 'dsh-tokenlens-hint' }, t('statsSpeedEmpty')),
          )
        }
        if (!dailyMode) {
          // v1.7.12: the hourly view IS the same plot the token chart uses for its
          // day drill-down — same bar geometry, grid lines, axis labels, readout
          // and summary, so the two cards read identically. The only difference is
          // the unit (tok/s instead of tokens), the sample-size encoding, and that
          // an unmeasured hour keeps an empty slot instead of a zero-height bar.
          const hourPoints = Array.from({ length: 24 }, (_, hour) => {
            const entry = pointsSeries[hour] ?? null
            return { hour, total: entry === null || entry === undefined ? 0 : entry.tps ?? 0, entry }
          })
          const measured = hourPoints.filter((point) => point.entry !== null && point.entry !== undefined)
          let peakPoint = measured[0]
          for (const point of measured) if (point.total > peakPoint.total) peakPoint = point
          const weightedOutput = measured.reduce((sum, point) => sum + (point.entry.outputTokens ?? 0), 0)
          const weightedSeconds = measured.reduce((sum, point) => sum + (point.entry.seconds ?? 0), 0)
          const plot = buildChartPlot(state, hourPoints, {
            hoverIndex: state.speedHover ?? null,
            onHover: setSpeedHover,
            // An hour with no sample has nothing to report: do not let the pointer
            // land on its empty slot.
            skipEmptyHover: true,
            tickText: (value) => `${Math.round(value)}`,
            // v1.7.13: an hour axis wants finer ticks than the 6-label default —
            // every three hours, so a given hour is easy to locate.
            labelIndices: [0, 3, 6, 9, 12, 15, 18, 21, 23].filter((hour) => hour < hourPoints.length),
            bar: (point, index, meta) => {
              const entry = point.entry
              const measuredHere = entry !== null && entry !== undefined
              const height = measuredHere && meta.max > 0 ? Math.max(2, Math.round((point.total / meta.max) * 1000) / 10) : 0
              const steps = measuredHere ? entry.steps ?? 0 : 0
              const tier = measuredHere ? (steps >= 20 ? 'high' : steps >= 3 ? 'mid' : 'low') : 'none'
              return h(
                'div',
                {
                  key: `hour-${point.hour}`,
                  className: 'dsh-tokenlens-chart-bar-wrap',
                  'data-speed-bar': String(point.hour),
                  'data-sample-tier': tier,
                  'data-speed-tps': String(point.total),
                  'data-chart-hover': meta.hovered ? 'true' : 'false',
                  title: measuredHere
                    ? t('statsSpeedHourBarTitle', {
                        hour: chartHourLabel(point.hour),
                        tps: point.total.toFixed(1),
                        tokens: formatTokensPrecise(entry.outputTokens),
                        seconds: entry.seconds.toFixed(1),
                      })
                    : t('statsSpeedHourNoSample', { hour: chartHourLabel(point.hour) }),
                },
                h('div', {
                  className: 'dsh-tokenlens-chart-bar',
                  'data-empty': measuredHere ? 'false' : 'true',
                  'data-height': String(height),
                  style: { height: `${height}%` },
                }),
              )
            },
            xLabel: (point) => ({
              text: chartHourLabel(point.hour),
              attrs: { 'data-speed-xlabel': String(point.hour) },
            }),
            readout: (hovered) => {
              const entry = hovered.entry
              const parts = [
                `${chartDayLabel(drilled.day)} ${chartHourLabel(hovered.hour)} · ${hovered.total.toFixed(1)} tok/s`,
                ` · ${t('statsSpeedDetail', {
                  tokens: formatTokensPrecise(entry.outputTokens),
                  seconds: entry.seconds.toFixed(1),
                })}`,
              ]
              if (entry.steps > 0 && entry.ttftSeconds > 0) {
                parts.push(` · ${t('statsSpeedTtft', { seconds: (entry.ttftSeconds / entry.steps).toFixed(1) })}`)
              }
              if (entry.steps < 3) parts.push(` · ${t('statsSpeedSamplesLow', { steps: entry.steps })}`)
              return parts.join('')
            },
          })
          return h(
            'div',
            { key: 'hourly', className: 'dsh-tokenlens-chart dsh-tokenlens-speed-hourly', 'data-speed-plot': 'true' },
            plot,
            h(
              'div',
              { key: 'summary', className: 'dsh-tokenlens-chart-summary' },
              h(
                'span',
                { key: 'peak', 'data-speed-summary': 'peak' },
                t('statsSpeedPeakHours', {
                  tps: peakPoint.total.toFixed(1),
                  hour: chartHourLabel(peakPoint.hour),
                }),
              ),
              h(
                'span',
                { key: 'avg', 'data-speed-summary': 'avg' },
                t('statsSpeedTotal', {
                  tps: weightedSeconds > 0 ? (weightedOutput / weightedSeconds).toFixed(1) : '0.0',
                }),
              ),
            ),
          )
        }
        // The SVG scales to the card width; `preserveAspectRatio="none"` lets it
        // fill without keeping the viewBox ratio, and the hover targets are
        // transparent columns so nothing is distorted.
        const width = 320
        const height = 90
        const pad = 4
        const real = pointsSeries.filter((entry) => entry !== null)
        if (real.length === 0) {
          return h(
            'div',
            { key: 'empty', className: 'dsh-tokenlens-chart-empty', 'data-speed-empty': 'true' },
            h('span', { key: 'hint', className: 'dsh-tokenlens-hint' }, t('statsSpeedEmpty')),
          )
        }
        const peak = Math.max(...real.map((entry) => entry.tps ?? 0), 1)
        // v1.7.10: the trough gets its own guide line, so the axis states the
        // real minimum instead of an implied zero baseline.
        const trough = Math.min(...real.map((entry) => entry.tps ?? 0))
        const count = pointsSeries.length
        const stepX = count > 1 ? (width - pad * 2) / (count - 1) : 0
        const xOf = (index) => (count > 1 ? pad + stepX * index : width / 2)
        const yOf = (entry) => height - pad - ((entry.tps ?? 0) / peak) * (height - pad * 2)
        // Measured runs become solid segments. The daily series is contiguous by
        // construction (the Host only emits days with samples), so there is no
        // gap to bridge — and the hourly view is a bar chart (v1.7.11), where an
        // unmeasured hour simply has no column.
        let run = []
        const runs = []
        pointsSeries.forEach((entry, index) => {
          if (entry === null || entry === undefined) {
            if (run.length > 0) {
              runs.push(run)
              run = []
            }
            return
          }
          run.push({ x: xOf(index), y: yOf(entry), index })
        })
        if (run.length > 0) runs.push(run)
        const columnWidth = count > 1 ? stepX : width - pad * 2
        const columns = pointsSeries.map((entry, index) => {
          if (entry === null) return null
          const label = dailyMode
            ? t('statsSpeedBarTitle', {
                date: entry.day,
                tps: (entry.tps ?? 0).toFixed(1),
                tokens: formatTokensPrecise(entry.outputTokens),
                seconds: entry.seconds.toFixed(1),
              })
            : t('statsSpeedHourBarTitle', {
                hour: `${String(index).padStart(2, '0')}:00`,
                tps: (entry.tps ?? 0).toFixed(1),
                tokens: formatTokensPrecise(entry.outputTokens),
                seconds: entry.seconds.toFixed(1),
              })
          return h(
            'rect',
            {
              key: `hit-${index}`,
              x: Math.max(0, Math.min(width - 1, xOf(index) - columnWidth / 2)).toFixed(1),
              y: 0,
              width: Math.max(1, Math.min(columnWidth, width)).toFixed(1),
              height: String(height),
              fill: 'transparent',
              // In daily mode the column is also the drill-down target.
              ...(dailyMode ? { 'data-speed-day': entry.day, onClick: () => activateSpeedDay(entry.day) } : {}),
              'data-speed-tps': String(entry.tps ?? 0),
            },
            h('title', { key: 'tip' }, label),
          )
        })
        const lineNodes = runs.map((segment, index) => {
          const line = segment.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' ')
          const area =
            segment.length > 1
              ? `${segment[0].x.toFixed(1)},${(height - pad).toFixed(1)} ${line} ${segment[segment.length - 1].x.toFixed(1)},${(height - pad).toFixed(1)}`
              : null
          return [
            area === null
              ? null
              : h('polygon', {
                  key: `area-${index}`,
                  className: 'dsh-tokenlens-speed-area',
                  points: area,
                  fill: 'rgba(46,158,91,.18)',
                  'aria-hidden': 'true',
                }),
            h('polyline', {
              key: `line-${index}`,
              className: 'dsh-tokenlens-speed-line',
              points: line,
              fill: 'none',
              stroke: '#2e9e5b',
              'stroke-width': '1.6',
              'stroke-linecap': 'round',
              'stroke-linejoin': 'round',
              'vector-effect': 'non-scaling-stroke',
              'aria-hidden': 'true',
            }),
          ].filter(Boolean)
        })
        // v1.7.10: peak guide line, so the curve reads against the axis.
        const guideOf = (value, key, y) =>
          h('line', {
            key,
            className: 'dsh-tokenlens-speed-guide',
            x1: '0',
            x2: String(width),
            y1: y.toFixed(1),
            y2: y.toFixed(1),
            stroke: '#2e9e5b',
            'stroke-width': '1',
            'stroke-dasharray': '2 3',
            'stroke-opacity': '.5',
            'vector-effect': 'non-scaling-stroke',
            'data-guide': String(value),
            'aria-hidden': 'true',
          })
        const peakY = yOf({ tps: peak })
        const troughY = yOf({ tps: trough })
        // Daily-only from here: the hourly view is the shared bar plot above.
        const guides = [
          guideOf(peak, 'guide-peak', peakY),
          // Skip the trough line when it sits on top of the peak (a flat series).
          Math.abs(troughY - peakY) < 3 ? null : guideOf(trough, 'guide-trough', troughY),
        ].filter(Boolean)
        const svg = h(
          'svg',
          {
            key: 'svg',
            className: 'dsh-tokenlens-speed-svg',
            'data-speed-mode': dailyMode ? 'day' : 'hour',
            viewBox: `0 0 ${width} ${height}`,
            preserveAspectRatio: 'none',
            role: 'img',
            'aria-label': dailyMode ? t('statsSpeedTitle') : t('statsSpeedHourAria', { date: drilled.day }),
          },
          guides,
          lineNodes.flat(),
          columns.filter(Boolean),
        )
        // v1.13.0: the shared hovered DAY decides the index here too. The hourly
        // drill-down still hovers its own slot, but keeps the day highlighted.
        // A hovered day that has no TPS sample still occupies its slot on the
        // shared axis, so the index comes from the AXIS, not from a series scan.
        const hoverIndex = dailyMode
          ? sharedAxis !== null
            ? axisIndexOf(sharedAxis, state.hoverDay)
            : dayIndexOf(pointsSeries, state.hoverDay)
          : Number.isInteger(state.speedHover) && state.speedHover >= 0 && state.speedHover < count
            ? state.speedHover
            : null
        const hovered = hoverIndex === null ? null : pointsSeries[hoverIndex]
        const handleMove = (event) => {
          const index = chartIndexFromEvent(event, count)
          if (index === null) return
          if (dailyMode) {
            const day = dayAt(index)
            if (typeof day === 'string' && day !== '') setHoverDay(day)
            return
          }
          if (pointsSeries[index] === null || pointsSeries[index] === undefined) return
          store.set({ speedHover: index, hoverDay: drilled.day })
        }
        const handleLeave = () => {
          if (dailyMode) setHoverDay(null)
          else store.set({ speedHover: null, hoverDay: null })
        }
        // v1.7.10: the axis labels are PINNED to the guide lines' y positions
        // (peak, trough, zero) instead of being evenly distributed, so each dashed
        // line has its value next to it.
        const axisTick = (value, y, key) =>
          h(
            'span',
            {
              key,
              className: 'dsh-tokenlens-chart-tick dsh-tokenlens-speed-ytick',
              'data-speed-ytick': String(value),
              style: { top: `${(y / height) * 100}%` },
            },
            `${Math.round(value)}`,
          )
        const yAxis = h(
          'div',
          { key: 'y', className: 'dsh-tokenlens-speed-yaxis', 'aria-hidden': 'true' },
          axisTick(peak, peakY, 'tick-peak'),
          // The trough ruler only exists on the curve; bars are read against zero.
          Math.abs(troughY - peakY) >= 3 ? axisTick(trough, troughY, 'tick-trough') : null,
          axisTick(0, height - pad, 'tick-zero'),
        )
        const crosshair =
          hoverIndex === null
            ? null
            : h('div', {
                key: 'cross',
                className: 'dsh-tokenlens-chart-crosshair',
                'data-speed-crosshair': String(hoverIndex),
                'aria-hidden': 'true',
                style: { left: `${(xOf(hoverIndex) / width) * 100}%` },
              })
        const marker =
          hovered !== null && hovered !== undefined
            ? h('div', {
                key: 'dot',
                className: 'dsh-tokenlens-speed-dot',
                'aria-hidden': 'true',
                style: {
                  left: `${(xOf(hoverIndex) / width) * 100}%`,
                  top: `${(yOf(hovered) / height) * 100}%`,
                },
              })
            : null
        const readoutLabel = hovered?.day ?? (hoverIndex === null ? '' : dayAt(hoverIndex) ?? '')
        const readout =
          hoverIndex === null
            ? null
            : hovered === null || hovered === undefined
              ? h(
                  'div',
                  {
                    key: 'readout',
                    className: 'dsh-tokenlens-chart-readout',
                    'data-speed-readout': 'true',
                    'data-speed-readout-empty': 'true',
                    role: 'status',
                    style: chartReadoutStyle(hoverIndex, count),
                  },
                  t('statsSpeedNoSampleDay', { day: chartDayLabel(readoutLabel) }),
                )
              : h(
                  'div',
                  {
                    key: 'readout',
                    className: 'dsh-tokenlens-chart-readout',
                    'data-speed-readout': 'true',
                    role: 'status',
                    // v1.7.26: same edge-aware anchoring as the shared plot.
                    style: chartReadoutStyle(hoverIndex, count),
                  },
                  `${readoutLabel} · ${(hovered.tps ?? 0).toFixed(1)} tok/s`,
                  ` · ${t('statsSpeedDetail', {
                    tokens: formatTokensPrecise(hovered.outputTokens),
                    seconds: hovered.seconds.toFixed(1),
                  })}`,
                  // v1.7.9: the first-token wait, when this bucket has samples.
                  hovered.steps > 0 && hovered.ttftSeconds > 0
                    ? ` · ${t('statsSpeedTtft', { seconds: (hovered.ttftSeconds / hovered.steps).toFixed(1) })}`
                    : null,
                )
        // v1.7.10: labels are placed under their OWN point, so a 6-day curve shows
        // all six dates. Reuses the token chart's index picker for consistency.
        const labelIndices = chartXLabelIndices(count)
        const axis = h(
          'div',
          { key: 'axis', className: 'dsh-tokenlens-speed-axis', 'aria-hidden': 'true' },
          labelIndices.map((index) => {
            const entry = pointsSeries[index]
            const text = (dayAt(index) ?? entry?.day ?? '').slice(5)
            return h(
              'span',
              {
                key: `x-${index}`,
                'data-speed-xlabel': String(index),
                style: { left: `${(xOf(index) / width) * 100}%` },
              },
              text,
            )
          }),
        )
        return h(
          'div',
          { key: 'plot', className: 'dsh-tokenlens-speed-body' },
          yAxis,
          h(
            'div',
            {
              key: 'plotarea',
              className: 'dsh-tokenlens-speed-plot',
              'data-speed-mode': dailyMode ? 'day' : 'hour',
              onMouseMove: handleMove,
              onMouseLeave: handleLeave,
              onPointerMove: handleMove,
              onPointerLeave: handleLeave,
            },
            svg,
            crosshair,
            marker,
            readout,
            axis,
          ),
        )
      }

      // A drilled-in day with no hourly samples explains itself instead of
      // silently drawing nothing.
      const allEmpty =
        pointsSeries.length === 0 || pointsSeries.every((entry) => entry === null || entry === undefined)
      const body = allEmpty
        ? h(
            'div',
            { key: 'empty', className: 'dsh-tokenlens-chart-empty', 'data-speed-empty': 'true' },
            h('span', { key: 'hint', className: 'dsh-tokenlens-hint' }, hourlyMode ? t('statsSpeedHourEmpty') : t('statsSpeedEmpty')),
          )
        : plotOf()

      // v1.7.11: the bar fill encodes sample size, so it needs a key.
      const legend = dailyMode
        ? null
        : h(
            'div',
            { key: 'legend', className: 'dsh-tokenlens-speed-legend', 'data-speed-legend': 'true' },
            h('span', { key: 'label', className: 'dsh-tokenlens-speed-legend-title' }, t('statsSpeedSamples')),
            ...[
              ['high', t('statsSpeedSamplesHigh')],
              ['mid', t('statsSpeedSamplesMid')],
              ['low', t('statsSpeedSamplesLowLabel')],
            ].map(([tier, text]) =>
              h(
                'span',
                { key: tier, className: 'dsh-tokenlens-speed-legend-item' },
                h('i', { className: 'dsh-tokenlens-speed-legend-swatch', 'data-sample-tier': tier }),
                text,
              ),
            ),
          )

      return h(
        'div',
        { key: 'speed', className: 'dsh-tokenlens-section', 'data-speed-section': 'true' },
        head,
        h(
          'div',
          { key: 'hint', className: 'dsh-tokenlens-subtitle' },
          dailyMode ? t('statsSpeedHint') : t('statsSpeedHourHint'),
        ),
        body,
        legend,
      )
    }
    function buildStatsDetails(state, ctx, t) {
      const { stats, hasMonth } = ctx
      if (stats === null) return null
      if (state.statsView === 'chart') {
        try {
          return buildStatsDetailsCharts(state, ctx, t)
        } catch {
          return h(
            'div',
            { key: 'details', className: 'dsh-tokenlens-section dsh-tokenlens-details' },
            h(
              'div',
              { className: 'dsh-tokenlens-section-head' },
              h('span', { className: 'dsh-tokenlens-section-title' }, t('statsDetailsTitle')),
            ),
            h('div', { className: 'dsh-tokenlens-hint' }, t('statsEmpty')),
          )
        }
      }
      const children = [
        h(
          'div',
          { key: 'head', className: 'dsh-tokenlens-section-head' },
          h(
            'span',
            { key: 'title', className: 'dsh-tokenlens-section-title' },
            Icon('layers', 14),
            h('span', { key: 'label' }, t('statsDetailsTitle')),
          ),
        ),
      ]
      // v0.30.0 layout (reconstructed): the three breakdown groups are three
      // FULL-WIDTH blocks stacked vertically inside the full-width 明细 card.
      // Each block keeps its icon/title head and one real full-width HTML table.
      const blocks = []
      const harnessChildren = harnessColumnChildren(ctx, t)
      if (harnessChildren.length > 0) {
        blocks.push(
          h(
            'div',
            { key: 'harness-block', className: 'dsh-tokenlens-details-block', 'data-details-block': 'harness' },
            harnessChildren,
          ),
        )
      }
      if (state.showDetails === true && stats.providers.length > 0) {
        const providerRows = stats.providers
          .slice(0, MAX_PROVIDER_ROWS)
          .map((provider) =>
            buildDetailsTableItem(provider.label, detailsTableValues(provider, ctx, ctx.secondBucketOf), {
              key: provider.providerId,
              title: provider.label,
              attrs: { className: 'dsh-tokenlens-details-table-row dsh-tokenlens-breakdown-row' },
            }),
          )
        blocks.push(
          h(
            'div',
            { key: 'providers-block', className: 'dsh-tokenlens-details-block', 'data-details-block': 'providers' },
            h(
              'div',
              { key: 'head', className: 'dsh-tokenlens-breakdown-head' },
              h(
                'span',
                { className: 'dsh-tokenlens-head-label' },
                Icon('server', 13),
                h('span', { key: 'label' }, t('statsByProvider')),
              ),
            ),
            buildDetailsTable(detailsTableColumns(ctx, t, 'standard'), providerRows, 'dsh-tokenlens-breakdown', t('statsNameColProvider')),
          ),
        )
      }
      if (state.showDetails === true && stats.models.length > 0) {
        const modelRows = stats.models
          .slice(0, MAX_MODEL_ROWS)
          .map((model) =>
            buildDetailsTableItem(model.modelId, detailsTableValues(model, ctx, ctx.secondModelOf, 'model'), {
              key: model.key,
              title: `${providerDisplayLabelOf(stats, model.providerId)} · ${model.modelId}`,
              // v1.7.14/15: same short-code marker as the donut legend.
              suffix: buildProviderChip(providerShortCodeOf(stats, model.providerId)),
              attrs: { className: 'dsh-tokenlens-details-table-row dsh-tokenlens-model-row' },
            }),
          )
        blocks.push(
          h(
            'div',
            { key: 'models-block', className: 'dsh-tokenlens-details-block', 'data-details-block': 'models' },
            h(
              'div',
              { key: 'head', className: 'dsh-tokenlens-breakdown-head' },
              h(
                'span',
                { className: 'dsh-tokenlens-head-label' },
                Icon('cube', 13),
                h('span', { key: 'label' }, t('statsTopModels')),
              ),
            ),
            buildDetailsTable(detailsTableColumns(ctx, t, 'model'), modelRows, 'dsh-tokenlens-models', t('statsNameColModel')),
          ),
        )
      }
      if (blocks.length > 0) {
        // v0.30.1: one row of three ordered columns; a single block (collapsed
        // details) simply fills the row.
        const threeColumns = blocks.length >= 3
        children.push(
          h(
            'div',
            {
              key: 'columns',
              className: 'dsh-tokenlens-details-columns',
              'data-details-columns': 'true',
              style: threeColumns
                ? { gridTemplateColumns: 'minmax(320px,1fr) minmax(0,1.15fr) minmax(0,1.35fr)' }
                : undefined,
            },
            blocks,
          ),
        )
      }
      if (children.length === 1) return null
      return h('div', { key: 'details', className: 'dsh-tokenlens-section dsh-tokenlens-details' }, children)
    }

    // ---------------------------------------------------------------------
    // Provider management page builders (v0.9.0).
    // ---------------------------------------------------------------------

    /** The kind badge text of one provider. */
    function providerKindLabel(kind, t) {
      if (kind === 'windows') return t('providerKindWindows')
      if (kind === 'balance') return t('providerKindBalance')
      return t('providerKindUnknown')
    }

    /** A localized error line: the known code plus the Host's own message when new. */
    function managementErrorText(rawError, t) {
      const error = normalizeError(rawError)
      const localized = describeError(error, t)
      const detail = error.message.trim()
      return detail !== '' && detail !== localized ? `${localized} · ${detail}` : localized
    }

    /** A one-line summary of the snapshot a providerTest answered with. */
    function providerSnapshotSummary(raw, t) {
      const snapshot = normalizeSnapshot(raw)
      if (snapshot === null) return ''
      const parts = []
      if (snapshot.windows !== null) {
        for (const id of WINDOW_ORDER) {
          const window = snapshot.windows[id]
          if (window !== null && window.percent !== null) {
            parts.push(`${rowLabel(id, t)} ${formatPercent(window.percent, t)}`)
          }
        }
      }
      if (snapshot.balance !== null) parts.push(formatMoney(snapshot.balance.amount, snapshot.balance.currency))
      return parts.join(' · ')
    }

    /** Where the status line of one provider row comes from. */
    function providerRowStatus(provider, management, t) {
      const test = management.rowTest[provider.providerId] ?? null
      if (test !== null) {
        if (test.phase === 'testing') return { phase: 'testing', label: t('providerStatusTesting'), message: '' }
        if (test.phase === 'ok') {
          return {
            phase: 'ok',
            label: t('providerStatusOk'),
            message: providerSnapshotSummary(test.snapshot, t),
          }
        }
        return { phase: 'error', label: t('providerStatusError'), message: managementErrorText(test.error, t) }
      }
      const rowError = management.rowError[provider.providerId] ?? null
      if (rowError !== null) {
        return { phase: 'error', label: t('providerStatusError'), message: managementErrorText(rowError, t) }
      }
      if (provider.enabled !== true) return { phase: 'disabled', label: t('providerStatusDisabled'), message: '' }
      if (provider.hasKey === true) {
        const source =
          provider.keySource !== '' && provider.keySource !== 'none'
            ? t('providerKeySource', { source: provider.keySource })
            : ''
        return { phase: 'configured', label: t('providerStatusConfigured'), message: source }
      }
      return { phase: 'missing-key', label: t('providerStatusMissingKey'), message: '' }
    }

    /** The 1–2 character avatar badge of one provider (shortLabel, else raw id). */
    function providerAvatarText(provider) {
      const raw = (typeof provider?.shortLabel === 'string' && provider.shortLabel.trim() !== ''
        ? provider.shortLabel
        : typeof provider?.providerId === 'string' && provider.providerId !== ''
          ? provider.providerId
          : '?'
      ).trim()
      const chars = Array.from(raw).slice(0, 2).join('')
      return chars === '' ? '?' : chars.toUpperCase()
    }

    /** A deterministic avatar color from the provider id (same id ⇒ same hue). */
    function providerAvatarColor(providerId) {
      const text = typeof providerId === 'string' ? providerId : ''
      let hash = 0
      for (let index = 0; index < text.length; index += 1) {
        hash = (hash * 33 + text.charCodeAt(index)) % 360
      }
      return `hsl(${hash}, 46%, 34%)`
    }

    /** The icon of a provider kind badge. */
    function providerKindIcon(kind) {
      if (kind === 'windows') return 'windows'
      if (kind === 'balance') return 'coin'
      return 'info'
    }

    /** The icon of a provider status pill. */
    function providerStatusIcon(phase) {
      if (phase === 'configured' || phase === 'ok') return 'check'
      if (phase === 'error') return 'alert'
      if (phase === 'testing') return 'spinner'
      if (phase === 'disabled') return 'ban'
      return 'key'
    }

    /** The 管理 button that switches the dialog body to the management page. */
    function buildManageButton(state, t) {
      return h(
        'div',
        { key: 'manage-toolbar', className: 'dsh-tokenlens-toolbar' },
        buildStatsViewToggle(state, t),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-tokenlens-manage',
            title: t('manageOpenHint'),
            'aria-label': t('manageOpen'),
            onClick: () => openManagement(),
          },
          Icon('gear', 13),
          t('manageOpen'),
        ),
      )
    }

    /** The back arrow of the management page. */
    function buildManagementToolbar(t) {
      return h(
        'div',
        { key: 'manage-toolbar', className: 'dsh-tokenlens-toolbar dsh-tokenlens-toolbar-back' },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-tokenlens-back',
            title: t('manageBackHint'),
            'aria-label': t('manageBack'),
            onClick: () => closeManagement(),
          },
          t('manageBack'),
        ),
      )
    }

    /** One labelled text field of a provider editor. */
    function buildProviderUrlField(provider, management, t, options) {
      const draft = providerDraftOf(provider, management)
      const disabled = management.busy[provider.providerId] !== undefined
      return h(
        'div',
        { key: options.key, className: 'dsh-tokenlens-field' },
        h('span', { className: 'dsh-tokenlens-field-label' }, options.label),
        h('input', {
          type: 'text',
          className: `dsh-tokenlens-input ${options.className}`,
          [options.dataAttr]: provider.providerId,
          value: typeof draft[options.field] === 'string' ? draft[options.field] : '',
          placeholder: options.placeholder,
          disabled,
          autoComplete: 'off',
          spellCheck: false,
          'aria-label': options.label,
          onChange: (event) => updateProviderDraft(provider, options.field, event?.target?.value),
        }),
      )
    }

    /** The character count the Host validates (the Host compares `.length`). */
    function providerNameLength(value) {
      return (typeof value === 'string' ? value.trim() : '').length
    }

    /**
     * One write-only credential field (v1.3.9).
     *
     * The Host never sends a stored secret back, so the input always starts empty
     * and its placeholder reports whether a value is already saved. Typing a new
     * value stages `{apiKey}` on the draft; the save button then sends it once,
     * and a successful save clears it again (the Host keeps the secret).
     */
    function buildProviderSecretField(provider, management, t, options) {
      const providerId = provider.providerId
      const draft = providerDraftOf(provider, management)
      const disabled = management.busy[providerId] !== undefined
      const value = typeof draft[options.field] === 'string' ? draft[options.field] : ''
      return h(
        'div',
        { key: options.key, className: 'dsh-tokenlens-field' },
        h(
          'div',
          { className: 'dsh-tokenlens-field-head' },
          h('span', { className: 'dsh-tokenlens-field-label' }, options.label),
          h('span', { className: 'dsh-tokenlens-field-hint' }, options.hint),
        ),
        h('input', {
          type: 'password',
          className: `dsh-tokenlens-input ${options.className}`,
          [options.dataAttr]: providerId,
          value,
          placeholder: options.placeholder,
          disabled,
          autoComplete: 'off',
          spellCheck: false,
          'aria-label': options.label,
          onChange: (event) => updateProviderDraft(provider, options.field, event?.target?.value),
        }),
      )
    }

    /**
     * One editable name field (v0.12.0): a text input capped at the Host limit,
     * with a permanent limit hint and an inline error while the draft is longer
     * than allowed (the Host validates again and reports HTTP 500 on save).
     */
    function buildProviderNameField(provider, management, t, options) {
      const providerId = provider.providerId
      const draft = providerDraftOf(provider, management)
      const disabled = management.busy[providerId] !== undefined
      const value = typeof draft[options.field] === 'string' ? draft[options.field] : ''
      const tooLong = providerNameLength(value) > options.maxLength
      return h(
        'div',
        { key: options.key, className: 'dsh-tokenlens-field' },
        h(
          'div',
          { className: 'dsh-tokenlens-field-head' },
          h('span', { className: 'dsh-tokenlens-field-label' }, options.label),
          h('span', { className: 'dsh-tokenlens-field-hint' }, options.hint),
        ),
        h('input', {
          type: 'text',
          className: `dsh-tokenlens-input ${options.className}`,
          [options.dataAttr]: providerId,
          value,
          maxLength: options.maxLength,
          placeholder: options.placeholder,
          disabled,
          autoComplete: 'off',
          spellCheck: false,
          'aria-label': options.label,
          'aria-invalid': tooLong ? 'true' : 'false',
          onChange: (event) => updateProviderDraft(provider, options.field, event?.target?.value),
        }),
        tooLong
          ? h(
              'div',
              { className: 'dsh-tokenlens-field-hint dsh-tokenlens-field-error', 'data-kind': 'error' },
              options.tooLongText,
            )
          : null,
      )
    }

    /**
     * The compact note that replaces the (removed) API-key and Base-URL inputs of a
     * DSH-managed provider (v0.14.0): its key and endpoint are inherited from the
     * DSH model-settings route named in the note.
     */
    function buildDshInheritedRow(provider, t) {
      return h(
        'div',
        {
          key: 'dsh-inherited',
          className: 'dsh-tokenlens-dsh-inherited',
          'data-provider-inherited': provider.providerId,
        },
        Icon('server', 12),
        h(
          'span',
          { key: 'text', className: 'dsh-tokenlens-dsh-inherited-text' },
          t('providerDshInherited', { provider: provider.dshProviderId }),
        ),
      )
    }

    /**
     * The hint shown for a provider with no route in the DSH model settings
     * (v0.14.0). The page offers no key or base-URL inputs at all: the user adds
     * the provider under DSH 「设置 → 模型服务」 and the plugin reuses that route.
     */
    function buildDshUnmanagedRow(provider, t) {
      return h(
        'div',
        {
          key: 'dsh-unmanaged',
          className: 'dsh-tokenlens-dsh-unmanaged',
          'data-provider-unmanaged': provider.providerId,
        },
        Icon('info', 12),
        h(
          'span',
          { key: 'text', className: 'dsh-tokenlens-dsh-unmanaged-text' },
          t('providerDshUnmanaged', { provider: provider.providerId }),
        ),
      )
    }

    /**
     * The expanded editor of one provider: the inherited-model-settings hint, the
     * editable names, the display-only console URL, save and test. No credential
     * input is rendered for any provider (v0.14.0).
     */
    function buildProviderEditor(provider, management, t) {
      const providerId = provider.providerId
      const draft = providerDraftOf(provider, management)
      const busy = management.busy[providerId] ?? null
      const accountService = providerUsesAccountService(provider)
      const dirty = Object.keys(providerUpdatePatch(provider, draft)).length > 0
      // v0.16.0: a user-declared custom adapter explains its own provenance; the
      // built-in providers keep the v0.14.0 credential-free rows (DSH inherit /
      // account service / "add the route in DSH" hint).
      const custom = provider.custom === true
      // v0.14.0: credentials and endpoints are never edited on this page. A provider
      // backed by a DSH model-settings route shows the inherited note; the account
      // service (deepseek-account) keeps its own service hint; every other provider
      // gets a hint naming the DSH route id it should be added under.
      const dshManaged = providerUsesDshModelSettings(provider) && accountService !== true
      const sourceRow = custom
        ? h(
            'div',
            { key: 'custom-hint', className: 'dsh-tokenlens-hint dsh-tokenlens-custom-hint', 'data-custom-hint': providerId },
            Icon('tag', 12),
            h('span', { key: 'text', className: 'dsh-tokenlens-custom-hint-text' }, t('customProviderHint')),
            provider.note !== ''
              ? h('span', { key: 'note', className: 'dsh-tokenlens-custom-note' }, provider.note)
              : null,
          )
        : accountService
          ? h(
              'div',
              { key: 'account-service', className: 'dsh-tokenlens-hint dsh-tokenlens-account-hint', 'data-kind': 'account-service' },
              t('providerKeyService'),
            )
          : dshManaged
            ? buildDshInheritedRow(provider, t)
            : buildDshUnmanagedRow(provider, t)
      const fields = [
        sourceRow,
        // v1.3.9: Open Design's Control Key cannot come from the DSH model
        // settings (that route holds the inference key, which the billing API
        // rejects), so this one provider gets a write-only credential input.
        provider.supportsWorkspaceId === true
          ? buildProviderSecretField(provider, management, t, {
              key: 'apiKey',
              className: 'dsh-tokenlens-controlkey-input',
              dataAttr: 'data-provider-controlkey',
              field: 'apiKey',
              placeholder: provider.hasKey === true ? t('providerControlKeySaved') : t('providerControlKeyPlaceholder'),
              label: t('providerControlKey'),
              hint: t('providerControlKeyHint'),
            })
          : // v1.6.5: Xiaomi MiMo's quota console is cookie-authenticated, so it gets
            // the same write-only slot with a cookie-specific label and hint (the
            // inference key is explicitly NOT usable, and the cookie expires daily).
            provider.supportsConsoleCookie === true
            ? buildProviderSecretField(provider, management, t, {
                key: 'apiKey',
                className: 'dsh-tokenlens-controlkey-input dsh-tokenlens-consolecookie-input',
                dataAttr: 'data-provider-consolecookie',
                field: 'apiKey',
                placeholder:
                  provider.hasKey === true ? t('providerConsoleCookieSaved') : t('providerConsoleCookiePlaceholder'),
                label: t('providerConsoleCookie'),
                hint: t('providerConsoleCookieHint'),
              })
            : null,
        buildProviderNameField(provider, management, t, {
          key: 'shortLabel',
          className: 'dsh-tokenlens-shortlabel-input',
          dataAttr: 'data-provider-shortlabel',
          field: 'shortLabel',
          label: t('providerShortLabel'),
          hint: t('providerShortLabelHint'),
          placeholder: provider.shortLabel,
          maxLength: PROVIDER_SHORT_LABEL_MAX,
          tooLongText: t('providerShortLabelTooLong'),
        }),
        buildProviderNameField(provider, management, t, {
          key: 'label',
          className: 'dsh-tokenlens-label-input',
          dataAttr: 'data-provider-label',
          field: 'label',
          label: t('providerFullName'),
          hint: t('providerFullNameHint'),
          placeholder: provider.label,
          maxLength: PROVIDER_LABEL_MAX,
          tooLongText: t('providerFullNameTooLong'),
        }),
        // The console URL is a display link, not a credential: it stays editable.
        buildProviderUrlField(provider, management, t, {
          key: 'consoleUrl',
          className: 'dsh-tokenlens-consoleurl-input',
          dataAttr: 'data-provider-consoleurl',
          field: 'consoleUrl',
          label: t('providerConsoleURL'),
          placeholder: t('providerConsoleURLPlaceholder'),
        }),
        // v1.3.5: only workspace-scoped adapters (Open Design) ask for a
        // workspace id; every other provider renders no field at all.
        provider.supportsWorkspaceId === true
          ? buildProviderNameField(provider, management, t, {
              key: 'workspaceId',
              className: 'dsh-tokenlens-workspaceid-input',
              dataAttr: 'data-provider-workspaceid',
              field: 'workspaceId',
              label: t('providerWorkspaceId'),
              hint: t('providerWorkspaceIdHint'),
              placeholder: t('providerWorkspaceIdPlaceholder'),
              maxLength: 120,
              tooLongText: t('providerWorkspaceIdTooLong'),
            })
          : null,
      ]
      const actions = h(
        'div',
        { key: 'actions', className: 'dsh-tokenlens-editor-actions' },
        custom
          ? h(
              Button,
              {
                variant: 'outline',
                className: 'dsh-tokenlens-custom-delete',
                'data-custom-delete': providerId,
                title: t('customDeleteHint'),
                disabled: busy !== null,
                onClick: () => {
                  void requestCustomProviderDelete(providerId)
                },
              },
              Icon('trash', 12),
              busy === 'deleting' ? t('customDeleting') : t('customDelete'),
            )
          : null,
        h(
          Button,
          {
            variant: 'outline',
            className: 'dsh-tokenlens-restore-labels',
            title: t('providerRestoreNamesHint'),
            disabled: busy !== null,
            onClick: () => restoreProviderNames(provider),
          },
          Icon('trash', 12),
          t('providerRestoreNames'),
        ),
        h(
          Button,
          {
            variant: 'primary',
            className: 'dsh-tokenlens-save',
            disabled: busy !== null || dirty === false,
            onClick: () => saveProviderDraft(provider),
          },
          Icon('save', 12),
          busy === 'saving' ? t('providerSaving') : t('providerSave'),
        ),
        h(
          Button,
          {
            variant: 'outline',
            className: 'dsh-tokenlens-test',
            disabled: busy !== null,
            onClick: () => {
              void requestProviderTest(providerId)
            },
          },
          Icon('bolt', 12),
          busy === 'testing' ? t('providerTesting') : t('providerTest'),
        ),
      )
      return h('div', { className: 'dsh-tokenlens-editor', 'data-provider-editor': providerId }, [...fields, actions])
    }

    /** One provider card: name, kind badge, enable toggle, status and (when expanded) editor. */
    function buildProviderRow(provider, management, t) {
      const providerId = provider.providerId
      const expanded = management.editingId === providerId
      const busy = management.busy[providerId] ?? null
      const status = providerRowStatus(provider, management, t)
      // Deterministic five-column header (v0.12.0): avatar | name | kind | status |
      // enable. Every column is non-wrapping and the name column truncates, so all
      // 13 cards line up and no status pill can wrap onto a second row.
      const children = [
        h(
          'div',
          { key: 'head', className: 'dsh-tokenlens-provider-head' },
          h(
            'span',
            {
              className: 'dsh-tokenlens-avatar',
              'data-provider-avatar': providerId,
              style: { backgroundColor: providerAvatarColor(providerId) },
              'aria-hidden': 'true',
            },
            providerAvatarText(provider),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-tokenlens-provider-toggle',
              'data-provider-toggle': providerId,
              'aria-expanded': expanded ? 'true' : 'false',
              onClick: () => toggleProviderEditor(provider),
            },
            h('span', { className: 'dsh-tokenlens-provider-name' }, provider.label),
          ),
          h(
            'span',
            { className: 'dsh-tokenlens-kind', 'data-kind': provider.kind },
            Icon(providerKindIcon(provider.kind), 11),
            h('span', { key: 'label' }, providerKindLabel(provider.kind, t)),
          ),
          h(
            'span',
            { className: 'dsh-tokenlens-provider-status', 'data-state': status.phase },
            Icon(providerStatusIcon(status.phase), 11),
            h('span', { key: 'label' }, status.label),
          ),
          h(
            'label',
            { className: 'dsh-tokenlens-enabled-wrap', title: t('providerEnableHint', { provider: provider.label }) },
            h('input', {
              type: 'checkbox',
              className: 'dsh-tokenlens-enabled',
              'data-provider-enabled': providerId,
              checked: provider.enabled === true,
              disabled: busy !== null,
              'aria-label': t('providerEnableHint', { provider: provider.label }),
              onChange: (event) => setProviderEnabled(provider, event?.target?.checked === true),
            }),
            h('span', { className: 'dsh-tokenlens-enabled-label' }, t('providerEnabled')),
          ),
        ),
      ]
      // Both labels stay visible (v0.10.0): the global style switch above picks
      // which one the composer chip shows, so users can see both readings.
      children.push(
        h(
          'div',
          { key: 'labels', className: 'dsh-tokenlens-provider-labels' },
          Icon('tag', 11),
          h('span', { key: 'text' }, t('providerBothLabels', { short: provider.shortLabel, full: provider.label })),
          provider.builtin === true ? h('span', { key: 'builtin', className: 'dsh-tokenlens-builtin' }, t('providerBuiltin')) : null,
          provider.custom === true
            ? h(
                'span',
                { key: 'custom-badge', className: 'dsh-tokenlens-builtin dsh-tokenlens-custom-badge', 'data-custom-badge': providerId },
                t('customProviderBadge'),
              )
            : null,
          // v0.23.0 subscription pill, right next to the 内置/自定义 badge.
          h(
            'span',
            {
              key: 'subscription',
              className: 'dsh-tokenlens-subscription-badge',
              'data-kind': provider.subscribed === true ? 'subscribed' : 'unsubscribed',
              'data-provider-subscription': providerId,
              'data-subscribed': provider.subscribed === true ? 'true' : 'false',
              title: provider.subscribed === true ? t('providerSubscribedHint') : t('providerNotSubscribedHint'),
            },
            provider.subscribed === true ? t('providerSubscribed') : t('providerNotSubscribed'),
          ),
        ),
      )
      if (status.message !== '') {
        children.push(
          h('div', { key: 'status-message', className: 'dsh-tokenlens-provider-message', 'data-kind': status.phase }, status.message),
        )
      }
      if (expanded) children.push(buildProviderEditor(provider, management, t))
      return h(
        'div',
        {
          key: providerId,
          className: 'dsh-tokenlens-provider-card',
          'data-provider': providerId,
          'data-editing': expanded ? 'true' : 'false',
        },
        children,
      )
    }

    /** One labelled segmented row of the 插件设置 tab (v0.29.0). */
    function buildSettingsRow(state, t, field, label, options) {
      const management = state.management
      const busy = management.settingsBusy === true
      const active = currentPluginSettings()[field]
      return h(
        'div',
        { key: field, className: 'dsh-tokenlens-settings-row', 'data-settings-row': field },
        h('span', { className: 'dsh-tokenlens-field-label dsh-tokenlens-settings-label' }, label),
        h(
          'div',
          { className: 'dsh-tokenlens-scope dsh-tokenlens-settings-options', role: 'group', 'aria-label': label },
          options.map((option) =>
            h(
              'button',
              {
                key: String(option.value),
                type: 'button',
                className: `dsh-tokenlens-scope-option dsh-tokenlens-settings-option${field === 'labelStyle' ? ' dsh-tokenlens-label-style-option' : ''}`,
                'data-setting': field,
                // A boolean row (updateCheck) is stringified so `data-*` matches
                // the real DOM; the string rows keep their wire value verbatim.
                'data-value': typeof option.value === 'string' ? option.value : String(option.value),
                'data-label-style': field === 'labelStyle' ? option.value : undefined,
                'data-active': active === option.value ? 'true' : 'false',
                'aria-pressed': active === option.value ? 'true' : 'false',
                disabled: busy,
                onClick: () => {
                  if (busy || active === option.value) return
                  savePluginSetting(field, option.value)
                },
              },
              Icon(option.icon, 12),
              option.label,
            ),
          ),
        ),
      )
    }

    /** The npm page the update links open (the Host-advertised one when present). */
    function updatePackageUrlOf(state) {
      return typeof state?.updatePackageUrl === 'string' && state.updatePackageUrl !== ''
        ? state.updatePackageUrl
        : NPM_PACKAGE_URL
    }

    /**
     * The 「更新检查」 status line: checking → failed → update available → up to
     * date → never checked. `data-update-status` names the branch for tests and
     * styling; the error branch keeps a 重试 action only when retryable.
     */
    function buildUpdateStatusLine(state, t) {
      const update = state.update
      const packageUrl = updatePackageUrlOf(state)
      const line = (kind, children) =>
        h(
          'div',
          {
            key: 'update-status',
            className: 'dsh-tokenlens-update-status',
            'data-update-status': kind,
            'data-kind': kind,
            role: 'status',
          },
          Icon(kind === 'error' ? 'alert' : kind === 'available' ? 'bolt' : kind === 'latest' ? 'check' : 'info', 12),
          children,
        )
      if (state.updateChecking === true) {
        return line('checking', h('span', { key: 'text' }, t('updateChecking')))
      }
      if (update !== null && update.error !== null) {
        return line('error', [
          h('span', { key: 'text' }, t('updateCheckFailed')),
          h('span', { key: 'detail', className: 'dsh-tokenlens-update-error-detail', title: update.error.message }, managementErrorText(update.error, t)),
          update.error.retryable === true
            ? h(
                'button',
                {
                  key: 'retry',
                  type: 'button',
                  className: 'dsh-tokenlens-update-retry',
                  'data-update-retry': 'true',
                  onClick: () => {
                    void requestUpdateCheck()
                  },
                },
                t('retry'),
              )
            : null,
        ])
      }
      if (update !== null && update.available === true) {
        return line('available', [
          h('span', { key: 'text' }, t('updateAvailable', { latest: update.latest, current: update.current })),
          h(
            'a',
            {
              key: 'link',
              className: 'dsh-tokenlens-update-link',
              'data-update-link': 'true',
              href: packageUrl,
              target: '_blank',
              rel: 'noreferrer noopener',
              title: packageUrl,
              onClick: (event) => openConsole(packageUrl, event),
            },
            Icon('external', 12),
            t('updateOpenNpm'),
          ),
        ])
      }
      if (update !== null && update.latest !== null && update.available === false) {
        return line('latest', h('span', { key: 'text' }, t('updateLatest', { version: update.latest })))
      }
      return line('never', h('span', { key: 'text' }, t('updateCheckNever')))
    }

    /**
     * The 「更新检查」 block of 插件设置: the startup toggle (the shared settings
     * row), the registry-privacy hint, the last check result and 「立即检查」.
     * The check button works whether the startup toggle is on or off, and its
     * `updateChecking` flag is independent from `settingsBusy`.
     */
    function buildUpdateSection(state, t) {
      const checking = state.updateChecking === true
      return h(
        'div',
        { key: 'update-section', className: 'dsh-tokenlens-update-section', 'data-update-section': 'true' },
        buildSettingsRow(state, t, 'updateCheck', t('updateCheckLabel'), [
          { value: false, label: t('updateCheckOff'), icon: 'ban' },
          { value: true, label: t('updateCheckOn'), icon: 'check' },
        ]),
        h(
          'div',
          { key: 'hint', className: 'dsh-tokenlens-subtitle dsh-tokenlens-update-hint', 'data-update-hint': 'true' },
          t('updateCheckHint'),
        ),
        buildUpdateStatusLine(state, t),
        h(
          'div',
          { key: 'actions', className: 'dsh-tokenlens-update-actions' },
          h(
            Button,
            {
              variant: 'outline',
              className: 'dsh-tokenlens-update-check',
              'data-update-check-now': 'true',
              title: t('updateCheckNow'),
              disabled: checking,
              onClick: () => {
                void requestUpdateCheck()
              },
            },
            Icon('spinner', 12),
            checking ? t('updateChecking') : t('updateCheckNow'),
          ),
        ),
      )
    }

    /** The 插件设置 tab (v0.29.0): display defaults, reset button and store path. */
    /**
     * Today's probe slots when an anchor hour is set (v1.16.2): "10:00 / 14:00 /
     * 18:00 / 22:00". Null when the schedule uses the rolling interval.
     */
    function probeScheduleText(probe, t) {
      const atHour = Number(probe.atHour)
      if (!Number.isFinite(atHour) || atHour < 0 || atHour > 23) return null
      const interval = Math.max(1, Math.min(24, Number(probe.intervalHours) || 24))
      // v1.29.0: the schedule is CONTINUOUS across midnight — 08:00 + 4h gives
      // 08/12/16/20/00/04 (six checks per 24h), not four with a 12h overnight gap.
      const slots = []
      for (let offset = 0; offset < 24 && slots.length < 24; offset += interval) {
        const hour = (atHour + offset) % 24
        slots.push(`${String(hour).padStart(2, '0')}:00`)
      }
      return t('intelSettingsSchedule', { slots: slots.join(' / ') })
    }

    /** Localized text for one probe "not runnable" reason (v1.11.0). */
    function probeReasonText(reason, t) {
      if (reason === 'no-model') return t('intelSettingsNoModel')
      if (reason === 'no-endpoint') return t('intelSettingsNoEndpoint')
      if (reason === 'disabled') return t('intelSettingsOff')
      return reason === '' ? t('intelSettingsOff') : reason
    }

    /**
     * The 「模型能力监测」 settings block (v1.11.0): the optional AA key and the
     * canary probe target. The key is write-only — the Host answers `hasKey`,
     * never the value — exactly like a provider credential.
     */
    function buildIntelligenceSettings(state, t) {
      const management = state.management
      const intel = management.intelligence
      if (intel === null) return null
      const draft = management.intelDraft
      const probe = draft.probe
      const busy = management.intelBusy === true
      const setProbe = (field, value) =>
        patchManagement({ intelDirty: true, intelDraft: { ...draft, probe: { ...probe, [field]: value } } })
      const setKey = (value) => patchManagement({ intelDirty: true, intelDraft: { ...draft, aaApiKey: value } })
      // v1.31.2: the official endpoint draft (its key is write-only, like AA's).
      const official = draft.official ?? { enabled: false, baseURL: '', modelId: '', apiKey: '' }
      const setOfficial = (field, value) =>
        patchManagement({ intelDirty: true, intelDraft: { ...draft, official: { ...official, [field]: value } } })
      const field = (key, label, value, onChange, options = {}) =>
        h(
          'div',
          { key, className: 'dsh-tokenlens-field' },
          h('span', { className: 'dsh-tokenlens-field-label' }, label),
          h('input', {
            type: options.password === true ? 'password' : 'text',
            inputMode: options.numeric === true ? 'numeric' : undefined,
            className: 'dsh-tokenlens-input',
            'data-intel-field': key,
            value,
            placeholder: options.placeholder ?? '',
            disabled: busy,
            autoComplete: 'off',
            spellCheck: false,
            'aria-label': label,
            onChange: (event) => onChange(event?.target?.value ?? ''),
          }),
        )
      const aaStatus = intel.aaConfigured
        ? t('intelSettingsAaOn', { ref: intel.aaKeyRef !== '' ? intel.aaKeyRef : 'AA_API_KEY' })
        : t('intelSettingsAaOff')
      const baselineLine = intel.baseline.available
        ? t('intelSettingsBaseline', { version: intel.baseline.indexVersion !== '' ? intel.baseline.indexVersion : 'AA' })
        : null
      const probeStatus = intel.probe.enabled
        ? intel.probe.runnable
          ? t('intelSettingsProbeReady')
          : t('intelSettingsProbeReason', { reason: probeReasonText(intel.probe.reason, t) })
        : null
      /** One probe payload out of a draft snapshot (v1.16.3, reused by auto-save). */
      const probePayloadOf = (source) => ({
        enabled: source.enabled === true,
        mode: source.mode === 'fixed' ? 'fixed' : 'follow',
        providerId: String(source.providerId ?? '').trim(),
        modelId: String(source.modelId ?? '').trim(),
        baseURL: String(source.baseURL ?? '').trim(),
        intervalHours: Number(source.intervalHours) || 24,
        atHour: Number.isFinite(Number(source.atHour))
          ? Math.max(-1, Math.min(23, Math.trunc(Number(source.atHour))))
          : -1,
        maxRunsPerDay: Number(source.maxRunsPerDay) || 1,
        rotationUnit: ['hour', 'day', 'week', 'month', 'year'].includes(source.rotationUnit)
          ? source.rotationUnit
          : 'month',
      })
      // The official key is only sent when the user typed a new one; an empty
      // field means "keep the stored key", exactly like the AA key.
      const officialPayloadOf = (source) => ({
        enabled: source.enabled === true,
        baseURL: String(source.baseURL ?? '').trim(),
        modelId: String(source.modelId ?? '').trim(),
        ...(String(source.apiKey ?? '') !== '' ? { apiKey: String(source.apiKey).trim() } : {}),
      })
      const saveWith = (source, officialSource = official) =>
        requestIntelligenceUpdate({
          ...(draft.aaApiKey !== '' ? { aaApiKey: draft.aaApiKey } : {}),
          probe: probePayloadOf(source),
          official: officialPayloadOf(officialSource),
        })
      const save = () => saveWith(probe)
      const aaSection = h(
        'div',
        { key: 'aa-section', className: 'dsh-tokenlens-intel-section', 'data-intel-section': 'aa' },
        h(
          'div',
          { key: 'head', className: 'dsh-tokenlens-intel-section-head' },
          h('span', { key: 'title', className: 'dsh-tokenlens-subtitle' }, Icon('coin', 13), t('intelSettingsAaTitle')),
          h(
            'a',
            {
              key: 'get',
              className: 'dsh-tokenlens-link-button',
              href: AA_KEY_URL,
              target: '_blank',
              rel: 'noreferrer noopener',
              'data-intel-aa-get': 'true',
              title: t('intelSettingsAaGetHint'),
            },
            t('intelSettingsAaGet'),
          ),
        ),
        h('div', { key: 'hint', className: 'dsh-tokenlens-intel-hint' }, t('intelSettingsAaHint')),
        h(
          'div',
          {
            key: 'aa-status',
            className: 'dsh-tokenlens-provider-status',
            'data-state': intel.aaConfigured ? 'ok' : 'idle',
            'data-intel-aa-status': intel.aaConfigured ? 'on' : 'off',
          },
          baselineLine === null ? aaStatus : `${aaStatus} · ${baselineLine}`,
        ),
        field('aaApiKey', t('intelSettingsAaKey'), draft.aaApiKey, setKey, {
          password: true,
          placeholder: intel.aaConfigured ? t('intelSettingsAaKeySaved') : t('intelSettingsAaKeyPh'),
        }),
      )
      const probeSection = h(
        'div',
        { key: 'probe-section', className: 'dsh-tokenlens-intel-section', 'data-intel-section': 'probe' },
        h(
          'div',
          { key: 'head', className: 'dsh-tokenlens-intel-section-head' },
          h('span', { key: 'title', className: 'dsh-tokenlens-subtitle' }, Icon('pulse', 13), t('intelSettingsProbeTitle')),
        ),
        h(
          'label',
          { key: 'enabled', className: 'dsh-tokenlens-settings-check' },
          h('input', {
            type: 'checkbox',
            'data-intel-field': 'probeEnabled',
            checked: probe.enabled === true,
            disabled: busy,
            onChange: (event) => setProbe('enabled', event?.target?.checked === true),
          }),
          t('intelSettingsProbeEnable'),
        ),
        h(
          'div',
          { key: 'mode', className: 'dsh-tokenlens-settings-row', 'data-settings-row': 'probeMode' },
          h('span', { className: 'dsh-tokenlens-field-label dsh-tokenlens-settings-label' }, t('intelSettingsMode')),
          h(
            'div',
            { className: 'dsh-tokenlens-scope dsh-tokenlens-settings-options', role: 'group', 'aria-label': t('intelSettingsMode') },
            [
              ['follow', t('intelSettingsModeFollow')],
              ['fixed', t('intelSettingsModeFixed')],
            ].map(([value, label]) =>
              h(
                'button',
                {
                  key: value,
                  type: 'button',
                  className: 'dsh-tokenlens-scope-option dsh-tokenlens-settings-option',
                  'data-intel-mode': value,
                  'data-active': probe.mode === value ? 'true' : 'false',
                  'aria-pressed': probe.mode === value ? 'true' : 'false',
                  disabled: busy,
                  onClick: () => setProbe('mode', value),
                },
                label,
              ),
            ),
          ),
        ),
        probe.mode === 'fixed'
          ? field('providerId', t('intelSettingsProvider'), String(probe.providerId ?? ''), (value) => setProbe('providerId', value), {
              placeholder: 'deepseek',
            })
          : h(
              'div',
              { key: 'target', className: 'dsh-tokenlens-intel-hint', 'data-intel-target': 'true' },
              t('intelSettingsTarget', {
                provider: intel.probe.target.providerId !== '' ? intel.probe.target.providerId : '—',
                model: intel.probe.target.modelId !== '' ? intel.probe.target.modelId : '—',
              }),
            ),
        probe.mode === 'fixed'
          ? field('modelId', t('intelSettingsModel'), String(probe.modelId ?? ''), (value) => setProbe('modelId', value), {
              placeholder: 'deepseek-v4.1-flash',
            })
          : null,
        field('baseURL', t('intelSettingsBaseURL'), String(probe.baseURL ?? ''), (value) => setProbe('baseURL', value), {
          placeholder: t('intelSettingsBaseURLAuto'),
        }),
        h(
          'div',
          { key: 'grid', className: 'dsh-tokenlens-intel-grid' },
          field(
            'intervalHours',
            t('intelSettingsInterval'),
            String(probe.intervalHours ?? 24),
            (value) => setProbe('intervalHours', value),
            { numeric: true },
          ),
          // v1.16.2: a real dropdown instead of a raw number — the setting must
          // be impossible to miss, and "00:00" reads better than "0".
          h(
            'div',
            { key: 'atHour', className: 'dsh-tokenlens-field' },
            h('span', { className: 'dsh-tokenlens-field-label' }, t('intelSettingsAtHour')),
            h(
              'select',
              {
                className: 'dsh-tokenlens-input',
                'data-intel-field': 'atHour',
                value: String(Number.isFinite(Number(probe.atHour)) ? Number(probe.atHour) : -1),
                disabled: busy,
                'aria-label': t('intelSettingsAtHour'),
                onChange: (event) => {
                  const value = event?.target?.value ?? '-1'
                  setProbe('atHour', value)
                  // v1.16.3: auto-save. The Host answers with a fresh payload, so
                  // the dropdown can never look "not applied".
                  saveWith({ ...probe, atHour: value })
                },
              },
              [
                h('option', { key: 'off', value: '-1' }, t('intelSettingsAtHourOff')),
                ...Array.from({ length: 24 }, (_, hour) =>
                  h(
                    'option',
                    { key: String(hour), value: String(hour) },
                    `${String(hour).padStart(2, '0')}:00`,
                  ),
                ),
              ],
            ),
            // v1.16.3: the slot preview belongs directly under the control.
            (() => {
              const schedule = probeScheduleText(probe, t)
              return schedule === null
                ? null
                : h('span', { key: 'schedule', className: 'dsh-tokenlens-field-hint', 'data-intel-schedule': 'true' }, schedule)
            })(),
          ),
          field(
            'maxRunsPerDay',
            t('intelSettingsRuns'),
            String(probe.maxRunsPerDay ?? 1),
            (value) => setProbe('maxRunsPerDay', value),
            { numeric: true },
          ),
          // v1.31.6: how often the 8 generated tasks are re-seeded.
          h(
            'label',
            { key: 'rotation', className: 'dsh-tokenlens-field' },
            h('span', { className: 'dsh-tokenlens-field-label' }, t('intelSettingsRotation')),
            h(
              'select',
              {
                className: 'dsh-tokenlens-input',
                'data-intel-field': 'rotationUnit',
                disabled: busy,
                value: probe.rotationUnit ?? 'month',
                onChange: (event) => {
                  const value = event?.target?.value ?? 'month'
                  setProbe('rotationUnit', value)
                  saveWith({ ...probe, rotationUnit: value })
                },
              },
              [
                ['hour', t('intelRotationHour')],
                ['day', t('intelRotationDay')],
                ['week', t('intelRotationWeek')],
                ['month', t('intelRotationMonth')],
                ['year', t('intelRotationYear')],
              ].map(([value, label]) => h('option', { key: value, value }, label)),
            ),
          ),
        ),
        probeStatus === null
          ? null
          : h(
              'div',
              {
                key: 'probe-status',
                className: 'dsh-tokenlens-provider-status',
                'data-state': intel.probe.runnable ? 'ok' : 'idle',
                'data-intel-probe-status': intel.probe.runnable ? 'ready' : 'blocked',
              },
              probeStatus,
            ),
        h('div', { key: 'hint', className: 'dsh-tokenlens-intel-hint' }, t('intelSettingsHint')),
      )
      const officialSection = h(
        'div',
        { key: 'official-section', className: 'dsh-tokenlens-intel-section', 'data-intel-section': 'official' },
        h(
          'div',
          { key: 'head', className: 'dsh-tokenlens-intel-section-head' },
          h('span', { key: 'title', className: 'dsh-tokenlens-subtitle' }, Icon('pulse', 13), t('intelSettingsOfficialTitle')),
        ),
        h('div', { key: 'hint', className: 'dsh-tokenlens-intel-hint' }, t('intelSettingsOfficialHint')),
        h(
          'label',
          { key: 'enabled', className: 'dsh-tokenlens-settings-check' },
          h('input', {
            type: 'checkbox',
            checked: official.enabled === true,
            'data-intel-field': 'officialEnabled',
            disabled: busy,
            onChange: (event) => {
              const checked = event?.target?.checked === true
              setOfficial('enabled', checked)
              saveWith(probe, { ...official, enabled: checked })
            },
          }),
          t('intelSettingsOfficialEnable'),
        ),
        h(
          'div',
          { key: 'grid', className: 'dsh-tokenlens-intel-grid' },
          field('officialBaseURL', t('intelSettingsOfficialBaseURL'), official.baseURL, (value) => setOfficial('baseURL', value), {
            placeholder: 'https://api.deepseek.com/v1',
          }),
          field('officialModelId', t('intelSettingsOfficialModel'), official.modelId, (value) => setOfficial('modelId', value), {
            placeholder: 'deepseek-v4.1-flash',
          }),
          field('officialApiKey', t('intelSettingsOfficialKey'), official.apiKey, (value) => setOfficial('apiKey', value), {
            password: true,
            placeholder: intel.official?.hasKey === true ? t('intelSettingsAaKeySaved') : t('intelSettingsOfficialKeyPh'),
          }),
        ),
        h(
          'div',
          {
            key: 'status',
            className: 'dsh-tokenlens-provider-status',
            'data-state': intel.official?.runnable === true ? 'ok' : 'idle',
            'data-intel-official-status': intel.official?.runnable === true ? 'ready' : 'blocked',
          },
          intel.official?.runnable === true ? t('intelSettingsOfficialReady') : t('intelSettingsOfficialBlocked'),
        ),
      )
      return h(
        'div',
        { key: 'intel-settings', className: 'dsh-tokenlens-intel-settings', 'data-intel-settings': 'true' },
        aaSection,
        probeSection,
        officialSection,
        h(
          'div',
          { key: 'actions', className: 'dsh-tokenlens-settings-actions' },
          h(
            Button,
            { variant: 'outline', disabled: busy, 'data-intel-save': 'true', onClick: save },
            Icon('save', 12),
            t('intelSettingsSave'),
          ),
          h(
            Button,
            {
              variant: 'outline',
              disabled: busy || !intel.aaConfigured,
              'data-intel-clear': 'true',
              onClick: () => requestIntelligenceUpdate({ aaApiKey: null }),
            },
            Icon('trash', 12),
            t('intelSettingsClear'),
          ),
          management.intelMessage === 'saved'
            ? h('span', { key: 'saved', className: 'dsh-tokenlens-provider-status', 'data-state': 'ok' }, t('intelSettingsSaved'))
            : management.intelMessage === null
              ? null
              : h(
                  'span',
                  { key: 'err', className: 'dsh-tokenlens-provider-message', 'data-kind': 'error' },
                  managementErrorText(management.intelMessage, t),
                ),
        ),
      )
    }

    function buildSettingsPanel(state, t) {
      const management = state.management
      const busy = management.settingsBusy === true
      const children = [
        h('div', { key: 'hint', className: 'dsh-tokenlens-subtitle' }, t('settingsHint')),
        buildSettingsRow(state, t, 'labelStyle', t('settingsLabelStyle'), [
          { value: 'short', label: t('labelStyleShort'), icon: 'tag' },
          { value: 'full', label: t('labelStyleFull'), icon: 'text' },
        ]),
        buildSettingsRow(state, t, 'defaultView', t('settingsDefaultView'), [
          { value: 'chart', label: t('statsViewChart'), icon: 'chart' },
          { value: 'data', label: t('statsViewData'), icon: 'list' },
        ]),
        buildSettingsRow(state, t, 'defaultScope', t('settingsDefaultScope'), [
          { value: 'provider', label: t('settingsScopeProvider'), icon: 'server' },
          { value: 'all', label: t('settingsScopeAll'), icon: 'layers' },
        ]),
        buildSettingsRow(state, t, 'detailsExpanded', t('settingsDetailsExpanded'), [
          { value: 'auto', label: t('settingsDetailsAuto'), icon: 'gear' },
          { value: 'expanded', label: t('settingsDetailsExpandedOption'), icon: 'layers' },
          { value: 'collapsed', label: t('settingsDetailsCollapsed'), icon: 'list' },
        ]),
      ]
      // 「更新检查」 is its own block (own status + own in-flight flag), kept
      // apart from the display-defaults rows and their reset button.
      children.push(buildUpdateSection(state, t))
      // v1.15.0: the AI settings (AA key + canary probe) live on their own tab.
      const actions = h(
        'div',
        { key: 'actions', className: 'dsh-tokenlens-settings-actions' },
        busy
          ? h('span', { key: 'saving', className: 'dsh-tokenlens-provider-status', 'data-state': 'testing' }, t('labelStyleSaving'))
          : null,
        h(
          Button,
          {
            variant: 'outline',
            className: 'dsh-tokenlens-settings-reset',
            title: t('settingsResetDefaultsHint'),
            disabled: busy,
            onClick: () => resetPluginSettings(),
          },
          Icon('trash', 12),
          t('settingsResetDefaults'),
        ),
      )
      children.push(actions)
      if (management.settingsError !== null) {
        children.push(
          h(
            'div',
            {
              key: 'error',
              className: 'dsh-tokenlens-provider-message',
              'data-kind': 'error',
              'data-settings-error': 'true',
            },
            managementErrorText(management.settingsError, t),
          ),
        )
      }
      if (management.storeFile !== '') {
        children.push(
          h(
            'div',
            { key: 'store-file', className: 'dsh-tokenlens-provider-store-file' },
            t('providersStoreFile', { file: management.storeFileDisplay !== '' ? management.storeFileDisplay : management.storeFile }),
          ),
        )
      }
      return h('div', { key: 'settings-panel', className: 'dsh-tokenlens-settings', 'data-settings-panel': 'true' }, children)
    }

    /** The 供应商配置 / 插件设置 tabs of the management page (v0.29.0). */
    function buildManagementTabs(state, t) {
      const active =
        state.management.tab === 'settings'
          ? 'settings'
          : state.management.tab === 'intelligence'
            ? 'intelligence'
            : 'providers'
      const option = (id, label, iconName) =>
        h(
          'button',
          {
            key: id,
            type: 'button',
            className: 'dsh-tokenlens-manage-tab',
            'data-manage-tab': id,
            'data-active': active === id ? 'true' : 'false',
            'aria-pressed': active === id ? 'true' : 'false',
            onClick: () => setManagementTab(id),
          },
          Icon(iconName, 12),
          label,
        )
      return h(
        'div',
        {
          key: 'manage-tabs',
          className: 'dsh-tokenlens-manage-tabs',
          role: 'tablist',
          'aria-label': t('manageTabsLabel'),
        },
        option('providers', t('manageTabProviders'), 'server'),
        option('settings', t('manageTabSettings'), 'gear'),
        // v1.15.0: the AA key and the canary probe get their own tab instead of
        // being appended under the display defaults.
        option('intelligence', t('manageTabIntelligence'), 'pulse'),
      )
    }

    /**
     * The 「模型能力监测」 tab (v1.15.0): the optional public baseline key and the
     * canary probe settings, moved out of the 插件设置 tab.
     */
    function buildIntelligencePanel(state, t) {
      const management = state.management
      const children = [
        h('div', { key: 'hint', className: 'dsh-tokenlens-subtitle' }, t('intelligencePanelHint')),
      ]
      const block = buildIntelligenceSettings(state, t)
      if (block === null) {
        children.push(h('div', { key: 'unsupported', className: 'dsh-tokenlens-hint' }, t('intelligencePanelUnsupported')))
      } else {
        children.push(block)
      }
      if (management.intelMessage === null || management.intelMessage === 'saved') {
        // The save feedback lives inside the block already; nothing extra here.
      }
      return h(
        'div',
        { key: 'intel-panel', className: 'dsh-tokenlens-settings', 'data-intel-panel': 'true' },
        children,
      )
    }

    /**
     * Split the DSH discovery list into renderable rows (v0.15.0): a supported
     * route reuses its editable provider card (matched by `usageProviderId`), an
     * unsupported route stays a read-only row. `renderedIds` records which
     * provider entries the primary section already rendered, so the secondary
     * preset section never duplicates them.
     */
    function dshProviderRowsOf(management) {
      const providersById = new Map()
      for (const provider of management.providers) providersById.set(provider.providerId, provider)
      const renderedIds = new Set()
      const rows = []
      for (const dsh of management.dshProviders) {
        const provider =
          dsh.supported && dsh.usageProviderId !== '' ? providersById.get(dsh.usageProviderId) : undefined
        if (provider !== undefined && !renderedIds.has(provider.providerId)) {
          renderedIds.add(provider.providerId)
          rows.push({ kind: 'provider', provider })
        } else {
          rows.push({ kind: 'unsupported', dsh })
        }
      }
      return { rows, renderedIds }
    }

    /** The preset adapters DSH has not configured yet (secondary, collapsed section). */
    function presetProvidersOf(management, renderedIds) {
      // v0.16.0: custom adapters have their own section (or live in the DSH list),
      // so they never mingle with the built-in presets here.
      return management.providers.filter(
        (provider) =>
          provider.custom !== true &&
          provider.dshManaged !== true &&
          (renderedIds === undefined || !renderedIds.has(provider.providerId)),
      )
    }

    /** The custom adapters that do not appear in the DSH section (v0.16.0). */
    function customProvidersOf(management, renderedIds) {
      return management.providers.filter(
        (provider) => provider.custom === true && (renderedIds === undefined || !renderedIds.has(provider.providerId)),
      )
    }

    /** One read-only row of a DSH route without a usage adapter (v0.15.0). */
    function buildDshUnsupportedRow(dsh, t) {
      return h(
        'div',
        {
          key: `dsh-route:${dsh.providerId}`,
          className: 'dsh-tokenlens-dsh-route',
          'data-dsh-route': dsh.providerId,
          'data-supported': 'false',
        },
        Icon('server', 12),
        h(
          'div',
          { key: 'body', className: 'dsh-tokenlens-dsh-route-body' },
          h('span', { key: 'name', className: 'dsh-tokenlens-dsh-route-name', title: dsh.providerId }, dsh.label),
          h('span', { key: 'hint', className: 'dsh-tokenlens-dsh-route-hint' }, t('dshUnsupportedHint')),
        ),
      )
    }

    /** Section 1 (primary): every provider route DSH model settings registers. */
    function buildDshSection(state, rows, t) {
      const management = state.management
      return h(
        'div',
        { key: 'dsh-section', className: 'dsh-tokenlens-dsh-section dsh-tokenlens-manage-section' },
        h(
          'div',
          { key: 'head', className: 'dsh-tokenlens-section-head' },
          h(
            'span',
            { key: 'title', className: 'dsh-tokenlens-section-title' },
            Icon('server', 14),
            h('span', { key: 'label' }, t('dshSectionTitle')),
          ),
          h('span', { key: 'count', className: 'dsh-tokenlens-section-meta' }, t('dshSectionCount', { n: rows.length })),
        ),
        h('div', { key: 'hint', className: 'dsh-tokenlens-subtitle' }, t('dshSectionHint')),
        h(
          'div',
          { key: 'list', className: 'dsh-tokenlens-providers' },
          rows.map((row) =>
            row.kind === 'provider'
              ? buildProviderRow(row.provider, management, t)
              : buildDshUnsupportedRow(row.dsh, t),
          ),
        ),
      )
    }

    /** Section 2 (secondary): plugin adapters DSH has not configured, collapsed by default. */
    function buildPresetSection(state, presetProviders, t) {
      const open = state.management.presetOpen === true
      const children = [
        h(
          'button',
          {
            key: 'toggle',
            type: 'button',
            className: 'dsh-tokenlens-details-toggle dsh-tokenlens-preset-toggle',
            'data-preset-toggle': 'true',
            'aria-expanded': open ? 'true' : 'false',
            onClick: () => togglePresetSection(),
          },
          Icon('layers', 13),
          h('span', { key: 'label' }, t('presetSectionTitle')),
          h(
            'span',
            { key: 'count', className: 'dsh-tokenlens-preset-count' },
            t('presetSectionCount', { n: presetProviders.length }),
          ),
          h(
            'span',
            { key: 'action', className: 'dsh-tokenlens-preset-action' },
            open ? t('presetCollapse') : t('presetExpand'),
          ),
        ),
        h('div', { key: 'hint', className: 'dsh-tokenlens-subtitle dsh-tokenlens-preset-hint' }, t('presetSectionHint')),
      ]
      if (open) {
        children.push(
          h(
            'div',
            { key: 'list', className: 'dsh-tokenlens-providers dsh-tokenlens-preset-providers' },
            presetProviders.map((provider) => buildProviderRow(provider, state.management, t)),
          ),
        )
      }
      return h('div', { key: 'preset-section', className: 'dsh-tokenlens-preset-section' }, children)
    }

    /** The 「自定义适配器」 section: custom adapters with no matching DSH route. */
    function buildCustomAdaptersSection(state, customProviders, t) {
      return h(
        'div',
        { key: 'custom-section', className: 'dsh-tokenlens-custom-section dsh-tokenlens-manage-section' },
        h(
          'div',
          { key: 'head', className: 'dsh-tokenlens-section-head' },
          h(
            'span',
            { key: 'title', className: 'dsh-tokenlens-section-title' },
            Icon('tag', 14),
            h('span', { key: 'label' }, t('customSectionTitle')),
          ),
          h(
            'span',
            { key: 'count', className: 'dsh-tokenlens-section-meta' },
            t('customSectionCount', { n: customProviders.length }),
          ),
        ),
        h('div', { key: 'hint', className: 'dsh-tokenlens-subtitle' }, t('customSectionHint')),
        h(
          'div',
          { key: 'list', className: 'dsh-tokenlens-providers' },
          customProviders.map((provider) => buildProviderRow(provider, state.management, t)),
        ),
      )
    }

    // ---------------------------------------------------------------------
    // Provider-list filter tabs (v0.17.0): 已配置 / 内置 / 全部.
    // ---------------------------------------------------------------------

    /** The 已配置 / 内置 / 全部 segmented filter (v0.17.0). */
    function buildProviderFilterTabs(state, t) {
      const active = state.management.filter
      const option = (id, label, iconName) =>
        h(
          'button',
          {
            key: id,
            type: 'button',
            className: 'dsh-tokenlens-scope-option dsh-tokenlens-filter-option',
            'data-provider-filter': id,
            'data-active': active === id ? 'true' : 'false',
            'aria-pressed': active === id ? 'true' : 'false',
            onClick: () => setProviderFilter(id),
          },
          Icon(iconName, 12),
          label,
        )
      return h(
        'div',
        { key: 'provider-filters', className: 'dsh-tokenlens-filter-row' },
        h(
          'div',
          { className: 'dsh-tokenlens-scope', role: 'group', 'aria-label': t('providerFilterLabel') },
          option('configured', t('filterConfigured'), 'server'),
          option('builtin', t('filterBuiltin'), 'layers'),
          option('all', t('filterAll'), 'list'),
        ),
      )
    }

    /** The 已配置 tab: DSH model-settings routes, or its empty state. */
    function buildConfiguredTab(state, rows, t) {
      if (rows.length === 0) {
        return h(
          'div',
          {
            key: 'configured-empty',
            className: 'dsh-tokenlens-empty dsh-tokenlens-filter-empty',
            'data-filter-empty': 'configured',
          },
          h('div', { key: 'title', className: 'dsh-tokenlens-hint' }, t('filterEmptyConfigured')),
          h(
            'div',
            { key: 'hint', className: 'dsh-tokenlens-hint dsh-tokenlens-filter-empty-hint' },
            t('filterEmptyConfiguredHint'),
          ),
        )
      }
      return buildDshSection(state, rows, t)
    }

    /** The 内置 tab: every built-in preset adapter as an editable card. */
    function buildBuiltinTab(state, t) {
      const builtins = dedupeByProviderId(
        state.management.providers.filter((provider) => provider.builtin === true),
      )
      const children = [
        h(
          'div',
          { key: 'builtin-head', className: 'dsh-tokenlens-section-head' },
          h(
            'span',
            { key: 'title', className: 'dsh-tokenlens-section-title' },
            Icon('layers', 14),
            h('span', { key: 'label' }, t('builtinSectionTitle')),
          ),
          h(
            'span',
            { key: 'count', className: 'dsh-tokenlens-section-meta' },
            t('presetSectionCount', { n: builtins.length }),
          ),
        ),
        h('div', { key: 'builtin-hint', className: 'dsh-tokenlens-subtitle' }, t('builtinSectionHint')),
      ]
      if (builtins.length === 0) {
        children.push(h('div', { key: 'builtin-empty', className: 'dsh-tokenlens-hint dsh-tokenlens-empty' }, t('providersEmpty')))
      } else {
        children.push(
          h(
            'div',
            { key: 'builtin-list', className: 'dsh-tokenlens-providers' },
            builtins.map((provider) => buildProviderRow(provider, state.management, t)),
          ),
        )
      }
      return h('div', { key: 'builtin-section', className: 'dsh-tokenlens-builtin-section dsh-tokenlens-manage-section' }, children)
    }

    /** The 全部 tab: DSH routes first, then unconfigured builtins, custom adapters last. */
    function buildAllTab(state, rows, renderedIds, t) {
      const management = state.management
      const children = []
      if (rows.length > 0) children.push(buildDshSection(state, rows, t))
      const presets = dedupeByProviderId(presetProvidersOf(management, renderedIds))
      if (presets.length > 0) children.push(buildPresetSection(state, presets, t))
      const customProviders = dedupeByProviderId(customProvidersOf(management, renderedIds))
      if (customProviders.length > 0) children.push(buildCustomAdaptersSection(state, customProviders, t))
      if (children.length === 0) {
        children.push(h('div', { key: 'all-empty', className: 'dsh-tokenlens-hint dsh-tokenlens-empty' }, t('providersEmpty')))
      }
      return children
    }

    /** The 供应商配置 tab body: provider lists (or loading/error/empty) + store hint. */
    function buildProviderConfigTab(state, t) {
      const management = state.management
      const children = [
        h('div', { key: 'subtitle', className: 'dsh-tokenlens-subtitle' }, t('manageSubtitle')),
      ]
      // v0.15.0: the Host reports every route registered in the DSH model settings
      // (`dshProviders`). v0.17.0 turns that discovery into a filterable list:
      // 已配置 (DSH routes) / 内置 (plugin presets) / 全部 (the deduped union).
      // An old Host omits `dshProviders`, so the legacy flat list still renders.
      const dshMode = management.hasDshProviders === true || management.dshProviders.length > 0
      const { rows, renderedIds } = dshProviderRowsOf(management)
      const hasProviders = management.providers.length > 0 || dshMode
      if (management.phase === 'loading' && !hasProviders) {
        children.push(h('div', { key: 'loading', className: 'dsh-tokenlens-loading' }, t('providersLoading')))
      } else if (hasProviders) {
        if (management.phase === 'error' && management.error !== null) {
          children.push(buildErrorBanner(management.error, t, () => void requestProviders(), 'providers-error'))
        }
        if (dshMode) {
          children.push(buildProviderFilterTabs(state, t))
          const filter =
            management.filter === 'builtin' || management.filter === 'all' ? management.filter : 'configured'
          if (filter === 'builtin') children.push(buildBuiltinTab(state, t))
          else if (filter === 'all') children.push(...buildAllTab(state, rows, renderedIds, t))
          else children.push(buildConfiguredTab(state, rows, t))
        } else {
          children.push(
            h(
              'div',
              { key: 'providers', className: 'dsh-tokenlens-providers' },
              management.providers.map((provider) => buildProviderRow(provider, management, t)),
            ),
          )
        }
      } else if (management.phase === 'error') {
        children.push(buildErrorBanner(management.error, t, () => void requestProviders(), 'providers-error'))
      } else {
        children.push(h('div', { key: 'empty', className: 'dsh-tokenlens-hint dsh-tokenlens-empty' }, t('providersEmpty')))
      }
      if (management.storeFile !== '') {
        children.push(
          h(
            'div',
            { key: 'store-file', className: 'dsh-tokenlens-provider-store-file' },
            t('providersStoreFile', { file: management.storeFileDisplay !== '' ? management.storeFileDisplay : management.storeFile }),
          ),
        )
      }
      return children
    }

    /** The management page body: back toolbar, section tabs, then the active tab. */
    function buildManagementSection(state, t) {
      const management = state.management
      const tab =
        management.tab === 'settings' ? 'settings' : management.tab === 'intelligence' ? 'intelligence' : 'providers'
      const children = [buildManagementToolbar(t), buildManagementTabs(state, t)]
      if (tab === 'settings') children.push(buildSettingsPanel(state, t))
      else if (tab === 'intelligence') children.push(buildIntelligencePanel(state, t))
      else children.push(...buildProviderConfigTab(state, t))
      return h('div', { className: 'dsh-tokenlens-manage-view' }, children)
    }

    /** The whole dialog while the management page is open (modal chrome preserved). */
    function buildManagementDialog(state, t) {
      const management = state.management
      const busy = management.inFlight === true
      const footer = h(
        React.Fragment,
        null,
        h(
          Button,
          {
            key: 'providers-refresh',
            variant: 'outline',
            className: 'dsh-tokenlens-refresh',
            disabled: busy,
            onClick: () => {
              void requestProviders()
            },
          },
          h(IconRefreshOutlineRegular, {}),
          busy ? t('refreshing') : t('refresh'),
        ),
        h(Button, { key: 'close', variant: 'primary', className: 'dsh-tokenlens-close', onClick: () => closeDialog() }, t('close')),
      )
      return h(DialogShell, {
        open: true,
        onClose: () => closeDialog(),
        title: `${t('appTitleFull')} · ${t('managePageLabel')}`,
        closeLabel: t('close'),
        footer,
        children: h('div', { className: 'dsh-tokenlens-dialog dsh-tokenlens-dialog-manage' }, buildManagementSection(state, t)),
      })
    }

    /**
     * Numeric parts of a plain `x.y.z` version, or null (v1.3.2).
     */
    function versionPartsOf(value) {
      if (typeof value !== 'string') return null
      const match = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/.exec(value.trim())
      return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])]
    }

    /**
     * The newer of two version strings (v1.3.2). Invalid or empty sides fall
     * back to the other one, so the dialog label never goes blank.
     */
    function newerVersionOf(left, right) {
      const a = versionPartsOf(left)
      const b = versionPartsOf(right)
      if (a === null) return b === null ? '' : right.trim()
      if (b === null) return left.trim()
      for (let index = 0; index < 3; index += 1) {
        if (a[index] !== b[index]) return a[index] > b[index] ? left.trim() : right.trim()
      }
      return left.trim()
    }

    /**
     * The best-known running Host version for the dialog label (v1.3.2).
     *
     * `state.pluginVersion` is captured from the one-time `hello` announcement,
     * while `state.update.current` arrives with the startup update check and the
     * providers payload carries the same Host version. Picking the newest of the
     * two makes the label self-heal after a plugin update without a page reload.
     */
    function currentPluginVersionOf(state) {
      const fromHello = typeof state.pluginVersion === 'string' ? state.pluginVersion : ''
      const fromCheck = state.update !== null && typeof state.update.current === 'string' ? state.update.current : ''
      return newerVersionOf(fromHello, fromCheck).trim()
    }

    /**
     * The update status appended to the plugin-version line of the usage dialog
     * body, or null when it must stay silent.
     *
     * Rules (a check result only): an available release renders as
     * 「 · 有新版本 vX」 with the version phrase linking to the npm page; a
     * successful check without a newer release renders 「 · 已是最新版本」.
     * No result, a failed check or an explicitly disabled setting adds nothing
     * (never show a misleading status).
     */
    function buildVersionUpdateStatus(state, t) {
      if (state.updateCheck !== true) return null
      const update = state.update
      if (update === null || update.error !== null) return null
      if (update.available === true && update.latest !== null) {
        const packageUrl = updatePackageUrlOf(state)
        // The version NUMBER inside the sentence is the real npm link; the i18n
        // sentence itself stays a single string (`updateVersionNew`).
        const sentence = t('updateVersionNew', { latest: update.latest })
        const versionText = `v${update.latest}`
        const index = sentence.indexOf(versionText)
        const link = h(
          'a',
          {
            className: 'dsh-tokenlens-update-link dsh-tokenlens-version-link',
            'data-update-link': 'true',
            'data-update-version-link': 'true',
            href: packageUrl,
            target: '_blank',
            rel: 'noreferrer noopener',
            title: packageUrl,
            onClick: (event) => openConsole(packageUrl, event),
          },
          index >= 0 ? versionText : `v${update.latest}`,
          Icon('external', 12),
        )
        return h(
          'span',
          {
            key: 'update-status',
            className: 'dsh-tokenlens-version-update',
            'data-update-version-status': 'available',
          },
          ' · ',
          index >= 0 ? sentence.slice(0, index) : `${sentence} `,
          link,
        )
      }
      if (update.latest !== null) {
        return h(
          'span',
          {
            key: 'update-status',
            className: 'dsh-tokenlens-version-update',
            'data-update-version-status': 'latest',
          },
          ' · ',
          t('updateVersionLatest'),
        )
      }
      return null
    }

    /** Level → i18n key (v1.8.0). */
    const INTEL_LEVEL_KEYS = {
      normal: 'intelLevelNormal',
      watch: 'intelLevelWatch',
      low: 'intelLevelLow',
      insufficient: 'intelLevelInsufficient',
    }

    /** The public-baseline line in the health header (v1.8.0). */
    function buildIntelBaselineBadge(intelligence, t) {
      const baseline = intelligence.baseline
      if (baseline.available !== true) {
        return h(
          'span',
          {
            key: 'baseline',
            className: 'dsh-tokenlens-intel-baseline',
            'data-intel-baseline': baseline.hasKey === true ? 'unavailable' : 'none',
          },
          t(baseline.hasKey === true ? 'intelAttributionError' : 'intelAttributionNone'),
        )
      }
      const version = baseline.indexVersion !== '' ? baseline.indexVersion : 'AA'
      return h(
        'span',
        {
          key: 'baseline',
          className: 'dsh-tokenlens-intel-baseline',
          'data-intel-baseline': baseline.stale === true ? 'stale' : 'fresh',
          title: t('intelBaselineTooltip'),
        },
        t(baseline.stale === true ? 'intelAttributionStale' : 'intelAttribution', {
          source: intelligence.attribution,
          version,
        }),
      )
    }

    /** i18n suffix per combined verdict kind (v1.16.0). */
    const INTEL_VERDICT_SUFFIX = {
      normal: 'Normal',
      watch: 'Watch',
      behavior: 'Behavior',
      capability: 'Capability',
      both: 'Both',
      low: 'Low',
      unknown: 'Unknown',
    }

    /**
     * The headline health score: the LATEST scored day of this model (v1.18.0).
     *
     * Computed on the client so the header matches the chart's last point even
     * when an older Host still sends the two-day average. Falls back to the
     * Host's summary when the row is marked "insufficient" (too few days) — the
     * card must not invent a score.
     */
    function headlineOf(row) {
      const summary = row?.summary ?? {}
      const fallback = {
        score: summary.score ?? null,
        day: summary.scoreDay ?? summary.lastDay ?? '',
        level: summary.level ?? 'insufficient',
        delta: summary.delta ?? null,
        days: summary.days ?? 0,
        steps: summary.steps ?? 0,
      }
      if (summary.level === 'insufficient') return fallback
      const today = localDayOfIso(new Date().toISOString())
      const scored = (row?.days ?? []).filter((day) => Number.isFinite(day.score))
      const earlier = scored.filter((day) => day.day !== today).slice(-7)
      const previous =
        earlier.length === 0 ? null : Math.round(earlier.reduce((total, day) => total + day.score, 0) / earlier.length)
      // v1.22.0: the headline is the AVERAGE of today's hourly scores, which is
      // what the hourly chart shows; without hour samples it falls back to the
      // day-level score so the card still works for older Hosts.
      const hourScores = (Array.isArray(row?.hours?.[today]) ? row.hours[today] : [])
        .map((slot) => slot.score)
        .filter((score) => Number.isFinite(score))
      if (hourScores.length > 0) {
        // v1.23.0: one decimal — an average of hourly integers is rarely whole.
        const average = Math.round((hourScores.reduce((total, score) => total + score, 0) / hourScores.length) * 10) / 10
        return {
          score: average,
          day: today,
          level: average >= 85 ? 'normal' : average >= 70 ? 'watch' : 'low',
          delta: previous === null ? null : Math.round((average - previous) * 10) / 10,
          days: fallback.days,
          steps: fallback.steps,
          hours: hourScores.length,
        }
      }
      if (scored.length === 0) return fallback
      const latest = scored[scored.length - 1]
      const previousDay =
        scored.slice(0, -1).slice(-7)
      const before =
        previousDay.length === 0
          ? null
          : Math.round(previousDay.reduce((total, day) => total + day.score, 0) / previousDay.length)
      return {
        score: latest.score,
        day: latest.day,
        level: latest.score >= 85 ? 'normal' : latest.score >= 70 ? 'watch' : 'low',
        delta: before === null ? null : latest.score - before,
        days: fallback.days,
        steps: fallback.steps,
      }
    }

    /**
     * The probe headline (v1.22.0): the average of TODAY's runs, so it matches
     * what the hourly view plots. Falls back to the latest run when today has
     * none; the delta compares against the previous runs (up to 3).
     */
    function probeHeadlineOf(probe) {
      if (probe === null || probe === undefined) return { score: null, delta: null, todayCount: 0 }
      const runs = (Array.isArray(probe.recent) ? probe.recent : []).filter(
        (run) =>
          Number.isFinite(run.score) &&
          (probe.setVersion === '' || run.setVersion === '' || run.setVersion === probe.setVersion),
      )
      const today = localDayOfIso(new Date().toISOString())
      const todayRuns = runs.filter((run) => localDayOfIso(run.at) === today)
      // v1.22.3: average the HOURLY AVERAGES, not the raw runs. The hourly chart
      // collapses same-hour runs into one mark, so averaging raw runs would give
      // a different number from the marks on screen (88/100/88/100 → 94).
      const byHour = new Map()
      for (const run of todayRuns) {
        const hour = new Date(run.at).getHours()
        const bucket = byHour.get(hour) ?? []
        bucket.push(run.score)
        byHour.set(hour, bucket)
      }
      const round1 = (value) => Math.round(value * 10) / 10
      const hourAverages = [...byHour.values()].map((scores) =>
        round1(scores.reduce((total, score) => total + score, 0) / scores.length),
      )
      const score =
        hourAverages.length > 0
          ? round1(hourAverages.reduce((total, value) => total + value, 0) / hourAverages.length)
          : (probe.lastRun?.score ?? null)
      // When falling back to the latest run, the baseline must exclude that run
      // itself; with today's hours it is simply the earlier days' runs.
      const previousRuns = (
        hourAverages.length > 0 ? runs.filter((run) => localDayOfIso(run.at) !== today) : runs.slice(0, -1)
      ).slice(-3)
      const previous =
        previousRuns.length === 0
          ? null
          : round1(previousRuns.reduce((total, run) => total + run.score, 0) / previousRuns.length)
      return {
        score,
        delta: previous === null || score === null ? null : round1(score - previous),
        todayCount: hourAverages.length,
        todayScores: hourAverages,
      }
    }

    /**
     * How the two scores corroborate each other (v1.16.0).
     *
     * `health` is behaviour against this model's own past; `probe` is capability
     * on a fixed task set through this route. Health low + probe fine means the
     * ROUTE got slower/lazier, not the model; health fine + probe low means
     * capability dropped (swap / quantization / relay). Both low means look at
     * network and quota first, then at the fingerprint.
     */
    function intelVerdictOf(row, probe) {
      const head = headlineOf(row)
      const health = head.score
      const probeScore = probeHeadlineOf(probe).score
      if (health === null) return 'unknown'
      if (probeScore === null) {
        const level = head.level
        if (level === 'normal') return 'normal'
        if (level === 'watch') return 'watch'
        if (level === 'insufficient') return 'unknown'
        return 'low'
      }
      const healthOk = health >= 85
      const healthLow = health < 70
      const probeOk = probeScore >= 85
      const probeLow = probeScore < 70
      if (healthOk && probeOk) return 'normal'
      if (healthLow && probeOk) return 'behavior'
      if (healthOk && probeLow) return 'capability'
      if (healthLow && probeLow) return 'both'
      return 'watch'
    }

    /**
     * The combined verdict, rendered as a full-size statement to the right of
     * the AA block (v1.16.2): a small 「结论」 label plus the verdict at the same
     * size as the score values, coloured by severity.
     */
    function buildIntelVerdict(row, probe, t) {
      const kind = intelVerdictOf(row, probe)
      const suffix = INTEL_VERDICT_SUFFIX[kind]
      return h(
        'div',
        {
          key: 'verdict',
          className: 'dsh-tokenlens-intel-verdict-wrap',
          'data-intel-verdict': kind,
          role: 'status',
          title: t(`intelVerdictHint${suffix}`),
        },
        h('span', { key: 'label', className: 'dsh-tokenlens-intel-score-label' }, t('intelVerdictLabel')),
        h('span', { key: 'value', className: `dsh-tokenlens-intel-verdict-value is-${kind}` }, t(`intelVerdict${suffix}`)),
      )
    }

    /** Probe score trend: latest vs the mean of the previous same-set runs. */
    function probeTrendOf(probe) {
      if (probe === null || probe === undefined || !Array.isArray(probe.recent)) return null
      const scored = probe.recent.filter(
        (run) => probe.setVersion === '' || run.setVersion === '' || run.setVersion === probe.setVersion,
      )
      if (scored.length < 2) return null
      const earlier = scored.slice(-4, -1)
      if (earlier.length === 0) return null
      const latest = scored[scored.length - 1].score
      return latest - Math.round(earlier.reduce((sum, run) => sum + run.score, 0) / earlier.length)
    }

    /**
     * Two clearly separated groups above the curve (v1.15.2):
     *   - health: score + verdict + its own delta + sample days;
     *   - probe:  score + its own trend (`探针 ↓12`), with no left label.
     */
    function buildIntelSummary(row, t, probe) {
      // v1.18.0: one headline source — the latest scored day — for the number,
      // the level, the delta and the verdict.
      const head = headlineOf(row)
      const summary = { ...row.summary, score: head.score, level: head.level, delta: head.delta }
      const delta = head.delta
      const today = localDayOfIso(new Date().toISOString())
      const deltaText =
        delta === null
          ? t('intelDeltaNone')
          : delta > 0
            ? t('intelDeltaBetter', { delta })
            : delta < 0
              ? t('intelDeltaWorse', { delta: Math.abs(delta) })
              : t('intelDeltaSame')
      const probeHead = probeHeadlineOf(probe)
      const probeScore = probeHead.score
      const probeDelta = probeHead.delta
      return h(
        'div',
        { key: 'summary', className: 'dsh-tokenlens-intel-summary' },
        h(
          'div',
          { key: 'health', className: 'dsh-tokenlens-intel-group', 'data-intel-group': 'health' },
          h(
            'div',
            {
              key: 'score',
              className: 'dsh-tokenlens-intel-score',
              'data-intel-score': String(summary.score ?? ''),
              // v1.17.0: the score is the latest scored day, and it says so.
              'data-intel-score-day': head.day,
              title: head.day === '' ? undefined : t('intelScoreDay', { day: chartDayLabel(head.day) }),
            },
            h(
              'span',
              { key: 'value', className: 'dsh-tokenlens-intel-score-value' },
              summary.score === null ? '—' : Number(summary.score).toFixed(1),
            ),
            h('span', { key: 'unit', className: 'dsh-tokenlens-intel-score-unit' }, '/100'),
            // v1.31.3: the headline is the AVERAGE of today's hourly scores; say so
            // instead of letting it look inconsistent with the daily curve point.
            head.day === '' || head.day !== today
              ? null
              : h(
                  'span',
                  {
                    key: 'avg-tag',
                    className: 'dsh-tokenlens-intel-score-tag',
                    'data-intel-score-tag': 'hourly-average',
                    title: t('intelHeadlineAverageHint'),
                  },
                  t('intelHeadlineAverage'),
                ),
            // v1.18.0: say so when the newest scored day is not today, instead of
            // letting an old number look like "today's score".
            head.day === '' || head.day === today
              ? null
              : h(
                  'span',
                  { key: 'asof', className: 'dsh-tokenlens-intel-asof', 'data-intel-score-asof': 'true' },
                  t('intelScoreAsof', { day: chartDayLabel(head.day) }),
                ),
          ),
          h(
            'div',
            { key: 'meta', className: 'dsh-tokenlens-intel-meta' },
            // The verdict (正常 / 观察 / 偏低) and the sample window belong to the
            // HEALTH score, so they sit inside this group, right after it.
            h(
              'span',
              {
                key: 'level',
                className: `dsh-tokenlens-intel-level is-${summary.level}`,
                'data-intel-level': summary.level,
                title: t(
                  summary.level === 'normal'
                    ? 'intelLevelHintNormal'
                    : summary.level === 'watch'
                      ? 'intelLevelHintWatch'
                      : summary.level === 'low'
                        ? 'intelLevelHintLow'
                        : 'intelLevelHintInsufficient',
                ),
              },
              t(INTEL_LEVEL_KEYS[summary.level]),
            ),
            // v1.16.1: the health delta uses the probe's pill style and carries
            // the sample count as its tooltip instead of a separate label.
            h(
              'span',
              {
                key: 'delta',
                className: `dsh-tokenlens-intel-delta is-${delta === null ? 'none' : delta > 0 ? 'up' : delta < 0 ? 'down' : 'same'}`,
                'data-intel-delta': String(delta ?? ''),
                title: t('intelDays', { n: summary.days }),
              },
              deltaText,
            ),
          ),
        ),
        // v1.15.1: same number + `/100` treatment as the health score.
        // v1.15.2: no leading label; the group ends with the probe's own trend
        // (`探针 ↓12`), which is the only thing that needs naming here.
        probeScore === null
          ? null
          : h(
              'div',
              {
                key: 'probe',
                className: 'dsh-tokenlens-intel-group dsh-tokenlens-intel-group-probe',
                'data-intel-group': 'probe',
                'data-intel-summary-probe': String(probeScore),
                // v1.22.1: say how many runs were averaged, so 95 next to a
                // 100/100 latest run is self-explanatory.
                title:
                  probeHead.todayCount > 1
                    ? `${t('intelProbeScoreHint')} · ${t('intelProbeTodayRuns', {
                        n: probeHead.todayCount,
                        list: probeHead.todayScores.join(' / '),
                      })}`
                    : t('intelProbeScoreHint'),
              },
              h(
                'div',
                { key: 'score', className: 'dsh-tokenlens-intel-score' },
                h(
                  'span',
                  { key: 'value', className: 'dsh-tokenlens-intel-score-value' },
                  Number(probeScore).toFixed(1),
                ),
                h('span', { key: 'unit', className: 'dsh-tokenlens-intel-score-unit' }, '/100'),
              ),
              // v1.16.3: the probe gets the same normal/watch/low verdict chip the
              // health score has (85 / 70 thresholds, same as health).
              h(
                'span',
                {
                  key: 'level',
                  className: `dsh-tokenlens-intel-level is-${probeScore >= 85 ? 'normal' : probeScore >= 70 ? 'watch' : 'low'}`,
                  'data-intel-probe-level': probeScore >= 85 ? 'normal' : probeScore >= 70 ? 'watch' : 'low',
                  title: t(
                    probeScore >= 85
                      ? 'intelProbeLevelHintNormal'
                      : probeScore >= 70
                        ? 'intelProbeLevelHintWatch'
                        : 'intelProbeLevelHintLow',
                  ),
                },
                t(INTEL_LEVEL_KEYS[probeScore >= 85 ? 'normal' : probeScore >= 70 ? 'watch' : 'low']),
              ),
              probeDelta === null || probeDelta === 0
                ? null
                : h(
                    'span',
                    {
                      key: 'trend',
                      className: `dsh-tokenlens-intel-probe-delta${probeDelta < 0 ? ' is-down' : ' is-up'}`,
                      'data-intel-summary-probe-delta': String(probeDelta),
                    },
                    t(probeDelta < 0 ? 'intelProbeDrop' : 'intelProbeRise', { delta: Math.abs(probeDelta) }),
                  ),
            ),
        // v1.16.1: the AA reference sits AFTER the probe, in the same score-block
        // language (small label + value), and the verdict closes the row.
        row.aa === null
          ? null
          : h(
              'div',
              {
                key: 'aa',
                className: 'dsh-tokenlens-intel-group dsh-tokenlens-intel-group-aa',
                'data-intel-group': 'aa',
                'data-intel-aa': String(row.aa.score),
                title: t('intelBaselineTooltip'),
              },
              h(
                'div',
                { key: 'score', className: 'dsh-tokenlens-intel-score' },
                h('span', { key: 'label', className: 'dsh-tokenlens-intel-score-label' }, t('intelAaLabel')),
                h('span', { key: 'value', className: 'dsh-tokenlens-intel-score-value' }, String(row.aa.score)),
              ),
            ),
        buildIntelVerdict(row, probe, t),
      )
    }

    /**
     * The 0..100 health curve (v1.8.0), with the canary probe overlaid (v1.10.0).
     *
     * A day without a score keeps its slot but draws no point: the polyline is
     * split into runs, exactly like the TPS card, so a gap never implies a drop
     * to zero. The two dashed guides are the Host's own level thresholds.
     *
     * The probe writes no DSH session records, so a probe-only day is missing
     * from `row.days`; the axis is the UNION of both sources, and a day that has
     * only one of the two simply leaves the other series open there.
     */
    function buildIntelPlot(row, state, t, probe, axisDays, merged = false, speed = null) {
      const health = new Map(row.days.map((entry) => [entry.day, entry]))
      // v1.31.4: every recorded run keeps its mark, but scores from a DIFFERENT
      // question set (the monthly rotation) are never joined into one line — the
      // connector breaks at each version change instead of the old days vanishing.
      const probeScores = new Map()
      if (probe !== null && probe.enabled === true && Array.isArray(probe.recent)) {
        for (const run of probe.recent) {
          if (run.score === null || run.at === '') continue
          const day = localDayOfIso(run.at)
          if (day !== '') probeScores.set(day, { score: run.score, version: run.setVersion })
        }
      }
      // v1.13.0: the caller hands in the axis shared with the TPS card; without
      // it, fall back to this card's own union (health days + probe days).
      const dayList =
        Array.isArray(axisDays) && axisDays.length > 0
          ? axisDays
          : [...new Set([...health.keys(), ...probeScores.keys()])].sort()
      // v1.19.0: clicking a day drills into that day's 24 hours of the SAME
      // model, scored against the same baseline as the daily curve.
      const drillRequested = typeof state.intelDay === 'string' ? state.intelDay : ''
      const drillDay =
        drillRequested !== '' && Array.isArray(row.hours?.[drillRequested]) && row.hours[drillRequested].length > 0
          ? drillRequested
          : ''
      const drilled = drillDay === '' ? null : row.hours[drillDay]
      // v1.20.1: probe runs carry an exact instant, so their score can be placed
      // on the SAME hourly axis (violet) next to the health bars.
      // v1.22.2: several runs can land in the SAME hour; their tick is the hour's
      // average (matching the header's averaging) instead of the last one silently
      // overwriting the others.
      const probeByHour = new Map()
      if (drilled !== null && probe !== null && probe.enabled === true && Array.isArray(probe.recent)) {
        for (const run of probe.recent) {
          if (run.score === null || run.at === '') continue
          if (probe.setVersion !== '' && run.setVersion !== '' && run.setVersion !== probe.setVersion) continue
          if (localDayOfIso(run.at) !== drillDay) continue
          const hour = new Date(run.at).getHours()
          const bucket = probeByHour.get(hour) ?? []
          bucket.push(run.score)
          probeByHour.set(hour, bucket)
        }
      }
      const probeHourValue = (hour) => {
        const scores = probeByHour.get(hour)
        if (scores === undefined || scores.length === 0) return { score: null, count: 0 }
        const avg = Math.round(scores.reduce((total, score) => total + score, 0) / scores.length)
        return { score: avg, count: scores.length }
      }
      const days = drilled !== null
        ? Array.from({ length: 24 }, (_, hour) => {
            const slot = drilled.find((item) => item.hour === hour) ?? null
            const probeHour = probeHourValue(hour)
            return {
              day: `${drillDay}|${hour}`,
              hour,
              entry: slot === null ? null : { ...slot, day: drillDay },
              score: slot === null ? null : slot.score,
              probe: probeHour.score,
              probeCount: probeHour.count,
            }
          })
        : dayList.map((day) => ({
        day,
        entry: health.get(day) ?? null,
        score: health.get(day)?.score ?? null,
        probe: probeScores.has(day) ? probeScores.get(day).score : null,
        probeVersion: probeScores.has(day) ? probeScores.get(day).version : '',
      }))
      const count = days.length
      // v1.14.0: same plot geometry as the TPS card (320 wide, 4px side pad), so
      // a date lands on exactly the same vertical line in both cards.
      const width = 320
      // v1.20.7: the hourly view must occupy the SAME box as the TPS card's bar
      // plot (same height, no side padding), otherwise the two charts do not line
      // up vertically even with identical slot maths.
      // v1.30.3: one plot size for BOTH modes — the daily and hourly curves must
      // occupy the same box, so only the x scale changes when drilling.
      // v1.30.7: taller plot and near-edge x padding — the curve should fill the
      // card instead of floating inside it.
      const height = 156
      const pad = 2
      // v1.30.9: the same side padding in BOTH modes, so the daily and hourly
      // curves start/end at identical x positions.
      const xPad = pad
      // v1.30.9: ONE spacing formula for both modes (first point on the left pad,
      // last on the right pad), so the curve's drawn width never changes when
      // drilling — the hourly view is a curve, not slots, and needs no inset.
      const stepX = count > 1 ? (width - xPad * 2) / (count - 1) : 0
      const xOf = (index) => (count > 1 ? xPad + stepX * index : width / 2)
      // v1.26.0: the health axis is ZOOMED to 60..100 — real scores live in the
      // top band, so a 0..100 axis wasted 80% of the plot. Values below 60 are
      // clamped to the baseline and flagged by a red marker line.
      const HEALTH_FLOOR = 60
      const yOf = (score) =>
        height - pad - (Math.max(0, Math.min(1, (score - HEALTH_FLOOR) / (100 - HEALTH_FLOOR)))) * (height - pad * 2)
      // The shared hovered DAY drives this chart too (v1.13.0).
      const hovered = dayIndexOf(days, state.hoverDay)

      // v1.25.0: the TPS curve is overlaid on THIS plot with its own right-hand
      // scale (dashed blue), so the card is one chart instead of two.
      const tpsByDay = new Map()
      for (const entry of speed?.byDay ?? []) {
        if (Number.isFinite(entry?.tps) && entry.tps > 0) tpsByDay.set(entry.day, entry.tps)
      }
      const drilledSpeed =
        drilled !== null && speed !== null ? (speed.byDay ?? []).find((entry) => entry.day === drillDay) ?? null : null
      const tpsValueAt = (index) => {
        if (drilled !== null) {
          // Prefer the provider's hourly TPS slot; fall back to the SAME hour's
          // per-model slot (the one the curve is drawn from), so the overlay
          // never disappears when provider-level hourly attribution is missing.
          const slot = drilledSpeed?.hours?.[days[index]?.hour] ?? null
          if (slot !== null && slot !== undefined && Number.isFinite(slot.tps)) return slot.tps
          const modelTps = days[index]?.entry?.tps
          return Number.isFinite(modelTps) ? modelTps : null
        }
        const day = days[index]?.day
        return day !== undefined && tpsByDay.has(day) ? tpsByDay.get(day) : null
      }
      const tpsPairs = []
      days.forEach((entry, index) => {
        const value = tpsValueAt(index)
        if (value !== null) tpsPairs.push({ x: xOf(index), tps: value, index })
      })
      const tpsMax = tpsPairs.length === 0 ? 0 : Math.max(...tpsPairs.map((pair) => pair.tps))
      const yOfTps = (tps) => height - pad - (tps / Math.max(1, tpsMax)) * (height - pad * 2)
      // v1.26.0 (prototype B): TPS is an area under the health line, plus a thin
      // definition stroke; both share the right-hand TPS scale.
      const tpsArea =
        tpsPairs.length < 2
          ? null
          : h('polygon', {
              key: 'tps-area',
              className: 'dsh-tokenlens-intel-tps-area',
              points: [
                `${tpsPairs[0].x.toFixed(1)},${(height - pad).toFixed(1)}`,
                ...tpsPairs.map((pair) => `${pair.x.toFixed(1)},${yOfTps(pair.tps).toFixed(1)}`),
                `${tpsPairs[tpsPairs.length - 1].x.toFixed(1)},${(height - pad).toFixed(1)}`,
              ].join(' '),
              // v1.30.5: the area is the line's own colour at low alpha, so the
              // curve and its fill read as one series.
              fill: 'rgba(86,180,233,.20)',
              stroke: 'none',
              'data-intel-tps-area': 'true',
              'aria-hidden': 'true',
            })
      const tpsLine =
        tpsPairs.length < 2
          ? null
          : h('polyline', {
              key: 'tps-line',
              className: 'dsh-tokenlens-intel-tps-line',
              points: tpsPairs.map((pair) => `${pair.x.toFixed(1)},${yOfTps(pair.tps).toFixed(1)}`).join(' '),
              fill: 'none',
              stroke: '#56b4e9',
              'stroke-width': '1.2',
              'stroke-linejoin': 'round',
              'data-intel-tps-line': 'true',
              'aria-hidden': 'true',
            })
      // Anything at/below the 60 floor gets a red baseline so a clamped point is
      // never silently mistaken for "exactly 60".
      const belowFloor = days.some((entry) => entry.score !== null && entry.score < HEALTH_FLOOR)
      const floorMark = belowFloor
        ? h('line', {
            key: 'floor',
            className: 'dsh-tokenlens-intel-floor',
            x1: '0',
            x2: String(width),
            y1: (height - pad).toFixed(1),
            y2: (height - pad).toFixed(1),
            stroke: '#d05545',
            'stroke-width': '1.2',
            'stroke-dasharray': '3 3',
            'data-intel-floor': 'true',
            'aria-hidden': 'true',
          })
        : null
      const tpsAxisLabels = h(
        'div',
        {
          key: 'tps-axis',
          className: 'dsh-tokenlens-intel-tpsaxis',
          'data-intel-tps-axis': 'true',
          // v1.30.9: pin the scale to the PLOT height (not the plot+axis row),
          // so its 0 tick lands inside the chart like the left column's 60.
          style: { height: `${height}px` },
          'aria-hidden': 'true',
        },
        [tpsMax, tpsMax / 2, 0].map((value) =>
          h(
            'span',
            { key: `tps-${value}`, style: { top: `${(yOfTps(value) / height) * 100}%` } },
            `${Math.round(value)}`,
          ),
        ),
      )

      let run = []
      const runs = []
      const points = []
      days.forEach((entry, index) => {
        if (entry.score === null) {
          if (run.length > 0) {
            runs.push(run)
            run = []
          }
          return
        }
        const point = { x: xOf(index), y: yOf(entry.score), index }
        run.push(point)
        points.push(point)
      })
      if (run.length > 0) runs.push(run)

      // The probe series: markers on every run day, connected while consecutive.
      let probeRun = []
      const probeRuns = []
      const probeDots = []
      let probeVersionOfRun = ''
      days.forEach((entry, index) => {
        // A question-set change breaks the connector: two different sets are not
        // comparable, so their marks must not be joined by one line.
        const broken = probeRun.length > 0 && entry.probeVersion !== probeVersionOfRun
        if (entry.probe === null || broken) {
          if (probeRun.length > 0) {
            probeRuns.push(probeRun)
            probeRun = []
          }
          if (entry.probe === null) return
        }
        const point = { x: xOf(index), y: yOf(entry.probe), index }
        probeRun.push(point)
        probeDots.push(point)
        probeVersionOfRun = entry.probeVersion
      })
      if (probeRun.length > 0) probeRuns.push(probeRun)

      const guides = [85, 70].map((value) =>
        h('line', {
          key: `guide-${value}`,
          className: 'dsh-tokenlens-intel-guide',
          x1: '0',
          x2: String(width),
          y1: yOf(value).toFixed(1),
          y2: yOf(value).toFixed(1),
          stroke: 'currentColor',
          'stroke-width': '1',
          'stroke-dasharray': '2 3',
          'stroke-opacity': '.28',
          'data-intel-guide': String(value),
          'aria-hidden': 'true',
        }),
      )
      const crosshair =
        hovered === null
          ? null
          : h('line', {
              key: 'crosshair',
              className: 'dsh-tokenlens-intel-crosshair',
              x1: xOf(hovered).toFixed(1),
              x2: xOf(hovered).toFixed(1),
              y1: '0',
              y2: String(height),
              stroke: 'currentColor',
              'stroke-width': '1',
              'stroke-opacity': '.35',
              'data-intel-crosshair': String(hovered),
              'aria-hidden': 'true',
            })
      // v1.23.0: one continuous line across gaps — a day without samples simply
      // has no dot, the line still joins its neighbours instead of breaking.
      const lines =
        points.length < 2
          ? null
          : h('polyline', {
          key: 'line',
          className: 'dsh-tokenlens-intel-line',
          points: points.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' '),
          fill: 'none',
          stroke: 'currentColor',
          'stroke-width': '1.6',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          'vector-effect': 'non-scaling-stroke',
          'aria-hidden': 'true',
        })
      const dots = points.map((point) =>
        h('circle', {
          key: `dot-${point.index}`,
          cx: point.x.toFixed(1),
          cy: point.y.toFixed(1),
          r: hovered === point.index ? '2.6' : '1.6',
          fill: 'currentColor',
          'data-intel-dot': String(point.index),
          'aria-hidden': 'true',
        }),
      )
      // v1.31.4: one connector per version run — old marks stay visible, but the
      // line never joins two different question sets.
      const probeLines = probeRuns
        .filter((run) => run.length >= 2)
        .map((run, index) =>
          h('polyline', {
            key: `probe-line-${index}`,
            className: 'dsh-tokenlens-intel-probe-line',
            points: run.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' '),
            fill: 'none',
            stroke: '#e69f00',
            'stroke-width': '1.4',
            // v1.30.6: the probe is a SOLID line again (both views).
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            'vector-effect': 'non-scaling-stroke',
            'data-intel-probe-version-joins': 'true',
            'aria-hidden': 'true',
          }),
        )
      // v1.30.2: the daily and hourly views must share ONE visual language, so the
      // probe mark is a small circle in both (it used to be a square here and a
      // slot-wide bar in the hourly view).
      const probeMarks = probeDots.map((point) =>
        h('circle', {
          key: `probe-${point.index}`,
          className: 'dsh-tokenlens-intel-probe-dot',
          cx: point.x.toFixed(1),
          cy: point.y.toFixed(1),
          r: '2.2',
          fill: '#e69f00',
          'data-intel-probe-dot': String(point.index),
          'aria-hidden': 'true',
        }),
      )
      // v1.30.1: the hourly probe is a DOT now (the old slot-wide violet bar read
      // as a second chart element); same colour language as the daily marks.
      const probeMarksHourly =
        drilled === null
          ? null
          : probeDots.map((point) =>
              h('circle', {
                key: `probe-mark-${point.index}`,
                className: 'dsh-tokenlens-intel-probe-mark',
                cx: point.x.toFixed(1),
                cy: point.y.toFixed(1),
                r: '2.2',
                fill: '#e69f00',
                'data-intel-probe-mark': String(point.index),
                'aria-hidden': 'true',
              }),
            )
      const probeConnector =
        drilled === null || probeDots.length < 2
          ? null
          : h('polyline', {
              key: 'probe-line',
              className: 'dsh-tokenlens-intel-probe-line',
              points: probeDots.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' '),
              fill: 'none',
              stroke: '#e69f00',
              // Same solid/width/cap as the daily probe line (v1.30.6).
              'stroke-width': '1.4',
              'stroke-linecap': 'round',
              'stroke-linejoin': 'round',
              'vector-effect': 'non-scaling-stroke',
              'data-intel-probe-line': 'true',
              'aria-hidden': 'true',
            })
      const columnWidth = count > 1 ? stepX : width - pad * 2
      const hitAreas = days.map((entry, index) =>
        h(
          'rect',
          {
            key: `hit-${index}`,
            x: Math.max(0, Math.min(width - 1, xOf(index) - columnWidth / 2)).toFixed(1),
            y: '0',
            width: Math.max(1, columnWidth).toFixed(1),
            height: String(height),
            fill: 'transparent',
            'data-intel-hover': String(index),
            onMouseEnter: () => setIntelHover(entry.day),
            onMouseLeave: () => setHoverDay(null),
            // v1.19.0: a daily bar drills into that day; in the hourly view a
            // click returns to the daily curve.
            onClick: () => setIntelDay(drilled === null ? entry.day : ''),
            'data-intel-drill': drilled === null ? 'in' : 'out',
          },
          h('title', { key: 'tip' }, intelReadoutOf(entry, t)),
        ),
      )
      const svg = h(
        'svg',
        {
          key: 'svg',
          className: `dsh-tokenlens-intel-svg${drilled !== null ? ' is-hourly' : ''}`,
          viewBox: `0 0 ${width} ${height}`,
          preserveAspectRatio: 'none',
          role: 'img',
          'aria-label': t('intelAria'),
          'data-intel-chart': 'true',
        },
        guides,
        crosshair,
        lines,
        // Daily: violet line + dot per run. Hourly: a same-width violet tick at
        // the probe height, joined by one line to the next probe point.
        drilled === null ? probeLines : probeConnector,
        dots,
        drilled === null ? probeMarks : probeMarksHourly,
        tpsArea,
        tpsLine,
        floorMark,
        hitAreas,
      )
      // v1.14.0: the same frame as the TPS card — a Y-axis column on the left and
      // a date row underneath — so the two plot areas are identical and dates
      // align across the cards.
      const yAxis = h(
        'div',
        {
          key: 'y',
          className: 'dsh-tokenlens-intel-yaxis dsh-tokenlens-speed-yaxis',
          // v1.30.7: 22px on both sides — just enough for the labels, so the
          // curve reaches close to both card edges.
          style: { width: '22px', minWidth: '22px' },
          'aria-hidden': 'true',
        },
        [100, 85, 70, 60].map((value) =>
          h(
            'span',
            {
              key: `yt-${value}`,
              className: 'dsh-tokenlens-chart-tick dsh-tokenlens-speed-ytick',
              'data-intel-ytick': String(value),
              style:
                value === 60
                  ? // v1.30.8: lift the lowest tick INTO the plot box, clear of the
                    // date row that lives underneath it.
                    { top: 'auto', bottom: '16px', transform: 'none' }
                  : { top: `${(yOf(value) / height) * 100}%` },
            },
            String(value),
          ),
        ),
      )
      const xLabels = chartXLabelIndices(count)
      const xAxis = h(
        'div',
        {
          key: 'axis',
          className: 'dsh-tokenlens-intel-axis dsh-tokenlens-speed-axis',
          'data-intel-axis': 'true',
          'aria-hidden': 'true',
        },
        xLabels.map((index) =>
          h(
            'span',
            {
              key: `x-${index}`,
              'data-intel-xlabel': String(index),
              // v1.30.8: edge labels align to the plot edge instead of centring
              // over it, so they never run into the side axis columns.
              style: {
                left: `${(xOf(index) / width) * 100}%`,
                transform:
                  index === 0
                    ? 'translateX(0)'
                    : index === count - 1
                      ? 'translateX(-100%)'
                      : 'translateX(-50%)',
              },
            },
            drilled !== null
              ? `${String(days[index]?.hour ?? 0).padStart(2, '0')}:00`
              : (days[index]?.day ?? '').slice(5),
          ),
        ),
      )
      const readoutEntry = hovered === null ? null : days[hovered]
      // v1.31.4: a mark from a previous question set says so in the readout — its
      // score is shown, but not as if it belonged to the current set.
      const readoutTextOf = (entry) => {
        if (entry === null || entry === undefined) return ''
        const base = intelReadoutOf(entry, t)
        if (entry.probeVersion === '' || probe === null || probe.setVersion === '' || entry.probeVersion === probe.setVersion) {
          return base
        }
        return `${base} · ${t('intelProbeOldSet', { version: entry.probeVersion })}`
      }
      // The line above the chart is the static latest-day summary; hovering the
      // plot puts the same information in a bubble over the point (v1.15.0),
      // exactly like the TPS card.
      const lastEntry = days.length === 0 ? null : days[days.length - 1]
      const plotMove = (event) => {
        const index = chartIndexFromEvent(event, count)
        if (index === null) return
        const entry = days[index]
        if (entry !== undefined) setIntelHover(entry.day)
      }
      const clearHover = () => setHoverDay(null)
      // v1.21.2: the colour legend sits ABOVE the bars (a label strip), so the
      // reader knows what green / violet mean before looking at the chart.
      // v1.31.4: any recorded run earns the legend entry (old sets included).
      const showProbeLegend = drilled === null ? probeScores.size > 0 : probeDots.length > 0
      const legend =
        !showProbeLegend && tpsPairs.length === 0
          ? null
          : h(
              'div',
              { key: 'legend', className: 'dsh-tokenlens-intel-legend' },
              h(
                'span',
                { key: 'health', className: 'dsh-tokenlens-intel-legend-item' },
                h('span', { key: 'sw', className: 'dsh-tokenlens-intel-legend-swatch', 'data-kind': 'health' }),
                t('intelHealthLegend'),
              ),
              showProbeLegend
                ? h(
                    'span',
                    { key: 'probe', className: 'dsh-tokenlens-intel-legend-item' },
                    h('span', { key: 'sw', className: 'dsh-tokenlens-intel-legend-swatch', 'data-kind': 'probe' }),
                    t('intelProbeLegend'),
                  )
                : null,
              // v1.25.0: the dashed blue overlay that shares this plot.
              tpsPairs.length === 0
                ? null
                : h(
                    'span',
                    { key: 'tps', className: 'dsh-tokenlens-intel-legend-item' },
                    h('span', { key: 'sw', className: 'dsh-tokenlens-intel-legend-swatch', 'data-kind': 'tps' }),
                    t('intelSpeedLegend'),
                  ),
            )
      return h(
        'div',
        { key: 'plot', className: 'dsh-tokenlens-intel-plot' },
        h(
          'div',
          {
            key: 'readout',
            className: 'dsh-tokenlens-intel-readout',
            'data-intel-readout': hovered === null ? 'none' : String(hovered),
            'data-intel-view': drillDay === '' ? 'day' : 'hour',
          },
          drillDay === ''
            ? lastEntry === null
              ? h('span', { key: 'static' }, t('intelLatestLabel', { value: '' }))
              : readoutTextOf(lastEntry)
            : h(
                'span',
                { key: 'hour-title' },
                // v1.21.4: the header number is the WHOLE DAY's score, so say so
                // here — otherwise an 88 bar next to a 100 header looks wrong.
                t('intelDrillTitle', {
                  day: chartDayLabel(drillDay),
                  daily: String(headlineOf(row).score ?? '—'),
                }),
              ),
          // v1.19.2: a click NEVER does nothing silently — either the hourly view
          // opens, or the card says why it cannot.
          drillRequested !== '' && drillDay === ''
            ? h('span', { key: 'nodata', className: 'dsh-tokenlens-intel-asof', 'data-intel-drill-empty': 'true' }, t('intelDrillNoData'))
            : null,
          // v1.30.4: the drill-back control lives in the TPS header row only (the
          // merged card has room for ONE), so this inline copy is gone.
        ),
        legend,
        h(
          'div',
          {
            key: 'body',
            className: 'dsh-tokenlens-intel-body',
          },
          yAxis,
          h(
            'div',
            {
              key: 'plotarea',
              className: 'dsh-tokenlens-intel-plotarea',
              'data-intel-plotarea': 'true',
              onMouseMove: plotMove,
              onPointerMove: plotMove,
              onMouseLeave: clearHover,
              onPointerLeave: clearHover,
            },
            // v1.27.0: the hourly view is a CURVE too (same SVG pipeline as the
            // daily view), so the card reads the same in both modes — bars are
            // gone. Hover still comes from the plot area, clicks from the hit
            // columns.
            svg,
            readoutEntry === null
              ? null
              : h(
                  'div',
                  {
                    key: 'bubble',
                    className: 'dsh-tokenlens-chart-readout dsh-tokenlens-intel-bubble',
                    'data-intel-bubble': 'true',
                    role: 'status',
                    style: chartReadoutStyle(hovered, count),
                  },
                  readoutTextOf(readoutEntry),
                ),
            // v1.25.0: the TPS right-hand scale sits inside the plot area.
            tpsPairs.length > 0 ? tpsAxisLabels : null,
            // v1.15.3: the date row lives INSIDE the plot area (like the TPS
            // card), so its width excludes the Y-axis column and both cards place
            // every date at the same x.
            // v1.24.0 (plan B): merged into one card with the TPS chart below, so
            // the DAILY view draws the date row once (on the lower layer); the
            // hourly drill keeps its own row because its axis is hours.
            // v1.29.0: the merged card owns the only plot, so it must draw the
            // date row itself — the old TPS layer that used to carry it is hidden.
            xAxis,
          ),
        ),
      )
    }

    /** Local `YYYY-MM-DD` of an ISO instant (the chart axis is local days). */
    function localDayOfIso(value) {
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return ''
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    }

    /** One hovered day as a readable line (health and/or probe). */
    function intelReadoutOf(entry, t) {
      // v1.19.4: hourly entries carry a synthetic `YYYY-MM-DD|H` key; show the
      // date plus the hour instead of the raw key.
      const raw = String(entry.day ?? '')
      const baseDay = raw.includes('|') ? raw.slice(0, raw.indexOf('|')) : raw
      const day =
        Number.isFinite(entry.hour) && entry.hour !== undefined
          ? `${chartDayLabel(baseDay)} ${String(entry.hour).padStart(2, '0')}:00`
          : chartDayLabel(entry.day)
      const parts = []
      // v1.31.3: the three sub-scores behind the day's score, so a TPS drop that
      // is offset by longer answers (or a worse first token) is visible.
      const breakdown = entry.parts ?? entry.entry?.parts ?? null
      if (breakdown !== null) {
        parts.push(
          t('intelHoverParts', {
            output: breakdown.outputPerRequest === null || breakdown.outputPerRequest === undefined ? '—' : String(Math.round(breakdown.outputPerRequest)),
            tps: breakdown.tps === null || breakdown.tps === undefined ? '—' : String(Math.round(breakdown.tps)),
            ttft: breakdown.ttftSeconds === null || breakdown.ttftSeconds === undefined ? '—' : String(Math.round(breakdown.ttftSeconds)),
          }),
        )
      }
      if (entry.score !== null && entry.score !== undefined) {
        const health = entry.entry ?? {}
        parts.push(
          t('intelHoverReadout', {
            day,
            score: entry.score,
            tps: Number.isFinite(health.tps) ? health.tps.toFixed(1) : '—',
            ttft: Number.isFinite(health.ttftSeconds) ? health.ttftSeconds.toFixed(1) : '—',
            out: Number.isFinite(health.outputPerRequest) ? Math.round(health.outputPerRequest) : '—',
          }),
        )
      } else if (entry.entry !== null && entry.entry !== undefined) {
        parts.push(t('intelHoverNoScore', { day, steps: entry.entry.steps }))
      } else {
        parts.push(t('intelHoverProbeOnly', { day }))
      }
      if (entry.probe !== null && entry.probe !== undefined) {
        parts.push(
          entry.probeCount > 1
            ? t('intelHoverProbeAvg', { score: entry.probe, n: entry.probeCount })
            : t('intelHoverProbe', { score: entry.probe }),
        )
      }
      return parts.join(' · ')
    }

    /** Latest signal values beside the model's own baseline. */
    function buildIntelSignals(row, t) {
      const latest = [...row.days].reverse().find((entry) => entry.score !== null) ?? row.days[row.days.length - 1] ?? null
      if (latest === null) return null
      const baseline = row.baseline
      const items = [
        {
          key: 'tps',
          label: t('intelSignalTps'),
          value: latest.tps === null ? '—' : `${latest.tps.toFixed(1)} tok/s`,
          base: baseline.tps === null ? '' : t('intelBaselineLabel', { value: `${baseline.tps.toFixed(1)} tok/s` }),
        },
        {
          key: 'ttft',
          label: t('intelSignalTtft'),
          value: latest.ttftSeconds === null ? '—' : `${latest.ttftSeconds.toFixed(1)}s`,
          base:
            baseline.ttftSeconds === null ? '' : t('intelBaselineLabel', { value: `${baseline.ttftSeconds.toFixed(1)}s` }),
        },
        {
          key: 'out',
          label: t('intelSignalOut'),
          value: latest.outputPerRequest === null ? '—' : `${Math.round(latest.outputPerRequest)} tok`,
          base:
            baseline.outputPerRequest === null
              ? ''
              : t('intelBaselineLabel', { value: `${Math.round(baseline.outputPerRequest)} tok` }),
        },
      ]
      return h(
        'div',
        { key: 'signals', className: 'dsh-tokenlens-intel-signals' },
        items.map((item) =>
          h(
            'div',
            { key: item.key, className: 'dsh-tokenlens-intel-signal', 'data-intel-signal': item.key },
            h('span', { key: 'label', className: 'dsh-tokenlens-intel-signal-label' }, item.label),
            h('span', { key: 'value', className: 'dsh-tokenlens-intel-signal-value' }, item.value),
            item.base === ''
              ? null
              : h('span', { key: 'base', className: 'dsh-tokenlens-intel-signal-base' }, item.base),
          ),
        ),
      )
    }

    /**
     * The optional canary-probe row (v1.9.0).
     *
     * Three states: off (opt-in, explains the cost), enabled but unresolvable
     * (names the missing piece), and ready (last score, a sparkline of recent
     * runs, and a manual "measure now").
     */
    /**
     * Scope the probe scores to the provider the dialog is showing (v1.23.1).
     *
     * A run records the route it ran through; an older record without a
     * `providerId` is treated as unknown and still shown, so nothing disappears
     * after upgrading. When every run belongs to another route the card says so
     * instead of reusing that route's score.
     */
    function scopeProbe(probe, providerId) {
      if (probe === null || probe === undefined) return probe
      const wanted = typeof providerId === 'string' ? providerId : ''
      if (wanted === '') return probe
      const recent = (Array.isArray(probe.recent) ? probe.recent : []).filter(
        (run) => run.providerId === '' || run.providerId === wanted,
      )
      const scopedLast =
        probe.lastRun === null ||
        probe.lastRun === undefined ||
        probe.lastRun.providerId === '' ||
        probe.lastRun.providerId === wanted
          ? probe.lastRun
          : null
      // v1.31.4: older records carry no providerId, so they stay in `recent` while
      // `lastRun` (a newer run on another route) is filtered out. Fall back to the
      // newest scoped run instead of claiming "no probe run yet".
      const lastRun = scopedLast ?? (recent.length === 0 ? null : recent[recent.length - 1])
      const latestAny = (Array.isArray(probe.recent) ? probe.recent : []).slice(-1)[0] ?? probe.lastRun ?? null
      const foreignProvider =
        recent.length === 0 && latestAny !== null && latestAny.providerId !== '' && latestAny.providerId !== wanted
          ? latestAny.providerId
          : ''
      return { ...probe, recent, lastRun, foreignProvider }
    }

    /**
     * The 「官方对照」 row (v1.31.2): agreement / pass delta / latency delta of the
     * last on-demand dual run, plus the button that starts a new one.
     */
    function buildOfficialRow(official, state, t) {
      if (official === null) return null
      if (official.enabled !== true && official.last === null) return null
      const comparison = official.last?.comparison ?? null
      const status = comparison?.status ?? 'none'
      const statusText =
        status === 'match'
          ? t('intelOfficialMatch', { n: comparison.agreement })
          : status === 'soft'
            ? t('intelOfficialSoft', { n: comparison.agreement })
            : status === 'suspect'
              ? t('intelOfficialSuspect', { n: comparison.agreement })
              : t('intelOfficialNever')
      const busy = official.running === true || state.officialInFlight === true
      const chips = []
      if (comparison !== null && Number.isFinite(comparison.passDelta)) {
        chips.push(
          h('span', { key: 'pass', className: 'dsh-tokenlens-intel-official-meta' }, t('intelOfficialPass', { n: comparison.passDelta })),
        )
      }
      if (comparison !== null && Number.isFinite(comparison.latencyDeltaPct)) {
        chips.push(
          h('span', { key: 'lat', className: 'dsh-tokenlens-intel-official-meta' }, t('intelOfficialLatency', { n: comparison.latencyDeltaPct })),
        )
      }
      const children = [
        h('span', { key: 'label', className: 'dsh-tokenlens-intel-official-label' }, t('intelOfficialTitle')),
        h('span', { key: 'dot', className: 'dsh-tokenlens-intel-official-dot', 'aria-hidden': 'true' }),
        h('span', { key: 'state', className: `dsh-tokenlens-intel-official-state is-${status}` }, statusText),
        ...chips,
      ]
      if (official.configured !== true) {
        children.push(h('span', { key: 'hint', className: 'dsh-tokenlens-intel-official-meta' }, t('intelOfficialNotConfigured')))
      } else {
        children.push(
          h(
            'button',
            {
              key: 'run',
              type: 'button',
              className: 'dsh-tokenlens-link-button',
              'data-intel-official-run': 'true',
              disabled: busy,
              onClick: () => {
                void requestOfficialRun()
              },
            },
            busy ? t('intelProbeRunning') : t('intelOfficialRun'),
          ),
        )
      }
      return h(
        'div',
        {
          key: 'official',
          className: 'dsh-tokenlens-intel-official',
          'data-intel-official': status,
          title: t('intelOfficialHint'),
        },
        ...children,
      )
    }

    /**
     * The 「通道校验」 row (v1.31.0).
     *
     * Zero-cost by default: it shows whether the latest fingerprint still matches
     * the route's baseline (`/models`, error shape, one-token completion). The
     * manual check costs a handful of tokens; the spot-check list costs none.
     */
    function buildFingerprintRow(fingerprint, probe, state, t) {
      if (fingerprint === null || fingerprint.enabled !== true) return null
      const status = fingerprint.status
      const changes = fingerprint.changes.map((change) => change.key)
      const statusText =
        status === 'drift' ? t('intelFpDrift') : status === 'unknown' ? t('intelFpUnknown') : t('intelFpMatch')
      const busy = fingerprint.running === true || state.fingerprintInFlight === true
      const spot = probe?.spotCheck ?? []
      const row = h(
        'div',
        {
          key: 'fp',
          className: 'dsh-tokenlens-intel-fp',
          'data-intel-fingerprint': status,
          title: changes.length === 0 ? '' : t('intelFpChanges', { items: changes.join(', ') }),
        },
        h('span', { key: 'label', className: 'dsh-tokenlens-intel-fp-label' }, t('intelFpTitle')),
        h('span', { key: 'dot', className: 'dsh-tokenlens-intel-fp-dot', 'aria-hidden': 'true' }),
        h('span', { key: 'state', className: `dsh-tokenlens-intel-fp-state is-${status}`, 'data-intel-fp-status': status }, statusText),
        fingerprint.costTokens > 0
          ? h('span', { key: 'cost', className: 'dsh-tokenlens-intel-fp-meta' }, t('intelFpCost', { n: fingerprint.costTokens }))
          : null,
        h(
          'button',
          {
            key: 'run',
            type: 'button',
            className: 'dsh-tokenlens-link-button',
            'data-intel-fp-run': 'true',
            disabled: busy,
            onClick: () => {
              void requestFingerprint()
            },
          },
          busy ? t('intelProbeRunning') : t('intelFpRun'),
        ),
        spot.length === 0
          ? null
          : h(
              'button',
              {
                key: 'spot',
                type: 'button',
                className: 'dsh-tokenlens-link-button',
                'data-intel-fp-spot': 'true',
                onClick: () => store.set({ fpSpotOpen: store.get().fpSpotOpen !== true }),
              },
              t('intelFpSpot'),
            ),
        h('a', { key: 'chat', className: 'dsh-tokenlens-link-button', href: 'https://chat.deepseek.com', target: '_blank', rel: 'noreferrer noopener' }, t('intelFpSpotOpen')),
      )
      // v1.31.8: "指纹变化" must say WHAT changed — list each field with its old
      // and new value right under the row (no hover digging needed).
      const changeKeyLabel = (key) => {
        const labels = {
          model: 'intelFpKeyModel',
          system_fingerprint: 'intelFpKeyFingerprint',
          tokenizer: 'intelFpKeyTokenizer',
          server: 'intelFpKeyServer',
          'request-id': 'intelFpKeyRequestId',
          models: 'intelFpKeyModels',
          'model-listed': 'intelFpKeyModels',
          'one-token': 'intelFpKeyOneToken',
        }
        return labels[key] === undefined ? key : t(labels[key])
      }
      const changeDetail =
        status === 'drift' && fingerprint.changes.length > 0
          ? h(
              'div',
              {
                key: 'fp-detail',
                className: 'dsh-tokenlens-intel-fp-detail',
                'data-intel-fp-changes': String(fingerprint.changes.length),
              },
              t('intelFpChangesLine', {
                items: fingerprint.changes
                  .map((change) =>
                    t('intelFpChangeItem', {
                      key: changeKeyLabel(change.key),
                      from: change.from === '' ? '—' : change.from,
                      to: change.to === '' ? '—' : change.to,
                    }),
                  )
                  .join(' · '),
              }),
            )
          : null
      // v1.31.9: an empty spot-check list must not render an empty panel (it used
      // to appear below the drift line with only a 关闭 button).
      const spotOpen = state.fpSpotOpen === true && spot.length > 0
      if (changeDetail === null && !spotOpen) return row
      return h(
        'div',
        { key: 'fp-wrap', className: 'dsh-tokenlens-intel-fp-wrap' },
        row,
        changeDetail,
        spotOpen ? h(
          'div',
          { key: 'spot-panel', className: 'dsh-tokenlens-intel-fp-spot', 'data-intel-fp-spot-panel': 'true' },
          h('div', { key: 'title', className: 'dsh-tokenlens-intel-fp-spot-title' }, t('intelFpSpotTitle')),
          ...spot.map((item, index) =>
            h(
              'div',
              { key: `item-${index}`, className: 'dsh-tokenlens-intel-fp-item' },
              h(
                'div',
                { key: 'head', className: 'dsh-tokenlens-intel-fp-item-head' },
                h('span', { key: 'id', className: 'dsh-tokenlens-intel-fp-item-id' }, `${item.id} · ${item.detail}`),
                h(
                  'button',
                  {
                    key: 'copy',
                    type: 'button',
                    className: 'dsh-tokenlens-link-button',
                    'data-intel-fp-copy': item.id,
                    onClick: () => {
                      const nav = typeof navigator === 'undefined' ? null : navigator
                      if (nav?.clipboard?.writeText) void nav.clipboard.writeText(item.prompt)
                    },
                  },
                  t('intelFpSpotCopy'),
                ),
              ),
              h('pre', { key: 'prompt', className: 'dsh-tokenlens-intel-fp-prompt' }, item.prompt),
            ),
          ),
          h(
            'button',
            {
              key: 'close',
              type: 'button',
              className: 'dsh-tokenlens-link-button',
              onClick: () => store.set({ fpSpotOpen: false }),
            },
            t('intelFpSpotClose'),
          ),
        ) : null,
      )
    }

    function buildIntelProbe(probe, state, t) {
      if (probe === null) return null
      const title = h('span', { key: 'title', className: 'dsh-tokenlens-intel-probe-title' }, t('intelProbeTitle'))
      const hint = (text) => h('span', { key: 'hint', className: 'dsh-tokenlens-intel-hint' }, text)
      if (probe.enabled !== true) {
        return h(
          'div',
          { key: 'probe', className: 'dsh-tokenlens-intel-probe', 'data-intel-probe': 'off' },
          title,
          hint(t('intelProbeOff')),
        )
      }
      if (probe.configured !== true) {
        return h(
          'div',
          { key: 'probe', className: 'dsh-tokenlens-intel-probe', 'data-intel-probe': 'unconfigured' },
          title,
          hint(probe.reason === 'no-model' ? t('intelProbeNoModel') : t('intelProbeUnconfigured')),
        )
      }
      const last = probe.lastRun
      // v1.20.2: show the planned slot vs the actual run time — a catch-up run
      // (computer asleep / dialog closed at the slot) is not a bug.
      const plannedClock =
        typeof probe.plannedAt === 'string' && probe.plannedAt !== '' ? formatClock(probe.plannedAt) : ''
      // v1.30.0: the set rotates monthly (4 anchors stay fixed), so the row says
      // which rotation the score belongs to and when the next one starts.
      const rotationIndex = probe.rotation?.index ?? null
      // v1.31.6: the remaining time is shown in the unit that actually fits —
      // an hourly rotation must not read "1 天后换题".
      const rotationMs =
        probe.rotation?.nextRotationAt !== undefined && probe.rotation?.nextRotationAt !== ''
          ? Date.parse(probe.rotation.nextRotationAt) - Date.now()
          : null
      const rotationText =
        rotationIndex === null || Number.isNaN(rotationIndex)
          ? ''
          : rotationMs === null || Number.isNaN(rotationMs)
            ? t('intelProbeRotation', { n: rotationIndex })
            : rotationMs <= 0
              ? t('intelProbeRotationNow', { n: rotationIndex })
              : rotationMs >= 86_400_000
                ? t('intelProbeRotationDays', { n: rotationIndex, days: Math.ceil(rotationMs / 86_400_000) })
                : rotationMs >= 3_600_000
                  ? t('intelProbeRotationHours', { n: rotationIndex, hours: Math.max(1, Math.round(rotationMs / 3_600_000)) })
                  : t('intelProbeRotationMinutes', { n: rotationIndex, minutes: Math.max(1, Math.ceil(rotationMs / 60_000)) })
      const scoreText =
        last === null
          ? probe.foreignProvider !== ''
            ? t('intelProbeForeign', { provider: probe.foreignProvider })
            : t('intelProbeNever')
          : last.score === null
            ? t('intelProbeFailed', { error: String(last.error ?? 'error') })
            : t(plannedClock === '' ? 'intelProbeLast' : 'intelProbeLastPlanned', {
                time: formatClock(last.at),
                score: String(last.score),
                planned: plannedClock,
              })
      const busy = probe.running === true || state.probeInFlight === true
      const error = state.probeError === null || state.probeError === undefined
        ? null
        : t('intelProbeError', { error: String(state.probeError.code ?? 'error') })
      // The delta is only meaningful inside one question set: a version change
      // starts a new series rather than a drop.
      const scored = (Array.isArray(probe.recent) ? probe.recent : []).filter(
        (run) => probe.setVersion === '' || run.setVersion === '' || run.setVersion === probe.setVersion,
      )
      const latestScore = scored.length === 0 ? null : scored[scored.length - 1].score
      const earlier = scored.slice(-4, -1)
      const delta =
        latestScore === null || earlier.length === 0
          ? null
          : latestScore - Math.round(earlier.reduce((sum, run) => sum + run.score, 0) / earlier.length)
      // v1.31.5: `last` may be a `recent` entry (the fallback when `lastRun` was
      // filtered by provider), which has no `items` array — never assume it does.
      const failedItems =
        last === null || !Array.isArray(last.items) ? [] : last.items.filter((item) => item.pass !== true).map((item) => item.id)
      const scoreTitle =
        last === null
          ? ''
          : failedItems.length === 0
            ? t('intelProbeAllPass')
            : t('intelProbeFailedItems', { items: failedItems.join(', ') })
      return h(
        'div',
        { key: 'probe', className: 'dsh-tokenlens-intel-probe', 'data-intel-probe': 'ready' },
        title,
        buildIntelSpark(Array.isArray(probe.recent) ? probe.recent : []),
        h(
          'span',
          {
            key: 'score',
            className: 'dsh-tokenlens-intel-probe-score',
            'data-intel-probe-score': String(last?.score ?? ''),
            title: scoreTitle,
          },
          scoreText,
        ),
        rotationText === ''
          ? null
          : h(
              'span',
              {
                key: 'rotation',
                className: 'dsh-tokenlens-intel-probe-rotation',
                'data-intel-probe-rotation': String(rotationIndex),
                title: t('intelProbeRotationHint', { version: probe.rotation?.version ?? '' }),
              },
              rotationText,
            ),
        delta === null || delta === 0
          ? null
          : h(
              'span',
              {
                key: 'delta',
                className: `dsh-tokenlens-intel-probe-delta${delta < 0 ? ' is-down' : ' is-up'}`,
                'data-intel-probe-delta': String(delta),
              },
              t(delta < 0 ? 'intelProbeDrop' : 'intelProbeRise', { delta: Math.abs(delta) }),
            ),
        h(
          'button',
          {
            key: 'run',
            type: 'button',
            className: 'dsh-tokenlens-link-button',
            'data-intel-probe-run': 'true',
            disabled: busy,
            onClick: () => {
              void requestProbeRun()
            },
          },
          busy ? t('intelProbeRunning') : t('intelProbeRun'),
        ),
        Array.isArray(probe.recent) && probe.recent.length > 0
          ? h('span', { key: 'records', className: 'dsh-tokenlens-intel-probe-records' }, t('intelProbeRecords', { n: probe.recent.length }))
          : null,
        error === null ? null : hint(error),
        // v1.16.2: the 「固定题集 + 程序判分」 explainer was removed at the user's
        // request — the probe row now ends with the records count.
      )
    }

    /** The recent probe scores as a tiny line (v1.9.0); hidden below two runs. */
    function buildIntelSpark(recent) {
      if (!Array.isArray(recent) || recent.length < 2) return null
      const width = 96
      const height = 14
      const pad = 1
      const scores = recent.map((entry) => entry.score)
      const min = Math.min(...scores)
      const max = Math.max(...scores)
      const span = max - min || 1
      const stepX = (width - pad * 2) / (scores.length - 1)
      const points = scores
        .map((score, index) => `${(pad + stepX * index).toFixed(1)},${(height - pad - ((score - min) / span) * (height - pad * 2)).toFixed(1)}`)
        .join(' ')
      return h(
        'svg',
        {
          key: 'spark',
          className: 'dsh-tokenlens-intel-spark',
          viewBox: `0 0 ${width} ${height}`,
          preserveAspectRatio: 'none',
          'aria-hidden': 'true',
          'data-intel-spark': String(scores.length),
        },
        h('polyline', {
          key: 'line',
          points,
          fill: 'none',
          stroke: 'currentColor',
          'stroke-width': '1.4',
          'vector-effect': 'non-scaling-stroke',
        }),
      )
    }

    /** The health row currently charted (provider-scoped when possible). */
    function activeIntelRow(intelligence, state) {
      if (intelligence === null || !Array.isArray(intelligence.rows) || intelligence.rows.length === 0) return null
      const providerId = typeof state.providerId === 'string' ? state.providerId : ''
      const scoped = intelligence.rows.filter((row) => row.providerId === providerId)
      const rows = scoped.length > 0 ? scoped : intelligence.rows
      const activeKey = rows.some((row) => row.key === state.intelModel) ? state.intelModel : rows[0].key
      return rows.find((row) => row.key === activeKey) ?? rows[0]
    }

    /** The shared daily axis: TPS days ∪ health days ∪ probe days (v1.13.0). */
    function sharedDayAxis(ctx, row, probe) {
      const days = new Set()
      for (const entry of ctx?.currentRow?.speed?.byDay ?? []) {
        if (typeof entry?.day === 'string' && entry.day !== '') days.add(entry.day)
      }
      for (const entry of row?.days ?? []) {
        if (typeof entry?.day === 'string' && entry.day !== '') days.add(entry.day)
      }
      if (probe !== null && probe.enabled === true && Array.isArray(probe.recent)) {
        for (const run of probe.recent) {
          const day = localDayOfIso(run.at)
          if (day !== '') days.add(day)
        }
      }
      return [...days].sort()
    }

    /**
     * The model health card (v1.8.0).
     *
     * Scoped to the selected provider when that provider has rows, otherwise the
     * card falls back to every provider (the same rule the token sections use).
     * Returns null when the Host sent no payload at all, so an older Host never
     * gets an empty card.
     */
    function buildIntelligenceSection(state, t, axisDays, ctx = null) {
      const intelligence = normalizeIntelligence(state.stats?.intelligence ?? null)
      if (intelligence === null || intelligence.enabled !== true) return null
      const providerId = typeof state.providerId === 'string' ? state.providerId : ''
      const scoped = intelligence.rows.filter((row) => row.providerId === providerId)
      const rows = scoped.length > 0 ? scoped : intelligence.rows
      const activeKey =
        rows.length === 0 ? null : rows.some((row) => row.key === state.intelModel) ? state.intelModel : rows[0].key
      const active = activeKey === null ? null : (rows.find((row) => row.key === activeKey) ?? rows[0])
      const head = h(
        'div',
        { key: 'head', className: 'dsh-tokenlens-section-head' },
        h(
          'span',
          { key: 'title-wrap', className: 'dsh-tokenlens-intel-title-wrap' },
          h('span', { className: 'dsh-tokenlens-section-title' }, Icon('pulse', 14), t('intelTitle')),
          // v1.15.3: the long explanation is a 「?」 with a hover tooltip, not a
          // permanent paragraph under the chart.
          h(
            'span',
            {
              key: 'help',
              className: 'dsh-tokenlens-intel-help',
              role: 'img',
              title: t('intelHint'),
              'aria-label': t('intelHint'),
              'data-intel-help': 'true',
            },
            '?',
          ),
        ),
        buildIntelBaselineBadge(intelligence, t),
      )
      if (rows.length === 0) {
        return h(
          'div',
          { key: 'intel', className: 'dsh-tokenlens-section dsh-tokenlens-intel', 'data-intel-empty': 'true' },
          head,
          h('div', { key: 'empty', className: 'dsh-tokenlens-hint' }, t('intelEmpty')),
          h('div', { key: 'empty-hint', className: 'dsh-tokenlens-intel-hint' }, t('intelEmptyHint')),
        )
      }
      const children = [head]
      if (scoped.length === 0) {
        children.push(h('div', { key: 'other-providers', className: 'dsh-tokenlens-intel-hint' }, t('intelOtherProviders')))
      }
      if (rows.length > 1) {
        children.push(
          h(
            'div',
            { key: 'models', className: 'dsh-tokenlens-intel-models' },
            h('span', { key: 'label', className: 'dsh-tokenlens-intel-models-label' }, t('intelModels')),
            rows.map((row) =>
              h(
                'button',
                {
                  key: row.key,
                  type: 'button',
                  className: `dsh-tokenlens-intel-model${row.key === activeKey ? ' is-active' : ''}`,
                  'data-intel-model': row.key,
                  'aria-pressed': row.key === activeKey,
                  onClick: () => selectIntelModel(row.key),
                },
                row.label,
              ),
            ),
          ),
        )
      }
      // v1.23.1: a probe run belongs to the route it ran on, so it must not paint
      // another provider's card.
      const probeForCard = scopeProbe(intelligence.probe, providerId)
      children.push(buildIntelSummary(active, t, probeForCard))
      children.push(
        buildIntelPlot(active, state, t, probeForCard, axisDays, true, ctx?.currentRow?.speed ?? null),
      )
      // v1.16.3: the 「解码速度 / 首 token / 每请求输出」 signal row was removed at
      // the user's request; those numbers are still in the hover readout.
      const probeRow = buildIntelProbe(probeForCard, state, t)
      if (probeRow !== null) children.push(probeRow)
      // v1.31.0: the zero-cost channel fingerprint line, right under the probe.
      const fpRow = buildFingerprintRow(intelligence.fingerprint, probeForCard, state, t)
      if (fpRow !== null) children.push(fpRow)
      // v1.31.2: the on-demand official comparison result (only when configured
      // or when a previous pair exists — it costs tokens, so it stays quiet).
      const officialRow = buildOfficialRow(intelligence.official, state, t)
      if (officialRow !== null) children.push(officialRow)
      return h(
        'div',
        {
          key: 'intel',
          className: 'dsh-tokenlens-section dsh-tokenlens-intel',
          'data-intel-level': active.summary.level,
        },
        children,
      )
    }

    /** The dialog contents (body + footer); may throw, the caller guards it. */
    function buildDialog(state, now, t) {
      if (state.view === 'management') return buildManagementDialog(state, t)
      const snapshot = normalizeSnapshot(state.snapshot)
      const statsCtx = statsContextOf(state, t)
      // v1.8.0: the model health card sits under the TPS card; it is omitted
      // entirely when the Host sent no health payload (older Hosts).
      // v1.13.0: both daily charts share ONE axis (TPS days ∪ health days ∪
      // probe days) and one hovered day, so the two cards read the same date.
      const intelligenceView = normalizeIntelligence(state.stats?.intelligence ?? null)
      const activeIntel = activeIntelRow(intelligenceView, state)
      const axisDays = sharedDayAxis(statsCtx, activeIntel, intelligenceView?.probe ?? null)
      const intelSection = buildIntelligenceSection(state, t, axisDays, statsCtx)
      // v0.30.0: BOTH the 数据 and 图表 views use the same explicit two-row
      // layout — row 1 = provider capacity + local-token summary, row 2 = the
      // full-width 明细 card (the details tables get the whole width). The rows
      // flex-wrap to one column on narrow screens and never scroll internally.
      const statsArea = h(
        'div',
        { key: 'stats-layout', className: 'dsh-tokenlens-chart-layout', 'data-stats-layout': 'true' },
        h(
          'div',
          { key: 'row-top', className: 'dsh-tokenlens-chart-layout-row' },
          buildCapacitySection(state, now, t),
          buildStatsSummary(state, statsCtx, t),
        ),
        h(
          'div',
          { key: 'row-details', className: 'dsh-tokenlens-chart-layout-row' },
          buildStatsDetails(state, statsCtx, t),
        ),
        // v1.24.0 (plan B): the health curve and the TPS curve share ONE card —
        // two stacked layers, one frame, one shared X axis / hovered day.
        h(
          'div',
          { key: 'row-perf', className: 'dsh-tokenlens-chart-layout-row' },
          h(
            'div',
            { key: 'perf', className: 'dsh-tokenlens-section dsh-tokenlens-perf', 'data-perf-merged': 'true' },
            intelSection,
            intelSection === null ? null : h('div', { key: 'perf-divider', className: 'dsh-tokenlens-perf-divider', 'aria-hidden': 'true' }),
            buildSpeedSection(state, statsCtx, t, axisDays),
          ),
        ),
      )
      const body = [buildManageButton(state, t), statsArea]
      const displayVersion = currentPluginVersionOf(state)
      if (displayVersion !== '') {
        // v1.7.6: the repository link sits to the LEFT of the version, so the
        // version stays the right-most element of the row.
        const repo = h(
          'a',
          {
            key: 'repo',
            className: 'dsh-tokenlens-repo',
            href: REPO_URL,
            target: '_blank',
            rel: 'noreferrer noopener',
            'data-repo-link': 'true',
            title: t('repoLinkHint'),
            'aria-label': t('repoLinkHint'),
          },
          Icon('github', 13),
          t('repoLink'),
        )
        body.push(
          h(
            'div',
            { key: 'version', className: 'dsh-tokenlens-version' },
            repo,
            h('span', { key: 'text', className: 'dsh-tokenlens-version-text' }, t('pluginVersion', { version: displayVersion })),
            // Update status sits right next to the plugin version: 有新版本 vX
            // (link to the npm page) or 已是最新版本, only for a successful check.
            buildVersionUpdateStatus(state, t),
          ),
        )
      }

      const busy = state.inFlight === true || state.statsInFlight === true
      // The footer link follows the selected provider from the wire snapshot; when
      // no snapshot/link exists we hide it instead of linking to an unrelated console.
      const consoleUrl = consoleUrlFor(snapshot)
      const consoleLabel = consoleLabelFor(snapshot, state.providerId, t)
      const footer = h(
        React.Fragment,
        null,
        consoleUrl === ''
          ? null
          : h(
              'a',
              {
                className: 'dsh-tokenlens-console',
                href: consoleUrl,
                target: '_blank',
                rel: 'noreferrer noopener',
                'aria-label': consoleLabel,
                title: consoleUrl,
                onClick: (event) => openConsole(consoleUrl, event),
              },
              Icon('external', 12),
              consoleLabel,
            ),
        h(
          Button,
          {
            key: 'refresh',
            variant: 'outline',
            className: 'dsh-tokenlens-refresh',
            disabled: busy,
            onClick: () => {
              void refreshAll()
            },
          },
          h(IconRefreshOutlineRegular, {}),
          busy ? t('refreshing') : t('refresh'),
        ),
        h(Button, { key: 'close', variant: 'primary', className: 'dsh-tokenlens-close', onClick: () => closeDialog() }, t('close')),
      )
      const providerTitle = providerLabelOf(snapshot, state.providerId) || t('title')
      const title = `${t('appTitleFull')} · ${providerTitle}`
      return h(DialogShell, {
        open: true,
        onClose: () => closeDialog(),
        title,
        closeLabel: t('close'),
        footer,
        children: h('div', { className: 'dsh-tokenlens-dialog' }, body),
      })
    }

    /** The degraded dialog used when the builder throws: one line it can close. */
    function buildDialogFallback(t, error) {
      try {
        return h(DialogShell, {
          open: true,
          onClose: () => closeDialog(),
          title: t('appTitleShort'),
          closeLabel: t('close'),
          footer: h(Button, { variant: 'outline', onClick: () => closeDialog() }, t('close')),
          children: h(
            'div',
            { className: 'dsh-tokenlens-banner', 'data-kind': 'error', role: 'alert' },
            h('div', { className: 'dsh-tokenlens-banner-title' }, t('buildFailed', { message: String(error?.message ?? error) })),
          ),
        })
      } catch {
        return null
      }
    }

    /** Open one provider console URL in a new tab; fall back to the anchor's target. */
    function openConsole(url, event) {
      try {
        const opened = window.open(url, '_blank', 'noopener,noreferrer')
        if (opened !== null && opened !== undefined && typeof event?.preventDefault === 'function') event.preventDefault()
      } catch {
        /* let the anchor's target=_blank do the work */
      }
    }

    /** The composer-overlay entry: the detail dialog. */
    const UsageDialog = React.memo(function UsageDialog(props) {
      const state = useUsage()
      const now = useDialogClock(state.dialogOpen)
      const t = tOf(props)
      // Opening the dialog refreshes stale usage and lazily loads the token
      // statistics; both live in the store so polling and the chip share them.
      React.useEffect(() => {
        if (state.dialogOpen !== true) return undefined
        const current = store.get()
        if (Date.now() - current.lastAttemptAt >= OPEN_REFRESH_MS) void requestUsage('snapshot')
        const statsAge = current.statsLoadedAt === 0 ? Infinity : Date.now() - current.statsLoadedAt
        if (statsAge >= STATS_TTL_MS) void requestStats()
        return undefined
      }, [state.dialogOpen])

      if (state.dialogOpen !== true || !dialogOwnedBy(props, state)) return null
      try {
        return buildDialog(state, now, t)
      } catch (error) {
        return buildDialogFallback(t, error)
      }
    })

    // ---------------------------------------------------------------------
    // Experimental: per-workspace token badge in the sidebar (guarded).
    //
    // Decorates the app's left sidebar workspace rows from the outside — the
    // DSH sidebar is not a client-plugin seat, so this is deliberately a
    // best-effort DOM decorator: any selector change, missing document or
    // mutation just renders no badge and can NEVER break the dialog/app.
    // ---------------------------------------------------------------------

    const WORKSPACE_ROW_SELECTOR = '[data-row-key^="workspace:"]'
    const WORKSPACE_BADGE_CLASS = 'dsh-tokenlens-workspace-tokens'
    const WORKSPACE_OBSERVER_DEBOUNCE_MS = 150
    const WORKSPACE_STATS_INTERVAL_MS = 60000

    /** The workspaceId suffix of a `workspace:<id>` row, or ''. */
    function workspaceIdOfRow(row) {
      try {
        const key = typeof row?.getAttribute === 'function' ? row.getAttribute('data-row-key') : ''
        if (typeof key !== 'string' || !key.startsWith('workspace:')) return ''
        return key.slice('workspace:'.length).trim()
      } catch {
        return ''
      }
    }

    /** The normalized stats entry for one workspace id (case-insensitive), or null. */
    function workspaceStatsEntryOf(stats, workspaceId) {
      if (stats === null || typeof stats !== 'object' || !Array.isArray(stats.workspaces)) return null
      const wanted = workspaceId.trim().toLowerCase()
      if (wanted === '') return null
      return (
        stats.workspaces.find(
          (entry) => typeof entry?.workspaceId === 'string' && entry.workspaceId.trim().toLowerCase() === wanted,
        ) ?? null
      )
    }

    /**
     * Get/create the badge span of one workspace row. The badge is inserted
     * BEFORE the row's last element child (the actions container), so it sits
     * between the workspace title and the hover actions without touching the
     * row's own markup/classes (which are hashed CSS-module names).
     */
    function workspaceBadgeFor(row) {
      try {
        if (row === null || row === undefined) return null
        let badge = null
        try {
          badge = typeof row.querySelector === 'function' ? row.querySelector(`:scope > .${WORKSPACE_BADGE_CLASS}`) : null
        } catch {
          badge = null
        }
        if (badge === null) {
          // Fallback for engines without :scope support: scan direct children.
          const children = row.children !== null && row.children !== undefined ? [...row.children] : []
          for (const child of children) {
            if (child?.classList !== undefined && child.classList.contains(WORKSPACE_BADGE_CLASS)) {
              badge = child
              break
            }
          }
        }
        if (badge === null) {
          const doc = row.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
          if (doc === null || typeof doc.createElement !== 'function') return null
          badge = doc.createElement('span')
          badge.className = WORKSPACE_BADGE_CLASS
          badge.setAttribute('data-tokenlens-workspace-tokens', '')
          const last = row.lastElementChild
          if (last !== null && last !== undefined && typeof row.insertBefore === 'function') {
            row.insertBefore(badge, last)
          } else if (typeof row.appendChild === 'function') {
            row.appendChild(badge)
          } else {
            return null
          }
        }
        return badge
      } catch {
        return null
      }
    }

    /** Ensure a workspace badge shows a small database icon followed by its token value. */
    function setWorkspaceBadgeValue(badge, text) {
      try {
        let value = null
        try {
          value = typeof badge.querySelector === 'function' ? badge.querySelector(':scope > .dsh-tokenlens-workspace-tokens-value') : null
        } catch {
          value = null
        }
        if (value === null) {
          const children = badge.children !== undefined && badge.children !== null ? [...badge.children] : []
          for (const child of children) {
            if (child?.classList !== undefined && child.classList.contains('dsh-tokenlens-workspace-tokens-value')) {
              value = child
              break
            }
          }
        }
        // Older badges rendered the value as a bare text node; once the icon
        // variant exists the value lives in its own span, so drop stray text
        // nodes first (otherwise the number would appear twice, left of the icon).
        if (badge.childNodes !== undefined && badge.childNodes !== null) {
          for (const node of [...badge.childNodes]) {
            if (node.nodeType === 3 && String(node.textContent ?? '').trim() !== '' && typeof badge.removeChild === 'function') {
              badge.removeChild(node)
            }
          }
        }
        const doc = badge.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
        if (doc === null) return
        if (badge.querySelector === undefined || badge.children === undefined) return
        if (badge.children.length === 0 && typeof doc.createElementNS === 'function') {
          const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
          svg.setAttribute('viewBox', '0 0 16 16')
          svg.setAttribute('width', '11')
          svg.setAttribute('height', '11')
          svg.setAttribute('aria-hidden', 'true')
          const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path')
          path.setAttribute('fill', 'currentColor')
          path.setAttribute('d', 'M8 1.4c3.5 0 6 1 6 2.5S11.5 6.4 8 6.4 2 5.4 2 3.9 4.5 1.4 8 1.4Zm6 4.3c0 1.5-2.5 2.5-6 2.5S2 7.2 2 5.7v1.7c0 1.5 2.5 2.5 6 2.5s6-1 6-2.5V5.7Zm0 3.9c0 1.5-2.5 2.5-6 2.5S2 11.1 2 9.6v1.7c0 1.5 2.5 2.5 6 2.5s6-1 6-2.5V9.6Z')
          svg.appendChild(path)
          badge.appendChild(svg)
        }
        if (value === null) {
          value = doc.createElement('span')
          value.className = 'dsh-tokenlens-workspace-tokens-value'
          badge.appendChild(value)
        }
        if (value.textContent !== text) value.textContent = text
      } catch {
        /* decorative only */
      }
    }

    /** The visible workspace title text of a sidebar row (used when the Host could not resolve an id). */
    function workspaceTitleOfRow(row) {
      try {
        const candidates = typeof row.querySelectorAll === 'function' ? row.querySelectorAll('span, div') : []
        for (const node of candidates) {
          try {
            if (node.children !== undefined && node.children.length > 0) continue
            if (typeof node.closest === 'function' && node.closest('.dsh-tokenlens-workspace-tokens') !== null) continue
            const text = String(node.textContent ?? '').trim()
            if (text === '') continue
            if (/^[\d.]+\s*[KMB]?$/i.test(text)) continue
            return text
          } catch {
            /* one odd node must not hide the title */
          }
        }
        return ''
      } catch {
        return ''
      }
    }

    /** Refresh every visible workspace row badge from the current stats store. */
    function refreshWorkspaceTokens() {
      try {
        if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return
        const stats = normalizeStats(store.get().stats)
        if (stats === null) return
        const rows = document.querySelectorAll(WORKSPACE_ROW_SELECTOR)
        for (const row of rows) {
          try {
            const workspaceId = workspaceIdOfRow(row)
            if (workspaceId === '' || workspaceId === 'ungrouped') continue
            let entry = workspaceStatsEntryOf(stats, workspaceId)
            // The Host resolves cwd → workspace id through the workspace registry;
            // when that service is unavailable (or an id is stale) fall back to the
            // visible row title so default-named workspaces still get a badge.
            if (entry === null) {
              const title = workspaceTitleOfRow(row)
              if (title !== '') {
                const matches = stats.workspaces.filter((candidate) => candidate.label === title)
                if (matches.length === 1) entry = matches[0]
              }
            }
            if (entry === null) continue
            const badge = workspaceBadgeFor(row)
            if (badge === null) continue
            setWorkspaceBadgeValue(badge, formatTokensPrecise(entry.total))
            const label = entry.label !== '' ? entry.label : workspaceId
            badge.title = `${label} · ${fallbackTranslate('statsRequests', { n: formatCount(entry.messages) })}`
            badge.setAttribute('data-tokenlens-workspace-tokens', workspaceId)
            if (typeof row.setAttribute === 'function') row.setAttribute('data-tokenlens-workspace-tokens', workspaceId)
          } catch {
            /* one broken row must not stop the other workspace rows */
          }
        }
      } catch {
        /* decorative only: never let the sidebar break the dialog */
      }
    }

    /** One workspace stats bucket, with numeric 0 defaults for absent/junk fields. */
    function normalizeWorkspaceBucket(raw) {
      const source = raw !== null && raw !== undefined && typeof raw === 'object' ? raw : {}
      return {
        total: Number.isFinite(source.total) ? source.total : 0,
        messages: Number.isFinite(source.messages) ? source.messages : 0,
      }
    }

    /** The numeric total of one normalized workspace bucket. */
    function workspaceBucketTotal(bucket) {
      return bucket !== null && bucket !== undefined && Number.isFinite(bucket.total) ? bucket.total : 0
    }

    /** The basename of a workspace path (path-suffix matching), or ''. */
    function workspacePathSuffixOf(pathText) {
      try {
        const clean = String(pathText ?? '')
          .trim()
          .replace(/[\\/]+$/, '')
        if (clean === '') return ''
        const parts = clean.split(/[\\/]+/)
        return parts[parts.length - 1] ?? ''
      } catch {
        return ''
      }
    }

    /** The visible title text of one hover card (`[class*="hoverTitle"]`), or ''. */
    function workspaceHoverTitleOf(card) {
      try {
        const title = typeof card.querySelector === 'function' ? card.querySelector('[class*="hoverTitle"]') : null
        return title !== null && title !== undefined && typeof title.textContent === 'string' ? title.textContent.trim() : ''
      } catch {
        return ''
      }
    }

    /** The visible path text of one hover card (`[class*="hoverPath"]`), or ''. */
    function workspaceHoverPathOf(card) {
      try {
        const path = typeof card.querySelector === 'function' ? card.querySelector('[class*="hoverPath"]') : null
        return path !== null && path !== undefined && typeof path.textContent === 'string' ? path.textContent.trim() : ''
      } catch {
        return ''
      }
    }

    /**
     * Match one hover card to its stats.workspaces entry (v1.2.2): case-insensitive
     * exact label first, then a UNIQUE path suffix (entry path endsWith the card
     * path, the card path endsWith the entry basename, or the folder-name suffix
     * equals the entry label for Hosts whose wire path is empty). Ambiguous → null.
     */
    function workspaceHoverEntryOf(stats, title, pathText) {
      if (stats === null || typeof stats !== 'object' || !Array.isArray(stats.workspaces)) return null
      const wantedTitle = typeof title === 'string' ? title.trim().toLowerCase() : ''
      if (wantedTitle !== '') {
        const byLabel = stats.workspaces.filter(
          (entry) => stringOrEmpty(entry?.label).trim().toLowerCase() === wantedTitle,
        )
        if (byLabel.length === 1) return byLabel[0]
      }
      const cardPath = typeof pathText === 'string' ? pathText.trim().toLowerCase() : ''
      const suffix = workspacePathSuffixOf(cardPath).toLowerCase()
      if (suffix === '') return null
      const byPath = stats.workspaces.filter((entry) => {
        const entryPath = stringOrEmpty(entry?.path).trim().toLowerCase()
        const entryLabel = stringOrEmpty(entry?.label).trim().toLowerCase()
        if (entryPath !== '') {
          if (workspacePathSuffixOf(entryPath).toLowerCase() === suffix) return true
          if (cardPath !== '' && (entryPath.endsWith(cardPath) || cardPath.endsWith(entryPath))) return true
        }
        // Old Hosts sent no path; the label often carries the folder name.
        return entryPath === '' && entryLabel !== '' && entryLabel === suffix
      })
      return byPath.length === 1 ? byPath[0] : null
    }

    /**
     * Get/create the hover-card token container of one workspace hover card.
     * The container is appended at the END of the hoverContent box so it reads
     * as a footer under the title/path, and is reused in place on re-renders.
     */
    function workspaceHoverTokensFor(card) {
      try {
        if (card === null || card === undefined) return null
        let line = null
        try {
          line =
            typeof card.querySelector === 'function'
              ? card.querySelector(':scope > .dsh-tokenlens-workspace-hover-tokens')
              : null
        } catch {
          line = null
        }
        if (line === null) {
          const children = card.children !== null && card.children !== undefined ? [...card.children] : []
          for (const child of children) {
            if (child?.classList !== undefined && child.classList.contains('dsh-tokenlens-workspace-hover-tokens')) {
              line = child
              break
            }
          }
        }
        if (line === null) {
          const doc = card.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
          if (doc === null || typeof doc.createElement !== 'function') return null
          line = doc.createElement('div')
          line.className = 'dsh-tokenlens-workspace-hover-tokens'
          line.setAttribute('data-tokenlens-workspace-hover', '')
          if (typeof card.appendChild === 'function') card.appendChild(line)
          else return null
        }
        return line
      } catch {
        return null
      }
    }

    /**
     * Refresh the workspace hover cards with the workspace's today / 最近7天 /
     * 最近30天 / 总计 token numbers. The card DOM is created by the app on hover
     * (hashed classes), so everything is matched by stable `[class*=…]` markers
     * and every DOM step is individually guarded.
     */
    function refreshWorkspaceHoverCards() {
      try {
        if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return
        const stats = normalizeStats(store.get().stats)
        if (stats === null) return
        const cards = document.querySelectorAll('[class*="hoverContent"]')
        for (const card of cards) {
          try {
            // Session cards don't carry a hoverPath: only workspace cards do.
            const pathText = workspaceHoverPathOf(card)
            if (pathText === '') continue
            const title = workspaceHoverTitleOf(card)
            const entry = workspaceHoverEntryOf(stats, title, pathText)
            if (entry === null) continue
            const line = workspaceHoverTokensFor(card)
            if (line === null) continue
            const doc = card.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
            if (doc === null || typeof doc.createElement !== 'function') continue
            const buckets = [
              ['statsToday', workspaceBucketTotal(entry.today)],
              ['statsLast7Days', workspaceBucketTotal(entry.last7Days)],
              ['statsLast30Days', workspaceBucketTotal(entry.last30Days)],
              ['statsAllTime', Number.isFinite(entry.total) ? entry.total : 0],
            ]
            const marker = String(entry.workspaceId ?? entry.label ?? pathText)
            // Rebuilding the same content would trigger the body MutationObserver
            // again; only rewrite when labels/numbers/locale actually changed.
            const signature = `${appLocale}|${buckets.map(([key, value]) => `${key}:${value}`).join('|')}`
            const unchanged =
              typeof line.getAttribute === 'function' &&
              line.getAttribute('data-tokenlens-workspace-hover-signature') === signature &&
              line.firstChild !== null &&
              line.firstChild !== undefined
            if (unchanged) {
              line.setAttribute('data-tokenlens-workspace-hover', marker)
              if (typeof card.setAttribute === 'function') card.setAttribute('data-tokenlens-workspace-hover', marker)
              continue
            }
            // Rebuild the children so labels follow the active locale and the
            // numbers update in place (no duplicate blocks on re-render).
            if (typeof line.removeChild === 'function') {
              while (line.firstChild !== null && line.firstChild !== undefined) {
                line.removeChild(line.firstChild)
              }
            }
            for (const [i18nKey, value] of buckets) {
              const item = doc.createElement('span')
              item.className = 'dsh-tokenlens-workspace-hover-token'
              const label = doc.createElement('span')
              label.className = 'dsh-tokenlens-workspace-hover-label'
              label.textContent = fallbackTranslate(i18nKey)
              const amount = doc.createElement('span')
              amount.className = 'dsh-tokenlens-workspace-hover-value'
              amount.textContent = formatTokensPrecise(value)
              item.appendChild(label)
              item.appendChild(amount)
              line.appendChild(item)
            }
            line.setAttribute('data-tokenlens-workspace-hover', marker)
            line.setAttribute('data-tokenlens-workspace-hover-signature', signature)
            if (typeof card.setAttribute === 'function') card.setAttribute('data-tokenlens-workspace-hover', marker)
          } catch {
            /* one odd hover card must not stop the others */
          }
        }
      } catch {
        /* decorative only: never let a hover card break the app */
      }
    }

    /**
     * Install the sidebar decorator: initial refresh, debounced MutationObserver
     * on document.body and a store subscription that refreshes badges after any
     * stats update. Returns the disposer (observer + timers + subscription).
     */
    function startWorkspaceTokenDecorator() {
      if (
        typeof document === 'undefined' ||
        typeof MutationObserver !== 'function' ||
        document.body === null ||
        document.body === undefined
      ) {
        return () => {}
      }
      let stopped = false
      let observer = null
      let debounceTimer = null
      const statsTick = typeof setInterval === 'function'
        ? setInterval(() => {
            try {
              if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
              refreshWorkspaceTokens()
              refreshWorkspaceHoverCards()
            } catch {
              /* decorative only */
            }
          }, 5000)
        : null
      // Hover cards can open before the first stats response lands; the 5s
      // tick created above decorates them once the store has data.
      let disposeStore = null
      const debouncedRefresh = () => {
        if (stopped) return
        try {
          if (debounceTimer !== null) clearTimeout(debounceTimer)
          debounceTimer = setTimeout(() => {
            debounceTimer = null
            refreshWorkspaceTokens()
            refreshWorkspaceHoverCards()
          }, WORKSPACE_OBSERVER_DEBOUNCE_MS)
        } catch {
          /* timers are best-effort */
        }
      }
      try {
        observer = new MutationObserver((mutations) => {
          try {
            // Our own badge/hover writes also produce childList mutations; reacting
            // to them would feed the observer forever (~6 Hz). Ignore mutations
            // whose target is inside one of our decorated containers.
            const ownTarget = (target) => {
              if (target === null || target === undefined || typeof target.closest !== 'function') return false
              return (
                target.closest(`.${WORKSPACE_BADGE_CLASS}`) !== null ||
                target.closest('.dsh-tokenlens-workspace-hover-tokens') !== null
              )
            }
            if (mutations.length > 0 && mutations.every((mutation) => ownTarget(mutation.target))) return
          } catch {
            /* fall through to the debounced refresh */
          }
          debouncedRefresh()
        })
        observer.observe(document.body, { childList: true, subtree: true })
      } catch {
        observer = null
      }
      try {
        disposeStore = store.subscribe(() => debouncedRefresh())
      } catch {
        disposeStore = null
      }
      refreshWorkspaceTokens()
      refreshWorkspaceHoverCards()
      return () => {
        stopped = true
        try {
          if (observer !== null) observer.disconnect()
        } catch {
          /* already gone */
        }
        try {
          if (debounceTimer !== null) clearTimeout(debounceTimer)
        } catch {
          /* already gone */
        }
        try {
          if (typeof disposeStore === 'function') disposeStore()
        } catch {
          /* already gone */
        }
        try {
          if (statsTick !== null && typeof clearInterval === 'function') clearInterval(statsTick)
        } catch {
          /* already gone */
        }
      }
    }

    // ---------------------------------------------------------------------
    // Plugin body.
    // ---------------------------------------------------------------------

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        boundTranslate = typeof ctx?.locale?.bind === 'function' ? ctx.locale.bind(NS) : null
        try {
          const localeSnapshot = typeof ctx?.locale?.getSnapshot === 'function' ? ctx.locale.getSnapshot() : undefined
          appLocale = typeof localeSnapshot?.locale === 'string' ? localeSnapshot.locale : ''
        } catch {
          appLocale = ''
        }

        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-tokenlens: dictionaries')
        ctx.effect(() => {
          const style = installStyles()
          return () => {
            if (style !== undefined && style.parentNode !== null) style.parentNode.removeChild(style)
          }
        }, 'dsh-tokenlens: styles')
        ctx.effect(() => startController(), 'dsh-tokenlens: usage controller')
        // Experimental: per-workspace token badges in the left sidebar + a
        // background stats fetch/poll so the badges stay fresh outside the dialog.
        ctx.effect(() => startWorkspaceTokenDecorator(), 'dsh-tokenlens: workspace token badges')
        ctx.effect(
          () => {
            let stopped = false
            const poll = () => {
              if (stopped) return
              try {
                if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
                void requestStats()
              } catch {
                /* the bridge may not be ready yet; the next tick retries */
              }
            }
            poll()
            const timer = setInterval(poll, WORKSPACE_STATS_INTERVAL_MS)
            return () => {
              stopped = true
              clearInterval(timer)
            }
          },
          'dsh-tokenlens: workspace tokens stats poll',
        )
        // v0.17.0: a management-page sync timer may be running while the dialog is
        // open; make sure plugin disposal stops it with everything else.
        ctx.effect(() => () => stopManagementSync(), 'dsh-tokenlens: management sync')

        // The dock control: a new id adds a control next to the shipped
        // `activity` (order 0) and `usage` (order 1) statistics.
        ctx.slots.inject(DOCK_SLOT, () =>
          ctx.slots.register({ name: DOCK_SLOT, id: 'tokenlens', order: 5, locale: NS }, UsageChip),
        )

        // The detail dialog: the session-scoped composer overlay seat, id per
        // PROTOCOL.md so it can be named in diagnostics.
        ctx.slots.inject(DIALOG_SLOT, () =>
          ctx.slots.register({ name: DIALOG_SLOT, id: `${CELL}-dialog`, order: 3, locale: NS }, UsageDialog),
        )
      },
    }
  },
})
