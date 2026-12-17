// Selfloop Pipeline v2 · 流程由程序控制；节点三类：program / manager(主Agent) / worker(子代理)
//
// 阶段0 录单(程序) → 阶段1 需求建立(三路调查 + 三轮转译) → 阶段2 执行(按轮循环) → 阶段3 交付
// 每一步都是「系统 → 主Agent/子代理 → 提交给系统」，程序只认提交上来的文件。
//
// 预算 <run>/budget.json：
//   research: low(跳过) | mid(环境/工具/指南) | high(默认：+技术文献) | max(+参考图/现实知识)
//   maxRounds: 迭代轮次上限   useCritic: 是否派观察员(false 则主Agent 直接验收)
//
// 用法：status / step(exit 10 = 需要执行节点，票已生成) / done --stage <id>
//
// 【子代理名册的约定】本文件**不写** <run>/active-agents.json。
// 谁派子代理谁写：主 Agent 每次派活（1.3/1.4/1.5 调查员、2.2 执行员、2.4 观察员…）时，
// 把「当前在跑的子代理及其在干什么」写进 <run>/active-agents.json，形状见 docs/ui-contract-v2.md §3：
//   { "at": "2026-11-17T…", "agents": [ { "name": "exec-cloud4", "task": "云改 ParticleSystem" } ] }
// 右侧栏只读这个文件展示「卡在谁身上」；不写就是空名册（UI 不会报错）。
// 流水线这边只在 step 出票时写 active.json（主 Agent 正在处理哪个节点），两者不是一回事。
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'
import { ticketFor } from './tickets.mjs'
import { hasForm, writeBlankForm, checkForm, isFormFilled, formToArtifact, formKey } from './forms.mjs'
import { missingPieces as snapshotMissing } from './snapshot.mjs'
import { crashCheck } from './crash-check.mjs'
import { capabilityPrecheck } from './intent.mjs'
import { profileFromFile, profileCorr, medianProfile, scalarsFromFile, toneFractions, rowProfile, horizonSag, maskHealth, speckleRatio, foamComponents, frameDiff } from './composition.mjs'
import { probeFile, decodePng } from './ref-probe.mjs'
import { loadDict, problemsOf as codeProblems } from './signals.mjs'
const signals = loadDict()
import { runProgram } from './program.mjs'
// 2026-12-17：双顾问（豆包 + Gemini 并行、互不可见、两路合流）的完整性判据与合并纯函数
import { isAdvisorSideComplete, isAdvisorMergedComplete, mergeAdvisorResults } from './advisor-merge.mjs'
import { BRIEF_FILE, writeBrief } from './brief.mjs'

/** 本文件所在目录 = harness/（自愈、诊断要按它找同级脚本，别猜 cwd） */
const HARNESS_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * 人节点产物文件名（表单 → 产物）。默认 user-review.json；
 * 以后若加别的人节点（例如"用户确认意向"），在这里登记它自己的产物即可，不用改 step 逻辑。
 */
const HUMAN_ARTIFACT = {
  '2.4b-userreview': 'user-review.json',
}

function HUMAN_ARTIFactOf(node) {
  return HUMAN_ARTIFACT[formKey(node.id)] || 'user-review.json'
}

/**
 * 「等用户输入」的节点（P1，2026-11-23）—— 声明式注册表，形状与 HUMAN_ARTIFACT 同族：
 *   answers   用户答完后落盘的文件
 *   mergeInto 这份答案要并进哪份产物（产物本身仍由 agent 写）
 *   label     日志里的叫法（可省）
 *
 * 为什么要有它（实测卡了 11 小时）：1.9-confirm 是 manager 节点，用户答完题、答案文件已经在盘上，
 * 票泵却认为"这个节点还没人交活"，必须等 agent 手动 done —— 而 agent 没有进展理由时不会动。
 * 现在规则统一成与 human 节点「表单即产物」同构：**答案齐了 = 这一节拍过板**，
 * step 自己合并 + 自动 done + 继续推进；答案不齐就点名"还差哪几题"等人。
 * 以后再有人节点/manager 节点要用户输入，在表里加一条即可，不用动 step。
 */
const USER_INPUT = {
  '1.9-confirm': { answers: 'intent.confirm.answers.json', mergeInto: 'intent.confirm.json', label: '意向答案' },
}

/** 这个节点是否属于「等用户拍板」那一类（给 UI 门控用：确认卡片只在它还开着时渲染） */
export function isUserInputNode(nodeId) {
  const s = String(nodeId || '')
  return Boolean(USER_INPUT[s] || USER_INPUT[formKey(s)])
}

/**
 * 节点 id（带不带轮次后缀都行）→ 用户输入声明。
 * 2026-12-17：每轮结束的「是否进入下一轮」确认也走同一套等用户输入的机制 ——
 * 判据不达标时，主 Agent 写 next-round.question-rN.json，程序停在等待用户，用户答完写
 * next-round.answers-rN.json 后程序自动交活并推进（文件按轮次分开，不串轮）。
 */
function userInputSpecOf(nodeId) {
  const s = String(nodeId || '')
  if (USER_INPUT[s]) return USER_INPUT[s]
  if (USER_INPUT[formKey(s)]) return USER_INPUT[formKey(s)]
  const m = s.match(/^2\.5-decide-r(\d+)$/)
  if (m) {
    return {
      answers: 'next-round.answers-r' + m[1] + '.json',
      mergeInto: 'next-round.question-r' + m[1] + '.json',
      label: '下一轮确认',
    }
  }
  return null
}

/** 这个节点是不是「判据不达标 → 问用户是否下一轮」的确认节点（2.5-decide-rN）。 */
function isNextRoundAsk(nodeId) {
  return /^2\.5-decide-r\d+$/.test(String(nodeId || ''))
}

/**
 * 答案归一：同一个 question.id 只认最后一条 —— 重复提交/重复合并都不产生重复条目（幂等）。
 */
function normalizedAnswers(answers) {
  const list = Array.isArray(answers && answers.answers) ? answers.answers : []
  const order = []
  const byId = new Map()
  for (const a of list) {
    if (!a || typeof a !== 'object') continue
    const id = String(a.id || '').trim()
    if (!id) continue
    if (!byId.has(id)) order.push(id)
    byId.set(id, a)
  }
  return order.map((id) => byId.get(id))
}

/**
 * 用户答案的完整性：mergeInto 里每个 question.id 都要有一条带 chosen 的答案。
 * 返回 { present, complete, missing[], asked }，missing 就是"还差哪几题"。
 */
function userInputState(dir, spec) {
  const answers = normalizedAnswers(readJson(j(dir, spec.answers)))
  const target = readJson(j(dir, spec.mergeInto)) || {}
  const questions = Array.isArray(target.questions) ? target.questions : []
  const chosen = new Set(answers
    .filter((a) => String(a.chosen == null ? '' : a.chosen).trim() !== '')
    .map((a) => String(a.id)))
  const missing = []
  for (const q of questions) {
    const id = String((q && q.id) || '').trim()
    if (id && !chosen.has(id)) missing.push(id)
  }
  return { present: existsSync(j(dir, spec.answers)), complete: missing.length === 0, missing, asked: questions.length }
}

/**
 * 把用户答案并进产物。与 absorbUiArtifacts 里原来那段是**同一份逻辑**，只是改成注册表驱动。
 * 幂等：算出来的产物与盘上逐字节相同就不重写、也不重复报日志。
 */
function mergeUserAnswers(dir, spec) {
  const raw = readJson(j(dir, spec.answers))
  const target = readJson(j(dir, spec.mergeInto))
  if (!raw || !target) return null
  const answers = normalizedAnswers(raw)
  if (answers.length === 0) return null
  const next = JSON.parse(JSON.stringify(target))
  next.answers = answers
  next.decisions = Object.assign({}, next.decisions || {}, {
    source: raw.whoDecided === 'user' ? 'user(ui)' : 'default(no-ui)',
    answers,
    answeredAt: raw.at,
  })
  if (JSON.stringify(next) === JSON.stringify(target)) return null   // 同一份答案已经并过了
  writeFileSync(j(dir, spec.mergeInto), JSON.stringify(next, null, 2), 'utf8')
  return (spec.label || '用户答案') + '已并入 ' + spec.mergeInto
    + '（source=' + next.decisions.source + '，' + answers.length + ' 条）'
}

/**
 * 人节点表的来源标记（2026-11-23）。
 * UI 提交的会带 filledBy='user'（routes 里写）；没有标记说明是 agent 直接改的文件 —— 标成 agent。
 */
function stampFormProvenance(dir, stageId) {
  const p = j(dir, 'forms', stageId + '.json')
  const form = readJson(p)
  if (!form || !Array.isArray(form.fields)) return
  if (form.filledBy) return
  form.filledBy = 'agent'
  form.filledAt = new Date().toISOString()
  try { writeFileSync(p, JSON.stringify(form, null, 2) + '\n', 'utf8') } catch { /* 只读盘时忽略 */ }
}

/**
 * 把「迟到的用户答案」补并进来（2026-11-23 真机）。
 *
 * 事故：主 Agent 在用户答题之前就 done 了 1.9，13 分钟后用户答案才落盘 ——
 * 答案文件在那儿躺着，却没有任何人消费，用户看到的现象是「我填了、它又让我填一遍」。
 * 现在每次 step 都先扫一遍 USER_INPUT 注册表：只要有答案、且合并目标里还没有（或不一样），就补并。
 * 幂等：mergeUserAnswers 自己会比 JSON，相同就不写。
 */
function syncLateAnswers(dir) {
  const notes = []
  for (const key of Object.keys(USER_INPUT)) {
    const spec = USER_INPUT[key]
    try {
      if (!existsSync(j(dir, spec.answers))) continue
      // 只并**完整**的答案：答了一半不许写进产物（否则 1.10 会拿着半套答案定稿）
      const raw = readJson(j(dir, spec.answers))
      const target = readJson(j(dir, spec.mergeInto)) || {}
      const qs = Array.isArray(target.questions) ? target.questions : []
      const answered = new Set((Array.isArray(raw && raw.answers) ? raw.answers : []).map((a) => String(a && a.id)))
      if (qs.length && qs.some((q) => q && q.id && !answered.has(String(q.id)))) continue
      const note = mergeUserAnswers(dir, spec)
      if (note) notes.push(note)
    } catch { /* 单个失败不影响主流程 */ }
  }
  return notes
}

/** 人节点转产物时要记"用户看的是哪一帧"：优先 verify.shots[0]，其次 shots/ 里最新的 png */
function firstShotOf(dir) {
  const v = readJson(j(dir, 'verify.json'))
  if (v && Array.isArray(v.shots) && v.shots.length) {
    const s = String(v.shots[0] || '').trim()
    if (s) return s.startsWith('shots/') ? s : 'shots/' + s
  }
  try {
    const d = j(dir, 'shots')
    if (!existsSync(d)) return ''
    const files = readdirSync(d).filter((f) => /\.png$/i.test(f)).sort()
    return files.length ? 'shots/' + files[files.length - 1] : ''
  } catch { return '' }
}

const STAGE_DIR = 'stages'
const TICKET_DIR = 'tickets'
const DEFAULT_BUDGET = { research: 'high', maxRounds: 1, useCritic: false, userReview: false, resupply: true, split: false, probe: true }

// ── 执行员的工作量下限 + 上下文上限（2026-11-18，P1/P2）
// 为什么加：A/B 实测里，两条臂都只拍 10~12 帧就交（预算 40），因为「多试几个想法」从来不是通过条件。
// 模型会优先花预算在「离它最近的可测目标」上——那就把这个目标写进票面并**硬校验**。
// budget.exec 可覆盖（minVariants: 0 / requireAB: false 可关掉）。
const DEFAULT_EXEC = { minVariants: 3, requireAB: true, maxDocs: 2, maxImages: 1, enforceReadFiles: true, requireBaseline: true }
// 领域先验区间（R2，2026-11-18）：把「听到名字就知道大概怎么画」外置成表，判据靶必须落在里面
const PRIORS = (() => {
  try { return JSON.parse(readFileSync(fileURLToPath(new URL('./priors.json', import.meta.url)), 'utf8')) } catch { return {} }
})()
const execRules = (budget) => Object.assign({}, DEFAULT_EXEC, (budget && budget.exec) || {})
const TIER = { low: 0, mid: 1, high: 2, max: 3 }
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const j = (...a) => join(...a)

export function getBudget(dir) {
  const b = readJson(j(dir, 'budget.json')) || {}
  const research = ['low', 'mid', 'high', 'max'].includes(b.research) ? b.research : DEFAULT_BUDGET.research
  const mr = Number(b.maxRounds)
  const maxRounds = Number.isFinite(mr) && mr > 0 ? Math.min(20, Math.round(mr)) : DEFAULT_BUDGET.maxRounds
  const useCritic = b.useCritic === undefined ? DEFAULT_BUDGET.useCritic : Boolean(b.useCritic)
  const userReview = b.userReview === undefined ? DEFAULT_BUDGET.userReview : Boolean(b.userReview)
  const resupply = b.resupply === undefined ? DEFAULT_BUDGET.resupply : Boolean(b.resupply)
  // exec 是执行员契约（P1/P2）的覆盖口；只有写了才透传，免得老 budget 的形状变
  const split = b.split === undefined ? Boolean(DEFAULT_BUDGET.split) : Boolean(b.split)
  const probe = b.probe === undefined ? Boolean(DEFAULT_BUDGET.probe) : Boolean(b.probe)
  const requireSnapshot = b.requireSnapshot === undefined ? true : Boolean(b.requireSnapshot)
  // 0.52/0.53 新增两个可覆盖口（原来只白名单透传固定几键，写进 budget.json 会被静默丢掉）：
  //   requireFrameEvidence：帧证据闸开关（默认开；单测/纯数值单可关）
  //   maxTicketBlocks：票面最多带上游 blocks 条数（默认 8）
  const requireFrameEvidence = b.requireFrameEvidence === undefined ? true : Boolean(b.requireFrameEvidence)
  const maxTicketBlocks = Number.isFinite(Number(b.maxTicketBlocks)) && Number(b.maxTicketBlocks) > 0 ? Math.round(Number(b.maxTicketBlocks)) : 8
  // requireMapping：定稿判据要不要"公式 ↔ 画面上哪一幕"的映射表。**默认关**——
  // 它是"可落地方案"的加强项，不是所有单都吃这套（老单/纯数值单会被它整单卡住）；开单时写 true 即启用。
  const requireMapping = b.requireMapping === true
  const mode = String(b.mode || 'full')
  return Object.assign({ research, maxRounds, useCritic, userReview, resupply, split, probe, requireSnapshot, requireFrameEvidence, maxTicketBlocks, requireMapping, mode }, b.exec && typeof b.exec === 'object' ? { exec: b.exec } : {})
}

// ── 面板吐槽（user-interrupt.jsonl）的消费 ───────────────────────────────
// 吐槽只落 jsonl 不消费 = 用户白说（待办 15）。统一三件事：
//   ① 读；② 判「这条到底进没进 decide」（比文本，不看 at+text 的精确键）；
//   ③ 去重按「前 8 字 + 相似度」——同一个意思换个标点不算两条，改口的另算一条。
const normText = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim()

function bigramDice(a, b) {
  if (!a || !b) return 0
  if (a === b) return 1
  const grams = (s) => {
    const m = new Map()
    for (let i = 0; i < s.length - 1; i += 1) {
      const g = s.slice(i, i + 2)
      m.set(g, (m.get(g) || 0) + 1)
    }
    return m
  }
  const A = grams(a)
  const B = grams(b)
  const total = a.length - 1 + (b.length - 1)
  if (!total) return 0
  let hit = 0
  for (const [g, n] of A) hit += Math.min(n, B.get(g) || 0)
  return (2 * hit) / total
}

/** 两条吐槽是不是同一件事：前 8 字相同，或整体足够像。 */
export function sameComplaint(a, b) {
  const x = normText(a)
  const y = normText(b)
  if (!x || !y) return false
  if (x === y) return true
  if (x.slice(0, 8) === y.slice(0, 8)) return true
  if (Math.min(x.length, y.length) < 4) return false // 太短不做相似度，免得把两句话并成一条
  // 「出现在某条 field 里」也算消费了：用户原话常被主 Agent 扩写成一句话
  if (x.includes(y) || y.includes(x)) return true
  return bigramDice(x, y) >= 0.72
}

function readInterrupts(dir) {
  const p = j(dir, 'user-interrupt.jsonl')
  if (!existsSync(p)) return []
  const out = []
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    if (!rec || typeof rec.text !== 'string' || !rec.text.trim()) continue
    out.push(rec)
  }
  return out
}

/** 把一个对象里所有字符串摊平（含 nextRoundOrders[].task 这类嵌套值）。 */
function stringsOf(value, out) {
  const acc = out || []
  if (typeof value === 'string') acc.push(value)
  else if (Array.isArray(value)) for (const v of value) stringsOf(v, acc)
  else if (value && typeof value === 'object') for (const v of Object.values(value)) stringsOf(v, acc)
  return acc
}

/** jsonl 里有、但 decide.json 任何字段都没出现的吐槽。 */
export function unconsumedInterrupts(dir, decide) {
  const d = decide === undefined ? readJson(j(dir, 'decide.json')) : decide
  const list = readInterrupts(dir)
  if (!d) return list
  const hay = stringsOf(d, [])
  return list.filter((rec) => !hay.some((s) => sameComplaint(s, rec.text)))
}

/**
 * 2026-12-17 用户拍板：**判据不达标 → 询问用户是否进入下一轮**，不再看预算上限。
 *
 * 判据达标与否由程序从磁盘产物里算（不靠 decide.why 的嘴说）：
 *   - verify.measured[cid].pass（自动量测的判据）
 *   - verify.manualEvidence[cid].pass（人工判据的逐条签认）；只有 manualSignoff 没写 pass 的按签字算过
 *   - review.vsCriteria[cid].pass（观察员评审）
 * 返回 { total, evaluated, unmet[], unknown[], allMet }；evaluated=0 表示这个 run 没有逐条判定数据（老夹具/新单），
 * 闸对这种情况保持老口径，不额外拦。
 */
export function criteriaVerdict(dir) {
  const it = readJson(j(dir, 'intent.json')) || {}
  const criteria = Array.isArray(it.criteria) ? it.criteria : []
  const list = criteria.filter((c) => c && String(c.id || '').trim() !== '')
  if (list.length === 0) return { total: 0, evaluated: 0, unmet: [], unknown: [], allMet: false }
  const v = readJson(j(dir, 'verify.json')) || {}
  const measured = v.measured && typeof v.measured === 'object' ? v.measured : {}
  const manual = v.manualEvidence && typeof v.manualEvidence === 'object' ? v.manualEvidence : {}
  const signoff = new Set((Array.isArray(v.manualSignoff) ? v.manualSignoff : []).map((x) => String(x)))
  const review = readJson(j(dir, 'review.json')) || {}
  const vs = Array.isArray(review.vsCriteria) ? review.vsCriteria : []
  const unmet = []
  const unknown = []
  let evaluated = 0
  for (const c of list) {
    const id = String(c.id).trim()
    let pass
    const m = measured[id]
    if (m && typeof m === 'object' && typeof m.pass === 'boolean') pass = m.pass === true
    else if (manual[id] && typeof manual[id] === 'object' && typeof manual[id].pass === 'boolean') pass = manual[id].pass === true
    else if (c.manual === true && signoff.has(id)) pass = true
    else {
      const rv = vs.find((x) => x && String(x.id) === id)
      if (rv && typeof rv.pass === 'boolean') pass = rv.pass === true
    }
    if (pass === undefined) unknown.push(id)
    else {
      evaluated += 1
      if (!pass) unmet.push(id)
    }
  }
  return { total: list.length, evaluated, unmet, unknown, allMet: list.length > 0 && unmet.length === 0 && unknown.length === 0 }
}

