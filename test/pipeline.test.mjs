// pipeline v2 自测（0.21.0）：流程由程序控制 + 预算档位 + 轮循环
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PIPE = join(ROOT, 'harness', 'pipeline.mjs')
const PRE = join(ROOT, 'harness', 'preflight.mjs')
const ICON = join(ROOT, 'icon.png')
const run = (...a) => spawnSync(process.execPath, [PIPE, ...a], { encoding: 'utf8' })
const pre = (...a) => spawnSync(process.execPath, [PRE, ...a], { encoding: 'utf8' })

function makeRun(budget) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-v2-'))
  mkdirSync(join(dir, 'refs'), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n示例\n')
  copyFileSync(ICON, join(dir, 'refs', 'ref.png'))
  if (budget) writeFileSync(join(dir, 'budget.json'), JSON.stringify(budget))
  pre('--run', dir, '--ref', join(dir, 'refs', 'ref.png'))
  return dir
}
const ids = (dir) => {
  const r = run('status', '--run', dir)
  return r.stdout.split('\n').map((l) => (l.match(/\[..\] (\S+)/) || [])[1]).filter(Boolean)
}

/** 五段调查的节点 id（2026-12-16 起不再按档位筛段，这五段永远都在）。 */
const RESEARCH_IDS = ['1.3a-reality', '1.3b-domain', '1.3c-frontier', '1.3d-env', '1.3e-advisor']

/**
 * 把五段调查连同它们的段闸都标成完成，并把 research.json.stages 五段写齐。
 *
 * 有了它，想直接撞后面节点（2.x / 3.1）的用例不必逐条列 10 个 id；
 * advisor 段是 program 节点、会真的去调豆包，所以这里必须先标完成，否则测试会卡在那儿等网络。
 */
function markResearchDone(dir) {
  mkdirSync(join(dir, 'stages'), { recursive: true })
  const seg = (k) => ({ summary: k + ' 段小结', keyPoints: ['a', 'b', 'c'], sources: ['http://example.com/' + k], corrects: [] })
  writeFileSync(join(dir, 'research.json'), JSON.stringify({
    schema: 'research/1', findings: [], extracted: [],
    stages: { reality: seg('reality'), domain: seg('domain'), frontier: seg('frontier'), env: seg('env'), advisor: seg('advisor') },
  }, null, 2))
  for (const id of RESEARCH_IDS) {
    const done = (x) => writeFileSync(join(dir, 'stages', x + '.json'), JSON.stringify({ stage: x, status: 'done', by: 'pipeline', at: new Date().toISOString() }))
    done(id)
    done(id + '-gate')
  }
}

test('① 默认预算：research=high、1 轮、观察员开；节点表含 1.3/1.4/2.4', () => {
  const dir = makeRun()
  const list = ids(dir)
  assert.ok(list.includes('1.3a-reality'))
  assert.ok(list.includes('1.3b-domain'))
  assert.ok(list.includes('1.3c-frontier'), '五段永远全跑，frontier 必须在（2026-12-16 起不再按档位筛段）')
  assert.ok(!list.includes('2.4-critique-r1'), '观察员默认关')
  assert.ok(!list.includes('2.2-exec-r2'), '默认只 1 轮')
})

test('② 档位不再决定跑哪段：low 档五段调查照样全在', () => {
  const dir = makeRun({ research: 'low', maxRounds: 1, useCritic: true })
  const list = ids(dir)
  for (const id of RESEARCH_IDS) assert.ok(list.includes(id), id + ' 必须出现（档位只影响验收严格度）')
  assert.ok(list.includes('1.6-gate'), '闸仍在')
})

test('③ 四档下发的调查段完全一致（都是五段）', () => {
  for (const tier of ['low', 'mid', 'high', 'max']) {
    const list = ids(makeRun({ research: tier, maxRounds: 1, useCritic: true }))
    for (const id of RESEARCH_IDS) assert.ok(list.includes(id), tier + ' 档缺 ' + id)
  }
})

