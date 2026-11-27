// 程序向主 Agent 投递（2026-11-19）
//
// 这里守的是"投给谁、走哪条路、失败怎么说清"：
//   ① 会话正在跑 → 走 agent.inject（不打断当前回合）；
//   ② 会话空闲 → 走服务级 sessionController.prompt(request, signal)；
//   ③ 服务级没有时退命令级 commands.prompt(request, source) —— **必须带 source**；
//   ④ 全失败 → 返回 attempts，每一步的 code / reason 都在（上一版只回一句 "prompt rejected"，没法查）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeNotifyAgent } from '../lib/index.js'

const svc = (map) => (name) => map[name]

test('① 会话正在跑 → 用 agent.inject，不碰 prompt', async () => {
  const injected = []
  let prompted = 0
  const notify = makeNotifyAgent(svc({
    agents: { list: () => [{ id: 's1', status: 'running', inject: (m) => injected.push(m) }] },
    sessionController: { prompt: async () => { prompted += 1 } },
  }))
  const r = await notify('s1', '接单：跑 step')
  assert.equal(r.ok, true)
  assert.equal(injected.length, 1)
  assert.equal(injected[0].role, 'user')
  assert.equal(injected[0].content[0].type, 'text')
  assert.ok(injected[0].id, 'inject 必须带唯一 id（缺 id 会把会话历史写坏）')
  assert.equal(prompted, 0, '能 inject 就不该再走 prompt')
})

test('② 会话空闲 → 走服务级 prompt(request, signal)', async () => {
  const calls = []
  const notify = makeNotifyAgent(svc({
    agents: { list: () => [] },
    sessionController: { prompt: async (request, signal) => { calls.push({ request, hasSignal: !!signal }) } },
  }))
  const r = await notify('s2', '接单：跑 step')
  assert.equal(r.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].request.sessionId, 's2')
  assert.equal(calls[0].request.mode, 'queue')
  assert.deepEqual(calls[0].request.content, [{ type: 'text', text: '接单：跑 step' }])
  assert.equal(calls[0].hasSignal, true, '服务级 prompt 需要 AbortSignal')
})

test('③ 服务级不可用 → 命令级必须带 source（不带就是上一版的 bug）', async () => {
  const seen = []
  const notify = makeNotifyAgent(svc({
    agents: { list: () => [] },
    sessionController: { commands: { prompt: async (request, source) => { seen.push({ request, source }) } } },
  }))
  const r = await notify('s3', '接单')
  assert.equal(r.ok, true)
  assert.equal(seen.length, 1)
  assert.ok(seen[0].source && seen[0].source.kind === 'user', '命令级 prompt 的第二个参数是 source，不能是 undefined')
  assert.equal(seen[0].source.rpcId, seen[0].request.requestId)
})

test('④ 全失败 → 回执带 code / reason，能定位是谁的锅', async () => {
  const err = Object.assign(new Error('prompt rejected'), {
    code: 'session/agent-busy',
    details: { reason: 'TypeError: cannot read x' },
  })
  const notify = makeNotifyAgent(svc({
    agents: { list: () => [] },
    sessionController: { prompt: async () => { throw err } },
  }))
  const r = await notify('s4', '接单')
  assert.equal(r.ok, false)
  assert.match(String(r.message), /session\/agent-busy/)
  assert.match(String(r.message), /cannot read x/)
  const steps = r.attempts.map((a) => a.step)
  assert.ok(steps.includes('sessionController.prompt(queue)'))
  assert.ok(steps.includes('sessionController.prompt(steer)'), 'queue 失败后要换 steer 再试一次')
})
