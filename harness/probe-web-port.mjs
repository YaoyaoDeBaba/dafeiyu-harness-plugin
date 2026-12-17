// harness/probe-web-port.mjs —— 找本机 DSH Web 端口（顾问段要用它调 /websearch/web/ask）
//
// 为什么单独一个文件：塞进 `node -e` 的字符串要经过 pipeline.mjs 的模板、spawnSync 的参数两层转义，
// 实际跑的时候引号全乱了（2026-12-16 现场：探测恒返回空）。落成文件就没有转义问题。
//
// 输出：命中的端口号（一行），找不到就输出空。

import http from 'node:http'
import { execFileSync } from 'node:child_process'

const PATH = '/api/dsh-remote-dafeiyu/websearch/web/status'
/*
 * 单端口超时 20 秒（2026-12-16 现场改）。
 *
 * 早先是 900ms，依据是「这条路由平时 2ms 就回」。但它**冷启动会起一次无头浏览器**，
 * 实测要 10 秒以上（DSH 刚重启、或上一次调用隔久了就会冷）。900ms 直接判死，
 * 表现为顾问段报「找不到 DSH Web 端口」，而其实端口就在那儿。
 *
 * 代价可控：探针是**并发**探所有监听端口的，其它端口瞬间 connection refused，
 * 总耗时约等于那个真正命中的端口自己的耗时。
 */
const TIMEOUT_MS = 20_000

function loopbackPorts() {
  const raw = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' })
  const out = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line.includes('LISTENING')) continue
    if (!line.includes('127.0.0.1:')) continue
    const m = line.match(/127\.0\.0\.1:(\d+)/)
    if (!m) continue
    const port = Number(m[1])
    if (port > 1024 && port < 65535) out.push(port)
  }
  return Array.from(new Set(out))
}

/**
 * 探一个端口：**不光看 200，还要验内容是我们的路由**。
 *
 * 2026-12-16 现场踩到：别的 node 服务在 8932 上对任意路径都回 200，
 * 只看状态码会把它们认成 DSH，顾问段就会往一个不相干的服务上发豆包提问。
 */
function probe(port, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: PATH, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) { res.resume(); resolve(0); return }
      let body = ''
      let size = 0
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        size += chunk.length
        if (size > 64_000) { req.destroy(); resolve(0) }
        else body += chunk
      })
      res.on('end', () => {
        // 我们的路由一定回 { ok:true, sites:[...] }；别的服务不会有 sites[]
        let ok = false
        try {
          const j = JSON.parse(body)
          ok = j && j.ok === true && Array.isArray(j.sites)
        } catch {
          ok = false
        }
        resolve(ok ? port : 0)
      })
    })
    req.on('error', () => resolve(0))
    req.on('timeout', () => { req.destroy(); resolve(0) })
  })
}

const ports = loopbackPorts()

/**
 * 跑一轮并发探测，**第一个命中就返回**（不是等所有端口）。
 *
 * 为什么要「先到先得」：有些端口会接受连接但永不回包，等齐就得白等到超时。
 * 我们只要一个 DSH 端口，所以命中即可收工。
 */
function round(timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    let pending = ports.length
    if (pending === 0) { resolve(0); return }
    for (const port of ports) {
      probe(port, timeoutMs).then((hit) => {
        if (settled) return
        if (hit > 0) { settled = true; resolve(hit); return }
        pending -= 1
        if (pending === 0) { settled = true; resolve(0) }
      })
    }
  })
}

// 第一轮短超时：浏览器热的时候这条路由 2ms 就回，绝大多数情况这一轮就命中，
// 免得每次都白等 20 秒。只有冷启动（无头浏览器要现起）才走第二轮。
let found = await round(900)
if (found === 0) found = await round(TIMEOUT_MS)
process.stdout.write(found ? String(found) : '')