test('④ maxRounds=2 → 生成两轮；useCritic=false → 没有评审节点', () => {
  const list = ids(makeRun({ research: 'high', maxRounds: 2, useCritic: false }))
  assert.ok(list.includes('2.2-exec-r2'))
  assert.ok(!list.includes('2.4-critique-r1'))
})

test('⑤ step：1.1 自动过（量过参考），停在 1.2 出票 exit 10', () => {
  const dir = makeRun()
  const r = run('step', '--run', dir)
  assert.equal(r.status, 10, r.stdout + r.stderr)
  assert.match(r.stdout, /1\.2-translate1/)
  assert.ok(existsSync(join(dir, 'tickets', '1.2-translate1.json')))
})

test('⑥ 调研闸（1.6-gate）：mid 档缺 environment finding 时卡住', () => {
  const dir = makeRun({ research: 'mid', maxRounds: 1, useCritic: true })
  // 五段（含 advisor）与段闸先全标完成，直接撞 1.6-gate 的 findings 校验
  markResearchDone(dir)
  // 再覆盖 findings：只有 opensource，没有 environment
  const rj = JSON.parse(readFileSync(join(dir, 'research.json'), 'utf8'))
  rj.findings = [{ title: 'doc', url: 'https://example.com/doc', kind: 'opensource', used: false }]
  rj.extracted = [{ what: 'mean', value: 0.3, min: 0.2, max: 0.4 }]
  writeFileSync(join(dir, 'research.json'), JSON.stringify(rj, null, 2))
  for (const id of ['1.1-preflight', '1.2-translate1']) {
    writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done', at: new Date().toISOString() }))
  }
  const r = run('step', '--run', dir)
  assert.equal(r.status, 1)
  assert.match(r.stdout, /environment/)
})

test('⑦ decide stop → 后续轮次被跳过，直接进交付阶段', () => {
  const dir = makeRun({ research: 'high', maxRounds: 2, useCritic: true })
  mkdirSync(join(dir, 'stages'), { recursive: true })
  const done = (id, extra) => writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify(Object.assign({ stage: id, status: 'done' }, extra || {})))
  // 五段调查（含 advisor）与段闸
  markResearchDone(dir)
  // 阶段 1 其余节点
  for (const id of ['1.1-preflight', '1.2-translate1', '1.6-gate', '1.7-absorb', '1.8-translate2', '1.9-confirm', '1.10-translate3']) done(id)
  // 第 1 轮全部完成，且决定不再来一轮
  for (const id of ['2.1-plan-r1', '2.2-exec-r1', '2.3-verify-r1', '2.4-critique-r1']) done(id)
  done('2.5-decide-r1', { action: 'stop' })
  const r = run('status', '--run', dir)
  assert.match(r.stdout, /当前节点：3\.1-summarize/, '应直接进交付：' + r.stdout.slice(-200))
  assert.match(r.stdout, /\[--\] 2\.1-plan-r2/, '第 2 轮节点应标成跳过')
})

test('⑧ 顺序闸：上游没跑就交下游 → 拒绝（exit 3）', () => {
  const dir = makeRun()
  const r = run('done', '--run', dir, '--stage', '1.2-translate1')
  assert.equal(r.status, 3, r.stdout)
  assert.match(r.stdout, /顺序不对/)
})

test('⑨ manager 节点不再裸奔：没写 draft1 就交活 → 卡住', () => {
  const dir = makeRun()
  run('step', '--run', dir)            // 1.1 程序节点自动过，停在 1.2
  const r = run('done', '--run', dir, '--stage', '1.2-translate1')
  assert.equal(r.status, 1, r.stdout)
  assert.match(r.stdout, /intent\.draft1\.json/)
})

test('⑩ 写了 draft1 但 openQuestions 为空 → 仍卡（调查员会没线索）', () => {
  const dir = makeRun()
  run('step', '--run', dir)
  writeFileSync(join(dir, 'intent.draft1.json'), JSON.stringify({ restate: '复述', openQuestions: [], assumed: [] }))
  const r = run('done', '--run', dir, '--stage', '1.2-translate1')
  assert.equal(r.status, 1)
  assert.match(r.stdout, /openQuestions/)
})

