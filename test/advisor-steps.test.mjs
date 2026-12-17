/**
 * 2026-12-17 现场（sl-blizzard-v4）：Gemini 顾问回了一份 1405 字完整方案，行动项写成「短标签：正文」段落
 * （锁定文件改动边界：… / 收紧晶翼与壳体比例：…），旧 extractSteps 只抽到 2 个章节标题 → steps<3 → 顾问闸误杀。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractSteps } from '../harness/advisor.mjs'

const HERE = fileURLToPath(new URL('..', import.meta.url))
const ADVISOR = join(HERE, 'harness', 'advisor.mjs')

const V4_LIKE = [
  '1. v4 现状诊断与核心结论',
  '',
  '截至当前快照，核心文件字节级未改，probe 19/19 PASS。',
  '',
  '维度\tref-5 目标特征\tv3 问题',
  '整体轮廓\t细长光菱\t宽大软羽翼',
  '',
  '棱面晶体与星芒高光参考. 来源：klyaksun / Getty Images',
  '2. 对齐 ref-5 的 v4 收口与验证清单',
  '',
  '锁定文件改动边界：继续保持 01_base.js、02_scene.js 等基础文件不变，只围绕 blender/make_dart.py 与 src/04_ice.js 迭代。',
  '收紧晶翼与壳体比例：将晶翼收敛为 2 片极窄硬边后掠晶刃，外突半径不超过壳体最大半径的 1.25~1.35 倍。',
  '前移并收窄白热芯：将亮核范围控制在偏前段（约 t ∈ [0.52, 0.955]），让中心轴线形成锐利白热光菱。',
  '锐化尾焰衰减与星点点缀：提高尾束宽度衰减指数（如 1.8~2.2），并在尾区搭配少量小型四角星点。',
  '双轨验收（指标 + 局部目视）：probe 全绿只是底线，必须结合画面统计与局部放大图做人工签认。',
  '',
  '3. 下一步建议',
  '',
  '当前 v4 已有完整产物与截图集合，可以先看局部放大图做针对性调整。',
].join('\n')

test('extractSteps：Gemini 的「短标签：正文」行动项要能抽出来（v4 现场不许再只剩 2 个章节标题）', () => {
  const steps = extractSteps(V4_LIKE)
  assert.ok(steps.length >= 3, '至少 3 条步骤：' + JSON.stringify(steps))
  assert.ok(steps.some((s) => s.startsWith('锁定文件改动边界：')), '要抓到「锁定文件改动边界：…」')
  assert.ok(steps.some((s) => s.startsWith('收紧晶翼与壳体比例：')), '要抓到「收紧晶翼与壳体比例：…」')
  assert.ok(!steps.some((s) => s.includes('来源') && s.includes('Getty')), '图片 caption 行不能当步骤')
  assert.ok(!steps.some((s) => /\t/.test(s)), '表格行不能当步骤')
})

test('extractSteps：编号式够 3 条时只认编号式（不把细节小节混进来）；不足时才用标签/段落兜底', () => {
  const numbered = '1. 改 blender/make_dart.py 重生成网格\n2. 修改 src/04_ice.js 的材质与尾束\n3. 改完跑 tools/probe.mjs 核对判据\n改哪个文件：index.html\n用什么库：原生 DOM'
  const a = extractSteps(numbered)
  assert.equal(a.length, 3, JSON.stringify(a))
  assert.ok(a.every((s) => !s.startsWith('改哪个文件')), '细节小节（改哪个文件/用什么库）不算步骤')
  // 只有 1 条编号 + 两个大段落（无标签） → 段落兜底补到 3 条
  const prose = '1. 总体思路\n\n第一步先把整个页面放进单个本地 HTML 文件里，用原生 input 与 button 搭出界面并把脚本内联在同一文件。\n\n第二步点击按钮时读取输入框的值而不写回，用 Array.from 按码点安全反转后再写进输出节点。'
  const b = extractSteps(prose)
  assert.ok(b.length >= 3, '段落兜底要补够 3 条：' + JSON.stringify(b))
})

test('advisor.mjs --dry 还是只打提示词（extractSteps 改成 export 不破坏入口）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-extract-'))
  const seg = (k) => ({ summary: k, keyPoints: ['a', 'b'], sources: ['s'], corrects: [] })
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ stages: { reality: seg('r'), domain: seg('d'), frontier: seg('f'), env: seg('e') } }))
  writeFileSync(join(dir, 'requirement.md'), '做一片浓雾场景', 'utf8')
  const out = String(execFileSync(process.execPath, [ADVISOR, '--run', dir, '--dry'], { encoding: 'utf8', stdio: 'pipe' }))
  assert.match(out, /^我要做：/)
})
