// 回归样例（2026-11-18 A/B 复盘的五例）——每个都必须是「真缺陷被闸挡住」，不是「跑起来不报错」。
//
// 迁自 _ab2/replay.mjs：那边引用工作区里的参考帧和绝对路径，换台机器就复现不了。
// 这里全部改成 os.tmpdir() + 代码合成帧：帧按"缺陷的形状"画出来（暗部缺失 / 高频噪点 / 排列错位），
// 再用 pipeline 的 done 交活，看是哪道闸把它挡回来的。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { seedResearchStages } from './_research-fixture.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PIPE = join(ROOT, 'harness', 'pipeline.mjs')

// ── 合成 PNG ───────────────────────────────────────────────────────────
// 崩坏自检（㉞）真的解码这帧，所以必须是合法 PNG（8bit RGB、无隔行），不能是纯色图。
function writePng(file, w, h, pixels) {
  mkdirSync(dirname(file), { recursive: true })
  const raw = Buffer.alloc(h * (1 + w * 3))
  let p = 0
  for (let y = 0; y < h; y += 1) {
    raw[p] = 0 // 每行的 filter type
    p += 1
    for (let x = 0; x < w; x += 1) {
      const [r, g, b] = pixels(x, y)
      raw[p] = r & 255; raw[p + 1] = g & 255; raw[p + 2] = b & 255
      p += 3
    }
  }
  const idat = deflateSync(raw)
  let table = null
  const crc32 = (buf) => {
    if (!table) {
      table = new Int32Array(256)
      for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c }
    }
    let c = -1
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8)
    return c ^ -1
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0)
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  writeFileSync(file, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)),
  ]))
  return file
}

// 确定性伪随机：用例要可重复，不能用 Math.random
const rand01 = (x, y, salt = 0) => (((x * 73856093) ^ (y * 19349663) ^ (salt * 83492791)) >>> 0) % 1000 / 1000

const SIZE = 96
const SKY = [96, 104, 118]   // 四角背景色：掩膜锚它，所以主体必须和它差得够多
const CLOUD = [152, 160, 174] // 亮云（luma≈0.63）
const CLOUD_DARK = [40, 55, 80] // 暗云（luma≈0.21，掩膜内仍算得到）

/** 灰雾云：整团云都是亮灰，云内没有一处暗部 —— 正是"灰雾"露馅的地方 */
function greyCloudFrame(patchDark) {
  return (x, y) => {
    const nx = (x - SIZE / 2) / 34
    const ny = (y - SIZE * 0.46) / 26
    const inCloud = nx * nx + ny * ny < 1
    if (!inCloud) {
      const n = rand01(x, y, 1) * 6
      return [SKY[0] + n, SKY[1] + n, SKY[2] + n]
    }
    // 只有对照组才在云里开 25% 的暗部（≈0.25 落在参考带 0.155~0.295 里）
    const dark = patchDark && (x + y * 2) % 4 === 0
    const base = dark ? CLOUD_DARK : CLOUD
    const n = rand01(x, y, 2) * 8
    return [base[0] + n, base[1] + n, base[2] + n]
  }
}

/**
 * 雪花噪点海：**两级跳变**的椒盐噪声（暗 0.06 / 亮 0.62 各占约一半），
 * 整幅均值仍落在参考带 0.28~0.33 里 —— 这正是 speckleRatio 要抓的那类"均值正常但碎成雪花"。
 * 说明：原来是 0.24+0.12*rand 的**小幅抖动**（±0.06），而量具的口径是"与 3×3 均值偏差 > 0.12"，
 * 抖动根本到不了阈值，于是量出 0、用例放行 —— 那是夹具不像雪花，不是闸不准。
 */
function snowFrame(x, y) {
  const bright = rand01(x, y, 3) < 0.45
  const lv = bright ? 0.62 : 0.06
  const v = Math.round(lv * 255)
  return [Math.max(0, v - 6), v, Math.min(255, v + 10)]
}

/** 整幅亮度均值（verify 的 scalar 闸用的就是它） */
function lumaMean(pixels, w, h) {
  let sum = 0
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
    const [r, g, b] = pixels(x, y)
    sum += (0.299 * r + 0.587 * g + 0.114 * b) / 255
  }
  return sum / (w * h)
}

