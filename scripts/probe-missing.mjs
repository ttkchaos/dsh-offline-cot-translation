// 探针：查「漏句子」——长思考文本过 llama 管线后，逐行对比原文/译文，
// 标出 空输出 / 原样回退 / 行数丢失 三类疑似漏点。
import { join } from 'node:path'
import { register } from 'node:module'

register(new URL('../tests/stubs/peer-loader.mjs', import.meta.url))
const { default: OfflineTranslator } = await import('../index.js')
const { LlamaWorker } = await import('../lib/llama.js')
const { resolveLlamaPaths } = await import('../lib/llama-install.js')
const { existsSync } = await import('node:fs')

const PLUGIN_DIR = join(process.cwd())
const hy = join(PLUGIN_DIR, 'runtime', 'llama', 'models', 'Hy-MT3-1.8B-Q4_K_M.gguf')
const modelId = existsSync(hy) ? 'hy-mt3-1.8b' : 'qwen3-0.6b'
  const paths = resolveLlamaPaths({ runtimeRoot: PLUGIN_DIR, modelId })
if (!existsSync(paths.server) || !existsSync(paths.model)) { console.error('llama server/model missing'); process.exit(1) }
console.log('model =', paths.model)
const worker = new LlamaWorker({ server: paths.server, model: paths.model, ctxSize: 16384, parallel: 4, threads: 0, timeoutMs: 120_000, idleMs: 0 })

const TEXT = [
  'The reasoning contains a numbered list that must survive translation intact:',
  '1. The harness boots a client plugin registry at shell start.',
  '2. The worker pool keeps python processes warm for thirty minutes.',
  '3. See https://github.com/ggml-org/llama.cpp/releases for the build.',
  '4. Model files live under `runtime/llama/models` and cache in `.cache`.',
  '5. This item mixes a path runtime/ws and 中文混排检测.',
  '6. Sixth item with inline code `llamaContexts` inside it.',
  '7. Seventh item mentioning workerIdleMs and timeoutMs values.',
  '8. Eighth item is plain english without any tokens.',
  '9. Ninth item 第九项中文主导混排.',
  '10. Tenth item closes the list and nothing follows it.',
  'After the list, a closing paragraph wraps up the reasoning text.',
].join('\n')

const inst = Object.create(OfflineTranslator.prototype)
inst.config = { showEnglish: { get: () => false }, timeoutMs: 120_000, llamaTimeoutMs: 120_000 }
inst.lineCache = new Map()

const t = Date.now()
const out = await OfflineTranslator.prototype._translateWholeSentence.call(
  inst, worker, TEXT, undefined, { targetLang: 'zh', engineId: 'llama' })
console.log(`elapsed ${((Date.now() - t) / 1000).toFixed(2)}s`)
const srcLines = TEXT.split('\n')
const outLines = out.split('\n')
console.log(`src lines=${srcLines.length} out lines=${outLines.length}`)
srcLines.forEach((src, i) => {
  const o = outLines[i] ?? '<MISSING>'
  const flag = o === '<MISSING>' ? 'MISS' : (o.trim() === '' ? 'EMPTY' : (o.trim() === src.trim() ? 'RAW' : 'ok'))
  if (flag !== 'ok') console.log(`[${flag}] #${i} ${src.slice(0, 60)}`)
})
console.log('--- output ---')
console.log(out)
worker.stop()
process.exit(0)
