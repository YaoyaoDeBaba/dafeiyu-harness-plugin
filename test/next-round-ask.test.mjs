/**
 * 2026-12-17 用户拍板：判据不达标 → 询问用户是否进入下一轮；不再看预算上限（maxRounds 不封顶）。
 *
 * 钉四条：① criteriaVerdict 从 measured/manualEvidence/vsCriteria 算达标；
 * ② checks.decided：不达标没问用户 / 标了 askedUser 但没真回答 / 与用户选择不一致 → 不放行；
 * ③ 轮次不受 budget.maxRounds 封顶：decide=next 就自动多排一轮；
 * ④ 流程：不达标时写问题 → step 等用户(exit 11) → 用户答「进入下一轮」→ 自动交活并进入第 2 轮。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { blankForm } from '../harness/forms.mjs'
import { allNodes, checks, criteriaVerdict, currentNode } from '../harness/pipeline.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PIPE = join(ROOT, 'harness', 'pipeline.mjs')
const write = (p, obj) => writeFileSync(p, JSON.stringify(obj), 'utf8')
const read = (p) => JSON.parse(readFileSync(p, 'utf8'))
const readSafe = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }

function mkRun(budget) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-next-ask-'))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n做一版能看的雷云\n')
  write(join(dir, 'budget.json'), Object.assign({
    research: 'low', maxRounds: 1, useCritic: false, userReview: false, resupply: true, split: false, probe: false,
  }, budget || {}))
  write(join(dir, 'research.json'), { findings: [], extracted: [] })
  write(join(dir, 'intent.json'), {
    restate: 'r', confirmed: true, anchors: [{ kind: 'text', ref: 'x', why: 'x' }],
    criteria: [
      { id: 'C1', metric: 'mean', target: 0.3, dir: 'two-sided' },
      { id: 'C2', metric: 'p95', target: 0.7, dir: 'two-sided' },
    ],
  })
  return dir
}

function cli(dir, args) {
  const r = spawnSync(process.execPath, [PIPE, ...args, '--run', dir], {
    encoding: 'utf8',
    env: { ...process.env, DSH_SELFLOOP_STATE: join(dir, '.state'), DSH_SELFLOOP_NO_POINTER: '1' },
  })
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') }
}

/** 把 target 之前的节点全部标 done（含闸）；decide=next 会动态长出新轮次节点，所以循环重算。 */
function advanceTo(dir, targetId) {
  for (let guard = 0; guard < 10; guard += 1) {
    const { nodes } = allNodes(dir)
    const idx = nodes.findIndex((n) => n.id === targetId)
    assert.ok(idx >= 0, '节点表里没有 ' + targetId)
    let moved = false
    for (const n of nodes.slice(0, idx)) {
      if (readSafe(join(dir, 'stages', n.id + '.json'))?.status === 'done') continue
      const extra = n.id === '2.5-decide-r1' ? { action: 'next' } : {}
      write(join(dir, 'stages', n.id + '.json'), Object.assign({ stage: n.id, status: 'done', code: n.code, by: 'pipeline', at: new Date().toISOString() }, extra))
      moved = true
    }
    if (!moved) return nodes[idx]
  }
  throw new Error('advanceTo 没收敛')
}

function fillDecideForm(dir, round, action) {
  const id = '2.5-decide-r' + round
  const form = blankForm(id)
  assert.ok(form, '2.5-decide 要有表单定义')
  const values = { action, why: '按用户选择', gapsForNextRound: ['C1 差一点'], budgetNote: '不再看预算上限' }
  for (const f of form.fields) {
    const v = values[f.id]
    if (v === undefined) continue
    f.value = f.type === 'list' && !Array.isArray(v) ? [v] : v
  }
  mkdirSync(join(dir, 'forms'), { recursive: true })
  write(join(dir, 'forms', id + '.json'), form)
}

