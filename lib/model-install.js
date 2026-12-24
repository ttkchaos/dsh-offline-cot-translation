/**
 * 模型获取的纯 Node 实现：HTTPS 下载 + zip 解包安装，不经过 PowerShell / 不经过 Python 脚本。
 *
 * 背景（2026-12-22 实测）：modelscope 对 .NET 默认 User-Agent 返回 403，浏览器 UA 才放行；
 * 而 PS 5.1 的 here-string / 引号 / 行尾（LF vs CRLF） quirks 反复把安装脚本弄坏。
 * 下载与解包改在本模块用 node:https + node:zlib 完成；Python 只保留它必须负责的两件事：
 * 依赖安装与翻译 worker 本身（由 index.js 直接 spawn，不经 shell）。
 *
 * 运行时（2026-12-23 起）：Windows 主路径用**自带 embeddable Python**（runtime\python-embed\，
 * 首次安装时下载 zip + 解包 + 补 ._pth + 引导 pip + 装最小依赖），不再依赖系统 python，
 * 也不再用 venv；mac / Linux 回退路径仍走系统 python venv（scripts/setup-argos.sh）。
 *
 * .argosmodel 本质是 zip：argostranslate 的 install_from_path 也只是解压到
 * settings.package_data_dir（见 site-packages/argostranslate/package.py），
 * 因此 Node 侧最小 zip 读取器（store / deflate）即可等价完成「安装模型」。
 */
import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { detectProxy, selectFastest, readLineCache, writeLineCache, httpGet } from './net-lines.js'

export const MODEL_URL = 'https://modelscope.cn/models/wer277/translate/resolve/master/translate-en_zh-1_9.argosmodel'
export const MODEL_CACHE_NAME = 'translate-en_zh-1_9.argosmodel'
export const PIP_MIRROR = 'https://mirrors.aliyun.com/pypi/simple'
/** 与 scripts/setup-argos.ps1 的 $deps 保持一致（手动回退路径共用同一套包）。 */
export const ARGOS_DEPS = [
  // sacremoses 钉 <0.2：argostranslate 1.11 的元数据要求 sacremoses<0.2,>=0.0.53。
  // minisbd/stanza 由 worker.py 注入空 stub（sbd.py 模块级硬导入但不使用），不再安装 AGPL/重型依赖。
  'argostranslate==1.11.0', 'ctranslate2', 'sentencepiece', 'sacremoses==0.1.1', 'packaging',
]

/** 自带 embeddable 运行时（Windows 主路径）：zip 缓存名与引导脚本缓存名。 */
export const EMBED_PY_VERSION = '3.12.10'
export const EMBED_ZIP_NAME = `python-${EMBED_PY_VERSION}-embed-amd64.zip`
export const EMBED_ZIP_URL = `https://www.python.org/ftp/python/${EMBED_PY_VERSION}/${EMBED_ZIP_NAME}`
export const GET_PIP_URL = 'https://bootstrap.pypa.io/get-pip.py'

/** 线路候选表（镜像直连优先：CN 镜像在前、官方源殿后作回退默认）。 */
export const EMBED_ZIP_CANDIDATES = [
  `https://mirrors.huaweicloud.com/python/${EMBED_PY_VERSION}/${EMBED_ZIP_NAME}`,
  `https://cdn.npmmirror.com/binaries/python/${EMBED_PY_VERSION}/${EMBED_ZIP_NAME}`,
  EMBED_ZIP_URL,
]
export const PIP_INDEX_CANDIDATES = [
  PIP_MIRROR,
  'https://pypi.tuna.tsinghua.edu.cn/simple',
  'https://mirrors.cloud.tencent.com/pypi/simple',
  'https://pypi.org/simple',
]
export const MODEL_CANDIDATES = [
  MODEL_URL,
  'https://hf-mirror.com/wer277/translate/resolve/main/translate-en_zh-1_9.argosmodel',
]

