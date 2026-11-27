// test/doctor-refs.test.mjs —— doctor 的 D3：量具自检（node harness/doctor.mjs --refs <目录>）
//
// 守的事：r2 的 mask 长宽比 1.88 是量具 bug（把天空算成一块 40 万像素连通块），25 小时没人发现 ——
// 量具坏了比判据坏了更隐蔽。所以 D3 要能自己发现四类"数值上不可能对"的项：
//   NaN/Infinity · 负值但语义应为正 · 该是 0~1 却量出 >1 · 与同批其它帧差 10 倍以上
// 另外单独守一条：量法给 null（"这帧没有可量的对象"）不许被 Number(null)===0 变成"完美地等于 0"。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DOCTOR = join(ROOT, 'harness', 'doctor.mjs')
const { measureRefFrames, refFrameSuspects, measureRegistry, measureArity, TWO_FRAME_METRICS } = await import('../harness/doctor.mjs')

const tmp = (tag) => mkdtempSync(join(tmpdir(), 'sl-doctor-refs-' + tag + '-'))
const doctorCli = (args) => spawnSync(process.execPath, [DOCTOR, ...args], { encoding: 'utf8', cwd: ROOT, timeout: 300000 })

// ── 合成 PNG（8bit RGB、无隔行；ref-probe 的解码器认这个） ──
function writePng(file, w, h, pixel) {
  mkdirSync(join(file, '..'), { recursive: true })
  const raw = Buffer.alloc(h * (1 + w * 3))
  let p = 0
  for (let y = 0; y < h; y += 1) {
    raw[p] = 0; p += 1
    for (let x = 0; x < w; x += 1) {
      const [r, g, b] = pixel(x, y)
      raw[p] = r & 255; raw[p + 1] = g & 255; raw[p + 2] = b & 255; p += 3
    }
  }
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
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]))
  return file
}

/** 三张「同质」参考帧：一团亮云 + 暗背景，只有极小的亮度差（模拟序列里的正常帧间波动）。 */
function refSet(tag, n = 3) {
  const dir = tmp(tag)
  const cloud = (salt) => (x, y) => {
    const cx = 48 + salt, cy = 46
    const d = Math.hypot(x - cx, y - cy) / 40
    const v = Math.max(0, 1 - d) * (0.88 - salt * 0.01)
    const g = Math.round(38 + 180 * v)
    return [g, g, Math.min(255, g + 5)]
  }
  const files = []
  for (let i = 0; i < n; i += 1) files.push(writePng(join(dir, 'ref' + (i + 1) + '.png'), 96, 96, cloud(i)))
  return { dir, files }
}

// ── ① 量法表与 pipeline 的 MEASURE_V 同源：pipeline 有的量法，自检表一个都不能漏 ──
test('① 自检量法表覆盖 pipeline 的全部量法（新量法必须同步进来）', async () => {
  const arity = measureArity(ROOT)
  const reg = await measureRegistry(ROOT)
  assert.ok(arity.size >= 20, '应从 pipeline 解析出 20+ 个量法，实际 ' + arity.size)
  const uncovered = [...arity.keys()].filter((k) => typeof reg[k] !== 'function').sort()
  assert.deepEqual(uncovered, [], 'pipeline 有这些量法但自检表里没有：' + uncovered.join(' '))
  for (const m of TWO_FRAME_METRICS) assert.equal(arity.get(m) && arity.get(m).frames, 2, m + ' 应被识别为两帧量法')
})

// ── ② 对真帧跑一遍：行数/归属对，且同质帧不该被误报成"离群" ──
test('② 三张同质参考帧：量法都出数，没有 NaN/负值/>1/离群（不该报的不许报）', async () => {
  const { files } = refSet('clean', 3)
  const reg = await measureRegistry(ROOT)
  const rows = await measureRefFrames(files, reg)
  const singleCount = Object.keys(reg).length - TWO_FRAME_METRICS.size
  assert.equal(rows.filter((r) => !TWO_FRAME_METRICS.has(r.metric)).length, singleCount * 3, '单帧量法：每张帧各一行')
  // 两帧量法只从第二张帧起算（需要"前一帧"）
  const deltas = rows.filter((r) => r.metric === 'frameDeltaFrac')
  assert.equal(deltas.length, 2, '两帧量法只给 frames[1..] 算，实际 ' + deltas.length)
  assert.ok(deltas.every((r) => r.file === files[1] || r.file === files[2]), '两帧量法归属到后一张帧')

  const suspects = refFrameSuspects(rows)
  const bad = suspects.filter((s) => ['值不是有限数', '负值', '0~1', '倍'].some((k) => String(s.why).includes(k)))
  assert.deepEqual(bad, [], '同质参考帧不该有 NaN/负值/越界/离群：' + JSON.stringify(bad))
  const nulls = suspects.filter((s) => String(s.value) === 'null')
  assert.ok(nulls.every((s) => s.metric === 'horizonSagPx'), '合成帧没有地平线 → 只有 horizonSagPx 该报 null：' + JSON.stringify(nulls))
})

