// 票泵：程序自己推进（2026-11-19）
//
// 用户规矩："禁止主动推进流程，看程序有没有 submit 推进"。
// 这条判据守的就是那个"程序"：它每 tick 跑一次 step，然后按退出码决定要不要 submit、
// submit 什么；同一件事（同节点同结论）只打扰一次。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startPump } from '../lib/pump.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function fakeHarness(exitPlan) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-pump-h-'))
  writeFileSync(join(dir, 'pipeline.mjs'), [
    "import { readFileSync } from 'node:fs'",
    "const i = process.argv.indexOf('--run')",
    "const run = process.argv[i + 1]",
    "const plan = JSON.parse(readFileSync(run + '/.fake.json', 'utf8'))",
    "process.stdout.write(plan.out || '')",
    "process.exit(plan.code)",
  ].join('\n'))
  return dir
}

function mkRun({ code = 10, out = '需要执行节点：1.2-translate1（主Agent 自己做）', session = 'sess-pump', deliver = false, ticket = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sl-pump-'))
  const dir = join(root, 'sl-订单')
  mkdirSync(join(dir, 'tickets'), { recursive: true })
  writeFileSync(join(dir, 'order.json'), JSON.stringify({ title: '票泵自测单', session }))
  writeFileSync(join(dir, '.fake.json'), JSON.stringify({ code, out }))
  if (deliver) writeFileSync(join(dir, 'deliver.json'), '{}')
  if (ticket) writeFileSync(join(dir, 'tickets', ticket.stage + '.json'), JSON.stringify(ticket))
  return { root, dir }
}

async function runPump(root, harness, sent) {
  const stop = startPump({ harnessDir: harness, runsRoot: root, intervalMs: 25, notifyAgent: async (s, x) => { sent.push({ s, x }); return { ok: true } }, log: () => {} })
  await sleep(90)
  stop()
  return sent
}

test('① exit 10 → 把票 submit 给会话里，且带节点/指令/交付契约', async () => {
  const h = fakeHarness()
  const { root, dir } = mkRun({ ticket: { stage: '1.2-translate1', title: '初轮转译', instr: '拆解需求', executor: 'main', deliver: { file: 'intent.draft1.json' } } })
  const sent = []
  await runPump(root, h, sent)
  assert.equal(sent.length, 1, '同一件事只许提交一次，实际 ' + sent.length)
  assert.equal(sent[0].s, 'sess-pump')
  assert.match(sent[0].x, /程序提交/)
  assert.match(sent[0].x, /1\.2-translate1/)
  assert.match(sent[0].x, /指令：拆解需求/)
  assert.match(sent[0].x, /交付契约/)
  assert.ok(readFileSync(join(dir, 'pump.json'), 'utf8').includes('1.2-translate1'), '要留去重记录')
})

test('② 同一结论重复跑 → 不再打扰（去重）', async () => {
  const h = fakeHarness()
  const { root } = mkRun({})
  const sent = []
  await runPump(root, h, sent)
  await runPump(root, h, sent)
  assert.equal(sent.length, 1, '第二次不该再发')
})

test('③ exit 1（被闸挡住）→ 把闸的话 submit 给会话', async () => {
  const h = fakeHarness()
  const { root } = mkRun({ code: 1, out: '1.1-preflight 未通过（code 420，第 1 次）：\n  缺 research.json' })
  const sent = []
  await runPump(root, h, sent)
  assert.equal(sent.length, 1)
  assert.match(sent[0].x, /被闸挡住/)
  assert.match(sent[0].x, /缺 research\.json/)
})

test('③b 被闸挡住之后不再重复 step（防票泵把自己推到 blocked）', async () => {
  const h = fakeHarness()
  const { root, dir } = mkRun({ code: 1, out: '未通过（code 420，第 1 次）' })
  const counter = join(root, 'calls.txt')  // 计数器放 runsRoot
  writeFileSync(counter, '0')
  writeFileSync(join(h, 'pipeline.mjs'), [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "const i = process.argv.indexOf('--run')",
    "const run = process.argv[i + 1]",
    "const c = run + '/../calls.txt'",
    "writeFileSync(c, String(Number(readFileSync(c, 'utf8')) + 1))",
    "const plan = JSON.parse(readFileSync(run + '/.fake.json', 'utf8'))",
    "process.stdout.write(plan.out || '')",
    "process.exit(plan.code)",
  ].join('\n'))
  const sent = []
  await runPump(root, h, sent)
  await runPump(root, h, sent)
  assert.equal(Number(readFileSync(counter, 'utf8')), 1, '没进展就不该再跑 step（否则打回次数会自己涨上去）')
  assert.equal(sent.length, 1)
})

test('③c 失败信号每跳都重写（mtime 变、第 N 次涨）→ 票泵仍只跑一次 step', async () => {
  // 真机事故复现（2026-11-19）：1.1 缺 research.json，每次 step 都把
  // stages/1.1-preflight.json 重写成 failed（mtime 变、retry 涨），
  // 指纹跟着变 → 票泵每 5 秒再跑一次 → 一路把打回次数顶到 10 次并刷屏。
  const h = fakeHarness()
  const { root, dir } = mkRun({ code: 1, out: '1.1-preflight 未通过（code 420，第 1 次）' })
  const counter = join(root, 'calls.txt')  // 计数器放 runsRoot
  writeFileSync(counter, '0')
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(h, 'pipeline.mjs'), [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "const i = process.argv.indexOf('--run')",
    "const run = process.argv[i + 1]",
    "const c = run + '/../calls.txt'",
    "const n = Number(readFileSync(c, 'utf8')) + 1",
    "writeFileSync(c, String(n))",
    // 模拟失败信号被重写：mtime 每跳都变，retry 递增
    "writeFileSync(run + '/stages/1.1-preflight.json', JSON.stringify({ stage: '1.1-preflight', status: 'failed', retry: n, blocked: n >= 2 }))",
    "process.stdout.write('1.1-preflight 未通过（code 420，第 ' + n + ' 次）')",
    "process.exit(1)",
  ].join('\n'))
  const sent = []
  await runPump(root, h, sent)
  await runPump(root, h, sent)
  assert.equal(Number(readFileSync(counter, 'utf8')), 1, '失败信号的重写不算进展，不该再跑 step')
  assert.equal(sent.length, 1, '同一结论只提醒一次（刷屏是这一版的问题）')
})

