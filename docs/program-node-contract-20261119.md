# 程序节点契约（Accept / Check / Reject / Transform / Submit）

> 2026-11-19 · 用户口述定下的骨架。**记账中，未动代码。**
> 一句话：程序节点是纯函数节点——接收上游 → 只校验形状 → 形状不合法就打回 → 合法就结构化 → 交给下游。

## 一、五段职责

| 段 | 输入 | 做什么 | 输出 / 失败行为 |
|---|---|---|---|
| **Accept** | 上游 `submit` 产物 + 本节点声明的 `accept` 清单 | 只做寻址与装载：文件在不在、能不能读、是不是这个节点的 | 装载失败 → Reject |
| **Check** | 已装载的输入 | **只看三件事：数量 / 格式 / 信号值**（见第二节） | 不合法 → Reject；合法 → Transform |
| **Reject** | 不合法输入 + 理由 | 打回**上游**：撤上游 done 信号 + 写返工单 | 上游回到未完成；超 `maxRetry` → `blocked` |
| **Transform** | 合法输入 | **只做结构化**：解析 → 拼接组合 → 吐给下游（见第三节） | 确定性、幂等；产物落 `flow/<id>/out.json` |
| **Submit** | Transform 产物 | 写产物文件 + 本节点信号（带 code + blocks） | 下游 agent 拿到票时上下文里就是这份 |

**两条边界铁律**
1. 业务正确性（数值在不在参考带、观感、代码对不对）**不进 Check**，属于 agent / 判据闸。
2. Transform **不对内容作任何理解**：它不知道这份报告有没有用、这行代码对不对，只负责"解析上游 → 拼接组合 → 输出给下游"。

## 二、Check 只看三件事

### ① 数量（Quantity）
上游对本节点 `accept` 里每一项声明的应有数量（`count` / `minItems`）够不够。
不够 → 打回**补充**（不是"重做"）。

### ② 格式（Format）
上游交付必须能按**事先约定的结构**解析：JSON schema、约定的分隔符、必须字段。
解析不出来 → 打回**修改**。另含"引用完整性"：引用了不存在的条目（悬空引用）同样打回。

### ③ 信号值（Signal）
上游随产物给的 `code`，必须在字典内；**不在字典内 → 打回修改**。字典如下（本节点设计）：

| code | 名 | 含义 | 程序动作 |
|---|---|---|---|
| **001** | OK | 一切顺利，内容可用 | 继续 Transform → Submit |
| **002** | EMPTY | 合法为空（例："本轮无需补调研"） | 继续，但下游必须知道这是空 |
| **101** | SHORT | 数量不足 | **打回补充** |
| **102** | FORMAT | 格式/解析不合规 | **打回修改** |
| **103** | VALUE | 值不在枚举/范围/类型内 | **打回修改** |
| **104** | DANGLING | 引用了不存在的条目 | **打回修改** |
| **404** | SOURCE_FAILED | 上游调查失败，没有可用结果 | 重跑上游（不当作"内容错误"） |
| **405** | TAINTED | 上游从更上游拿到了错误内容 | **报警**：整链停下、人工介入，下游不许继续吃 |
| **500** | INTERNAL | 程序节点自身异常 | 停下报警，不许甩锅给上游 |

传播规则：
- **405 优先级最高**：收到就原样传递并停（下游看到 405 也不许继续），避免污染一路流到交付。
- 打回只针对 101/102/103/104；404 走重试；405/500 走报警。
- 未知 code（不在表内）→ 103。

## 三、Transform 只管结构化

输出是一串**块（block）**，每块固定四段：

```json
{
  "code": "001",
  "tag": "现实知识调查报告",
  "index": 1,
  "content": { "kind": "file|text|url", "value": "..." },
  "from": "1.3-research-env",
  "hash": "sha256:..."
}
```

- **code**：这段东西"是什么、下游该拿它干嘛"（用第二节的字典，语义归字典，不归内容理解）
- **tag**：内容类型，受控词表（示例：环境调查报告 / 技术文献报告 / 参考图报告 / 调研吸收 / 判据 / 工单 / 执行产物 / 验收记录 / 评审意见 / 用户意见 / 决策 / 总结 / 交付）
- **index**：同一 `(from, tag)` 下的序号，从 1 递增；**重跑覆盖同 index，不追加**（幂等）
- **content**：上游交付的原文 / 文件路径 / URL，三选一（`kind` 标明）

程序只做「解析上游 → 拼接组合 → 输出」：不筛、不评、不改写内容；该不该用这份内容，是下游 agent 或判据闸的事。