/** venv 位置与解释器路径（与 ps1 / lib/argos.js 约定一致）。 */
export function argosVenvPaths(runtimeRoot) {
  const dir = join(runtimeRoot, '.venv-argos')
  const py = process.platform === 'win32' ? join(dir, 'Scripts', 'python.exe') : join(dir, 'bin', 'python')
  return { dir, py }
}

/** 自带 embed 运行时位置（<runtimeRoot>\python-embed\）与缓存文件位置。 */
export function argosEmbedPaths(runtimeRoot) {
  const dir = join(runtimeRoot, 'python-embed')
  const py = process.platform === 'win32' ? join(dir, 'python.exe') : join(dir, 'bin', 'python3')
  return {
    dir,
    py,
    pth: join(dir, 'python312._pth'),
    zipCache: join(runtimeRoot, '.cache', EMBED_ZIP_NAME),
    getPip: join(runtimeRoot, '.cache', 'get-pip.py'),
  }
}

/** embed 的 ._pth 默认不含 site；补 `import site` 与 `Lib\site-packages` 才能用 site-packages。 */
export function patchEmbedPth(pthPath) {
  let lines
  try { lines = readFileSync(pthPath, 'utf8').split(/\r?\n/) } catch { lines = [] }
  if (!lines.includes('import site')) lines.push('import site')
  if (!lines.includes('Lib\\site-packages')) lines.push('Lib\\site-packages')
  writeFileSync(pthPath, `${lines.join('\n')}\n`)
}

/**
 * 线路选择（带 7 天缓存）：缓存命中且代理前提仍成立 → 直接复用；
 * 否则并发实测各线路（≈20s 窗口）选最快。
 * 返回 { url, via }（via = 'direct' | 'proxy'）。全灭时回退 candidates[0]/fallback。
 */
export async function pickDownloadLine({ runtimeRoot, key, candidates, fallback, proxy = null, onStatus = () => {} }) {
  const cached = readLineCache(runtimeRoot, key)
  if (cached && candidates.includes(cached.url) && (cached.via !== 'proxy' || proxy)) return cached
  onStatus('speed-testing download lines (≈20s)…', 0)
  let sel = null
  try { sel = await selectFastest(candidates, { proxy }) } catch { /* 探测全灭按回退 */ }
  const hit = sel ? { url: sel.url, via: sel.via } : { url: fallback, via: 'direct' }
  writeLineCache(runtimeRoot, { [key]: hit })
  return hit
}

/** 下载进度百分比（0-99；total 未知按 0）。所有下载进度展示共用此口径。 */
export function downloadPct(done, total) {
  return total > 0 ? Math.min(99, Math.round((done * 100) / total)) : 0
}

/** 下载进度回调按百分比跳变节流（下载器按数据块回调，逐块刷新状态过密）。 */
export function withPctProgress(onStatus, label) {
  let lastPct = -1
  return (done, total) => {
    const pct = downloadPct(done, total)
    if (pct === lastPct) return
    lastPct = pct
    onStatus(`${label} ${pct}%`, pct)
  }
}

/** 慢线判定阈值（字节/秒）：首试速率 ≥ 此值 → 直接用该线（跳过 20s 测速）；低于 → 测速换线。 */
export const SLOW_LINE_BPS = 2 * 1024 * 1024
/** 慢线观察窗口（毫秒）：窗口末按已收字节测速判定；窗口内跑完的小文件恒快。 */
export const SLOW_CHECK_MS = 4000

/**
 * 线路测速 + 下载一步到位（慢线首试）：
 * 镜像直连优先首试（7 天缓存命中优先，否则 candidates[0]，调用方把 CN 镜像列在前）并在
 * SLOW_CHECK_MS 窗口测速——速率 ≥ SLOW_LINE_BPS → 继续用完并写线路缓存（全程跳过 20s 测速）；
 * 低于阈值（或窗口内零字节）或首试硬失败 → 中止该次下载，读本地代理 selectFastest 测速选最快线路后重下。
 * @param options.download/select/cacheRead/cacheWrite - 单测注入点（默认真实现）
 */
