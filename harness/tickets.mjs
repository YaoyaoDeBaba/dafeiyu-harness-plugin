// 票模板：每个节点一张票 —— 只写"这一环做什么 + 不许越想界 + 怎么算交活"
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasForm } from './forms.mjs'
import { BRIEF_FILE, hasBrief } from './brief.mjs'

const j = (...a) => join(...a)
/**
 * U3（2026-11-23）：票面第一行先指向**调研摘要**。
 * 事故成本：执行员每轮把整份 research.json（几十条 findings + 几十条 extracted）读进上下文，
 * 真正干活的预算被挤掉。摘要存在时不删完整文件，只说"先读这个、完整文件按需再查"。
 */
const briefLine = (dir) => (hasBrief(dir)
  ? ['【先读这个】' + j(dir, BRIEF_FILE) + '（调研摘要：finding 只留 id/kind/title/usedFor，已按「用过 + 轮次新近」排好；完整 '
    + j(dir, 'research.json') + ' 仍可查，但别把整份灌进上下文）']
  : [])

/**
 * 复用提示（0.53，用户 2026-11-27 的成本口径）：
 * 「提高缓存命中率」的真正含义是「同一段上下文被反复复用」——同一个角色连做多段、跨轮继续干，
 * 前缀就能命中；每段新开一个子代理 = 它的开头（system + 工具 + 票面）全部重付一遍，一次也命不中。
 * 名册（active-agents.json）是主 Agent 自己写的；有就报给执行员，让它接着用旧的那个。
 */
function reuseNote(dir, role, why) {
  let names = []
  try {
    const a = JSON.parse(readFileSync(join(dir, 'active-agents.json'), 'utf8'))
    names = (Array.isArray(a.agents) ? a.agents : []).map((x) => String((x && x.name) || '')).filter(Boolean)
  } catch { names = [] }
  const head = role === 'research' ? '【同一个调查员连做四段】' : '【同一个执行员跨轮复用】'
  return [
    head + why,
    '能复用就别新开：新开子代理 = 冷启动，前面所有上下文一次也命中不了缓存；复用同一个，后面每张票都命中。',
    '只有两种情况该换人：① 它的上下文已经太长（快转生）② 它上一段明确没干成。',
    ...(names.length ? ['当前名册（active-agents.json）：' + names.join('、') + ' —— 优先接着用其中对应的那个。'] : []),
  ]
}

const doneLine = (dir, id) => [
  // 只有真有表的节点才写这一行（2026-11-20）：以前不管有没有表都写，worker 拿着一个永远
  // 不存在的表干等（2.6 空轮就是这么来的）。
  ...(hasForm(id) ? ['交活前先填表：' + j(dir, 'forms', id + '.json') + '（每项 value 都填上，空着不放行）'] : []),
  '记一笔这一段的花费：node harness/tokens.mjs --run ' + dir + ' --label ' + id,
  '做完：node harness/pipeline.mjs done --run ' + dir + ' --stage ' + id
].join('\\n')

