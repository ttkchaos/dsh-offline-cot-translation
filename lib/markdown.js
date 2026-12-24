/**
 * Markdown 结构保护（纯逻辑层，可独立单测）。
 *
 * 目标：翻译整句思考文本时不破坏 Markdown 排版——
 * - 代码块（``` / ~~~ 围栏，含围栏行本身）整块原样透传，不送翻译、不参与对照重建；
 * - 行内代码 `x`、URL、Windows/UNC/Unix 路径、中文片段送翻译前统一替换为占位符
 *   （形态由 PLACEHOLDER_STYLES 注册表选择，默认 XCODEX<i>X），译文里再还原，这些内容不被翻译；
 * - 结构前缀（标题 #、无序/有序列表符、引用 >）送翻译前剥掉，译文逐行原样补回；
 * - 其余文本原样送翻译。
 *
 * 占位符刻意用纯 ASCII 字母数字（未知 token 各引擎基本原样输出）；
 * 还原用正则一次性扫回，避免译文里再次出现占位符形态时误还原（序号唯一）。
 * 形态可换：小模型对 OOV token 的回显率实测随形态变化（scripts/probe-echo.mjs），
 * 模型条目可带 placeholder 字段选形态；校验/还原/碎片路径全部经本文件的导出复用，
 * 调用方（index.js / 探针 / 测试）不再各自硬编码正则。
 */

