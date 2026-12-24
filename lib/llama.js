/**
 * llama.cpp 常驻 worker（Hy-MT3-1.8B GGUF 整句翻译）：Node 侧管理，纯逻辑层。
 *
 * 与 ArgosPool 同接口（ensureReady / translate(lines, { signal, timeoutMs, targetLanguage }) / stop），
 * 入口按统一「整句 worker」契约调用；区别是推理进程为 llama-server（OpenAI 兼容 HTTP，本地回环）。
 *
 * 生命周期：首用拉起（挑空闲端口 → spawn llama-server → 轮询 /health 200）→ 逐行并发
 * POST /v1/chat/completions（提示词由 lib/languages.js 按目标语言构造）→ 空闲回收（下次重拉）。
 * 进程退出 / 启动失败会清掉 ready 并记录 stderr 尾巴，后续请求可重新拉起。
 * 启动清扫：pidFile 记录最近一次 spawn 的 PID——宿主崩溃残留的孤儿在下次拉起/插件启动时先被杀掉。
 */
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { basename, dirname } from 'node:path'
import { buildTranslationPrompt, normalizeLanguageCode } from './languages.js'
import { appendStderrTail, pidAlive, startIdleReaper } from './worker-shared.js'

/** Hy-MT3-1.8B 官方推荐采样参数（模型卡：1.8B/7B 档）。 */
export const LLAMA_SAMPLING = Object.freeze({
  temperature: 0.7,
  top_p: 0.6,
  top_k: 20,
  repetition_penalty: 1.05,
})

// 默认总上下文窗口：llama-server 把 -c 按并行槽均分（每槽 = 总量 ÷ np）；
// 16384 ÷ 4 槽 = 4096/槽，与旧 np=2 / -c 8192 的每槽有效值一致。
// 配合 --kv-unified（统一 KV 池 + 跨槽 prompt 前缀共享）：40 行批 312 ms/行、
// 64.8 tok/s——非统一池同配置只有 525 ms/行（大槽缓冲反而拖慢），统一池把
// 共享前缀的 prefill 只算一次。
export const DEFAULT_CTX_SIZE = 16384
// 并行槽数（行级并发请求数 + 服务端槽数）。i7-13700K（8P+8E，24 线程）实测
// Hy-MT3-1.8B Q4_K_M 40 行批：np=1 743ms/行、np=2 454、np=4 356、np=6 603（回退）。
// np=4 为甜点（≈2.1× np=1、≈1.3× np=2）：单流 decode ~35 tok/s 受内存带宽限制，
// 批处理摊薄权重读取，总吞吐随槽数上升。
export const DEFAULT_PARALLEL = 4
export const DEFAULT_MAX_TOKENS = 2048
export const DEFAULT_TIMEOUT_MS = 120_000
export const DEFAULT_STARTUP_TIMEOUT_MS = 180_000

/** 启发式 token 计数：CJK 每字 ≈ 1 token，其余脚本 ≈ 4 字符/token（喂入预算推导用，不接 tokenizer）。 */
export function estimateTokens(text) {
  const s = String(text ?? '')
  let cjk = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    if ((cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0x4e00 && cp <= 0x9fff)
      || (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0xff00 && cp <= 0xffef)) cjk += 1
  }
  return cjk + Math.ceil((s.length - cjk) / 4)
}

/** chat 模板 + 指令前缀的固定开销（提示词骨架），预算推导时逐行计入。 */
export const PROMPT_OVERHEAD_TOKENS = 48

/**
 * 喂入计划：严格按当前上下文空间推导每槽安全填入量。
 * perSlot = ctxSize ÷ parallel（llama-server 均分语义）；safe = perSlot − headroom。
 * 估算（行 token + 模板开销 + max_tokens 输出上限）≤ safe 的行走并发批；
 * 超预算的行走串行队列——独占统一 KV 池时单序列可用全池，不被每槽切片挤掉前缀。
 * @returns {{ fits: number[], overflow: number[], perSlot: number, safe: number }} 输入下标分组。
 */
