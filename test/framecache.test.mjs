// test/framecache.test.mjs —— 抓帧缓存（U2）的回归
//
// 守的事：缓存是"省时间"的工具，最怕**拿旧帧骗判据**。所以这里不测"能跑"，
// 而是测三件能证明它没骗人的事：
//   · 同 key（url + params + codeHash）第二次**不跑抓帧命令**就给出同一张帧（命中）；
//   · codeHash / url / params 任一变化 → key 变 → 重拍（失效）；
//   · 缓存文件被改过或抓帧没产出 → 绝不返回旧帧（宁可抛错）。
// 抓帧命令用 node -e 假命令（真的往 SELFLOOP_FRAME_OUT 写东西），不依赖浏览器。
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const { cachedCapture, cacheKey, defaultCacheDir, framePath, indexPath, readIndex } = await import('../harness/framecache.mjs')

const tmp = (tag) => mkdtempSync(join(tmpdir(), 'sl-framecache-' + tag + '-'))

/** 假抓帧命令：把"这帧是什么 + 本次 key 前缀"写进 outPath（证明命令拿到的是这次的口径）。 */
const fakeCapture = (text) => [process.execPath, '-e',
  "require('fs').writeFileSync(process.env.SELFLOOP_FRAME_OUT, " + JSON.stringify(text) + " + ':' + process.env.SELFLOOP_FRAME_KEY.slice(0, 12))"]

/** 只留一个"我跑过"的标记文件：用来证明命中时抓帧命令确实没被调用。 */
const spyCapture = (marker) => [process.execPath, '-e',
  'require("fs").writeFileSync(' + JSON.stringify(marker) + ', "ran")']

// ── ① 未命中 → 命中：命中路径不许再跑抓帧命令，且拷出来的是同一张帧 ──
test('① 同 key 第二次直接命中：不跑抓帧命令、拷出同一张帧、索引记账', () => {
  const dir = tmp('hit')
  const cache = join(dir, 'cache')
  const out1 = join(dir, 'shots', 'a.png')
  const r1 = cachedCapture({
    url: 'http://127.0.0.1:1/p.html', params: { lightSteps: 6, sigma: 2 }, codeHash: 'code-h1',
    outPath: out1, captureCmd: fakeCapture('FRAME'), cacheDir: cache,
  })
  assert.equal(r1.hit, false, '第一次必须是未命中（缓存里还没有）')
  assert.match(r1.sha, /^[0-9a-f]{64}$/, 'sha 必须是 sha256 十六进制')
  assert.ok(existsSync(out1), '未命中时抓帧产物必须落到 outPath')
  assert.equal(readFileSync(out1, 'utf8'), 'FRAME:' + r1.key.slice(0, 12), '假命令要拿到本次 key')

  const marker = join(dir, 'capture-ran.txt')
  const out2 = join(dir, 'shots', 'b.png')
  const r2 = cachedCapture({
    // 参数键序故意换一下：缓存键必须与键序无关
    url: 'http://127.0.0.1:1/p.html', params: { sigma: 2, lightSteps: 6 }, codeHash: 'code-h1',
    outPath: out2, captureCmd: spyCapture(marker), cacheDir: cache,
  })
  assert.equal(r2.hit, true, '同 url/params/codeHash 必须命中')
  assert.equal(r2.key, r1.key, '参数键序不该影响 key')
  assert.equal(r2.sha, r1.sha, '命中的 sha 必须与原来那张一致')
  assert.equal(existsSync(marker), false, '命中时不许再跑抓帧命令（省时就是靠这个）')
  assert.equal(readFileSync(out2, 'utf8'), readFileSync(out1, 'utf8'), '命中要拷出同一张帧')

  const idx = readIndex(cache)
  const e = idx.entries[r1.key]
  assert.ok(e, '索引里要有这条 key')
  assert.equal(e.url, 'http://127.0.0.1:1/p.html')
  assert.deepEqual(e.params, { lightSteps: 6, sigma: 2 })
  assert.equal(e.codeHash, 'code-h1')
  assert.equal(e.file, framePath(cache, r1.key), '帧文件按 key 落在 frames/ 下')
  assert.equal(e.hits, 1)
  assert.deepEqual(idx.stats, { hits: 1, misses: 1 })
  assert.ok(existsSync(indexPath(cache)), '索引写在 <cacheDir>/index.json')
})

