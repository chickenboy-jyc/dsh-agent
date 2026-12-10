// 埋雷样本：每一处"应该被查出来"和"不该被误报"的地方，答案都写在下面。
//
// 用途：验证这台机器到底有没有用。
// 判据不是"跑通了"，而是"召回率"——我埋了 N 处，它查出几处、误报几处。
//
// ===== 标准答案在哪 =====
//
// **不看下面这张表，看代码行上的标记。** 每处要点都带一个行内标记：
//   `// ← [应命中 N] 说明`   → 这一行（±3 行内）必须有命中
//   `// ← [不该报 X] 说明`   → 这一行（±3 行内）必须没有命中
//
// 为什么不写死行号：这张表原来写的是"第 41 行"，后来我往文件里加了几行，
// 全部失效了 —— 而失效的答案比没有答案更糟，它会让人以为"规则漏报了"。
// 行内标记跟着代码走，永远不会错位。
// bin/selftest.mjs 直接解析这些标记，所以答案只有这一份，不存在两处不同步。
//
// ===== 埋了什么 =====
//
// [应命中 1] 空 catch                              → silent-catch / high
// [应命中 2] catch 只有注释                        → silent-catch / high
// [应命中 3] catch 里 return null                  → silent-catch / high（断链风险）
// [应命中 4] catch 有代码但不引用 e                 → silent-catch / medium
// [应命中 5] 顶层 Map 无 delete/clear/size 且名字带 Cache → unbounded-cache
// [应命中 6] fetch 后 10 行无任何校验特征           → no-guard
// [应命中 7] 布尔当正则用 .test()                   → type-misuse / critical
// [应命中 8] 函数 212 行（超 200 阈值）             → runaway-function
//
// [不该报 A] catch (e) { console.error(e.message) } —— 引用了异常，是"降级有痕"
// [不该报 B] catch { cleanup() } —— 无绑定变量，ES2019 允许，不算吞异常
// [不该报 C] 顶层 Map 但有 .delete() —— 有淘汰
// [不该报 D] fetch 后紧跟 if (!r) —— 有校验
// [不该报 E] 布尔正常用于 if —— 不是误用
// [不该报 F] 普通函数，远低于阈值 —— 不该报
// [不该报 G] fetch 后校验被 4 行注释推到第 11 个物理行 —— 注释不占窗口，不该报
//
// 也就是说：应命中 9，不该报 7。
//
// 【2026-12-10 修订】原来是 8 应命中 + 7 不该报。
// 多出来的那一条是 safeLoad：它原本标着 [不该报 B]，理由是"无绑定变量"。
// 那个理由是错的 —— 它把「没有可引用的异常变量」当成了豁免条件，
// 而真正的豁免条件应该是「失败有地方去」。cleanup() 之后错误凭空消失，
// 上层收不到信号、日志里也没有，这跟"吞掉"没有区别。
// 它当时没被报出来，不是因为规则判断对了，而是因为规则的正则要求
// `catch` 后面必须有括号，`catch {` 这种 ES2019 写法根本没被扫到。
// 修掉那个盲区之后，这一处才第一次被看见。
//
// 同时新增 safeLoadOrNull 作为对照：同样无绑定，但它把失败作为数据返回 —— 那才是不该报的。
// 如果它报出的条数远少于 8，说明漏报；如果它报了 A~G 里任何一条，说明误报。
// 这两种情况都叫"不行"——漏报让你以为没事，误报让你不再相信它。

// ---------- silent-catch：4 处应命中 + 2 处不该报 ----------

export function parseConfig(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
  } // ← [应命中 1] 空 catch
}

export function readCacheFile(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch (e) {
    console.error(e.message); // ← [不该报 A] 引用了 e，降级有痕
    return '';
  }
}

export function runTask(fn) {
  try {
    return fn();
  } catch (e) {
    // ← [应命中 2] 只有注释
  }
}