## 四、状态与文件布局

```
<run>/
  stages/<id>.json          # 唯一状态载体 {stage,status,code,by,at,inputHash,problems[],blocks[]}
                            # status: pending | accepted | checked | submitted | rejected | blocked
  flow/<id>/accept.json     # 装载了哪些文件（路径 + sha256 + 大小）
  flow/<id>/check.json      # 三件事逐条 pass/fail + code + 理由
  flow/<id>/reject.json     # 仅 Reject：{to, reasons[], code, retry}
  flow/<id>/out.json        # Transform 结果（blocks[]，下游唯一入口）
  rework/<上游id>.json      # 打回时写给上游 agent 的返工单
```

**Reject 语义**（和现状差别最大）：现在 `done()` 失败只写 `failed` 信号、原地卡住，**不回溯到产生瑕疵的上游**。按契约：
1. 删上游 `done` 信号（`currentNode()` 自然回退）；
2. 写 `rework/<上游id>.json`（它下次拿票时上下文里有）；
3. 本节点写 `rejected`，不计进度；
4. 连续打回超 `maxRetry` → `blocked` 停下等人。

## 五、与现有代码的对照

现状：`[P]` 节点只有 3 个（1.1-preflight / 1.6-gate / 3.2-deliver），其余 33 个是 agent 节点；**所有校验寄生在 `done()`**（顺序闸 → absorbUiArtifacts → checks[check] + 表单 → writeSignal），信号只有 done/failed 两态。

| 段 | 现在 | 目标 |
|---|---|---|
| Accept | 无，各 check 自己 readJson | 声明 `accept`，统一装载 + 记 hash |
| Check | `checks.xxx()` 混 schema 与业务 | 只留三件事（数量/格式/信号值），输出 code + reasons；业务判定下沉成判据闸 |
| Reject | `writeSignal(id,'failed')` 原地卡住 | 打回上游 + 返工单 + maxRetry |
| Transform | 散在 absorbUiArtifacts / archiveRoundArtifact / recordSnapshotCaveat | 统一具名 transform，输出 blocks 到 `flow/<id>/out.json` |
| Submit | `writeSignal(done)`，下游按文件名猜 | 信号带 code + blocks，下游只读 out.json |

落地顺序：① `done()` 里的 check 拆成「agent → 程序」严格交替（1.2 → 1.2-gate → 1.3…）；② 补 Accept/Transform；③ 做 Reject 回溯。

## 六、三条硬规则

1. **程序节点无副作用**：只写 `flow/<自己>/` 和自己的 stages 信号（Reject 时额外写上游返工单 + 删上游信号）。
2. **Transform 确定性 + 幂等**：同 `inputHash` 跑两次，`out.json` 逐字节相同。
3. **Check 不许读自由文本判质量**：要"理解内容才判得了"的，不是 Check——是判据闸或 agent 的事。（`researchTier` 已在往这条线滑，拆时要收回来。）

## 七、待拍板（未定）

1. `done()` 里的 check 是否**全拆**成独立程序节点（建议拆）。
2. `maxRetry` 默认值（建议 2，第三次转人工 / `blocked`）。
3. 信号码表如要改（增删码 / 换编号），在动代码前定；动完再改成本高。
## 八、信号字典（v1，覆盖全流程）

**核心：码就是指令。** 程序节点不认识业务，它只做「读码 → 机械校验/搬动 → 发出下一个码」；
agent 拿着字典把码翻译成"我该干什么"。所以**改流程 = 改字典 + 改码序，不改程序逻辑**。

### 8.1 码段划分

| 段 | 用途 | 收件人 |
|---|---|---|
| **0xx** | 系统与流转（开干 / 空 / 重跑 / 停） | agent 与程序 |
| **1xx** | 需求澄清与调研 | agent |
| **3xx** | 执行、验收、评审、决策、收尾 | agent |
| **4xx** | 打回与链路异常 | 程序发出、agent 也要读得懂 |
| **5xx** | 程序节点自身故障 | 报警 |

> 注意：会话早期我把「数量不足/格式错/值非法/引用悬空」编成 101~104，那是**错的**（1xx 要留给任务指令）。
> 现已改到 **42x**。以本节为准。

### 8.2 0xx 系统与流转

| 码 | 名 | 指令正文（给 agent 的原话） | 程序动作 |
|---|---|---|---|
| **001** | OK / 开干 | 读需求 + 了解你的职责 → 开干 | 放行，交付下一张票 |
| **002** | EMPTY | 本轮合法为空（没有需要你做的东西）→ 明确写"无"，**不许编造** | 放行，但下游必须知情 |
| **003** | RETRY | 上次没做出结果（404）→ 同一件事**重做一遍**，别换方向 | 重发上一张票 |
| **004** | BLOCKED | 流程已停 → 不要再动手；等人来处理 | 停链 |