/** 轮次硬上限（防失控的参数上限；**不是预算上限**，不参与「要不要下一轮」的判断）。 */
export const HARD_MAX_ROUNDS = 50

/**
 * 2026-12-17：轮次不再受 budget.maxRounds 封顶。
 * 规划轮数 = max(budget.maxRounds（兼容旧口径的起始排程）, 1 + 已判定 next 的连续轮数)。
 * 某一轮 2.5-decide-rN 写了 action=next → 自动多排一轮（rN+1）的节点；写 stop 就停。
 */
function plannedRounds(dir, budget) {
  const base = Math.max(1, Number(budget && budget.maxRounds) || 1)
  let rounds = base
  for (let r = 1; r <= HARD_MAX_ROUNDS; r += 1) {
    const sig = readJson(j(dir, STAGE_DIR, '2.5-decide-r' + r + '.json'))
    let action = sig && typeof sig.action === 'string' ? sig.action : ''
    if (action === '') {
      const arc = readJson(j(dir, 'rounds', 'r' + r, 'decide.json')) || readJson(j(dir, 'decide.json'))
      if (arc && Number(arc.round) === r && typeof arc.action === 'string') action = arc.action
    }
    if (action === 'next') { rounds = Math.max(rounds, r + 1); continue }
    break
  }
  return Math.min(rounds, HARD_MAX_ROUNDS)
}

