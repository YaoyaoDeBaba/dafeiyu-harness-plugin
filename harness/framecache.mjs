// harness/framecache.mjs —— 抓帧缓存（U2，2026-11-23 复盘）
//
// 为什么有它：SwiftShader 下单帧约 4.9s，一轮"4 变体 + 7 组 A/B + 3 帧"≈60~90s，三轮≈5 分钟纯渲染。
// 而这 5 分钟里**大部分帧是同一张图**：参数没变、页面代码没变，只是又抓了一遍。
// 缓存的口径必须证明"帧只由这三样决定"，否则命中就是拿旧帧骗判据：
//   key = sha256(url + params + codeHash)
//     url       页面地址（含 query 里被写死的部分）
//     params    这次要调的那组旋钮（**键序无关**，排序后再哈希）
//     codeHash  页面/着色器源码的哈希（代码一改，旧帧立刻全废）
// 只要这三样一样，帧就该是同一张 —— 这是本模块唯一的假设，所以三样缺一不可。
//
// 用法：
//   import { cachedCapture } from './framecache.mjs'
//   const r = await cachedCapture({
//     url: page.url, params: { lightSteps: 6 }, codeHash,
//     outPath: join(runDir, 'shots', 'r1-c1.png'),
//     captureCmd: [process.execPath, 'harness/capture.mjs', '{out}', '--url', page.url],
//   })
//   r.hit === true  → 这一帧是从缓存拷出来的（r.sha 是帧内容的 sha256）
//
// cacheDir 默认 ~/.dsh/dsh-selfloop/framecache，SELFLOOP_FRAMECACHE 可覆盖。
// 索引写在 <cacheDir>/index.json（key → url/params/codeHash/文件/sha/时间/命中次数），帧写在 <cacheDir>/frames/<key>.png。
// 索引只用来"记账 + 判断命中"，命中时仍会重算 sha 比对：缓存文件被人动过也能看出来。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const INDEX_VERSION = 'framecache/1'

/** 缓存根目录：SELFLOOP_FRAMECACHE > ~/.dsh/dsh-selfloop/framecache。 */
export function defaultCacheDir(env = process.env || {}) {
  const fromEnv = env.SELFLOOP_FRAMECACHE
  if (fromEnv !== undefined && fromEnv !== null && String(fromEnv).trim()) return resolve(String(fromEnv).trim())
  let home = env.USERPROFILE || env.HOME
  if (!home) { try { home = homedir() } catch { home = '' } }
  return join(home || '.', '.dsh', 'dsh-selfloop', 'framecache')
}

/** 参数键序无关的规范化：{b:1,a:2} 与 {a:2,b:1} 必须是同一个 key。 */
function canonical(v) {
  if (v === null) return 'null'
  const t = typeof v
  if (t === 'number' || t === 'boolean') return JSON.stringify(v)
  if (t === 'string') return JSON.stringify(v)
  if (t === 'undefined') return 'null'
  if (t === 'function') return 'null'
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  const keys = Object.keys(v).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}'
}

/** key = sha256(url + params + codeHash)：三样一起决定"这一帧是不是同一张"。 */
export function cacheKey({ url, params, codeHash } = {}) {
  const digest = canonical([String(url === undefined || url === null ? '' : url), params === undefined ? {} : params, String(codeHash === undefined || codeHash === null ? '' : codeHash)])
  return createHash('sha256').update(digest).digest('hex')
}

export function indexPath(cacheDir) { return join(cacheDir, 'index.json') }
export function framePath(cacheDir, key) { return join(cacheDir, 'frames', key + '.png') }

/** 读索引；坏了就当空索引（缓存损坏不该让整轮跑不动）。 */
export function readIndex(cacheDir) {
  const file = indexPath(cacheDir)
  const empty = { version: INDEX_VERSION, entries: {}, stats: { hits: 0, misses: 0 } }
  if (!existsSync(file)) return empty
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'))
    if (!j || typeof j !== 'object') return empty
    return {
      version: String(j.version || INDEX_VERSION),
      entries: j.entries && typeof j.entries === 'object' && !Array.isArray(j.entries) ? j.entries : {},
      stats: {
        hits: Number(j.stats && j.stats.hits) || 0,
        misses: Number(j.stats && j.stats.misses) || 0,
      },
    }
  } catch { return empty }
}

/** 原子写索引（先写 .tmp 再 rename）：半截 JSON 会让下一轮把整个缓存当空。 */
export function writeIndex(cacheDir, idx) {
  mkdirSync(cacheDir, { recursive: true })
  const file = indexPath(cacheDir)
  const tmp = file + '.' + process.pid + '.tmp'
  writeFileSync(tmp, JSON.stringify(idx, null, 2), 'utf8')
  renameSync(tmp, file)
  return file
}

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function nonEmptyFile(file) {
  try { return statSync(file).isFile() && statSync(file).size > 0 } catch { return false }
}

/** captureCmd 里的占位符：{out}=这次要写出的路径，{key}=缓存键，{cache}=缓存里的帧路径。 */
function expand(value, vars) {
  return String(value).replace(/\{(out|key|cache)\}/g, (m, k) => vars[k] ?? m)
}

