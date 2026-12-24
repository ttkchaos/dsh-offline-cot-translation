/**
 * argos-translate 常驻 worker 的 Node 侧管理 + 双语组装（纯逻辑层，可独立单测）。
 *
 * 结构保真策略：原文按空行切段、段内按换行切行；逐行送 worker 翻译（一行 → 一句中文），
 * 组装时中文块与英文块逐行对齐，showEnglish=false 时只留中文块。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { assemblePaired } from './markdown.js'
import { argosEmbedPaths, argosVenvPaths } from './model-install.js'
import { appendStderrTail, startIdleReaper } from './worker-shared.js'

/** 段 = 空行（一个或多个换行夹空白）分隔；段内行 = 非空换行行。 */
export function splitParagraphs(text) {
  return String(text).split(/\n[ \t]*\n/).map((para) => para.split(/\r?\n/).filter((line) => line.trim().length > 0))
}

/**
 * 双语组装：每段逐行配对（列表项同项续行、其余中英分行空行隔）；段间空行。
 * @param linesPerParagraph - splitParagraphs 的结果
 * @param zhPerParagraph - 与之一一对应的译文行数组
 */
export function assembleBilingual(linesPerParagraph, zhPerParagraph, showEnglish) {
  return linesPerParagraph
    .map((lines, index) => {
      const zhLines = zhPerParagraph[index] ?? []
      return showEnglish ? assemblePaired(zhLines, lines) : zhLines.join('\n')
    })
    .join('\n\n')
}

/** 候选是否为路径形态（含分隔符或 .exe/.cmd 后缀）而非裸 PATH 名；resolveArgosPython 默认探测与 index.js probePython 共用此口径。 */
export function isPythonPathForm(exe) {
  return /[\\/]/.test(exe) || /\.(exe|cmd)$/i.test(exe)
}

/**
 * python 可执行候选：显式配置 → 环境变量 → 自带 embed 运行时（<runtimeRoot>\python-embed\）
 * → .venv-argos → PATH 探测。路径取自 lib/model-install.js 的 argosEmbedPaths /
 * argosVenvPaths（与安装路径同源，避免两处手写漂移）。runtimeRoot 为持久运行时目录
 * （resolveRuntimeRoot 解析，跨重装共享）。
 * embed 运行时由 index.js 安装主路径（ensureEmbedRuntime）首次安装时构建；.venv-argos 是
 * mac/Linux 安装主路径与 setup-argos.sh 建出的 venv 位置（win32 为 Scripts\python.exe，
 * 其它平台为 bin/python），与 setup-argos.sh「argosPython 留空即可自动发现」的契约对齐；
 * 旧 %LOCALAPPDATA%\dsh-argos\venv 不再探测。
 */
export async function resolveArgosPython({ explicit = '', runtimeRoot = '', probe } = {}) {
  const candidates = []
  if (explicit) candidates.push(explicit)
  if (process.env.ARGOS_PYTHON) candidates.push(process.env.ARGOS_PYTHON)
  if (runtimeRoot) {
    const embed = argosEmbedPaths(runtimeRoot)
    candidates.push(embed.py)
    candidates.push(process.platform === 'win32' ? join(embed.dir, 'bin', 'python3') : join(embed.dir, 'python.exe'))
    candidates.push(argosVenvPaths(runtimeRoot).py)
  }
  candidates.push('python', 'py')
  const check = probe ?? (async (exe) => {
    if (!isPythonPathForm(exe)) return null // PATH 名字交给调用方探测
    return existsSync(exe) ? exe : null
  })
  for (const candidate of candidates) {
    const hit = await check(candidate)
    if (hit) return hit
  }
  return null
}

/**
 * 常驻 worker 进程：首用拉起、空闲回收、按 id 匹配响应、每请求超时/中止。
 * @param options.spawnImpl - (command, args, opts) => ChildProcess，单测注入假进程
 * @param options.idleMs - 空闲回收阈值；0 = 不回收
 */
export class ArgosWorker {
  constructor({ python, script, spawnImpl = spawn, idleMs = 300_000, timeoutMs = 30_000, env = null } = {}) {
    this.python = python
    this.script = script
    this.spawnImpl = spawnImpl
    this.env = env
    this.idleMs = idleMs
    this.timeoutMs = timeoutMs
    this.child = null
    this.ready = null
    this.pending = new Map()
    this.nextId = 1
    this.stderrTail = ''
    this.lastActivity = Date.now()
    this.reaper = null
    this.stopped = false
  }