export async function downloadViaLine({
  runtimeRoot, key, candidates, fallback, dest, signal, proxy = null, onStatus = () => {}, onProgress,
  slowBps = SLOW_LINE_BPS, slowCheckMs = SLOW_CHECK_MS,
  download = downloadModel, select = selectFastest, cacheRead = readLineCache, cacheWrite = writeLineCache,
}) {
  const cached = cacheRead(runtimeRoot, key)
  const first = cached && candidates.includes(cached.url) && (cached.via !== 'proxy' || proxy)
    ? cached
    : { url: candidates[0] ?? fallback, via: 'direct' }
  let slow = false
  let firstError = null
  try {
    slow = await downloadWithSlowCheck(download, {
      url: first.url, dest, signal, proxy: first.via === 'proxy' ? proxy : null, onProgress, slowBps, slowCheckMs,
    })
  } catch (error) { firstError = error } // 首试硬失败（DNS/拒连/重定向死线）同样换线，不直接报错
  if (!slow && !firstError) { cacheWrite(runtimeRoot, { [key]: first }); return }
  onStatus(firstError ? 'first line failed, speed-testing lines (≈20s)…' : 'first line slow, speed-testing lines (≈20s)…', 0)
  let sel = null
  try { sel = await select(candidates, { proxy }) } catch { /* 测速全灭按回退 */ }
  const hit = sel ? { url: sel.url, via: sel.via } : { url: fallback, via: 'direct' }
  cacheWrite(runtimeRoot, { [key]: hit })
  return download({ url: hit.url, dest, signal, proxy: hit.via === 'proxy' ? proxy : null, onProgress })
}

/**
 * 试下载一次并在观察窗口判定慢线：返回 true = 判定慢（调用方换线重下）；false = 正常下完。
 * 窗口末速率 = 已收字节 / 窗口秒数；低于 slowBps（含窗口内零字节的停滞）→ abort 上报慢。
 * 外部 signal 中止（生命周期 dispose）与慢线中止共用本地 AbortController 转发。
 */
async function downloadWithSlowCheck(download, { url, dest, signal, proxy, onProgress, slowBps, slowCheckMs }) {
  let slow = false
  let done = 0
  const t0 = Date.now()
  const abortSlow = new AbortController()
  const onAbort = () => abortSlow.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    if (!slow && done / Math.max(0.001, (Date.now() - t0) / 1000) < slowBps) { slow = true; abortSlow.abort() }
  }, slowCheckMs)
  timer.unref?.()
  try {
    await download({ url, dest, signal: abortSlow.signal, proxy, onProgress: (d, total) => { done = d; onProgress?.(d, total) } })
    return false
  } catch (error) {
    if (slow) return true
    throw error
  } finally {
    clearTimeout(timer)
    // 摘掉生命周期 signal 上的监听：每次下载都挂一个会随会话累积。
    signal?.removeEventListener('abort', onAbort)
  }
}

