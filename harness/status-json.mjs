#!/usr/bin/env node
// harness/status-json.mjs —— 把 pipeline 的进度输出成 JSON，给 UI 消费。
//
// 为什么不在 UI 那边解析 `pipeline status` 的文本：那串是给人看的（对齐、中文字宽、问题缩进），
// 一旦格式微调 UI 就崩。这里复用同一个 allNodes/currentNode，输出结构化数据，两边都不脆。
//
// 用法：node harness/status-json.mjs --run <run目录>
// 输出：{ ok, dir, budget, current, counts, nodes[] }

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { allNodes, currentNode } from './pipeline.mjs'

function argOf(argv, name, dflt) {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt
}

const argv = process.argv.slice(2)
const runDir = argOf(argv, 'run', '')
if (runDir === '') {
  console.log(JSON.stringify({ ok: false, error: '缺 --run <run目录>' }))
  process.exit(1)
}
const dir = resolve(runDir)
if (!existsSync(dir)) {
  console.log(JSON.stringify({ ok: false, error: 'run 目录不存在: ' + dir }))
  process.exit(1)
}

let data
try {
  data = allNodes(dir)
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: '读 pipeline 状态失败: ' + String((e && e.message) || e).slice(0, 200) }))
  process.exit(1)
}

const { budget, nodes } = data
const r = currentNode(dir)
const signals = (r && r.signals) || {}

// 被 2.5-decide 的 stop 截断的轮次标记成 skipped，与 status 的口径一致
let stopAt = 0
for (const k of Object.keys(signals)) {
  const m = k.match(/^2\.5-decide-r(\d+)$/)
  if (m && signals[k] && signals[k].action === 'stop') stopAt = Math.max(stopAt, Number(m[1]))
}

const rows = nodes.map((n) => {
  const s = signals[n.id]
  const rm = String(n.id).match(/-r(\d+)$/)
  const skipped = !!(rm && stopAt > 0 && (Number(rm[1]) > stopAt || (Number(rm[1]) === stopAt && /^2\.(6|7)-/.test(String(n.id)))))
  /*
   * 信号里的 status 只有 done / failed 两种，但 **failed 有两种含义**：
   * pipeline 打回时写的是 { status:'failed', blocked, retry }：
   *   - blocked:false → 还能重来（reworkUpstream），是**重试中间态**，几秒后会被 done 覆盖；
   *   - blocked:true  → 重试次数到顶，真卡住，要人介入。
   * 早先这里一律算 failed，于是界面上闪一下吓人的红「失败 1」，其实人家正在重跑。
   */
  let status
  if (skipped) status = 'skipped'
  else if (!s) status = 'pending'
  else if (s.status === 'done') status = 'done'
  else if (s.status === 'failed') status = s.blocked === false ? 'retrying' : 'failed'
  else status = String(s.status || 'pending')
  return {
    id: n.id,
    kind: n.kind,
    title: n.title || '',
    status,
    problems: s && Array.isArray(s.problems) ? s.problems.map((p) => String(p)) : [],
  }
})

const counts = {
  total: rows.length,
  done: rows.filter((x) => x.status === 'done').length,
  failed: rows.filter((x) => x.status === 'failed').length,
  retrying: rows.filter((x) => x.status === 'retrying').length,
  skipped: rows.filter((x) => x.status === 'skipped').length,
}

console.log(JSON.stringify({
  ok: true,
  dir,
  budget: budget || {},
  current: r && r.node ? { id: r.node.id, kind: r.node.kind, title: r.node.title || '' } : null,
  counts,
  nodes: rows,
  at: new Date().toISOString(),
}))