test('① criteriaVerdict：从 measured / manualEvidence / vsCriteria 算达标，缺判定的算未达标', () => {
  const dir = mkRun()
  assert.equal(criteriaVerdict(dir).evaluated, 0, '没 verify 时没有逐条判定数据')
  write(join(dir, 'verify.json'), { measured: { C1: { pass: true } }, manualEvidence: { C2: { pass: true } } })
  let v = criteriaVerdict(dir)
  assert.equal(v.allMet, true, JSON.stringify(v))
  assert.equal(v.evaluated, 2)
  write(join(dir, 'verify.json'), { measured: { C1: { pass: false } }, manualEvidence: { C2: { pass: true } } })
  v = criteriaVerdict(dir)
  assert.equal(v.allMet, false)
  assert.deepEqual(v.unmet, ['C1'])
  write(join(dir, 'verify.json'), { measured: { C1: { pass: true } } })
  v = criteriaVerdict(dir)
  assert.equal(v.allMet, false, 'C2 没量 → 不能算全部达标')
  assert.deepEqual(v.unknown, ['C2'])
  // 人工判据：只签了 manualSignoff 没写 manualEvidence 按签字算过
  const it = read(join(dir, 'intent.json'))
  it.criteria[1].manual = true
  write(join(dir, 'intent.json'), it)
  write(join(dir, 'verify.json'), { measured: { C1: { pass: true } }, manualSignoff: ['C2'] })
  assert.equal(criteriaVerdict(dir).allMet, true)
  // 观察员评审也能当判定来源
  write(join(dir, 'intent.json'), { status: 'x', criteria: [{ id: 'C1' }] })
  write(join(dir, 'verify.json'), {})
  write(join(dir, 'review.json'), { vsCriteria: [{ id: 'C1', pass: false }] })
  v = criteriaVerdict(dir)
  assert.deepEqual(v.unmet, ['C1'])
})

test('② checks.decided：不达标必须先问用户；askedUser 要真拿到用户回答且与选择一致', () => {
  const dir = mkRun()
  write(join(dir, 'verify.json'), { measured: { C1: { pass: false } }, manualEvidence: { C2: { pass: true } } })
  // 没问用户，直接 stop → 拦
  write(join(dir, 'decide.json'), { round: 1, action: 'stop', why: '我觉得够了' })
  let p = checks.decided(dir)
  assert.ok(p.some((x) => /必须先询问用户/.test(x)), JSON.stringify(p))
  assert.ok(p.some((x) => /C1/.test(x)), '要点名哪条判据不达标')
  // 没问用户，直接 next → 也拦
  write(join(dir, 'decide.json'), { round: 1, action: 'next', why: '继续', nextRoundOrders: [{ id: 'A', task: '补 C1' }] })
  p = checks.decided(dir)
  assert.ok(p.some((x) => /必须先询问用户/.test(x)), JSON.stringify(p))
  // 标了 askedUser 但没有用户回答文件 → 拦
  write(join(dir, 'decide.json'), { round: 1, action: 'next', why: '继续', askedUser: true, nextRoundOrders: [{ id: 'A', task: '补 C1' }] })
  p = checks.decided(dir)
  assert.ok(p.some((x) => /没有本轮用户回答/.test(x)), JSON.stringify(p))
  // 用户答「进入下一轮」+ action next → 放行
  write(join(dir, 'next-round.answers-r1.json'), { round: 1, whoDecided: 'user', answers: [{ id: 'N-r1', chosen: '进入下一轮' }] })
  p = checks.decided(dir)
  assert.deepEqual(p, [], JSON.stringify(p))
  // 用户答停，但 action 写成 next → 不一致 → 拦
  write(join(dir, 'next-round.answers-r1.json'), { round: 1, whoDecided: 'user', answers: [{ id: 'N-r1', chosen: '停在这里总结交付' }] })
  p = checks.decided(dir)
  assert.ok(p.some((x) => /不一致/.test(x)), JSON.stringify(p))
  // 用户答停 + action stop → 放行
  write(join(dir, 'decide.json'), { round: 1, action: 'stop', why: '用户说停', askedUser: true, userChoice: 'stop' })
  p = checks.decided(dir)
  assert.deepEqual(p, [], JSON.stringify(p))
  // 判据全部达标：不用问用户，直接 stop 放行
  write(join(dir, 'verify.json'), { measured: { C1: { pass: true } }, manualEvidence: { C2: { pass: true } } })
  write(join(dir, 'decide.json'), { round: 1, action: 'stop', why: '全达标' })
  p = checks.decided(dir)
  assert.deepEqual(p, [], JSON.stringify(p))
})

