/**
 * llama.cpp 可下载模型目录（插件页下载/删除、上下文/内存估算、运行时加载共用一份清单）。
 *
 * 约定：每个模型独立存放在 runtime/llama/models/<file>，可同时安装、按需切换；
 * 插件页逐模型提供下载/删除（删除只删该模型文件，保留共享的 llama-server 二进制）。
 * 许可：Hy-MT3-1.8B 与 Qwen3-0.6B 均为 Apache-2.0（权重不随仓库分发，运行时下载）。
 *
 * 上下文与 KV 内存：kvBytesPerToken = 2(K/V) × layers × kvHeads × headDim × 2(f16 字节)。
 *   - Hy-MT3-1.8B：32 层 × 4 KV 头 × 128 = 65,536 B/token（64 KiB）
 *   - Qwen3-0.6B：28 层 × 8 KV 头 × 128 = 114,688 B/token（112 KiB）
 * 估算的运行时内存 = 模型文件字节 + KV + 固定推理缓冲约 128MB（不含 CPU 运行库自身）。
 * llama-server 把总上下文按并行槽（-np，当前 4）均分：每槽 = 总量 ÷ 4，
 * defaultContext 因此按每槽目标值 × 4 配置（Hy 16384→4096/槽、Qwen 8192→2048/槽）。
 *
 * 占位符形态（placeholder）：保护管线送模型的 token 形态，见 lib/markdown.js
 * PLACEHOLDER_STYLES；小模型对 OOV token 回显率随形态变化（scripts/probe-echo.mjs 实测），
 * 按模型条目选形态以压低幻觉。未声明时管线回退 codex。
 */
export const LLAMA_RAM_OVERHEAD_BYTES = 128 * 1024 * 1024
export const LLAMA_CONTEXT_OPTIONS = Object.freeze([2048, 4096, 8192, 16384, 32768])

export const LLAMA_MODELS = Object.freeze([
  {
    id: 'hy-mt3-1.8b',
    name: 'Hy-MT3-1.8B',
    note: '腾讯混元翻译模型，102 语种（推荐）',
    file: 'Hy-MT3-1.8B-Q4_K_M.gguf',
    bytes: 1348432160,
    license: 'Apache-2.0',
    urls: [
      'https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/main/Hy-MT3-1.8B-Q4_K_M.gguf',
      'https://hf-mirror.com/tencent/Hy-MT3-1.8B-GGUF/resolve/main/Hy-MT3-1.8B-Q4_K_M.gguf',
    ],
    layers: 32,
    kvHeads: 4,
    headDim: 128,
    kvBytesPerToken: 65536,
    contexts: LLAMA_CONTEXT_OPTIONS,
    defaultContext: 16384, // 总窗口 = 4 并行槽 × 4096/槽
    disableThinking: false,
    maxTokens: 2048,
    placeholder: 'brace', // probe-echo：hy 全形态回显 0；统一走低负担形态（token 更短）
  },
  {
    id: 'qwen3-0.6b',
    name: 'Qwen3-0.6B',
    note: '轻量小模型，适合验证链路（质量低于 Hy-MT3）',
    file: 'Qwen3-0.6B-Q4_K_M.gguf',
    bytes: 396705472,
    license: 'Apache-2.0',
    urls: [
      'https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf',
      'https://hf-mirror.com/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf',
    ],
    layers: 28,
    kvHeads: 8,
    headDim: 128,
    kvBytesPerToken: 114688,
    contexts: LLAMA_CONTEXT_OPTIONS,
    defaultContext: 8192, // 总窗口 = 4 并行槽 × 2048/槽
    disableThinking: true,
    maxTokens: 1024,
    placeholder: 'brace', // probe-echo 胜者：回显 9/20 vs codex 11/20、missing 0（bracket 缺 5 最差）
  },
])

/**
 * 权重 sha256（小写 hex）：下载路径（lib/llama-install.js ensureLlamaRuntime）校验，
 * 失配 → 删除重下一次；探测（probeLlamaInstalled）只看大小不读全文件，保持插件页轻快。
 */
export const LLAMA_MODEL_SHA256 = Object.freeze({
  'hy-mt3-1.8b': 'bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942',
  'qwen3-0.6b': 'ac2d97712095a558e31573f62f466a3f9d93990898b0ec79d7c974c1780d524a',
})

export const DEFAULT_LLAMA_MODEL_ID = LLAMA_MODELS[0].id

/** 按 id 取模型条目；支持按 id 或显示名（大小写不敏感），找不到返回 null。 */
export function getLlamaModel(id) {
  if (typeof id !== 'string' || !id.trim()) return null
  const key = id.trim().toLowerCase()
  return LLAMA_MODELS.find((model) => model.id.toLowerCase() === key) ?? null
}

/** 列表用于校验配置值：非法 id 回退默认模型。 */
export function resolveLlamaModel(id) {
  return getLlamaModel(id) ?? LLAMA_MODELS[0]
}

/** 某个模型在指定上下文下的内存估算（字节）：权重 + KV 缓存 + 固定推理缓冲。 */
export function estimateLlamaMemory(modelOrId, contextTokens) {
  const model = typeof modelOrId === 'string' ? getLlamaModel(modelOrId) : modelOrId
  if (!model) return null
  const ctx = LLAMA_CONTEXT_OPTIONS.includes(contextTokens) ? contextTokens : model.defaultContext
  const kvBytes = ctx * model.kvBytesPerToken
  return {
    contextTokens: ctx,
    weightsBytes: model.bytes,
    kvBytes,
    overheadBytes: LLAMA_RAM_OVERHEAD_BYTES,
    totalBytes: model.bytes + kvBytes + LLAMA_RAM_OVERHEAD_BYTES,
  }
}

/** 每并行槽的额外开销（批次缓冲 / 计算图），推荐槽数时按槽计入。 */
export const LLAMA_SLOT_OVERHEAD_BYTES = 96 * 1024 * 1024

/**
 * 按空余内存推荐并行槽数：候选从大到小（4/2/1），取第一个满足
 * 权重×1.3 + KV 池 + 固定缓冲 + 槽数×槽开销 ≤ 空余内存×0.85 的槽数。
 * 空余内存未知（≤0）时返回首候选；实测上限 4（i7-13700K 上 np=6 吞吐回退），候选不再上探。
 * @param {string|object} modelOrId 模型 id 或条目
 * @param {number} contextTokens 总上下文窗口
 * @param {number} freeMemBytes 可用内存字节（os.freemem()）
 * @returns {number} 推荐槽数
 */
export function recommendLlamaParallel(modelOrId, contextTokens, freeMemBytes) {
  const est = estimateLlamaMemory(modelOrId, contextTokens)
  const candidates = [4, 2, 1]
  const free = Number(freeMemBytes) || 0
  if (!est || free <= 0) return candidates[0]
  const base = est.weightsBytes * 1.3 + est.kvBytes + est.overheadBytes
  const usable = free * 0.85
  for (const np of candidates) {
    if (base + np * LLAMA_SLOT_OVERHEAD_BYTES <= usable) return np
  }
  return candidates[candidates.length - 1]
}
