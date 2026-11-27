// pump.js · 程序驱动流转（2026-11-19，2026-11-23 改「事件驱动去重」）
//
// 用户定的规矩：「禁止主动推进流程，看程序有没有 submit 推进」。
// 所以推进不能靠 Agent 自己记得调 step/done —— 由常驻在宿主里的这一个循环来做：
//   每 N 秒扫一遍 runs，对每个绑了会话的单：
//     跑 pipeline step（程序节点会被自动跑掉，直到撞上 agent 节点 / 人节点 / 被闸挡住）
//     ├ exit 10（agent 节点）→ 把票 submit 给该会话（与下单时同一条投递路）
//     ├ exit 11（人节点）    → 提交一句「等你确认/评审」+ 可直接编辑的表单 JSON
//     ├ exit 1（被闸挡住）   → 把 reject 原文提交给会话
//     └ exit 0（全部完成）   → 提交一句「跑完了」
//
// 去重（P3，2026-11-23 重写）：**不再靠固定时间窗**。
//   事件键 = (node, code, 结论摘要 hash, 当前节点表单内容 hash)。
//   同一个事件最多提醒 SELFLOOP_EVENT_NUDGES 次（默认 2），消息里带「第 k/N 次」，
//   用完就安静；节点/结论/表单内容一变就是新事件，计数重置。
//   同一个事件的第 2 次提醒之间还隔一个 SELFLOOP_NUDGE_GAP_MS（默认 30 分钟）——
//   它不是去重键，只是"别在用户刚被叫过之后 5 秒又叫一次"的最小间隔。
// 状态仍然只写 <run>/pump.json：旧字段 humanNudges / stallNudges 继续写（老读者照旧能看）。
//
// 静音（U4）：<run>/pump.pause 存在 → 该单完全不提醒、不 step（日志只记一次"已暂停"），
//   文件删掉自动恢复。SELFLOOP_PAUSE=1 是全局开关（所有单一起静音）。
//
// 留痕（P4）：每次 step 前后各写一行 <run>/agents.log（step-start / step-end:<code>）；
//   agent 节点超过 SELFLOOP_AGENT_TIMEOUT_MS（默认 20 分钟）没有 done（= 一直没进展，
//   执行员狂写产物就不算）→ 写 stalled 并提醒一次「可能挂了，要不要主 Agent 顶上」。
//   done 那一行由 pipeline 自己写（本文件不抢）。
//
// 边界：只读 runs 目录、只写 <run>/pump.json 与 <run>/agents.log；不碰别人的产物；永不抛。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const sha = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 12)
const nowIso = () => new Date().toISOString()
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }

/** 只接受正数：0 / NaN / 空串都当作「没给」 */
const positive = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null }
const pickNum = (a, b, dflt) => positive(a) ?? positive(b) ?? dflt

/**
 * 会话 id 的形状闸（0.52，2026-11-27 礁石单实况）：
 * 手工建单时有人把 order.json 的 session 写成 "manual-lead" 这种随手字符串，
 * 投递只得到 session/not-found —— 静默失败，一条信号都没发出去，界面上还一片绿。
 * 认的形状 = 宿主给的 session-<uuid>；不认就落 pump.error 并在日志里说一次。
 */
const SESSION_ID_RE = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function isDeliverableSession(s) {
  return typeof s === 'string' && SESSION_ID_RE.test(s.trim())
}

/** 投递/绑定失败要留痕：写 <run>/pump.error（内容没变就不重写，免得每 tick 刷盘） */
function notePumpError(dir, err) {
  const p = join(dir, 'pump.error')
  try {
    const prev = readJson(p)
    if (prev && prev.reason === err.reason && prev.session === err.session && prev.message === err.message) return
  } catch { /* 读不出就当变了 */ }
  try { writeFileSync(p, JSON.stringify(Object.assign({ at: nowIso() }, err), null, 2) + '\n', 'utf8') } catch { /* 写不下不影响主流程 */ }
}

const DEFAULT_EVENT_NUDGES = 2
const DEFAULT_NUDGE_GAP_MS = 30 * 60 * 1000
const DEFAULT_STALL_MS = 15 * 60 * 1000
const DEFAULT_MAX_STALL_NUDGES = 3
const DEFAULT_AGENT_TIMEOUT_MS = 20 * 60 * 1000

/** 这个单还该不该被推进：有 order.json、绑了会话、没交付 */
function activeRuns(runsRoot) {
  const out = []
  let names = []
  try { names = readdirSync(runsRoot) } catch { return out }
  for (const name of names) {
    const dir = join(runsRoot, name)
    try { if (!statSync(dir).isDirectory()) continue } catch { continue }
    const order = readJson(join(dir, 'order.json'))
    if (!order || typeof order.session !== 'string' || !order.session.trim()) continue
    if (existsSync(join(dir, 'deliver.json'))) continue
    out.push({ dir, session: order.session, name })
  }
  return out
}

