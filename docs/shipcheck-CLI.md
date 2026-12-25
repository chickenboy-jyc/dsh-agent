# shipcheck CLI / MCP（原 `ruanjianjiance` 仓库，2026-12-18 并入）

> 这一份是从 `chickenboy-jyc/ruanjianjiance` 的 README 搬过来的独有内容。
> 那个仓库是 `engine/` 的源，2026-12-18 整个并进本仓库后改成「已并入」并归档 ——
> 代码、断言、对照样本现在都在这里，**没有第二份引擎**可以落后。

## 一、和灯板的分工

| 入口 | 回答什么 | 用什么 |
|---|---|---|
| `bin/checkup.mjs`（12 盏灯 / 页面） | **先看哪** —— 绿 / 红 / 不确定因素 | `lib/checkup.mjs` + `engine/lib/engine.mjs` |
| `bin/shipcheck.mjs`（逐条 findings） | **哪几行、能不能进 CI** —— 基线只拦新增 + 退出码 | `engine/lib/engine.mjs` + `engine/lib/report.mjs` |
| `bin/shipcheck-mcp.mjs`（stdio MCP） | 让 agent 调 `shipcheck_scan` / `shipcheck_rules` | 同上，一个结论 |

同一份 `scan()`，不是两套实现。基线文件只由 `shipcheck` CLI 写（`--write-baseline`），
`checkup` 那边基线只用来「压掉已知问题不参与判灯」，不负责生成。

---

## 二、是什么，为什么不是"一个测试 agent"

确定性扫描器，**不调用任何模型**。同一份代码跑两次结果必须完全一样 ——
做不到这一点的检查工具，不能用来判断"能不能上线"。

| 你踩过的 | 一个自由探索的测试 agent 会怎么复现它 |
|---|---|
| 分支规划容易发散 | 每次跑覆盖的路径都不一样，第二次和第一次结论不同 |
| 工具调用没有结果校验 | 它读到的"结果"是模型的转述，不是原文 |
| 太容易漂移 | 同一个 bug 可能报、可能不报，取决于上下文 |
| 上下文越多幻觉越大 | 文件一大，它就开始"总结"而不是"检查" |

**用一把会漂的尺子去量另一个会漂的东西，量出来的数没有意义。**

固定三件事：`扫（规则，纯函数） → 落盘（JSON，可 diff） → 验（基线只拦新增）`。
模型可以有，但它只出现在最后一环：**读报告、解释给人听**。判定权永远在规则里。

---

## 三、六条规则，各自能证什么、不能证什么

> 目录里是 6 个规则文件，引擎按目录全加载、全部会跑。其中 `no-guard` 只作人工巡检清单，
> **不计入结论** —— 所以有些地方会说「5 条计入结论」。这里一次列全，避免"点进目录数一遍是 6 个"。

| 规则 | 抓什么 | 能证明 | 不能证明 |
|---|---|---|---|
| `type-misuse` | 变量被当成它不可能是的类型用 | **必错**：这行一定抛异常 | 抛出来会不会被上层吞掉 |
| `silent-catch` | 异常被捕获但完全没用 | 这条通道失败时不留痕 | 这次失败会不会影响客户看到的答案 |
| `silent-promise` | `await` / `.then` 链的失败被吞（catch 空，或只有注释） | 这条异步链断掉时没人知道 | 上层有没有重试或兜底 |
| `runaway-function` | 函数长度 / 出口数 / 分支数 / 缩进深度 | 规模已超出人工可验证范围 | 里面具体哪一段有问题 |
| `unbounded-cache` | 模块级缓存无 TTL 无上限 | 进程跑久了只增不减、或永不刷新 | 底层数据到底会不会变 |
| `no-guard`（不计入结论） | 外部调用后没看到结果校验 | 这一段需要人看一眼 | 有校验、只是写法我没认出来 |

`critical` 只留给**静态可证必错**的那一类（目前只有 `type-misuse`），其余最高到 `high`。
理由很实际：如果第一屏永远是"不能上线"，喊三次以后就没人看了。

---

## 四、怎么证明它准

一个"什么都报"的扫描器和没有扫描器一样。所以它自带两个对照样本 + 一组断言
（现在都在 `bin/selftest.mjs` 的「shipcheck CLI / MCP / 外部检查器隔离」那一块，39 条）：