export function planFeeds(lines, { ctxSize = DEFAULT_CTX_SIZE, parallel = DEFAULT_PARALLEL, maxTokens = DEFAULT_MAX_TOKENS, headroom = 64 } = {}) {
  const perSlot = Math.max(1, Math.floor(ctxSize / Math.max(1, parallel)))
  const safe = perSlot - headroom
  const fits = []
  const overflow = []
  const list = Array.from(lines ?? [], (line) => String(line ?? ''))
  list.forEach((line, index) => {
    const est = estimateTokens(line) + PROMPT_OVERHEAD_TOKENS
    if (est + maxTokens <= safe) fits.push(index)
    else overflow.push(index)
  })
  return { fits, overflow, perSlot, safe }
}

/** 取一个本地空闲端口（仅绑 127.0.0.1）。 */
export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => resolve(port))
    })
  })
}

/** llama-server 启动参数（参数名与 llama.cpp b13642 及之后版本一致）。 */
export function buildLlamaServerArgs({ model, port, ctxSize = DEFAULT_CTX_SIZE, parallel = DEFAULT_PARALLEL, threads = 0, extraArgs = [], slotSavePath = null }) {
  const args = [
    '-m', model,
    '--host', '127.0.0.1',
    '--port', String(port),
    '-c', String(ctxSize),
    '-np', String(parallel),
    '--jinja',
    '--no-webui',
    // 统一 KV 池：槽间共享一块 KV、按需流动，并启用跨槽 prompt 前缀共享
    //（llama.cpp 日志「prompt sharing between slots … needs --kv-unified」）。
    // 实测 np=4/ctx=16384：64.8 tok/s vs 非统一池 38.5 tok/s。b13642+ 支持。
    '--kv-unified',
  ]
  // 槽位动作端点（POST /slots/{i} {action:"erase"} 等）需要 --slot-save-path 才开启；
  // 目录只作启用开关，不读回槽状态。
  if (slotSavePath) args.push('--slot-save-path', String(slotSavePath))
  if (threads > 0) args.push('-t', String(threads))
  if (Array.isArray(extraArgs) && extraArgs.length > 0) args.push(...extraArgs.map(String))
  return args
}

/** 本地回环 JSON 请求（GET/POST）；支持 abort 与超时，超时/中止会销毁 socket。 */
function requestJson({ port, method = 'GET', path, body, signal, timeoutMs = 0 }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    let settled = false
    let timer = null
    let req = null
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }
    const onAbort = () => {
      try { req?.destroy() } catch { /* 已结束 */ }
      finish(reject, new Error('llama request aborted'))
    }
    try {
      req = httpRequest({
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': payload.length } : {}),
        },
      }, (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => { text += chunk })
        res.on('end', () => {
          let json = null
          try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON 响应交给调用方判错 */ }
          finish(resolve, { status: res.statusCode ?? 0, json, text })
        })
        res.on('error', (err) => finish(reject, err))
      })
      req.on('error', (err) => finish(reject, err))
      if (signal) {
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          try { req.destroy() } catch { /* 已结束 */ }
          finish(reject, new Error(`llama request timeout after ${timeoutMs}ms`))
        }, timeoutMs)
        timer.unref?.()
      }
      if (payload) req.write(payload)
      req.end()
    } catch (err) {
      finish(reject, err)
    }
  })
}

const delay = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.() })
const tailOf = (text) => text.replace(/\s+/g, ' ').trim().slice(-300)

/** 按 pid 查进程名（win: tasklist，mac/linux: ps）；查询失败返回 ''。 */
async function processNameOf(pid) {
  try {
    if (process.platform === 'win32') {
      const stdout = await new Promise((resolve, reject) => {
        execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 4000 }, (err, out) => (err ? reject(err) : resolve(out)))
      })
      const m = /^"([^"]+)"/.exec(stdout.trim())
      return m ? m[1] : ''
    }
    const stdout = await new Promise((resolve, reject) => {
      execFile('ps', ['-o', 'comm=', '-p', String(pid)], { timeout: 4000 }, (err, out) => (err ? reject(err) : resolve(out)))
    })
    return stdout.trim()
  } catch { return '' }
}

/**
 * 启动孤儿清扫：pidFile 记录最近一次 spawn 的 llama-server（{pid, port, model, binary, startedAt}）。
 * Windows 不随父进程杀子进程——宿主崩溃/强杀后会留下孤儿 llama-server（Hy-MT3 约 860MB）；
 * 插件启动与每次拉起前读记录 → 进程仍活且名匹配 → 杀掉并等退出，随后移除记录。
 * 记录已死或名不匹配（pid 被复用）只清记录不杀。
 * @returns 被杀掉的 pid；null = 无记录或无需杀。
 */