/**
 * step 的输出里取"现在停在哪个节点"。
 * exit 10 是 agent 节点（需要执行节点：X），exit 11 是人节点（等待用户：X），
 * exit 1 是闸/程序节点打回（首行形如「1.1-preflight 未通过（…）」）。
 * 节点是事件键的一部分：取不到就会把不同节点看成同一个事件（老版就是这样，人节点的 node 一直是空串）。
 */
function readTicketNode(stdout) {
  const s = String(stdout || '')
  let m = /需要执行节点：([^\s（(]+)/.exec(s)
  if (m) return m[1]
  m = /等待用户：([^\s（(]+)/.exec(s)
  if (m) return m[1]
  m = /^\s*([0-9A-Za-z][\w.\-]*)\s+(?:未通过|没有通过|被挡|没过)/.exec(s)
  return m ? m[1] : ''
}

/** 结论摘要：把"第 N 次"归一掉，否则每次重试都像换了结论（老版注释里就写过这个坑） */
function normalizeConclusion(line) {
  return String(line || '')
    .replace(/第\s*\d+\s*次/g, '第N次')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400)
}

/* eslint-disable */
/**
 * 进展指纹（2026-11-20 重写成通用版）。
 *
 * 旧版只认「done 信号 + 一张手写清单里的产物」，于是两类文件的变化它看不见：
 *   · 用户填好的表单（forms/*.json）、用户答案（*.answers.json）、用户评审（user-review.json）
 *     → 用户提交之后票泵毫无反应，整条链停在"等人"；
 *   · 以后新加的输入文件 → 每加一种就要改一次代码。
 * 现在改成**通用口径**：run 根下除「噪声目录」之外的所有文件都进指纹（路径 + 大小 + mtime），
 * 信号只认 status==='done'（失败信号每跳会被重写，认它会自锁）。
 */
const SKIP_DIRS = new Set(['tickets', 'flow', 'shots'])
// 引擎自己写的簿记文件：每次 step 都会改，算进指纹就会自激（每 tick 都"有进展"→ 每 tick 重跑）。
// agents.log（P4 留痕）每次 step 前后都追加、pump.pause（U4 静音开关）是人手放的 —— 都不是"进展"。
const SKIP_FILES = new Set(['pump.json', 'active.json', 'agents.log', 'pump.pause'])
function walkSig(root, rel, parts) {
  let entries
  try { entries = readdirSync(join(root, rel), { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    const r = rel ? rel + '/' + e.name : e.name
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue
      if (/^snapshot$/.test(e.name) && /rounds\/[^/]+\/snapshot$/.test(r)) continue  // 代码快照是产物副本，抖了没意义
      walkSig(root, r, parts)
      continue
    }
    if (SKIP_FILES.has(r)) continue
    if (r.startsWith('stages/')) continue  // 信号单独处理（只认 done）
    try {
      const st = statSync(join(root, r))
      parts.push(r + '@' + st.size + '@' + st.mtimeMs)
    } catch { /* 读不到就算了 */ }
  }
}

function progressSignature(dir) {
  const parts = []
  try {
    const d = join(dir, 'stages')
    for (const f of readdirSync(d).filter((x) => x.endsWith('.json')).sort()) {
      const rec = readJson(join(d, f))
      if (!rec || rec.status !== 'done') continue
      parts.push('done:' + f + '@' + (rec.at || ''))
    }
  } catch { parts.push('no-stages') }
  walkSig(dir, '', parts)
  return sha(parts.sort().join('|'))
}


/** 当前节点是否已被判 blocked（信号里带 blocked:true）——被 blocked 的单不该被票泵继续自动喂 */
function isBlocked(dir) {
  try {
    const d = join(dir, 'stages')
    for (const f of readdirSync(d)) {
      const rec = readJson(join(d, f))
      if (rec && rec.blocked === true) return true
    }
  } catch { /* 读不到就当没 blocked */ }
  return false
}

/** 表单键（与 harness/forms.mjs 的 formKey 同口径）：节点 id 带 -rN 后缀，表单表里的键不带 */
function formKeyOf(node) {
  const s = String(node == null ? '' : node)
  const i = s.lastIndexOf('-r')
  if (i > 0 && /^\d+$/.test(s.slice(i + 2))) return s.slice(0, i)
  return s
}

/** 这个节点的表单文件（先按真名找，再按去后缀的键找；都没有返回 null） */
function formFileOf(dir, node) {
  if (!node) return null
  for (const key of [String(node), formKeyOf(node)]) {
    const p = join(dir, 'forms', key + '.json')
    if (existsSync(p)) return p
  }
  return null
}

/** 表单内容指纹（**内容**而不是 mtime：step 重发同一张表不该算"表单变了"） */
function formDigest(dir, node) {
  const p = formFileOf(dir, node)
  if (!p) return ''
  try { return sha(readFileSync(p, 'utf8')) } catch { return '' }
}

/**
 * U1：等人拍板时，消息里附一段**可直接编辑**的 JSON（表单字段 id + null/[] 占位）。
 * 字段从 forms/<node>.json 现读，不硬编码 —— 加/改表单不需要动这里。
 * 这段 JSON 的 shape 就是表单文件的 shape（{stage, fields:[{id, value}]}），
 * 用户把它整段写回 forms/<node>.json 就能放行，不依赖面板在不在轮询。
 */
const FENCE = String.fromCharCode(96).repeat(3)

/**
 * 人节点（2.4b 这类）的等待消息：给「怎么验收 + 怎么填 + 吐槽窗口」。
 *
 * 2026-11-23 真机：这条消息以前只说「填这张表」，不说证据在哪、也不给吐槽入口，
 * 结果变成 agent 在对话里口头问一句、替用户把表写了 —— 用户既没法验收也没法吐槽。
 * 规矩：每轮结束的处置决定必须走表单；只有最终交付的「交付/下一轮」可以口头问。
 */
function humanReviewText(dir, node) {
  if (!node) return ''
  const formPath = join(dir, 'forms', node + '.json')
  if (!existsSync(formPath)) return ''
  let form
  try { form = JSON.parse(readFileSync(formPath, 'utf8')) } catch { return '' }
  const fields = Array.isArray(form.fields) ? form.fields : []
  const ids = fields.map((f) => f.id)
  if (!ids.includes('decision')) return ''   // 只对「处置决定」类表生效
  const lines = ['', '【怎么验收】']
  const verify = safeJson(join(dir, 'verify.json'))
  const deliver = safeJson(join(dir, 'deliver.json'))
  const preview = (verify && verify.preview) || (deliver && deliver.preview) || ''
  if (preview) lines.push('· 打开看：' + preview)
  const shots = verify && Array.isArray(verify.shots) ? verify.shots.slice(0, 4) : []
  if (shots.length) lines.push('· 关键帧：' + shots.join('、'))
  const pass = verify && Array.isArray(verify.pass) ? verify.pass : []
  const fail = verify && Array.isArray(verify.fail) ? verify.fail : []
  if (pass.length || fail.length) lines.push('· 判据：过 ' + (pass.join('/') || '-') + '，未过 ' + (fail.join('/') || '-'))
  lines.push('· 页面参数：?t= 换时刻看动态；?hud=0 关 HUD')
  lines.push('')
  lines.push('【怎么填】这一节是**每轮结束的处置决定**，请填表（不要只在对话里说）：')
  for (const f of fields) lines.push('· ' + f.id + (Array.isArray(f.value) ? '（列表，填数组）' : ''))
  lines.push('· decision 三选一：继续改（下一轮） / 接受交付（注明差距） / 停止')
  lines.push('')
  lines.push('【吐槽窗口】comments 至少写 1 条（给人吐槽用的，不当判据）：哪一处最假、最想先改什么，一条一句即可。')
  return lines.join('\n')
}

/** 读 json，失败返回 null（pump 不该因为一个坏文件整体不响） */
function safeJson(p) {
  try { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null } catch { return null }
}

/**
 * 「问用户问题」的节点：问题已出（intent.confirm.json 有 questions）、答案还没落盘。
 * 2026-11-23 真机：以前这种节点发出的等待消息让用户去填 agent 的表，用户白折腾一圈。
 * 这里直接从确认单生成"答题提示"（含可复制的 answers JSON 骨架）。
 */
function askPromptText(dir) {
  const confPath = join(dir, 'intent.confirm.json')
  const ansPath = join(dir, 'intent.confirm.answers.json')
  if (!existsSync(confPath) || existsSync(ansPath)) return ''
  let conf
  try { conf = JSON.parse(readFileSync(confPath, 'utf8')) } catch { return '' }
  const qs = Array.isArray(conf.questions) ? conf.questions : []
  if (!qs.length) return ''
  const lines = ['等你回答这几道题（答完程序自动继续；别去填 agent 那张表）：']
  for (const q of qs) {
    const opts = Array.isArray(q.options) ? q.options : []
    lines.push('· ' + String(q.id) + ' ' + String(q.question || ''))
    opts.forEach((o, i) => lines.push('    ' + String.fromCharCode(65 + i) + ') ' + String(o)))
    if (q.recommend) lines.push('    推荐：' + String(q.recommend))
  }
  lines.push('')
  lines.push('答题方式：①面板里的卡片点选提交；②或直接回一句话（如 Q1A Q2A Q3A）。')
  lines.push('落盘结果应写成 ' + ansPath + '，形如：')
  lines.push(FENCE + 'json')
  lines.push(JSON.stringify({ answers: qs.map((q) => ({ id: q.id, chosen: '<你的选择>' })), whoDecided: 'user', source: 'chat' }, null, 2))
  lines.push(FENCE)
  return lines.join('\n')
}

function formSnippetText(dir, node) {
  const p = formFileOf(dir, node)
  if (!p) {
    return node ? '\n表单：forms/' + node + '.json 还没生成（先让 step 跑一次，或直接在面板里填）' : ''
  }
  const form = readJson(p)
  const rel = 'forms/' + String(p).split(/[\\/]/).pop()
  const rows = []
  if (form && Array.isArray(form.fields)) {
    for (const f of form.fields) {
      const id = String((f && f.id) || '').trim()
      if (!id) continue
      const type = String((f && f.type) || 'text')
      const placeholder = type === 'list' ? [] : type === 'bool' ? false : null
      // 已经填过的不冲掉（"整段覆盖"不该把用户已填的答案抹了）；空着的才给占位
      const cur = f ? f.value : undefined
      const empty = cur === null || cur === undefined || (typeof cur === 'string' && !cur.trim()) || (Array.isArray(cur) && cur.length === 0)
      rows.push({
        id,
        label: String((f && f.label) || ''),
        type,
        options: f && Array.isArray(f.options) ? f.options.map((o) => String(o)) : null,
        value: empty ? placeholder : cur,
      })
    }
  }
  if (!rows.length) return '\n表单：' + rel + '（没有可填字段）'
  const json = JSON.stringify({ stage: String(node), fields: rows.map((r) => ({ id: r.id, value: r.value })) }, null, 2)
  const lines = [
    '',
    '这张表要你填（程序只认 ' + rel + '，不看面板也能填）：',
    ...rows.map((r) => '  · ' + r.id + ' ← ' + (r.label || r.type) + (r.type === 'list' ? '（列表，填数组）' : '') + (r.options ? '（可选：' + r.options.join(' / ') + '）' : '')),
    '可直接编辑的 JSON（整段覆盖 ' + rel + ' 即可；null / [] 就是占位，填完即放行）：',
    FENCE + 'json',
    json,
    FENCE,
  ]
  return lines.join('\n')
}

/** 当前出票的节点（pipeline 的 active.json：{stage, kind}） */
function activeStageOf(dir) {
  const a = readJson(join(dir, 'active.json'))
  return a && typeof a.stage === 'string' ? a : null
}

/** 执行体：票面里的 executor 最准；没有就按 active.json 的 kind 推 */
function executorOf(dir, node) {
  const t = node ? readJson(join(dir, 'tickets', node + '.json')) : null
  if (t && typeof t.executor === 'string' && t.executor) return t.executor
  const a = activeStageOf(dir)
  if (a && a.kind) return a.kind === 'worker' ? 'sub' : a.kind === 'human' ? 'human' : 'main'
  return '?'
}

/**
 * P4：往 <run>/agents.log 追加一行。
 * 一行一条 JSON：{at, stage, event, executor, detail} —— 方便 grep、也方便以后 UI 直接读。
 * 写不进去就算了（留痕不能反过来弄死票泵）。
 */
function appendAgentLog(dir, entry) {
  try {
    const line = JSON.stringify({
      at: nowIso(),
      stage: String(entry.stage || ''),
      event: String(entry.event || ''),
      executor: String(entry.executor || '?'),
      detail: String(entry.detail || '').slice(0, 400),
    })
    appendFileSync(join(dir, 'agents.log'), line + '\n', 'utf8')
  } catch { /* 留痕失败不影响推进 */ }
}

/** 写 pump.json（永不抛） */
function saveState(statePath, state) {
  try { writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8') } catch { /* 写不进就算了 */ }
}

export { progressSignature, formKeyOf, readTicketNode, normalizeConclusion, formSnippetText }

export function startPump(opts) {
  const { harnessDir, runsRoot, notifyAgent, log } = opts
  const say = typeof log === 'function' ? log : () => {}
  const intervalMs = pickNum(opts.intervalMs, process.env.SELFLOOP_PUMP_MS, 5000)
  const pipeline = join(harnessDir, 'pipeline.mjs')
  // P3：每个事件最多提醒几次 / 同一事件两次提醒之间的最小间隔（后者不是去重键）
  const eventNudges = pickNum(opts.maxEventNudges, process.env.SELFLOOP_EVENT_NUDGES, DEFAULT_EVENT_NUDGES)
  // 老开关 SELFLOOP_HUMAN_NUDGES 继续认：只作用于人节点（code 11），优先级高于 SELFLOOP_EVENT_NUDGES
  const humanNudges = pickNum(opts.maxHumanNudges, process.env.SELFLOOP_HUMAN_NUDGES, eventNudges)
  const nudgeGapMs = pickNum(opts.nudgeGapMs, process.env.SELFLOOP_NUDGE_GAP_MS, DEFAULT_NUDGE_GAP_MS)
  // 停顿续推（老行为，保留）
  const stallMs = pickNum(opts.stallMs, process.env.SELFLOOP_STALL_MS, DEFAULT_STALL_MS)
  const maxStallNudges = pickNum(opts.maxStallNudges, process.env.SELFLOOP_STALL_NUDGES, DEFAULT_MAX_STALL_NUDGES)
  // P4：agent 节点多久没有 done 就算"可能挂了"
  const agentTimeoutMs = pickNum(opts.agentTimeoutMs, process.env.SELFLOOP_AGENT_TIMEOUT_MS, DEFAULT_AGENT_TIMEOUT_MS)

  let timer = null
  let busy = false
  // U4：静音日志只记一次（按单记；全局一个键）
  const pausedLogged = new Set()

  const globalPaused = () => {
    const v = String(process.env.SELFLOOP_PAUSE || '').trim()
    return v === '1' || /^(true|yes|on)$/i.test(v)
  }

  function maxNudgesFor(code) {
    return code === 11 ? humanNudges : eventNudges
  }

  /**
   * 提醒预算：同一个事件最多 N 次；第 2 次起还要隔 nudgeGapMs。
   * 返回 { ok, k, maxN }，k 是要发的这一条是"第几次"。
   */
  function nudgePlan(ev, code, now) {
    const maxN = maxNudgesFor(code)
    const used = Number(ev && ev.nudges) || 0
    const since = ev && ev.lastNudgeAt ? now - Date.parse(String(ev.lastNudgeAt)) : Infinity
    const withinGap = Number.isFinite(since) && since < nudgeGapMs
    return { ok: used < maxN && !(used > 0 && withinGap), k: used + 1, maxN }
  }

  function nudgeFooter(k, maxN) {
    return '\n\n（提醒 第 ' + k + '/' + maxN + ' 次：同一个事件最多打扰 ' + maxN +
      ' 次，之后安静等你处理；节点/结论/表单内容一变就重新计数）'
  }

  /** 按 code 拼消息正文（不含"第 k/N 次"尾巴） */
  function buildMessage(run, code, node, head) {
    let text = ''
    if (code === 10 && node) {
      const ticket = readJson(join(run.dir, 'tickets', node + '.json'))
      const title = (ticket && ticket.title) || node
      const instr = (ticket && ticket.instr) || ''
      const deliver = ticket && ticket.deliver ? JSON.stringify(ticket.deliver) : '（见票面）'
      const rework = ticket && ticket.rework ? ('上次被打回：' + JSON.stringify(ticket.rework.reasons || []).slice(0, 300)) : ''
      const lines = [
        '【肥鱼接单 · 程序提交】' + run.name,
        '',
        'run：' + run.dir,
        '当前节点：' + node + '（' + title + '，执行体：' + ((ticket && ticket.executor) || '?') + '）',
        '指令：' + instr,
        '交付契约：' + deliver,
      ]
      if (rework) lines.push(rework)
      lines.push(
        '',
        '票：' + join(run.dir, 'tickets', node + '.json'),
        '做完交活：node "' + pipeline + '" done --run "' + run.dir + '" --stage ' + node,
        '（这一步由程序驱动：你交完，程序会自己跑闸并把下一张票发过来）',
      )
      text = lines.join('\n')
    } else if (code === 11) {
      const lines = [
        '【肥鱼接单 · 程序等你】' + run.name,
        '',
        head || ('等待用户：' + node),
        'run：' + run.dir,
      ]
      if (node) lines.push('票：' + join(run.dir, 'tickets', node + '.json'))
      lines.push('（这一节要你本人拍板，程序不会自己往下走）')
      if (node) lines.push('（界面里没看到填写卡片？DSH 的 UI 不是网页、F5 无效——**重启一次 DSH** 才会加载新版前端；也可以直接改下面这段 JSON）')
     // 2026-11-23：若这是「问用户问题」的节点（问题已出、答案还没落盘），
     // 用户该做的是答题，不是填 agent 那张表 —— 以前这条消息把人引去填表，白折腾。
     const review = humanReviewText(run.dir, node)
     if (review) lines.push(review)
     const asked = askPromptText(run.dir)
     if (asked) {
       lines.push(asked)
     } else {
       if (node) lines.push('（界面里没看到填写卡片？DSH 的 UI 不是网页、F5 无效——**重启一次 DSH** 才会加载新版前端；也可以直接改下面这段 JSON）')
       const snippet = formSnippetText(run.dir, node)
       if (snippet) lines.push(snippet)
     }
    text = lines.join('\n')
    } else if (code === 1) {
      text = '【肥鱼接单 · 被闸挡住】' + run.name + '\n\n' + (head || '') + '\n\n证据：' + join(run.dir, 'flow') + '\\*\\{accept,check,reject\\}.json'
    } else if (code === 0) {
      text = '【肥鱼接单 · 跑完了】' + run.name + '\n' + (head || '')
    }
    return text
  }

  function once() {
    if (busy) return
    busy = true
    try {
      for (const run of activeRuns(runsRoot)) {
        try { tickOne(run) } catch (e) { say('pump 单次失败 ' + run.name + '：' + ((e && e.message) || e)) }
      }
    } finally { busy = false }
  }

  /** 这个 run 的这一跳 */
  function tickOne(run) {
    // ── U4 静音：全局开关 > 单案开关；只记一次日志，删掉/关掉自动恢复
    if (globalPaused()) {
      if (!pausedLogged.has('__global__')) {
        pausedLogged.add('__global__')
        say('票泵已暂停（SELFLOOP_PAUSE=1）：所有单都不推进、不提醒')
      }
      return
    }
    const pauseFile = join(run.dir, 'pump.pause')
    if (existsSync(pauseFile)) {
      if (!pausedLogged.has(run.dir)) {
        pausedLogged.add(run.dir)
        say('已暂停：' + run.name + '（' + pauseFile + ' 存在；删掉这个文件就自动恢复）')
      }
      return
    }
    if (pausedLogged.has(run.dir)) {
      pausedLogged.delete(run.dir)
      say('恢复：' + run.name + '（pump.pause 已删）')
    }

    const statePath = join(run.dir, 'pump.json')
    const prev = readJson(statePath) || {}
    const sig = progressSignature(run.dir)
    // 关键护栏：没进展就别再跑 step。
    // 闸失败会累计打回次数（第 N 次），每 5 秒跑一遍会把自己推到 blocked —— 那是票泵自己制造的卡死。
    // 任何 code 都一样：run 没进展就不跑。哪怕上次是被闸挡住（code 1），
    // 反复 step 只会让"第 N 次"往上加，最后把单推进 blocked —— 那不是推进，是自杀。
    if (prev.sig === sig) { idleTick(run, prev, statePath); return }
    // 已经被判 blocked 的节点不再自动喂：等人/agent 处理完（产生了新产物）再继续
    if (isBlocked(run.dir)) return
    stepTick(run, prev, sig, statePath)
  }

  /**
   * run 没有新进展时：不跑 step，只处理"提醒"。
   *   · code 10（agent 节点）：停顿续推（老行为）+ P4 的 stalled 留痕/提醒
   *   · code 11（人节点）：事件提醒的后续次数（同一个事件最多 N 次，之间隔一个最小间隔）
   */
  function idleTick(run, prev, statePath) {
    const node = typeof prev.node === 'string' ? prev.node : ''
    const code = prev.code
    if (!node || (code !== 10 && code !== 11)) return
    const ev = (prev.event && typeof prev.event === 'object') ? Object.assign({}, prev.event) : {}
    const now = Date.now()
    const lastAt = Date.parse(String(prev.at || ''))
    const idle = Number.isFinite(lastAt) ? now - lastAt : 0

    if (code === 11) {
      const plan = nudgePlan(ev, code, now)
      if (!plan.ok) return
      const text = buildMessage(run, code, node, ev.head || '') + nudgeFooter(plan.k, plan.maxN)
      const nextEv = Object.assign(ev, { node, code, nudges: plan.k, lastNudgeAt: nowIso() })
      saveState(statePath, Object.assign({}, prev, {
        at: nowIso(), code, node, key: nextEv.id || prev.key, sig: prev.sig,
        event: nextEv, humanNudges: plan.k, stallNudges: Number(prev.stallNudges) || 0,
      }))
      say('人节点再提醒：' + run.name + ' @ ' + node + '（第 ' + plan.k + '/' + plan.maxN + ' 次）')
      Promise.resolve(notifyAgent(run.session, text)).catch((e) => {
        notePumpError(run.dir, { reason: 'deliver-failed', session: run.session, message: String((e && e.message) || e) })
      })
      return
    }

    // ── code 10：停顿续推 + P4 stalled
    if (!(idle > 0)) return
    const hung = idle >= agentTimeoutMs
    let stalledNow = false
    if (hung && !ev.stalledLogged) {
      stalledNow = true
      appendAgentLog(run.dir, {
        stage: node,
        event: 'stalled',
        executor: executorOf(run.dir, node),
        detail: '超过 ' + Math.round(agentTimeoutMs / 60000) + ' 分钟没有 done（闲置 ' +
          Math.round(idle / 60000) + ' 分钟）；可能挂了，要不要主 Agent 顶上',
      })
    }
    const used = Number(prev.stallNudges) || 0
    if (idle < stallMs || used >= maxStallNudges) {
      // 只落 stalled 留痕（提醒预算已经用完，或者还没到停顿阈值）
      if (stalledNow) saveState(statePath, Object.assign({}, prev, { event: Object.assign(ev, { stalledLogged: true }) }))
      return
    }
    const mins = Math.round(idle / 60000)
    const lines = [
      '【肥鱼接单 · 等你接手】' + run.name,
      '',
      'run：' + run.dir,
      '当前节点：' + node + '（已经 ' + mins + ' 分钟没有进展，可能是上次被打断）',
      hung ? '⚠ 这个节点可能挂了：超过 ' + Math.round(agentTimeoutMs / 60000) + ' 分钟没有 done。要不要主 Agent 顶上（重跑 step，或换执行员）？' : '',
      '票：' + join(run.dir, 'tickets', node + '.json'),
      '做完交活：node "' + pipeline + '" done --run "' + run.dir + '" --stage ' + node,
      '（这条是票泵的停顿提醒；你一动它，它就继续按程序往下推）',
    ].filter(Boolean)
    const text = lines.join('\n')
    const n = used + 1
    say('停顿续推：' + run.name + ' @ ' + node + '（闲置 ' + mins + ' 分钟，第 ' + n + '/' + maxStallNudges + ' 次' + (hung ? '，判为可能挂住' : '') + '）')
    Promise.resolve(notifyAgent(run.session, text)).then((r) => {
      if (!(r && r.ok)) notePumpError(run.dir, { reason: 'deliver-failed', session: run.session, message: String((r && r.message) || '') })
      saveState(statePath, Object.assign({}, prev, {
        at: nowIso(), code, node, key: prev.key, sig: prev.sig,
        delivered: !!(r && r.ok), message: (r && r.message) || null,
        stallNudges: n,
        event: Object.assign(ev, { stalledLogged: !!ev.stalledLogged || stalledNow }),
      }))
    }).catch(() => {
      saveState(statePath, Object.assign({}, prev, {
        at: nowIso(), code, node, key: prev.key, sig: prev.sig,
        stallNudges: n,
        event: Object.assign(ev, { stalledLogged: !!ev.stalledLogged || stalledNow }),
      }))
    })
  }

  /** run 有进展（或者第一次见到）→ 跑一次 step，然后按退出码决定要不要提醒、提醒第几次 */
  function stepTick(run, prev, sig, statePath) {
    const stageBefore = activeStageOf(run.dir)
    if (stageBefore) {
      appendAgentLog(run.dir, {
        stage: stageBefore.stage,
        event: 'step-start',
        executor: executorOf(run.dir, stageBefore.stage),
        detail: '跑 step（' + run.name + '）',
      })
    } else {
      appendAgentLog(run.dir, { stage: '', event: 'step-start', executor: '?', detail: '跑 step（' + run.name + '）' })
    }
    // ⚠ 宿主是 Electron 时 process.execPath 是 FeiYu.exe / electron.exe，直接拿它跑 .mjs 会当成"再开一个应用"。
    // Electron 自带 ELECTRON_RUN_AS_NODE=1 的纯 Node 模式；真起不来再退回 PATH 里的 node。
    const electron = !!(process.versions && process.versions.electron)
    const env = Object.assign({}, process.env)
    if (electron) env.ELECTRON_RUN_AS_NODE = '1'
    let res = spawnSync(process.execPath, [pipeline, 'step', '--run', run.dir], { encoding: 'utf8', timeout: 30000, env })
    if (res.error || res.status === null) {
      res = spawnSync('node', [pipeline, 'step', '--run', run.dir], { encoding: 'utf8', timeout: 30000, env })
    }
    const code = res && res.status !== null ? res.status : -1
    const out = String((res && res.stdout) || '') + (res && res.error ? '\n[spawn 失败] ' + String(res.error.message || res.error) : '')
    const node = readTicketNode(out)
    const firstLine = out.split(/\r?\n/).filter(Boolean).slice(0, 3).join(' | ').slice(0, 300)
    appendAgentLog(run.dir, {
      stage: node || (stageBefore && stageBefore.stage) || '',
      event: 'step-end:' + code,
      executor: executorOf(run.dir, node),
      detail: firstLine || '(step 没有输出)',
    })
    if (code === -1) {
      saveState(statePath, { at: nowIso(), code, node: '', sig, error: firstLine })
      return
    }

    // ── P3 事件键：节点 / 退出码 / 结论摘要 / 当前节点的表单内容
    const conclusion = normalizeConclusion(firstLine)
    const formHash = formDigest(run.dir, node)
    const evId = sha([code, node, sha(conclusion), formHash].join('|'))
    const prevEv = prev.event && typeof prev.event.id === 'string' ? prev.event : null
    const now = Date.now()
    let ev
    if (prevEv && prevEv.id === evId) {
      ev = Object.assign({}, prevEv)
    } else {
      ev = {
        id: evId, node, code, head: firstLine, conclusion, form: formHash,
        nudges: 0, lastNudgeAt: null, firstSeenAt: nowIso(), stalledLogged: false,
      }
      // 兼容老 pump.json（没有 event 字段）：同一节点同一码沿用旧的提醒计数，
      // 别一升级就把"已经叫过 3 次的人节点"再叫两遍。结论/表单变了就不会走到这里。
      if (!prevEv && prev.node === node && prev.code === code) {
        const legacy = code === 11 ? Number(prev.humanNudges) || 0 : 0
        if (legacy > 0) {
          ev.nudges = legacy
          ev.lastNudgeAt = typeof prev.at === 'string' ? prev.at : null
        }
      }
    }
    ev.node = node
    ev.code = code
    ev.head = firstLine
    ev.conclusion = conclusion
    ev.form = formHash

    const textBody = buildMessage(run, code, node, firstLine)
    if (!textBody) {
      saveState(statePath, Object.assign({}, prev, { at: nowIso(), code, node, key: evId, sig, event: ev }))
      return
    }

    const plan = nudgePlan(ev, code, now)
    if (!plan.ok) {
      // 同一个事件已经提醒过（或预算用完了）→ 安静，但要把指纹记住：
      // 记住 sig 就不会每 tick 重跑 step；at 保持"上次提醒时间"，停顿判定才有意义。
      saveState(statePath, Object.assign({}, prev, {
        at: typeof prev.at === 'string' ? prev.at : nowIso(),
        code, node, key: evId, sig, event: ev,
        stallNudges: Number(prev.stallNudges) || 0,
        ...(code === 11 ? { humanNudges: ev.nudges } : {}),
      }))
      return
    }

    const text = (code === 10 || code === 11 || code === 1) ? textBody + nudgeFooter(plan.k, plan.maxN) : textBody
    const nextEv = Object.assign({}, ev, { nudges: plan.k, lastNudgeAt: nowIso() })
    say('推票：' + run.name + ' → code ' + code + ' @ ' + (node || '(无节点)') + '（第 ' + plan.k + '/' + plan.maxN + ' 次）')
    Promise.resolve(notifyAgent(run.session, text)).then((r) => {
      if (!(r && r.ok)) notePumpError(run.dir, { reason: 'deliver-failed', session: run.session, message: String((r && r.message) || '') })
      saveState(statePath, Object.assign({}, prev, {
        at: nowIso(), code, node, key: evId, sig,
        delivered: !!(r && r.ok), message: (r && r.message) || null,
        event: nextEv,
        ...(code === 11 ? { humanNudges: plan.k } : {}),
      }))
    }).catch((e) => {
      saveState(statePath, Object.assign({}, prev, {
        at: nowIso(), code, node, key: evId, sig,
        delivered: false, message: String((e && e.message) || e),
        event: nextEv,
        ...(code === 11 ? { humanNudges: plan.k } : {}),
      }))
    })
  }

  timer = setInterval(once, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()
  once()
  say('票泵已启动：每 ' + intervalMs + 'ms 扫一遍 ' + runsRoot +
    '（每个事件最多提醒 ' + eventNudges + ' 次；人节点 ' + humanNudges + ' 次；间隔 ' + nudgeGapMs + 'ms）')
  return () => { if (timer) clearInterval(timer); timer = null }
}
