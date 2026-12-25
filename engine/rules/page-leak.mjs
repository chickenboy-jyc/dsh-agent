// 规则：前端页把内部信息带出去了 —— HTML / 内联脚本的注释里写着工单号、字段名、
//       接口、踩坑记录、运营数字、内部日期，或者干脆是密钥。
//
// ── 为什么需要单独一条 ────────────────────────────────────────────
//
// 页面发给用户 = 源码也发给用户（右键「查看源代码」/ devtools 一秒钟的事）。
// 注释在浏览器里不显示，但它一个字都不少地躺在 HTML 和内联 <script> 里。
//
// 2026-12-25 的真实一例：一个前端页带着 **91 段**开发注释 —— 内部 P 编号、
// TaskState 这类状态名、字段名、接口逻辑、测试踩坑记录、运营数字，全在注释里写着。
// 这不是"代码质量"问题，是「发给客户的东西里写着不该给客户看的字」。
//
// ── 为什么之前那 12 盏灯一条都抓不到 ───────────────────────────────
//
//   ① 规则是照着「代码」写的：maskSource 先把注释屏蔽掉，规则从来只看屏蔽后的代码 ——
//      注释对 12 盏灯是"不存在的东西"；
//   ② 引擎把「没有内嵌 <script> 的 HTML」整份跳过（理由写的是"没东西可查"）——
//      而注释恰恰就在那个被跳过的地方。本仓库自己的 web/index.html 就在那一批里
//      （17 段注释，全是「用户原话」「实际踩过」这类）。
//
// 所以这一条是**页面级**规则：`htmlPage = true`，读整页原文（ctx.raw），
// 不是引擎抽出来的那截脚本。引擎看到这个标记后，没有内嵌 script 的 HTML 也会留下来
// 给它看（见 engine/lib/engine.mjs 里那段）。
//
// ── 判据：不是"有没有注释"，是"这段注释是不是写给外人看不得的东西" ──
//
// 注释分三档（判的是"内容像不像内部信息"，不是"作者想不想公开"）：
//   · 分区/标题注释（`<!-- 灯板 -->`、`<!-- 01 问题 -->`、`/* init */`）→ 不算，不报
//   · 开发说明（写了"为什么""用户原话"、多句长叙述）→ medium：不算内部信息，但确实是
//     写给开发自己看的 —— 计数时单列，不点亮红灯
//   · 带内部信息的 → high；里面像密钥的 → critical
//
// 内部信息的六类（每一类都是"外部读者拿到会多知道一件事"）：
//   ticket   内部编号   P445 / DSB-12 这类工单号
//   date     内部日期   2026-12-18 这种开发时间点
//   ident    内部字段名 TaskState / repeat_guard / _p445Fixed 这类只该在代码里的名字
//   api      接口       /api/xxx、POST /xxx
//   pitfall  踩坑记录   踩过 / 修复前 / 复现 / 实测 / 当时……
//   ops      运营数字   94.7% / 562 单 / 3.2 万 / 转化率……
//   secret   密钥       sk-… / Bearer … / password=…（critical）

export const id = 'page-leak';
export const title = '前端页把内部信息带出去了（注释里写着工单号 / 字段名 / 接口 / 踩坑 / 运营数字）';

// 引擎认这个标记：看到它的规则要读整页 HTML，所以「没有内嵌 script 的页面」不能整份跳过。
export const htmlPage = true;

