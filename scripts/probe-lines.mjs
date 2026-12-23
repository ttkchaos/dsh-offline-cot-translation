/**
 * 线路测速诊断：打印代理检测 + 三类候选（embed zip / pip 索引 / 模型）的实测吞吐与选中线路。
 * 用法：node scripts/probe-lines.mjs
 */
import { detectProxy, probeLine, selectFastest } from '../lib/net-lines.js'
import { EMBED_ZIP_CANDIDATES, PIP_INDEX_CANDIDATES, MODEL_CANDIDATES } from '../lib/model-install.js'

const proxy = detectProxy()
console.log(`proxy: ${proxy ?? '(none)'}`)
for (const [name, candidates] of [
  ['embed-zip', EMBED_ZIP_CANDIDATES],
  ['pip-index', PIP_INDEX_CANDIDATES],
  ['model', MODEL_CANDIDATES],
]) {
  await Promise.all(candidates.map(async (u) => {
    for (const [tag, p] of [['direct', null], ['proxy', proxy]]) {
      const bps = await probeLine(u, { proxy: p })
      console.log(`  ${tag.padEnd(6)} ${bps === null ? 'FAIL' : (bps / 1024).toFixed(0).padStart(6) + ' KB/s'}  ${u}`)
    }
  }))
  const win = await selectFastest(candidates, { proxy })
  console.log(`\n[${name}]`)
  console.log(`  => selected: ${win ? win.url : '(fallback first)'}`)
}