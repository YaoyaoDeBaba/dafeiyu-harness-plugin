// 票泵 U1：等人的消息要能"不看界面也能填"
//
// 真机事故（2026-11-23）：用户关掉/切走面板几小时，客户端不上报，表单卡片不渲染，
// 而等待消息只有一行字 —— 于是整条链停在"等人"，人却不知道要填什么。
// 现在：exit 11 的消息里附一段从 forms/<node>.json 现生成的、可直接编辑的 JSON 片段
//       （字段 id + null/[] 占位，整段写回 forms 文件即可放行）。
// 字段必须来自表单文件，不许硬编码（加节点/改字段不许改 pump.js）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startPump } from '../lib/pump.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function fakeHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'sl-snip-h-'))
  writeFileSync(join(dir, 'pipeline.mjs'), [
    "import { readFileSync } from 'node:fs'",
    "const i = process.argv.indexOf('--run')",
    "const run = process.argv[i + 1]",
    "const plan = JSON.parse(readFileSync(run + '/.fake.json', 'utf8'))",
    "process.stdout.write(plan.out || '')",
    'process.exit(plan.code)',
  ].join('\n'))
  return dir
}

function mkRun({ code = 11, out = '等待用户：2.4b-userreview-r1（填 forms 后自动续推）', formStage = null, form = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sl-snip-'))
  const dir = join(root, 'sl-订单')
  mkdirSync(join(dir, 'tickets'), { recursive: true })
  mkdirSync(join(dir, 'forms'), { recursive: true })
  writeFileSync(join(dir, 'order.json'), JSON.stringify({ title: '等待消息自测单', session: 'sess-snip' }))
  writeFileSync(join(dir, '.fake.json'), JSON.stringify({ code, out }))
  if (formStage && form) writeFileSync(join(dir, 'forms', formStage + '.json'), JSON.stringify(form, null, 2))
  return { root, dir }
}

async function runPump(root, harness, sent) {
  const stop = startPump({
    harnessDir: harness,
    runsRoot: root,
    intervalMs: 25,
    notifyAgent: async (s, x) => { sent.push(x); return { ok: true } },
    log: () => {},
  })
  await sleep(160)
  stop()
  return sent
}

/** 从消息里抠出 JSON 片段（票泵用标准 ```json 围栏） */
const jsonBlocks = (x) => [...String(x).matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)].map((m) => m[1])

// // ── ① 真实形状的表单 → 消息里带可 JSON.parse 的片段，占位按字段类型给
test('① exit 11 的等待消息带可解析的 JSON 片段（text→null / list→[] / enum→null / bool→false）', async () => {
  const h = fakeHarness()
  const form = {
    stage: '2.4b-userreview-r1',
    title: '用户评审：这一轮你看到了什么、下一轮打哪',
    fields: [
      { id: 'seen', label: '你看的主帧是哪张 / 从哪个入口看的', type: 'text', required: true, value: null },
      { id: 'comments', label: '你的评审意见（每条：说了什么 / 严重度 / 影响哪部分）', type: 'list', minItems: 1, value: [] },
      { id: 'decision', label: '这一轮的处置', type: 'enum', options: ['继续改（下一轮）', '接受交付（注明差距）', '停止'], value: null },
      { id: 'nextRound', label: '下一轮优先改什么', type: 'list', value: [] },
      { id: 'notes', label: '其它备注（没有就写"无"）', type: 'text', value: null },
    ],
  }
  const { root } = mkRun({ formStage: '2.4b-userreview-r1', form })
  const sent = []
  await runPump(root, h, sent)
  assert.equal(sent.length, 1, '要发一条等待消息，实际 ' + sent.length)
  const x = sent[0]
  assert.match(x, /程序等你/)
  assert.match(x, /不会自己往下走/)
  assert.match(x, /forms[\\/]2\.4b-userreview-r1\.json/, '要说清楚是哪张表')

  const blocks = jsonBlocks(x)
  assert.equal(blocks.length, 1, '只该有一段 JSON 片段，实际 ' + blocks.length + ' 段')
  let parsed
  assert.doesNotThrow(() => { parsed = JSON.parse(blocks[0]) }, '片段必须是合法 JSON：' + blocks[0])
  assert.equal(parsed.stage, '2.4b-userreview-r1')
  const byId = Object.fromEntries(parsed.fields.map((f) => [f.id, f.value]))
  assert.deepEqual(Object.keys(byId).sort(), ['comments', 'decision', 'nextRound', 'notes', 'seen'])
  assert.equal(byId.seen, null)
  assert.equal(byId.notes, null)
  assert.equal(byId.decision, null)
  assert.deepEqual(byId.comments, [])
  assert.deepEqual(byId.nextRound, [])
})