const PHASE1 = {
  '1.2-translate1': (dir, id) => [
    '你是**需求转译者**（主Agent 角色）。只做初轮转译，不定稿、不等调查。',
    '读 ' + j(dir, 'requirement.md') + ' 与 ' + j(dir, 'research.json') + ' 的 extracted[]（参考实测）。',
    '写 ' + j(dir, 'intent.draft1.json') + '：{ restate, openQuestions[], assumed[] }。',
    'openQuestions 就是给后面四段调查（现实→专业→前沿→环境）的线索，写得越具体越好。',
    '不要写 intent.json（那是 1.10），不要动代码。',
    doneLine(dir, id)
  ].join('\n'),
  // ── 串行四段调查（0.52）────────────────────────────────────────────────
  // 每段只干一件事，产物落在 research.json.stages.<key>；下一段的票面第一行就是"你的输入是什么"。
  // 段与段之间由程序闸核（check: researchStage）——交不够就停在原地，下一段不许开工。
  '1.3a-reality': (dir, id) => [
    ...reuseNote(dir, 'research', '现实是这条链的第一段，定的是"要做成什么样"。'),
    '你是**调查员①：现实知识**。只回答一件事：用户嘴里的这个词，现实里长什么样、最好的样板是什么。',
    '读 ' + j(dir, 'requirement.md') + ' 与 ' + j(dir, 'intent.draft1.json') + ' 的 openQuestions。',
    '参考帧在 ' + j(dir, 'refs') + '，已量好的特征在 ' + j(dir, 'research.json') + ' 的 extracted[]。',
    '交活：在 ' + j(dir, 'research.json') + ' 写 stages.reality = { summary, keyPoints[], sources[], corrects[] }。',
    'keyPoints 每条都要能被下一段直接翻成参数或判据（带量级/部位/时序）；翻不成落地形式的别写进来。',
    'corrects 这一段写 []（你是第一段，没人可纠）；sources 至少 1 条（URL 或图片路径）。',
    '同时把有来源的那几条也追加进 research.json 的 findings[]（kind="reference" 或 "knowledge"）——1.6 调研闸按 findings 判。',
    doneLine(dir, id)
  ].join('\n'),
  '1.3b-domain': (dir, id) => [
    ...reuseNote(dir, 'research', '专业段要翻译上一段，同一个脑子最省事。'),
    '你是**调查员②：专业知识**。把上一段的现实描述翻译成这个领域的话：术语、公式、量级。',
    '【你的输入】' + j(dir, 'research.json') + ' 的 stages.reality（上一段交的）——先把它读完再动手。',
    '你的活：把 reality 的每条 keyPoints 变成可量化、可实现的公式或参数（阈值/区间/常数）。',
    '义务：reality 写错的地方写进 stages.domain.corrects[]（哪条错、错在哪、改成什么），别照抄。',
    '查文献与行业口径；带 http(s) 来源的写进 sources，并把这口径落成 findings[]（kind="paper" / "article"，带真实 URL）。',
    'used=true 的 finding 必须写 usedFor（它改了哪条判据/做法），不写会被 1.6 调研闸挡。',
    '交活：stages.domain = { summary, keyPoints[], sources[], corrects[] }（keyPoints 与 sources 别少于 3 / 1）。',
    doneLine(dir, id)
  ].join('\n'),
  '1.3c-frontier': (dir, id) => [
    ...reuseNote(dir, 'research', '前沿段要靠前两段当输入。'),
    '你是**调查员③：前沿技术**。只查一件事：有没有现成算法/库/论文能把前两段的要求直接做出来。',
    '【你的输入】stages.reality 与 stages.domain。给每条要求配一条候选实现路线（关键参数 + 代价：tri/drawcall/耗时）。',
    '义务：前两段不可行或自相矛盾的地方写进 stages.frontier.corrects[]；查不到写进 gaps，不许编 URL。',
    '候选实现写成 findings[]（kind="opensource" / "paper"，带真实 URL）；实现类的还要带 recipe：steps≥2、params≥3（每个带 range/unit/source）、antiPatterns（症状→病因）。',
    '交活：stages.frontier = { summary, keyPoints[], sources[], corrects[] }，finding 必须带真实 http(s) URL。',
    doneLine(dir, id)
  ].join('\n'),
  '1.3d-env': (dir, id) => [
    ...reuseNote(dir, 'research', '环境段要逐条核对前三段落不落得下去。'),
    '你是**调查员④：环境**。只查一件事：这个宿主里已经有什么、还缺什么、预算多少。',
    '【你的输入】前三段的 stages.*。逐条核对它们在现场能不能落地（哪个文件、哪个函数、哪个参数、哪条命令）。',
    '要查：目录与关键文件、既有组件/CLI、历史实现、已知坑、性能预算（drawcall / tri / 帧耗时）。',
    '义务：前三段里跟宿主实际情况对不上的，写进 stages.env.corrects[]（这一条的价钱最高，别省）。',
    '既有组件与坑写成 findings[]（kind="environment"，path 用本地真实路径）——research 档位要求至少 1 条。',
    '交活：stages.env = { summary, keyPoints[], sources[], corrects[] }，sources 用本地真实路径。',
    doneLine(dir, id)
  ].join('\n'),
  '1.3e-advisor': (dir, id) => [
    ...reuseNote(dir, 'research', '顾问段吃的是前四段全部结论，同一个脑子汇总最省事。'),
    '你是**调查员⑤：豆包顾问**。前面四段已经查完了，你这一段的活是**把它们交给豆包，要一份技术实现方案**。',
    '【你的输入】' + j(dir, 'research.json') + ' 的 stages.reality / stages.domain / stages.frontier / stages.env 全部读完。',
    '',
    '**第一步：拼提问**。把四段结论压成一段提问，原样发给豆包（别改它、别美化）：',
    '```',
    '我要做：<用一两句话复述用户想要的东西>',
    '已经查到的现实约束：<reality 的 keyPoints>',
    '行业通用做法：<domain 的 keyPoints>',
    '可参考的标杆作品：<frontier 的 keyPoints>',
    '本机环境与限制：<env 的 keyPoints>',
    '请给一份**完整的技术（编程）实现方案**：分步骤讲清楚先做什么后做什么、每个关键参数取什么值、每段代码大概写什么。',
    '直接给方案正文，不要客套、不要总结、不要问我要不要继续。',
    '```',
    '',
    '**第二步：把它答的原样存下来**。豆包的完整回答写进 stages.advisor.rawText ——',
    '**纯文本、原样、一个字都别删**。这张票的核心规矩就这一条：',
    '**摘要化 = 失败。** 摘要一次就掉一层，下一段施工要靠这份原文。',
    '',
    '**第三步：拆成可执行步骤**。stages.advisor.steps[] 至少 3 条，每条写「改哪个文件/加什么代码/设什么值」，',
    '能照着直接干的粒度，不许写「优化一下效果」这种。',
    '',
    '**第四步：交代你喂了它什么**。stages.advisor.inputsFrom[] 至少 2 条，',
    '写明你引用了前四段的哪几条结论（例："reality#2 光比 3:1"、"env#1 本机无 GPU"）。',
    '漏写等于没读调研，闸不过。',
    '',
    '**交活**：stages.advisor = { summary, keyPoints[], sources[], corrects[], rawText, steps[], inputsFrom[] }。',
    'sources 写豆包（doubao:web）或你实际用的站点。corrects[] 写你发现前四段哪里错了（没有就写 []）。',
    doneLine(dir, id)
  ].join('\n'),
  '1.7-absorb': (dir, id) => [
    '你是**主Agent**。这一轮只做吸收：读 research.json 全部 findings，判断哪几条真的改变了做法。',
    '写 ' + j(dir, 'absorbed.json') + '：{ takeaways:[{from, what, apply}], changedApproach:true|false, note }。',
    '每条 takeaway 必须指到具体 finding（from = url 或 path），apply 写它改了什么。',
    doneLine(dir, id)
  ].join('\n'),
  '1.8-translate2': (dir, id) => [
    '你是**主Agent**。第二轮转译：把 absorbed 的结论并进判据，写 ' + j(dir, 'intent.draft2.json') + '。',
    '这一轮开始写 criteria：每条带 userWords 或 howMeasured；阈值取 research.extracted 的实测区间。',
    '还不定稿，把仍有分歧的点列进 openQuestions。',
    doneLine(dir, id)
  ].join('\n'),
  '1.9-confirm': (dir, id) => [
    '你是**主Agent**。整理需要用户拍板的问题，写 ' + j(dir, 'intent.confirm.json') + '。',
    '格式：{ questions:[{id, question, options[], recommend, why}], autoConfirmed:[{what, why}] }。',
    '能自己拍板的（文档/工艺层面）放 autoConfirmed 并写理由；只有「需要用户偏好」的才进 questions。',
    doneLine(dir, id)
  ].join('\n'),
  '1.10-translate3': (dir, id) => [
    '你是**主Agent**。第三轮转译（定稿）：写 ' + j(dir, 'intent.json') + '，confirmed 改 true。',
    '硬约束：每条可测判据必须有数值 target，且要落在 research.extracted 某个 [min,max] 内；',
    '量不了的显式写 noMetric:true 并写理由（这是诚实，不是逃避）。',
    'criteria 每条带 userWords（用户原话）或 howMeasured（怎么量）。',
    '还要写 mapping[]：每条判据一条 { criterion: 判据id, formula: 这个数怎么算出来的, onScreen: 画面上哪一幕 }。',
    'mapping 是"可落地方案"的证据：缺它、或者对不上 criteria 的 id，这一关不过。',
    doneLine(dir, id)
  ].join('\n')
}

