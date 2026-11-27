// 评审贴图：/form-attach 必须真的被注册上（2026-11-26）
//
// 来由：这条路由 2026-11-25 就写在 handle() 里了，但**没加进 ROUTES 表**，
// 而宿主是按 ROUTES 逐个注册 exact handler 的 ⇒ 请求根本到不了插件，POST 落到
// 别处返回 405，客户端 res.json() 解析失败、只剩 `bad-json`，界面看起来就是
// 「点了没反应」。用户连着两次贴图失败都没看到任何提示。
//
// 这套判据守三件事：
//   ① ROUTES 里必须有 form-attach（否则永远是 404/405，代码写了也白写）
//   ② 真发一张图能落盘到 refs/user-review-<node>/，并回相对路径
//   ③ 非图片 / 超限 / 坏 dataURL 要回**能看懂的**错误（不许静默）
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { routeHandlers, ROUTES } from '../lib/routes.js'

// 1x1 透明 PNG
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sl-attach-'))
  for (const d of ['stages', 'tickets', 'forms', 'refs']) mkdirSync(join(dir, d), { recursive: true })
  return { dir, node: '2.4b-userreview-r1' }
}

async function boot(dir) {
  const handlers = routeHandlers({ prefix: '/plugins/dsh-selfloop', runDir: dir })
  const map = new Map(handlers.map((h) => [h.path, h.handler]))
  const server = createServer((req, res) => {
    const h = map.get((req.url || '').split('?')[0])
    if (!h) { res.writeHead(405); res.end('405'); return }
    h(req, res)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const call = (method, path, body) => new Promise((resolve, reject) => {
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

test('① ROUTES 里必须有 form-attach（这条丢了 = 界面贴图永远失败）', () => {
  assert.ok(ROUTES.formAttach, 'ROUTES.formAttach 缺失：宿主不会注册这条路由')
  assert.equal(ROUTES.formAttach, '/plugins/dsh-selfloop/form-attach')
  const handlers = routeHandlers({})
  assert.ok(handlers.some((h) => h.path === ROUTES.formAttach), 'routeHandlers 里要真的出现这条')
})

test('② 发一张图：落盘到 refs/user-review-<node>/ 并回相对路径', async () => {
  const { dir, node } = fixture()
  const { call, close } = await boot(dir)
  try {
    const r = await call('POST', ROUTES.formAttach, { node, name: 'paste.png', data: 'data:image/png;base64,' + PNG_1X1 })
    assert.equal(r.status, 200)
    assert.equal(r.data.ok, true)
    assert.match(r.data.path, /^refs\/user-review-2\.4b-userreview-r1\/attach-.*\.png$/)
    const abs = join(dir, r.data.path)
    assert.ok(existsSync(abs), '文件要真的写下去')
    assert.equal(readFileSync(abs).length, Buffer.from(PNG_1X1, 'base64').length)
  } finally { close() }
})

test('③ 坏输入要回能看懂的错误，不许静默', async () => {
  const { dir, node } = fixture()
  const { call, close } = await boot(dir)
  try {
    const noNode = await call('POST', ROUTES.formAttach, { name: 'a.png', data: 'data:image/png;base64,' + PNG_1X1 })
    assert.equal(noNode.status, 400)
    assert.equal(noNode.data.error, 'bad-attach')
    const notImg = await call('POST', ROUTES.formAttach, { node, name: 'a.png', data: 'data:text/plain;base64,aGk=' })
    assert.equal(notImg.status, 400)
    assert.equal(notImg.data.error, 'bad-attach')
  } finally { close() }
})