  /** 拉起并等待 ready；失败抛错（stderr 尾巴入错误信息）。 */
  async ensureReady() {
    if (this.ready) return this.ready
    if (this.stopped) throw new Error('ArgosWorker stopped')
    const child = this.spawnImpl(this.python, [this.script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(this.env ? { env: { ...process.env, ...this.env } } : {}),
    })
    this.child = child
    this.stderrTail = ''
    let buffer = ''
    const ready = new Promise((resolve, reject) => {
      const onStdout = (chunk) => {
        buffer += chunk.toString('utf8')
        let index
        while ((index = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (!line) continue
          let message
          try {
            message = JSON.parse(line)
          } catch {
            continue
          }
          if (message.ready !== undefined) {
            if (message.ready) {
              this.lastActivity = Date.now()
              this.#startReaper()
              resolve()
            } else {
              cleanup()
              reject(new Error(`argos worker not ready: ${message.error ?? 'unknown'}`))
              return
            }
          } else {
            this.#settle(message)
          }
        }
      }
      const onStderr = (chunk) => {
        this.stderrTail = appendStderrTail(this.stderrTail, chunk.toString('utf8'))
      }
      const onError = (err) => {
        cleanup()
        this.child = null
        reject(new Error(`argos worker spawn failed: ${err.message}`))
      }
      const onClose = (code) => {
        cleanup()
        if (this.reaper) clearInterval(this.reaper)
        this.reaper = null
        this.child = null
        this.ready = null
        const exitErr = new Error(`argos worker exited (code ${code})${this.stderrTail ? `: ${this.stderrTail}` : ''}`)
        this.#rejectAll(exitErr)
        reject(exitErr)
      }
      const cleanup = () => {
        child.stdout?.off('data', onStdout)
        child.stderr?.off('data', onStderr)
        child.off('error', onError)
        child.off('close', onClose)
      }
      child.stdout?.on('data', onStdout)
      child.stderr?.on('data', onStderr)
      child.on('error', onError)
      child.on('close', onClose)
    })
    this.ready = ready
    try {
      await ready
    } catch (err) {
      this.ready = null
      this.#teardown()
      throw err
    }
    return this.ready
  }

  /** 翻译一批行；返回与输入等长的中文行数组。 */
  async translate(lines, { signal, timeoutMs } = {}) {
    await this.ensureReady()
    const id = this.nextId++
    const body = JSON.stringify({ id, lines })
    let timer = null
    let abort = null
    const call = new Promise((resolve, reject) => {
      timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id)
            if (signal && abort) signal.removeEventListener('abort', abort)
            reject(new Error(`argos worker timeout after ${timeoutMs}ms`))
          }, timeoutMs)
        : null
      if (timer?.unref) timer.unref()
      abort = () => {
        this.pending.delete(id)
        if (timer) clearTimeout(timer)
        reject(new Error('argos worker request aborted'))
      }
      if (signal) {
        if (signal.aborted) return abort()
        signal.addEventListener('abort', abort, { once: true })
      }
      this.pending.set(id, { resolve, reject, timer, signal, abort })
    })
    this.lastActivity = Date.now()
    try {
      this.child.stdin.write(`${body}\n`)
    } catch (err) {
      this.pending.delete(id)
      if (timer) clearTimeout(timer)
      this.ready = null
      throw new Error(`argos worker write failed: ${err.message}`)
    }
    const result = await call
    this.lastActivity = Date.now()
    return result
  }

  #settle(message) {
    const entry = this.pending.get(message.id)
    if (!entry) return
    this.pending.delete(message.id)
    if (entry.timer) clearTimeout(entry.timer)
    if (entry.abort) entry.signal?.removeEventListener?.('abort', entry.abort)
    if (message.ok) entry.resolve(message.zh ?? [])
    else entry.reject(new Error(`argos worker: ${message.error ?? 'unknown error'}`))
  }

  #rejectAll(err) {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
  }

  #startReaper() {
    if (this.reaper) return
    this.reaper = startIdleReaper(this.idleMs, {
      lastActivity: () => this.lastActivity,
      onIdle: () => this.#teardown('argos worker recycled'),
    })
  }

  /** 拆掉当前进程（空闲回收 / 拉起失败路径）；之后可再次 ensureReady 重拉。 */
  #teardown(reason = 'argos worker recycled') {
    if (this.reaper) clearInterval(this.reaper)
    this.reaper = null
    const child = this.child
    this.child = null
    this.ready = null
    this.#rejectAll(new Error(reason))
    if (child && !child.killed) child.kill()
  }

  /** 手动回收（终态：此后 ensureReady 抛 stopped）；reaper 的空闲回收走 #teardown，可重拉。 */
  stop() {
    this.stopped = true
    this.#teardown('argos worker stopped')
  }
}

/**
 * worker 池：N 个常驻子进程并发分片翻译，返回与输入等长且保序的中文行数组。
 * 动机：单 worker 逐行推理 ~200ms/行（实测），长 CoT 分片串行超时（30s）触发回退
 * 表现为「整片没翻译」；分片并发把墙钟时间除以池大小（ORT 限单线程后接近线性）。
 * 单行请求只发一个 worker；池内 worker 懒拉起（首用/分片时逐个拉起，空闲各自回收）。
 */
export class ArgosPool {
  constructor({ python, script, size = 4, spawnImpl = spawn, idleMs = 300_000, timeoutMs = 30_000, env = null } = {}) {
    this.size = Math.max(1, Math.floor(size) || 1)
    this.options = { python, script, spawnImpl, idleMs, timeoutMs, env }
    this.workers = []
  }

  #worker(index) {
    if (!this.workers[index]) this.workers[index] = new ArgosWorker({ ...this.options })
    return this.workers[index]
  }

  /** 拉起首个 worker 证明环境就绪；其余按分片需要逐个拉起（不预热整池，省内存与启动时间）。 */
  async ensureReady() {
    await this.#worker(0).ensureReady()
  }

  /** 翻译一批行：连续分片发往不同 worker，Promise.all 后按序拼回。 */
  async translate(lines, { signal, timeoutMs } = {}) {
    if (lines.length <= 1) return this.#worker(0).translate(lines, { signal, timeoutMs })
    const per = Math.ceil(lines.length / this.size)
    const shards = []
    for (let i = 0; i < lines.length; i += per) shards.push(lines.slice(i, i + per))
    const parts = await Promise.all(
      shards.map((shard, index) => this.#worker(index).translate(shard, { signal, timeoutMs })),
    )
    return parts.flat()
  }

  stop() {
    for (const worker of this.workers) worker.stop()
    this.workers = []
  }
}
