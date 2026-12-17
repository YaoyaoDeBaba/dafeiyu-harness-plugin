// harness/advisor-merge.mjs —— 两路顾问（豆包 / Gemini）的完整性判据 + 收拢合并（纯函数、零依赖）。
//
// 2026-12-17 用户要求：Gemini 顾问与豆包顾问并行，互不看见对方结果，最后两路收拢合并。
// 两路各自只把「前四段（reality/domain/frontier/env）」当输入；合并只发生在这里写出的 advisorMerged。

/** 两路顾问的清单（站点 → research.json.stages 里的 key）。 */
export const ADVISOR_SIDES = [
  { site: 'doubao', key: 'advisor', label: '豆包' },
  { site: 'gemini', key: 'advisorGemini', label: 'Gemini' },
]

/** 一路顾问算不算交齐：rawText 有原文 + steps ≥ 3 + inputsFrom ≥ 2（与 advisor 段的闸同源）。 */
export function isAdvisorSideComplete(st) {
  if (!st || typeof st !== 'object') return false
  const raw = typeof st.rawText === 'string' ? st.rawText.trim() : ''
  const steps = Array.isArray(st.steps) ? st.steps.filter((x) => String(x || '').trim()) : []
  const from = Array.isArray(st.inputsFrom) ? st.inputsFrom.filter((x) => String(x || '').trim()) : []
  return raw !== '' && steps.length >= 3 && from.length >= 2
}

/** 合流结果算不算完整：rawText 双路原文都在 + 分支两路都在 + steps ≥ 3。 */
export function isAdvisorMergedComplete(st) {
  if (!st || typeof st !== 'object') return false
  const raw = typeof st.rawText === 'string' ? st.rawText.trim() : ''
  const steps = Array.isArray(st.steps) ? st.steps.filter((x) => String(x || '').trim()) : []
  const b = st.branches
  if (raw === '' || steps.length < 3 || !b || typeof b !== 'object') return false
  const hasRaw = (side) => !!side && typeof side.rawText === 'string' && side.rawText.trim() !== ''
  return hasRaw(b.doubao) && hasRaw(b.gemini)
}

/** 两路收拢合并成 stages.advisorMerged：两边原文一字不改分节保留，步骤按来源打标，分路原样留 branches。 */
export function mergeAdvisorResults(doubao, gemini) {
  const sideOf = (site, label, r) => ({
    site,
    label,
    summary: String((r && r.summary) || ''),
    rawText: String((r && r.rawText) || ''),
    steps: Array.isArray(r && r.steps) ? r.steps.map((x) => String(x)) : [],
    inputsFrom: Array.isArray(r && r.inputsFrom) ? r.inputsFrom.map((x) => String(x)) : [],
    elapsedMs: (r && r.elapsedMs) ?? null,
    truncated: !!(r && r.truncated === true),
    fetchedAt: (r && r.fetchedAt) || '',
  })
  const d = sideOf('doubao', '豆包', doubao)
  const g = sideOf('gemini', 'Gemini', gemini)
  const rawD = d.rawText.trim()
  const rawG = g.rawText.trim()
  const tagged = (label, steps) => steps.map((s) => '【' + label + '】' + s.trim()).filter((s) => s.length > 4)
  const steps = [...tagged('豆包', d.steps), ...tagged('Gemini', g.steps)]
  const inputsFrom = []
  for (const x of [...d.inputsFrom, ...g.inputsFrom]) {
    if (x && !inputsFrom.includes(x)) inputsFrom.push(x)
  }
  return {
    summary: '两路顾问方案合并：豆包 ' + rawD.length + ' 字/' + d.steps.length + ' 步 + Gemini ' + rawG.length + ' 字/' + g.steps.length + ' 步',
    keyPoints: steps.slice(0, 24),
    sources: ['doubao:web', 'gemini:web'],
    corrects: [],
    rawText: '【豆包顾问｜doubao】\n' + rawD + '\n\n【Gemini 顾问｜gemini】\n' + rawG,
    steps,
    branches: { doubao: d, gemini: g },
    inputsFrom,
    mergedAt: new Date().toISOString(),
  }
}
