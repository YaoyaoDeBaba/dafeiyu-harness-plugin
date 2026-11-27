// test/doctor-caliber.test.mjs —— doctor 的「口径」两条：D1 阈值对参考校准 / D2 measured 带口径
//
// 守的事（都来自 2026-11-20~23 的真实事故）：
//   · D1：判据写「参考实测」却把阈值定得比参考还严（云底暗 ≥0.15，参考同口径只有 0.046/0.056）——
//         执行员怎么调都过不了，整轮白跑；阈值口径不同（连通块含天空 / 几何行 vs 高差 / sRGB vs 线性）同样该报。
//   · D2：同一指标三个数打架，全因口径没写下来 —— 只 WARN，不把老单判红。
// 每条都验两侧：该报的报，不该报的不报（写清"与参考无关"、写清 caliber 的都不许误伤）。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const doctor = await import('../harness/doctor.mjs')
const { runSiteChecks, bandCalibrationProblems, measuredCaliberProblems, claimsReferenceCalibration } = doctor

const tmp = (tag) => mkdtempSync(join(tmpdir(), 'sl-doctor-' + tag + '-'))

/** 造一个最小可跑 run（budget.json 是 allNodes 的前提）。 */
function mkRun(tag) {
  const dir = tmp(tag)
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'low', maxRounds: 1, useCritic: false, userReview: false, resupply: false, probe: false }), 'utf8')
  writeFileSync(join(dir, 'requirement.md'), '# 口径自检用（不含业务）\n', 'utf8')
  return dir
}
const put = (dir, name, obj) => writeFileSync(join(dir, name), JSON.stringify(obj, null, 2), 'utf8')
/** 取某一行（名字包含 needle）；没有就返回 null，避免测试静默通过。 */
const rowOf = (rows, needle) => {
  const hit = rows.find(([name]) => String(name).includes(needle))
  return hit ? hit[1] : null
}

// ── D1 纯函数：正确样例 ──
test('D1 正确：band 声称参考 + 同指标同口径的实测区间在 → 不报', () => {
  const intent = {
    criteria: [{
      id: 'C1', metric: 'cloudDarkFrac', dir: 'lower',
      band: { min: 0.04, max: 1, source: '参考 24 帧实测 0.046~0.056', caliber: 'maskThr0.10' },
    }],
  }
  const research = { extracted: [{ what: 'cloudDarkFrac', value: 0.051, min: 0.046, max: 0.056, caliber: 'maskThr0.10', source: '24 帧' }] }
  assert.deepEqual(bandCalibrationProblems(intent, research), [])
})

// ── D1 纯函数：错误样例（本次事故原样） ──
test('D1 错误：阈值比参考还严（0.15 vs 参考 0.046~0.056）→ 报「阈值比参考还严」', () => {
  const intent = { criteria: [{ id: 'C2', metric: 'cloudDarkFrac', dir: 'lower', band: { min: 0.15, max: 1, source: '参考实测 0.046' } }] }
  const research = { extracted: [{ what: 'cloudDarkFrac', min: 0.046, max: 0.056, caliber: 'maskThr0.10' }] }
  const p = bandCalibrationProblems(intent, research)
  assert.equal(p.length, 1)
  assert.equal(p[0].id, 'C2')
  assert.match(p[0].why, /比参考还严/)
  assert.match(p[0].why, /0\.046/)
})

test('D1 错误：声称参考但 research.extracted 没有这个指标 → 报「阈值无参考依据」', () => {
  const intent = { criteria: [{ id: 'C3', metric: 'wetBandFrac', dir: 'two-sided', band: { min: 0.1, max: 0.3, source: '参考实测' } }] }
  const research = { extracted: [{ what: 'cloudDarkFrac', min: 0.046, max: 0.056 }] }
  const p = bandCalibrationProblems(intent, research)
  assert.equal(p.length, 1)
  assert.match(p[0].why, /阈值无参考依据/)
  assert.match(p[0].why, /wetBandFrac/)
})