test('③ 轮次不再受 maxRounds 封顶：预算写 1 轮，decide=next 照样长出第 2、3 轮节点', () => {
  const dir = mkRun({ maxRounds: 1 })
  let ids = allNodes(dir).nodes.map((n) => n.id)
  assert.ok(!ids.includes('2.2-exec-r2'), '一开始只排 r1')
  write(join(dir, 'stages', '2.5-decide-r1.json'), { stage: '2.5-decide-r1', status: 'done', action: 'next', at: new Date().toISOString() })
  ids = allNodes(dir).nodes.map((n) => n.id)
  assert.ok(ids.includes('2.1-plan-r2') && ids.includes('2.2-exec-r2'), 'r1 判 next → 自动多排一轮 r2（maxRounds 只是旧字段）')
  write(join(dir, 'stages', '2.5-decide-r2.json'), { stage: '2.5-decide-r2', status: 'done', action: 'next', at: new Date().toISOString() })
  ids = allNodes(dir).nodes.map((n) => n.id)
  assert.ok(ids.includes('2.2-exec-r3'), 'r2 也判 next → 继续长出 r3（无预算上限）')
  write(join(dir, 'stages', '2.5-decide-r3.json'), { stage: '2.5-decide-r3', status: 'done', action: 'stop', at: new Date().toISOString() })
  ids = allNodes(dir).nodes.map((n) => n.id)
  assert.ok(!ids.includes('2.2-exec-r4'), 'r3 判 stop → 不再长 r4')
})

test('④ 流程：不达标 → 问题落盘 → step 等用户(11) → 用户答「进入下一轮」→ 自动交活并进第 2 轮', () => {
  const dir = mkRun({ maxRounds: 1 })
  advanceTo(dir, '2.5-decide-r1')
  assert.equal(currentNode(dir).node.id, '2.5-decide-r1')
  write(join(dir, 'verify.json'), { measured: { C1: { pass: false } }, manualEvidence: { C2: { pass: true } } })
  // 主 Agent 写问题文件
  write(join(dir, 'next-round.question-r1.json'), {
    round: 1,
    gaps: [{ id: 'C1', detail: 'mean 差 0.05' }],
    questions: [{ id: 'N-r1', question: '判据未达标（C1）：是否进入下一轮？', options: ['进入下一轮', '停在这里总结交付'], recommend: '进入下一轮', why: '补一轮可能达标' }],
  })
  let r = cli(dir, ['step'])
  assert.equal(r.status, 11, r.out)
  assert.match(r.out, /等待用户：2\.5-decide-r1/)
  assert.match(r.out, /下一轮确认/)
  // 用户回答「进入下一轮」：写答案 + 按用户选择写 decide.json + 填表
  write(join(dir, 'next-round.answers-r1.json'), { round: 1, whoDecided: 'user', answers: [{ id: 'N-r1', chosen: '进入下一轮' }] })
  write(join(dir, 'decide.json'), { round: 1, action: 'next', why: '用户选择进入下一轮', askedUser: true, userChoice: 'next', nextRoundOrders: [{ id: 'A', task: '把 C1 补到 0.3' }] })
  fillDecideForm(dir, 1, 'next')
  r = cli(dir, ['step'])
  assert.match(r.out, /自动交活|自动完成/, r.out)
  assert.equal(readSafe(join(dir, 'stages', '2.5-decide-r1.json'))?.status, 'done', '答案齐了 → 自动交活')
  const ids = allNodes(dir).nodes.map((n) => n.id)
  assert.ok(ids.includes('2.2-exec-r2'), '进入第 2 轮（虽然 budget.maxRounds=1）')
  assert.match(r.out, /2\.6-knowledge-r1|2\.1-plan-r2/, r.out)
})
