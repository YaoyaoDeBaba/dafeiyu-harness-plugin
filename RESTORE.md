# RESTORE · dsh-selfloop 封存还原说明（v0.54.1）

封存点 = tag v0.54.1（commit ad940eb）。按本文件从零还原到「工具在、能 probe、能列适配器」。
真跑一轮闭环要另配被调的 client 项目。

## 0. 前置

| 项 | 要求 | 检查 |
|---|---|---|
| 系统 | Windows（harness 基于 PowerShell + Edge/Chromium；Mac/Linux 入口直接报错） | $PSVersionTable.PSVersion |
| DSH 桌面 | engines.dsh >= 0.2.1-rc.2 | 启动后 Plugins 页可见 |
| Node | ^22.19.0 或 >=24.0.0 | node -v |
| npm | 随 Node | npm -v |
| 浏览器 | 系统 Edge 即可（0 下载）；用 Playwright 需另装约 740 MB | 查 msedge.exe 是否存在 |

## 1. 取代码

    git clone https://github.com/YaoyaoDeBaba/dafeiyu-harness-plugin.git dsh-selfloop
    cd dsh-selfloop
    git checkout v0.54.1          # 等价 ad940eb
    npm install                   # playwright 运行期依赖（约 18 MB）
    npx playwright install chromium   # 可选，只用系统 Edge 时跳过

## 2. 装进 DSH profile

正路：DSH → Plugins → Add plugin → 选包目录（或 tgz）；有 plugin_manager 的会话也可 install_bundle（target = 包绝对目录）。
它会自动把包加进 profile 依赖，并在 bundle 选中插入 cordis.patch.yml 的 insert: selfloop。

手工兜底（只在上面的路走不通时；不要日常手改）：

    # <profile>/cordis.patch.yml 追加
    - insert:
        - id: selfloop
          name: 'dsh-selfloop'

    # 在 profile 目录外执行，把 tgz 装进 profile 依赖
    pnpm add <路径>\dsh-selfloop-0.54.1.tgz

注意：不要在 profile 目录里跑 pnpm、不要手改 profile 的 package.json——会和 install_bundle 的账本打架。
装完：新装 bundle 一般 HMR 生效，但工具列表要开新会话才刷新；替换同版本包必须重启 DSH。

## 3. 冒烟（三条，缺一条算没装上）

1）selfloop_list_adapters 能调，返回里能看到 vfx-render 组、3 份示例适配器；
2）selfloop_probe 能调（默认读包内 domains/vfx-render/adapters/fire-ray.json），ok:true；
3）技能目录里出现 selfloop。

    selfloop_probe {}          → 看 domain / harness 齐全 / warnings
    selfloop_list_adapters {}   → 每份适配器的 runnable 与 reason

## 4. clientRoot 怎么填（最容易卡住的一步）

包里 3 份示例适配器的【顶层 clientRoot】写的是模板 %VFX_LOOP_CLIENT%（不是 target.clientRoot；
target 是「目标帧」块，跟路径无关）。它指向【被调客户端的根目录】——即要跑闭环的那个项目
（含 resource/lab/vfx/vfx.json 与 _dev/mergeProbe.html 的目录）。

两种填法：
1）设环境变量再重启宿主：setx VFX_LOOP_CLIENT "%USERPROFILE%\work\your-client"
2）不改包、不用环境变量：selfloop_probe { "clientRoot": "%USERPROFILE%\work\your-client" }（必须是绝对路径且真实存在；示例用变量写法，仓库不变量禁止盘符字面量）

填错的表现：
| 现象 | 含义 |
|---|---|
| clientRoot 覆盖值不存在 / 必须是绝对路径 | probe 的覆盖参数写错 |
| warnings 里有「配置文件不在」+ runnable:false | 目录对了但没有 resource/lab/vfx/vfx.json（不是那个 client） |
| clientRoot 没解析出来（多半是 %环境变量% 还没设置） | 模板变量没生效，宿主进程没继承 |
| adapter 缺字段：clientRoot（空串） | 自己写的 adapter 漏了这个字段 |

## 5. 已知不可还原项（封不进 git / tgz）

| 项 | 为什么不进包 | 恢复办法 |
|---|---|---|
| runs/ 与各单台帐（rounds/verify/review…） | 属工作区产物，不是包 | 从对应工作区找回；没有就下一单重跑 |
| 订单 storages（~/.dsh/storages/...） | 宿主侧数据 | 走 COS 备份 cos:dafeiyu-backup-1534764319/dsh/live/storages |
| 浏览器 profile（%TEMP%\dsh-vfx-loop\） | 临时目录，含缓存 | 不用还原，首跑自动重建 |
| Playwright 缓存（%LOCALAPPDATA%\ms-playwright） | 约 740 MB 二进制 | npx playwright install chromium 重下 |
| 实验期临时静态服/临时抓帧脚本 | 未入库 | 包内已有 static/server.mjs、harness/capture.mjs 替代 |

## 6. 故障对照（3 条）

| 症状 | 先查 | 处置 |
|---|---|---|
| 工具列表里没有 selfloop_probe | 是否开了新会话；list_plugins 里 include:selfloop 的 fiberPhase | 换新会话；pending/failed 说明没装上，看 diagnostic 点名的属性 |
| probe ok 但 runnable=false | 返回的 reason 那一行 | 按 §4 的表对，多半是 clientRoot 没解析或配置文件不在 |
| 跑一轮就报「需要 Windows」 | 当前系统 | 执行器只支持 Windows；Mac/Linux 只用两个只读工具 |

## 7. 封存对照

- 封存 commit：ad940eb（v0.54.1：串行四段调查 + frameDiff）
- 上一版：3cd277a（0.53.1）
- 包：dsh-selfloop-0.54.1.tgz（sha256 见封存回执）
- 还原后自检：npm test 全绿（675 例）+ node harness/preflight.mjs --run <新建run目录> --check 能起来

## 8. 复验环境注意（2026-11-30 实测）

- **Windows 默认 `core.autocrlf=true` 会把 `skills/selfloop` 的 SKILL.md 检出成 5673 B（LF 应为 5597 B），撞仓库 5.5KB 不变量闸**。换机复验前先 `git config --global core.autocrlf false` 再 clone；已 clone 的改完配置要删工作区重检出。
- 本文件**不在** `dsh-selfloop-0.54.1.tgz` 内（包的 files 白名单不含它）。tgz 只保证「能装、能 probe」；还原说明以仓库 main 或 tag `v0.54.1-sealed` 为准。
- 封存对照：`v0.54.1` = 代码封存点（ad940eb）；`v0.54.1-sealed` = 代码 + 本还原文档（文档提交之后）。

