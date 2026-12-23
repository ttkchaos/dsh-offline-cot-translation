import test from 'node:test'
import assert from 'node:assert/strict'
import { downloadViaLine, SLOW_CHECK_MS, SLOW_LINE_BPS } from '../lib/model-install.js'

const noop = () => {}
const base = { pluginDir: 'x', key: 'k', candidates: ['a', 'b'], fallback: 'b', dest: 'd', onStatus: noop }

test('constants: 2MB/s threshold and 4s observation window', () => {
  assert.equal(SLOW_LINE_BPS, 2 * 1024 * 1024)
  assert.equal(SLOW_CHECK_MS, 4000)
})

test('fast first line: download completes, 20s probe skipped, cache written', async () => {
  const calls = []
  const writes = []
  await downloadViaLine({
    ...base, slowCheckMs: 50,
    download: async (opts) => { calls.push(opts.url); opts.onProgress(5000, 10000); return opts.dest },
    select: async () => { calls.push('select'); return { url: 'b', via: 'direct' } },
    cacheRead: () => null,
    cacheWrite: (_dir, entry) => writes.push(entry),
  })
  assert.deepEqual(calls, ['a'])
  assert.deepEqual(writes, [{ k: { url: 'a', via: 'direct' } }])
})

test('slow first line: abort → probe → re-download on winner, cache rewritten', async () => {
  const calls = []
  const writes = []
  const res = await downloadViaLine({
    ...base, slowCheckMs: 40,
    download: async (opts) => {
      calls.push(opts.url)
      if (opts.url === 'a') {
        opts.onProgress(800, 100000) // 800B in ~40ms = 20KB/s < 2MB/s → slow
        await new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted'))))
      }
      return opts.dest
    },
    select: async () => ({ url: 'b', via: 'direct' }),
    cacheRead: () => null,
    cacheWrite: (_dir, entry) => writes.push(entry),
  })
  assert.equal(res, 'd')
  assert.deepEqual(calls, ['a', 'b'])
  assert.deepEqual(writes.at(-1), { k: { url: 'b', via: 'direct' } })
})

test('zero-byte stall inside the window counts as slow', async () => {
  const calls = []
  await downloadViaLine({
    ...base, slowCheckMs: 30,
    download: async (opts) => {
      calls.push(opts.url)
      if (opts.url === 'a') await new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted'))))
      return opts.dest
    },
    select: async () => ({ url: 'b', via: 'direct' }),
    cacheRead: () => null,
    cacheWrite: noop,
  })
  assert.deepEqual(calls, ['a', 'b'])
})

test('hard first-line error also falls through to the probe', async () => {
  const calls = []
  await downloadViaLine({
    ...base, slowCheckMs: 1000,
    download: async (opts) => {
      calls.push(opts.url)
      if (opts.url === 'a') throw new Error('connect ECONNREFUSED 127.0.0.1:443')
      return opts.dest
    },
    select: async () => ({ url: 'b', via: 'direct' }),
    cacheRead: () => null,
    cacheWrite: noop,
  })
  assert.deepEqual(calls, ['a', 'b'])
})

test('valid line cache: cached line is tried first, probe skipped', async () => {
  const calls = []
  await downloadViaLine({
    ...base, slowCheckMs: 30,
    download: async (opts) => { calls.push(opts.url); opts.onProgress(9000, 9000); return opts.dest },
    select: async () => { calls.push('select'); return { url: 'b', via: 'direct' } },
    cacheRead: () => ({ url: 'b', via: 'direct' }),
    cacheWrite: noop,
  })
  assert.deepEqual(calls, ['b'])
})