export async function sweepStaleLlamaServer(pidFile, { killWaitMs = 3000 } = {}) {
  let info = null
  try { info = JSON.parse(readFileSync(pidFile, 'utf8')) } catch { return null }
  const pid = Number(info?.pid)
  if (!pid || !pidAlive(pid)) { rmSync(pidFile, { force: true }); return null }
  const expect = String(info.binary ?? '').toLowerCase().replace(/\.exe$/, '')
  if (expect) {
    const name = (await processNameOf(pid)).toLowerCase()
    if (name && !name.startsWith(expect)) { rmSync(pidFile, { force: true }); return null }
  }
  try { process.kill(pid) } catch { /* 刚好已退出 */ }
  const deadline = Date.now() + killWaitMs
  while (Date.now() < deadline && pidAlive(pid)) await delay(100)
  rmSync(pidFile, { force: true })
  return pid
}

/**
 * 常驻 llama-server 进程：首用拉起、空闲回收、逐行并发翻译。
 * @param options.spawnImpl - (command, args, opts) => ChildProcess，单测注入假进程
 * @param options.idleMs - 空闲回收阈值；0 = 不回收
 * @param options.timeoutMs - 单行请求超时（毫秒）
 * @param options.startupTimeoutMs - 启动加载模型等待上限（毫秒）
 * @param options.pidFile - PID 记录文件路径（启动孤儿清扫用）；null = 不记录
 */
export class LlamaWorker {
  constructor({
    server,
    model,
    spawnImpl = spawn,
    idleMs = 1_800_000,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
    ctxSize = DEFAULT_CTX_SIZE,
    parallel = DEFAULT_PARALLEL,
    threads = 0,
    maxTokens = DEFAULT_MAX_TOKENS,
    disableThinking = false,
    extraArgs = [],
    slotSavePath = null,
    healthIntervalMs = 250,
    env = null,
    pidFile = null,
  } = {}) {
    this.server = server
    this.model = model
    this.spawnImpl = spawnImpl
    this.idleMs = idleMs
    this.timeoutMs = timeoutMs
    this.startupTimeoutMs = startupTimeoutMs
    this.ctxSize = ctxSize
    this.parallel = Math.max(1, Math.floor(parallel) || 1)
    this.threads = threads
    this.maxTokens = maxTokens
    this.disableThinking = disableThinking
    this.extraArgs = extraArgs
    this.slotSavePath = slotSavePath || null
    this.healthIntervalMs = healthIntervalMs
    this.env = env
    this.pidFile = pidFile || null
    this.child = null
    this.port = 0
    this.ready = null
    this.launchError = null
    this.stderrTail = ''
    this.truncatedLines = 0
    this.lastActivity = Date.now()
    this.reaper = null
    this.stopped = false
    // 内部串行队列（并发 translate 会争用同一批槽位）：见 translate()。
    this._queue = null
  }

  /** @param {AbortSignal} [signal] 调用方取消信号：启动等待期间可中止（不必空等 startupTimeoutMs）。 */
  async ensureReady(signal) {
    if (this.ready) return this.ready
    if (this.stopped) throw new Error('llama worker stopped')
    this.ready = this._launch(signal)
    try {
      await this.ready
    } catch (err) {
      this.ready = null
      this._teardown()
      throw err
    }
    return this.ready
  }

