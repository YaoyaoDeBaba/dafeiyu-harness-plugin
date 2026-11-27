// lib/index.js —— Selfloop（权臣）工具入口（三层里的最外层）
//
// 这个插件做两件事：
//   1) 注册两个只读工具（selfloop_probe / selfloop_list_adapters），把"这份 adapter 指向什么现场、
//      指标按什么口径算、缺哪个件"在开跑之前说清楚；
//   2) 挂在 ctx.skills 上，把包内 skills/selfloop 注册成技能（宿主没有 skills 服务就跳过）。
//
// 它不跑闭环：一轮要起浏览器、开端口、花预算，那是 harness/iter.ps1 的事。
// 领域无关的部分全在 core/，题材差异全在 domains/<domain>/，本文件不认识任何具体领域。
// 硬错口径与 iter.ps1 的 Import-Adapter 对齐（见 core/adapter.js），不自己发明更严的规则。
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  chromiumStatus,
  groupByDomain,
  harnessStatus,
  listAdapters,
  parseAdapter,
  STATIC_SERVER,
} from '../core/index.js'
import { routeHandlers, ROUTES } from './routes.js'
import { startPump } from './pump.js'

export const name = 'selfloop'
// 不导出插件级 inject —— 0.3.2 的实测教训（0.3.1 装上去 fiberPhase 永远是 pending）：
// 本宿主把 optional 依赖当成"等不到就永远等"，fiber 从不激活 → apply() 一次都没跑 →
// 两个工具和技能全消失，而且不报错，只有 plugin_manager 里的 fiberPhase 看得出来。
// 所以：不声明插件级依赖，运行期用 ctx.get('tools', true) 软探测 + 一行中文 warn（失败要响）。
// 运行期的 ctx.inject(['skills'], cb) 是另一件事（等某个晚到的服务），照用不误。

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const HARNESS_DIR = join(ROOT, 'harness')
// 今天的领域：vfx 渲染。新领域加目录即可，本文件只认这一个常量（工具默认读它）。
const DOMAIN = 'vfx-render'
const ADAPTER_DIR = join(ROOT, 'domains', DOMAIN, 'adapters')
const SKILL_DIR = join(ROOT, 'skills', 'selfloop')
const SKILL_FILE = join(SKILL_DIR, 'SKILL.md')
export const DEFAULT_ADAPTER = join(ADAPTER_DIR, 'fire-ray.json')
export const DEFAULT_DOMAIN = DOMAIN

const NOTE =
  '只解析现场，不起浏览器、不开端口、不花预算。要真跑一轮用包内 harness/iter.ps1（见 README）。这个工具本身只读、跨平台；harness 是 Windows 专用（基于 PowerShell + Edge），非 Windows 会在入口直接报错。'

const text = (value) => [{ type: 'text', text: value }]

// 首装成本要显形（评审 §4.2）：Chromium 不在包里，playwright 引擎第一次要联网拉约 740 MB。
// 这条只在"没找到缓存"时出现，且明确写了"用 Edge 引擎不受影响"——不制造假警报。
function chromiumWarning() {
  const ck = chromiumStatus()
  if (ck.found) return null
  return (
    `没在 ${ck.base || '（未定位到缓存目录）'} 找到 Playwright 的 Chromium：` +
    '只有 playwright 引擎需要它（首装约 740 MB，只要无头版约 290 MB，不进包）。' +
    '补法：在包目录执行 npx playwright install chromium（省空间：npx playwright install --only-shell chromium）；' +
    '下载慢先设 PLAYWRIGHT_DOWNLOAD_HOST=<镜像>；下载失败会在 capture 返回里带中文原因与补救提示。' +
    '用 Edge 引擎（默认）不受影响。'
  )
}

// 注册的是原始 JSON Schema，没有 defineTool 帮忙校验参数，这里自己挡
function check(args, schema) {
  const errs = []
  for (const [k, v] of Object.entries(args ?? {})) {
    const p = schema.properties[k]
    if (!p) errs.push(`未知参数 ${k}`)
    else if (typeof v !== 'string') errs.push(`${k} 应该是字符串`)
    else if (v === '') errs.push(`${k} 不能是空字符串`)
  }
  if (errs.length) throw new Error(errs.join('；'))
}