/** 清洗子进程输出行：去 ANSI 色码与首尾空白（安装脚本 / 子进程状态行共用口径）。 */
export function cleanOutputLine(line) {
  return String(line).replace(/\x1b\[[0-9;]*m/g, '').trim()
}

/** 警告行过滤口径（ps1 Write-Warning / Python *Warning: / 警告 / 警示）：不进状态文字与错误尾巴。 */
export const WARNING_LINE_RE = /^\s*(?:警告|警示|(?:[A-Za-z_]+)?warning)\s*[:：]/i

/** 原生子进程（不经 shell）：非 0 退出 reject，stderr 尾巴进错误信息。
 *  tailLine（cleanedLine）=> 保留：提供时按行取尾（去 ANSI、tailLine 过滤、保留最后一条保留行）；
 *  缺省为原始尾巴（拼接保留末 2000 字符）。 */
export function runChild(exe, args, { signal, env, tailLine = null } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try { child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env }) }
    catch (error) { reject(error); return }
    let tail = ''
    const cap = tailLine
      ? (chunk) => {
          for (const line of String(chunk).split(/\r?\n/)) {
            const cleaned = cleanOutputLine(line)
            if (cleaned && tailLine(cleaned)) tail = cleaned.slice(-200)
          }
        }
      : (chunk) => { tail = (tail + String(chunk)).slice(-2000) }
    child.stdout.on('data', cap)
    child.stderr.on('data', cap)
    const onAbort = () => { try { child.kill() } catch { /* 已退出 */ } }
    signal?.addEventListener('abort', onAbort, { once: true })
    // 结束即摘掉 abort 监听：生命周期 signal 长驻，不摘会随每次安装累积监听器。
    const settle = (fn, value) => { signal?.removeEventListener('abort', onAbort); fn(value) }
    child.on('error', (error) => settle(reject, error))
    child.on('close', (code) => (code === 0
      ? settle(resolve)
      : settle(reject, new Error(`${exe} exit ${code}: ${tail.trim().slice(-200)}`))))
  })
}

/**
 * 确保自带 embed 运行时可用（Windows 主路径）：已就绪直接返回；否则下载 zip（缓存）→
 * 解包 → 补 ._pth → 引导 pip（缓存 get-pip.py）→ 装最小依赖。onStatus(text, pct) 报进度。
 * 返回解释器路径；任一步失败 reject（调用方写 failed 状态与手动提示）。
 */
export async function ensureEmbedRuntime({ runtimeRoot, signal, onStatus = () => {} }) {
  const paths = argosEmbedPaths(runtimeRoot)
  if (existsSync(paths.py)) {
    try {
      await runChild(paths.py, ['-m', 'pip', '--version'], { signal })
      return paths.py
    } catch {
      rmSync(paths.dir, { recursive: true, force: true }) // 残废运行时 → 重建
    }
  }
  // 代理自动检测一次；线路测速结果缓存 .cache/net-lines.json（7 天内不重探）。
  const proxy = detectProxy()
  onStatus('downloading runtime…', 0)
  mkdirSync(dirname(paths.zipCache), { recursive: true })
  if (!existsSync(paths.zipCache)) {
    await downloadViaLine({
      runtimeRoot, key: 'embed', candidates: EMBED_ZIP_CANDIDATES, fallback: EMBED_ZIP_URL,
      dest: paths.zipCache, signal, proxy, onStatus,
      onProgress: withPctProgress(onStatus, 'downloading runtime…'),
    })
  }
  if (!existsSync(paths.py)) {
    mkdirSync(paths.dir, { recursive: true })
    extractArgosModel(paths.zipCache, paths.dir)
  }
  patchEmbedPth(paths.pth)
  onStatus('bootstrapping pip…', 0)
  if (!existsSync(paths.getPip)) await downloadModel({ url: GET_PIP_URL, dest: paths.getPip, signal, proxy })
  await runChild(paths.py, [paths.getPip, '--no-warn-script-location'], { signal })
  onStatus('installing deps…', 0)
  const pipHit = await pickDownloadLine({ runtimeRoot, key: 'pip', candidates: PIP_INDEX_CANDIDATES, fallback: PIP_MIRROR, proxy, onStatus })
  await runChild(paths.py, ['-m', 'pip', 'install', '--disable-pip-version-check', '-q',
    ...ARGOS_DEPS, '-i', pipHit.url], { signal, env: pipHit.via === 'proxy' && proxy ? { ...process.env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy } : undefined })
  return paths.py
}

function runPython(py, code) {
  return new Promise((resolve, reject) => {
    const child = spawn(py, ['-c', code], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => { out += String(c) })
    child.stderr.on('data', (c) => { err += String(c) })
    child.on('error', reject)
    child.on('close', (code) => code === 0 ? resolve(out.trim()) : reject(new Error(`python exit ${code}: ${err.trim().slice(-200)}`)))
  })
}