export const checks = {
  /**
   * 交付形状闸（M5）：只看三件事里的两件——数量（该交的产物在不在）与格式（能不能解析）。
   * 内容对不对不在这里判（那是 done() 的深检查与判据闸的事）。
   * 产物缺失时按"合法为空"放行：真要是该交没交，agent 那一步的 done() 早就挡住了。
   */
  gateShape(dir, node) {
    const a = (Array.isArray(node.accept) ? node.accept : [])[0]
    if (!a) return ['闸没声明 accept：不知道要核上游哪份交付']
    const p = j(dir, a.file)
    if (!existsSync(p)) return []
    let txt
    try { txt = readFileSync(p, 'utf8') } catch { return ['上游交付 ' + a.file + ' 读不出（格式）'] }
    try { JSON.parse(txt) } catch (e) {
      return ['上游交付 ' + a.file + ' 不是合法 JSON（格式）：' + ((e && e.message) || String(e))]
    }
    return []
  },
  userReview(dir) {
    const u = readJson(j(dir, 'user-review.json'))
    if (!u) return ['缺 user-review.json（用户参与评审，但没收到意见）']
    const out = []
    const c = Array.isArray(u.comments) ? u.comments : []
    if (c.length === 0) out.push('comments 为空（用户没留意见也要明确写"无意见"）')
    if (!u.by) out.push('缺 by（谁给的评审：用户本人？）')
    if (!u.shot || !String(u.shot).trim()) out.push('缺 shot（用户评审时看的是哪张图/哪个入口）')
    return out
  },
  knowledge(dir) {
    const m = String(dir).match(/knowledge-r(\d+)$/) ? null : null
    const node = arguments[1] || {}
    const rm = String(node.id || '').match(/2\.6-knowledge-r(\d+)/)
    const r = rm ? rm[1] : '1'
    const f = readJson(j(dir, 'research.supplement-r' + r + '.json'))
    if (!f) return ['缺 research.supplement-r' + r + '.json（没做补充知识调查）']
    const out = []
    const fd = Array.isArray(f.findings) ? f.findings : []
    if (fd.length === 0) out.push('findings 为空')
    const url = fd.filter((x) => x && typeof x.url === 'string' && /^https?:\/\//i.test(x.url))
    if (url.length < 1) out.push('补充调研至少要有 1 条带真实 URL 的 finding')
    const noTarget = fd.filter((x) => x && x.usedFor !== undefined && !String(x.usedFor).trim())
    if (noTarget.length) out.push('有 finding 的 usedFor 为空')
    if (!Array.isArray(f.targets) || f.targets.length === 0) out.push('缺 targets（这次补调研是针对哪些缺口）')
    return out
  },
  nextBrief(dir) {
    const b = readJson(j(dir, 'nextRoundBrief.json'))
    if (!b) return ['缺 nextRoundBrief.json（补调研没被吸收成下一轮需求）']
    const out = []
    if (!b.goal || !String(b.goal).trim()) out.push('goal 为空（下一轮要打成什么样没说）')
    if (!Array.isArray(b.absorbed) || b.absorbed.length === 0) out.push('absorbed 为空（调研没转成做法）')
    if (!b.criteriaDelta || typeof b.criteriaDelta !== 'object') out.push('缺 criteriaDelta（判据增删改）')
    if (!Array.isArray(b.orders) || b.orders.length === 0) out.push('orders 为空（下一轮没有候选工单）')
    return out
  },
  merged(dir) {
    const m = readJson(j(dir, 'review.merged.json'))
    if (!m) return ['缺 review.merged.json（没把观察员与用户的意见合并）']
    const out = []
    if (!Array.isArray(m.fromCritic) || m.fromCritic.length === 0) out.push('fromCritic 为空（观察员的结论没并进来）')
    if (!Array.isArray(m.fromUser) || m.fromUser.length === 0) out.push('fromUser 为空（用户的意见没并进来）')
    if (!Array.isArray(m.conflicts)) out.push('缺 conflicts（观察员与用户冲突时怎么取舍要写清）')
    if (!Array.isArray(m.nextRoundOrders) || m.nextRoundOrders.length === 0) out.push('nextRoundOrders 为空（合并结果要变成下一轮工单）')
    return out
  },
  draft1(dir) {
    const d = readJson(j(dir, 'intent.draft1.json'))
    if (!d) return ['缺 intent.draft1.json（初轮转译没有产出）']
    const out = []
    if (!d.restate || !String(d.restate).trim()) out.push('restate 为空')
    if (!Array.isArray(d.openQuestions) || d.openQuestions.length === 0) out.push('openQuestions 为空（那调查员就没有线索）')
    return out
  },
  draft2(dir) {
    const d = readJson(j(dir, 'intent.draft2.json'))
    if (!d) return ['缺 intent.draft2.json（第二轮转译没有产出）']
    const out = []
    if (!Array.isArray(d.criteria) || d.criteria.length === 0) out.push('criteria 为空')
    const noMeas = (d.criteria || []).filter((c) => !(c && (c.userWords || c.howMeasured)))
    if (noMeas.length) out.push(noMeas.length + ' 条 criteria 既没 userWords 也没 howMeasured')
    return out
  },
  confirm(dir) {
    const c = readJson(j(dir, 'intent.confirm.json'))
    if (!c) return ['缺 intent.confirm.json（没有整理待确认问题）']
    const out = []
    const q = Array.isArray(c.questions) ? c.questions : []
    const a = Array.isArray(c.autoConfirmed) ? c.autoConfirmed : []
    if (q.length === 0 && a.length === 0) out.push('questions 与 autoConfirmed 都是空的（等于没做这一步）')
    const noRec = q.filter((x) => !x || !x.recommend)
    if (noRec.length) out.push(noRec.length + ' 个问题没给建议答案（把选择题原样丢给用户）')
    return out
  },
  measured(dir) {
    const r = readJson(j(dir, 'research.json'))
    if (!r) return ['缺 research.json —— 先跑 node harness/preflight.mjs --run ' + dir + ' --ref <参考素材>']
    const ext = Array.isArray(r.extracted) ? r.extracted : []
    if (ext.length === 0) return ['extracted[] 为空（参考没量过）']
    // 参考是序列却只量了 1 帧 → 阈值会被锁死在单帧上（2026-11-18 实测：一整轮追错数）
    let refs = []
    try { refs = readdirSync(j(dir, 'refs')).filter((f) => /\.png$/i.test(f)) } catch { refs = [] }
    const numeric = ext.filter((e) => e && Number.isFinite(Number(e.value)))
    const single = numeric.filter((e) => e.singleFrame === true || /[.]png$/i.test(String(e.source || '')))
    if (refs.length > 1 && numeric.length > 0 && single.length === numeric.length) {
      return [
        'refs/ 里有 ' + refs.length + ' 张帧，但 extracted[] 全部来自 1 张（' + String(single[0].source || '单帧') + '）',
        '→ 先量分布再定阈值：node harness/preflight.mjs --run ' + dir + ' --ref ' + j(dir, 'refs'),
        '（只量单帧会把整轮锁死在那一帧的亮度上：实测 g001 mean 0.327 / 24 帧中位 0.280）'
      ]
    }
    return []
  },
  loaded(dir) {
    const out = []
    if (!existsSync(j(dir, 'requirement.md'))) out.push('缺 requirement.md（用户原话没录进来）')
    const refs = j(dir, 'refs')
    if (!existsSync(refs) || readdirSync(refs).length === 0) out.push('refs/ 是空的（没有多模态参考）')
    return out
  },
  /**
   * R1（2026-11-18）：调研必须交「可落地配方」——不是文献搬运。
   * 实测教训：知道"体积云/raymarch"这些名字不等于会调；云做到暗部 3.9%（参考 25.5%），
   * 整幅指标全绿。所以 tier≥2 时要求 recipe{steps,params,antiPatterns}，且 source 能 grep 到。
   */
  researchTier(dir) {
    const b = getBudget(dir)
    const r = readJson(j(dir, 'research.json'))
    if (!r) return ['缺 research.json']
    const out = []
    if (!Array.isArray(r.extracted) || r.extracted.length === 0) out.push('extracted[] 为空（没量参考）')
    const f = Array.isArray(r.findings) ? r.findings : []
    const env = f.filter((x) => x && x.kind === 'environment')
    const url = f.filter((x) => x && typeof x.url === 'string' && /^https?:\/\//i.test(x.url))
    const ver = url.filter((x) => ['opensource', 'paper'].includes(x.kind))
    const used = f.filter((x) => x && x.used === true)
    const noWhy = used.filter((x) => !(typeof x.usedFor === 'string' && x.usedFor.trim() !== ''))
    if (TIER[b.research] >= 1 && env.length === 0) out.push('research=' + b.research + ' 要求至少 1 条 kind=environment 的 finding')
    if (TIER[b.research] >= 2 && url.length < 2) out.push('research=' + b.research + ' 要求至少 2 条带 URL 的 findings')
    if (TIER[b.research] >= 2 && ver.length < 1) out.push('要至少 1 条 kind=opensource/paper')
    if (TIER[b.research] >= 1 && used.length < 1) out.push('至少 1 条 used=true（调研要改变做法）')
    if (noWhy.length > 0) out.push('有 ' + noWhy.length + ' 条 used=true 没写 usedFor')

    // 配方校验（tier≥2）
    if (TIER[b.research] >= 2) {
      const used = f.filter((x) => x && x.used === true)
      const withRecipe = used.filter((x) => x && x.recipe && typeof x.recipe === 'object')
      const okParams = withRecipe.filter((x) => {
        const p = (x.recipe && x.recipe.params) || {}
        const keys = Object.keys(p)
        return (Array.isArray(x.recipe.steps) && x.recipe.steps.length >= 2)
          && keys.length >= 3
          && keys.every((k) => {
            const v = p[k] || {}
            return Array.isArray(v.range) && v.range.length === 2
              && Number.isFinite(Number(v.range[0])) && Number.isFinite(Number(v.range[1]))
              && String(v.unit || '').trim() && String(v.source || '').trim()
          })
      })
      if (withRecipe.length === 0) out.push('没人为实现类 findings 写 recipe（steps / params / antiPatterns）——只写"用了什么"帮不了"调对"')
      else if (okParams.length === 0) out.push('没有一条 recipe 合格：需要 steps[]≥2 且 params 里 ≥3 个带 range/unit/source 的区间')
      const withAnti = used.filter((x) => x && x.recipe && Array.isArray(x.recipe.antiPatterns) && x.recipe.antiPatterns.length > 0)
      if (withAnti.length === 0) out.push('没有一条 recipe 写反例 antiPatterns（症状 → 病因）——这正是"一动手就露馅"的那部分')
      // discriminators 必须是可测的键（在 priors 或 extracted 里存在）
      const domain = String((readJson(j(dir, 'intent.json')) || {}).domain || '')
      const priorKeys = domain && PRIORS[domain] ? Object.keys(PRIORS[domain]) : []
      const extKeys = (Array.isArray(r.extracted) ? r.extracted : []).map((e) => String(e && e.what))
      const measurable = new Set([...priorKeys, ...extKeys])
      const badDisc = []
      for (const x of used) {
        const dis = x && x.recipe && Array.isArray(x.recipe.discriminators) ? x.recipe.discriminators : []
        for (const d of dis) {
          const key = String(d && (d.key || d.id || d))
          if (!key) continue
          if (measurable.size && !measurable.has(key)) badDisc.push(key)
        }
      }
      if (badDisc.length) out.push('recipe 里的判别量不可测（不在 priors 也不在 extracted）：' + [...new Set(badDisc)].join('、'))
    }
    return out
  },
  absorbed(dir) {
    const a = readJson(j(dir, 'absorbed.json'))
    if (!a) return ['缺 absorbed.json（调查结果没被吸收）']
    const out = []
    if (!Array.isArray(a.takeaways) || a.takeaways.length === 0) out.push('takeaways 为空')
    if (a.changedApproach !== true && !String(a.note || '').trim()) out.push('没说明调查是否改变了做法')
    return out
  },
  /**
   * 串行调查的段门（0.52）：这一段在 research.json.stages.<key> 里必须交够东西，下一段才准开工。
   * 判的不是「查得全不全」，而是「有没有把上一段当输入、有没有落地结论」：
   *   summary 非空 + keyPoints ≥3（每条都要能被下一段翻成参数/判据）+ sources ≥1 + corrects[] 是数组。
   * 缺 corrects 等于没检查过前一段 —— 串行的全部价值就在这一步，所以它是硬字段（没有就写 []）。
   */
  /**
   * 顾问段（2026-12-16 方案 B）：**程序自己跑** harness/advisor.mjs，然后核它的产物。
   *
   * 不是 worker 会为什么：worker 是「派子代理 + 收票」，而这一段我们**不许 agent 插手调用**
   * （用户实测：它不会调提示词，服从性也低）。所以这里先执行脚本，再复用 researchStage 的形状检查。
   *
   * 失败分两种：
   *   exit 2   前四段没查全 —— 这是上游的错，报清楚让前面补，不算这一段失败
   *   其他非0  豆包调用挂了（没登录/超时/网络）—— 原样把 stderr 带出来，别只说「失败了」
   */
  /**
   * 探本机 DSH Web 端口：对每个 127.0.0.1 监听端口问一次 /websearch/web/status，认领它的就是 DSH。
   * 用同步 HTTP（spawnSync + node -e）避免把整个 pipeline 改成异步。
   */
  discoverWebPort() {
    // 探测逻辑住在 harness/probe-web-port.mjs：
    //   ① 那里不用转义（塞进 node -e 的字符串要过两层引号，2026-12-16 现场因此恒返回空）；
    //   ② 它验的不只是 200，还验响应体是 { ok:true, sites:[] } —— 别的 node 服务也会对任意路径回 200。
    try {
      const script = fileURLToPath(new URL('./probe-web-port.mjs', import.meta.url))
      const res = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 30_000 })
      const found = String(res.stdout || '').trim()
      return /^\d+$/.test(found) ? found : ''
    } catch {
      return ''
    }
  },
  advisorRan(dir, node) {
    const key = String((node && node.stageKey) || 'advisor')
    /*
     * 2026-12-17 用户要求：Gemini 顾问与豆包顾问并行，互不看见对方结果，最后两路收拢合并。
     *
     * 两路都在同一个程序节点里并发跑（harness/advisor-dual.mjs：两个 advisor.mjs 子进程各自写独立
     * 结果文件，收齐后一次写回 research.json 的 stages.advisor / stages.advisorGemini 与合流产物
     * stages.advisorMerged）。prompt 只由前四段拼成（advisor.mjs 的 STAGES），所以两路天然互不可见。
     *
     * 幂等：两路产物都齐了就不再调一次外部 AI；若只差合流，当场合流不发请求。
     */
    try {
      const rj = readJson(j(dir, 'research.json'))
      const st = rj && rj.stages && typeof rj.stages === 'object' ? rj.stages : {}
      if (isAdvisorSideComplete(st.advisor) && isAdvisorSideComplete(st.advisorGemini)) {
        if (!isAdvisorMergedComplete(st.advisorMerged)) {
          rj.stages.advisorMerged = mergeAdvisorResults(st.advisor, st.advisorGemini)
          writeFileSync(j(dir, 'research.json'), JSON.stringify(rj, null, 2), 'utf8')
          console.log('顾问两路产物已存在，补做了合流（stages.advisorMerged）')
        } else {
          console.log('双顾问产物已存在（豆包 ' + String(st.advisor.rawText || '').trim().length + ' 字 / Gemini ' + String(st.advisorGemini.rawText || '').trim().length + ' 字），跳过重复调用')
        }
        return checks.researchStage(dir, { ...node, stageKey: key, id: '1.3e-advisor' })
      }
    } catch { /* 读不出来就当没交过，走正常调用 */ }
    const script = fileURLToPath(new URL('./advisor-dual.mjs', import.meta.url))
    /*
     * 端口发现（2026-12-16）：DSH Web 每次启动换端口，所以不能写死、也不方便让用户每次设环境变量。
     * 顺序：① 显式 DSH_WEB_PORT ② 从 127.0.0.1 的监听表里探（问 /websearch/web/status 认领）。
     */
    /*
     * 这里**不能写 this**（2026-12-16 修）：check 函数被从 checks 对象上拆下来单独调，`this` 是 undefined ——
     * 用模块级常量 `checks` 显式引用，不依赖调用方怎么调。
     */
    const port = process.env.DSH_WEB_PORT || checks.discoverWebPort()
    if (port === '') {
      return ['顾问段要调本机 DSH 的 /websearch/web/ask，但找不到 DSH Web 端口：确认 DSH 桌面正在运行，或显式设 DSH_WEB_PORT']
    }
    const res = spawnSync(process.execPath, [script, '--run', dir, '--port', String(port)], {
      encoding: 'utf8', timeout: 480_000,
    })
    if (res.status === 2) {
      return ['前四段没查全（advisor.mjs 拒绝开工）：' + String(res.stderr || '').trim().slice(0, 300)]
    }
    if (res.status !== 0) {
      const why = String(res.stderr || res.stdout || '').trim().slice(0, 500)
      return ['双顾问段调用失败（exit ' + res.status + '）：' + (why || '无输出')]
    }
    // 脚本跑完了还要核形状（与原豆包顾问段同一套规矩，另加 Gemini 一路与合流产物的检查）
    return checks.researchStage(dir, { ...node, stageKey: key, id: '1.3e-advisor' })
  },
  researchStage(dir, node) {
    const key = String((node && node.stageKey) || '')
    if (!key) return ['段门没拿到 stageKey（节点表写漏了）']
    // 只对"这一段真的发过票"的单严格执行：夹具/老单会直接把 stages/*.json 标成 done 而不交段产物，
    // 那种情况下卡在这里只会挡测试、挡不住任何真实问题。票是 step 出票时写的，跑过就一定在。
    const workerId = String(node.id).replace(/-gate$/, '')
    if (!existsSync(j(dir, TICKET_DIR, workerId + '.json'))) return []
    const rj = readJson(j(dir, 'research.json'))
    if (!rj) return ['缺 research.json']
    const stages = rj.stages && typeof rj.stages === 'object' ? rj.stages : {}
    const st = stages[key]
    if (!st) return ['缺 stages.' + key + '（这一段没交自己的段产物）']
    const out = []
    if (!String(st.summary || '').trim()) out.push('stages.' + key + '.summary 为空')
    const kp = Array.isArray(st.keyPoints) ? st.keyPoints.filter((x) => String(x || '').trim()) : []
    if (kp.length < 3) out.push('stages.' + key + '.keyPoints 只有 ' + kp.length + ' 条（可落地的结论至少 3 条）')
    const src = Array.isArray(st.sources) ? st.sources.filter((x) => String(x || '').trim()) : []
    if (src.length < 1) out.push('stages.' + key + '.sources 为空（URL 或本地 path，至少 1 条）')
    if (!Array.isArray(st.corrects)) out.push('stages.' + key + '.corrects 必须是数组（没有要纠的就写 []）')
    /*
     * 豆包顾问段（2026-12-16）比别的段多三条硬要求 —— 因为它的产出是**下游直接抄的施工方案**，
     * 摘要化就等于让主 Agent 二次转述，转述一次掉一层（用户实测：DS 会擅自阉割缩水）。
     *
     *   rawText       豆包原样的完整回答（纯文本、可一键复制）；与 summary 分开存，不许合并
     *   steps[]       可执行的实现步骤，每条带「改什么/怎么改」，至少 3 条
     *   inputsFrom[]  明确了它吃的是前四段的哪些结论（引用锚点），没有就等于没读调研
     */
    if (key === 'advisor') {
      const raw = String(st.rawText || '').trim()
      if (raw === '') out.push('stages.advisor.rawText 为空（豆包答复要原样存，不许只留摘要）')
      else if (raw.length < 300) out.push('stages.advisor.rawText 只有 ' + raw.length + ' 字，不像一份完整方案')
      const steps = Array.isArray(st.steps) ? st.steps.filter((x) => String(x || '').trim()) : []
      if (steps.length < 3) out.push('stages.advisor.steps 只有 ' + steps.length + ' 条（可执行实现步骤至少 3 条）')
      const from = Array.isArray(st.inputsFrom) ? st.inputsFrom.filter((x) => String(x || '').trim()) : []
      if (from.length < 2) out.push('stages.advisor.inputsFrom 只有 ' + from.length + ' 条（要说明吃了前四段哪些结论，至少 2 条）')
    }
    /*
     * 2026-12-17：豆包顾问多了并行的 Gemini 顾问（stages.advisorGemini）与两路收拢（stages.advisorMerged）。
     * 闸挂在豆包段上一起核：两路都得在、合流也得在，少一路/没合流都不算顾问段交完。
     */
    if (key === 'advisor') {
      const g = stages.advisorGemini
      if (!g || typeof g !== 'object') {
        out.push('缺 stages.advisorGemini（Gemini 顾问没交：与豆包顾问并行那一路）')
      } else {
        const rawG = String(g.rawText || '').trim()
        if (rawG === '') out.push('stages.advisorGemini.rawText 为空（Gemini 答复要原样存，不许只留摘要）')
        else if (rawG.length < 300) out.push('stages.advisorGemini.rawText 只有 ' + rawG.length + ' 字，不像一份完整方案')
        const stepsG = Array.isArray(g.steps) ? g.steps.filter((x) => String(x || '').trim()) : []
        if (stepsG.length < 3) out.push('stages.advisorGemini.steps 只有 ' + stepsG.length + ' 条（可执行实现步骤至少 3 条）')
        const fromG = Array.isArray(g.inputsFrom) ? g.inputsFrom.filter((x) => String(x || '').trim()) : []
        if (fromG.length < 2) out.push('stages.advisorGemini.inputsFrom 只有 ' + fromG.length + ' 条（要说明吃了前四段哪些结论，至少 2 条）')
      }
      const mm = stages.advisorMerged
      if (!mm || typeof mm !== 'object') {
        out.push('缺 stages.advisorMerged（两路顾问没有收拢合并）')
      } else {
        const rawM = typeof mm.rawText === 'string' ? mm.rawText.trim() : ''
        if (rawM === '') out.push('stages.advisorMerged.rawText 为空（两路原文合流后要保留全文）')
        const stepsM = Array.isArray(mm.steps) ? mm.steps.filter((x) => String(x || '').trim()) : []
        if (stepsM.length < 3) out.push('stages.advisorMerged.steps 只有 ' + stepsM.length + ' 条')
        const br = mm.branches
        if (!br || typeof br !== 'object' || !isAdvisorSideComplete(br.doubao) || !isAdvisorSideComplete(br.gemini)) {
          out.push('stages.advisorMerged.branches 必须原样带 doubao 与 gemini 两路（缺一路或那一路不完整）')
        }
      }
    }
    return out
  },
  intent(dir) {
    const i = readJson(j(dir, 'intent.json'))
    if (!i) return ['缺 intent.json']
    const rj = readJson(j(dir, 'research.json')) || { extracted: [] }
    const ext = Array.isArray(rj.extracted) ? rj.extracted : []
    const out = []
    if (!i.restate || !String(i.restate).trim()) out.push('restate 为空')
    if (!Array.isArray(i.criteria) || i.criteria.length === 0) out.push('criteria 为空')
    if (!Array.isArray(i.anchors) || i.anchors.length === 0) out.push('anchors 为空')
    if (i.confirmed !== true) out.push('confirmed 不是 true')
    ;(i.criteria || []).forEach((c) => {
      const id = c && c.id ? c.id : '(无id)'
      const meas = String((c && (c.howMeasured || c.how)) || '')
      // 定稿判据也必须交代"怎么量"（2026-11-20 自检发现：这条只在第二轮转译里查，1.10 漏了，
      // 于是「只有 target、没量法」的判据能一路走到验收）。manual/noMetric 另走下面两条分支。
      // 只在"连指标名都没有、也没写量法"时才挡：写了 metric 的由 2.3 的 MEASURE_V 闸负责
      // （内置量法有 20+ 种，1.10 这里不重复维护一份名单）。
      const hasMetric = c && typeof c.metric === 'string' && c.metric.trim() !== ''
      if (c && c.noMetric !== true && c.manual !== true && !hasMetric && !c.userWords && !meas.trim()) {
        out.push(id + '：既没 metric、也没 userWords/howMeasured（这条判据到验收时没人知道该怎么量）')
        return
      }
      if (c && c.noMetric === true) { if (!meas.trim()) out.push(id + '：标了 noMetric 却没写理由'); return }
      // L1（2026-11-18）：profile 型判据——比"排列"而不是"总量"（行剖面/时间序列/树形……）
      // 目标不是数值而是一条参考序列 + 一个相关下限。图像只是首个实现，别的领域照同样的形状写提取器。
      if (String((c && c.kind) || '') === 'profile') {
        const metric = String((c && (c.metric || c.id)) || '')
        const ref = ext.find((e) => e && e.what === metric && e.kind === 'profile' && Array.isArray(e.value))
        if (!ref) { out.push(id + '：research.extracted 里没有 kind=profile 的 ' + metric + '（先 preflight 量参考）'); return }
        // minCorr 没写就用 preflight 按留一法算出来的建议值（阈值来自分布，别拍肚子）
        const minCorr = Number.isFinite(Number(c && c.minCorr)) ? Number(c.minCorr) : Number(ref.minCorrHint)
        if (!Number.isFinite(minCorr) || minCorr <= 0 || minCorr > 1) {
          out.push(id + '：profile 型判据要写 minCorr（0~1）；若参考 ≥3 帧，preflight 会给出 minCorrHint 可直接抄'); return
        }
        if (ref.value.length < 8) { out.push(id + '：参考 ' + metric + ' 只有 ' + ref.value.length + ' 个桶，太粗（≥8）'); return }
        return
      }
      const target = Number(c && c.target)
      if (!Number.isFinite(target)) { out.push(id + '：没有数值 target（阈值要来自实测，或显式 noMetric）'); return }
      // dir（2026-11-18）：**判据方向必须显式写**，不许把「参考实测的近似区间」当双侧门。
      // 踩过的坑：p99 ≥0.045（下限）被写成 ≤0.0523（上限），第 3 轮为一个不存在的上限牺牲了 p50 与 C4。
      // 语义：lower = 下限型（target 不低于某条实测 min）；upper = 上限型（不高于某条实测 max）；
      //       two-sided = 区间型（落在某条实测 [min,max] 内，旧行为）。
      const dir = String((c && (c.dir || c.direction)) || '').trim().toLowerCase()
      if (!dir) { out.push(id + '：缺 dir（lower / upper / two-sided）——判据方向不能省，写反过一次，代价是一整轮'); return }
      if (!['lower', 'upper', 'two-sided'].includes(dir)) {
        out.push(id + '：dir=' + dir + ' 不认识（只能是 lower / upper / two-sided）'); return
      }
      const list = ext.filter((e) => e && Number.isFinite(Number(e.value)))
      if (list.length === 0) return
      const okRange = list.some((e) => {
        const v = Number(e.value)
        const mn = Number.isFinite(Number(e.min)) ? Number(e.min) : v
        const mx = Number.isFinite(Number(e.max)) ? Number(e.max) : v
        if (dir === 'lower') return target >= mn - 1e-9
        if (dir === 'upper') return target <= mx + 1e-9
        return target >= mn - 1e-9 && target <= mx + 1e-9
      })
      if (!okRange) {
        const why = dir === 'lower'
          ? 'target=' + target + ' 低于所有实测 min（下限型：不许比实测的最弱者还低）'
          : dir === 'upper'
            ? 'target=' + target + ' 高于所有实测 max（上限型：不许比实测的最强者还高）'
            : 'target=' + target + ' 不在任何实测区间里'
        out.push(id + '：' + why)
      }
    })

    // ── 可落地方案的硬证据（0.52）：判据必须能映射到「公式 ↔ 画面上哪一幕」。
    // 用户 2026-11-27 的原话：改版的目的是把口头描述高质量翻译成可落地方案。
    // 只写 target 不写"它对应画面上的什么、这个数怎么算出来的"，判据就退化成一串数字。
    const map = Array.isArray(i.mapping) ? i.mapping : []
    if (getBudget(dir).requireMapping !== true) {
      // 没开 strict 就不查（见 budget.requireMapping 注释）；写了就照查，写错一样拦
    } else if (map.length === 0) {
      out.push('缺 mapping[]（每条判据 ↔ 公式 ↔ 画面上哪一幕；这是"可落地方案"的证据）')
    } else {
      const ids = new Set((i.criteria || []).map((c) => String((c && c.id) || '')))
      map.forEach((m, k) => {
        const ref = String((m && (m.criterion || m.id)) || '')
        if (!ref) out.push('mapping[' + k + ']：没写 criterion（对哪条判据）')
        else if (!ids.has(ref)) out.push('mapping[' + k + ']：' + ref + ' 对不上 criteria 里的 id')
        if (!String((m && m.onScreen) || '').trim()) out.push('mapping[' + k + ']：缺 onScreen（画面上哪一幕）')
        if (!String((m && (m.formula || m.how)) || '').trim()) out.push('mapping[' + k + ']：缺 formula（这个数怎么来的）')
      })
    }

    // ── 判据自查（第 1 天 hardening，2026-11-18）：量错了对象 / 换个阈值结论就翻 —— 不许开工
    {
      const rj = readJson(j(dir, 'research.json')) || { extracted: [] }
      const get = (what) => {
        const e = (Array.isArray(rj.extracted) ? rj.extracted : []).find((x) => x && x.what === what)
        return e && Number.isFinite(Number(e.value)) ? Number(e.value) : null
      }
      const bandMax = get('maskRowBandMax')
      const sens = get('maskSensitivity')
      const accepted = i && i.maskAccepted === true
      if (!accepted && bandMax !== null && bandMax > 0.6) {
        out.push('掩膜健康度不过：主体有 ' + (bandMax * 100).toFixed(0) + '% 集中在 20% 高度带里 —— 判据很可能只量到了一条亮带（不是主体）。'
          + '先换阈值重测（preflight 会给出 maskThrAuto），或写 intent.maskAccepted=true 承认这次就是要量那条带')
      }
      if (!accepted && sens !== null && sens > 0.25) {
        out.push('掩膜敏感性不过：阈值上下浮动 40% 时主体占比变化 ' + (sens * 100).toFixed(0) + '% —— 换个阈值结论就翻的判据不该拿去验收。'
          + '先固定阈值/换自适应阈值重测，或写 intent.maskAccepted=true 说明已知风险')
      }
    }

    // ── 领域先验（R2，2026-11-18）：靶必须落在「合理量级」里，且先验里每条判别量都要有判据
    const domain = String(i.domain || '')
    const prior = domain && PRIORS[domain] ? PRIORS[domain] : null
    if (prior) {
      const waived = new Set((Array.isArray(i.priorWaived) ? i.priorWaived : []).map((x) => String((x && x.key) || x || '')))
      const covered = new Set()
      for (const c of i.criteria || []) {
        const cid = c && c.id ? c.id : '(无id)'
        const key = String((c && (c.metric || c.id)) || '')
        if (!prior[key] || !Array.isArray(prior[key].range)) continue
        covered.add(key)
        if (String(c.kind || '') === 'profile' || Array.isArray(c.target)) continue
        const t = Number(c.target)
        const lo = Number(prior[key].range[0]), hi = Number(prior[key].range[1])
        if (Number.isFinite(t) && (t < lo || t > hi) && !String(c.priorException || '').trim()) {
          out.push(cid + '：target=' + t + ' 不在先验区间 [' + lo + ', ' + hi + ']（' + (prior[key].why || key)
            + '）——要么改靶，要么写 priorException 说明为什么这次要破例')
        }
      }
      // 只有「判别量」必须有判据；「参数」（sigma/ambient/lightSteps…）是旋钮，不该逼人写判据
      const discriminators = Object.keys(prior).filter((k) => (prior[k] && prior[k].role) === 'discriminator')
      const missing = discriminators.filter((k) => !covered.has(k) && !waived.has(k))
      if (missing.length) {
        out.push('先验里有判别量没有对应判据：' + missing.join('、')
          + '（加上判据；真不测就写 priorWaived 说明为什么不测——这一条就是治「判据缺项」的）')
      }
    }
    return out
  },
  plan(dir) {
    const p = readJson(j(dir, 'plan.json'))
    if (!p) return ['缺 plan.json（没列工单）']
    const out = []
    if (!Array.isArray(p.orders) || p.orders.length === 0) out.push('orders 为空')
    if (!p.executor || !p.executor.model) out.push('没配执行员模型')

    // ── 活性扫描（2026-11-18 试刀教训）：没证明旋钮会动，不许开搜
    // 现场：按配方把 lightSteps 6→1，抓出来的帧逐字节相同；20 张候选里有 5 张死在空转。
    const budget = getBudget(dir)
    if (budget.probe !== false) {
      const lv = readJson(j(dir, 'params-liveness.json'))
      if (!lv) {
        out.push('缺 params-liveness.json —— 先扫活性：node harness/liveness.mjs --run ' + dir + ' --probe probe.json')
      } else {
        const vars = (Array.isArray(p.variables) ? p.variables : []).map(String)
        if (vars.length === 0) out.push('plan.variables 为空（这一轮打算动哪几根轴？）')
        const table = new Map((Array.isArray(lv.params) ? lv.params : []).map((x) => [String(x && x.name), x && x.status]))
        const unknown = vars.filter((v) => !table.has(v))
        if (unknown.length) out.push('这些变量没做过活性扫描：' + unknown.join('、') + '（在 probe.json 的 params 里补上）')
        const dead = vars.filter((v) => table.get(v) === 'dead')
        if (dead.length) out.push('这些变量是死参数（改了逐字节相同），别放进 variables：' + dead.join('、'))
        const live = vars.filter((v) => table.get(v) === 'live' || table.get(v) === 'weak')
        if (vars.length && live.length === 0) out.push('variables 里没有一根活轴——先找一根会动的参数再开搜')
        if (!lv.capture) out.push('params-liveness.json 没记 capture 命令（无法证明是真跑出来的）')
      }
    }
    return out
  },
  executed(dir, node) {
    const m = String(node.id).match(/2\.2-exec-r(\d+)/)
    const rounds = j(dir, 'rounds')
    if (!existsSync(rounds)) return ['缺 rounds/ 目录']
    const files = readdirSync(rounds).filter((f) => f.endsWith('.json')).sort()
    if (files.length === 0) return ['rounds/ 里没有 NN.json']
    const name = m ? m[1].padStart(2, '0') + '.json' : files[files.length - 1]
    const last = readJson(j(rounds, name))
    if (!last) return ['第 ' + name + ' 轮读不出来']
    const out = []
    if (!last.shot && !last.preview) out.push('没有截图或可运行入口')
    if (!Array.isArray(last.changes) || last.changes.length === 0) out.push('没写改了什么')
    // 反早停硬闸（2026-11-18）：工作量下限。实测两条臂都只拍 10~12 帧就跑，
    // 因为「多试」从来没被校验过。这里把它变成通过条件（budget.exec 可关）。
    const rules = execRules(getBudget(dir))
    // ── 上下文预算可校验（S2，2026-11-18）：执行员只许读票面声明的文件，交活时自报 readFiles[]
    if (rules.enforceReadFiles !== false) {
      const allow = allowedReadPaths(dir, node)
      if (!Array.isArray(last.readFiles)) {
        out.push('缺 readFiles[]：交活时列出你真读过的文件（票面声明之外的一律不许读）')
      } else {
        const bad = last.readFiles.map(String).filter((f) => f.trim() && !allow.some((a) => f === a || f.startsWith(a.replace(/[\\/]$/, '') + '/') || f.startsWith(a.replace(/[\\/]$/, '') + '\\')))
        if (bad.length) out.push('读了票面之外的文件：' + bad.slice(0, 3).join('、') + (bad.length > 3 ? ' 等 ' + bad.length + ' 个' : '') + '（上下文预算要靠这个兜住）')
      }
    }
    // 有 split.json（拆窄票）时，工作量下限按**每张窄票**算，并要求结果覆盖所有票 id
    const split = readJson(j(dir, 'split.json'))
    const splitTasks = split && Array.isArray(split.tasks) ? split.tasks : []
    if (splitTasks.length > 0) {
      const results = Array.isArray(last.tasks) ? last.tasks : []
      if (results.length === 0) out.push('有 split.json 但 rounds/' + name + ' 缺 tasks[]（每张窄票都要交一份结果）')
      for (const st of splitTasks) {
        const tid = String((st && st.id) || '')
        const got = results.find((x) => x && String(x.id) === tid)
        if (!got) { out.push('窄票 ' + (tid || '(无id)') + ' 没有结果（tasks[] 里缺这一项）'); continue }
        if (rules.minVariants > 0) {
          const v = Array.isArray(got.variants) ? got.variants : []
          if (v.length < rules.minVariants) out.push('窄票 ' + tid + '：变体只有 ' + v.length + ' 个，少于下限 ' + rules.minVariants)
          if (rules.requireBaseline !== false && v.length && !v.some((x) => x && x.isBaseline === true)) {
            out.push('窄票 ' + tid + '：变体里没有 isBaseline:true（先照参考默认参数跑一遍当锚点）')
          }
        }
        if (rules.requireAB) {
          const ab = Array.isArray(got.abShots) ? got.abShots : []
          if (ab.length === 0) out.push('窄票 ' + tid + '：缺 abShots[]（至少 1 张单变量 A/B 判别帧）')
        }
        // S4：票面 accept 每一项都要有一条实测（治「注意力没覆盖完整需求」）
        const accIds = (Array.isArray(st.accept) ? st.accept : []).map((a) => String((a && (a.id || a.metric)) || '')).filter(Boolean)
        if (accIds.length) {
          const ev = Array.isArray(got.acceptEvidence) ? got.acceptEvidence : []
          const missing = accIds.filter((id) => !ev.some((e) => e && String(e.id) === id && Number.isFinite(Number(e.measured))))
          if (missing.length) out.push('窄票 ' + tid + '：这些验收没给实测 acceptEvidence：' + missing.join('、'))
        }
      }
      if (splitTasks.length > 0) return out   // 拆了窄票就按窄票算，不再要求整轮级别的 variants
    }
    if (rules.minVariants > 0) {
      const variants = Array.isArray(last.variants) ? last.variants : null
      if (!variants) out.push('rounds/' + name + ' 缺 variants[]（本轮至少 ' + rules.minVariants + ' 个变体，每个写 name + 抓帧）')
      else if (variants.length < rules.minVariants) {
        out.push('变体只有 ' + variants.length + ' 个，少于本轮下限 ' + rules.minVariants + ' 个（凑数不如多试：预算没用完就别交活）')
      } else {
        const noShot = variants.filter((v) => !v || !(v.shot || v.png))
        if (noShot.length) out.push(noShot.length + ' 个变体没写抓帧（variants[].shot）')
        // R5：必须有一个「照参考默认参数」的 baseline——否则全是相对自己错误区间的漂移
        if (rules.requireBaseline !== false && !variants.some((v) => v && v.isBaseline === true)) {
          out.push('variants 里没有一个 isBaseline:true 的变体（照参考实现的默认参数先跑一遍，再谈偏移）')
        }
      }
    }
    if (rules.requireAB) {
      const ab = Array.isArray(last.abShots) ? last.abShots : []
      if (ab.length === 0) out.push('缺 abShots[]：至少要 1 张单变量 A/B 判别帧（只动一个变量、命名带 _ab_<变量>）')
    }
    return out
  },
  verified(dir) {
    const v = readJson(j(dir, 'verify.json'))
    if (!v) return ['缺 verify.json（没验收）']
    // 快照三件套**硬拦**（2026-11-18 教训：昨晚 mimo 余额耗尽、成果没存下来，无法复原）。
    // 以前只写 verify.caveat 留痕 —— 留痕不解决问题，验收这一关必须挡住。
    const out0 = []
    const budgetV = getBudget(dir)
    if (budgetV.requireSnapshot !== false) {
      const rounds = j(dir, 'rounds')
      let nums = []
      try { nums = readdirSync(rounds).filter((f) => /^\d+\.json$/.test(f)).map((f) => String(Number(f.split('.')[0]))) } catch { nums = [] }
      for (const r of [...new Set(nums)]) {
        const missing = snapshotMissing(dir, Number(r))
        if (missing.length) {
          out0.push('r' + r + ' 快照不全（缺 ' + missing.join('、') + '）——没有快照 = 这版成果无法复原，先补：'
            + 'node harness/snapshot.mjs --run ' + dir + ' --tag r' + r + ' --file <改过的源文件>...')
        }
      }
    }
    // ㉞ 崩坏自检**优先于任何数值判据**：列进 verify.shots 的帧先证明没崩（洋红 / 纯色大块 / 全黑全白），
    // 崩了的帧再"接近目标"也是废图 —— 数值判据不许放行它。
    const crash = []
    const shots = Array.isArray(v.shots) ? v.shots : []
    for (const s of shots) {
      const name = String(s || '').trim()
      if (!name) continue
      const file = isAbsolute(name) ? name : j(dir, name)
      if (!existsSync(file)) {
        crash.push('崩坏自检：' + name + ' 不存在（列进 verify.shots 就要能查到）')
        continue
      }
      const r = crashCheck(file)
      if (r.fail) crash.push('崩坏自检不通过：' + name + ' → ' + r.reasons.join('；'))
    }
    const out = [...out0, ...crash]
    if (v.runs !== true) out.push('没有确认能跑（编译/加载通过）')
    if (v.visible !== true) out.push('没有确认能看（有图或入口）')

    // ── 帧证据闸（0.52）：帧要能自证「它是这一版代码出的」，不是上一版留下来的
    // 血换来的：礁石前的海岸单 r2 帧与 r1 只差 0.076% —— 是旧态帧，判据全绿却等于没验收。
    // 三条硬规矩（都可以显式豁免，但豁免必须写理由）：
    //   ① 每个 verify.shots 的帧要有旁证 servedSha（哪一版代码出的）；跑 harness/framesha.mjs 就能补。
    //   ② 帧旁证里的 sha256 必须等于文件真实 sha256（改过图/换过帧 = 旁证对不上）。
    //   ③ 第 2 轮及以后，servedSha 不许与上一轮相同（除非 verify.shaUnchangedReason 写明"只改参数没改码"）；
    //      若给了 frameEvidence.prevFrames，同机位帧的逐像素差异必须 >1%。
    // 只在"真有轮次"的单上要求帧证据：rounds/ 都没有 = 初始化中的单/单测夹具，
    // 逼它先交 servedSha 没有意义（也挡不住旧态帧，因为还没有"上一轮"可比）。
    if ((Array.isArray(v.shots) && v.shots.length > 0)
      && existsSync(j(dir, 'rounds'))
      && getBudget(dir).requireFrameEvidence !== false) {
      const fe = v.frameEvidence && typeof v.frameEvidence === 'object' ? v.frameEvidence : {}
      const servedSha = String(v.servedSha || fe.servedSha || '').trim()
      if (!servedSha) {
        out.push('缺 servedSha（这帧是哪一版代码出的？跑 node harness/framesha.mjs --url <页面> 拿 sha，再写进 verify.servedSha）')
      }
      for (const s of (Array.isArray(v.shots) ? v.shots : [])) {
        const name = String(s || '').trim()
        if (!name) continue
        const file = isAbsolute(name) ? name : j(dir, name)
        if (!existsSync(file)) continue
        const side = file + '.json'
        if (!existsSync(side)) continue
        try {
          const sc = readJson(side) || {}
          const real = createHash('sha256').update(readFileSync(file)).digest('hex')
          const claimed = String(sc.sha256 || '').trim()
          if (claimed && claimed !== real) out.push('帧旁证对不上：' + name + ' 的 .json 写 sha256=' + claimed.slice(0, 12) + '，文件实际=' + real.slice(0, 12) + '（换过帧没更新旁证，或旁证是旧帧的）')
        } catch { /* 旁证读不出就当没有 */ }
      }
      const rn = Number(v.round) || 0
      if (rn > 1 && servedSha) {
        const prevV = readJson(j(dir, 'rounds', String(rn - 1).padStart(2, '0') + '.json')) || {}
        const prevSha = String(prevV.servedSha || (prevV.verify && prevV.verify.servedSha) || '').trim()
        if (prevSha && prevSha === servedSha && !String(v.shaUnchangedReason || '').trim()) {
          out.push('本轮 servedSha 与上一轮相同（' + prevSha.slice(0, 12) + '）：这大概率是旧态帧'
            + '——若确定只改了参数没改代码，写 verify.shaUnchangedReason 说明')
        }
      }
      const prevFrames = Array.isArray(fe.prevFrames) ? fe.prevFrames : []
      prevFrames.forEach((pf, i) => {
        const name = String((v.shots || [])[i] || '').trim()
        if (!name || !pf) return
        const a = isAbsolute(name) ? name : j(dir, name)
        const b = isAbsolute(String(pf)) ? String(pf) : j(dir, String(pf))
        if (!existsSync(a) || !existsSync(b)) return
        try {
          const frac = frameDiff(decodePng(readFileSync(a)), decodePng(readFileSync(b))).frac
          if (Number.isFinite(frac) && frac <= 0.01) out.push('帧与上一轮同机位几乎一样：' + name + ' 与 ' + pf + ' 只差 ' + (frac * 100).toFixed(2) + '%（>1% 才算新帧）')
        } catch { /* 读不出就跳过 */ }
      })
    }

    // ── 判据锁（0.52）：执行期改判据 = 换尺子去量成果，必须留理由
    {
      const lock = readJson(j(dir, 'criteria.lock.json'))
      if (lock && lock.sha) {
        const nowSha = criteriaSha(dir)
        if (nowSha && nowSha !== String(lock.sha) && !String(v.criteriaChangeReason || '').trim()) {
          out.push('判据被改过（定稿时 sha=' + String(lock.sha).slice(0, 8) + '，现在=' + nowSha.slice(0, 8)
            + '）：执行期换尺子必须写 verify.criteriaChangeReason 说明为什么')
        }
      }
    }

    // 结构指纹验收（L1+L2/L3，2026-11-18）：intent 里有 profile 判据时自动量候选剖面并比相关。
    // **候选剖面的来源与领域解耦**：
    //   ① verify.profiles[<metric>] —— 任意领域自己写的提取器（日志/时延/树形…），最通用；
    //   ② 没给 profiles 且 metric==='rowProfile' 时，回退到"量第一张帧"（图像实现）。
    // 为什么必须解耦：这一层正是"分布判据全绿、构图/排列全错"的漏网处，而渲染只是它的第一个使用者。
    const it = readJson(j(dir, 'intent.json'))
    const profCrit = it && Array.isArray(it.criteria) ? it.criteria.filter((c) => c && String(c.kind) === 'profile') : []
    if (profCrit.length) {
      const rj = readJson(j(dir, 'research.json')) || { extracted: [] }
      const provided = v.profiles && typeof v.profiles === 'object' ? v.profiles : {}
      const shot = (Array.isArray(v.shots) ? v.shots : []).map(String).find((x) => x.trim())
      let imageProfile = null
      let imageShot = null
      const needImage = profCrit.some((c) => String(c.metric || c.id) === 'rowProfile' && !Array.isArray(provided.rowProfile))
      if (needImage) {
        if (!shot) out.push('有 rowProfile 判据但没有 verify.shots[0]，也没在 verify.profiles 里给剖面：无法量结构')
        else {
          const file = isAbsolute(shot) ? shot : j(dir, shot)
          imageShot = file
          try { imageProfile = profileFromFile(file, 64) } catch (e) { out.push('结构指纹：读不了 ' + shot + '（' + (e && e.message) + '）') }
        }
      }
      for (const c of profCrit) {
        const metric = String(c.metric || c.id)
        const ref = (rj.extracted || []).find((e) => e && e.what === metric && Array.isArray(e.value))
        if (!ref) continue
        const topFrac = Number.isFinite(Number(ref.topFrac)) ? Number(ref.topFrac) : 1
        const maskThr = String(ref.maskMode || '') === 'auto' ? 'auto' : 0.10
        const candProf = Array.isArray(provided[metric]) ? provided[metric]
          : (metric === 'rowProfile' && imageShot ? profileFromFile(imageShot, 64, topFrac, maskThr) : null)
        if (!Array.isArray(candProf)) { out.push('结构指纹 ' + metric + '：既没在 verify.profiles 里给，也不是可自动抽取的 rowProfile'); continue }
        const corr = profileCorr(ref.value, candProf)
        // 与 checks.intent 同口径：没写 minCorr 就用留一法建议值
        const need = Number.isFinite(Number(c.minCorr)) ? Number(c.minCorr) : Number(ref.minCorrHint)
        if (!(corr >= need)) {
          out.push('排列与参考不像：' + metric + ' 相关 ' + corr.toFixed(3) + ' < 下限 ' + need
            + '（参考带 ' + need + '~1；总量对得上但"摆法"不对，这条就是抓这个的）')
        }
      }
    }
    // ── 标量判据也进闸（2026-11-18 回放测试暴露的洞）：
    // 灰雾云（cloudDarkFrac 0.039，靶 0.2532）在 2.3 被**放行**，因为 verify 只查了 profile 与崩坏。
    // 结论：判据只要写进了 intent，就必须在交付前被真的量一遍 —— 否则"判据缺项"会变成"判据摆设"。
    const intentV = readJson(j(dir, 'intent.json')) || {}
    const researchV = readJson(j(dir, 'research.json')) || {}
    const bandsV = new Map()
    for (const e of (Array.isArray(researchV.extracted) ? researchV.extracted : [])) {
      if (e && e.what && Number.isFinite(Number(e.min)) && Number.isFinite(Number(e.max))) bandsV.set(String(e.what), [Number(e.min), Number(e.max)])
    }
    // 判据自带带子（2026-11-20）：有些指标**参考里根本量不出来**（垂度、帧间差异都是需求阈值），
    // 硬要求"先量参考"就只能把它们降级成人工判据。改成允许判据自己声明 band：
    //   { "id":"C5", "metric":"frameDeltaFrac", "band":{ "min":0.05, "max":1, "source":"需求+参考实测 0.21 的 1/4" } }
    // 来源写进 verify 时由 verify.rationale 记录（谁定的、依据什么），不是拍脑袋。
    const bandSources = {}
    for (const c of (Array.isArray(intentV.criteria) ? intentV.criteria : [])) {
      const b = c && c.band
      if (!b || !Number.isFinite(Number(b.min)) || !Number.isFinite(Number(b.max))) continue
      const m = String(c.metric || c.id || '')
      if (!m) continue
      // 判据显式声明了就**覆盖**参考带：参考带可能被垫片/口径污染（如 brightFrac 参考全 0），
      // 而需求阈值是用户定的；两者冲突时以判据声明为准，并把来源记下来。
      bandsV.set(m, [Number(b.min), Number(b.max)])
      bandSources[m] = String(b.source || '判据自带')
    }
    const MEASURE_V = {
      cloudDarkFrac: (f) => toneFractions(decodePng(readFileSync(f))).cloudDarkFrac,
      cloudBrightFrac: (f) => toneFractions(decodePng(readFileSync(f))).cloudBrightFrac,
      cloudMeanLuma: (f) => toneFractions(decodePng(readFileSync(f))).cloudMeanLuma,
      topCoverage: (f) => scalarsFromFile(f).topCoverage,
      centroidY: (f) => scalarsFromFile(f).centroidY,
      subjectFrac: (f) => scalarsFromFile(f).subjectFrac,
      skyExposure: (f) => scalarsFromFile(f).skyExposure,
      bboxAspect: (f) => scalarsFromFile(f).bboxAspect,
      mean: (f) => probeFile(f).mean,
      p50: (f) => probeFile(f).p50,
      p95: (f) => probeFile(f).p95,
      p99: (f) => probeFile(f).p99,
      glowFrac: (f) => probeFile(f).glowFrac,
      brightFrac: (f) => probeFile(f).brightFrac,
      // 地平线垂度（2026-11-19）：逐列找天空/地表分界 → 去趋势 → 取二次项，回到画面边缘的像素高度。
      // 只对「只画球面」的 bare 帧有意义；有地形/海水的帧量到的是海面片边缘，不是星球地平线。
      horizonSagPx: (f) => horizonSag(f).sagAtEdgePx,
      // 高频噪点率（2026-11-19）：preflight/quick 早就在量它，但验收闸里没有 —— 于是"均值正常、
      // 满屏雪花"的帧只要 mean 在带里就过闸（回放测试 B 例就是这么漏掉的）。
      speckleRatio: (f) => speckleRatio(decodePng(readFileSync(f))),
      foamShare: (f) => foamComponents(decodePng(readFileSync(f))).foamShare,
      foamMeanComp: (f) => foamComponents(decodePng(readFileSync(f))).foamMeanComp,
      foamMaxShare: (f) => foamComponents(decodePng(readFileSync(f))).foamMaxShare,
      // 动态（2026-11-20）：要看"动没动"，必须至少两帧。verify.shots 里放 [t0, t1, ...]，
      // 这两条量法取前两张做差 —— 单帧时明确报错，不静默给 0。
      frameDeltaFrac: (f, ctx) => {
        const shots = (ctx && ctx.shots) || []
        const pick = (ctx && ctx.pick) || []
        const a = shots[pick[0] !== undefined ? pick[0] : 0]
        const b = shots[pick[1] !== undefined ? pick[1] : 1]
        if (!a || !b) throw new Error('帧间差异要至少 2 张帧（判据写 frames:[i,j]，verify.shots 里要有这两张）')
        return frameDiff(decodePng(readFileSync(a)), decodePng(readFileSync(b))).frac
      },
      frameDeltaMean: (f, ctx) => {
        const shots = (ctx && ctx.shots) || []
        const pick = (ctx && ctx.pick) || []
        const a = shots[pick[0] !== undefined ? pick[0] : 0]
        const b = shots[pick[1] !== undefined ? pick[1] : 1]
        if (!a || !b) throw new Error('帧间差异要至少 2 张帧（判据写 frames:[i,j]，verify.shots 里要有这两张）')
        return frameDiff(decodePng(readFileSync(a)), decodePng(readFileSync(b))).meanAbsDiff
      },
    }
    // 全部存在的帧（多帧量法要用；shotV 仍是"第一张存在的"）
    const shotVList = shots.map((x) => String(x || '').trim()).filter(Boolean)
      .map((n) => (isAbsolute(n) ? n : j(dir, n))).filter((f) => existsSync(f))
    const shotV = shotVList[0]
    if (shotV) {
      const shotLabel = String(shotV).split(/[\\/]/).pop()
      // ── 上屏自检（2026-11-19）：骨架没上屏 / 整帧基本是空的，不该靠人眼发现。
      // 教训：11 轮里 9 轮在空转，根因是几何根本没进视场，而当时一直在调颜色和机位。
      // 判据用「前景占比」（maskHealth 的主体掩膜）：<10% 就当没上屏。
      if (v.lookAlive !== true) {
        let mf = null
        try { mf = maskHealth(decodePng(readFileSync(shotV))).maskFrac } catch { mf = null }
        if (Number.isFinite(mf) && mf < 0.10) {
          out.push('上屏自检不过：' + shotLabel + ' 前景占比 maskFrac=' + mf.toFixed(4) + '（下限 0.10）' +
            ' —— 画面基本是空的：先查几何有没有进视场、相机是不是埋在地形里，别调颜色；'
            + '如果这一帧本来就该是空的（对照帧），在 verify.json 写 lookAlive: true')
        }
      }
      for (const c of (Array.isArray(intentV.criteria) ? intentV.criteria : [])) {
        if (!c || String(c.kind || '') === 'profile') continue
        if (c.manual === true) continue                     // 人工判据不进自动量测（走 manualSignoff）
        const metric = String(c.metric || c.id || '')
        const fn = MEASURE_V[metric]
        const band = bandsV.get(metric)
        if (!fn || !band) continue                          // 缺量法 / 缺带子由下面的「可量」闸统一报，别在这里重复
        let val
        // 量测抛错 / 量出非数值：以前是 continue（静默），等于把判据又变成摆设
        // 判据自己声明用哪几张帧（2026-11-20，多帧/动态目标必需）：
        //   c.frames: [1]       → 只量 verify.shots[1]（默认 [0]）
        //   c.frames: [1,2]     → 两帧量法取这两个（如帧间差异）
        //   c.aggregate:'median' → 对 frames 里每张各量一次再取中位（防单帧碰运气）
        // 以前所有判据都量 shots[0]，于是"bare 帧量垂度 / 主帧量过曝 / 两帧量动态"三者互斥。
        const pick = Array.isArray(c.frames) && c.frames.length ? c.frames.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x >= 0) : [0]
        const idxs = pick.filter((i) => i < shotVList.length)
        if (!idxs.length) {
          out.push('判据 ' + String(c.id || metric) + ' 指定的帧不存在：frames=' + JSON.stringify(c.frames) + '，verify.shots 只有 ' + shotVList.length + ' 张')
          continue
        }
        try {
          const ctx = { dir, shots: shotVList, pick, verify: v }
          const vals = idxs.map((i) => Number(fn(shotVList[i], ctx)))
          val = String(c.aggregate || '') === 'median'
            ? (() => { const s = [...vals].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) >> 1] : (s[(s.length / 2) - 1] + s[s.length / 2]) / 2 })()
            : vals[0]
          if (vals.some((x) => !Number.isFinite(x))) val = NaN
        } catch (e) {
          out.push('判据 ' + String(c.id || metric) + ' 量测抛错：' + metric + ' —— ' + ((e && e.message) || String(e)))
          continue
        }
        if (!Number.isFinite(val)) {
          out.push('判据 ' + String(c.id || metric) + ' 量测结果不是数：' + metric + '=' + String(val))
          continue
        }
        const [lo, hi] = band
        const dirn = String(c.dir || 'two-sided')
        // 方向语义（references/intent.md）：lower＝下限型（越大越好，必须 ≥ 参考下限）、
        // upper＝上限型（越小越好，必须 ≤ 参考上限）、two-sided＝落在带内。
        // 2026-11-19 修：这里原来把 lower/upper 写反了（lower 判 val<=hi、upper 判 val>=lo），
        // 于是上限型判据只要 ≥ 下限就算"通过"——"垂度 ≤1px"这种会永远绿。
        const ok = dirn === 'lower' ? val >= lo : dirn === 'upper' ? val <= hi : (val >= lo && val <= hi)
        if (!ok) {
          out.push('判据 ' + String(c.id || metric) + ' 出带：' + metric + '=' + val.toFixed(4) + '（参考带 ' + lo + ' ~ ' + hi + '，方向 ' + dirn + '）')
          continue
        }
        // 边缘通过（2026-11-19）：余量不到带宽的 5% 就不算"稳稳合格"。
        // 来由：B 臂曾以 0.001 的余量过 C2/C3，看着绿、其实一碰就出带。
        // 余量按方向算（2026-11-20 修）：单边判据只有"贴住那一边"才算危险。
        // 原来一律用 min(v-lo, hi-v)/((hi-lo)/2)，对 upper 型（越小越好）是错的 ——
        // 实测 brightFrac=0.0004、带 [0,0.02] 本是最优，却被判成"余量 4% 边缘通过"。
        const span = hi - lo
        const half = span / 2
        if (half > 0) {
          const margin = dirn === 'upper'
            ? (hi - val) / span        // 越小越好：离上限的余量
            : dirn === 'lower'
              ? (val - lo) / span      // 越大越好：离下限的余量
              : Math.min(val - lo, hi - val) / half
          if (margin < 0.05) {
            out.push('判据 ' + String(c.id || metric) + ' 边缘通过：' + metric + '=' + val.toFixed(4) +
              '（参考带 ' + lo + ' ~ ' + hi + '，余量 ' + (margin * 100).toFixed(1) + '% < 5%）—— 不算稳，靶往带心挪或加一轮')
          }
        }
      }
    }
    // ── 判据必须可量（2026-11-18 用户点破的洞）：
    // intent 里写 `metric: "horizonSagPx"` 这种没有内置量法的东西时，以前 verify 会**静默跳过**，
    // 于是"一条都量不了"也照样过闸 —— 这就是"走 selfloop，却连做完的标准都达不到"。
    // 现在：既不是 profile、也不在量测表、又没在 verify.profiles 里给提取器 → 直接挡。
    {
      const intentC = readJson(j(dir, 'intent.json')) || {}
      const providedP = v.profiles && typeof v.profiles === 'object' ? v.profiles : {}
      for (const c of (Array.isArray(intentC.criteria) ? intentC.criteria : [])) {
        if (!c || !c.id) continue
        const metric = String(c.metric || '')
        const isProfile = String(c.kind || '') === 'profile'
        if (c.manual === true) continue                    // 人工判据：走 verify.manualSignoff
        if (isProfile) continue                            // profile 有独立分支
        if (metric && Array.isArray(providedP[metric])) continue  // 自带提取器（剖面数组）
        if (!metric || !MEASURE_V[metric]) {                // 内置量法都没有 → 没法量
          out.push('判据 ' + String(c.id) + ' 没法量：metric=' + (metric || '(空)') +
            ' 既没有内置量法、也没在 verify.profiles 里给提取器 → 这条判据无法验收，不许通过')
          continue
        }
        // 有量法、没带子：这才是上一版漏掉的那半截（2026-11-19 补）。
        // 以前量测循环里 `if (!fn || !band) continue`，判据照样"通过"——完成标准又一次形同虚设。
        if (!bandsV.has(metric)) {
          out.push('判据 ' + String(c.id) + ' 没有参考带：research.extracted 里没有 metric=' + metric +
            ' 的 min/max —— 要么先把参考量出来（preflight --ref <参考素材>），要么把这条判据改成 manual: true 并在 verify.manualSignoff 签字')
        }
      }
      if (Array.isArray(intentC.criteria)) {
        const manualIds = intentC.criteria.filter((c) => c && c.manual === true).map((c) => String(c.id))
        const signed = Array.isArray(v.manualSignoff) ? v.manualSignoff.map(String) : []
        const missingManual = manualIds.filter((id) => !signed.includes(id))
        if (missingManual.length) out.push('人工判据还没签字：' + missingManual.join('、') + '（verify.manualSignoff 里写上谁判的）')
      }
    }

    return out
  },
  // 拆分票（P3，2026-11-18）：把一个大工单派成 N 张窄票，每张自带上下文与验收。
  split(dir) {
    const sp = readJson(j(dir, 'split.json'))
    if (!sp) return ['缺 split.json（拆分票：tasks[] 每张写 goal / files / accept / contextBudget）']
    const out = []
    const tasks = Array.isArray(sp.tasks) ? sp.tasks : []
    if (tasks.length < 2) out.push('tasks 少于 2 张（不拆就别开 split 节点；拆就至少 2 张窄票）')
    tasks.forEach((t, i) => {
      const id = (t && (t.id || '#' + (i + 1))) || ('#' + (i + 1))
      if (!t || !String(t.goal || '').trim()) out.push(id + '：缺 goal（这张票要改哪一块、算做完是什么）')
      if (!Array.isArray(t && t.files) || t.files.length === 0) out.push(id + '：缺 files[]（只许动这几个文件，冲突面才小）')
      const accept = Array.isArray(t && t.accept) ? t.accept : []
      if (accept.length === 0) out.push(id + '：缺 accept[]（这张票自己的验收，1~2 条）')
      else if (accept.length > 2) out.push(id + '：accept 有 ' + accept.length + ' 条——一张票超过 2 个目标，注意力必然摊薄（拆票而不是加目标）')
      const itIds = (() => {
        const it = readJson(j(dir, 'intent.json'))
        const set = new Set()
        for (const c of (it && Array.isArray(it.criteria) ? it.criteria : [])) {
          if (!c) continue
          if (c.id) set.add(String(c.id))
          if (c.metric) set.add(String(c.metric))
        }
        return set
      })()
      for (const c of accept) {
        const cid = String((c && (c.id || c.metric)) || '')
        if (critIdSetCheck(itIds, cid) === false) out.push(id + '：验收 ' + cid + ' 不在 intent.criteria 里（窄票只能引用判据，不许自己另立目标）')
      }
      accept.forEach((c) => {
        if (!c || !c.id) out.push(id + '：有验收项没写 id')
        else if (String(c.kind || '') !== 'profile' && !['lower', 'upper', 'two-sided'].includes(String(c.dir || ''))) out.push(id + '：验收 ' + c.id + ' 缺 dir（lower/upper/two-sided）')
      })
    })
    return out
  },
  // 合并选优（P3）：合并员只拿各张票的产物 + 验收表，不拿任何一方的代码
  mergedTickets(dir) {
    const m = readJson(j(dir, 'merge.json'))
    if (!m) return ['缺 merge.json（{ chosen, why, evidence[] }）']
    const out = []
    if (!String(m.chosen || '').trim()) out.push('没写 chosen（选了哪个变体/哪张票的结果）')
    if (!Array.isArray(m.evidence) || m.evidence.length === 0) out.push('缺 evidence[]（凭什么选它：数值/图/对照）')
    if (String(m.why || '').trim().length < 8) out.push('why 太短：要说清「为什么是它，不是别的」')
    // 合并后整体误差不许上升（2026-11-19）：拆分票的意义是「每张票都比整个活小」，
    // 合起来反而更差 = 白拆。只在两边都有数值时判，不靠猜、不凭空造数。
    const errOf = (x) => {
      if (x === null || x === undefined) return null
      const raw = typeof x === 'number' ? x : (x.err !== undefined ? x.err : x.best !== undefined ? x.best : x.error)
      const n = Number(raw)
      return Number.isFinite(n) ? n : null
    }
    const ticketErrs = (Array.isArray(m.tickets) ? m.tickets : [])
      .map((t) => ({ id: String((t && t.id) || '?'), err: errOf(t) }))
      .filter((t) => t.err !== null)
    const chosenErr = errOf(m.chosenErr !== undefined ? m.chosenErr : m.chosen)
    if (chosenErr !== null && ticketErrs.length) {
      const best = ticketErrs.reduce((a, b) => (b.err < a.err ? b : a))
      if (chosenErr > best.err * 1.10 && !(chosenErr === 0 && best.err === 0)) {
        const worse = best.err > 0 ? ((chosenErr / best.err - 1) * 100).toFixed(1) + '%' : '（最好的票 err=0）'
        out.push('合并后整体误差上升：chosen err=' + chosenErr.toFixed(4) + ' 比最好的票 ' + best.id +
          '（err=' + best.err.toFixed(4) + '）差 ' + worse + '（超 10%）—— 合并没带来收益，别用 chosen')
      }
    }
    return out
  },
  critiqued(dir) {
    const c = readJson(j(dir, 'review.json'))
    if (!c) return ['缺 review.json']
    const out = []
    if (!c.verdict) out.push('缺 verdict')
    if (!Array.isArray(c.vsCriteria) || c.vsCriteria.length === 0) out.push('vsCriteria 为空')
    return out
  },
  decided(dir) {
    const d = readJson(j(dir, 'decide.json'))
    if (!d) return ['缺 decide.json']
    if (!['next', 'stop'].includes(d.action)) return ['decide.action 只能是 next 或 stop']
    const out = []
    if (d.action === 'next' && (!Array.isArray(d.nextRoundOrders) || d.nextRoundOrders.length === 0)) {
      out.push('决定 next 却没给 nextRoundOrders（下一轮打什么不说，等于空转）')
    }
    /*
     * 2026-12-17 用户拍板：**判据不达标 → 必须先询问用户是否进入下一轮**（不再看预算上限）。
     * 有逐条判定数据（intent.criteria + verify.measured/manualEvidence 或 review.vsCriteria）才启用；
     * 缺 intent/verify 的老夹具不额外拦（evaluated=0）。
     */
    const verdict = criteriaVerdict(dir)
    if (verdict.evaluated > 0 && !verdict.allMet) {
      const round = Number(d.round) || 1
      const un = [...verdict.unmet, ...verdict.unknown]
      if (d.askedUser !== true) {
        out.push('判据未全部达标（' + un.join('、') + '）：必须先询问用户是否进入下一轮 ——'
          + '写 next-round.question-r' + round + '.json（questions:[{id,question,options,recommend,why}]），'
          + '等用户回答（next-round.answers-r' + round + '.json），再按用户选择写 decide.json（带 askedUser:true）；不许看预算自己决定 stop/next')
      } else {
        const ans = readJson(j(dir, 'next-round.answers-r' + round + '.json'))
        const first = ans && Array.isArray(ans.answers) ? ans.answers.find((x) => x && String(x.chosen || '').trim() !== '') : null
        const chosen = first ? String(first.chosen) : ''
        const userChoice = /下一轮|继续|next/i.test(chosen) ? 'next' : (/停|交付|stop/i.test(chosen) ? 'stop' : '')
        if (userChoice === '') {
          out.push('标了 askedUser:true 但没有本轮用户回答（缺 next-round.answers-r' + round + '.json 或 chosen 为空）：问用户必须真拿到回答')
        } else if (userChoice !== d.action) {
          out.push('decide.action（' + d.action + '）与用户的选择「' + chosen + '」不一致：要按用户选的写')
        }
      }
    }
    // 吐槽必须有去处：jsonl 里有一条就要求它在 decide.json 里出现（gapsForNextRound / nextRoundOrders / 任何字段都算）
    const pending = unconsumedInterrupts(dir, d)
    if (pending.length) {
      out.push('有 ' + pending.length + ' 条面板吐槽没进 decide.json（先并进 gapsForNextRound 再交活）：' + pending.map((p) => String(p.text).slice(0, 24)).join('｜'))
    }
    return out
  },
  summarized(dir) {
    const s = readJson(j(dir, 'summary.json'))
    if (!s) return ['缺 summary.json']
    return (!s.text || !String(s.text).trim()) ? ['summary.text 为空'] : []
  },
  delivered(dir) {
    const d = readJson(j(dir, 'deliver.json'))
    if (!d) return ['缺 deliver.json']
    const out = []
    if (!d.finalShot && !d.artifacts) out.push('交付里没有产物')
    if (!Array.isArray(d.suggestion) || d.suggestion.length === 0) out.push('没有建议')
    return out
  }
}