// ── ③ 量法返回 null 不许当 0 用（最会骗人的一步） ──
test('③ 量法给 null → 报「量法返回 null」而不是静默变成 0', async () => {
  const { files } = refSet('nullish', 2)
  const rows = await measureRefFrames(files.slice(0, 1), { horizonSagPx: () => null })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].nullish, true, 'null 要单独标记（不是 value:0）')
  assert.ok(Number.isNaN(rows[0].value), 'null 不许被 Number() 变成 0')
  const s = refFrameSuspects(rows)
  assert.equal(s.length, 1)
  assert.match(s[0].why, /量法返回 null/)
  assert.ok(!JSON.stringify(s).includes('"value":0'), '不许出现"垂度 0"这种假数据')
})

// ── ④ 四类可疑项都要能抓出来（注入假量法，不依赖真实现） ──
test('④ 注入假量法：NaN / 负值 / 量出 >1 / 抛错 都要各报一条', () => {
  const files = ['/x/a.png', '/x/b.png']
  const rows = [
    { file: files[0], metric: 'subjectFrac', value: -0.3 },
    { file: files[1], metric: 'subjectFrac', value: 0.42 },
    { file: files[0], metric: 'brightFrac', value: 1.5 },
    { file: files[1], metric: 'brightFrac', value: 0.02 },
    { file: files[0], metric: 'mean', value: NaN },
    { file: files[1], metric: 'mean', value: 0.4 },
    { file: files[0], metric: 'p99', error: 'boom' },
    { file: files[1], metric: 'p99', value: 0.8 },
  ]
  const s = refFrameSuspects(rows)
  const by = (m) => s.filter((x) => x.metric === m)
  assert.equal(by('subjectFrac').length, 1, '负值要报（语义应为正）')
  assert.match(by('subjectFrac')[0].why, /负值/)
  assert.equal(by('brightFrac').length, 1, '占比量出 >1 要报')
  assert.match(by('brightFrac')[0].why, /0~1/)
  assert.equal(by('mean').length, 1, 'NaN 要报')
  assert.match(by('mean')[0].why, /不是有限数/)
  assert.equal(by('p99').length, 1, '量法抛错要报')
  assert.match(by('p99')[0].why, /抛错：boom/)
})

test('④b 同批差 10 倍：两张帧只报一行（报大的那个），三张帧报离群那个', () => {
  const two = [
    { file: '/x/a.png', metric: 'foamShare', value: 0.0005 },
    { file: '/x/b.png', metric: 'foamShare', value: 0.0076 },
  ]
  const s2 = refFrameSuspects(two)
  assert.equal(s2.length, 1, '两帧时只报一行（同一处口径问题别刷两条）：' + JSON.stringify(s2))
  assert.ok(s2[0].file.endsWith('b.png'), '报大的那一帧：' + s2[0].file)
  assert.match(s2[0].why, /倍/)

  const three = [
    { file: '/x/a.png', metric: 'foamShare', value: 0.001 },
    { file: '/x/b.png', metric: 'foamShare', value: 0.02 },
    { file: '/x/c.png', metric: 'foamShare', value: 0.021 },
  ]
  const s3 = refFrameSuspects(three)
  assert.equal(s3.length, 1, '三帧时只报真正离群的那一帧：' + JSON.stringify(s3))
  assert.ok(s3[0].file.endsWith('a.png'), '离群的是 a.png：' + s3[0].file)

  // 差不到 10 倍不许报
  assert.deepEqual(refFrameSuspects([
    { file: '/x/a.png', metric: 'foamShare', value: 0.010 },
    { file: '/x/b.png', metric: 'foamShare', value: 0.030 },
  ]), [], '差 3 倍属正常波动，不许报')
  // 两个都贴着 0 时倍数没意义，也不许报
  assert.deepEqual(refFrameSuspects([
    { file: '/x/a.png', metric: 'foamShare', value: 0 },
    { file: '/x/b.png', metric: 'foamShare', value: 0.0002 },
  ]), [], '贴着 0 的量级不比倍数')
})

