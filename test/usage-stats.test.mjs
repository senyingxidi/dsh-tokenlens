/**
 * Token-statistics tests: session-log decoding, folding, and the incremental
 * cache. Synthetic session files are real zstd frame runs, so the decoder is
 * exercised exactly as it is against `$DSH_HOME/sessions`.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import {
  addBucket,
  createUsageStats,
  dayKey,
  decodeSessionLog,
  emptyBucket,
  foldSession,
  listSessionFiles,
  usageOf,
} from '../lib/usage-stats.mjs'

/** One JSONL record as the log stores it. */
function record(type, seq, extra = {}) {
  return { type, seq, time: extra.time ?? 1_792_900_000_000 + seq, data: extra.data ?? {} }
}

/** A usage event for a given time/provider/model as the log stores it. */
function usageEvent(seq, time, usage, config = { turn: 1, step: seq }) {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: { ...config, usage },
  }
}

function headerEvent(seq, provider, model) {
  return { type: 'request/header', seq, time: 1_792_900_000_000 + seq, data: { header: { config: { provider, model } } } }
}

/** A `step/start` record: the model request's start instant (v1.7.0 TPS). */
function stepStartEvent(seq, time, turn, step) {
  return { type: 'step/start', seq, time, data: { turn, step } }
}

function sessionHeader(extra = {}) {
  return { type: 'session', version: 4, id: 'session-test', createdAt: 1_792_900_000_000, cwd: 'C:\\work', isSeeded: false, delegationDepth: 0, ...extra }
}

/** Write a session log as one zstd frame per append (the real layout). */
async function writeSession(root, id, records, options = {}) {
  const dir = join(root, 'sessions', '--test--', id)
  await mkdir(dir, { recursive: true })
  const frames = records.map((entry) => zstdCompressSync(Buffer.from(JSON.stringify(entry) + '\n', 'utf8')))
  let body = Buffer.concat(frames)
  if (options.corruptTail === true) body = Buffer.concat([body, Buffer.from('garbage trailing bytes')])
  if (options.partialTail === true) body = body.subarray(0, body.length - 5)
  const path = join(dir, 'session.v4.jsonl.zstd')
  await writeFile(path, body)
  return path
}

const NOW = Date.now() // anchored on the real 'today' so the suite keeps working across midnight
const TODAY = dayKey(NOW)

function todayAt(hour, minute = 0) {
  const date = new Date(NOW)
  date.setHours(hour, minute, 0, 0)
  return date.getTime()
}

/** A local timestamp `days` days ago at `hour` (v1.7.2 window tests). */
function daysAgoAt(days, hour, minute = 0) {
  const date = new Date(NOW)
  date.setDate(date.getDate() - days)
  date.setHours(hour, minute, 0, 0)
  return date.getTime()
}

test('usageOf extracts one normalized bucket and rejects non-usage events', () => {
  const usage = usageOf({ type: 'assistant/message', data: { usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, totalTokens: 115 } } })
  assert.deepEqual(usage, { input: 10, output: 5, cacheRead: 100, cacheWrite: 0, total: 115, messages: 1 })
  assert.equal(usageOf({ type: 'assistant/message', data: {} }), null)
  assert.equal(usageOf({ type: 'tool/call', data: { usage: {} } }), null)
  // totalTokens missing 閳?folded from the parts
  const folded = usageOf({ type: 'assistant/message', data: { usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 4 } } })
  assert.equal(folded.total, 9)
})

test('dayKey formats the local calendar day', () => {
  assert.match(dayKey(NOW), /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(dayKey(new Date(2026, 9, 25, 23, 59).getTime()), '2026-10-25')
  assert.equal(dayKey(new Date(2026, 9, 26, 0, 1).getTime()), '2026-10-26')
})

test('decodeSessionLog folds frame runs by seq and survives a corrupt/partial tail', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tokenlens-stats-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const records = [sessionHeader(), headerEvent(1, 'opencode-go', 'deepseek-v4.1-flash'), usageEvent(2, NOW, { inputTokens: 1, outputTokens: 2, totalTokens: 3 })]
  const clean = await writeSession(root, 'clean', records)
  const corrupt = await writeSession(root, 'corrupt', records, { corruptTail: true })
  const partial = await writeSession(root, 'partial', records, { partialTail: true })

  const decoded = decodeSessionLog(await readFile(clean))
  assert.equal(decoded.frames, 3)
  assert.equal(decoded.records.length, 3)
  assert.deepEqual(decoded.records.map((entry) => entry.seq), [undefined, 1, 2])
  assert.equal(decodeSessionLog(await readFile(corrupt)).records.length >= 3, true)
  assert.equal(decodeSessionLog(await readFile(partial)).records.length >= 2, true, 'a torn frame costs at most that frame')
  assert.deepEqual(listSessionFiles(join(root, 'sessions')).length, 3)
})

test('foldSession attributes usage to the current provider/model and per-day buckets', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tokenlens-stats-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const day1 = todayAt(10)
  const day2 = todayAt(11)
  const records = [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'deepseek-v4.1-flash'),
    usageEvent(2, day1, { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, totalTokens: 1010 }),
    usageEvent(3, day1, { inputTokens: 50, outputTokens: 5, cacheReadTokens: 450, totalTokens: 505 }),
    headerEvent(4, 'commandcode', 'deepseek/deepseek-v4.1-flash'),
    usageEvent(5, day2, { inputTokens: 7, outputTokens: 3, totalTokens: 10 }),
  ]
  const fold = foldSession(records)
  assert.equal(fold.session.seeded, false)
  assert.equal(fold.providers['opencode-go'].total, 1515)
  assert.equal(fold.providers['opencode-go'].messages, 2)
  assert.equal(fold.providers.commandcode.total, 10)
  assert.equal(fold.days[dayKey(day1)].providers['opencode-go'].total, 1515)
  assert.equal(fold.days[dayKey(day2)].providers.commandcode.total, 10)
  assert.equal(fold.models['opencode-go/deepseek-v4.1-flash'].total.total, 1515)
  assert.equal(fold.models['commandcode/deepseek/deepseek-v4.1-flash'].total.messages, 1)
})

test('an attempt that really consumed tokens is counted; zero-token retries are not', () => {
  const day = todayAt(10, 30)
  const records = [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'm1'),
    {
      type: 'assistant/attempt',
      seq: 2,
      time: day,
      data: {
        turn: 1,
        step: 1,
        stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } }],
      },
    },
    { type: 'assistant/attempt', seq: 3, time: day, data: { turn: 1, step: 2, stream: [] } },
    {
      type: 'assistant/attempt',
      seq: 4,
      time: day,
      data: { turn: 1, step: 3, stream: [{ type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }] },
    },
  ]
  const fold = foldSession(records)
  assert.equal(fold.providers['opencode-go'].total, 120)
  assert.equal(fold.providers['opencode-go'].messages, 1)
})

