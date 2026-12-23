import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSetupProgress } from '../lib/progress.js'

test('PROGRESS 行解析为百分比', () => {
  assert.equal(parseSetupProgress('PROGRESS 42.5 28.6/67.5MB'), 42.5)
  assert.equal(parseSetupProgress('PROGRESS 100.0 67.5/67.5MB'), 100)
  assert.equal(parseSetupProgress('PROGRESS 7 4.7/67.5MB'), 7)
})

test('兜底 % 形态（curl --progress-bar / wget）', () => {
  assert.equal(parseSetupProgress('#O#  42.5%'), 42.5)
  assert.equal(parseSetupProgress('100%'), 100)
})

test('无进度的行返回 null', () => {
  assert.equal(parseSetupProgress('deps installed into venv'), null)
  assert.equal(parseSetupProgress(''), null)
  assert.equal(parseSetupProgress('model already installed'), null)
})