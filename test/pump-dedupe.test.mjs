// 票泵 P3/P4：去重改成「事件驱动 + 每事件有限次」，以及 agents.log 留痕
//
// 老规矩（2026-11-19）：同一件事只打扰一次。
// 真机事故（2026-11-23）：固定 30 分钟窗口 + 人不看 → 两天刷 20+ 条。
// 现在：事件键 = (node, code, 结论摘要 hash, 当前节点表单内容 hash)，
// 同一个事件最多 SELFLOOP_EVENT_NUDGES 次（默认 2），消息里带「第 k/N 次」；
// 节点/结论/表单内容一变就是新事件，计数重置。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startPump, readTicketNode, normalizeConclusion } from '../lib/pump.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function fakeHarness({ count = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-pump-h-'))
  const head = [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "const i = process.argv.indexOf('--run')",
    "const run = process.argv[i + 1]",
  ]
  const body = [
    ...(count
      ? [
          "const c = run + '/../calls.txt'",
          "let n = 0",
          "try { n = Number(readFileSync(c, 'utf8')) } catch { n = 0 }",
          'writeFileSync(c, String(n + 1))',
        ]
      : []),
    "const plan = JSON.parse(readFileSync(run + '/.fake.json', 'utf8'))",
    "process.stdout.write(plan.out || '')",
    'process.exit(plan.code)',
  ]
  writeFileSync(join(dir, 'pipeline.mjs'), [...head, ...body].join('\n'))
  return dir
}