```bash
node bin/selftest.mjs                       # 全量 576 条
node bin/shipcheck.mjs fixtures/bug-sample.mjs    # 该报的：8 处（阻断 1 / 高危 3 / 提示 2 / 参考 2）
node bin/shipcheck.mjs fixtures/clean-sample.mjs  # 不该报的：0 处
```

- `fixtures/bug-sample.mjs` —— 每处都对应线上真实踩过的形态，必须全部报出来且不降级
- `fixtures/clean-sample.mjs` —— 全部写对，包括最容易被误报的写法（正则调 `.test`、布尔做 `===`、
  有 TTL 的缓存、有校验的调用、同名变量跨作用域），必须 **0 处**

原仓库那 41 条断言分了六组，每条都对应一次真实的错（并入时 6 条没搬，原因见 `bin/selftest.mjs` 里的注释）：

1. **对照样本**（9 条）：该报的全报、写对的 0 处。盯**档位**不盯"有没有命中" ——
   规则从 high 降成 medium 时，只数条数的断言照样全绿（2026-12-11 真发生过）。
2. **基线往返**（2 条）：旧问题被吃掉、另一个干净文件不受影响。
3. **基线挡板**（3 条，起子进程）：旧版基线被拒 → 退出码 64（不是 2）、重建指令指向 `bin/shipcheck.mjs`
   本身且不含 `checkup.mjs`、基线读不出来要报错退出（不许当成"没有基线"继续跑全量）。
   为什么要起子进程：要验的正是"退出码是多少、人看到哪句话"，在引擎层测出来的只是"会不会抛"。
4. **正则标志集**（1 条）：`d` / `v` 认得出，除法链不误判。两处判据（`literalType` 与 `regTest`）
   共用一份 `RE_FLAGS`，谁改窄这里就红。
5. **shim 绕路 / stderr 归因**（若干条）：`shimTarget` 解析的是**别人写的** `.cmd`，形状会变；
   `stderrHint` 的几种归因在同一台机器上没法同时复现。它们失败起来都很安静
   （返回 null → 放弃第二条路 → 灯继续灰，没有任何报错）。
6. **`--external` 的隔离**（9 条 + 文案 4 条）：见下。

附：4 条 MCP 握手断言（`initialize` / `tools/list` / `tools/call` / 基线版本不对要报错）是并进来时补的 ——
原仓库的 MCP 服务**一条断言都没有**，只有 README 一句"握手已验证"，那正是这台工具反对的"看起来能跑"。

> 顺带被自己的工具抓过一次：那 9 条隔离断言第一版里写了两行 `try { JSON.parse(...) } catch { /* 下面会红 */ }`
> —— 空 catch。`node bin/shipcheck.mjs .` 立刻多报 2 处。工具没冤枉我。

### 假阳性是怎么从 1105 降到 0 的

这是最该被记住的一段：它证明的不是"工具好用"，而是**测量工具本身必须先被校准**。

第一次在真实代码（29,211 行）上跑，`type-misuse` 报了 **1105 处**，逐条看几乎全是假阳性：

| 轮次 | 数量 | 根因 | 修法 |
|---|---|---|---|
| 1 | 1105 | 声明收集是全文件级的，没有作用域概念。`d` / `x` / `r` 这种短名字在几十个函数里各自重声明 | 加作用域链，按"最内层声明"比对 |
| 2 | 212 | 类型推断太贪：`Array.isArray(rows) ? rows : []` 被判成布尔；`SCENE_KITS.find(k => k.trigger.test(s))` 因为里面出现 `.test(` 也被判成布尔 | 只看**最后一个调用**是谁 |
| 3 | 115 | ① 正则字面量的 `i` 标志被当成变量名（`/x/i.test()`）② 声明跨行时 `rhs` 只截到半句 | 屏蔽正则修饰符；按语句边界读完整表达式 |
| 4 | 65 | 表达式体箭头函数的形参没被识别；`for (const c of ...)` 没被采集 | 收全形参与循环变量；同名出现"不可判声明"就整体不判 |
| 5 | 11 | 拿"整个表达式里出现过 `===`"当布尔 | 比较只看**同层** |
| 6 | **0** | — | — |

同一套校准里还发现另外两类错误：

- **`no-guard` 一开始报 59 处，抽样 8 条全是假阳性。** 原因是算行偏移时用
  `split('\n').join('\n').length` 反推，CRLF 文件每行少 1 个字符，检查窗口整个偏掉。
  修掉后 59 → 11 → 5。**不是对方没写，是我的尺子量错了。**
