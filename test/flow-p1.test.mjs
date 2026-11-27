// flow-p1.test.mjs · manager 节点「等用户输入」后自动推进（P1，2026-11-23）
//
// 事故：1.9-confirm 是 manager 节点，用户答完题、intent.confirm.answers.json 已经在盘上，
// 票泵却认为没人交活 —— 必须 agent 手动 done，实测卡了 11 小时。
// 判据（通用机制，不是给 1.9 单点打补丁）：
//   ① 答案完整 → 走与 absorbUiArtifacts 同一套合并 → 自动 done → 继续推进；
//   ② 答案不全 → 仍以 exit 11 等人，且点名"还差哪几题"；
//   ③ 重复 done 幂等：同一份答案重复并入不产生重复条目，重复交活不报错；
//   ④ agent 手动 done 的老路径继续可用。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allNodes } from '../harness/pipeline.mjs'
const RUNNER = new URL('../harness/pipeline.mjs', import.meta.url).pathname.replace(/^\//, '')
import { blankForm } from '../harness/forms.mjs'

const ROOT = join(import.meta.dirname, '..')
const PIPE = join(ROOT, 'harness', 'pipeline.mjs')

const Q1 = { id: 'Q1', question: '云底色偏冷还是偏暖？', options: ['冷', '暖'], recommend: '暖', why: '参考片偏暖' }
const Q2 = { id: 'Q2', question: '要不要保留闪电？', options: ['要', '不要'], recommend: '要', why: '需求里写了' }

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))

function mkRun(budget) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-flow-p1-'))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n把雷云做得像参考片\n')
  writeFileSync(join(dir, 'budget.json'), JSON.stringify(Object.assign({
    research: 'low', maxRounds: 1, useCritic: false, userReview: false, resupply: false, split: false, probe: false,
  }, budget || {})))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ findings: [], extracted: [] }))
  return dir
}

/**
 * 把 target 之前的节点全部标成 done（含虚拟闸），当前节点正好是它 —— 这就是真实 run 走到这里的样子。
 * 闸也要标：闸在 step 里重跑一次会刷新自己的信号时间，那会把"上一轮收尾信号"误判成过期。
 */
function advanceTo(dir, targetId) {
  const { nodes } = allNodes(dir)
  const idx = nodes.findIndex((n) => n.id === targetId)
  assert.ok(idx > 0, '节点表里没有 ' + targetId)
  for (const n of nodes.slice(0, idx)) {
    writeFileSync(join(dir, 'stages', n.id + '.json'), JSON.stringify({
      stage: n.id, status: 'done', code: n.code, by: 'pipeline', at: new Date().toISOString(),
    }))
  }
  return nodes[idx]
}

function cli(dir, args) {
  return spawnSync(process.execPath, [PIPE, ...args, '--run', dir], {
    encoding: 'utf8',
    env: { ...process.env, DSH_SELFLOOP_STATE: join(dir, '.state'), DSH_SELFLOOP_NO_POINTER: '1' },
  })
}

/** 1.9 的必办表：填满（表单是 manager 交活的前提，自动交活也一样） */
function fillConfirmForm(dir) {
  const form = blankForm('1.9-confirm')
  const vals = { questions: ['Q1 选哪个', 'Q2 要不要'], autoConfirmed: ['口径按参考片'], askTone: '直接问，别把选择题原样丢回去' }
  for (const f of form.fields) f.value = vals[f.id]
  mkdirSync(join(dir, 'forms'), { recursive: true })
  writeFileSync(join(dir, 'forms', '1.9-confirm.json'), JSON.stringify(form, null, 2))
}

function putConfirm(dir) {
  writeFileSync(join(dir, 'intent.confirm.json'), JSON.stringify({ questions: [Q1, Q2], autoConfirmed: [] }, null, 2))
}

function putAnswers(dir, answers, extra) {
  writeFileSync(join(dir, 'intent.confirm.answers.json'), JSON.stringify(Object.assign({
    answers, whoDecided: 'user', source: 'ui', at: '2026-11-23T02:00:00.000Z',
  }, extra || {}), null, 2))
}