/**
 * 抓一帧（命中则直接拷）。
 * @param {object} o
 * @param {string} o.url
 * @param {object} [o.params]
 * @param {string} o.outPath       这轮要写出的帧路径（命中时从缓存拷到这里）
 * @param {string} o.codeHash      页面/着色器源码哈希
 * @param {string|string[]} [o.captureCmd] 未命中时执行的抓帧命令（数组=argv，字符串=走 shell）
 * @param {string} [o.cacheDir]    默认 defaultCacheDir()
 * @param {string} [o.cwd]         抓帧命令的工作目录
 * @param {object} [o.env]         额外环境变量（另外会注入 SELFLOOP_FRAME_KEY / SELFLOOP_FRAME_OUT）
 * @param {number} [o.timeoutMs]   单次抓帧超时（默认 10 分钟）
 * @returns {{hit:boolean, sha:string, key:string, file:string, cached:string}}
 */
export function cachedCapture(o = {}) {
  const outPath = o.outPath ? resolve(String(o.outPath)) : ''
  if (!outPath) throw new Error('cachedCapture 需要 outPath（这轮要写出的帧路径）')
  const cacheDir = o.cacheDir ? resolve(String(o.cacheDir)) : defaultCacheDir()
  const key = cacheKey({ url: o.url, params: o.params, codeHash: o.codeHash })
  const cachedFrame = framePath(cacheDir, key)
  const idx = readIndex(cacheDir)
  const entry = idx.entries[key]

  // ── 命中：索引里有 + 帧文件还在 + sha 对得上 → 直接拷 ──
  if (entry && entry.file === cachedFrame && nonEmptyFile(cachedFrame)) {
    const sha = sha256File(cachedFrame)
    if (!entry.sha || entry.sha === sha) {
      mkdirSync(dirname(outPath), { recursive: true })
      copyFileSync(cachedFrame, outPath)
      entry.sha = sha
      entry.hits = (Number(entry.hits) || 0) + 1
      entry.lastHitAt = new Date().toISOString()
      idx.stats = { hits: (Number(idx.stats && idx.stats.hits) || 0) + 1, misses: Number(idx.stats && idx.stats.misses) || 0 }
      writeIndex(cacheDir, idx)
      return { hit: true, sha, key, file: outPath, cached: cachedFrame }
    }
    // sha 对不上 = 缓存文件被改过/截断：当未命中重拍（绝不拿一张来路不明的帧去骗判据）
  }

  // ── 未命中：跑抓帧命令 ──
  if (!o.captureCmd) throw new Error('缓存未命中，且没给 captureCmd（抓不了帧）：key=' + key)
  const vars = { out: outPath, key, cache: cachedFrame }
  mkdirSync(dirname(outPath), { recursive: true })
  const env = Object.assign({}, process.env, o.env || {}, { SELFLOOP_FRAME_KEY: key, SELFLOOP_FRAME_OUT: outPath })
  let res
  if (Array.isArray(o.captureCmd)) {
    const argv = o.captureCmd.map((x) => expand(x, vars))
    if (!argv.length) throw new Error('captureCmd 是空数组')
    res = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', cwd: o.cwd, env, timeout: o.timeoutMs || 600000 })
  } else {
    res = spawnSync(expand(o.captureCmd, vars), { encoding: 'utf8', cwd: o.cwd, env, shell: true, timeout: o.timeoutMs || 600000 })
  }
  const tail = (s) => String(s || '').trim().split(/\r?\n/).slice(-4).join(' / ').slice(0, 300)
  if (res.error) throw new Error('抓帧命令起不来：' + (res.error.message || String(res.error)))
  if (res.status !== 0) throw new Error('抓帧命令退出码 ' + res.status + '：' + (tail(res.stderr) || tail(res.stdout) || '(没有输出)'))
  const resTail = tail(res.stderr) || tail(res.stdout)
  if (!nonEmptyFile(outPath)) throw new Error('抓帧命令没有产出帧：' + outPath + (resTail ? '（输出：' + resTail + '）' : ''))

  // ── 记缓存 + 记索引 ──
  mkdirSync(dirname(cachedFrame), { recursive: true })
  copyFileSync(outPath, cachedFrame)
  const sha = sha256File(cachedFrame)
  idx.entries[key] = {
    key,
    url: o.url === undefined || o.url === null ? '' : String(o.url),
    params: o.params === undefined ? {} : o.params,
    codeHash: String(o.codeHash === undefined || o.codeHash === null ? '' : o.codeHash),
    file: cachedFrame,
    sha,
    bytes: statSync(cachedFrame).size,
    createdAt: new Date().toISOString(),
    hits: 0,
  }
  idx.stats = { hits: Number(idx.stats && idx.stats.hits) || 0, misses: (Number(idx.stats && idx.stats.misses) || 0) + 1 }
  writeIndex(cacheDir, idx)
  return { hit: false, sha, key, file: outPath, cached: cachedFrame }
}