- **`silent-catch` 一开始报 343 处，89 处是错的。** 判"有没有用到异常变量"的正则写成了
  "`e` 后面必须跟非点号字符"，于是最常见的 `catch (e) { console.error(e.message) }` 被判成没引用。
  修正后 343 → 254。**这个错误的方向是"多报"，看起来像尽职，实际是在诬告。**

---

## 五、基线：281 处不可能一次修完，但新加的不许进来

```bash
node bin/shipcheck.mjs <目标> --write-baseline .shipcheck-baseline.json   # 第一次（只做一次）
node bin/shipcheck.mjs <目标> --baseline .shipcheck-baseline.json         # 以后每次改完
```

指纹 = `规则 + 相对路径 + 归一化后的证据行`。**刻意不看行号**（改一行代码行号就全变），
也**刻意按形状归并**：同一文件里 40 个写法一样的 `} catch (e) {` 只占一个指纹，
基线里记的是"这个形状允许出现几次"，多一个就报。

用**相对路径**而不是文件名，是因为只用文件名会撞车，而撞车的后果是"新增被旧额度吃掉"：

```
src/a.js 和 lib/a.js 各一份同样的 fetch("/x").catch(() => {})
  → 只比文件名：同一个指纹、计数 2
  → 两处都修好后，在 module/a.js 新引入同样的 bug
  → 基线说"压掉 2 条已知问题"，那 2 条额度正好花掉新 bug
  → 结果里一行都没有它，判红 0 条、退出码 2、灯是绿的
```

**破坏性变更**：基线文件带 `version`，v1 按文件名算、v2 按相对路径算。旧文件被直接拒掉
（退出码 64），不会悄悄失效 —— 静默地"看起来在工作但结论全错"比报错坏得多。

代价说清楚：① 同一形状下删一个旧的、加一个同样的，工具看不出来（它拦"变多"，不拦"换位置"）；
② 证据行参与指纹，把一行改好之后，同一文件里其他规则命中那一行的条目会作为"新增"冒出来
（严重度通常 `low`）—— 所以**判红要看档位，不要看条数**。

---

## 六、`--external`：可以被看见，但不能被引用

`--external` 会跑一遍 oxlint 并在报告末尾单列一节，标注「不计入结论、不影响退出码」。

```bash
node bin/shipcheck.mjs src/ --external --json | jq '{summary, ext: .external.summary}'
# summary 与不加时逐字段相同；外部结果在 .external 里，自己看，不进判定
```

为什么不做成默认开启、也不并进 `findings`：这个工具的卖点是「同输入同输出」，而检查器的
版本、装没装、规则集三样都随机器变。接进主链路，尺子就变成"看环境给你什么答案"。

边界是硬的：

- 默认不开（不装任何东西、不联网，行为与之前逐字节相同）
- 开了也**只输出**：不并进 findings、不参与 verdict、不碰退出码
- `ok:false` 时说"没查成"，绝不说"没问题" —— 这两句的处置方向相反
- 不走基线（给非确定性结果做基线，等于把"今天 oxlint 心情不同"写成"已知问题"）

渲染放在 `engine/lib/external-report.mjs`（纯字符串拼装，能单独测文案）。
不塞进 `engine/lib/report.mjs` —— 那是确定性输出层，**物理隔开比注释可靠**。

实测（2026-12-14）：自研 5 条报 9 处，oxlint 另报 11 处，**规则类型零重叠** ——
两边一个管"业务语义上的后果"，一个管"语言层面的确定规则"，谁也替不了谁。

---

## 七、MCP 挂法

```json
{
  "mcpServers": {
    "shipcheck": {
      "command": "node",
      "args": ["<绝对路径>/dsh-agent/bin/shipcheck-mcp.mjs"]
    }
  }
}
```

| 工具 | 参数 | 返回 |
|---|---|---|
| `shipcheck_scan` | `path`（必填）`/ rules / baseline / max / format` | 报告文本，或 `format:"json"` 的 JSON |
| `shipcheck_rules` | — | 规则表，以及每条规则能证明什么、不能证明什么 |

**给 agent 的用法约束**：只做两件事 —— 调 `shipcheck_scan`、把返回的文字原样转述或摘录。
**不要让它自己判断"这处算不算问题"**，那就是又回到用会漂的尺子量东西。

