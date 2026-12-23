/**
 * llama.cpp 运行时 + 多模型 GGUF（lib/llama-models.js 清单）的获取/探测/清理（纯 Node）。
 *
 * 产物落在**持久运行时目录**（resolveRuntimeRoot：显式配置 llamaDir > 上溯 profile 根的
 * data/dsh-offline-cot-translation/runtime > 插件目录 runtime）：二进制 llama/bin/
 * （压缩包缓存 .cache/），模型 llama/models/<file>（一个模型一个文件，可并存）。
 * 持久目录跨 git 卸载/重装保留——重装不重新下载模型；插件页「删除」按模型删单个文件
 * （保留共享二进制），removeLlamaRuntime 删整个运行时目录。
 *
 * 许可：llama.cpp 为 MIT；目录内模型权重均为 Apache-2.0（均不随仓库分发，运行时下载）。
 */
import { createHash } from 'node:crypto'
import { chmodSync, createReadStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { downloadViaLine, extractZip, runChild, withPctProgress } from './model-install.js'
import { detectProxy } from './net-lines.js'
import { LLAMA_MODELS, LLAMA_MODEL_SHA256, getLlamaModel, resolveLlamaModel } from './llama-models.js'

/** 固定的 llama.cpp 构建标签：模型架构（hunyuan-dense / qwen3）需要较新构建，钉住避免上游改名。 */
export const LLAMA_BUILD_TAG = 'b13642'
const LLAMA_RELEASE_BASE = `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_BUILD_TAG}`
/** 国内/受限网络镜像（拉 GitHub release 资产失败时兜底）。 */
const LLAMA_RELEASE_MIRROR = `https://gh-proxy.com/${LLAMA_RELEASE_BASE}`

/** 当前平台对应的 llama.cpp CPU 构建压缩包名；不支持的平台返回 null。 */
export function llamaAssetFor(platform = process.platform, arch = process.arch) {
  const tag = LLAMA_BUILD_TAG
  if (platform === 'win32') {
    if (arch === 'arm64') return `llama-${tag}-bin-win-cpu-arm64.zip`
    return `llama-${tag}-bin-win-cpu-x64.zip`
  }
  if (platform === 'darwin') {
    return arch === 'arm64' ? `llama-${tag}-bin-macos-arm64.tar.gz` : null
  }
  if (platform === 'linux') {
    return arch === 'arm64' ? `llama-${tag}-bin-ubuntu-arm64.tar.gz` : `llama-${tag}-bin-ubuntu-x64.tar.gz`
  }
  return null
}

export function llamaServerBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'llama-server.exe' : 'llama-server'
}

/** 文件 sha256（流式读取，4MB 块）；读取失败返回 ''（调用方按「无法校验」处理）。 */
export function sha256OfFile(file) {
  return new Promise((resolve) => {
    try {
      const hash = createHash('sha256')
      const rs = createReadStream(file, { highWaterMark: 4 * 1024 * 1024 })
      rs.on('data', (chunk) => hash.update(chunk))
      rs.on('end', () => resolve(hash.digest('hex')))
      rs.on('error', () => resolve(''))
    } catch { resolve('') }
  })
}

/**
 * 持久运行时根目录：显式配置（llamaDir）优先；否则从插件目录上溯找含 cordis.patch.yml
 * 的 profile 根，取 <profile>/data/dsh-offline-cot-translation/runtime；找不到回退
 * <pluginDir>/runtime。git 卸载/重装会清空插件目录，持久目录保证模型与二进制不重下。
 */
export function resolveRuntimeRoot(pluginDir, explicit = '') {
  const trimmed = typeof explicit === 'string' ? explicit.trim() : ''
  if (trimmed) return trimmed
  let dir = pluginDir
  for (let depth = 0; depth < 10; depth += 1) {
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
    if (existsSync(join(dir, 'cordis.patch.yml'))) return join(dir, 'data', 'dsh-offline-cot-translation', 'runtime')
  }
  return join(pluginDir, 'runtime')
}

/**
 * 迁移：插件目录内存在旧运行时（git 安装时代的 runtime/）且持久目录尚空 → 逐条 move
 * （同盘 rename，零拷贝）。返回 { migrated, from, to } 或 null。
 */