export function safeLoad() {
  try {
    return load();
  } catch {
    // ← [应命中 9] 无绑定变量，但失败仍然没留下任何痕迹
    //
    // 这一处原来是 [不该报 B]，理由是"无绑定变量，允许"。
    // 那个理由是错的，而且错得很典型：它把「没有可引用的异常变量」当成了豁免条件。
    // 真正的豁免条件应该是「失败有地方去」—— 这里 cleanup() 之后错误就凭空消失了，
    // 上层收不到任何信号，日志里也没有。
    //
    // 当时没暴露，是因为规则的正则要求 catch 后面必须有括号（`catch (e)`），
    // `catch {` 这种 ES2019 写法**根本没被扫到**。修了这个盲区之后，
    // 这一处才第一次被看见 —— 看见的结论是"该报"。
    cleanup();
  }
}

// 对照：同样是 `catch {`，但失败确实被送出去了（写进返回值）
export function safeLoadOrNull() {
  try {
    return load();
  } catch {
    return { ok: false, reason: 'load failed' }; // ← [不该报 B] 失败作为数据传出
  }
}

export function findUser(id) {
  try {
    return db.get(id);
  } catch (e) {
    return null; // ← [应命中 3] catch 里 return，断链风险
  }
}

export function countItems(list) {
  try {
    return list.length;
  } catch (e) {
    fallbackCount = 0; // ← [应命中 4] 有兜底但从不引用 e
    return fallbackCount;
  }
}

// ---------- unbounded-cache：1 处应命中 + 1 处不该报 ----------

const userCache = new Map(); // ← [应命中 5] 名字带 Cache，全文无 delete/clear/size>

const sessionMap = new Map(); // ← [不该报 C] 下面有 delete

export function dropSession(id) {
  sessionMap.delete(id);
}

// ---------- no-guard：1 处应命中 + 1 处不该报 ----------

export async function loadRemote(url) {
  const r = await fetch(url); // ← [应命中 6] 后 10 行无校验特征
  const body = r.body;
  const meta = body.meta;
  const name = meta.name;
  const id = name.id;
  const tag = id.tag;
  const note = tag.note;
  const out = note.out;
  return out;
}

export async function loadRemoteSafe(url) {
  const r = await fetch(url); // ← [不该报 D] 紧跟 if (!r)
  if (!r) return null;
  return r.json();
}

// 这个考点是扫自己时抓到的真误报：校验明明有，但中间隔了几行注释，
// 被推到第 11 个物理行，刚好出窗口。注释和空行不该占窗口名额 ——
// 人读代码找校验时会跳过注释，工具按物理行数就等于"解释得越清楚越容易被误报"。
export async function loadRemoteWithNotes(url) {
  const r = await fetch(url); // ← [不该报 G] 校验被 4 行注释推到第 11 个物理行，但在第 6 个有效行内
  clearTimeout(0);

  // 这一层为什么要判 status：
  // 上游网关在限流时会回 429，body 是 HTML 不是 JSON，
  // 直接 r.json() 会抛，而抛出来的错会被上层当成"网络问题"重试三次。
  // 所以先看状态码，再决定要不要解析。
  if (r.status !== 200) return null;

  const body = await r.json().catch(() => null);
  return Array.isArray(body?.rows) ? body.rows : [];
}

// ---------- type-misuse：1 处应命中 + 1 处不该报 ----------

export function checkSale(row) {
  const isSale7 = true; // ← [应命中 7] 布尔当正则用
  if (isSale7.test(row.name)) return 1;
  return 0;
}

export function checkSaleOk(row) {
  const isSale7 = true;
  if (isSale7) return 1; // ← [不该报 E] 正常布尔判断
  return 0;
}

// ---------- runaway-function：1 处应命中（210 行） ----------

