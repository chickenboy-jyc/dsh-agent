# .diffcheck —— 三个"查自己"的工具

不是产品代码，不进打包，不参与 `bin/selftest.mjs`。放这里是因为它们证明的东西在别处证明不了；
同时标明哪些是**一次性**的，免得后人以为要维护。

| 文件 | 证明什么 | 怎么跑 | 还要不要 |
|---|---|---|---|
| `board-e2e.sh` | 12 盏灯**真的会红**，也**真的会保持绿** | `bash .diffcheck/board-e2e.sh` | **要**。唯一能证明灯板行为的工具，判据代码读得再对也替代不了 |
| `diff-two-engines.mjs` | 新旧引擎在同一批语料上的漏报 / 新增 / 档位变化 | `node .diffcheck/diff-two-engines.mjs <旧引擎根> <新引擎根> <语料…>` | **一次性**。回填之后两侧引擎已一致，现在跑 diff 恒为空 |
| `typeof-truth.mjs` | `literalType()` 的判定和 JS 引擎的真值是否一致 | `node .diffcheck/typeof-truth.mjs <引擎根> <语料…>` | **要**。新增或放宽类型判据时跑一次 |

`board-e2e.sh` 自己建 `/tmp/board-e2e` 并清理，其余两个要显式传路径 —— 都不写死机器路径，换台机器能跑。

## 三个都做过变异验证

全绿可能只是因为它什么都没查。所以每个工具都用"故意弄坏被测件"证明过自己会红：

| 工具 | 变异 | 结果 |
|---|---|---|
| `board-e2e.sh` | 把 `silent_promise` 的判官改成永远 green | `PASS 11 / FAIL 1`，红在裸 fetch 那条 |
| `typeof-truth.mjs` | 把 `scan.mjs` 的正则字面量判断退回 `[^\/\n]*` | 立刻抓出 2 条 `miss`，精确指向 `SCRIPT_RE` 和 `_check_html_js.js` |
| `board-e2e.sh`（反向） | 含 `<\/` 的正则不许判红 | 修假警报时加的，防手滑退回去 |

## 一条教训：工具也会给错方向的确定结论

这一轮建这三个工具来查自己，三个都出过毛病：

- `diff-two-engines.mjs` 把 A 类（新增漏报）**一律**标成危险 —— 其中 2 条实际是被我**修掉的假警报**（正则含 `<\/a>`、`<\/script>`）。逐条读代码才判出来。
- `typeof-truth.mjs` 第一版用"右值以 `/` 开头"判 RegExp，而要验的 `literalType()` 判 RegExp 用的也是"以 `/` 开头" —— 一把尺子量两次，必然一致。改用 `Object.prototype.toString.call()`（走 `Symbol.toStringTag`，跨 realm 有效；`instanceof` 在 `vm` 里会失败）。
- 我自造的样本连续 4 次不成立，而我把"样本错了"读成了"引擎漏报"。所以后来改成差分：差分不需要我猜"典型是什么"。