### 8.3 1xx 需求澄清与调研

| 码 | 名 | 指令正文 | 期望交付形状 |
|---|---|---|---|
| **101** | RESTATE | 只读用户原话，用你自己的话复述一遍（含点名的毛病），标出你没把握的地方 | restate + openQuestions[] |
| **102** | ANCHOR | 找出"像它"的东西（图 / URL / 产品），说明为什么像、哪里不像 | anchors[{ref,why}] |
| **103** | TRANSLATE | 调用需求转译器：拆解这条需求，以结构化形式输出（要做什么/不做什么/怎么算做完） | criteria[] 骨架 |
| **110** | RESEARCH_DOC | 看需求内容，然后做技术文献调查（GitHub / 论文 / 算法）；**建议调查途径见附录** | findings[] ≥2 带 url |
| **111** | RESEARCH_ENV | 看需求内容，然后做开发环境调查，调查内容见附录，**逐项完成交付** | findings[] kind=environment |
| **112** | RESEARCH_REF | 找参考图 / 参考产品 / 现实知识，给"像不像"的判断依据 | findings[] 带 ref |
| **120** | ABSORB | 这几份调查里，哪几条**真的改变了做法**？哪些被否、为什么？矛盾处你怎么取舍 | takeaways / rejected / conflicts |
| **121** | TRANSLATE2 | 把判据写成**可测**的：每条给阈值、给量法、给对应旋钮 | criteria[] + 阈值来源 |
| **130** | CONFIRM | 把定不下来的做成选择题去问用户，**每条都要给推荐答案** | questions[{q,recommend}] |
| **131** | CRITERIA | 定稿判据：能自动量的一条不许缺量法；量不了的写明谁签字 | intent.json |
| **140** | GAP | 按本轮缺口定向补调研（只查缺的那块，别扩写） | supplement.findings[] |
| **141** | REBRIEF | 把补调研吸收成**下一轮需求**：目标 / 判据增删改 / 候选工单 | nextRoundBrief |

### 8.4 3xx 执行与验收

| 码 | 名 | 指令正文 | 期望交付形状 |
|---|---|---|---|
| **300** | PLAN | 列工单 + 配执行员：谁改哪些文件、动哪几个旋钮、引用哪几条判据 | plan.json |
| **301** | SPLIT | 把大工单拆成窄票：每张只带自己的文件/参考切片/验收 | split.tasks[] |
| **310** | EXEC | 按工单执行：改代码 → 抓帧 → 至少 3 个变体 + 1 张单变量 A/B 帧 → 如实交 | rounds/NN.json |
| **320** | VERIFY | 验收：跑得起来吗？看得见东西吗？逐条判据过没过？ | verify.json |
| **321** | MERGE | 只拿产物与验收表合并选优（不许再改代码） | merge.json |
| **330** | CRITIQUE | 逐条对判据评审：像不像、哪里假、下一轮该动什么 | review.json |
| **340** | USER_REVIEW | 等你给意见（看哪张图、说什么都行） | user-review.json |
| **350** | DECIDE | 判断：再来一轮还是收？下一轮打什么？ | decide.json |
| **360** | SUMMARIZE | 写给人看的总结：做到什么程度、哪里还差、怎么复查 | summary.json |
| **361** | DELIVER | 交付：产物清单 + 建议 + 已知缺陷 | deliver.json |

### 8.5 4xx 打回与链路异常（程序发出，agent 也读）

| 码 | 名 | agent 收到要做什么 | 触发条件 |
|---|---|---|---|
| **404** | SOURCE_FAILED | 你（或你的调查员）上次没做出结果 → **重做**，别换方向 | 上游交不出可用结果 |
| **405** | TAINTED | 你的输入被更上游污染了 → **停下别做**，报给人 | 上游自己带了 405 |
| **420** | SHORT | 数量不够 → 按附录清单**补齐**后重交 | 数量检查不过 |
| **421** | FORMAT | 结构解析不了 → 按约定格式**改了重交** | 解析/必填字段失败 |
| **422** | VALUE | 某个值不在允许集合/范围内 → 改正后重交 | 枚举/类型/范围 |
| **423** | DANGLING | 你引用的条目不存在（悬空引用）→ 改成真实条目或删掉 | 引用完整性 |
| **424** | STALE | 你用的是旧输入（上游已更新）→ 重取后重做 | 输入 hash 与上游不符 |

