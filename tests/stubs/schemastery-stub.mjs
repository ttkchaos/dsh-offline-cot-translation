/** 测试专用 peer stub：schemastery 的 z 链式调用全部返回可继续链式调用的哑对象。 */
const chain = () => {
  const fn = () => chain()
  return new Proxy(fn, {
    get(target, prop) {
      if (prop === 'then') return undefined
      return chain()
    },
    apply() {
      return chain()
    },
  })
}
export const z = chain()
export default z