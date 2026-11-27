// 崩坏自检的每个阈值键都要有回归（2026-11-20）
//
// 来由：doctor 一查发现 RULES 里 7 个阈值**没有任何测试按名字引用**——改坏了没人会红。
// 这里对每个键做**行为级**验证：临时改阈值 → 同一张图结论必须跟着翻，改完再恢复。
// 防的是"阈值写死等于没有"和"键拼错了静默失效"。
import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crashCheck, RULES } from '../harness/crash-check.mjs'

function crc32(buf) {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c }
  let c = -1
  for (const b of buf) c = t[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}
function png(w, h, pix) {
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y += 1) {
    raw[y * (w * 3 + 1)] = 0
    for (let x = 0; x < w; x += 1) {
      const [r, g, b] = pix(x, y)
      const o = y * (w * 3 + 1) + 1 + x * 3
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td))
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

const dir = mkdtempSync(join(tmpdir(), 'sl-rules-'))
let n = 0
function shot(pix, w = 64, h = 64) {
  const p = join(dir, 'f' + (n += 1) + '.png')
  writeFileSync(p, png(w, h, pix))
  return p
}
/** 临时改一条 RULES，跑完恢复 */
function withRule(key, value, fn) {
  const old = RULES[key]
  RULES[key] = value
  try { return fn() } finally { RULES[key] = old }
}

const hash = (x, y, k) => ((x * 73856093) ^ (y * 19349663) ^ (k * 83492791)) >>> 0
const noisy = (x, y) => [60 + (hash(x, y, 1) % 120), 70 + (hash(x, y, 2) % 120), 90 + (hash(x, y, 3) % 120)]

test('RULES.flatVarMax：纯色块判崩、把阈值压到负数就不判', () => {
  const p = shot(() => [90, 120, 200])
  assert.equal(crashCheck(p).flatBlock, true, '纯色填充必须判纯色大块')
  assert.equal(withRule('flatVarMax', -1, () => crashCheck(p).flatBlock), false, '阈值压到不可能达到 → 不再判')
})

test('RULES.flatAreaMin：面积下限真的在生效', () => {
  const p = shot(() => [90, 120, 200])
  assert.equal(withRule('flatAreaMin', 2, () => crashCheck(p).flatBlock), false, '面积下限 >1 就永远不可能命中')
})

test('RULES.flatSatMin：灰色纯块不算崩（这条防的是"天空不算崩"）', () => {
  const gray = shot(() => [128, 128, 128])
  assert.equal(crashCheck(gray).flatBlock, false, '低饱和灰块默认不判崩')
  // 判定是 sat > flatSatMin（严格大于），所以灰块（sat=0）要降到负数才算命中
  assert.equal(withRule('flatSatMin', -0.1, () => crashCheck(gray).flatBlock), true, '把饱和度下限降到负数 → 灰块也算')
})

test('RULES.flatRangeMax：平滑渐变不算填充，跨度阈值一放开就算', () => {
  const grad = shot((x, y) => { const t = y / 63; return [Math.round(20 + 40 * t), Math.round(60 + 60 * t), Math.round(110 + 90 * t)] })
  assert.equal(crashCheck(grad).flatBlock, false, '平滑渐变不该判纯色填充')
  assert.equal(withRule('flatRangeMax', 10, () => crashCheck(grad).flatBlock), true, '跨度阈值放到 10 → 渐变也算"平"')
})

test('RULES.blackMean / whiteMean / whiteVarMax：全黑全白的判定跟着阈值走', () => {
  const black = shot(() => [0, 0, 0])
  assert.equal(crashCheck(black).black, true)
  assert.equal(withRule('blackMean', -1, () => crashCheck(black).black), false, '黑阈值压到 -1 → 不再判全黑')

  const white = shot(() => [255, 255, 255])
  assert.equal(crashCheck(white).white, true)
  assert.equal(withRule('whiteMean', 2, () => crashCheck(white).white), false, '白阈值抬到 2 → 不再判全白')
  assert.equal(withRule('whiteVarMax', -1, () => crashCheck(white).white), false, '方差上限压到 -1 → 不再判全白')
})

test('RULES.magentaRatioMax：洋红占比阈值可翻转结论', () => {
  // 100 个像素里 1 个洋红 = 1%，远高于默认 0.1%
  const p = shot((x, y) => (x === 0 && y === 0 ? [255, 0, 255] : noisy(x, y)), 10, 10)
  assert.equal(crashCheck(p).magentaHit, true, '1% 洋红必须命中（默认阈值 0.1%）')
  assert.equal(withRule('magentaRatioMax', 0.5, () => crashCheck(p).magentaHit), false, '把阈值放到 50% → 不再命中')
})

test('RULES.block：块边长是正数，改了不崩', () => {
  assert.ok(Number.isFinite(RULES.block) && RULES.block > 0)
  const p = shot(noisy)
  const r = withRule('block', 16, () => crashCheck(p))
  assert.equal(typeof r.fail, 'boolean', '改块边长不该把量测搞崩')
})