// ── ② 失效：codeHash / url / params 任一变化都必须重拍 ──
test('② codeHash / url / params 变了就重拍（不是拿旧帧凑）', () => {
  const dir = tmp('inval')
  const cache = join(dir, 'cache')
  const base = { url: 'http://h/p.html', params: { a: 1 }, codeHash: 'h1', cacheDir: cache }
  const r0 = cachedCapture(Object.assign({}, base, { outPath: join(dir, 's0.png'), captureCmd: fakeCapture('V0') }))
  const r1 = cachedCapture(Object.assign({}, base, { codeHash: 'h2', outPath: join(dir, 's1.png'), captureCmd: fakeCapture('V1') }))
  const r2 = cachedCapture(Object.assign({}, base, { url: 'http://h/other.html', outPath: join(dir, 's2.png'), captureCmd: fakeCapture('V2') }))
  const r3 = cachedCapture(Object.assign({}, base, { params: { a: 2 }, outPath: join(dir, 's3.png'), captureCmd: fakeCapture('V3') }))
  for (const [i, r] of [r0, r1, r2, r3].entries()) {
    assert.equal(r.hit, false, '第 ' + i + ' 次应该是未命中')
    assert.equal(readFileSync(join(dir, 's' + i + '.png'), 'utf8'), 'V' + i + ':' + r.key.slice(0, 12), '第 ' + i + ' 次必须真的重拍')
  }
  const keys = new Set([r0.key, r1.key, r2.key, r3.key])
  assert.equal(keys.size, 4, '三样输入任一变化都要换 key')
  const idx = readIndex(cache)
  assert.equal(Object.keys(idx.entries).length, 4, '索引里应有 4 条（每个口径一条）')
  assert.equal(idx.stats.misses, 4)
})

// ── ③ 缓存帧被动过（截断/改写）→ 绝不返回它，重拍 ──
test('③ 缓存文件被改过就当未命中重拍（不拿可疑帧骗判据）', () => {
  const dir = tmp('corrupt')
  const cache = join(dir, 'cache')
  const opts = { url: 'http://h/p.html', params: {}, codeHash: 'h1', cacheDir: cache }
  const r0 = cachedCapture(Object.assign({}, opts, { outPath: join(dir, 'a.png'), captureCmd: fakeCapture('ORIG') }))
  const cached = framePath(cache, r0.key)
  writeFileSync(cached, 'TAMPERED', 'utf8')
  const out1 = join(dir, 'b.png')
  const r1 = cachedCapture(Object.assign({}, opts, { outPath: out1, captureCmd: fakeCapture('RECAP') }))
  assert.equal(r1.hit, false, '被改过的缓存必须重拍')
  assert.equal(readFileSync(out1, 'utf8'), 'RECAP:' + r1.key.slice(0, 12))
  assert.notEqual(readFileSync(cached, 'utf8'), 'TAMPERED', '缓存文件要被重拍结果覆盖')
  // 缓存文件被删了也一样
  const out2 = join(dir, 'c.png')
  writeFileSync(cached, '', 'utf8')
  const r2 = cachedCapture(Object.assign({}, opts, { outPath: out2, captureCmd: fakeCapture('RECAP2') }))
  assert.equal(r2.hit, false, '空缓存文件必须重拍')
})

