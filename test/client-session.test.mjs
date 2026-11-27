// 每个会话一个肥鱼接单实例（2026-11-19）
//
// 用户报：「依然是整个 DSH 所有会话共用一个肥鱼接单」。
// 根因：会话键的探测链里 boot/DOM/URL 都拿不到时，落到 localStorage 的**随机键**——
// 那个键在所有会话里是同一个，于是全站共用一个实例。
// 现在先问宿主「当前选中哪个会话」（uiSession.current 的 binding 快照），拿不到才回落。
//
// 判据：键随当前会话变、切换后立刻生效（不许缓存）、两条权威链路都拿不到时才回落、且永不返回空串。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')

function loadClient() {
  globalThis.window = globalThis
  const el = () => ({
    dataset: {}, style: {}, className: '', innerHTML: '', value: '',
    appendChild() {}, addEventListener() {}, setAttribute() {}, remove() {},
    querySelector: () => null,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  })
  globalThis.document = {
    getElementById: () => null,
    createElement: el,
    querySelector: () => null,
    activeElement: null,
    head: { appendChild() {} },
    body: { appendChild() {} },
  }
  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) })
  globalThis.setInterval = () => 0
  globalThis.clearInterval = () => {}
  globalThis.setTimeout = () => 0
  globalThis.clearTimeout = () => {}
  const reactStub = { createElement: (type, props) => ({ type, props }) }
  let exported = null
  globalThis.__ModuleLoader__ = {
    load({ id, factory }) {
      assert.equal(id, 'dsh-selfloop', '外壳 id 不对')
      exported = factory((name) => (name === 'react' ? reactStub : {}))
    },
  }
  const require = createRequire(import.meta.url)
  require(join(ROOT, 'dist', 'client.cjs'))
  assert.ok(exported && exported.__ui, 'bundle 没导出 __ui 测试面')
  return exported
}

const ui = loadClient().__ui

test('① 会话键跟着「当前选中会话」走，切换后立刻变', () => {
  let id = 'sess-a'
  ui.setCtx({ uiSession: { current: { getSnapshot: () => ({ key: id }) } } })
  assert.equal(ui.sessionKey(), 'sess-a')
  id = 'sess-b'
  assert.equal(ui.sessionKey(), 'sess-b', '切换会话必须立刻生效（不许缓存第一次的）')
})

test('② 没有 uiSession 时退回 sessions.list 的 current', () => {
  ui.setCtx({ sessions: { list: { getSnapshot: () => ({ current: 'sess-list' }) } } })
  assert.equal(ui.sessionKey(), 'sess-list')
})

test('③ 两条权威链路都拿不到才回落，且永不返回空串', () => {
  ui.setCtx(null)
  const k = ui.sessionKey()
  assert.equal(typeof k, 'string')
  assert.ok(k.length > 0, '空串会让服务端回落到全局指针 → 串单')
})
