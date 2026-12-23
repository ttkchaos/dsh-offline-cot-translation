/**
 * 「占位符引起的模型幻觉吗」对照实验：同批骨架行，A=带 XCODEX 占位符（现管线送模型的形态），
 * B=把占位符还原成原始片段（纯文本形态）。各跑 RUNS 轮，统计 回显（out===in）/ 缺 token / 正常翻译。
 * 若 B 的回显率显著低于 A → 占位符是回显的主因；若持平 → 模型质量天花板，占位符只是伴随。
 *
 *   node scripts/probe-echo.mjs            # 默认 qwen3-0.6b np=4
 *   node scripts/probe-echo.mjs hy         # 对照：Hy-MT3
 */
import { LlamaWorker } from '../lib/llama.js'
import { protectLine } from '../lib/markdown.js'

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const modelKey = (process.argv[2] || 'qwen').toLowerCase()
const MODEL_PATHS = {
  hy: `${ROOT}runtime/llama/models/Hy-MT3-1.8B-Q4_K_M.gguf`,
  qwen: `${ROOT}runtime/llama/models/Qwen3-0.6B-Q4_K_M.gguf`,
}
const server = `${ROOT}runtime/llama/bin/llama-server.exe`.replace(/\//g, '\\')
const model = (MODEL_PATHS[modelKey] ?? MODEL_PATHS.qwen).replace(/\//g, '\\')
const RUNS = 5

const SOURCE = [
  'Set `llamaContexts` to 16384 and restart the plugin.',
  'See https://github.com/ggml-org/llama.cpp/releases for the build.',
  'Models live under runtime/llama/models and cache in .cache.',
  'The reaper kills the server after thirty minutes of idle.',
]
const prots = SOURCE.map((line) => protectLine(line, { protectCJK: true }))
const plainBodies = prots.map((entry) =>
  entry.body.replace(/XCODEX(\d+)X/g, (_m, i) => entry.tokens[Number(i)] ?? `XCODEX${i}X`))

const worker = new LlamaWorker({
  server, model, ctxSize: modelKey === 'hy' ? 16384 : 8192, parallel: 4, threads: 0,
  timeoutMs: 120_000, idleMs: 0, maxTokens: modelKey === 'hy' ? 2048 : 1024,
  disableThinking: modelKey !== 'hy',
})
await worker.ensureReady()

const tally = { A: { echo: 0, missing: 0, ok: 0 }, B: { echo: 0, missing: 0, ok: 0 } }
for (let run = 0; run < RUNS; run += 1) {
  const [outA, outB] = await Promise.all([
    worker.translate(prots.map((p) => p.body), { targetLanguage: 'zh' }),
    worker.translate(plainBodies, { targetLanguage: 'zh' }),
  ])
  // A 带占位符：缺 token = 幻觉改写；B 纯文本：无占位符可校验，只比分回显/翻译。
  outA.forEach((result, i) => {
    const text = String(result ?? '')
    const intact = prots[i].tokens.every((_t, ti) => text.includes(`XCODEX${ti}X`))
    if (!intact) tally.A.missing += 1
    else if (text.trim() === prots[i].body.trim()) tally.A.echo += 1
    else tally.A.ok += 1
  })
  outB.forEach((result, i) => {
    const text = String(result ?? '')
    if (text.trim() === plainBodies[i].trim()) tally.B.echo += 1
    else tally.B.ok += 1
  })
}
console.log(`model=${modelKey} runs=${RUNS} lines=${SOURCE.length}`)
console.log(`A(placeholder) echo=${tally.A.echo} missing-token=${tally.A.missing} translated=${tally.A.ok}`)
console.log(`B(plain)       echo=${tally.B.echo} missing-token=${tally.B.missing} translated=${tally.B.ok}`)
worker.stop()
process.exit(0)