// // ── ② 字段从表单文件来（不是硬编码）：自造节点 + 自造字段也能出片段
test('② 字段来自 forms/<node>.json（含 -rN 后缀回退）：换节点/换字段不用改代码', async () => {
  const h = fakeHarness()
  // 节点带轮次后缀，表单文件是去后缀的键（与 harness/forms.mjs 的 formKey 同口径）
  const { root } = mkRun({
    out: '等待用户：9.9-custom-r2（这节点在代码里根本不存在）',
    formStage: '9.9-custom',
    form: {
      stage: '9.9-custom-r2',
      title: '自造表单',
      fields: [
        { id: 'weirdFieldName', label: '随便起的字段', type: 'text', value: null },
        { id: 'answers', label: '列表字段', type: 'list', value: [] },
      ],
    },
  })
  const sent = []
  await runPump(root, h, sent)
  const blocks = jsonBlocks(sent[0])
  assert.equal(blocks.length, 1)
  const parsed = JSON.parse(blocks[0])
  assert.deepEqual(parsed.fields.map((f) => f.id), ['weirdFieldName', 'answers'], '字段必须原样来自表单文件')
  assert.equal(parsed.stage, '9.9-custom-r2', '片段里记的是真实节点 id')
})

// // ── ③ 已填的答案不许被片段冲掉（"整段覆盖"不能把用户写过的抹了）
test('③ 片段里已经填过的值保持原值，只给空字段占位', async () => {
  const h = fakeHarness()
  const { root } = mkRun({
    formStage: '2.4b-userreview-r1',
    form: {
      stage: '2.4b-userreview-r1',
      fields: [
        { id: 'seen', label: '看的哪张', type: 'text', value: '主帧 A（shots/a.png）' },
        { id: 'comments', label: '评审意见', type: 'list', value: ['云太亮'] },
        { id: 'notes', label: '备注', type: 'text', value: '   ' },
      ],
    },
  })
  const sent = []
  await runPump(root, h, sent)
  const parsed = JSON.parse(jsonBlocks(sent[0])[0])
  const byId = Object.fromEntries(parsed.fields.map((f) => [f.id, f.value]))
  assert.equal(byId.seen, '主帧 A（shots/a.png）')
  assert.deepEqual(byId.comments, ['云太亮'])
  assert.equal(byId.notes, null, '只有空白字符串算没填，给占位')
})

// // ── ④ 没有表单文件 → 不许编一段假 JSON（说清楚"还没生成"就行）
test('④ 表还没生成时不编假片段，只提示路径', async () => {
  const h = fakeHarness()
  const { root } = mkRun({ out: '等待用户：2.4b-userreview-r1（等表单）' })
  const sent = []
  await runPump(root, h, sent)
  assert.equal(jsonBlocks(sent[0]).length, 0, '没有表单就不该凭空造字段')
  assert.match(sent[0], /forms[\\/]2\.4b-userreview-r1\.json/)
  assert.match(sent[0], /还没生成|面板/)
})

// // ── ⑤ 等待消息也受"每事件有限次"约束（带第 k/N 次）
test('⑤ 等待消息同样带「第 1/N 次」，不是无限刷', async () => {
  const h = fakeHarness()
  const { root } = mkRun({
    formStage: '2.4b-userreview-r1',
    form: { stage: '2.4b-userreview-r1', fields: [{ id: 'seen', type: 'text', label: '看的哪张', value: null }] },
  })
  const sent = []
  await runPump(root, h, sent)
  assert.match(sent[0], /第 1\/2 次/)
  assert.match(sent[0], /最多打扰 2 次/)
})

test('等人消息要提示「没看到卡片就刷新页面」', async () => {
  // 2026-11-23 真机：宿主重启后老页面跑旧 bundle，卡片不渲染，用户以为又变回口述征询。
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../lib/pump.js', import.meta.url), 'utf8')
  assert.match(src, /没看到填写卡片/, '等待消息里要有"没看到卡片"的提示')
  assert.match(src, /重启一次 DSH/, '要说清 DSH 的 UI 不是网页、F5 无效、要重启')
})