  async _launch(signal) {
    // 启动孤儿清扫：杀掉 PID 记录里的残留 llama-server（宿主崩溃 / 探针中断），先释放内存再拉新的；
    // 记录已死或名不匹配只清记录。
    if (this.pidFile) await sweepStaleLlamaServer(this.pidFile)
    const port = await getFreePort()
    this.port = port
    this.launchError = null
    this.stderrTail = ''
    if (this.slotSavePath) {
      // llama-server 要求 --slot-save-path 指向已存在目录（启动即校验）。
      try { mkdirSync(this.slotSavePath, { recursive: true }) } catch { /* 目录已存在 */ }
    }
    const args = buildLlamaServerArgs({
      model: this.model,
      port,
      ctxSize: this.ctxSize,
      parallel: this.parallel,
      threads: this.threads,
      extraArgs: this.extraArgs,
      slotSavePath: this.slotSavePath,
    })
    const child = this.spawnImpl(this.server, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(this.env ? { env: { ...process.env, ...this.env } } : {}),
    })
    this.child = child
    // PID 记录：下次 _launch / 插件启动据此清扫孤儿（teardown 时移除）。记录失败不影响启动。
    if (this.pidFile && typeof child.pid === 'number') {
      try {
        mkdirSync(dirname(this.pidFile), { recursive: true })
        writeFileSync(this.pidFile, JSON.stringify({
          pid: child.pid, port, model: this.model, binary: basename(this.server), startedAt: Date.now(),
        }))
      } catch { /* 记录失败不影响启动 */ }
    }
    const capture = (chunk) => {
      this.stderrTail = appendStderrTail(this.stderrTail, chunk.toString('utf8'))
    }
    child.stdout?.on('data', capture)
    child.stderr?.on('data', capture)
    child.on('error', (err) => {
      this.launchError = new Error(`llama server spawn failed: ${err.message}`)
    })
    child.on('close', (code) => {
      if (this.child === child) {
        if (this.reaper) clearInterval(this.reaper)
        this.reaper = null
        this.child = null
        this.ready = null
        this.launchError = new Error(`llama server exited (code ${code})${this.stderrTail ? `: ${tailOf(this.stderrTail)}` : ''}`)
      }
    })
    const deadline = Date.now() + this.startupTimeoutMs
    while (true) {
      // 调用方已取消：不必等模型加载完（首次加载 1.35GB 权重可达数十秒）。
      if (signal?.aborted) throw new Error('llama server startup aborted')
      if (this.launchError) throw this.launchError
      if (Date.now() > deadline) {
        throw new Error(`llama server startup timeout after ${this.startupTimeoutMs}ms${this.stderrTail ? `: ${tailOf(this.stderrTail)}` : ''}`)
      }
      try {
        const res = await requestJson({ port, method: 'GET', path: '/health', timeoutMs: 2000 })
        if (res.status === 200) {
          this.lastActivity = Date.now()
          this._startReaper()
          return
        }
      } catch { /* 端口尚未监听：继续轮询 */ }
      await delay(this.healthIntervalMs)
    }
  }

  /**
   * 翻译一批行；返回与输入等长、保序的译文数组。
   * 同一 worker 上的并发调用会争用同一批槽位（喂入后 erase 会打断在途请求），故内部串行排队。
   * targetLanguage 为官方语言码（zh/ja/en…）；不合法时抛错。
   */
  translate(lines, options = {}) {
    const run = () => this._translateSerial(lines, options)
    const prev = this._queue ?? Promise.resolve()
    const next = prev.then(run, run)
    this._queue = next.then(() => {}, () => {})
    return next
  }

  async _translateSerial(lines, { signal, timeoutMs = this.timeoutMs, targetLanguage = 'zh' } = {}) {
    const target = normalizeLanguageCode(targetLanguage)
    if (!target) throw new Error(`unsupported target language: ${String(targetLanguage)}`)
    await this.ensureReady(signal)
    const list = Array.from(lines ?? [], (line) => String(line ?? ''))
    const results = new Array(list.length).fill('')
    this.truncatedLines = 0
    // 安全填入：按当前上下文空间推导每槽预算；超预算行串行独占统一 KV 池，避免每槽切片截断前缀。
    const plan = planFeeds(list, { ctxSize: this.ctxSize, parallel: this.parallel, maxTokens: this.maxTokens })
    // 单个请求失败时中止同批在途请求，避免后台继续耗 CPU。
    const local = new AbortController()
    const combined = signal ? AbortSignal.any([signal, local.signal]) : local.signal
    let done = 0
    let firstError = null
    const runBatch = async (indices, concurrency) => {
      let cursor = 0
      const runOne = async () => {
        while (true) {
          if (firstError) return
          const pos = cursor
          cursor += 1
          if (pos >= indices.length) return
          const index = indices[pos]
          const line = list[index]
          if (line.trim() === '') { results[index] = ''; continue }
          const prompt = buildTranslationPrompt(line, target)
          this.lastActivity = Date.now()
          let res
          try {
            res = await requestJson({
              port: this.port,
              method: 'POST',
              path: '/v1/chat/completions',
              body: {
                messages: [{ role: 'user', content: prompt }],
                temperature: LLAMA_SAMPLING.temperature,
                top_p: LLAMA_SAMPLING.top_p,
                top_k: LLAMA_SAMPLING.top_k,
                repetition_penalty: LLAMA_SAMPLING.repetition_penalty,
                max_tokens: this.maxTokens,
                stream: false,
                // Qwen3 等带思考模式的模型关闭 enable_thinking（Hy-MT3 模板无此变量，不传）。
                ...(this.disableThinking ? { chat_template_kwargs: { enable_thinking: false } } : {}),
              },
              signal: combined,
              timeoutMs,
            })
            if (res.status !== 200) {
              throw new Error(`llama server HTTP ${res.status}: ${tailOf(res.text)}`)
            }
            const content = res.json?.choices?.[0]?.message?.content
            if (typeof content !== 'string') {
              throw new Error(`llama server unexpected response: ${tailOf(res.text)}`)
            }
            results[index] = content.trim()
            // 输出顶到 max_tokens 上限 = 被截断的行（占位符可能丢尾，校验会兜底）。
            if ((res.json?.usage?.completion_tokens ?? 0) >= this.maxTokens) this.truncatedLines += 1
          } catch (err) {
            // 调用方取消：保持取消语义，向上抛（由调用方决定是否提示）。
            if (signal?.aborted) { local.abort(); throw err }
            // 单行失败：不再派新行、中止同批在途请求；本行留空 = 未译，
            // 由管线（重试 / argos 救援 / 回退原文行）接管，不拖垮整块译文。
            firstError = firstError ?? err
            local.abort()
            return
          }
          done += 1
          this.lastActivity = Date.now()
        }
      }
      const workers = Math.min(concurrency, Math.max(1, indices.length))
      await Promise.all(Array.from({ length: workers }, () => runOne()))
    }
    try {
      if (plan.fits.length > 0) await runBatch(plan.fits, this.parallel)
      if (!firstError) await this._clearSlots()
      if (!firstError && plan.overflow.length > 0) await runBatch(plan.overflow, 1)
      if (!firstError) await this._clearSlots()
    } catch (err) {
      local.abort()
      throw err
    }
    // 一行都没成功 = 引擎级失败（进程崩溃 / 端口不通），抛给调用方走兜底；
    // 部分成功 = 行级降级，保留已译结果。
    if (firstError && done === 0) throw firstError
    return results
  }

  /**
   * 每次喂入后清空上下文：POST /slots/{i} {action:"erase"}（需 --slot-save-path 开启端点）。
   * 端点未开启（501）/ 槽不存在时静默吞掉——清理是增益，不是依赖。
   */
  async _clearSlots() {
    if (!this.port) return
    const jobs = []
    for (let slot = 0; slot < this.parallel; slot += 1) {
      jobs.push(requestJson({ port: this.port, method: 'POST', path: `/slots/${slot}`, body: { action: 'erase' }, timeoutMs: 5_000 }).catch(() => null))
    }
    await Promise.all(jobs)
  }

  _startReaper() {
    if (this.reaper) return
    this.reaper = startIdleReaper(this.idleMs, {
      lastActivity: () => this.lastActivity,
      onIdle: () => this._teardown('llama worker recycled'),
    })
  }

  /** 拆掉当前进程（空闲回收 / 启动失败）；之后可再次 ensureReady 重拉。 */
  _teardown(reason = 'llama worker recycled') {
    if (this.reaper) clearInterval(this.reaper)
    this.reaper = null
    const child = this.child
    this.child = null
    this.ready = null
    this.port = 0
    if (child && !child.killed) {
      try { child.kill() } catch { /* 已退出 */ }
    }
    // 移除 PID 记录（只删自己的——另一实例写的记录保留）。
    if (this.pidFile && child && typeof child.pid === 'number') {
      try {
        const info = JSON.parse(readFileSync(this.pidFile, 'utf8'))
        if (!Number(info?.pid) || Number(info.pid) === child.pid) rmSync(this.pidFile, { force: true })
      } catch { rmSync(this.pidFile, { force: true }) }
    }
    if (this.stopped) this.lastActivity = 0
    return reason
  }

  /** 手动回收（终态：此后 ensureReady 抛 stopped）。 */
  stop() {
    this.stopped = true
    this._teardown('llama worker stopped')
  }
}
