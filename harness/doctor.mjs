// harness/doctor.mjs —— 引擎自检（七条**通用不变量**，不针对任何单一订单/节点名）
//
// 为什么有它：单点事故修完之后，同类事故还会从别的节点、别的轮次再来一遍。
// 单测盯的是"这条用例过没过"，没人盯"引擎本身还守不守规矩"：
//   · 上了新节点、忘了在字典里给码 → agent 拿着票去查一个不存在的指令；
//   · 加了新表单、忘了归一 id → 表发不出去 / 空表被当成填了；
//   · 交活产物形状变了 → 出票时给 agent 一段栈，而不是"下一步该谁干什么"；
//   · 判据没量法也能过闸 → 走完一整轮却没有任何一条真的被量过；
//   · 阈值规则改了、回归测试没跟 → 下一个人改回去没人发现；
//   · 开发机绝对路径被抄进源码 → 换一台机器整条链路直接读不到文件；
//   · 票泵指纹漏了表单/产物 → 表单填完了票泵还以为"没进展"，整单卡死。
// 这个工具把这些**引擎不变量**逐条量一遍，一条一行，最后给汇总。
//
// 用法：
//   node harness/doctor.mjs                     # 只查仓库静态不变量
//   node harness/doctor.mjs --run <run目录>      # 额外对该 run 做现场检查（节点表/表单/证据包 + 判据口径）
//   node harness/doctor.mjs --refs <参考帧目录>   # 量具自检：对目录里每张 PNG 跑一遍全部量法（D3）
//   node harness/doctor.mjs --json              # 机器可读输出
//   node harness/doctor.mjs --root <仓库根>      # 指向另一份副本（测试用；默认 harness/ 的上一级）
//
// 现场检查（--run）里的判据口径三条（2026-11-23 复盘新增）：
//   · 阈值对参考校准（D1）：band.source 说「参考」，就必须能在 research.extracted 找到同指标同口径的区间，
//     且参考自己得先过得了这条判据——阈值比参考还严 = 拿错尺子卡人；
//   · verify 量值带口径（D2）：verify.measured 每个键要么是 {value,caliber}，要么在 verify.measuredCaliber
//     里有说明（同一指标三个数打架，多半是口径不同：连通块算进天空 / 几何行 vs 高差 / sRGB vs 线性）；
//   · 判据新字段语义（D4）：frames / aggregate / band / manual+noMetric 的写法校验（野字段一上线就没人管）。
// 量具自检（--refs，D3）：量具坏了比判据坏了更隐蔽（把天空算进主体的长宽比过了 25 小时才被发现）。
// 退出码：有 FAIL → 1，全过 → 0。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_ROOT = resolve(HERE, '..')

const TEXT_EXT = new Set(['.mjs', '.js', '.cjs', '.json', '.md', '.ps1', '.html', '.css', '.txt', '.yml', '.yaml', '.glsl', '.frag', '.vert', '.shader'])
const TASK_SEGMENTS = ['0', '1', '3', '4']  // 「反向闭合」要查的码段（5xx 是程序内部码，不要求有节点用）

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readText = (p) => { try { return readFileSync(p, 'utf8') } catch { return '' } }
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const msgOf = (e) => String((e && e.message) || e)
const ok = (reason = '', detail = null) => ({ status: 'OK', reason, detail })
const warn = (reason = '', detail = null) => ({ status: 'WARN', reason, detail })
const fail = (reason = '', detail = null) => ({ status: 'FAIL', reason, detail })

const importModule = async (path) => {
  if (!existsSync(path)) throw new Error('文件不存在：' + path)
  return import(pathToFileURL(path).href)
}

/** 子进程跑 node：宿主是 Electron 时要打开纯 Node 模式，否则会被当成"再开一个应用"。 */
function nodeEnv() {
  const e = Object.assign({}, process.env)
  if (process.versions && process.versions.electron) e.ELECTRON_RUN_AS_NODE = '1'
  return e
}
function runNode(root, script, args, opts = {}) {
  return spawnSync(process.execPath, [join(root, script), ...(args || [])], {
    encoding: 'utf8', timeout: opts.timeout || 120000, env: nodeEnv(), cwd: opts.cwd || root,
  })
}

function walkFiles(dir, out = []) {
  let names = []
  try { names = readdirSync(dir) } catch { return out }
  for (const name of names) {
    if (name === 'node_modules' || name === '.git') continue
    const p = join(dir, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) walkFiles(p, out)
    else out.push(p)
  }
  return out
}

/** 输出里有没有栈帧：有栈 = 不可诊断（人看到的是天书，不是"下一步该干什么"）。 */
function looksLikeStack(text) {
  const t = String(text || '')
  return /\n\s+at\s+[^\n]+\n/.test(t + '\n') || /node:internal\/modules/.test(t)
}

// ─────────────────────────── ① 信号码闭环 ───────────────────────────
// 防的事故：节点用了一个字典里没有的码，下游 agent 照着"不存在的指令"干活；
// 或字典里躺着一个从来没被任何发码点发出的码，agent 按字典等一个永远不会来的指令。
async function checkSignalCodes(root) {
  const dictPath = join(root, 'harness', 'signals.json')
  if (!existsSync(dictPath)) return fail('缺 harness/signals.json')
  const dict = readJson(dictPath)
  if (!dict || typeof dict.codes !== 'object' || !dict.codes) return fail('signals.json 形状不对（缺 codes）')
  const dictCodes = Object.keys(dict.codes)
  if (!dictCodes.length) return fail('signals.json 里一个码都没有')
  const pipePath = join(root, 'harness', 'pipeline.mjs')
  const pipeSrc = readText(pipePath)
  if (!pipeSrc) return fail('读不到 harness/pipeline.mjs')

  // 前向：pipeline 里出现的每个 3 位码（code / nextCode）都必须在字典里
  const referenced = new Set()
  for (const m of pipeSrc.matchAll(/(?:next)?code\s*:\s*'(\d{3})'/g)) referenced.add(m[1])
  for (const m of pipeSrc.matchAll(/(?:next)?code\s*=\s*'(\d{3})'/g)) referenced.add(m[1])
  const unknown = [...referenced].filter((c) => !dictCodes.includes(c)).sort()

  // 反向：字典里的任务码段（0/1/3/4）至少要有一个"发码点"在用。
  // 发码点 = 节点表里的 code，或引擎源码里的 code 字面量（含三元表达式里的码）。
  const harnessFiles = walkFiles(join(root, 'harness')).filter((f) => /\.(mjs|js|cjs)$/.test(f))
  const emitted = new Set()
  for (const f of harnessFiles) {
    const src = readText(f)
    if (!src) continue
    for (const m of src.matchAll(/(?:next)?code\s*[:=]\s*'(\d{3})'/g)) emitted.add(m[1])
    for (const m of src.matchAll(/\?\s*'(\d{3})'\s*:\s*'(\d{3})'/g)) { emitted.add(m[1]); emitted.add(m[2]) }
  }
  for (const c of referenced) emitted.add(c)
  // 字典允许"预留码"：语义先定、暂时没接线（signals.json 里写 reserved:true + reservedWhy）。
  // 这类码只告警，不算 FAIL —— 否则每加一个未来要用的语义都会把 doctor 判红。
  const dictEntries = (() => {
    try { return JSON.parse(readText(join(root, 'harness', 'signals.json')) || '{}').codes || {} } catch { return {} }
  })()
  const isReserved = (c) => Boolean(dictEntries[c] && dictEntries[c].reserved === true)
  const orphanAll = dictCodes.filter((c) => TASK_SEGMENTS.includes(String(c)[0]) && !emitted.has(c)).sort()
  const orphan = orphanAll.filter((c) => !isReserved(c))
  const reservedOrphan = orphanAll.filter((c) => isReserved(c))
  if (unknown.length) {
    return fail('pipeline 用了字典里没有的码：' + unknown.join(' ') + '（下游会照着一个不存在的指令干活）',
      { unknown, dictCodes })
  }
  if (orphan.length) {
    return fail('字典里有 ' + orphan.length + ' 个码从来没被任何节点/发码点用过：' + orphan.join(' ')
      + '（agent 按字典等一个永远不会来的指令）', { orphan, emitted: [...emitted].sort() })
  }
  if (reservedOrphan.length) {
    return warn('字典 ' + dictCodes.length + ' 码：' + reservedOrphan.length + ' 个是**预留码**（signals.json 标了 reserved:true，暂无人发）：'
      + reservedOrphan.join(' ') + '（属预期；真接线时记得去掉标记）', { reserved: reservedOrphan })
  }
  return ok('字典 ' + dictCodes.length + ' 码，pipeline 引用 ' + referenced.size + ' 个，全部有发码点')
}

// ─────────────────────────── ② 表单可发 ───────────────────────────
// 防的事故：节点 id 带轮次后缀（xxx-r2）而表单键不带，于是 hasForm 永远为假 →
// 表从来没被校验过；或空表被判成通过 / 空表只报了一部分字段（漏掉的字段就是"没人做"）。
export function formKeys(root = DEFAULT_ROOT) {
  const src = readText(join(root, 'harness', 'forms.mjs'))
  const start = src.indexOf('const FORMS = {')
  if (start < 0) return []
  const end = src.indexOf('\n}\n', start)
  const body = src.slice(start, end > 0 ? end : src.length)
  const keys = []
  for (const m of body.matchAll(/^\s{2}'([^']+)':\s*\{/gm)) keys.push(m[1])
  return [...new Set(keys)]
}

