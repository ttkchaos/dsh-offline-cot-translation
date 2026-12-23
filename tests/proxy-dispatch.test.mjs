/**
 * 回归测试：cordis 经 proxy 派发服务方法时，V8 的 ES 私有成员（#x）品牌检查
 * 会在 proxy receiver 上失败，调用方收到 "Receiver must be an instance of class
 * OfflineTranslator"。服务类因此禁止使用 # 私有成员（见 index.js 顶部注释）。
 * 本测试从源码与运行时两个方向钉死该约束。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { register } from 'node:module'

const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8')

// 插件目录无 node_modules（peer 依赖由宿主加载器注入），测试用 stub 解析钩子顶替。
register(new URL('./stubs/peer-loader.mjs', import.meta.url))
const { default: OfflineTranslator } = await import('../index.js')

test('服务类源码不得出现 ES 私有成员定义或访问（#x）', () => {
  assert.ok(!/(?:^|\n)\s*#\w+\s*[=(]/.test(SRC), '发现 # 私有成员定义：cordis proxy 派发下会抛品牌检查 TypeError')
  assert.ok(!/this\.#\w/.test(SRC), '发现 this.#x 私有成员访问：cordis proxy 派发下会抛品牌检查 TypeError')
})

test('公开成员经 cordis 式 proxy 派发全部存活（不抛品牌检查 TypeError）', async () => {
  // 绕过构造器（cordis Service 构造需要真实 ctx），手工装配方法所需字段。
  // 覆盖引擎探测为不可用，确保测试不拉起真实 argos / llama worker。
  const inst = Object.create(OfflineTranslator.prototype)
  inst.config = {
    maxTextChars: 4000,
    timeoutMs: 1000,
    engine: 'llama',
    llamaModel: 'hy-mt3-1.8b',
    llamaServerPath: '',
    llamaModelPath: '',
  }
  inst.lifetime = new AbortController()
  inst._llamaInstalled = () => false
  inst._resolveLlama = async () => null
  inst._resolveArgos = async () => null
  // 模拟 cordis 的派发形态：方法从 proxy 上取出并以 proxy 为 this 调用。
  const proxy = new Proxy(inst, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? (...args) => value.apply(receiver, args) : value
    },
  })
  assert.equal(proxy.maxTextChars, 4000)
  const providers = await proxy.availableProviders()
  assert.ok(Array.isArray(providers))
  assert.deepEqual(providers, [])
  // 业务级 TranslationError 是允许的；品牌检查 TypeError（name === 'TypeError'）不允许。
  assert.throws(() => proxy.resolve({ text: 'a'.repeat(5000), targetLanguage: 'zh' }), (err) => err.name === 'TranslationError')
  // resolve() 在请求未带 provider 时回退 'bing'（provider 配置键已删除）。
  const spec = proxy.resolve({ text: 'hello', targetLanguage: 'zh' })
  assert.equal(spec.provider, 'bing')
  assert.equal(spec.sourceLanguage, 'auto')
  // llama 不可用 + 非中文目标：业务级不可用错误，而不是 TypeError。
  inst.config.targetLanguage = 'fr'
  await assert.rejects(
    () => proxy.translate({ text: 'hello world', targetLanguage: 'zh' }),
    (err) => err.name === 'TranslationError' && err.code === 'TRANSLATION_UNAVAILABLE',
  )
})
