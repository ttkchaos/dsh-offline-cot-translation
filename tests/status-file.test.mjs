import test from 'node:test'
import assert from 'node:assert/strict'
import { patchModelStatus } from '../lib/status-file.js'

const SAMPLE = [
  '- id: offline-translator',
  '  name: Offline CoT translation',
  '  disabled: false',
  '',
  '- id: other-plugin',
  '  disabled: true',
  '',
].join('\n')

const JSON_VALUE = '{"phase":"running","pct":42,"text":"downloading…"}'

test('替换已存在的 modelStatus 行，其余行不变', () => {
  const withStatus = SAMPLE.replace(
    '  disabled: false',
    '  disabled: false\n  modelStatus: \'{"phase":"old"}\'',
  )
  const out = patchModelStatus(withStatus, JSON_VALUE)
  assert.ok(out)
  assert.equal(out.split('\n').length, withStatus.split('\n').length)
  assert.ok(out.includes(`  modelStatus: '${JSON_VALUE}'`))
  assert.ok(!out.includes('phase\\u003a'))
  assert.ok(!out.includes('old'))
  // 其他条目原样保留
  assert.ok(out.includes('- id: other-plugin'))
  assert.ok(out.includes('  disabled: true'))
})

test('条目没有 modelStatus 时插入一行（行数 +1）', () => {
  const out = patchModelStatus(SAMPLE, JSON_VALUE)
  assert.ok(out)
  assert.equal(out.split('\n').length, SAMPLE.split('\n').length + 1)
  assert.ok(out.includes(`  modelStatus: '${JSON_VALUE}'`))
  assert.ok(out.startsWith('- id: offline-translator\n'))
})

test('条目缺失返回 null（不碰文件）', () => {
  assert.equal(patchModelStatus('- id: something-else\n  disabled: true\n', JSON_VALUE), null)
})

test('多行/带制表符的 JSON 拒绝写入', () => {
  assert.equal(patchModelStatus(SAMPLE, '{"a":1}\n{"b":2}'), null)
  assert.equal(patchModelStatus(SAMPLE, '{"a":"' + String.fromCharCode(9) + '"}'), null)
  assert.equal(patchModelStatus('- id: offline-translator\n\tx: 1\n', JSON_VALUE), null)
})

test('JSON 内的单引号双写转义，双引号原样', () => {
  const out = patchModelStatus(SAMPLE, '{"text":"it\'s ok"}')
  assert.ok(out.includes(`  modelStatus: '{"text":"it''s ok"}'`))
})

test('嵌套列表形态（前导空格）也能定位条目', () => {
  const nested = [
    'top:',
    '  - id: offline-translator',
    '    name: x',
    '  - id: other',
  ].join('\n')
  const out = patchModelStatus(nested, JSON_VALUE)
  assert.ok(out)
  assert.ok(out.includes("    modelStatus: '" + JSON_VALUE + "'"))
})

test('连续写两次只替换不累积', () => {
  const first = patchModelStatus(SAMPLE, JSON_VALUE)
  const second = patchModelStatus(first, '{"phase":"ready","pct":100,"text":"installed"}')
  assert.ok(second)
  assert.equal(second.split('\n').length, SAMPLE.split('\n').length + 1)
  assert.ok(second.includes('"phase":"ready"'))
  assert.ok(!second.includes('"phase":"running"'))
})

const WITH_CONFIG = [
  '- id: offline-translator',
  '  modelStatus: \'{"phase":"stray"}\'',
  '  name: "@local/dsh-offline-cot-translation"',
  '  config:',
  '    maxTextChars: 4000',
  '    modelStatus: \'{"phase":"old"}\'',
  '  disabled: false',
  '',
  '- id: other-plugin',
  '  disabled: true',
  '',
].join('\n')

test('规范位置是 config 子映射：条目顶层的历史遗留行被删除', () => {
  const out = patchModelStatus(WITH_CONFIG, JSON_VALUE)
  assert.ok(out)
  assert.ok(out.includes(`    modelStatus: '${JSON_VALUE}'`))
  assert.ok(!out.includes('stray'))
  assert.ok(!out.includes('"phase":"old"'))
  assert.ok(out.includes('    maxTextChars: 4000'))
  assert.ok(out.includes('  disabled: false'))
  assert.ok(out.includes('- id: other-plugin'))
  // 条目顶层不再有 modelStatus
  assert.ok(!/^  modelStatus:/m.test(out))
})

test('config 块内已有 modelStatus 时原地替换、行数不变', () => {
  const out = patchModelStatus(WITH_CONFIG, JSON_VALUE)
  assert.ok(out)
  assert.equal(out.split('\n').length, WITH_CONFIG.split('\n').length - 1)
})

test('同值重复写产出完全相同文本（供调用方跳过写盘）', () => {
  const first = patchModelStatus(WITH_CONFIG, JSON_VALUE)
  const second = patchModelStatus(first, JSON_VALUE)
  assert.equal(second, first)
})

test('条目顶层被折行的遗留 modelStatus 连续行一起删除', () => {
  const wrapped = [
    '- id: offline-translator',
    '  modelStatus: \'{"phase":"failed","text":"powershell.exe exit 1: +',
    '    FullyQualifiedErrorId : UnexpectedToken"}\'',
    '  name: x',
    '  config:',
    '    maxTextChars: 4000',
    '  disabled: false',
    '',
  ].join('\n')
  const out = patchModelStatus(wrapped, JSON_VALUE)
  assert.ok(out)
  assert.ok(!out.includes('FullyQualifiedErrorId'))
  assert.ok(!out.includes('UnexpectedToken'))
  assert.ok(out.includes(`    modelStatus: '${JSON_VALUE}'`))
  assert.ok(out.includes('  name: x'))
  assert.ok(out.includes('  disabled: false'))
})

test('字段名参数化：llamaStatus 与 modelStatus 互不干扰；非法字段名拒绝', () => {
  const withArgos = SAMPLE.replace('  disabled: false', "  disabled: false\n  modelStatus: '{\"phase\":\"ready\"}'")
  const llamaJson = '{"phase":"idle","installed":{"qwen3-0.6b":true}}'
  const out = patchModelStatus(withArgos, llamaJson, 'llamaStatus')
  assert.ok(out)
  assert.ok(out.includes(`  modelStatus: '{"phase":"ready"}'`), 'argos 状态应原样保留')
  assert.ok(out.includes(`  llamaStatus: '${llamaJson}'`))
  const patchedAgain = patchModelStatus(out, JSON_VALUE, 'llamaStatus')
  assert.ok(patchedAgain.includes(`  llamaStatus: '${JSON_VALUE}'`))
  assert.ok(patchedAgain.includes(`  modelStatus: '{"phase":"ready"}'`))
  assert.equal(patchModelStatus(SAMPLE, JSON_VALUE, 'bad field'), null)
  assert.equal(patchModelStatus(SAMPLE, JSON_VALUE, 'a:b'), null)
})