function fillValue(field) {
  const t = String((field && field.type) || 'text')
  if (t === 'list') {
    const n = Math.max(1, Number(field.minItems) || 1)
    return Array.from({ length: n }, (_, i) => '条目' + (i + 1))
  }
  if (t === 'number') return 1
  if (t === 'enum') return Array.isArray(field.options) && field.options.length ? field.options[0] : 'x'
  if (t === 'bool') return true
  return '填好了'
}

async function checkForms(root) {
  const keys = formKeys(root)
  if (!keys.length) return fail('forms.mjs 里解析不出任何表单 key（FORMS 形状变了？）')
  let f
  try { f = await importModule(join(root, 'harness', 'forms.mjs')) } catch (e) { return fail('forms.mjs 载入失败：' + msgOf(e)) }
  for (const fn of ['formKey', 'hasForm', 'blankForm', 'writeBlankForm', 'checkForm']) {
    if (typeof f[fn] !== 'function') return fail('forms.mjs 没导出 ' + fn + '()')
  }
  const KINDS = ['manager', 'human', 'worker']
  const problems = []
  let cases = 0
  for (const key of keys) {
    for (const kind of KINDS) {
      cases += 1
      const id = key + '-r1'
      const tag = kind + '/' + id
      if (f.formKey(id) !== key) { problems.push(tag + '：formKey 归一出 ' + f.formKey(id) + '，不是 ' + key); continue }
      if (!f.hasForm(id)) { problems.push(tag + '：hasForm 为假（带着轮次后缀的 id 查不到表）'); continue }
      const blank = f.blankForm(id)
      // 2026-11-24：加了 optional 字段（备注/下一轮建议）后，空表不再报它们——
      // 不变量改成「空表必须报出**每个必填**字段」，可选字段按语义就不该报。
      const labels = blank && Array.isArray(blank.fields)
        ? blank.fields.filter((x) => x.optional !== true).map((x) => String(x.label))
        : []
      if (!labels.length) { problems.push(tag + '：blankForm 为空（发不出表）'); continue }
      const tmp = mkdtempSync(join(tmpdir(), 'sl-doctor-form-'))
      f.writeBlankForm(tmp, id)
      const empty = f.checkForm(tmp, id)
      for (const lb of labels) {
        if (!empty.some((p) => String(p).includes(lb))) problems.push(tag + '：空表没报字段「' + lb + '」（漏字段 = 没人做）')
      }
      // 反过来：填满了必须放行（否则表填了也过不去 = 假门）
      const filled = Object.assign({}, blank, {
        fields: blank.fields.map((x) => Object.assign({}, x, { value: fillValue(x) })),
      })
      writeFileSync(join(tmp, 'forms', id + '.json'), JSON.stringify(filled, null, 2), 'utf8')
      const passed = f.checkForm(tmp, id)
      if (passed.length) problems.push(tag + '：填满了仍被挡（' + passed[0] + '）')
    }
  }
  if (problems.length) {
    return fail(problems.length + ' 处表单契约不成立（例：' + problems.slice(0, 3).join('；') + '）', { problems })
  }
  return ok(keys.length + ' 个表单 × 3 种节点 = ' + cases + ' 例：空表逐字段报未填、填满放行')
}

// ─────────────────────────── ③ 票面与产物自洽 ───────────────────────────
// 防的事故：某个节点在"没有产物"时把异常抛到终端（栈）而不是给人一句"下一步该谁做什么"；
// 或 step 的退出码跑到约定之外（票泵只认 0/1/10/11，多一个码就整条链停摆）。
function mkStepRun(budget) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-doctor-run-'))
  writeFileSync(join(dir, 'budget.json'), JSON.stringify(budget, null, 2), 'utf8')
  writeFileSync(join(dir, 'requirement.md'), '# 自检用需求（不含任何业务）\n', 'utf8')
  return dir
}
function markDone(runDir, node) {
  mkdirSync(join(runDir, 'stages'), { recursive: true })
  writeFileSync(join(runDir, 'stages', node.id + '.json'), JSON.stringify({
    stage: node.id, status: 'done', code: node.code, by: 'pipeline', at: new Date().toISOString(),
  }, null, 2), 'utf8')
}
/**
 * 一次 step 的合同：不抛栈、退出码在 {0,10,11,1} 里、10/11 必须写明"下一步该谁做什么"。
 * @param expectId 期望停在这个节点（10/11 时输出必须点名它）
 */
function judgeStep(label, res, problems, expectId) {
  const code = res.status
  const out = String(res.stdout || '')
  const err = String(res.stderr || '')
  if (code === null) { problems.push(label + '：step 没跑起来（' + (res.error ? msgOf(res.error) : '超时') + '）'); return }
  if (![0, 1, 10, 11].includes(code)) problems.push(label + '：step 退出码 ' + code + ' 不在 {0,1,10,11}')
  if (looksLikeStack(out + err)) problems.push(label + '：输出里有调用栈（人要的是"下一步该谁做什么"，不是栈）')
  if (code !== 0 && !out.trim()) problems.push(label + '：非 0 退出却一句话都没说（不可诊断）')
  if (code === 10) {
    if (!/需要执行节点：\S+/.test(out)) problems.push(label + '：exit 10 却没说要执行哪个节点')
    if (!/票：/.test(out)) problems.push(label + '：exit 10 却没给票面路径')
    if (expectId && !out.includes(expectId)) problems.push(label + '：exit 10 说的节点不是 ' + expectId)
  }
  if (code === 11) {
    if (!/等待用户：\S+/.test(out)) problems.push(label + '：exit 11 却没说在等谁、从哪提交')
    if (expectId && !out.includes(expectId)) problems.push(label + '：exit 11 说的节点不是 ' + expectId)
  }
}

async function checkTickets(root) {
  const pipePath = join(root, 'harness', 'pipeline.mjs')
  if (!existsSync(pipePath)) return fail('缺 harness/pipeline.mjs')
  let pipeline
  try { pipeline = await importModule(pipePath) } catch (e) { return fail('pipeline.mjs 载入失败：' + msgOf(e)) }
  if (typeof pipeline.allNodes !== 'function') return fail('pipeline.mjs 没导出 allNodes()（自检拿不到节点表）')
  const BUDGET = { research: 'low', maxRounds: 1, useCritic: false, userReview: true, resupply: true, split: false, probe: false }
  const baseRun = mkStepRun(BUDGET)
  let nodes = []
  try { nodes = pipeline.allNodes(baseRun).nodes } catch (e) { return fail('allNodes 抛错：' + msgOf(e)) }
  if (!nodes.length) return fail('节点表是空的')

  const problems = []
  const codes = { 0: 0, 1: 0, 10: 0, 11: 0 }
  const judge = (label, res, expectId) => { judgeStep(label, res, problems, expectId); if (codes[res.status] !== undefined) codes[res.status] += 1 }
  // ① 空 run 连跑三次：缺产物时必须是可诊断文案，码不许乱跑
  const emptyRun = mkStepRun(BUDGET)
  for (let i = 0; i < 3; i += 1) judge('空 run 第 ' + (i + 1) + ' 次 step', runNode(root, 'harness/pipeline.mjs', ['step', '--run', emptyRun]), null)

  // ② 逐个节点：把前面的节点（含闸）都标 done，让当前节点正好是它
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i]
    if (n.virtual) continue
    const runDir = mkStepRun(BUDGET)
    for (const p of nodes.slice(0, i)) markDone(runDir, p)
    judge('节点 ' + n.id, runNode(root, 'harness/pipeline.mjs', ['step', '--run', runDir]), n.id)
    // 程序节点额外一次"缺产物"：闸/程序节点要给出可诊断文案，而不是栈
    if (n.kind === 'program') {
      const runDir2 = mkStepRun(BUDGET)
      for (const p of nodes.slice(0, i)) if (!p.virtual) markDone(runDir2, p)
      judge('节点 ' + n.id + '（缺产物）', runNode(root, 'harness/pipeline.mjs', ['step', '--run', runDir2]), null)
    }
  }
  const agent = nodes.filter((n) => !n.virtual).length
  const spread = '0×' + codes[0] + ' / 1×' + codes[1] + ' / 10×' + codes[10] + ' / 11×' + codes[11]
  if (!codes[10] || !codes[11]) problems.push('这次 sweep 只跑到 0×' + codes[0] + '/1×' + codes[1] + '/10×' + codes[10] + '/11×' + codes[11] + '：出票/等人两条路没被覆盖')
  if (problems.length) {
    return fail(problems.length + ' 处不成立（例：' + problems.slice(0, 2).join('；') + '）', { problems })
  }
  return ok('空 run 3 次 + 逐节点 ' + agent + ' 个：不抛栈、码只可能是 0/1/10/11（' + spread + '）、出票写明下一步')
}

