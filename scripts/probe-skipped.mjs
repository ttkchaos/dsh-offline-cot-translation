/**
 * 复现「段落被跳过」：多槽（np=4 + --kv-unified）下逐行校验占位符完整性。
 *
 * 用真实 LlamaWorker 跑一批仿 CoT 的行（短/长、行内代码、URL、路径、混排），
 * 套用 lib/markdown.js 的 isUntranslated 判定（缺 token / 空 / 原样吐回），
 * 再做一次还原重试，统计最终回退原文（= 被跳过）的行数与样例。
 * 另检跨槽污染：响应里出现不属于本行 token 表的占位符索引。
 * 占位符形态取模型条目的 placeholder 字段（与 index.js 主路径同源）。
 *
 *   node scripts/probe-skipped.mjs            # 默认 np=4 ctx=16384（当前配置）
 *   node scripts/probe-skipped.mjs 2 8192     # 对照：np=2 ctx=8192（旧配置）
 */
import { LlamaWorker, planFeeds } from '../lib/llama.js'
import { getLlamaModel } from '../lib/llama-models.js'
import { DEFAULT_PLACEHOLDER, isProtectedOnly, isUntranslated, placeholderRe, protectLine } from '../lib/markdown.js'

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const server = `${ROOT}runtime/llama/bin/llama-server.exe`.replace(/\//g, '\\')

const argv = process.argv.slice(2)
const parallel = Number(argv[0]) || 4
const ctxSize = Number(argv[1]) || 16384
const modelKey = (argv[2] || 'hy').toLowerCase()
const MODEL_PATHS = {
  hy: `${ROOT}runtime/llama/models/Hy-MT3-1.8B-Q4_K_M.gguf`,
  qwen: `${ROOT}runtime/llama/models/Qwen3-0.6B-Q4_K_M.gguf`,
}
const model = (MODEL_PATHS[modelKey] ?? MODEL_PATHS.hy).replace(/\//g, '\\')
const maxTokens = Number(argv[3]) || (modelKey === 'qwen' ? 1024 : 2048)
const style = (getLlamaModel(modelKey === 'qwen' ? 'qwen3-0.6b' : 'hy-mt3-1.8b') ?? {}).placeholder ?? DEFAULT_PLACEHOLDER

const SHORT = [
  'The worker pool keeps python processes warm for thirty minutes.',
  'Set `llamaContexts` to 16384 and restart the plugin.',
  'See https://github.com/ggml-org/llama.cpp/releases for the build.',
  'Models live under runtime/llama/models and cache in .cache.',
  'The reaper kills the server after thirty minutes of idle.',
  'Placeholder validation compares XCODEX tokens before restore.',
]
const LONG =
  'The harness boots a client plugin registry at shell start, then the translator resolves the configured engine and downloads nothing when the model is present. ' +
  'Each reasoning paragraph is split into blocks, protected token by token, and sent to the local model row by row; a row whose placeholders survive returns to the composer as bilingual text, otherwise the original line is kept verbatim. ' +
  'This paragraph exists so that one line exceeds two hundred tokens and exercises context shift, slot queueing and unified KV reuse at once.'
const MIXED = [
  'Check scripts/a.ps1 and then run `node --test tests/` now.',
  'The cache key is `engine|lang|body` and caps at 4000 entries.',
  'Open docs/DETAIL.md in any editor.',
  '翻译占位符校验与还原重试共同决定跳过与否。',
]

const lines = []
for (let i = 0; i < 24; i += 1) lines.push(`${SHORT[i % SHORT.length]} (item ${i})`)
for (let i = 0; i < 12; i += 1) lines.push(`${LONG} (item ${i})`)
for (const m of MIXED) lines.push(m)
// 近上限长行：maxTextChars=4000 的单段 CoT 段落常是一整行，压 max_tokens / 每槽 ctx。
lines.push(LONG.repeat(3))
lines.push(LONG.repeat(5))

const worker = new LlamaWorker({
  server, model, ctxSize, parallel, threads: 0, timeoutMs: 120_000, idleMs: 0, maxTokens,
  disableThinking: modelKey === 'qwen',
  slotSavePath: `${ROOT}runtime/llama/slot-save`.replace(/\//g, '\\'),
})

const t0 = Date.now()
await worker.ensureReady()
const bootMs = Date.now() - t0
const prots = lines.map((line) => protectLine(line, { protectCJK: true, style })).filter((p) => !isProtectedOnly(p.body, style))
const plan = planFeeds(prots.map((p) => p.body), { ctxSize, parallel, maxTokens })
const t1 = Date.now()
const results = await worker.translate(prots.map((p) => p.body), { targetLanguage: 'zh' })
const batchMs = Date.now() - t1
const mainTruncated = worker.truncatedLines

let bad = []
let polluted = 0
prots.forEach((entry, i) => {
  const result = String(results[i] ?? '')
  for (const m of result.matchAll(placeholderRe(style))) {
    if (Number(m[1]) >= entry.tokens.length) polluted += 1
  }
  if (isUntranslated(entry, result, style)) bad.push(i)
})

const t2 = Date.now()
let retried = 0
if (bad.length) {
  const retry = await worker.translate(bad.map((i) => prots[i].body), { targetLanguage: 'zh' })
  retried = bad.length
  bad = bad.filter((i, position) => isUntranslated(prots[i], String(retry[position] ?? ''), style))
}
const totalMs = Date.now() - t0

console.log(`parallel=${parallel} ctx=${ctxSize} lines=${prots.length}`)
console.log(`boot=${(bootMs / 1000).toFixed(1)}s batch=${(batchMs / 1000).toFixed(1)}s (${(batchMs / prots.length).toFixed(0)} ms/line) total=${(totalMs / 1000).toFixed(1)}s`)
console.log(`first-pass failures=${bad.length + retried} retried=${retried} final-skipped=${bad.length} cross-slot-polluted-tokens=${polluted}`)
console.log(`plan perSlot=${plan.perSlot} safe=${plan.safe} fits=${plan.fits.length} overflow(serialized)=${plan.overflow.length} truncated-lines=${mainTruncated}`)
for (const i of bad.slice(0, 4)) {
  console.log(`--- skipped #${i} body=${prots[i].body.slice(0, 120)}`)
  console.log(`    out=${String(results[i] ?? '').slice(0, 160)}`)
}
console.log(`stderr tail: ${(worker.stderrTail || '').slice(-400)}`)
worker.stop()
process.exit(0)