### 8.6 5xx 程序自身

| 码 | 名 | 含义 | 动作 |
|---|---|---|---|
| **500** | INTERNAL | 程序节点自己出岔子（不是上游的锅） | 停链、报警、**不许改上游产物** |

## 九、字典条目的形状

```json
{
  "code": "110",
  "name": "RESEARCH_DOC",
  "audience": "agent",
  "instr": "看需求内容，然后做技术文献调查（GitHub / 论文 / 算法）。",
  "appendix": "refs/howto-research-doc.md",
  "expect": {
    "file": "research.json",
    "schema": { "findings": { "min": 2, "require": ["url", "kind", "usedFor"] } }
  },
  "onCheckFail": ["420", "421"],
  "next": "120"
}
```

- `instr` + `appendix`：**全部"要干什么"都在这儿**。程序节点里一行业务描述都不该有。
- `expect`：程序拿它做数量/格式/信号三段检查（它只知道"该有几个、该长什么样"）。
- `onCheckFail`：检查不过时程序回哪个码（420/421/422/423）。
- `next`：顺利时下游拿到的码。

**票面里带什么**：`{ code, instr, appendix 摘要, 上游 blocks, 上次返工单(若有) }`。
agent 不需要读整张表——它只需要当前这张票上的码。

## 十、程序节点的机械性（这一条是这次的核心）

程序节点**不知道自己在干什么**：
- 它不判断"这份调研有没有用"——只看数量够不够、格式对不对、码合不合法；
- 它的输出永远是「下一个码 + blocks」，业务含义由字典给；
- 所以换业务（渲染→压缩→接口）只换字典和码序，**程序代码不动**。

反过来说：**任何"要理解内容才判得了"的东西都不许写进程序节点**。它们要么进 agent（看字典干活），要么进判据闸（量出一个数、和带子比）。

## 十一、与当前代码的差异（改的时候看这张）

| 现状 | 目标 |
|---|---|
| 节点表写死中文标题「调研闸：按预算档位核调研完整性」 | 节点表只列**码**；标题/指令进字典 |
| 票面里由 `ticketFor` 拼业务描述 | 票面由字典的 `instr`+`appendix` 生成 |
| 信号只有 `status: done/failed` | 信号带 **code**（001/420/405…）+ blocks |
| 打回 = 写 `failed` 原地卡住 | 按 42x 打回上游 + 返工单 + maxRetry |
| check 混业务判断 | 只剩 数量/格式/信号值 三段 |

字典落地路径：`harness/signals.json`（随包发，带 `dictVersion`）；每次 run 把用到的 dictVersion 写进 `stages/*.json`，跨版本可追溯。
## 十二、两条结构铁律（2026-11-19 定，最后两条）

### ① 严禁两个 Agent 节点直接对接
**每一个 Agent 节点的前面，必须有一个程序节点。**

```
P ──submit──► A ──submit──► P ──submit──► A ──► P ──► A ──► …
```

- agent 的产物一律交给**程序节点**，不交给下一个 agent；
- 下一个 agent 拿到的东西，永远是**程序节点 Transform 出来的 blocks**；
- 于是整条链严格交替：P/A/P/A…；节点表里出现 A→A 相邻 = 结构性错误，加载时直接报错（建议在 `allNodes()` 里断言）。
- 既有节点里 `1.6-gate` 就是这个形状的样板：A(1.5) → P(1.6) → A(1.7)。
- 顺带解决：现在 `1.3/1.4/1.5` 这种"没有 check"的 agent 节点会**被结构消灭**——每个 agent 后面必有一个程序节点至少核它的交付形状。

**数量后果**：agent 节点 33 个 → 程序节点至少 33 个（其中少数是真闸，多数是"把上一份产物加工成下一份票"的过桥节点）。总数约翻倍，但每个都极薄。

### ② Agent 只知道自己的那一份
每个 Agent 节点拿到的票，**只包含四样东西**：

| 项 | 内容 |
|---|---|
| **信号值** | 当前这个码（001 / 110 / 310…），它决定"这是要我干什么" |
| **内容块 blocks** | 上游经过程序节点加工后的 `{code,tag,index,content}` 列表——**只有这些**，没有别的文件 |
| **技能 / 工具** | 做这件事该用的 skill 与工具（手册指针），别的领域的手册不给 |
| **对下游的交付契约** | 它必须交什么形状给下游**程序节点**（字段、数量、格式），交不上就按 42x 被打回 |

