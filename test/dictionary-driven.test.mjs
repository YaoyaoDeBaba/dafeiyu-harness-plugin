// 字典驱动（M8，2026-11-19）
//
// 目标：节点叫什么、这一节要干什么，全在 signals.json 里；改文案不该碰代码。
// 守两件事：
//   ① pipeline.mjs 里不许再有 title 字面量（节点的名字只能来自字典）；
//   ② 换一份字典 → 出的票面跟着变（证明"改表即改票面"，不是硬编码）。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PIPE = join(ROOT, 'harness', 'pipeline.mjs')
const DICT = join(ROOT, 'harness', 'signals.json')
const pipe = (args, env) => spawnSync(process.execPath, [PIPE, ...args], { encoding: 'utf8', env: { ...process.env, ...(env || {}) } })

function mkRun() {
  const dir = mkdtempSync(join(tmpdir(), 'sl-dict-'))
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'requirement.md'), '# 需求\n')
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'mid', maxRounds: 1, useCritic: false, resupply: false, probe: false }))
  writeFileSync(join(dir, 'research.json'), JSON.stringify({
    findings: [{ title: 'env', url: 'https://example.com/env', kind: 'environment', used: true, usedFor: '定了技术栈' }],
    extracted: [{ what: 'mean', value: 0.3, min: 0.2, max: 0.4 }],
  }))
  return dir
}

test('① pipeline.mjs 里没有 title 字面量（节点名只能来自字典）', () => {
  const src = readFileSync(PIPE, 'utf8')
  const hits = src.split(/\r?\n/).filter((l) => /title:\s*'/.test(l))
  assert.deepEqual(hits, [], '还有硬编码标题：\n' + hits.join('\n'))
})

test('② 换一份字典 → 票面的 title/instr 跟着变', () => {
  const d = JSON.parse(readFileSync(DICT, 'utf8'))
  d.codes['103'].title = '改过名的转译'
  d.codes['103'].instr = '这是一句被替换掉的指令，用来证明票面吃的是字典。'
  const alt = join(mkdtempSync(join(tmpdir(), 'sl-dict2-')), 'signals.json')
  writeFileSync(alt, JSON.stringify(d, null, 2))

  const dir = mkRun()
  const r = pipe(['step', '--run', dir], { SELFLOOP_DICT: alt })
  assert.equal(r.status, 10, r.stdout)
  const ticket = JSON.parse(readFileSync(join(dir, 'tickets', '1.2-translate1.json'), 'utf8'))
  assert.equal(ticket.title, '改过名的转译')
  assert.equal(ticket.instr, '这是一句被替换掉的指令，用来证明票面吃的是字典。')
})

test('③ 默认字典下，票面带上字典里的指令原文', () => {
  const dir = mkRun()
  pipe(['step', '--run', dir])
  const ticket = JSON.parse(readFileSync(join(dir, 'tickets', '1.2-translate1.json'), 'utf8'))
  const d = JSON.parse(readFileSync(DICT, 'utf8'))
  assert.equal(ticket.instr, d.codes['103'].instr)
  assert.equal(ticket.title, d.codes['103'].title)
})
