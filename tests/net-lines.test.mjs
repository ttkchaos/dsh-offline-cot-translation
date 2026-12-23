/** lib/net-lines.js 单测：代理检测、线路测速选择、缓存往返。 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { detectProxy, httpGet, normalizeProxy, PROBE_BUDGET_MS, PROBE_MAX_BYTES, readLineCache, selectFastest, writeLineCache } from '../lib/net-lines.js'

/** 只 accept 不答话的静默服务器：钉死 abort/budget 在响应头之前也能砍断静默线。 */
async function silentServer() {
  const srv = net.createServer(() => { /* never responds */ })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  return { srv, url: `http://127.0.0.1:${srv.address().port}/x` }
}

test('静默线：abort 在响应头之前也能砍断（readHead 挂起不再卡死）', async () => {
  const { srv, url } = await silentServer()
  try {
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 100)
    const t0 = Date.now()
    await assert.rejects(httpGet(url, { signal: ac.signal, budgetMs: Infinity }), /closed before response headers/)
    assert.ok(Date.now() - t0 < 3000, 'abort should cut a silent line promptly')
  } finally {
    srv.close()
  }
})

test('静默线：预算窗口封顶测速探测', async () => {
  const { srv, url } = await silentServer()
  try {
    const t0 = Date.now()
    await assert.rejects(httpGet(url, { budgetMs: 300, wait: true }), /closed before response headers/)
    assert.ok(Date.now() - t0 < 3000, 'budget should cap the probe window')
  } finally {
    srv.close()
  }
})

test('normalizeProxy 统一成 http:// 形式', () => {
  assert.equal(normalizeProxy('127.0.0.1:8080'), 'http://127.0.0.1:8080')
  assert.equal(normalizeProxy('http://p.example:8080/'), 'http://p.example:8080')
  assert.equal(normalizeProxy(''), null)
  assert.equal(normalizeProxy('  '), null)
})

test('detectProxy 环境变量优先', () => {
  assert.equal(detectProxy({ env: { HTTPS_PROXY: 'http://p:1' } }), 'http://p:1')
  assert.equal(detectProxy({ env: { http_proxy: 'p:2' } }), 'http://p:2')
})

test('detectProxy win32 读注册表 WinINET', () => {
  const on = 'ProxyEnable    REG_DWORD    0x1\nProxyServer    REG_SZ    10.0.0.1:8080\n'
  assert.equal(detectProxy({ platform: 'win32', env: {}, run: () => ({ stdout: on }) }), 'http://10.0.0.1:8080')
  const off = 'ProxyEnable    REG_DWORD    0x0\nProxyServer    REG_SZ    10.0.0.1:8080\n'
  assert.equal(detectProxy({ platform: 'win32', env: {}, run: () => ({ stdout: off }) }), null)
})

test('detectProxy darwin 读 scutil', () => {
  const out = 'HTTPEnable : 1\nHTTPProxy : 192.168.1.5\nHTTPPort : 3128\n'
  assert.equal(detectProxy({ platform: 'darwin', env: {}, run: () => ({ stdout: out }) }), 'http://192.168.1.5:3128')
  assert.equal(detectProxy({ platform: 'darwin', env: {}, run: () => ({ stdout: 'HTTPEnable : 0\n' }) }), null)
})

test('selectFastest 取吞吐最高者，平局按候选顺序', async () => {
  const probe = (url) => Promise.resolve(url.includes('slow') ? 100 : url.includes('mid') ? 200 : 300)
  const win = await selectFastest(['slow', 'fast', 'mid'], { probe })
  assert.equal(win.url, 'fast')
  const tie = await selectFastest(['first', 'second'], { probe: () => Promise.resolve(5) })
  assert.equal(tie.url, 'first')
  const dead = await selectFastest(['a', 'b'], { probe: () => Promise.resolve(null) })
  assert.equal(dead, null)
})

test('selectFastest 有代理时 direct/proxy 都探并返回胜者 via', async () => {
  const seen = []
  const probe = (url, opts) => {
    seen.push(`${url}@${opts.proxy ? 'proxy' : 'direct'}`)
    return Promise.resolve(opts.proxy ? (url === 'a' ? 5 : 1) : (url === 'b' ? 3 : 1))
  }
  const win = await selectFastest(['a', 'b'], { proxy: 'http://p:1', probe })
  assert.equal(win.url, 'a')
  assert.equal(win.via, 'proxy')
  assert.deepEqual(seen.sort(), ['a@direct', 'a@proxy', 'b@direct', 'b@proxy'])
})

test('selectFastest 对象候选取 label 与 url', async () => {
  const win = await selectFastest(
    [{ url: 'https://a/', label: 'A' }, { url: 'https://b/', label: 'B' }],
    { probe: (url) => Promise.resolve(url.endsWith('b/') ? 9 : 1) },
  )
  assert.equal(win.url, 'https://b/')
  assert.equal(win.label, 'B')
})

test('selectFastest 把测速窗口常量透传给 probe', async () => {
  const seen = []
  await selectFastest(['a'], { probe: (url, opts) => { seen.push(opts); return Promise.resolve(1) } })
  assert.equal(seen[0].budgetMs, PROBE_BUDGET_MS)
  assert.equal(seen[0].maxBytes, PROBE_MAX_BYTES)
})

test('线路缓存 7 天内往返命中', () => {
  const dir = mkdtempSync(join(tmpdir(), 'netlines-'))
  try {
    assert.equal(readLineCache(dir, 'pip'), null)
    writeLineCache(dir, {
      pip: { url: 'https://mirrors.aliyun.com/pypi/simple', via: 'proxy' },
      embed: { url: 'https://x/', via: 'direct' },
    })
    assert.deepEqual(readLineCache(dir, 'pip'), { url: 'https://mirrors.aliyun.com/pypi/simple', via: 'proxy' })
    assert.deepEqual(readLineCache(dir, 'embed'), { url: 'https://x/', via: 'direct' })
    assert.equal(readLineCache(dir, 'missing'), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
