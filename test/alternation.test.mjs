// P/A 严格交替（M5，2026-11-19）
//
// 结构铁律：每个 agent 前面必须有一个程序节点，两个 agent 不许直连。
// 这里守四件事：
//   ① 节点表本身没有 A→A；
//   ② 断言不是死代码（漏插一个闸就必须炸）；
//   ③ 端到端：agent 交活后，闸自动跑、并且下一张票的 blocks 来自闸（不是来自同事）；
//   ④ 兼容：老式"直接交 2.3"的 run 仍能走通（中间的闸由程序自己推进）。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { allNodes } from '../harness/pipeline.mjs'
import { seedResearchStages } from './_research-fixture.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PIPE = join(ROOT, 'harness', 'pipeline.mjs')
const runPipe = (args, env) => spawnSync(process.execPath, [PIPE, ...args], { encoding: 'utf8', env: { ...process.env, ...(env || {}) } })

function mkRun({ research = 'mid', findings = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-alt-'))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n')
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research, maxRounds: 1, useCritic: false, resupply: false, probe: false }))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({
    findings: findings || [
      { title: 'env', url: 'https://example.com/env', kind: 'environment', used: true, usedFor: '定了技术栈' },
      { title: 'doc', url: 'https://example.com/doc', kind: 'opensource', used: false },
    ],
    extracted: [{ what: 'mean', value: 0.3, min: 0.2, max: 0.4 }],
  }))
  return dir
}

test('① 节点表没有 A→A，且确实插进了闸', () => {
  const dir = mkRun()
  const { nodes } = allNodes(dir)
  const bad = []
  for (let i = 1; i < nodes.length; i += 1) {
    if (nodes[i].kind !== 'program' && nodes[i - 1].kind !== 'program') bad.push(nodes[i - 1].id + '→' + nodes[i].id)
  }
  assert.deepEqual(bad, [], '出现 agent 直连：' + bad.join('、'))
  const gates = nodes.filter((n) => String(n.id).endsWith('-gate'))
  assert.ok(gates.length >= 2, '至少要插几个闸，实得 ' + gates.length)
  for (const g of gates) assert.equal(g.kind, 'program')
})

test('② 断言不是死代码：漏插一个闸必须炸', () => {
  const dir = mkRun()
  const r = runPipe(['status', '--run', dir], { SELFLOOP_TABLE_MUTANT: 'aa' })
  assert.notEqual(r.status, 0, '魔改节点表之后必须报错退出')
  assert.match(r.stderr + r.stdout, /两个 agent 直连/, '要点名是哪一对：' + (r.stderr || r.stdout))
})

test('③ 端到端：1.2 交活 → 闸自动跑 → 1.3 的票只拿到闸给的 blocks', () => {
  const dir = mkRun()
  // 先让 1.1 过闸、出 1.2 的票
  let r = runPipe(['step', '--run', dir])
  assert.equal(r.status, 10, r.stdout)
  // 1.2 交活（主 Agent 的产物 + 表单）
  writeFileSync(join(dir, 'intent.draft1.json'), JSON.stringify({ restate: 'r', openQuestions: ['q1', 'q2', 'q3'], assumed: ['a'] }))
  mkdirSync(join(dir, 'forms'), { recursive: true })
  writeFileSync(join(dir, 'forms', '1.2-translate1.json'), JSON.stringify({ stage: '1.2-translate1', fields: [
    { id: 'restate', type: 'text', value: 'r' }, { id: 'openQuestions', type: 'list', value: ['q1', 'q2', 'q3'] },
    { id: 'assumed', type: 'list', value: ['a'] }, { id: 'notInScope', type: 'list', value: ['n'] },
    { id: 'metricHints', type: 'list', value: ['m1', 'm2'] },
  ] }))
  r = runPipe(['done', '--run', dir, '--stage', '1.2-translate1'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  // 再 step：应当自动跑 1.2-translate1-gate，然后出 1.3 的票
  r = runPipe(['step', '--run', dir])
  assert.equal(r.status, 10, '应当停在 1.3：' + r.stdout)
  const gateSig = JSON.parse(readFileSync(join(dir, 'stages', '1.2-translate1-gate.json'), 'utf8'))
  assert.equal(gateSig.status, 'done')
  const ticket = JSON.parse(readFileSync(join(dir, 'tickets', '1.3a-reality.json'), 'utf8'))
  assert.deepEqual([...new Set(ticket.blocks.map((b) => b.from))], ['1.2-translate1-gate'], '票面 blocks 只能来自闸')
})

test('④ 兼容老式跳交：直接交 2.3 时，中间的闸由程序自己推进', () => {
  const dir = mkRun()
  // 五段永远全跑：段闸要核 research.json.stages（见 test/_research-fixture.mjs）
  seedResearchStages(dir)
  for (const id of ['1.1-preflight', '1.2-translate1', '1.3a-reality', '1.3a-reality-gate', '1.3b-domain', '1.3b-domain-gate', '1.3c-frontier', '1.3c-frontier-gate', '1.3d-env', '1.3d-env-gate', '1.3e-advisor', '1.3e-advisor-gate', '1.3a-reality', '1.3b-domain', '1.3c-frontier', '1.3d-env', '1.6-gate', '1.7-absorb', '1.8-translate2', '1.9-confirm', '1.10-translate3', '2.1-plan-r1', '2.2-exec-r1']) {
    writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done', code: '001' }))
  }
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
  const r = runPipe(['done', '--run', dir, '--stage', '2.3-verify-r1'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
})