test('⑪ 主Agent 表单：空表不放行，逐项列出未填', () => {
  const dir = makeRun({ research: 'low', maxRounds: 1, useCritic: true })
  run('step', '--run', dir)                    // 1.1 过，停在 1.2 并发空表
  assert.ok(existsSync(join(dir, 'forms', '1.2-translate1.json')), '应自动发空表')
  writeFileSync(join(dir, 'intent.draft1.json'), JSON.stringify({ restate: 'x', openQuestions: ['a', 'b', 'c'], assumed: ['y'] }))
  const r = run('done', '--run', dir, '--stage', '1.2-translate1')
  assert.equal(r.status, 1, r.stdout)
  assert.match(r.stdout, /表单未填/)
})

test('⑫ 主Agent 表单填全 → 放行', () => {
  const dir = makeRun({ research: 'low', maxRounds: 1, useCritic: true })
  run('step', '--run', dir)
  writeFileSync(join(dir, 'intent.draft1.json'), JSON.stringify({ restate: 'x', openQuestions: ['a', 'b', 'c'], assumed: ['y'] }))
  const f = JSON.parse(readFileSync(join(dir, 'forms', '1.2-translate1.json'), 'utf8'))
  const vals = {
    restate: '复述', openQuestions: ['q1', 'q2', 'q3'], assumed: ['a1'],
    notInScope: ['n1'], metricHints: ['m1', 'm2']
  }
  for (const x of f.fields) x.value = vals[x.id]
  writeFileSync(join(dir, 'forms', '1.2-translate1.json'), JSON.stringify(f))
  const r = run('done', '--run', dir, '--stage', '1.2-translate1')
  assert.equal(r.status, 0, r.stdout)
  assert.match(r.stdout, /通过程序核对/)
})

test('⑬b userReview 打开 → 出现用户评审节点；合并已并入 decide，不再单独存在', () => {
  const list = ids(makeRun({ research: 'low', maxRounds: 1, useCritic: false, userReview: true }))
  assert.ok(list.includes('2.4b-userreview-r1'), '缺用户评审节点')
  assert.ok(!list.includes('2.4c-merge-r1'), '合并节点应已取消')
})

test('⑭ userReview 关（默认）→ 不出现这两个节点', () => {
  const list = ids(makeRun({ research: 'low', maxRounds: 1, useCritic: true }))
  assert.ok(!list.includes('2.4b-userreview-r1'))
  assert.ok(!list.includes('2.4c-merge-r1'))
})

test('⑮ 用户评审节点：step 返回 11（等人），没意见文件不放行', () => {
  const dir = makeRun({ research: 'low', maxRounds: 1, useCritic: true, userReview: true })
  mkdirSync(join(dir, 'stages'), { recursive: true })
  const done = (id) => writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done', by: 'pipeline' }))
  // 五段调查（含 advisor）与段闸：新版不再按档位跳段，先全标完成再推进后面
  markResearchDone(dir)
  for (const id of ['1.1-preflight', '1.2-translate1', '1.6-gate', '1.7-absorb', '1.8-translate2', '1.9-confirm', '1.10-translate3', '2.1-plan-r1', '2.2-exec-r1', '2.3-verify-r1', '2.4-critique-r1']) done(id)
  const r = run('step', '--run', dir)
  assert.equal(r.status, 11, r.stdout)
  assert.match(r.stdout, /等待用户/)
  const d = run('done', '--run', dir, '--stage', '2.4b-userreview-r1')
  assert.equal(d.status, 1)
  assert.match(d.stdout, /user-review\.json/)
})

