/**
 * 下载线路选择 + 代理自动检测（纯 Node，无第三方依赖）。
 *
 * 背景（2026-12-23 需求）：下载环境要能自动检测系统代理，并在多条镜像线路里
 * 挑实测更快的一条——固定写死 mirrors.aliyun / python.org 在国内或代理环境下
 * 未必最优。
 *
 * 组成：
 *  - detectProxy()：环境变量 HTTP_PROXY/HTTPS_PROXY → Windows 注册表 WinINET →
 *    mac `scutil --proxy` → 无。返回 http(s) 代理 URL 或 null。
 *  - probeLine(url, {proxy, budgetMs, maxBytes})：CONNECT 隧道 / 直连建立 TLS，
 *    手写 HTTP/1.1 GET，流式读至 maxBytes 或 budgetMs 截止，返回 bytes/sec。
 *    默认窗口 PROBE_BUDGET_MS（≈20s）/ PROBE_MAX_BYTES（16MB）：慢线跑满窗口、
 *    快线读满采样即止——测速更稳又不空耗带宽。
 *  - selectFastest(candidates, opts)：并发探测全部候选，取吞吐最高者（平局按候选顺序）；
 *    全部失败返回 null（调用方回退候选表第一项）。
 *  - 选择结果缓存到 <runtimeRoot>/.cache/net-lines.json（TTL 7 天），重复安装不重复探测。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { connect as netConnect, isIP as netIsIP } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

/** 线路测速窗口：每候选并发探测至多该时长（≈20s），覆盖 TCP 慢启动与镜像限速波动。 */
export const PROBE_BUDGET_MS = 20_000
/** 单线路采样上限：快线读满即止不空耗窗口，慢线跑满整个测速窗口。 */
export const PROBE_MAX_BYTES = 16 * 1024 * 1024

