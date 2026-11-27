
// phase3 过期判定：闸信号不许把 3.1 误判成过期（2026-11-23）
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { currentNode } from '../harness/pipeline.mjs'

function mkRun(budget, signals) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-stale3-'))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'order.json'), JSON.stringify({ title: 't', session: 's' }))
  writeFileSync(join(dir, 'budget.json'), JSON.stringify(budget))
  for (const [id, rec] of Object.entries(signals)) {
    writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify(rec))
  }
  return dir
}

test('闸信号（2.1-plan-r1-gate）晚于 3.1 时，不许把 3.1 判成过期', () => {
  const budget = { research: 'low', maxRounds: 1, useCritic: false, userReview: false, resupply: false, probe: false }
  const dir = mkRun(budget, {
    '2.1-plan-r1': { stage: '2.1-plan-r1', status: 'done', at: '2026-01-01T00:00:00.000Z' },
    '2.1-plan-r1-gate': { stage: '2.1-plan-r1-gate', status: 'done', at: '2026-01-02T00:00:00.000Z' },
    '3.1-summarize': { stage: '3.1-summarize', status: 'done', at: '2026-01-03T00:00:00.000Z' },
    '3.2-deliver': { stage: '3.2-deliver', status: 'done', at: '2026-01-03T00:00:01.000Z' },
  })
  const cur = currentNode(dir)
  assert.notEqual(cur.node && cur.node.id, '3.1-summarize', '3.1 不该被判成过期：当前节点是 ' + (cur.node && cur.node.id))
})