const pushIf = (arr, cond, node) => { if (cond) arr.push(node) }

export function phase1Nodes(budget) {
  const n = []
  // code = 这个节点在信号字典里的任务码（2026-11-19 M2）。信号文件带上它，
  // 下游据此知道"上游交付时认为下一步该干什么"，也让坏码（不在字典里）能被当场挡住。
  n.push({
    id: '1.1-preflight', kind: 'program', check: 'measured', code: '010', nextCode: '103',
    accept: [{ file: 'research.json', required: true }], transform: 'preflight',
  })
  n.push({ id: '1.2-translate1', kind: 'manager', check: 'draft1', code: '103' })
  // lite：标准已给全（判据+参考+配方都现成）时，跳过调研/吸收/二轮转译/确认——A/B 里这几步纯开销
  if (budget.mode === 'lite') {
    n.push({ id: '1.10-translate3', kind: 'manager', check: 'intent', code: '131' })
    return n
  }
  // ── 串行五段调查（0.55；用户 2026-12-16 定的改版：四段 + 豆包顾问）───────────
  //
  // 为什么串行：老版是三个并列调查员（环境 / 文献 / 参考各查一摊、互不读对方），
  // 代价是后一环纠不了前一环——礁石单是主会话手工串行三段，才纠出「slope>0.55 触发率 0%」
  // 「湿痕记忆是空操作」两条致命输入；并列版会把这两条原样照抄进方案，再白跑三轮。
  //
  // 五段的正确范围（2026-12-16 用户明确）：
  //   reality  现实知识：愿望涉及的现实物理/数学/艺术/产品知识
  //   domain   领域知识：愿望翻成行业术语是什么、行业通用做法、现成产品参考
  //   frontier 前沿知识：GitHub 开源 / 联网文献里的标杆作品
  //   env      环境知识：本机开发环境、工具、工程约束
  //   advisor  豆包顾问：前四段汇总喂给豆包，要「技术（编程）实现方案」，纯文本、可一键完整复制
  //
  // 豆包段为什么放最后：它是**综合者**，不是调查者——只有前四段都查清了，它的方案才有料。
  // 也正因为它在最后，它不可能纠正前四段（前四段已经落地），所以它的闸比别人多一条：
  // 必须交出可直接复制的纯文本方案（rawText），不是摘要。
  //
  // 每段一张票，段后夹一个程序闸，闸核 research.json.stages.<key> 交够没有
  // （summary / keyPoints≥3 / sources≥1 / corrects[]），不够就停在原地 —— 下一段不许开工。
  // **五段永远全跑**（2026-12-16 用户拍板）：早先按 budget.research 的档位筛掉低优先级的段
  // （tier 3 的 frontier 只有 max 档才跑），结果 high 档静默少跑一段，用户以为坏了。
  // 现在不筛了 —— 档位只影响 research.json 的验收严格度（见 checks.researchTier），
  // 不再决定哪一段跑不跑。
  const RESEARCH_STAGES = [
    { key: 'reality', id: '1.3a-reality', code: '112' },
    { key: 'domain', id: '1.3b-domain', code: '110' },
    { key: 'frontier', id: '1.3c-frontier', code: '113' },
    { key: 'env', id: '1.3d-env', code: '111' },
    // 双顾问（2026-12-17 起：豆包 + Gemini 并行，互不看见对方结果 → 最后合流 stages.advisorMerged）。
    // 豆包顾问（2026-12-16）：tier 1 —— 只要开机就跑，因为它是「动手前唯一一次横向综合」。
    //
    // **kind 是 program 不是 worker**（用户 2026-12-16 拍板方案 B）：
    // 前四段派子代理去查，但这一段不让 agent 调豆包 —— 用户实测它不会调提示词、
    // 服从性也低（会擅自阉割方案）。改由程序直接跑 `harness/advisor.mjs`：
    // 提问模板写死在程序里，豆包原话原样写进 stages.advisor.rawText。
    { key: 'advisor', id: '1.3e-advisor', code: '114', program: 'advisor' },
  ]
  for (const st of RESEARCH_STAGES) {
    if (st.program === 'advisor') {
      // 程序节点：没有票、不派子代理；跑完自己把结果写进 research.json。
      n.push({
        id: st.id, kind: 'program', code: st.code, stageKey: st.key,
        check: 'advisorRan', transform: 'advisor',
        accept: [{ file: 'research.json', required: true }],
      })
    } else {
      n.push({ id: st.id, kind: 'worker', code: st.code, stageKey: st.key })
    }
    n.push({
      id: st.id + '-gate', kind: 'program', check: 'researchStage', code: '013', transform: 'passthrough',
      accept: [{ file: 'research.json', required: true }], stageKey: st.key,
      // virtual：段门是"程序衔接"，不该出现在 status/UI 的当前节点里（与 gateFor 的闸同口径），
      // 由 runGates 透明跑掉；拦得住（走 425/打回），但人不该看到它。
      virtual: true,
    })
  }
  n.push({
    id: '1.6-gate', kind: 'program', check: 'researchTier', code: '011', nextCode: '120',
    accept: [{ file: 'research.json', required: true }], transform: 'gate',
  })
  n.push({ id: '1.7-absorb', kind: 'manager', check: 'absorbed', code: '120' })
  n.push({ id: '1.8-translate2', kind: 'manager', check: 'draft2', code: '121' })
  n.push({ id: '1.9-confirm', kind: 'manager', check: 'confirm', code: '130' })
  n.push({ id: '1.10-translate3', kind: 'manager', check: 'intent', code: '131' })
  return n
}