// ---------------------------------------------------------------- 输出 schema
// 每个 object 都显式 additionalProperties: false，返回值和 schema 必须逐键对得上
// （宿主会用 output.schema 校验返回值；test/plugin.test.mjs 里也照样验一遍）
const PROBE_OUT = {
  type: 'object',
  additionalProperties: false,
  required: [
    'ok',
    'adapterResolved',
    'adapterName',
    'schemaVersion',
    'domain',
    'clientRoot',
    'configFile',
    'configFileExists',
    'configFormat',
    'block',
    'template',
    'page',
    'freeze',
    'render',
    'server',
    'browser',
    'metricsCount',
    'metrics',
    'observe',
    'distanceRule',
    'penalties',
    'tools',
    'guard',
    'target',
    'params',
    'harness',
    'warnings',
    'note',
  ],
  properties: {
    ok: { type: 'boolean' },
    adapterResolved: { type: 'string' },
    adapterName: { type: 'string' },
    schemaVersion: { type: 'string' },
    domain: { type: 'string' },
    clientRoot: { type: 'string' },
    configFile: { type: 'string' },
    configFileExists: { type: 'boolean' },
    configFormat: { type: 'string' },
    block: { type: 'string' },
    template: {
      type: 'boolean' },
    page: {
      type: 'object',
      additionalProperties: false,
      required: ['file', 'query', 'readyExpr', 'readbackExpr'],
      properties: {
        file: { type: 'string' },
        query: { type: 'string' },
        readyExpr: {
          type: 'string' },
        readbackExpr: {
          type: 'string' } } },
    freeze: {
      type: 'object',
      additionalProperties: false,
      required: ['protocol', 'clock', 'stepMs', 'targetTimeMs', 'seed'],
      properties: {
        protocol: { type: 'string' },
        clock: { type: 'string' },
        stepMs: { type: 'integer' },
        targetTimeMs: { type: 'integer' },
        seed: { type: 'integer' } } },
    render: {
      type: 'object',
      additionalProperties: false,
      required: ['tier', 'width', 'height'],
      properties: {
        tier: { type: 'string' },
        width: { type: 'integer' },
        height: { type: 'integer' } } },
    server: {
      type: 'object',
      additionalProperties: false,
      required: ['staticPort', 'cdpPort', 'staticScript', 'staticScriptExists'],
      properties: {
        staticPort: { type: 'integer' },
        cdpPort: { type: 'integer' },
        staticScript: { type: 'string' },
        staticScriptExists: { type: 'boolean' } } },
    browser: {
      type: 'object',
      additionalProperties: false,
      required: ['exeCandidates', 'exeFound'],
      properties: {
        exeCandidates: { type: 'integer' },
        exeFound: { type: 'string' } } },
    metricsCount: { type: 'integer' },
    metrics: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'extract', 'weight', 'norm', 'enabled'],
        properties: {
          id: { type: 'string' },
          extract: { type: 'string' },
          weight: { type: 'number' },
          norm: { type: 'string' },
          enabled: { type: 'boolean' } } } },
    distanceRule: { type: 'string' },
    observe: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'cmdRaw', 'cmd', 'cwd', 'timeoutMs', 'parse', 'stability', 'metricsCount', 'metrics'],
      properties: {
        type: {
          type: 'string' },
        cmdRaw: { type: 'string' },
        cmd: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'integer' },
        parse: { type: 'string' },
        stability: {
          type: 'object',
          additionalProperties: false,
          required: ['repeat', 'maxSpread'],
          properties: {
            repeat: {
              type: 'integer' },
            maxSpread: {
              type: 'number' } } },
        metricsCount: { type: 'integer' },
        metrics: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'field', 'weight', 'norm'],
            properties: {
              id: { type: 'string' },
              field: { type: 'string' },
              weight: { type: 'number' },
              norm: { type: 'string' } } } } } },
    penalties: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'when', 'add'],
        properties: {
          id: { type: 'string' },
          when: { type: 'string' },
          add: { type: 'number' } } } },
    tools: {
      type: 'object',
      additionalProperties: false,
      required: ['metricsJs', 'capture', 'apply', 'missing'],
      properties: {
        metricsJs: { type: 'string' },
        capture: { type: 'string' },
        apply: { type: 'string' },
        missing: { type: 'array', items: { type: 'string' } } } },
    guard: {
      type: 'object',
      additionalProperties: false,
      required: ['bodyClient', 'protectPaths', 'enforced'],
      properties: {
        bodyClient: { type: 'string' },
        protectPaths: {
          type: 'array',
          items: { type: 'string' } },
        enforced: { type: 'boolean' } } },
    target: {
      type: 'object',
      additionalProperties: false,
      required: ['mode', 'png', 'params', 'metrics'],
      properties: {
        mode: {
          type: 'string' },
        png: { type: 'string' },
        params: {
          type: 'object',
          additionalProperties: true },
        metrics: {
          type: 'object',
          additionalProperties: true } } },
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['mode', 'list'],
      properties: {
        mode: { type: 'string' },
        list: { type: 'array', items: { type: 'string' } } } },
    harness: {
      type: 'object',
      additionalProperties: false,
      required: ['dir', 'required', 'missing'],
      properties: {
        dir: { type: 'string' },
        required: { type: 'integer' },
        missing: { type: 'array', items: { type: 'string' } } } },
    warnings: {
      type: 'array',
      items: { type: 'string' } },
    note: { type: 'string' } } }

