/**
 * @local/dsh-offline-cot-translation — 思考内容离线翻译（整句引擎：llama 主路径 + argos 兜底）。
 *
 * 以官方 `ctx.translator` 同名同 API 注册本服务（cordis Service 名 'translator'），
 * 由 cordis.patch.yml 按原名只读引用官方 CoT 翻译 UI 包，全程离线。
 * API 对齐 @deepseek-ai/dsh-experimental-translator 0.3.0-rc.4：
 *   maxTextChars / availableProviders(signal) / resolve(request) / translate(spec, signal)
 * 差异（见 docs/DETAIL.md）：目标语言由 targetLanguage 配置（Hy-MT3 102 语种，argos 仅 en→zh）；
 * 无 Session 持久化复用；provider 受理官方封闭集合全部路由名（google/bing/deepseek-*），
 * 引擎选择权在本服务配置（engine/模型下拉），路由名仅作官方协议兼容。
 * 两级引擎：llama.cpp（Hy-MT3-1.8B GGUF，多语言整句翻译，插件页可开关、默认开）为主，
 * argos-translate（en→zh）兜底；词典词级括注已移除。
 * 服务类禁用 ES # 私有成员：cordis 以 proxy 派发服务方法，# 品牌检查会在
 * proxy receiver 上抛 TypeError（tests/proxy-dispatch.test.mjs 钉死该约束）。
 */
import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { freemem } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Service } from '@deepseek-ai/cordis'
import * as Schemastery from '@deepseek-ai/schemastery'
import { isChineseDominant } from './lib/lang.js'
import { ArgosPool, isPythonPathForm, resolveArgosPython } from './lib/argos.js'
import { LlamaWorker, sweepStaleLlamaServer } from './lib/llama.js'
import { ensureLlamaRuntime, llamaPaths, migrateRuntimeInto, probeInstalledMap, probeLlamaInstalled, removeLlamaModel, resolveLlamaPaths, resolveRuntimeRoot } from './lib/llama-install.js'
import { DEFAULT_LLAMA_MODEL_ID, LLAMA_MODELS, recommendLlamaParallel, resolveLlamaModel } from './lib/llama-models.js'
import { DEFAULT_TARGET, isChineseTarget, normalizeLanguageCode, usesCjkScript } from './lib/languages.js'
import { DEFAULT_PLACEHOLDER, assembleMarkdown, fillFragments, isIntact, isProtectedOnly, isUntranslated, placeholderParts, placeholderStyle, protectLine, restoreLine, splitBlocks } from './lib/markdown.js'
import { parseSetupProgress } from './lib/progress.js'
import { parseModelAction } from './lib/action.js'
import { patchModelStatus } from './lib/status-file.js'
import { detectProxy } from './lib/net-lines.js'
import {
  ARGOS_DEPS, MODEL_CACHE_NAME, MODEL_URL, PIP_MIRROR, argosVenvPaths,
  cleanOutputLine, downloadPct, downloadViaLine, ensureEmbedRuntime, extractArgosModel,
  probeModelInstalled, resolvePackageDataDir, runChild, WARNING_LINE_RE,
  MODEL_CANDIDATES,
} from './lib/model-install.js'
import { clearSetupPid, pidAlive, readSetupPid, sweepOrphanPluginChildren, writeSetupPid } from './lib/worker-shared.js'

// 兼容宿主注入(具名 z)与磁盘副本(default 导出)两种形态（与 @local/dsh-diagram 相同约定）。
const z = Schemastery.z ?? Schemastery.default ?? Schemastery

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
/** argos 目标语言判定（en→zh 兜底链路只认中文目标）。 */
const ZH_TARGET_RE = /^zh(?:$|[-_])/i
/** argos / llama 探测失败后的重试节流（毫秒）。 */
const ARGOS_RETRY_AFTER_MS = 60_000
const LLAMA_RETRY_AFTER_MS = 60_000

/**
 * 系统 python 存在性探测（只跑 `--version`，不要求装 argostranslate）。
 * 与 probePython 的分工：probePython 判定「模型能否跑」，本函数判定「下载脚本能否跑」。
 */
async function probeAnyPython(exe) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(exe, ['--version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      resolve(null)
      return
    }
    const timer = setTimeout(() => { try { child.kill() } catch { /* 已退出 */ } resolve(null) }, 5000)
    child.on('error', () => { clearTimeout(timer); resolve(null) })
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 ? exe : null) })
  })
}

/** 依次试 PATH 名字，返回第一个能跑 `--version` 的；全失败返回 null。 */
async function probeSystemPython(names = ['python', 'py']) {
  for (const name of names) {
    const hit = await probeAnyPython(name)
    if (hit) return hit
  }
  return null
}

export { parseSetupProgress }

/** python 候选探测：路径形态查存在性；PATH 名字实测能否 import argostranslate。 */
async function probePython(exe) {
  if (!exe) return null
  if (isPythonPathForm(exe)) return existsSync(exe) ? exe : null
  const ok = await new Promise((resolve) => {
    const child = spawn(exe, ['-c', 'import argostranslate'], { stdio: 'ignore', windowsHide: true })
    child.on('error', () => resolve(false))
    child.on('close', (code) => resolve(code === 0))
  })
  return ok ? exe : null
}

export class TranslationError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'TranslationError'
    this.code = code
 }
}

/** 离线翻译服务（整句引擎：llama 主路径 + argos 兜底）；与官方 Translator 同签名，可直接顶替其被 ctx.translator 消费。 */
export default class OfflineTranslator extends Service {
  static Config = z.object({
    maxTextChars: z.natural().min(2).default(4000)
      .description('单次翻译请求的文本长度上限（UTF-16 字符）；官方界面按此对思考文本分片。'),
    timeoutMs: z.natural().min(1).max(2_147_483_647).default(30_000)
      .description('argos 整句翻译的单次超时（毫秒）。'),
    engine: z.union(['llama', 'argos', 'auto']).default('llama').volatile()
      .description('翻译引擎（插件页选择）：llama=llama 主路径（不可用时中文目标自动回退 argos 兜底）；argos=仅用兜底（en→zh）；auto=兼容旧值，等同 llama。'),
    showEnglish: z.boolean().default(true).volatile()
      .description('双语对照开关：开=每段译文下附原文；关=只显示译文。'),
    llamaModel: z.string().default(DEFAULT_LLAMA_MODEL_ID).volatile()
      .description('当前使用的 llama 整句模型 id（模型清单见 lib/llama-models.js）；本地有多个模型时切换用。'),
    llamaContexts: z.string().default('{}').volatile()
      .description('各 llama 模型独立的总上下文窗口（JSON 映射 {"模型id": token 数}）；llama-server 按并行槽均分（每槽 = 总量 ÷ 槽数，槽数由 llamaParallel 决定，自动推荐 4/2/1）；缺省用模型目录里的 defaultContext。'),
    targetLanguage: z.string().default(DEFAULT_TARGET).volatile()
      .description('翻译目标语言码（Hy-MT3 102 语种表内代码，默认 zh）；切换后提示词写入对应语言要求。'),
    uiLang: z.string().default('auto').volatile()
      .description('插件设置卡界面语言：auto=跟随系统浏览器语言；zh/en=手动固定（volatile 持久，切换即时生效）。'),
    llamaServerPath: z.string().default('')
      .description('显式指定 llama-server 可执行文件；留空使用持久运行时目录 llama/bin 下自动下载的二进制。'),
    llamaModelPath: z.string().default('')
      .description('显式指定 GGUF 模型路径；留空使用持久运行时目录 llama/models 下下载的模型。'),
    llamaDir: z.string().default('')
      .description('持久运行时目录（llama 二进制/模型、python-embed、下载缓存）：默认 <profile>/data/dsh-offline-cot-translation/runtime，跨卸载/重装共享（重装不重下模型，卸载不删）；留空自动定位。'),
    llamaTimeoutMs: z.natural().min(1).max(2_147_483_647).default(120_000)
      .description('llama 单行翻译请求超时（毫秒）；长行推理较慢，独立于 argos 的 timeoutMs。'),
    llamaThreads: z.natural().min(0).max(256).default(0)
      .description('llama-server CPU 线程数；0=交给 llama.cpp 自适应。'),
    llamaParallel: z.natural().min(0).max(8).default(0)
      .description('llama-server 并行槽数（-np）；0=按空余内存自动推荐（候选 4/2/1）；worker 重启（切模型/切上下文/重载插件）时生效。'),
    llamaStatus: z.string().default('').volatile()
      .description('llama 模型安装状态 JSON（phase/pct/text），Host 推送、客户端设置页展示。'),
    argosPython: z.string().default('')
      .description('argos 整句翻译的 Python 解释器路径（需已装 argostranslate）；留空自动探测。'),
    workerIdleMs: z.natural().min(0).default(1_800_000)
      .description('整句翻译常驻进程的闲置回收时间（毫秒）；0=不回收。'),
    workerPoolSize: z.natural().min(1).max(8).default(4)
      .description('argos 常驻 worker 进程数：连续分片并发翻译后按序拼回；ORT 限单线程后分片数接近线性提速。'),
    argosFrom: z.string().default('en')
      .description('argos 整句翻译源语言码（透传 worker）；换语言对 = 换数据不改代码。'),
    argosTo: z.string().default('zh')
      .description('argos 整句翻译目标语言码（兜底链路仅支持 en→zh；zh 时启用中文排版规则）。'),
    argosModel: z.string().default('')
      .description('argos 模型包选择器：同语言对装多包时按包名/code/路径匹配；留空取版本号最高者。'),
    modelAction: z.string().default('').volatile()
      .description('模型动作触发器：时间戳=安装 argos 模型；delete:<ts>=删除 argos；llama:<ts>=安装 llama 模型；llama-delete:<ts>=删除 llama。'),
    modelStatus: z.string().default('').volatile()
      .description('argos 模型安装状态 JSON（phase/pct/text），Host 推送、客户端设置页展示。'),
  })