// ── ④ 抓帧失败 / 没产出 → 抛错（不许"没帧也算跑完"） ──
test('④ 抓帧命令失败或没产出帧 → 抛错，且不留半截缓存', () => {
  const dir = tmp('fail')
  const cache = join(dir, 'cache')
  const common = { url: 'http://h/p.html', params: {}, codeHash: 'h1', outPath: join(dir, 'x.png'), cacheDir: cache }
  assert.throws(
    () => cachedCapture(Object.assign({}, common, { captureCmd: [process.execPath, '-e', 'process.exit(3)'] })),
    /退出码 3/, '抓帧命令非 0 退出必须抛错')
  assert.throws(
    () => cachedCapture(Object.assign({}, common, { captureCmd: [process.execPath, '-e', '0'] })),
    /没有产出帧/, '命令成功但没写帧也必须抛错')
  assert.throws(
    () => cachedCapture(Object.assign({}, common, { captureCmd: [join(dir, 'no-such-cmd.exe')] })),
    /起不来/, '命令不存在要说得清')
  assert.throws(() => cachedCapture(Object.assign({}, common, { captureCmd: null })), /captureCmd/, '未命中却没给抓帧命令要抛错')
  assert.throws(() => cachedCapture({ url: 'http://h/p.html' }), /outPath/, '缺 outPath 要抛错')
  const idx = readIndex(cache)
  assert.deepEqual(Object.keys(idx.entries), [], '失败的抓帧不许在索引里留半截条目')
})

// ── ⑤ SELFLOOP_FRAMECACHE 覆盖默认目录；默认路径稳定 ──
test('⑤ SELFLOOP_FRAMECACHE 覆盖缓存目录（defaultCacheDir 与 cachedCapture 都认）', () => {
  const dir = tmp('env')
  const override = join(dir, 'my-cache')
  assert.equal(defaultCacheDir({ SELFLOOP_FRAMECACHE: override }), resolve(override), '环境变量指向的目录要归一成绝对路径')
  assert.ok(defaultCacheDir({}).endsWith(join('.dsh', 'dsh-selfloop', 'framecache')), '默认落在 ~/.dsh/dsh-selfloop/framecache')

  const old = process.env.SELFLOOP_FRAMECACHE
  process.env.SELFLOOP_FRAMECACHE = override
  try {
    const r = cachedCapture({ url: 'http://h/p.html', params: { k: 1 }, codeHash: 'h1', outPath: join(dir, 'a.png'), captureCmd: fakeCapture('ENV') })
    assert.equal(r.hit, false)
    assert.ok(existsSync(indexPath(override)), '索引必须写在覆盖后的目录里')
    assert.ok(existsSync(join(override, 'frames', r.key + '.png')), '帧文件也要落在覆盖后的目录里')
  } finally {
    if (old === undefined) delete process.env.SELFLOOP_FRAMECACHE
    else process.env.SELFLOOP_FRAMECACHE = old
  }
})

// ── ⑥ key 的性质：确定性、64 位十六进制、三样缺一不可 ──
test('⑥ cacheKey：确定 + 键序无关 + 三样输入缺一不可', () => {
  const k = cacheKey({ url: 'u', params: { a: 1, b: { c: 2, d: 3 } }, codeHash: 'h' })
  assert.match(k, /^[0-9a-f]{64}$/)
  assert.equal(cacheKey({ url: 'u', params: { b: { d: 3, c: 2 }, a: 1 }, codeHash: 'h' }), k, '嵌套参数的键序也不许影响 key')
  assert.notEqual(cacheKey({ url: 'u2', params: { a: 1, b: { c: 2, d: 3 } }, codeHash: 'h' }), k)
  assert.notEqual(cacheKey({ url: 'u', params: { a: 1, b: { c: 2, d: 4 } }, codeHash: 'h' }), k)
  assert.notEqual(cacheKey({ url: 'u', params: { a: 1, b: { c: 2, d: 3 } }, codeHash: 'h2' }), k)
})

// ── ⑦ 命令模板里的 {out} 会被替换成本次输出路径（抓帧脚本靠它知道写哪） ──
test('⑦ captureCmd 的 {out} 占位符替换成本次 outPath', () => {
  const dir = tmp('placeholder')
  const out = join(dir, 'deep', 'shot.png')
  const r = cachedCapture({
    url: 'http://h/p.html', params: {}, codeHash: 'h1', outPath: out, cacheDir: join(dir, 'cache'),
    captureCmd: [process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1], "VIA-OUT")', '{out}'],
  })
  assert.equal(r.hit, false)
  assert.equal(readFileSync(out, 'utf8'), 'VIA-OUT', '{out} 必须展开成本次 outPath')
})
