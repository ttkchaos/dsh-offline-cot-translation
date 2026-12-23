/**
 * llama.cpp 运行时 + 多模型 GGUF（lib/llama-models.js 清单）的获取/探测/清理（纯 Node）。
 *
 * 产物全部落在插件目录内：二进制 runtime/llama/bin/（压缩包缓存 .cache/），
 * 模型 runtime/llama/models/<file>（一个模型一个文件，可并存）。卸载清理脚本覆盖的
 * runtime/、.cache/ 能带走全部；插件页「删除」按模型删单个文件（保留共享二进制），
 * 卸载清理/彻底移除可用 removeLlamaRuntime。
 *
 * 许可：llama.cpp 为 MIT；目录内模型权重均为 Apache-2.0（均不随仓库分发，运行时下载）。
 */
import { createHash } from 'node:crypto'
import { chmodSync, createReadStream, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { downloadModel, extractZip, pickDownloadLine, runChild } from './model-install.js'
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

/** 插件内运行时/模型目录/压缩包路径。 */
export function llamaPaths(pluginDir, { platform = process.platform, arch = process.arch } = {}) {
  const dir = join(pluginDir, 'runtime', 'llama')
  const binDir = join(dir, 'bin')
  const modelsDir = join(dir, 'models')
  const assetName = llamaAssetFor(platform, arch)
  return {
    dir,
    binDir,
    server: join(binDir, llamaServerBinaryName(platform)),
    modelsDir,
    assetName,
    archive: assetName ? join(pluginDir, '.cache', assetName) : null,
  }
}

/** 单个模型在 modelsDir 下的默认文件路径。 */
export function llamaModelPathFor(pluginDir, modelId) {
  const model = resolveLlamaModel(modelId)
  return join(llamaPaths(pluginDir).modelsDir, model.file)
}

/** 用户显式配置优先（llamaServerPath / llamaModelPath），否则用插件内默认位置。 */
export function resolveLlamaPaths({ pluginDir, serverPath = '', modelPath = '', modelId = '' } = {}) {
  const base = llamaPaths(pluginDir)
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

/** 下载进度回调按百分比跳变节流（下载器按数据块回调，逐块刷新状态过密）。 */
function withPctProgress(onStatus, label) {
  let lastPct = -1
  return (done, total) => {
    const pct = total > 0 ? Math.min(99, Math.round((done * 100) / total)) : 0
    if (pct === lastPct) return
    lastPct = pct
    onStatus(`${label} ${pct}%`, pct)
  }
}

function fileMatchesModel(file, expectedBytes) {  try {
    return statSync(file).size >= expectedBytes
  } catch {
    return false
  }
}

/** 指定模型是否已安装（二进制 + 该模型文件完整；自定义模型路径只查存在且非空）。 */
export function probeLlamaInstalled({ pluginDir, serverPath = '', modelPath = '', modelId = '' } = {}) {
  const paths = resolveLlamaPaths({ pluginDir, serverPath, modelPath, modelId })
  if (!existsSync(paths.server)) return false
  if (paths.customModel) {
    try { return statSync(paths.model).size > 1024 * 1024 } catch { return false }
  }
  return fileMatchesModel(paths.model, paths.modelEntry.bytes)
}

/** 清单内每个模型的安装态映射 { [id]: boolean }（客户端逐模型显示已下载/未下载）。 */
export function probeInstalledMap(pluginDir, { serverPath = '', modelPath = '' } = {}) {
  const map = {}
  for (const model of [...LLAMA_MODELS]) {
    map[model.id] = probeLlamaInstalled({ pluginDir, serverPath, modelPath, modelId: model.id })
  }
  return map
}

/**
 * 确保 llama.cpp 二进制与指定 GGUF 模型就绪：缺哪个下哪个（线路测速 + 代理自动检测），
 * 压缩包缓存到 .cache/；onStatus(text, pct) 报进度。返回 { server, model, modelId }。
 */
export async function ensureLlamaRuntime({
  pluginDir,
  serverPath = '',
  modelPath = '',
  modelId = '',
  signal,
  onStatus = () => {},
} = {}) {
  const paths = resolveLlamaPaths({ pluginDir, serverPath, modelPath, modelId })
  const proxy = detectProxy()

  if (!existsSync(paths.server)) {
    if (paths.customServer) throw new Error(`llama-server not found: ${paths.server}`)
    const assetName = paths.assetName
    if (!assetName) throw new Error(`unsupported platform for llama.cpp binary: ${process.platform}/${process.arch}; set llamaServerPath manually`)
    const url = `${LLAMA_RELEASE_BASE}/${assetName}`
    const mirror = `${LLAMA_RELEASE_MIRROR}/${assetName}`
    if (!existsSync(paths.archive)) {
      onStatus('downloading llama.cpp…', 0)
      const hit = await pickDownloadLine({
        pluginDir, key: 'llama-bin', candidates: [url, mirror], fallback: mirror, proxy, onStatus,
      })
      await downloadModel({
        url: hit.url,
        dest: paths.archive,
        signal,
        proxy: hit.via === 'proxy' ? proxy : null,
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

  const installed = paths.customModel
    ? (() => { try { return statSync(paths.model).size > 1024 * 1024 } catch { return false } })()
    : fileMatchesModel(paths.model, paths.modelEntry.bytes)
  const downloadModelFile = async () => {
    onStatus('downloading model…', 0)
    const model = paths.modelEntry
    const hit = await pickDownloadLine({
      pluginDir, key: `llama-model-${model.id}`, candidates: [...model.urls], fallback: model.urls[0], proxy, onStatus,
    })
    await downloadModel({
      url: hit.url,
      dest: paths.model,
      signal,
      proxy: hit.via === 'proxy' ? proxy : null,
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

/** 删除单个模型文件（保留共享 llama-server 二进制与其他模型）；只删除插件目录内默认路径，不碰用户自定义路径。 */
export function removeLlamaModel(pluginDir, modelId) {
  const model = getLlamaModel(modelId) ?? resolveLlamaModel(modelId)
  const file = join(llamaPaths(pluginDir).modelsDir, model.file)
  rmSync(file, { force: true })
  rmSync(`${file}.part`, { force: true })
  return file
}

/** 删除整个 llama 运行时（二进制 + 全部模型 + 二进制压缩包缓存）。 */
export function removeLlamaRuntime(pluginDir) {
  const paths = llamaPaths(pluginDir)
  rmSync(paths.dir, { recursive: true, force: true })
  if (paths.archive) rmSync(paths.archive, { force: true })
  return paths.dir
}