**Agent 之间互不知道同事在干什么**：
- 票里不出现"下一个是谁""上一个是谁""还有谁在跑"；
- agent 不许读别的 agent 的产物文件——读路径只开放 blocks 里给的那些（`readFiles[]` 的允许集**从 blocks 推导**，不再从 plan/split/intent 拼）；
- `active-agents.json` 这类名册只给人看，**不进 agent 上下文**；
- 因此调试全靠 `flow/<id>/` 的证据链（accept/check/out），不靠问 agent。

**一条待拍板**：这条规则意味着每个 agent 节点都应当是**干净上下文**（新会话或子代理），
否则同一个主 Agent 连做几个 agent 节点时，脑子里的"同事记忆"会绕过这条隔离——
要不要强制"一个 agent 节点 = 一个全新执行体"，需要你点头。

## 十三、票面（Agent 收到的全部）

```json
{
  "code": "310",
  "instr": "按工单执行：改代码 → 抓帧 → 至少 3 个变体 + 1 张单变量 A/B 帧 → 如实交",
  "appendix": ["refs/executor-brief.md"],
  "blocks": [
    { "code": "001", "tag": "工单", "index": 1, "content": { "kind": "file", "value": "flow/300-plan-r1/out.json" } }
  ],
  "skills": ["selfloop"],
  "deliver": {
    "to": "flow/310-exec-r1", "file": "rounds/01.json",
    "require": ["changes[]", "shot", "variants[]>=3", "abShots[]>=1", "readFiles[]"]
  }
}
```

票里**没有**：上游是谁、下游是谁、别人做到哪、整体进度。这张票就是它的全世界。
## 十四、执行体分级（对第十二节②的适用边界修正）

第十二节②「agent 之间互不知情」**只约束子代理**。主 Agent 是另一类执行体：

| | 主 Agent（manager 节点） | 子代理（worker 节点） |
|---|---|---|
| 执行体 | **同一个**，可连续跨多个节点 | 一次性，**干净上下文** |
| 记忆 | 允许带着自己历次节点的记忆（来龙去脉） | 不带，只有这张票 |
| 知道什么 | 当前码告诉它这一节要干什么；叠加它自己此前的经历 | 只有 信号值 + blocks + 技能/工具 + 交付契约 |
| 对同事 | **同样当黑盒**：不主动去看子代理在干什么 | 不知道有谁、也不知道别人做到哪 |

**要点**：
1. "来龙去脉"的**唯一合法来源是程序节点**——blocks 里的 `code/tag/index/from` 就是这条链的历史切片；主 Agent 靠它 + 自己的记忆理解上下文，不靠去问子代理、也不靠翻子代理的中间文件。
2. 主 Agent 的记忆**不许替代**程序节点的校验：它记得上一轮做过什么，但下一节要交什么形状，仍以这张票的 `deliver` 为准（记忆不是免检凭证）。
3. 所以票面不区分"老手/新手"，两者拿到的票形状一样；差别只在**执行体是不是同一个**。票里加一个字段标明：

```json
{ "code": "121", "executor": "main",   ... }   // manager 节点：主 Agent 接着做
{ "code": "310", "executor": "sub",    ... }   // worker 节点：开干净上下文交给子代理
```

4. 这条也顺手把"待拍板"里那条解决了：**不强制每个节点换执行体**，而是**节点声明 `executor`**——`main` 复用同一执行体（可带记忆），`sub` 必须新开（无记忆）。worker 节点一律 `sub`，manager 节点一律 `main`。

**仍然保留的约束**：哪怕是主 Agent，也**不许主动打探子代理**（读它的中间文件、问它进度）。子代理对它就是黑盒，只能通过程序节点拿到被加工过的 blocks。
## 十五、整改计划（六阶段，2026-11-19 定）

前置状态：`<repo>` 0.47.0 已落、`node --test` 498/498 绿、**未提交**。
现状与目标的差距集中在五处：校验寄生在 `done()`、信号只有 done/failed、没有 Transform 层、
Reject 不回溯、票面由 `ticketFor` 拼业务描述且能看到白名单以外的上下文。

### 阶段 0 · 字典与骨架（不动行为，1 天）

| 项 | 内容 |
|---|---|
| 改哪些文件 | 新建 `harness/signals.json`（字典 v1：0xx/1xx/3xx/4xx/5xx，带 `dictVersion`）；新建 `harness/signals.mjs`（`loadDict()` / `entry(code)` / `isKnown(code)`） |
| 怎么算做完 | `node --test` 全绿（基线 498）；新增用例：字典能被加载、未知码被判非法、每个码都有 `instr/expect/next` 三字段 |
| 风险 | 无（纯新增） |