test('④d 一边是 0 时不说"Infinity 倍"；同一个值在多张帧上只报第一条', () => {
  const split = [
    { file: '/x/a.png', metric: 'cloudBrightFrac', value: 0 },
    { file: '/x/b.png', metric: 'cloudBrightFrac', value: 0 },
    { file: '/x/c.png', metric: 'cloudBrightFrac', value: 0.5 },
  ]
  const s = refFrameSuspects(split)
  assert.ok(s.length <= 2, '分裂只报「0」和「0.5」两类：' + JSON.stringify(s))
  assert.ok(!JSON.stringify(s).includes('Infinity'), '不许把除零写成 Infinity 倍：' + JSON.stringify(s))
  assert.match(s.map((x) => x.why).join(' | '), /差到量级上/)
  const two = refFrameSuspects([
    { file: '/x/a.png', metric: 'foamShare', value: 0 },
    { file: '/x/b.png', metric: 'foamShare', value: 0.4 },
  ])
  assert.equal(two.length, 1)
  assert.ok(!JSON.stringify(two).includes('Infinity'), '两帧版也不许写 Infinity：' + JSON.stringify(two))
  assert.match(two[0].why, /差到量级上/)
})

test('④c 帧间差异量法只有 1 张帧 → 明确说"需要 ≥2 张"，不许静默跳过', async () => {
  const { files } = refSet('oneframe', 1)
  const rows = await measureRefFrames([files[0]], { frameDeltaFrac: () => 0.1, frameDeltaMean: () => 0.1 })
  assert.equal(rows.length, 2)
  assert.ok(rows.every((r) => String(r.na || '').includes('≥2')))
  const s = refFrameSuspects(rows)
  assert.equal(s.length, 2)
  assert.ok(s.every((x) => String(x.why).includes('≥2 张帧')), JSON.stringify(s))
})

// ── ⑤ CLI：--refs 才跑；正常参考退出码 0（可疑项只 WARN，不判红） ──
test('⑤ CLI --refs：正常参考帧 exit 0、有逐条结论；不给 --refs 时这条整条不出现', () => {
  const { dir } = refSet('cli', 3)
  const r = doctorCli(['--refs', dir])
  assert.equal(r.error, undefined, 'doctor 起不来：' + String(r.error))
  assert.equal(r.status, 0, '量具可疑项只 WARN，不许把 doctor 判红：\n' + r.stdout + r.stderr)
  const lines = String(r.stdout).split(/\r?\n/).filter(Boolean)
  assert.ok(lines.some((l) => l.includes('参考帧量具自检')), '要有「参考帧量具自检」这一行：\n' + r.stdout)
  assert.ok(lines.some((l) => l.includes('3 张')), '汇总行要写清跑了几张帧：\n' + r.stdout)
  assert.ok(!lines.some((l) => l.startsWith('[FAIL] 参考帧')), '量具自检不该出 FAIL：\n' + r.stdout)

  const plain = doctorCli([])
  assert.ok(!String(plain.stdout).includes('参考帧量具自检'), '没有 --refs 时必须跳过这条（静态检查仍是那七条）')
})

test('⑤b CLI --refs 指到不存在的目录 / 空目录：WARN 且说清，不抛栈', () => {
  const dir = tmp('nodir')
  const r1 = doctorCli(['--refs', join(dir, 'nope')])
  assert.equal(r1.status, 0)
  assert.ok(String(r1.stdout).includes('目录不存在'), '要说清目录不存在：\n' + r1.stdout)

  const empty = join(dir, 'empty')
  mkdirSync(empty, { recursive: true })
  const r2 = doctorCli(['--refs', empty])
  assert.equal(r2.status, 0)
  assert.ok(String(r2.stdout).includes('没有 PNG'), '要说清目录里没有 PNG：\n' + r2.stdout)
  assert.ok(!/at\s+\S+\s+\(/.test(String(r2.stderr)), '不许抛栈')
})
