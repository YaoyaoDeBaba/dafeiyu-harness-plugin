// A→P→A：票面只来自程序节点（M4，2026-11-19）
//
// 守的事：结构铁律「每个 agent 前面必须有一个程序节点，严禁两个 agent 直连」。
// 在数据层的检验标准就一条：1.7 的票面里，blocks 的来源只能是一个程序节点（1.6-gate），
// 而且票面文本里搜不到任何上游 agent 的 id —— 搜得到就说明它还在直接看同事的活。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PIPE = join(ROOT, 'harness', 'pipeline.mjs')
const stepRun = (dir) => spawnSync(process.execPath, [PIPE, 'step', '--run', dir], { encoding: 'utf8' })

const UP_AGENTS = ['1.3a-reality', '1.3b-domain', '1.3c-frontier']

function mkRunTo16() {
  const dir = mkdtempSync(join(tmpdir(), 'sl-chain-'))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n')
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'mid', maxRounds: 1, useCritic: false, resupply: false, probe: false }))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({
    findings: [
      { title: 'env', url: 'https://example.com/env', kind: 'environment', used: true, usedFor: '确定用 three.js' },
      { title: 'doc', url: 'https://example.com/doc', kind: 'opensource', used: false },
    ],
    extracted: [{ what: 'mean', value: 0.3, min: 0.2, max: 0.4 }],
  }))
  // 五段调查永远全跑（2026-12-16 起不再按档位筛段）：段闸核 research.json.stages.<key>，五段都要写齐；
  // 1.3e-advisor 是 program 节点，会真的去调豆包，所以这里必须先标完成，否则测试会卡在网络上。
  const seg = (k) => ({ summary: k, keyPoints: ['a', 'b', 'c'], sources: ['http://example.com/' + k], corrects: [] })
  const rj = JSON.parse(readFileSync(join(dir, 'research.json'), 'utf8'))
  rj.stages = {
    reality: seg('reality'), domain: seg('domain'), frontier: seg('frontier'), env: seg('env'), advisor: seg('advisor'),
  }
  writeFileSync(join(dir, 'research.json'), JSON.stringify(rj))
  const done = (id) => writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done', code: '001' }))
  done('1.1-preflight')
  done('1.2-translate1')
  for (const id of ['1.3a-reality', '1.3b-domain', '1.3c-frontier', '1.3d-env', '1.3e-advisor']) { done(id); done(id + '-gate') }
  return dir
}

test('① 1.6 过闸后产出 out.json，1.7 的票面 blocks 全部来自它', () => {
  const dir = mkRunTo16()
  const r = stepRun(dir)
  assert.equal(r.status, 10, '应当停在 1.7（主 Agent 节点）：' + r.stdout)
  assert.match(r.stdout, /1\.6-gate 通过/)

  const out = JSON.parse(readFileSync(join(dir, 'flow', '1.6-gate', 'out.json'), 'utf8'))
  assert.ok(out.blocks.length >= 2, '1.6 应当把 findings 摆成块')

  const ticket = JSON.parse(readFileSync(join(dir, 'tickets', '1.7-absorb.json'), 'utf8'))
  assert.equal(ticket.code, '120', '票面要带任务码')
  assert.equal(ticket.upstreamOut, 'flow/1.6-gate/out.json')
  assert.ok(Array.isArray(ticket.blocks) && ticket.blocks.length >= 2)
  assert.deepEqual([...new Set(ticket.blocks.map((b) => b.from))], ['1.6-gate'], 'blocks 只能来自上游程序节点')
})

test('② 票面里搜不到任何上游 agent 的 id（同事是黑盒）', () => {
  const dir = mkRunTo16()
  stepRun(dir)
  const raw = readFileSync(join(dir, 'tickets', '1.7-absorb.json'), 'utf8')
  const leaked = UP_AGENTS.filter((id) => raw.includes(id))
  assert.deepEqual(leaked, [], '这些上游 agent 的 id 漏进了票面：' + leaked.join('、'))
})
