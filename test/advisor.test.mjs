/**
 * 顾问段的调用器（2026-12-16 方案 B：由程序调豆包，不让主 Agent 自己调）。
 *
 * 为什么钉这三条：用户实测 DS 不会调提示词、服从性也低。
 * 所以①提示词必须是程序里写死的常量，②前四段不齐不许浪费一次调用，③回来必须原样落盘。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('..', import.meta.url))
const ADVISOR = join(HERE, 'harness', 'advisor.mjs')

function makeRun(stages) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-adv-'))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ stages }), 'utf8')
  writeFileSync(join(dir, 'requirement.md'), '做一片浓雾场景', 'utf8')
  return dir
}
const FULL = {
  reality: { summary: 's', keyPoints: ['消光系数 0.02/m', '能见度 100m'], sources: ['a'], corrects: [] },
  domain: { summary: 's', keyPoints: ['屏幕空间体积雾', '深度纹理积分'], sources: ['b'], corrects: [] },
  frontier: { summary: 's', keyPoints: ['FogExp2 无体积感'], sources: ['c'], corrects: [] },
  env: { summary: 's', keyPoints: ['本机无独显'], sources: ['d'], corrects: [] },
}

test('顾问段：前四段不齐就不开工（不浪费一次豆包调用）', () => {
  const dir = makeRun({ reality: FULL.reality })
  let code = 0
  let out = ''
  try {
    out = String(execFileSync(process.execPath, [ADVISOR, '--run', dir, '--dry'], { encoding: 'utf8', stdio: 'pipe' }))
  } catch (e) {
    code = e.status
    out = String(e.stderr || '')
  }
  assert.equal(code, 2, '缺段必须 exit 2')
  assert.match(out, /前四段没查全/)
  assert.match(out, /domain（没交）/)
})

test('顾问段：提示词是程序里拼的，四段结论按固定顺序进模板', () => {
  const dir = makeRun(FULL)
  const out = String(execFileSync(process.execPath, [ADVISOR, '--run', dir, '--dry'], { encoding: 'utf8', stdio: 'pipe' }))
  assert.match(out, /^我要做：/)
  assert.match(out, /已经查到的现实约束：/)
  assert.match(out, /行业通用做法：/)
  assert.match(out, /可参考的标杆作品：/)
  assert.match(out, /本机环境与限制：/)
  // 顺序钉死：现实 → 专业 → 前沿 → 环境
  const iR = out.indexOf('现实约束')
  const iD = out.indexOf('行业通用做法')
  const iF = out.indexOf('标杆作品')
  const iE = out.indexOf('本机环境')
  assert.ok(iR < iD && iD < iF && iF < iE, '四段必须按 reality→domain→frontier→env 的顺序')
  assert.match(out, /直接给方案正文，不要客套、不要总结、不要问我要不要继续/, '固定收尾要在')
})

test('顾问段：没给 --port 就不发请求（不留半个调用）', () => {
  const dir = makeRun(FULL)
  let code = 0
  try {
    execFileSync(process.execPath, [ADVISOR, '--run', dir], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, DSH_WEB_PORT: '' } })
  } catch (e) {
    code = e.status
  }
  assert.equal(code, 1, '缺端口必须 exit 1')
})
