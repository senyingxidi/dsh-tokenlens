import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Manifest guards (v1.34.3).
 *
 * The plugin is refused outright when `engines.dsh` rejects the running DSH
 * version: DSH skips the bundle before loading a single line of it, so a stale
 * upper bound looks exactly like "the plugin stopped working". These tests pin
 * the declared range to the versions this plugin is actually built for.
 */

const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'))
const source = readFileSync(join(import.meta.dirname, '..', 'index.js'), 'utf8')

/** `1.2.3`, `1.2.3-rc.4`, `1.2.3-alpha.1.2` -> comparable parts. */
function parseVersion(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(text).trim())
  if (match === null) throw new Error(`not a version: ${text}`)
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ?? '' }
}

/** SemVer precedence: release > prerelease, identifiers compared as the spec says. */
function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (a.pre === b.pre) return 0
  if (a.pre === '') return 1
  if (b.pre === '') return -1
  const leftParts = a.pre.split('.')
  const rightParts = b.pre.split('.')
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const x = leftParts[index]
    const y = rightParts[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1
      continue
    }
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/** `>=a <b` style conjunction (the only shape a plugin manifest needs). */
function satisfies(version, range) {
  for (const token of String(range).trim().split(/\s+/)) {
    const match = /^(>=|<=|>|<|=)?(.+)$/.exec(token)
    const operator = match[1] ?? '='
    const compared = compareVersions(version, match[2])
    if (operator === '>=' && compared < 0) return false
    if (operator === '>' && compared <= 0) return false
    if (operator === '<=' && compared > 0) return false
    if (operator === '<' && compared >= 0) return false
    if (operator === '=' && compared !== 0) return false
  }
  return true
}

test('the declared DSH range accepts the running 0.4 line (v1.34.8)', () => {
  const range = manifest.engines.dsh
  // 0.4.0-rc.1 is the release this compatibility pass was verified against.
  assert.equal(satisfies('0.4.0-rc.1', range), true, `engines.dsh ${range} must accept 0.4.0-rc.1`)
  assert.equal(satisfies('0.4.0', range), true, 'and the 0.4 release itself')
  assert.equal(satisfies('0.4.3', range), true, 'and later 0.4 patches')
})

test('the declared DSH range still accepts the 0.3 line (v1.34.3)', () => {
  const range = manifest.engines.dsh
  assert.equal(satisfies('0.3.0-rc.1', range), true, 'the 0.3 prerelease stays supported')
  assert.equal(satisfies('0.3.0', range), true, 'and the 0.3 release itself')
  assert.equal(satisfies('0.3.4', range), true, 'and later 0.3 patches')
})

test('the declared DSH range still admits the 0.2 line it was written for (v1.34.3)', () => {
  const range = manifest.engines.dsh
  assert.equal(satisfies('0.2.1-rc.3', range), true, 'the lower bound stays supported')
  assert.equal(satisfies('0.2.2-rc.5', range), true, 'the last 0.2 release stays supported')
  assert.equal(satisfies('0.2.1-rc.2', range), false, 'below the lower bound is still refused')
})

test('the declared DSH range stops before the next breaking line (v1.34.8)', () => {
  const range = manifest.engines.dsh
  assert.equal(satisfies('0.5.0-0', range), false, 'a future 0.5 needs its own compatibility pass')
  assert.equal(satisfies('1.0.0', range), false)
})

test('the manifest and the Host copy of the version stay in step (v1.34.3)', () => {
  const declared = /export const PLUGIN_VERSION = '([^']+)'/.exec(source)
  assert.ok(declared, 'index.js exports PLUGIN_VERSION')
  assert.equal(declared[1], manifest.version, 'PLUGIN_VERSION mirrors package.json')
})

test('the bundle manifest keeps the fields DSH reads (v1.34.3)', () => {
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.equal(manifest.dsh.client.immediately, true)
  // A client half that injects a package DSH no longer ships never mounts.
  assert.deepEqual(manifest.dsh.client.inject, [
    '@deepseek-ai/dsh-client-ui-chat',
    '@deepseek-ai/dsh-client-ui-conversation',
    '@deepseek-ai/dsh-client-ui-model-selection',
  ])
  // The npm tarball must carry every runtime file the Host imports.
  for (const required of ['index.js', 'client.js', 'cordis.patch.yml', 'lib/*.mjs']) {
    assert.ok(manifest.files.includes(required), `files lists ${required}`)
  }
})
