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
      official: { enabled: true, baseURL: ' https://api.deepseek.com/v1 ', modelId: ' m ' },
    })
    assert.equal(written.aaApiKey, 'sk-aa')
    assert.equal('secretExtra' in written, false)
    assert.equal(written.official.baseURL, 'https://api.deepseek.com/v1', 'the endpoint is trimmed')
    assert.equal(written.official.modelId, 'm')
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

test('sanitize clamps the key length and drops unknown blocks', () => {
  const value = sanitizeIntelligenceStore({ aaApiKey: 'k'.repeat(500) })
  assert.equal(value.aaApiKey.length, 200)
  assert.equal('probe' in value, false, 'the removed canary-probe block is not persisted')
  assert.deepEqual(emptyIntelligenceStore(), {
    version: 1,
    aaApiKey: '',
    official: { enabled: false, baseURL: '', modelId: '', apiKey: '' },
  })
})