// ─────────────────────────── ④ 判据有量法或显式 noMetric ───────────────────────────
// 防的事故：判据写了 target 却没人能复算（"凭空编的指标"），或写了 noMetric 却没写理由；
// 于是整轮跑完，验收表上一条都没被真的量过 —— 闭环变成走过场。
async function checkIntentRules(root) {
  const pipePath = join(root, 'harness', 'pipeline.mjs')
  let pipeline
  try { pipeline = await importModule(pipePath) } catch (e) { return fail('pipeline.mjs 载入失败：' + msgOf(e)) }
  const checks = pipeline.checks
  if (!checks || typeof checks.intent !== 'function') return fail('pipeline.mjs 没导出 checks.intent()')

  const dir = mkdtempSync(join(tmpdir(), 'sl-doctor-intent-'))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'low', maxRounds: 1, probe: false }), 'utf8')
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ findings: [], extracted: [] }), 'utf8')
  const run = (criteria) => {
    writeFileSync(join(dir, 'intent.json'), JSON.stringify({
      restate: '自检用', confirmed: true,
      anchors: [{ kind: 'text', ref: 'x', why: '自检' }],
      criteria,
    }), 'utf8')
    try { return checks.intent(dir) } catch (e) { return ['抛错：' + msgOf(e)] }
  }
  const hit = (list, id) => (Array.isArray(list) ? list : []).some((p) => String(p).includes(id))
  const problems = []

  // ④-1 只有 target、**连指标名都没有**、也没写量法 → 必须报错
  //     （写了 metric 的判据由 2.3 的 MEASURE_V 闸负责"能不能量"，1.10 只管"交没交代怎么量"）
  const ONLY_TARGET = 'SELFTEST-ONLY-TARGET'
  const r1 = run([{ id: ONLY_TARGET, target: 0.5, dir: 'lower' }])
  if (!hit(r1, ONLY_TARGET)) problems.push('只有 target、没 metric 也没写 howMeasured/userWords 的判据没被报错（' + JSON.stringify(r1) + '）')

  // ④-2 标了 noMetric:true 却没写理由（howMeasured/how 为空）→ 必须报错
  const NM_EMPTY = 'SELFTEST-NOMETRIC-NO-REASON'
  const r2 = run([{ id: NM_EMPTY, noMetric: true }])
  if (!hit(r2, NM_EMPTY)) problems.push('标了 noMetric:true 却没写理由的判据没被报错（' + JSON.stringify(r2) + '）')

  // 反面对照：写清楚量法的判据不许被这两条误伤（否则闸是"一律拦"，不是"看条件拦"）
  const GOOD = 'SELFTEST-GOOD'
  const r3 = run([{ id: GOOD, metric: 'selftestMetric', target: 0.5, dir: 'lower', howMeasured: '按自检口径量一遍' }])
  if (hit(r3, GOOD)) problems.push('写清了 howMeasured 的判据也被拦（闸变成一律拦）：' + JSON.stringify(r3))
  const NM_OK = 'SELFTEST-NOMETRIC-OK'
  const r4 = run([{ id: NM_OK, noMetric: true, howMeasured: '只能人看，按参考图对照' }])
  if (hit(r4, NM_OK)) problems.push('noMetric 写了理由仍被拦：' + JSON.stringify(r4))

  if (problems.length) return fail(problems.join('；'), { cases: { r1, r2, r3, r4 } })
  return ok('两条闸都在：缺量法要报错、noMetric 无理由要报错，写清楚的不误伤')
}

// ─────────────────────────── ⑤ 规则有回归 ───────────────────────────
// 防的事故：阈值规则（崩坏自检的每条规则、验收的每种判定）只有实现没有回归；
// 下一个人改阈值/改判定时没有任何测试会红，于是"改坏了"要等真机出废图才发现。
function cjkTokens(text) {
  const out = []
  for (const m of String(text).matchAll(/[\u4e00-\u9fa5]{2,}/g)) out.push(m[0])
  return out
}

/** 从 pipeline 的 checks.verified 里抽出"判定消息"（判据级结论 + 崩坏自检结论）。 */
export function verifiedVerdicts(root = DEFAULT_ROOT) {
  const src = readText(join(root, 'harness', 'pipeline.mjs'))
  const start = src.indexOf('  verified(dir) {')
  if (start < 0) return []
  const end = src.indexOf('\n  },\n', start)
  const body = src.slice(start, end > 0 ? end : src.length)
  const out = new Set()
  // crash.push('崩坏自检...：' ...) → 崩坏自检 / 崩坏自检不通过
  for (const m of body.matchAll(/crash\.push\('([^']*)'/g)) {
    for (const tok of cjkTokens(m[1])) out.add(tok)
  }
  // out.push('判据 ' + 判据名 + ' 出带：' ...) → 出带 / 边缘通过 / 量测抛错 / 量测结果不是数
  for (const m of body.matchAll(/'判据 '\s*\+\s*[^+]*?\+\s*'([^']*)'/g)) {
    const tail = m[1].replace(/^[\s：:]+/, '').split(/[：:]/)[0].trim()
    if (tail) out.add(tail)
  }
  return [...out]
}

async function checkRuleRegression(root) {
  const problems = []
  // ⑤-1 崩坏自检的每个阈值键，都要有测试按名字引用（可 grep 文本）
  let RULES = null
  try { RULES = (await importModule(join(root, 'harness', 'crash-check.mjs'))).RULES } catch (e) { return fail('crash-check.mjs 载入失败：' + msgOf(e)) }
  if (!RULES || typeof RULES !== 'object') return fail('crash-check.mjs 没导出 RULES')
  const testDir = join(root, 'test')
  // 插件是按 files 白名单打包的：安装副本里本来就没有 test/（开发仓才有）。
  // 这种情况不是"规则没回归"，而是"这台机器上没有回归可查"——降级成告警，别把安装包判红。
  if (!existsSync(testDir)) {
    return warn('没有 test/ 目录（这是安装副本，or 没带测试）：规则回归请在开发仓里查',
      { hint: '在仓库根跑 node harness/doctor.mjs' })
  }
  const testFiles = walkFiles(testDir).filter((f) => /\.(mjs|js|cjs)$/.test(f))
  const testText = testFiles.map((f) => readText(f)).join('\n')
  const missingRules = Object.keys(RULES).filter((k) => !testText.includes(k)).sort()
  if (missingRules.length) {
    problems.push('RULES 里这些键没有任何测试按名字引用：' + missingRules.join(' ') + '（改坏了没人会红）')
  }
  // ⑤-2 验收的每种判定消息，同理
  const verdicts = verifiedVerdicts(root)
  if (!verdicts.length) problems.push('从 checks.verified 里抽不出任何判定消息（判定改名字了？）')
  const missingVerdicts = verdicts.filter((v) => !testText.includes(v)).sort()
  if (missingVerdicts.length) {
    problems.push('验收判定没有回归测试：' + missingVerdicts.join(' '))
  }
  if (problems.length) return fail(problems.join('；'), { RULES: Object.keys(RULES).length, verdicts })
  return ok('RULES ' + Object.keys(RULES).length + ' 键 + 验收判定 ' + verdicts.length + ' 种，都有测试引用')
}

// ─────────────────────────── ⑥ 无绝对盘符路径 ───────────────────────────
// 防的事故：开发机的绝对路径（盘符 + 反斜杠或斜杠）被抄进 harness/skills/lib，
// 换一台机器（或换个人）整条链路的第一步就读不到文件，而且报错像是"文件不存在"。
const DRIVE_RE = /(^|[^A-Za-z0-9+.\-_])([A-Za-z]:[\\/])/g

async function checkAbsolutePaths(root) {
  const dirs = ['harness', 'skills', 'lib']
  const hits = []
  for (const d of dirs) {
    const base = join(root, d)
    if (!existsSync(base)) continue
    for (const f of walkFiles(base)) {
      const ext = extname(f).toLowerCase()
      if (!TEXT_EXT.has(ext)) continue
      let st
      try { st = statSync(f) } catch { continue }
      if (st.size > 2 * 1024 * 1024) continue
      const lines = readText(f).split(/\r?\n/)
      for (let i = 0; i < lines.length; i += 1) {
        DRIVE_RE.lastIndex = 0
        if (DRIVE_RE.test(lines[i])) {
          hits.push({ file: f.slice(root.length + 1).split('\\').join('/'), line: i + 1, doc: ext === '.md', text: lines[i].trim().slice(0, 120) })
        }
      }
    }
  }
  const bad = hits.filter((h) => !h.doc)
  const docs = hits.filter((h) => h.doc)
  const fmt = (h) => h.file + ':' + h.line + ' → ' + h.text
  if (bad.length) {
    return fail(bad.length + ' 处源码里有绝对盘符路径（' + fmt(bad[0]) + '）——换台机器第一步就读不到文件',
      { code: bad, docs })
  }
  if (docs.length) {
    return warn(docs.length + ' 处文档里有绝对盘符路径（示例可以，别让人照抄）：' + fmt(docs[0]), { docs })
  }
  return ok('harness/ skills/ lib/ 里没有绝对盘符路径')
}

