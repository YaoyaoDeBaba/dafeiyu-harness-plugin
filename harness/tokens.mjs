#!/usr/bin/env node
// harness/tokens.mjs —— 这一节花了多少、缓存命中多少（0.53）
//
// 口径（2026-11-27 实测校准，别搞反）：
//   inputTokens     = **没命中缓存**的输入 token
//   cacheReadTokens = **命中缓存**的输入 token
//   outputTokens    = 输出
//   totalTokens     = 三者相加（total - input - cacheRead === output，实测对得上）
//   ⇒ 提示词体积 = input + cacheRead；命中率 = cacheRead / (input + cacheRead)
//
// 数据来源：%USERPROFILE%\.dsh\storages\session_projcache\sessions\<id>.json 的 usage 字段
// （每个几 KB，不打开会话正文）。累计值没法归因到节点，所以这里做「快照 + 求差」。
//
// 用法：
//   node harness/tokens.mjs --peek                              当前窗口内所有会话的累计 + 命中率
//   node harness/tokens.mjs --run <run> --label <节点>           记一次增量到 <run>/tokens.jsonl
//   node harness/tokens.mjs --run <run> --sum                    逐节点汇总 + 合计
//   加 --hours N 改窗口（默认 12；--all 不限）
//
// 只读 projcache 的小 json + 写 <run>/tokens.jsonl 与 <run>/.tokens-state.json。
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

function arg(k, d) { const i = process.argv.indexOf('--' + k); return i >= 0 && process.argv[i + 1] && !String(process.argv[i + 1]).startsWith('--') ? process.argv[i + 1] : d }
const has = (k) => process.argv.includes('--' + k)

const CACHE_DIR = process.env.SELFLOOP_TOKEN_DIR || join(homedir(), '.dsh', 'storages', 'session_projcache', 'sessions')
const HOURS = has('all') ? Infinity : (Number(arg('hours', '12')) || 12)

function usageOf(v, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 8) return null
  if (typeof v.inputTokens === 'number') return v
  for (const val of Object.values(v)) {
    const hit = usageOf(val, depth + 1)
    if (hit) return hit
  }
  return null
}

function snapshot() {
  const out = {}
  let names = []
  try { names = readdirSync(CACHE_DIR).filter((f) => f.endsWith('.json')) } catch { return out }
  const cutoff = Date.now() - HOURS * 3600 * 1000
  for (const n of names) {
    const p = join(CACHE_DIR, n)
    try {
      if (Number.isFinite(HOURS) && statSync(p).mtimeMs < cutoff) continue
      const j = JSON.parse(readFileSync(p, 'utf8'))
      const u = usageOf(j)
      if (!u) continue
      out[String(j.id || n.replace(/\.json$/, ''))] = {
        input: Number(u.inputTokens) || 0,
        output: Number(u.outputTokens) || 0,
        total: Number(u.totalTokens) || 0,
        cacheRead: Number(u.cacheReadTokens) || 0,
      }
    } catch { /* 坏文件跳过 */ }
  }
  return out
}

const hitOf = (x) => (x.input + x.cacheRead > 0 ? x.cacheRead / (x.input + x.cacheRead) : 0)
const pct = (x) => (x * 100).toFixed(1) + '%'

function sum(snap) {
  const t = { input: 0, output: 0, total: 0, cacheRead: 0, sessions: 0 }
  for (const u of Object.values(snap)) {
    t.input += u.input; t.output += u.output; t.total += u.total; t.cacheRead += u.cacheRead; t.sessions += 1
  }
  return t
}

const nowSnap = snapshot()
const nowSum = sum(nowSnap)
const runDir = arg('run', '')

if (has('peek') || (!runDir && !has('sum'))) {
  console.log('窗口 ' + (Number.isFinite(HOURS) ? HOURS + 'h' : '全部') + '｜会话 ' + nowSum.sessions
    + '｜提示词 ' + (nowSum.input + nowSum.cacheRead) + '（未命中 ' + nowSum.input + ' + 命中 ' + nowSum.cacheRead + '）'
    + '｜命中率 ' + pct(hitOf(nowSum)) + '｜输出 ' + nowSum.output)
  process.exit(0)
}