test('a successful message prefers its own source route over the last request header', () => {
  const day = todayAt(11, 30)
  const records = [
    sessionHeader(),
    headerEvent(1, 'commandcode', 'deepseek/deepseek-v4.1-flash'),
    {
      type: 'assistant/message',
      seq: 2,
      time: day,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [], source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' } },
        usage: { inputTokens: 10, totalTokens: 10 },
      },
    },
  ]
  const fold = foldSession(records)
  assert.equal(fold.providers['deepseek-official'].total, 10)
  assert.equal(fold.models['deepseek-official/deepseek-flash'].total.total, 10)
})

test('only the inherited prefix of a forked session is excluded', () => {
  const day = todayAt(12, 30)
  const records = [
    sessionHeader({ isSeeded: true }),
    headerEvent(1, 'opencode-go', 'm'),
    usageEvent(2, day, { inputTokens: 1000, totalTokens: 1000 }),
    { type: 'session/end-seed', seq: 3, time: day, data: { inherited: true } },
    usageEvent(4, day, { inputTokens: 5, totalTokens: 5 }),
  ]
  const fold = foldSession(records)
  assert.equal(fold.providers['opencode-go'].total, 5)
  assert.equal(fold.session.seeded, true)
})

test('an unseeded session/end-seed event cuts nothing', () => {
  const day = todayAt(13, 30)
  const records = [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'm'),
    usageEvent(2, day, { inputTokens: 10, totalTokens: 10 }),
    { type: 'session/end-seed', seq: 3, time: day, data: {} },
    usageEvent(4, day, { inputTokens: 1, totalTokens: 1 }),
  ]
  assert.equal(foldSession(records).providers['opencode-go'].total, 11)
})

test('createUsageStats reports today + all-time totals and per-provider rows', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const today = todayAt(12)
  const yesterday = today - 24 * 3600 * 1000
  await writeSession(dshHome, 'session-a', [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'deepseek-v4.1-flash'),
    usageEvent(2, today, { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, totalTokens: 1010 }),
    usageEvent(3, yesterday, { inputTokens: 20, outputTokens: 5, totalTokens: 25 }),
  ])
  await writeSession(dshHome, 'session-b', [
    sessionHeader(),
    headerEvent(1, 'commandcode', 'deepseek/deepseek-v4.1-flash'),
    usageEvent(2, today, { inputTokens: 5, outputTokens: 5, totalTokens: 10 }),
  ])
  // A forked (seeded) session: the inherited prefix before
  // `session/end-seed {inherited:true}` is not its spend; its own events after
  // that boundary are real spend and must be counted.
  await writeSession(dshHome, 'session-seeded', [
    sessionHeader({ isSeeded: true }),
    headerEvent(1, 'opencode-go', 'deepseek-v4.1-flash'),
    usageEvent(2, today, { inputTokens: 9999, outputTokens: 9999, totalTokens: 19998 }),
    { type: 'session/end-seed', seq: 3, time: today, data: { inherited: true } },
    usageEvent(4, today, { inputTokens: 7, outputTokens: 0, totalTokens: 7 }),
  ])

  const stats = createUsageStats({ dshHome, config: { stats: { ttlMs: 0, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } }, log: { info() {}, warn() {} } })
  const result = await stats.get()
  assert.equal(result.today.messages, 3)
  assert.equal(result.today.total, 1027, '1010 + 10 + the fork\'s own 7')
  assert.equal(result.allTime.messages, 4)
  assert.equal(result.allTime.total, 1052)
  assert.equal(result.providers.length, 2)
  assert.equal(result.providers[0].providerId, 'opencode-go', 'sorted by all-time total')
  assert.equal(result.providers[0].today.total, 1017)
  assert.equal(result.providers[1].providerId, 'commandcode')
  // v0.22.0: local effective date + since-effective window per provider.
  assert.equal(result.providers[0].effectiveDay, dayKey(yesterday))
  assert.equal(result.providers[0].effectiveDays, 2, 'inclusive day count from the first record to today')
  assert.equal(result.providers[0].sinceEffective.total, result.providers[0].allTime.total)
  assert.equal(result.providers[0].harnesses.dsh.sinceEffective.total, result.providers[0].allTime.total)
  // v0.30.0: rolling 7-day window (today + the preceding 6 days).
  // v0.33.0: per-workspace (session cwd) totals for the sidebar badges.
  assert.ok(Array.isArray(result.workspaces), 'the stats payload carries workspace totals')
  assert.equal(result.workspaces.length, 1)
  assert.equal(result.workspaces[0].cwd, 'C:\\work')
  assert.equal(result.workspaces[0].total, 1052, 'per-workspace totals sum every session under that cwd')
  assert.equal(result.workspaces[0].messages, 4)
  assert.equal(result.workspaces[0].today.total, 1027, 'workspace today window')
  assert.equal(result.workspaces[0].last7Days.total, 1052, 'workspace 7-day window')
  assert.equal(result.workspaces[0].last30Days.total, 1052, 'workspace 30-day window')
  assert.equal(result.last7Days.total, 1052, '7-day window includes yesterday and today')
  assert.equal(result.providers[0].last7Days.total, 1042)
  assert.equal(result.providers[0].harnesses.dsh.last7Days.total, 1042)
  assert.equal(result.harnesses[0].last7Days.total, 1052)
  assert.equal(result.models[0].last7Days.total, result.models[0].allTime.total)
  // v0.24.0: daily series for the chart view.
  assert.ok(Array.isArray(result.daily), 'the stats payload carries a daily series')
  const lastDay = result.daily[result.daily.length - 1]
  assert.equal(lastDay.day, TODAY)
  assert.equal(lastDay.total.total, result.today.total)
  assert.equal(lastDay.providers['opencode-go'].total, result.providers[0].today.total)
  // v1.2.0: 24 local-hour slots for the chart's hourly drill-down. Every DSH
  // event above sits in the same local clock hour of its day.
  const todayHour = new Date(today).getHours()
  assert.equal(lastDay.hours.length, 24)
  assert.equal(lastDay.hours[todayHour], result.today.total, 'the hour bar sums every provider')
  assert.equal(lastDay.hours.filter((value) => value !== 0).length, 1, 'one populated hour slot')
  assert.equal(lastDay.providers['opencode-go'].hours.length, 24)
  assert.equal(lastDay.providers['opencode-go'].hours[todayHour], result.providers[0].today.total)
  assert.equal(lastDay.providers.commandcode.hours[todayHour], 10)
  const yesterdayEntry = result.daily.find((entry) => entry.day === dayKey(yesterday))
  assert.ok(yesterdayEntry, 'yesterday is its own daily bar')
  assert.equal(yesterdayEntry.hours[new Date(yesterday).getHours()], 25)
  assert.equal(result.models[0].key, 'opencode-go/deepseek-v4.1-flash')
  assert.equal(result.models[0].sinceEffective.total, result.models[0].allTime.total)
  assert.equal(result.scan.sessions, 3)
  assert.equal(typeof result.generatedAt, 'string')
  assert.match(result.day, /^\d{4}-\d{2}-\d{2}$/)
})