const ROUND = {
  knowledge: (dir, r, id) => [
    '你是**调查员**（补充知识）。这一轮只做一件事：按本轮暴露的缺口做**定向**调研，写 ' + j(dir, 'research.supplement-r' + r + '.json') + '。',
    '缺口来源：' + j(dir, 'decide.json') + ' 的 nextRoundOrders（每条就是你要查的方向）。',
    '格式：{ round, targets:[缺口id或描述], findings:[{title,url,kind,what,how,usedFor}], gaps:[] }。',
    '硬约束：至少 1 条带真实 URL；查不到写进 gaps，不许编；不许改代码与上游文件。',
    doneLine(dir, id)
  ].join('\n'),
  absorb: (dir, r, id) => [
    '你是**主Agent**。只做一件事：把补充调研转成**下一轮需求**，写 ' + j(dir, 'nextRoundBrief.json') + '。',
    '读 ' + j(dir, 'research.supplement-r' + r + '.json') + ' 与 ' + j(dir, 'decide.json') + '。',
    '格式：{ round, goal, absorbed:[{from,what,apply}], criteriaDelta:{add:[],modify:[],drop:[]}, orders:[{id,task,done_when}], notDoing:[], budgetNote }。',
    '会填 ' + j(dir, 'forms', id + '.json') + ' 的表（5 项必填）。',
    doneLine(dir, id)
  ].join('\n'),
  plan: (dir, r, id) => [
    '你是**主Agent**。第 ' + r + ' 轮开工前：列工单 + 配执行员，写 ' + j(dir, 'plan.json') + '。',
    '读 requirement.md / research.json / intent.json' + (r > 1 ? '、上一轮 rounds/' + String(r - 1).padStart(2, '0') + '.json、decide.json 与 **nextRoundBrief.json**（下一轮需求就写在里面）' : '') + '。',
    '格式：{ round, orders:[{id, task, done_when}], executor:{model, why, reuse?} }。',
    'executor.reuse 写上一轮那个执行员的名字（沿用就填；换人才留空并写 why）——跨轮复用同一上下文才命中缓存。',
    'executor.model 写你打算用来干这一轮的具体模型名。',
    '⚠ 先扫活性再列 variables：node harness/liveness.mjs --run ' + dir + ' --probe probe.json（死参数不许进 variables）。',
    doneLine(dir, id)
  ].join('\n'),
  // S3：票面字段化、去掉散文——契约与停止条件已经在上面的「执行员卡片」里，这里只写"做什么"
  exec: (dir, r, id) => [
    ...reuseNote(dir, 'exec', '这一轮的票只是上一轮的下一张，别为每一轮开一个新执行者。'),
    '你是**执行者**。第 ' + r + ' 轮：按 ' + j(dir, 'split.json') + ' 的窄票干活（没有就用 ' + j(dir, 'plan.json') + ' 的工单），结果写 ' + j(dir, 'rounds', String(r).padStart(2, '0') + '.json') + '。',
    '有 split.json 时：**每张窄票一份结果** → tasks:[{ id, variants[], abShots[], acceptEvidence[], changes[] }]；id 必须对上。',
    '交活前补快照：' + j(dir, 'rounds', 'r' + r, 'snapshot') + '/{code/, scene-params.json, params.md}（缺了只留痕不拦）。',
    doneLine(dir, id)
  ].join('\n'),
  verify: (dir, r, id) => [
    '你是**主Agent**。第 ' + r + ' 轮验收：只判两件事 —— 能跑吗、能看吗，写 ' + j(dir, 'verify.json') + '。',
    '能跑 = 编译/加载通过、没有报错；能看 = 有截图或可运行入口。',
    '不合格就写 false 并写原因，别和稀泥。',
    doneLine(dir, id)
  ].join('\n'),
  critique: (dir, r, id) => [
    '你是**观察员**。第 ' + r + ' 轮评审：对着 intent.json 的 criteria 逐条判，写 ' + j(dir, 'review.json') + '。',
    '硬约束：不许改代码与上游文件；必须给 vsCriteria:[{id,pass,evidence}]、verdict、vsRef（跟参考比差在哪）。',
    '不合格就写不合格。',
    doneLine(dir, id)
  ].join('\n'),
  split: (dir, r, id) => [
    '你是**主Agent**。第 ' + r + ' 轮开工前：把 plan.json 的工单拆成**窄票**，写 ' + j(dir, 'split.json') + '。',
    '每张窄票只带它自己的上下文：{ tasks:[{ id, goal, files[], refs[], accept:[{id,target,dir}], contextBudget:{docs,images} }] }。',
    '硬要求：至少 2 张；每张的 files 互不相交（冲突面小才拆得动）；每条 accept 必须带 dir（lower/upper/two-sided）。',
    '**不许**在窄票里写「怎么做」的教程——那是执行员自己的事；窄票只写「做什么 + 怎么算做完」。',
    '会填 ' + j(dir, 'forms', id + '.json') + ' 的表（若存在）。',
    doneLine(dir, id)
  ].join('\n'),
  merge: (dir, r, id) => [
    '你是**合并员**。第 ' + r + ' 轮：拿各张窄票的产物与验收表选优，写 ' + j(dir, 'merge.json') + '。',
    '只看 rounds/' + String(r).padStart(2, '0') + '.json 的 tasks[] 与 verify.json 的实测，**不要读任何一方的代码**（会被各自的实现细节带跑）。',
    '格式：{ chosen, why, evidence[] }；why 要说清「为什么是它，不是别的」。',
    doneLine(dir, id)
  ].join('\n'),
  mergeReviews: (dir, r, id) => [
    '你是**主Agent**。把观察员的评审（review.json）与用户的意见（user-review.json）合并，写 ' + j(dir, 'review.merged.json') + '。',
    '格式：{ fromCritic:[{id,pass,evidence}], fromUser:[{point,severity,impact}], conflicts:[{about, critic, user, resolved, why}],',
    '        nextRoundOrders:[{id, task, done_when}] }。',
    '硬约束：冲突不许和稀泥——要么按用户、要么按观察员，必须写理由；nextRoundOrders 就是下一轮的工单来源。',
    '会填 ' + j(dir, 'forms', id + '.json') + ' 的表。',
    doneLine(dir, id)
  ].join('\n'),
  decide: (dir, r, id) => [
    '你是**主Agent**。第 ' + r + ' 轮结束：判断要不要再来一轮，写 ' + j(dir, 'decide.json') + '。',
    '依据三样：判据还差几条（review.json）、预算还剩几轮（budget.json）、改动是否还在收敛（前几轮 round 的 metrics）。',
    '格式：{ round, action:"next"|"stop", why }。',
    doneLine(dir, id)
  ].join('\n')
}

