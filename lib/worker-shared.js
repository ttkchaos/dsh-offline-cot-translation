/**
 * 常驻 worker 进程的共用构件（lib/argos.js ArgosWorker 与 lib/llama.js LlamaWorker）：
 * stderr 尾巴捕获 + 空闲回收。两个 worker 共用同一套回收语义（空闲阈值 → 30s 扫描 →
 * 回收），在此收敛为一份实现；各自的 teardown 仍负责自己的资源清理（pid 记录 / 端口 /
 * pending 请求 / stopped 标记）。
 */

/** stderr 尾巴缓冲上限（字符）：错误信息只带尾巴，避免长进程无限增长。 */
export const STDERR_TAIL_LIMIT = 4000

/** 空闲回收扫描周期（毫秒）。 */
export const REAPER_INTERVAL_MS = 30_000

/** 把 chunk 追加到尾巴缓冲并按 limit 截断（保留尾部）。 */
export function appendStderrTail(current, chunk, limit = STDERR_TAIL_LIMIT) {
  return (String(current ?? '') + String(chunk ?? '')).slice(-limit)
}

/**
 * 空闲回收器：距上次活动超过 idleMs → onIdle()；idleMs ≤ 0 不回收（返回 null）。
 * 定时器 unref，不阻止进程退出；调用方持有句柄并在 teardown 时清除。
 * @param {number} idleMs 空闲回收阈值（毫秒）
 * @param options.lastActivity () => number — 调用方的最后活动时间戳（worker 每次请求刷新）
 * @param options.onIdle () => void — 回收动作（通常是 worker 的 teardown）
 * @returns {NodeJS.Timeout|null} 定时器句柄（null = 不回收）
 */
export function startIdleReaper(idleMs, { lastActivity, onIdle }) {
  if (!(idleMs > 0)) return null
  const timer = setInterval(() => {
    if (Date.now() - lastActivity() > idleMs) onIdle()
  }, REAPER_INTERVAL_MS)
  timer.unref?.()
  return timer
}
