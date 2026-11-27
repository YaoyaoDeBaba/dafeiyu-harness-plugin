// test/doctor-schema.test.mjs —— doctor 的 D4：判据新字段（frames / aggregate / band / manual+noMetric）语义校验
//
// 守的事：这三种写法是 2026-11-20 新加的，一上线就没人管字段语义 ——
// frames:[3] 但 verify.shots 只有 2 张、band.min >= band.max、aggregate 写了没人实现的 'mean'，
// 全部都会**静默不生效**（判据看着写了，其实没量）。这些都是新字段：老单没有 → 不该判红。
// 两侧都验：写得对的（含老单不写这些字段）不许报，写错的必须 FAIL 并点名。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const { runSiteChecks, criteriaFieldProblems, measureArity, ALLOWED_AGGREGATES } = await import('../harness/doctor.mjs')

const tmp = (tag) => mkdtempSync(join(tmpdir(), 'sl-doctor-' + tag + '-'))
function mkRun(tag) {
  const dir = tmp(tag)
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'low', maxRounds: 1, useCritic: false, userReview: false, resupply: false, probe: false }), 'utf8')
  writeFileSync(join(dir, 'requirement.md'), '# 字段自检用（不含业务）\n', 'utf8')
  return dir
}
const put = (dir, name, obj) => writeFileSync(join(dir, name), JSON.stringify(obj, null, 2), 'utf8')
const rowOf = (rows, needle) => {
  const hit = rows.find(([name]) => String(name).includes(needle))
  return hit ? hit[1] : null
}
const fields = (problems) => problems.map((p) => p.field + '：' + p.why).join(' | ')

// ── 量法表：从 pipeline 源码解析出来的"两张帧量法"名单要准 ──
test('量法表：frameDeltaFrac / frameDeltaMean 需要 2 帧，其余单帧量法 1 帧', () => {
  const arity = measureArity(ROOT)
  assert.ok(arity.size >= 20, '应从 pipeline 的 MEASURE_V 里解析出 20+ 个量法，实际 ' + arity.size)
  for (const m of ['frameDeltaFrac', 'frameDeltaMean']) {
    assert.ok(arity.has(m), '量法表里缺 ' + m)
    assert.equal(arity.get(m).frames, 2, m + ' 是两帧量法')
  }
  for (const m of ['mean', 'p99', 'cloudDarkFrac', 'brightFrac', 'maskRowBandMax'.replace('maskRowBandMax', 'subjectFrac')]) {
    assert.equal(arity.get(m) && arity.get(m).frames, 1, m + ' 是单帧量法')
  }
})

// ── 老单：没有新字段 → 一条都不许报（否则把历史全判红） ──
test('老单不红：判据只写 metric/target/dir/howMeasured → 零问题', () => {
  const problems = criteriaFieldProblems({
    criteria: [
      { id: 'C1', metric: 'mean', target: 0.3, dir: 'lower', howMeasured: '按 ref-probe 量整幅均值' },
      { id: 'C2', kind: 'profile', metric: 'rowProfile', minCorr: 0.9 },
      { id: 'C3', noMetric: true, howMeasured: '只能人看' },
    ],
  }, { arity: measureArity(ROOT), shots: ['a.png'] })
  assert.deepEqual(problems, [], '没写新字段的判据不该被 D4 报')
})

// ── frames：类型/越界/升序/长度 ──
test('frames 写错必须报：非数组 / 负数或小数 / 不升序', () => {
  const p1 = criteriaFieldProblems({ criteria: [{ id: 'F1', metric: 'mean', frames: 1 }] })
  assert.equal(p1.length, 1)
  assert.equal(p1[0].field, 'frames')
  assert.match(p1[0].why, /非空数组/)

  const p2 = criteriaFieldProblems({ criteria: [{ id: 'F2', metric: 'mean', frames: [-1] }] })
  assert.match(fields(p2), /非负整数/)
  const p3 = criteriaFieldProblems({ criteria: [{ id: 'F3', metric: 'mean', frames: [0, 1.5] }] })
  assert.match(fields(p3), /非负整数/, '小数帧索引是野值：' + fields(p3))
  const p4 = criteriaFieldProblems({ criteria: [{ id: 'F4', metric: 'mean', frames: [2, 1] }] })
  assert.match(fields(p4), /升序/, '倒序的 frames 必须报：' + fields(p4))
  const p5 = criteriaFieldProblems({ criteria: [{ id: 'F5', metric: 'mean', frames: [1, 1] }] })
  assert.match(fields(p5), /升序/, '重复帧没有意义：' + fields(p5))
})

