// test/_research-fixture.mjs —— 夹具共用：把五段调查的产物补齐
//
// 2026-12-16 起 pipeline **不再按档位筛段**（五段永远全跑），于是每个跑过 1.3 段的夹具
// 都必须让 research.json.stages 里有五段，否则 1.3x-gate 会以「缺上游产物」把流水线卡住。
//
// 只补 stages，**不动 findings / extracted**：那是各夹具自己写的断言数据。
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function seedResearchStages(dir) {
  const p = join(dir, 'research.json')
  let r = { findings: [], extracted: [] }
  try { r = JSON.parse(readFileSync(p, 'utf8')) } catch { /* 还没有就新建 */ }
  const seg = (k) => ({ summary: k + ' 段小结', keyPoints: ['a', 'b', 'c'], sources: ['http://example.com/' + k], corrects: [] })
  r.stages = {
    reality: seg('reality'), domain: seg('domain'), frontier: seg('frontier'), env: seg('env'), advisor: seg('advisor'),
  }
  writeFileSync(p, JSON.stringify(r, null, 2))
  return r
}
