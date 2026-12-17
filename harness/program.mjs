// program.mjs · 程序节点执行器（Accept → Check → Reject → Transform → Submit）
//
// 用户 2026-11-19 定的结构：程序节点不认识业务，只做「接收 → 三件事校验 → 打回 → 结构化 → 交付」。
// 这个文件只实现骨架；每个节点做什么，由节点描述符里的 accept/transform/nextCode 声明，
// 校验规则暂时复用 pipeline 里既有的 checks.*（下一步再按"数量/格式/信号值"把业务判断收回来）。
//
// 产物一律落 <run>/flow/<节点id>/，四件里三件必出：
//   accept.json  装载了哪些文件（路径 + 大小 + sha256）
//   check.json   三件事逐条结果（ok / problems / code）
//   reject.json  仅 Reject 时写（打回谁、多少条理由、第几次）
//   out.json     仅通过时写（blocks + inputHash），下游唯一入口
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const sha = (buf) => 'sha256:' + createHash('sha256').update(buf).digest('hex').slice(0, 32)
const j = (...a) => join(...a)

export function flowDir(dir, nodeId) {
  return j(dir, 'flow', nodeId)
}

function writeJson(p, obj) {
  mkdirSync(j(p, '..'), { recursive: true })
  writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8')
}

/** Accept：只做寻址与装载，不判断内容对不对 */
function accept(node, dir) {
  const out = { node: node.id, files: [], missing: [] }
  for (const a of (Array.isArray(node.accept) ? node.accept : [])) {
    const p = j(dir, a.file)
    const ok = existsSync(p)
    const rec = { file: a.file, required: a.required !== false, exists: ok }
    if (ok) {
      try {
        const buf = readFileSync(p)
        rec.bytes = buf.length
        rec.sha256 = sha(buf)
      } catch { rec.unreadable = true }
    } else if (rec.required) out.missing.push(a.file)
    out.files.push(rec)
  }
  out.ok = out.missing.length === 0
  return out
}

/** Transform 注册表：纯函数，(dir, inputs) → blocks[]。不许读别的文件、不许看时间。 */
const TRANSFORMS = {
  // 1.1：把实测分布摆成下游能直接用的块
  preflight(dir) {
    const r = JSON.parse(readFileSync(j(dir, 'research.json'), 'utf8'))
    const ext = Array.isArray(r.extracted) ? r.extracted : []
    return ext
      .filter((e) => e && e.what)
      .map((e, i) => ({
        code: '001',
        tag: '实测分布',
        index: i + 1,
        content: { kind: 'text', value: e.what + '=' + e.value + '（' + (e.min ?? '?') + '~' + (e.max ?? '?') + '）' },
        from: '1.1-preflight',
        hash: sha(Buffer.from(JSON.stringify(e))),
      }))
  },
  // 1.6：把调研结论按种类摆成块（这里只做搬运与分类，不判断"有没有用"）
  gate(dir) {
    const r = JSON.parse(readFileSync(j(dir, 'research.json'), 'utf8'))
    const f = Array.isArray(r.findings) ? r.findings : []
    const tagOf = (k) => (k === 'environment' ? '环境调查报告' : (k === 'opensource' || k === 'paper') ? '技术文献报告' : '调研结论')
    const idx = {}
    return f.map((x) => {
      const tag = tagOf(x && x.kind)
      idx[tag] = (idx[tag] || 0) + 1
      return {
        code: x && x.used === true ? '001' : '002',
        tag,
        index: idx[tag],
        content: { kind: 'text', value: String((x && (x.title || x.url || x.what)) || '').slice(0, 200) },
        from: '1.6-gate',
        hash: sha(Buffer.from(JSON.stringify(x))),
      }
    })
  },
  // 闸的过桥转换：把上游 agent 刚交的那份产物摆成一块，交给下游（M5）
  // 只搬不判：缺文件就当合法为空（真缺的话 agent 那步的 done() 早就挡住了）
  passthrough(dir, node) {
    const a = (Array.isArray(node.accept) ? node.accept : [])[0]
    if (!a) return []
    const p = j(dir, a.file)
    if (!existsSync(p)) return []
    return [{
      code: '001',
      tag: '上游交付',
      index: 1,
      content: { kind: 'file', value: a.file },
      from: node.id,
      hash: sha(readFileSync(p)),
    }]
  },
  // 1.3e：把双顾问（豆包 + Gemini 并行 → 两路合流）的方案摆成块
  //
  // 2026-12-17：research.json.stages 里有 advisor（豆包原文）/ advisorGemini（Gemini 原文）/
  // advisorMerged（两路合流：steps 带来源标签）。原文各自原样摆块（不许摘要化），再摆合流步骤。
  advisor(dir) {
    const r = JSON.parse(readFileSync(j(dir, 'research.json'), 'utf8'))
    const stages = (r && r.stages) || {}
    const a = stages.advisor || {}
    const g = stages.advisorGemini || {}
    const m = stages.advisorMerged || null
    const rawOf = (x) => (typeof (x && x.rawText) === 'string' ? x.rawText.trim() : '')
    const rawD = rawOf(a)
    const rawG = rawOf(g)
    const blocks = []
    if (rawD !== '') {
      blocks.push({ code: '001', tag: '豆包顾问方案原文', index: 1, content: { kind: 'text', value: rawD }, from: '1.3e-advisor', hash: sha(Buffer.from(rawD)) })
    } else if (rawOf(m) !== '') {
      // 老 run 兼容：只有合流原文（或只有 stages.advisor.rawText）时也要把原文带进块
      const rawM0 = rawOf(m)
      blocks.push({ code: '001', tag: '顾问方案原文', index: 1, content: { kind: 'text', value: rawM0 }, from: '1.3e-advisor', hash: sha(Buffer.from(rawM0)) })
    }
    if (rawG !== '') {
      blocks.push({ code: '001', tag: 'Gemini顾问方案原文', index: 1, content: { kind: 'text', value: rawG }, from: '1.3e-advisor', hash: sha(Buffer.from(rawG)) })
    }
    const steps = m && Array.isArray(m.steps) && m.steps.length > 0
      ? m.steps
      : [...(Array.isArray(a.steps) ? a.steps : []), ...(Array.isArray(g.steps) ? g.steps : [])]
    steps.forEach((s, i) => blocks.push({
      code: '001', tag: '顾问实现步骤', index: i + 1,
      content: { kind: 'text', value: String(s) },
      from: '1.3e-advisor', hash: sha(Buffer.from(String(s))),
    }))
    return blocks
  },
  // 3.2：把交付清单摆成块
  deliver(dir) {
    const d = JSON.parse(readFileSync(j(dir, 'deliver.json'), 'utf8'))
    const blocks = []
    const arts = Array.isArray(d.artifacts) ? d.artifacts : (d.finalShot ? [d.finalShot] : [])
    arts.forEach((a, i) => blocks.push({
      code: '001', tag: '交付产物', index: i + 1,
      content: { kind: 'file', value: String(a) }, from: '3.2-deliver', hash: sha(Buffer.from(String(a))),
    }))
    const sug = Array.isArray(d.suggestion) ? d.suggestion : []
    sug.forEach((s, i) => blocks.push({
      code: '001', tag: '交付建议', index: i + 1,
      content: { kind: 'text', value: String(s) }, from: '3.2-deliver', hash: sha(Buffer.from(String(s))),
    }))
    return blocks
  },
}

