import test from 'node:test'
import assert from 'node:assert/strict'
import {
  LANGUAGES, buildTranslationPrompt, getLanguage, isChineseTarget,
  normalizeLanguageCode, usesCjkScript,
} from '../lib/languages.js'

test('语言表：102 个官方语种，代码与中文名唯一', () => {
  assert.equal(LANGUAGES.length, 102)
  assert.equal(new Set(LANGUAGES.map((l) => l.code.toLowerCase())).size, 102)
  assert.equal(new Set(LANGUAGES.map((l) => l.zh)).size, 102)
})

test('语言码归一化：别名、大小写、地区后缀与 BCP-47 变体', () => {
  assert.equal(normalizeLanguageCode('zh'), 'zh')
  assert.equal(normalizeLanguageCode('zh-CN'), 'zh')
  assert.equal(normalizeLanguageCode('zh_Hans'), 'zh')
  assert.equal(normalizeLanguageCode('zh-TW'), 'zh-TR')
  assert.equal(normalizeLanguageCode('zh-Hant'), 'zh-TR')
  assert.equal(normalizeLanguageCode('JA-jp'), 'ja')
  assert.equal(normalizeLanguageCode('en-US'), 'en')
  assert.equal(normalizeLanguageCode('kk-Cyrl'), 'kk-Cyrl')
  assert.equal(normalizeLanguageCode('pt-BR'), 'pt')
  assert.equal(normalizeLanguageCode('xx-unknown'), null)
  assert.equal(normalizeLanguageCode(''), null)
  assert.equal(normalizeLanguageCode(undefined), null)
})

test('提示词包含目标语言全称要求', () => {
  const ja = buildTranslationPrompt('Hello world.', 'ja')
  assert.ok(ja.startsWith('将以下文本翻译为日语，注意只需要输出翻译后的结果，不要额外解释：'), ja)
  assert.ok(ja.endsWith('Hello world.'))
  assert.ok(buildTranslationPrompt('你好', 'en').includes('将以下文本翻译为英语'))
  assert.ok(buildTranslationPrompt('hello', 'zh-TR').includes('将以下文本翻译为繁体中文'))
  assert.equal(buildTranslationPrompt('x', 'xx'), null)
})

test('中文目标 / CJK 脚本判定', () => {
  assert.equal(isChineseTarget('zh'), true)
  assert.equal(isChineseTarget('zh-TW'), true)
  assert.equal(isChineseTarget('yue'), false)
  assert.equal(isChineseTarget('ja'), false)
  assert.equal(usesCjkScript('ja'), true)
  assert.equal(usesCjkScript('zh-TR'), true)
  assert.equal(usesCjkScript('ko'), false)
  assert.equal(getLanguage('fr').zh, '法语')
})
