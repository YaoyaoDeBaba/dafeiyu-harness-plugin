// 主Agent 表单：必办事项由程序发空表，填不完不放行
//
// 为什么（2026-11-16）：主Agent 的节点原来没有 checker，写不写、写多少全凭自觉；
// 实测还出过「引用了不存在的条目」这种事没人发现。
// 表单不能保证质量（那是 skill 与 agent 的事），但能保证**不遗漏**：
// 该回答的每一条都在表上，空着就是没做，程序一眼能看出来。
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const j = (...a) => join(...a)
const FORM_DIR = 'forms'

// 字段类型：text（非空字符串）/ list（非空数组，可设 minItems）/ number / enum / bool
const FORMS = {
  '1.2-translate1': {
    title: '初轮转译：把需求读成"可调查的问题"',
    fields: [
      { id: 'restate', label: '用你自己的话复述需求（含用户点名的毛病）', type: 'text' },
      { id: 'openQuestions', label: '要调查员回答的问题（至少 3 条，越具体越好）', type: 'list', minItems: 3 },
      { id: 'assumed', label: '先按什么假设往下走（错了会怎样）', type: 'list', minItems: 1 },
      { id: 'notInScope', label: '本轮明确不做什么（防止范围蔓延）', type: 'list', minItems: 1 },
      { id: 'metricHints', label: '预判哪些指标能当判据、哪些不能', type: 'list', minItems: 2 }
    ]
  },
  // ── 调查员三兄弟（2026-11-20 补）：原来只有票面要求交表，FORMS 里没有定义，
  //    step 不给它们发表、done 也不校验 —— 于是"填不完不放行"在这三个节点上是空的。
  '1.3d-env': {
    title: '环境调查：这个宿主里已经有什么',
    fields: [
      { id: 'searched', label: '查了哪些地方（规范/既有组件/CLI/历史实现/工程地图）', type: 'list', minItems: 1 },
      { id: 'findings', label: '结论：每条写 发现 / 依据路径或命令 / 它改变了什么做法', type: 'list', minItems: 1 },
      { id: 'reusable', label: '能直接复用的既有资产（路径 + 怎么用）', type: 'list' },
      { id: 'pitfalls', label: '已知坑（带出处，别写"注意兼容性"这种空话）', type: 'list', minItems: 1 }
    ]
  },
  '1.3b-domain': {
    title: '技术文献：算法 / 开源实现 / 论文',
    fields: [
      { id: 'searched', label: '检索了哪些方向（含没查到的）', type: 'list', minItems: 1 },
      { id: 'findings', label: '每条：标题 / 真实 URL / what-how / usedFor', type: 'list', minItems: 1 },
      { id: 'recipes', label: '可照抄的配方：steps / params / antiPatterns', type: 'list' },
      { id: 'urlsVerified', label: 'URL 怎么核实的（抓了正文？grep 到什么？）', type: 'text' },
      { id: 'gaps', label: '查不到的（如实写，不许编）', type: 'list' }
    ]
  },
  '1.3a-reality': {
    title: '参考图 / 现实知识：像不像的判断依据',
    fields: [
      { id: 'refInventory', label: '参考素材清单：有哪些帧、各是什么内容、缺什么', type: 'list', minItems: 1 },
      { id: 'perFrame', label: '逐帧读图结论：图里是什么 + 对应实测数值', type: 'list', minItems: 1 },
      { id: 'judgeSplit', label: '可自动量的 / 只能人工签认的，各是什么、为什么', type: 'list', minItems: 1 },
      { id: 'caveatForVerify', label: '必须带进 verify 的 caveat（参考覆盖不到的部分）', type: 'list', minItems: 1 }
    ]
  },
  // ── 人节点（2026-11-20）：用户评审原来没有表，只能口头问答，
  //    于是每次都"停下等人喊 agent 写 user-review.json"。现在表单即产物。
  '2.4b-userreview': {
    title: '用户评审：这一轮你看到了什么、下一轮打哪',
    fields: [
      { id: 'seen', label: '你看的主帧是哪张 / 从哪个入口看的', type: 'text' },
      { id: 'comments', label: '你的评审意见（每条：说了什么 / 严重度 / 影响哪部分）', type: 'list', minItems: 1 },
      { id: 'decision', label: '这一轮的处置', type: 'enum', options: ['继续改（下一轮）', '接受交付（注明差距）', '停止'] },
      { id: 'nextRound', label: '下一轮优先改什么（可量化的写数字；留空则由主 Agent 按你的吐槽归纳）', type: 'list', optional: true },
      { id: 'notes', label: '其它备注（可留空）', type: 'text', optional: true }
    ]
  },
  '1.3c-frontier': {
    title: '前沿技术：有哪些现成做法能直接落地',
    fields: [
      { id: 'searched', label: '检索了哪些方向（算法 / 库 / 论文，含没查到的）', type: 'list', minItems: 1 },
      { id: 'findings', label: '每条：标题 / 真实 URL / what-how / usedFor', type: 'list', minItems: 1 },
      { id: 'recipes', label: '可照抄的配方：steps / params / antiPatterns', type: 'list' },
      { id: 'cost', label: '每条路线的代价（tri / drawcall / 耗时 / 依赖）', type: 'list', minItems: 1 },
      { id: 'gaps', label: '查不到的（如实写，不许编）', type: 'list' }
    ]
  },
  '1.7-absorb': {
    title: '吸收：判断哪几条调研真的改变了做法',
    fields: [
      { id: 'takeaways', label: '每条写明 来源(from) / 说了什么(what) / 改了什么(apply)', type: 'list', minItems: 3 },
      { id: 'rejected', label: '哪些调研结论被否掉，为什么（防照单全收）', type: 'list', minItems: 1 },
      { id: 'conflicts', label: '调研之间互相矛盾的地方，你怎么取舍', type: 'list' },
      { id: 'changedApproach', label: '这次调研是否改变了做法？改了什么', type: 'text' }
    ]
  },
  '1.8-translate2': {
    title: '第二轮转译：把判据写成可测的',
    fields: [
      { id: 'criteriaCount', label: '判据条数（数值判据 + 主观判据各几条）', type: 'text' },
      { id: 'thresholdSource', label: '每个阈值来自哪条实测（写 extracted 的 what）', type: 'list', minItems: 1 },
      { id: 'mapsTo', label: '每条判据对应哪个可调旋钮（执行者据此下手）', type: 'list', minItems: 1 },
      { id: 'subjective', label: '哪些判据量不了、为什么（要显式 noMetric）', type: 'list' }
    ]
  },
  '1.9-confirm': {
    title: '确认意向：哪些必须问用户，哪些自己拍',
    fields: [
      { id: 'questions', label: '要问用户的（每个必须给建议答案 recommend + 理由）', type: 'list' },
      { id: 'autoConfirmed', label: '自己拍的板（每条写依据）', type: 'list', minItems: 1 },
      { id: 'askTone', label: '打算怎么向用户提问（一句话，别把选择题原样丢回去）', type: 'text' }
    ]
  },
  '1.10-translate3': {
    title: '第三轮转译：定稿判据',
    fields: [
      { id: 'numericCriteria', label: '数值判据：每条写 id / target / 量法 / 对应旋钮', type: 'list', minItems: 1 },
      { id: 'noMetricCriteria', label: '量不了的判据：写为什么量不了、交给谁判', type: 'list' },
      { id: 'anchors', label: '锚：参考图 / 参考产品 / 实测依据', type: 'list', minItems: 1 },
      { id: 'notWanted', label: '明确不要的（防止调偏）', type: 'list', minItems: 1 }
    ]
  },
  '2.1-plan': {
    title: '列工单 + 配执行员',
    fields: [
      { id: 'orders', label: '每张工单：任务 / 完成判据 / 涉及文件', type: 'list', minItems: 1 },
      { id: 'executor', label: '派谁干（模型名 + 理由）', type: 'text' },
      { id: 'variables', label: '本轮只动哪几个变量（保证可归因）', type: 'list', minItems: 1 },
      { id: 'risks', label: '预判会坏的地方与退路', type: 'list', minItems: 1 }
    ]
  },
  '2.3-verify': {
    title: '验收：只判能跑 / 能看',
    fields: [
      { id: 'runsEvidence', label: '能跑的证据（编译/加载/运行分别怎么验的）', type: 'text' },
      { id: 'visibleEvidence', label: '能看的证据（图在哪、抓的是哪一帧）', type: 'text' },
      { id: 'caveat', label: '你看到但不在验收范围内的问题（留给评审）', type: 'list', minItems: 1 },
      { id: 'notVerified', label: '没验的部分 + 为什么', type: 'list' }
    ]
  },
  '2.4c-merge': {
    title: '合并观察员与用户的评审意见',
    fields: [
      { id: 'fromCritic', label: '观察员的结论（逐条：判据 / 过没过 / 证据）', type: 'list', minItems: 1 },
      { id: 'fromUser', label: '用户的意见（逐条：说了什么 / 严重度 / 影响哪一部分）', type: 'list', minItems: 1 },
      { id: 'conflicts', label: '两者冲突的地方：各说什么、你按谁、为什么（不许和稀泥）', type: 'list' },
      { id: 'nextRoundOrders', label: '合并后得出的下一轮工单（任务 / 完成判据）', type: 'list', minItems: 1 }
    ]
  },
  '2.7-absorb': {
    title: '吸收补充调研 → 输出下一轮需求',
    fields: [
      { id: 'absorbed', label: '吸收了哪几条调研：来源 / 说了什么 / 改了哪条做法', type: 'list', minItems: 1 },
      { id: 'goal', label: '下一轮要打成什么样（一句话，可验收）', type: 'text' },
      { id: 'criteriaDelta', label: '判据增删改：新增/修改/删除各是什么、阈值来源', type: 'list', minItems: 1 },
      { id: 'orders', label: '候选工单：任务 / 完成判据', type: 'list', minItems: 1 },
      { id: 'notDoing', label: '本轮明确不碰的（防范围蔓延）', type: 'list', minItems: 1 }
    ]
  },
  '2.5-decide': {
    title: '评估：要不要再来一轮',
    fields: [
      { id: 'action', label: '下一步动作', type: 'enum', options: ['next', 'stop'] },
      { id: 'why', label: '依据（判据还差几条 / 预算剩多少 / 是否还在收敛）', type: 'text' },
      { id: 'gapsForNextRound', label: '下一轮要打的缺口（逐条）', type: 'list' },
      { id: 'budgetNote', label: '预算状态（轮数用了几轮、还剩几轮）', type: 'text' }
    ]
  },
  '3.1-summarize': {
    title: '写对用户的总结',
    fields: [
      { id: 'text', label: '人话总结：做到哪、差哪、下一步', type: 'text' },
      { id: 'whatChanged', label: '这轮实际改了什么', type: 'list', minItems: 1 },
      { id: 'gaps', label: '还没做到的（别粉饰）', type: 'list', minItems: 1 },
      { id: 'next', label: '下一步建议', type: 'list', minItems: 1 }
    ]
  }
}

