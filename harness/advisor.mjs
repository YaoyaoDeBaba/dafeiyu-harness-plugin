#!/usr/bin/env node
// harness/advisor.mjs —— 第五段调查：把前四段结论交给外部顾问（豆包 / Gemini），要一份技术实现方案。
// 2026-12-17：支持 --site gemini（写 stages.advisorGemini）与 --out <文件>（不碰 research.json，
// 给 advisor-dual.mjs 并发跑两路用；两路 prompt 只由前四段拼成，互不看见对方的结果）。
//
// 为什么由**程序**来调，而不是让主 Agent 自己调（2026-12-16 用户拍板方案 B）：
//   1. 用户实测：DS 不会像人一样调提示词，问一次拿回什么算什么。
//   2. 用户实测：DS 对非人类指令服从性低，容易擅自阉割缩水。
//   所以提问模板写死在本文件里，主 Agent 只负责把前四段结论喂进来，
//   豆包的原话由程序**原样**写进 research.json.stages.advisor.rawText。
//
// 用法：
//   node harness/advisor.mjs --run <run目录> [--site doubao|gemini] [--stage advisor|advisorGemini] [--out 结果文件] [--timeout 180000] [--dry]
//
// 退出码：0 成功 / 2 前四段没查全 / 3 豆包调用失败 / 1 自身错误

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

function argOf(argv, name, dflt) {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt
}
const has = (argv, name) => argv.includes('--' + name)

/** 前四段的固定顺序：前一段的结论是后一段的输入。 */
const STAGES = ['reality', 'domain', 'frontier', 'env']
const STAGE_LABEL = {
  reality: '已经查到的现实约束',
  domain: '行业通用做法',
  frontier: '可参考的标杆作品',
  env: '本机环境与限制',
}

/**
 * 拼提问。**这段文本就是发出去的原文**，不许下游改动一个标点 ——
 * 用户要的是「提示词写死在流程里」，不是「每轮让模型现场编一个」。
 */
function buildPrompt(requirement, stages) {
  const lines = []
  lines.push('我要做：')
  lines.push(requirement.trim() || '（需求原文缺失，请按下述约束给通用方案）')
  lines.push('')
  for (const key of STAGES) {
    const st = stages[key]
    if (!st) continue
    const pts = Array.isArray(st.keyPoints) ? st.keyPoints.filter((x) => String(x || '').trim()) : []
    if (pts.length === 0) continue
    lines.push(STAGE_LABEL[key] + '：')
    for (const p of pts) lines.push('- ' + String(p).trim())
    lines.push('')
  }
  lines.push('请给一份**完整的技术（编程）实现方案**：')
  lines.push('1. 先讲整体思路，几句话说清要怎么做；')
  lines.push('2. 再分步骤讲，每一步写清楚：改哪个文件 / 用什么库 / 关键参数取什么值；')
  lines.push('3. 关键代码给出大致结构（不用完整可运行，但要能照着写）。')
  lines.push('')
  lines.push('直接给方案正文，不要客套、不要总结、不要问我要不要继续。')
  return lines.join('\n')
}

/** 前四段齐不齐 —— 不齐就别浪费豆包一次调用。 */
function checkUpstream(stages) {
  const missing = []
  for (const key of STAGES) {
    const st = stages[key]
    if (!st) { missing.push(key + '（没交）'); continue }
    const pts = Array.isArray(st.keyPoints) ? st.keyPoints.filter((x) => String(x || '').trim()) : []
    if (pts.length === 0) missing.push(key + '（keyPoints 为空）')
  }
  return missing
}

