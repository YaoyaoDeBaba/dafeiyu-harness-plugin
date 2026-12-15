/**
 * 串行五段调查：前四段 + 豆包顾问（2026-12-16 用户定的改版）。
 *
 * 为什么单一测：豆包段是**唯一一个把外部 AI 的答复原样带进施工链**的环节。
 * 它一旦被摘要化，主 Agent 就会二次转述，转述一次掉一层（用户实测：DS 会擅自阉割缩水）。
 * 所以这三条判据钉的都是「不许摘要」这件事。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(HERE + rel, 'utf8')

test('五段调查：节点表里 advisor 排在 env 之后、总闸之前', () => {
  const src = read('harness/pipeline.mjs')
  const iEnv = src.indexOf("{ key: 'env'")
  const iAdv = src.indexOf("{ key: 'advisor'")
  assert.ok(iEnv > 0, 'env 段要在表里')
  assert.ok(iAdv > iEnv, 'advisor 必须排在 env 之后（它是综合者，前四段没查完它没料）')
  assert.match(src, /id: '1\.3e-advisor', code: '114'/)
})

test('五段调查：豆包段档位是 1 —— 只要开机就跑', () => {
  const src = read('harness/pipeline.mjs')
  assert.match(src, /key: 'advisor'[^}]*tier: 1/, '顾问段不能因为 tier 被跳过')
})

test('豆包段闸：rawText 不许为空、不许太短（摘要化 = 失败）', () => {
  const src = read('harness/pipeline.mjs')
  assert.match(src, /if \(key === 'advisor'\)/)
  assert.match(src, /rawText 为空（豆包答复要原样存，不许只留摘要）/)
  assert.match(src, /rawText 只有 ' \+ raw\.length \+ ' 字/, '短于 300 字要拦')
  assert.match(src, /steps 只有 ' \+ steps\.length \+ ' 条/)
  assert.match(src, /inputsFrom 只有 ' \+ from\.length \+ ' 条/)
})

test('豆包段票面：提问模板写死在票里，不让主 Agent 现场编', () => {
  const src = read('harness/tickets.mjs')
  assert.match(src, /'1\.3e-advisor':/)
  assert.match(src, /请给一份\*\*完整的技术（编程）实现方案\*\*/, '固定问法要在票里')
  assert.match(src, /摘要化 = 失败/, '票面要明确禁止摘要')
})

test('任务码字典：111(env) -> 114(advisor) -> 120(absorb) 流转打通', () => {
  const dict = JSON.parse(read('harness/signals.json'))
  assert.equal(dict.codes['111'].next, '114', '环境段的下一段必须是顾问段')
  assert.equal(dict.codes['114'].next, '120', '顾问段的下一段必须回到吸收')
  assert.equal(dict.codes['114'].name, 'RESEARCH_ADVISOR')
})
test('豆包顾问段是 program 不是 worker（方案 B：程序自己调，不派子代理）', () => {
  const src = read('harness/pipeline.mjs')
  // 节点表里 advisor 带 program 标记
  assert.match(src, /key: 'advisor'[^}]*program: 'advisor'/, 'advisor 必须带 program 标记')
  // 且走的是 program 分支（push 的是 kind: program）
  assert.match(src, /if \(st\.program === 'advisor'\)/, '要有 program 分支')
  assert.match(src, /kind: 'program', code: st\.code, stageKey: st\.key,/, '顾问节点 kind 必须是 program')
  // 执行函数存在
  assert.match(src, /^  advisorRan\(dir, node\) \{/m, '要有 advisorRan 执行函数')
  assert.match(src, /spawnSync\(process\.execPath, \[script/, '要真的去跑 advisor.mjs')
})