// 表单表里的 key **不带轮次后缀**（'2.5-decide'），而节点 id 带（'2.5-decide-r2'）。
// 2026-11-18 修：之前 hasForm/blankForm/checkForm 直接拿带后缀的 id 去查，永远查不到 →
// 2.1 / 2.2 / 2.3 / 2.5 / 2.7 这些轮次节点的表单**从来没被校验过**（step 还会往 forms/ 写一个 null）。
export function formKey(nodeId) {
  const s = String(nodeId == null ? '' : nodeId)
  const i = s.lastIndexOf('-r')
  if (i > 0 && /^\d+$/.test(s.slice(i + 2))) return s.slice(0, i)
  return s
}

export function hasForm(nodeId) {
  return Boolean(FORMS[formKey(nodeId)])
}

export function blankForm(nodeId) {
  const def = FORMS[formKey(nodeId)]
  if (!def) return null
  return {
    stage: nodeId,
    title: def.title,
    _说明: '把每项的 value 填上（列表填数组）。必填项空着，程序不放行。',
    fields: def.fields.map((f) => ({ id: f.id, label: f.label, type: f.type, required: f.optional === true ? false : true, ...(f.optional === true ? { optional: true } : {}), ...(f.minItems ? { minItems: f.minItems } : {}), ...(f.options ? { options: f.options } : {}), value: f.type === 'list' ? [] : null }))
  }
}