export const transformNames = () => Object.keys(TRANSFORMS)

/**
 * 跑一个程序节点。返回 { ok, code, problems, out, artifacts }。
 * ok=false 时上游产物不合法（Reject），调用方负责写 failed 信号并把对象打回上游；
 * ok=true 时 out 已经落盘，调用方写 done 信号即可。
 */
export function runProgram(node, dir, opts = {}) {
  const fd = flowDir(dir, node.id)
  mkdirSync(fd, { recursive: true })

  // ── Accept ──
  const acc = accept(node, dir)
  writeJson(j(fd, 'accept.json'), acc)
  if (!acc.ok) {
    const problems = acc.missing.map((f) => '缺 ' + f + '（Accept：上游应当交付这个文件）')
    const reject = { node: node.id, to: 'upstream', code: '420', retry: Number(opts.retry || 0), reasons: problems }
    writeJson(j(fd, 'check.json'), { ok: false, phase: 'accept', problems, code: '420' })
    writeJson(j(fd, 'reject.json'), reject)
    return { ok: false, code: '420', problems, out: null }
  }

  // ── Check（暂时复用既有 checks；M5 之前不拆业务判断）──
  const fn = opts.check
  const problems = typeof fn === 'function' ? (fn(dir, node) || []) : []
  if (problems.length) {
    const reject = { node: node.id, to: 'upstream', code: '420', retry: Number(opts.retry || 0), reasons: problems }
    writeJson(j(fd, 'check.json'), { ok: false, phase: 'check', problems, code: '420' })
    writeJson(j(fd, 'reject.json'), reject)
    return { ok: false, code: '420', problems, out: null }
  }
  writeJson(j(fd, 'check.json'), { ok: true, phase: 'check', problems: [], code: '001' })

  // ── Transform（纯函数；输出里不许有时间戳，否则幂等判据失效）──
  const tname = node.transform
  const tf = TRANSFORMS[tname]
  if (typeof tf !== 'function') {
    const problems2 = ['程序节点声明了 transform=' + tname + '，但没有这个转换器（INTERNAL）']
    writeJson(j(fd, 'check.json'), { ok: false, phase: 'transform', problems: problems2, code: '500' })
    return { ok: false, code: '500', problems: problems2, out: null }
  }
  let blocks
  try { blocks = tf(dir, node) } catch (e) {
    const problems3 = ['Transform 抛错：' + ((e && e.message) || String(e))]
    writeJson(j(fd, 'check.json'), { ok: false, phase: 'transform', problems: problems3, code: '500' })
    return { ok: false, code: '500', problems: problems3, out: null }
  }

  // ── Submit：out.json 只由 blocks/inputHash/next 组成，保证同输入同字节 ──
  const inputHash = sha(Buffer.from(acc.files.map((f) => f.file + '@' + (f.sha256 || 'missing')).join('|')))
  const out = { node: node.id, code: node.code || '001', next: node.nextCode || null, inputHash, blocks }
  writeJson(j(fd, 'out.json'), out)
  return { ok: true, code: '001', problems: [], out }
}
