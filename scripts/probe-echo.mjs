/**
 * 占位符形态对照实验：同批骨架行，逐形态保护后送模型，统计 回显（out===body）/ 缺 token / 正常翻译。
 * 形态候选见 lib/markdown.js PLACEHOLDER_STYLES；plain = 不保护（占位符还原成原片段）。
 * 目的：给小模型（qwen3-0.6b）挑一个「不给它增加负担 / 它认识」的占位符形态，压低回显与幻觉。
 *
 *   node scripts/probe-echo.mjs            # 默认 qwen3-0.6b np=4，5 轮
 *   node scripts/probe-echo.mjs hy         # 对照：Hy-MT3
 */
import { LlamaWorker } from '../lib/llama.js'
import { DEFAULT_PLACEHOLDER, isIntact, makePlaceholder, placeholderParts, placeholderStyle, protectLine } from '../lib/markdown.js'

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const modelKey = (process.argv[2] || 'qwen').toLowerCase()
const MODEL_PATHS = {
  hy: `${ROOT}runtime/llama/models/Hy-MT3-1.8B-Q4_K_M.gguf`,
  qwen: `${ROOT}runtime/llama/models/Qwen3-0.6B-Q4_K_M.gguf`,
}
const server = `${ROOT}runtime/llama/bin/llama-server.exe`.replace(/\//g, '\\')
const model = (MODEL_PATHS[modelKey] ?? MODEL_PATHS.qwen).replace(/\//g, '\\')
const RUNS = 5

const STYLES = [...Object.keys(await import('../lib/markdown.js').then((m) => m.PLACEHOLDER_STYLES)), 'plain']

const SOURCE = [
  'Set `llamaContexts` to 16384 and restart the plugin.',
  'See https://github.com/ggml-org/llama.cpp/releases for the build.',
  'Models live under runtime/llama/models and cache in .cache.',
  'The reaper kills the server after thirty minutes of idle.',
]

// plain：codex 保护后把 token 展开回原片段（= 无占位符形态）。
const expandPlain = (entry) => placeholderParts(entry.body).map((part) => {
  const m = /^XCODEX(\d+)X$/.exec(part)
  return m ? (entry.tokens[Number(m[1])] ?? part) : part
}).join('')

const variants = STYLES.map((style) => {
  const prots = SOURCE.map((line) => protectLine(line, { protectCJK: true, style }))
  const bodies = prots.map((entry) => (style === 'plain' ? expandPlain(entry) : entry.body))
  return { style, prots, bodies }
})

const worker = new LlamaWorker({
  server, model, ctxSize: modelKey === 'hy' ? 16384 : 8192, parallel: 4, threads: 0,
  timeoutMs: 120_000, idleMs: 0, maxTokens: modelKey === 'hy' ? 2048 : 1024,
  disableThinking: modelKey !== 'hy',
})
await worker.ensureReady()

const tally = Object.fromEntries(STYLES.map((s) => [s, { echo: 0, missing: 0, ok: 0 }]))
for (let run = 0; run < RUNS; run += 1) {
  const outs = await Promise.all(variants.map((v) => worker.translate(v.bodies, { targetLanguage: 'zh' })))
  variants.forEach((v, vi) => {
    outs[vi].forEach((result, i) => {
      const text = String(result ?? '')
      const intact = v.style === 'plain' || isIntact(v.prots[i], text, v.style)
      if (!intact) tally[v.style].missing += 1
      else if (text.trim() === v.bodies[i].trim()) tally[v.style].echo += 1
      else tally[v.style].ok += 1
    })
  })
}

console.log(`model=${modelKey} runs=${RUNS} lines=${SOURCE.length} default=${DEFAULT_PLACEHOLDER}`)
for (const style of STYLES) {
  const t = tally[style]
  console.log(`${style.padEnd(8)} echo=${t.echo} missing-token=${t.missing} translated=${t.ok}`)
}
worker.stop()
process.exit(0)