  constructor(ctx, config) {
    super(ctx, 'translator')
    this.config = config
    // 持久运行时目录（llamaDir 显式 > profile data 目录 > 插件目录）：git 卸载/重装不清空，
    // 模型与二进制不重下；旧插件目录内的 runtime 存在时自动迁移过去。
    this.runtimeRoot = resolveRuntimeRoot(PLUGIN_DIR, config.llamaDir)
    try {
      const moved = migrateRuntimeInto(PLUGIN_DIR, this.runtimeRoot)
      if (moved) this._debugLog(`runtime migrated ${moved.from} -> ${moved.to}`)
    } catch (error) { this._debugLog(`runtime migration failed: ${error?.message || error}`) }
    this.lifetime = new AbortController()
    this.argosWorker = null
    this.argosCheckedAt = 0
    this.llamaWorker = null
    this.llamaWorkerModelId = ''
    this.llamaWorkerCtxSize = 0
    this.llamaCheckedAt = 0
    this._setup = null
    this._lastAction = ''
    // volatile 状态写入通道按字段隔离（modelStatus / llamaStatus），各自节流/去重/重试。
    this._statusChannels = new Map()
    // 触发器 token 会随设置文档持久化：启动时先认领当前值，避免重启后重放旧点击。
    this._lastAction = this._readActionToken()
    this._argosResolving = null
    this._llamaResolving = null
    // 客户端按钮 → config volatile → 本事件；任何 settings 变化都复查触发器与 llama 开关（廉价）。
    ctx.on('settings/document-updated', () => {
      this._checkModelAction()
      this._maybeStopLlama()
    })
    // 事件通道之外的兜底：直读 yml 的 modelAction 看门狗（见方法注释）。
    this._startActionWatcher()
    // 启动孤儿清扫：宿主崩溃/强杀可能留下上一次的 llama-server（Windows 不随父进程杀子进程）；
    // PID 记录在持久运行时目录 llama/llama-server.pid（_launch 写入、teardown 移除），先杀残留再等首用拉新。
    void sweepStaleLlamaServer(join(llamaPaths(this.runtimeRoot).dir, 'llama-server.pid')).catch(() => {})
    // 孤儿清扫（下载/安装子进程）：cmdline 命中本插件目录 + 子进程签名的残留进程杀掉
    // （自己的活子进程按 ppid 豁免；llama-server 另有上面的 pid-file 清扫双保险）。
    try {
      const orphans = sweepOrphanPluginChildren(PLUGIN_DIR)
      if (orphans.length) this._debugLog(`orphan sweep killed: ${orphans.join(',')}`)
    } catch (error) { this._debugLog(`orphan sweep error: ${error?.message || error}`) }
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('OfflineTranslator service disposed'))
      this._stopArgosWorker()
      this._stopLlamaWorker()
      this._setup?.child?.kill()
      for (const channel of this._statusChannels.values()) {
        if (channel.timer) clearTimeout(channel.timer)
      }
      if (this._actionTimer) clearInterval(this._actionTimer)
    })
    void this._probeModelStatus()
    void this._probeLlamaStatus()
  }

  /** 单次请求最大 UTF-16 长度（官方 UI 按此分片思考文本）。 */
  get maxTextChars() { return this.config.maxTextChars }

  /** volatile 字段在 Host 端形态不定（{get} 引用或纯值），统一解包。 */
  _readVolatile(name) {
    const field = this.config?.[name]
    if (field && typeof field === 'object' && typeof field.get === 'function') {
      try { return field.get() } catch { return undefined }
    }
    return field
  }

  _readBool(name, fallback) {
    const value = this._readVolatile(name)
    return typeof value === 'boolean' ? value : fallback
  }

  /** 引擎模式：'llama'（主路径，中文目标自动回退 argos）或 'argos'（仅兜底）；旧值 auto 等同 llama。 */
  _engineMode() {
    const raw = this._readVolatile('engine')
    return String(typeof raw === 'string' ? raw : '').toLowerCase() === 'argos' ? 'argos' : 'llama'
  }

  /** 当前选中的 llama 模型条目（非法 id 回退默认）。 */
  _llamaModelEntry() {
    const raw = this._readVolatile('llamaModel')
    const selected = resolveLlamaModel(typeof raw === 'string' ? raw : DEFAULT_LLAMA_MODEL_ID)
    // 自动使用：选中模型未安装且清单内恰好装了一个 → 就用那一个（只下载了一个模型时不必先点"使用"）。
    if (!this._llamaInstalled(selected.id)) {
      const map = this._llamaInstalledMap()
      const installed = Object.keys(map).filter((id) => map[id] === true)
      if (installed.length === 1) return resolveLlamaModel(installed[0])
    }
    return selected
  }

  _llamaModelId() { return this._llamaModelEntry().id }

  /** 解析 llamaContexts JSON 映射（坏数据按空对象处理）。 */
  _parseLlamaContexts() {
    const raw = this._readVolatile('llamaContexts')
    if (typeof raw !== 'string' || raw.trim() === '') return {}
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch { return {} }
  }

  /** 某模型生效的上下文大小：llamaContexts 中合法的档位优先，否则用模型默认档位。 */
  _contextForModel(modelId) {
    const model = resolveLlamaModel(modelId)
    const value = Number(this._parseLlamaContexts()[model.id])
    return model.contexts.includes(value) ? value : model.defaultContext
  }

  /** 并行槽数：显式 llamaParallel 优先；0=按空余内存自动推荐（recommendLlamaParallel）。 */
  _llamaParallel(modelEntry) {
    const explicit = Number(this.config.llamaParallel) || 0
    if (explicit > 0) return Math.min(explicit, 8)
    return recommendLlamaParallel(modelEntry, this._contextForModel(modelEntry.id), freemem())
  }

  /** 写 volatile 配置字段（llamaModel/llamaContexts 等）：优先配置代理 set，回退 settings.update。 */
  async _writeVolatileConfig(field, value) {
    const target = this.config?.[field]
    if (target && typeof target === 'object' && typeof target.set === 'function') {
      try { target.set(value); return true } catch (error) { this._debugLog(`config.set(${field}) threw: ${error?.message || error}`) }
    } else if (target === undefined || typeof target !== 'object') {
      // 无配置代理（如单测原生对象）：直接写内存值。
      if (this.config) this.config[field] = value
      return true
    }
    const settings = this._settingsService()
    const ns = this._settingsNs()
    if (settings && ns) {
      try { await settings.update(ns, { [field]: value }); return true } catch (error) { this._debugLog(`settings.update(${field}) failed: ${error?.message || error}`) }
    }
    return false
  }

  _showEnglish() { return this._readBool('showEnglish', true) }

  /** 当前目标语言（官方语言码）；非法/缺省回退 zh，无法识别返回 null。 */
  _targetLanguage() {
    const raw = this._readVolatile('targetLanguage')
    if (typeof raw === 'string' && raw.trim()) {
      const code = normalizeLanguageCode(raw)
      if (code) return code
    }
    return normalizeLanguageCode(DEFAULT_TARGET)
  }

  /**
   * argos worker 解析：显式配置 → 环境变量 → 常见位置 → PATH 探测；
   * 拉起失败不缓存成功（60s 节流后重试），补装环境后无需重启即可恢复。
   */
  async _resolveArgos() {
    if (this.argosWorker) return this.argosWorker
    if (this._argosResolving) return this._argosResolving
    this._argosResolving = this._resolveArgosInner()
    try {
      return await this._argosResolving
    } finally {
      this._argosResolving = null
    }
  }

  async _resolveArgosInner() {
    const now = Date.now()
    if (this.argosCheckedAt && now - this.argosCheckedAt < ARGOS_RETRY_AFTER_MS) return null
    this.argosCheckedAt = now
    const python = await resolveArgosPython({
      explicit: this.config.argosPython || undefined,
      runtimeRoot: this.runtimeRoot,
      probe: probePython,
    })
    if (!python) return null
    const worker = new ArgosPool({
      python,
      script: join(PLUGIN_DIR, 'python', 'worker.py'),
      size: this.config.workerPoolSize,
      idleMs: this.config.workerIdleMs,
      timeoutMs: this.config.timeoutMs,
      // ctranslate2/ORT 默认 OpenMP 全核抢占，多 worker 互相争用（实测 4 分片仅 2.53x）；
      // 限单线程后分片之间接近线性提速。
      env: {
        OMP_NUM_THREADS: '1',
        OMP_THREAD_LIMIT: '1',
        ARGOS_FROM: this.config.argosFrom || 'en',
        ARGOS_TO: this.config.argosTo || 'zh',
        ...(this.config.argosModel ? { ARGOS_PACKAGE: this.config.argosModel } : {}),
      },
    })
    try {
      await worker.ensureReady()
    } catch {
      worker.stop()
      return null
    }
    this.argosWorker = worker
    return worker
  }

  /** 指定 llama 模型是否已安装（二进制 + 模型文件完整；仅查文件，不拉起进程）。 */
  _llamaInstalled(modelId = this._llamaModelId()) {
    return probeLlamaInstalled({
      runtimeRoot: this.runtimeRoot,
      serverPath: this.config.llamaServerPath || '',
      modelPath: this.config.llamaModelPath || '',
      modelId,
    })
  }

  /** 清单内全部模型的安装态映射 { [modelId]: boolean }。 */
  _llamaInstalledMap() {
    return probeInstalledMap(this.runtimeRoot, {
      serverPath: this.config.llamaServerPath || '',
      modelPath: this.config.llamaModelPath || '',
    })
  }

  /** 停掉常驻 llama worker 并重置模型/上下文/重试节流三元组（切模型 / 删模型 / 切引擎 / dispose）。 */
  _stopLlamaWorker() {
    if (!this.llamaWorker) return
    this.llamaWorker.stop()
    this.llamaWorker = null
    this.llamaWorkerModelId = ''
    this.llamaWorkerCtxSize = 0
    this.llamaCheckedAt = 0
  }

  /** 停掉常驻 argos worker 池并重置重试节流（删模型 / dispose）。 */
  _stopArgosWorker() {
    this.argosWorker?.stop()
    this.argosWorker = null
    this.argosCheckedAt = 0
  }

  /** 引擎/模型/上下文变化后主动回收常驻进程，释放内存与端口（下次使用重拉）。 */
  _maybeStopLlama() {
    if (!this.llamaWorker) return
    const modelId = this.llamaWorkerModelId
    const keep = this._engineMode() === 'llama'
      && this._llamaModelId() === modelId
      && this._contextForModel(modelId) === this.llamaWorkerCtxSize
    if (keep) return
    this._stopLlamaWorker()
  }

  /**
   * llama worker 解析：仅当所选模型安装齐全才拉起；拉起失败不缓存成功
   * （60s 节流后重试），补装模型后无需重启即可恢复。
   * @param options.entry - 指定模型条目（下载完自动启动用）；缺省取当前选中模型
   * @param options.allowMismatch - 不校验配置/引擎是否已切到该模型（下载阶段自动启动用）
   */
  async _resolveLlama({ entry = null, allowMismatch = false } = {}) {
    if (!entry) {
      this._maybeStopLlama()
      if (this._engineMode() !== 'llama') return null
      if (this.llamaWorker) return this.llamaWorker
      if (this._llamaResolving) return this._llamaResolving
      this._llamaResolving = this._resolveLlamaInner(null, false)
      try {
        return await this._llamaResolving
      } finally {
        this._llamaResolving = null
      }
    }
    // 指定模型已在运行且上下文一致：直接复用；否则按新上下文/新模型重启。
    if (this.llamaWorker && this.llamaWorkerModelId === entry.id
      && this.llamaWorkerCtxSize === this._contextForModel(entry.id)) {
      return this.llamaWorker
    }
    return this._resolveLlamaInner(entry, true)
  }

  async _resolveLlamaInner(entryOverride = null, allowMismatch = false) {
    const now = Date.now()
    if (this.llamaCheckedAt && now - this.llamaCheckedAt < LLAMA_RETRY_AFTER_MS) return null
    this.llamaCheckedAt = now
    const modelEntry = entryOverride ?? this._llamaModelEntry()
    if (!this._llamaInstalled(modelEntry.id)) return null
    const paths = resolveLlamaPaths({
      runtimeRoot: this.runtimeRoot,
      serverPath: this.config.llamaServerPath || '',
      modelPath: this.config.llamaModelPath || '',
      modelId: modelEntry.id,
    })
    const ctxSize = this._contextForModel(modelEntry.id)
    const worker = new LlamaWorker({
      server: paths.server,
      model: paths.model,
      pidFile: join(llamaPaths(this.runtimeRoot).dir, 'llama-server.pid'),
      idleMs: this.config.workerIdleMs,
      timeoutMs: this.config.llamaTimeoutMs ?? 120_000,
      ctxSize,
      threads: this.config.llamaThreads || 0,
      parallel: this._llamaParallel(modelEntry),
      // 槽位动作端点（--slot-save-path）启用开关：目录只供每次喂入后 erase 清上下文。
      slotSavePath: join(llamaPaths(this.runtimeRoot).dir, 'slot-save'),
      maxTokens: modelEntry.maxTokens,
      disableThinking: modelEntry.disableThinking,
    })
    try {
      await worker.ensureReady()
    } catch (error) {
      this._debugLog(`llama unavailable: ${error?.message || error}`)
      worker.stop()
      return null
    }
    // 启动期间配置/引擎可能又变了：非强制场景下放弃这次结果。
    if (!allowMismatch && (this._engineMode() !== 'llama' || this._llamaModelId() !== modelEntry.id || this._contextForModel(modelEntry.id) !== ctxSize)) {
      worker.stop()
      return null
    }
    if (this.llamaWorker && this.llamaWorker !== worker) this.llamaWorker.stop()
    this.llamaWorker = worker
    this.llamaWorkerModelId = modelEntry.id
    this.llamaWorkerCtxSize = ctxSize
    return worker
  }

  /**
   * 整句翻译管线（引擎无关）：Markdown 保护（代码块透传 / 行内代码、强调、URL、路径
   * 占位 / 结构前缀剥补）→ worker 逐行翻译 → 占位符完整性校验 + 重试 → 对照组装。
   * worker 只需实现 translate(lines, options)；options 带 targetLanguage，各引擎自解释。
   * targetLang 决定 CJK 保护与中文排版规则；engineId 参与行级缓存键（切引擎/语言不串缓存）。
   */
  async _translateWholeSentence(worker, text, signal, { targetLang = 'zh', engineId = 'argos', placeholder = DEFAULT_PLACEHOLDER } = {}) {
    const target = normalizeLanguageCode(targetLang) ?? DEFAULT_TARGET
    const protectCJK = isChineseTarget(target)
    const mergeCjkGap = usesCjkScript(target)
    const blocks = splitBlocks(text)
    const texts = blocks.filter((block) => block.kind === 'text')
    const protectedLines = texts.flatMap((block) => block.lines.map((line) => protectLine(line, { protectCJK, style: placeholder })))
    // 中文片段 / 路径 / URL / 行内代码已统一占位（protectLine），模型只译骨架；
    // 整行只剩占位符的（纯中文行 / 纯路径行）不送模型，直接还原即得原文。
    const translatable = protectedLines.filter((entry) => !isProtectedOnly(entry.body, placeholder))
    // 中文主导行走碎片路径（en→zh 专项：argos 模型对占位符串只会原样输出，
    // 历史上表现为汉字被替换成「QQ」/星号串）；非中文目标整行送译。
    const fragSet = new Set(target === 'zh'
      ? translatable.filter((entry) => isChineseDominant(entry.source ?? entry.body))
      : [])
    const modelEntries = translatable.filter((entry) => !fragSet.has(entry))
    const fragWords = []
    const singleTokenRe = placeholderStyle(placeholder).single()
    for (const entry of fragSet) {
      for (const part of placeholderParts(entry.body, placeholder)) {
        if (singleTokenRe.test(part)) continue
        for (const word of part.match(/[A-Za-z][A-Za-z'-]*/g) ?? []) {
          if (!fragWords.includes(word)) fragWords.push(word)
        }
      }
    }
    // 行级 LRU 缓存：思考文本 boilerplate 重复行多，命中即整行跳过推理。
    const cache = this.lineCache ?? (this.lineCache = new Map())
    const LINE_CACHE_CAP = 4000
    const cacheKey = (body) => `${engineId}|${target}|${body}`
    const translated = new Array(modelEntries.length)
    modelEntries.forEach((entry, index) => {
      const key = cacheKey(entry.body)
      const cached = cache.get(key)
      if (cached === undefined) return
      cache.delete(key)
      cache.set(key, cached)
      translated[index] = cached
    })
    const missIdx = []
    modelEntries.forEach((_entry, index) => { if (translated[index] === undefined) missIdx.push(index) })
    const timeoutMs = engineId === 'llama'
      ? (this.config.llamaTimeoutMs ?? 120_000)
      : this.config.timeoutMs
    const options = { signal, timeoutMs, targetLanguage: target }
    const [missOut, fragOut] = await Promise.all([
      missIdx.length === 0 ? [] : worker.translate(missIdx.map((index) => modelEntries[index].body), options),
      fragWords.length === 0 ? [] : worker.translate(fragWords, options),
    ])
    missIdx.forEach((entryIndex, position) => { translated[entryIndex] = missOut[position] ?? '' })
    const fragDict = new Map()
    fragWords.forEach((word, index) => {
      const translatedWord = String(fragOut[index] ?? '').trim()
      if (translatedWord && translatedWord !== word) {
        fragDict.set(word, translatedWord)
        fragDict.set(word.toLowerCase(), translatedWord)
      }
    })
    // 占位符完整性校验：模型偶发把占位符幻觉改写（如 Windows 路径 token 被
    // 换成无关中文串）。缺任一 token 的行回退原文行——宁可不译，不输出幻觉。
    let modelCursor = 0
    const results = translatable.map((entry) => {
      if (fragSet.has(entry)) return fillFragments(entry.body, (word) => fragDict.get(word), placeholder)
      const result = translated[modelCursor] ?? ''
      modelCursor += 1
      return result
    })
    // 单行修复：把坏行交给给定翻译器，逐行复验、通过才覆盖。还原度重试与 argos
    // 逐行救援共用这一份「校验 + 覆盖」代码，不再各抄一段。
    const repairBad = async (indices, translateFn) => {
      if (indices.length === 0) return 0
      const repaired = await translateFn(indices.map((index) => translatable[index].body))
      let fixed = 0
      indices.forEach((index, position) => {
        const candidate = String(repaired[position] ?? '')
        if (!isUntranslated(translatable[index], candidate, placeholder)) {
          results[index] = candidate
          fixed += 1
        }
      })
      return fixed
    }
    // 未翻译行扫描（碎片路径行除外）：缺占位符 / 原样吐回 / 空输出。
    const untranslatedIdx = () => {
      const bad = []
      translatable.forEach((entry, index) => {
        if (!fragSet.has(entry) && isUntranslated(entry, results[index], placeholder)) bad.push(index)
      })
      return bad
    }
    // 还原度重试：占位符被改写 / 原封不动吐回 / 空输出的行，单独再译一次；
    // 仍失败才回退原文。目标是减少「没翻译出来」的行，而不是放松幻觉防线。
    await repairBad(untranslatedIdx(), (bodies) => worker.translate(bodies, options))
    // 逐行 argos 救援（仅 llama 主路径 + zh 目标）：小模型的原样回显 / 占位符幻觉是
    // 质量天花板，同提示词重试往往救不回；argos 整句翻译在这些骨架行上更稳
    //（占位符串作为 OOV 原样透传）。argos 不可用或救援仍失败才回退原文行。
    if (engineId === 'llama' && target === 'zh') {
      const argos = await this._resolveArgos()
      if (argos) {
        try {
          await repairBad(untranslatedIdx(), (bodies) => argos.translate(bodies, { signal, timeoutMs: this.config.timeoutMs }))
        } catch (err) {
          this._debugLog(`per-line argos rescue failed: ${err?.message || err}`)
        }
      }
    }
    const outLines = translatable.map((entry, index) => {
      if (fragSet.has(entry)) return results[index]
      return isIntact(entry, results[index], placeholder) ? results[index] : entry.body
    })
    // 缓存回写：只写通过完整性校验且不同于原文的行；超容量淘汰最旧。
    translatable.forEach((entry, index) => {
      if (fragSet.has(entry)) return
      const value = String(outLines[index] ?? '')
      const trimmed = value.trim()
      if (!trimmed || trimmed === entry.body.trim()) return
      if (!isIntact(entry, value, placeholder)) return
      const key = cacheKey(entry.body)
      cache.delete(key)
      cache.set(key, value)
      if (cache.size > LINE_CACHE_CAP) cache.delete(cache.keys().next().value)
    })
    let outCursor = 0
    let pCursor = 0
    const outPerTextBlock = texts.map((block) => block.lines.map(() => {
      const entry = protectedLines[pCursor]
      pCursor += 1
      if (isProtectedOnly(entry.body, placeholder)) return restoreLine(entry.body, entry.prefix, entry.tokens, { mergeCjkGap, style: placeholder })
      return restoreLine(outLines[outCursor++], entry.prefix, entry.tokens, { mergeCjkGap, style: placeholder })
    }))
    return assembleMarkdown(blocks, outPerTextBlock, this._showEnglish())
  }

  /** 兼容旧名（历史测试与外部引用）：默认走 en→zh argos 语义。 */
  _translateArgos(worker, text, signal) {
    return this._translateWholeSentence(worker, text, signal, { targetLang: 'zh', engineId: 'argos' })
  }

  /** 合格路由：所选引擎可用时仅 'bing'（对外呈现名），否则空。 */
  async availableProviders(signal) {
    signal?.throwIfAborted()
    if (this._engineMode() === 'llama') {
      if (this._llamaInstalled()) return ['bing']
      if (await this._resolveArgos()) return ['bing']
      return []
    }
    return (await this._resolveArgos()) ? ['bing'] : []
  }

  /** 与官方 resolve 同语义；付费（原生模型）路由在本服务一律不可用。 */
  resolve(request) {
    this.lifetime.signal.throwIfAborted()
    this.assertTextLimit(request.text)
    // 路由名不由本服务配置：官方 UI 必带 provider（其偏好列表是封闭集合，含原生模型路由名）；
    // 本服务一律受理并路由到离线引擎（GUI 偏好可能停在 deepseek-*），只拒完全未知名。
    const provider = request.provider ?? 'bing'
    const base = { text: request.text, targetLanguage: request.targetLanguage, sourceLanguage: request.sourceLanguage ?? 'auto' }
    if (provider === 'google' || provider === 'bing'
      || provider === 'deepseek-account' || provider === 'deepseek-official') {
      return { ...base, provider, ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }) }
    }
    throw new TranslationError('TRANSLATION_UNAVAILABLE', `Unknown translation provider: ${String(provider)}`)
  }

  /**
   * 翻译一个已解析的 spec。
   * 引擎模式 llama：目标语言取 targetLanguage 配置（下拉框即权威），提示词按语言构造；
   *   llama 不可用/失败时，中文目标回退 argos 兜底；非中文目标直接报错（不输出错语言）。
   * 引擎模式 argos：仅用兜底，只支持 argosFrom→argosTo（默认 en→zh），targetLanguage 需与 argosTo 匹配。
   */
  async translate(spec, signal) {
    this.assertTextLimit(spec.text)
    const combined = this._combinedSignal(signal)
    // provider 只是官方路由名：原生模型路由名也受理，引擎选择权在本服务配置（engine/模型下拉）。
    const mode = this._engineMode()
    const targetCode = this._targetLanguage()
    if (mode === 'llama') {
      if (!targetCode) {
        throw new TranslationError('TRANSLATION_UNAVAILABLE', `Unsupported target language: ${String(this._readVolatile('targetLanguage') ?? '')}`)
      }
      if (targetCode === 'zh' && isChineseDominant(spec.text)) return spec.text
      const worker = await this._resolveLlama()
      if (worker) {
        try {
          return await this._translateWholeSentence(worker, spec.text, combined, { targetLang: targetCode, engineId: 'llama', placeholder: this._llamaModelEntry().placeholder ?? DEFAULT_PLACEHOLDER })
        } catch (err) {
          this._debugLog(`llama translate failed, falling back: ${err?.message || err}`)
          if (!isChineseTarget(targetCode)) {
            throw new TranslationError('TRANSLATION_UNAVAILABLE', `llama translation failed for target ${targetCode}: ${err?.message || err}`)
          }
          // 中文目标：继续走 argos 兜底。
        }
      } else if (!isChineseTarget(targetCode)) {
        throw new TranslationError('TRANSLATION_UNAVAILABLE',
          `No engine available for target ${targetCode}: download the llama model on the plugin page (bundled runtime: runtime\\llama)`)
      }
    }

    // argos 兜底（engine=argos，或 llama 模式下中文目标兜底）：目标语言须匹配 argosTo（默认 en→zh）。
    const to = (this.config.argosTo || 'zh').toLowerCase()
    const target = String(spec.targetLanguage ?? '')
    const targetOk = to === 'zh' ? ZH_TARGET_RE.test(target) : target.toLowerCase().startsWith(to)
    if (!targetOk) {
      throw new TranslationError('TRANSLATION_UNAVAILABLE',
        `Offline translation supports ${to} targets only (argosTo), got: ${target}`)
    }
    if (to === 'zh' && isChineseDominant(spec.text)) return spec.text
    const worker = await this._resolveArgos()
    if (worker) {
      try {
        return await this._translateWholeSentence(worker, spec.text, combined, { targetLang: to, engineId: 'argos' })
      } catch (err) {
        throw new TranslationError('TRANSLATION_UNAVAILABLE', `argos translation failed: ${err?.message || err}`)
      }
    }
    throw new TranslationError('TRANSLATION_UNAVAILABLE',
      'No argos-translate worker available: run scripts/setup-argos.ps1, or set argosPython to a python that can import argostranslate (bundled runtime: runtime\\python-embed)')
  }

  /** 调用方信号与服务生命周期信号合并；服务已 dispose 时直接抛错。 */
  _combinedSignal(caller) {
    this.lifetime.signal.throwIfAborted()
    const signal = caller === undefined ? this.lifetime.signal : AbortSignal.any([caller, this.lifetime.signal])
    signal.throwIfAborted()
    return signal
  }

  assertTextLimit(text) {
    if (text.length > this.config.maxTextChars) {
      throw new TranslationError('TRANSLATION_TEXT_LIMIT', `Translation text exceeds ${this.config.maxTextChars} UTF-16 code units`)
    }
  }

  // ------------------------------------------------------------ 模型下载
  /** 读触发器 token；变化即运行安装脚本（同一时刻只跑一个）。 */
  _checkModelAction() {
    this._handleActionToken(this._readActionToken())
  }

  /** 触发器统一入口：token 去重后分派 install / delete（含 target 与 llama 模型 id）；只在真正变化时记日志。 */
  _handleActionToken(token) {
    if (this.lifetime.signal.aborted) return
    if (!token || token === this._lastAction) return
    this._debugLog(`action token changed: ${JSON.stringify(this._lastAction)} -> ${JSON.stringify(token)}`)
    this._lastAction = token
    const action = parseModelAction(token)
    if (action) void this._startModelSetup(action.kind, action.target, action.model)
  }

  /** 从 cordis.patch.yml 文本读 modelAction（兼容双引号 / 单引号 / 裸值三种 YAML 写法）。 */
  _readActionTokenFromYaml(file) {
    if (!file || !existsSync(file)) return ''
    try {
      const text = readFileSync(file, 'utf8')
      const m = /\n[ \t]*modelAction:[ \t]*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/.exec(text)
      return m ? (m[1] ?? m[2] ?? m[3] ?? '') : ''
    } catch { return '' }
  }

  /**
   * 文件级触发器看门狗：configForms 的 set() 偶发不发事件 / 不落到 Config 代理
   *（浏览器端座位陈旧时点击写不进 yml，但 yml 一旦被写就能被这里兜住）。
   * 每 2 秒直读 cordis.patch.yml 的 modelAction 与上次比较；启动时先吸收现值避免重放。
   */
  _startActionWatcher() {
    if (this._actionTimer) return
    try {
      const token = this._readActionTokenFromYaml(this._patchFilePath())
      if (token) this._lastAction = token
    } catch { /* 启动吸收失败不影响看门狗本身 */ }
    this._actionTimer = setInterval(() => {
      this._maybeStopLlama()
      try {
        this._handleActionToken(this._readActionTokenFromYaml(this._patchFilePath()))
      } catch { /* 读失败忽略，下轮再试 */ }
    }, 2000)
    this._actionTimer.unref?.()
  }

  /** volatile 字段在 Host Config 代理上的形态不定（{get}/{set} 引用或纯值），统一解包。 */
  _readActionToken() {
    const value = this._readVolatile('modelAction')
    return typeof value === 'string' ? value : ''
  }

  /** volatile 状态写通道（按字段隔离）：{seq, applied, lastJson, lastWrite, pending, timer}。 */
  _statusChannel(field) {
    if (!this._statusChannels) this._statusChannels = new Map()
    let channel = this._statusChannels.get(field)
    if (!channel) {
      channel = { seq: 0, applied: 0, lastJson: '', lastWrite: 0, pending: null, timer: null }
      this._statusChannels.set(field, channel)
    }
    return channel
  }

  /** 写 volatile：优先 Config 代理的 set；不可用时回退 ctx.settings.update(ns, patch)。 */
  _writeStatusJson(field, json, seq) {
    const channel = this._statusChannel(field)
    const target = this.config[field]
    if (target && typeof target === 'object' && typeof target.set === 'function') {
      try { target.set(json); channel.applied = seq; this._debugLog(`status(${field}) via config.set`); return }
      catch (error) { this._debugLog(`config.set(${field}) threw: ${error?.message || error}`) /* 落到回退 */ }
    }
    const settings = this._settingsService()
    if (!settings) { this._debugLog(`status(${field}) write skipped: no settings service; trying file patch`); this._patchStatusFile(field, json, seq); return }
    const ns = this._settingsNs()
    if (!ns) { this._debugLog(`status(${field}) write skipped: ns unresolved; trying file patch`); this._patchStatusFile(field, json, seq); return }
    this._debugLog(`status(${field}) via settings.update ns=${ns}`)
    settings.update(ns, { [field]: json })
      .then(() => { channel.applied = seq; this._debugLog(`update ok ns=${ns} field=${field}`) })
      .catch((error) => {
        this._debugLog(`update rejected ns=${ns} field=${field}: ${error?.message || error}; file-patch fallback`)
        // 事务内被拒时不再走 5 轮退避（用户等不起）：直接文件直写，失败才退避重试。
        if (!this._patchStatusFile(field, json, seq)) this._retryStatusWrite(field, ns, json, seq, 1)
      })
  }

  /** settings 服务为可选依赖：取不到返回 null。 */
  _settingsService() {
    try {
      const settings = this.ctx.get('settings')
      return settings && typeof settings.update === 'function' ? settings : null
    } catch { return null }
  }

  /** 本插件的设置命名空间（profile entry id）；解析一次后缓存。 */
  _settingsNs() {
    if (this._nsCache !== undefined) return this._nsCache
    const settings = this._settingsService()
    this._nsCache = null
    if (!settings || typeof settings.describe !== 'function') return null
    // 客户端 set() 落在 profile patch 的 `id: offline-translator` 条目上（cordis.patch.yml 可证），
    // 故该 entry id 即设置 ns；名称匹配在 entry id 与页面 ns 并存时不稳定，改为固定候选优先。
    const candidates = ['offline-translator']
    try {
      for (const descriptor of settings.describe() ?? []) {
        const value = descriptor && descriptor.value
        if (value && typeof value === 'object' && ('modelAction' in value || 'modelStatus' in value)) {
          const ns = descriptor.ns
          if (typeof ns === 'string' && !candidates.includes(ns)) candidates.push(ns)
        }
      }
    } catch { /* describe 失败时只用固定候选 */ }
    this._debugLog(`describe ns candidates: ${JSON.stringify(candidates)}`)
    this._nsCache = candidates[0]
    this._debugLog(`settings ns resolved: ${JSON.stringify(this._nsCache)}`)
    return this._nsCache
  }

  /** 诊断日志（.gitignore 已忽略 *.log）；排障完可整段删除。 */
  _debugLog(message) {
    try { appendFileSync(join(this.runtimeRoot, 'debug.log'), `[${new Date().toISOString()}] ${message}\n`) } catch { /* 诊断日志失败不影响主流程 */ }
  }

  /** 推送状态到 volatile（客户端 configForms 订阅可见）；400ms 节流 + 同值去重（按字段独立）。 */
  _setStatus(field, status, force = false) {
    const channel = this._statusChannel(field)
    // text 会进 YAML 单引号标量：内部空格会被宿主 yaml dump 按宽度折行产生续行残影、长度也不可控；
    // 成功/进度态压成无空格短串（进度以 pct 为主，text 只留诊断尾巴）。
    // failed 态例外：用户要看到下载链接与手动存放目录（含空格可读），放宽到 240 字符。
    const failed = status.phase === 'failed'
    const safe = { ...status, text: failed
      ? String(status.text ?? '').slice(0, 240)
      : String(status.text ?? '').replace(/\s+/g, '_').slice(0, 60) }
    const json = JSON.stringify(safe)
    // 同值去重：文件直写通道会触发 dsh-hmr 重载，重载后的探测若再写同值状态就会成环；
    // 去重后每次重载最多产生一次写。force 只跳过节流，不跳过去重。
    if (json === channel.lastJson) return
    channel.lastJson = json
    // settings.update 不能在 document-updated 事件（处于设置/HMR 事务内）同步调用，
    // 否则抛 "HMR transactions cannot be nested"；用定时器跳出当前事务并合并连写。
    // 节流 = 距上次计划写不足 400ms 时顺延（合并到最新一条），force 立即写。
    channel.seq += 1
    channel.pending = { seq: channel.seq, json }
    const now = Date.now()
    const delay = force ? 0 : Math.max(0, channel.lastWrite + 400 - now)
    channel.lastWrite = now + delay
    this._scheduleStatusFlush(field, delay)
  }

  /** 事务逃逸：settings.update 在 HMR/设置事务内会抛嵌套错，按退避重试直到跳出事务。 */
  _scheduleStatusFlush(field, delay) {
    const channel = this._statusChannel(field)
    if (channel.timer) clearTimeout(channel.timer)
    channel.timer = setTimeout(() => {
      channel.timer = null
      const pending = channel.pending
      channel.pending = null
      if (!pending || pending.seq <= channel.applied) return
      this._writeStatusJson(field, pending.json, pending.seq)
    }, delay)
  }

  /** 写失败（嵌套事务等）按 300/900/2700/8100ms 退避重试；成功即停。 */
  _retryStatusWrite(field, ns, json, seq, attempt) {
    const channel = this._statusChannel(field)
    const delays = [300, 900, 2700, 8100]
    const delay = delays[attempt - 1]
    if (delay === undefined) {
      this._debugLog(`update gave up ns=${ns} field=${field} seq=${seq} after ${attempt} attempts`)
      // 嵌套事务重试耗尽：改走文件直写（dsh-hmr 的 watcher 会把变更送进配置文档）。
      this._patchStatusFile(field, json, seq)
      return
    }
    this._debugLog(`update retry #${attempt} in ${delay}ms ns=${ns} field=${field} seq=${seq}`)
    setTimeout(() => {
      if (seq <= channel.applied) return // 已有更新的状态落盘，旧重试作废
      this._debugLog(`status retry via settings.update ns=${ns} field=${field}`)
      try {
        const settings = this._settingsService()
        if (!settings) { this._debugLog(`update retry aborted: no settings service ns=${ns}`); return }
        Promise.resolve(settings.update(ns, { [field]: json }))
          .then(() => { channel.applied = seq; this._debugLog(`update ok ns=${ns} field=${field} (retry #${attempt})`) })
          .catch(() => this._retryStatusWrite(field, ns, json, seq, attempt + 1))
      } catch {
        this._retryStatusWrite(field, ns, json, seq, attempt + 1)
      }
    }, delay)
  }

  /** profile 的 cordis.patch.yml 路径：junction 路径形态 → $DSH_HOME/profiles 扫描；缓存一次。 */
  _patchFilePath() {
    if (this._patchPathCache !== undefined) return this._patchPathCache
    this._patchPathCache = null
    const carries = (file) => {
      try { return existsSync(file) && readFileSync(file, 'utf8').includes('offline-translator') } catch { return false }
    }
    const parts = PLUGIN_DIR.split(/[\\/]/)
    const li = parts.lastIndexOf('@local')
    if (li > 1) {
      const candidate = join(...parts.slice(0, li - 1), 'cordis.patch.yml')
      if (carries(candidate)) { this._patchPathCache = candidate; return candidate }
    }
    const home = process.env.DSH_HOME
    if (home) {
      const profilesDir = join(home, 'profiles')
      try {
        for (const name of readdirSync(profilesDir)) {
          const candidate = join(profilesDir, name, 'cordis.patch.yml')
          if (carries(candidate)) { this._patchPathCache = candidate; return candidate }
        }
      } catch { /* profiles 目录不可读时放弃 */ }
    }
    this._debugLog('patch file path unresolved')
    return null
  }

  /** 文件直写回退：定点替换指定 volatile 状态行，备份 + 临时文件 + 改名 + 读回校验，任一环节失败即还原。 */
  _patchStatusFile(field, json, seq) {
    const channel = this._statusChannel(field)
    const file = this._patchFilePath()
    if (!file) return false
    let text
    try { text = readFileSync(file, 'utf8') } catch (error) { this._debugLog(`file patch(${field}) read error: ${error?.message || error}`); return false }
    const patched = patchModelStatus(text, json, field)
    if (patched === null) { this._debugLog(`file patch(${field}) refused (guard): seq=${seq}`); return false }
    if (patched === text) { this._debugLog(`file patch(${field}) skipped (already on disk): seq=${seq}`); return true }
    try {
      writeFileSync(`${file}.statusbak`, text)
      writeFileSync(`${file}.statustmp`, patched)
      renameSync(`${file}.statustmp`, file)
      if (readFileSync(file, 'utf8') !== patched) {
        writeFileSync(file, text)
        this._debugLog('file patch verify failed; restored')
        return false
      }
    } catch (error) {
      this._debugLog(`file patch(${field}) write error: ${error?.message || error}`)
      return false
    }
    channel.applied = seq
    this._debugLog(`status(${field}) via file patch seq=${seq} file=${file}`)
    return true
  }

  /** 启动即探测 argos 模型是否就绪（只查 python 候选，不拉 worker）。 */
  async _probeModelStatus() {
    let python = null
    try {
      python = await resolveArgosPython({ explicit: this.config.argosPython || undefined, runtimeRoot: this.runtimeRoot, probe: probePython })
    } catch { /* 探测失败按未就绪处理 */ }
    if (this._setup) return
    // ready 必须真就绪：运行时 python 存在但依赖/模型缺失（或运行时残废）时不能报 ready，
    // 否则卡片显示「已就绪」而翻译静默回退 argos，用户以为模型装好了。
    let ready = false
    if (python) {
      try { ready = await probeModelInstalled(python) } catch { ready = false }
    }
    const phase = ready ? 'ready' : 'missing'
    // 探测不能把「正在下载/删除」压回 missing：文件直写会触发宿主重载，重载后的新实例
    // 看不到旧实例的 _setup，若盲目写 missing 会在下载中途把状态打回去。
    // 跨进程幻影（宿主强杀、下载已死）由 pid 活性锚识别后放行覆写。
    if (phase !== 'ready') {
      const current = this._currentPhase('modelStatus')
      if ((current === 'running' || current === 'removing') && this._setupOwnerAlive()) {
        this._debugLog(`probe keeps active phase=${current}`)
        return
      }
    }
    this._setStatus('modelStatus', { phase, text: '' }, true)
  }

  /** 启动探测 llama 运行时/各模型安装态（逐模型 installed 映射）。 */
  async _probeLlamaStatus() {
    if (this._setup) return
    // 同 _probeModelStatus：running/removing 仅当 pid 活性锚确认 owner 仍活才保留。
    const current = this._currentPhase('llamaStatus')
    if ((current === 'running' || current === 'removing') && this._setupOwnerAlive()) {
      this._debugLog(`llama probe keeps active phase=${current}`)
      return
    }
    let installed = {}
    try { installed = this._llamaInstalledMap() } catch { installed = {} }
    this._setStatus('llamaStatus', { phase: 'idle', installed }, true)
  }

  /** 读当前指定 volatile 状态字段的 phase（代理形态不定，统一解包）。 */
  _currentPhase(field = 'modelStatus') {
    const raw = this._readVolatile(field)
    if (typeof raw !== 'string' || raw === '') return ''
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? String(parsed.phase ?? '') : ''
    } catch { return '' }
  }

  /** 推送 llama 状态：附带实时 installed 映射，客户端逐模型显示已下载/未下载。 */
  _setLlamaStatus(status, force = false) {
    let installed = {}
    try { installed = this._llamaInstalledMap() } catch { installed = {} }
    this._setStatus('llamaStatus', { ...status, installed }, force)
  }

  /**
   * 运行模型动作：argos 走平台脚本 / Node 安装；llama 走纯 Node 下载（二进制 + 指定模型）。
   * 结束写对应状态并重置引擎探测节流。同一时刻只跑一个。
   */
  async _startModelSetup(kind = 'install', target = 'argos', modelId = '') {
    if (this._setup) return
    if (target === 'llama') {
      if (kind === 'remove') void this._runLlamaRemove(modelId)
      else void this._runLlamaInstall(modelId)
      return
    }
    const win = process.platform === 'win32'
    const removing = kind === 'remove'
    // 先给客户端一个即时反馈（进度条/状态行），再做可能慢的 python 探测——用户点按钮不该等探测。
    this._setStatus('modelStatus', { phase: removing ? 'removing' : 'running', pct: 0, text: removing ? 'removing…' : 'starting…' }, true)
    if (kind === 'install') {
      // 安装主路径纯 Node（HTTPS 下载 + zip 解包）；Windows 运行时用自带 embed（无需系统 python）。
      void this._runModelInstall()
      return
    }
    const script = join(PLUGIN_DIR, 'scripts', removing
      ? (win ? 'uninstall-cleanup.ps1' : 'uninstall-cleanup.sh')
      : (win ? 'setup-argos.ps1' : 'setup-argos.sh'))
    if (removing) {
      // 先停常驻 worker，避免运行时文件被运行中的进程占用；下次 translate 重新探测。
      this._stopArgosWorker()
    }
    const argv = win
      ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script]
      : [script]
    const exe = win ? 'powershell.exe' : 'bash'
    let child
    try {
      child = spawn(exe, argv, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      this._setup = null
      this._setStatus('modelStatus', { phase: 'failed', text: `spawn failed: ${error.message}` }, true)
      return
    }
    this._debugLog(`setup spawn kind=${kind} exe=${exe} script=${script}`)
    this._beginSetup(child)
    let tail = ''
    let pct = 0
    const onChunk = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        const trimmed = cleanOutputLine(line)
        // 警告行（pip / PowerShell Write-Warning / Python *Warning:）不进状态文字，避免误导用户；错误行仍保留。
        if (trimmed && !WARNING_LINE_RE.test(trimmed)) tail = trimmed.slice(-200)
        const parsed = parseSetupProgress(trimmed)
        if (parsed !== null && parsed > pct) pct = parsed
      }
      this._setStatus('modelStatus', { phase: 'running', pct, text: tail })
    }
    child.stdout.on('data', (chunk) => onChunk(chunk))
    child.stderr.on('data', (chunk) => onChunk(chunk))
    child.on('error', (error) => {
      this._endSetup()
      this._setStatus('modelStatus', { phase: 'failed', text: `cannot start ${exe}: ${error.message}` }, true)
      this._debugLog(`setup error: ${error?.message || error}`)
    })
    child.on('close', (code) => {
      this._endSetup()
      this._debugLog(`setup close kind=${kind} code=${code} tail=${JSON.stringify(tail)}`)
      if (code === 0) {
        this.argosCheckedAt = 0 // 下次 translate 立即重新解析 worker
        if (removing) this._setStatus('modelStatus', { phase: 'missing', pct: 0, text: 'model removed' }, true)
        else this._setStatus('modelStatus', { phase: 'ready', pct: 100, text: 'model installed' }, true)
      } else {
        this._setStatus('modelStatus', { phase: 'failed', text: `${exe} exit ${code}: ${tail}` }, true)
      }
    })
  }

  /** 进入一次安装/下载动作：登记 _setup 并写 pid 文件（跨进程活性锚，见 _setupOwnerAlive）。 */
  _beginSetup(child = null) { this._setup = { child }; writeSetupPid(PLUGIN_DIR) }

  /** 结束一次安装/下载动作：释放 _setup 并清 pid 记录。 */
  _endSetup() { this._setup = null; clearSetupPid(PLUGIN_DIR) }

  /**
   * running/removing 的跨进程活性锚：pid 文件记录发起动作的进程。owner 仍活（含本进程——
   * 同进程 settings 重载不会杀进行中的动作）→ 动作可能仍在进行；无记录或死 pid = 宿主
   * 强杀残留 → 清记录并放行 probe 按真实安装态覆写。
   */
  _setupOwnerAlive() {
    const pid = readSetupPid(PLUGIN_DIR)
    if (pid === null) return false
    if (pid === process.pid || pidAlive(pid)) return true
    clearSetupPid(PLUGIN_DIR)
    return false
  }

  /** 跑一个原生子进程（不经 shell）：非 0 退出 reject，尾巴进错误信息（警告行过滤同 ps1 口径，见 runChild 的 tailLine）。 */
  _runChild(exe, args, options = {}) {
    return runChild(exe, args, { ...options, tailLine: (line) => !WARNING_LINE_RE.test(line) })
  }

  /**
   * 安装主路径（纯 Node）：运行时（Windows=自带 embed；mac/Linux=系统 python venv）→
   * pip 依赖 → 模型（HTTPS 下载 + zip 解包）→ ready。
   * 下载与解包不经 PowerShell 也不经 Python 脚本；Python 只负责依赖安装与 worker。
   * 失败时状态行带下载链接与手动存放目录（用户 m06510 要求）。
   */
  async _runModelInstall() {
    if (this._setup) return
    this._beginSetup()
    const signal = this.lifetime.signal
    const cacheDir = join(this.runtimeRoot, '.cache')
    const modelFile = join(cacheDir, MODEL_CACHE_NAME)
    const manual = `manual: save ${MODEL_URL} as ${modelFile} and click install again`
    try {
      let python = null
      if (process.platform === 'win32') {
        // 自带 embeddable 运行时：下载 + 解包 + 补 ._pth + 引导 pip + 最小依赖，不依赖系统 python。
        python = await ensureEmbedRuntime({
          runtimeRoot: this.runtimeRoot,
          signal,
          onStatus: (text, pct = 0) => this._setStatus('modelStatus', { phase: 'running', pct, text }),
        })
      } else {
        let systemPython = null
        try { systemPython = await probeSystemPython() } catch { /* 探测失败按无 python 处理 */ }
        if (!systemPython) {
          this._debugLog('install aborted: no system python')
          this._setStatus('modelStatus', { phase: 'no-python', text: 'python not found' }, true)
          return
        }
        const venv = argosVenvPaths(this.runtimeRoot)
        // venv 存在但 pip 不健康（如删除模型时被并发删掉半个 site-packages）→ 重建。
        if (existsSync(venv.py)) {
          try {
            await this._runChild(venv.py, ['-m', 'pip', '--version'], { signal })
          } catch {
            this._debugLog('venv pip unhealthy; recreating venv')
            rmSync(venv.dir, { recursive: true, force: true })
          }
        }
        if (!existsSync(venv.py)) {
          this._setStatus('modelStatus', { phase: 'running', pct: 0, text: 'creating venv…' })
          await this._runChild(systemPython, ['-m', 'venv', venv.dir], { signal })
        }
        this._setStatus('modelStatus', { phase: 'running', pct: 0, text: 'installing deps…' })
        await this._runChild(venv.py, ['-m', 'pip', 'install', '--disable-pip-version-check', '-q',
          ...ARGOS_DEPS, '-i', PIP_MIRROR], { signal })
        python = venv.py
      }
      if (signal.aborted) return
      this._setStatus('modelStatus', { phase: 'running', pct: 0, text: 'checking model…' })
      const installed = await probeModelInstalled(python)
      if (!installed) {
        if (!existsSync(modelFile)) {
          // 模型线路也走测速选择（modelscope 直连 / hf-mirror / 代理）。
          const proxy = detectProxy()
          this._setStatus('modelStatus', { phase: 'running', pct: 0, text: 'downloading model…' })
          await downloadViaLine({
            runtimeRoot: this.runtimeRoot, key: 'model', candidates: MODEL_CANDIDATES, fallback: MODEL_URL,
            dest: modelFile, signal, proxy,
            onStatus: (text) => this._setStatus('modelStatus', { phase: 'running', pct: 0, text }),
            onProgress: (done, total) => this._setStatus('modelStatus', { phase: 'running', pct: downloadPct(done, total), text: 'downloading model…' }),
          })
        }
        if (signal.aborted) return
        const packageDir = await resolvePackageDataDir(python)
        extractArgosModel(modelFile, packageDir)
      }
      this.argosCheckedAt = 0 // 下次 translate 立即重新解析 worker
      this._setStatus('modelStatus', { phase: 'ready', pct: 100, text: 'model installed' }, true)
    } catch (error) {
      this._debugLog(`install failed: ${error?.message || error}`)
      this._setStatus('modelStatus', { phase: 'failed', text: `${String(error?.message || error).slice(0, 120)} | ${manual}` }, true)
    } finally {
      this._endSetup()
    }
  }

  /**
   * llama 模型安装（纯 Node）：下载 llama.cpp 二进制（共享）→ 下载指定 GGUF 模型 →
   * 逐个更新 llamaStatus（installed 映射 + 当前动作进度）。
   */
  async _runLlamaInstall(modelId = '') {
    if (this._setup) return
    this._beginSetup()
    const signal = this.lifetime.signal
    const model = resolveLlamaModel(modelId)
    const manual = (() => {
      const paths = resolveLlamaPaths({ runtimeRoot: this.runtimeRoot, serverPath: this.config.llamaServerPath || '', modelPath: this.config.llamaModelPath || '', modelId: model.id })
      return `manual: save ${model.urls[0]} as ${paths.model} and click install again`
    })()
    const installed = this._llamaInstalledMap()
    this._setStatus('llamaStatus', { phase: 'running', model: model.id, pct: 0, text: 'starting…', installed }, true)
    try {
      await ensureLlamaRuntime({
        runtimeRoot: this.runtimeRoot,
        serverPath: this.config.llamaServerPath || '',
        modelPath: this.config.llamaModelPath || '',
        modelId: model.id,
        signal,
        // 下载过程频繁回调：installed 映射固定为安装前快照，避免每帧 stat 文件。
        onStatus: (text, pct = 0) => this._setStatus('llamaStatus', { phase: 'running', model: model.id, pct, text, installed }),
      })
      if (signal.aborted) return
      this.llamaCheckedAt = 0
      // 下载完自动切到该模型并启动 llama-server（按该模型自己的上下文大小）。
      await this._writeVolatileConfig('llamaModel', model.id)
      if (this.llamaWorker && (this.llamaWorkerModelId !== model.id || this.llamaWorkerCtxSize !== this._contextForModel(model.id))) {
        this._stopLlamaWorker()
      }
      this._setLlamaStatus({ phase: 'idle', model: model.id, pct: 100, text: 'model installed' }, true)
      try {
        await this._resolveLlama({ entry: model, allowMismatch: true })
        if (this.llamaWorker && this.llamaWorkerModelId === model.id) {
          this._setLlamaStatus({ phase: 'idle', model: model.id, pct: 100, text: 'model started' }, true)
        }
      } catch (error) {
        this._debugLog(`llama auto-start after install failed: ${error?.message || error}`)
      }
    } catch (error) {
      this._debugLog(`llama install failed: ${error?.message || error}`)
      this._setLlamaStatus({ phase: 'failed', model: model.id, text: `${String(error?.message || error).slice(0, 120)} | ${manual}` }, true)
    } finally {
      this._endSetup()
    }
  }

  /** 删除指定 llama 模型文件（保留共享二进制与其他模型）；若常驻进程正在用该模型则先停掉。 */
  async _runLlamaRemove(modelId = '') {
    if (this._setup) return
    this._beginSetup()
    const model = resolveLlamaModel(modelId)
    this._setLlamaStatus({ phase: 'removing', model: model.id, pct: 0, text: 'removing…' }, true)
    try {
      if (this.llamaWorker && (this.llamaWorkerModelId === model.id || !this.llamaWorkerModelId)) {
        this._stopLlamaWorker()
      }
      this.llamaCheckedAt = 0
      if (this.config.llamaModelPath) {
        throw new Error('llamaModelPath is configured explicitly; remove that file manually')
      }
      removeLlamaModel(this.runtimeRoot, model.id)
      const installed = this._llamaInstalledMap()
      // 删除的是当前使用模型时，若本地还有其它已装模型则自动切过去；否则保留档位（行仍在，可重新下载）。
      if (this._llamaModelId() === model.id) {
        const next = LLAMA_MODELS.find((item) => item.id !== model.id && installed[item.id])
        if (next) await this._writeVolatileConfig('llamaModel', next.id)
      }
      this._setLlamaStatus({ phase: 'idle', model: model.id, pct: 0, text: 'model removed' }, true)
    } catch (error) {
      this._debugLog(`llama remove failed: ${error?.message || error}`)
      this._setLlamaStatus({ phase: 'failed', model: model.id, text: String(error?.message || error).slice(0, 200) }, true)
    } finally {
      this._endSetup()
    }
  }
}

// 供单测与诊断使用（不参与组合）。
export const __internals = {
  PLUGIN_DIR, ZH_TARGET_RE, existsSync, join, probePython, probeAnyPython, probeSystemPython,
  ARGOS_RETRY_AFTER_MS, LLAMA_RETRY_AFTER_MS, isChineseDominant, parseModelAction, patchModelStatus,
  LLAMA_MODELS,
}
