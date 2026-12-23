/**
 * 常驻 worker 进程的共用构件（lib/argos.js ArgosWorker 与 lib/llama.js LlamaWorker）：
 * stderr 尾巴捕获 + 空闲回收。两个 worker 共用同一套回收语义（空闲阈值 → 30s 扫描 →
 * 回收），在此收敛为一份实现；各自的 teardown 仍负责自己的资源清理（pid 记录 / 端口 /
 * pending 请求 / stopped 标记）。
 * 另承载跨进程活性锚与孤儿子进程清扫（setup pid 文件 / cmdline 签名清扫）。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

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

/** 进程是否仍存活（EPERM = 存在但无权限，按存活处理）。 */
export function pidAlive(pid) {
  if (!(Number.isInteger(pid) && pid > 0)) return false
  try { process.kill(pid, 0); return true } catch (err) { return err?.code === 'EPERM' }
}

/** setup pid 文件路径：「安装/下载进行中」的跨进程活性锚（动作开始写、结束清）。 */
export function setupPidPath(pluginDir) { return join(pluginDir, '.cache', 'setup.pid') }

/** 写当前进程 pid（尽力而为：失败时活性锚退化为「无记录」）。 */
export function writeSetupPid(pluginDir) {
  try { mkdirSync(dirname(setupPidPath(pluginDir)), { recursive: true }); writeFileSync(setupPidPath(pluginDir), String(process.pid)) } catch { /* best-effort */ }
}

/** 读记录的 pid；缺失或损坏返回 null。 */
export function readSetupPid(pluginDir) {
  try {
    const pid = Number.parseInt(readFileSync(setupPidPath(pluginDir), 'utf8').trim(), 10)
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch { return null }
}

/** 清 pid 记录（幂等）。 */
export function clearSetupPid(pluginDir) { try { rmSync(setupPidPath(pluginDir), { force: true }) } catch { /* ignore */ } }

/** 孤儿子进程签名：cmdline 须命中其一且含插件目录，避免误杀编辑器等同名进程。 */
export const ORPHAN_CHILD_SIGNATURE = /(setup-argos|python-embed|llama-server|get-pip\.py| -m pip | -m venv )/i

/** cmdline 是否命中本插件的子进程签名（插件目录 + 签名，大小写不敏感）。 */
export function matchesOrphanChild(args, pluginDir) {
  const hay = String(args ?? '')
  return hay.toLowerCase().includes(String(pluginDir).toLowerCase()) && ORPHAN_CHILD_SIGNATURE.test(hay)
}

/** 枚举全部进程（pid/ppid/cmdline）：win=CIM（wmic 自 24H2 起移除），posix=ps。 */
export function listProcesses({ run = spawnSync, platform = process.platform } = {}) {
  const res = platform === 'win32'
    ? run('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.CommandLine)" }'], { encoding: 'utf8', timeout: 8000, windowsHide: true })
    : run('ps', ['-eo', 'pid=', 'ppid=', 'args='], { encoding: 'utf8', timeout: 8000 })
  const rows = []
  for (const line of String(res?.stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split(platform === 'win32' ? '|' : /\s+/)
    const pid = Number.parseInt(parts[0], 10)
    const ppid = Number.parseInt(parts[1], 10)
    if (!Number.isInteger(pid) || pid <= 0) continue
    rows.push({ pid, ppid: Number.isInteger(ppid) ? ppid : 0, args: parts.slice(2).join(platform === 'win32' ? '|' : ' ') })
  }
  return rows
}

/**
 * 孤儿清扫：宿主强杀后仍存活、cmdline 命中本插件子进程签名（setup 脚本 / embed python /
 * pip / llama-server）的进程。Windows 不随父进程杀子进程——崩溃/强杀后下载器会残留。
 * 父进程为当前进程的行（自己的活子进程）不杀，避免误杀启动后立即开始的新动作。
 * @returns 被杀掉的 pid 列表
 */
export function sweepOrphanPluginChildren(pluginDir, { platform = process.platform, run = spawnSync, kill = (pid) => { try { process.kill(pid) } catch { /* 已退出 */ } }, selfPid = process.pid } = {}) {
  const killed = []
  for (const row of listProcesses({ run, platform })) {
    if (row.pid === selfPid || row.ppid === selfPid) continue
    if (!matchesOrphanChild(row.args, pluginDir)) continue
    kill(row.pid)
    killed.push(row.pid)
  }
  return killed
}