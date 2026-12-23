// llama 端到端测速探针：用真实 LlamaWorker 量「逐行并发翻译」的吞吐（ms/行、tok/s）。
// 用法：node scripts/probe-llama-speed.mjs [行数] [并行槽数] [线程数] [上下文]
// 对比不同 -np 槽数下的整批耗时；模型路径取 runtime/llama 下的已装文件。
import { cpus } from 'node:os'
import { join } from 'node:path'
import { LlamaWorker } from '../lib/llama.js'

const PLUGIN_DIR = join(process.cwd())
const SERVER = join(PLUGIN_DIR, 'runtime', 'llama', 'bin', 'llama-server.exe')
const MODEL = join(PLUGIN_DIR, 'runtime', 'llama', 'models', 'Hy-MT3-1.8B-Q4_K_M.gguf')

const n = Number(process.argv[2] ?? 40)
const parallel = Number(process.argv[3] ?? 4)
const threads = Number(process.argv[4] ?? 0)
const ctxSize = Number(process.argv[5] ?? 16384)

// 模拟 CoT 行：长短混合的英文思考句（带占位风格内容）。
const TEMPLATES = [
  'The user wants the translation plugin to feel faster, so we need a timing breakdown first.',
  'Wait — maybe the zh block is joined with newlines somewhere else per paragraph.',
  'Let me check the worker lifecycle and see whether the child process is recycled after idle.',
  'The setup script downloads the runtime and extracts it into the plugin directory.',
  'Current assembly pushes the translation first and then the original block on a separate line.',
  'If the cache key includes the engine and target language, switching engines cannot pollute results.',
  'I should verify that protectLine handles Windows paths and inline code before sending the line.',
  'The retry path re-translates lines whose placeholders were rewritten by the model.',
  'Maybe we can batch several lines into one request instead of one request per line.',
  'The llama-server keeps two parallel slots, so two lines can decode at the same time.',
]
const LINES = []
for (let i = 0; i < n; i++) LINES.push(`${TEMPLATES[i % TEMPLATES.length]} (line ${i})`)

const worker = new LlamaWorker({
  server: SERVER,
  model: MODEL,
  pidFile: join(PLUGIN_DIR, 'runtime', 'llama', 'llama-server.pid'),
  idleMs: 0,
  ctxSize,
  parallel,
  threads,
  maxTokens: 2048,
})

const t0 = Date.now()
await worker.ensureReady()
console.log(`lines=${n} np=${parallel} threads=${threads} ctx=${ctxSize} cpus=${cpus().length}`)
console.log(`startup (model load): ${((Date.now() - t0) / 1000).toFixed(2)}s`)

// 预热：4 行，排除首请求的残留开销。
let t = Date.now()
await worker.translate(LINES.slice(0, 4))
console.log(`warmup 4 lines: ${((Date.now() - t) / 1000).toFixed(2)}s`)

// 计时批：全部行。
t = Date.now()
const out = await worker.translate(LINES)
const full = (Date.now() - t) / 1000
console.log(`warm ${n} lines: ${full.toFixed(2)}s  (${((full * 1000) / n).toFixed(0)} ms/line)  ok=${out.filter((s) => s.length > 0).length}/${n}`)

// 单行延迟（热态）。
t = Date.now()
await worker.translate([LINES[0]])
console.log(`single warm line: ${Date.now() - t}ms`)

worker.stop()
// worker.stop() 内部是 child.kill()；等子进程真正结束再退，避免 Windows 下泄漏 llama-server。
await new Promise((r) => setTimeout(r, 600))
process.exit(0)
