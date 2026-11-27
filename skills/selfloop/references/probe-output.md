# selfloop_probe / selfloop_list_adapters 的返回字段

**什么时候读**：调完 `selfloop_probe` / `selfloop_list_adapters` 看不懂某个字段是什么意思时读这篇
（字段说明已经从 tool 定义里搬出来了，那两处只留一行摘要）。

> 2026-11-27：为了压 tool 定义的体积（每次请求都要发一遍），两个工具 `output.schema` 里的
> 字段说明**从这里搬过来了**。schema 的键与类型一个没动 —— 宿主照样按它校验返回值，
> 想知道某个字段是什么意思，看这份。

## selfloop_probe

一次解析，把「这份 adapter 指的是哪个现场」全部摊平返回。只读文件，不起浏览器、不截图、不改配置。

| 字段 | 含义 |
|---|---|
| `ok` | 解析是否成功 |
| `adapterResolved` / `adapterName` / `schemaVersion` | 实际读到的 adapter 路径、名字、schema 版本 |
| `domain` | 领域标注（可空；空串 = 老配置没写） |
| `clientRoot` / `configFile` / `configFileExists` / `configFormat` | client 根目录、配置文件路径、在不在、格式（`vfx-block` 或 `flat-params`） |
| `block` | 参数块，形如 `effects.<Effect>.<Block>` |
| `template` | true = 这是字段模板，没有可跑目标，iter.ps1 会拒跑 |
| `page` | `{ file, query, readyExpr, readbackExpr }`：冻帧页、query 模板、就绪判据、参数回读 JS |
| `freeze` | `{ protocol, clock, stepMs, targetTimeMs, seed }`：冻帧协议与绝对时刻 |
| `render` | `{ tier, width, height }`：画质档与视口 |
| `server` | `{ staticPort, cdpPort, staticScript, staticScriptExists }` |
| `browser` | `{ exeCandidates, exeFound }`：候选浏览器数与本机命中的那个 |
| `metricsCount` / `metrics[]` | 参与打分的指标：`{ id, extract, weight, norm, enabled }`；`enabled:false` 不进距离 |
| `observe` | 观测来源：`type='command'` 时给 `{ cmdRaw, cmd, cwd, timeoutMs, parse, stability{repeat,maxSpread}, metricsCount, metrics[]{id,field,weight,norm} }`；截图链路这几项为空 |
| `distanceRule` | 距离公式与 penalty 语义 |
| `penalties[]` | `{ id, when, add }`：命中条件与加罚量 |
| `tools` / `guard` / `target` / `params` | 包内脚本路径、写保护路径、目标（png/params/metrics）、参数白名单 |
| `harness` | `{ dir, required, missing }`：跑一轮要几件、缺哪件 |
| `warnings[]` | 能解析但开跑会出问题的地方（空数组 = 没发现问题） |
| `note` | 本工具的边界 |

## selfloop_list_adapters

| 字段 | 含义 |
|---|---|
| `ok` | 目录是否读成功 |
| `dir` / `count` / `domains[]` | 包内适配器目录、份数、出现的领域标注（去重，有标注的在前） |
| `groups[]` | `{ domain, count, files[] }`：按领域分组 |
| `adapters[]` | 每份：`{ file, name, domain, topic, schemaVersion, block, freezeProtocol, tier, metricsCount, runnable, reason }`；`runnable:false` 时 `reason` 说明为什么 |
| `note` | runnable 的判据口径 |

## 怎么用

```
selfloop_probe({ adapter: '<绝对路径>' })          # 不开跑，先把现场看清
selfloop_probe({ adapter: '<绝对路径>', clientRoot: '<client 根>' })
selfloop_list_adapters({})                          # 包里有哪几份、哪份现在能跑
```

真要跑一轮不在这里：`node harness/cmdloop.mjs --adapter <上式路径> --out <run> --budget 40`（命令观测），
或包内 `harness/iter.ps1`（截图链路）。
