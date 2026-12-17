// flow-p2.test.mjs · 程序节点「抢跑」不再打回上游（P2，2026-11-23）
//
// 事故：3.2-deliver 在 deliver.json 落盘前就跑了 → Accept 缺文件 → 立刻 reworkUpstream，
// 把 3.1 的 done 撤掉，上一节的活白干（一次实测发生两次，还得重交）。
// 判据：缺上游产物 ≠ 内容不合格。
//   ① 缺产物 → 不回退上游，记一次 retry（信号 retries / code 425），宽限期内再判；
//   ② 宽限期过仍缺 → 才回退上游；
//   ③ 内容不合格 → 维持老行为，立刻回退；
//   ④ 425 在信号字典里自洽（problemsOf('425') 为空）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allNodes } from '../harness/pipeline.mjs'
import { problemsOf, entry } from '../harness/signals.mjs'

const ROOT = join(import.meta.dirname, '..')
const PIPE = join(ROOT, 'harness', 'pipeline.mjs')

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const exists = (p) => existsSync(p)

function mkRun(budget) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-flow-p2-'))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n交付一版能看的雷云\n')
  writeFileSync(join(dir, 'budget.json'), JSON.stringify(Object.assign({
    research: 'low', maxRounds: 1, useCritic: false, userReview: false, resupply: false, split: false, probe: false,
  }, budget || {})))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ findings: [], extracted: [] }))
  writeFileSync(join(dir, 'intent.json'), JSON.stringify({
    restate: 'r', confirmed: true, anchors: [{ kind: 'text', ref: 'x', why: 'x' }],
    criteria: [{ id: 'C1', metric: 'mean', target: 0.3, dir: 'two-sided' }],
  }))
  return dir
}

/**
 * 把 target 之前的节点全部标 done（含虚拟闸）—— 当前节点正好是 target，这就是真实 run 走到这里的样子。
 * 闸也要标：闸在 step 里重跑一次会刷新自己的信号时间，会把"上一轮收尾信号"误判成过期。
 */
function advanceTo(dir, targetId) {
  const { nodes } = allNodes(dir)
  const idx = nodes.findIndex((n) => n.id === targetId)
  assert.ok(idx > 0, '节点表里没有 ' + targetId)
  for (const n of nodes.slice(0, idx)) {
    // 2026-12-17：decide=next 会动态多排下一轮（不再受 maxRounds 封顶）；本文件只测交付期返工，让本轮 stop 收尾即可。
    const extra = n.id === '2.5-decide-r1' ? { action: 'stop' } : {}
    writeFileSync(join(dir, 'stages', n.id + '.json'), JSON.stringify(Object.assign({
      stage: n.id, status: 'done', code: n.code, by: 'pipeline', at: new Date().toISOString(),
    }, extra)))
  }
  return nodes[idx]
}

function cli(dir, args) {
  return spawnSync(process.execPath, [PIPE, ...args, '--run', dir], {
    encoding: 'utf8',
    env: { ...process.env, DSH_SELFLOOP_STATE: join(dir, '.state'), DSH_SELFLOOP_NO_POINTER: '1' },
  })
}

test('① 缺上游产物 → 不回退上游，记一次 retry（code 425）', () => {
  const dir = mkRun()
  advanceTo(dir, '3.2-deliver')          // deliver.json 故意不写（抢跑）
  const r = cli(dir, ['step'])
  assert.equal(r.status, 1, '缺产物要被挡住：' + r.stdout + r.stderr)
  assert.match(r.stdout, /425/)
  assert.match(r.stdout, /可重试/)

  const sig = readJson(join(dir, 'stages', '3.2-deliver.json'))
  assert.equal(sig.status, 'retry', '缺产物不该写成 failed（那会让看板以为活干坏了）')
  assert.equal(sig.code, '425')
  assert.equal(sig.retries, 1, '第一次缺要记一次 retry')
  assert.deepEqual(sig.missing, ['deliver.json'])
  assert.ok(exists(join(dir, 'flow', '3.2-deliver', 'retry.json')), '证据留在 flow/<id>/retry.json')

  assert.ok(exists(join(dir, 'stages', '3.1-summarize.json')), '上游的 done 不许被撤掉（上一节的活不白干）')
  assert.equal(exists(join(dir, 'rework', '3.1-summarize.json')), false, '宽限期内不打回上游')
  assert.equal(exists(join(dir, 'flow', '3.2-deliver', 'out.json')), false, '没通过就不许产出下游入口')
  assert.equal(sig.reworkTo, undefined, 'retry 信号里不该有"已打回谁"')
})

test('② 宽限期过了仍缺 → 才回退上游', () => {
  const dir = mkRun({ retryGraceMs: 0 })   // 宽限期 0：下一次 step 就算"过宽限"
  advanceTo(dir, '3.2-deliver')
  const first = cli(dir, ['step'])
  assert.equal(first.status, 1, first.stdout)
  assert.equal(readJson(join(dir, 'stages', '3.2-deliver.json')).retries, 1)
  assert.ok(exists(join(dir, 'stages', '3.1-summarize.json')), '第一次仍然不打回')

  const second = cli(dir, ['step'])
  assert.equal(second.status, 1, second.stdout)
  const sig = readJson(join(dir, 'stages', '3.2-deliver.json'))
  assert.equal(sig.status, 'failed')
  assert.equal(sig.code, '425')
  assert.equal(sig.retries, 2, 'retry 次数继续累计')
  assert.equal(sig.reworkTo, '3.1-summarize')
  assert.equal(exists(join(dir, 'stages', '3.1-summarize.json')), false, '过了宽限才撤上游 done')
  assert.ok(exists(join(dir, 'rework', '3.1-summarize.json')), '返工单要落到上游名下')
  const rework = readJson(join(dir, 'rework', '3.1-summarize.json'))
  assert.equal(rework.code, '425')
  assert.ok(rework.reasons.some((x) => /缺 deliver\.json/.test(x)))
})

test('③ 内容不合格 → 维持老行为，立刻回退上游', () => {
  const dir = mkRun()
  advanceTo(dir, '3.2-deliver')
  writeFileSync(join(dir, 'deliver.json'), JSON.stringify({ finalShot: null, suggestion: [] }))
  const r = cli(dir, ['step'])
  assert.equal(r.status, 1, r.stdout)
  const sig = readJson(join(dir, 'stages', '3.2-deliver.json'))
  assert.equal(sig.status, 'failed', '内容不合格就是 failed，不是 retry')
  assert.equal(sig.code, '420')
  assert.equal(sig.retries, undefined, '内容问题不记 retry（等也等不出合格）')
  assert.equal(sig.reworkTo, '3.1-summarize', '内容不合格立刻回退上游')
  assert.equal(exists(join(dir, 'stages', '3.1-summarize.json')), false)
  assert.ok(exists(join(dir, 'rework', '3.1-summarize.json')))
  assert.equal(exists(join(dir, 'flow', '3.2-deliver', 'retry.json')), false)
})

test('④ 425 在信号字典里自洽（metadata + problemsOf 不报错）', () => {
  assert.deepEqual(problemsOf('425'), [], '4xx 打回码不需要 next，problemsOf 必须认它')
  const e = entry('425')
  assert.ok(e, '425 必须在字典里')
  assert.equal(e.retryable, true)
  assert.equal(e.next, null)
  assert.ok(String(e.instr).length > 10, '要写清"先等宽限期，别急着打回"')
})