export function monsterFunction(input) { // ← [应命中 8] 212 行，超 200 行阈值
  // 这个函数故意写到 210 行，用来验证"函数规模"能不能被抓到。
  // 下面全是无意义的语句，只为撑行数。规则只报数字，不做语义判断。
  let acc = 0;
  let i = 0;
  acc += 1; i += 1; // 1
  acc += 1; i += 1; // 2
  acc += 1; i += 1; // 3
  acc += 1; i += 1; // 4
  acc += 1; i += 1; // 5
  acc += 1; i += 1; // 6
  acc += 1; i += 1; // 7
  acc += 1; i += 1; // 8
  acc += 1; i += 1; // 9
  acc += 1; i += 1; // 10
  acc += 1; i += 1; // 11
  acc += 1; i += 1; // 12
  acc += 1; i += 1; // 13
  acc += 1; i += 1; // 14
  acc += 1; i += 1; // 15
  acc += 1; i += 1; // 16
  acc += 1; i += 1; // 17
  acc += 1; i += 1; // 18
  acc += 1; i += 1; // 19
  acc += 1; i += 1; // 20
  acc += 1; i += 1; // 21
  acc += 1; i += 1; // 22
  acc += 1; i += 1; // 23
  acc += 1; i += 1; // 24
  acc += 1; i += 1; // 25
  acc += 1; i += 1; // 26
  acc += 1; i += 1; // 27
  acc += 1; i += 1; // 28
  acc += 1; i += 1; // 29
  acc += 1; i += 1; // 30
  acc += 1; i += 1; // 31
  acc += 1; i += 1; // 32
  acc += 1; i += 1; // 33
  acc += 1; i += 1; // 34
  acc += 1; i += 1; // 35
  acc += 1; i += 1; // 36
  acc += 1; i += 1; // 37
  acc += 1; i += 1; // 38
  acc += 1; i += 1; // 39
  acc += 1; i += 1; // 40
  acc += 1; i += 1; // 41
  acc += 1; i += 1; // 42
  acc += 1; i += 1; // 43
  acc += 1; i += 1; // 44
  acc += 1; i += 1; // 45
  acc += 1; i += 1; // 46
  acc += 1; i += 1; // 47
  acc += 1; i += 1; // 48
  acc += 1; i += 1; // 49
  acc += 1; i += 1; // 50
  acc += 1; i += 1; // 51
  acc += 1; i += 1; // 52
  acc += 1; i += 1; // 53
  acc += 1; i += 1; // 54
  acc += 1; i += 1; // 55
  acc += 1; i += 1; // 56
  acc += 1; i += 1; // 57
  acc += 1; i += 1; // 58
  acc += 1; i += 1; // 59
  acc += 1; i += 1; // 60
  acc += 1; i += 1; // 61
  acc += 1; i += 1; // 62
  acc += 1; i += 1; // 63
  acc += 1; i += 1; // 64
  acc += 1; i += 1; // 65
  acc += 1; i += 1; // 66
  acc += 1; i += 1; // 67
  acc += 1; i += 1; // 68
  acc += 1; i += 1; // 69
  acc += 1; i += 1; // 70
  acc += 1; i += 1; // 71
  acc += 1; i += 1; // 72
  acc += 1; i += 1; // 73
  acc += 1; i += 1; // 74
  acc += 1; i += 1; // 75
  acc += 1; i += 1; // 76
  acc += 1; i += 1; // 77
  acc += 1; i += 1; // 78
  acc += 1; i += 1; // 79
  acc += 1; i += 1; // 80
  acc += 1; i += 1; // 81
  acc += 1; i += 1; // 82
  acc += 1; i += 1; // 83
  acc += 1; i += 1; // 84
  acc += 1; i += 1; // 85
  acc += 1; i += 1; // 86
  acc += 1; i += 1; // 87
  acc += 1; i += 1; // 88
  acc += 1; i += 1; // 89
  acc += 1; i += 1; // 90
  acc += 1; i += 1; // 91
  acc += 1; i += 1; // 92
  acc += 1; i += 1; // 93
  acc += 1; i += 1; // 94
  acc += 1; i += 1; // 95
  acc += 1; i += 1; // 96
  acc += 1; i += 1; // 97
  acc += 1; i += 1; // 98
  acc += 1; i += 1; // 99
  acc += 1; i += 1; // 100
  acc += 1; i += 1; // 101
  acc += 1; i += 1; // 102
  acc += 1; i += 1; // 103
  acc += 1; i += 1; // 104
  acc += 1; i += 1; // 105
  acc += 1; i += 1; // 106
  acc += 1; i += 1; // 107
  acc += 1; i += 1; // 108
  acc += 1; i += 1; // 109
  acc += 1; i += 1; // 110
  acc += 1; i += 1; // 111
  acc += 1; i += 1; // 112
  acc += 1; i += 1; // 113
  acc += 1; i += 1; // 114
  acc += 1; i += 1; // 115
  acc += 1; i += 1; // 116
  acc += 1; i += 1; // 117
  acc += 1; i += 1; // 118
  acc += 1; i += 1; // 119
  acc += 1; i += 1; // 120
  acc += 1; i += 1; // 121
  acc += 1; i += 1; // 122
  acc += 1; i += 1; // 123
  acc += 1; i += 1; // 124
  acc += 1; i += 1; // 125
  acc += 1; i += 1; // 126
  acc += 1; i += 1; // 127
  acc += 1; i += 1; // 128
  acc += 1; i += 1; // 129
  acc += 1; i += 1; // 130
  acc += 1; i += 1; // 131
  acc += 1; i += 1; // 132
  acc += 1; i += 1; // 133
  acc += 1; i += 1; // 134
  acc += 1; i += 1; // 135
  acc += 1; i += 1; // 136
  acc += 1; i += 1; // 137
  acc += 1; i += 1; // 138
  acc += 1; i += 1; // 139
  acc += 1; i += 1; // 140
  acc += 1; i += 1; // 141
  acc += 1; i += 1; // 142
  acc += 1; i += 1; // 143
  acc += 1; i += 1; // 144
  acc += 1; i += 1; // 145
  acc += 1; i += 1; // 146
  acc += 1; i += 1; // 147
  acc += 1; i += 1; // 148
  acc += 1; i += 1; // 149
  acc += 1; i += 1; // 150
  acc += 1; i += 1; // 151
  acc += 1; i += 1; // 152
  acc += 1; i += 1; // 153
  acc += 1; i += 1; // 154
  acc += 1; i += 1; // 155
  acc += 1; i += 1; // 156
  acc += 1; i += 1; // 157
  acc += 1; i += 1; // 158
  acc += 1; i += 1; // 159
  acc += 1; i += 1; // 160
  acc += 1; i += 1; // 161
  acc += 1; i += 1; // 162
  acc += 1; i += 1; // 163
  acc += 1; i += 1; // 164
  acc += 1; i += 1; // 165
  acc += 1; i += 1; // 166
  acc += 1; i += 1; // 167
  acc += 1; i += 1; // 168
  acc += 1; i += 1; // 169
  acc += 1; i += 1; // 170
  acc += 1; i += 1; // 171
  acc += 1; i += 1; // 172
  acc += 1; i += 1; // 173
  acc += 1; i += 1; // 174
  acc += 1; i += 1; // 175
  acc += 1; i += 1; // 176
  acc += 1; i += 1; // 177
  acc += 1; i += 1; // 178
  acc += 1; i += 1; // 179
  acc += 1; i += 1; // 180
  acc += 1; i += 1; // 181
  acc += 1; i += 1; // 182
  acc += 1; i += 1; // 183
  acc += 1; i += 1; // 184
  acc += 1; i += 1; // 185
  acc += 1; i += 1; // 186
  acc += 1; i += 1; // 187
  acc += 1; i += 1; // 188
  acc += 1; i += 1; // 189
  acc += 1; i += 1; // 190
  acc += 1; i += 1; // 191
  acc += 1; i += 1; // 192
  acc += 1; i += 1; // 193
  acc += 1; i += 1; // 194
  acc += 1; i += 1; // 195
  acc += 1; i += 1; // 196
  acc += 1; i += 1; // 197
  acc += 1; i += 1; // 198
  acc += 1; i += 1; // 199
  acc += 1; i += 1; // 200
  acc += 1; i += 1; // 201
  acc += 1; i += 1; // 202
  acc += 1; i += 1; // 203
  acc += 1; i += 1; // 204
  acc += 1; i += 1; // 205
  return acc + i + input;
}

// ---------- 不该报 F：50 行左右的正常函数 ----------

export function normalFunction(a, b) { // ← [不该报 F] 只有 10 行，远低于阈值
  if (!a) return b;
  const total = a + b;
  const lines = [];
  for (let i = 0; i < total; i++) {
    lines.push(i);
  }
  return lines;
}