// ─────────────────────────── ⑦ 输入指纹敏感 ───────────────────────────
// 防的事故（两头都致命）：
//   · 该敏感的漏了（表单/用户评审/已交活阶段）→ 票泵以为"没进展"，表单填完了也永远不再跑 step，整单卡死；
//   · 不该敏感的多算了（截图/pump.json/failed 阶段）→ 每次 tick 指纹都变，票泵自己把自己顶到 blocked。
export async function fingerprintProbe(root = DEFAULT_ROOT) {
  const pumpPath = join(root, 'lib', 'pump.js')
  if (!existsSync(pumpPath)) throw new Error('缺 lib/pump.js')
  const pump = await importModule(pumpPath)
  if (typeof pump.startPump !== 'function') throw new Error('lib/pump.js 没导出 startPump()，拿不到指纹')

  const work = mkdtempSync(join(tmpdir(), 'sl-doctor-sig-'))
  const runsRoot = join(work, 'runs')
  const stubHarness = join(work, 'stub-harness')
  const runDir = join(runsRoot, 'r1')
  for (const d of [join(runDir, 'forms'), join(runDir, 'stages'), join(runDir, 'shots'), stubHarness]) mkdirSync(d, { recursive: true })
  writeFileSync(join(stubHarness, 'pipeline.mjs'), "console.log('需要执行节点：doctor-stub'); process.exit(10)\n", 'utf8')

  const files = {
    order: join(runDir, 'order.json'),
    form: join(runDir, 'forms', 'x.json'),
    review: join(runDir, 'user-review.json'),
    done: join(runDir, 'stages', 'a.json'),
    failed: join(runDir, 'stages', 'b.json'),
    shot: join(runDir, 'shots', 'a.png'),
  }
  const T0 = 1600000000000
  const put = (p, obj, atMs) => {
    writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2), 'utf8')
    const t = new Date(atMs || T0)
    try { utimesSync(p, t, t) } catch { /* 改不动时间戳就靠内容差异 */ }
  }
  put(files.order, { id: 'doctor-fixture', session: 'doctor-session' })
  put(files.form, { stage: 'forms/x', fields: [{ id: 'a', value: '初始' }] })
  put(files.review, { seen: '初始', comments: [] })
  put(files.done, { stage: 'stages/a', status: 'done', code: '001', at: '2026-01-01T00:00:00.000Z' })
  put(files.failed, { stage: 'stages/b', status: 'failed', code: '420', problems: ['初始'] })
  put(files.shot, 'PNG-INITIAL-PLACEHOLDER')

  // 指纹函数：pump 有导出就直接调它（最便宜、也最直接）；没导出就走真实的票泵 tick，
  // 从它写下的 pump.json 里把指纹读回来 —— 换实现也不用改这个自检。
  const sigFn = typeof pump.progressSignature === 'function' ? pump.progressSignature
    : typeof pump.sigOf === 'function' ? pump.sigOf : null
  const statePath = join(runDir, 'pump.json')
  async function measure() {
    const boot = 'BOOTSTRAP-' + Math.random().toString(16).slice(2)
    // 每次测量都重写 pump.json（内容与 mtime 都变）：它自己就是 volatile 的代表，重写它不该影响指纹
    put(statePath, { at: '1970-01-01T00:00:00.000Z', code: -1, node: '', sig: boot })
    if (sigFn) return String(sigFn(runDir))
    const stop = pump.startPump({
      harnessDir: stubHarness, runsRoot,
      notifyAgent: async () => ({ ok: true }),
      log: () => {},
      intervalMs: 3600000,
    })
    try {
      const deadline = Date.now() + 20000
      while (Date.now() < deadline) {
        const st = readJson(statePath)
        if (st && typeof st.sig === 'string' && st.sig !== boot && st.code === 10) return st.sig
        await sleep(10)
      }
      throw new Error('票泵没在预期时间内写出 pump.json（拿不到指纹）')
    } finally {
      try { stop() } catch { /* 关不掉也不影响测量 */ }
    }
  }

  const base = await measure()
  const again = await measure()                       // 同状态再测一次：指纹必须稳定（pump.json 两次都被重写）
  const mutate = async (p, obj) => { put(p, obj, T0 + 100000); const v = await measure(); return v }

  const sForm = await mutate(files.form, { stage: 'forms/x', fields: [{ id: 'a', value: '改过了' }] })
  put(files.form, { stage: 'forms/x', fields: [{ id: 'a', value: '初始' }] })
  const sReview = await mutate(files.review, { seen: '改过了', comments: [] })
  put(files.review, { seen: '初始', comments: [] })
  const sDone = await mutate(files.done, { stage: 'stages/a', status: 'done', code: '001', at: '2026-02-02T00:00:00.000Z' })
  put(files.done, { stage: 'stages/a', status: 'done', code: '001', at: '2026-01-01T00:00:00.000Z' })
  const sShot = await mutate(files.shot, 'PNG-CHANGED-PLACEHOLDER')
  put(files.shot, 'PNG-INITIAL-PLACEHOLDER')
  const sFailed = await mutate(files.failed, { stage: 'stages/b', status: 'failed', code: '420', problems: ['改过了'] })
  put(files.failed, { stage: 'stages/b', status: 'failed', code: '420', problems: ['初始'] })

  return {
    stable: base === again,
    sensitive: {
      forms: sForm !== base,
      userReview: sReview !== base,
      doneStage: sDone !== base,
      shots: sShot !== base,
      failedStage: sFailed !== base,
    },
    mode: sigFn ? 'exported' : 'tick',
    sigs: { base, again, form: sForm, review: sReview, done: sDone, shot: sShot, failed: sFailed },
  }
}

async function checkFingerprint(root) {
  let probe
  try { probe = await fingerprintProbe(root) } catch (e) { return fail('指纹实测跑不起来：' + msgOf(e)) }
  const { sensitive, stable } = probe
  const problems = []
  if (!stable) problems.push('同一状态连测两次指纹就不一样（票泵会以为自己一直在进展）')
  if (!sensitive.forms) problems.push('改 forms/*.json 指纹不变（表单填完了票泵也不会再跑 step —— 整单卡死）')
  if (!sensitive.userReview) problems.push('改 user-review.json 指纹不变（用户评审提交后不推进）')
  if (!sensitive.doneStage) problems.push('改已交活阶段的 at 指纹不变（交活后不推进）')
  if (sensitive.shots) problems.push('改 shots/*.png 指纹变了（执行员每抓一帧就把票泵顶一轮）')
  if (sensitive.failedStage) problems.push('改 failed 阶段指纹变了（失败信号每 tick 重写 → 自己把自己顶到 blocked）')
  if (problems.length) return fail(problems.join('；'), { probe })
  return ok('指纹覆盖表单/评审/已交活阶段，对截图/failed/pump.json 不敏感（测法：' + (probe.mode === 'exported' ? '直接调 pump 导出函数' : '跑真实票泵 tick 读回状态') + '）', { probe })
}