// ── 分类正则 ──────────────────────────────────────────────────────
const SECRET = /\bsk-[A-Za-z0-9]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._-]{16,}|\b(?:api[_-]?key|apikey|password|passwd|secret|token)\s*[:=]\s*['"]?[A-Za-z0-9_\-./]{12,}/i;
const TICKET = /\bP\d{2,4}\b|\b(?:DSB|KF|TASK|ISSUE|BUG|FIX)[-_]?\d{2,4}\b/;
const DATE = /\b20\d{2}[-/.年]\s?\d{1,2}[-/.月]\s?\d{1,2}/;
const API = /\/api\/[A-Za-z0-9_\-/{}]+|\b(?:GET|POST|PUT|DELETE|PATCH)\s+\/[A-Za-z0-9_\-/]+/;
const PITFALL = /踩坑|踩过|踩了|踩到|翻车|教训|修复前|修复后|回滚|复现|回归|实测|验证过|试过|当时|原来|改过|事故|出过事/;
const WHY = /原话|用户说|因为|为什么|否则|不然|本来|打算|差点|TODO|FIXME|HACK|待办|暂时/;
// 百分比单独判：100% / 0% 不算运营数字 —— 它们多半在说进度条、宽度、"走到 100%"，
// 不是数据。实测误伤：electron/splash.html 的「进度线…走到 100%」被算成运营数字。
// 带小数（94.7%）或 1~99 的整数才算。
function opsHit(s) {
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*[%％]/g)) {
    const v = Number(m[1]);
    if (m[1].includes('.') || (v !== 0 && v !== 100)) return true;
  }
  if (/\d+(?:\.\d+)?\s*(?:万|亿|元|块|单|人|次|条|天|倍)/.test(s)) return true;
  return OPS_WORD.test(s) && /\d/.test(s);
}
const OPS_WORD = /转化率|客单价|复购|留存|GMV|营收|流水|成交额|销量|粉丝|曝光|点击率|转化/;

// CamelCase 的英文普通词：不是内部字段名，是技术名词。
// 不加这张表的话，一句 "uses JavaScript" 就会被算成「内部字段名」——
// 判据一旦在这种地方假警报，人就不看这一项了。
const IDENT_ALLOW = new Set([
  'JavaScript', 'TypeScript', 'WebSocket', 'YouTube', 'GitHub', 'GitLab', 'OpenAI', 'DeepSeek',
  'ChatGPT', 'PowerPoint', 'WordPress', 'WeChat', 'MySQL', 'MongoDB', 'PostgreSQL', 'GraphQL',
  'iPhone', 'iPad', 'macOS', 'Windows', 'Excel', 'Safari', 'Chrome', 'Firefox', 'Electron',
  'Android', 'Linux', 'React', 'Vue', 'Baidu', 'Alipay', 'StackOverflow',
]);

