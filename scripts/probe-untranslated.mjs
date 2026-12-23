// 探针：把用户指「没翻译」的那段思考文本过一遍 _translateArgos，逐行看哪些回退原文。
import { join } from 'node:path'
import { register } from 'node:module'
import { ArgosWorker, resolveArgosPython } from '../lib/argos.js'

register(new URL('../tests/stubs/peer-loader.mjs', import.meta.url))
const { default: OfflineTranslator } = await import('../index.js')

const PLUGIN_DIR = join(process.cwd())
const python = await resolveArgosPython({ runtimeRoot: PLUGIN_DIR })
const worker = new ArgosWorker({ python, script: join(PLUGIN_DIR, 'python', 'worker.py') })
await worker.ensureReady()

const TEXT = [
  'Current assembly: parts.push(showEnglish ? `${zh}\\n${block.lines.join(\'\\n\')}` : zh) — so zh block, then original English block on a separate line??',
  'Then why does the user see them joined on the same sentence? Hmm — maybe zh here is the entire zh block joined with newlines... and the English original block\'s lines follow after it.',
  'That should already be separated lines... unless the zh lines and en lines are being joined somewhere else per paragraph.',
  "Wait — the user's complaint: 中英文不要直接组合，要分行显示：中文一行、英文另起一行，别拼在同一句里",
  'so for each paragraph, zh translation and en original are concatenated per sentence within the same line?',
].join('\n')

const inst = Object.create(OfflineTranslator.prototype)
inst.config = { showEnglish: { get: () => false }, timeoutMs: 30000 }
const t = Date.now()
const out = await OfflineTranslator.prototype._translateArgos.call(inst, worker, TEXT, undefined)
console.log(`elapsed ${((Date.now() - t) / 1000).toFixed(2)}s`)
console.log('--- output ---')
console.log(out)
worker.stop()
process.exit(0)