test('frames 长度必须与量法匹配：两帧量法要 2 个、单帧量法多于 1 个必须 aggregate:median', () => {
  const arity = measureArity(ROOT)
  const twoShort = criteriaFieldProblems({ criteria: [{ id: 'T1', metric: 'frameDeltaFrac', frames: [0] }] }, { arity })
  assert.match(fields(twoShort), /正好 2 个/, '两帧量法给 1 个帧：' + fields(twoShort))
  const twoOk = criteriaFieldProblems({ criteria: [{ id: 'T2', metric: 'frameDeltaFrac', frames: [0, 1] }] }, { arity })
  assert.deepEqual(twoOk, [], '两帧量法给 [0,1] 是对的')

  const singleMulti = criteriaFieldProblems({ criteria: [{ id: 'T3', metric: 'mean', frames: [0, 1] }] }, { arity })
  assert.match(fields(singleMulti), /aggregate/, '单帧量法给多帧却没写 median：' + fields(singleMulti))
  const singleMultiOk = criteriaFieldProblems({ criteria: [{ id: 'T4', metric: 'mean', frames: [0, 1], aggregate: 'median' }] }, { arity })
  assert.deepEqual(singleMultiOk, [], '单帧量法 + median 聚合是对的')

  const medOne = criteriaFieldProblems({ criteria: [{ id: 'T5', metric: 'mean', frames: [0], aggregate: 'median' }] }, { arity })
  assert.match(fields(medOne), /中位至少要 2 张帧/)

  const profile = criteriaFieldProblems({ criteria: [{ id: 'T6', kind: 'profile', metric: 'rowProfile', frames: [0, 1, 2] }] }, { arity })
  assert.deepEqual(profile, [], 'profile 判据没有 frames 长度约束（它比的是整条剖面）')
})

test('frames 越界只在有 verify.shots 时判（否则不知道总共有几张）', () => {
  const arity = measureArity(ROOT)
  const noShots = criteriaFieldProblems({ criteria: [{ id: 'B1', metric: 'mean', frames: [7] }] }, { arity })
  assert.deepEqual(noShots, [], '没有 verify.shots 时不判越界')
  const withShots = criteriaFieldProblems({ criteria: [{ id: 'B2', metric: 'mean', frames: [3] }] }, { arity, shots: ['a.png', 'b.png'] })
  assert.equal(withShots.length, 1)
  assert.match(withShots[0].why, /越界/)
  const okShots = criteriaFieldProblems({ criteria: [{ id: 'B3', metric: 'mean', frames: [1] }] }, { arity, shots: ['a.png', 'b.png'] })
  assert.deepEqual(okShots, [])
})

// ── aggregate：只允许 median ──
test('aggregate 白名单：只认 median，别的值一律 FAIL', () => {
  assert.deepEqual(ALLOWED_AGGREGATES, ['median'])
  const bad = criteriaFieldProblems({ criteria: [{ id: 'A1', metric: 'mean', aggregate: 'mean' }] })
  assert.equal(bad.length, 1)
  assert.equal(bad[0].field, 'aggregate')
  assert.match(bad[0].why, /只允许 median/)
  const bad2 = criteriaFieldProblems({ criteria: [{ id: 'A2', metric: 'mean', aggregate: 'avg' }] })
  assert.match(fields(bad2), /只允许 median/)
  const ok = criteriaFieldProblems({ criteria: [{ id: 'A3', metric: 'mean', aggregate: 'median', frames: [0, 1] }] })
  assert.deepEqual(ok, [])
})