const LIST_OUT = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'dir', 'count', 'domains', 'groups', 'adapters', 'note'],
  properties: {
    ok: { type: 'boolean' },
    dir: { type: 'string' },
    count: { type: 'integer' },
    domains: {
      type: 'array',
      items: { type: 'string' } },
    groups: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['domain', 'count', 'files'],
        properties: {
          domain: { type: 'string' },
          count: { type: 'integer' },
          files: { type: 'array', items: { type: 'string' } } } } },
    adapters: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'file',
          'name',
          'domain',
          'topic',
          'schemaVersion',
          'block',
          'freezeProtocol',
          'tier',
          'metricsCount',
          'runnable',
          'reason',
        ],
        properties: {
          file: { type: 'string' },
          name: { type: 'string' },
          domain: { type: 'string' },
          topic: { type: 'string' },
          schemaVersion: { type: 'string' },
          block: { type: 'string' },
          freezeProtocol: { type: 'string' },
          tier: { type: 'string' },
          metricsCount: { type: 'integer' },
          runnable: { type: 'boolean' },
          reason: { type: 'string' } } } },
    note: { type: 'string' } } }

const PROBE_PARAMS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    adapter: { type: 'string' },
    clientRoot: { type: 'string' },
  },
}

const LIST_PARAMS = { type: 'object', additionalProperties: false, properties: {} }