test('① 答案完整 → 自动 done、合并正确、继续推进到 1.10', () => {
  const dir = mkRun()
  advanceTo(dir, '1.9-confirm')
  putConfirm(dir)
  fillConfirmForm(dir)
  putAnswers(dir, [{ id: 'Q1', chosen: 'A' }, { id: 'Q2', chosen: 'B' }])

  const r = cli(dir, ['step'])
  assert.equal(r.status, 10, '答案齐了应当自动过 1.9 并停在 1.10 出票：' + r.stdout + r.stderr)
  assert.match(r.stdout, /自动交活/)

  const sig = readJson(join(dir, 'stages', '1.9-confirm.json'))
  assert.equal(sig.status, 'done', '答案齐了程序自己交活')
  assert.equal(existsSync(join(dir, 'stages', '1.10-translate3.json')), false, '1.10 还没交，不该有 done 信号')
  const ticket = readJson(join(dir, 'tickets', '1.10-translate3.json'))
  assert.ok(ticket && ticket.stage === '1.10-translate3', '下一张票发给 1.10')

  const confirm = readJson(join(dir, 'intent.confirm.json'))
  assert.deepEqual(confirm.answers, [{ id: 'Q1', chosen: 'A' }, { id: 'Q2', chosen: 'B' }])
  assert.equal(confirm.decisions.source, 'user(ui)')
  assert.equal(confirm.decisions.answeredAt, '2026-11-23T02:00:00.000Z')
  assert.equal(confirm.questions.length, 2, '合并是并入，不是替换掉问题清单')
})

test('② 答案不全 → 仍等人（exit 11），且点名还差哪几题', () => {
  const dir = mkRun()
  advanceTo(dir, '1.9-confirm')
  putConfirm(dir)
  fillConfirmForm(dir)
  putAnswers(dir, [{ id: 'Q1', chosen: 'A' }])   // Q2 没答

  const r = cli(dir, ['step'])
  assert.equal(r.status, 11, '答案不全就该等人：' + r.stdout + r.stderr)
  assert.match(r.stdout, /等待用户/)
  assert.match(r.stdout, /1\.9-confirm/)
  assert.match(r.stdout, /还差 1 题/)
  assert.match(r.stdout, /Q2/, '必须点名缺哪一题')
  assert.equal(existsSync(join(dir, 'stages', '1.9-confirm.json')), false, '不全不许自动交活')
  const confirm = readJson(join(dir, 'intent.confirm.json'))
  assert.equal(confirm.answers, undefined, '答案不全时不许写进产物')
})

test('③ 重复 done 幂等：同答案重复并入不产生重复条目，重复交活不报错', () => {
  const dir = mkRun()
  advanceTo(dir, '1.9-confirm')
  putConfirm(dir)
  fillConfirmForm(dir)
  // 同一题重复提交（界面重放 / 重复点提交）：只认最后一条
  putAnswers(dir, [{ id: 'Q1', chosen: 'A' }, { id: 'Q1', chosen: 'A' }, { id: 'Q2', chosen: 'B' }])

  const done1 = cli(dir, ['done', '--stage', '1.9-confirm'])
  assert.equal(done1.status, 0, '老路径手动 done 必须照常可用：' + done1.stdout)
  assert.match(done1.stdout, /意向答案已并入/)
  const first = readJson(join(dir, 'intent.confirm.json'))
  assert.deepEqual(first.answers, [{ id: 'Q1', chosen: 'A' }, { id: 'Q2', chosen: 'B' }], '同题去重')

  const done2 = cli(dir, ['done', '--stage', '1.9-confirm'])
  assert.equal(done2.status, 0, '重复交活不该报错：' + done2.stdout)
  assert.match(done2.stdout, /幂等/)
  const second = readJson(join(dir, 'intent.confirm.json'))
  assert.deepEqual(second.answers, first.answers, '重复并入不产生重复条目')
  assert.equal(second.answers.length, 2)
})

test('④ 自动交活之后 agent 再手动 done 一次：仍然幂等', () => {
  const dir = mkRun()
  advanceTo(dir, '1.9-confirm')
  putConfirm(dir)
  fillConfirmForm(dir)
  putAnswers(dir, [{ id: 'Q1', chosen: 'A' }, { id: 'Q2', chosen: 'B' }])

  const step = cli(dir, ['step'])
  assert.equal(step.status, 10, step.stdout + step.stderr)
  const again = cli(dir, ['done', '--stage', '1.9-confirm'])
  assert.equal(again.status, 0, '已被程序交过活，agent 补一句 done 不该失败：' + again.stdout)
  assert.match(again.stdout, /幂等/)
  const confirm = readJson(join(dir, 'intent.confirm.json'))
  assert.equal(confirm.answers.length, 2)
})

test('⑤ 问题都还没出 → 照旧出票给主Agent（exit 10）；出了题就该等用户（11）', () => {
  const dir = mkRun()
  advanceTo(dir, '1.9-confirm')
  // 注意：这一例**故意不写** intent.confirm.json —— 没出题才该催 agent
  const r = cli(dir, ['step'])
  assert.equal(r.status, 10, '没出题就该出票：' + r.stdout + r.stderr)
  assert.equal(existsSync(join(dir, 'stages', '1.9-confirm.json')), false)
  assert.match(r.stdout, /1\.9-confirm/)
})