// ── band：min<max、都是有限数 ──
test('band 语义：min 必须 < max、且都是有限数；写对的不报', () => {
  const reversed = criteriaFieldProblems({ criteria: [{ id: 'D1', metric: 'mean', band: { min: 0.5, max: 0.1 } }] })
  assert.equal(reversed.length, 1)
  assert.equal(reversed[0].field, 'band')
  assert.match(reversed[0].why, /min 必须 < band\.max/)

  const equal = criteriaFieldProblems({ criteria: [{ id: 'D2', metric: 'mean', band: { min: 0.2, max: 0.2 } }] })
  assert.match(fields(equal), /min 必须 < band\.max/)

  const notNum = criteriaFieldProblems({ criteria: [{ id: 'D3', metric: 'mean', band: { min: 'a', max: 0.2 } }] })
  assert.match(fields(notNum), /有限数/)
  const missingMax = criteriaFieldProblems({ criteria: [{ id: 'D4', metric: 'mean', band: { min: 0 } }] })
  assert.match(fields(missingMax), /有限数/)
  const notObj = criteriaFieldProblems({ criteria: [{ id: 'D5', metric: 'mean', band: [0, 1] }] })
  assert.match(fields(notObj), /band 必须是/)

  const ok = criteriaFieldProblems({ criteria: [{ id: 'D6', metric: 'mean', band: { min: 0, max: 0.02, source: '参考实测' } }] })
  assert.deepEqual(ok, [], '合法 band 不许报')
})

// ── manual / noMetric 不能同时为 true ──
test('manual 与 noMetric 不能同时为 true（只写一个不报）', () => {
  const both = criteriaFieldProblems({ criteria: [{ id: 'M1', manual: true, noMetric: true }] })
  assert.equal(both.length, 1)
  assert.equal(both[0].field, 'manual/noMetric')
  assert.deepEqual(criteriaFieldProblems({ criteria: [{ id: 'M2', manual: true, howMeasured: '人看' }] }), [])
  assert.deepEqual(criteriaFieldProblems({ criteria: [{ id: 'M3', noMetric: true, howMeasured: '人看' }] }), [])
})

// ── 现场检查：违规必须 FAIL（不是 WARN），并点名判据与字段 ──
test('现场：--run 上判据新字段违规 → FAIL 并点名；写对了 → OK', async () => {
  const dir = mkRun('schema')
  put(dir, 'intent.json', {
    restate: '字段自检', confirmed: true,
    criteria: [
      { id: 'C-BAND', metric: 'mean', dir: 'two-sided', band: { min: 0.6, max: 0.4 } },
      { id: 'C-FRAMES', metric: 'frameDeltaFrac', dir: 'lower', frames: [0], target: 0.05 },
    ],
  })
  put(dir, 'verify.json', { runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: ['shots/a.png', 'shots/b.png'] })
  const rows = await runSiteChecks(ROOT, dir)
  const r = rowOf(rows, '判据新字段语义')
  assert.ok(r, '现场检查里必须有「判据新字段语义」这一行：' + rows.map(([n]) => n).join(' / '))
  assert.equal(r.status, 'FAIL', '新字段违规必须 FAIL（写错等于判据没量）：' + r.reason)
  assert.ok(String(r.reason).includes('C-BAND') && String(r.reason).includes('C-FRAMES'), '要点名两条判据：' + r.reason)
  assert.ok(String(r.reason).includes('band') && String(r.reason).includes('frames'), '要说清哪个字段坏了：' + r.reason)

  const fixed = mkRun('schemaok')
  put(fixed, 'intent.json', {
    restate: '字段自检', confirmed: true,
    criteria: [
      { id: 'C-BAND', metric: 'mean', dir: 'two-sided', band: { min: 0.25, max: 0.35, source: '参考实测' } },
      { id: 'C-FRAMES', metric: 'frameDeltaFrac', dir: 'lower', frames: [0, 1], target: 0.05 },
    ],
  })
  put(fixed, 'verify.json', { runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: ['shots/a.png', 'shots/b.png'] })
  const rows2 = await runSiteChecks(ROOT, fixed)
  const r2 = rowOf(rows2, '判据新字段语义')
  assert.equal(r2.status, 'OK', '写对了必须 OK：' + r2.reason)
})