/**
 * 把 steps 从顾问的方案里抽出来。
 *
 * 2026-12-17 扩（v4 现场）：Gemini 有时整篇用「短标签：正文」的段落列行动项（一个编号都没有），
 * 旧的「只认 1./一、/第X步」提取只抽到 2 个章节标题 → 闸 steps≥3 误杀。现在三档：
 *   A 编号式：`1. …` `一、…` `第一步：…` `步骤2：…`（含 markdown 前缀 # / ** / -）——抽到 ≥3 条就只认它；
 *   B 短标签式：`锁定文件改动边界：继续保持…`（标签 2~24 字、不含标点/点号；正文 ≥12 字），少于 3 条时补用；
 *   C 段落兜底：A+B 仍不足 3 条时，取正文段落（≥20 字、非表格行）补够。
 * 细节小节标签（改哪个文件 / 用什么库 / 关键参数…）不当步骤；表格行与图片 caption 行不做 B 档。
 */
export function extractSteps(text) {
  const lines = String(text || '').split(/\r?\n/).map((raw) => raw.trim()).filter(Boolean)
  const numbered = []
  const labeled = []
  const DETAIL_LABEL = /^(?:改哪(?:个|些)文件|用什么(?:库|工具)|关键参数|参数|注意|备注|代价|风险|验证|怎么改|为什么|说明|格式|示例)$/
  for (const line of lines) {
    // 去掉 markdown 前缀（# / ** / - / >）再识别编号：Gemini 习惯用「第一步：…」或「1. …」
    const cleaned = line.replace(/^[\s#>*\-]+/, '').replace(/\*\*/g, '').trim()
    const m = cleaned.match(/^(?:\d{1,2}[.、)）]|[（(]\d{1,2}[)）]|第[一二三四五六七八九十0-9]{1,3}步\s*[:：、.．]?|[一二三四五六七八九十]{1,2}[、.)）]|步骤\s*\d+\s*[:：]?)\s*(.+)$/)
    if (m) {
      const body = m[1].trim()
      if (body.length >= 8) numbered.push(body)
      continue
    }
    if (/\t/.test(line)) continue                       // 表格行不是步骤
    const lm = cleaned.match(/^([^：:，。；;！？!?,.、]{2,24})[：:]\s*(.+)$/)
    if (!lm) continue
    const label = lm[1].trim()
    const body = lm[2].trim()
    if (label === '' || DETAIL_LABEL.test(label)) continue
    if (/来源|参考图|图片|版权|作者/.test(label)) continue    // 图片说明/caption 行（「…参考. 来源：…」）
    if (body.length < 12) continue
    labeled.push(label + '：' + body)
  }
  if (numbered.length >= 3) return numbered
  const out = [...numbered]
  const seen = new Set(out)
  for (const s of labeled) { if (!seen.has(s)) { seen.add(s); out.push(s) } }
  if (out.length >= 3) return out
  // C 档：段落兜底（正文段落 ≥20 字、非表格行），补到至少 3 条 —— 内容完整就不该被版式误杀
  const paras = String(text || '').split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter((p) => p.length >= 20 && !/\t/.test(p))
  for (const p of paras) { if (out.length >= 3) break; if (!seen.has(p)) { seen.add(p); out.push(p) } }
  return out
}