test('用户没答题时，agent 手动 done 这类节点要被挡住（2026-11-23 真机）', () => {
  // 事故：主 Agent 在 14:53 就 done 了 1.9，用户 15:06 才答题 → 答案落在文件里没人消费，
  // 用户看到的是「我提交了，它又说我没回复」。这条守的是"别抢在用户前面交活"。
  const dir = mkdtempSync(join(tmpdir(), 'sl-ui-guard-'))
  for (const d of ['stages', 'forms']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(dir, 'order.json'), JSON.stringify({ title: 't', session: 's' }))
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'low', maxRounds: 1, useCritic: false, userReview: true, resupply: false, probe: false }))
  writeFileSync(join(dir, 'intent.confirm.json'), JSON.stringify({ questions: [{ id: 'Q1', question: 'q' }] }))
  const { nodes } = allNodes(dir)
  const idx = nodes.findIndex((n) => n.id === '1.9-confirm')
  for (const n of nodes.slice(0, idx)) writeFileSync(join(dir, 'stages', n.id + '.json'), JSON.stringify({ stage: n.id, status: 'done', at: '2026-01-01T00:00:00.000Z' }))
  mkdirSync(join(dir, 'forms'), { recursive: true })
  writeFileSync(join(dir, 'forms', '1.9-confirm.json'), JSON.stringify({ stage: '1.9-confirm', fields: [
    { id: 'questions', type: 'list', value: ['Q1'] }, { id: 'autoConfirmed', type: 'list', value: ['x'] }, { id: 'askTone', type: 'text', value: 't' },
  ] }))
  const r = spawnSync(process.execPath, [RUNNER, 'done', '--run', dir, '--stage', '1.9-confirm'], { encoding: 'utf8' })
  assert.equal(r.status, 3, '没有答案时手动 done 必须被挡（exit 3），实际 ' + r.status + ' / ' + r.stdout)
  assert.match(r.stdout, /先别手动交活/, '要明确告诉 agent 别抢在用户前面')
})

test('答案晚到（节点早已 done）也要补并进去，不许丢', () => {
  // 2026-11-23 真机：agent 先 done、用户 13 分钟后才答题 → 答案文件躺着没人消费。
  const dir = mkdtempSync(join(tmpdir(), 'sl-late-ans-'))
  for (const d of ['stages', 'forms']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(dir, 'order.json'), JSON.stringify({ title: 't', session: 's' }))
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'low', maxRounds: 1, useCritic: false, userReview: false, resupply: false, probe: false }))
  writeFileSync(join(dir, 'intent.confirm.json'), JSON.stringify({ questions: [{ id: 'Q1', question: 'q1' }, { id: 'Q2', question: 'q2' }] }))
  const { nodes } = allNodes(dir)
  for (const n of nodes) writeFileSync(join(dir, 'stages', n.id + '.json'), JSON.stringify({ stage: n.id, status: 'done', at: '2026-01-01T00:00:00.000Z' }))
  // 节点全 done 之后，答案才落盘
  writeFileSync(join(dir, 'intent.confirm.answers.json'), JSON.stringify({ answers: [{ id: 'Q1', chosen: 'A' }, { id: 'Q2', chosen: 'B' }], whoDecided: 'user', at: '2026-01-02T00:00:00.000Z' }))
  spawnSync(process.execPath, [RUNNER, 'step', '--run', dir], { encoding: 'utf8' })
  const conf = JSON.parse(readFileSync(join(dir, 'intent.confirm.json'), 'utf8'))
  assert.equal((conf.answers || []).length, 2, '迟到的答案必须被补并进去，实际 ' + JSON.stringify(conf.answers))
  assert.equal(conf.answers[0].chosen, 'A')
})

test('问题已出、用户未答 → exit 11 等人（不是 exit 10 催 agent）', () => {
  // 2026-11-23 真机：agent 写完问题后 step 仍返回 10 → 票泵一直催 → 而手动 done 又被闸挡住，死循环。
  const dir = mkRun()
  advanceTo(dir, '1.9-confirm')
  writeFileSync(join(dir, 'intent.confirm.json'), JSON.stringify({ questions: [{ id: 'Q1', question: 'q1', options: ['A', 'B'] }] }))
  mkdirSync(join(dir, 'forms'), { recursive: true })
  writeFileSync(join(dir, 'forms', '1.9-confirm.json'), JSON.stringify({ stage: '1.9-confirm', fields: [
    { id: 'questions', type: 'list', value: ['Q1'] }, { id: 'autoConfirmed', type: 'list', value: ['x'] }, { id: 'askTone', type: 'text', value: 't' },
  ] }))
  const r = spawnSync(process.execPath, [RUNNER, 'step', '--run', dir], { encoding: 'utf8' })
  assert.equal(r.status, 11, '已出题未答应等人（11），实际 ' + r.status + ' / ' + r.stdout)
  assert.match(r.stdout, /等待用户：1\.9-confirm/, '要点名在等谁')
})