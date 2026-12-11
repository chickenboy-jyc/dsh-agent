#!/usr/bin/env bash
# 灯板端到端核验：拿一个 12 绿的真实项目，逐个注入真缺陷，看对应的灯会不会红。
#
# 为什么不读判据代码来验证：读代码只能证明"它打算这么判"，
# 注入缺陷才能证明"它真的这么判"。这一轮已经见过三次"代码看着对、行为不对"：
#   · 注释替代码实现了功能（忽略清单写好了没人传）
#   · 灯板判据要 high 而规则写死 low（恒绿死灯）
#   · 三元两支都写 ok（展示层替数据层撒谎）
# 三次都读得懂代码，三次都要跑才发现。
#
# 方向也要双向：
#   注入真缺陷 → 必须红（否则漏报）
#   注入正确代码 → 必须保持绿（否则假警报）
# 只测一个方向的自检，等于只测了一半。
set -u

CHECKUP="node bin/checkup.mjs"
WORK="/tmp/board-e2e"
PASS=0; FAIL=0

board() { $CHECKUP "$1" 2>&1 | grep -E '^通过'; }

# 取某一盏灯的状态行
light() { $CHECKUP "$1" 2>&1 | grep -F "$2" | head -1; }

run_case() {
  local name="$1"; local dir="$2"; local lightName="$3"; local expect="$4"
  local out; out=$(light "$dir" "$lightName")
  local state="?"
  case "$out" in
    *"●"*) state="green" ;;
    *"○"*) state="red" ;;
    *"◌"*) state="gray" ;;
  esac
  if [ "$state" = "$expect" ]; then
    echo "PASS  $name → $lightName = $state"
    PASS=$((PASS+1))
  else
    echo "FAIL  $name → $lightName = $state（期望 $expect）"
    echo "      $out"
    FAIL=$((FAIL+1))
  fi
}

# ── 基线项目：一个真的 12 绿的最小工程 ────────────────────────────
make_base() {
  rm -rf "$1"; mkdir -p "$1/.github/workflows"
  cat > "$1/package.json" <<'EOF'
{ "name": "board-e2e", "version": "1.0.0", "scripts": { "test": "node test.js" },
  "dependencies": { "left-pad": "^1.3.0" } }
EOF
  printf '{"lockfileVersion":3}\n' > "$1/package-lock.json"
  printf 'node_modules/\n' > "$1/.gitignore"
  printf 'name: ci\non: [push]\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n' > "$1/.github/workflows/ci.yml"
  printf 'import assert from "node:assert";\nassert.equal(1+1, 2);\n' > "$1/test.js"
  cat > "$1/app.js" <<'EOF'
export function hello(req, res) {
  res.json({ ok: true, name: String(req.query.name || 'world') });
}
EOF
  ( cd "$1" && git init -q 2>/dev/null; git add -A 2>/dev/null )
}

echo "=== 0) 基线：必须 12 绿 ==="
make_base "$WORK/base"
BASE=$(board "$WORK/base")
echo "  $BASE"
case "$BASE" in
  *"通过 12 / 不通过 0 / 没查成 0"*) echo "PASS  基线 12 绿"; PASS=$((PASS+1)) ;;
  *) echo "FAIL  基线不是 12 绿：$BASE"; FAIL=$((FAIL+1)) ;;
esac

echo ""
echo "=== 1) 注入真缺陷，对应的灯必须红 ==="

# type-misuse critical
rm -rf "$WORK/t1"; cp -r "$WORK/base" "$WORK/t1"
cat >> "$WORK/t1/app.js" <<'EOF'
export function bad(a, b) {
  const flag = a > b;
  flag.exec('x');
  return flag;
}
EOF
run_case "布尔当对象用" "$WORK/t1" '静态可证必崩' red

# data_loss：读失败当空、覆盖写回
rm -rf "$WORK/t2"; cp -r "$WORK/base" "$WORK/t2"
cat > "$WORK/t2/store.js" <<'EOF'
import fs from 'node:fs';
const P = './cfg.json';
export function save(patch) {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(P, 'utf8')); } catch (e) { cfg = {}; }
  Object.assign(cfg, patch);
  fs.writeFileSync(P, JSON.stringify(cfg));
}
EOF
run_case "读失败当空写回" "$WORK/t2" '数据丢失' red