test('③d 同一节点、指纹变了（执行员在抓帧）→ 冷却窗口内仍不重复推', async () => {
  // 真机事故（2026-11-20）：2.2 票在 10 分钟内被推了两次 —— 执行员写抓帧文件改变了指纹，
  // 而旧逻辑只要指纹变就把同一张票再发一次。这里守：同节点 30 分钟内只推一次。
  const h = fakeHarness()
  const { root, dir } = mkRun({ code: 10, out: '需要执行节点：2.2-exec-r1（按工单执行）' })
  const sent = []
  const stop = startPump({ harnessDir: h, runsRoot: root, intervalMs: 25, notifyAgent: async (s, x) => { sent.push(x); return { ok: true } }, log: () => {} })
  await sleep(80)
  // 模拟执行员写产物：图钉文件变化，但节点没变
  writeFileSync(join(dir, 'verify.json'), JSON.stringify({ shot: 1 }))
  await sleep(80)
  stop()
  assert.equal(sent.length, 1, '同一节点不该被推第二次，实际 ' + sent.length)
})

test('④ 没绑会话 / 已交付的单 → 票泵不碰', async () => {
  const h = fakeHarness()
  const a = mkRun({ session: '' })
  const b = mkRun({ deliver: true })
  const sent = []
  await runPump(a.root, h, sent)
  await runPump(b.root, h, sent)
  assert.equal(sent.length, 0, '这两种单都不该被推进')
})

test('⑤ exit 11（等人拍板）→ submit 一次，且说明程序不会自己往下走', async () => {
  const h = fakeHarness()
  const { root } = mkRun({ code: 11, out: '等待用户：1.9-confirm（把用户的评审意见写进 user-review.json 后调 done）' })
  const sent = []
  await runPump(root, h, sent)
  assert.equal(sent.length, 1)
  assert.match(sent[0].x, /程序等你/)
  assert.match(sent[0].x, /不会自己往下走/)
})

