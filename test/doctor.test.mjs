// test/doctor.test.mjs —— harness/doctor.mjs（引擎自检）自己的回归
//
// 守的事：doctor 是"检查引擎不变量"的工具，它自己必须先是可信的 ——
//   · 它得跑得通、给得出七条结论、退出码和汇总一致（否则 CI 里没人敢用它）；
//   · 它得真的会红：把字典里一个码删掉，它必须点名那个码（不是永远绿）；
//   · 它断言的形式契约（表单 key 归一、空表逐字段报未填）必须真的成立；
//   · 它报的"指纹敏感性"必须与独立实测一致（doctor 不许说谎）。
// 仓库当前允许有 FAIL（doctor 会如实报），所以这里断言的是**自洽性**与**检测能力**，不是"仓库必须全绿"。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DOCTOR = join(ROOT, 'harness', 'doctor.mjs')
const { runDoctor, formKeys, fingerprintProbe } = await import('../harness/doctor.mjs')
const forms = await import('../harness/forms.mjs')

const doctorCli = (args = []) => spawnSync(process.execPath, [DOCTOR, ...args], { encoding: 'utf8', cwd: ROOT, timeout: 300000 })
const tmp = (tag) => mkdtempSync(join(tmpdir(), 'sl-doctor-' + tag + '-'))
const linesOf = (s) => String(s || '').split(/\r?\n/).filter(Boolean)

/** 与 doctor 内部同口径的"填满一个字段"（测试要独立判，不借 doctor 的实现）。 */
function fillValue(field) {
  const t = String((field && field.type) || 'text')
  if (t === 'list') return Array.from({ length: Math.max(1, Number(field.minItems) || 1) }, (_, i) => '条目' + (i + 1))
  if (t === 'number') return 1
  if (t === 'enum') return Array.isArray(field.options) && field.options.length ? field.options[0] : 'x'
  if (t === 'bool') return true
  return '填好了'
}

// ── ① doctor 在仓库根上跑得通：七条检查各一行、汇总自洽、退出码与失败数一致 ──
// （说明：仓库当前确实有真实 FAIL，所以这里不能硬断言 exit 0 —— 断言的是"退出码说得清自己"。
//   等 FAIL 修完，这个用例自然就走 exit 0 那条分支。）
test('① doctor 跑得通：七条检查都有结论、汇总行自洽、退出码与失败数一致', () => {
  const r = doctorCli()
  assert.equal(r.error, undefined, 'doctor 起不来：' + String(r.error))
  const lines = linesOf(r.stdout)
  const rows = lines.filter((l) => /^\[(OK|WARN|FAIL)\] /.test(l))
  assert.equal(rows.length, 7, '应有七条静态检查，实际：\n' + r.stdout + '\n' + r.stderr)
  for (const name of ['信号码闭环', '表单可发', '票面与产物自洽', '判据有量法或显式 noMetric', '规则有回归', '无绝对盘符路径', '输入指纹敏感']) {
    assert.ok(rows.some((l) => l.includes(name)), '缺检查项「' + name + '」：\n' + r.stdout)
  }
  const summary = lines.find((l) => l.startsWith('doctor: '))
  assert.ok(summary, '末尾必须有一行汇总：\n' + r.stdout)
  const m = /^doctor: 7 项检查，(\d+) 失败，(\d+) 警告$/.exec(summary)
  assert.ok(m, '汇总行格式不对：' + summary)
  const fails = Number(m[1])
  assert.equal(fails, rows.filter((l) => l.startsWith('[FAIL]')).length, '汇总的失败数与逐行不一致')
  assert.equal(r.status, fails > 0 ? 1 : 0, '退出码必须与失败数一致（有 FAIL → 1，全过 → 0），实际 ' + r.status)
})

