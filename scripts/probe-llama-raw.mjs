// llama-server 直连探针：量「并发请求 × 槽数」的真实行为（每请求 usage/tokens、延迟分布、服务器日志）。
// 用法：node scripts/probe-llama-raw.mjs [行数] [并发] [槽数np] [线程] [ctx]
import { spawn } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { join } from 'node:path'

const PLUGIN_DIR = join(process.cwd())
const SERVER = join(PLUGIN_DIR, 'runtime', 'llama', 'bin', 'llama-server.exe')
const MODEL = join(PLUGIN_DIR, 'runtime', 'llama', 'models', 'Hy-MT3-1.8B-Q4_K_M.gguf')

const n = Number(process.argv[2] ?? 40)
const concurrency = Number(process.argv[3] ?? 2)
const np = Number(process.argv[4] ?? 4)
const threads = Number(process.argv[5] ?? 0)
const ctxSize = Number(process.argv[6] ?? 16384)
// 可选第 7 参：追加 llama-server 参数（空格分隔），如 "--kv-unified"。
const extraArgs = String(process.argv[7] ?? '').trim().split(/\s+/).filter(Boolean)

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

const freePort = () => new Promise((resolve, reject) => {
  const srv = createServer()
  srv.once('error', reject)
  srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) })
})

const port = await freePort()
const args = ['-m', MODEL, '--host', '127.0.0.1', '--port', String(port), '-c', String(ctxSize), '-np', String(np), '--jinja', '--no-webui']
if (threads > 0) args.push('-t', String(threads))
args.push(...extraArgs)
const t0 = Date.now()
const child = spawn(SERVER, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
let serverLog = ''
child.stdout.on('data', (c) => { serverLog += c })
child.stderr.on('data', (c) => { serverLog += c })

const req = (method, path, body) => new Promise((resolve, reject) => {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
  const r = httpRequest({ host: '127.0.0.1', port, method, path, headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {} }, (res) => {
    let text = ''
    res.setEncoding('utf8')
    res.on('data', (c) => { text += c })
    res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(text) }) } catch { resolve({ status: res.statusCode, json: null, text }) } })
  })
  r.on('error', reject)
  if (payload) r.write(payload)
  r.end()
})

while (true) {
  try { const h = await req('GET', '/health'); if (h.status === 200) break } catch { /* wait */ }
  await new Promise((r) => setTimeout(r, 250))
}
console.log(`lines=${n} concurrency=${concurrency} np=${np} threads=${threads} ctx=${ctxSize}`)
console.log(`startup: ${((Date.now() - t0) / 1000).toFixed(2)}s`)

const prompt = (text) => ({
  messages: [{ role: 'user', content: `将以下文本翻译为中文，注意只需要输出翻译后的结果，不要额外解释：\n\n${text}` }],
  temperature: 0.7, top_p: 0.6, top_k: 20, repetition_penalty: 1.05,
  max_tokens: 2048, stream: false,
})

// 预热
for (const line of LINES.slice(0, 4)) await req('POST', '/v1/chat/completions', prompt(line))

// 计时批：并发上限 = concurrency
const results = []
let cursor = 0
const runOne = async () => {
  while (true) {
    const i = cursor
    cursor += 1
    if (i >= LINES.length) return
    const t = Date.now()
    const res = await req('POST', '/v1/chat/completions', prompt(LINES[i]))
    results[i] = { ms: Date.now() - t, usage: res.json?.usage, len: res.json?.choices?.[0]?.message?.content?.length ?? 0 }
  }
}
const tBatch = Date.now()
await Promise.all(Array.from({ length: Math.min(concurrency, LINES.length) }, runOne))
const total = (Date.now() - tBatch) / 1000

const withUsage = results.filter((r) => r.usage)
const promptTokens = withUsage.reduce((s, r) => s + (r.usage.prompt_tokens ?? 0), 0)
const completionTokens = withUsage.reduce((s, r) => s + (r.usage.completion_tokens ?? 0), 0)
const lat = results.map((r) => r.ms).sort((a, b) => a - b)
console.log(`warm ${n} lines: ${total.toFixed(2)}s  (${((total * 1000) / n).toFixed(0)} ms/line)`)
console.log(`tokens: prompt=${promptTokens} completion=${completionTokens}  → total ${(completionTokens / total).toFixed(1)} tok/s`)
console.log(`per-request latency: p50=${lat[Math.floor(lat.length / 2)]}ms min=${lat[0]}ms max=${lat[lat.length - 1]}ms`)
console.log(`avg completion tokens/line: ${(completionTokens / Math.max(1, withUsage.length)).toFixed(1)}`)

child.kill()
// Windows 下 kill 后立即 process.exit 会竞态泄漏子进程：等 close 真正落地再退。
await new Promise((resolve) => child.once('close', resolve))
process.exit(0)
