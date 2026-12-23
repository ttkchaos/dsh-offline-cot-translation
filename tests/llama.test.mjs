import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_PARALLEL, buildLlamaServerArgs, LlamaWorker, sweepStaleLlamaServer } from '../lib/llama.js'
import { LLAMA_MODELS } from '../lib/llama-models.js'

/** 假 llama-server：按命令行 --port 起本地 HTTP 服务，模拟 /health 与 /v1/chat/completions。 */
function makeFakeServer() {
  const state = { requests: [], healthCalls: 0, maxConcurrent: 0, concurrent: 0, failStatus: 0, delayMs: 0 }
  class FakeChild extends EventEmitter {
    constructor(args) {
      super()
      this.stdout = new EventEmitter()
      this.stderr = new EventEmitter()
      this.killed = false
      this.args = args
      const portIndex = args.indexOf('--port')
      httpServer.listen(Number(args[portIndex + 1]), '127.0.0.1')
    }
    kill() {
      this.killed = true
      if (httpServer.listening) httpServer.close(() => {})
      this.emit('close', 0)
    }
  }
  const httpServer = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      state.healthCalls += 1
      // 模拟启动加载：前两次 503，第三次 200。
      if (state.healthCalls < 3) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end('{"error":{"message":"Loading model"}}')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"status":"ok"}')
      return
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        state.concurrent += 1
        state.maxConcurrent = Math.max(state.maxConcurrent, state.concurrent)
        const parsed = JSON.parse(body)
        state.requests.push(parsed)
        const finish = () => {
          state.concurrent -= 1
          if (state.failStatus) {
            res.writeHead(state.failStatus, { 'Content-Type': 'text/plain' })
            res.end('boom')
            return
          }
          const prompt = parsed.messages?.[0]?.content ?? ''
          const source = prompt.split('\n\n').slice(1).join('\n\n') || prompt
          const content = `T(${source})`
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }))
        }
        if (state.delayMs > 0) setTimeout(finish, state.delayMs)
        else finish()
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  return { state, spawnImpl: (command, args) => new FakeChild(args), httpServer }
}

test('buildLlamaServerArgs：回环监听、并行槽、jinja/webui 开关与线程参数', () => {
  const args = buildLlamaServerArgs({ model: 'm.gguf', port: 12345, threads: 4 })
  assert.deepEqual(args.slice(0, 2), ['-m', 'm.gguf'])
  assert.ok(args.includes('--host') && args.includes('127.0.0.1'))
  assert.ok(args.includes('--port') && args.includes('12345'))
  assert.ok(args.includes('--jinja'))
  assert.ok(args.includes('--no-webui'))
  assert.ok(args.includes('--kv-unified'))
  assert.ok(args.includes('-np'))
  assert.equal(args[args.indexOf('-np') + 1], String(DEFAULT_PARALLEL))
  assert.ok(args.includes('-t') && args.includes('4'))
})

test('默认并行槽 = 4：每模型每槽上下文（总窗口 ÷ 槽数）不低于 2048 token', () => {
  assert.equal(DEFAULT_PARALLEL, 4)
  for (const model of LLAMA_MODELS) {
    assert.ok(model.defaultContext / DEFAULT_PARALLEL >= 2048,
      `${model.id}: 每槽上下文 ${model.defaultContext / DEFAULT_PARALLEL} 过小`)
  }
})

test('LlamaWorker：轮询 /health 就绪后按目标语言拼提示词逐行翻译', async () => {
  const fake = makeFakeServer()
  const worker = new LlamaWorker({
    server: 'llama-server',
    model: 'qwen.gguf',
    spawnImpl: fake.spawnImpl,
    idleMs: 0,
    healthIntervalMs: 10,
  })
  const out = await worker.translate(['hello', '', 'world'], { targetLanguage: 'ja', timeoutMs: 5000 })
  assert.deepEqual(out, ['T(hello)', '', 'T(world)'])
  assert.equal(fake.state.requests.length, 2)
  const prompt = fake.state.requests[0].messages[0].content
  assert.ok(prompt.includes('将以下文本翻译为日语'), prompt)
  assert.ok(prompt.endsWith('hello'), prompt)
  // 一个空行不发请求
  assert.equal(fake.state.requests[1].messages[0].content.endsWith('world'), true)
  worker.stop()
  assert.equal(fake.httpServer.listening, false)
})