const SKY_E = [150, 160, 175]
const SUBJ_E = [50, 60, 85]
/** 按行覆盖率画一帧：cov(t) 给 y 位置的覆盖比例，主体不碰四角（掩膜背景得是天空） */
function coverageFrame(cov) {
  return (x, y) => {
    const c = cov(y / SIZE)
    const half = (c * SIZE) / 2
    const inside = c > 0 && x >= SIZE / 2 - half + 2 && x <= SIZE / 2 + half - 2
    if (!inside) {
      const n = rand01(x, y, 4) * 5
      return [SKY_E[0] + n, SKY_E[1] + n, SKY_E[2] + n]
    }
    const n = rand01(x, y, 5) * 6
    return [SUBJ_E[0] + n, SUBJ_E[1] + n, SUBJ_E[2] + n]
  }
}
// 参考的摆法：云像"横贯画面上部的天花板"，往下收
const topHeavy = (t) => (t < 0.3 ? 0.78 : t < 0.55 ? 0.78 * (1 - (t - 0.3) / 0.25) : 0)
// A 臂交付的摆法：主体挤在画面底部 —— 总量可能对得上，"摆法"完全相反
const bottomHeavy = (t) => (t > 0.68 ? 0.78 : 0)

// ── 造 run ─────────────────────────────────────────────────────────────
const PHASE1 = ['1.1-preflight', '1.2-translate1', '1.3a-reality', '1.3a-reality-gate', '1.3b-domain', '1.3b-domain-gate', '1.3c-frontier', '1.3c-frontier-gate', '1.3d-env', '1.3d-env-gate', '1.3e-advisor', '1.3e-advisor-gate', '1.6-gate', '1.7-absorb', '1.8-translate2', '1.9-confirm', '1.10-translate3']
const BEFORE_VERIFY = [...PHASE1, '2.1-plan-r1', '2.2-exec-r1']

function mkRun(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-regress-'))
  for (const d of ['stages', 'rounds', 'forms']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 回归样例\n')
  writeFileSync(join(dir, 'budget.json'), JSON.stringify(Object.assign({
    research: 'low', maxRounds: 1, useCritic: false, userReview: false, resupply: false, probe: Boolean(opts.probe),
    // 0.52 的帧证据闸要 servedSha；这批用例验的是标量/结构判据闸，帧证据不在射程内，显式关掉
    requireFrameEvidence: false,
  }, opts.budget || {})))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ findings: [], extracted: opts.extracted || [] }))
  writeFileSync(join(dir, 'intent.json'), JSON.stringify({
    restate: '回归样例', confirmed: true, domain: opts.domain,
    anchors: [{ kind: 'image', ref: '合成帧', why: '回归样例' }], criteria: opts.criteria || [],
  }))
  // 上游信号直接落盘：本文件只测"验收/计划"这两道闸，不重测上游
  for (const id of (opts.done || [])) writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done' }))
  if (opts.done) writeFileSync(join(dir, 'rounds', '01.json'), JSON.stringify({ changes: ['翻了一版参数'], shot: 'shots/frame.png' }))
  return dir
}

function addSnapshot(dir) {
  const d = join(dir, 'rounds', 'r1', 'snapshot')
  mkdirSync(join(d, 'code'), { recursive: true })
  writeFileSync(join(d, 'scene-params.json'), '{}')
  writeFileSync(join(d, 'params.md'), '# 快照\n')
  writeFileSync(join(d, 'code', 'main.js'), '//\n')
}

function writeVerifyForm(dir) {
  writeFileSync(join(dir, 'forms', '2.3-verify-r1.json'), JSON.stringify({ stage: '2.3-verify-r1', fields: [
    { id: 'runsEvidence', type: 'text', value: '合成帧，能解码' },
    { id: 'visibleEvidence', type: 'text', value: 'shots/frame.png' },
    { id: 'caveat', type: 'list', value: ['无'] },
    { id: 'notVerified', type: 'list', value: ['无'] },
  ] }))
}

// 子进程输出不走管道：沙箱里 spawn 带 pipe 会 EPERM（打不开命名管道），
// 所以 stdout/stderr 一律重定向到 run 目录里的日志文件，跑完再读回来。
let logSeq = 0
const done = (dir, stage) => {
  const log = join(dir, 'done-' + (logSeq += 1) + '.log')
  const fd = openSync(log, 'w')
  let r
  try {
    r = spawnSync(process.execPath, [PIPE, 'done', '--run', dir, '--stage', stage], { stdio: ['ignore', fd, fd] })
  } finally {
    closeSync(fd)
  }
  let out = ''
  try { out = readFileSync(log, 'utf8') } catch { out = '' }
  return { code: r && r.status, out }
}
const oneLine = (s) => s.replace(/\s+/g, ' ').trim()