// ─────────────────────────── --run 现场检查 ───────────────────────────
// 防的事故：静态不变量都对，但某个 run 已经卡在"交了活表单没填"或"证据包里引用的帧不存在"上，
// 而链路上没人看得见 —— 现场检查把这个 run 现在的自洽性摊开。
export async function runSiteChecks(root, runDir) {
  const results = []
  const dir = resolve(runDir)
  if (!existsSync(dir)) {
    results.push(['现场：run 目录', fail('目录不存在：' + dir)])
    return results
  }
  const dict = readJson(join(root, 'harness', 'signals.json'))
  const dictCodes = dict && dict.codes ? Object.keys(dict.codes) : []
  let pipeline = null
  try { pipeline = await importModule(join(root, 'harness', 'pipeline.mjs')) } catch (e) { /* 下面统一报 */ }
  if (!pipeline || typeof pipeline.allNodes !== 'function') {
    results.push(['现场：节点表', fail('pipeline.mjs 载入失败或没导出 allNodes()')])
    return results
  }
  let nodes = []
  let budget = null
  try { const r = pipeline.allNodes(dir); nodes = r.nodes; budget = r.budget } catch (e) {
    results.push(['现场：节点表', fail('allNodes 抛错：' + msgOf(e))])
    return results
  }
  // U6（2026-11-23）：人节点表的「来源」与「吐槽窗口」。
  // 事故：2.4b 被 agent 在对话里口头问完、直接写文件，用户既没验收也没吐槽。
  {
    const formsDir = join(dir, 'forms')
    const humanIds = new Set(nodes.filter((n) => n.kind === 'human').map((n) => n.id))
    const bad = []
    if (existsSync(formsDir)) {
      for (const f of readdirSync(formsDir).filter((x) => x.endsWith('.json'))) {
        const id = f.replace(/\.json$/, '')
        if (!humanIds.has(id)) continue
        const form = readJson(join(formsDir, f))
        if (!form || !Array.isArray(form.fields)) continue
        const filled = form.fields.some((x) => x.value !== null && !(Array.isArray(x.value) && x.value.length === 0) && String(x.value) !== '')
        if (!filled) continue
        if (form.filledBy === 'agent') bad.push(id + '（agent 代填）')
        if (!form.fields.some((x) => x.id === 'comments' || x.id === 'notes')) bad.push(id + '（没有吐槽窗口）')
      }
    }
    results.push(['现场：人节点表来源与吐槽窗口', bad.length ? warn('这些表不是用户亲手填的或缺吐槽通道：' + bad.join('、')) : ok('人节点表带 filledBy 标记且都有吐槽窗口')])
  }
  // 节点表：id 不许重、码要在字典里
  const seenIds = new Set()
  const dup = []
  for (const n of nodes) { if (seenIds.has(n.id)) dup.push(n.id); seenIds.add(n.id) }
  const badCode = nodes.filter((n) => n.code && dictCodes.length && !dictCodes.includes(String(n.code))).map((n) => n.id + '(' + n.code + ')')
  const nodeProblems = []
  if (!nodes.length) nodeProblems.push('节点表是空的')
  if (dup.length) nodeProblems.push('节点 id 重复：' + dup.join(' '))
  if (badCode.length) nodeProblems.push('节点用了字典里没有的码：' + badCode.join(' '))
  results.push(['现场：节点表（' + nodes.length + ' 个节点）', nodeProblems.length
    ? fail(nodeProblems.join('；'))
    : ok('id 唯一、码都在字典里，maxRounds=' + (budget && budget.maxRounds))])

  // 现场：交了活的带表节点，表必须齐（checkForm 为空）
  let formsMod = null
  try { formsMod = await importModule(join(root, 'harness', 'forms.mjs')) } catch { formsMod = null }
  if (formsMod && typeof formsMod.hasForm === 'function') {
    const problems = []
    let checked = 0
    for (const n of nodes) {
      if (!formsMod.hasForm(n.id)) continue
      const sig = readJson(join(dir, 'stages', n.id + '.json'))
      if (!sig || sig.status !== 'done') continue
      checked += 1
      const bad = formsMod.checkForm(dir, n.id)
      if (bad.length) problems.push(n.id + '：' + bad[0])
    }
    const badNodes = problems.map((p) => String(p).split('：')[0])
    results.push(['现场：已交活节点的表单（' + checked + ' 个）', problems.length
      ? fail(badNodes.length + ' 个节点交了活但表不齐：' + badNodes.join(' ') + '（首例：' + problems[0] + '）', { problems })
      : ok(checked ? '都已填满' : '这个 run 还没有交过带表的节点')])
  }

  // 现场：证据包引用的文件都得在
  const missing = []
  const v = readJson(join(dir, 'verify.json'))
  if (v && Array.isArray(v.shots)) {
    for (const s of v.shots) {
      const name = String(s || '').trim()
      if (!name) continue
      if (!existsSync(join(dir, name))) missing.push('verify.shots → ' + name)
    }
  }
  const d = readJson(join(dir, 'deliver.json'))
  if (d) {
    const arts = []
    if (Array.isArray(d.artifacts)) for (const a of d.artifacts) arts.push(typeof a === 'string' ? a : (a && (a.path || a.file || a.ref)) || '')
    if (d.finalShot) arts.push(String(d.finalShot))
    for (const a of arts) {
      const name = String(a || '').trim()
      if (!name) continue
      if (!existsSync(join(dir, name))) missing.push('deliver → ' + name)
    }
    if (!Array.isArray(d.suggestion) || d.suggestion.length === 0) missing.push('deliver.suggestion 是空的（没有建议）')
  }
  results.push(['现场：证据包', missing.length
    ? fail('引用的文件/字段不齐：' + missing.slice(0, 3).join('；'))
    : ok(v || d ? 'verify/deliver 引用的文件都在' : '没有 verify.json / deliver.json（还没走到验收或交付）')])

  // 现场：信号文件的码必须合法
  const badSignals = []
  let sigFiles = []
  try { sigFiles = readdirSync(join(dir, 'stages')).filter((f) => f.endsWith('.json')) } catch { sigFiles = [] }
  for (const f of sigFiles) {
    const rec = readJson(join(dir, 'stages', f))
    if (!rec) { badSignals.push(f + '（不是合法 JSON）'); continue }
    if (rec.code !== undefined && dictCodes.length && !dictCodes.includes(String(rec.code))) badSignals.push(f + '（码 ' + rec.code + ' 不在字典里）')
  }
  results.push(['现场：信号码（' + sigFiles.length + ' 个）', badSignals.length
    ? fail(badSignals.slice(0, 3).join('；'))
    : ok('信号里的码都在字典里')])

  // 现场：判据口径三件（D1 阈值对参考校准 / D2 measured 带口径 / D4 新字段语义）
  // 放在证据包之后：先看"该有的文件在不在"，再判"里面的数说不说得清"。
  const siteChecks = [
    ['现场：判据新字段语义（frames/aggregate/band）', () => checkCriteriaFields(root, dir)],
    ['现场：阈值对参考校准', () => checkBandCalibration(dir)],
    ['现场：verify 量值带口径', () => checkMeasuredCaliber(dir)],
  ]
  for (const [name, fn] of siteChecks) {
    let r
    try { r = await fn() } catch (e) { r = fail('自检本身抛错：' + msgOf(e)) }
    results.push([name, r])
  }
  return results
}

// ─────────────────────── ⑧ 阈值必须对参考同口径校准（D1） ───────────────────────
// 防的事故（2026-11-20 实战）：判据把「云底比云顶暗 ≥0.15」写进 band，来源写「参考实测」，
// 而同口径的参考实测只有 0.046/0.056 —— **阈值比参考自己还严**，执行员怎么调都过不了。
// 规则：声明了「参考」的 band，必须能在 research.extracted 找到**同指标同口径**的 [min,max]，
//      而且参考实测自己得先落在这条 band 里（方向按 lower/upper/two-sided 判）。
const REF_CLAIM_RE = /参考|参照|校准|reference|ref[-\s]?probe/i
// 「与参考无关」这类否认不该被当成声明（否则写清楚"需求阈值，不来自参考"的判据反而挨报）
const REF_DENY_RE = /与参考无关|非参考|无参考|不(?:是|来自|取自|依据|看|用|参考)(?:自|于)?参考/

/** 口径归一：字符串/对象都压成可比较的小写串（对象取 id/name/caliber/label）。 */
export function caliberId(x) {
  if (x === null || x === undefined) return ''
  if (typeof x === 'string') return x.trim().replace(/\s+/g, ' ').toLowerCase()
  if (typeof x === 'object') {
    for (const k of ['id', 'name', 'caliber', 'label']) {
      const v = x[k]
      if (typeof v === 'string' && v.trim()) return v.trim().replace(/\s+/g, ' ').toLowerCase()
    }
    return ''
  }
  return String(x).trim().toLowerCase()
}

/** 这条判据有没有声称"阈值是对参考校准过的"（band.source 提到参考，或带 calibratedFrom）。 */
export function claimsReferenceCalibration(c) {
  if (!c || typeof c !== 'object') return false
  const from = c.calibratedFrom
  if (from !== null && from !== undefined && (typeof from === 'object' ? Boolean(caliberId(from)) : String(from).trim() !== '')) return true
  const b = c.band && typeof c.band === 'object' ? c.band : {}
  const src = String(b.source || '')
  if (!src.trim()) return false
  if (REF_DENY_RE.test(src)) return false
  return REF_CLAIM_RE.test(src) || REF_CLAIM_RE.test(String(c.caliber || ''))
}

/**
 * 纯函数：给定 intent + research，列出「阈值无参考依据 / 口径不明 / 比参考还严」的判据。
 * 只报声称了参考的 band（没声称的由 D4 管形状、由人自己负责）。
 * @returns {{id:string, metric:string, why:string}[]}
 */
export function bandCalibrationProblems(intent, research) {
  const crit = intent && Array.isArray(intent.criteria) ? intent.criteria : []
  const ext = research && Array.isArray(research.extracted) ? research.extracted : []
  const problems = []
  for (const c of crit) {
    if (!c || typeof c !== 'object' || !c.band || typeof c.band !== 'object' || Array.isArray(c.band)) continue
    if (!claimsReferenceCalibration(c)) continue
    const b = c.band
    const metric = String(c.metric || c.id || '')
    const id = String(c.id || metric || '(无id)')
    const min = Number(b.min), max = Number(b.max)
    if (!Number.isFinite(min) || !Number.isFinite(max)) continue   // 形状不合法归 D4，别在这里重复报
    const wantCal = caliberId(b.caliber || c.caliber || (typeof c.calibratedFrom === 'object' ? c.calibratedFrom : ''))
    const cands = ext.filter((e) => e && typeof e === 'object'
      && String(e.what || '') === metric
      && Number.isFinite(Number(e.min)) && Number.isFinite(Number(e.max)))
    const fmt = (v) => String(Math.round(Number(v) * 10000) / 10000)
    if (!cands.length) {
      problems.push({ id, metric, why: '阈值无参考依据（写清口径来源或去掉"参考"字样）：research.extracted 里没有 ' + (metric || '(空 metric)') + ' 的实测区间' })
      continue
    }
    let picked = null
    if (wantCal) {
      picked = cands.find((e) => caliberId(e.caliber) === wantCal) || null
      if (!picked) {
        const got = [...new Set(cands.map((e) => caliberId(e.caliber)).filter(Boolean))].slice(0, 4)
        problems.push({ id, metric, why: '阈值无参考依据（同指标不同口径）：band 的 caliber=' + wantCal + '，research.extracted 里 ' + metric + ' 只有 ' + (got.length ? got.join(' / ') : '没写 caliber 的实测') })
        continue
      }
    } else {
      const cals = [...new Set(cands.map((e) => caliberId(e.caliber)).filter(Boolean))]
      if (cals.length > 1) {
        problems.push({ id, metric, why: '阈值口径不明：research.extracted 里 ' + metric + ' 有 ' + cals.length + ' 个口径（' + cals.slice(0, 4).join(' / ') + '），band 没写 caliber（写清用哪个）' })
        continue
      }
      picked = cands.find((e) => !caliberId(e.caliber)) || cands[0]
    }
    // 原始事故：参考自己都过不了这条判据 —— 阈值比参考还严
    const dirn = String(c.dir || c.direction || 'two-sided').trim().toLowerCase()
    const refMin = Number(picked.min), refMax = Number(picked.max)
    const tooStrict = dirn === 'lower' ? refMax < min
      : dirn === 'upper' ? refMin > max
        : (refMax < min || refMin > max)
    if (tooStrict) {
      problems.push({ id, metric, why: '阈值比参考还严（参考同口径实测 ' + fmt(refMin) + ' ~ ' + fmt(refMax) + '，判据 band ' + fmt(min) + ' ~ ' + fmt(max) + '，方向 ' + dirn + '）——参考自己都过不了' })
    }
  }
  return problems
}

