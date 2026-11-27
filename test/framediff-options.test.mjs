// framediff-options.test.mjs —— frameDiff v2 吸收件（ignore / blur / rgb / 尺寸补边）
//
// 为什么有它：这四条是从 kulovema2012/verifier-loop 的 pixel_diff.py（MIT）吸收进来的，
// 我们原来只有"亮度逐像素差"。**默认行为必须与 v1 逐字节一致**，所以每条都要两头验：
// ① 开了之后确实生效 ② 不开的时候确实没变（不然"吸收"就成了偷改口径）。
// 纪律：新增断言必须验"故意弄坏能红"——每个开关都配一条"关掉时结果是另一个值"。
import test from 'node:test'
import assert from 'node:assert/strict'
import { frameDiff } from '../harness/composition.mjs'

/** 直接造 decodePng 形状的图，不落 PNG 文件（frameDiff 只认 {width,height,channels,data}） */
function makeImg(w, h, fn) {
  const data = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const [r, g, b] = fn(x, y)
      const p = (y * w + x) * 3
      data[p] = r; data[p + 1] = g; data[p + 2] = b
    }
  }
  return { width: w, height: h, channels: 3, data }
}

const solid = (w, h, rgb) => makeImg(w, h, () => rgb)
// 确定性伪随机（用例要可重复，不许 Math.random）
const rand = (x, y, salt) => (((x * 73856093) ^ (y * 19349663) ^ (salt * 83492791)) >>> 0) % 1000 / 1000

test('① 默认行为与 v1 一致：同帧 → 全 0，counted = 全画面', () => {
  const a = solid(64, 48, [120, 130, 140])
  const d = frameDiff(a, a)
  assert.equal(d.frac, 0)
  assert.equal(d.meanAbsDiff, 0)
  assert.equal(d.counted, 64 * 48)
  assert.equal(d.ignored, 0)
  assert.equal(d.padded, 0)
})

test('② 尺寸不同 → 默认仍抛错（v1 口径：那是量法问题，不许静默）', () => {
  const a = solid(32, 32, [10, 10, 10])
  const b = solid(40, 32, [10, 10, 10])
  assert.throws(() => frameDiff(a, b), /尺寸不同/)
})

test('③ sizeMismatch=pad：不抛，补边算"全不同"，counted 按更大画布', () => {
  const a = solid(32, 32, [10, 10, 10])
  const b = solid(40, 32, [10, 10, 10])
  const d = frameDiff(a, b, 0.02, { sizeMismatch: 'pad' })
  assert.equal(d.counted, 40 * 32)
  assert.ok(d.padded > 0, '补边像素要能被数出来：' + JSON.stringify(d))
  assert.ok(d.frac > 0, '尺寸变化不许藏：' + JSON.stringify(d))
  // 弄坏能红：把补边按"相同"算的话 frac 会变 0
  assert.ok(d.frac >= 0.1, '非重叠区应占相当比例：' + d.frac)
})

test('④ ignore 矩形：挖掉区域后差异归零；不挖时差异明显（证明不是空操作）', () => {
  // 左半同色，右半 b 变了
  const a = makeImg(64, 32, (x) => (x < 32 ? [50, 50, 50] : [200, 200, 200]))
  const b = makeImg(64, 32, (x) => (x < 32 ? [50, 50, 50] : [20, 20, 20]))
  const raw = frameDiff(a, b)
  assert.ok(raw.frac > 0.4, '不挖时右半全不同：' + raw.frac)
  const masked = frameDiff(a, b, 0.02, { ignore: [[32, 0, 32, 32]] })
  assert.equal(masked.frac, 0, '挖掉右半后应该没有差异：' + JSON.stringify(masked))
  assert.equal(masked.counted, 32 * 32, 'counted 只算没被挖的部分')
  assert.equal(masked.ignored, 32 * 32)
})

test('⑤ 掩膜图：白色区 = 忽略（与 pixel_diff.py 同口径）', () => {
  const a = makeImg(32, 32, (x) => (x < 16 ? [0, 0, 0] : [255, 255, 255]))
  const b = makeImg(32, 32, (x) => (x < 16 ? [0, 0, 0] : [0, 0, 0]))
  const mask = makeImg(32, 32, (x) => (x >= 16 ? [255, 255, 255] : [0, 0, 0]))
  assert.ok(frameDiff(a, b).frac > 0.4, '不遮时右半全不同')
  assert.equal(frameDiff(a, b, 0.02, { mask }).frac, 0, '白色掩膜区应被忽略')
})

test('⑥ blur：只比色调不比纹理 —— 同底色 + 各自细噪声，模糊后差异显著下降', () => {
  const base = [90, 120, 150]
  const a = makeImg(64, 64, (x, y) => base.map((v) => Math.round(v + rand(x, y, 1) * 40 - 20)))
  const b = makeImg(64, 64, (x, y) => base.map((v) => Math.round(v + rand(x, y, 2) * 40 - 20)))
  const sharp = frameDiff(a, b, 0.02)
  const blurred = frameDiff(a, b, 0.02, { blur: 4 })
  assert.ok(sharp.frac > 0.5, '不模糊时细噪声全算差异：' + sharp.frac)
  assert.ok(blurred.frac < sharp.frac / 2, '模糊后应显著下降：' + blurred.frac + ' vs ' + sharp.frac)
})

test('⑦ metric=rgb：同亮度换色相 —— 亮度差看不见，通道差看得见', () => {
  // 0.299/0.587/0.114 加权后两者几乎同亮度，但通道完全不同
  const a = solid(32, 32, [255, 0, 0])     // L≈76.2
  const b = solid(32, 32, [0, 130, 0])     // L≈76.3
  const byLum = frameDiff(a, b, 0.02)
  assert.ok(byLum.frac === 0, '亮度口径下这条差异应该看不见：' + JSON.stringify(byLum))
  const byRgb = frameDiff(a, b, 0.02, { metric: 'rgb' })
  assert.equal(byRgb.frac, 1, '通道口径下应全部判不同：' + JSON.stringify(byRgb))
})

test('⑧ 选项可以走第三个位置参数传（frameDiff(a,b,{thr,ignore})）', () => {
  const a = makeImg(32, 32, (x) => (x < 16 ? [0, 0, 0] : [255, 255, 255]))
  const b = solid(32, 32, [0, 0, 0])
  const d = frameDiff(a, b, { ignore: [[16, 0, 16, 32]], thr: 0.02 })
  assert.equal(d.frac, 0, '对象形式的第三个参数要能被认出来：' + JSON.stringify(d))
})