// 这个 token 像不像"只该在代码里出现的名字"：
//   snake_case（repeat_guard）/ camelCase（agentEngine）/ PascalCase（TaskState）/ _私有（_p445Fixed）
// 全小写的普通英文词不算 —— 那不是"字段名"，是正常说话。
export function identHits(text) {
  const hits = [];
  for (const m of String(text).matchAll(/[A-Za-z_$][\w$]{3,}/g)) {
    const t = m[0];
    if (IDENT_ALLOW.has(t)) continue;
    const snake = /^[A-Za-z][a-z0-9]*(?:_[A-Za-z0-9]+)+$/.test(t);
    const camel = /^_?[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*$/.test(t);
    const pascal = /^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+$/.test(t);
    const priv = /^_[a-zA-Z]\w+$/.test(t);
    if (snake || camel || pascal || priv) hits.push(t);
  }
  return hits;
}

// 一段注释 → 它带着哪些内部信息。返回 null = 不是内部信息（分区标题 / 短说明）。
// 导出是为了灯板（lib/checkup.mjs）能按同一套口径统计"注释 91 段里有几段带内部信息"。
export function classifyComment(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const cats = [];
  if (SECRET.test(s)) cats.push('secret');
  if (TICKET.test(s)) cats.push('ticket');
  if (API.test(s)) cats.push('api');
  if (identHits(s).length) cats.push('ident');
  if (PITFALL.test(s)) cats.push('pitfall');
  if (DATE.test(s)) cats.push('date');
  if (opsHit(s)) cats.push('ops');
  if (WHY.test(s)) cats.push('why');

  if (cats.includes('secret')) return { severity: 'critical', cats };
  if (cats.length) return { severity: 'high', cats };

  // 没有上面任何一类，但写成了"多句解释" —— 开发说明，不是内部信息。
  // 判据：长度 ≥ 40 且有句读 / 换行（短标签注释如 `<!-- 灯板：首屏主体 -->` 不进这一档）。
  if (s.length >= 40 && /[。；;，,、]/.test(s)) return { severity: 'medium', cats: ['note'] };
  return null;
}

// 分类的中文名（evidence 文案与灯板 detail 都用它）
export const CAT_LABEL = {
  secret: '密钥',
  ticket: '内部编号',
  date: '内部日期',
  ident: '内部字段名',
  api: '接口',
  pitfall: '踩坑记录',
  ops: '运营数字',
  why: '开发理由',
  note: '开发说明',
};

// ── 注释抽取：HTML 注释 + <script> 里的 JS 注释 + <style> 里的 CSS 注释 ──────
//
// 为什么不用 maskSource 做差：它把字符串也一起屏蔽了，而字符串里的 `//`（http://）
// 和注释在屏蔽结果里长得一模一样，分不出来。所以这里自己走一遍词法，
// 只为找注释、拿偏移量（偏移量 → 行号，证据要能指到行）。
export function pageComments(html) {
  const out = [];
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;

    // ① HTML 注释
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      const e = end === -1 ? n : end;
      out.push({ kind: 'html', at: lt, text: html.slice(lt + 4, e) });
      i = end === -1 ? n : end + 3;
      continue;
    }

    // ② <script>…</script>（只认 JS / module；application/json、text/template 不算代码）
    const sm = /^<script\b([^>]*)>/i.exec(html.slice(lt, Math.min(n, lt + 400)));
    if (sm) {
      const bodyStart = lt + sm[0].length;
      const lower = html.toLowerCase();
      const close = lower.indexOf('</script', bodyStart);
      const bodyEnd = close === -1 ? n : close;
      const body = html.slice(bodyStart, bodyEnd);
      const type = (sm[1].match(/\btype\s*=\s*["']([^"']+)["']/i) || [])[1] || '';
      const isJs = !type || /^(module|text\/javascript|application\/javascript|text\/ecmascript)$/i.test(type.trim());
      if (isJs) {
        for (const c of jsComments(body)) out.push({ kind: 'js', at: bodyStart + c.at, text: c.text });
      }
      const gt = close === -1 ? -1 : html.indexOf('>', close);
      i = gt === -1 ? n : gt + 1;
      continue;
    }

    // ③ <style>…</style> 里的 /* … */
    const stm = /^<style\b[^>]*>/i.exec(html.slice(lt, Math.min(n, lt + 200)));
    if (stm) {
      const bodyStart = lt + stm[0].length;
      const close = html.toLowerCase().indexOf('</style', bodyStart);
      const bodyEnd = close === -1 ? n : close;
      const body = html.slice(bodyStart, bodyEnd);
      for (const m of body.matchAll(/\/\*([\s\S]*?)\*\//g)) {
        out.push({ kind: 'css', at: bodyStart + m.index, text: m[1] });
      }
      const gt = close === -1 ? -1 : html.indexOf('>', close);
      i = gt === -1 ? n : gt + 1;
      continue;
    }

    i = lt + 1;
  }
  return out;
}