async function checkBandCalibration(dir) {
  const intent = readJson(join(dir, 'intent.json'))
  if (!intent) return ok('没有 intent.json（还没定稿判据）')
  const research = readJson(join(dir, 'research.json')) || { extracted: [] }
  const problems = bandCalibrationProblems(intent, research)
  if (problems.length) {
    return warn(problems.length + ' 条判据的阈值没有参考依据：' + problems.slice(0, 3).map((p) => p.id + '（' + p.why + '）').join('；'), { problems })
  }
  const claimed = (Array.isArray(intent.criteria) ? intent.criteria : []).filter((c) => c && c.band && claimsReferenceCalibration(c)).length
  return ok(claimed ? claimed + ' 条声称"参考校准"的 band 都能在 research.extracted 找到同口径实测，且参考自己过得了' : '没有判据声称"参考校准"（这条不适用）')
}

// ─────────────────────── ⑨ measured 每个值都要带口径（D2） ───────────────────────
// 防的事故：同一指标三个数打架 —— 白冠长宽比 24.5 vs 1.88（后者把天空/沙滩算进连通块）、
// 湿带 13.2% vs 24.0%（高差 vs 几何行）、brightFrac 0.0005 vs 0.0076（sRGB vs 线性）。
// 口径 = 量法名 + 版本（如 "maskThr0.10/连通块含天空"），写下来才可能被复核。
// 只 WARN 不 FAIL：老单的 measured 全是裸数字，判红等于把历史全废掉。
export function measuredCaliberProblems(verify) {
  const v = verify && typeof verify === 'object' ? verify : {}
  const map = v.measuredCaliber && typeof v.measuredCaliber === 'object' && !Array.isArray(v.measuredCaliber) ? v.measuredCaliber : {}
  const measured = v.measured
  const out = { total: 0, missing: [], conflicts: [], malformed: false }
  if (measured === null || measured === undefined) return out
  if (typeof measured !== 'object' || Array.isArray(measured)) {
    out.malformed = true
    out.missing = ['(measured 不是对象)']
    out.total = 1
    return out
  }
  const keys = Object.keys(measured)
  out.total = keys.length
  for (const k of keys) {
    const val = measured[k]
    const isBox = val && typeof val === 'object' && !Array.isArray(val)
    const ownCal = isBox ? caliberId(val.caliber) : ''
    const mapCal = caliberId(map[k])
    if (ownCal && mapCal && ownCal !== mapCal) {
      out.conflicts.push({ key: k, why: '两处口径打架（measured[key].caliber=' + ownCal + ' / measuredCaliber[key]=' + mapCal + '）' })
    }
    if (!ownCal && !mapCal) {
      out.missing.push(k + (isBox && 'value' in val ? '（值是 {value} 但没有 caliber）' : ''))
    }
  }
  return out
}

async function checkMeasuredCaliber(dir) {
  const verify = readJson(join(dir, 'verify.json'))
  if (!verify) return ok('没有 verify.json（还没走到验收）')
  const r = measuredCaliberProblems(verify)
  if (r.malformed) return warn('verify.measured 不是对象（无法按键核口径）：改成 { 指标: { value, caliber } }', Object.assign({}, r))
  if (!r.total) return ok('verify.measured 是空的（没有量值可核口径）')
  if (r.missing.length || r.conflicts.length) {
    return warn((r.missing.length ? r.missing.length + ' 个量值缺口径：' + r.missing.slice(0, 6).join('、') : '')
      + (r.conflicts.length ? (r.missing.length ? '；' : '') + r.conflicts.length + ' 个量值两处口径不一致：' + r.conflicts.map((x) => x.key).slice(0, 4).join('、') : '')
      + '（写 verify.measuredCaliber[键]=量法名+版本）', r)
  }
  return ok('verify.measured 里 ' + r.total + ' 个量值都带口径')
}

// ─────────────────────── ⑩ 判据新字段白名单与语义（D4） ───────────────────────
// 防的事故：frames / aggregate / band 是 2026-11-20 新加的写法，一上线就没人管字段语义 ——
// frames:[3] 但 verify.shots 只有 2 张、band.min >= band.max、aggregate 写了没人实现的 'mean'，
// 全都会**静默不生效**（判据看着写了，其实没量）。这些都是新字段：老单没有 → 不该判红。
export const ALLOWED_AGGREGATES = ['median']