# silent-promise：裸 fetch 吞异常
rm -rf "$WORK/t3"; cp -r "$WORK/base" "$WORK/t3"
cat >> "$WORK/t3/app.js" <<'EOF'
export function warm() { fetch('/api/warm').catch(() => {}); }
EOF
run_case "裸 fetch 吞异常" "$WORK/t3" '异步失败被吞掉' red

# unbounded-cache：请求上下文里无限增长
rm -rf "$WORK/t4"; cp -r "$WORK/base" "$WORK/t4"
cat > "$WORK/t4/auth.js" <<'EOF'
const attempts = new Map();
export function login(req, res) {
  attempts.set(req.body.phone, 1);
  res.json({ ok: 1 });
}
EOF
run_case "请求上下文无界缓存" "$WORK/t4" '无界缓存' red

# runaway-function：1001 行函数
rm -rf "$WORK/t5"; cp -r "$WORK/base" "$WORK/t5"
{ echo "export function big() {"; for i in $(seq 1 1001); do echo "  const x$i = $i;"; done; echo "}"; } >> "$WORK/t5/app.js"
run_case "1001 行函数" "$WORK/t5" '超 1000 行' red

# 硬编码密钥
rm -rf "$WORK/t6"; cp -r "$WORK/base" "$WORK/t6"
cat >> "$WORK/t6/app.js" <<'EOF'
export const cfg = { apiKey: 'sk-abcdefghijklmnopqrstuvwxyz123456' };
EOF
run_case "硬编码密钥" "$WORK/t6" '硬编码的密钥' red

echo ""
echo "=== 2) 注入正确代码，灯必须保持绿（假警报测试）==="

# 含 \/ 的正则 —— 曾经被判 critical
rm -rf "$WORK/g1"; cp -r "$WORK/base" "$WORK/g1"
cat > "$WORK/g1/scan.js" <<'EOF'
export function findScripts(html) {
  const re = /<script[^>]*>([\s\S]*?)<\/script>/g;
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) out.push(m[1]);
  return out;
}
EOF
run_case "含 \\/ 的正则（正确）" "$WORK/g1" '静态可证必崩' green
run_case "含 \\/ 的正则（不该误判）" "$WORK/g1" '异步失败被吞掉' green

# 有 TTL 和上限的缓存
rm -rf "$WORK/g2"; cp -r "$WORK/base" "$WORK/g2"
cat > "$WORK/g2/cache.js" <<'EOF'
const C = new Map();
export function put(k, v) {
  if (C.size > 5000) C.clear();
  C.set(k, v);
}
export function get(k) { return C.get(k); }
EOF
run_case "有上限的缓存（正确）" "$WORK/g2" '无界缓存' green

# 有痕迹的 catch
rm -rf "$WORK/g3"; cp -r "$WORK/base" "$WORK/g3"
cat >> "$WORK/g3/app.js" <<'EOF'
export function load() {
  fetch('/api/x').catch((e) => { console.error('load failed', e); });
}
EOF
run_case "catch 里记了日志（正确）" "$WORK/g3" '异步失败被吞掉' green

echo ""
echo "=== 3) 反向：no-guard 那条启发式不该把灯判红 ==="
rm -rf "$WORK/g4"; cp -r "$WORK/base" "$WORK/g4"
cat > "$WORK/g4/http.js" <<'EOF'
import https from 'node:https';
export function ping(cb) {
  const req = https.request({ host: 'example.com', path: '/' }, (res) => {
    res.on('data', () => {});
    res.on('end', () => cb(null));
  });
  req.on('error', (e) => cb(e));
  req.end();
}
EOF
G4=$(board "$WORK/g4")
echo "  $G4"
case "$G4" in
  *"不通过 0"*) echo "PASS  https.request 事件回调没被当成"调用无校验""; PASS=$((PASS+1)) ;;
  *) echo "FAIL  出现了不该有的红灯：$G4"; FAIL=$((FAIL+1)) ;;
esac

echo ""
echo "======================================"
echo "PASS $PASS / FAIL $FAIL"
exit $([ "$FAIL" -eq 0 ] && echo 0 || echo 1)
