import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearSetupPid, matchesOrphanChild, pidAlive, readSetupPid, sweepOrphanPluginChildren, writeSetupPid,
} from '../lib/worker-shared.js'

test('pidAlive: own process alive, invalid pids dead', () => {
  assert.equal(pidAlive(process.pid), true)
  assert.equal(pidAlive(0), false)
  assert.equal(pidAlive(-3), false)
  assert.equal(pidAlive('x'), false)
})

test('setup pid roundtrip: write → read → clear (idempotent)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-pid-'))
  try {
    assert.equal(readSetupPid(dir), null)
    writeSetupPid(dir)
    assert.equal(readSetupPid(dir), process.pid)
    clearSetupPid(dir)
    assert.equal(readSetupPid(dir), null)
    clearSetupPid(dir)
    assert.equal(readSetupPid(dir), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('matchesOrphanChild: plugin dir + signature, case-insensitive', () => {
  const dir = 'D:\\x\\plug'
  assert.equal(matchesOrphanChild('powershell.exe -File D:\\x\\plug\\scripts\\setup-argos.ps1', dir), true)
  assert.equal(matchesOrphanChild('D:\\x\\plug\\runtime\\python-embed\\python.exe -m pip install x', dir), true)
  assert.equal(matchesOrphanChild('D:\\x\\PLUG\\runtime\\llama\\bin\\llama-server.exe -m x', dir), true)
  assert.equal(matchesOrphanChild('code.exe D:\\x\\plug\\index.js', dir), false)
  assert.equal(matchesOrphanChild('powershell -File C:\\y\\setup-argos.ps1', dir), false)
})

test('sweepOrphanPluginChildren: kills orphans, spares own children and editors', () => {
  const rows = [
    { pid: 100, ppid: 999, args: 'powershell.exe -File D:\\x\\plug\\scripts\\setup-argos.ps1' },
    { pid: 200, ppid: process.pid, args: 'D:\\x\\plug\\runtime\\python-embed\\python.exe worker.py' },
    { pid: 300, ppid: 999, args: 'code.exe D:\\x\\plug\\index.js' },
    { pid: 400, ppid: 999, args: 'D:\\x\\plug\\runtime\\llama\\bin\\llama-server.exe -m x.gguf' },
  ]
  const run = () => ({ stdout: rows.map((r) => `${r.pid}|${r.ppid}|${r.args}`).join('\n') })
  const killed = []
  const got = sweepOrphanPluginChildren('d:\\x\\plug', { platform: 'win32', run, kill: (pid) => killed.push(pid) })
  assert.deepEqual(got, [100, 400])
  assert.deepEqual(killed, [100, 400])
})