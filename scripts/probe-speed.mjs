// 测速探针：常驻 worker 逐行翻译的耗时分解（冷/热、每行成本、并发 worker 对比）。
// 用法：node scripts/probe-speed.mjs [行数]
import { cpus } from 'node:os'
import { join } from 'node:path'
import { ArgosPool, ArgosWorker, resolveArgosPython } from '../lib/argos.js'

const PLUGIN_DIR = join(process.cwd())
const python = await resolveArgosPython({ runtimeRoot: PLUGIN_DIR })
if (!python) { console.log('no python'); process.exit(1) }

const LINES = []
const TEMPLATES = [
  'The setup script downloads the runtime and extracts it into the plugin directory.',
  'Wait — maybe the zh block is joined with newlines somewhere else per paragraph.',
  'Current assembly pushes the translation first and then the original block on a separate line.',
  'Let me check the worker lifecycle and see whether the child process is recycled after idle.',
  'The user complained that translation feels slow; we need a timing breakdown.',
]
const n = Number(process.argv[2] ?? 40)
for (let i = 0; i < n; i++) LINES.push(`${TEMPLATES[i % TEMPLATES.length]} (line ${i})`)

const worker = new ArgosWorker({ python, script: join(PLUGIN_DIR, 'python', 'worker.py') })
await worker.ensureReady()
console.log(`lines=${n} cpus=${cpus().length}`)

let t = Date.now()
await worker.translate(LINES.slice(0, 10))
console.log(`cold 10 lines: ${((Date.now() - t) / 1000).toFixed(2)}s`)

t = Date.now()
await worker.translate(LINES.slice(10, 20))
console.log(`warm 10 lines: ${((Date.now() - t) / 1000).toFixed(2)}s`)

t = Date.now()
await worker.translate(LINES)
const full = (Date.now() - t) / 1000
console.log(`warm ${n} lines: ${full.toFixed(2)}s  (${((full * 1000) / n).toFixed(0)} ms/line)`)

// 并发分片对比：4 个 worker 各译 1/4。
const shards = 4
const per = Math.ceil(n / shards)
const workers = await Promise.all(
  Array.from({ length: shards }, () => {
    const w = new ArgosWorker({ python, script: join(PLUGIN_DIR, 'python', 'worker.py') })
    return w.ensureReady().then(() => w)
  }),
)
t = Date.now()
await Promise.all(workers.map((w, i) => w.translate(LINES.slice(i * per, (i + 1) * per))))
const par = (Date.now() - t) / 1000
console.log(`parallel ${shards} workers x ${per}: ${par.toFixed(2)}s  (speedup ${(full / par).toFixed(2)}x)`)
for (const w of workers) w.stop()
worker.stop()

// 生产路径池：OMP 单线程 + 4 分片并发，对比单 worker 热态。
const pool = new ArgosPool({
  python,
  script: join(PLUGIN_DIR, 'python', 'worker.py'),
  size: 4,
  idleMs: 0,
  env: { OMP_NUM_THREADS: '1', OMP_THREAD_LIMIT: '1' },
})
await pool.ensureReady()
t = Date.now()
await pool.translate(LINES)
const pooled = (Date.now() - t) / 1000
console.log(`pool 4 workers omp1: ${pooled.toFixed(2)}s  (speedup ${(full / pooled).toFixed(2)}x)`)
pool.stop()
process.exit(0)
