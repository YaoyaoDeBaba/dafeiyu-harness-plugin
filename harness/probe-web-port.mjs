// harness/probe-web-port.mjs —— 找本机 DSH Web 端口（顾问段要用它调 /vision/web/ask）
//
// 为什么单独一个文件：塞进 `node -e` 的字符串要经过 pipeline.mjs 的模板、spawnSync 的参数两层转义，
// 实际跑的时候引号全乱了（2026-12-16 现场：探测恒返回空）。落成文件就没有转义问题。
//
// 输出：命中的端口号（一行），找不到就输出空。

import http from 'node:http'
import { execFileSync } from 'node:child_process'

const PATH = '/api/dsh-remote-dafeiyu/vision/web/status'
const TIMEOUT_MS = 900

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
function probe(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: PATH, timeout: TIMEOUT_MS }, (res) => {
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
// 并发探，比串行快一个数量级（29 个端口串行要 26 秒）
const hits = await Promise.all(ports.map((p) => probe(p)))
const found = hits.find((p) => p > 0)
process.stdout.write(found ? String(found) : '')
