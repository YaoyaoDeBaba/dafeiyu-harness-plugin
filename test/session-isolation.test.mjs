// 每个会话一个订单（2026-11-19 复查）
//
// 客户端现在能拿到「当前选中会话」了；服务端这一侧必须真的把它们分开：
// A 下单后，B 的 /state 不能看到 A 的单（更不许回落到"最近一个 run"）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seedResearchStages } from './_research-fixture.mjs'

const stateDir = mkdtempSync(join(tmpdir(), 'sl-iso-state-'))
process.env.DSH_SELFLOOP_STATE = stateDir
const { routeHandlers, ROUTES } = await import('../lib/routes.js')
const runsRoot = mkdtempSync(join(tmpdir(), 'sl-iso-runs-'))

async function boot() {
  const sent = []
  const cfg = { prefix: '/plugins/dsh-selfloop', runsRoot, notifyAgent: async (s, x) => { sent.push({ s, x }); return { ok: true } } }
  const map = new Map(routeHandlers(cfg).map((h) => [h.path, h.handler]))
  const server = createServer((req, res) => {
    const h = map.get((req.url || '').split('?')[0])
    if (!h) { res.writeHead(404); res.end('{}'); return }
    h(req, res)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { port: server.address().port, sent, close: () => new Promise((r) => server.close(r)) }
}
const post = async (port, path, body) => {
  const res = await fetch('http://127.0.0.1:' + port + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-selfloop': '1' }, body: JSON.stringify(body || {}) })
  return { status: res.status, body: await res.json() }
}
const get = async (port, path) => { const res = await fetch('http://127.0.0.1:' + port + path); return { status: res.status, body: await res.json().catch(() => null) } }

test('A 下单后，B 看不到 A 的单；各自提交给自己的会话', async () => {
  const s = await boot()
  try {
    const a = await post(s.port, ROUTES.start, { requirement: 'A 会话的单：做一个能出帧的星球场景', session: 'sess-A' })
    assert.equal(a.status, 200)
    assert.equal(a.body.submitted.ok, true)
    assert.equal(s.sent.filter((x) => x.s === 'sess-A').length, 1, '提交给 A')

    const aState = await get(s.port, ROUTES.state + '?session=sess-A')
    assert.equal(aState.status, 200)
    assert.equal(aState.body.run.dir, a.body.runDir, 'A 看到自己的单')

    const bState = await get(s.port, ROUTES.state + '?session=sess-B')
    assert.equal(bState.status, 404, 'B 没有单就不该看到任何 run（更不许回落到最近 run）')
    assert.equal(bState.body.error, 'no-active-run')

    const b = await post(s.port, ROUTES.start, { requirement: 'B 会话的单：另一件完全不相干的事', session: 'sess-B' })
    assert.equal(b.status, 200)
    assert.notEqual(b.body.runDir, a.body.runDir)

    const a2 = await get(s.port, ROUTES.state + '?session=sess-A')
    assert.equal(a2.body.run.dir, a.body.runDir, 'B 下单后 A 的单不变')
    const b2 = await get(s.port, ROUTES.state + '?session=sess-B')
    assert.equal(b2.body.run.dir, b.body.runDir, 'B 看到自己刚下的单')
  } finally { await s.close() }
})