if (!runDir) { console.error('用法：--run <run> [--label <节点>] ｜ --run <run> --sum ｜ --peek'); process.exit(2) }
const outFile = join(runDir, 'tokens.jsonl')
const stateFile = join(runDir, '.tokens-state.json')

if (has('sum')) {
  if (!existsSync(outFile)) { console.log('还没有 tokens.jsonl（这一单没记过账）'); process.exit(0) }
  const rows = readFileSync(outFile, 'utf8').split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  const by = new Map()
  for (const r of rows) {
    const k = r.label || '(未标注)'
    const c = by.get(k) || { input: 0, output: 0, cacheRead: 0, n: 0 }
    c.input += r.delta.input; c.output += r.delta.output; c.cacheRead += r.delta.cacheRead; c.n += 1
    by.set(k, c)
  }
  const pad = (s, w) => String(s).padStart(w)
  console.log('节点'.padEnd(20) + pad('未命中', 11) + pad('命中', 12) + pad('命中率', 8) + pad('输出', 10) + pad('次数', 6))
  const tot = { input: 0, output: 0, cacheRead: 0 }
  for (const [k, v] of by) {
    tot.input += v.input; tot.output += v.output; tot.cacheRead += v.cacheRead
    console.log(String(k).padEnd(20) + pad(v.input, 11) + pad(v.cacheRead, 12) + pad(pct(hitOf(v)), 8) + pad(v.output, 10) + pad(v.n, 6))
  }
  console.log('-'.repeat(67))
  console.log('合计'.padEnd(19) + pad(tot.input, 11) + pad(tot.cacheRead, 12) + pad(pct(hitOf(tot)), 8) + pad(tot.output, 10))
  process.exit(0)
}

// 第一次记账只建基线：窗口里已有的历史不是「这一节」花的，算进来会让第一张票背全账
if (!existsSync(stateFile)) {
  try { writeFileSync(stateFile, JSON.stringify({ at: new Date().toISOString(), baseline: true, usage: nowSnap }, null, 2) + '\n', 'utf8') } catch { /* ignore */ }
  console.log('已建基线（' + nowSum.sessions + ' 个会话，不计入任何节点）：' + join(runDir, '.tokens-state.json'))
  process.exit(0)
}
const prev = JSON.parse(readFileSync(stateFile, 'utf8')) || {}
const delta = { input: 0, output: 0, cacheRead: 0, total: 0, newSessions: 0 }
for (const [id, u] of Object.entries(nowSnap)) {
  const p = (prev.usage && prev.usage[id]) || { input: 0, output: 0, total: 0, cacheRead: 0 }
  if (!(prev.usage && prev.usage[id])) delta.newSessions += 1
  delta.input += Math.max(0, u.input - p.input)
  delta.output += Math.max(0, u.output - p.output)
  delta.total += Math.max(0, u.total - p.total)
  delta.cacheRead += Math.max(0, u.cacheRead - p.cacheRead)
}
const label = arg('label', '')
const line = { at: new Date().toISOString(), label: label || null, delta, cumulative: nowSum }
try {
  writeFileSync(outFile, (existsSync(outFile) ? readFileSync(outFile, 'utf8') : '') + JSON.stringify(line) + '\n', 'utf8')
} catch (e) { console.error('写 tokens.jsonl 失败：' + e.message); process.exit(1) }
try { writeFileSync(stateFile, JSON.stringify({ at: line.at, usage: nowSnap }, null, 2) + '\n', 'utf8') } catch { /* 状态写不下不影响记账 */ }
console.log('记账[' + (label || '-') + '] 未命中 +' + delta.input + ' / 命中 +' + delta.cacheRead
  + '（这一段 ' + pct(hitOf(delta)) + '） / 输出 +' + delta.output
  + (delta.newSessions ? ' / 新会话 ' + delta.newSessions : '')
  + '｜累计命中率 ' + pct(hitOf(nowSum)))
