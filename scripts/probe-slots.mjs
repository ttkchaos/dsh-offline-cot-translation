/**
 * 探 llama-server b13642 的槽位/缓存清理端点：
 * GET /slots 看占用；翻译一行后看 used；再试各种 erase/defrag 写法，看 used 是否归零。
 *
 *   node scripts/probe-slots.mjs
 */
import { spawn } from 'node:child_process'
import { request as httpRequest } from 'node:http'

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1').replace(/\//g, '\\')
const server = `${ROOT}runtime/llama/bin/llama-server.exe`
const model = `${ROOT}runtime/llama/models/Qwen3-0.6B-Q4_K_M.gguf`

function req(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const r = httpRequest({ host: '127.0.0.1', port, method, path, headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {} }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    r.on('error', reject)
    if (payload) r.write(payload)
    r.end()
  })
}

const child = spawn(server, ['-m', model, '--host', '127.0.0.1', '--port', '18321', '-c', '4096', '-np', '2', '--jinja', '--no-webui', '--kv-unified', '--slots'], { windowsHide: true })
const deadline = Date.now() + 120_000
while (true) {
  if (Date.now() > deadline) { console.log('boot timeout'); child.kill(); process.exit(1) }
  try {
    const h = await req(18321, 'GET', '/health')
    if (h.status === 200) break
  } catch { /* 尚未监听 */ }
  await new Promise((r) => setTimeout(r, 300))
}

const show = async (label) => {
  const s = await req(18321, 'GET', '/slots')
  console.log(`${label}: /slots -> ${s.text.slice(0, 240)}`)
}
await show('boot')

await req(18321, 'POST', '/v1/chat/completions', {
  messages: [{ role: 'user', content: 'Translate to Chinese: The harness boots a client plugin registry at shell start. Output only the translation.' }],
  max_tokens: 128, temperature: 0.7, stream: false, chat_template_kwargs: { enable_thinking: false },
})
await show('after-translate')

const attempts = [
  ['POST /slots/0 {action:erase}', () => req(18321, 'POST', '/slots/0', { action: 'erase' })],
  ['POST /slots/0?action=erase', () => req(18321, 'POST', '/slots/0?action=erase')],
  ['POST /slots {action:erase}', () => req(18321, 'POST', '/slots', { action: 'erase' })],
  ['POST /erase', () => req(18321, 'POST', '/erase')],
  ['POST /slots/0/erase', () => req(18321, 'POST', '/slots/0/erase')],
]
for (const [label, fn] of attempts) {
  try {
    const res = await fn()
    console.log(`${label} -> ${res.status} ${res.text.slice(0, 260)}`)
  } catch (err) { console.log(`${label} -> ERR ${err.message}`) }
  await show(`  after ${label}`)
}
child.kill()
process.exit(0)