/** argos en→zh 翻译包是否已安装；注入 stanza 空 stub 绕开 argostranslate.package 导入链上的硬导入。 */
export async function probeModelInstalled(py) {
  const code = [
    'import sys, types',
    "sys.modules.setdefault('stanza', types.ModuleType('stanza'))",
    'import argostranslate.package as p',
    "print(any(k.type == 'translate' and k.from_code == 'en' and k.to_code == 'zh' for k in p.get_installed_packages()))",
  ].join('\n')
  return (await runPython(py, code)) === 'True'
}

/** argostranslate 的包数据目录（模型解包目标）；settings 模块导入不碰 stanza，安全。 */
export async function resolvePackageDataDir(py) {
  const code = 'from argostranslate import settings\nprint(settings.package_data_dir)'
  return (await runPython(py, code))
}

/** argos 包目录的常见回退位置（拿不到 python 时仍能删模型）：<home>/.local/share 与 Windows LOCALAPPDATA。 */
export function argosPackageDirFallbacks({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const dirs = [join(home, '.local', 'share', 'argos-translate', 'packages')]
  if (platform === 'win32' && env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, 'argos-translate', 'packages'))
  return dirs
}

/**
 * 在一个 argos 包目录里按 metadata.json 的 from_code/to_code 精确删包。
 * 只删该语言对（例如 en→zh），不碰其它语言对；目录不存在 / 无 metadata 一律跳过。
 * @returns {string[]} 已删除的包目录
 */
export function removeArgosPackagesIn(dir, { from = 'en', to = 'zh' } = {}) {
  const removed = []
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return removed }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const target = join(dir, entry.name)
    let meta = null
    try { meta = JSON.parse(readFileSync(join(target, 'metadata.json'), 'utf8')) } catch { continue }
    if (!meta || String(meta.from_code ?? '') !== from || String(meta.to_code ?? '') !== to) continue
    if (meta.type && String(meta.type) !== 'translate') continue
    try { rmSync(target, { recursive: true, force: true }); removed.push(target) } catch { /* 文件占用：留给下次 */ }
  }
  return removed
}

/**
 * 删除 argos 整句模型（插件页「删除」）：只删该语言对模型包与它的下载缓存，
 * 不动共享运行时（llama 二进制 / 全部 GGUF / python-embed），也不杀 llama-server。
 * 彻底清空运行时仍走 scripts/uninstall-cleanup.{ps1,sh}。
 * @returns {Promise<string[]>} 已删除的路径
 */
export async function removeArgosModel({ runtimeRoot = '', python = null, from = 'en', to = 'zh', packageDirs = [], fallbackDirs = null } = {}) {
  const removed = []
  const dirs = new Set(packageDirs)
  if (python) {
    try {
      const dir = await resolvePackageDataDir(python)
      if (dir) dirs.add(dir.trim())
    } catch { /* 拿不到 python 时用常见位置 */ }
  }
  for (const dir of fallbackDirs ?? argosPackageDirFallbacks()) dirs.add(dir)
  for (const dir of dirs) {
    if (!dir) continue
    removed.push(...removeArgosPackagesIn(dir, { from, to }))
  }
  if (runtimeRoot) {
    const cached = join(runtimeRoot, '.cache', MODEL_CACHE_NAME)
    if (existsSync(cached)) {
      try { rmSync(cached, { force: true }); removed.push(cached) } catch { /* 占用中：下次再删 */ }
    }
  }
  return removed
}

/**
 * 下载模型到 dest（先写 .part 再改名，避免半截文件被当成缓存）。
 * onProgress(doneBytes, totalBytes) 供状态行显示真实百分比；3xx 跟随重定向（最多 5 次）。
 * proxy 非空时走 CONNECT 隧道（lib/net-lines.js）。
 */
