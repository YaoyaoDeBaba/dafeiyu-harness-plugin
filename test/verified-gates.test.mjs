// 2.3 验收闸的三道新增判据（2026-11-19）
//
// 来由：这一轮把「判据摆设」的老洞往下挖了一层。0.46.0 只挡了「没有量法」，
// 但有量法、没带子的时候，量测循环会 `continue` 静默跳过 —— 判据照样算通过。
// 顺带发现的第二处：方向语义写反了（lower 判 v<=hi、upper 判 v>=lo），
// 于是「垂度 ≤ 1px」这种上限型判据只要实测 ≥ 下限就绿，永远绿。
// 还有第三处：B 臂曾以 0.001 的余量过 C2/C3，边缘通过被当成合格。
//
// 这些用例都直接调 checks.verified(dir)（不起子进程），
// 因为它们的判据本来就是「读一份 run 目录、返回问题清单」。
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { checks } from '../harness/pipeline.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const ICON = join(ROOT, 'icon.png')

/** 合成一张有梯度 + 噪声的 PNG（纯色会被崩坏自检先挡掉，测不到我们要测的那条） */
function synthPng(path, w = 96, h = 96, pixel) {
  const raw = []
  for (let y = 0; y < h; y += 1) {
    raw.push(0)
    for (let x = 0; x < w; x += 1) {
      if (pixel) { const [r, g, b] = pixel(x, y); raw.push(r, g, b); continue }
      const n = ((x * 7 + y * 13) % 17) / 17
      const v = Math.round(40 + 150 * (x / w) * (y / h) + 20 * n)
      raw.push(v, v, Math.min(255, v + 12))
    }
  }
  const idat = deflateSync(Buffer.from(raw))
  const table = (() => {
    const t = new Int32Array(256)
    for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c }
    return t
  })()
  const crc32 = (buf) => { let c = -1; for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8); return c ^ -1 }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0)
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  writeFileSync(path, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]))
  return path
}

/** 整幅统一灰 + 每像素 ±2 抖动：前景占比 ≈ 0，当"空画面"用，且不会触发崩坏自检的纯色块 */
function blankPng(path, w = 96, h = 96) {
  return synthPng(path, w, h, (x, y) => {
    const v = 128 + (((x * 7 + y * 13) % 5) - 2)
    return [v, v, v]
  })
}

/** 造一个"只差验收"的 run：上游节点全 done、快照齐、给定判据与实测带 */
function gateRun({ criteria = [], extracted = [], verify = {}, shot = 'grad' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-gates-'))
  for (const d of ['stages', 'rounds/r1/snapshot/code', 'forms']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n')
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'low', maxRounds: 1, useCritic: false, resupply: false, probe: false }))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ findings: [], extracted }))
  writeFileSync(join(dir, 'intent.json'), JSON.stringify({ restate: 'r', confirmed: true, anchors: [{ kind: 'image', ref: 'x', why: 'x' }], criteria }))
  writeFileSync(join(dir, 'rounds/01.json'), JSON.stringify({ changes: ['x'], shot: 'a.png' }))
  writeFileSync(join(dir, 'rounds/r1/snapshot/scene-params.json'), '{}')
  writeFileSync(join(dir, 'rounds/r1/snapshot/params.md'), '# s\n')
  writeFileSync(join(dir, 'rounds/r1/snapshot/code/a.js'), '//\n')
  const png = join(dir, 'shot.png')
  // blank = 整幅统一灰 + 每像素 ±2 抖动：掩膜占比 0（当"空画面"），但又不是纯色块
  // （纯色会先被崩坏自检挡掉，测不到上屏自检这条）
  if (shot === 'blank') blankPng(png)
  else synthPng(png)
  writeFileSync(join(dir, 'verify.json'), JSON.stringify(Object.assign({ runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: [png] }, verify)))
  for (const id of ['1.1-preflight', '1.2-translate1', '1.6-gate', '1.7-absorb', '1.8-translate2', '1.9-confirm', '1.10-translate3', '2.1-plan-r1', '2.2-exec-r1']) {
    writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done' }))
  }
  writeFileSync(join(dir, 'forms', '2.3-verify-r1.json'), JSON.stringify({ stage: '2.3-verify-r1', fields: [
    { id: 'runsEvidence', type: 'text', value: 'ok' }, { id: 'visibleEvidence', type: 'text', value: 'ok' },
    { id: 'caveat', type: 'list', value: ['无'] }, { id: 'notVerified', type: 'list', value: ['无'] },
  ] }))
  return dir
}