// ---------------------------------------------------------------- selfloop_probe
export const selfloopProbeTool = {
  name: 'selfloop_probe',
  description: '解析一份闭环 adapter.json：目标/参数块/观测/判据/领域/harness 是否齐全，只读不执行。字段说明见 skill selfloop 的 references/probe-output.md。',
  parameters: PROBE_PARAMS,
  output: {
    schema: PROBE_OUT,
    render: (_args, v) => {
      const metrics = v.metrics.map((m) => `${m.id}=${m.extract}×${m.weight}[${m.norm}]`).join(' ')
      const obs =
        v.observe.type === 'command'
          ? `观测：命令（parse=${v.observe.parse}，timeout=${v.observe.timeoutMs}ms，cwd=${v.observe.cwd}）\n  命令：${v.observe.cmdRaw || '（空）'}\n  取数：${v.observe.metrics.map((m) => `${m.id}←${m.field}×${m.weight}[${m.norm}]`).join(' ') || '（无）'}\n  稳定性：repeat=${v.observe.stability.repeat} · maxSpread=${v.observe.stability.maxSpread}${v.observe.stability.repeat === 1 ? '（repeat=1：检查已显式关闭，命令有随机性时收敛结果不可信）' : '（搜索前用起点参数连跑，抖超上限就硬错）'}`
          : `观测：浏览器截图（${v.freeze.protocol} · 冻帧 + metrics2.js）`
      const lines = [
        `adapter：${v.adapterName}（${v.schemaVersion}）→ ${v.adapterResolved}`,
        `领域：${v.domain || '（未标注）'}`,
        `参数块：${v.block || '（命令观测无参数块）'}（${v.configFormat}）  配置文件${v.configFileExists ? '在' : '不在'}：${v.configFile}`,
        obs,
      ]
      // 冻帧 / 视口 / 端口 只属于截图链路（浏览器 + 冻帧协议那一套），命令观测没有这些概念 —— 不打印空壳。
      if (v.observe.type !== 'command') {
        lines.push(`冻帧：${v.freeze.protocol || 'n/a'} · clock=${v.freeze.clock} · t=${v.freeze.targetTimeMs}ms · seed=${v.freeze.seed}`)
        lines.push(`视口：${v.render.tier || 'n/a'} ${v.render.width}x${v.render.height}  端口：静态 ${v.server.staticPort} / CDP ${v.server.cdpPort}`)
      }
      lines.push(
        `指标 ${v.metricsCount} 项：${metrics || '（空）'}`,
        `距离：${v.distanceRule}`,
        v.penalties.length ? `惩罚：${v.penalties.map((p) => `${p.id}(${p.when}) +${p.add}`).join('；')}` : '惩罚：无',
        `harness：${v.harness.dir}（${v.harness.required} 件，缺 ${v.harness.missing.length}）`,
        v.warnings.length ? `警告 ${v.warnings.length} 条：\n- ${v.warnings.join('\n- ')}` : '警告：无',
        v.note,
      )
      return text(lines.join('\n'))
    },
  },
  async execute(args) {
    check(args, PROBE_PARAMS)
    const given = args?.adapter
    if (given && !isAbsolute(given)) throw new Error('adapter 要用绝对路径；省略则读包内示例')
    const file = given ?? DEFAULT_ADAPTER
    if (!existsSync(file)) throw new Error(`读不到 adapter：${file}`)
    const a = parseAdapter(file, HARNESS_DIR, { clientRoot: args?.clientRoot })
    // 首装成本只属于截图链路（playwright 引擎）；命令观测不需要浏览器，别对它报一条无关警告
    if (a.observe.type !== 'command') {
      const chromiumWarn = chromiumWarning()
      if (chromiumWarn) a.warnings.push(chromiumWarn)
    }
    return {
      ok: true,
      adapterResolved: a.adapterResolved,
      adapterName: a.adapterName,
      schemaVersion: a.schemaVersion,
      domain: a.domain,
      clientRoot: a.clientRoot,
      configFile: a.configFile,
      configFileExists: a.configFileExists,
      configFormat: a.configFormat,
      block: a.block,
      template: a.template,
      page: a.page,
      freeze: a.freeze,
      render: a.render,
      server: a.server,
      browser: a.browser,
      metricsCount: a.metricsCount,
      metrics: a.metrics.map((m) => ({
        id: m.id,
        extract: m.extract,
        weight: Number.isFinite(m.weight) ? m.weight : 0,
        norm: m.norm,
        enabled: m.enabled,
      })),
      observe: {
        type: a.observe.type,
        cmdRaw: a.observe.cmdRaw,
        cmd: a.observe.cmd,
        cwd: a.observe.cwd,
        timeoutMs: Number.isFinite(a.observe.timeoutMs) ? a.observe.timeoutMs : 0,
        parse: a.observe.parse,
        stability: {
          repeat: Number.isInteger(a.observe.stability?.repeat) ? a.observe.stability.repeat : 0,
          maxSpread: Number.isFinite(a.observe.stability?.maxSpread) ? a.observe.stability.maxSpread : 0,
        },
        metricsCount: a.observe.metricsCount,
        metrics: a.observe.metrics.map((m) => ({
          id: m.id,
          field: m.field,
          weight: Number.isFinite(m.weight) ? m.weight : 0,
          norm: m.norm,
        })),
      },
      distanceRule: a.distanceRule,
      penalties: a.penalties.map((p) => ({ id: p.id, when: p.when, add: Number.isFinite(p.add) ? p.add : 0 })),
      tools: a.tools,
      guard: a.guard,
      target: a.target,
      params: a.params,
      harness: (({ dir, required, missing }) => ({ dir, required, missing }))(harnessStatus(HARNESS_DIR)),
      warnings: a.warnings,
      note:
        a.observe.type === 'command'
          ? '只解析现场，不起进程、不开端口、不花预算。要真跑一轮用包内 harness/cmdloop.mjs（纯 node，跨平台）：node harness/cmdloop.mjs --adapter <这份 adapter 的绝对路径> --out <run 目录> --budget 40。它跑命令、取指标、搜索、出证据包（curve.csv / best.json / report.md / outputs/）。'
          : NOTE,
    }
  },
}

