/**
 * cordis.patch.yml 的 modelStatus 行定点写入器（settings.update 被 HMR 嵌套事务拒绝时的回退通道）。
 *
 * 只做一件事：在 `id: offline-translator` 条目内替换/插入 `modelStatus:` 一行，
 * 其余字节原样保留。任何越界迹象（条目缺失、行数多增、制表符混入）一律返回 null，
 * 由调用方放弃写入——宁可不更新状态，也不碰坏用户的 patch 层。
 */

/** 条目起始行：列表项 `- id: offline-translator` 或普通映射 `id: offline-translator`（含任意前导空格）。 */
const ENTRY_RE = /^(\s*)(?:-\s+)?id:\s*offline-translator\s*$/

/** JSON 值放进 YAML 单引号标量：内部单引号双写转义，双引号无需转义。 */
function yamlQuote(value) {
  return "'" + value.replace(/'/g, "''") + "'"
}

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * 把 statusJson 写入 yamlText 中 offline-translator 条目的指定 volatile 状态字段
 * （默认 modelStatus；llama 模型状态走 llamaStatus）。
 * @param {string} yamlText 当前 cordis.patch.yml 全文
 * @param {string} statusJson 单行 JSON 字符串（Host 推送的状态）
 * @param {string} field 目标字段名（modelStatus / llamaStatus）
 * @returns {string|null} 打补丁后的全文；无法安全打补丁时 null
 */
export function patchModelStatus(yamlText, statusJson, field = 'modelStatus') {
  if (typeof yamlText !== 'string' || typeof statusJson !== 'string') return null
  if (typeof field !== 'string' || !FIELD_RE.test(field)) return null
  if (statusJson.includes('\n') || statusJson.includes('\r') || statusJson.includes('\t')) return null
  if (yamlText.includes('\t')) return null
  const lines = yamlText.split('\n')
  const start = lines.findIndex((line) => ENTRY_RE.test(line))
  if (start < 0) return null
  const match = lines[start].match(ENTRY_RE)
  const dash = match[0].trimStart().startsWith('-')
  const baseIndent = match[1].length
  const keyCol = baseIndent + (dash ? 2 : 0)
  const childIndent = dash ? keyCol : keyCol + 2

  // 条目范围：从起始行下一行起，直到首个缩进回到 baseIndent 及以内的非空非注释行（新条目/顶层键）或文件尾。
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue
    const indent = line.length - line.trimStart().length
    if (indent <= baseIndent) { end = i; break }
  }

  // 规范位置：条目内 `config:` 子映射里（Host 的 this.config 与客户端 snapshot.value 都读这一层）。
  // 条目内其它层（如条目顶层）历史遗留的 modelStatus 行一律删除，避免双份状态互相打架。
  // 删除/替换时连同 YAML 宽度折行产生的续行（缩进更深的后续行）一起消费，保证自愈。
  const targetIndent = childIndent + 2
  const target = ' '.repeat(targetIndent) + `${field}:`
  const configRe = new RegExp('^' + ' '.repeat(childIndent) + 'config:\\s*$')
  const statusRe = new RegExp('^\\s*' + field + ':\\s')
  const indentOf = (line) => line.length - line.trimStart().length
  /** 从 arr[i] 起收集要消费的连续行：本身 + 缩进更深的续行（折行标量/块标量体）。 */
  const consumeIn = (arr, i, limit, into) => {
    into.push(i)
    const own = indentOf(arr[i])
    for (let j = i + 1; j < limit; j += 1) {
      if (/^\s*$/.test(arr[j])) break
      if (indentOf(arr[j]) > own) into.push(j)
      else break
    }
  }
  const strayIdx = []
  for (let i = start + 1; i < end; i += 1) if (statusRe.test(lines[i])) consumeIn(lines, i, end, strayIdx)
  const strayDrop = new Set(strayIdx)
  const stripped = lines.filter((_, i) => !strayDrop.has(i))
  // 过滤后行号会偏移，重新定位条目与 config。
  const start2 = stripped.findIndex((line) => ENTRY_RE.test(line))
  let end2 = stripped.length
  for (let i = start2 + 1; i < stripped.length; i += 1) {
    const line = stripped[i]
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue
    const indent = line.length - line.trimStart().length
    if (indent <= baseIndent) { end2 = i; break }
  }
  const configIdx2 = stripped.findIndex((line, i) => i > start2 && i < end2 && configRe.test(line))
  const statusLine = target + ' ' + yamlQuote(statusJson)
  let patched
  if (configIdx2 >= 0) {
    const hit = stripped.findIndex((line, i) => i > configIdx2 && i < end2 && statusRe.test(line))
    if (hit >= 0) {
      // 原地替换：连同续行一起删，再把新行插回 hit 在保留序列中的位置。
      const killIdx = []
      consumeIn(stripped, hit, end2, killIdx)
      const kill = new Set(killIdx)
      const keep = stripped.filter((_, i) => !kill.has(i))
      patched = keep.slice(0, hit).concat([statusLine], keep.slice(hit))
    } else {
      patched = stripped.slice(0, configIdx2 + 1).concat([statusLine], stripped.slice(configIdx2 + 1))
    }
  } else {
    patched = stripped.slice(0, start2 + 1).concat([statusLine], stripped.slice(start2 + 1))
  }

  // 硬护栏：条目行未被触碰、行数至多 +1、全文无制表符、条目仍存在。
  if (patched.length > lines.length + 1) return null
  if (start2 < 0 || patched[start2] !== lines[start]) return null
  if (patched.some((line) => line.includes('\t'))) return null
  if (!patched.some((line) => ENTRY_RE.test(line))) return null
  return patched.join('\n')
}