test('⑲ 有量法、没带子 → 2.3 不许通过（静默跳过的洞）', () => {
  const dir = gateRun({ criteria: [{ id: 'C4', metric: 'mean', target: 0.3, dir: 'two-sided' }], extracted: [] })
  const list = checks.verified(dir)
  assert.ok(list.some((s) => /没有参考带/.test(s)), '应点名缺参考带：' + list.join(' | '))
})

test('⑳ 上限型判据（越小越好）实测大于上限 → 出带被拦', () => {
  // 修反之前：upper 判的是 v >= lo，实测再大也"通过"
  const dir = gateRun({ criteria: [{ id: 'C2', metric: 'p95', target: 0.2, dir: 'upper' }], extracted: [{ what: 'p95', min: 0, max: 0.05 }] })
  const list = checks.verified(dir)
  assert.ok(list.some((s) => /出带/.test(s) && /方向 upper/.test(s)), '应报出带：' + list.join(' | '))
})

test('㉑ 下限型判据（越大越好）实测低于下限 → 出带被拦', () => {
  const dir = gateRun({ criteria: [{ id: 'C1', metric: 'p95', target: 0.9, dir: 'lower' }], extracted: [{ what: 'p95', min: 0.8, max: 1.0 }] })
  const list = checks.verified(dir)
  assert.ok(list.some((s) => /出带/.test(s) && /方向 lower/.test(s)), '应报出带：' + list.join(' | '))
})

test('㉒ 边缘通过（余量 < 5% 带宽）不许当合格', () => {
  // 实测 p95 贴着上限：B 臂就是这么以 0.001 的余量过 C2/C3 的
  // 合成帧的 mean 实测 0.3432；带设成 [0, 0.3482] → 余量 0.005/0.1741 ≈ 2.9% < 5%
  const dir = gateRun({ criteria: [{ id: 'C5', metric: 'mean', target: 0.3482, dir: 'upper' }], extracted: [{ what: 'mean', min: 0, max: 0.3482 }] })
  const list = checks.verified(dir)
  assert.ok(list.some((s) => /边缘通过/.test(s)), '应点名边缘通过：' + list.join(' | '))
})

test('㉒b 上限型贴下限（越好）不算边缘；贴上限才算', () => {
  // 2026-11-20 真机：brightFrac=0.0004、带 [0,0.02] 是最优解，却被旧公式判成"余量 4% 边缘通过"
  const good = gateRun({ criteria: [{ id: 'C4', metric: 'p95', target: 0.02, dir: 'upper' }], extracted: [{ what: 'p95', min: 0, max: 0.02 }] })
  const goodList = checks.verified(good)
  assert.ok(!goodList.some((s) => /边缘通过/.test(s)), '贴下限不该判边缘：' + goodList.join(' | '))

  // 贴住上限才危险：实测 0.0195 / 带 [0, 0.02]
  const edge = gateRun({ criteria: [{ id: 'C4', metric: 'mean', target: 0.02, dir: 'upper' }], extracted: [{ what: 'mean', min: 0, max: 0.0196 }] })
  const edgeList = checks.verified(edge)
  assert.ok(edgeList.some((s) => /边缘通过/.test(s)) || edgeList.some((s) => /出带/.test(s)), '贴上限要提醒：' + edgeList.join(' | '))
})

test('㉓ 上屏自检：空画面被拦；写 lookAlive:true 才算显式放行', () => {
  const blocked = checks.verified(gateRun({ shot: 'blank' }))
  assert.ok(blocked.some((s) => /上屏自检不过/.test(s)), '空画面应被拦：' + blocked.join(' | '))
  const passed = checks.verified(gateRun({ shot: 'blank', verify: { lookAlive: true } }))
  assert.ok(!passed.some((s) => /上屏自检不过/.test(s)), '显式 lookAlive 后不该再拦：' + passed.join(' | '))
})

test('㉔ 参数型判据没有量法 → 没法量（不许靠"不需要带子"免检）', () => {
  const dir = gateRun({ criteria: [{ id: 'C1', metric: 'planetRadiusM', target: 25000, dir: 'lower' }], extracted: [{ what: 'planetRadiusM', min: 25000, max: 40000 }] })
  const list = checks.verified(dir)
  assert.ok(list.some((s) => /没法量/.test(s)), '应报没法量：' + list.join(' | '))
})

test('㉕ 合并后整体误差上升 → 2.4m 拦（拆分不许白拆）', () => {
  const dir = gateRun()
  writeFileSync(join(dir, 'merge.json'), JSON.stringify({
    chosen: 'B', why: '看起来更好看所以选它', evidence: ['x'],
    chosenErr: 0.5, tickets: [{ id: 't1', err: 0.4 }, { id: 't2', err: 0.42 }],
  }))
  const bad = checks.mergedTickets(dir)
  assert.ok(bad.some((s) => /合并后整体误差上升/.test(s)), '应拦：' + bad.join(' | '))

  writeFileSync(join(dir, 'merge.json'), JSON.stringify({
    chosen: 'B', why: '看起来更好看所以选它', evidence: ['x'],
    chosenErr: 0.39, tickets: [{ id: 't1', err: 0.4 }, { id: 't2', err: 0.42 }],
  }))
  assert.deepEqual(checks.mergedTickets(dir), [], '没上升就该放行')
})

