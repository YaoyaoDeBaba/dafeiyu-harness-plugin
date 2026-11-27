// 上屏自检（lookalive）：空画面要能判死，有东西的画面不许误杀
//
// 为什么要它：2026-11-18 那 9 轮空转，判据全绿过、err 全算过 —— 缺的就是"画面里有没有东西"这一问。
// 这里每条都跑两遍：in-process（给人用）与 CLI 子进程（给流水线用，退出码是判据）。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { lookAlive } from '../harness/lookalive.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CLI = join(ROOT, 'harness', 'lookalive.mjs')

/** 合成 PNG：fn(x, y) 返回亮度（灰度写进 RGB 三通道），不依赖工作区里的图 */
function synthPng(path, w, h, fn) {
  const raw = []
  for (let y = 0; y < h; y += 1) {
    raw.push(0)
    for (let x = 0; x < w; x += 1) {
      const v = Math.max(0, Math.min(255, Math.round(fn(x, y))))
      raw.push(v, v, v)
    }
  }
  const idat = deflateSync(Buffer.from(raw))
  let table = null
  function crc32(buf) {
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
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 2
  writeFileSync(path, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)),
  ]))
  return path
}

// 子进程输出走临时文件而不是管道：沙箱里 piped stdio 会 EPERM，而这条测试要的只是退出码与一行文字
const TMP = mkdtempSync(join(tmpdir(), 'selfloop-alive-cli-'))
let seq = 0
function runCli(file, extra = []) {
  const log = join(TMP, 'cli' + (seq += 1) + '.txt')
  const fd = openSync(log, 'w')
  const r = spawnSync(process.execPath, [CLI, '--file', file, ...extra], { cwd: ROOT, stdio: ['ignore', fd, fd] })
  closeSync(fd)
  return { status: r.status, out: readFileSync(log, 'utf8') }
}

test('空画面（接近纯色）→ ok=false，CLI exit 3 且打印空画面', () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfloop-alive-red-'))
  // 只有 ±2 的抖动：地形没上屏时画面就是这样，背景本身就是全部像素
  const file = synthPng(join(dir, 'empty.png'), 64, 64, (x, y) => 128 + ((x * 3 + y * 5) % 5) - 2)
  const r = lookAlive(file)
  assert.equal(r.ok, false)
  assert.ok(r.maskFrac < 0.10, '纯色帧的前景占比应远低于下限，实测 ' + r.maskFrac.toFixed(4))
  const cli = runCli(file)
  assert.equal(cli.status, 3)
  assert.match(cli.out, /空画面 maskFrac=/)
})

test('高对比噪点（东西上屏了）→ ok=true，CLI exit 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfloop-alive-green-'))
  const file = synthPng(join(dir, 'terrain.png'), 64, 64, (x, y) => ((x * 37 + y * 91) % 256))
  const r = lookAlive(file)
  assert.equal(r.ok, true)
  assert.ok(r.maskFrac >= 0.10, '噪点帧的前景占比应高过下限，实测 ' + r.maskFrac.toFixed(4))
  const cli = runCli(file)
  assert.equal(cli.status, 0)
  assert.match(cli.out, /^maskFrac=[01]\.\d{4} verdict=/)
})
