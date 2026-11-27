// flow-u3.test.mjs · 降低执行员的上下文成本（U3，2026-11-23）
//
// 事故成本：执行员每轮被灌一份完整 research.json（几十条 findings + 几十条 extracted）与 review.json，
// 上下文一大半花在读调研。这里守四件事：
//   ① 摘要条数上限（默认 top 12）与字段裁剪（finding 只留 id/kind/title/usedFor/url；extracted 只留 what/value/min/max）；
//   ② 排序：used 优先 + 轮次新近；补充调研（research.supplement-rN.json）要并进来；
//   ③ 内容没变就不重写（票泵不会把"重写摘要"当成进展）；
//   ④ 票面优先引用 brief（存在时），完整文件仍点名"可查但别整份灌"；2.7 吸收完自动产出 brief。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BRIEF_FILE, DEFAULT_LIMIT, buildBrief, writeBrief } from '../harness/brief.mjs'
import { ticketFor } from '../harness/tickets.mjs'
import { allNodes } from '../harness/pipeline.mjs'
import { blankForm } from '../harness/forms.mjs'

const ROOT = join(import.meta.dirname, '..')
const PIPE = join(ROOT, 'harness', 'pipeline.mjs')
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const keysOf = (o) => Object.keys(o).sort()

function mkRun(budget) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-flow-u3-'))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n')
  writeFileSync(join(dir, 'budget.json'), JSON.stringify(Object.assign({
    research: 'low', maxRounds: 1, useCritic: false, userReview: false, resupply: true, split: false, probe: false,
  }, budget || {})))
  return dir
}

function advanceTo(dir, targetId) {
  const { nodes } = allNodes(dir)
  const idx = nodes.findIndex((n) => n.id === targetId)
  assert.ok(idx > 0, '节点表里没有 ' + targetId)
  for (const n of nodes.slice(0, idx)) {
    const extra = n.id === '2.5-decide-r1' ? { action: 'next' } : {}
    writeFileSync(join(dir, 'stages', n.id + '.json'), JSON.stringify(Object.assign({
      stage: n.id, status: 'done', code: n.code, by: 'pipeline', at: new Date().toISOString(),
    }, extra)))
  }
}

function cli(dir, args) {
  return spawnSync(process.execPath, [PIPE, ...args, '--run', dir], {
    encoding: 'utf8',
    env: { ...process.env, DSH_SELFLOOP_STATE: join(dir, '.state'), DSH_SELFLOOP_NO_POINTER: '1' },
  })
}

/** 造 20 条 findings：前 8 条 used=true，其余没用过；字段故意多带（摘要必须裁掉）。 */
function bigResearch() {
  const findings = []
  for (let i = 1; i <= 20; i += 1) {
    findings.push({
      id: 'F' + i,
      kind: i % 2 ? 'paper' : 'opensource',
      title: i > 15 ? '很长的标题'.repeat(30) : '标题' + i,
      used: i <= 8,
      usedFor: i > 12 ? '很长的用途说明'.repeat(30) : '改了判据 C' + i,
      url: 'https://example.com/' + i,
      how: '不该进摘要的做法描述',
      recipe: { steps: ['a', 'b'], params: { x: { range: [1, 2], unit: 's', source: 'x' } } },
      notes: '不该进摘要',
    })
  }
  findings.push({ id: 'F21', kind: 'article', title: '没有合法 URL 的那条', used: true, usedFor: '用来验证 url 裁剪', url: 'ftp://example.com/x' })
  return {
    findings,
    extracted: [
      { what: 'mean', value: 0.31, min: 0.2, max: 0.42, source: 'refs/g001.png', kind: 'scalar', singleFrame: true, note: '不该进摘要' },
      { what: 'p95', value: 0.5, min: 0.4, max: 0.6, source: 'refs/g002.png' },
    ],
  }
}

test('① 摘要：默认只留 top 12、字段裁剪、used 优先', () => {
  const research = bigResearch()
  const brief = buildBrief(research)
  assert.equal(DEFAULT_LIMIT, 12)
  assert.equal(brief.findings.length, 12, '默认只留 ' + DEFAULT_LIMIT + ' 条')
  assert.equal(brief.counts.findingsTotal, 21)
  assert.equal(brief.counts.findingsKept, 12)
  // 字段裁剪：一条都不许多带
  for (const f of brief.findings) {
    assert.deepEqual(keysOf(f), ['id', 'kind', 'title', 'usedFor'].concat(f.url ? ['url'] : []).sort(), '摘要只留 id/kind/title/usedFor(+url)')
    assert.ok(f.title.length <= 60, 'title ≤60 字：' + f.title.length)
    assert.ok(f.usedFor.length <= 80, 'usedFor ≤80 字：' + f.usedFor.length)
    assert.equal(f.how, undefined)
    assert.equal(f.recipe, undefined)
  }
  // used 优先：9 条 used 里取 12 条 → 前 9 条都是 used 的
  assert.ok(brief.findings.slice(0, 9).every((f) => ['F1','F2','F3','F4','F5','F6','F7','F8','F21'].includes(f.id)), 'used=true 的排前面：' + brief.findings.map((f) => f.id).join(','))
  // url 只留合法 http(s)
  assert.equal(brief.findings.find((f) => f.id === 'F21').url, undefined, 'ftp:// 不算 URL')
  assert.equal(brief.findings.find((f) => f.id === 'F1').url, 'https://example.com/1')
  // extracted 只留 what/value/min/max
  for (const e of brief.extracted) assert.deepEqual(keysOf(e), ['max', 'min', 'value', 'what'])
  assert.equal(brief.extracted.length, 2)
  // limit 可调
  assert.equal(buildBrief(research, { limit: 3 }).findings.length, 3)
})