function mkRun({ code = 11, out = '等待用户：2.4b-userreview-r1（填 forms 后自动续推）', session = 'sess-dedupe', deliver = false, ticket = null, form = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sl-dedupe-'))
  const dir = join(root, 'sl-订单')
  mkdirSync(join(dir, 'tickets'), { recursive: true })
  mkdirSync(join(dir, 'forms'), { recursive: true })
  writeFileSync(join(dir, 'order.json'), JSON.stringify({ title: '去重自测单', session }))
  writeFileSync(join(dir, '.fake.json'), JSON.stringify({ code, out }))
  writeFileSync(join(root, 'calls.txt'), '0')
  if (deliver) writeFileSync(join(dir, 'deliver.json'), '{}')
  if (ticket) writeFileSync(join(dir, 'tickets', ticket.stage + '.json'), JSON.stringify(ticket))
  if (form) writeFileSync(join(dir, 'forms', form.stage + '.json'), JSON.stringify(form))
  return { root, dir }
}

async function runPump(root, harness, sent, opts = {}, ms = 220) {
  const logs = []
  const stop = startPump({
    harnessDir: harness,
    runsRoot: root,
    intervalMs: 30,
    notifyAgent: async (s, x) => { sent.push({ s, x }); return { ok: true } },
    log: (m) => logs.push(m),
    ...opts,
  })
  await sleep(ms)
  stop()
  return logs
}

const readState = (dir) => JSON.parse(readFileSync(join(dir, 'pump.json'), 'utf8'))
const rewound = (dir, ms) => {
  const st = readState(dir)
  st.at = new Date(Date.now() - ms).toISOString()
  writeFileSync(join(dir, 'pump.json'), JSON.stringify(st, null, 2))
  return st
}
const logLines = (dir) => {
  let raw = ''
  try { raw = readFileSync(join(dir, 'agents.log'), 'utf8') } catch { return [] }
  return raw.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
}

// ── ① 同一事件最多提醒 N 次（默认 2），用完就安静；消息带「第 k/N 次」
test('① 同一事件只提醒 N 次（默认 2），第 2 次之后彻底安静', async () => {
  const h = fakeHarness()
  const { root, dir } = mkRun({})
  const sent = []
  await runPump(root, h, sent, { nudgeGapMs: 1 })
  await runPump(root, h, sent, { nudgeGapMs: 1 })
  assert.equal(sent.length, 2, '默认每个事件最多 2 条，实际 ' + sent.length)
  assert.match(sent[0].x, /第 1\/2 次/, '第 1 条要带「第 1/2 次」')
  assert.match(sent[1].x, /第 2\/2 次/, '第 2 条要带「第 2/2 次」')
  const st = readState(dir)
  assert.equal(st.event.nudges, 2, 'pump.json 要记下这个事件已经提醒几次')
  assert.equal(st.humanNudges, 2, '老字段 humanNudges 继续写（兼容读它的人）')
})

// ── ② N 可调：SELFLOOP_EVENT_NUDGES（这里用 opts.maxEventNudges 注入同一个旋钮）
test('② 提醒次数可调：N=3 就提醒 3 次', async () => {
  const h = fakeHarness()
  const { root } = mkRun({})
  const sent = []
  await runPump(root, h, sent, { nudgeGapMs: 1, maxEventNudges: 3 })
  await runPump(root, h, sent, { nudgeGapMs: 1, maxEventNudges: 3 })
  assert.equal(sent.length, 3, 'N=3 时应是 3 条，实际 ' + sent.length)
  assert.match(sent[2].x, /第 3\/3 次/)
})

// ── ③ 结论变了 = 新事件 → 计数重置（而不是被冷却时间窗挡掉）
test('③ 结论变化 → 重置计数，重新从第 1 次提醒', async () => {
  const h = fakeHarness()
  const { root, dir } = mkRun({})
  const sent = []
  await runPump(root, h, sent, { nudgeGapMs: 1 })
  await runPump(root, h, sent, { nudgeGapMs: 1 })
  assert.equal(sent.length, 2, '先把这个事件的两条用完')

  // 换结论（同一个节点）：只改 .fake.json —— 它在 run 根，指纹会变 → 真的再跑一次 step
  writeFileSync(join(dir, '.fake.json'), JSON.stringify({ code: 11, out: '等待用户：2.4b-userreview-r1（表单已收到，但 decision 还是空的）' }))
  // 新事件的第 1 条不受"最小间隔"限制（间隔只管同一个事件的第 2 次起）：把间隔设大，只为数清楚条数
  await runPump(root, h, sent, { nudgeGapMs: 60 * 60 * 1000 })
  assert.equal(sent.length, 3, '结论变了就是新事件，必须再提醒一次，实际 ' + sent.length)
  assert.match(sent[2].x, /第 1\/2 次/, '新事件从第 1 次重新数')
  assert.match(sent[2].x, /decision 还是空的/)
})

// ── ④ 节点变了 = 新事件（以前人节点的 node 永远是空串，换节点会被当成同一件事）
test('④ 节点变化 → 新事件，重新提醒', async () => {
  const h = fakeHarness()
  const { root, dir } = mkRun({})
  const sent = []
  await runPump(root, h, sent, { nudgeGapMs: 1 })
  await runPump(root, h, sent, { nudgeGapMs: 1 })
  assert.equal(sent.length, 2)

  writeFileSync(join(dir, '.fake.json'), JSON.stringify({ code: 11, out: '等待用户：2.4c-merge-r1（合并评审意见）' }))
  await runPump(root, h, sent, { nudgeGapMs: 60 * 60 * 1000 })
  assert.equal(sent.length, 3, '节点变了要再提醒一次，实际 ' + sent.length)
  assert.match(sent[2].x, /2\.4c-merge-r1/)
})

// ── ⑤ 表单内容变了 = 新事件（表单是"用户动了"的唯一signal）
test('⑤ 表单内容变化 → 重置计数', async () => {
  const h = fakeHarness()
  const { root, dir } = mkRun({
    form: { stage: '2.4b-userreview-r1', title: '用户评审', fields: [{ id: 'seen', type: 'text', label: '你看的哪张', value: null }] },
  })
  const sent = []
  await runPump(root, h, sent, { nudgeGapMs: 1 })
  await runPump(root, h, sent, { nudgeGapMs: 1 })
  assert.equal(sent.length, 2, '先把这个事件的两条用完')

  // 用户开始填表 → 表单内容变
  writeFileSync(join(dir, 'forms', '2.4b-userreview-r1.json'), JSON.stringify({
    stage: '2.4b-userreview-r1', title: '用户评审', fields: [{ id: 'seen', type: 'text', label: '你看的哪张', value: '主帧 A' }],
  }))
  await runPump(root, h, sent, { nudgeGapMs: 60 * 60 * 1000 })
  assert.equal(sent.length, 3, '表单变了要重新提醒，实际 ' + sent.length)
  assert.match(sent[2].x, /第 1\/2 次/)
})

// ── ⑥ P4：每次 step 前后各写一行 agents.log，且它自己不算"进展"
test('⑥ agents.log：step 前后各一行 JSON，自己不改变指纹', async () => {
  const h = fakeHarness({ count: true })
  const { root, dir } = mkRun({
    code: 10,
    out: '需要执行节点：2.2-exec-r1（按工单执行）',
    ticket: { stage: '2.2-exec-r1', title: '执行', instr: '改云', executor: 'sub', deliver: { file: 'exec.json' } },
  })
  const sent = []
  await runPump(root, h, sent)
  const lines = logLines(dir)
  const start = lines.filter((l) => l.event === 'step-start')
  const end = lines.filter((l) => l.event === 'step-end:10')
  assert.equal(start.length, 1, '一次 step 一行 step-start，实际 ' + start.length)
  assert.equal(end.length, 1, '一次 step 一行 step-end:<code>，实际 ' + end.length)
  for (const l of [...start, ...end]) {
    for (const k of ['at', 'stage', 'event', 'executor', 'detail']) assert.ok(k in l, '每行都要有 ' + k + '：' + JSON.stringify(l))
  }
  assert.equal(end[0].executor, 'sub', 'executor 从票面取（worker → sub）')
  assert.match(end[0].detail, /2\.2-exec-r1/)

  const before = logLines(dir).length
  await runPump(root, h, sent)
  assert.equal(Number(readFileSync(join(root, 'calls.txt'), 'utf8')), 1, 'agents.log 变了不算进展，不该再跑 step')
  assert.equal(logLines(dir).length, before, '没跑 step 就不该再写 agents.log')
})

// ── ⑦ P4：agent 节点超时没有 done → agents.log 写 stalled（只写一次）+ 提醒一次
test('⑦ agent 节点超过 SELFLOOP_AGENT_TIMEOUT_MS 没有 done → stalled 留痕 + 提醒一次', async () => {
  const h = fakeHarness()
  const { root, dir } = mkRun({ code: 10, out: '需要执行节点：2.2-exec-r1（派子代理）' })
  const sent = []
  await runPump(root, h, sent)  // 首推
  assert.equal(sent.length, 1)
  assert.equal(logLines(dir).filter((l) => l.event === 'stalled').length, 0, '刚推过还没到超时，不该判挂')

  // 模拟"这个 agent 节点 40 分钟没有 done"
  rewound(dir, 40 * 60 * 1000)
  await runPump(root, h, sent, { agentTimeoutMs: 20 * 60 * 1000, stallMs: 15 * 60 * 1000 })
  assert.ok(sent.length >= 2, '超时后要提醒一次（可能挂了，要不要顶上）')
  const stalled = logLines(dir).filter((l) => l.event === 'stalled')
  assert.equal(stalled.length, 1, 'stalled 每个事件只记一次，实际 ' + stalled.length)
  assert.match(stalled[0].detail, /没有 done/)
  assert.match(sent[sent.length - 1].x, /可能挂了/)
  assert.match(sent[sent.length - 1].x, /主 Agent 顶上/)

  // 再等一轮：stalled 不许重复写（P3 的"有限次"也管它）
  rewound(dir, 40 * 60 * 1000)
  await runPump(root, h, sent, { agentTimeoutMs: 20 * 60 * 1000, stallMs: 15 * 60 * 1000 })
  assert.equal(logLines(dir).filter((l) => l.event === 'stalled').length, 1, 'stalled 不许每次都写')
})

// ── ⑧ 老 pump.json（没有 event 字段）兼容：沿用旧提醒计数，别一升级就再刷两遍
test('⑧ 老 pump.json 只有 humanNudges → 沿用旧计数，不再重复打扰', async () => {
  const h = fakeHarness()
  const { root, dir } = mkRun({})
  // 老格式：key 是 sha(code|node)，humanNudges 已经用满
  writeFileSync(join(dir, 'pump.json'), JSON.stringify({
    at: new Date().toISOString(), code: 11, node: '2.4b-userreview-r1', key: 'oldkey', sig: 'stale-sig', humanNudges: 2,
  }, null, 2))
  const sent = []
  await runPump(root, h, sent, { nudgeGapMs: 1 })
  assert.equal(sent.length, 0, '旧计数已经用完，升级后不该再刷，实际 ' + sent.length)
  const st = readState(dir)
  assert.equal(st.event.nudges, 2, '旧 humanNudges 要迁到新事件的计数里')
})

// ── 工具函数：节点 / 结论摘要（事件键的口径）
test('⑨ 节点与结论摘要口径：第 N 次要归一，不同节点的等待消息要能分开', () => {
  assert.equal(readTicketNode('需要执行节点：2.2-exec-r1（派子代理）'), '2.2-exec-r1')
  assert.equal(readTicketNode('等待用户：2.4b-userreview-r1（填 forms 后自动续推）'), '2.4b-userreview-r1')
  assert.equal(readTicketNode('1.1-preflight 未通过（code 420，第 3 次）：缺 research.json'), '1.1-preflight')
  assert.equal(readTicketNode('完全看不懂的输出'), '')
  assert.equal(normalizeConclusion('未通过（code 420，第 3 次）'), normalizeConclusion('未通过（code 420，第 9 次）'),
    '重试次数不许把同一结论变成新事件')
})
