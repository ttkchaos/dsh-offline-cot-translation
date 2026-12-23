import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isChineseDominant, countHan, countLatin } from '../lib/lang.js'

test('纯中文判定为中文主导（跳过翻译）', () => {
  assert.equal(isChineseDominant('好的，我来看看这个问题。'), true)
  assert.equal(isChineseDominant('首先读取文件，然后修改配置。'), true)
})

test('中英混排但汉字不少于字母时跳过翻译', () => {
  assert.equal(isChineseDominant('我来 fix 一下这个 bug 并跑测试。'), true)
})

test('英文主导仍送翻译', () => {
  assert.equal(isChineseDominant('Let me read the file and update the config.'), false)
  assert.equal(isChineseDominant('The quick brown fox 跳过 lazy dog'), false)
})

test('计数函数只数汉字与拉丁字母', () => {
  assert.equal(countHan('中文abc１２３'), 2)
  assert.equal(countLatin('中文abc１２３'), 3)
  assert.equal(countHan('，。！'), 0)
})

test('无可译字符（空白/标点）按中文主导原样返回', () => {
  assert.equal(isChineseDominant(''), true)
  assert.equal(isChineseDominant('   \n\t '), true)
  assert.equal(isChineseDominant('——……！！'), true)
})