async function main() {
  const argv = process.argv.slice(2)
  const runDir = argOf(argv, 'run', '')
  if (!runDir) { console.error('缺 --run <run目录>'); process.exit(1) }
  const dir = resolve(runDir)
  const researchPath = join(dir, 'research.json')
  if (!existsSync(researchPath)) { console.error('缺 ' + researchPath); process.exit(1) }
  const research = JSON.parse(readFileSync(researchPath, 'utf8'))
  const stages = research.stages && typeof research.stages === 'object' ? research.stages : {}

  const missing = checkUpstream(stages)
  if (missing.length > 0) {
    console.error('前四段没查全，顾问段不开工：' + missing.join('；'))
    process.exit(2)
  }

  // 需求原文：优先 requirement.md，其次 research.restate
  let requirement = ''
  const reqPath = join(dir, 'requirement.md')
  if (existsSync(reqPath)) requirement = readFileSync(reqPath, 'utf8')
  else if (typeof research.restate === 'string') requirement = research.restate

  const prompt = buildPrompt(requirement, stages)
  const site = argOf(argv, 'site', 'doubao')
  const siteLabel = site === 'gemini' ? 'Gemini' : '豆包'
  const defaultStage = site === 'gemini' ? 'advisorGemini' : 'advisor'
  const stageKey = argOf(argv, 'stage', defaultStage)
  // --out：并发跑两路时写独立结果文件，不碰 research.json（避免两路同时写同一个文件互相覆盖）
  const outFile = argOf(argv, 'out', '')
  const timeoutMs = Number(argOf(argv, 'timeout', '180000'))

  // --dry：只把 prompt 打出来，不真的调（排障/看模板用）
  if (has(argv, 'dry')) {
    console.log(prompt)
    process.exit(0)
  }

  // 调本机 DSH 那条路由（豆包 / Gemini 跑在插件那边，selfloop 够不着浏览器）
  const port = argOf(argv, 'port', process.env.DSH_WEB_PORT || '')
  if (!port) {
    console.error('缺 --port <DSH Web 端口>（或设 DSH_WEB_PORT）—— 顾问段要调本机的 /websearch/web/ask')
    process.exit(1)
  }
  const url = 'http://127.0.0.1:' + port + '/api/dsh-remote-dafeiyu/websearch/web/ask'
  const controller = new AbortController()
  const killer = setTimeout(() => controller.abort(), timeoutMs + 30_000)
  let answer
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, site, timeoutMs }),
      signal: controller.signal,
    })
    const body = await res.json()
    if (!body || body.ok !== true || typeof body.text !== 'string') {
      console.error(siteLabel + '调用失败：' + String((body && body.error) || res.status).slice(0, 400))
      process.exit(3)
    }
    answer = body
  } catch (e) {
    console.error(siteLabel + '调用异常：' + String((e && e.message) || e).slice(0, 300))
    process.exit(3)
  } finally {
    clearTimeout(killer)
  }

  const rawText = String(answer.text || '')
  const steps = extractSteps(rawText)
  if (rawText.trim().length < 300) {
    console.error(siteLabel + '回来的太短（' + rawText.length + ' 字），不像一份完整方案；原样存了，但闸会拦')
  }

  // 原样落盘：rawText 一个字都不改
  const result = {
    summary: siteLabel + '（' + site + '）给出的技术实现方案，共 ' + rawText.length + ' 字，抽出 ' + steps.length + ' 步',
    keyPoints: steps.slice(0, 12),
    sources: [site + ':web'],
    corrects: [],
    rawText,
    steps,
    // 只记前四段（现实/专业/前沿/环境）——顾问之间互不看见对方的结果
    inputsFrom: STAGES.map((k) => k + '#' + (Array.isArray(stages[k].keyPoints) ? stages[k].keyPoints.length : 0) + '条'),
    prompt,
    site,
    elapsedMs: answer.elapsedMs,
    truncated: answer.truncated === true,
    fetchedAt: new Date().toISOString(),
  }
  if (outFile !== '') {
    writeFileSync(outFile, JSON.stringify(result, null, 2), 'utf8')
    console.log(siteLabel + '顾问段已完成：' + rawText.length + ' 字 / ' + steps.length + ' 步 → ' + outFile)
  } else {
    stages[stageKey] = result
    research.stages = stages
    writeFileSync(researchPath, JSON.stringify(research, null, 2), 'utf8')
    console.log(siteLabel + '顾问段已完成：' + rawText.length + ' 字 / ' + steps.length + ' 步 → ' + researchPath)
  }
  if (answer.truncated === true) console.log('注意：' + siteLabel + '回答被截断了（timeout 到了）；要完整方案就把 --timeout 调大')
}

/** 被 import（判据要测 extractSteps）时不许跑入口；只有直接当脚本跑才执行。 */
function isMainModule() {
  try {
    if (!process.argv[1]) return false
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (isMainModule()) {
  main().catch((e) => {
    console.error('[advisor] ' + ((e && e.message) || String(e)))
    process.exit(1)
  })
}
