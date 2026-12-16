// 下单后程序自己把票送进会话（2026-11-19）
//
// 用户诊断：「下单后仍不会自己开跑 —— 没有程序向主 Agent Submit」。
// 这条判据守的是：/start 成功后必须真的调用一次投递口，且送进去的是
// 「run 目录 + 首节信号码 + 指令 + 怎么跑」，送不进去也要在回执里说明白（不许静默）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seedResearchStages } from './_research-fixture.mjs'

const stateDir = mkdtempSync(join(tmpdir(), 'sl-submit-state-'))
process.env.DSH_SELFLOOP_STATE = stateDir
const { routeHandlers, ROUTES } = await import('../lib/routes.js')

const runsRoot = mkdtempSync(join(tmpdir(), 'sl-submit-runs-'))
const sent = []

async function boot(opts = {}) {
  const cfg = { prefix: '/plugins/dsh-selfloop', runsRoot, notifyAgent: async (session, text) => { sent.push({ session, text }); return { ok: true } }, ...opts }
  const map = new Map(routeHandlers(cfg).map((h) => [h.path, h.handler]))
  const server = createServer((req, res) => {
    const h = map.get((req.url || '').split('?')[0])
    if (!h) { res.writeHead(404); res.end('{}'); return }
    h(req, res)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { port: server.address().port, close: () => new Promise((r) => server.close(r)) }
}

const post = async (port, path, body) => {
  const res = await fetch('http://127.0.0.1:' + port + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-selfloop': '1' }, body: JSON.stringify(body || {}) })
  return { status: res.status, body: await res.json() }
}
const get = async (port, path) => { const res = await fetch('http://127.0.0.1:' + port + path); return { status: res.status, body: await res.json() } }

test('① 下单成功后立刻向该会话提交首张票', async () => {
  sent.length = 0
  const s = await boot()
  try {
    const { status, body } = await post(s.port, ROUTES.start, { requirement: '做一个能出帧的星球场景，天空+地表+海', title: '提交自测单', session: 'sess-submit' })
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(sent.length, 1, '必须恰好提交一次')
    assert.equal(sent[0].session, 'sess-submit', '要送给下单的那个会话')
    const text = sent[0].text
    assert.ok(text.includes(body.runDir), '提交内容要带 run 目录：' + text.slice(0, 200))
    assert.ok(/信号码：010/.test(text), '要带首节信号码（1.1 = 010）')
    assert.ok(/量参考/.test(text), '要带字典里的指令')
    assert.ok(/step --run/.test(text), '要告诉它怎么拿票')

    assert.equal(body.submitted.ok, true)
    const rec = JSON.parse(readFileSync(join(body.runDir, 'order-submitted.json'), 'utf8'))
    assert.equal(rec.ok, true)
    assert.equal(rec.session, 'sess-submit')

    const st = await get(s.port, ROUTES.state + '?run=' + encodeURIComponent(body.runDir))
    assert.equal(st.body.submitted.ok, true, '/state 要能看出已提交')
  } finally { await s.close() }
})

test('② 没带会话 → 不瞎送，回执说清为什么不送', async () => {
  sent.length = 0
  const s = await boot()
  try {
    const { body } = await post(s.port, ROUTES.start, { requirement: '做一个能出帧的星球场景，天空+地表+海' })
    assert.equal(sent.length, 0, '没有会话就不该乱投')
    assert.equal(body.submitted.ok, false)
    assert.match(String(body.submitted.message), /会话/)
    assert.ok(existsSync(join(body.runDir, 'order-submitted.json')), '失败也要留痕')
  } finally { await s.close() }
})

test('③ 宿主没有投递口 → 回执点名缺什么（不许静默）', async () => {
  const s = await boot({ notifyAgent: undefined })
  try {
    const { body } = await post(s.port, ROUTES.start, { requirement: '做一个能出帧的星球场景，天空+地表+海', session: 'sess-x' })
    assert.equal(body.submitted.ok, false)
    assert.match(String(body.submitted.message), /program|prompt|提交/i)
  } finally { await s.close() }
})