test('㉔ 量测抛错的判据要当场点名（不许静默跳过）', () => {
  // 判据有量法、有带子，但**量测本身炸了**（这里用"帧其实不是 PNG"来触发）：
  // 以前是 continue 静默跳过，等于这条判据不存在。
  // （另一支「量测结果不是数」——Number.isFinite 为假——现有内置量法在合法 PNG 上不会产生 NaN，
  //   所以只能在代码里保证分支在；这里记一笔，免得有人以为漏测了。）
  const dir = gateRun({
    criteria: [{ id: 'C9', metric: 'mean', target: 0.5, dir: 'two-sided' }],
    extracted: [{ what: 'mean', min: 0, max: 1 }],
  })
  writeFileSync(join(dir, 'shot.png'), 'this is not a png')
  const out = checks.verified(dir)
  assert.ok(out.some((s) => /量测抛错/.test(s)), '抛错要报出来：' + out.join('｜'))
})

test('㉖ 1.10 定稿判据：连指标名都没有、也没写量法的，必须在定稿就被挡', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-intent-'))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ findings: [], extracted: [] }))
  writeFileSync(join(dir, 'intent.json'), JSON.stringify({
    restate: 'r', confirmed: true,
    anchors: [{ kind: 'image', ref: 'x', why: 'y' }],
    // 既没 metric（不知道量什么）、也没 userWords/howMeasured（不知道该怎么量）
    criteria: [{ id: 'C1', target: 0.5, dir: 'two-sided' }],
  }))
  const out = checks.intent(dir)
  assert.ok(out.some((s) => /没 metric、也没 userWords/.test(s)), '定稿判据必须交代量法：' + out.join('｜'))
})

