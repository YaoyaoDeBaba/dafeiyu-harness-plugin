#!/usr/bin/env node
// harness/advisor-dual.mjs —— 双顾问并行：豆包顾问 + Gemini 顾问（互不看见对方），两路收拢合并。
//
// 用法：node harness/advisor-dual.mjs --run <run目录> [--port <DSH Web 端口>] [--timeout 180000] [--dry]
// 退出码：0 成功（两路都交齐 + 合并写入 stages.advisorMerged）
//         2 前四段没查全 / 3 有一路或两路调用失败 / 1 自身错误
//
// 隔离纪律：
//   - advisor.mjs 的 buildPrompt 固定只读前四段（reality/domain/frontier/env），不会读 stages.advisor / advisorGemini；
//   - 两路各自写 --out 独立文件，不直接写 research.json（并发不互相覆盖）；收齐后由本进程一次写回；
//   - 幂等：已完整的那一路不再重调；两路齐了只差合并时当场合流，不发请求。

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ADVISOR_SIDES, isAdvisorSideComplete, mergeAdvisorResults } from './advisor-merge.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ADVISOR = join(HERE, 'advisor.mjs')
const STAGES = ['reality', 'domain', 'frontier', 'env']

function argOf(argv, name, dflt) {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt
}
const has = (argv, name) => argv.includes('--' + name)

function checkUpstream(stages) {
  const missing = []
  for (const key of STAGES) {
    const st = stages[key]
    if (!st) { missing.push(key + '（没交）'); continue }
    const pts = Array.isArray(st.keyPoints) ? st.keyPoints.filter((x) => String(x || '').trim()) : []
    if (pts.length === 0) missing.push(key + '（keyPoints 为空）')
  }
  return missing
}

function runOne(side, outFile, dir, port, timeoutMs) {
  return new Promise((resolveP) => {
    const args = [ADVISOR, '--run', dir, '--site', side.site, '--stage', side.key, '--out', outFile, '--timeout', String(timeoutMs), '--port', String(port)]
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += String(d) })
    child.stderr.on('data', (d) => { err += String(d) })
    const killer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, timeoutMs + 90_000)
    child.on('error', (e) => { clearTimeout(killer); resolveP({ side, status: 1, stdout: out, stderr: err + '\n' + String((e && e.message) || e) }) })
    child.on('close', (code) => { clearTimeout(killer); resolveP({ side, status: code == null ? 1 : code, stdout: out, stderr: err }) })
  })
}

async function main() {
  const argv = process.argv.slice(2)
  const runDir = argOf(argv, 'run', '')
  if (!runDir) { console.error('缺 --run <run目录>'); process.exit(1) }
  const dir = resolve(runDir)
  const researchPath = join(dir, 'research.json')
  if (!existsSync(researchPath)) { console.error('缺 ' + researchPath); process.exit(1) }
  const research = JSON.parse(readFileSync(researchPath, 'utf8'))
  const stages = research.stages && typeof research.stages === 'object' ? research.stages : {}
  const missing = checkUpstream(stages)
  if (missing.length > 0) {
    console.error('前四段没查全，顾问段不开工：' + missing.join('；'))
    process.exit(2)
  }

  const timeoutMs = Number(argOf(argv, 'timeout', '180000'))
  const port = argOf(argv, 'port', process.env.DSH_WEB_PORT || '')
  if (has(argv, 'dry')) {
    const { spawnSync } = await import('node:child_process')
    for (const side of ADVISOR_SIDES) {
      const r = spawnSync(process.execPath, [ADVISOR, '--run', dir, '--site', side.site, '--dry'], { encoding: 'utf8' })
      console.log('===== ' + side.label + '（' + side.site + '）提示词 =====')
      console.log(String(r.stdout || r.stderr || ''))
    }
    process.exit(0)
  }
  if (port === '') { console.error('缺 --port <DSH Web 端口>（或设 DSH_WEB_PORT）'); process.exit(1) }

  const outDir = join(dir, 'flow', 'advisors-raw')
  mkdirSync(outDir, { recursive: true })

  // 幂等：只补缺的那一路；已完整的一路不再打扰
  const todo = ADVISOR_SIDES.filter((s) => !isAdvisorSideComplete(stages[s.key]))
  if (todo.length === 0) console.log('两路顾问产物已存在，不重复调用')
  const results = todo.length === 0 ? [] : await Promise.all(todo.map((s) => runOne(s, join(outDir, s.site + '.json'), dir, port, timeoutMs)))

  // 成功的那一路先落盘（失败后重试只补缺的那一路）
  const fresh = JSON.parse(readFileSync(researchPath, 'utf8'))
  fresh.stages = fresh.stages && typeof fresh.stages === 'object' ? fresh.stages : {}
  for (const r of results) {
    const file = join(outDir, r.side.site + '.json')
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (isAdvisorSideComplete(parsed)) fresh.stages[r.side.key] = parsed
    } catch { /* 结果文件坏了按失败算 */ }
  }
  writeFileSync(researchPath, JSON.stringify(fresh, null, 2), 'utf8')

  const failed = results.filter((r) => r.status !== 0)
  if (failed.length > 0) {
    for (const r of results) {
      if (r.stdout && r.stdout.trim() !== '') console.log(r.stdout.trim())
      if (r.status !== 0) console.error('[' + r.side.label + '] ' + (r.stderr.trim() || ('exit ' + r.status)))
    }
    console.error('双顾问未交齐：' + failed.map((r) => r.side.label + '(exit ' + r.status + ')').join('、'))
    process.exit(3)
  }

  const d = fresh.stages.advisor
  const g = fresh.stages.advisorGemini
  if (!isAdvisorSideComplete(d) || !isAdvisorSideComplete(g)) {
    const bad = [['豆包', d], ['Gemini', g]].filter(([, x]) => !isAdvisorSideComplete(x)).map(([l]) => l).join('、')
    console.error('双顾问产物不完整：' + (bad || '未知') + '（回答太短 / 步骤不足 3 条）；下一轮会只补跑不完整的那一路')
    process.exit(3)
  }
  fresh.stages.advisorMerged = mergeAdvisorResults(d, g)
  writeFileSync(researchPath, JSON.stringify(fresh, null, 2), 'utf8')
  const m = fresh.stages.advisorMerged
  console.log('双顾问完成并合流：豆包 ' + d.rawText.length + ' 字/' + d.steps.length + ' 步 + Gemini ' + g.rawText.length + ' 字/' + g.steps.length + ' 步 → stages.advisorMerged（' + m.steps.length + ' 步）')
}

main().catch((e) => {
  console.error('[advisor-dual] ' + ((e && e.message) || String(e)))
  process.exit(1)
})
