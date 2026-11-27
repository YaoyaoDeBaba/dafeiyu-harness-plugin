// 通用表单：状态里能被界面看见、能提交、能落盘（2026-11-20）
//
// 来由：人节点（用户评审）以前既没有表、也没有界面 —— 用户只能口头说，agent 手抄 JSON，
// 没人喊 agent 就整条链停在"等人"。这套判据守的是「表单在界面上是真能填的」：
// GET /state 里要有 form，POST /form-submit 能把值写进 forms/<node>.json。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { routeHandlers, ROUTES } from '../lib/routes.js'
import { allNodes } from '../harness/pipeline.mjs'
import { blankForm } from '../harness/forms.mjs'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sl-formroute-'))
  for (const d of ['stages', 'tickets', 'forms']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(dir, 'order.json'), JSON.stringify({ title: '表单自测单', session: 'sess-form' }))
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'low', maxRounds: 1, useCritic: true, userReview: true, resupply: false, probe: false }))
  const { nodes } = allNodes(dir)
  const idx = nodes.findIndex((n) => n.kind === 'human')
  assert.ok(idx > 0, '预算 userReview=true 时应当有人节点')
  for (const n of nodes.slice(0, idx)) {
    writeFileSync(join(dir, 'stages', n.id + '.json'), JSON.stringify({ stage: n.id, status: 'done', at: '2026-01-01T00:00:00.000Z' }))
  }
  const humanId = nodes[idx].id
  writeFileSync(join(dir, 'forms', humanId + '.json'), JSON.stringify(blankForm(humanId), null, 2))
  return { dir, humanId }
}

async function boot(dir) {
  const handlers = routeHandlers({ prefix: '/plugins/dsh-selfloop', runDir: dir })
  const map = new Map(handlers.map((h) => [h.path, h.handler]))
  const server = createServer((req, res) => {
    const h = map.get((req.url || '').split('?')[0])
    if (!h) { res.writeHead(404); res.end('{}'); return }
    h(req, res)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const call = (method, path, body) => new Promise((resolve, reject) => {
    // 写接口要 x-selfloop:1（回环守卫），否则 403
    const headers = body ? { 'content-type': 'application/json', 'x-selfloop': '1' } : {}
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let s = ''
      res.on('data', (c) => { s += c })
      res.on('end', () => { try { resolve({ status: res.statusCode, data: JSON.parse(s || '{}') }) } catch { resolve({ status: res.statusCode, data: null }) } })
    })
    req.on('error', reject)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
  return { call, close: () => server.close() }
}

test('① /state 里带着当前节点的表单（界面据此画卡片）', async () => {
  const { dir, humanId } = fixture()
  const { call, close } = await boot(dir)
  try {
    const r = await call('GET', ROUTES.state)
    assert.equal(r.status, 200)
    assert.ok(r.data.form, '状态里必须有 form 字段')
    assert.equal(r.data.form.node, humanId)
    assert.ok(Array.isArray(r.data.form.fields) && r.data.form.fields.length >= 3, '字段要带全')
    assert.equal(r.data.form.filled, false, '空表不算填好')
  } finally { close() }
})

test('② 提交部分值：落盘、仍算未填满', async () => {
  const { dir, humanId } = fixture()
  const { call, close } = await boot(dir)
  try {
    const r = await call('POST', ROUTES.formSubmit, { node: humanId, values: { seen: 'shots/a.png' } })
    assert.equal(r.status, 200)
    assert.equal(r.data.filled, false)
    const form = JSON.parse(readFileSync(join(dir, 'forms', humanId + '.json'), 'utf8'))
    assert.equal(form.fields.find((f) => f.id === 'seen').value, 'shots/a.png')
  } finally { close() }
})

test('③ 提交全部值：标记 filled=true（票泵看到变化就会续推）', async () => {
  const { dir, humanId } = fixture()
  const { call, close } = await boot(dir)
  try {
    const blank = blankForm(humanId)
    const values = {}
    for (const f of blank.fields) {
      values[f.id] = f.type === 'enum' ? '接受交付（注明差距）' : f.type === 'list' ? ['一条意见'] : 'v'
    }
    const r = await call('POST', ROUTES.formSubmit, { node: humanId, values })
    assert.equal(r.status, 200)
    assert.equal(r.data.filled, true)
    const state = await call('GET', ROUTES.state)
    assert.equal(state.data.form.filled, true)
  } finally { close() }
})

test('④ 提交到「不是当前节点」的表 → 409（不许隔空改别人的表）', async () => {
  const { dir } = fixture()
  const { call, close } = await boot(dir)
  try {
    const r = await call('POST', ROUTES.formSubmit, { node: '2.4b-userreview-r9', values: { seen: 'x' } })
    assert.equal(r.status, 409)
  } finally { close() }
})

test('UI 提交的表要打 filledBy=user；agent 直接改的由 pipeline 标 agent', async () => {
  // 2026-11-23 U6：2.4b 被 agent 口头问完直接写文件，事后分不清是不是用户真拍的板。
  const src = (await import('node:fs')).readFileSync(new URL('../lib/routes.js', import.meta.url), 'utf8')
  assert.match(src, /filledBy = 'user'/, 'form-submit 路由必须打 user 标记')
  const pipe = (await import('node:fs')).readFileSync(new URL('../harness/pipeline.mjs', import.meta.url), 'utf8')
  assert.match(pipe, /function stampFormProvenance/, 'pipeline 必须有来源标记函数')
  assert.match(pipe, /filledBy = 'agent'/, 'agent 代填要标 agent')
})

test('只有 human 节点的表才会作为「待你填表」发给用户', async () => {
  // 2026-11-24 真机：worker 节点（调查员）的表也被弹给用户了，用户问「这不是调查员负责的活吗」。
  const s = (await import('node:fs')).readFileSync(new URL('../lib/routes.js', import.meta.url), 'utf8')
  assert.ok(s.includes("kind === 'human') ? currentFormOf"), 'state.form 必须只给 human 节点')
})

test('面板表单卡必须带验收方法：state.form.accept 从 verify/deliver 派生', async () => {
  // 2026-11-24 用户：『有表单了，但没给验收方法（例如 html 链接）』
  const fs2 = (await import('node:fs'))
  const s = fs2.readFileSync(new URL('../lib/routes.js', import.meta.url), 'utf8')
  assert.ok(s.includes('acceptBriefOf'), 'routes 必须有 acceptBriefOf')
  assert.ok(s.includes('accept }'), 'state.form 必须带 accept 字段')
  const c = fs2.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(c.includes('acc.preview'), '客户端必须渲染 preview 链接')
  assert.ok(c.includes('acc.shots'), '客户端必须渲染关键帧')
  assert.ok(c.includes('acc.fail'), '客户端必须渲染未过判据')
})

test('评审贴图：有 form-attach 路由，且客户端有贴图入口与粘贴处理', async () => {
  // 2026-11-25 用户：评审意见要支持贴图，且图能被订单录入被 agent 使用。
  const f2 = (await import('node:fs'))
  const r = f2.readFileSync(new URL('../lib/routes.js', import.meta.url), 'utf8')
  assert.ok(r.includes("route === 'form-attach'"), 'routes 必须有 form-attach')
  assert.ok(r.includes('user-review-'), '图片必须落到 refs/user-review-<node>/ 下')
  const c = f2.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(c.includes('attach-file'), '客户端要有「贴图」按钮')
  assert.ok(c.includes('attachImageToForm'), '客户端要有上传函数')
  assert.ok(c.includes("addEventListener('paste'"), '要支持 Ctrl+V 粘贴截图')
})