export function migrateRuntimeInto(pluginDir, runtimeRoot) {
  const src = join(pluginDir, 'runtime')
  if (src === runtimeRoot || !existsSync(src)) return null
  if (existsSync(join(runtimeRoot, 'llama')) || existsSync(join(runtimeRoot, 'python-embed'))) return null
  mkdirSync(runtimeRoot, { recursive: true })
  for (const name of readdirSync(src)) {
    const dst = join(runtimeRoot, name)
    if (existsSync(dst)) continue
    renameSync(join(src, name), dst)
  }
  const cacheSrc = join(pluginDir, '.cache')
  const cacheDst = join(runtimeRoot, '.cache')
  if (existsSync(cacheSrc) && !existsSync(cacheDst)) renameSync(cacheSrc, cacheDst)
  return { migrated: true, from: src, to: runtimeRoot }
}

/** 持久运行时目录下的 llama 二进制/模型/压缩包路径。 */
export function llamaPaths(runtimeRoot, { platform = process.platform, arch = process.arch } = {}) {
  const dir = join(runtimeRoot, 'llama')
  const binDir = join(dir, 'bin')
  const modelsDir = join(dir, 'models')
  const assetName = llamaAssetFor(platform, arch)
  return {
    dir,
    binDir,
    server: join(binDir, llamaServerBinaryName(platform)),
    modelsDir,
    assetName,
    archive: assetName ? join(runtimeRoot, '.cache', assetName) : null,
  }
}

/** 单个模型在 modelsDir 下的默认文件路径。 */
export function llamaModelPathFor(runtimeRoot, modelId) {
  const model = resolveLlamaModel(modelId)
  return join(llamaPaths(runtimeRoot).modelsDir, model.file)
}

/** 用户显式配置优先（llamaServerPath / llamaModelPath），否则用插件内默认位置。 */
export function resolveLlamaPaths({ runtimeRoot, serverPath = '', modelPath = '', modelId = '' } = {}) {
  const base = llamaPaths(runtimeRoot)
  const customServer = typeof serverPath === 'string' && serverPath.trim() !== ''
  const customModel = typeof modelPath === 'string' && modelPath.trim() !== ''
  const model = resolveLlamaModel(modelId)
  return {
    ...base,
    server: customServer ? serverPath.trim() : base.server,
    model: customModel ? modelPath.trim() : join(base.modelsDir, model.file),
    modelEntry: model,
    customServer,
    customModel,
  }
}

function fileMatchesModel(file, expectedBytes) {
  try {
    return statSync(file).size >= expectedBytes
  } catch {
    return false
  }
}

/** 单模型就绪判定：自定义路径 = 存在且 >1MB；清单模型 = 大小 ≥ 清单字节数（探测与下载路径共用）。 */
function modelFileReady(paths) {
  if (paths.customModel) {
    try { return statSync(paths.model).size > 1024 * 1024 } catch { return false }
  }
  return fileMatchesModel(paths.model, paths.modelEntry.bytes)
}

/** 指定模型是否已安装（二进制 + 该模型文件完整；自定义模型路径只查存在且非空）。 */
export function probeLlamaInstalled({ runtimeRoot, serverPath = '', modelPath = '', modelId = '' } = {}) {
  const paths = resolveLlamaPaths({ runtimeRoot, serverPath, modelPath, modelId })
  if (!existsSync(paths.server)) return false
  return modelFileReady(paths)
}

/** 清单内每个模型的安装态映射 { [id]: boolean }（客户端逐模型显示已下载/未下载）。 */
export function probeInstalledMap(runtimeRoot, { serverPath = '', modelPath = '' } = {}) {
  const map = {}
  for (const model of [...LLAMA_MODELS]) {
    map[model.id] = probeLlamaInstalled({ runtimeRoot, serverPath, modelPath, modelId: model.id })
  }
  return map
}

/**
 * 确保 llama.cpp 二进制与指定 GGUF 模型就绪：缺哪个下哪个（线路测速 + 代理自动检测），
 * 压缩包缓存到 .cache/；onStatus(text, pct) 报进度。返回 { server, model, modelId }。
 */
