// 模型动作触发器解析：客户端按钮写 volatile `modelAction`，Host 侦测变化后分发。
//
// token 约定（target 缺省 = argos，保证旧版本表单/已存 token 兼容）：
//   - 普通时间戳字符串              → 安装 argos 模型（en→zh 整句兜底模型）；
//   - `delete:<时间戳>`             → 删除 argos 模型；
//   - `llama:<时间戳>`              → 安装 llama 模型目录里的默认模型（旧格式兼容）；
//   - `llama:<modelId>:<时间戳>`    → 安装指定 llama 模型（lib/llama-models.js 的 id）；
//   - `llama-delete:<时间戳>`       → 删除 llama 默认模型；
//   - `llama-delete:<modelId>:<ts>` → 删除指定 llama 模型；
//   - 空串                          → 无动作。
// 前缀而非独立字段：复用已验证可用的触发通道（settings volatile → document-updated），
// 启动时 Host 认领当前 token，重启不重放旧点击。
const REMOVE_PREFIX = 'delete:'
const LLAMA_INSTALL_PREFIX = 'llama:'
const LLAMA_REMOVE_PREFIX = 'llama-delete:'

function parseModelScoped(rest) {
  const sep = rest.indexOf(':')
  if (sep <= 0) return undefined
  return rest.slice(0, sep)
}

/** 解析触发器 token；无法识别或空返回 null。 */
export function parseModelAction(token) {
  if (typeof token !== 'string' || token === '') return null
  if (token.startsWith(LLAMA_REMOVE_PREFIX)) {
    const model = parseModelScoped(token.slice(LLAMA_REMOVE_PREFIX.length))
    return model ? { kind: 'remove', target: 'llama', model } : { kind: 'remove', target: 'llama' }
  }
  if (token.startsWith(REMOVE_PREFIX)) return { kind: 'remove', target: 'argos' }
  if (token.startsWith(LLAMA_INSTALL_PREFIX)) {
    const model = parseModelScoped(token.slice(LLAMA_INSTALL_PREFIX.length))
    return model ? { kind: 'install', target: 'llama', model } : { kind: 'install', target: 'llama' }
  }
  return { kind: 'install', target: 'argos' }
}

/** 安装动作的 token 构造（客户端/测试用，保证前缀一致）。 */
export function installActionToken(now = Date.now(), target = 'argos', model = '') {
  if (target !== 'llama') return `${now}`
  return model ? `${LLAMA_INSTALL_PREFIX}${model}:${now}` : `${LLAMA_INSTALL_PREFIX}${now}`
}

/** 删除动作的 token 构造（客户端用，保证前缀一致）。 */
export function removeActionToken(now = Date.now(), target = 'argos', model = '') {
  if (target !== 'llama') return `${REMOVE_PREFIX}${now}`
  return model ? `${LLAMA_REMOVE_PREFIX}${model}:${now}` : `${LLAMA_REMOVE_PREFIX}${now}`
}
