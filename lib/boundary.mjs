// 边界判据：把"什么东西能进来、能进来读哪儿"这三件事单独放。
//
// 抽出来的理由不是好看，是**必须能被自测直接调**。
// 之前这几条写在 server.mjs 里，而 server.mjs 一 import 就起服务，
// 自测只能黑盒打请求 —— 那测的是"当前这套代码跑起来什么样"，
// 换端口、换 cwd 就测不准，而且测不到分支本身。
// 这里全是纯输入输出，可以逐条钉死。
//
// 注意：这个文件和 guards.mjs 不是一回事。guards.mjs 管"工具入参/出参可不可信"，
// 这里管"HTTP 这一层的门"和"路径越不越界"。

import path from 'node:path';

// ─────────────────────────── 一、谁能调这个服务 ───────────────────────────
//
// 三条判据，各自挡不同的东西，缺一条都留口子：
//   ① Origin       —— 挡别的网站发来的写请求（含 CSRF：text/plain 是简单请求，没有预检）
//   ② Host         —— 挡 DNS rebinding（攻击者域名解析到 127.0.0.1）
//   ③ Content-Type —— 挡"不需要预检就能发出去"的简单请求
//
// 故意**不做** CORS 响应头：这个服务从来没打算给跨域用。
// 加上 Access-Control-Allow-Origin 才是把门打开 —— 那等于把 ①②③ 全废掉。

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function hostOf(value) {
  // Origin 长这样：http://127.0.0.1:7788 / https://evil.example
  try { return new URL(value).hostname; } catch { return null; }
}

export function sameOrigin(req, activePort) {
  const origin = req.headers.origin;
  if (!origin) {
    return {
      ok: false,
      why: '请求没带 Origin。浏览器发 POST 一定会带它，所以这更像是脚本直接打过来的；'
        + '如果你就是在写脚本，请显式加上 `Origin: http://127.0.0.1:' + activePort + '`',
    };
  }
  // 'null' 是沙箱 iframe / file:// 页面发的，也算外来
  const oh = origin === 'null' ? null : hostOf(origin);
  if (!oh || !LOCAL_HOSTS.has(oh)) {
    return { ok: false, why: `Origin 不是本机：${origin}。这个接口只接受本工具自己的页面调用` };
  }

  // 端口也要对上：本机上别的服务（另一个 dev server、别人起的工具）不该能驱动我
  let op;
  try {
    const u = new URL(origin);
    op = u.port || (u.protocol === 'https:' ? '443' : '80');
  } catch {
    return { ok: false, why: `Origin 解析不出来：${origin}` };
  }
  if (String(op) !== String(activePort)) {
    return { ok: false, why: `Origin 的端口是 ${op}，本服务在 ${activePort}` };
  }

  const host = String(req.headers.host || '');
  const hh = host.replace(/:\d+$/, '');
  // Host 为空也拒绝：浏览器一定带 Host，不带的是畸形请求或 HTTP/1.0 裸打
  if (!hh || !LOCAL_HOSTS.has(hh)) {
    return { ok: false, why: `Host 不是本机：${host || '(空)'}（可能是 DNS rebinding，也可能是畸形请求）` };
  }

  const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (ct !== 'application/json') {
    return { ok: false, why: `Content-Type 必须是 application/json，收到的是「${ct || '(空)'}」` };
  }
  return { ok: true };
}

// ─────────────────────────── 二、路径越不越界 ───────────────────────────
//
// 为什么不能只写 `path.join(BASE, x).startsWith(BASE)`（实测踩过）：
//   ① 字符串前缀 ≠ 路径包含。`?run=..\runs-probe` 算出来是 `<ROOT>\runs-probe`，
//      它以 `<ROOT>\runs` 开头 —— startsWith 直接放行，而那个兄弟目录里
//      真有 trace.ndjson，一次就真读出来了。
//   ② `path.join` 遇到绝对路径参数不但不丢 base，行为还随平台变，不好推理。
// 唯一稳的判据是算相对路径：以 `..` 开头、或者变成绝对路径，就是跑出去了。
// 这个判据跟目录名长什么样无关 —— `runs` / `runs-old` / `web` / `web-probe` 一视同仁。
export function within(base, ...parts) {
  const b = path.resolve(base);
  const t = path.resolve(b, ...parts);
  const rel = path.relative(b, t);
  if (rel === '') return t;                                       // 就是 base 自己
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;  // 跑出去了
  return t;
}

// ─────────────────────────── 三、日志不许自己长成故障 ───────────────────────────
//
// 实测现场：stdout 被 `| head -3` 掐掉之后，每次 console.log 都抛 EPIPE，
// 冒到 uncaughtException，handler 里又 console.log，又抛 ——
// 十几分钟灌出 116687 条 / 29MB，顺手把下一轮前端自检卡死 120 秒。
// 日志本身成了最大的一条故障记录。
//
// 折叠的判据必须跟"同类"绑定，而"同类"要先抹平会变的部分（时间戳、runId、耗时），
// 否则每条都是新消息，永远限不住 —— 那才是最常见的假限流。

export function logFingerprint(level, msg) {
  return level + '|' + String(msg).replace(/[0-9a-f]{6,}|[0-9]+/gi, '#').slice(0, 120);
}

// 对端先走了会带的错误码。这些不是服务的故障（浏览器关页面、管道下游退出），
// 但也不能不记 —— 不记就成了这个工具自己最讨厌的静默失败。
export const NOISE_CODES = new Set([
  'EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END', 'ECANCELED',
]);

export function errCode(e) {
  return (e && (e.code || (e.cause && e.cause.code))) || '';
}

// 折叠判定抽成纯函数，是为了能测"第几条开始闭嘴"这种边界。
// 返回 null = 折叠掉不记；返回对象 = 要记（extra 可能带折叠信息；tail 是需要补记的上一轮总数）。
//
// 为什么不能"第二条就闭嘴"：真人一分钟点三五次是常态，
// 第 2 条就吞掉等于凭白丢日志。所以前 free 条照记，之后才折叠。
// 折叠期间每 every 条报一次累计，窗口结束时再补一条总数 —— 三个数字都要有，
// 否则读日志的人无法判断"这段是没发生，还是被折叠了"。
export function foldDecision(state, level, msg, now, opts = {}) {
  const free = opts.free ?? 3;
  const every = opts.every ?? 1000;
  const windowMs = opts.windowMs ?? 60_000;
  const fp = logFingerprint(level, msg);
  const hit = state.get(fp);

  if (hit && now - hit.at < windowMs) {
    hit.n++;
    if (hit.n <= free) return { fp, extra: null, tail: null };        // 照记
    if (hit.n % every !== 0) return null;                             // 折叠
    return {
      fp,
      extra: { 同类已折叠: `${hit.n} 条 / ${Math.round((now - hit.at) / 1000)} 秒` },
      tail: null,
    };
  }

  // 上一轮窗口结束了：被折叠掉的条数必须补一条，否则那段永久消失
  const tail = hit && hit.n > 1 ? { level, count: hit.n } : null;
  state.set(fp, { n: 1, at: now });
  return { fp, extra: null, tail };
}