基线读不出来 / 版本不对，在 MCP 这条路上必须**抛错**而不是"当成没有基线"继续跑：
对 agent 消费者比对人更致命 —— 人会去查，agent 拿到全量结果会直接转述成
"你这个项目有 254 个问题"，然后据此排优先级。这条有断言盯着。

---

## 八、它查不到的（比上面都重要）

| 查不到的 | 为什么 | 只能靠什么 |
|---|---|---|
| 判定链走没走对 | 需要知道"这句话应该被分到哪一类" | 埋点：每个 label 分支点各记一行 |
| 该拒的有没有拒 | 拒得对不对是业务判断，不是语法问题 | 造 50 条"该拒"验收集 |
| 话术得不得体 | 同一个意思有几十种说法，没有对错只有合适 | 真人客服过一遍 |
| 检索召回够不够 | 取决于知识库里有没有那个词 | 输入层三种语汇结构的统计 |
| 降级是"设计"还是"失灵" | `catch { return null }` 两种情况长得一模一样 | 插桩 + 执行计数 |
| `total: 0` 到底是好是坏 | 同一个值两种含义 | 把"执行次数"和"异常次数"分开记 |

**它能把"改了不知道对不对"变成"至少知道有没有变多"，但不能替你判断变多的是不是关键的那一处。**

---

## 九、已知限制

- 只支持 JS / TS 系（`.mjs/.cjs/.js/.jsx/.ts/.tsx` + HTML/Vue 里内联的 `<script>`），不做类型检查 ——
  真正的类型检查应该用 `tsc --checkJs --noEmit`
- 声明只在 `const NAME = ` / `for-of` / 解构三种形态上采集；`let` 会被重新赋值，一律不判（宁可漏）
- `no-guard` 是启发式，窗口 10 行，只做人工巡检清单，不计入结论
- 一次只能覆盖单文件内的作用域。跨文件 exports / 全局注入的变量认不出来，遇到就跳过
- 目录扫描默认跳过 `node_modules` / `.git` / `out` / `dist` / `_bak_` / `*.bak` / `*.min.js`，
  另外读 `.shipcheckignore`（一行一个，支持 `*`，`#` 注释）
- `--external` 是可选开关、不进结论；代价是外部结果不走基线，也不参与 `--write-baseline`

---

## 十、用法速查

```bash
node bin/selftest.mjs                      # 工具自测（改规则后必跑）
node bin/shipcheck.mjs src/                # 扫目录
node bin/shipcheck.mjs a.js --max 50       # 每个规则展开 50 条
node bin/shipcheck.mjs a.js --only type-misuse,silent-catch
node bin/shipcheck.mjs a.js --json --out r.json   # 给 CI / agent 吃
node bin/shipcheck.mjs a.js --md r.md      # 贴进汇报
node bin/shipcheck.mjs a.js --quiet        # 只要结论行
node bin/shipcheck.mjs a.js --external     # 额外跑 oxlint。**不进结论、不改退出码**

# 退出码：0 无阻断；1 有 critical；2 扫描本身失败（环境问题）；64 参数/配置错
```

CI 里只拦 `critical`。其余进报表，不进闸门。

---

## 目录（这一块相关的）

```
bin/shipcheck.mjs             CLI
bin/shipcheck-mcp.mjs         MCP 服务（stdio JSON-RPC）
engine/lib/scan.mjs           源码底座：屏蔽注释/字符串、括号配对、作用域、表达式边界
engine/lib/engine.mjs         扫描引擎（灯板 / CLI / MCP 共用同一份）
engine/lib/report.mjs         分级 / 基线指纹 / 文本·JSON·Markdown 三种输出
engine/lib/external.mjs       外部检查器适配层（oxlint / eslint）。`--external` 才加载
engine/lib/external-report.mjs 外部检查器结果的渲染（纯字符串，不做判定）
engine/rules/*.mjs            6 条规则（no-guard 不计入结论）
fixtures/bug-sample.mjs       该报的
fixtures/clean-sample.mjs     不该报的
```

原仓库还有两个双击用的 `.bat` 和一个对着 `%TEMP%\ai-guide.js` 生成的演示 `baseline.json`，
没有搬（前者只是包了一层 CLI，后者是临时文件的基线）。要用就在本仓库根目录
`node bin/shipcheck.mjs <目标> --write-baseline <自己起名的文件>` 重新生成一份。
