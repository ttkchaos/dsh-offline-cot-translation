import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { extractArgosModel, sanitizeEntryName } from '../lib/model-install.js'

// 手工构造 zip（store + deflate 各一项、含目录项与嵌套路径），钉死解包器行为。
function buildZip(entries) {
  const locals = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const data = entry.method === 8 ? deflateRawSync(entry.data) : entry.data
    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(entry.method, 8)
    local.writeUInt32LE(0, 14) // crc 不校验
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)
    locals.push(local, data)
    const cent = Buffer.alloc(46 + nameBuf.length)
    cent.writeUInt32LE(0x02014b50, 0)
    cent.writeUInt16LE(entry.method, 10)
    cent.writeUInt32LE(data.length, 20)
    cent.writeUInt32LE(entry.data.length, 24)
    cent.writeUInt16LE(nameBuf.length, 28)
    cent.writeUInt32LE(offset, 42)
    nameBuf.copy(cent, 46)
    central.push(cent)
    offset += local.length + data.length
  }
  const cdOffset = offset
  let cdSize = 0
  for (const c of central) cdSize += c.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  return Buffer.concat([...locals, ...central, eocd])
}

test('extractArgosModel 解包 store 与 deflate 条目并保留嵌套路径', () => {
  const dir = mkdtempSync(join(tmpdir(), 'argos-zip-'))
  const zip = join(dir, 'm.argosmodel')
  writeFileSync(zip, buildZip([
    { name: 'translate-en_zh-1_9/', method: 0, data: Buffer.alloc(0) },
    { name: 'translate-en_zh-1_9/metadata.json', method: 0, data: Buffer.from('{"type":"translate"}', 'utf8') },
    { name: 'translate-en_zh-1_9/model.bin', method: 8, data: Buffer.from('x'.repeat(5000), 'utf8') },
  ]))
  const dest = join(dir, 'out')
  extractArgosModel(zip, dest)
  assert.equal(readFileSync(join(dest, 'translate-en_zh-1_9', 'metadata.json'), 'utf8'), '{"type":"translate"}')
  assert.equal(readFileSync(join(dest, 'translate-en_zh-1_9', 'model.bin'), 'utf8').length, 5000)
})

test('extractArgosModel 拒绝路径穿越条目', () => {
  const dir = mkdtempSync(join(tmpdir(), 'argos-zip-'))
  const zip = join(dir, 'evil.argosmodel')
  writeFileSync(zip, buildZip([{ name: '../evil.txt', method: 0, data: Buffer.from('x', 'utf8') }]))
  assert.throws(() => extractArgosModel(zip, join(dir, 'out')), /unsafe zip entry/)
  assert.equal(existsSync(join(dir, 'evil.txt')), false)
})

test('extractArgosModel 对非 zip 报明确错误', () => {
  const dir = mkdtempSync(join(tmpdir(), 'argos-zip-'))
  const zip = join(dir, 'bad.argosmodel')
  writeFileSync(zip, Buffer.from('not a zip at all'))
  assert.throws(() => extractArgosModel(zip, join(dir, 'out')), /no EOCD/)
})

test('sanitizeEntryName 拒绝盘符与空段', () => {
  assert.throws(() => sanitizeEntryName('../x.txt'), /unsafe zip entry/)
  assert.throws(() => sanitizeEntryName('a//b.txt'), /unsafe zip entry/)
  assert.equal(sanitizeEntryName('dir/'), null)
  assert.equal(sanitizeEntryName('a\\b.txt'), 'a/b.txt')
})
