/**
 * 双顾问（2026-12-17）：豆包顾问 + Gemini 顾问并行，互不看见对方结果，最后两路收拢合并。
 *
 * 判据钉三件事：① 两路 prompt 只由前四段拼成（不含任何一路顾问的结果）；
 * ② 两路产物分开落盘（stages.advisor / stages.advisorGemini），最后合流到 stages.advisorMerged；
 * ③ 前四段不齐/缺端口不开工。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isAdvisorSideComplete, isAdvisorMergedComplete, mergeAdvisorResults } from '../harness/advisor-merge.mjs'

const HERE = fileURLToPath(new URL('..', import.meta.url))
const ADVISOR = join(HERE, 'harness', 'advisor.mjs')
const DUAL = join(HERE, 'harness', 'advisor-dual.mjs')

function side(site, label, rawText) {
  return {
    summary: label + '（' + site + '）给出的技术实现方案',
    keyPoints: ['a', 'b', 'c'],
    sources: [site + ':web'],
    corrects: [],
    rawText,
    steps: ['第一步改文件 A', '第二步加参数 B', '第三步跑验证 C'],
    inputsFrom: ['reality#2条', 'domain#2条', 'frontier#2条', 'env#2条'],
    prompt: 'p',
    site,
    elapsedMs: 1000,
    truncated: false,
    fetchedAt: '2026-12-17T00:00:00.000Z',
  }
}

const FULL = {
  reality: { summary: 's', keyPoints: ['消光系数 0.02/m', '能见度 100m'], sources: ['a'], corrects: [] },
  domain: { summary: 's', keyPoints: ['屏幕空间体积雾', '深度纹理积分'], sources: ['b'], corrects: [] },
  frontier: { summary: 's', keyPoints: ['FogExp2 无体积感'], sources: ['c'], corrects: [] },
  env: { summary: 's', keyPoints: ['本机无独显'], sources: ['d'], corrects: [] },
}

function makeRun(extraStages) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-adv2-'))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ stages: { ...FULL, ...(extraStages || {}) } }), 'utf8')
  writeFileSync(join(dir, 'requirement.md'), '做一片浓雾场景', 'utf8')
  return dir
}

test('合流：两路原文一字不改分节保留，步骤按来源打标，branches 原样分路存着', () => {
  const rawD = '豆包给的方案正文'.repeat(40)
  const rawG = 'Gemini 给的方案正文'.repeat(40)
  const d = side('doubao', '豆包', rawD)
  const g = side('gemini', 'Gemini', rawG)
  assert.equal(isAdvisorSideComplete(d), true)
  assert.equal(isAdvisorSideComplete(g), true)
  assert.equal(isAdvisorSideComplete({ rawText: rawD, steps: ['只有一步'], inputsFrom: ['x', 'y'] }), false, '步骤不足 3 条不算交齐')
  const m = mergeAdvisorResults(d, g)
  assert.equal(isAdvisorMergedComplete(m), true)
  assert.ok(m.rawText.includes(rawD), '豆包原文要原样在合流 rawText 里')
  assert.ok(m.rawText.includes(rawG), 'Gemini 原文要原样在合流 rawText 里')
  assert.equal(m.steps.length, 6, '两路各 3 步 → 合流 6 步')
  assert.ok(m.steps.every((s) => s.startsWith('【豆包】') || s.startsWith('【Gemini】')), '步骤要带来源标签')
  assert.deepEqual(m.sources, ['doubao:web', 'gemini:web'])
  assert.ok(m.keyPoints.length >= 3)
  assert.equal(m.branches.doubao.rawText, rawD)
  assert.equal(m.branches.gemini.rawText, rawG)
  assert.match(m.summary, /两路顾问方案合并/)
})

test('互不看见：豆包与 Gemini 的 prompt 都只由前四段拼成，不含任何顾问结果', () => {
  const d = side('doubao', '豆包', '【豆包旧结果标记-绝对不许出现】'.repeat(30))
  const g = side('gemini', 'Gemini', '【Gemini旧结果标记-绝对不许出现】'.repeat(30))
  const dir = makeRun({ advisor: d, advisorGemini: g })
  const pD = String(execFileSync(process.execPath, [ADVISOR, '--run', dir, '--site', 'doubao', '--dry'], { encoding: 'utf8', stdio: 'pipe' }))
  const pG = String(execFileSync(process.execPath, [ADVISOR, '--run', dir, '--site', 'gemini', '--dry'], { encoding: 'utf8', stdio: 'pipe' }))
  assert.equal(pD, pG, '两路收到的是同一份由前四段拼成的固定提示词')
  for (const p of [pD, pG]) {
    assert.ok(p.includes('消光系数 0.02/m') && p.includes('屏幕空间体积雾') && p.includes('FogExp2 无体积感') && p.includes('本机无独显'), '前四段都要在')
    assert.ok(!p.includes('豆包旧结果标记'), '豆包 prompt 不许含顾问结果（自己的也不行）')
    assert.ok(!p.includes('Gemini旧结果标记'), '豆包/ Gemini prompt 不许含对方的顾问结果')
  }
})

test('双顾问 orchestrator：前四段不齐不开工（exit 2）；缺端口 exit 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-adv2-miss-'))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ stages: { reality: FULL.reality } }), 'utf8')
  writeFileSync(join(dir, 'requirement.md'), '做一片浓雾场景', 'utf8')
  let code = 0
  let out = ''
  try { out = String(execFileSync(process.execPath, [DUAL, '--run', dir], { encoding: 'utf8', stdio: 'pipe' })) } catch (e) { code = e.status; out = String(e.stderr || '') }
  assert.equal(code, 2, '缺段必须 exit 2')
  assert.match(out, /前四段没查全/)

  const full = makeRun({})
  let code2 = 0
  try { execFileSync(process.execPath, [DUAL, '--run', full], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, DSH_WEB_PORT: '' } }) } catch (e) { code2 = e.status }
  assert.equal(code2, 1, '缺端口必须 exit 1')
})

test('接线静态判据：advisorRan 走 advisor-dual；闸核 Gemini 与合流产物；transform 摆两路原文', () => {
  const pipe = readFileSync(join(HERE, 'harness', 'pipeline.mjs'), 'utf8')
  const prog = readFileSync(join(HERE, 'harness', 'program.mjs'), 'utf8')
  assert.match(pipe, /advisor-dual\.mjs/, '顾问段要并发跑两路（advisor-dual）')
  assert.match(pipe, /stages\.advisorGemini/, '契约要校验 Gemini 顾问产物')
  assert.match(pipe, /stages\.advisorMerged/, '契约要校验两路合流产物')
  assert.match(prog, /豆包顾问方案原文/, 'transforms 要摆豆包原文')
  assert.match(prog, /Gemini顾问方案原文/, 'transforms 要摆 Gemini 原文')
})