export function writeBlankForm(dir, nodeId) {
  mkdirSync(j(dir, FORM_DIR), { recursive: true })
  const p = j(dir, FORM_DIR, nodeId + '.json')
  // ⚠ 2026-11-20 真机事故：票泵每 tick 都会跑 step，而 step 会重新发同一张票 ——
  // 原来这里无条件写空表，把主 Agent 已经填好的答案整张冲掉（1.8 就这么被清空的）。
  // 现在：表已存在就保留已有 value，只补缺失/新增字段。
  if (existsSync(p)) {
    try {
      const prev = JSON.parse(readFileSync(p, 'utf8'))
      const blank = blankForm(nodeId)
      const vals = {}
      for (const f of (prev.fields || [])) vals[f.id] = f.value
      const merged = Object.assign({}, blank, {
        fields: blank.fields.map((f) => Object.assign({}, f, (vals[f.id] === undefined ? {} : { value: vals[f.id] }))),
      })
      writeFileSync(p, JSON.stringify(merged, null, 2), 'utf8')
      return p
    } catch { /* 读不出来就退回写空表 */ }
  }
  writeFileSync(p, JSON.stringify(blankForm(nodeId), null, 2), 'utf8')
  return p
}

export function checkForm(dir, nodeId) {
  const def = FORMS[formKey(nodeId)]
  if (!def) return []
  const p = j(dir, FORM_DIR, nodeId + '.json')
  if (!existsSync(p)) return ['缺表单 forms/' + nodeId + '.json（主Agent 的必办事项没填）']
  let form = null
  try { form = JSON.parse(readFileSync(p, 'utf8')) } catch { return ['表单 forms/' + nodeId + '.json 不是合法 JSON'] }
  const out = []
  const values = {}
  for (const f of (form.fields || [])) values[f.id] = f.value
  for (const f of def.fields) {
    const v = values[f.id]
    const empty = v === null || v === undefined || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && v.length === 0)
    if (empty) {
      // 2026-11-24 真机：用户把 decision 选了、备注留空，结果整张表被判「没填完」，流程卡住。
      // 规则：声明了 optional 的字段留空不算缺（备注/下一轮建议本就该可选）。
      if (f.optional === true) continue
      out.push('表单未填：' + f.label)
      continue
    }
    if (f.type === 'list' && f.minItems && Array.isArray(v) && v.length < f.minItems) out.push('表单条数不够：' + f.label + '（要 ≥' + f.minItems + '，现在 ' + v.length + '）')
    if (f.type === 'enum' && f.options && !f.options.includes(v)) out.push('表单取值非法：' + f.label + '（只能 ' + f.options.join('/') + '）')
    if (f.type === 'list' && Array.isArray(v) && v.every((x) => typeof x === 'string' && !x.trim())) out.push('表单条目是空的：' + f.label)
  }
  return out
}