export function roundNodes(r, budget) {
  const n = [
    { id: '2.1-plan-r' + r, kind: 'manager', check: 'plan', code: '300' }
  ]
  // budget.split：把一个大工单拆成 N 张窄票（每张自带上下文与验收），再各自派窄执行员
  pushIf(n, budget.split, { id: '2.2a-split-r' + r, kind: 'manager', check: 'split', code: '301' })
  n.push({ id: '2.2-exec-r' + r, kind: 'worker', check: 'executed', code: '310' })
  pushIf(n, budget.split, { id: '2.4m-merge-r' + r, kind: 'manager', check: 'mergedTickets', code: '321' })
  n.push({ id: '2.3-verify-r' + r, kind: 'manager', check: 'verified', code: '320' })
  pushIf(n, budget.useCritic && budget.mode !== 'lite', { id: '2.4-critique-r' + r, kind: 'worker', check: 'critiqued', code: '330' })
  pushIf(n, budget.userReview, { id: '2.4b-userreview-r' + r, kind: 'human', check: 'userReview', code: '340' })
  n.push({ id: '2.5-decide-r' + r, kind: 'manager', check: 'decided', code: '350' })
  // 只有  决定 next 才有意义：定向补调研 + 主Agent 转成下一轮需求
  pushIf(n, budget.resupply, { id: '2.6-knowledge-r' + r, kind: 'worker', check: 'knowledge', code: '140' })
  pushIf(n, budget.resupply, { id: '2.7-absorb-r' + r, kind: 'manager', check: 'nextBrief', code: '141' })
  return n
}

export function phase3Nodes() {
  return [
    { id: '3.1-summarize', kind: 'manager', check: 'summarized', code: '360' },
    {
      id: '3.2-deliver', kind: 'program', check: 'delivered', code: '361', nextCode: null,
      accept: [{ file: 'deliver.json', required: true }], transform: 'deliver',
    }
  ]
}