### 阶段 1 · 程序节点五段式（只迁 3 个真 program 节点，3 天）

| 项 | 内容 |
|---|---|
| 改哪些文件 | 新建 `harness/program.mjs`：`runProgram(node, dir)` = Accept → Check → Reject → Transform → Submit，产物写 `flow/<id>/{accept,check,reject,out}.json`；`pipeline.mjs` 的 `step()` 改为调 `runProgram`；`1.1-preflight` / `1.6-gate` / `3.2-deliver` 的描述符改成 `accept/check/reject/transform/submit` 五段 |
| 怎么算做完 | ① 同一条 run 上，新旧实现对**同一个节点**给出一致的 pass/reject 结论；② `flow/<id>/` 三件产物齐全；③ 幂等：同输入跑两次 `out.json` 逐字节相同；④ `node --test` 全绿 |
| 风险 | 中。`checks.*` 里混着业务判断，迁的时候要挑：schema 留下、业务下沉（如 `verified` 的数值出带不属于 Check） |

### 阶段 2 · 信号带码（兼容层，2 天）

| 项 | 内容 |
|---|---|
| 改哪些文件 | `pipeline.mjs` 的 `writeSignal()` 增加 `code`；`stages/<id>.json` 形如 `{stage,status,code,by,at,blocks?,problems?}`；老 run 没有 code 视作 `001`；`done()` 在码不合法时按 `422` 打回 |
| 怎么算做完 | ① 新信号带 code；② 手写一个非法码（如 `999`）→ 被挡且日志点名「码不在字典内」；③ 老 run（无 code）照常跑；④ 全量测试绿 |
| 风险 | 低。主要是别把 `status` 与 `code` 两个维度搞混（status 是流转态、code 是指令） |

### 阶段 3 · A→P 严格交替（结构性，最重，1 周）

| 项 | 内容 |
|---|---|
| 改哪些文件 | `pipeline.mjs` 的 `phase1Nodes/roundNodes/phase3Nodes`：为每个 agent 节点生成前置 `<id>-gate`；`allNodes()` 加断言「不允许 A→A 相邻」；`done()` 里的 `checks[node.check]` 迁到对应 gate 的 check 规则；`tickets.mjs` 的票面改从 gate 的 `flow/<id>/out.json` 取 blocks |
| 怎么算做完 | ① 节点表里 P/A 严格交替（36 → 至少 66 个节点）；② 人为把两个 agent 节点排成相邻 → 加载即报错；③ 一条真实 run 能从 1.1 走到 3.2 不停；④ 全量测试绿（约 60+ 用例要跟着改节点 id） |
| 风险 | **高**。节点 id 变化会波及测试、UI（`routes.js` 读 active.json）、快照归档、历史 run 的 `stages/`。建议：新 id 用 `g-<节点id>` 形式保留旧 id 可解析；老 run 允许按旧节点表跑完（版本开关） |

### 阶段 4 · Reject 回溯与返工单（3 天）

| 项 | 内容 |
|---|---|
| 改哪些文件 | `program.mjs` 的 Reject 分支：删上游 `done` 信号 + 写 `rework/<上游id>.json` + 记 `retry`；`tickets.mjs` 生成票时注入 `rework` 段；`maxRetry` 默认 2，超过写 `blocked` |
| 怎么算做完 | ① 造「数量不足」：上游被回退到未完成、本节点 `rejected`、`rework/` 有文件；② 上游补齐后重交能过；③ 连续 3 次打回 → `blocked` 且不再自动回退；④ 全量测试绿 |
| 风险 | 中。回退会不会造成活锁（A 交 → P 退 → A 交同一份 → P 再退）要有次数上限兜住 |

### 阶段 5 · 票面隔离 + executor（3 天）

| 项 | 内容 |
|---|---|
| 改哪些文件 | `tickets.mjs`：票面只保留 `{code,instr,appendix,blocks,skills,deliver,executor}`；`pipeline.mjs` 的 `allowedReadPaths()` 改为**从 blocks 推导**（不再从 plan/split/intent 拼）；`active-agents.json` 不再进票面 |
| 怎么算做完 | ① 票面里搜不到其它节点 id（除了自己的 deliver.to）；② 越界读一个文件 → `readFiles` 校验挡住；③ worker 票面 `executor:"sub"`、manager 为 `"main"`；④ 全量测试绿 |
| 风险 | 中低。`allowedReadPaths` 收紧后，现有 run 可能被误挡——需要一个"老 run 不拦"的兼容开关 |

### 阶段 6 · 字典驱动节点表（收口，2 天）

