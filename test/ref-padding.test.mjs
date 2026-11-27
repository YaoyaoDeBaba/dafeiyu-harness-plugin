// 参考帧"纯色垫片"检测（2026-11-20）
//
// 事故：5 张参考里 3 张是「真画面 1275×706 + 右侧/底部 #01040A 垫片」的截图（占 36%），
// 于是 mean/p95/glowFrac 全被稀释，topCoverage 恰好等于 真画面宽/整幅宽，rowProfile 变成台阶 ——
// 判据从一开头就是照着垫片算的，而且**没有任何提示**。
// 这里的判据是通用的：任何参考集只要带大面积纯色背景，就必须被告警。
import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodePng, backgroundShare } from '../harness/ref-probe.mjs'

const RUNNER = new URL('../harness/preflight.mjs', import.meta.url).pathname.replace(/^\//, '')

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

test('① 带垫片的帧：背景占比 ≥30%，会被点名', () => {
  // 左 60% 是"画面"（噪声），右 40% 是纯色垫片
  const buf = png(100, 50, (x, y) => (x < 60 ? [80 + ((x * 7 + y * 13) % 40), 90, 120] : [1, 4, 10]))
  const bg = backgroundShare(decodePng(buf))
  assert.ok(bg.share > 0.3, '垫片占比要能测出来，实际 ' + bg.share)
  assert.deepEqual(bg.color, [1, 4, 10])
})

test('② 满幅画面：不该误报', () => {
  // 用哈希散列铺满（不能用周期性图案：周期图案会让某个颜色占比虚高，那是夹具的问题）
  const h = (x, y, k) => ((x * 73856093) ^ (y * 19349663) ^ (k * 83492791)) >>> 0
  const buf = png(100, 50, (x, y) => [70 + (h(x, y, 1) % 60), 80 + (h(x, y, 2) % 60), 110 + (h(x, y, 3) % 40)])
  const bg = backgroundShare(decodePng(buf))
  assert.ok(bg.share < 0.1, '满幅帧不该被判垫片，实际 ' + bg.share)
})

test('③ preflight 对着带垫片的参考目录，必须打印告警', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-pad-'))
  const refs = join(dir, 'refs')
  mkdirSync(refs, { recursive: true })
  writeFileSync(join(refs, 'padded.png'), png(100, 50, (x, y) => (x < 60 ? [80 + ((x * 7 + y * 13) % 40), 90, 120] : [1, 4, 10])))
  const runDir = join(dir, 'run')
  mkdirSync(runDir, { recursive: true })
  const r = spawnSync(process.execPath, [RUNNER, '--run', runDir, '--ref', refs], { encoding: 'utf8' })
  // preflight 在"还没到开工条件"时按设计 exit 3（不是失败），这里只要求它没崩
  assert.ok(r.status === 0 || r.status === 3, 'preflight 不该崩：' + r.status + ' / ' + r.stderr)
  assert.match(r.stdout, /垫片/, '必须打印垫片告警')
  assert.match(r.stdout, /padded\.png/)
})