// ── A 灰雾云 ────────────────────────────────────────────────────────────
test('A 灰雾云（云内一处暗部都没有）→ checks.verified 的标量判据闸挡住', () => {
  const dir = mkRun({
    done: BEFORE_VERIFY,
    extracted: [{ what: 'cloudDarkFrac', value: 0.2532, min: 0.155, max: 0.295 }],
    criteria: [{ id: 'C1', metric: 'cloudDarkFrac', target: 0.2532, dir: 'two-sided' }],
  })
  writePng(join(dir, 'shots', 'frame.png'), SIZE, SIZE, greyCloudFrame(false))
  addSnapshot(dir)
  writeVerifyForm(dir)
  writeFileSync(join(dir, 'verify.json'), JSON.stringify({ runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: ['shots/frame.png'] }))

  const r = done(dir, '2.3-verify-r1')
  assert.notEqual(r.code, 0, '灰雾云必须被挡住：' + oneLine(r.out))
  // 闸是「判据 C1 出带」，报错要带上实测值（≈0，靶 0.2532）
  assert.match(r.out, /判据 C1 出带/)
  assert.match(r.out, /cloudDarkFrac=0\.0/)
  assert.match(r.out, /参考带 0\.155 ~ 0\.295/)

  // 对照组：同一套现场，只把帧的暗部补回参考带 → 必须放行（否则这条用例只是"永远失败"）
  const ok = mkRun({
    done: BEFORE_VERIFY,
    extracted: [{ what: 'cloudDarkFrac', value: 0.2532, min: 0.155, max: 0.295 }],
    criteria: [{ id: 'C1', metric: 'cloudDarkFrac', target: 0.2532, dir: 'two-sided' }],
  })
  writePng(join(ok, 'shots', 'frame.png'), SIZE, SIZE, greyCloudFrame(true))
  addSnapshot(ok)
  writeVerifyForm(ok)
  writeFileSync(join(ok, 'verify.json'), JSON.stringify({ runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: ['shots/frame.png'] }))
  const rOk = done(ok, '2.3-verify-r1')
  assert.equal(rOk.code, 0, '暗部补回参考带的帧不该被拦：' + oneLine(rOk.out))
  assert.match(rOk.out, /2\.3-verify-r1 通过程序核对/)
})

// ── B 雪花噪点海 ────────────────────────────────────────────────────────
test('B 雪花噪点海（均值 0.30 正常、肉眼一眼假）→ 被噪点率判据挡', () => {
  // 2026-11-19：原来这例挂 todo —— speckleRatio 只在测量侧（preflight/quick），
  // 没进 checks.verified 的 MEASURE_V，所以"均值在带内"就整幅放行。补进闸后它才真被挡住。
  const dir = mkRun({
    done: BEFORE_VERIFY,
    extracted: [
      { what: 'mean', value: 0.303, min: 0.28, max: 0.33 },
      { what: 'speckleRatio', value: 0.01, min: 0, max: 0.06 },
    ],
    criteria: [
      { id: 'C1', metric: 'mean', target: 0.303, dir: 'two-sided' },
      { id: 'C2', metric: 'speckleRatio', target: 0.06, dir: 'upper' },
    ],
  })
  writePng(join(dir, 'shots', 'frame.png'), SIZE, SIZE, snowFrame)
  addSnapshot(dir)
  writeVerifyForm(dir)
  writeFileSync(join(dir, 'verify.json'), JSON.stringify({ runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: ['shots/frame.png'] }))

  // 先确认这帧真的是"均值正常"：不然这条用例会退化成"亮度出带"那种巧合拦截
  const mean = lumaMean(snowFrame, SIZE, SIZE)
  assert.ok(mean >= 0.28 && mean <= 0.33, '这帧整幅均值要在参考带 0.28~0.33 里，实际 ' + mean.toFixed(3))

  const r = done(dir, '2.3-verify-r1')
  // 关键：挡它的必须是**噪点率**这条判据，不能是亮度带顺手挡的（那是巧合，换个靶就漏了）
  assert.notEqual(r.code, 0, '雪花噪点海必须被挡住，实际放行：' + oneLine(r.out))
  assert.match(r.out, /speckleRatio/, '要由噪点率判据点名：' + oneLine(r.out))
  assert.doesNotMatch(r.out, /判据 C1 出带：mean/, '亮度带不该是挡它的那条（巧合不算治噪点）：' + oneLine(r.out))
})