| 项 | 内容 |
|---|---|
| 改哪些文件 | 节点表只留 `{id, code, kind}`；中文标题与指令文案全部搬进 `signals.json`；`ticketFor` 与 UI 文案都从字典取 |
| 怎么算做完 | ① 改字典里某条 `instr` 文案，代码零改动而票面/日志跟着变；② `pipeline.mjs` 里 grep 不到业务词（如"调研闸""验收"这类标题） |
| 风险 | 低，但**必须放最后**：前面几阶段还在动节点表 |

## 十六、整体验收（整改完成的定义）

1. **结构**：节点表 P/A 严格交替，加载时断言；`program.mjs` 是唯一的程序节点执行器。
2. **机械性**：`pipeline.mjs` 里没有业务描述文案；换业务只改 `signals.json`。
3. **可回溯**：任一节点都能在 `flow/<id>/` 找到 accept/check/out 三件；任一 agent 票面都能在 `tickets/` 找到且不含同事信息。
4. **可打回**：数量/格式/码不合法时，上游真的被回退并拿到返工单；超次数转 blocked。
5. **不回归**：`node --test` 全绿；星球单这类真实 run 能按新链路从 1.1 跑到 3.2。

## 十七、待拍板（动代码前必须定）

1. `maxRetry` 默认值（建议 2）。
2. 阶段 3 的节点 id 方案：`g-<id>` 还是 `<id>-gate`（影响测试与 UI 文案）。
3. 老 run 兼容策略：按 dictVersion 分流，还是只支持新 run（建议按版本分流）。
4. 字典码表冻结时机：建议阶段 0 冻结，后面只允许新增、不许改号。
## 十八、里程碑表（可测可验版 · 取代第十五节的排期粒度）

> 原则：**每个里程碑都必须能在一条真实的 run 上拿出可观察的证据**（一条命令 + 一个期望输出），
> 拿不出来的工作不单独排期，直接并进能验的那一档里。
> 第十五节保留作为技术范围说明，排期以本节为准。

| # | 里程碑 | 交付物 | 验收命令 | 期望结果 | 依赖 |
|---|---|---|---|---|---|
| **M1** | **码表可用** | `harness/signals.json` + `harness/signals.mjs` | `node harness/signals.mjs --code 110`<br>`node harness/signals.mjs --code 999`<br>`node --test test/signals.test.mjs` | 前者打印 instr/appendix/expect/next；后者 exit 3 且报「码不在字典内」；测试绿 | — |
| **M2** | **信号带码，坏码必挡** | `writeSignal` 加 `code`；上游码非法时下游程序节点拒收 | 在测试 run 手写 `stages/2.2-exec-r1.json` 里 `code:"999"` → `node harness/pipeline.mjs step --run <run>` | exit≠0，日志点名「上游码 999 不在字典内」，且**没有**写下一个节点的 done | M1 |
| **M3** | **三个真程序节点五段化** | `harness/program.mjs`；1.1 / 1.6 / 3.2 改成 accept/check/reject/transform/submit | 同一个 fixture run 上 `step` 跑到 1.1 通过后：`flow/1.1-preflight/{accept,check,out}.json` 三件在；连跑两次取 `sha256sum flow/1.1-preflight/out.json`；`node --test test/program.test.mjs` | 三件齐 + 两次 hash 相同 + **与改造前结论一致**（同 fixture 的另一份期望快照对比）+ 测试绿 | M2 |
| **M4** | **一对 A→P→A 打通（最小切片）** | 1.6-gate 的 out.json 成为 1.7 票面的唯一来源 | 跑到 1.7 出票后：`node -e "…读 tickets/1.7-absorb.json…"` 断言 `blocks[].from` 全是 `1.6-gate`；`grep -c "1.3-research-env\\|1.4-research-doc\\|1.5-research-ref" tickets/1.7-absorb.json` | 断言通过；grep 结果为 **0**（票面里出现上游 agent id 就说明还是 A→A） | M3 |
| **M5** | **全表 P/A 交替 + 加载断言** | 每个 agent 前置 `g-<id>`；`allNodes()` 断言 A→A 非法 | `node harness/pipeline.mjs status --run <真实run>`；再跑一次带 `SELFLOOP_TABLE_MUTANT=aa`（注入一对相邻 agent） | 前者打印 66+ 节点且交替；后者**必须报错退出**（弄坏能红） | M4 |
| **M6** | **打回能真退上游** | Reject 回溯：撤上游 done + `rework/<id>.json` + maxRetry | 造「1.6 数量不足」的 run：断言 `stages/1.5-research-ref.json` **不存在**、`rework/1.5-research-ref.json` **存在**、1.6 信号 `rejected`；补齐后重交 → exit 0；连打 3 次 → `blocked` | 三条断言全过 | M3 |
| **M7** | **票面隔离 + executor** | 票只含 `{code,instr,appendix,blocks,skills,deliver,executor}`；readFiles 从 blocks 推导 | `grep` 票面找其它节点 id；造一份 `rounds/NN.json` 让 `readFiles` 越界 → `done` | 票面里除自己 `deliver.to` 外**搜不到**任何节点 id；越界读 exit 1 且点名越界文件 | M5 |
| **M8** | **字典驱动（改文案不动代码）** | 节点表只剩 `{id,code,kind}`，文案全进字典 | 改 `signals.json` 里某条 `instr` → 重新出票；`git diff --stat`；`grep -c "调研闸\\|验收：" harness/pipeline.mjs` | 票面文本跟着变；diff 只有 signals.json；grep = 0 | M5 |

