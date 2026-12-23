import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { register } from 'node:module'
import { LANGUAGES } from '../lib/languages.js'
import { LLAMA_MODELS } from '../lib/llama-models.js'

const CLIENT = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'client.js'), 'utf8')

test('客户端镜像的语言表与 lib/languages.js 一致（防止下拉框与校验脱节）', () => {
  const m = /^\s*var LANGS = (\[.*\])$/m.exec(CLIENT)
  assert.ok(m, 'client.js 缺少 LANGS 常量')
  const mirrored = JSON.parse(m[1])
  assert.deepEqual(mirrored, LANGUAGES.map((l) => [l.code, l.zh, l.en]))
})

test('客户端镜像的 llama 模型清单与 lib/llama-models.js 一致（含上下文/内存估算字段）', () => {
  const m = /^\s*var LLAMA_MODELS = (\[.*\])$/m.exec(CLIENT)
  assert.ok(m, 'client.js 缺少 LLAMA_MODELS 常量')
  const mirrored = JSON.parse(m[1])
  assert.deepEqual(
    mirrored.map((model) => ({
      id: model.id, name: model.name, note: model.note, bytes: model.bytes,
      kvBytesPerToken: model.kvBytesPerToken, contexts: model.contexts, defaultContext: model.defaultContext,
    })),
    LLAMA_MODELS.map((model) => ({
      id: model.id, name: model.name, note: model.note, bytes: model.bytes,
      kvBytesPerToken: model.kvBytesPerToken, contexts: model.contexts, defaultContext: model.defaultContext,
    })),
  )
  // 客户端固定推理缓冲常量与 lib 一致。
  assert.ok(CLIENT.includes('var RAM_OVERHEAD_BYTES = 128 * 1024 * 1024'))
})
