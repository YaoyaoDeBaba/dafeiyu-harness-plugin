// 人节点 = 表单即产物（2026-11-20）
//
// 事故：2.4b 用户评审连着两轮"没有表单、口头问答、然后停下"——
// 用户填不了表，agent 不写 user-review.json 就没人推进，整条链停在"等人"。
// 这里的判据是：① 人节点一定拿到**真表单**；② 表填满后**程序自己**把它转成产物并继续，
// 不需要任何 agent 在场。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allNodes } from '../harness/pipeline.mjs'
import { hasForm, blankForm, checkForm, formToArtifact } from '../harness/forms.mjs'

const RUNNER = new URL('../harness/pipeline.mjs', import.meta.url).pathname.replace(/^\//, '')

function mkRun(budget) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-human-'))
  writeFileSync(join(dir, 'order.json'), JSON.stringify({ title: '人节点自测单', session: 'sess-human' }))
  writeFileSync(join(dir, 'budget.json'), JSON.stringify(budget))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  return dir
}

function stepSync(dir) {
  const { spawnSync } = require('node:child_process')
  return spawnSync(process.execPath, [RUNNER, 'step', '--run', dir], { encoding: 'utf8' })
}

test('① 人节点会拿到真表单；填满后程序自动完成并继续（不再停在"等人"）', async () => {
  const dir = mkRun({ research: 'low', maxRounds: 1, useCritic: true, userReview: true, resupply: false, probe: false })
  const { nodes } = allNodes(dir)
  const idx = nodes.findIndex((n) => n.kind === 'human')
  assert.ok(idx > 0, '这张节点表里应当有一个人节点（预算 userReview=true 时）')
  // 把人节点之前的所有节点（含虚拟闸）都标成 done —— 模拟前面的活都干完了
  for (const n of nodes.slice(0, idx)) {
    writeFileSync(join(dir, 'stages', n.id + '.json'), JSON.stringify({ stage: n.id, status: 'done', at: new Date().toISOString() }))
  }

  const { spawnSync } = await import('node:child_process')
  const first = spawnSync(process.execPath, [RUNNER, 'step', '--run', dir], { encoding: 'utf8' })
  assert.equal(first.status, 11, '人节点应当以 exit 11 表示"等你拍板"：' + String(first.stdout))
  const humanId = nodes[idx].id
  const formPath = join(dir, 'forms', humanId + '.json')
  assert.ok(readFileSync(formPath, 'utf8').includes('"fields"'), 'step 必须给人节点发一张真表单')

  // 用户把表填满（模拟界面提交）
  const form = JSON.parse(readFileSync(formPath, 'utf8'))
  for (const f of form.fields) {
    if (f.id === 'decision') f.value = '接受交付（注明差距）'
    else if (f.type === 'list') f.value = ['这一轮看过了，按建议收尾']
    else f.value = 'shots/x.png'
  }
  writeFileSync(formPath, JSON.stringify(form, null, 2))

  const second = spawnSync(process.execPath, [RUNNER, 'step', '--run', dir], { encoding: 'utf8' })
  assert.notEqual(second.status, 11, '表填满后不该再停在"等人"：' + String(second.stdout))
  const artifact = JSON.parse(readFileSync(join(dir, 'user-review.json'), 'utf8'))
  assert.ok(Array.isArray(artifact.comments) && artifact.comments.length > 0, '表单要被转成 user-review.json.comments')
  assert.equal(artifact.by, '用户（表单）')
  const sig = JSON.parse(readFileSync(join(dir, 'stages', humanId + '.json'), 'utf8'))
  assert.equal(sig.status, 'done', '程序自己把人节点标成 done')
})

test('② 调查员三兄弟现在有表单定义（以前票面要表、FORMS 里却没有）', () => {
  for (const id of ['1.3a-reality', '1.3b-domain', '1.3c-frontier', '1.3d-env', '2.4b-userreview']) {
    assert.equal(hasForm(id), true, id + ' 必须有表单定义')
    assert.equal(hasForm(id + '-r2'), true, '带轮次后缀也要能归一')
    const blank = blankForm(id)
    assert.ok(blank && blank.fields.length >= 3, id + ' 的表单至少要 3 个字段')
  }
})

test('③ 表单 → 产物的映射是通用的（不只认 2.4b 这一个节点）', () => {
  const dir = mkRun({ research: 'low', maxRounds: 1, useCritic: false, userReview: true, resupply: false, probe: false })
  mkdirSync(join(dir, 'forms'), { recursive: true })
  // 造一个"任意人节点"的表：只有自由文本，没有 comments 字段，映射也必须可用
  writeFileSync(join(dir, 'forms', '2.4b-userreview-r9.json'), JSON.stringify({
    stage: '2.4b-userreview-r9',
    fields: [
      { id: 'seen', type: 'text', value: 'shots/a.png' },
      { id: 'decision', type: 'enum', value: '停止' },
      { id: 'notes', type: 'text', value: '没意见' },
    ],
  }))
  const a = formToArtifact(dir, '2.4b-userreview-r9', { shot: 'shots/fallback.png' })
  assert.equal(a.shot, 'shots/a.png', '表单里有 seen 就用它')
  assert.ok(a.comments.length >= 2, '没有 comments 字段时要把每个字段摊平成一条意见')
  assert.ok(a.answers.some((x) => x.id === 'decision' && x.value === '停止'))
})

test('④ 空表挡得住、填满放得行（同一套口径给所有节点）', () => {
  const dir = mkRun({ research: 'low', maxRounds: 1, useCritic: true, userReview: true, resupply: false, probe: false })
  mkdirSync(join(dir, 'forms'), { recursive: true })
  writeFileSync(join(dir, 'forms', '2.4b-userreview-r1.json'), JSON.stringify(blankForm('2.4b-userreview')))
  assert.ok(checkForm(dir, '2.4b-userreview-r1').length >= 3, '空表要被挡')
  const filled = blankForm('2.4b-userreview')
  for (const f of filled.fields) {
    if (f.id === 'decision') f.value = '接受交付（注明差距）'
    else if (f.type === 'list') f.value = ['x']
    else f.value = 'v'
  }
  writeFileSync(join(dir, 'forms', '2.4b-userreview-r1.json'), JSON.stringify(filled))
  assert.deepEqual(checkForm(dir, '2.4b-userreview-r1'), [], '填满就该放行')
})
