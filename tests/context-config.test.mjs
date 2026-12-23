/**
 * 每模型上下文配置、引擎模式与常驻进程回收条件测试（无真实模型，纯逻辑）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register(new URL('./stubs/peer-loader.mjs', import.meta.url))
const { default: OfflineTranslator } = await import('../index.js')

function makeInstance(config = {}, overrides = {}) {
  const inst = Object.create(OfflineTranslator.prototype)
  inst.config = {
    engine: 'llama',
    llamaModel: 'hy-mt3-1.8b',
    llamaContexts: '{}',
    ...config,
  }
  inst._debugLog = () => {}
  inst.runtimeRoot = '' // 绕过构造器的测试实例：探测类调用按空根目录处理
  Object.assign(inst, overrides)
  return inst
}

test('_engineMode：llama 默认；argos 为兜底；旧值 auto 等同 llama', () => {
  assert.equal(makeInstance()._engineMode(), 'llama')
  assert.equal(makeInstance({ engine: 'argos' })._engineMode(), 'argos')
  assert.equal(makeInstance({ engine: 'auto' })._engineMode(), 'llama')
  assert.equal(makeInstance({ engine: 'LLAMA' })._engineMode(), 'llama')
})

test('_contextForModel：各模型独立上下文配置，非法值回退模型默认档位', () => {
  const inst = makeInstance({ llamaContexts: '{"hy-mt3-1.8b":16384,"qwen3-0.6b":2048}' })
  assert.equal(inst._contextForModel('hy-mt3-1.8b'), 16384)
  assert.equal(inst._contextForModel('qwen3-0.6b'), 2048)
  const bad = makeInstance({ llamaContexts: '{"hy-mt3-1.8b":99999,"qwen3-0.6b":"x"}' })
  assert.equal(bad._contextForModel('hy-mt3-1.8b'), 16384)
  assert.equal(bad._contextForModel('qwen3-0.6b'), 8192)
  assert.equal(makeInstance({ llamaContexts: 'not json' })._contextForModel('qwen3-0.6b'), 8192)
})

test('_maybeStopLlama：切引擎/切模型/改上下文都会回收常驻进程；一致则保留', () => {
  const makeWorker = () => ({ stopped: false, stop() { this.stopped = true } })
  const setup = (config) => {
    const worker = makeWorker()
    const inst = makeInstance(config, {
      llamaWorker: worker,
      llamaWorkerModelId: 'qwen3-0.6b',
      llamaWorkerCtxSize: 4096,
    })
    return { inst, worker }
  }
  // 引擎切到兜底 → 停止
  let { inst, worker } = setup({ engine: 'argos', llamaModel: 'qwen3-0.6b', llamaContexts: '{"qwen3-0.6b":4096}' })
  inst._maybeStopLlama()
  assert.equal(worker.stopped, true)
  assert.equal(inst.llamaWorker, null)

  // 切换模型 → 停止
  ;({ inst, worker } = setup({ engine: 'llama', llamaModel: 'hy-mt3-1.8b' }))
  inst._maybeStopLlama()
  assert.equal(worker.stopped, true)

  // 修改上下文 → 停止
  ;({ inst, worker } = setup({ engine: 'llama', llamaModel: 'qwen3-0.6b', llamaContexts: '{"qwen3-0.6b":8192}' }))
  inst._maybeStopLlama()
  assert.equal(worker.stopped, true)

  // 全部一致 → 保留
  ;({ inst, worker } = setup({ engine: 'llama', llamaModel: 'qwen3-0.6b', llamaContexts: '{"qwen3-0.6b":4096}' }))
  inst._maybeStopLlama()
  assert.equal(worker.stopped, false)
  assert.ok(inst.llamaWorker)
})

test('_writeVolatileConfig：无配置代理时直接写内存对象；有 set() 代理时走 set()', async () => {
  const plain = makeInstance()
  assert.equal(await plain._writeVolatileConfig('llamaModel', 'qwen3-0.6b'), true)
  assert.equal(plain.config.llamaModel, 'qwen3-0.6b')

  let stored = ''
  const ref = makeInstance({ llamaModel: { get: () => stored, set: (v) => { stored = v } } })
  assert.equal(await ref._writeVolatileConfig('llamaModel', 'hy-mt3-1.8b'), true)
  assert.equal(stored, 'hy-mt3-1.8b')
})