test('㉗ 动态目标：两帧不同 → frameDeltaFrac 有值；两帧相同 → 0；只有一帧 → 明确报错', () => {
  // 造两张帧：a 是渐变，b 在右半边有亮块（"动了"）；c 与 a 完全相同（"没动"）
  const dir = mkdtempSync(join(tmpdir(), 'sl-motion-'))
  mkdirSync(join(dir, 'shots'), { recursive: true })
  synthPng(join(dir, 'shots', 'a.png'), 96, 96)
  synthPng(join(dir, 'shots', 'b.png'), 96, 96, (x, y) => {
    const v = x > 48 ? 220 : Math.round(40 + 150 * (x / 96) * (y / 96))
    return [v, v, Math.min(255, v + 12)]
  })
  synthPng(join(dir, 'shots', 'c.png'), 96, 96)
  const mk = (shots) => {
    const d = mkdtempSync(join(tmpdir(), 'sl-motion-run-'))
    for (const sub of ['stages', 'rounds/r1/snapshot/code', 'forms', 'shots']) mkdirSync(join(d, sub), { recursive: true })
    writeFileSync(join(d, 'requirement.md'), '# 需求\n')
    writeFileSync(join(d, 'budget.json'), JSON.stringify({ research: 'low', maxRounds: 1, useCritic: false, resupply: false, probe: false }))
    writeFileSync(join(d, 'research.json'), JSON.stringify({ findings: [], extracted: [{ what: 'frameDeltaFrac', min: 0.01, max: 1 }] }))
    writeFileSync(join(d, 'intent.json'), JSON.stringify({ restate: 'r', confirmed: true, anchors: [{ kind: 'image', ref: 'x', why: 'y' }], criteria: [{ id: 'C9', metric: 'frameDeltaFrac', target: 0.01, dir: 'lower' }] }))
    writeFileSync(join(d, 'rounds/01.json'), JSON.stringify({ changes: ['x'], shot: 'a.png' }))
    writeFileSync(join(d, 'rounds/r1/snapshot/scene-params.json'), '{}')
    writeFileSync(join(d, 'rounds/r1/snapshot/params.md'), '# s\n')
    writeFileSync(join(d, 'rounds/r1/snapshot/code/a.js'), '//\n')
    for (const id of ['1.1-preflight', '1.2-translate1', '1.6-gate', '1.7-absorb', '1.8-translate2', '1.9-confirm', '1.10-translate3', '2.1-plan-r1', '2.2-exec-r1']) {
      writeFileSync(join(d, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done' }))
    }
    writeFileSync(join(d, 'verify.json'), JSON.stringify({ runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: shots.map((s) => join(dir, 'shots', s)) }))
    return d
  }

  const moved = checks.verified(mk(['a.png', 'b.png']))
  assert.ok(!moved.some((s) => /出带|量测抛错/.test(s)), '两帧不同应当能过：' + moved.join('｜'))

  const still = mk(['a.png', 'c.png'])
  const r2 = checks.verified(still)
  assert.ok(r2.some((s) => /出带/.test(s)), '两帧一样应当判"没在动"：' + r2.join('｜'))

  const one = mk(['a.png'])
  const r3 = checks.verified(one)
  assert.ok(r3.some((s) => /量测抛错/.test(s) && /至少 2 张帧/.test(s)), '只有一帧要明确报错：' + r3.join('｜'))
})

test('㉘ 判据可以指定用哪几张帧 + 多帧取中位（多帧/动态目标必需）', () => {
  // 三张帧：f0/f1 正常亮度，f2 是"某一时刻刚好过曝"的离群帧。
  // ① 指定 frames:[2] → 必须量到离群帧（出带）；② frames:[0,1,2] + median → 离群被挡掉（通过）。
  const dir = mkdtempSync(join(tmpdir(), 'sl-frames-'))
  mkdirSync(join(dir, 'shots'), { recursive: true })
  synthPng(join(dir, 'shots', 'f0.png'), 96, 96)
  synthPng(join(dir, 'shots', 'f1.png'), 96, 96)
  synthPng(join(dir, 'shots', 'f2.png'), 96, 96, () => [250, 250, 250])
  const mk = (criteria, extracted) => {
    const d = mkdtempSync(join(tmpdir(), 'sl-frames-run-'))
    for (const sub of ['stages', 'rounds/r1/snapshot/code', 'forms', 'shots']) mkdirSync(join(d, sub), { recursive: true })
    writeFileSync(join(d, 'requirement.md'), '# r\n')
    writeFileSync(join(d, 'budget.json'), JSON.stringify({ research: 'low', maxRounds: 1, useCritic: false, resupply: false, probe: false }))
    writeFileSync(join(d, 'research.json'), JSON.stringify({ findings: [], extracted }))
    writeFileSync(join(d, 'intent.json'), JSON.stringify({ restate: 'r', confirmed: true, anchors: [{ kind: 'image', ref: 'x', why: 'y' }], criteria }))
    writeFileSync(join(d, 'rounds/01.json'), JSON.stringify({ changes: ['x'], shot: 'f0.png' }))
    writeFileSync(join(d, 'rounds/r1/snapshot/scene-params.json'), '{}')
    writeFileSync(join(d, 'rounds/r1/snapshot/params.md'), '# s\n')
    writeFileSync(join(d, 'rounds/r1/snapshot/code/a.js'), '//\n')
    for (const id of ['1.1-preflight', '1.2-translate1', '1.6-gate', '1.7-absorb', '1.8-translate2', '1.9-confirm', '1.10-translate3', '2.1-plan-r1', '2.2-exec-r1']) {
      writeFileSync(join(d, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done' }))
    }
    // 把三张帧复制进去（绝对路径由 verify 记录，便于测试直接引用）
    const shots = ['f0', 'f1', 'f2'].map((n) => {
      const p = join(d, 'shots', n + '.png')
      writeFileSync(p, readFileSync(join(dir, 'shots', n + '.png')))
      return p
    })
    writeFileSync(join(d, 'verify.json'), JSON.stringify({ runs: true, visible: true, shots }))
    return d
  }
  const band = [{ what: 'mean', min: 0.05, max: 0.75 }]

  const onlyOutlier = mk([{ id: 'C9', metric: 'mean', target: 0.5, dir: 'two-sided', frames: [2], howMeasured: '第 3 张' }], band)
  const r1 = checks.verified(onlyOutlier)
  assert.ok(r1.some((s) => /出带：mean/.test(s)), '指定 frames:[2] 必须量到离群帧：' + r1.join('｜'))

  const med = mk([{ id: 'C9', metric: 'mean', target: 0.5, dir: 'two-sided', frames: [0, 1, 2], aggregate: 'median', howMeasured: '三帧中位' }], band)
  const r2 = checks.verified(med)
  assert.ok(!r2.some((s) => /出带：mean/.test(s)), '三帧中位应当挡掉离群帧：' + r2.join('｜'))

  const badIdx = mk([{ id: 'C9', metric: 'mean', target: 0.5, dir: 'two-sided', frames: [9], howMeasured: '不存在的帧' }], band)
  const r3 = checks.verified(badIdx)
  assert.ok(r3.some((s) => /指定的帧不存在/.test(s)), '越界 frames 要明确报错：' + r3.join('｜'))
})