test('daily hours split one local day into 24 provider-aware slots', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-hours-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const nine = todayAt(9)
  const fifteen = todayAt(15)
  const lateYesterday = todayAt(22) - 24 * 3600 * 1000
  await writeSession(dshHome, 'session-hours', [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'm1'),
    usageEvent(2, nine, { inputTokens: 100, outputTokens: 10, totalTokens: 110 }),
    usageEvent(3, fifteen, { inputTokens: 200, outputTokens: 20, totalTokens: 220 }),
    headerEvent(4, 'commandcode', 'm2'),
    usageEvent(5, fifteen, { inputTokens: 5, outputTokens: 0, totalTokens: 5 }),
    usageEvent(6, lateYesterday, { inputTokens: 7, outputTokens: 0, totalTokens: 7 }),
  ])
  const stats = createUsageStats({
    dshHome,
    config: { stats: { ttlMs: 0, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  assert.deepEqual(result.daily.map((entry) => entry.day), [dayKey(lateYesterday), TODAY], 'day-ascending bars')
  const todayEntry = result.daily.find((entry) => entry.day === TODAY)
  assert.equal(todayEntry.hours.length, 24)
  assert.equal(todayEntry.hours[9], 110)
  assert.equal(todayEntry.hours[15], 225, 'providers of the same hour share one slot')
  assert.equal(todayEntry.hours.reduce((sum, value) => sum + value, 0), todayEntry.total.total)
  assert.equal(todayEntry.providers['opencode-go'].hours.length, 24)
  assert.equal(todayEntry.providers['opencode-go'].hours[9], 110)
  assert.equal(todayEntry.providers['opencode-go'].hours[15], 220)
  assert.equal(todayEntry.providers.commandcode.hours[9], 0)
  assert.equal(todayEntry.providers.commandcode.hours[15], 5)
  const yesterdayEntry = result.daily.find((entry) => entry.day === dayKey(lateYesterday))
  assert.equal(yesterdayEntry.hours[new Date(lateYesterday).getHours()], 7)
})

test('daily hours merge ZCode groups with DSH usage in the same hour slot', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const nine = todayAt(9)
  const fourteen = todayAt(14)
  await writeSession(dshHome, 'session-a', [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'm1'),
    usageEvent(2, nine, { inputTokens: 100, outputTokens: 0, totalTokens: 100 }),
  ])
  const zcodePath = await writeZcodeDb(t, [
    { providerId: 'opencode-go-chat', modelId: 'z-model-a', time: nine, input: 50, output: 0, total: 50 },
    { providerId: 'opencode-go-chat', modelId: 'z-model-b', time: nine, input: 20, output: 0, total: 20 },
    { providerId: 'opencode-go-chat', modelId: 'z-model-a', time: fourteen, input: 300, output: 0, total: 300 },
  ])
  const stats = createUsageStats({
    dshHome,
    config: {
      stats: {
        ttlMs: 0,
        harnesses: { dsh: true, zcode: true, opencode: false, workbuddy: false, qoder: false },
        zcode: { dbPath: zcodePath, providerAliases: { 'opencode-go-chat': 'opencode-go' } },
      },
    },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  const todayEntry = result.daily.find((entry) => entry.day === TODAY)
  assert.equal(todayEntry.hours.length, 24)
  assert.equal(todayEntry.hours[9], 170, 'DSH 100 + ZCode 70 (two models) in the same hour')
  assert.equal(todayEntry.hours[14], 300)
  assert.equal(todayEntry.hours.reduce((sum, value) => sum + value, 0), todayEntry.total.total)
  assert.equal(todayEntry.providers['opencode-go'].hours[9], 170)
  assert.equal(todayEntry.providers['opencode-go'].hours[14], 300)
  assert.equal(todayEntry.providers['opencode-go'].total, todayEntry.total.total)
})

test('a day whose fold pruned its hour buckets stays in daily without hours', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-pruned-hours-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const old = todayAt(9) - 60 * 24 * 3600 * 1000
  const recent = Date.now() - 3600 * 1000
  await writeSession(dshHome, 'session-old', [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'm1'),
    usageEvent(2, old, { inputTokens: 10, outputTokens: 0, totalTokens: 10 }),
    usageEvent(3, recent, { inputTokens: 20, outputTokens: 0, totalTokens: 20 }),
  ])
  const stats = createUsageStats({
    dshHome,
    config: { stats: { ttlMs: 0, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  const oldEntry = result.daily.find((entry) => entry.day === dayKey(old))
  assert.ok(oldEntry, 'the old day still appears in the 120-day series')
  assert.equal(oldEntry.total.total, 10)
  assert.equal('hours' in oldEntry, false, 'a day without hour data must not expose an all-zero series')
  const recentEntry = result.daily.find((entry) => entry.day === dayKey(recent))
  assert.ok(Array.isArray(recentEntry.hours))
  assert.equal(recentEntry.hours[new Date(recent).getHours()], 20)
})

test('hourly bars are rounded integers while day totals stay exact', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-hour-rounding-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const nine = todayAt(9)
  await writeSession(dshHome, 'session-frac', [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'm1'),
    // No totalTokens: the fold sums the parts (10.5 + 0.25 = 10.75).
    usageEvent(2, nine, { inputTokens: 10.5, outputTokens: 0.25 }),
  ])
  const stats = createUsageStats({
    dshHome,
    config: { stats: { ttlMs: 0, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  const todayEntry = result.daily[result.daily.length - 1]
  const hour = new Date(nine).getHours()
  assert.equal(todayEntry.total.total, 10.75, 'the day bucket keeps the exact token sum')
  assert.equal(todayEntry.hours[hour], 11, 'the hourly bar is rounded to an integer')
  assert.equal(todayEntry.providers['opencode-go'].hours[hour], 11)
  assert.ok(todayEntry.hours.every((value) => Number.isInteger(value)))
})

test('the cache rescans only changed files and honours the TTL', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const today = todayAt(13)
  const first = await writeSession(dshHome, 'session-a', [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'm1'),
    usageEvent(2, today, { inputTokens: 10, outputTokens: 0, totalTokens: 10 }),
  ])
  const stats = createUsageStats({ dshHome, config: { stats: { ttlMs: 60_000, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } }, log: { info() {}, warn() {} } })
  const cold = await stats.get()
  assert.equal(cold.allTime.total, 10)
  assert.equal(cold.scan.scanned, 1)
  assert.equal(cold.scan.reused, 0)

  // Within the TTL the cached answer is served verbatim.
  const warm = await stats.get()
  assert.equal(warm, cold)

  // A new append changes mtime/size; fresh:true rescans only that file.
  const appended = await readFile(first)
  const frame = zstdCompressSync(Buffer.from(JSON.stringify(usageEvent(3, today, { inputTokens: 5, outputTokens: 0, totalTokens: 5 })) + '\n'))
  await writeFile(first, Buffer.concat([appended, frame]))
  const refreshed = await stats.get({ fresh: true })
  assert.equal(refreshed.allTime.total, 15)
  assert.equal(refreshed.scan.scanned, 1)
  assert.equal(refreshed.scan.reused, 0)
})

test('cache file is written and reused by a second service instance', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const today = todayAt(14)
  await writeSession(dshHome, 'session-a', [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'm1'),
    usageEvent(2, today, { inputTokens: 42, outputTokens: 0, totalTokens: 42 }),
  ])
  const config = { stats: { ttlMs: 0, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } }
  const first = createUsageStats({ dshHome, config, log: { info() {}, warn() {} } })
  assert.equal((await first.get()).allTime.total, 42)
  const second = createUsageStats({ dshHome, config, log: { info() {}, warn() {} } })
  const result = await second.get()
  assert.equal(result.allTime.total, 42)
  assert.equal(result.scan.reused, 1, 'an unchanged file comes from the persisted cache')
  const raw = JSON.parse(await readFile(join(dshHome, 'dsh-tokenlens', 'usage-cache.json'), 'utf8'))
  // v1.7.0 bumped the schema: the cache now carries per-day output-speed samples.
  // v1.7.7 added per-hour speed samples; v1.7.9 added the first-token wait.
  // v1.19.0 added per-model HOURLY samples; v1.19.3 bumps again so caches
  // written by v1.19.0/1.19.1 (which dropped the field) are rebuilt.
  assert.equal(raw.version, 12)
  assert.ok(Object.keys(raw.files).length === 1)
})

test('an unchanged external harness is restored from the cache, and a changed one re-parses (v1.7.27)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const root = join(dshHome, 'workbuddy-projects')
  await mkdir(join(root, 'proj'), { recursive: true })
  const file = join(root, 'proj', 'session.jsonl')
  const record = (id, tokens) =>
    JSON.stringify({
      timestamp: new Date(todayAt(10)).toISOString(),
      providerData: {
        conversationRequestId: id,
        messageId: `${id}-m`,
        stepSeq: 0,
        model: 'glm-5.3',
        rawUsage: { prompt_tokens: tokens, completion_tokens: 0, total_tokens: tokens },
      },
    })
  await writeFile(file, `${record('r1', 100)}\n`, 'utf8')
  const config = {
    stats: {
      ttlMs: 0,
      harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: true, qoder: false },
      workbuddy: { root },
    },
  }
  const first = createUsageStats({ dshHome, config, log: { info() {}, warn() {} } })
  assert.equal((await first.get()).allTime.total, 100, 'the JSONL row is counted')

  // The parsed rows are persisted, so a fresh process can skip the parse.
  const raw = JSON.parse(await readFile(join(dshHome, 'dsh-tokenlens', 'usage-cache.json'), 'utf8'))
  assert.ok(raw.harness?.workbuddy?.sig, 'the harness signature is persisted')
  assert.equal(typeof raw.harness.workbuddy.value.groups.length, 'number', 'so are its groups')

  // A second service (a new process, in practice) restores instead of re-parsing.
  const second = createUsageStats({ dshHome, config, log: { info() {}, warn() {} } })
  const restored = await second.get()
  assert.equal(restored.allTime.total, 100, 'the restored rows still count')

  // A changed store invalidates the cached rows.
  await writeFile(file, `${record('r1', 100)}\n${record('r2', 55)}\n`, 'utf8')
  const third = createUsageStats({ dshHome, config, log: { info() {}, warn() {} } })
  assert.equal((await third.get()).allTime.total, 155, 'a changed JSONL file is re-parsed')
})