const USER_REVIEW = (dir, r, id) => [
  '【这一步不是给 agent 的，是给用户的】',
  '把本轮产物交给用户看（截图/可运行入口），收集他的评审意见，写进 ' + j(dir, 'user-review.json') + '：',
  '{ by: "用户", shot: "他看的是哪张图", comments: [{ point, evidence, severity }], verdict: "合格|不合格|部分合格" }',
  '注意：用户说"没意见"也要写一条 comment 说明，不能留空。',
  '写完后：node harness/pipeline.mjs done --run ' + dir + ' --stage ' + id
].join('\n')

/** 票面正文（不含"先读摘要"那一行）；模板按节点 id 分发。 */
function ticketBody(dir, node) {
  const um = String(node.id).match(/^2\.4b-userreview-r(\d+)$/)
  if (um) return USER_REVIEW(dir, um[1], node.id)
  const id = String(node.id)
  if (PHASE1[id]) return PHASE1[id](dir, id)
  const km = id.match(/^2\.6-knowledge-r(\d+)$/)
  if (km) return ROUND.knowledge(dir, km[1], id)
  const am = id.match(/^2\.7-absorb-r(\d+)$/)
  if (am) return ROUND.absorb(dir, am[1], id)
  // 2.2a-split-r1 / 2.4m-merge-r1 这类带字母后缀的 id 也要命中（2026-11-18 修：此前落进「没有票模板」兜底）
  const m = id.match(/^2\.(\d+)([a-z]?)-(\w+)-r(\d+)$/)
  if (m && ROUND[m[3]]) return ROUND[m[3]](dir, m[4], id)
  if (id === '3.1-summarize') {
    return [
      '你是**主Agent**。写对用户的总结：' + j(dir, 'summary.json') + ' = { text, whatChanged, gaps[], next[] }。',
      '要人话，能直接给用户看；写清做到哪、差哪、下一步建议。',
      doneLine(dir, id)
    ].join('\n')
  }
  return '（这个节点没有票模板：' + id + '）'
}

/**
 * 一张票 = 调研摘要指引（存在时） + 节点正文。
 * 摘要只在盘上存在时才出现：老 run 没有 brief 的，票面与以前逐字一致。
 */
export function ticketFor(dir, node) {
  const head = briefLine(dir)
  const body = ticketBody(dir, node)
  return head.length ? head.join('\n') + '\n' + body : body
}
