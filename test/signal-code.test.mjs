// 信号带码 + 坏码必挡（M2，2026-11-19）
//
// 守的事：信号文件里的 code 是"给下游的指令"。如果上游写了个字典里没有的码，
// 下游要么照着一个不存在的指令干活、要么默默跳过 —— 两种都是慢性病。
// 所以在推进任何节点之前，先把上游所有 done 信号的码核一遍；不合法就停，且一个节点都不推进。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { seedResearchStages } from './_research-fixture.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PIPE = join(ROOT, 'harness', 'pipeline.mjs')
const run = (...a) => spawnSync(process.execPath, [PIPE, ...a], { encoding: 'utf8' })

// 上游节点 id → 本轮要验证的码
const UPSTREAM = [
  ['1.1-preflight', '010'], ['1.2-translate1', '103'],
  // 五段调查永远全跑（2026-12-16 起不按档位筛段）：它们的信号也得标完成，否则当前节点停在 1.3a
  ['1.3a-reality', '112'], ['1.3a-reality-gate', '001'],
  ['1.3b-domain', '110'], ['1.3b-domain-gate', '001'],
  ['1.3c-frontier', '113'], ['1.3c-frontier-gate', '001'],
  ['1.3d-env', '111'], ['1.3d-env-gate', '001'],
  ['1.3e-advisor', '114'], ['1.3e-advisor-gate', '001'],
  ['1.6-gate', '011'],
  ['1.7-absorb', '120'], ['1.8-translate2', '121'], ['1.9-confirm', '130'], ['1.10-translate3', '131'],
  ['2.1-plan-r1', '300'], ['2.2-exec-r1', '310'],
]

/** 造一个「只剩 2.3 验收没做」的 run；badCode 用来把 2.2 的码写坏 */
function mkRun({ badCode } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-code-'))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n')
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'low', maxRounds: 1, useCritic: false, resupply: false, probe: false }))
  // 五段的段闸要核 research.json.stages（五段全跑后每段都有一道闸）
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ stages: { reality: { summary: 'r', keyPoints: ['a','b','c'], sources: ['http://x/1'], corrects: [] }, domain: { summary: 'd', keyPoints: ['a','b','c'], sources: ['http://x/2'], corrects: [] }, frontier: { summary: 'f', keyPoints: ['a','b','c'], sources: ['http://x/3'], corrects: [] }, env: { summary: 'e', keyPoints: ['a','b','c'], sources: ['http://x/4'], corrects: [] }, advisor: { summary: 's', keyPoints: ['a','b','c'], sources: ['http://x/5'], corrects: [] } }, findings: [], extracted: [{ what: 'mean', value: 0.3, min: 0.2, max: 0.42 }] }))
  writeFileSync(join(dir, 'intent.json'), JSON.stringify({ restate: 'r', confirmed: true, anchors: [{ kind: 'text', ref: 'x', why: 'x' }], criteria: [{ id: 'C1', metric: 'mean', target: 0.3, dir: 'two-sided' }] }))
  for (const [id, code] of UPSTREAM) {
    const c = badCode && id === '2.2-exec-r1' ? badCode : code
    writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done', code: c, by: 'pipeline' }))
  }
  return dir
}

test('① 上游码合法 → 正常出下一张票（exit 10）', () => {
  const dir = mkRun()
  const r = run('step', '--run', dir)
  assert.equal(r.status, 10, '应该停在 2.3 这个执行节点上：' + r.stdout)
  assert.match(r.stdout, /2\.3-verify-r1/)
})

test('② 上游码不在字典内 → 停下，点名码值，且一个节点都不推进', () => {
  const dir = mkRun({ badCode: '999' })
  const before = existsSync(join(dir, 'stages', '2.3-verify-r1.json'))
  const r = run('step', '--run', dir)
  assert.equal(r.status, 1, '坏码必须 exit 1：' + r.stdout)
  assert.match(r.stdout, /码 999 不合法/, '要点名是哪个码：' + r.stdout)
  assert.match(r.stdout, /不在字典内/)
  assert.equal(existsSync(join(dir, 'stages', '2.3-verify-r1.json')), false, '不许推进任何节点')
  assert.equal(before, false)
})

test('③ 正常交活时信号自带 code', () => {
  const dir = mkRun({ badCode: undefined })
  // 直接给 2.3 交活：它会在 stages/2.3-verify-r1.json 写 done + code 320
  mkdirSync(join(dir, 'rounds', 'r1', 'snapshot', 'code'), { recursive: true })
  writeFileSync(join(dir, 'rounds', '01.json'), JSON.stringify({ changes: ['x'], shot: 'a.png' }))
  writeFileSync(join(dir, 'rounds', 'r1', 'snapshot', 'scene-params.json'), '{}')
  writeFileSync(join(dir, 'rounds', 'r1', 'snapshot', 'params.md'), '# s\n')
  writeFileSync(join(dir, 'rounds', 'r1', 'snapshot', 'code', 'a.js'), '//\n')
  mkdirSync(join(dir, 'forms'), { recursive: true })
  writeFileSync(join(dir, 'forms', '2.3-verify-r1.json'), JSON.stringify({ stage: '2.3-verify-r1', fields: [
    { id: 'runsEvidence', type: 'text', value: 'ok' }, { id: 'visibleEvidence', type: 'text', value: 'ok' },
    { id: 'caveat', type: 'list', value: ['无'] }, { id: 'notVerified', type: 'list', value: ['无'] },
  ] }))
  writeFileSync(join(dir, 'verify.json'), JSON.stringify({ runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: [] }))
  const r = run('done', '--run', dir, '--stage', '2.3-verify-r1')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const sig = JSON.parse(readFileSync(join(dir, 'stages', '2.3-verify-r1.json'), 'utf8'))
  assert.equal(sig.code, '320', '验收节点的码应是 320 VERIFY')
})