export async function ensureLlamaRuntime({
  runtimeRoot,
  serverPath = '',
  modelPath = '',
  modelId = '',
  signal,
  onStatus = () => {},
} = {}) {
  const paths = resolveLlamaPaths({ runtimeRoot, serverPath, modelPath, modelId })
  const proxy = detectProxy()

  if (!existsSync(paths.server)) {
    if (paths.customServer) throw new Error(`llama-server not found: ${paths.server}`)
    const assetName = paths.assetName
    if (!assetName) throw new Error(`unsupported platform for llama.cpp binary: ${process.platform}/${process.arch}; set llamaServerPath manually`)
    const url = `${LLAMA_RELEASE_BASE}/${assetName}`
    const mirror = `${LLAMA_RELEASE_MIRROR}/${assetName}`
    if (!existsSync(paths.archive)) {
      onStatus('downloading llama.cpp…', 0)
      await downloadViaLine({
        runtimeRoot, key: 'llama-bin', candidates: [mirror, url], fallback: mirror,
        dest: paths.archive, signal, proxy, onStatus,
        onProgress: withPctProgress(onStatus, 'downloading llama.cpp…'),
      })
    }
    onStatus('extracting llama.cpp…', 0)
    mkdirSync(paths.binDir, { recursive: true })
    if (assetName.endsWith('.zip')) {
      extractZip(paths.archive, paths.binDir)
    } else {
      await runChild('tar', ['-xzf', paths.archive, '-C', paths.binDir], { signal })
    }
    if (!existsSync(paths.server)) throw new Error(`llama-server not found after extract: ${paths.server}`)
    if (process.platform !== 'win32') {
      try { chmodSync(paths.server, 0o755) } catch { /* 无权限时由运行失败提示 */ }
    }
  }

  const installed = modelFileReady(paths)
  const downloadModelFile = async () => {
    onStatus('downloading model…', 0)
    const model = paths.modelEntry
    await downloadViaLine({
      runtimeRoot, key: `llama-model-${model.id}`, candidates: [...model.urls], fallback: model.urls[0],
      dest: paths.model, signal, proxy, onStatus,
      onProgress: withPctProgress(onStatus, 'downloading model…'),
    })
  }
  if (!installed) {
    if (paths.customModel) throw new Error(`llama model not found: ${paths.model}`)
    await downloadModelFile()
  }
  // 完整性校验：清单 sha256 已知且失配（同尺寸损坏 / 盘坏道）→ 删除重下一次；
  // 仍失配则报错（好过让坏权重进推理进程）。自定义模型路径无清单条目，只查大小。
  const expectedSha = paths.customModel ? '' : (LLAMA_MODEL_SHA256[paths.modelEntry.id] ?? '')
  if (expectedSha) {
    const sha = await sha256OfFile(paths.model)
    if (sha && sha !== expectedSha) {
      onStatus('checksum mismatch, re-downloading model…', 0)
      rmSync(paths.model, { force: true })
      await downloadModelFile()
      const sha2 = await sha256OfFile(paths.model)
      if (sha2 && sha2 !== expectedSha) throw new Error(`llama model checksum mismatch after re-download: ${paths.model}`)
    }
  }
  return { server: paths.server, model: paths.model, modelId: paths.modelEntry.id }
}

/** 删除单个模型文件（保留共享 llama-server 二进制与其他模型）；只删除运行时目录内默认路径，不碰用户自定义路径。 */
export function removeLlamaModel(runtimeRoot, modelId) {
  const model = getLlamaModel(modelId) ?? resolveLlamaModel(modelId)
  const file = join(llamaPaths(runtimeRoot).modelsDir, model.file)
  rmSync(file, { force: true })
  rmSync(`${file}.part`, { force: true })
  return file
}

/** 删除整个 llama 运行时（二进制 + 全部模型 + 二进制压缩包缓存）。 */
export function removeLlamaRuntime(runtimeRoot) {
  const paths = llamaPaths(runtimeRoot)
  rmSync(paths.dir, { recursive: true, force: true })
  if (paths.archive) rmSync(paths.archive, { force: true })
  return paths.dir
}
