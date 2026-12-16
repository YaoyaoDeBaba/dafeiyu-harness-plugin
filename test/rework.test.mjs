// 打回要能真退上游（M6，2026-11-19）
//
// 以前 failed 信号只是让节点原地卡住，上游不知道自己被打回 —— "打回"变成"卡死"。
// 现在守三件事：
//   ① 闸不过 → 上游 agent 的 done 信号真的消失（流程回退到它）；
//   ② 返工单落盘，内容能说清"哪条不对、第几次"；
//   ③ 连续打回到上限 → 不再回退，改标 blocked 叫人（防活锁）。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { seedResearchStages } from './_research-fixture.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PIPE = join(ROOT, 'harness', 'pipeline.mjs')
const stepRun = (dir) => spawnSync(process.execPath, [PIPE, 'step', '--run', dir], { encoding: 'utf8' })
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))

// research=mid 档只挂 1.3 一个调查员（1.4/1.5 是更高档位才有的节点），所以上游就是 1.3
const BEFORE_16 = ['1.1-preflight', '1.2-translate1', '1.3a-reality', '1.3a-reality-gate', '1.3b-domain', '1.3b-domain-gate', '1.3c-frontier', '1.3c-frontier-gate', '1.3d-env', '1.3d-env-gate', '1.3e-advisor', '1.3e-advisor-gate', '1.3a-reality', '1.3d-env']
const UP = '1.3d-env'

function mkRun({ findings = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-rework-'))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n')
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'mid', maxRounds: 1, useCritic: false, resupply: false, probe: false }))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ findings, extracted: [{ what: 'mean', value: 0.3, min: 0.2, max: 0.4 }] }))
  for (const id of BEFORE_16) writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done', code: '001' }))
  return dir
}

const GOOD = [{ title: 'env', url: 'https://example.com/env', kind: 'environment', used: true, usedFor: '定了技术栈' }]

test('① 调研闸不过 → 上游调查员的 done 信号被撤掉，返工单落盘', () => {
  const dir = mkRun()
  const r = stepRun(dir)
  assert.equal(r.status, 1, r.stdout)
  assert.equal(existsSync(join(dir, 'stages', UP + '.json')), false, '上游信号必须被撤掉，流程才会回退')
  assert.ok(existsSync(join(dir, 'rework', UP + '.json')), '必须留返工单')
  const rw = readJson(join(dir, 'rework', UP + '.json'))
  assert.equal(rw.to, UP)
  assert.equal(rw.from, '1.6-gate')
  assert.equal(rw.code, '420')
  assert.ok(rw.reasons.length >= 1)
  const sig = readJson(join(dir, 'stages', '1.6-gate.json'))
  assert.equal(sig.status, 'failed')
  assert.equal(sig.reworkTo, UP)
  assert.ok(r.stdout.includes('已打回上游 ' + UP), '要说明打回给谁：' + r.stdout)
})

test('② 上游返工单会出现在它下一张票里', () => {
  const dir = mkRun()
  stepRun(dir)                       // 1.6 打回 1.5
  const r = stepRun(dir)             // 现在当前节点应当回到 1.5
  assert.equal(r.status, 10, '应当停在 1.5 等它重交：' + r.stdout)
  const ticket = readJson(join(dir, 'tickets', UP + '.json'))
  assert.ok(ticket.rework, '票面要带返工单')
  assert.equal(ticket.rework.from, '1.6-gate')
  assert.ok(ticket.rework.reasons.length >= 1)
})

test('③ 补好东西重交 → 闸放行', () => {
  const dir = mkRun()
  stepRun(dir)
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ findings: GOOD, extracted: [{ what: 'mean', value: 0.3, min: 0.2, max: 0.4 }] }))
  writeFileSync(join(dir, 'stages', UP + '.json'), JSON.stringify({ stage: UP, status: 'done', code: '112' }))
  const r = stepRun(dir)
  assert.ok(/1\.6-gate 通过/.test(r.stdout), '补齐之后调研闸应当放行：' + r.stdout)
})

test('④ 连续打回到上限 → 转 blocked，且不再自动回退', () => {
  const dir = mkRun()
  const rounds = []
  for (let i = 0; i < 3; i += 1) {
    const r = stepRun(dir)
    rounds.push(r)
    // 每次被打回后，上游都得重新交活（模拟它一直没改好）
    writeFileSync(join(dir, 'stages', UP + '.json'), JSON.stringify({ stage: UP, status: 'done', code: '112' }))
  }
  const sig = readJson(join(dir, 'stages', '1.6-gate.json'))
  assert.equal(sig.blocked, true, '第三次必须标 blocked：' + JSON.stringify(sig))
  assert.equal(existsSync(join(dir, 'stages', UP + '.json')), true, 'blocked 之后不许再撤上游信号（否则永远在循环）')
  assert.match(rounds[2].stdout, /blocked/)
})