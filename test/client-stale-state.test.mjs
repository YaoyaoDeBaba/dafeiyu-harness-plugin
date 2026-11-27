// 单被删掉之后，客户端必须立刻忘记它（2026-11-19）
//
// 用户实测："单已删掉，点开胶囊还是那张卡住不动的订单，也下不了新单（提示当前单进行中）"。
// 根因：/state 返回 404（no-active-run）被当成普通错误吞掉，store.state 保留旧值 ——
// 于是胶囊继续画旧单、orderLive 继续拦下单。这里守：404 → 状态清空 → 回到「＋ 肥鱼接单」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
let mode = 'none'          // none = 404；live = 有一单在跑

function loadClient() {
  globalThis.window = globalThis
  const el = () => ({
    dataset: {}, style: {}, className: '', innerHTML: '', value: '',
    appendChild() {}, addEventListener() {}, setAttribute() {}, remove() {},
    querySelector: () => null,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  })
  globalThis.document = { getElementById: () => null, createElement: el, querySelector: () => null, activeElement: null, head: { appendChild() {} }, body: { appendChild() {} } }
  globalThis.setInterval = () => 0
  globalThis.clearInterval = () => {}
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/client-report')) return { ok: true, status: 200, json: async () => ({ ok: true }) }
    if (mode === 'none') return { ok: false, status: 404, json: async () => ({ ok: false, error: 'no-active-run' }) }
    return { ok: true, status: 200, json: async () => ({ ok: true, run: { dir: 'r', name: 'r' }, orderState: 'running', nodes: [], currentNode: null }) }
  }
  const reactStub = { createElement: (type, props) => ({ type, props }) }
  let exported = null
  globalThis.__ModuleLoader__ = { load({ id, factory }) { exported = factory((n) => (n === 'react' ? reactStub : {})) } }
  const require = createRequire(import.meta.url)
  require(join(ROOT, 'dist', 'client.cjs'))
  return exported
}

const ui = loadClient().__ui

test('① 服务端没有单（404）→ 客户端状态清空，胶囊回到「＋ 肥鱼接单」', async () => {
  mode = 'live'
  await ui.refresh()
  assert.equal(ui.chipClickAction(), 'panel', '有单时点胶囊应打开面板')

  mode = 'none'
  await ui.refresh()
  assert.equal(ui.state(), null, '没单了就必须把 stale state 清掉')
  assert.equal(ui.chipClickAction(), 'composer', '没单时点胶囊应进入接单模式')
})

test('② 再下新单（有单）→ 又能显示在跑', async () => {
  mode = 'live'
  await ui.refresh()
  assert.equal(ui.chipClickAction(), 'panel')
})
