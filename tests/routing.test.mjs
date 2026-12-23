/**
 * 路由与多语言翻译管线测试：llama 主路径 → argos 兜底；目标语言提示词参数、
 * CJK 占位保护条件、行级缓存按 引擎|目标语言 隔离、错误口径。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { getLlamaModel } from '../lib/llama-models.js'
import { makePlaceholder } from '../lib/markdown.js'

register(new URL('./stubs/peer-loader.mjs', import.meta.url))
const { default: OfflineTranslator } = await import('../index.js')

function makeInstance(config = {}, overrides = {}) {
  const inst = Object.create(OfflineTranslator.prototype)
  inst.config = {
    maxTextChars: 4000,
    timeoutMs: 1000,
    llamaTimeoutMs: 2000,
    engine: 'llama',
    llamaModel: 'qwen3-0.6b',
    llamaContexts: '{}',
    targetLanguage: 'zh',
    showEnglish: false,
    argosFrom: 'en',
    argosTo: 'zh',
    ...config,
  }
  inst.lifetime = new AbortController()
  inst.lineCache = new Map()
  inst._debugLog = () => {}
  inst.runtimeRoot = '' // 绕过构造器的测试实例：探测类调用按空根目录处理（全未安装）
  Object.assign(inst, overrides)
  return inst
}

test('auto + llama 开启：按 targetLanguage 送译，非中文目标不占位 CJK，且忽略官方 spec 的 targetLanguage', async () => {
  const calls = []
  const worker = {
    translate: async (lines, options) => {
      calls.push({ lines: [...lines], options })
      return lines.map((line) => `[${options.targetLanguage}]${line}`)
    },
  }
  let argosCalls = 0
  const inst = makeInstance({ targetLanguage: 'ja' }, {
    _resolveLlama: async () => worker,
    _resolveArgos: async () => { argosCalls += 1; return null },
  })
  const out = await inst.translate({ text: 'Hello **world** 中文 please.', targetLanguage: 'zh' })
  assert.equal(argosCalls, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.targetLanguage, 'ja')
  // 非中文目标不再把中文片段占位：整行送译；强调仍受保护。
  assert.ok(calls[0].lines[0].includes('中文'), calls[0].lines[0])
  // 占位形态跟模型条目走（当前 qwen = brace）。
  const token = makePlaceholder(0, getLlamaModel(inst.config.llamaModel).placeholder)
  assert.ok(calls[0].lines[0].includes(token), calls[0].lines[0])
  assert.ok(out.includes('[ja]'), out)
  assert.ok(out.includes('**world**'), out)
})

test('行级缓存按目标语言隔离：同一行切语言会重新送 worker', async () => {
  const calls = []
  const worker = {
    translate: async (lines, options) => {
      calls.push(options.targetLanguage)
      return lines.map((line) => `${options.targetLanguage}:${line}`)
    },
  }
  const inst = makeInstance({ targetLanguage: 'ja' }, {
    _resolveLlama: async () => worker,
    _resolveArgos: async () => null,
  })
  const first = await inst.translate({ text: 'Hello world.', targetLanguage: 'zh' })
  assert.ok(first.startsWith('ja:'))
  inst.config.targetLanguage = 'ko'
  const second = await inst.translate({ text: 'Hello world.', targetLanguage: 'zh' })
  assert.ok(second.startsWith('ko:'))
  assert.deepEqual(calls, ['ja', 'ko'])
  // 切回同一语言命中缓存，不再调用 worker。
  inst.config.targetLanguage = 'ja'
  const third = await inst.translate({ text: 'Hello world.', targetLanguage: 'zh' })
  assert.equal(third, first)
  assert.deepEqual(calls, ['ja', 'ko'])
})

test('llama 不可用且目标为中文：自动回退 argos（en→zh），可用 showEnglish 开关', async () => {
  const worker = { translate: async (lines) => lines.map((line) => `AR:${line}`) }
  let llamaCalls = 0
  const inst = makeInstance({ engine: 'llama', targetLanguage: 'zh', showEnglish: true }, {
    _resolveLlama: async () => { llamaCalls += 1; return null },
    _resolveArgos: async () => worker,
  })
  const out = await inst.translate({ text: 'Hello world.', targetLanguage: 'zh' })
  assert.equal(llamaCalls, 1)
  assert.equal(out, 'AR:Hello world.\n\nHello world.')
})

test('兜底引擎（engine=argos）：忽略模型与目标语言下拉，强制走 argos', async () => {
  const argosWorker = { translate: async (lines) => lines.map((line) => `AR:${line}`) }
  let llamaCalls = 0
  const inst = makeInstance({ engine: 'argos', targetLanguage: 'ja' }, {
    _resolveLlama: async () => { llamaCalls += 1; return argosWorker },
    _resolveArgos: async () => argosWorker,
  })
  const out = await inst.translate({ text: 'Hello world.', targetLanguage: 'zh' })
  assert.equal(out, 'AR:Hello world.')
  assert.equal(llamaCalls, 0)
})

test('llama 不可用且目标非中文：报 TRANSLATION_UNAVAILABLE，不回退成中文', async () => {
  const inst = makeInstance({ targetLanguage: 'de' }, {
    _resolveLlama: async () => null,
    _resolveArgos: async () => { throw new Error('argos should not be used for non-Chinese targets') },
  })
  await assert.rejects(
    () => inst.translate({ text: 'Hello world.', targetLanguage: 'zh' }),
    (err) => err.name === 'TranslationError' && err.code === 'TRANSLATION_UNAVAILABLE' && /de/.test(err.message),
  )
})

test('llama 翻译失败且目标非中文：直接抛错；中文目标则继续走 argos 兜底', async () => {
  const badLlama = { translate: async () => { throw new Error('boom') } }
  const argosWorker = { translate: async (lines) => lines.map((line) => `AR:${line}`) }
  const nonZh = makeInstance({ targetLanguage: 'fr' }, {
    _resolveLlama: async () => badLlama,
    _resolveArgos: async () => argosWorker,
  })
  await assert.rejects(
    () => nonZh.translate({ text: 'Hello world.', targetLanguage: 'zh' }),
    (err) => err.name === 'TranslationError' && /fr/.test(err.message),
  )
  const zh = makeInstance({ targetLanguage: 'zh' }, {
    _resolveLlama: async () => badLlama,
    _resolveArgos: async () => argosWorker,
  })
  const out = await zh.translate({ text: 'Hello world.', targetLanguage: 'zh' })
  assert.equal(out, 'AR:Hello world.')
})

test('llama 模式下中文主导文本原样返回，不拉起 worker', async () => {
  let llamaCalls = 0
  const zh = makeInstance({ engine: 'llama', targetLanguage: 'zh' }, {
    _resolveLlama: async () => { llamaCalls += 1; return { translate: async (l) => l } },
  })
  const text = '这段思考内容本身是中文，无需翻译。'
  assert.equal(await zh.translate({ text, targetLanguage: 'zh' }), text)
  assert.equal(llamaCalls, 0)
})

test('原生模型路由名（deepseek-*）也受理：resolve/translate 都走离线引擎，未知名才拒', async () => {
  const calls = []
  const worker = { translate: async (lines, options) => { calls.push(options.targetLanguage); return lines.map((l) => `Z:${l}`) } }
  const inst = makeInstance({ targetLanguage: 'zh' }, {
    _resolveLlama: async () => worker,
    _resolveArgos: async () => null,
  })
  const spec = inst.resolve({ text: 'Hello world.', targetLanguage: 'zh', provider: 'deepseek-official' })
  assert.equal(spec.provider, 'deepseek-official')
  const out = await inst.translate({ ...spec, provider: 'deepseek-official' })
  assert.equal(out, 'Z:Hello world.')
  assert.equal(calls.length, 1)
  assert.throws(
    () => inst.resolve({ text: 'a', targetLanguage: 'zh', provider: 'nope' }),
    (err) => err.name === 'TranslationError' && err.code === 'TRANSLATION_UNAVAILABLE',
  )
})

test('自动使用：选中模型未安装且清单恰好装一个 → 回退到已装模型；装两个则保持选中', () => {
  const inst = makeInstance({ llamaModel: 'hy-mt3-1.8b' }, {
    _llamaInstalled: (id) => id === 'qwen3-0.6b',
    _llamaInstalledMap: () => ({ 'hy-mt3-1.8b': false, 'qwen3-0.6b': true }),
  })
  assert.equal(inst._llamaModelId(), 'qwen3-0.6b')
  const both = makeInstance({ llamaModel: 'hy-mt3-1.8b' }, {
    _llamaInstalled: (id) => id === 'hy-mt3-1.8b' || id === 'qwen3-0.6b',
    _llamaInstalledMap: () => ({ 'hy-mt3-1.8b': true, 'qwen3-0.6b': true }),
  })
  assert.equal(both._llamaModelId(), 'hy-mt3-1.8b')
})

test('argos 兜底目标校验仍要求 spec.targetLanguage 与 argosTo 匹配', async () => {
  const inst = makeInstance({ engine: 'argos', targetLanguage: 'zh' }, {
    _resolveLlama: async () => null,
    _resolveArgos: async () => ({ translate: async (lines) => lines }),
  })
  await assert.rejects(
    () => inst.translate({ text: 'Hello world.', targetLanguage: 'en' }),
    (err) => err.name === 'TranslationError' && /argosTo/.test(err.message),
  )
})
