import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  llamaPaths, llamaModelPathFor, llamaServerBinaryName, llamaAssetFor,
  probeLlamaInstalled, probeInstalledMap, removeLlamaModel, resolveLlamaPaths,
  resolveRuntimeRoot, migrateRuntimeInto,
} from '../lib/llama-install.js'
import { DEFAULT_LLAMA_MODEL_ID, LLAMA_MODELS, estimateLlamaMemory, getLlamaModel, resolveLlamaModel } from '../lib/llama-models.js'

test('模型清单：默认 Hy-MT3，Qwen3-0.6B 轻量测试档，许可证均明确', () => {
  assert.equal(DEFAULT_LLAMA_MODEL_ID, 'hy-mt3-1.8b')
  assert.equal(LLAMA_MODELS.length >= 2, true)
  for (const model of LLAMA_MODELS) {
    assert.ok(model.id && model.name && model.file.endsWith('.gguf'))
    assert.ok(model.bytes > 100 * 1024 * 1024)
    assert.equal(model.license, 'Apache-2.0')
    assert.ok(model.urls.length >= 2)
    assert.ok(model.urls.every((u) => u.endsWith(model.file)))
    // KV 估算公式：2(K/V) × layers × kvHeads × headDim × 2(f16)
    assert.equal(model.kvBytesPerToken, 2 * model.layers * model.kvHeads * model.headDim * 2)
    assert.ok(model.contexts.includes(model.defaultContext))
  }
  assert.equal(getLlamaModel('QWEN3-0.6B').id, 'qwen3-0.6b')
  assert.equal(resolveLlamaModel('nope').id, DEFAULT_LLAMA_MODEL_ID)
})

test('上下文内存估算：Hy 64KiB/token、Qwen 112KiB/token；含权重与固定缓冲', () => {
  const hy = estimateLlamaMemory('hy-mt3-1.8b', 8192)
  assert.equal(hy.kvBytes, 8192 * 65536) // 512 MiB
  assert.equal(hy.totalBytes, 1348432160 + hy.kvBytes + 128 * 1024 * 1024)
  const qwen = estimateLlamaMemory('qwen3-0.6b', 4096)
  assert.equal(qwen.kvBytes, 4096 * 114688) // 448 MiB
  // 非法上下文回退模型默认档位
  assert.equal(estimateLlamaMemory('qwen3-0.6b', 9999).contextTokens, 8192)
  assert.equal(estimateLlamaMemory('hy-mt3-1.8b', 9999).contextTokens, 16384)
  assert.equal(estimateLlamaMemory('missing', 8192), null)
})

test('llamaAssetFor：Windows x64 / arm64、macOS arm64、Linux x64；未知平台 null', () => {
  assert.equal(llamaAssetFor('win32', 'x64'), 'llama-b13642-bin-win-cpu-x64.zip')
  assert.equal(llamaAssetFor('win32', 'arm64'), 'llama-b13642-bin-win-cpu-arm64.zip')
  assert.equal(llamaAssetFor('darwin', 'arm64'), 'llama-b13642-bin-macos-arm64.tar.gz')
  assert.equal(llamaAssetFor('darwin', 'x64'), null)
  assert.equal(llamaAssetFor('linux', 'x64'), 'llama-b13642-bin-ubuntu-x64.tar.gz')
  assert.equal(llamaAssetFor('freebsd', 'x64'), null)
  assert.equal(llamaServerBinaryName('win32'), 'llama-server.exe')
  assert.equal(llamaServerBinaryName('linux'), 'llama-server')
})

test('路径与安装探测：二进制 + 模型文件完整才算已安装，多模型互不影响', () => {
  const dir = mkdtempSync(join(tmpdir(), 'llama-probe-'))
  const paths = llamaPaths(dir)
  assert.equal(paths.server.endsWith('llama-server.exe') || paths.server.endsWith('llama-server'), true)
  assert.equal(llamaModelPathFor(dir, 'qwen3-0.6b'), join(paths.modelsDir, 'Qwen3-0.6B-Q4_K_M.gguf'))
  assert.equal(probeLlamaInstalled({ runtimeRoot: dir, modelId: 'qwen3-0.6b' }), false)

  mkdirSync(paths.binDir, { recursive: true })
  writeFileSync(paths.server, 'exe')
  assert.equal(probeLlamaInstalled({ runtimeRoot: dir, modelId: 'qwen3-0.6b' }), false, '只有二进制不算已安装')

  mkdirSync(paths.modelsDir, { recursive: true })
  const qwen = getLlamaModel('qwen3-0.6b')
  writeFileSync(join(paths.modelsDir, qwen.file), Buffer.alloc(16))
  assert.equal(probeLlamaInstalled({ runtimeRoot: dir, modelId: 'qwen3-0.6b' }), false, '半截文件不算已安装')

  // 用统一 size 判定：伪造足够大的稀疏文件验证安装探测（无需真实模型）。
  const probeDir = mkdtempSync(join(tmpdir(), 'llama-probe2-'))
  const probePaths = llamaPaths(probeDir)
  mkdirSync(probePaths.binDir, { recursive: true })
  mkdirSync(probePaths.modelsDir, { recursive: true })
  writeFileSync(probePaths.server, 'exe')
  writeFileSync(join(probePaths.modelsDir, qwen.file), '')
  // 直接验证自定义路径分支（真实大小 >1MB 才算，sparse 文件在 Windows tmpdir 上稳定）。
  const customModel = join(probeDir, 'custom.gguf')
  writeFileSync(customModel, Buffer.alloc(2 * 1024 * 1024))
  assert.equal(probeLlamaInstalled({ runtimeRoot: probeDir, modelPath: customModel }), true)
  const map = probeInstalledMap(probeDir, { modelPath: customModel })
  assert.equal(map['hy-mt3-1.8b'], true)
})