export async function downloadModel({ url = MODEL_URL, dest, signal, onProgress, proxy = null, get = httpGet }) {
  const part = `${dest}.part`
  mkdirSync(dirname(dest), { recursive: true })
  const out = createWriteStream(part)
  // 重定向由 httpGet 内部跟随；这里只消费最终 200 的 body。
  const r = await get(url, { proxy, signal, budgetMs: Infinity, onProgress })
  if (r.status !== 200) {
    r.socket.destroy()
    out.destroy()
    throw new Error(`HTTP ${r.status} from ${url}`)
  }
  // 等 writeStream finish（数据全部刷盘）再校验，避免只等 socket close 时漏最后几块。
  // socket 中途被 destroy（慢线 abort）时 pipe 不会自动 end dest：close 兜底 end()，
  // 让 Promise 收敛到 finish → 由完整性校验判 incomplete，而不是挂死等 flush。
  await new Promise((resolve, reject) => {
    out.on('error', reject)
    r.socket.on('error', reject)
    r.socket.on('close', () => { if (!out.writableEnded) out.end() })
    out.on('finish', resolve)
    r.socket.pipe(out)
  })
  // 完整性校验：Content-Length 已知时落盘字节必须一致（半截下载不能当缓存/模型用）。
  const written = statSync(part).size
  if (written === 0 || (r.total > 0 && written !== r.total)) {
    try { rmSync(part, { force: true }) } catch { /* 清理失败下次覆盖 */ }
    throw new Error(written === 0
      ? `empty response body from ${url}`
      : `incomplete download: got ${written}/${r.total} bytes from ${url}`)
  }
  renameSync(part, dest)
  return dest
}

/** 最小 zip 读取：只支持 store(0) / deflate(8)，拒绝路径穿越；等价 argostranslate 的 extractall。 */
export function extractArgosModel(zipPath, destDir) {
  const buf = readFileSync(zipPath)
  const eocd = findEndOfCentralDirectory(buf)
  const entryCount = buf.readUInt16LE(eocd + 10)
  let offset = buf.readUInt32LE(eocd + 16)
  for (let i = 0; i < entryCount; i += 1) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw new Error('bad central directory entry')
    const method = buf.readUInt16LE(offset + 10)
    const csize = buf.readUInt32LE(offset + 20)
    const nlen = buf.readUInt16LE(offset + 28)
    const elen = buf.readUInt16LE(offset + 30)
    const clen = buf.readUInt16LE(offset + 32)
    const localOffset = buf.readUInt32LE(offset + 42)
    const name = buf.toString('utf8', offset + 46, offset + 46 + nlen)
    offset += 46 + nlen + elen + clen
    const safe = sanitizeEntryName(name)
    if (safe === null) continue // 目录项（以 / 结尾）跳过
    const target = join(destDir, safe)
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('bad local header')
    const lnlen = buf.readUInt16LE(localOffset + 26)
    const lelen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lnlen + lelen
    const raw = buf.subarray(dataStart, dataStart + csize)
    mkdirSync(dirname(target), { recursive: true })
    if (method === 0) writeFileSync(target, raw)
    else if (method === 8) writeFileSync(target, inflateRawSync(raw))
    else throw new Error(`unsupported zip compression method ${method} for ${name}`)
  }
  return destDir
}

/** 通用 zip 解包（原为 argos 模型包专用，后复用于 embed 运行时与 llama.cpp 二进制）；保留旧名做兼容别名。 */
export const extractZip = extractArgosModel

function findEndOfCentralDirectory(buf) {
  const min = Math.max(0, buf.length - 66_000)
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i
  }
  throw new Error('not a zip archive (no EOCD)')
}

/** 去掉 zip 内的路径穿越风险；目录项返回 null。 */
export function sanitizeEntryName(name) {
  const normalized = name.replace(/\\/g, '/')
  if (normalized.endsWith('/')) return null
  const parts = normalized.split('/')
  if (parts.some((p) => p === '..' || p === '')) throw new Error(`unsafe zip entry: ${name}`)
  if (/^[a-zA-Z]:/.test(parts[0] ?? '')) throw new Error(`unsafe zip entry: ${name}`)
  return normalized
}
