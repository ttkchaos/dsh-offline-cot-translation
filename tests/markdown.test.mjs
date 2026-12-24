/**
 * Markdown 结构保护回归：代码块透传、行内代码占位还原、结构前缀剥补、对照组装、_translateArgos 集成。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { register } from 'node:module'
import {
  DEFAULT_PLACEHOLDER, assembleMarkdown, fillFragments, isIntact, isProtectedOnly, isUntranslated,
  makePlaceholder, placeholderParts, placeholderStyle, placeholderRe, protectLine, restoreLine,
  splitBlocks, PROTECT_RULES,
} from '../lib/markdown.js'

register(new URL('./stubs/peer-loader.mjs', import.meta.url))
const { default: OfflineTranslator } = await import('../index.js')

test('splitBlocks：代码围栏整块透传，文本块分离', () => {
  const blocks = splitBlocks('前一行说明\n\n```python\nprint("hi")\nx = 1\n```\n\n后一行说明')
  assert.equal(blocks.length, 3)
  assert.equal(blocks[0].kind, 'text')
  assert.deepEqual(blocks[0].lines, ['前一行说明'])
  assert.equal(blocks[1].kind, 'code')
  assert.deepEqual(blocks[1].lines, ['```python', 'print("hi")', 'x = 1', '```'])
  assert.equal(blocks[2].kind, 'text')
})

test('splitBlocks：未闭合围栏吞到结尾', () => {
  const blocks = splitBlocks('说明\n```\nabc\n')
  assert.deepEqual(blocks[1], { kind: 'code', lines: ['```', 'abc'] })
})

test('splitBlocks：闭合围栏后的正文回到文本块（不再被吞进代码块漏译）', () => {
  const blocks = splitBlocks('说明\n```js\nconst a = 1\n```\n紧接围栏的正文\n\n下一段')
  assert.deepEqual(blocks.map((block) => block.kind), ['text', 'code', 'text', 'text'])
  assert.deepEqual(blocks[1].lines, ['```js', 'const a = 1', '```'])
  assert.deepEqual(blocks[2].lines, ['紧接围栏的正文'])
  assert.deepEqual(blocks[3].lines, ['下一段'])
})

test('protectLine/restoreLine：行内代码占位 + 结构前缀往返', () => {
  const line = '- 调用 `run_code` 执行，然后 **继续**'
  const prot = protectLine(line)
  assert.equal(prot.prefix, '- ')
  // 行内代码先占位（XCODEX0X），加粗整段占位（XCODEX1X），中文片段随后（XCODEX2X-3X）：
  // body 只剩占位符与英文骨架。
  assert.equal(prot.body, 'XCODEX2X XCODEX0X XCODEX3X XCODEX1X')
  assert.deepEqual(prot.tokens, ['`run_code`', '**继续**', '调用', '执行，然后'])
  const zh = restoreLine('调用 XCODEX0X 之后执行', '- ', prot.tokens)
  assert.equal(zh, '- 调用 `run_code` 之后执行')
})

test('protectLine：路径 / URL / 中文片段统一占位，restoreLine 原样还原', () => {
  const cases = [
    'see docs/维护说明.md now',
    'open share/file.txt ok',
    'read lib/python3.12/argparse.py then ~/.dsh/profiles',
    'visit https://example.com/a_b?x=1. end',
    '点击 the 按钮 now 然后 done',
    'path a/b 与 https://x.y/z 及中文混排',
    'bottle/vase/item 是并列词不是路径',
    '**加粗** 与 *斜体* 保留格式',
  ]
  for (const line of cases) {
    const prot = protectLine(line)
    assert.ok(!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(prot.body),
      `body 不应残留汉字: ${prot.body}`)
    assert.equal(restoreLine(prot.body, prot.prefix, prot.tokens), line, `往返失败: ${line}`)
  }
})

test('protectLine：尾部标点剥出占位、还原留原位', () => {
  const prot = protectLine('visit https://x.dev/a.')
  assert.equal(prot.body, 'visit XCODEX0X.')
  assert.deepEqual(prot.tokens, ['https://x.dev/a'])
  assert.equal(restoreLine('visit XCODEX0X.', prot.prefix, prot.tokens), 'visit https://x.dev/a.')
})

test('isProtectedOnly：纯占位行 / 空行判定', () => {
  assert.equal(isProtectedOnly('XCODEX0X XCODEX1X'), true)
  assert.equal(isProtectedOnly(''), true)
  assert.equal(isProtectedOnly('XCODEX0X Host XCODEX1X'), false)
})

test('assembleMarkdown：代码块两侧原样，showEnglish 控制原文块', () => {
  const blocks = [
    { kind: 'text', lines: ['第一行'] },
    { kind: 'code', lines: ['```', 'x = 1', '```'] },
  ]
  const both = assembleMarkdown(blocks, [['译第一行']], true)
  assert.equal(both, '译第一行\n\n第一行\n\n```\nx = 1\n```')
  const zhOnly = assembleMarkdown(blocks, [['译第一行']], false)
  assert.equal(zhOnly, '译第一行\n\n```\nx = 1\n```')
})

test('assembleMarkdown：列表对照编号只留一份，英文作同项续行', () => {
  const blocks = [{ kind: 'text', lines: ['1. alpha', '2. beta'] }]
  const both = assembleMarkdown(blocks, [['1. 甲', '2. 乙']], true)
  assert.equal(both, '1. 甲\n   alpha\n2. 乙\n   beta')
  const bullets = assembleMarkdown(
    [{ kind: 'text', lines: ['- alpha', '- beta'] }],
    [['- 甲', '- 乙']],
    true,
  )
  assert.equal(bullets, '- 甲\n  alpha\n- 乙\n  beta')
})

test('_translateArgos 集成：闭合围栏后的正文照常送译并还原', async () => {
  const inst = Object.create(OfflineTranslator.prototype)
  inst.config = { showEnglish: { get: () => false }, timeoutMs: 1000 }
  const seen = []
  const worker = {
    translate: async (lines) => {
      seen.push([...lines])
      return lines.map((line) => `ZH(${line})`)
    },
  }
  const text = '```js\nconst a = 1\n```\nAfter the fence line.'
  const out = await OfflineTranslator.prototype._translateArgos.call(inst, worker, text, undefined)
  assert.deepEqual(seen[0], ['After the fence line.'])
  assert.ok(out.includes('ZH(After the fence line.)'), out)
  assert.ok(out.includes('```js\nconst a = 1\n```'), out)
})

test('_translateArgos 集成：假 worker 逐行翻译，Markdown 结构不丢', async () => {
  const inst = Object.create(OfflineTranslator.prototype)
  inst.config = { showEnglish: { get: () => true }, timeoutMs: 1000 }
  const seen = []
  const worker = {
    translate: async (lines) => {
      seen.push([...lines])
      return lines.map((line) => `ZH(${line})`)
    },
  }
  const text = '# Title note\n\n- Run with `foo` now\n\n```js\nconst a = 1\n```'
  const out = await OfflineTranslator.prototype._translateArgos.call(inst, worker, text, undefined)
  // 送翻译的只有剥前缀/占位后的正文，代码行不送。
  assert.deepEqual(seen[0], ['# Title note'.slice(2), 'Run with XCODEX0X now'])
  assert.ok(out.includes('# ZH(Title note)'), out)
  assert.ok(out.includes('- ZH(Run with `foo` now)'), out)
  assert.ok(out.includes('```js\nconst a = 1\n```'), out)
  assert.ok(out.includes('  Run with `foo` now'), '原文应作同项续行（编号只留一份）')
  assert.equal((out.match(/^- /gm) || []).length, 1, out)
})

test('_translateArgos 集成：混排行占位后送译，纯中文行不送、原样保留', async () => {
  const inst = Object.create(OfflineTranslator.prototype)
  inst.config = { showEnglish: { get: () => false }, timeoutMs: 1000 }
  const seen = []
  const worker = {
    translate: async (lines) => {
      seen.push([...lines])
      return lines.map((line) => `ZH(${line})`)
    },
  }
  const text = 'Run the install script now.\n- 点击后 Host 在后台运行安装脚本（Windows 跑 `setup.ps1`）\n纯中文的一行说明。'
  const out = await OfflineTranslator.prototype._translateArgos.call(inst, worker, text, undefined)
  // 英文行 + 混排行（中文/行内代码已占位）送翻译；纯中文行整行只剩占位符，不送。
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0], [
    'Run the install script now.',
    'XCODEX1X Host XCODEX2X Windows XCODEX3X XCODEX0X XCODEX4X',
  ])
  assert.ok(out.includes('ZH(Run the install script now.)'), out)
  assert.ok(out.includes('纯中文的一行说明。'), out)
  // 混排行：假 worker 把整行骨架包进 ZH(...)，占位符在括号内还原回中文/行内代码。
  // 占位符与英文词之间补了空格（防模型吞 token），还原后保留——中文排版可接受。
  assert.ok(out.includes('- ZH(点击后 Host 在后台运行安装脚本（ Windows 跑 `setup.ps1` ）)'), out)
})

test('_translateArgos 集成：URL 占位、相对路径原样透传', async () => {
  const inst = Object.create(OfflineTranslator.prototype)
  inst.config = { showEnglish: { get: () => false }, timeoutMs: 1000 }
  const seen = []
  const worker = {
    translate: async (lines) => {
      seen.push([...lines])
      return lines.map((line) => `ZH(${line})`)
    },
  }
  const text = 'Check scripts/a/b.ps1 and https://example.com/x now.'
  const out = await OfflineTranslator.prototype._translateArgos.call(inst, worker, text, undefined)
  assert.deepEqual(seen[0], ['Check scripts/a/b.ps1 and XCODEX0X now.'])
  assert.ok(out.includes('scripts/a/b.ps1'), out)
  assert.ok(out.includes('https://example.com/x'), out)
})

test('_translateArgos 集成：模型丢失占位符的行回退原文，其余行正常', async () => {
  const inst = Object.create(OfflineTranslator.prototype)
  inst.config = { showEnglish: { get: () => false }, timeoutMs: 1000 }
  const worker = {
    translate: async (lines) => lines.map((line, index) =>
      index === 0 ? '模型幻觉丢掉了产物' : `ZH(${line})`),
  }
  const text = 'Check `scripts/a.ps1` and B now.\nSecond line `code` here.'
  const out = await OfflineTranslator.prototype._translateArgos.call(inst, worker, text, undefined)
  // 第一行缺 XCODEX0X（行内代码 token）→ 回退原文行；第二行 token 齐全 → 正常还原。
  assert.ok(out.includes('Check `scripts/a.ps1` and B now.'), out)
  assert.ok(out.includes('ZH(Second line `code` here.)'), out)
  assert.ok(!out.includes('模型幻觉'), out)
})

test('_translateArgos 行级缓存：同文第二次命中缓存不再送 worker', async () => {
  const inst = Object.create(OfflineTranslator.prototype)
  inst.config = { showEnglish: { get: () => false }, timeoutMs: 1000 }
  let calls = 0
  const worker = {
    translate: async (lines) => {
      calls += 1
      return lines.map((line) => `ZH(${line})`)
    },
  }
  const text = 'Run the install script now.'
  const first = await OfflineTranslator.prototype._translateArgos.call(inst, worker, text, undefined)
  assert.equal(calls, 1)
  const second = await OfflineTranslator.prototype._translateArgos.call(inst, worker, text, undefined)
  assert.equal(calls, 1, '缓存命中不应再送 worker')
  assert.equal(second, first)
})

test('PROTECT_RULES 注册表：顺序即替换优先级，追加规则不改 protectLine', () => {
  assert.deepEqual(
    PROTECT_RULES.map((rule) => rule.name),
    ['inline-code', 'emphasis', 'url', 'win-path', 'unc-path', 'unix-path', 'cjk-span'],
  )
  const tokens = []
  let body = 'see `foo` and **bar** at https://x.dev/a and docs/x'
  for (const rule of PROTECT_RULES) body = rule.apply(body, tokens)
  assert.deepEqual(tokens, ['`foo`', '**bar**', 'https://x.dev/a'])
})

test('占位符形态：brace/angle 保护与还原往返', () => {
  const brace = protectLine('run D:\\tools\\a.bat now', { style: 'brace' })
  assert.equal(brace.body, 'run {0} now')
  assert.deepEqual(brace.tokens, ['D:\\tools\\a.bat'])
  assert.equal(restoreLine('执行 {0} 现在', brace.prefix, brace.tokens, { style: 'brace' }), '执行 D:\\tools\\a.bat 现在')
  const angle = protectLine('open https://x.dev/a now', { style: 'angle' })
  assert.ok(angle.body.includes('<0>'), angle.body)
  assert.equal(restoreLine('打开 <0> 现在', angle.prefix, angle.tokens, { style: 'angle' }), '打开 https://x.dev/a 现在')
  // 补空格仅 codex 形态：token 贴字母数字时插空格；brace 天然隔离不插。
  const codexPad = protectLine('see`foo` now', {})
  assert.ok(codexPad.body.includes('see XCODEX0X'), codexPad.body)
  const bracePad = protectLine('see`foo` now', { style: 'brace' })
  assert.equal(bracePad.body, 'see{0} now')
})

test('占位符形态：isIntact/isUntranslated/placeholderParts 随形态', () => {
  const prot = protectLine('run D:\\a\\b now', { style: 'brace' })
  assert.ok(isIntact(prot, '执行 {0} 完成', 'brace'))
  assert.ok(isUntranslated(prot, prot.body, 'brace'), '原样吐回')
  assert.ok(isUntranslated(prot, 'XCODEX0X done', 'brace'), '错形态缺 token')
  assert.deepEqual(placeholderParts('a{0}b {1} c', 'brace'), ['a', '{0}', 'b ', '{1}', ' c'])
  assert.equal(makePlaceholder(3, 'angle'), '<3>')
  assert.equal(makePlaceholder(3, 'nope'), 'XCODEX3X', '未知名回退默认')
  assert.equal(placeholderStyle('nope'), placeholderStyle(DEFAULT_PLACEHOLDER))
  assert.ok(placeholderRe('bracket').test('[[7]]'))
  // 碎片路径随形态：占位段跳过、碎片词过 lookup。
  assert.equal(fillFragments('{0} 检查 scripts 吧', (w) => (w === 'scripts' ? '脚本' : w), 'brace'), '{0} 检查 脚本 吧')
})