test('D1 错误：同指标但口径不同（band 写 sRGB，实测是 maskThr0.10）→ 报口径不通', () => {
  const intent = { criteria: [{ id: 'C4', metric: 'brightFrac', dir: 'upper', band: { min: 0, max: 0.02, source: '参考校准', caliber: 'sRGB' } }] }
  const research = { extracted: [{ what: 'brightFrac', min: 0.0005, max: 0.0076, caliber: 'maskThr0.10' }] }
  const p = bandCalibrationProblems(intent, research)
  assert.equal(p.length, 1)
  assert.match(p[0].why, /不同口径|口径/)
  assert.match(p[0].why, /srgb/)
})

test('D1 错误：声称参考、参考里有多个口径而 band 没写 caliber → 要求写清用哪个', () => {
  const intent = { criteria: [{ id: 'C5', metric: 'maskAspect', dir: 'lower', band: { min: 1, max: 4, source: '参考实测' } }] }
  const research = { extracted: [
    { what: 'maskAspect', min: 2.4, max: 2.6, caliber: '连通块仅主体' },
    { what: 'maskAspect', min: 1.8, max: 1.9, caliber: '连通块含天空' },
  ] }
  const p = bandCalibrationProblems(intent, research)
  assert.equal(p.length, 1)
  assert.match(p[0].why, /口径不明/)
})

// ── D1 两侧：写了「与参考无关」的判据不许挨报 ──
test('D1 不误伤：source 明说「与参考无关 / 不来自参考」→ 不当成参考校准声明', () => {
  assert.equal(claimsReferenceCalibration({ band: { source: '需求阈值，与参考无关' } }), false)
  assert.equal(claimsReferenceCalibration({ band: { source: '需求定的，不来自参考' } }), false)
  assert.equal(claimsReferenceCalibration({ band: { source: '参考实测 0.046' } }), true)
  assert.equal(claimsReferenceCalibration({ calibratedFrom: 'ref-probe/1' }), true, 'calibratedFrom 也算声明')
  assert.equal(claimsReferenceCalibration({ calibratedFrom: null, band: { source: '参考实测' } }), true)
  assert.equal(claimsReferenceCalibration({ band: { source: '用户要求' } }), false)

  const intent = { criteria: [{ id: 'C6', metric: 'anything', dir: 'lower', band: { min: 0.9, max: 1, source: '需求阈值，与参考无关' } }] }
  assert.deepEqual(bandCalibrationProblems(intent, { extracted: [] }), [], '没声称参考就轮不到这条检查')
})

// ── D1 现场检查：WARN（不是 FAIL：口径不清不把整单判红），且点名判据 ──
test('D1 现场：--run 的 run 上真的会 WARN 并点名判据；补齐后变 OK', async () => {
  const dir = mkRun('d1')
  put(dir, 'intent.json', { restate: '口径自检', confirmed: true, criteria: [
    { id: 'C-CLOUD', metric: 'cloudDarkFrac', dir: 'lower', target: 0.15, band: { min: 0.15, max: 1, source: '参考实测 0.046' } },
  ] })
  put(dir, 'research.json', { findings: [], extracted: [{ what: 'cloudDarkFrac', value: 0.051, min: 0.046, max: 0.056, caliber: 'maskThr0.10' }] })
  const rows = await runSiteChecks(ROOT, dir)
  const r = rowOf(rows, '阈值对参考校准')
  assert.ok(r, '现场检查里必须有「阈值对参考校准」这一行：' + rows.map(([n]) => n).join(' / '))
  assert.equal(r.status, 'WARN', '口径问题只 WARN：' + r.reason)
  assert.ok(String(r.reason).includes('C-CLOUD'), '要点名是哪条判据：' + r.reason)
  assert.ok(String(r.reason).includes('比参考还严') || String(r.reason).includes('参考'), '要说清为什么：' + r.reason)

  const fixed = mkRun('d1ok')
  put(fixed, 'intent.json', { restate: '口径自检', confirmed: true, criteria: [
    { id: 'C-CLOUD', metric: 'cloudDarkFrac', dir: 'lower', target: 0.05, band: { min: 0.046, max: 1, source: '参考 24 帧实测', caliber: 'maskThr0.10' } },
  ] })
  put(fixed, 'research.json', { findings: [], extracted: [{ what: 'cloudDarkFrac', value: 0.051, min: 0.046, max: 0.056, caliber: 'maskThr0.10' }] })
  const rows2 = await runSiteChecks(ROOT, fixed)
  const r2 = rowOf(rows2, '阈值对参考校准')
  assert.equal(r2.status, 'OK', '补齐同口径参考后必须 OK：' + r2.reason)
})