const FENCE_RE = /^\s*(```|~~~)/
const PREFIX_RE = /^(\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?))/
const INLINE_CODE_RE = /`[^`]+`/g
const URL_RE = /\b(?:https?|ftp):\/\/[^\s`"']+/g
const WIN_PATH_RE = /\b[A-Za-z]:[\\/][^\s`"']+/g
const UNC_PATH_RE = /\\\\[^\s`"']+/g
// 前置断言排除词内斜杠：'bottle/vase/item' 这类英文并列词不是路径（实测误报来源）。
const UNIX_PATH_RE = /(?:(?<![A-Za-z0-9_])~\/[A-Za-z0-9._~@%+-]+|(?<![A-Za-z0-9_])\/[A-Za-z0-9._~@%+-]+(?:\/[A-Za-z0-9._~@%+-]+)+)/g
const CJK_SPAN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF01-\uFF60]+/gu
/** 汉字/CJK 标点之间的空白：还原时合并（中文排版不用空格；补占位空格与模型自加空格都归并）。 */
const CJK_GAP_RE = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF01-\uFF60])\s+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF01-\uFF60])/gu
/** 加粗 / 斜体 / 下划线强调整段保护：格式标记与内容一起占位，译文里原样还原。
 *  单星号 / 单下划线加前后断言，避免误伤 '2 * 3 * 4' 与 snake_case。 */
const EMPH_RE = /\*\*[^*\n]+\*\*|__[^_\n]+__|(?<![\w\s*])\*(?=\S)[^*\n]+?\*(?!\*)/g
/** 匹配尾部粘连的 ASCII 标点：占位符替换时剥出、还原时原样留在原位。
 *  刻意不含中文标点——中文标点属于 CJK 片段的一部分（如句末「。」应整段占位）。 */
const TRAILING_PUNCT_RE = /[.,;:!?)\]]+$/
/** 列表项前缀（无序/有序）：对照时编号只保留一份，英文原文作同项续行。 */
const LIST_ITEM_RE = /^(\s*(?:[-*+]\s+|\d+[.)]\s+))/

/**
 * 占位符形态注册表：不同模型对 OOV token 的容忍度不同（probe-echo 实测回显率随形态变化），
 * 每形态 = { make(i) 生成 token、re() 全局扫描正则、single() 单 token 判定、pad 是否与相邻
 * 字母数字补空格（仅纯字母数字形态需要；带分隔符的形态天然隔离）}。
 * 新形态 = 追加一条 + 单条测试；调用方一律经本文件导出取形态，不硬编码正则。
 */
export const PLACEHOLDER_STYLES = Object.freeze({
  codex: { make: (i) => `XCODEX${i}X`, re: () => /XCODEX(\d+)X/g, single: () => /^XCODEX(\d+)X$/, pad: true },
  angle: { make: (i) => `<${i}>`, re: () => /<(\d+)>/g, single: () => /^<(\d+)>$/, pad: false },
  brace: { make: (i) => `{${i}}`, re: () => /\{(\d+)\}/g, single: () => /^\{(\d+)\}$/, pad: false },
  bracket: { make: (i) => `[[${i}]]`, re: () => /\[\[(\d+)\]\]/g, single: () => /^\[\[(\d+)\]\]$/, pad: false },
})
export const DEFAULT_PLACEHOLDER = 'codex'

/** 取形态定义；未知名回退默认（调用方传模型条目字段，坏数据不炸）。 */
export function placeholderStyle(name) {
  return PLACEHOLDER_STYLES[name] ?? PLACEHOLDER_STYLES[DEFAULT_PLACEHOLDER]
}

/** 第 index 个占位符的 token 串。 */
export function makePlaceholder(index, style = DEFAULT_PLACEHOLDER) {
  return placeholderStyle(style).make(index)
}

/** 形态的全局扫描正则（每次新建，避免 lastIndex 串状态）。 */
export function placeholderRe(style = DEFAULT_PLACEHOLDER) {
  return placeholderStyle(style).re()
}

/** 整行只剩占位符（或空）的判定正则（纯中文行 / 纯路径行不送模型）。 */
function purePlaceholderRe(style = DEFAULT_PLACEHOLDER) {
  // single().source 带首尾锚点且含内层捕获组：去锚点、组转非捕获，避免嵌套污染。
  const tokenSource = placeholderStyle(style).single().source.slice(1, -1).replace(/\(/g, '(?:')
  return new RegExp(`^\\s*(?:${tokenSource}\\s*)*\\s*$`)
}

/** 按统一规则把一段原文换进 token 空间；尾部标点剥出留在原位。 */
function tokenizeSpans(body, tokens, re, style) {
  return body.replace(re, (raw) => {
    let span = raw
    let tail = ''
    while (span.length > 1 && TRAILING_PUNCT_RE.test(span)) {
      tail = span.slice(-1) + tail
      span = span.slice(0, -1)
    }
    if (!span) return raw
    tokens.push(span)
    return makePlaceholder(tokens.length - 1, style) + tail
  })
}

/**
 * 声明式保护规则注册表：有序数组，先登记者先占 token（后规则看不到已占位内部）。
 * 新句式 = 追加一条带名字的规则 + 单条测试；protectLine 只做循环，性能每行多一个数组遍历。
 * apply 约定：整段占位（行内代码/强调，含格式标记一起入 token）或 tokenizeSpans（尾部标点剥出留原位）。
 */
export const PROTECT_RULES = [
  { name: 'inline-code', apply: (body, tokens, style) => body.replace(INLINE_CODE_RE, (code) => { tokens.push(code); return makePlaceholder(tokens.length - 1, style) }) },
  { name: 'emphasis', apply: (body, tokens, style) => body.replace(EMPH_RE, (span) => { tokens.push(span); return makePlaceholder(tokens.length - 1, style) }) },
  { name: 'url', apply: (body, tokens, style) => tokenizeSpans(body, tokens, URL_RE, style) },
  { name: 'win-path', apply: (body, tokens, style) => tokenizeSpans(body, tokens, WIN_PATH_RE, style) },
  { name: 'unc-path', apply: (body, tokens, style) => tokenizeSpans(body, tokens, UNC_PATH_RE, style) },
  { name: 'unix-path', apply: (body, tokens, style) => tokenizeSpans(body, tokens, UNIX_PATH_RE, style) },
  { name: 'cjk-span', apply: (body, tokens, style) => tokenizeSpans(body, tokens, CJK_SPAN_RE, style) },
]

/**
 * 按空行与代码围栏切块。
 * @returns {{kind: 'code'|'text', lines: string[]}[]} code 块含围栏行；块间空行由 assemble 统一补回。
 */
export function splitBlocks(text) {
  const blocks = []
  let current = null
  for (const line of String(text).split(/\r?\n/)) {
    if (FENCE_RE.test(line)) {
      if (current && current.kind === 'text') { blocks.push(current); current = null }
      if (!current) {
        // 开围栏：新代码块。
        current = { kind: 'code', lines: [line] }
      } else {
        // 闭围栏：收掉代码块；紧随其后的正文回到 text 块（不能再并进代码块，否则漏译）。
        current.lines.push(line)
        blocks.push(current)
        current = null
      }
      continue
    }
    if (!line.trim()) {
      if (current) { blocks.push(current); current = null }
      continue
    }
    if (!current) current = { kind: 'text', lines: [] }
    current.lines.push(line)
  }
  if (current) blocks.push(current)
  return blocks
}

/**
 * 单行保护：剥结构前缀，再按 PROTECT_RULES 注册表顺序把「不该被翻译的片段」统一换占位符。
 * 顺序即优先级（见 PROTECT_RULES 注释）；新增句式只改注册表，不改本函数。
 * protectCJK=false 时跳过 cjk-span 规则（目标语言不是中文时，源文里的中文片段也要翻译）。
 * style 选占位符形态（见 PLACEHOLDER_STYLES）；默认 codex。
 * @returns {{prefix: string, body: string, tokens: string[], source: string}}
 */
export function protectLine(line, { protectCJK = true, style = DEFAULT_PLACEHOLDER } = {}) {
  let prefix = ''
  let body = String(line)
  const source = body
  const m = PREFIX_RE.exec(body)
  if (m) {
    prefix = m[1]
    body = body.slice(prefix.length)
  }
  const tokens = []
  for (const rule of PROTECT_RULES) {
    if (!protectCJK && rule.name === 'cjk-span') continue
    body = rule.apply(body, tokens, style)
  }
  // 占位符与相邻字母数字之间补空格：实测 token 贴着英文词（canXCODEX1X）时模型
  // 会把 token 整个吞掉（触发整行回退）；加空格后模型稳定保留占位符。
  // 仅纯字母数字形态需要；带分隔符的形态（<0> / {0} / [[0]]）天然隔离。
  if (placeholderStyle(style).pad) {
    // 内层捕获组转非捕获：否则 $2 指到数字组，token 后的字母被吞（实测 'W'→丢）。
    const tokenSource = placeholderStyle(style).single().source.slice(1, -1).replace(/\(/g, '(?:')
    body = body.replace(new RegExp(`([0-9A-Za-z])(${tokenSource})`, 'g'), '$1 $2')
    body = body.replace(new RegExp(`(${tokenSource})([0-9A-Za-z])`, 'g'), '$1 $2')
  }
  return { prefix, body, tokens, source }
}

/** 整行是否只剩占位符（或空）：是 → 不送模型，还原即得原文。 */
export function isProtectedOnly(body, style = DEFAULT_PLACEHOLDER) {
  return purePlaceholderRe(style).test(String(body ?? ''))
}

/** 中文主导行不走整句模型（模型对占位符串原样输出）：只译英文碎片填回原骨架。
 *  占位符段原样跳过；碎片词经 lookup 换译文，查不到保留原词。 */
export function fillFragments(body, lookup, style = DEFAULT_PLACEHOLDER) {
  const single = placeholderStyle(style).single()
  return placeholderParts(body, style).map((part) => {
    if (single.test(part)) return part
    return part.replace(/[A-Za-z][A-Za-z'-]*/g, (word) => lookup(word) ?? word)
  }).join('')
}

/** body 切成占位符段与非占位符段（碎片词抽取与探针共用；split 保留分隔符在结果里）。 */
export function placeholderParts(body, style = DEFAULT_PLACEHOLDER) {
  // split 的捕获组决定结果里保留什么：整 token 包一层捕获，内层组转非捕获。
  const tokenSource = placeholderStyle(style).single().source.slice(1, -1).replace(/\(/g, '(?:')
  return String(body ?? '').split(new RegExp(`(${tokenSource})`))
}

/** 占位符完整性：受保护行的每个占位 token 都还在输出里（缺 = 模型幻觉改写）。 */
export function isIntact(entry, text, style = DEFAULT_PLACEHOLDER) {
  const body = String(text ?? '')
  return entry.tokens.every((_token, tokenIndex) => body.includes(makePlaceholder(tokenIndex, style)))
}

/** 未翻译三判：缺占位符 / 空输出 / 原样吐回（回显）。校验、重试、救援、缓存回写共用。 */
export function isUntranslated(entry, text, style = DEFAULT_PLACEHOLDER) {
  if (!isIntact(entry, text, style)) return true
  const trimmed = String(text ?? '').trim()
  return trimmed === '' || trimmed === String(entry.body).trim()
}

/** 译文行还原：占位符换回受保护片段 + 补结构前缀；mergeCjkGap=true 时顺带合并汉字间多余空格
 *  （仅 CJK 为目标文字时启用；韩语等以空格分词的语言不合并，缺省 true 保持旧行为）。 */
export function restoreLine(zhLine, prefix, tokens, { mergeCjkGap = true, style = DEFAULT_PLACEHOLDER } = {}) {
  let out = String(zhLine ?? '').replace(placeholderRe(style), (_all, idx) => tokens[Number(idx)] ?? '')
  if (mergeCjkGap) out = out.replace(CJK_GAP_RE, '$1')
  return prefix + out
}

/**
 * 对照组装：代码块两侧原样；文本块译文逐行还原；块间空行。
 * showEnglish 时逐行配对：列表项 → 中文行 + 缩进英文续行（编号只一份）；
 * 其余行 → 中文行 + 空行 + 英文行（Markdown 软换行不生效，空行才真正分行）。
 * @param blocks splitBlocks 的结果
 * @param zhLinesPerTextBlock 与文本块一一对应的「已还原」译文行数组
 * @param showEnglish 是否附原文块
 */
export function assembleMarkdown(blocks, zhLinesPerTextBlock, showEnglish) {
  const parts = []
  let cursor = 0
  for (const block of blocks) {
    if (block.kind === 'code') {
      parts.push(block.lines.join('\n'))
      continue
    }
    const zh = (zhLinesPerTextBlock[cursor++] ?? []).join('\n')
    if (!showEnglish) {
      parts.push(zh)
      continue
    }
    const zhLines = zhLinesPerTextBlock[cursor - 1] ?? []
    parts.push(assemblePaired(zhLines, block.lines))
  }
  return parts.join('\n\n')
}

/** 列表项判断：行首是否带无序/有序列表符。 */
export function isListItemLine(line) {
  return LIST_ITEM_RE.test(String(line ?? ''))
}

/** 单行中英文配对：列表项 → [中文行, 缩进英文续行]（编号只保留中文那一份）；
 *  其余 → [中文行, 空行, 英文行]。list 标记供调用方决定项间分隔（紧列表用单换行）。 */
export function pairBilingualLine(zh, en) {
  const zm = LIST_ITEM_RE.exec(String(zh ?? ''))
  const em = LIST_ITEM_RE.exec(String(en ?? ''))
  if (zm) {
    const indent = ' '.repeat(zm[1].length)
    const enBody = em ? String(en).slice(em[1].length) : String(en ?? '')
    return { list: true, lines: [String(zh ?? ''), `${indent}${enBody}`] }
  }
  return { list: false, lines: [String(zh ?? ''), '', String(en ?? '')] }
}

/** 逐行配对组装一个文本块（showEnglish=true）：行与行之间用换行连接，
 *  非列表项之间额外补一个空行元素（= 渲染上的空行/分段）；连续列表项保持紧列表。 */
export function assemblePaired(zhLines, enLines) {
  const n = Math.max(zhLines.length, enLines.length)
  const out = []
  let prev = null
  for (let i = 0; i < n; i += 1) {
    const zh = zhLines[i] ?? enLines[i] ?? ''
    const en = enLines[i] ?? zhLines[i] ?? ''
    const pair = pairBilingualLine(zh, en)
    if (prev && !(prev.list && pair.list)) out.push('')
    out.push(...pair.lines)
    prev = pair
  }
  return out.join('\n')
}
