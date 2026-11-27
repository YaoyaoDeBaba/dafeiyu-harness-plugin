// 肥鱼接单 端到端（2026-11-19）
//
// 走的是 UI 真正用的那组 HTTP 路由（lib/routes.js 的 handle），把「下单 → 待接手 → 开跑」整条走一遍。
// 守的是：写接口必须带 x-selfloop、需求太短要拒、同一会话只许一单、/state 只列人干的节点、
// 交付前不开吐槽窗、以及 step 之后五段式产物与票面字段（code/instr/executor）真的齐。
import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { allNodes } from '../harness/pipeline.mjs'
import { handle } from '../lib/routes.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PREFIX = '/plugins/dsh-selfloop'

test('接单全流程：下单 → 409 → /state → /window → step 推进', async () => {
  const runsRoot = mkdtempSync(join(tmpdir(), 'sl-e2e-'))
  const srv = http.createServer((req, res) => {
    Promise.resolve(handle(req.method, req.url, req, res, { prefix: PREFIX, runsRoot })).then((hit) => {
      if (!hit) { res.statusCode = 404; res.end('{"ok":false}') }
    }).catch((e) => { res.statusCode = 500; res.end(JSON.stringify({ error: String(e) })) })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = 'http://127.0.0.1:' + srv.address().port + PREFIX
  const post = async (route, body, headers = {}) => {
    const r = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-selfloop': '1', ...headers }, body: JSON.stringify(body) })
    return { status: r.status, json: await r.json().catch(() => null) }
  }
  const get = async (route) => { const r = await fetch(base + route); return { status: r.status, json: await r.json().catch(() => null) } }

  try {
    // 写接口必须带 x-selfloop
    const noHeader = await post('/start', { requirement: 'xxxxxxxxxx' }, { 'x-selfloop': '0' })
    assert.equal(noHeader.status, 403)
    assert.equal(noHeader.json.error, 'missing-x-selfloop')

    // 需求太短
    assert.equal((await post('/start', { requirement: '短' })).status, 400)

    // 下单
    const requirement = '接单自测：造一个能出帧的星球场景，天空+地表+海，手机竖屏看不出弧度'
    const start = await post('/start', { requirement, title: '接单自测单', session: 'sess-e2e' })
    assert.equal(start.status, 200, JSON.stringify(start.json))
    const runDir = start.json.runDir
    for (const f of ['order.json', 'order-pending.json', 'budget.json', 'requirement.md']) {
      assert.ok(existsSync(join(runDir, f)), '下单后缺 ' + f)
    }
    assert.ok(existsSync(join(runDir, 'stages')) && existsSync(join(runDir, 'tickets')))

    // 同一会话只许一单
    const busy = await post('/start', { requirement, session: 'sess-e2e' })
    assert.equal(busy.status, 409)
    assert.equal(busy.json.error, 'session-busy')

    // /state：只列人干的节点，内部闸只报数量
    const st = await get('/state?run=' + encodeURIComponent(runDir))
    assert.equal(st.status, 200)
    const nodes = st.json.nodes || []
    assert.ok(nodes.length > 25, '节点太少：' + nodes.length)
    const inner = nodes.filter((n) => String(n.id).endsWith('-gate') && n.id !== '1.6-gate')
    assert.deepEqual(inner, [], '内部闸不该出现在 /state')
    assert.ok((st.json.virtualNodes || 0) >= 25, 'virtualNodes 没报出来')
    assert.equal(st.json.currentNode.id, '1.1-preflight')
    assert.equal(st.json.currentNode.title, '量参考 / 建骨架', '节点标题应来自信号字典')

    // 未过滤的节点表里不许有 A→A
    const full = allNodes(runDir).nodes
    const badPair = []
    for (let i = 1; i < full.length; i += 1) {
      if (full[i].kind !== 'program' && full[i - 1].kind !== 'program') badPair.push(full[i - 1].id + '→' + full[i].id)
    }
    assert.deepEqual(badPair, [], '出现 agent 直连：' + badPair.join('、'))

    // 交付前不开吐槽窗
    const win = await get('/window?run=' + encodeURIComponent(runDir))
    assert.equal(win.json.open, false)

    // 开跑：给一份实测分布，1.1 应当过闸并推进到 1.2
    writeFileSync(join(runDir, 'research.json'), JSON.stringify({ findings: [], extracted: [{ what: 'mean', value: 0.3, min: 0.2, max: 0.4 }] }))
    const r = spawnSync(process.execPath, [join(ROOT, 'harness', 'pipeline.mjs'), 'step', '--run', runDir], { encoding: 'utf8' })
    assert.equal(r.status, 10, '应当停在 1.2（主 Agent 做初轮转译）：' + r.stdout)
    assert.ok(existsSync(join(runDir, 'flow', '1.1-preflight', 'out.json')), '五段式产物缺失')

    const ticket = JSON.parse(readFileSync(join(runDir, 'tickets', '1.2-translate1.json'), 'utf8'))
    assert.equal(ticket.code, '103')
    assert.ok(ticket.instr && ticket.instr.length > 8, '票面要带字典里的指令')
    assert.equal(ticket.executor, 'main')

    const st2 = await get('/state?run=' + encodeURIComponent(runDir))
    assert.equal(st2.json.currentNode.id, '1.2-translate1')
  } finally {
    srv.close()
  }
})