test('removeLlamaModel 只删该模型文件与 .part，保留二进制和其他模型', () => {
  const dir = mkdtempSync(join(tmpdir(), 'llama-remove-'))
  const paths = llamaPaths(dir)
  mkdirSync(paths.binDir, { recursive: true })
  mkdirSync(paths.modelsDir, { recursive: true })
  writeFileSync(paths.server, 'exe')
  const qwenFile = join(paths.modelsDir, getLlamaModel('qwen3-0.6b').file)
  const hyFile = join(paths.modelsDir, getLlamaModel('hy-mt3-1.8b').file)
  writeFileSync(qwenFile, 'model')
  writeFileSync(`${qwenFile}.part`, 'partial')
  writeFileSync(hyFile, 'other')
  removeLlamaModel(dir, 'qwen3-0.6b')
  assert.equal(existsSync(qwenFile), false)
  assert.equal(existsSync(`${qwenFile}.part`), false)
  assert.equal(existsSync(hyFile), true)
  assert.equal(existsSync(paths.server), true)
})

test('resolveLlamaPaths：显式 serverPath/modelPath 覆盖默认位置', () => {
  const dir = mkdtempSync(join(tmpdir(), 'llama-resolve-'))
  const custom = resolveLlamaPaths({ runtimeRoot: dir, serverPath: 'custom/llama-server.exe', modelPath: 'custom/m.gguf', modelId: 'qwen3-0.6b' })
  assert.equal(custom.server, 'custom/llama-server.exe')
  assert.equal(custom.model, 'custom/m.gguf')
  assert.equal(custom.customServer, true)
  assert.equal(custom.customModel, true)
  const dflt = resolveLlamaPaths({ runtimeRoot: dir, modelId: 'qwen3-0.6b' })
  assert.equal(dflt.customServer, false)
  assert.ok(dflt.model.endsWith('Qwen3-0.6B-Q4_K_M.gguf'))
})

test('resolveRuntimeRoot：显式配置优先；上溯 cordis.patch.yml 取 profile data 目录；找不到回退插件目录', () => {
  assert.equal(resolveRuntimeRoot('C:\\plug', 'C:\\custom'), 'C:\\custom', '显式 llamaDir 优先')
  const profile = mkdtempSync(join(tmpdir(), 'llama-profile-'))
  writeFileSync(join(profile, 'cordis.patch.yml'), '')
  const pluginDir = join(profile, 'node_modules', '@local', 'plug')
  mkdirSync(pluginDir, { recursive: true })
  assert.equal(resolveRuntimeRoot(pluginDir), join(profile, 'data', 'dsh-offline-cot-translation', 'runtime'))
  const orphan = mkdtempSync(join(tmpdir(), 'llama-orphan-'))
  assert.equal(resolveRuntimeRoot(orphan), join(orphan, 'runtime'), '无 profile 标记回退插件目录')
})

test('migrateRuntimeInto：旧运行时逐条迁入持久目录；目标已占用或源缺失返回 null', () => {
  const pluginDir = mkdtempSync(join(tmpdir(), 'llama-mig-'))
  const runtimeRoot = join(pluginDir, 'persistent', 'runtime')
  mkdirSync(join(pluginDir, 'runtime', 'llama', 'models'), { recursive: true })
  writeFileSync(join(pluginDir, 'runtime', 'llama', 'llama-server.pid'), '1')
  mkdirSync(join(pluginDir, '.cache'), { recursive: true })
  writeFileSync(join(pluginDir, '.cache', 'net-lines.json'), '{}')
  const moved = migrateRuntimeInto(pluginDir, runtimeRoot)
  assert.equal(moved.migrated, true)
  assert.equal(existsSync(join(runtimeRoot, 'llama', 'llama-server.pid')), true)
  assert.equal(existsSync(join(runtimeRoot, '.cache', 'net-lines.json')), true)
  assert.equal(existsSync(join(pluginDir, 'runtime', 'llama', 'llama-server.pid')), false, '源条目已迁走')
  assert.equal(migrateRuntimeInto(pluginDir, runtimeRoot), null, '目标已占用不再迁')
  const empty = mkdtempSync(join(tmpdir(), 'llama-mig2-'))
  assert.equal(migrateRuntimeInto(empty, join(empty, 'runtime')), null, '源缺失返回 null')
})
