#!/usr/bin/env node
// harness/framesha.mjs —— 帧旁证小工具（0.52）
//
// 为什么有它：验收闸从 0.52 起要求「每张帧能自证它是这一版代码出的」（verify.servedSha）。
// 靠人手抄 sha 一定会忘，所以给一条命令：
//   node harness/framesha.mjs --url http://127.0.0.1:8799/_exp/xxx/src/main.js
//     → 打印 served sha16（页面此刻服务的源码是哪一版）
//   node harness/framesha.mjs --shot shots/r2_a.png --url <同上> --query "eye=2.5&pitch=-2.3"
//     → 在帧旁边写 shots/r2_a.png.json：{ sha256（帧自己的）, servedSha, url, query, at }
//
// 只读页面 / 只写旁证文件，不碰源码。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

function arg(k, d) { const i = process.argv.indexOf('--' + k); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d }
const url = arg('url', '')
const shot = arg('shot', '')
const query = arg('query', '')
const out = arg('out', '')

if (!url && !shot) {
  console.error('用法：node harness/framesha.mjs --url <源码URL> [--shot <帧png> --query <页面参数>] [--out <json>]')
  process.exit(2)
}

const sha16 = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 16)
let served = ''
if (url) {
  try {
    const res = await fetch(url, { headers: { 'cache-control': 'no-store' } })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const buf = Buffer.from(await res.arrayBuffer())
    served = sha16(buf)
    console.log('served sha16 = ' + served + '（' + buf.length + ' B / ' + url + '）')
  } catch (e) {
    console.error('取 served sha 失败：' + String((e && e.message) || e))
    process.exit(1)
  }
}

if (shot) {
  if (!existsSync(shot)) { console.error('帧不存在：' + shot); process.exit(1) }
  const buf = readFileSync(shot)
  const rec = {
    sha256: createHash('sha256').update(buf).digest('hex'),
    servedSha: served || null,
    url: url || null,
    query: query || null,
    bytes: buf.length,
    at: new Date().toISOString(),
  }
  const dst = out || (shot + '.json')
  writeFileSync(dst, JSON.stringify(rec, null, 2) + '\n', 'utf8')
  console.log('旁证已写：' + dst)
}
