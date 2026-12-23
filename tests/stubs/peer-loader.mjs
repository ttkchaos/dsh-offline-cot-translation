/** 解析钩子：把插件的 peer 依赖指到 tests/stubs/ 下的最小实现（插件目录无 node_modules）。 */
const STUBS = new Map([
  ['@deepseek-ai/cordis', new URL('./cordis-stub.mjs', import.meta.url).href],
  ['@deepseek-ai/schemastery', new URL('./schemastery-stub.mjs', import.meta.url).href],
])

export async function resolve(specifier, context, next) {
  const stub = STUBS.get(specifier)
  if (stub) return { url: stub, shortCircuit: true }
  return next(specifier, context)
}