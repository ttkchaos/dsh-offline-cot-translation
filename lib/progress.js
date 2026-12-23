/**
 * 模型安装脚本的进度行解析（Host 与单测共用；不依赖 cordis，便于独立测试）。
 *
 * 约定两种行形态：
 *   - `PROGRESS <pct> <done>/<total>MB`  —— setup-argos.ps1 流式下载打印；
 *   - 任意 `xx.x%`                      —— curl --progress-bar / wget 兜底。
 */
const SETUP_PROGRESS_RE = /PROGRESS\s+(\d{1,3}(?:\.\d+)?)\s+([\d.]+)\/([\d.]+)MB/
const SETUP_PERCENT_RE = /(\d{1,3}(?:\.\d+)?)\s*%/

/** 从一行输出解析下载进度（百分比）；无进度返回 null。 */
export function parseSetupProgress(line) {
  const m = SETUP_PROGRESS_RE.exec(line)
  if (m) return Number(m[1])
  const p = SETUP_PERCENT_RE.exec(line)
  return p ? Number(p[1]) : null
}