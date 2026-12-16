// 票面隔离 + executor（M7，2026-11-19）
//
// 两条结构铁律的落地检验：
//   ① agent 只知道自己那一份：票里除了自己的 deliver 路径，不该出现任何别的节点 id；
//   ② 执行体分级：worker→sub（干净上下文）、manager→main（主 Agent 接着做）、human→human；
//   ③ 允许读的范围来自票面的 blocks（而不是去翻 plan/split 猜），越界要挡。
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
const pipe = (...a) => spawnSync(process.execPath, [PIPE, ...a], { encoding: 'utf8' })
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))

const BASE = { research: 'mid', maxRounds: 1, useCritic: false, resupply: false, probe: false }

function mkRun(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-iso-'))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n')
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ ...BASE, ...extra }))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({
    findings: [{ title: 'env', url: 'https://example.com/env', kind: 'environment', used: true, usedFor: '定了技术栈' }],
    extracted: [{ what: 'mean', value: 0.3, min: 0.2, max: 0.4 }],
  }))
  return dir
}

test('① 执行体分级：worker=sub、manager=main、human=human', () => {
  const dir = mkRun()
  pipe('step', '--run', dir)                     // 1.1 过闸 → 出 1.2（manager）的票
  assert.equal(readJson(join(dir, 'tickets', '1.2-translate1.json')).executor, 'main')

  // worker 的票：只把 1.1/1.2 标 done，当前节点就落在 1.3（调查员 = worker）
  const dir2 = mkRun({ userReview: true })
  // 五段永远全跑：段闸要核 research.json.stages（见 test/_research-fixture.mjs）
  seedResearchStages(dir)
  for (const id of ['1.1-preflight', '1.2-translate1']) {
    writeFileSync(join(dir2, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done', code: '001' }))
  }
  pipe('step', '--run', dir2)
  const t13 = readJson(join(dir2, 'tickets', '1.3a-reality.json'))
  assert.equal(t13.executor, 'sub', 'worker 必须开干净上下文')
})

test('② 票面不泄露同事：搜不到别的节点 id', () => {
  const dir = mkRun()
  pipe('step', '--run', dir)
  const raw = readFileSync(join(dir, 'tickets', '1.2-translate1.json'), 'utf8')
  const others = ['1.3a-reality', '1.3b-domain', '1.3c-frontier', '1.3d-env', '1.6-gate', '1.7-absorb', '1.10-translate3']
  const leaked = others.filter((id) => raw.includes(id))
  assert.deepEqual(leaked, [], '票面里出现了同事的节点 id：' + leaked.join('、'))
})

test('③ 允许读的范围来自 blocks：读票面给的文件放行，读别的被挡', () => {
  const mkExecRun = (readFiles) => {
    const dir = mkRun({
      exec: { minVariants: 0, requireAB: false, requireBaseline: false, enforceReadFiles: true },
      maxRounds: 1,
    })
    for (const id of ['1.1-preflight', '1.2-translate1', '1.3a-reality', '1.3a-reality-gate', '1.3b-domain', '1.3b-domain-gate', '1.3c-frontier', '1.3c-frontier-gate', '1.3d-env', '1.3d-env-gate', '1.3e-advisor', '1.3e-advisor-gate', '1.3a-reality', '1.3d-env', '1.6-gate', '1.7-absorb', '1.8-translate2', '1.9-confirm', '1.10-translate3', '2.1-plan-r1']) {
      writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done', code: '001' }))
    }
    // 上游程序闸（2.1-plan-r1-gate）的产物：它给的 blocks 里有 plan.json
    mkdirSync(join(dir, 'flow', '2.1-plan-r1-gate'), { recursive: true })
    writeFileSync(join(dir, 'flow', '2.1-plan-r1-gate', 'out.json'), JSON.stringify({
      node: '2.1-plan-r1-gate', code: '001', next: '310', inputHash: 'sha256:x',
      blocks: [{ code: '001', tag: '上游交付', index: 1, content: { kind: 'file', value: 'plan.json' }, from: '2.1-plan-r1-gate', hash: 'sha256:y' }],
    }))
    writeFileSync(join(dir, 'plan.json'), JSON.stringify({ round: 1, orders: [], executor: { model: 'm' }, variables: [] }))
    mkdirSync(join(dir, 'rounds'), { recursive: true })
    writeFileSync(join(dir, 'rounds', '01.json'), JSON.stringify({ changes: ['x'], shot: 'a.png', readFiles }))
    return dir
  }

  const okDir = mkExecRun(['plan.json'])
  const ok = pipe('done', '--run', okDir, '--stage', '2.2-exec-r1')
  assert.equal(ok.status, 0, '读票面给的文件不该被挡：' + ok.stdout)

  const badDir = mkExecRun(['secret.js'])
  const bad = pipe('done', '--run', badDir, '--stage', '2.2-exec-r1')
  assert.equal(bad.status, 1, '越界读必须挡：' + bad.stdout)
  assert.match(bad.stdout, /读了票面之外的文件/)
})