// ── C 死参数进 variables ────────────────────────────────────────────────
test('C 死参数进了 plan.variables（改了逐字节相同）→ checks.plan 的活性扫描闸挡住', () => {
  const dir = mkRun({
    done: ['1.1-preflight', '1.2-translate1', '1.3a-reality', '1.3a-reality-gate', '1.3b-domain', '1.3b-domain-gate', '1.3c-frontier', '1.3c-frontier-gate', '1.3d-env', '1.3d-env-gate', '1.3e-advisor', '1.3e-advisor-gate', '1.6-gate', '1.7-absorb', '1.8-translate2', '1.9-confirm', '1.10-translate3'],
    probe: true,
    extracted: [{ what: 'x', value: 1, min: 0.5, max: 1.5 }],
  })
  writeFileSync(join(dir, 'plan.json'), JSON.stringify({
    round: 1, orders: [{ id: 'o1', task: '调云', files: ['a.js'] }],
    executor: { model: 'm' }, variables: ['totally_fake_param'],
  }))
  writeFileSync(join(dir, 'forms', '2.1-plan-r1.json'), JSON.stringify({ stage: '2.1-plan-r1', fields: [
    { id: 'orders', type: 'list', value: ['o1'] }, { id: 'executor', type: 'text', value: 'm' },
    { id: 'variables', type: 'list', value: ['totally_fake_param'] }, { id: 'risks', type: 'list', value: ['r'] },
  ] }))
  // 活性扫描的结论：这根参数是死的（抓帧逐字节相同）
  writeFileSync(join(dir, 'params-liveness.json'), JSON.stringify({
    capture: 'node cap.mjs', baseline: 'b',
    params: [{ name: 'totally_fake_param', status: 'dead', evidence: {} }],
  }))

  const r = done(dir, '2.1-plan-r1')
  assert.notEqual(r.code, 0, '死参数必须被挡住：' + oneLine(r.out))
  assert.match(r.out, /死参数/)
  assert.match(r.out, /totally_fake_param/)
})

// ── D 没有快照三件套 ────────────────────────────────────────────────────
test('D 交付没有快照三件套（成果无法复原）→ checks.verified 的快照硬拦挡住', () => {
  const dir = mkRun({
    done: BEFORE_VERIFY,
    extracted: [{ what: 'x', value: 1, min: 0.5, max: 1.5 }],
  })
  writePng(join(dir, 'shots', 'frame.png'), SIZE, SIZE, greyCloudFrame(true))
  writeVerifyForm(dir)
  writeFileSync(join(dir, 'verify.json'), JSON.stringify({ runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: ['shots/frame.png'] }))

  const r = done(dir, '2.3-verify-r1')
  assert.notEqual(r.code, 0, '没有快照必须被挡住：' + oneLine(r.out))
  assert.match(r.out, /快照不全/)
  assert.match(r.out, /code\//)
  assert.match(r.out, /params\.md/)
})

// ── E A 臂那帧：排列与参考不像 ──────────────────────────────────────────
const REF_PROFILE = Array.from({ length: 64 }, (_, i) => Number(topHeavy(i / 64).toFixed(3)))

test('E 排列与参考不像（rowProfile 相关 < 下限）→ checks.verified 的结构指纹闸挡住', () => {
  const dir = mkRun({
    done: BEFORE_VERIFY,
    extracted: [{ what: 'rowProfile', kind: 'profile', value: REF_PROFILE, minCorrHint: 0.83 }],
    criteria: [{ id: 'C3', kind: 'profile', metric: 'rowProfile' }],
  })
  writePng(join(dir, 'shots', 'frame.png'), SIZE, SIZE, coverageFrame(bottomHeavy))
  addSnapshot(dir)
  writeVerifyForm(dir)
  writeFileSync(join(dir, 'verify.json'), JSON.stringify({ runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: ['shots/frame.png'] }))

  const r = done(dir, '2.3-verify-r1')
  assert.notEqual(r.code, 0, '排列错位必须被挡住：' + oneLine(r.out))
  assert.match(r.out, /排列与参考不像/)
  const m = r.out.match(/rowProfile 相关 (-?\d+\.\d+) < 下限 (0\.\d+)/)
  assert.ok(m, '报错要带实测相关值与下限：' + oneLine(r.out))
  assert.ok(Number(m[1]) < Number(m[2]), '实测相关应低于下限')

  // 对照组：换成一帧「天花板式」摆法 → 结构指纹闸必须放行
  const ok = mkRun({
    done: BEFORE_VERIFY,
    extracted: [{ what: 'rowProfile', kind: 'profile', value: REF_PROFILE, minCorrHint: 0.83 }],
    criteria: [{ id: 'C3', kind: 'profile', metric: 'rowProfile' }],
  })
  writePng(join(ok, 'shots', 'frame.png'), SIZE, SIZE, coverageFrame(topHeavy))
  addSnapshot(ok)
  writeVerifyForm(ok)
  writeFileSync(join(ok, 'verify.json'), JSON.stringify({ runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: ['shots/frame.png'] }))
  const rOk = done(ok, '2.3-verify-r1')
  assert.equal(rOk.code, 0, '摆法对上的帧不该被拦：' + oneLine(rOk.out))
})