// ---------------------------------------------------------------- selfloop_list_adapters
export const selfloopListAdaptersTool = {
  name: 'selfloop_list_adapters',
  description:
    '列出插件自带的适配器（所属领域、题材、参数块、冻帧协议、档位、指标条数），按 domain 分组，并说明每份现在能不能跑（clientRoot 是否指得到配置文件）。只读目录，不执行任何闭环。',
  parameters: LIST_PARAMS,
  output: {
    schema: LIST_OUT,
    render: (_args, v) => {
      const line = (a) =>
        `  - ${a.name || '(解析失败)'}｜${a.topic}｜${a.freezeProtocol}·${a.tier}·${a.metricsCount} 指标｜${a.runnable ? '能跑' : `跑不了：${a.reason}`}`
      const rows = []
      for (const g of v.groups) {
        rows.push(`[${g.domain || '（未标注领域）'}] ${g.count} 份`)
        for (const a of v.adapters.filter((x) => x.domain === g.domain)) rows.push(line(a))
      }
      return text([`包内适配器 ${v.count} 份（${v.dir}）`, ...rows, v.note].join('\n'))
    },
  },
  async execute() {
    const adapters = listAdapters(ADAPTER_DIR, HARNESS_DIR)
    const groups = groupByDomain(adapters)
    return {
      ok: true,
      dir: ADAPTER_DIR,
      count: adapters.length,
      domains: groups.map((g) => g.domain),
      groups,
      adapters,
      note: 'runnable = adapter.clientRoot 指向的配置文件现在存在。示例的 clientRoot 是 %VFX_LOOP_CLIENT% / %VFX_LOOP_DEMO_HOST% 模板：设好那个环境变量就能跑，不用改包里的文件。',
    }
  },
}

// ---------------------------------------------------------------- 技能（可选服务）
// 有 skills 服务就把包内技能注册进去（宿主没挂 skills 服务时只是这一节不生效）。
function readSkill() {
  const src = readFileSync(SKILL_FILE, 'utf8')
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src)
  const meta = {}
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line)
      if (kv) meta[kv[1]] = kv[2].trim()
    }
  }
  return {
    name: meta.name ?? 'selfloop',
    description: meta.description ?? '',
    whenToUse: meta.whenToUse,
    content: m ? src.slice(m[0].length) : src,
    path: SKILL_FILE,
    source: 'runtime',
    resourceBase: { kind: 'directory', path: SKILL_DIR },
  }
}

// ---------------------------------------------------------------- 服务接入
// 三次踩坑换来的姿势（0.3.0 active / 0.3.1 pending / 0.3.2 failed 三连）：
//   ① 不导出插件级 inject —— 本宿主把 optional 依赖当成"等不到就永远等"，fiberPhase 卡 pending；
//   ② 不在 apply 里直接读 ctx.<服务> —— cordis 的 Proxy 对未声明 inject 的属性访问直接抛
//      （`cannot get property "tools" without inject`），异常冒到 fiber 就是 failed；
//   ③ 不在 apply 里用 ctx.get 同步取一次 —— 服务还没 ACTIVE 时它按设计返回 undefined
//      （cordis `_getImpl`：fiber.state !== ACTIVE 就返回空），不是"服务不存在"。
// 正确姿势只有一个：ctx.inject(deps, cb) 订阅，框架在服务就绪时回调（大肥鱼同款）。
// 只有宿主没有 ctx.inject 的老实现，才退化成同步探测：全程 try，只碰 ctx.get，绝不碰属性。
function warn(ctx, msg) {
  if (ctx?.logger?.warn) ctx.logger.warn(msg)
  else console.warn(msg)
}

const LABEL = { tools: '两个工具', skills: '技能', webServer: 'UI 路由' }

function withService(ctx, names, label, cb) {
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(names, (scoped) => cb(scoped ?? ctx))
      return 'injected'
    } catch (e) {
      warn(ctx, `selfloop：订阅 ${label} 失败（${e?.message ?? e}），改用同步探测`)
    }
  }
  const scoped = {}
  let any = false
  for (const n of names) {
    let got
    try {
      got = typeof ctx?.get === 'function' ? ctx.get(n, true) : undefined
    } catch {
      got = undefined
    }
    scoped[n] = got
    if (got) any = true
  }
  if (!any) {
    warn(ctx, `selfloop：宿主没有 ${label} 服务，${LABEL[label] ?? label}未注册（插件其余部分照常）`)
    return 'missing'
  }
  cb(scoped)
  return 'sync'
}

