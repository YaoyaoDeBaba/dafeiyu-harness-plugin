// 信号字典的结构判据（2026-11-19 M1）
//
// 为什么要这些：码是整条链的"指令载体"，写错一个码位（缺 next、next 指向不存在的码、
// 异常码被当成任务码）不会立刻炸，只会让某个 agent 拿到一张看不懂的票 —— 事后极难查。
// 所以这里守三件事：形状齐、码段自洽、链闭合。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { codes, dictVersion, entry, isKnown, loadDict, problemsOf, segmentOf } from '../harness/signals.mjs'
import { seedResearchStages } from './_research-fixture.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CLI = join(ROOT, 'harness', 'signals.mjs')

test('① 字典能加载，带 dictVersion', () => {
  const d = loadDict()
  assert.ok(d.codes && Object.keys(d.codes).length >= 20, '码太少，字典不完整')
  // 允许 semver 的预发布/构建后缀（字典里是 1.0.0+advisor-1，加顾问段时带上来的）
  assert.match(dictVersion(), /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/)
})

test('② 每个码形状完整：三位数字 + name/audience/instr', () => {
  const bad = []
  for (const c of codes()) {
    const e = entry(c)
    if (!/^\d{3}$/.test(c)) bad.push(c + ' 不是三位数字')
    if (!e.name) bad.push(c + ' 缺 name')
    if (!['agent', 'program', 'both', 'human'].includes(e.audience)) bad.push(c + ' audience 非法：' + e.audience)
    if (!String(e.instr || '').trim()) bad.push(c + ' 缺 instr（agent 拿到就是一句空指令）')
  }
  assert.deepEqual(bad, [], bad.join('；'))
})

test('③ 码段自洽：任务码必须给 next，异常码不许给 next', () => {
  const bad = []
  for (const c of codes()) {
    const e = entry(c)
    const seg = segmentOf(c)
    if (!seg) { bad.push(c + ' 落在未定义码段'); continue }
    if (seg === 'task') {
      // 终止型码（002 合法为空 / 004 已停 / 001 通用开工 / 003 重做同节点）由票面决定下一步，
      // 必须在字典里显式标 terminal:true —— 不许靠"没写 next"含糊过关
      if (e.terminal === true) continue
      if (!e.next) bad.push(c + ' 是任务码却既没有 next 也没标 terminal:true')
    } else {
      if (e.next) bad.push(c + ' 是异常码却写了 next（异常不该自动往下走）')
    }
  }
  assert.deepEqual(bad, [], bad.join('；'))
})

test('④ 链闭合：每个 next 都指向表里存在的码', () => {
  const bad = []
  for (const c of codes()) {
    const n = entry(c).next
    if (n && !isKnown(n)) bad.push(c + ' → ' + n + '（不存在）')
  }
  assert.deepEqual(bad, [], bad.join('；'))
})

test('⑤ problemsOf：合法码无问题，未知码点名', () => {
  assert.deepEqual(problemsOf('110'), [])
  assert.ok(problemsOf('999').some((s) => /不在字典内/.test(s)))
  assert.ok(problemsOf('').some((s) => /空的/.test(s)))
})

test('⑥ CLI：查得到、查不到要 exit 3', () => {
  const ok = spawnSync(process.execPath, [CLI, '--code', '110'], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /RESEARCH_DOC/)
  assert.match(ok.stdout, /指令：/)

  const bad = spawnSync(process.execPath, [CLI, '--code', '999'], { encoding: 'utf8' })
  assert.equal(bad.status, 3, '未知码必须 exit 3：' + bad.stdout)
  assert.match(bad.stderr, /码不在字典内/)

  const usage = spawnSync(process.execPath, [CLI], { encoding: 'utf8' })
  assert.equal(usage.status, 2)
})
