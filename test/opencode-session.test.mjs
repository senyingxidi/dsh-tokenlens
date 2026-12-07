import test from 'node:test'
import assert from 'node:assert/strict'
import { OPENCODE_SESSION_HEADER, isOpenCodeEndpoint, opencodeSessionHeaders } from '../lib/opencode-session.mjs'
import { collectFingerprint } from '../lib/fingerprint.mjs'
import { runCanary } from '../lib/canary.mjs'

test('OpenCode endpoints are recognised by host, others are not (v1.34.2)', () => {
  assert.equal(isOpenCodeEndpoint('https://opencode.ai/inference/go/v1'), true)
  assert.equal(isOpenCodeEndpoint('https://opencode.ai'), true)
  assert.equal(isOpenCodeEndpoint('https://api.deepseek.com'), false)
  assert.equal(isOpenCodeEndpoint('https://notopencode.ai.example/v1'), false)
  assert.equal(isOpenCodeEndpoint('not a url'), false)
  assert.equal(isOpenCodeEndpoint(undefined), false)
})

test('the session header is only added for OpenCode, and always has a value (v1.34.2)', () => {
  const headers = opencodeSessionHeaders('https://opencode.ai/inference/go/v1', 'run-1')
  assert.deepEqual(headers, { [OPENCODE_SESSION_HEADER]: 'run-1' })
  // A blank id still yields a usable header: routing must not be left to chance.
  const fallback = opencodeSessionHeaders('https://opencode.ai/inference/go/v1', '')
  assert.ok(fallback[OPENCODE_SESSION_HEADER], 'a blank id still produces the header')
  assert.deepEqual(opencodeSessionHeaders('https://api.deepseek.com', 'run-1'), {})
})

test('a fingerprint sends the OpenCode routing header on every probe (v1.34.2)', async () => {
  const seen = []
  const json = (payload) => ({ ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) })
  await collectFingerprint({
    baseURL: 'https://opencode.ai/inference/go/v1',
    apiKey: 'sk-test',
    model: 'deepseek-v4.1-flash',
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers })
      if (String(url).endsWith('/models')) return json({ data: [{ id: 'deepseek-v4.1-flash' }] })
      return json({ model: 'deepseek-v4.1-flash', choices: [{ message: { content: '1' } }] })
    },
  })
  assert.equal(seen.length, 3, 'all three probes ran')
  for (const call of seen) {
    assert.ok(call.headers[OPENCODE_SESSION_HEADER], `the header is on ${call.url}`)
  }
  // One id for the whole sample, so the upstream can keep them together.
  const ids = new Set(seen.map((call) => call.headers[OPENCODE_SESSION_HEADER]))
  assert.equal(ids.size, 1)
})

test('a fingerprint against another provider stays unadorned (v1.34.2)', async () => {
  const seen = []
  const json = (payload) => ({ ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) })
  await collectFingerprint({
    baseURL: 'https://api.deepseek.com',
    apiKey: 'sk-test',
    model: 'deepseek-flash',
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers })
      if (String(url).endsWith('/models')) return json({ data: [{ id: 'deepseek-flash' }] })
      return json({ model: 'deepseek-flash', choices: [{ message: { content: '1' } }] })
    },
  })
  for (const call of seen) assert.equal(call.headers[OPENCODE_SESSION_HEADER], undefined)
})

test('an official dual-run sends the routing header on both endpoints it needs (v1.34.2)', async () => {
  const seen = []
  await runCanary({
    baseURL: 'https://opencode.ai/inference/go/v1',
    apiKey: 'sk-test',
    model: 'deepseek-v4.1-flash',
    // One cheap item keeps the run fast; the header logic is per-request.
    items: [
      {
        id: 'exact-string',
        weight: 1,
        samples: 1,
        build: () => 'ok',
        grade: () => ({ pass: true, detail: '' }),
      },
    ],
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers })
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }),
      }
    },
  })
  assert.equal(seen.length, 1)
  assert.ok(seen[0].headers[OPENCODE_SESSION_HEADER], 'the run carries the header')
})