function registerTools(ctx) {
  withService(ctx, ['tools'], 'tools', (c) => {
    const tools = c?.tools
    if (tools?.register) {
      tools.register(selfloopProbeTool)
      tools.register(selfloopListAdaptersTool)
      return
    }
    warn(ctx, 'selfloop：tools 服务在，但没有 register 方法，两个工具未注册')
  })
}

function registerSkill(ctx) {
  const skill = readSkill()
  withService(ctx, ['skills'], 'skills', (c) => {
    if (c?.skills?.register) c.skills.register(skill)
    else warn(ctx, 'selfloop：skills 服务在，但没有 register 方法，技能未注册')
  })
}

// 右侧栏 UI 用的四条同源路由（2026-11-17）。与工具/技能同一套软探测姿势：
// webServer 晚到就 ctx.inject 等它；宿主没有这一面就只 warn，插件其余部分照常。
export function makeNotifyAgent(service) {
  /**
   * 程序向主 Agent Submit 的投递口（2026-11-19）。
   *
   * 用户诊断："下单后仍不会自己开跑 —— 没有程序向主 Agent Submit"。
   * 两条投递路，按"会话现在能不能立刻接"来分：
   *   ① 会话正在跑 → agent.inject（只进下一步队列，不打断当前回合）；
   *   ② 会话空闲/冷 → 内核入口 sessionController.prompt(request, signal)。
   *
   * ⚠ 两层的签名不一样（真机踩过）：
   *   - 服务级 sessionController.prompt(request, signal)：它负责造 message source
   *     （{kind:'user', rpcId, principal}）再往下传 —— **优先走这条**；
   *   - 命令级 sessionController.commands.prompt(request, source)：第二个参数就是 source，
   *     只传 request 会让内核 createUserMessage 拿到 undefined，被包成
   *     RemoteError('session/agent-busy','prompt rejected',{reason}) —— 上一版就栽在这。
   * 每一步的 code/reason 都记进 attempts，回执里能看出到底是谁的锅。
   */
  return async (sessionId, text) => {
    const attempts = []
    const info = (e) => {
      const err = e || {}
      return {
        code: err.code || null,
        name: err.name || null,
        message: String(err.message || err).slice(0, 220),
        reason: err.details && err.details.reason ? String(err.details.reason).slice(0, 300) : null,
      }
    }
    const content = [{ type: 'text', text }]
    const mkId = () => 'sl-order-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)

    // ① 正在跑 → inject
    let live = null
    try {
      const agents = service('agents')
      const list = agents && typeof agents.list === 'function' ? (agents.list() || []) : []
      live = (Array.isArray(list) ? list : []).find((row) => row && row.id === sessionId) || null
    } catch (e) { attempts.push({ step: 'agents.list', ok: false, ...info(e) }) }
    if (live && typeof live.inject === 'function' && live.status === 'running') {
      try {
        live.inject({ id: mkId(), role: 'user', content, source: { kind: 'user' } })
        attempts.push({ step: 'agent.inject', ok: true })
        return { ok: true, attempts }
      } catch (e) { attempts.push({ step: 'agent.inject', ok: false, ...info(e) }) }
    } else {
      attempts.push({ step: 'agent.inject', ok: false, skipped: true, agentStatus: live ? String(live.status) : 'no-live-agent' })
    }

    // ② 内核入口
    const controller = service('sessionController')
    const svcPrompt = controller && typeof controller.prompt === 'function' ? controller.prompt : null
    const commands = controller && controller.commands
    const cmdPrompt = commands && typeof commands.prompt === 'function' ? commands.prompt : null
    const mkSignal = () => {
      try {
        return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(20000)
          : undefined
      } catch { return undefined }
    }
    if (!svcPrompt && !cmdPrompt) {
      attempts.push({ step: 'prompt', ok: false, message: '宿主没有 sessionController.prompt 这一面' })
    } else {
      for (const mode of ['queue', 'steer']) {
        const request = { requestId: mkId(), sessionId, mode, content }
        if (svcPrompt) {
          try {
            await svcPrompt.call(controller, request, mkSignal())
            attempts.push({ step: 'sessionController.prompt(' + mode + ')', ok: true })
            return { ok: true, attempts }
          } catch (e) { attempts.push({ step: 'sessionController.prompt(' + mode + ')', ok: false, ...info(e) }) }
        }
        if (cmdPrompt) {
          try {
            await cmdPrompt.call(commands, request, { kind: 'user', rpcId: request.requestId })
            attempts.push({ step: 'commands.prompt(' + mode + ', source)', ok: true })
            return { ok: true, attempts }
          } catch (e) { attempts.push({ step: 'commands.prompt(' + mode + ', source)', ok: false, ...info(e) }) }
        }
      }
    }
    const last = attempts.length ? attempts[attempts.length - 1] : {}
    return { ok: false, message: [last.code, last.message, last.reason].filter(Boolean).join(' / ') || '没送成', attempts }
  }
}