### 每个里程碑的通用回归

- `node --test` 全绿（当前基线 **498**，只许涨不许掉）；
- 真实 run（星球单）的 `pipeline status` 输出不退化；
- 不许出现"改完了但没人能证明"的提交。

### 为什么这样切

- **M3 之前不谈结构**：结构改造（M5）最大的风险是"改完不知道对不对"，先用 M3 把程序节点变成**有产物、可幂等验证**的东西，后面才有对照物。
- **M4 只做一对**：全表交替（M5）一次做完无法定位问题；先打通 `1.5 → 1.6 → 1.7` 这一对，证明"票面只来自程序节点"这条路走得通。
- **M6/M7 各自独立可验**：一个验"打回能不能退"，一个验"隔离有没有漏"，互不阻塞，可以并行派两个子代理。
- **M8 必须最后**：它要动所有节点表的文案，前面任何一档都在改节点表，早做等于白做。

### 可并行的组合

- 串行主干：**M1 → M2 → M3 → M4 → M5**
- M3 完成后：**M6** 与 **M7** 可以并行（不同文件、不同判据）
- M5 完成后：**M8**
## 十九、落地状态（2026-11-19 实施记录）

| 里程碑 | 状态 | 证据 |
|---|---|---|
| **M1 码表可用** | ✅ | `harness/signals.json` + `signals.mjs`；`node harness/signals.mjs --code 110` 打印指令、`--code 999` exit 3；`test/signals.test.mjs` 6 例 |
| **M2 信号带码** | ✅ | 节点表每节点声明 code，`writeSignal` 落码；上游码 999 → `step` exit 1 且不推进；`test/signal-code.test.mjs` 3 例 |
| **M3 五段式** | ✅ | `harness/program.mjs` + 1.1/1.6/3.2 迁移；`flow/<id>/{accept,check,out}.json`；同输入两次 out.json 逐字节相同；`test/program.test.mjs` 5 例 |
| **M4 A→P→A** | ✅ | 1.6 的 out.json 成为 1.7 票面 blocks 的唯一来源，票面搜不到 1.3/1.4/1.5；`test/chain.test.mjs` 2 例 |
| **M5 全表交替** | ✅ | 36→67 节点（32 个闸）；`allNodes` 断言 A→A 非法；`SELFLOOP_TABLE_MUTANT=aa` 必炸；`test/alternation.test.mjs` 4 例 |
| **M6 打回回溯** | ✅ | 撤上游 done + `rework/<id>.json` + 返工单进票；超次数转 blocked；`test/rework.test.mjs` 4 例 |
| **M7 票面隔离** | ✅ | `executor`(main/sub/human)；票面无同事 id；允许读来自 blocks；`test/isolation.test.mjs` 3 例 |
| **M8 字典驱动** | ✅ | 节点表零 `title` 字面量；`SELFLOOP_DICT` 换表即换票面；`test/dictionary-driven.test.mjs` 3 例 |

**对外不可见的内部节点**：闸（`<id>-gate`）标 `virtual`，`currentNode`/UI/顺序闸看到的仍是原有节点 id，
闸只在 `step`/`done` 推进时自动跑（`pendingGates`）。这样既满足"每个 agent 前面有程序节点"，又不动外部语义。

**仍是旧口径、待后续轮次下沉的**：`done()` 里的深检查（判据出带、快照、崩盘、上屏自检）仍写在 pipeline，
没有搬进闸的 Check——它们含业务判断，按契约应下沉到"判据闸"节点。当前用闸只做数量/格式，深检查留在原地保持兼容。