// ── ② 会红：把字典里一个码删掉（临时副本，不碰原文件）→ doctor 必须点名那个码 ──
test('② 临时副本删掉字典里一个码 → 报 FAIL 且点名该码', () => {
  const copy = tmp('root')
  for (const sub of ['harness', 'lib', 'skills', 'test']) {
    const from = join(ROOT, sub)
    if (existsSync(from)) cpSync(from, join(copy, sub), { recursive: true })
  }
  const dictPath = join(copy, 'harness', 'signals.json')
  const dict = JSON.parse(readFileSync(dictPath, 'utf8'))
  const victim = '111'  // pipeline 的 1.3a-reality 正在用它
  assert.ok(dict.codes[victim], '夹具前提：字典里本该有 ' + victim)
  delete dict.codes[victim]
  writeFileSync(dictPath, JSON.stringify(dict, null, 2), 'utf8')

  const r = doctorCli(['--root', copy])
  assert.equal(r.status, 1, '删了码必须 exit 1：\n' + r.stdout + r.stderr)
  const bad = linesOf(r.stdout).find((l) => l.startsWith('[FAIL] 信号码闭环'))
  assert.ok(bad, '应有一条 FAIL 点名「信号码闭环」：\n' + r.stdout)
  assert.ok(bad.includes(victim), '报错要点名被删掉的码 ' + victim + '：' + bad)
  // 原仓库的字典没被碰过
  const orig = JSON.parse(readFileSync(join(ROOT, 'harness', 'signals.json'), 'utf8'))
  assert.ok(orig.codes[victim], '原仓库信号字典不许被测试改动')
})

// ── ③ 表单 key 归一：带轮次后缀的节点 id 必须落回不带后缀的表单 key ──
test('③ 表单 key 归一：-r2 之类的轮次后缀不影响 hasForm/blankForm', () => {
  assert.equal(forms.formKey('2.5-decide-r2'), '2.5-decide')
  assert.equal(forms.formKey('2.3-verify-r12'), '2.3-verify')
  assert.equal(forms.formKey('2.2a-split-r1'), '2.2a-split')
  assert.equal(forms.formKey('1.10-translate3'), '1.10-translate3', '本来就没有后缀的 id 不许被改')
  assert.equal(forms.formKey('1.1-preflight'), '1.1-preflight')
  assert.equal(forms.formKey(''), '')
  assert.equal(forms.formKey(null), '')

  assert.equal(forms.hasForm('2.5-decide-r7'), true, '带后缀的 id 也要查得到表')
  const blank = forms.blankForm('2.3-verify-r3')
  assert.ok(blank && Array.isArray(blank.fields) && blank.fields.length > 0, 'blankForm 非空')
  assert.equal(blank.stage, '2.3-verify-r3', '表头记的是真实节点 id')
  assert.equal(forms.hasForm('9.9-not-a-node-r1'), false)
  assert.equal(forms.blankForm('9.9-not-a-node-r1'), null)
})

// ── ④ 空表必须逐字段报未填（一个字段都不许漏），填满必须放行 ──
test('④ 空表 checkForm 报全字段；填满则放行（覆盖 FORMS 里每一个键）', () => {
  const keys = formKeys(ROOT)
  assert.ok(keys.length >= 8, 'FORMS 里应解析出多个表单键，实际 ' + keys.length)
  for (const key of keys) {
    const id = key + '-r2'
    const blank = forms.blankForm(id)
    assert.ok(blank, key + '：blankForm 为空')
    const dir = tmp('form')
    forms.writeBlankForm(dir, id)
    const empty = forms.checkForm(dir, id)
    const required = blank.fields.filter((x) => x.optional !== true)
    assert.ok(empty.length >= required.length, key + '：空表报的问题比必填字段还少（' + empty.length + ' < ' + required.length + '）')
    for (const f of blank.fields.filter((x) => x.optional !== true)) {
      assert.ok(empty.some((p) => String(p).includes(f.label)), key + '：空表漏报字段「' + f.id + '」/「' + f.label + '」→ ' + JSON.stringify(empty))
    }
    // 填满 = 放行：表填了也过不去，等于把门焊死
    const filled = Object.assign({}, blank, { fields: blank.fields.map((x) => Object.assign({}, x, { value: fillValue(x) })) })
    writeFileSync(join(dir, 'forms', id + '.json'), JSON.stringify(filled, null, 2), 'utf8')
    assert.deepEqual(forms.checkForm(dir, id), [], key + '：填满了仍被挡')
  }
})