/** runs 根：路由建单与票泵扫单必须是同一个目录，否则票泵永远看不到单 */
function runsRootOf() {
  return join(process.cwd(), 'runs')
}

/** 取客户端/宿主服务：先按属性读（声明过 inject 才有），再走 ctx.get(name, true) */
function ctxServiceOf(ctx) {
  return (svcName) => {
    try { const direct = ctx && ctx[svcName]; if (direct) return direct } catch { /* 未声明会抛 */ }
    try { return ctx && typeof ctx.get === 'function' ? ctx.get(svcName, true) : undefined } catch { return undefined }
  }
}

function registerRoutes(ctx) {
  withService(ctx, ['webServer'], 'webServer', (c) => {
    const web = c?.webServer
    if (!web?.register) {
      warn(ctx, 'selfloop：webServer 服务在，但没有 register 方法，UI 路由未注册')
      return
    }
    // 模型清单的唯一事实源是宿主的 llm 服务（与 DSH 模型选择器同源）。
    // 这里只把「怎么取」传下去，不在这里读属性：llm 可能比 webServer 晚到，必须调用时再取。
    const getLlm = () => {
      try {
        return typeof c?.get === 'function' ? c.get('llm', true) : undefined
      } catch {
        return undefined
      }
    }
    /**
     * 程序向主 Agent Submit 的投递口（2026-11-19）。
     * 用户诊断："下单后仍不会自己开跑 —— 没有程序向主 Agent Submit"。
     * 走内核自己的入口 ctx.sessionController.commands.prompt：它负责 resume 冷会话、
     * 装配用户消息、投递（与客户端按下发送是同一条路）。拿不到这一面就如实回报，不静默。
     */
    const service = (svcName) => {
      try { const direct = c && c[svcName]; if (direct) return direct } catch { /* 未声明 inject 时读属性会抛 */ }
      try { return c && typeof c.get === 'function' ? c.get(svcName, true) : undefined } catch { return undefined }
    }
    const notifyAgent = makeNotifyAgent(service)
    for (const { path, handler } of routeHandlers({ prefix: '/plugins/dsh-selfloop', getLlm, notifyAgent, harnessDir: HARNESS_DIR, runsRoot: runsRootOf() })) {
      try {
        web.register({ kind: 'exact', path, handler })
      } catch (e) {
        warn(ctx, 'selfloop：路由 ' + path + ' 注册失败（' + (e?.message ?? e) + '）')
      }
    }
  })
}

export function apply(ctx) {
  try {
    registerTools(ctx)
  } catch (e) {
    warn(ctx, `selfloop：工具注册失败（${e?.message ?? e}）`)
  }
  try {
    registerSkill(ctx)
  } catch (e) {
    warn(ctx, `selfloop：技能注册失败（${e?.message ?? e}）`)
  }
  try {
    registerRoutes(ctx)
  } catch (e) {
    warn(ctx, `selfloop：UI 路由注册失败（${e?.message ?? e}）`)
  }
  // 程序驱动流转（2026-11-19）：票泵自己跑程序节点、自己把下一张票 submit 给会话，
  // 不靠 Agent 记得调 step/done。停不下来就只 warn，插件其余部分照常。
  try {
    const stop = startPump({
      harnessDir: HARNESS_DIR,
      runsRoot: runsRootOf(),
      notifyAgent: makeNotifyAgent(ctxServiceOf(ctx)),
      log: (m) => { try { console.log('[selfloop] ' + m) } catch { /* 控制台不可用 */ } },
    })
    try { if (typeof ctx.effect === 'function') ctx.effect(() => stop) } catch { /* 没 effect 口就跟着宿主走 */ }
  } catch (e) {
    warn(ctx, `selfloop：票泵起不来（${e?.message ?? e}）`)
  }
}

export { ROUTES }

export { STATIC_SERVER }