/**
 * agent 节点交的那份产物（闸用它判断"形状对不对"，也用它当 blocks 的来源）。
 * 声明在程序这一侧而不是 agent 侧：agent 不知道下游要什么，它只按票面交。
 */
const DELIVER_OF = [
  [/^1\.2-translate1$/, 'intent.draft1.json'],
  [/^1\.[345]-research-(env|doc|ref)$/, 'research.json'],
  [/^1\.3[abcd]-(reality|domain|frontier|env)$/, 'research.json'],
  [/^1\.7-absorb$/, 'absorbed.json'],
  [/^1\.8-translate2$/, 'intent.draft2.json'],
  [/^1\.9-confirm$/, 'intent.confirm.json'],
  [/^1\.10-translate3$/, 'intent.json'],
  [/^2\.1-plan-r\d+$/, 'plan.json'],
  [/^2\.2a-split-r\d+$/, 'split.json'],
  [/^2\.2-exec-r(\d+)$/, (m) => 'rounds/' + m[1].padStart(2, '0') + '.json'],
  [/^2\.3-verify-r\d+$/, 'verify.json'],
  [/^2\.4-critique-r\d+$/, 'review.json'],
  [/^2\.4b-userreview-r\d+$/, 'user-review.json'],
  [/^2\.5-decide-r\d+$/, 'decide.json'],
  [/^2\.6-knowledge-r(\d+)$/, (m) => 'research.supplement-r' + m[1] + '.json'],
  [/^2\.7-absorb-r\d+$/, 'nextRoundBrief.json'],
  [/^3\.1-summarize$/, 'summary.json'],
]

export function deliverOf(nodeId) {
  const id = String(nodeId || '')
  for (const [re, f] of DELIVER_OF) {
    const m = id.match(re)
    if (m) return typeof f === 'function' ? f(m) : f
  }
  return null
}

/**
 * 给一个 agent 节点造它的"前置程序闸"（M5，2026-11-19）。
 * 结构铁律：每个 agent 前面必须有一个程序节点；两个 agent 之间不许直连。
 * 闸只做三件事：数量（该交的产物在不在）、格式（能不能解析）、把产物摆成 blocks 给下游。
 */
function gateFor(node) {
  const file = deliverOf(node.id)
  return {
    id: node.id + '-gate', kind: 'program',
    check: 'gateShape', code: '013', nextCode: null, prevId: node.id,
    accept: file ? [{ file, required: false }] : [], transform: 'passthrough',
    // virtual：对外不可见。它是"程序衔接"的内部节点——currentNode / UI / 顺序闸看到的仍是原来的节点 id，
    // 闸只在推进时由 step/done 内部执行（否则所有按 id 判定的地方都会被闸名污染）。
    virtual: true,
  }
}

/**
 * 把节点表拍成 P/A 交替：每个 agent 后面接一个闸（除非后面本来就跟着程序节点）。
 * 同时断言「不允许 A→A 相邻」——出现就说明有人往表里塞了直连，整条链路会失去证据链。
 */
function withGates(nodes) {
  const raw = nodes.map((n) => ({ ...n }))
  // 弄坏能红：故意漏插一个闸，制造一对相邻 agent，验证断言真的会炸
  // （如果断言是死代码，这条 mutant 就会静默通过——那就等于没有断言）
  let mutantSkip = process.env.SELFLOOP_TABLE_MUTANT === 'aa'
  const out = []
  raw.forEach((n, i) => {
    out.push(n)
    const next = raw[i + 1]
    if (n.kind !== 'program' && next && next.kind !== 'program') {
      if (mutantSkip) { mutantSkip = false; return }
      const g = gateFor(n)
      g.nextCode = next.code || null
      out.push(g)
    }
  })
  for (let i = 1; i < out.length; i += 1) {
    if (out[i].kind !== 'program' && out[i - 1].kind !== 'program') {
      throw new Error('节点表不合法：' + out[i - 1].id + ' → ' + out[i].id +
        ' 是两个 agent 直连。每个 agent 前面必须有一个程序节点（详见 docs/program-node-contract-20261119.md 第十二节）')
    }
  }
  return out
}

/**
 * 节点表只剩 {id, code, kind, check, ...}；「这个节点叫什么、这个码让人干什么」
 * 一律从信号字典取（M8）。所以改文案 = 改 signals.json，代码零改动。
 */
export function allNodes(dir) {
  const budget = getBudget(dir)
  const nodes = phase1Nodes(budget)
  // 2026-12-17：轮次不再受 budget.maxRounds 封顶 —— decide=next 就自动多排一轮（plannedRounds）
  const totalRounds = plannedRounds(dir, budget)
  for (let r = 1; r <= totalRounds; r += 1) nodes.push(...roundNodes(r, budget))
  nodes.push(...phase3Nodes())
  const withTitles = withGates(nodes).map((n) => {
    const e = (signals.codes || {})[n.code] || {}
    return { ...n, title: n.title || e.title || e.name || n.id, instr: e.instr || '' }
  })
  return { budget, nodes: withTitles }
}

function loadSignals(dir) {
  const p = j(dir, STAGE_DIR)
  if (!existsSync(p)) return {}
  const out = {}
  for (const f of readdirSync(p).filter((x) => x.endsWith('.json'))) {
    const s = readJson(j(p, f))
    if (s && s.stage) out[s.stage] = s
  }
  return out
}

/**
 * phase3 的两个信号是「一轮跑完才写」的：decide=next 之后它们属于上一轮，必须重跑。
 * 新版 done() 会直接删掉它们；这里用**时间兜底**，管老版本跑过的 run（文件还在，信号过期）：
 * 只要「本轮循环」的 2.1-plan-rN（N≥2 且晚于它们）已经 done，就把 3.1/3.2 当成没写。
 * 没有 at 字段的老测试夹具保持原行为（不判 stale）。
 */
function stalePhase3Signals(signals) {
  let lastPlanAt = 0
  for (const k of Object.keys(signals)) {
    // 只认「轮次节点」本身：startsWith 会把 2.1-plan-r1-gate 也算进来，
    // 而闸信号的 at 比 3.1 晚时就会把 3.1 误判成过期（2026-11-23 由子代理发现）。
    if (!/^2\.1-plan-r\d+$/.test(k)) continue
    const s = signals[k]
    if (!s || s.status !== 'done') continue
    const at = Date.parse(String(s.at || '')) || 0
    if (at > lastPlanAt) lastPlanAt = at
  }
  const out = {}
  for (const id of ['3.1-summarize', '3.2-deliver']) {
    const s = signals[id]
    const at = s ? (Date.parse(String(s.at || '')) || 0) : 0
    out[id] = Boolean(s && s.status === 'done' && at > 0 && lastPlanAt > at)
  }
  return out
}

/** 按 decide=stop 的规则筛出"这一遍还该看的节点"（后续轮整轮跳过、本轮 decide 后的补调研也跳过） */
function visibleNodes(dir) {
  const { budget, nodes } = allNodes(dir)
  const signals = loadSignals(dir)
  let stoppedAt = 0
  Object.keys(signals).forEach((k) => {
    const m = k.match(/^2\.5-decide-r(\d+)$/)
    if (m && signals[k].action === 'stop') stoppedAt = Math.max(stoppedAt, Number(m[1]))
  })
  const out = []
  for (const n of nodes) {
    const rm = String(n.id).match(/-r(\d+)$/)
    if (rm && stoppedAt > 0) {
      const rr = Number(rm[1])
      // 后续轮次整轮跳过；本轮里 decide 之后的补调研/吸收也跳过
      if (rr > stoppedAt) continue
      if (rr === stoppedAt && /^2\.(6|7)-/.test(String(n.id))) continue
    }
    out.push(n)
  }
  return { budget, nodes: out, signals }
}

export function currentNode(dir) {
  const { budget, nodes, signals } = visibleNodes(dir)
  const stalePhase3 = stalePhase3Signals(signals)
  for (const n of nodes) {
    if (n.virtual) continue                       // 闸对外不可见（见 gateFor 里的 virtual 说明）
    let s = signals[n.id]
    if (s && stalePhase3[n.id]) s = undefined
    if (!s || s.status !== 'done') return { node: n, signals, budget }
  }
  return { node: null, signals, budget }
}

/**
 * 当前节点之前、还没跑过的闸（virtual 程序节点）。
 * 它们由 step/done 在推进时顺手跑掉——对使用者来说，节点序列和改造前一模一样。
 */
export function pendingGates(dir) {
  const { nodes, signals } = visibleNodes(dir)
  const cur = currentNode(dir).node
  const limit = cur ? nodes.findIndex((n) => n.id === cur.id) : nodes.length
  const out = []
  for (let i = 0; i < limit; i += 1) {
    const n = nodes[i]
    if (!n.virtual) continue
    const s = signals[n.id]
    if (s && s.status === 'done') continue
    out.push(n)
  }
  return out
}

/** 节点在字典里的任务码（找不到就回 001 通用开工码；码本身合不合法由信号校验管） */
function codeOfStage(dir, stage) {
  try {
    const { nodes } = allNodes(dir)
    const n = nodes.find((x) => x.id === stage)
    return (n && n.code) || '001'
  } catch { return '001' }
}

/**
 * 上游信号里的码必须合法（M2，2026-11-19）。
 * 码是给下游的指令，坏码比没码更危险：下游会照着不存在的指令干活，事后极难查。
 * 老 run 的信号没有 code 字段 → 放行（按 001 处理），只挡"写了但写错"的。
 */
function upstreamCodeProblems(dir, node) {
  const { nodes } = allNodes(dir)
  const idx = nodes.findIndex((x) => x.id === node.id)
  const sig = loadSignals(dir)
  const out = []
  for (const n of nodes.slice(0, Math.max(0, idx))) {
    const s = sig[n.id]
    if (!s || s.status !== 'done' || s.code === undefined) continue
    const bad = codeProblems(s.code)
    if (bad.length) out.push('上游 ' + n.id + ' 的码 ' + s.code + ' 不合法：' + bad.join('；'))
  }
  return out
}

function writeSignal(dir, stage, st, extra) {
  mkdirSync(j(dir, STAGE_DIR), { recursive: true })
  const rec = Object.assign({ stage, status: st, code: codeOfStage(dir, stage), by: 'pipeline', at: new Date().toISOString() }, extra || {})
  writeFileSync(j(dir, STAGE_DIR, stage + '.json'), JSON.stringify(rec, null, 2), 'utf8')
}

function status(dir) {
  const { budget, nodes } = allNodes(dir)
  const r = currentNode(dir)
  console.log('=== pipeline: ' + dir + ' ===')
  console.log('预算：research=' + budget.research + ' | maxRounds=' + budget.maxRounds + ' | 观察员=' + (budget.useCritic ? '开' : '关'))
  let stopAt = 0
  Object.keys(r.signals).forEach((k) => {
    const m = k.match(/^2\.5-decide-r(\d+)$/)
    if (m && r.signals[k].action === 'stop') stopAt = Math.max(stopAt, Number(m[1]))
  })
  for (const n of nodes) {
    const s = r.signals[n.id]
    const rm = String(n.id).match(/-r(\d+)$/)
    const skippedByStop = rm && stopAt > 0 && (
      Number(rm[1]) > stopAt ||
      (Number(rm[1]) === stopAt && /^2\.(6|7)-/.test(String(n.id)))
    )
    const mark = skippedByStop ? '--' : !s ? '..' : s.status === 'done' ? 'OK' : 'NO'
    const owner = n.kind === 'manager' ? '[主Agent]' : n.kind === 'worker' ? '[子代理]' : n.kind === 'human' ? '[用户]  ' : '[程序]  '
    console.log('  [' + mark + '] ' + n.id.padEnd(20) + ' ' + owner + ' ' + n.title)
    if (s && s.problems && s.problems.length) s.problems.forEach((p) => console.log('        - ' + p))
  }
  console.log(r.node ? '\n当前节点：' + r.node.id + '（' + r.node.kind + '）' : '\n全部节点已完成')
  return r.node
}

/** 写「主 Agent 正在处理哪个环节」——乱入窗口靠它判断「主 Agent 处理中」。失败只吞。 */
/**
 * 每轮产物归档：plan/verify/review/decide 都是**同一个文件名每轮覆盖**，历史会丢。
 * 这里在对应节点交活时复制一份到 rounds/r<N>/，供 UI 按轮展示与回看。
 * 失败只警告（归档丢了不该挡住流水线）。
 */
function archiveRoundArtifact(dir, stageId, artifact) {
  const m = String(stageId).match(/-r(\d+)$/)
  const round = m ? m[1] : (/^1\.9-confirm$/.test(stageId) ? '1' : '')
  if (!round) return
  try {
    const src = j(dir, artifact)
    if (!existsSync(src)) return
    const outDir = j(dir, 'rounds', 'r' + round)
    mkdirSync(outDir, { recursive: true })
    writeFileSync(j(outDir, artifact), readFileSync(src))
  } catch (e) {
    console.warn('  归档失败（不影响流程）：' + artifact + ' → r' + round + '：' + (e && e.message))
  }
}

/**
 * A5·㊱ 交活即快照：2.2-exec-rN 交活时 `rounds/r<N>/snapshot/` 要有三件套
 * （code/ + scene-params.json + params.md）。
 * 缺了**不硬拦** —— 写进 verify.caveat 留痕，让主 Agent 与用户看见；2.3-verify 交活时再补一次
 * （2.3 的执行者会重写 verify.json，把 caveat 冲掉）。
 */
function recordSnapshotCaveat(dir, round) {
  const missing = snapshotMissing(dir, round)
  if (missing.length === 0) return []
  const file = j(dir, 'verify.json')
  const v = readJson(file) || {}
  const caveat = Array.isArray(v.caveat) ? v.caveat.slice() : []
  const added = []
  for (const m of missing) {
    const line = 'r' + round + ' 快照不全：缺 rounds/r' + round + '/snapshot/' + m + '（交活即快照三件套：code/ + scene-params.json + params.md，见 skills/selfloop/references/executor-brief.md）'
    if (!caveat.includes(line)) {
      caveat.push(line)
      added.push(line)
    }
  }
  if (added.length === 0) return []
  v.caveat = caveat
  v.caveatAt = new Date().toISOString()
  v.caveatRound = round
  try {
    writeFileSync(file, JSON.stringify(v, null, 2), 'utf8')
  } catch {
    return []
  }
  return added
}

function touchActive(dir, stage, kind) {
  try {
    writeFileSync(j(dir, 'active.json'), JSON.stringify({ stage, kind, openedAt: new Date().toISOString() }, null, 2), 'utf8')
  } catch { /* 只读目录也能照常跑 */ }
}

function clearActive(dir) {
  try {
    const p = j(dir, 'active.json')
    if (existsSync(p)) rmSync(p)
  } catch { /* 同上 */ }
}