/** 从 pipeline.mjs 的 MEASURE_V 里解析出「量法 → 需要几张帧」（只读源码，不 import pipeline）。 */
export function measureArity(root = DEFAULT_ROOT) {
  const out = new Map()
  const src = readText(join(root, 'harness', 'pipeline.mjs'))
  const start = src.indexOf('const MEASURE_V = {')
  if (start < 0) return out
  const end = src.indexOf('\n    }', start)
  const body = src.slice(start, end > 0 ? end : src.length)
  for (const chunk of body.split(/\n(?=\s{4,6}[A-Za-z_$][\w$]*:\s)/)) {
    const m = /^\s*([A-Za-z_$][\w$]*):\s/.exec(chunk)
    if (!m) continue
    out.set(m[1], { frames: /frameDiff\(|ctx\.shots/.test(chunk) ? 2 : 1 })
  }
  return out
}

/**
 * 纯函数：判据新字段的语义校验（违规即 FAIL —— 这些字段写错等于"判据看着写了、其实没量"）。
 * @param intent intent.json
 * @param opts {{ arity?: Map<string,{frames:number}>, shots?: string[] }} shots = verify.shots
 * @returns {{id:string, field:string, why:string}[]}
 */
export function criteriaFieldProblems(intent, opts = {}) {
  const arity = opts.arity instanceof Map ? opts.arity : null
  const shots = Array.isArray(opts.shots) ? opts.shots.filter((x) => String(x || '').trim()) : []
  const crit = intent && Array.isArray(intent.criteria) ? intent.criteria : []
  const problems = []
  const push = (id, field, why) => problems.push({ id, field, why })
  for (const c of crit) {
    if (!c || typeof c !== 'object') continue
    const id = String(c.id || c.metric || '(无id)')
    const manual = c.manual === true
    const noMetric = c.noMetric === true
    if (manual && noMetric) push(id, 'manual/noMetric', 'manual 与 noMetric 不能同时为 true（既是"人工判据"又是"没量法"，两边互相甩锅，最后没人量）')
    if (c.band !== undefined && c.band !== null) {
      const b = c.band
      if (typeof b !== 'object' || Array.isArray(b)) {
        push(id, 'band', 'band 必须是 {min,max,source,caliber?} 对象（收到 ' + JSON.stringify(b).slice(0, 40) + '）')
      } else {
        const min = Number(b.min), max = Number(b.max)
        if (!Number.isFinite(min) || !Number.isFinite(max)) {
          push(id, 'band', 'band.min / band.max 必须是有限数（收到 ' + JSON.stringify(b.min) + ' / ' + JSON.stringify(b.max) + '）')
        } else if (!(min < max)) {
          push(id, 'band', 'band.min 必须 < band.max（收到 ' + min + ' ~ ' + max + '）——区间写反等于永远不过')
        }
      }
    }
    const agg = c.aggregate === undefined || c.aggregate === null ? '' : String(c.aggregate).trim()
    if (agg && !ALLOWED_AGGREGATES.includes(agg)) {
      push(id, 'aggregate', 'aggregate 只允许 ' + ALLOWED_AGGREGATES.join('/') + '（收到 ' + JSON.stringify(c.aggregate) + '）——别的聚合没人实现，写了也不生效')
    }
    if (c.frames !== undefined && c.frames !== null) {
      if (!Array.isArray(c.frames) || c.frames.length === 0) {
        push(id, 'frames', 'frames 必须是非空数组（收到 ' + JSON.stringify(c.frames).slice(0, 40) + '）；不想指定就别写这个字段')
        continue
      }
      const badIdx = c.frames.findIndex((x) => !Number.isInteger(x) || x < 0)
      if (badIdx >= 0) {
        push(id, 'frames', 'frames 只能是非负整数（第 ' + badIdx + ' 个是 ' + JSON.stringify(c.frames[badIdx]) + '）')
        continue
      }
      if (!c.frames.every((x, i) => i === 0 || x > c.frames[i - 1])) {
        push(id, 'frames', 'frames 必须严格升序（收到 ' + JSON.stringify(c.frames) + '）——同一张帧量两遍没有意义')
      }
      const metric = String(c.metric || c.id || '')
      const isProfile = String(c.kind || '') === 'profile'
      if (!isProfile && !manual && !noMetric) {
        const need = arity && arity.has(metric) ? arity.get(metric).frames : 0
        if (need === 2 && c.frames.length !== 2) {
          push(id, 'frames', metric + ' 是两帧量法（取两张帧做差），frames 必须正好 2 个（收到 ' + c.frames.length + ' 个）')
        }
        if (need === 1 && c.frames.length > 1 && agg !== 'median') {
          push(id, 'frames', metric + ' 是单帧量法，frames 写了 ' + c.frames.length + ' 个却没写 aggregate:"median"（多余的帧会被静默忽略）')
        }
        if (agg === 'median' && c.frames.length < 2) {
          push(id, 'frames', 'aggregate:"median" 但 frames 只有 ' + c.frames.length + ' 个（中位至少要 2 张帧）')
        }
      }
      if (shots.length) {
        const over = c.frames.filter((x) => x >= shots.length)
        if (over.length) push(id, 'frames', 'frames 越界：' + JSON.stringify(over) + ' ≥ verify.shots 的 ' + shots.length + ' 张')
      }
    }
  }
  return problems
}

async function checkCriteriaFields(root, dir) {
  const intent = readJson(join(dir, 'intent.json'))
  if (!intent) return ok('没有 intent.json（还没定稿判据）')
  const verify = readJson(join(dir, 'verify.json')) || {}
  const problems = criteriaFieldProblems(intent, { arity: measureArity(root), shots: verify.shots })
  if (problems.length) {
    const first = problems.slice(0, 3).map((p) => p.id + '.' + p.field + '：' + p.why)
    return fail(problems.length + ' 处判据字段不合法（' + first.join('；') + '）', { problems })
  }
  const rules = (Array.isArray(intent.criteria) ? intent.criteria : []).filter((c) => c && (c.frames || c.aggregate || c.band || c.manual === true || c.noMetric === true)).length
  return ok(rules ? rules + ' 条判据的新字段（frames/aggregate/band/manual/noMetric）语义都对' : '没有判据用到新字段（这条不适用）')
}

// ─────────────────── ⑪ 参考帧量具自检（D3：--refs <目录>） ───────────────────
// 防的事故：r2 的 mask 长宽比 1.88 是**量具 bug**（把地平线以上的天空算成一块 40 万像素连通块），
// 过了 25 小时才被发现。量具坏了比判据坏了更隐蔽 —— 所以对参考帧跑一遍全部量法，
// 只挑「数值上不可能对」的项报出来，不猜美学。
/** 语义应为非负的量法（horizonSagPx 除外：垂度本来就有正负方向）。 */
export const NEGATIVE_SUSPECT_METRICS = new Set([
  'cloudDarkFrac', 'cloudBrightFrac', 'cloudMeanLuma', 'topCoverage', 'centroidY', 'subjectFrac',
  'skyExposure', 'bboxAspect', 'mean', 'p50', 'p95', 'p99', 'glowFrac', 'brightFrac',
  'speckleRatio', 'foamShare', 'foamMeanComp', 'foamMaxShare', 'frameDeltaFrac', 'frameDeltaMean',
])
/** 语义是 0~1 占比/亮度的量法（量出 >1 = 口径拿错了：像素数/线性值当成了占比）。 */
export const UNIT_SUSPECT_METRICS = new Set([
  'cloudDarkFrac', 'cloudBrightFrac', 'cloudMeanLuma', 'topCoverage', 'centroidY', 'subjectFrac',
  'skyExposure', 'mean', 'p50', 'p95', 'p99', 'glowFrac', 'brightFrac', 'speckleRatio',
  'foamShare', 'foamMaxShare', 'frameDeltaFrac',
])

/** 量法实现表：与 pipeline 的 MEASURE_V 同名同源（composition / ref-probe 的导出），只读 import。 */
export async function measureRegistry(root = DEFAULT_ROOT) {
  const comp = await importModule(join(root, 'harness', 'composition.mjs'))
  const probe = await importModule(join(root, 'harness', 'ref-probe.mjs'))
  const read = (f) => probe.decodePng(readFileSync(f))
  return {
    cloudDarkFrac: (f) => comp.toneFractions(read(f)).cloudDarkFrac,
    cloudBrightFrac: (f) => comp.toneFractions(read(f)).cloudBrightFrac,
    cloudMeanLuma: (f) => comp.toneFractions(read(f)).cloudMeanLuma,
    topCoverage: (f) => comp.structureScalars(read(f)).topCoverage,
    centroidY: (f) => comp.structureScalars(read(f)).centroidY,
    subjectFrac: (f) => comp.structureScalars(read(f)).subjectFrac,
    skyExposure: (f) => comp.structureScalars(read(f)).skyExposure,
    bboxAspect: (f) => comp.structureScalars(read(f)).bboxAspect,
    mean: (f) => probe.probeFile(f).mean,
    p50: (f) => probe.probeFile(f).p50,
    p95: (f) => probe.probeFile(f).p95,
    p99: (f) => probe.probeFile(f).p99,
    glowFrac: (f) => probe.probeFile(f).glowFrac,
    brightFrac: (f) => probe.probeFile(f).brightFrac,
    horizonSagPx: (f) => comp.horizonSag(f).sagAtEdgePx,
    speckleRatio: (f) => comp.speckleRatio(read(f)),
    foamShare: (f) => comp.foamComponents(read(f)).foamShare,
    foamMeanComp: (f) => comp.foamComponents(read(f)).foamMeanComp,
    foamMaxShare: (f) => comp.foamComponents(read(f)).foamMaxShare,
    // 两帧量法：对参考序列取相邻两帧做差（单独一张帧时记 n/a）
    frameDeltaFrac: (f, prev) => comp.frameDiff(read(prev), read(f)).frac,
    frameDeltaMean: (f, prev) => comp.frameDiff(read(prev), read(f)).meanAbsDiff,
  }
}

/** 该量法需要几张帧（两帧量法标 2）。 */
export const TWO_FRAME_METRICS = new Set(['frameDeltaFrac', 'frameDeltaMean'])

/**
 * 一行量测结果。null/undefined 单独标出来 —— 绝不能让 Number(null)===0 把
 * 「这帧没有地平线」伪装成「垂度完美地等于 0」（量具最会骗人的就是这一步）。
 */
function toRow(file, metric, raw) {
  if (raw === null || raw === undefined) return { file, metric, value: NaN, nullish: true }
  return { file, metric, value: Number(raw) }
}

/**
 * 对一批参考帧跑一遍全部量法。
 * @param files png 绝对路径（已排序）
 * @param impls 量法表（默认 measureRegistry；测试可注入假量法）
 * @returns {{file:string, metric:string, value?:number, error?:string, na?:string}[]}
 */
export async function measureRefFrames(files, impls) {
  const rows = []
  const names = Object.keys(impls)
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    for (const metric of names) {
      if (TWO_FRAME_METRICS.has(metric)) {
        if (i === 0) continue                                  // 没有"前一帧"，留给下一帧算
        try { rows.push(toRow(file, metric, impls[metric](file, files[i - 1]))) } catch (e) { rows.push({ file, metric, error: msgOf(e) }) }
        continue
      }
      try { rows.push(toRow(file, metric, impls[metric](file))) } catch (e) { rows.push({ file, metric, error: msgOf(e) }) }
    }
  }
  if (files.length < 2) {
    for (const m of TWO_FRAME_METRICS) if (impls[m]) rows.push({ file: files[0] || '', metric: m, na: '需要 ≥2 张帧（目录里只有 1 张）' })
  }
  return rows
}

/**
 * 纯函数：从量测结果里挑「数值上不可能对」的项。
 * 四类：NaN/Infinity · 负值但语义应为正 · 该是 0~1 的量出 >1 · 与同批其它帧差 10 倍以上。
 * @returns {{file:string, metric:string, value:any, why:string}[]}
 */