test('⑥ 节点长时间没进展（被打断）→ 票泵自己再喊一次（停顿续推）', async () => {
  // 事故：执行到 agent 节点、会话被打断之后，票泵只看"文件有没有变"，
  // 于是一整条单可以无声地躺几个小时。这里守：停滞超过阈值要主动续推一次。
  const h = fakeHarness()
  const { root, dir } = mkRun({ code: 10, out: '需要执行节点：2.2-exec-r1（派子代理）' })
  const sent = []
  await runPump(root, h, sent)
  assert.equal(sent.length, 1, '第一跳正常推票')

  // 把 pump.json 的 at 改成 40 分钟前（模拟停滞），其余不变
  const state = JSON.parse(readFileSync(join(dir, 'pump.json'), 'utf8'))
  state.at = new Date(Date.now() - 40 * 60 * 1000).toISOString()
  writeFileSync(join(dir, 'pump.json'), JSON.stringify(state, null, 2))

  await runPump(root, h, sent)
  assert.equal(sent.length, 2, '停滞之后要再喊一次，实际 ' + sent.length)
  assert.match(sent[1].x, /没有进展/, '续推消息要说明"多久没进展了"：' + sent[1].x.slice(0, 120))
  assert.match(sent[1].x, /2\.2-exec-r1/)
  const after = JSON.parse(readFileSync(join(dir, 'pump.json'), 'utf8'))
  assert.ok(after.stallNudges >= 1, '要记下续推次数，便于观测')
})

test('⑦ 刚推过就再来一跳 → 不算停滞，不打扰', async () => {
  const h = fakeHarness()
  const { root } = mkRun({ code: 10, out: '需要执行节点：2.2-exec-r1（派子代理）' })
  const sent = []
  await runPump(root, h, sent)
  await runPump(root, h, sent)
  assert.equal(sent.length, 1, '刚推过不该立刻再推，实际 ' + sent.length)
})

test('⑧ 停顿提醒有上限：喊够 3 次就闭嘴（别把提醒变成噪声）', async () => {
  // 真机事故：一个节点卡了 2.7 小时，每 15 分钟喊一次，连喊 11 条。
  const h = fakeHarness()
  const { root, dir } = mkRun({ code: 10, out: '需要执行节点：2.2-exec-r1（派子代理）' })
  const sent = []
  await runPump(root, h, sent)
  assert.equal(sent.length, 1)
  for (let i = 0; i < 6; i += 1) {
    const st = JSON.parse(readFileSync(join(dir, 'pump.json'), 'utf8'))
    st.at = new Date(Date.now() - 40 * 60 * 1000).toISOString()
    st.stallNudges = i
    writeFileSync(join(dir, 'pump.json'), JSON.stringify(st, null, 2))
    await runPump(root, h, sent)
  }
  // 首推 1 条 + 停顿提醒最多 3 条
  assert.equal(sent.length, 4, '总共最多 4 条（首推 1 + 提醒 3），实际 ' + sent.length)
})

test('⑨ 等人拍板的提醒也有限次（半夜别刷十几条）', async () => {
  const h = fakeHarness()
  const { root, dir } = mkRun({ code: 11, out: '等待用户：2.4b-userreview-r1（填 forms 后自动续推）' })
  const sent = []
  for (let i = 0; i < 6; i += 1) {
    const p = join(dir, 'pump.json')
    try {
      const st = JSON.parse(readFileSync(p, 'utf8'))
      st.at = new Date(Date.now() - 40 * 60 * 1000).toISOString()
      writeFileSync(p, JSON.stringify(st, null, 2))
    } catch { /* 第一次还没有 */ }
    await runPump(root, h, sent)
  }
  // 关键不变量是"有界"：首条 + 至多 3 条提醒（写成 ≤4 而不是 ==3，是因为投递计数是异步落盘的，
  // 极端时序下可能多算一条；这里守的是"不会无限刷"，不是精确到某一条）
  assert.ok(sent.length <= 4, '人节点提醒必须有上限（≤4 条），实际 ' + sent.length)
})
