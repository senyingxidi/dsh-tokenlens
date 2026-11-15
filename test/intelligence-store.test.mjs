import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultIntelligenceFile,
  emptyIntelligenceStore,
  loadIntelligenceStore,
  sanitizeIntelligenceStore,
  saveIntelligenceStore,
} from '../lib/intelligence-store.mjs'

test('a missing store reads as null so the profile config stays authoritative', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenlens-intel-store-'))
  try {
    assert.equal(loadIntelligenceStore(defaultIntelligenceFile(dir)), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the store round-trips and never keeps an unknown field', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenlens-intel-store-'))
  const file = defaultIntelligenceFile(dir)
  try {
    const written = saveIntelligenceStore(file, {
      aaApiKey: '  sk-aa  ',
      secretExtra: 'leak',
      probe: { enabled: true, providerId: ' deepseek ', modelId: 'm', baseURL: 'https://x/v1', intervalHours: 0, maxRunsPerDay: 999 },
    })
    assert.equal(written.aaApiKey, 'sk-aa')
    assert.equal('secretExtra' in written, false)
    assert.equal(written.probe.intervalHours, 24, 'a zero interval falls back')
    assert.equal(written.probe.maxRunsPerDay, 24, 'the daily cap is clamped')
    const loaded = loadIntelligenceStore(file)
    assert.deepEqual(loaded, written)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a corrupt store reads as null instead of wiping the profile settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenlens-intel-store-'))
  const file = defaultIntelligenceFile(dir)
  try {
    mkdirSync(join(dir, 'dsh-tokenlens'), { recursive: true })
    writeFileSync(file, '{ not json', 'utf8')
    assert.equal(loadIntelligenceStore(file), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sanitize clamps the key length and the numeric ranges', () => {
  const value = sanitizeIntelligenceStore({
    aaApiKey: 'k'.repeat(500),
    probe: { intervalHours: 100_000, maxRunsPerDay: -1 },
  })
  assert.equal(value.aaApiKey.length, 200)
  assert.equal(value.probe.intervalHours, 24 * 30)
  assert.equal(value.probe.maxRunsPerDay, 1)
  assert.equal(sanitizeIntelligenceStore({ probe: { atHour: 30 } }).probe.atHour, -1)
  assert.equal(sanitizeIntelligenceStore({ probe: { atHour: 6 } }).probe.atHour, 6)
  assert.deepEqual(emptyIntelligenceStore().probe.enabled, false)
})