test('LlamaWorker：并行槽并发请求且结果保序；disableThinking 透传 chat_template_kwargs', async () => {
  const fake = makeFakeServer()
  fake.state.delayMs = 30
  const worker = new LlamaWorker({
    server: 'llama-server',
    model: 'qwen.gguf',
    spawnImpl: fake.spawnImpl,
    idleMs: 0,
    parallel: 2,
    healthIntervalMs: 10,
    disableThinking: true,
  })
  const lines = ['one', 'two', 'three', 'four']
  const out = await worker.translate(lines, { targetLanguage: 'zh', timeoutMs: 5000 })
  assert.deepEqual(out, ['T(one)', 'T(two)', 'T(three)', 'T(four)'])
  assert.equal(fake.state.maxConcurrent, 2)
  assert.ok(fake.state.requests[0].messages[0].content.includes('将以下文本翻译为中文'))
  assert.deepEqual(fake.state.requests[0].chat_template_kwargs, { enable_thinking: false })
  worker.stop()
})

test('LlamaWorker：不支持的 targetLanguage 直接报错', async () => {
  const worker = new LlamaWorker({ server: 'llama-server', model: 'm.gguf', spawnImpl: () => { throw new Error('should not spawn') } })
  await assert.rejects(() => worker.translate(['x'], { targetLanguage: 'xx-unknown', timeoutMs: 1000 }), /unsupported target language/)
})

test('LlamaWorker：HTTP 非 200 报错；abort 取消请求', async () => {
  const fake = makeFakeServer()
  const worker = new LlamaWorker({
    server: 'llama-server', model: 'm.gguf', spawnImpl: fake.spawnImpl, idleMs: 0, healthIntervalMs: 10,
  })
  fake.state.failStatus = 500
  await assert.rejects(() => worker.translate(['hello'], { targetLanguage: 'zh', timeoutMs: 5000 }), /HTTP 500/)
  fake.state.failStatus = 0
  const controller = new AbortController()
  fake.state.delayMs = 500
  const pending = worker.translate(['slow'], { targetLanguage: 'zh', timeoutMs: 5000, signal: controller.signal })
  setTimeout(() => controller.abort(), 40)
  await assert.rejects(pending, /aborted/)
  worker.stop()
})

test('LlamaWorker：stop 后 ensureReady 抛错，运行的进程被 kill', () => {
  const fake = makeFakeServer()
  const worker = new LlamaWorker({ server: 'llama-server', model: 'm.gguf', spawnImpl: fake.spawnImpl, idleMs: 0 })
  worker.stop()
  return assert.rejects(() => worker.ensureReady(), /stopped/)
})

test('sweepStaleLlamaServer：杀掉记录中的存活进程并移除记录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llama-sweep-'))
  const pidFile = join(dir, 'llama-server.pid')
  const dummy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { windowsHide: true })
  const exited = new Promise((resolve) => dummy.once('exit', resolve))
  writeFileSync(pidFile, JSON.stringify({ pid: dummy.pid, port: 1, model: 'm.gguf', binary: 'node', startedAt: Date.now() }))
  const killed = await sweepStaleLlamaServer(pidFile, { killWaitMs: 3000 })
  assert.equal(killed, dummy.pid)
  assert.equal(existsSync(pidFile), false)
  await exited
  rmSync(dir, { recursive: true, force: true })
})

test('sweepStaleLlamaServer：记录已死只清记录不杀', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llama-sweep-'))
  const pidFile = join(dir, 'llama-server.pid')
  const dummy = spawn(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true })
  await new Promise((resolve) => dummy.once('exit', resolve))
  writeFileSync(pidFile, JSON.stringify({ pid: dummy.pid, port: 1, model: 'm.gguf', binary: 'node', startedAt: 0 }))
  const killed = await sweepStaleLlamaServer(pidFile)
  assert.equal(killed, null)
  assert.equal(existsSync(pidFile), false)
  rmSync(dir, { recursive: true, force: true })
})

test('LlamaWorker：_launch 写 pidFile 记录，stop 后移除', async () => {
  const fake = makeFakeServer()
  const dir = mkdtempSync(join(tmpdir(), 'llama-pid-'))
  const pidFile = join(dir, 'llama-server.pid')
  const worker = new LlamaWorker({
    server: 'llama-server', model: 'm.gguf',
    spawnImpl: (command, args) => { const c = fake.spawnImpl(command, args); c.pid = 424242; return c },
    idleMs: 0, healthIntervalMs: 10, pidFile,
  })
  await worker.ensureReady()
  assert.ok(existsSync(pidFile))
  const info = JSON.parse(readFileSync(pidFile, 'utf8'))
  assert.equal(info.pid, 424242)
  worker.stop()
  assert.equal(existsSync(pidFile), false)
  rmSync(dir, { recursive: true, force: true })
})