// ── ⑤ 指纹必须对"输入类"文件敏感 ──
// 说明：forms/ 是否敏感取决于 lib/pump.js 的实现，仓库当前由别人在改，所以这里断言两件事：
//   (a) user-review.json 与"已交活阶段"必须敏感（这是票泵推进的命门）；
//   (b) doctor 报的 forms 敏感性必须与独立实测一致 —— doctor 不许说谎、也不许永远绿。
test('⑤ 临时 run：改 user-review / 已交活阶段必须改变指纹；forms 结论与实测一致', async () => {
  const probe = await fingerprintProbe(ROOT)
  assert.equal(probe.stable, true, '同一状态连测两次指纹就不一样（pump.json 被重写也不该影响）')
  assert.equal(probe.sensitive.userReview, true, '改 user-review.json 必须改变指纹（否则用户评审提交后不推进）')
  assert.equal(probe.sensitive.doneStage, true, '某轮交活（done 阶段）必须改变指纹（否则交完不推进）')

  const report = await runDoctor({ root: ROOT })
  const row = report.results.find((x) => x.name === '输入指纹敏感')
  assert.ok(row, 'doctor 必须有「输入指纹敏感」这一条')
  const measured = row.detail && row.detail.probe
  assert.ok(measured && measured.sensitive, 'doctor 要把实测结果放在 detail 里（否则无法复核）')
  assert.equal(Boolean(measured.sensitive.forms), Boolean(probe.sensitive.forms), 'doctor 报的 forms 敏感性与独立实测不一致')
  if (!probe.sensitive.forms) {
    assert.equal(row.status, 'FAIL', 'forms 不敏感时这一条必须是 FAIL（不能默默放过）')
    assert.ok(String(row.reason).includes('forms'), 'FAIL 的原因要点名 forms：' + row.reason)
  }
})

// ── ⑥ 指纹不许对"抖动文件"敏感（否则票泵自己把自己顶到 blocked） ──
test('⑥ 改 shots/*.png 与 failed 阶段 → 指纹不变（volatile 不许自激）', async () => {
  const probe = await fingerprintProbe(ROOT)
  assert.equal(probe.sensitive.shots, false, '改截图不该改变指纹（执行员每抓一帧就把票泵顶一轮）')
  assert.equal(probe.sensitive.failedStage, false, '改 failed 阶段不该改变指纹（失败信号每 tick 重写 → 一路刷到 blocked）')
})

// ── ⑦ 现场检查：--run 要能抓到"交了活表没填"和"证据包引用了不存在的帧" ──
test('⑦ --run 现场检查：交活无表单、证据包引用的帧不存在 → 报 FAIL', () => {
  const dir = tmp('runctl')
  mkdirSync(join(dir, 'stages'), { recursive: true })
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ research: 'low', maxRounds: 1, useCritic: false, userReview: false, resupply: false, probe: false }), 'utf8')
  const done = (id, code) => writeFileSync(join(dir, 'stages', id + '.json'), JSON.stringify({ stage: id, status: 'done', code, by: 'pipeline', at: new Date().toISOString() }), 'utf8')
  // 2.1-plan 是带表的 manager 节点：交了活却没交表
  done('1.1-preflight', '010'); done('1.1-preflight-gate', '013'); done('1.2-translate1', '103')
  done('1.7-absorb', '120'); done('1.8-translate2', '121'); done('1.9-confirm', '130'); done('1.10-translate3', '131')
  done('1.10-translate3-gate', '013'); done('2.1-plan-r1', '300')
  writeFileSync(join(dir, 'verify.json'), JSON.stringify({ runs: true, visible: true, servedSha: 'TEST0000SERVED', shots: ['shots/missing.png'] }), 'utf8')

  const r = doctorCli(['--run', dir])
  const lines = linesOf(r.stdout)
  const formRow = lines.find((l) => l.includes('现场：已交活节点的表单'))
  assert.ok(formRow && formRow.startsWith('[FAIL]'), '交了活没交表必须被现场检查抓到：\n' + r.stdout)
  assert.ok(formRow.includes('2.1-plan-r1'), '要点名是哪个节点：' + formRow)
  const evRow = lines.find((l) => l.includes('现场：证据包'))
  assert.ok(evRow && evRow.startsWith('[FAIL]'), '证据包引用了不存在的帧必须报出来：\n' + r.stdout)
  assert.ok(evRow.includes('shots/missing.png'), '要点名缺哪个文件：' + evRow)
  assert.equal(r.status, 1)
})