/** 消费 UI 写下来的东西：意向答案并入确认单、吐槽并入用户评审。 */
function absorbUiArtifacts(dir, stageId) {
  const notes = []
  // 等用户输入的节点（USER_INPUT 注册表）：答案并入产物。
  // 以前这里写死 1.9 —— 现在表驱动，加一个"要用户拍板"的节点只改表（P1，2026-11-23）。
  const uiSpec = userInputSpecOf(stageId)
  if (uiSpec) {
    const note = mergeUserAnswers(dir, uiSpec)
    if (note) notes.push(note)
  }
  // 2.5：把还没被消费的面板吐槽并进 decide.gapsForNextRound
  // （吐槽不能只挂在 2.4b 一个钩子上：预算里 userReview=false 时 2.4b 根本不存在）
  if (/^2\.5-decide-r(\d+)$/.test(stageId)) {
    const decide = readJson(j(dir, 'decide.json'))
    if (decide) {
      const gaps = Array.isArray(decide.gapsForNextRound) ? decide.gapsForNextRound.slice() : []
      // 逐条收：既要和 decide 里已有的比，也要和刚收进来的比（同一条说了两遍只算一条）
      const added = []
      for (const rec of unconsumedInterrupts(dir, decide)) {
        const text = String(rec.text).trim()
        if (gaps.some((g) => sameComplaint(g, text))) continue
        if (added.some((t) => sameComplaint(t, text))) continue
        added.push(text)
      }
      if (added.length) {
        decide.gapsForNextRound = gaps.concat(added)
        decide.uiInterrupts = (Number(decide.uiInterrupts) || 0) + added.length
        decide.gapsSource = decide.gapsSource || 'ui-interrupt(2.5-decide)'
        writeFileSync(j(dir, 'decide.json'), JSON.stringify(decide, null, 2), 'utf8')
        notes.push('面板吐槽已并入 decide.gapsForNextRound（' + added.length + ' 条）')
      }
    }
  }
  // 3.1：把「说过但总结里没提到的」吐槽列进 summary.unhandledInterrupts
  // 用户在界面吐槽过、但最终没进任何一轮工单的，必须被交到用户眼前（待办 15 的第二个消费点）
  if (/^3\.1-summarize$/.test(stageId)) {
    const lines = existsSync(j(dir, 'user-interrupt.jsonl')) ? readFileSync(j(dir, 'user-interrupt.jsonl'), 'utf8').split('\n').filter(Boolean) : []
    const summary = readJson(j(dir, 'summary.json'))
    if (lines.length && summary) {
      const text = String(summary.text || '')
      const unhandled = []
      const seen = []
      for (const line of lines) {
        let rec
        try { rec = JSON.parse(line) } catch { continue }
        if (sameComplaint(rec.text, text)) continue
        if (seen.some((x) => sameComplaint(x.text, rec.text))) continue
        seen.push(rec)
        unhandled.push({ at: rec.at, stage: rec.stage, text: rec.text, expired: !!rec.expired })
      }
      if (unhandled.length) {
        summary.unhandledInterrupts = unhandled
        writeFileSync(j(dir, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8')
        notes.push('有 ' + unhandled.length + ' 条吐槽没进任何工单，已列进 summary.unhandledInterrupts')
      }
    }
  }
  // 2.4b：把面板吐槽并入用户评审意见
  if (/^2\.4b-userreview-r(\d+)$/.test(stageId)) {
    const lines = existsSync(j(dir, 'user-interrupt.jsonl')) ? readFileSync(j(dir, 'user-interrupt.jsonl'), 'utf8').split('\n').filter(Boolean) : []
    const review = readJson(j(dir, 'user-review.json'))
    if (lines.length && review) {
      const seen = new Set((review.comments || []).map((c) => String(c.evidence || c.point || '')))
      const added = []
      for (const line of lines) {
        let rec
        try { rec = JSON.parse(line) } catch { continue }
        const key = 'ui-interrupt:' + rec.at + ':' + rec.text
        if (seen.has(key)) continue
        seen.add(key)
        added.push({
          point: rec.text,
          severity: 'user-ui',
          evidence: key,
          source: 'ui-interrupt' + (rec.expired ? '(expired)' : ''),
          stage: rec.stage,
        })
      }
      if (added.length) {
        review.comments = (review.comments || []).concat(added)
        review.uiInterrupts = (review.uiInterrupts || 0) + added.length
        writeFileSync(j(dir, 'user-review.json'), JSON.stringify(review, null, 2), 'utf8')
        notes.push('面板吐槽已并入 user-review.json（' + added.length + ' 条）')
      }
    }
  }
  return notes
}

/**
 * 交活前自查提示（2026-11-18，只提示不拦）：
 *   · 2.2-exec-rN：看本轮 rounds/NN.json 的字段形状（changes 数组 / shot 或 preview）；
 *   · 1.10-translate3：看判据「本机位能不能测」（capabilityPrecheck，纯提示）。
 * 返回字符串数组，由 step() 打印到出票那一步。
 */
function hintsFor(dir, node) {
  const out = []
  const id = String((node && node.id) || '')
  if (id.startsWith('2.2-exec-r')) {
    const name = String(id.slice('2.2-exec-r'.length)).padStart(2, '0') + '.json'
    const last = readJson(j(dir, 'rounds', name))
    const problems = []
    if (!last) {
      problems.push('还没写（交活必须有：changes[] / metrics / leftovers / shot 或 preview）')
    } else {
      if (!last.shot && !last.preview) problems.push('没有截图或可运行入口（shot / preview 二选一）')
      if (!Array.isArray(last.changes) || last.changes.length === 0) problems.push('changes 要是数组且至少 1 条（改了什么）')
    }
    if (problems.length) out.push('rounds/' + name + '：' + problems.join('；'))

  }
  if (id === '1.10-translate3') {
    const it = readJson(j(dir, 'intent.json'))
    if (it) for (const w of capabilityPrecheck(it.criteria)) out.push(w)
  }
  return out
}

/**
 * 票面契约（P1，2026-11-18）：执行员的上下文**只有这张票**。
 * 所以票里必须写清「能读什么、必须交几个变体、怎么算没偷懒」——
 * 不写，模型就会拿预算去读文档、然后交 1 个变体回来（A/B 实测：12/40 张就交活）。
 */
/**
 * 执行员「允许读」的路径（S2）：窄票的 files+refs，其次 plan 的 orders[].files，最后 intent 的图锚。
 * 空集合表示"票面没声明"，此时不拦（免得老 run 全被挡）。
 */
function allowedReadPaths(dir, node) {
  const out = []
  // 票面 blocks 里给的文件本来就在它手上（M7）：这些优先算"允许读"
  if (node) {
    try {
      const { nodes } = allNodes(dir)
      const idx = nodes.findIndex((n) => n.id === node.id)
      for (let i = idx - 1; i >= 0; i -= 1) {
        if (nodes[i].kind !== 'program') continue
        const o = j(dir, 'flow', nodes[i].id, 'out.json')
        if (!existsSync(o)) continue
        const od = readJson(o) || {}
        for (const b of (Array.isArray(od.blocks) ? od.blocks : [])) {
          if (b && b.content && b.content.kind === 'file' && b.content.value) out.push(String(b.content.value))
        }
        break
      }
    } catch { /* 拿不到就当没这块 */ }
  }
  const sp = readJson(j(dir, 'split.json'))
  if (sp && Array.isArray(sp.tasks)) {
    for (const t of sp.tasks) {
      for (const f of (Array.isArray(t && t.files) ? t.files : [])) out.push(String(f))
      for (const r of (Array.isArray(t && t.refs) ? t.refs : [])) out.push(String(r))
    }
  }
  const plan = readJson(j(dir, 'plan.json'))
  if (plan && Array.isArray(plan.orders)) {
    for (const o of plan.orders) for (const f of (Array.isArray(o && o.files) ? o.files : [])) out.push(String(f))
  }
  const it = readJson(j(dir, 'intent.json'))
  if (it && Array.isArray(it.anchors)) for (const a of it.anchors) if (a && a.kind === 'image' && a.ref) out.push(String(a.ref))
  return [...new Set(out.filter((x) => x.trim()))]
}

/** 窄票的验收只能引用 intent 里已存在的判据（记 id，也记 metric 名）；intent 没判据时不拦 */
function critIdSetCheck(set, cid) {
  if (!set || set.size === 0) return true
  return set.has(cid)
}

function contractLines(contract, extra) {
  if (!contract || !contract.mustProduce) return ''
  const mp = contract.mustProduce
  const cb = contract.contextBudget || {}
  const ex = extra || {}
  const L = []
  L.push('【执行员卡片 · 票面就是全部上下文，不必去读技能文档】')
  L.push('· 工作量：至少 ' + mp.variants + ' 个变体（每个都要抓帧，写 variants[]）'
    + (mp.abFrames ? '；另加 ' + mp.abFrames + ' 张单变量 A/B 判别帧（*_ab_<变量>）' : ''))
  L.push('· 上下文：额外文档 ≤' + (cb.docs ?? 0) + ' 篇、参考图 ≤' + (cb.images ?? 0) + ' 张；交活时用 readFiles[] 列出你真读过的文件')
  if (Array.isArray(ex.allowed) && ex.allowed.length) L.push('· 允许读（读别的一律算越界）：' + ex.allowed.slice(0, 8).join(' · '))
  L.push('· 停止条件（任一即停）：① 达标　② 用满自调轮次　③ 连续 2 轮无显著提升（主判据改善 <5% 或帧差 <2%）')
  L.push('· 停下如实交：当前值 + 差多少 + 卡在哪个约束（禁止「已优化」）')
  L.push('· 交活字段：changes[] / shot / variants[] / abShots[] / readFiles[]'
    + (Array.isArray(ex.narrow) && ex.narrow.length ? ' / tasks[]（每张窄票一份，含 acceptEvidence[]）' : ''))
  if (Array.isArray(ex.narrow) && ex.narrow.length) {
    for (const t of ex.narrow) {
      const acc = (Array.isArray(t.accept) ? t.accept : []).map((a) => a && (a.id || a.metric)).filter(Boolean).join('/')
      L.push('· 窄票 ' + (t.id || '?') + '：' + String(t.goal || '') + (acc ? '（验收 ' + acc + '）' : '') + ' → 只改 ' + (Array.isArray(t.files) ? t.files.join('、') : '?'))
    }
  }
  L.push('')
  return L.join('\n')
}

/**
 * 找当前 agent 节点的"上游程序节点"（M4，2026-11-19）。
 * 结构铁律：每个 agent 前面必须有一个程序节点。票面里的 blocks 只能来自它的 out.json，
 * 不能来自任何一个上游 agent —— 这就是"严禁 A→A 直连"在数据层的落地。
 * 往前找最近的 program 节点；中间若夹着 agent 节点，说明节点表还没排成交替（M5 补）。
 */
function upstreamProgramOf(nodes, node) {
  const idx = nodes.findIndex((n) => n.id === node.id)
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (nodes[i].kind === 'program') return nodes[i]
  }
  return null
}

/** 这个程序节点被打了多少次回（读 flow/<id>/reject.json 的 retry，+1 即为本次） */
function retryOf(dir, nodeId) {
  try {
    const p = j(dir, 'flow', nodeId, 'reject.json')
    if (!existsSync(p)) return 0
    const r = readJson(p) || {}
    return Number(r.retry || 0) + 1
  } catch { return 0 }
}

/**
 * 判据指纹（0.52）：把 intent.criteria 整份哈希一遍。
 * 用途：定稿那一刻钉住它（criteria.lock.json），2.3 验收时再算一次 —— 执行期换尺子必须留理由。
 */
function criteriaSha(dir) {
  try {
    const it = readJson(j(dir, 'intent.json')) || {}
    const c = Array.isArray(it.criteria) ? it.criteria : []
    return createHash('sha256').update(JSON.stringify(c)).digest('hex').slice(0, 16)
  } catch { return '' }
}

/**
 * 1.1-preflight 自愈（0.52，2026-11-27 礁石单实况）：
 * research.json 本来是 preflight.mjs 自己写的骨架。老版发现它缺了只记 425 重试两次，
 * 消息里连「该跑哪条命令」都没有 ⇒ 整单在门口空转，没人知道（retries=2 就是这么来的）。
 * 现在：缺它、refs/ 里又真有参考图 → 当场替它跑一次 preflight 生成骨架，再照常判闸。
 * 只在 1.1-preflight 上生效；跑挂了不硬闯，原样交回 425 那条路。
 */
function selfHealPreflight(dir, node) {
  if (String(node && node.id) !== '1.1-preflight') return false
  if (existsSync(j(dir, 'research.json'))) return false
  const refs = j(dir, 'refs')
  let imgs = []
  try { imgs = readdirSync(refs).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)) } catch { return false }
  if (!imgs.length) return false
  const script = join(HARNESS_DIR, 'preflight.mjs')
  if (!existsSync(script)) return false
  const args = [script, '--run', dir, '--ref', refs]
  let r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 180000, cwd: HARNESS_DIR })
  // 某些沙箱里 spawnSync 的管道会 EPERM：退化成不抓输出再跑一次（自愈优先于日志好看）
  if (r && r.error && /EPERM|EACCES/i.test(String(r.error.message || r.error))) {
    r = spawnSync(process.execPath, args, { stdio: 'ignore', timeout: 180000, cwd: HARNESS_DIR })
  }
  const made = existsSync(j(dir, 'research.json'))
  console.log('  · 1.1-preflight 自愈：' + (made
    ? '用 refs/ 里 ' + imgs.length + ' 张参考跑出了 research.json 骨架'
    : 'preflight 跑了但没生成 research.json（不拦，按原路径报 425）'))
  // 量具自检（0.52）：参考图先过一遍全部量法，量不出来的指标不许当判据。
  // 血换来的：量具本身撒过三次谎（solidity 没乘 alpha、tri 恒 1,013,831、pushQuad 少传 UV ⇒ NaN）。
  if (made) {
    try {
      const doc = join(HARNESS_DIR, 'doctor.mjs')
      if (existsSync(doc)) {
        let d = spawnSync(process.execPath, [doc, '--refs', refs, '--json'], { encoding: 'utf8', timeout: 240000, cwd: HARNESS_DIR })
        if (d && d.error) d = spawnSync(process.execPath, [doc, '--refs', refs, '--json'], { stdio: 'ignore', timeout: 240000, cwd: HARNESS_DIR })
        const txt = d && d.stdout ? String(d.stdout) : ''
        if (txt.trim()) {
          writeFileSync(j(dir, 'magnet-check.json'), txt, 'utf8')
          console.log('  · 量具自检：refs 全部量法结果写进 magnet-check.json')
        }
      }
    } catch { /* 自检失败不影响主流程 */ }
  }
  return made
}

function step(dir) {
  // 迟到的用户答案先补并（节点已完成也不丢答案；幂等）
  {
    const late = syncLateAnswers(dir)
    late.forEach((n) => console.log('  · ' + n))
  }
  for (let guard = 0; guard < 60; guard += 1) {
    // 先把挡在路上的闸跑掉（它们对外不可见，跑完之后 currentNode 才是"人该干活的那一节"）
    const gateRes = runGates(dir)
    if (!gateRes.ok) return 1
    const node = currentNode(dir).node
    if (!node) { console.log('全部完成'); return 0 }
    const upBad = upstreamCodeProblems(dir, node)
    if (upBad.length) { console.log('上游信号不合法，停下（没推进任何节点）：\n  ' + upBad.join('\n  ')); return 1 }
    if (node.kind === 'program') {
      // 五段式（2026-11-19 M3）：Accept → Check → Reject → Transform → Submit，
      // 产物落 flow/<id>/（accept/check/reject/out），下游只认 out.json。
      const retry = retryOf(dir, node.id)
      try { selfHealPreflight(dir, node) } catch (e) { console.log('  · preflight 自愈失败（不拦）：' + String((e && e.message) || e)) }
      const res = runProgram(node, dir, { check: checks[node.check], retry })
      if (!res.ok) { handleProgramFail(dir, node, res, retry); return 1 }
      writeSignal(dir, node.id, 'done', { out: 'flow/' + node.id + '/out.json' })
      console.log(node.id + ' 通过（blocks ' + (res.out ? res.out.blocks.length : 0) + ' 条 → flow/' + node.id + '/out.json）')
      continue
    }
    // 交活前自查（2026-11-18）：把「交活才报」的字段问题提前到**出票那一刻**说，不拦。
    // 上一单执行员被打了 3 次回票，全是 rounds/NN.json 形状不对（changes 不是数组、没 shot）——
    // 这些在拿票的时候就该看见，不必等 done 才被告知。
    const hints = hintsFor(dir, node)
    if (hints.length) {
      console.log('交活前自查（不拦，但交活时会被挡）：')
      for (const h of hints) console.log('  · ' + h)
    }
    const rules = execRules(getBudget(dir))
    const isExec = node.kind === 'worker' && String(node.id).startsWith('2.2-exec')
    const splitDef = isExec ? readJson(j(dir, 'split.json')) : null
    const narrow = splitDef && Array.isArray(splitDef.tasks) ? splitDef.tasks : []
    const contract = isExec
      ? {
          contextBudget: { docs: rules.maxDocs, images: rules.maxImages },
          mustProduce: { variants: rules.minVariants, abFrames: rules.requireAB ? 1 : 0 },
        }
      : {}
    // 票面里的 blocks 只来自上游程序节点的 out.json（M4）：agent 不该直接从别的 agent 那里拿东西
    const upProg = upstreamProgramOf(allNodes(dir).nodes, node)
    let blocks = []
    let upstreamOut = null
    let ticketBlocksNote = null
    if (upProg) {
      const outPath = j(dir, 'flow', upProg.id, 'out.json')
      if (existsSync(outPath)) {
        try {
          const o = readJson(outPath) || {}
          const all = Array.isArray(o.blocks) ? o.blocks : []
          // 票面瘦身（0.53，用户成本口径）：上游 blocks 最多带 8 条（budget.maxTicketBlocks 可调），
          // 其余本来就能从 out.json 里按需切片读。一条 blocks 动辄几百字 —— 全塞进票面，
          // 等于每张票都把同一大坨重新付一遍；缓存只救"完全相同的前缀"，救不了这种每次都变的正文。
          const cap = Number(getBudget(dir).maxTicketBlocks) || 8
          blocks = all.slice(0, cap)
          if (all.length > cap) {
            ticketBlocksNote = '上游 blocks 共 ' + all.length + ' 条，票面只带前 ' + cap + ' 条；其余按需读 flow/' + upProg.id + '/out.json / research.json（别整份灌进上下文）'
          }
          upstreamOut = 'flow/' + upProg.id + '/out.json'
        } catch { blocks = [] }
      }
    }
    // 返工单：上次这个节点被打回的原因（没有就是 null）。agent 只看到"我自己的"返工单。
    let rework = null
    try {
      const rp = j(dir, 'rework', node.id + '.json')
      if (existsSync(rp)) rework = readJson(rp)
    } catch { rework = null }
    const ticket = {
      stage: node.id, kind: node.kind, title: node.title, check: node.check, code: node.code,
      instr: node.instr, upstreamOut, blocks, rework, blocksNote: ticketBlocksNote,
      // 表单对所有节点类型一视同仁：只要有定义就发表（原来只给 manager，human/worker 拿不到表）
      ...(hasForm(node.id) ? { form: j(dir, 'forms', node.id + '.json') } : {}),
      // executor（M7）：manager 由主 Agent 接着做（它带着自己的记忆），worker 必须开干净上下文。
      // 主 Agent 同样不许打探子代理——票里不出现任何同事信息。
      executor: node.kind === 'worker' ? 'sub' : node.kind === 'human' ? 'human' : 'main',
      prompt: contractLines(contract, { allowed: isExec ? allowedReadPaths(dir, node) : [], narrow }) + ticketFor(dir, node),
      ...contract,
    }
    mkdirSync(j(dir, TICKET_DIR), { recursive: true })
    touchActive(dir, node.id, node.kind)
    const p = j(dir, TICKET_DIR, node.id + '.json')
    writeFileSync(p, JSON.stringify(ticket, null, 2), 'utf8')
    if (hasForm(node.id)) {
      const formPath = writeBlankForm(dir, node.id)
      if (!isFormFilled(dir, node.id)) console.log('表单：' + formPath + '（必办事项，填不完不放行）')
    }
    // ── 等用户输入的节点（P1）：答案齐了就自动交活，不再等 agent 手动 done ──
    // 与 human 节点「表单即产物」同构：用户答完，就是这一节拍过板了。
    // 顺序上放在出票 + active.json 之后：没自动交活时，票和 active 都还在，人和 agent 看到的仍是老样子。
    const uiSpec = userInputSpecOf(node.id)
    if (uiSpec) {
      const ui = userInputState(dir, uiSpec)
      if (ui.present && ui.complete) {
        // 表单是 manager 的必办事项：没填完不代它交活（交活的老路径也要求它），
        // 这里只提前说一声，落到下面正常的出票流程。
        const formPending = node.kind !== 'human' && hasForm(node.id) && !isFormFilled(dir, node.id)
        if (formPending) {
          console.log('用户答案已齐（' + uiSpec.answers + '），但表单 forms/' + node.id + '.json 还没填完 → 补完表后会自动交活')
        } else {
          const merged = mergeUserAnswers(dir, uiSpec)
          if (merged) console.log('  · ' + merged)
          const rc = done(dir, node.id)
          if (rc === 0) {
            console.log('用户答案齐了 → ' + node.id + ' 自动交活，继续推进')
            return step(dir)
          }
          console.log('答案齐了但 ' + node.id + ' 没通过程序核对（见上面的原因），仍按正常节点等人处理')
        }
      } else if (ui.present) {
        console.log('等待用户：' + node.id + '（' + uiSpec.answers + ' 还差 ' + ui.missing.length + ' 题：' + ui.missing.join('、') + '）')
        console.log('  每题都要有 chosen；齐了程序会自动交活并继续。票：' + p)
        if (isNextRoundAsk(node.id)) {
          console.log('  [下一轮确认] 判据不达标 → 必须问用户是否进入下一轮：用户回答后把 next-round.answers-rN.json 补全（id 对上、chosen 填选项原文、whoDecided:"user"），')
          console.log('    并按用户选择写 decide.json（askedUser:true，action 与用户选择一致），再跑一次 step 自动交活继续。')
        }
        return 11
      } else if (ui.asked) {
        // 2026-11-23 真机：agent 已经把问题写好（mergeInto 里有 questions），但用户还没答。
        // 以前这里没有分支 → 落回"需要执行节点"（exit 10），于是票泵一直催 agent，
        // 而 agent 手动 done 又会被闸挡住 → 死循环。正确语义是「已经出题了，等用户」。
        console.log('等待用户：' + node.id + '（问题已出在 ' + uiSpec.mergeInto + '，等用户答题）')
        console.log('  用户答完（' + uiSpec.answers + '）程序会自动交活并继续；别手动 done（会被这道闸挡住）')
        if (isNextRoundAsk(node.id)) {
          console.log('  [下一轮确认] 把 ' + uiSpec.mergeInto + ' 里的问题原样告诉用户，停下来等回答；')
          console.log('    用户答完写 next-round.answers-rN.json（id 对上、chosen 填选项原文、whoDecided:"user"）+ 按用户选择写 decide.json（askedUser:true），再跑 step。')
        }
        return 11
      }
    }
    if (node.kind === 'human') {
      // 人节点：**表单即产物**。用户把表填满 = 这一节已经拍过板，
      // 由程序自己把表单转成产物并继续推进 —— 不再依赖 agent 在场手写 JSON
      // （2026-11-20 事故：口头问答之后没人调 done，整条链停在"等人"）。
      if (isFormFilled(dir, node.id)) {
        const artifact = formToArtifact(dir, node.id, { shot: firstShotOf(dir) })
        const artPath = j(dir, HUMAN_ARTIFactOf(node))
        writeFileSync(artPath, JSON.stringify(artifact, null, 2) + '\n', 'utf8')
        console.log('用户已提交表单 → 写成 ' + HUMAN_ARTIFactOf(node) + '（' + artifact.comments.length + ' 条意见）')
        const rc = done(dir, node.id)
        if (rc === 0) {
          console.log('人节点已完成，继续推进')
          return step(dir)
        }
        return rc
      }
      console.log('等待用户：' + node.id + '（填 forms/' + node.id + '.json 后程序会自动续推）')
      console.log('  票：' + p)
      return 11
    }
    console.log('需要执行节点：' + node.id + '（' + (node.kind === 'manager' ? '主Agent 自己做' : '派子代理') + '）')
    console.log('  票：' + p)
    return 10
  }
  console.log('节点表可能有环')
  return 1
}