test('② writeBrief：并进补充调研、按轮次新近排、内容没变不重写', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-brief-'))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({
    findings: [
      { id: 'OLD', kind: 'environment', title: '第一轮的环境结论', used: true, usedFor: '定了入口' },
      { id: 'UNUSED', kind: 'article', title: '第一轮没用上的', used: false },
    ],
    extracted: [{ what: 'mean', value: 0.3, min: 0.2, max: 0.4, source: 'x.png' }],
  }))
  writeFileSync(join(dir, 'research.supplement-r2.json'), JSON.stringify({
    round: 2,
    findings: [{ id: 'NEW2', kind: 'paper', title: '第二轮补调研的结论', used: true, usedFor: '改了 recipe', url: 'https://example.com/new' }],
  }))
  const first = writeBrief(dir)
  assert.equal(first.written, true)
  assert.ok(existsSync(join(dir, BRIEF_FILE)))
  const brief = readJson(join(dir, BRIEF_FILE))
  assert.ok(brief.generatedAt, '要记生成时间（供人回看）')
  assert.deepEqual(brief.findings.map((f) => f.id), ['NEW2', 'OLD', 'UNUSED'], 'used 优先，同组内新轮次在前')
  const again = writeBrief(dir)
  assert.equal(again.written, false, '内容没变就不重写（免得票泵把重写当进展）')
  const third = writeBrief(dir, { limit: 1 })
  assert.equal(third.written, true)
  assert.equal(readJson(join(dir, BRIEF_FILE)).findings.length, 1)
})

test('③ 票面：brief 存在时优先引用，完整文件仍点名"可查但别整份灌"', () => {
  const withBrief = mkdtempSync(join(tmpdir(), 'sl-ticket-brief-'))
  writeFileSync(join(withBrief, BRIEF_FILE), JSON.stringify({ findings: [], extracted: [] }))
  const t1 = ticketFor(withBrief, { id: '1.7-absorb' })
  const iBrief = t1.indexOf(BRIEF_FILE)
  const iFull = t1.indexOf('research.json')
  assert.ok(iBrief >= 0, '票面要指向 brief：' + t1.slice(0, 200))
  assert.ok(iFull > iBrief, 'brief 要排在完整 research.json 之前')
  assert.match(t1, /别把整份灌进上下文/)

  const noBrief = mkdtempSync(join(tmpdir(), 'sl-ticket-nobrief-'))
  const t2 = ticketFor(noBrief, { id: '1.7-absorb' })
  assert.equal(t2.includes(BRIEF_FILE), false, '没有 brief 时票面与以前一致，不许凭空写一个不存在的文件')
  assert.ok(t2.includes('research.json'), '完整文件仍然出现在票面里')
})

test('④ 2.7 吸收完自动产出 brief（执行员下一轮就有摘要可读）', () => {
  const dir = mkRun()
  advanceTo(dir, '2.7-absorb-r1')
  writeFileSync(join(dir, 'research.json'), JSON.stringify(bigResearch()))
  writeFileSync(join(dir, 'nextRoundBrief.json'), JSON.stringify({
    round: 1,
    goal: '把暗部抬到参考区间',
    absorbed: [{ from: 'https://example.com/1', what: '体积云用法', apply: '换了步进' }],
    criteriaDelta: { add: [], modify: [], drop: [] },
    orders: [{ id: 'A', task: '调步进', done_when: '判据 C1 达标' }],
    notDoing: ['不动机位'],
  }))
  const form = blankForm('2.7-absorb')
  const vals = { absorbed: ['A：换了步进'], goal: '把暗部抬到参考区间', criteriaDelta: ['无增删'], orders: ['A 调步进'], notDoing: ['不动机位'] }
  for (const f of form.fields) f.value = vals[f.id]
  mkdirSync(join(dir, 'forms'), { recursive: true })
  writeFileSync(join(dir, 'forms', '2.7-absorb-r1.json'), JSON.stringify(form, null, 2))

  assert.equal(existsSync(join(dir, BRIEF_FILE)), false, '交活前不该有摘要')
  const r = cli(dir, ['done', '--stage', '2.7-absorb-r1'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /调研摘要/)
  assert.ok(existsSync(join(dir, BRIEF_FILE)), '2.7 交活要顺手产出 ' + BRIEF_FILE)
  const brief = readJson(join(dir, BRIEF_FILE))
  assert.equal(brief.findings.length, DEFAULT_LIMIT, '摘要同样受条数上限约束')
  assert.ok(brief.extracted.every((e) => !('source' in e)), 'extracted 也裁过')
})