export function refFrameSuspects(rows) {
  const suspects = []
  const fmt = (v) => (Number.isFinite(v) ? String(Math.round(v * 10000) / 10000) : String(v))
  const ratioOf = (a, b) => {
    const hi = Math.max(Math.abs(a), Math.abs(b)), lo = Math.min(Math.abs(a), Math.abs(b))
    return lo > 0 ? Math.round((hi / lo) * 10) / 10 : Infinity
  }
  const valuesByMetric = new Map()
  for (const r of rows) {
    if (!r || r.na || r.error || !Number.isFinite(r.value)) continue
    if (!valuesByMetric.has(r.metric)) valuesByMetric.set(r.metric, [])
    valuesByMetric.get(r.metric).push({ file: r.file, value: r.value })
  }
  const median = (list) => {
    const s = [...list].sort((a, b) => a - b)
    const n = s.length
    return n % 2 ? s[(n - 1) >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2
  }
  // null（"这帧没有可量的对象"）按量法汇总成一条：别每条帧刷一行，也别把它当成 0
  const nullsByMetric = new Map()
  for (const r of rows) {
    if (!r || !r.nullish) continue
    if (!nullsByMetric.has(r.metric)) nullsByMetric.set(r.metric, [])
    nullsByMetric.get(r.metric).push(r.file)
  }
  const totalByMetric = new Map()
  for (const r of rows) {
    if (!r) continue
    totalByMetric.set(r.metric, (Number(totalByMetric.get(r.metric)) || 0) + 1)
  }
  for (const [metric, filesWithNull] of nullsByMetric) {
    suspects.push({
      file: filesWithNull[0],
      metric,
      value: 'null',
      why: '量法返回 null（这帧没有可量的对象：例如没有地平线/没有主体），本批 ' + filesWithNull.length + '/' + (totalByMetric.get(metric) || filesWithNull.length) + ' 张都是 null —— 别把 null 当 0 用',
    })
  }
  // 逐帧项：NaN/Infinity · 负值但语义应为正 · 该是 0~1 的量出 >1
  // 已经确认口径坏掉的量法记进 tainted：不再拿它做同批倍数比较（一个病根只报一次）
  const tainted = new Set()
  for (const r of rows) {
    if (!r) continue
    if (r.error) { suspects.push({ file: r.file, metric: r.metric, value: 'ERR', why: '量法抛错：' + String(r.error).slice(0, 120) }); continue }
    if (r.na) { suspects.push({ file: r.file, metric: r.metric, value: 'n/a', why: r.na }); continue }
    if (r.nullish) continue
    const v = r.value
    if (!Number.isFinite(v)) {
      tainted.add(r.metric)
      suspects.push({ file: r.file, metric: r.metric, value: v, why: '值不是有限数（' + String(v) + '）——量法在这帧上崩了，判据拿它比对必然错' })
      continue
    }
    if (v < 0 && NEGATIVE_SUSPECT_METRICS.has(r.metric)) {
      tainted.add(r.metric)
      suspects.push({ file: r.file, metric: r.metric, value: v, why: '负值，但该量法语义应为正（口径/符号错了）' })
      continue
    }
    if (v > 1 + 1e-6 && UNIT_SUSPECT_METRICS.has(r.metric)) {
      tainted.add(r.metric)
      suspects.push({ file: r.file, metric: r.metric, value: v, why: '该量法是 0~1 的占比/亮度，却量出 ' + fmt(v) + '（多半把像素数/线性值当成了占比）' })
    }
  }
  // 同批离群：同一量法在同一批参考帧上差 10 倍以上 —— 同口径不该这样，多半是两帧走了两条量法。
  // 一边是 0 时不写"Infinity 倍"（那是除零的假精度），直接说"差到量级上"；
  // 同一个值在多张帧上重复出现只报第一张（分裂本身不是每张帧的错）。
  const said = new Set()
  for (const [metric, list] of valuesByMetric) {
    if (tainted.has(metric)) continue                                   // 口径已坏：倍数比较是二次伤害
    if (list.length < 2) continue
    const say = (item, why) => {
      const sig = metric + '=' + fmt(item.value)
      if (said.has(sig)) return
      said.add(sig)
      suspects.push({ file: item.file, metric, value: item.value, why })
    }
    if (list.length === 2) {
      const [a, b] = list
      const peak = Math.max(Math.abs(a.value), Math.abs(b.value))
      if (peak < 1e-3) continue                                        // 两个都贴着 0 时倍数没意义
      const r = ratioOf(a.value, b.value)
      if (r < 10) continue
      const big = Math.abs(a.value) >= Math.abs(b.value) ? a : b
      const small = big === a ? b : a
      say(big, Number.isFinite(r)
        ? '与同批另一帧（' + fmt(small.value) + '）差 ' + r + ' 倍——同口径不该差这么多（先查这两帧是不是走了两条量法）'
        : '同批另一帧是 0、这帧是 ' + fmt(big.value) + '（差到量级上）——同口径不该这样，先查这两帧是不是走了两条量法')
      continue
    }
    for (const item of list) {
      const others = list.filter((x) => x.file !== item.file).map((x) => x.value)
      if (!others.length) continue
      const m = median(others)
      if (Math.max(Math.abs(item.value), Math.abs(m)) < 1e-3) continue  // 同上：量级贴着 0 不比倍数
      const r = ratioOf(item.value, m)
      if (r < 10) continue
      say(item, Number.isFinite(r)
        ? '与同批其它帧差 ' + r + ' 倍（同批中位 ' + fmt(m) + '）——同口径不该差这么多'
        : '同批其它帧的中位是 ' + fmt(m) + '、这帧是 ' + fmt(item.value) + '（差到量级上）——同口径不该这样')
    }
  }
  return suspects
}

/** --refs <目录>：一张一张跑量法，把可疑项一行一条报出来。 */
async function checkRefFrames(root, refsDir) {
  const dir = resolve(refsDir)
  if (!existsSync(dir)) return [['参考帧量具自检', warn('目录不存在：' + dir + '（--refs 要给参考帧所在的目录）')]]
  let files = []
  try { files = readdirSync(dir).filter((f) => /\.png$/i.test(f)).sort().map((f) => join(dir, f)) } catch { files = [] }
  if (!files.length) return [['参考帧量具自检', warn('目录里没有 PNG：' + dir)]]
  let reg
  try { reg = await measureRegistry(root) } catch (e) { return [['参考帧量具自检', fail('量法表载入失败：' + msgOf(e))]] }
  const rows = await measureRefFrames(files, reg)
  const suspects = refFrameSuspects(rows)
  const out = []
  for (const s of suspects) {
    out.push(['参考帧 ' + basename(s.file) + ' ' + s.metric + '=' + (Number.isFinite(s.value) ? String(Math.round(s.value * 10000) / 10000) : String(s.value)),
      warn(s.why)])
  }
  // 覆盖度：pipeline 里有用到的量法，自检表里得有 —— 少一个就是"这个量法没人量过"。
  const arity = measureArity(root)
  const uncovered = [...arity.keys()].filter((k) => !reg[k]).sort()
  if (uncovered.length) {
    out.push(['参考帧量具自检覆盖度', warn('pipeline 有这些量法但自检表里没有：' + uncovered.join(' ') + '（新量法要同步进 doctor 的 measureRegistry）', { uncovered })])
  }
  out.push(['参考帧量具自检（' + files.length + ' 张 × ' + Object.keys(reg).length + ' 个量法）', suspects.length
    ? warn(suspects.length + ' 项可疑（逐条见上）：量具坏了比判据坏了更隐蔽，先修量具再看数')
    : ok(files.length + ' 张参考帧：量法都给了有限数，没有负值/越界/离群（同批差 <10 倍）')])
  return out
}

// ─────────────────────────── 组装 ───────────────────────────
export async function runDoctor(opts = {}) {
  const root = resolve(opts.root || DEFAULT_ROOT)
  const results = []
  const CHECKS = [
    ['信号码闭环', () => checkSignalCodes(root)],
    ['表单可发', () => checkForms(root)],
    ['票面与产物自洽', () => checkTickets(root)],
    ['判据有量法或显式 noMetric', () => checkIntentRules(root)],
    ['规则有回归', () => checkRuleRegression(root)],
    ['无绝对盘符路径', () => checkAbsolutePaths(root)],
    ['输入指纹敏感', () => checkFingerprint(root)],
  ]
  for (const [name, fn] of CHECKS) {
    let r
    try { r = await fn() } catch (e) { r = fail('自检本身抛错：' + msgOf(e)) }
    results.push({ name, status: r.status, reason: r.reason || '', detail: r.detail || null })
  }
  if (opts.run) {
    let rows = []
    try { rows = await runSiteChecks(root, opts.run) } catch (e) { rows = [['现场检查', fail('抛错：' + msgOf(e))]] }
    for (const [name, r] of rows) results.push({ name, status: r.status, reason: r.reason || '', detail: r.detail || null })
  }
  // 量具自检（D3）：没有 --refs 就整条跳过 —— 它要读参考帧，对仓库静态不变量没话说。
  if (opts.refs) {
    let rows = []
    try { rows = await checkRefFrames(root, opts.refs) } catch (e) { rows = [['参考帧量具自检', fail('抛错：' + msgOf(e))]] }
    for (const [name, r] of rows) results.push({ name, status: r.status, reason: r.reason || '', detail: r.detail || null })
  }
  const fails = results.filter((r) => r.status === 'FAIL').length
  const warns = results.filter((r) => r.status === 'WARN').length
  return { root, run: opts.run ? resolve(opts.run) : null, refs: opts.refs ? resolve(opts.refs) : null, results, fails, warns, checks: results.length }
}

export function formatResult(r) {
  const head = '[' + r.status + '] ' + r.name
  return r.reason ? head + '：' + r.reason : head
}

function isMainModule() {
  try { return Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url) } catch { return false }
}

async function main(argv) {
  const has = (k) => argv.includes('--' + k)
  const arg = (k) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : '' }
  const root = arg('root') || process.env.SELFLOOP_DOCTOR_ROOT || DEFAULT_ROOT
  const runDir = arg('run')
  const refsDir = arg('refs')
  const report = await runDoctor({ root, run: runDir || undefined, refs: refsDir || undefined })
  if (has('json')) {
    console.log(JSON.stringify({ root: report.root, run: report.run, refs: report.refs, results: report.results, summary: { checks: report.checks, fails: report.fails, warns: report.warns } }, null, 2))
  } else {
    for (const r of report.results) console.log(formatResult(r))
    console.log('doctor: ' + report.checks + ' 项检查，' + report.fails + ' 失败，' + report.warns + ' 警告')
  }
  process.exit(report.fails > 0 ? 1 : 0)
}

if (isMainModule()) await main(process.argv.slice(2))