// JS 里的注释：`//…` 与 `/*…*/`。字符串 / 模板串跳过（免得把 "http://" 当注释），
// 正则字面量也跳过（`/['"]/` 里的引号会把字符串状态带偏）。
function jsComments(code) {
  const out = [];
  const n = code.length;
  let i = 0;
  while (i < n) {
    const c = code[i];
    const c2 = code[i + 1];
    if (c === '/' && c2 === '/') {
      const e = code.indexOf('\n', i);
      const end = e === -1 ? n : e;
      out.push({ at: i, text: code.slice(i + 2, end) });
      i = end;
      continue;
    }
    if (c === '/' && c2 === '*') {
      const e = code.indexOf('*/', i + 2);
      const end = e === -1 ? n : e + 2;
      out.push({ at: i, text: code.slice(i + 2, Math.max(i + 2, end - 2)) });
      i = end;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const q = c;
      let j = i + 1;
      while (j < n) {
        if (code[j] === '\\') { j += 2; continue; }
        if (q !== '`' && code[j] === '\n') break;
        if (code[j] === q) break;
        j++;
      }
      i = Math.min(j + 1, n);
      continue;
    }
    if (c === '/') {
      // 前一个非空白字符能决定这是除号还是正则开头（与 scan.mjs 的 maskSource 同一套口径）
      let p = i - 1;
      while (p >= 0 && (code[p] === ' ' || code[p] === '\t')) p--;
      const prev = p >= 0 ? code[p] : '\n';
      const afterValue = /[\w$)\]]/.test(prev);
      const kw = code.slice(Math.max(0, p - 8), p + 1).match(/(\w+)$/);
      const afterKeyword = kw && /^(return|typeof|case|in|of|delete|void|new|do|else|yield|await|instanceof)$/.test(kw[1]);
      if (!afterValue || afterKeyword) {
        let j = i + 1, inClass = false;
        while (j < n) {
          const ch = code[j];
          if (ch === '\\') { j += 2; continue; }
          if (ch === '[') inClass = true;
          else if (ch === ']') inClass = false;
          else if (ch === '/' && !inClass) break;
          else if (ch === '\n') { j = -1; break; }
          j++;
        }
        if (j > 0) {
          i = j + 1;
          while (i < n && /[a-z]/.test(code[i])) i++;
          continue;
        }
      }
    }
    i++;
  }
  return out;
}

const HTML_EXT = /\.(html?|vue)$/i;

function lineOfOffset(html, at) {
  let line = 1;
  for (let k = 0; k < at; k++) if (html.charCodeAt(k) === 10) line++;
  return line;
}

export function run(file, src, ctx = {}) {
  if (!HTML_EXT.test(file)) return [];
  const html = typeof ctx.raw === 'string' ? ctx.raw : null;
  if (html == null) return [];   // 拿不到整页原文（被别的调用方传进来）就不报，别瞎猜

  const findings = [];
  const seen = new Set();
  for (const c of pageComments(html)) {
    const cl = classifyComment(c.text);
    if (!cl) continue;
    const line = lineOfOffset(html, c.at);
    const text = c.text.replace(/\s+/g, ' ').trim();
    const snippet = text.length > 70 ? `${text.slice(0, 70)}…` : text;
    const labels = cl.cats.map(k => CAT_LABEL[k] || k).join('/');
    const key = `${line}:${text}`;
    if (seen.has(key)) continue;   // 同一段被两边扫到（理论上不会，防一手）
    seen.add(key);
    findings.push({
      rule: id,
      severity: cl.severity,
      confidence: 'high',
      file,
      line,
      evidence: text.slice(0, 200),
      message: `前端页注释带内部信息（${labels}）：「${snippet}」`,
      why: cl.severity === 'critical'
        ? '注释里像是密钥 / 口令。查看源代码的人可以直接拿走 —— 而注释不是代码，没有任何理由留着它'
        : '注释在浏览器里不显示，但右键「查看源代码」的人一个字都能看到：'
          + '工单号、内部字段名、接口、踩过的坑、运营数字都在里面。'
          + '这些是给自己人看的，不该跟着页面发给客户',
      fix: cl.severity === 'critical'
        ? '立刻删掉这段注释；如果那是真的密钥，还要轮换它（删注释不等于它没泄露过）'
        : '上线前把开发注释删掉或移到仓库内的文档里；页面里最多留「<!-- 灯板 -->」这种分区标题',
      note: cl.severity === 'medium'
        ? '这是说明性注释（没查到工单号 / 字段名 / 接口 / 数字）：不算内部信息，但也是写给开发看的'
        : undefined,
    });
  }
  return findings;
}