test('the Qoder signature covers settings.json so a mapping edit invalidates the cache (v1.7.27)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tokenlens-qoder-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'projects'), { recursive: true })
  await writeFile(join(root, 'settings.json'), '{"providers":{}}', 'utf8')
  const { jsonlTreeSignature, fileSignature } = await import('../lib/usage-jsonl.mjs')
  const signatureOf = (path) => jsonlTreeSignature(join(path, 'projects')) + '|' + fileSignature(join(path, 'settings.json'))
  const before = signatureOf(root)
  // Same content but a new mtime is enough: the size stays identical here.
  await new Promise((resolve) => setTimeout(resolve, 12))
  await writeFile(join(root, 'settings.json'), '{"providers":{"x":1}}', 'utf8')
  assert.notEqual(signatureOf(root), before, 'editing the provider mapping changes the signature')
})

test('a missing sessions directory yields empty totals, not a crash', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const stats = createUsageStats({ dshHome, config: { stats: { ttlMs: 0, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } }, log: { info() {}, warn() {} } })
  const result = await stats.get()
  assert.equal(result.today.total, 0)
  assert.equal(result.allTime.messages, 0)
  assert.deepEqual(result.providers, [])
  assert.equal(result.scan.sessions, 0)
})

/** Create a temp ZCode `model_usage` database with billable rows. */
async function writeZcodeDb(t, rows) {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-zcode-home-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'db.sqlite')
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE model_usage (
    id TEXT PRIMARY KEY, provider_id TEXT, model_id TEXT, status TEXT,
    completed_at INTEGER, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
    cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER, computed_total_tokens INTEGER)`)
  const insert = db.prepare(`INSERT INTO model_usage
    (id, provider_id, model_id, status, completed_at, input_tokens, output_tokens, reasoning_tokens,
     cache_creation_input_tokens, cache_read_input_tokens, computed_total_tokens)
    VALUES (?, ?, ?, 'completed', ?, ?, ?, 0, 0, ?, ?)`)
  rows.forEach((row, index) => {
    insert.run(
      `z-${index}`,
      row.providerId ?? 'custom-uuid',
      row.modelId ?? 'unknown-model',
      row.time,
      row.input,
      row.output,
      row.cacheRead ?? 0,
      row.total,
    )
  })
  db.close()
  return path
}

test('a placeholder ZCode provider id is attributed from its endpoint log (v1.32.2)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const now = Date.now()
  const zcodePath = await writeZcodeDb(t, [
    // ZCode named the user's relay "new-provider-3"; only the log knows it is Open Design.
    { providerId: 'new-provider-3', modelId: 'deepseek-v4.1-flash', time: now, input: 900, output: 100, total: 1000 },
    { providerId: 'unknown-relay', modelId: 'some-model', time: now, input: 30, output: 0, total: 30 },
  ])
  const logDir = await mkdtemp(join(tmpdir(), 'tokenlens-zcode-log-'))
  t.after(() => rm(logDir, { recursive: true, force: true }))
  await writeFile(
    join(logDir, 'zcode-2026-11-20.jsonl'),
    JSON.stringify({
      context: { providerId: 'new-provider-3', baseURL: 'https://amr-link.open-design.ai/v1' },
    }) + '\n',
    'utf8',
  )
  const stats = createUsageStats({
    dshHome,
    config: {
      stats: {
        ttlMs: 0,
        harnesses: { dsh: true, zcode: true, opencode: false, workbuddy: false, qoder: false },
        zcode: { dbPath: zcodePath, logDir },
      },
    },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  const provider = result.providers.find((entry) => entry.providerId === 'open-design')
  assert.ok(provider, 'the placeholder id lands on the Open Design row')
  assert.equal(provider.label, 'Open Design')
  assert.equal(provider.today.total, 1000)
  // The unknown relay stays unmapped: its tokens still count in the harness total.
  assert.equal(result.harnesses.find((row) => row.harnessId === 'zcode').today.total, 1030)
})


test('maps ZCode provider ids onto DSH providers and aggregates across harnesses', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const now = Date.now()
  const today = todayAt(12)
  const yesterday = today - 24 * 3600 * 1000
  const fortyDaysAgo = today - 40 * 24 * 3600 * 1000
  await writeSession(dshHome, 'session-a', [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'm1'),
    usageEvent(2, today, { inputTokens: 60, outputTokens: 40, totalTokens: 100 }),
  ])
  const zcodePath = await writeZcodeDb(t, [
    // Alias-mapped onto opencode-go (today + yesterday).
    { providerId: 'opencode-go-chat', modelId: 'deepseek-v4.1-flash', time: now, input: 1000, output: 100, cacheRead: 400, total: 1100 },
    { providerId: 'opencode-go-chat', modelId: 'deepseek-v4.1-flash', time: yesterday, input: 2000, output: 200, cacheRead: 500, total: 2200 },
    // Unknown provider/model: all-harness totals only.
    { providerId: 'custom-uuid', modelId: 'unknown-model', time: now, input: 50, output: 0, total: 50 },
    // Older than the rolling 30-day window: all-time only.
    { providerId: 'opencode-go-chat', modelId: 'deepseek-v4.1-flash', time: fortyDaysAgo, input: 5000, output: 0, total: 5000 },
  ])
  const stats = createUsageStats({
    dshHome,
    config: {
      stats: {
        ttlMs: 0,
        harnesses: { dsh: true, zcode: true, opencode: false, workbuddy: false, qoder: false },
        zcode: { dbPath: zcodePath, providerAliases: { 'opencode-go-chat': 'opencode-go' } },
      },
    },
    providerCatalog: () => ({ 'opencode-go': ['deepseek-v4.1-flash'], commandcode: ['stealth/space-bunny-alpha'] }),
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  assert.equal(result.version, 3)
  assert.deepEqual(result.harnesses.map((harness) => harness.harnessId), ['dsh', 'zcode'])

  // All-harness, all-provider buckets.
  assert.equal(result.today.total, 100 + 1100 + 50)
  assert.equal(result.last30Days.total, 100 + 1100 + 2200 + 50, '40-day-old usage is outside the 30-day window')
  assert.equal(result.allTime.total, 100 + 1100 + 2200 + 50 + 5000)
  assert.equal(result.harnesses[0].today.total, 100)
  assert.equal(result.harnesses[1].today.total, 1150)
  assert.equal(result.harnesses[1].last30Days.total, 3350)
  assert.equal(result.harnesses[1].allTime.total, 8350)

  // Per-provider aggregation across harnesses: alias + DSH usage merge into one row.
  const provider = result.providers.find((entry) => entry.providerId === 'opencode-go')
  assert.equal(provider.today.total, 1200, 'DSH 100 + ZCode 1100')
  assert.equal(provider.last30Days.total, 3400, 'DSH 100 + ZCode (1100+2200)')
  assert.equal(provider.allTime.total, 8400, 'plus the 40-day-old 5000')
  assert.equal(provider.harnesses.dsh.today.total, 100)
  assert.equal(provider.harnesses.zcode.today.total, 1100)
  assert.equal(provider.harnesses.zcode.allTime.total, 8300)
  assert.equal(result.providers.some((entry) => entry.providerId === 'custom-uuid'), false, 'unmapped providers stay out of the canonical list')

  // ZCode detail: mapped/unmapped bookkeeping.
  assert.equal(result.zcode.available, true)
  assert.equal(result.zcode.rows, 4)
  assert.equal(result.zcode.mappedProviders[0].providerId, 'opencode-go')
  assert.equal(result.zcode.mappedProviders[0].today.total, 1100)
  assert.equal(result.zcode.unmapped[0].providerId, 'custom-uuid')
  assert.equal(result.zcode.unmapped[0].today.total, 50)
  assert.equal(result.scan.zcode.available, true)
  assert.equal(result.scan.zcode.rows, 4)
  assert.equal(result.scan.sessions, 1, 'DSH scan metadata stays intact')
})

test('maps ZCode custom providers through the asynchronous LLM model catalog', async (t) => {
  // Regression: ctx.llm.listModels() returns a Promise. A synchronous catalog
  // read silently produced {} and left every custom ZCode provider unmapped.
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const now = Date.now()
  const zcodePath = await writeZcodeDb(t, [
    // A uuid provider whose exact model id exists only in the commandcode catalog.
    { providerId: 'ccfdde06-1d25-4d4d-af87-c3111250b70d', modelId: 'deepseek/deepseek-v4.1-flash', time: now, input: 1000, output: 0, total: 1000 },
    // The alias-mapped opencode-go route.
    { providerId: 'opencode-go-chat', modelId: 'deepseek-v4.1-flash', time: now, input: 500, output: 0, total: 500 },
  ])
  let catalogCalls = 0
  const stats = createUsageStats({
    dshHome,
    config: {
      stats: {
        ttlMs: 60_000,
        harnesses: { dsh: true, zcode: true, opencode: false, workbuddy: false, qoder: false },
        zcode: { dbPath: zcodePath, providerAliases: { 'opencode-go-chat': 'opencode-go' } },
      },
    },
    providerCatalog: async () => {
      catalogCalls += 1
      return {
        commandcode: ['deepseek/deepseek-v4.1-flash', 'stealth/space-bunny-alpha'],
        'opencode-go': ['deepseek-v4.1-flash', 'glm-5.3-flash'],
      }
    },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  assert.equal(catalogCalls, 1, 'the async catalog is resolved once per TTL')
  assert.equal(result.zcode.unmapped.length, 0)
  const commandcode = result.providers.find((provider) => provider.providerId === 'commandcode')
  assert.equal(commandcode.allTime.total, 1000, 'uuid provider mapped by exact model id')
  assert.equal(commandcode.harnesses.zcode.allTime.total, 1000)
  const opencodeGo = result.providers.find((provider) => provider.providerId === 'opencode-go')
  assert.equal(opencodeGo.allTime.total, 500, 'alias-mapped ZCode route')
  assert.equal(opencodeGo.harnesses.zcode.allTime.total, 500)
  assert.equal(result.harnesses.find((harness) => harness.harnessId === 'zcode').allTime.total, 1500)
})

test('a missing ZCode database degrades to DSH-only totals plus a harness error', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const today = todayAt(15)
  await writeSession(dshHome, 'session-a', [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'm1'),
    usageEvent(2, today, { inputTokens: 10, outputTokens: 0, totalTokens: 10 }),
  ])
  const stats = createUsageStats({
    dshHome,
    config: {
      stats: { ttlMs: 0, harnesses: { dsh: true, zcode: true, opencode: false, workbuddy: false, qoder: false }, zcode: { dbPath: join(dshHome, 'nope.sqlite') } },
    },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  assert.equal(result.version, 3)
  assert.equal(result.allTime.total, 10, 'DSH totals are unaffected')
  assert.equal(result.last30Days.total, 10)
  assert.equal(result.harnesses.some((harness) => harness.harnessId === 'zcode'), false, 'uninstalled harness is hidden by default')
  assert.deepEqual(result.missingHarnesses, ['zcode'])
  assert.equal(result.zcode.available, false)
  assert.equal(result.scan.zcode.available, false)

  // `showMissingHarnesses: true` keeps the row, explicitly marked as missing.
  const verbose = createUsageStats({
    dshHome,
    config: {
      stats: {
        ttlMs: 0,
        showMissingHarnesses: true,
        harnesses: { dsh: true, zcode: true, opencode: false, workbuddy: false, qoder: false },
        zcode: { dbPath: join(dshHome, 'nope.sqlite') },
      },
    },
    log: { info() {}, warn() {} },
  })
  const withMissing = await verbose.get()
  const zcode = withMissing.harnesses.find((harness) => harness.harnessId === 'zcode')
  assert.equal(zcode.error.code, 'harness-missing')
  assert.equal(zcode.missing, true)
  assert.equal(zcode.allTime.total, 0)
})

/** Create a temp OpenCode CLI `message` database. */
async function writeOpencodeDb(t, rows) {
  const dir = await mkdtemp(join(tmpdir(), 'tokenlens-opencode-home-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'opencode.db')
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)')
  const insert = db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)')
  rows.forEach((row, index) => {
    insert.run(
      `o-${index}`,
      'session-1',
      row.time,
      JSON.stringify({
        role: 'assistant',
        providerID: row.providerId ?? 'opencode',
        modelID: row.modelId ?? 'mimo-v2.5-free',
        tokens: {
          total: row.total,
          input: row.input ?? row.total,
          output: row.output ?? 0,
          reasoning: 0,
          cache: { read: row.cacheRead ?? 0, write: 0 },
        },
      }),
    )
  })
  db.close()
  return path
}

test('aggregates an arbitrary set of harnesses (DSH + ZCode + OpenCode) with per-harness splits', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const now = Date.now()
  const today = todayAt(12)
  await writeSession(dshHome, 'session-a', [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'm1'),
    usageEvent(2, today, { inputTokens: 60, outputTokens: 40, totalTokens: 100 }),
  ])
  const zcodePath = await writeZcodeDb(t, [
    { providerId: 'opencode-go-chat', modelId: 'deepseek-v4.1-flash', time: now, input: 1000, output: 100, total: 1100 },
    { providerId: 'ccfdde06-1d25-4d4d-af87-c3111250b70d', modelId: 'deepseek/deepseek-v4.1-flash', time: now, input: 500, output: 0, total: 500 },
  ])
  const opencodePath = await writeOpencodeDb(t, [
    // Mapped onto commandcode through the OpenCode harness alias map.
    { providerId: 'huoshanyinqing', modelId: 'glm-5.3-flash', time: now, input: 650, output: 50, total: 700 },
    // Not mapped: stays in the all-harness totals and the unmapped list.
    { providerId: 'opencode', modelId: 'mimo-v2.5-free', time: now, input: 300, total: 300 },
  ])
  const stats = createUsageStats({
    dshHome,
    config: {
      stats: {
        ttlMs: 0,
        harnesses: { dsh: true, zcode: true, opencode: true, workbuddy: false, qoder: false },
        zcode: { dbPath: zcodePath, providerAliases: { 'opencode-go-chat': 'opencode-go' } },
        opencode: { dbPath: opencodePath, providerAliases: { huoshanyinqing: 'commandcode' } },
      },
    },
    providerCatalog: async () => ({ commandcode: ['deepseek/deepseek-v4.1-flash'] }),
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()

  assert.deepEqual(result.harnesses.map((harness) => harness.harnessId), ['dsh', 'zcode', 'opencode'])
  assert.deepEqual(result.harnesses.map((harness) => harness.label), ['DSH', 'ZCode', 'OpenCode'])
  assert.equal(result.harnesses[0].today.total, 100)
  assert.equal(result.harnesses[1].today.total, 1600)
  assert.equal(result.harnesses[2].today.total, 1000)
  assert.equal(result.today.total, 2700, 'all harnesses are combined')
  assert.equal(result.allTime.total, 2700)

  const opencodeGo = result.providers.find((provider) => provider.providerId === 'opencode-go')
  assert.equal(opencodeGo.today.total, 1200, 'DSH + ZCode mapped usage')
  assert.equal(opencodeGo.harnesses.zcode.today.total, 1100)
  const commandcode = result.providers.find((provider) => provider.providerId === 'commandcode')
  assert.equal(commandcode.today.total, 1200, 'ZCode (model match) + OpenCode (alias) usage')
  assert.equal(commandcode.harnesses.zcode.today.total, 500)
  assert.equal(commandcode.harnesses.opencode.today.total, 700)
  assert.equal(result.providers.some((provider) => provider.providerId === 'opencode'), false)

  assert.equal(result.opencode.available, true)
  assert.equal(result.opencode.rows, 2)
  assert.equal(result.opencode.unmapped.length, 1)
  assert.equal(result.opencode.unmapped[0].providerId, 'opencode')
  assert.equal(result.opencode.unmapped[0].today.total, 300)
  assert.equal(result.unmapped.length, 1)
  assert.equal(result.unmapped[0].harnessId, 'opencode')
  assert.equal(result.scan.opencode.available, true)
  assert.equal(result.scan.zcode.available, true)
})

test('a missing OpenCode database degrades to the remaining harnesses', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const today = todayAt(15)
  await writeSession(dshHome, 'session-a', [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'm1'),
    usageEvent(2, today, { inputTokens: 10, outputTokens: 0, totalTokens: 10 }),
  ])
  const stats = createUsageStats({
    dshHome,
    config: {
      stats: {
        ttlMs: 0,
        harnesses: { dsh: true, zcode: false, opencode: true, workbuddy: false, qoder: false },
        opencode: { dbPath: join(dshHome, 'nope', 'opencode.db') },
      },
    },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  assert.equal(result.allTime.total, 10, 'DSH totals are unaffected')
  assert.equal(result.harnesses.some((harness) => harness.harnessId === 'opencode'), false, 'uninstalled harness is hidden by default')
  assert.deepEqual(result.missingHarnesses, ['opencode'])
  assert.equal(result.opencode.available, false)
  assert.equal(result.scan.opencode.available, false)
})

test('addBucket and emptyBucket are plain-number helpers', () => {
  const bucket = emptyBucket()
  addBucket(bucket, { input: 1, output: 2, total: 3, messages: 1 })
  addBucket(bucket, { input: 4, output: 5, total: 9, messages: 1, cacheRead: 6 })
  assert.deepEqual(bucket, { input: 5, output: 7, cacheRead: 6, cacheWrite: 0, total: 12, messages: 2 })
  addBucket(bucket, null)
  addBucket(bucket, { input: 'nope' })
  assert.equal(bucket.input, 5)
})

test('fiveHours keeps only the rolling five-hour local usage window', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-home-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const now = Date.now()
  const recent = now - 1 * 3600 * 1000
  const older = now - 8 * 3600 * 1000
  await writeSession(dshHome, 'session-five', [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'deepseek-v4.1-flash'),
    usageEvent(2, recent, { inputTokens: 40, outputTokens: 0, totalTokens: 40 }),
    usageEvent(3, older, { inputTokens: 60, outputTokens: 0, totalTokens: 60 }),
  ])
  const stats = createUsageStats({
    dshHome,
    config: { stats: { ttlMs: 0, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  const provider = result.providers.find((row) => row.providerId === 'opencode-go')
  assert.ok(provider, 'the provider row exists')
  assert.equal(provider.fiveHours.total, 40, 'only the event inside 5h counts')
  assert.equal(provider.fiveHours.messages, 1)
  assert.equal(provider.last7Days.total, 100, 'the older event still counts in the 7-day window')
})

test('malicious provider ids cannot pollute Object.prototype', () => {
  const before = Object.prototype.input
  foldSession([
    sessionHeader(),
    headerEvent(1, '__proto__', 'model-x'),
    usageEvent(2, Date.now(), { inputTokens: 10, outputTokens: 5, totalTokens: 15 }),
  ])
  assert.equal(Object.prototype.input, before, 'Object.prototype is untouched')
  assert.equal(Object.prototype.hasOwnProperty('input'), before !== undefined)
})

test('output speed uses the decode window and reports the first-token wait (v1.7.9)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-tps-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const base = todayAt(14)
  // `stream` carries the first-token instant, which is what the decode-only rate
  // divides by (same pairing as the harness session stats / 上下文洞察).
  const streamAt = (firstTokenAt) => [{ type: 'chunk', time: firstTokenAt, chunk: { type: 'text', index: 0 } }]
  await writeSession(dshHome, 'session-tps', [
    sessionHeader(),
    headerEvent(1, 'commandcode', 'deepseek-v4.1-flash'),
    // Step 1: first token after 1.5s, message at 2.0s -> 0.5s decode, 100 tok = 200 tok/s.
    stepStartEvent(2, base, 1, 1),
    usageEvent(3, base + 2000, { inputTokens: 10, outputTokens: 100, totalTokens: 110 }, {
      turn: 1,
      step: 1,
      stream: streamAt(base + 1500),
    }),
    // Step 2: first token after 0.5s, message at 1.0s -> 0.5s decode, 300 tok = 600 tok/s.
    stepStartEvent(4, base + 3000, 1, 2),
    usageEvent(5, base + 4000, { inputTokens: 10, outputTokens: 300, totalTokens: 310 }, {
      turn: 1,
      step: 2,
      stream: streamAt(base + 3500),
    }),
    // Step 3 has no stream timing: it must not invent a decode window.
    usageEvent(6, base + 6000, { inputTokens: 10, outputTokens: 999, totalTokens: 1009 }, { turn: 1, step: 3 }),
  ])
  const stats = createUsageStats({
    dshHome,
    config: { stats: { ttlMs: 0, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()

  assert.ok(result.speed, 'the wire carries a speed series')
  assert.equal(result.speed.byDay.length, 1, 'one day with samples')
  const day = result.speed.byDay[0]
  assert.equal(day.outputTokens, 400, 'only steps with a first-token instant count')
  assert.equal(day.seconds, 1, 'the denominator is the DECODE window, not the whole step')
  assert.equal(day.tps, 400, '400 tokens over 1s of decoding')
  assert.equal(day.steps, 2, 'two paired steps')
  assert.equal(day.ttftSeconds, 2, 'the excluded waits are kept: 1.5s + 0.5s')
  assert.equal(result.speed.total.tps, 400)
  assert.equal(result.speed.total.ttftSeconds, 2)

  // The provider row carries its own series for the scope switch.
  const provider = result.providers.find((row) => row.providerId === 'commandcode')
  assert.ok(provider?.speed, 'the provider row carries a speed series')
  assert.equal(provider.speed.total.tps, 400)
  // The unpaired 999-token message never appears: 400, not 1399.
  assert.equal(provider.speed.total.outputTokens, 400, 'a step without stream timing must not invent a duration')
})

test('per-model speed samples carry the health card data (v1.8.0)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-modelspeed-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const base = todayAt(10)
  const streamAt = (at) => [{ type: 'chunk', time: at, chunk: { type: 'text', index: 0 } }]
  await writeSession(dshHome, 'session-modelspeed', [
    sessionHeader(),
    headerEvent(1, 'commandcode', 'deepseek-v4.1-flash'),
    // 200 tokens after 1s of decoding, one settlement.
    stepStartEvent(2, base, 1, 1),
    usageEvent(3, base + 2000, { inputTokens: 10, outputTokens: 200, totalTokens: 210 }, {
      turn: 1,
      step: 1,
      stream: streamAt(base + 1000),
    }),
    // The route switches to a second model inside the same session.
    headerEvent(4, 'commandcode', 'deepseek-v4.1'),
    stepStartEvent(5, base + 3000, 1, 2),
    usageEvent(6, base + 6000, { inputTokens: 10, outputTokens: 300, totalTokens: 310 }, {
      turn: 1,
      step: 2,
      stream: streamAt(base + 4000),
    }),
  ])
  const stats = createUsageStats({
    dshHome,
    config: { stats: { ttlMs: 0, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  const day = dayKey(base)
  assert.ok(result.modelSpeed, 'the wire carries per-model samples')
  const flash = result.modelSpeed['commandcode/deepseek-v4.1-flash']
  const pro = result.modelSpeed['commandcode/deepseek-v4.1']
  assert.ok(flash?.[day], 'the first model keeps its own day slot')
  assert.equal(flash[day].output, 200)
  assert.equal(flash[day].seconds, 1)
  assert.equal(flash[day].steps, 1)
  assert.equal(flash[day].messages, 1, 'settlements per day ride along')
  // v1.19.0: the same sample exists per (day, hour, model) for the drill-down.
  const hourSlots = result.modelSpeedHours?.['commandcode/deepseek-v4.1-flash']?.[day]
  assert.ok(hourSlots, 'the wire carries per-model hourly samples')
  const hourKey = Object.keys(hourSlots)[0]
  assert.equal(hourSlots[hourKey].output, 200)
  assert.equal(hourSlots[hourKey].seconds, 1)
  assert.equal(flash[day].tokens, 200)
  assert.equal(pro[day].output, 300)
  // The two models must never be merged into one series.
  assert.equal(pro[day].steps, 1)
})

test('output speed is also bucketed per local hour for the drill-down (v1.7.7)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-tps-hour-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const nine = todayAt(9, 30)
  const fourteen = todayAt(14, 10)
  const streamAt = (firstTokenAt) => [{ type: 'chunk', time: firstTokenAt, chunk: { type: 'text', index: 0 } }]
  await writeSession(dshHome, 'session-tps-hour', [
    sessionHeader(),
    headerEvent(1, 'commandcode', 'deepseek-v4.1-flash'),
    // 09:30 — first token after 4.5s, message at 5.0s -> 0.5s decode, 600 tok = 1200 tok/s.
    stepStartEvent(2, nine, 1, 1),
    usageEvent(3, nine + 5000, { inputTokens: 0, outputTokens: 600, totalTokens: 600 }, {
      turn: 1,
      step: 1,
      stream: streamAt(nine + 4500),
    }),
    // 14:10 — first token after 15s, message at 20s -> 5s decode, 1400 tok = 280 tok/s.
    stepStartEvent(4, fourteen, 1, 2),
    usageEvent(5, fourteen + 20000, { inputTokens: 0, outputTokens: 1400, totalTokens: 1400 }, {
      turn: 1,
      step: 2,
      stream: streamAt(fourteen + 15000),
    }),
  ])
  const stats = createUsageStats({
    dshHome,
    config: { stats: { ttlMs: 0, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  const provider = result.providers.find((row) => row.providerId === 'commandcode')
  const day = provider.speed.byDay[0]
  assert.ok(Array.isArray(day.hours), 'the day carries 24 local-hour slots')
  assert.equal(day.hours.length, 24)
  assert.equal(day.hours[9].tps, 1200, '09:xx keeps its own decode rate')
  assert.equal(day.hours[9].outputTokens, 600)
  assert.equal(day.hours[9].ttftSeconds, 4.5, 'and its own first-token wait')
  assert.equal(day.hours[14].tps, 280, '14:xx keeps its own decode rate')
  assert.equal(day.hours[14].seconds, 5)
  assert.equal(day.hours[14].ttftSeconds, 15)
  // Hours without a sample are null rather than a fabricated zero, so the chart
  // can break the line instead of drawing a dip.
  assert.equal(day.hours[11], null, 'an hour with no sample is empty')
  assert.equal(day.hours[0], null)
  // The day itself still aggregates both hours.
  assert.equal(day.outputTokens, 2000)
  assert.equal(day.seconds, 5.5)
  assert.equal(day.ttftSeconds, 19.5)
})

test('a speed series with no paired steps is empty, not a crash (v1.7.0)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-tps-empty-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const base = todayAt(14)
  await writeSession(dshHome, 'session-nostep', [
    sessionHeader(),
    headerEvent(1, 'commandcode', 'm1'),
    usageEvent(2, base, { inputTokens: 10, outputTokens: 50, totalTokens: 60 }, { turn: 1, step: 1 }),
  ])
  const stats = createUsageStats({
    dshHome,
    config: { stats: { ttlMs: 0, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  assert.deepEqual(result.speed.byDay, [], 'no samples without step starts')
  assert.equal(result.speed.total.tps, null, 'no rate rather than Infinity')
  assert.equal(result.allTime.total, 60, 'tokens are still counted')
})

test('a subscription window starts on the plan purchase day (v1.7.2)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-plan-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const old = daysAgoAt(10, 14)
  const boughtDay = daysAgoAt(1, 14)
  await writeSession(dshHome, 'session-plan', [
    sessionHeader(),
    headerEvent(1, 'commandcode', 'deepseek-v4.1-flash'),
    // Usage from BEFORE the plan was bought must stay out of the plan window.
    usageEvent(2, old, { inputTokens: 0, outputTokens: 0, totalTokens: 100 }, { turn: 1, step: 1 }),
    // Usage after the purchase counts.
    usageEvent(3, boughtDay, { inputTokens: 0, outputTokens: 0, totalTokens: 30 }, { turn: 1, step: 2 }),
    usageEvent(4, todayAt(13), { inputTokens: 0, outputTokens: 0, totalTokens: 20 }, { turn: 1, step: 3 }),
  ])
  const config = { stats: { ttlMs: 0, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } }
  const service = createUsageStats({ dshHome, config, log: { info() {}, warn() {} } })

  const withoutPlan = await service.get({ fresh: true })
  const plain = withoutPlan.providers.find((row) => row.providerId === 'commandcode')
  assert.equal(plain.effectiveDays, 11, 'without a plan the window starts at the first-record day (inclusive)')

  // The Host reports the day the plan was bought.
  const planStart = dayKey(daysAgoAt(1, 0))
  const withPlan = await service.get({ fresh: true, subscriptionStarts: { commandcode: planStart } })
  const anchored = withPlan.providers.find((row) => row.providerId === 'commandcode')
  assert.equal(anchored.effectiveDay, planStart, 'the window is anchored to the purchase day')
  assert.equal(anchored.effectiveDays, 2, '今天 + the purchase day')
  assert.equal(anchored.sinceEffective.total, 50, 'only the 30 + 20 recorded after the purchase')
  assert.equal(anchored.allTime.total, 150, 'all-time still counts everything')

  // The TPS series follows the same window.
  assert.ok(
    anchored.speed.byDay.every((entry) => entry.day >= planStart),
    'no speed sample from before the purchase',
  )
})

test('the 最近X天 window is capped at 30 days so label and numbers agree (v1.7.0)', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'tokenlens-old-history-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const old = Date.now() - 60 * 24 * 3600 * 1000
  const recent = Date.now() - 3600 * 1000
  await writeSession(dshHome, 'session-old', [
    sessionHeader(),
    headerEvent(1, 'opencode-go', 'deepseek-v4.1-flash'),
    usageEvent(2, old, { inputTokens: 10, outputTokens: 0, totalTokens: 10 }),
    usageEvent(3, recent, { inputTokens: 20, outputTokens: 0, totalTokens: 20 }),
  ])
  const stats = createUsageStats({
    dshHome,
    config: { stats: { ttlMs: 0, harnesses: { dsh: true, zcode: false, opencode: false, workbuddy: false, qoder: false } } },
    log: { info() {}, warn() {} },
  })
  const result = await stats.get()
  const provider = result.providers.find((row) => row.providerId === 'opencode-go')
  assert.ok(provider)
  // The first record is still remembered (it dates the provider)…
  assert.equal(provider.effectiveDay, dayKey(old), 'first record can be older than 30 days')
  // …but the window itself is capped, because the charts and the 最近30天 bucket
  // only ever cover 30 days.
  assert.equal(provider.effectiveDays, 30, 'the window is capped at 30 days')
  // And the since-effective bucket describes that same 30-day span, not all time,
  // so the 最近30天 label never sits above 60 days of tokens.
  assert.equal(
    provider.sinceEffective.total,
    provider.last30Days.total,
    'the bucket matches the window the label claims',
  )
  assert.ok(provider.allTime.total > provider.sinceEffective.total, 'all-time still carries the older record')
})
