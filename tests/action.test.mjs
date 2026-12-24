import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installActionToken, parseModelAction, removeActionToken } from '../lib/action.js'

test('空 token 无动作', () => {
  assert.equal(parseModelAction(''), null)
  assert.equal(parseModelAction(undefined), null)
  assert.equal(parseModelAction(null), null)
  assert.equal(parseModelAction(123), null)
})

// 假时间戳一律用 1234567890123：13 位、opaque，且内部不含以 1[3-9] 开头的 11 位子串
//（旧 fixture 值就踩了这个坑，会被隐私扫描器误判成手机号）。
const TS = '1234567890123'

test('普通时间戳 → 安装 argos 模型', () => {
  assert.deepEqual(parseModelAction(TS), { kind: 'install', target: 'argos' })
})

test('delete: 前缀 → 删除 argos 模型', () => {
  assert.deepEqual(parseModelAction(`delete:${TS}`), { kind: 'remove', target: 'argos' })
  assert.deepEqual(parseModelAction(removeActionToken(42)), { kind: 'remove', target: 'argos' })
})

test('llama: 前缀 → 安装 llama 模型（带/不带模型 id）', () => {
  assert.deepEqual(parseModelAction(`llama:${TS}`), { kind: 'install', target: 'llama' })
  assert.deepEqual(parseModelAction(`llama:hy-mt3-1.8b:${TS}`), { kind: 'install', target: 'llama', model: 'hy-mt3-1.8b' })
  assert.deepEqual(parseModelAction(`llama:qwen3-0.6b:${TS}`), { kind: 'install', target: 'llama', model: 'qwen3-0.6b' })
})

test('llama-delete: 前缀 → 删除 llama 模型（带/不带模型 id）', () => {
  assert.deepEqual(parseModelAction(`llama-delete:${TS}`), { kind: 'remove', target: 'llama' })
  assert.deepEqual(parseModelAction(`llama-delete:qwen3-0.6b:${TS}`), { kind: 'remove', target: 'llama', model: 'qwen3-0.6b' })
})

test('token 构造与解析往返一致（客户端/测试共用前缀约定）', () => {
  assert.equal(removeActionToken(7), 'delete:7')
  assert.equal(installActionToken(7, 'llama', 'qwen3-0.6b'), 'llama:qwen3-0.6b:7')
  assert.equal(removeActionToken(7, 'llama', 'qwen3-0.6b'), 'llama-delete:qwen3-0.6b:7')
  assert.deepEqual(parseModelAction(installActionToken(9, 'llama', 'hy-mt3-1.8b')), { kind: 'install', target: 'llama', model: 'hy-mt3-1.8b' })
  assert.deepEqual(parseModelAction(removeActionToken(9, 'llama', 'hy-mt3-1.8b')), { kind: 'remove', target: 'llama', model: 'hy-mt3-1.8b' })
})

test('触发器 YAML 读取：兼容双引号/单引号/裸值三种 modelAction 写法', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { register } = await import('node:module')
  register(new URL('./stubs/peer-loader.mjs', import.meta.url))
  const { default: OfflineTranslator } = await import('../index.js')
  const dir = mkdtempSync(join(tmpdir(), 'oct-action-'))
  for (const [line, expected] of [
    ['      modelAction: "llama:qwen3-0.6b:123"', 'llama:qwen3-0.6b:123'],
    ["      modelAction: 'llama-delete:hy-mt3-1.8b:456'", 'llama-delete:hy-mt3-1.8b:456'],
    ['      modelAction: 789', '789'],
    ['      modelAction: ""', ''],
  ]) {
    const file = join(dir, `t${Math.random().toString(36).slice(2)}.yml`)
    writeFileSync(file, `- id: offline-translator\n  config:\n${line}\n`)
    assert.equal(OfflineTranslator.prototype._readActionTokenFromYaml.call({}, file), expected)
  }
  assert.equal(OfflineTranslator.prototype._readActionTokenFromYaml.call({}, join(dir, 'missing.yml')), '')
})
