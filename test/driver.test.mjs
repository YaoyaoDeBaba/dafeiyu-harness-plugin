// driver.mjs 的两道保险（--only / --dry）自测：全程在 os.tmpdir() 里造盘，绝不对着真实 runs 根开火
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DRIVER = join(ROOT, 'harness', 'driver.mjs')

// 为什么把 stdout/stderr 接到文件而不是管道：受限沙箱里 spawn 管道直接 EPERM，
// 文件接一样能拿到整段输出，换台机器跑也不会变。
function drive(...args) {
  const log = join(mkdtempSync(join(tmpdir(), 'sl-driver-out-')), 'out.log')
  const fd = openSync(log, 'w')
  const r = spawnSync(process.execPath, [DRIVER, ...args], { cwd: ROOT, stdio: ['ignore', fd, fd] })
  closeSync(fd)
  return { status: r.status, stdout: readFileSync(log, 'utf8') }
}

// 造一个「可流转」的最小 run：当前节点是 1.1-preflight（check=measured），
// 它只要求 research.json 里有 extracted[]；不建 refs/ 就不会触发「只量了单帧」那条硬拦。
function makeRun(root, name) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n示例\n')
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'low', maxRounds: 1 }))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ extracted: [{ what: 'mean', value: 0.3 }] }))
  return dir
}
const newRoot = () => mkdtempSync(join(tmpdir(), 'sl-driver-'))
const stages = (dir) => { try { return readdirSync(join(dir, 'stages')) } catch { return [] } }
const signals = (dir) => JSON.parse(readFileSync(join(dir, 'signals.json'), 'utf8'))

test('① --dry：算出可流转但一个字节都不落盘', () => {
  const root = newRoot()
  const dir = makeRun(root, 'run-dry')
  const r = drive('--runs', root, '--auto', '--once', '--dry')
  assert.equal(r.status, 0, r.stdout)
  assert.match(r.stdout, /可流转（dry，不写盘）/)
  assert.deepEqual(stages(dir), [], 'stages/ 不许新增文件')
  assert.ok(!existsSync(join(dir, 'signals.json')), 'signals.json 不许出现')
  assert.ok(!existsSync(join(dir, 'wake.jsonl')), 'wake.jsonl 不许出现')
})

test('② --auto（不带 --dry）：真推进，stages/ 多出 done 信号 + autoAdvanced=true', () => {
  const root = newRoot()
  const dir = makeRun(root, 'run-auto')
  const r = drive('--runs', root, '--auto', '--once')
  assert.equal(r.status, 0, r.stdout)
  assert.deepEqual(stages(dir), ['1.1-preflight.json'])
  assert.equal(JSON.parse(readFileSync(join(dir, 'stages', '1.1-preflight.json'), 'utf8')).status, 'done')
  assert.equal(signals(dir).canAdvance, true)
  assert.equal(signals(dir).autoAdvanced, true, 'signals.json 要记下这次是程序推进的')
})

test('③ --only：只处理名字含该子串的 run，另一个 run 的 stages/ 不动', () => {
  const root = newRoot()
  const hit = makeRun(root, 'keep-this-one')
  const miss = makeRun(root, 'other-run')
  const r = drive('--runs', root, '--auto', '--once', '--only', 'keep')
  assert.equal(r.status, 0, r.stdout)
  assert.deepEqual(stages(hit), ['1.1-preflight.json'])
  assert.equal(signals(hit).autoAdvanced, true)
  assert.deepEqual(stages(miss), [], '被筛掉的 run 不许被评估/写盘')
  assert.ok(!existsSync(join(miss, 'signals.json')), '被筛掉的 run 不许写 signals.json')
  assert.ok(!existsSync(join(miss, 'wake.jsonl')), '被筛掉的 run 不许写 wake.jsonl')
})
