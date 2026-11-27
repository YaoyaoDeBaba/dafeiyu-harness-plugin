// brief.mjs · 调研摘要（U3，2026-11-23）
//
// 为什么要有它：执行员每轮都被灌一份完整 research.json（26 条 extracted + 30 多条 findings）
// 和 review.json —— 上下文一大半花在"读调研"，真正干活的地方反而被挤掉。
// 这里只做一件事：把 research.json（+ research.supplement-rN.json）压成一张**够用就好的票面附录**：
//   · 每条 finding 只留 { id, kind, title(≤60), usedFor(≤80), url? }
//   · 排序 = used 先（改变过做法的排前面）+ 轮次新近（补充调研的轮次越新越前）
//   · 默认只留 top 12（briefLimit 可调）
//   · extracted 只留 { what, value, min, max }（阈值就在这四个字段里，其余是解释）
//
// 边界：只读 research*.json、只写 research.brief.json；不做判断、不改任何上游产物。
// 完整文件仍然在盘上（ticket 里会写明"完整文件仍可查，但别整份灌进上下文"）。
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const BRIEF_FILE = 'research.brief.json'
export const DEFAULT_LIMIT = 12
export const TITLE_MAX = 60
export const USEDFOR_MAX = 80
const KEEP_KEYS = ['what', 'value', 'min', 'max']

const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }

/** 压到 n 个字符以内（超出用省略号收尾，总数仍 ≤ n）。 */
export function clip(value, n) {
  const t = String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  const cap = Math.max(0, Math.floor(Number(n) || 0))
  if (t.length <= cap) return t
  if (cap <= 1) return t.slice(0, cap)
  return t.slice(0, cap - 1) + '…'
}

const isUrl = (s) => typeof s === 'string' && /^https?:\/\//i.test(s.trim())

/**
 * 纯函数：research（+ 显式 findings）→ 摘要对象。不带时间戳，同样输入同样输出。
 * @param {object} research  research.json 的内容
 * @param {{limit?:number, findings?:Array, source?:string}} [opts]
 */
export function buildBrief(research, opts = {}) {
  const r = research && typeof research === 'object' ? research : {}
  const rawLimit = Number(opts.limit)
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : DEFAULT_LIMIT
  const raw = Array.isArray(opts.findings) ? opts.findings : (Array.isArray(r.findings) ? r.findings : [])

  const rows = []
  raw.forEach((f, i) => {
    if (!f || typeof f !== 'object') return
    const url = isUrl(f.url) ? String(f.url).trim() : ''
    const item = {
      id: String(f.id || ('f' + (i + 1))),
      kind: String(f.kind || 'unknown'),
      title: clip(f.title || f.what || url || '(无标题)', TITLE_MAX),
      usedFor: clip(f.usedFor || '', USEDFOR_MAX),
    }
    if (url) item.url = url
    rows.push({
      used: f.used === true,
      round: Number.isFinite(Number(f.round)) ? Number(f.round) : 0,
      index: i,
      item,
    })
  })
  // used 优先；同组内轮次新的在前；再同就按原顺序（稳定、可复现）
  rows.sort((a, b) => {
    if (a.used !== b.used) return a.used ? -1 : 1
    if (a.round !== b.round) return b.round - a.round
    return a.index - b.index
  })
  const kept = rows.slice(0, limit)

  const extracted = (Array.isArray(r.extracted) ? r.extracted : [])
    .filter((e) => e && typeof e === 'object' && e.what !== undefined && e.what !== null && String(e.what).trim() !== '')
    .map((e) => {
      const o = { what: String(e.what) }
      for (const k of KEEP_KEYS) if (k !== 'what' && e[k] !== undefined) o[k] = e[k]
      return o
    })

  return {
    source: String(opts.source || 'research.json'),
    note: '给执行员的调研摘要：finding 只留 id/kind/title/usedFor(+url)，' + kept.length + '/' + rows.length
      + ' 条（used 优先 + 轮次新近）；完整调研仍在 research.json，按需再查，别整份灌进上下文',
    counts: { findingsTotal: rows.length, findingsKept: kept.length, extracted: extracted.length },
    extracted,
    findings: kept.map((x) => x.item),
  }
}

/**
 * 把 research.json 与各轮补充调研（research.supplement-rN.json）的 findings 合成一条时间线：
 * research.json 的算第 1 轮，补充调研按文件名里的 N 算轮次（没写 round 的用文件名兜底）。
 */
export function collectFindings(dir, research) {
  const out = (Array.isArray(research && research.findings) ? research.findings : [])
    .filter((f) => f && typeof f === 'object')
    .map((f) => Object.assign({}, f, { round: Number.isFinite(Number(f.round)) ? Number(f.round) : 1 }))
  let names = []
  try { names = readdirSync(dir) } catch { names = [] }
  for (const name of names.sort()) {
    const m = String(name).match(/^research\.supplement-r(\d+)\.json$/)
    if (!m) continue
    const sup = readJson(join(dir, name))
    const list = Array.isArray(sup && sup.findings) ? sup.findings : []
    for (const f of list) {
      if (!f || typeof f !== 'object') continue
      out.push(Object.assign({}, f, { round: Number.isFinite(Number(f.round)) ? Number(f.round) : Number(m[1]) }))
    }
  }
  return out
}

/**
 * 生成 <run>/research.brief.json。没有 research.json → null（调用方自己决定记不记一条日志）。
 * 内容没变就不重写（免得票泵把"重写摘要"当成一次进展）。
 * @returns {{path:string, written:boolean, brief:object}|null}
 */
export function writeBrief(dir, opts = {}) {
  const research = readJson(join(dir, 'research.json'))
  if (!research) return null
  const findings = collectFindings(dir, research)
  const brief = buildBrief(research, {
    limit: opts.limit,
    findings,
    source: 'research.json + research.supplement-r*.json',
  })
  const outPath = join(dir, BRIEF_FILE)
  const prev = readJson(outPath)
  if (prev && JSON.stringify(Object.assign({}, prev, { generatedAt: undefined })) === JSON.stringify(brief)) {
    return { path: outPath, written: false, brief: prev }
  }
  const payload = Object.assign({ generatedAt: new Date().toISOString() }, brief)
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  return { path: outPath, written: true, brief: payload }
}

/** 摘要文件在不在（票面据此决定要不要写"先读 brief"那一行）。 */
export function hasBrief(dir) {
  return existsSync(join(dir, BRIEF_FILE))
}

function isMainModule() {
  try { return Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url) } catch { return false }
}

// 用法：node harness/brief.mjs --run <run> [--limit 12]
if (isMainModule()) {
  const argv = process.argv.slice(2)
  const arg = (k) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : '' }
  const dir = resolve(arg('run') || '')
  if (!dir) { console.error('用法: node harness/brief.mjs --run <run> [--limit 12]'); process.exit(2) }
  const limit = arg('limit') ? Number(arg('limit')) : undefined
  let res = null
  try { res = writeBrief(dir, { limit }) } catch (e) {
    console.error('生成调研摘要失败：' + ((e && e.message) || e))
    process.exit(1)
  }
  if (!res) { console.error('缺 ' + join(dir, 'research.json') + '（没有调研就没有摘要）'); process.exit(3) }
  console.log('调研摘要：' + res.path + '（' + (res.written ? '已更新' : '无变化') + '）');
  console.log('  findings ' + res.brief.counts.findingsKept + '/' + res.brief.counts.findingsTotal
    + ' 条，extracted ' + res.brief.counts.extracted + ' 条')
  process.exit(0)
}