/**
 * 交活前先把"挡在路上的程序节点"跑掉（M5）。
 * 节点表改成 P/A 交替之后，agent 交完 1.2 到当前节点之间会多出 1.2-gate；
 * 程序节点不需要人，所以这里按 step 的口径直接推进它们——中途被拦就如实报，不硬闯。
 */
/** 打回上限：连续打回这么多次还没改好，就停下等人（别无限来回，等于活锁） */
const MAX_RETRY = Number(process.env.SELFLOOP_MAX_RETRY || 2)

/**
 * 打回上游（M6，2026-11-19）。
 * 以前的 failed 信号只是让节点原地卡住——上游根本不知道自己的东西被打回，
 * 于是"打回"变成了"卡死"。现在要把它变成一次真正的回退：
 *   ① 删掉上游 agent 的 done 信号（currentNode 自然回退）；
 *   ② 写 rework/<上游id>.json（它下次拿票时上下文里有）；
 *   ③ 本节点留 failed 记录（code + reasons + 第几次）。
 * 超过 MAX_RETRY 就不再回退，改标 blocked 叫人。
 */
function reworkUpstream(dir, node, reasons, code, retry) {
  const { nodes } = allNodes(dir)
  const idx = nodes.findIndex((n) => n.id === node.id)
  let upId = node.prevId || null
  if (!upId) {
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (nodes[i].kind !== 'program') { upId = nodes[i].id; break }
    }
  }
  if (!upId) return null
  const sigPath = j(dir, STAGE_DIR, upId + '.json')
  try { if (existsSync(sigPath)) rmSync(sigPath) } catch { /* 删不掉就留着，下面照写返工单 */ }
  mkdirSync(j(dir, 'rework'), { recursive: true })
  writeFileSync(j(dir, 'rework', upId + '.json'), JSON.stringify({
    to: upId, from: node.id, code, reasons, retry, at: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8')
  return upId
}

// ── 程序节点失败的两类（P2，2026-11-23）────────────────────────────────────
// 事故：3.2-deliver 在 deliver.json 落盘前就被跑了一遍 → Accept 缺文件 → 立刻 reworkUpstream，
// 把 3.1 的 done 撤掉，上一节的活白干（一次实测发生两次，还得重交）。
// 现在区分：
//   · **缺上游产物**（problems 形如「缺 <file>」）→ 可重试：不碰上游 done，记一次 retry，宽限期后再判；
//     宽限期过仍缺才回退上游（那时候"它真的没交"才成立）。
//   · **内容不合格**（值不对 / 结构不对 / 有产物但空）→ 维持老行为：立刻回退上游。
// 缺产物的独立码：signals.json 的 425 UPSTREAM_PENDING（4xx 段，retryable:true）。
const DEFAULT_RETRY_GRACE_MS = 120000
/** 「缺 <file>」这一形态 —— 只认 problems 的开头，后面可以带括号说明。 */
const MISSING_ARTIFACT_RE = /^缺\s+([^\s（(，,。]+)/

/** 从 problems 里抽出"缺哪些上游产物"；不是缺产物的条目不算进来。 */
export function missingArtifactsOf(problems) {
  const out = []
  for (const p of (Array.isArray(problems) ? problems : [])) {
    const m = String(p).match(MISSING_ARTIFACT_RE)
    if (m) out.push(m[1])
  }
  return out
}

/** 宽限期：budget.retryGraceMs 优先，其次 SELFLOOP_RETRY_GRACE_MS，默认 120 秒。 */
function retryGraceMs(dir) {
  const b = readJson(j(dir, 'budget.json')) || {}
  const n = Number(b.retryGraceMs)
  if (Number.isFinite(n) && n >= 0) return n
  const e = Number(process.env.SELFLOOP_RETRY_GRACE_MS)
  return Number.isFinite(e) && e >= 0 ? e : DEFAULT_RETRY_GRACE_MS
}

/** 程序节点被拦的统一处理：先分类，再决定「记 retry 等一会儿」还是「打回上游」。 */
function handleProgramFail(dir, node, res, retry) {
  const problems = Array.isArray(res.problems) ? res.problems : []
  const missing = missingArtifactsOf(problems)
  // 只有**全部**问题都是"缺产物"才算可重试：混着内容问题时，等也等不出合格
  const allMissing = missing.length > 0 && missing.length === problems.length
  let code = res.code
  let grace = 0
  let retries = 0
  let since = ''
  let waited = 0
  if (allMissing) {
    code = '425'
    const prev = readJson(j(dir, STAGE_DIR, node.id + '.json')) || {}
    const isRetry = prev.code === '425' || prev.code === 425
    retries = (isRetry ? (Number(prev.retries) || 0) : 0) + 1
    since = isRetry && prev.since ? String(prev.since) : new Date().toISOString()
    grace = retryGraceMs(dir)
    const sinceMs = Date.parse(since)
    waited = Number.isFinite(sinceMs) ? Math.max(0, Date.now() - sinceMs) : 0
    // 第一次缺 = 上游可能只是还没落盘（抢跑），先记 retry；之后要等宽限期过才算真的没交
    if (!isRetry || waited < grace) {
      const record = { code: '425', problems, missing, retries, since, graceMs: grace, waitedMs: waited }
      writeSignal(dir, node.id, 'retry', record)
      try {
        const fd = j(dir, 'flow', node.id)
        mkdirSync(fd, { recursive: true })
        writeFileSync(j(fd, 'retry.json'), JSON.stringify(record, null, 2) + '\n', 'utf8')
      } catch { /* 证据写不下不影响判定 */ }
      console.log(node.id + ' 缺上游产物（code 425，可重试）：' + missing.join('、'))
      console.log('  · 不回退上游：这类失败通常是"上游还没落盘"（抢跑）。宽限 '
        + Math.floor(grace / 1000) + ' 秒内再判，已记 retries=' + retries)
      // 两个层次各说各的：程序层证据（flow/<id>/reject.json）由五段式执行器写的粗码仍是 code 420
      // （"缺 / 不合格"），信号层用 425 把"缺产物"细分出来 —— 别让看日志的人以为两处打架。
      console.log('  · 程序层证据 flow/' + node.id + '/reject.json 仍是 code 420（粗分类），信号层用 425 细分；'
        + '宽限期过仍缺才打回上游（retry.json 里留着这次判定）')
      return false
    }
  }
  const blocked = retry >= MAX_RETRY
  let from = null
  if (!blocked) from = reworkUpstream(dir, node, problems, code, retry)
  writeSignal(dir, node.id, 'failed', Object.assign({
    problems, code, retry, blocked, reworkTo: from,
  }, allMissing ? { missing, retries, since, graceMs: grace, waitedMs: waited } : {}))
  if (allMissing) {
    console.log(node.id + ' 宽限期过了仍缺上游产物（code 425，已等 ' + Math.floor(waited / 1000) + ' 秒，retries=' + retries + '）：\n  '
      + problems.join('\n  '))
  } else {
    console.log(node.id + ' 未通过（code ' + code + '，第 ' + (retry + 1) + ' 次）：\n  ' + problems.join('\n  '))
  }
  console.log('  证据：flow/' + node.id + '/{accept,check,reject}.json')
  if (blocked) console.log('  已连续打回 ' + MAX_RETRY + ' 轮仍不合格 → blocked：先停下等人，别再自动回退')
  else if (from) console.log('  已打回上游 ' + from + '：返工单 rework/' + from + '.json（它下次拿票会看到原因）')
  return blocked
}

/** 把当前节点之前的闸按顺序跑掉（五段式）。被拦就如实返回，不硬闯。 */
function runGates(dir, quiet) {
  for (let guard = 0; guard < 60; guard += 1) {
    const gates = pendingGates(dir)
    if (!gates.length) return { ok: true }
    const g = gates[0]
    const retry = retryOf(dir, g.id)
    const res = runProgram(g, dir, { check: checks[g.check], retry })
    if (!res.ok) {
      const blocked = handleProgramFail(dir, g, res, retry)
      return { ok: false, node: g.id, code: res.code, problems: res.problems, blocked }
    }
    writeSignal(dir, g.id, 'done', { out: 'flow/' + g.id + '/out.json' })
  }
  return { ok: true }
}

/** 这个节点是否已经交过活（信号 status=done）。 */
function isSignalDone(dir, stageId) {
  const rec = readJson(j(dir, STAGE_DIR, stageId + '.json'))
  return Boolean(rec && rec.status === 'done')
}

function done(dir, stageId) {
  const { nodes } = allNodes(dir)
  const node = nodes.find((x) => x.id === stageId)
  if (!node) { console.log('未知节点：' + stageId); return 2 }
  const pre = runGates(dir)
  if (!pre.ok) return 1
  // 幂等（P1）：等用户输入的节点可能已经被 step 自动交活了，agent 再手动交一遍不算错，
  // 也不能把答案并第二遍（重复提交同一份答案 = 什么都不发生）。
  const uiDone = userInputSpecOf(stageId)
  if (uiDone && isSignalDone(dir, stageId)) {
    const merged = mergeUserAnswers(dir, uiDone)
    if (merged) console.log('  · ' + merged)
    console.log(stageId + ' 已经交过活（幂等：同一份答案重复并入不产生重复条目）')
    return 0
  }
  // 顺序闸：只能交「当前节点」，不许提前交活（2026-11-16 实测：1.1 没跑就能交 1.2）
  const cur = currentNode(dir).node
  if (!cur || cur.id !== stageId) {
    console.log('顺序不对：当前节点是 ' + (cur ? cur.id : '(已完成)') + '，不是 ' + stageId + '。上游信号没到，不许提前交活。')
    return 3
  }
  // 用户输入节点（1.9 这类）：**不许 agent 手动 done 抢在用户答题之前**。
  // 2026-11-23 真机：主 Agent 提前 done，13 分钟后用户才答题 —— 答案落在文件里、却没人消费，
  // 用户看到的现象是「我明明提交了，它又说我没回复」。这类节点该由 step 在答案齐了之后自动完成。
  {
    // 只有注册在 USER_INPUT 里的「固定等用户」节点（1.9-confirm）才禁止手动 done；
    // 2.5-decide-rN 不是固定等用户：判据全达标时直接 done，不达标时由 step 的 ui.asked 分支停在等待用户。
    const spec = USER_INPUT[node.id] || USER_INPUT[formKey(node.id)] || null
    if (spec) {
      const ans = readJson(j(dir, spec.answers))
      const answers = (ans && Array.isArray(ans.answers)) ? ans.answers : []
      const conf = readJson(j(dir, spec.mergeInto)) || {}
      const qs = Array.isArray(conf.questions) ? conf.questions : []
      const chosen = new Set(answers.map((a) => String(a && a.id)))
      const missing = qs.filter((q) => q && q.id && !chosen.has(String(q.id)))
      if (answers.length === 0 || missing.length) {
        console.log(node.id + ' 先别手动交活：这是「等用户拍板」的节点，由程序在答案齐了之后自动完成。')
        console.log('  还差：' + (answers.length === 0 ? '用户还没答任何题' : missing.map((q) => q.id).join('、')))
        console.log('  正确做法：把问题写进 ' + spec.mergeInto + '，然后等用户答题（票泵会自己推进）')
        return 3
      }
    }
  }
  const upBadDone = upstreamCodeProblems(dir, node)
  if (upBadDone.length) { console.log(stageId + ' 不收：上游信号不合法\n  ' + upBadDone.join('\n  ')); return 1 }
  syncLateAnswers(dir).forEach((n) => console.log('  · ' + n))
  stampFormProvenance(dir, stageId)
  const absorbed = absorbUiArtifacts(dir, stageId)
  if (absorbed.length) absorbed.forEach((n) => console.log('  · ' + n))
  const fn = checks[node.check]
  const problems = fn ? fn(dir, node) : []
  // 表单必填项一项都不能空（不控质量，只防遗漏）。
  // 2026-11-20：从「只查 manager」放宽到「有表单定义就查」——调查员(worker)原来票面写着
  // "填不完不放行"、程序却根本不校验，等于自欺。
  // 人节点例外：它的表单只是**一种输入通道**（用户填表 → 程序转产物），
  // agent 手写 user-review.json 的老路径必须继续可用，所以人节点查的是产物而不是表单。
  if (hasForm(node.id) && node.kind !== 'human') problems.push(...checkForm(dir, node.id))
  if (problems.length) { writeSignal(dir, stageId, 'failed', { problems }); console.log(stageId + ' 产物不合格，卡住：\n  ' + problems.join('\n  ')); return 1 }
  // 判据锁（0.52）：1.10 定稿那一刻把 criteria 钉住；只记第一次，返工重定稿不覆盖（要改就写理由）
  if (stageId === '1.10-translate3') {
    const lockPath = j(dir, 'criteria.lock.json')
    if (!existsSync(lockPath)) {
      const it = readJson(j(dir, 'intent.json')) || {}
      writeFileSync(lockPath, JSON.stringify({
        at: new Date().toISOString(), sha: criteriaSha(dir),
        count: Array.isArray(it.criteria) ? it.criteria.length : 0,
      }, null, 2) + '\n', 'utf8')
      console.log('  · 判据锁：已记 criteria.lock.json（执行期改判据要在 verify.criteriaChangeReason 里写理由）')
    }
  }
  // 交活即快照：2.2 交活、2.3 验收交活都核一遍（缺件写 verify.caveat，不拦）
  const snapRound = stageId.match(/^2\.(?:2-exec|3-verify)-r(\d+)$/)
  if (snapRound) {
    const caveat = recordSnapshotCaveat(dir, Number(snapRound[1]))
    caveat.forEach((c) => console.log('  · 快照留痕：' + c))
  }
  const extra = {}
  const dec = readJson(j(dir, 'decide.json'))
  if (/^2\.5-decide-r/.test(stageId) && dec) extra.action = dec.action
  writeSignal(dir, stageId, 'done', extra)
  // decide=next 之后 phase3 的旧信号必须作废（2026-11-18）：
  // 上一单实测——第 1 轮写完 3.1/3.2，决定再来一轮；走到收尾时 currentNode 看到旧 done 直接跳过，
  // 总结还是上一轮的（当时的临时办法是手删这两个文件，见 pitfalls）。这里自动作废。
  if (dec && stageId.startsWith('2.5-decide-r') && dec.action === 'next') {
    for (const sid of ['3.1-summarize', '3.2-deliver']) {
      const f = j(dir, STAGE_DIR, sid + '.json')
      if (existsSync(f)) {
        rmSync(f)
        console.log('  · 旧信号作废：' + sid + '（decide=next，收尾要重跑）')
      }
    }
  }
  clearActive(dir)
  // 每轮产物归档（供 UI 按轮回看；plan/verify/review/decide 每轮同名覆盖）
  if (/^2\.1-plan-r\d+$/.test(stageId)) archiveRoundArtifact(dir, stageId, 'plan.json')
  if (/^2\.3-verify-r\d+$/.test(stageId)) archiveRoundArtifact(dir, stageId, 'verify.json')
  if (/^2\.4-critique-r\d+$/.test(stageId)) archiveRoundArtifact(dir, stageId, 'review.json')
  if (/^2\.5-decide-r\d+$/.test(stageId)) archiveRoundArtifact(dir, stageId, 'decide.json')
  if (/^1\.9-confirm$/.test(stageId)) {
    archiveRoundArtifact(dir, stageId, 'intent.confirm.json')
    if (existsSync(j(dir, 'intent.confirm.answers.json'))) archiveRoundArtifact(dir, stageId, 'intent.confirm.answers.json')
    if (existsSync(j(dir, 'user-interrupt.jsonl'))) archiveRoundArtifact(dir, stageId, 'user-interrupt.jsonl')
  }
  // 2.7 吸收完 → 顺手生成调研摘要（U3）：下一轮执行员默认读 brief，不必整份灌 research.json。
  // 失败只告警：摘要没生成最多让执行员多读一点，不该挡住流程。
  if (/^2\.7-absorb-r\d+$/.test(stageId)) {
    try {
      const b = writeBrief(dir)
      if (b) {
        console.log('  · 调研摘要：' + BRIEF_FILE + '（findings ' + b.brief.counts.findingsKept + '/'
          + b.brief.counts.findingsTotal + ' 条' + (b.written ? '，已更新' : '，无变化') + '）')
      } else {
        console.log('  · 没有 research.json，跳过调研摘要')
      }
    } catch (e) {
      console.warn('  调研摘要生成失败（不影响流程）：' + ((e && e.message) || e))
    }
  }
  console.log(stageId + ' 通过程序核对')
  const next = currentNode(dir).node
  console.log(next ? '下一个节点：' + next.id + '（' + next.kind + '）' : '全部完成')
  return 0
}

// ── CLI 入口 ─────────────────────────────────────────────────────────────
// 只有「被当成脚本跑」时才执行；被 import（插件路由要复用 allNodes/currentNode）
// 时不许碰 argv，更不许 process.exit —— 2026-11-17 实测：routes.js 一 import 它，
// 整个插件进程直接按「用法」退出。
function isMainModule() {
  try {
    if (!process.argv[1]) return false
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (isMainModule()) {
  const argv = process.argv.slice(2)
  const cmd = argv[0]
  const argName = (n) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : '' }
  const dir = resolve(argName('run') || '')
  if (!dir || !cmd) { console.error('用法: node harness/pipeline.mjs <status|step|done> --run <run> [--stage <id>]'); process.exit(2) }
  // 记下「现在在跑哪个 run」——插件侧 UI 路由只读这个指针，不在插件里猜路径。
  // 失败一律吞掉：写指针不该影响流水线本身。
  try {
    // 不许被测试污染：跑在系统临时目录里的 run（fixture / 单测）不配当「当前 run」。
    // 2026-11-17 实测：npm test 里的 pipeline.test.mjs 把 Temp 下的 fixture 写成了 active run，
    // 界面上于是显示了一个根本不存在的实验。
    const inTemp = resolve(dir).toLowerCase().startsWith(tmpdir().toLowerCase())
    if (!inTemp && process.env.DSH_SELFLOOP_NO_POINTER !== '1') {
      const stateDir = process.env.DSH_SELFLOOP_STATE || join(homedir(), '.dsh', 'dsh-selfloop')
      mkdirSync(stateDir, { recursive: true })
      // 2026-12-16：带上发起人的会话 id —— 界面悬浮窗要「按会话显示」，靠它判断这个 run 属于谁。
      // 谁调 step/done，谁的 DSH_SESSION_ID 就落进指针；拿不到就留空（老指针/命令行手工跑），
      // 界面侧对空值走「本会话开了闭环才显示」的兜底。
      const sessionId = typeof process.env.DSH_SESSION_ID === 'string' ? process.env.DSH_SESSION_ID : ''
      const entry = { runDir: dir, at: new Date().toISOString(), cmd, sessionId }
      // 2026-12-17 多会话并发燃烧：单指针 active-run.json 会被另一个会话的 step/done 覆盖 → 悬浮窗时有时无。
      // 现在按会话各写一份 active-runs/<sessionId>.json（各写各的，不会互相覆盖）；老的单指针照旧写，兼容旧读取方。
      writeFileSync(join(stateDir, 'active-run.json'), JSON.stringify(entry, null, 2), 'utf8')
      if (sessionId !== '') {
        try {
          const perDir = join(stateDir, 'active-runs')
          mkdirSync(perDir, { recursive: true })
          const key = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
          writeFileSync(join(perDir, key + '.json'), JSON.stringify(entry, null, 2), 'utf8')
        } catch { /* 按会话指针失败不影响流程：插件侧还有老指针兜底 */ }
      }
    }
  } catch { /* 只读文件系统也能照常跑流程 */ }
  if (cmd === 'status') { status(dir); process.exit(0) }
  if (cmd === 'step') process.exit(step(dir))
  if (cmd === 'done') process.exit(done(dir, argName('stage')))
  console.error('未知子命令：' + cmd)
  process.exit(2)
}
