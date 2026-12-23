import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ArgosPool, ArgosWorker, assembleBilingual, resolveArgosPython, splitParagraphs } from '../lib/argos.js'

const PLUGIN_DIR = join(fileURLToPath(new URL('.', import.meta.url)), '..')

/** 假子进程：stdout/stderr 为可注入事件源，stdin 记录写入。 */
class FakeChild extends EventEmitter {
  constructor() {
    super()
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    this.stdin = { written: [], write(chunk) { this.written.push(chunk) } }
    this.killed = false
  }
  kill() { this.killed = true }
  emitReady(extra = {}) { this.stdout.emit('data', Buffer.from(`${JSON.stringify({ ready: true, ...extra })}\n`, 'utf8')) }
  emitResponse(message) { this.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`, 'utf8')) }
  emitExit(code = 0) { this.emit('close', code) }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('splitParagraphs：空行分段、段内非空行、空段剔除', () => {
  assert.deepEqual(splitParagraphs('a1\na2\n\nb1\n\n\nb2'), [['a1', 'a2'], ['b1'], ['b2']])
  assert.deepEqual(splitParagraphs('  spaced  \n\nx'), [['  spaced  '], ['x']])
  assert.deepEqual(splitParagraphs('').length, 1)
})

test('assembleBilingual：段落级对照与 showEnglish 开关', () => {
  const paras = [['Hello.', 'World.'], ['Bye.']]
  const zh = [['你好。', '世界。'], ['再见。']]
  assert.equal(
    assembleBilingual(paras, zh, true),
    '你好。\n\nHello.\n\n世界。\n\nWorld.\n\n再见。\n\nBye.',
  )
  assert.equal(assembleBilingual(paras, zh, false), '你好。\n世界。\n\n再见。')
})

test('worker：ready 后按 id 往返翻译请求', async () => {
  let child
  const worker = new ArgosWorker({
    python: 'py',
    script: 'worker.py',
    spawnImpl: () => {
      child = new FakeChild()
      setImmediate(() => child.emitReady())
      return child
    },
    idleMs: 0,
  })
  const pending = worker.translate(['a', 'b'])
  await tick()
  const request = JSON.parse(child.stdin.written[0])
  assert.equal(request.id, 1)
  assert.deepEqual(request.lines, ['a', 'b'])
  child.emitResponse({ id: 1, ok: true, zh: ['甲', '乙'] })
  assert.deepEqual(await pending, ['甲', '乙'])
  worker.stop()
  assert.ok(child.killed)
})

test('pool：连续分片并发翻译、乱序响应按序拼回', async () => {
  const children = []
  const pool = new ArgosPool({
    python: 'py',
    script: 'worker.py',
    size: 2,
    idleMs: 0,
    spawnImpl: () => {
      const child = new FakeChild()
      children.push(child)
      setImmediate(() => child.emitReady())
      return child
    },
  })
  const pending = pool.translate(['a', 'b', 'c', 'd'])
  await tick()
  assert.equal(children.length, 2)
  const requests = children.map((child) => JSON.parse(child.stdin.written[0]))
  assert.deepEqual(requests.map((request) => request.lines), [['a', 'b'], ['c', 'd']])
  // 乱序响应：1 号 worker 先回，拼回仍须保持分片顺序。
  children[1].emitResponse({ id: requests[1].id, ok: true, zh: ['丙', '丁'] })
  children[0].emitResponse({ id: requests[0].id, ok: true, zh: ['甲', '乙'] })
  assert.deepEqual(await pending, ['甲', '乙', '丙', '丁'])
  pool.stop()
})

test('pool：单行请求只发一个 worker', async () => {
  const children = []
  const pool = new ArgosPool({
    python: 'py',
    script: 'worker.py',
    size: 3,
    idleMs: 0,
    spawnImpl: () => {
      const child = new FakeChild()
      children.push(child)
      setImmediate(() => child.emitReady())
      return child
    },
  })
  const pending = pool.translate(['only'])
  await tick()
  assert.equal(children.length, 1)
  children[0].emitResponse({ id: 1, ok: true, zh: ['仅'] })
  assert.deepEqual(await pending, ['仅'])
  pool.stop()
})

test('worker：并发请求乱序响应按 id 匹配', async () => {
  let child
  const worker = new ArgosWorker({
    python: 'py',
    script: 'worker.py',
    spawnImpl: () => {
      child = new FakeChild()
      setImmediate(() => child.emitReady())
      return child
    },
    idleMs: 0,
  })
  const first = worker.translate(['one'])
  await tick()
  const second = worker.translate(['two'])
  await tick()
  child.emitResponse({ id: 2, ok: true, zh: ['二'] })
  child.emitResponse({ id: 1, ok: true, zh: ['一'] })
  assert.deepEqual(await second, ['二'])
  assert.deepEqual(await first, ['一'])
  worker.stop()
})

test('worker：ok=false 响应以错误 reject', async () => {
  let child
  const worker = new ArgosWorker({
    python: 'py',
    script: 'worker.py',
    spawnImpl: () => {
      child = new FakeChild()
      setImmediate(() => child.emitReady())
      return child
    },
    idleMs: 0,
  })
  const pending = worker.translate(['boom'])
  await tick()
  child.emitResponse({ id: 1, ok: false, error: 'cuda exploded' })
  await assert.rejects(pending, /cuda exploded/)
  worker.stop()
})

test('worker：ready=false 时 ensureReady 抛错并回收', async () => {
  let child
  const worker = new ArgosWorker({
    python: 'py',
    script: 'worker.py',
    spawnImpl: () => {
      child = new FakeChild()
      setImmediate(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ ready: false, error: 'no model' })}\n`, 'utf8')))
      return child
    },
    idleMs: 0,
  })
  await assert.rejects(worker.ensureReady(), /no model/)
  assert.ok(child.killed)
})

test('worker：进程退出时挂起请求全部 reject', async () => {
  let child
  const worker = new ArgosWorker({
    python: 'py',
    script: 'worker.py',
    spawnImpl: () => {
      child = new FakeChild()
      setImmediate(() => child.emitReady())
      return child
    },
    idleMs: 0,
  })
  const pending = worker.translate(['x'])
  await tick()
  child.emitExit(3)
  await assert.rejects(pending, /exited \(code 3\)/)
  worker.stop()
})

test('worker：signal abort 立即 reject 并移除挂起', async () => {
  let child
  const worker = new ArgosWorker({
    python: 'py',
    script: 'worker.py',
    spawnImpl: () => {
      child = new FakeChild()
      setImmediate(() => child.emitReady())
      return child
    },
    idleMs: 0,
  })
  const controller = new AbortController()
  const pending = worker.translate(['y'], { signal: controller.signal })
  await tick()
  controller.abort()
  await assert.rejects(pending, /aborted/)
  worker.stop()
})

test('resolveArgosPython：显式路径命中存在性；全落空返回 null', async () => {
  const workerScript = join(PLUGIN_DIR, 'python', 'worker.py')
  assert.equal(await resolveArgosPython({ explicit: workerScript }), workerScript)
  const saved = process.env.LOCALAPPDATA
  delete process.env.LOCALAPPDATA
  try {
    assert.equal(await resolveArgosPython({ probe: async () => null }), null)
  } finally {
    if (saved !== undefined) process.env.LOCALAPPDATA = saved
  }
  assert.ok(existsSync(workerScript))
})