test('⑰ 默认：观察员关、用户评审关、补调研开；decide 后有 2.6/2.7', () => {
  const list = ids(makeRun({ research: 'low', maxRounds: 1 }))
  assert.ok(!list.includes('2.4-critique-r1'), '观察员默认关')
  assert.ok(!list.includes('2.4b-userreview-r1'), '用户评审默认关')
  assert.ok(list.includes('2.6-knowledge-r1'), '补调研默认开')
  assert.ok(list.includes('2.7-absorb-r1'), '吸收节点默认开')
  assert.ok(!list.includes('2.4c-merge-r1'), '合并节点已并入 decide')
})

test('⑱ decide=stop 时 2.6/2.7 一并跳过', () => {
  const dir = makeRun({ research: 'low', maxRounds: 1 })
  mkdirSync(join(dir, 'stages'), { recursive: true })
  const done = (id, extra) => writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify(Object.assign({ stage: id, status: 'done', by: 'pipeline' }, extra || {})))
  // 五段调查（含 advisor）与段闸：新版不再按档位跳段，先全标完成再推进后面
  markResearchDone(dir)
  for (const id of ['1.1-preflight', '1.2-translate1', '1.6-gate', '1.7-absorb', '1.8-translate2', '1.9-confirm', '1.10-translate3', '2.1-plan-r1', '2.2-exec-r1', '2.3-verify-r1']) done(id)
  done('2.5-decide-r1', { action: 'stop' })
  const r = run('status', '--run', dir)
  assert.match(r.stdout, /当前节点：3\.1-summarize/)
  assert.match(r.stdout, /\[--\] 2\.6-knowledge-r1/)
})

test('⑲ decide=next 但没给 nextRoundOrders → 卡住', () => {
  const dir = makeRun({ research: 'low', maxRounds: 1 })
  mkdirSync(join(dir, 'stages'), { recursive: true })
  const done = (id) => writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done', by: 'pipeline' }))
  // 五段调查（含 advisor）与段闸：新版不再按档位跳段，先全标完成再推进后面
  markResearchDone(dir)
  for (const id of ['1.1-preflight', '1.2-translate1', '1.6-gate', '1.7-absorb', '1.8-translate2', '1.9-confirm', '1.10-translate3', '2.1-plan-r1', '2.2-exec-r1', '2.3-verify-r1']) done(id)
  writeFileSync(join(dir, 'decide.json'), JSON.stringify({ action: 'next', why: 'x' }))
  mkdirSync(join(dir, 'forms'), { recursive: true })
  writeFileSync(join(dir, 'forms', '2.5-decide-r1.json'), JSON.stringify({ stage: '2.5-decide-r1', fields: [
    { id: 'action', label: 'a', type: 'enum', value: 'next' }, { id: 'why', label: 'b', type: 'text', value: 'x' },
    { id: 'gapsForNextRound', label: 'c', type: 'list', value: ['g'] }, { id: 'budgetNote', label: 'd', type: 'text', value: 'ok' }
  ]}))
  const r = run('done', '--run', dir, '--stage', '2.5-decide-r1')
  assert.equal(r.status, 1, r.stdout)
  assert.match(r.stdout, /nextRoundOrders/)
})

test('⑳ 补调研缺 supplement 文件 → 2.6 卡住', () => {
  const dir = makeRun({ research: 'low', maxRounds: 1 })
  mkdirSync(join(dir, 'stages'), { recursive: true })
  const done = (id, extra) => writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify(Object.assign({ stage: id, status: 'done', by: 'pipeline' }, extra || {})))
  // 五段调查（含 advisor）与段闸：新版不再按档位跳段，先全标完成再推进后面
  markResearchDone(dir)
  for (const id of ['1.1-preflight', '1.2-translate1', '1.6-gate', '1.7-absorb', '1.8-translate2', '1.9-confirm', '1.10-translate3', '2.1-plan-r1', '2.2-exec-r1', '2.3-verify-r1']) done(id)
  done('2.5-decide-r1', { action: 'next' })
  const r = run('done', '--run', dir, '--stage', '2.6-knowledge-r1')
  assert.equal(r.status, 1, r.stdout)
  assert.match(r.stdout, /supplement-r1/)
})
