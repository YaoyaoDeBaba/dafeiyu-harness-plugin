// 表单不许被重发的票冲掉（2026-11-20 真机事故）
//
// 事故：票泵每 5 秒跑一次 step，step 重新出票时会写空表，
// 把主 Agent 已经填好的 forms/<节点>.json 整张覆盖 —— 1.8 的四个答案就这么没了。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkForm, writeBlankForm } from '../harness/forms.mjs'

test('① 已填的表再被"发空表"一次，值必须还在', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-form-'))
  const p = writeBlankForm(dir, '1.8-translate2')
  const form = JSON.parse(readFileSync(p, 'utf8'))
  form.fields.find((f) => f.id === 'criteriaCount').value = '5 条'
  form.fields.find((f) => f.id === 'thresholdSource').value = ['来自 extracted mean']
  form.fields.find((f) => f.id === 'mapsTo').value = ['C1 -> R']
  form.fields.find((f) => f.id === 'subjective').value = ['C3 人工']
  writeFileSync(p, JSON.stringify(form, null, 2))

  writeBlankForm(dir, '1.8-translate2')          // 模拟票泵重发同一张票
  assert.deepEqual(checkForm(dir, '1.8-translate2'), [], '重发不许把填好的答案冲掉')
})

test('② 新表照旧是空的（该填还得填）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-form2-'))
  writeBlankForm(dir, '1.8-translate2')
  assert.ok(checkForm(dir, '1.8-translate2').length > 0, '没填就该被挡')
})