test('D1 现场：没有 intent.json 的 run 不报（老单/刚开始的 run 别挨骂）', async () => {
  const dir = mkRun('d1empty')
  const rows = await runSiteChecks(ROOT, dir)
  const r = rowOf(rows, '阈值对参考校准')
  assert.ok(r && r.status === 'OK', '没有 intent.json 时这一条应是 OK（跳过）')
})

// ── D2 纯函数 ──
test('D2 正确：{value,caliber} 与 measuredCaliber[key] 两种写法都算带口径', () => {
  const r = measuredCaliberProblems({
    measured: { maskAspect: { value: 2.5, caliber: '连通块仅主体/v1' }, wetBandFrac: 0.132, brightFrac: 0.0005 },
    measuredCaliber: { wetBandFrac: '几何行/v1', brightFrac: '线性亮度/v1' },
  })
  assert.equal(r.total, 3)
  assert.deepEqual(r.missing, [], '三种写法都要被认（裸值 + measuredCaliber 也算）')
  assert.deepEqual(r.conflicts, [])
})

test('D2 错误：裸数字且没 measuredCaliber → 列出缺口径的键名（不 FAIL）', () => {
  const r = measuredCaliberProblems({ measured: { maskAspect: 24.5, wetBandFrac: 0.132, foamShare: 0.01 } })
  assert.equal(r.missing.length, 3)
  assert.deepEqual(r.missing, ['maskAspect', 'wetBandFrac', 'foamShare'])
})

test('D2 错误：{value} 里没 caliber 也算缺口径（写清提示）', () => {
  const r = measuredCaliberProblems({ measured: { maskAspect: { value: 1.88 } } })
  assert.equal(r.missing.length, 1)
  assert.match(r.missing[0], /maskAspect/)
  assert.match(r.missing[0], /没有 caliber/)
})

test('D2 错误：两处口径打架 → 报 conflict（同一指标两个量法得说清用哪个）', () => {
  const r = measuredCaliberProblems({ measured: { maskAspect: { value: 1.88, caliber: '连通块含天空' } }, measuredCaliber: { maskAspect: '连通块仅主体' } })
  assert.equal(r.conflicts.length, 1)
  assert.equal(r.conflicts[0].key, 'maskAspect')
})

test('D2 现场：run 上真的 WARN 并点名缺口径的键；补齐后 OK', async () => {
  const dir = mkRun('d2')
  put(dir, 'verify.json', { runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: [], measured: { maskAspect: 24.5, wetBandFrac: 0.132 } })
  const rows = await runSiteChecks(ROOT, dir)
  const r = rowOf(rows, 'verify 量值带口径')
  assert.ok(r, '现场检查里必须有「verify 量值带口径」这一行：' + rows.map(([n]) => n).join(' / '))
  assert.equal(r.status, 'WARN', '缺口径只 WARN（老单全是裸数字，判红等于把历史全废）：' + r.reason)
  assert.ok(String(r.reason).includes('maskAspect') && String(r.reason).includes('wetBandFrac'), '要点名缺哪几个键：' + r.reason)

  const fixed = mkRun('d2ok')
  put(fixed, 'verify.json', {
    runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: [],
    measured: { maskAspect: { value: 24.5, caliber: '连通块仅主体/v1' } },
    measuredCaliber: { wetBandFrac: '几何行/v1' },
  })
  const rows2 = await runSiteChecks(ROOT, fixed)
  const r2 = rowOf(rows2, 'verify 量值带口径')
  assert.equal(r2.status, 'OK', '补了口径必须 OK：' + r2.reason)
})

test('D2 现场：没有 verify.json 的 run 不报（还没走到验收）', async () => {
  const dir = mkRun('d2empty')
  const rows = await runSiteChecks(ROOT, dir)
  const r = rowOf(rows, 'verify 量值带口径')
  assert.ok(r && r.status === 'OK')
})
