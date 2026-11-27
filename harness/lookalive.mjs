// lookalive.mjs · 上屏自检：这一帧到底有没有东西
//
// 为什么有它（2026-11-18 实战）：11 轮搜索里有 9 轮在空转 —— 地形根本没上屏，
// 判据却还在算 err、还在换参数，没人问一句"画面里到底有没有东西"。
// 这里只回答一个问题：前景占比够不够（默认 10%）。不够就是空画面，别拿去算分。
//
// 用法：
//   node harness/lookalive.mjs --file <png> [--min 0.10] [--json]
//
// 退出码：0 通过 / 3 空画面 / 2 用法错 / 1 文件读不了或不是 PNG
import { readFileSync } from 'node:fs'
import { decodePng } from './ref-probe.mjs'
import { maskHealth } from './composition.mjs'

/** 前景占比（相对四角背景），口径与 topCoverage 一致 */
export function lookAlive(file, opts = {}) {
  const min = opts.min ?? 0.10
  const { maskFrac, verdict } = maskHealth(decodePng(readFileSync(file)))
  return { ok: maskFrac >= min, maskFrac, verdict }
}

const isMain = process.argv[1] && process.argv[1].endsWith('lookalive.mjs')
if (isMain) {
  const args = process.argv.slice(2)
  const arg = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] ? args[i + 1] : def }
  const file = arg('file', '')
  if (!file) { console.error('用法：node harness/lookalive.mjs --file <png> [--min 0.10] [--json]'); process.exit(2) }
  const min = Number(arg('min', '0.10'))
  let r
  try { r = lookAlive(file, { min }) } catch (e) { console.error('读不了这张图：' + file + ' · ' + e.message); process.exit(1) }
  const frac = r.maskFrac.toFixed(4)
  if (args.includes('--json')) console.log(JSON.stringify({ ok: r.ok, maskFrac: +frac, verdict: r.verdict }))
  else if (r.ok) console.log('maskFrac=' + frac + ' verdict=' + r.verdict)
  else console.log('空画面 maskFrac=' + frac + '（下限 ' + min.toFixed(2) + '）')
  process.exit(r.ok ? 0 : 3)
}