/**
 * 读表单的 value 表：{ fieldId: value }。读不出来返回 null（当没填）。
 */
export function formValues(dir, nodeId) {
  const p = j(dir, FORM_DIR, nodeId + '.json')
  if (!existsSync(p)) return null
  try {
    const form = JSON.parse(readFileSync(p, 'utf8'))
    const out = {}
    for (const f of (form.fields || [])) out[f.id] = f.value
    return out
  } catch { return null }
}

/** 表单是否已填满（用 checkForm 的口径：必填项都非空、list 够条数、enum 合法） */
export function isFormFilled(dir, nodeId) {
  if (!hasForm(nodeId)) return false
  return checkForm(dir, nodeId).length === 0
}

/**
 * 人节点的通用产物：**表单即产物**（2026-11-20）。
 *
 * 为什么要有它：人节点原来靠 agent 读用户的口头意见、手写 user-review.json，
 * 一旦没人喊 agent（票泵不会替 agent 交活），整条链就停在"等人"。
 * 现在规则统一为：人节点只要表单填满，管线自己把它转成产物、自己往下推 ——
 * 不依赖任何一个 agent 在场，也就不会因为"口头问答"而断流。
 *
 * 映射规则（通用，不针对某个节点）：
 *  - by     ← 表单有 by 字段就用它，否则记 '用户（表单）'
 *  - shot   ← 表单有 shot/seen 字段就用它，否则用调用方给的回退值
 *  - comments ← 表单有 comments 列表就直接转成 [{point, severity, evidence}]；
 *               没有就把所有 text/list 字段逐条摊平成 comments（保证"用户说的每句都留下"）
 *  - answers ← 原样保留，供事后核对是表单的哪几项
 */
export function formToArtifact(dir, nodeId, opts = {}) {
  const values = formValues(dir, nodeId)
  if (!values) return null
  const def = FORMS[formKey(nodeId)]
  const fields = (def && def.fields) || []
  const labelOf = (id) => (fields.find((f) => f.id === id) || {}).label || id
  const pick = (...ids) => {
    for (const id of ids) {
      const v = values[id]
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
    return ''
  }
  const comments = []
  const raw = values.comments
  if (Array.isArray(raw) && raw.length) {
    for (const c of raw) {
      const s = String(c == null ? '' : c).trim()
      if (s) comments.push({ point: s, severity: 'user', evidence: 'form:' + nodeId })
    }
  }
  if (comments.length === 0) {
    for (const f of fields) {
      const v = values[f.id]
      if (v === null || v === undefined || v === '') continue
      if (Array.isArray(v)) {
        for (const item of v) {
          const s = String(item == null ? '' : item).trim()
          if (s) comments.push({ point: labelOf(f.id) + '：' + s, severity: 'user', evidence: 'form:' + nodeId })
        }
      } else if (typeof v === 'string' && v.trim()) {
        comments.push({ point: labelOf(f.id) + '：' + v.trim(), severity: 'user', evidence: 'form:' + nodeId })
      }
    }
  }
  const shot = pick('shot', 'seen') || String(opts.shot || '').trim()
  return {
    by: pick('by') || '用户（表单）',
    shot,
    at: new Date().toISOString(),
    source: 'form:' + nodeId,
    comments,
    answers: fields.map((f) => ({ id: f.id, label: labelOf(f.id), value: values[f.id] })),
  }
}
