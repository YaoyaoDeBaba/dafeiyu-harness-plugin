// 程序节点五段式（M3，2026-11-19）
//
// 守三件事：
//   ① 通过时 flow/<id>/ 必须有 accept/check/out 三件（没有证据的"通过"不算通过）；
//   ② 同一个输入跑两次，out.json 必须逐字节相同（Transform 要确定性，否则 downstream 无法复用）；
//   ③ 被挡时 flow/<id>/reject.json 必须在，且给出码与理由（打回要能追溯）。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { allNodes, checks } from '../harness/pipeline.mjs'
import { runProgram } from '../harness/program.mjs'
import { seedResearchStages } from './_research-fixture.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PIPE = join(ROOT, 'harness', 'pipeline.mjs')
const stepRun = (dir) => spawnSync(process.execPath, [PIPE, 'step', '--run', dir], { encoding: 'utf8' })

function mkRun({ research = true, findings = null, extracted = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-prog-'))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n')
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'low', maxRounds: 1, useCritic: false, resupply: false, probe: false }))
  if (research) {
    writeFileSync(join(dir, 'research.json'), JSON.stringify({
      findings: findings || [{ title: 'A', url: 'https://example.com/a', kind: 'environment', used: true, usedFor: '改了阈值' }],
      extracted: extracted || [{ what: 'mean', value: 0.3, min: 0.2, max: 0.4 }],
    }))
  }
  return dir
}

const flowOf = (dir, id) => join(dir, 'flow', id)
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))

test('① 1.1 通过：accept/check/out 三件齐，out 里有 blocks', () => {
  const dir = mkRun()
  const r = stepRun(dir)
  assert.equal(r.status, 10, '应当停在 1.2 的执行节点上：' + r.stdout)
  const fd = flowOf(dir, '1.1-preflight')
  for (const f of ['accept.json', 'check.json', 'out.json']) assert.ok(existsSync(join(fd, f)), '缺 ' + f)
  const out = readJson(join(fd, 'out.json'))
  assert.ok(Array.isArray(out.blocks) && out.blocks.length >= 1, 'out.blocks 不能空')
  assert.equal(out.code, '010')
  assert.equal(out.next, '103')
  assert.match(out.inputHash, /^sha256:/)
})

test('② 同输入跑两次：out.json 逐字节相同（Transform 确定性）', () => {
  const dir = mkRun()
  stepRun(dir)
  const first = readFileSync(join(flowOf(dir, '1.1-preflight'), 'out.json'))
  // 撤掉 1.1 的完成信号，重跑
  const sigPath = join(dir, 'stages', '1.1-preflight.json')
  writeFileSync(sigPath, JSON.stringify({ stage: '1.1-preflight', status: 'failed' }))
  stepRun(dir)
  const second = readFileSync(join(flowOf(dir, '1.1-preflight'), 'out.json'))
  assert.deepEqual(first, second, '两次输出必须一模一样（否则下游无法复用）')
})

test('③ 缺上游产物 → Reject：reject.json 在、码 420、没有 out.json', () => {
  const dir = mkRun({ research: false })
  const r = stepRun(dir)
  assert.equal(r.status, 1, r.stdout)
  const fd = flowOf(dir, '1.1-preflight')
  assert.ok(existsSync(join(fd, 'reject.json')), '被挡必须留返工证据')
  assert.equal(existsSync(join(fd, 'out.json')), false, '没通过就不许产出下游入口')
  const rej = readJson(join(fd, 'reject.json'))
  assert.equal(rej.code, '420')
  assert.equal(rej.to, 'upstream')
  assert.ok(rej.reasons.some((x) => /research\.json/.test(x)))
  assert.match(r.stdout, /code 420/)
})

test('④ 1.6 调研闸：结论与改造前的 checks.researchTier 一致', () => {
  const dir = mkRun({ findings: [] })
  // research 从 low(0 档，什么都不要求) 提到 mid(1 档)，调研闸才有话可说
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'mid', maxRounds: 1, useCritic: false, resupply: false, probe: false }))
  // 把 mid 档那两段（现实 + 环境）标成 done，让当前节点落在 1.6
  // 0.52 起串行四段且段后夹闸：mid 只下发 1.3a-reality 与 1.3d-env，段闸核 research.json.stages.<key>
  // 五段永远全跑：段闸要核 research.json.stages（见 test/_research-fixture.mjs）
  seedResearchStages(dir)
  for (const id of ['1.1-preflight', '1.2-translate1', '1.3a-reality', '1.3a-reality-gate', '1.3b-domain', '1.3b-domain-gate', '1.3c-frontier', '1.3c-frontier-gate', '1.3d-env', '1.3d-env-gate', '1.3e-advisor', '1.3e-advisor-gate', '1.3a-reality', '1.3d-env']) {
    writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done', code: '001' }))
  }
  const seg = (k) => ({ summary: k, keyPoints: ['a', 'b', 'c'], sources: ['http://example.com/' + k], corrects: [] })
  writeFileSync(join(dir, 'research.json'), JSON.stringify({
    schema: 'research/1', findings: [], extracted: [], stages: { reality: seg('reality'), env: seg('env') },
  }, null, 2))
  const direct = checks.researchTier(dir, allNodes(dir).nodes.find((n) => n.id === '1.6-gate'))
  const r = stepRun(dir)
  assert.equal(r.status, 1, 'findings 空，调研闸必须挡：' + r.stdout)
  const rej = readJson(join(flowOf(dir, '1.6-gate'), 'reject.json'))
  assert.deepEqual(rej.reasons, direct, '五段式的结论必须与既有 checks 完全一致（否则等于换了一套标准）')
})

test('⑤ 3.2 交付校验：通过时把产物摆成块；缺 deliver.json 时 Reject', () => {
  const ok = mkRun()
  writeFileSync(join(ok, 'deliver.json'), JSON.stringify({ finalShot: 'shots/a.png', artifacts: ['shots/a.png', 'src/main.js'], suggestion: ['先保持这样'] }))
  const node = allNodes(ok).nodes.find((n) => n.id === '3.2-deliver')
  const res = runProgram(node, ok, { check: checks.delivered })
  assert.equal(res.ok, true, JSON.stringify(res.problems))
  const out = readJson(join(flowOf(ok, '3.2-deliver'), 'out.json'))
  assert.deepEqual(out.blocks.map((b) => b.tag), ['交付产物', '交付产物', '交付建议'])
  assert.equal(out.next, null, '交付是链的终点')

  const bad = mkRun()
  const node2 = allNodes(bad).nodes.find((n) => n.id === '3.2-deliver')
  const res2 = runProgram(node2, bad, { check: checks.delivered })
  assert.equal(res2.ok, false)
  assert.equal(res2.code, '420')
  assert.ok(existsSync(join(flowOf(bad, '3.2-deliver'), 'reject.json')))
})