/** 环境变量优先；win32 读注册表 WinINET；mac 读 scutil。解析失败/未启用 → null。 */
export function detectProxy({ platform = process.platform, env = process.env, run = spawnSync } = {}) {
  const fromEnv = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy
  if (fromEnv) return normalizeProxy(fromEnv)
  if (platform === 'win32') {
    try {
      const out = run('reg', [
        'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      ], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).stdout || ''
      const enable = /ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i.exec(out)
      const server = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(out)
      if (enable && server) {
        const on = parseInt(enable[1], 16) !== 0 || /^\d+$/.test(enable[1]) && Number(enable[1]) !== 0
        if (on) return normalizeProxy(server[1].trim())
      }
    } catch { /* reg 不可用按无代理 */ }
    return null
  }
  if (platform === 'darwin') {
    try {
      const out = run('scutil', ['--proxy'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).stdout || ''
      const on = /HTTPEnable\s*:\s*1/.test(out) || /HTTPSEnable\s*:\s*1/.test(out)
      const server = /HTTP(?:S)?(?:Proxy|Server)\s*:\s*(.+)/i.exec(out)
      const port = /HTTP(?:S)?Port\s*:\s*(\d+)/i.exec(out)
      if (on && server && port) return normalizeProxy(`${server[1].trim()}:${port[1].trim()}`)
    } catch { /* scutil 不可用按无代理 */ }
  }
  return null
}

/** 把 `host:port` / `http://host:port` 统一成 http://host:port（代理本身只可能是 http）。 */
export function normalizeProxy(raw) {
  const text = String(raw).trim()
  if (!text) return null
  if (/^https?:\/\//i.test(text)) return text.replace(/\/+$/, '')
  return `http://${text}`
}

function once(event, emitter) {
  return new Promise((resolve, reject) => {
    emitter.once(event, resolve)
    emitter.once('error', reject)
  })
}

/** 建立到 target 的字节流：proxy 非空走 CONNECT 隧道 + TLS；否则直连 TLS。 */
async function openSocket(target, proxy) {
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
  // TLS servername 不接受 IP（ERR_INVALID_ARG_VALUE）：IP 主机（本地测试/内网直连）省略 servername。
  const servername = netIsIP(target.hostname) ? undefined : target.hostname
  if (!proxy) return tlsConnect({ host: target.hostname, port, servername })
  const p = new URL(proxy)
  const sock = netConnect({ host: p.hostname, port: Number(p.port || 80) })
  await once('connect', sock)
  sock.write(`CONNECT ${target.hostname}:${port} HTTP/1.1\r\nHost: ${target.hostname}:${port}\r\n\r\n`)
  const head = await readHead(sock)
  if (!/^HTTP\/1\.[01] 200/.test(head.raw)) { sock.destroy(); throw new Error(`proxy CONNECT failed: ${head.raw.split('\r\n')[0]}`) }
  sock.resume()
  const tls = tlsConnect({ socket: sock, servername: target.hostname })
  await once('secureConnect', tls)
  return tls
}

/** 从 socket 读到 \r\n\r\n 为止；解析后立刻 pause，剩余字节放入 rest 由调用方 unshift 回读流。 */
function readHead(sock) {
  return new Promise((resolve, reject) => {
    let buf = ''
    const cap = (chunk) => {
      buf += chunk.toString('latin1')
      const idx = buf.indexOf('\r\n\r\n')
      if (idx >= 0) {
        sock.removeListener('data', cap)
        sock.pause()
        resolve({ raw: buf.slice(0, idx), rest: buf.slice(idx + 4) })
      }
    }
    sock.on('data', cap)
    sock.once('error', reject)
    // 只连不答的静默线（TLS 通但服务端不发头）靠 close 收敛，否则 abort/budget 都砍不动。
    sock.once('close', () => reject(new Error('connection closed before response headers')))
  })
}

/**
 * 单跳手写 HTTP/1.1 GET（identity）：返回 { status, headers, socket, done, total, bytesPerSec, redirect }。
 * wait=true 时等流结束（destroy / 预算到 / maxBytes 满 / close）再返回——probe 用；
 * wait=false（下载用）立即返回，调用方 pipe socket 消费流。
 */
async function singleGet(url, { proxy = null, maxBytes = Infinity, budgetMs = 6000, signal, onProgress, wait = false } = {}) {
  const target = new URL(url)
  const socket = await openSocket(target, proxy)
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
  socket.write([
    `GET ${target.pathname}${target.search} HTTP/1.1`,
    `Host: ${target.host}`,
    'User-Agent: ' + UA,
    'Accept-Encoding: identity',
    'Connection: close',
    '', '',
  ].join('\r\n'))
  // abort 与预算监听挂在 readHead 之前：静默线（连上但不发响应头）也要能被砍断。
  const onAbort = () => socket.destroy()
  if (signal) {
    if (signal.aborted) socket.destroy()
    else signal.addEventListener('abort', onAbort, { once: true })
    // socket 关闭即摘掉监听：生命周期 signal 长驻，不摘会随每次下载累积。
    socket.once('close', () => signal.removeEventListener('abort', onAbort))
  }
  const budgetTimer = budgetMs < Infinity ? setTimeout(() => socket.destroy(), budgetMs) : null
  const head = await readHead(socket)
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head.raw)?.[1] ?? 0)
  const headers = {}
  for (const line of head.raw.split('\r\n').slice(1)) {
    const idx = line.indexOf(':')
    if (idx > 0) headers[line.slice(0, idx).toLowerCase()] = line.slice(idx + 1).trim()
  }
  const total = Number(headers['content-length'] ?? 0)
  const started = Date.now()
  // readHead 已 pause；响应头同包带出的 body 字节先 unshift 回流，随后统一按 data 事件计数，
  // 否则会丢失 head.rest（实测大文件下载少 109 字节导致模型完整性校验失败）。
  if (head.rest.length > 0) socket.unshift(Buffer.from(head.rest, 'latin1'))
  let done = 0
  let settledFlag = false
  let settledResolve
  const settled = new Promise((r) => { settledResolve = r })
  const result = { status, headers, socket, done, total, bytesPerSec: 0, finished: false, redirect: null }
  const finish = () => {
    if (settledFlag) return
    settledFlag = true
    const secs = Math.max(0.001, (Date.now() - started) / 1000)
    result.bytesPerSec = done / secs
    result.finished = true
    settledResolve()
  }
  if (status >= 300 && status < 400 && headers.location) {
    if (budgetTimer) clearTimeout(budgetTimer)
    finish()
    socket.destroy()
    return { ...result, redirect: new URL(headers.location, url).href }
  }
  const timer = budgetTimer
  socket.on('data', (chunk) => {
    done += chunk.length
    result.done = done
    if (onProgress) onProgress(done, total)
    if (done >= maxBytes) { socket.destroy(); finish() }
  })
  socket.on('close', () => { if (timer) clearTimeout(timer); finish() })
  socket.on('error', () => { if (timer) clearTimeout(timer); finish() })
  // wait=false（下载）由调用方 pipe 驱动恢复流动；只有探测路径在此主动 resume。
  if (wait) {
    socket.resume()
    await settled
  }
  return result
}

/**
 * 手写 HTTP/1.1 GET（identity），流式回调；内部跟随 3xx（最多 follow 次）。
 * probe 模式：读满 maxBytes 或到 budgetMs 即 destroy，只算吞吐。
 */
export async function httpGet(url, { proxy = null, maxBytes = Infinity, budgetMs = 6000, signal, onProgress, follow = 5, wait = false } = {}) {
  let current = url
  for (let hop = 0; hop <= follow; hop += 1) {
    const r = await singleGet(current, { proxy, maxBytes, budgetMs, signal, onProgress, wait })
    if (r.status >= 300 && r.status < 400 && r.headers.location) {
      r.socket.destroy()
      current = new URL(r.headers.location, current).href
      continue
    }
    return r
  }
  throw new Error('too many redirects')
}

/** 单线路探测：返回 bytes/sec（失败 null）。默认 PROBE_MAX_BYTES / PROBE_BUDGET_MS 窗口。 */
export async function probeLine(url, { proxy = null, budgetMs = PROBE_BUDGET_MS, maxBytes = PROBE_MAX_BYTES } = {}) {
  try {
    const r = await httpGet(url, { proxy, budgetMs, maxBytes, wait: true })
    if (r.status !== 200 || r.bytesPerSec <= 0) return null
    return r.bytesPerSec
  } catch { return null }
}

/**
 * 并发探测候选表，取吞吐最高者。平局按候选顺序（先列的优先）。
 * proxy 非空时每条候选同时探 direct 与 proxy 两种走法，返回胜者的 via。
 * 返回 { url, label, via, bytesPerSec } 或 null（全灭）。
 */
export async function selectFastest(candidates, { proxy = null, budgetMs = PROBE_BUDGET_MS, maxBytes = PROBE_MAX_BYTES, probe = probeLine } = {}) {
  const variants = []
  for (const c of candidates) {
    const url = typeof c === 'string' ? c : c.url
    const label = typeof c === 'string' ? c : (c.label || c.url)
    variants.push({ url, label, via: 'direct' })
    if (proxy) variants.push({ url, label, via: 'proxy' })
  }
  const scored = await Promise.all(variants.map(async (v) => ({
    url: v.url,
    label: v.label,
    via: v.via,
    bps: await probe(v.url, { proxy: v.via === 'proxy' ? proxy : null, budgetMs, maxBytes }),
  })))
  const ok = scored.filter((s) => s.bps !== null)
  if (!ok.length) return null
  ok.sort((a, b) => b.bps - a.bps)
  return { url: ok[0].url, label: ok[0].label, via: ok[0].via, bytesPerSec: ok[0].bps }
}

/** 线路选择缓存：<runtimeRoot>/.cache/net-lines.json，TTL 默认 7 天。返回 { url, via } 或 null。 */
export function readLineCache(runtimeRoot, key, ttlMs = 7 * 24 * 3600 * 1000) {
  try {
    const file = join(runtimeRoot, '.cache', 'net-lines.json')
    if (!existsSync(file)) return null
    const data = JSON.parse(readFileSync(file, 'utf8'))
    const hit = data[key]
    if (hit && hit.url && Date.now() - hit.at < ttlMs) return { url: hit.url, via: hit.via || 'direct' }
  } catch { /* 缓存坏 → 重探 */ }
  return null
}

export function writeLineCache(runtimeRoot, entries) {
  try {
    const file = join(runtimeRoot, '.cache', 'net-lines.json')
    mkdirSync(join(runtimeRoot, '.cache'), { recursive: true })
    let data = {}
    try { data = JSON.parse(readFileSync(file, 'utf8')) } catch { /* 新建 */ }
    for (const [key, hit] of Object.entries(entries)) {
      const url = typeof hit === 'string' ? hit : hit.url
      const via = typeof hit === 'string' ? 'direct' : (hit.via || 'direct')
      data[key] = { url, via, at: Date.now() }
    }
    writeFileSync(file, JSON.stringify(data, null, 2))
  } catch { /* 缓存写失败不影响主流程 */ }
}
