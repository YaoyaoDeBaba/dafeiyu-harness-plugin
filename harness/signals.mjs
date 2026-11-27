// signals.mjs · 信号字典（码即指令）
//
// 为什么要有这张表（2026-11-19 用户定的结构）：
//   程序节点不认识业务，它只做「数量 / 格式 / 信号值」三件事的机械校验与前移；
//   "这个码是要我干什么"全在字典里，agent 拿票时按码查表。
//   于是换业务 = 换字典 + 换码序，程序代码不动；反过来，任何要"理解内容才判得了"的东西
//   都不许写进程序节点（那属于 agent 或判据闸）。
//
// 码段（与 docs/program-node-contract-20261119.md 第八节一致）：
//   0xx 系统与流转 / 1xx 需求澄清与调研 / 3xx 执行与收尾 / 4xx 打回与链路异常 / 5xx 程序自身
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
// 允许用 SELFLOOP_DICT 指到别的字典文件（换业务/做对照实验/测试"改表即改票面"时用）
export const DICT_PATH = process.env.SELFLOOP_DICT ? process.env.SELFLOOP_DICT : join(HERE, 'signals.json')
const TASK_SEGMENTS = ['0', '1', '3']      // 任务码（发给人或程序去干活）
const FAULT_SEGMENTS = ['4', '5']          // 异常码（打回 / 报警）

let cache = null
/** 读字典（进程内缓存）。读不出来直接抛，别让上层静默用空表跑。 */
export function loadDict(path = DICT_PATH) {
  if (cache && path === DICT_PATH) return cache
  const d = JSON.parse(readFileSync(path, 'utf8'))
  if (!d || typeof d !== 'object' || !d.codes) throw new Error('信号字典形状不对：缺 codes')
  if (!d.dictVersion) throw new Error('信号字典缺 dictVersion（跨版本要能追溯）')
  if (path === DICT_PATH) cache = d
  return d
}

export const dictVersion = () => loadDict().dictVersion
export const codes = () => Object.keys(loadDict().codes)
export const isKnown = (code) => Object.prototype.hasOwnProperty.call(loadDict().codes, String(code))
export const entry = (code) => loadDict().codes[String(code)] || null

/** 码段归类：task（干活）/ fault（打回或报警）/ null（不认识） */
export function segmentOf(code) {
  const s = String(code || '')
  if (!/^\d{3}$/.test(s)) return null
  if (TASK_SEGMENTS.includes(s[0])) return 'task'
  if (FAULT_SEGMENTS.includes(s[0])) return 'fault'
  return null
}

/**
 * 结构校验：码在不在表里、必填字段齐不齐、码段与"有没有 next"自洽。
 * 返回问题清单（空 = 合法）。程序节点收上游信号时用这个做「信号值」那一段检查。
 */
export function problemsOf(code) {
  const s = String(code || '')
  const out = []
  if (!s.trim()) return ['码是空的（上游没给信号值）']
  if (!isKnown(s)) return ['码不在字典内：' + s]
  const e = entry(s)
  if (!e.name) out.push(s + '：缺 name')
  if (!e.instr || !String(e.instr).trim()) out.push(s + '：缺 instr（不知道要干什么）')
  if (!e.audience) out.push(s + '：缺 audience')
  const seg = segmentOf(s)
  // 任务码必须能续下去：要么写了 next，要么显式标 terminal（002 合法为空 / 004 已停 /
  // 001 通用开工 / 003 重做同一节点 —— 这几个的"下一步"由票面决定，不在字典里写死）
  if (seg === 'task' && !e.next && e.terminal !== true) {
    out.push(s + '：任务码缺 next（干完之后该发哪个码；确实到此为止就写 terminal:true）')
  }
  return out
}

// ── CLI：node harness/signals.mjs --code 110 [--json] / --ls / --version ──
function isMainModule() {
  try { return process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] } catch { return false }
}
if (isMainModule()) {
  const argv = process.argv.slice(2)
  const arg = (k) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : '' }
  const has = (k) => argv.includes('--' + k)
  if (has('version')) { console.log(dictVersion()); process.exit(0) }
  if (has('ls')) {
    for (const c of codes()) {
      const e = entry(c)
      console.log(c + '  ' + String(e.name).padEnd(14) + ' ' + String(e.audience).padEnd(8) + String(e.instr).slice(0, 40))
    }
    process.exit(0)
  }
  const code = arg('code')
  if (!code) { console.error('用法: node harness/signals.mjs --code <码> [--json] | --ls | --version'); process.exit(2) }
  const bad = problemsOf(code)
  if (bad.length) { console.error('码不合法：' + bad.join('；')); process.exit(3) }
  const e = entry(code)
  if (has('json')) { console.log(JSON.stringify({ code, ...e }, null, 2)); process.exit(0) }
  console.log(String(code) + '  ' + e.name + '（' + e.audience + '）')
  console.log('指令：' + e.instr)
  if (e.appendix) console.log('附录：' + e.appendix)
  if (e.expect) console.log('期望：' + JSON.stringify(e.expect))
  console.log('下一个码：' + (e.next || '（无，链到此为止）'))
}
