// 票泵 U4：全局 / 单案静音开关（<run>/pump.pause、SELFLOOP_PAUSE=1）
//
// 真机事故（2026-11-23）：用户离开两天，同一个节点每 30 分钟一条，刷了 20+ 条；
// 只能手工改 pump.json 时间戳静音。现在：放一个 pump.pause 就是"这台单子别吵我"，
// 删掉就自动恢复；SELFLOOP_PAUSE=1 是"所有单子都别吵我"的全局开关。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startPump } from '../lib/pump.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function fakeHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'sl-pause-h-'))
  writeFileSync(join(dir, 'pipeline.mjs'), [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "const i = process.argv.indexOf('--run')",
    "const run = process.argv[i + 1]",
    "const c = run + '/../calls.txt'",
    "let n = 0",
    "try { n = Number(readFileSync(c, 'utf8')) } catch { n = 0 }",
    'writeFileSync(c, String(n + 1))',
    "const plan = JSON.parse(readFileSync(run + '/.fake.json', 'utf8'))",
    "process.stdout.write(plan.out || '')",
    'process.exit(plan.code)',
  ].join('\n'))
  return dir
}

function mkRun(root, name = 'sl-订单', { code = 11, out = '等待用户：2.4b-userreview-r1（填 forms 后自动续推）', session = 'sess-pause' } = {}) {
  const dir = join(root, name)
  mkdirSync(join(dir, 'tickets'), { recursive: true })
  mkdirSync(join(dir, 'forms'), { recursive: true })
  writeFileSync(join(dir, 'order.json'), JSON.stringify({ title: '静音自测单', session }))
  writeFileSync(join(dir, '.fake.json'), JSON.stringify({ code, out }))
  writeFileSync(join(root, 'calls.txt'), '0')
  return dir
}

async function runPump(root, harness, sent, logs, ms = 200) {
  const stop = startPump({
    harnessDir: harness,
    runsRoot: root,
    intervalMs: 25,
    notifyAgent: async (s, x) => { sent.push({ s, x }); return { ok: true } },
    log: (m) => logs.push(m),
  })
  await sleep(ms)
  stop()
}

const calls = (root) => Number(readFileSync(join(root, 'calls.txt'), 'utf8'))
const pausedLogs = (logs) => logs.filter((m) => /已暂停/.test(m))

// ── ① pump.pause 存在 → 零提醒、零 step，日志只记一次
test('① <run>/pump.pause 存在 → 完全不提醒、不 step，日志只记一次「已暂停」', async () => {
  const h = fakeHarness()
  const root = mkdtempSync(join(tmpdir(), 'sl-pause-'))
  const dir = mkRun(root)
  writeFileSync(join(dir, 'pump.pause'), JSON.stringify({ by: 'user', reason: '离开两天' }))
  const sent = []
  const logs = []
  // 一个票泵实例跑满 ~10 跳：日志只能出现一次（"只记一次"是这个开关的判据）
  await runPump(root, h, sent, logs, 260)
  assert.equal(sent.length, 0, '暂停期间一条都不许提醒，实际 ' + sent.length)
  assert.equal(calls(root), 0, '暂停期间连 step 都不许跑，实际跑了 ' + calls(root) + ' 次')
  assert.equal(pausedLogs(logs).length, 1, '日志只记一次「已暂停」，实际 ' + pausedLogs(logs).length)
  assert.match(pausedLogs(logs)[0], /pump\.pause/)
})

// ── ② 删掉 pump.pause → 自动恢复（不用重启宿主）
test('② 删掉 pump.pause → 自动恢复推进与提醒', async () => {
  const h = fakeHarness()
  const root = mkdtempSync(join(tmpdir(), 'sl-pause-'))
  const dir = mkRun(root)
  const pauseFile = join(dir, 'pump.pause')
  writeFileSync(pauseFile, '{}')
  const sent = []
  const logs = []
  await runPump(root, h, sent, logs)
  assert.equal(sent.length, 0)
  assert.equal(calls(root), 0)

  rmSync(pauseFile)
  await runPump(root, h, sent, logs)
  assert.equal(calls(root), 1, '删掉开关后要恢复 step')
  assert.equal(sent.length, 1, '删掉开关后要恢复提醒，实际 ' + sent.length)
  assert.ok(logs.some((m) => /恢复/.test(m)), '恢复要留一行日志，方便确认开关生效了')
})

// ── ③ SELFLOOP_PAUSE=1 → 所有单都不动（日志只记一次），清掉即恢复
test('③ SELFLOOP_PAUSE=1 全局静音：所有单都不 step / 不提醒，清掉即恢复', async () => {
  const h = fakeHarness()
  const root = mkdtempSync(join(tmpdir(), 'sl-pause-'))
  mkRun(root, 'sl-订单A')
  mkRun(root, 'sl-订单B')
  const sent = []
  const logs = []
  process.env.SELFLOOP_PAUSE = '1'
  try {
    await runPump(root, h, sent, logs, 260)
    assert.equal(sent.length, 0, '全局静音期间一条都不许提醒，实际 ' + sent.length)
    assert.equal(calls(root), 0, '全局静音期间不许 step，实际 ' + calls(root) + ' 次')
    assert.equal(pausedLogs(logs).length, 1, '全局静音日志只记一次（不是每个单一次），实际 ' + pausedLogs(logs).length)
    assert.match(pausedLogs(logs)[0], /SELFLOOP_PAUSE/)
  } finally {
    delete process.env.SELFLOOP_PAUSE
  }
  await runPump(root, h, sent, logs)
  assert.ok(sent.length >= 2, '清掉全局开关后两张单都要恢复提醒，实际 ' + sent.length)
  assert.equal(calls(root), 2, '两张单各跑一次 step，实际 ' + calls(root))
})

// ── ④ 单案开关优先于"下一条该提醒了"：暂停时连已经到点的第 2 次提醒也不发
test('④ 暂停会吃掉"到点的下一次提醒"，不是只挡第一次', async () => {
  const h = fakeHarness()
  const root = mkdtempSync(join(tmpdir(), 'sl-pause-'))
  const dir = mkRun(root)
  const sent = []
  const logs = []
  // 先正常推一次，拿到第 1/2 次
  const stop1 = startPump({ harnessDir: h, runsRoot: root, intervalMs: 25, notifyAgent: async (s, x) => { sent.push(x); return { ok: true } }, log: (m) => logs.push(m), nudgeGapMs: 1 })
  await sleep(120)
  stop1()
  const first = sent.length
  assert.ok(first >= 1, '先要有一条正常提醒')

  writeFileSync(join(dir, 'pump.pause'), '{}')
  const before = sent.length
  await runPump(root, h, sent, logs)
  assert.equal(sent.length, before, '暂停期间不许再提醒，实际多发了 ' + (sent.length - before))
})
