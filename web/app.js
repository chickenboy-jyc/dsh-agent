// 前端逻辑。三块东西，对应页面上的三个测试入口：
//   ① 代码体检 —— 灯板（几秒、不要 key）+ 可选五阶段链路（要 key）
//   ② 业务漏洞攻击 —— 打本机沙箱，出判定 + 关键数字 + 终端原文
//   ③ 故障演练 —— 跑本机沙箱子进程，同上
//
// 三项是分开的测试：各调各的接口、各画各的面板、各下各的结论。
// 这里**不写**任何「综合判定」—— 把三份互不相干的结论加在一起说一句「能不能上」，
// 是在替三份证据说谎（灯板全绿不代表规则没漏洞，规则挡住也不代表数据库挂了你不会丢单）。
//
// 为什么灯板是 ① 的主体而不是"附加功能"：
// 它存在的意义是回答"这个项目本身有没有病"最快的路径不是让模型读一遍代码
// （要 key、几分钟、还可能跑偏），是 13 条固定判据。链路那部分是"为什么"，灯板是"什么"。

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

let mode = 'real';
let running = false;    // 只表示 ① 代码体检在跑（②③ 各自看按钮自己的 disabled）
let lastBoard = null;   // 最近一次灯板结果，历史回看时用得上

// ─────────────────────────── 复制（给 AI 看） ───────────────────────────
//
// 用户原话：「点击错误的地方 无法复制 无法复制给ai」。
// 两件事都得做：① 那个区域的字本身要能拖选（灯卡原来是 <button>，
// Chrome 里按钮里的字拖不动、选不上）；② 给一个复制按钮，拼成一段干净的纯文本
// （状态 + 标题 + 说明 + 证据 + 判据），粘到 AI 对话框里能原样读懂。
//
// navigator.clipboard 只在安全上下文（https / 127.0.0.1 / file）可用；
// 用不了就退到 textarea + execCommand；两条都不行就明说"手动选中按 Ctrl+C"，不假装成功。
async function copyText(text, okMsg) {
  const s = String(text || '');
  if (!s.trim()) { toast('这里没有可复制的文字'); return false; }
  let clipErr = null;
  try {
    await navigator.clipboard.writeText(s);
    toast(okMsg || `已复制 ${s.length} 字`);
    return true;
  } catch (e) { clipErr = e; /* 没权限 / 老浏览器 / 非安全上下文 → 退到老办法 */ }
  let ta = null;
  try {
    ta = document.createElement('textarea');
    ta.value = s;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    toast(ok ? (okMsg || `已复制 ${s.length} 字`) : `复制没成功（${clipErr ? clipErr.message : '剪贴板不可用'}）：手动选中文字按 Ctrl+C`);
    return ok;
  } catch (e) {
    toast(`复制没成功（${e.message}）：手动选中文字按 Ctrl+C`);
    return false;
  } finally {
    if (ta) ta.remove();
  }
}

// ─────────────────────────── 目标路径 ───────────────────────────

const LAST_KEY = 'dsh-agent.lastTarget';
try {
  const last = localStorage.getItem(LAST_KEY);
  if (last && !$('#target').value) $('#target').value = last;
} catch { /* 隐私模式下 localStorage 会抛，忽略即可，不影响功能 */ }

// 回车 = 跑 ① 代码体检。它是三项里唯一"不要 key、几秒出结果"的那项，
// 也是唯一需要上面那个目录的 —— 所以默认动作归它。
$('#target').addEventListener('keydown', (e) => { if (e.key === 'Enter') runEngineering(); });

// 浏览按钮：Electron 里走系统原生对话框（能选就选，不要人敲路径），
// 浏览器里退回自己画的目录列表。
$('#btnPick').addEventListener('click', async () => {
  const native = globalThis.dsh?.pickDir;
  if (native) {
    const dir = await native().catch(() => null);
    if (dir) { $('#target').value = dir; pickedKind = ''; refreshProfile(); }
    return;
  }
  openPicker($('#target').value.trim() || null);
});

// ─────────────────────────── 三个测试入口 ───────────────────────────
//
// 页面上是三个并列的按钮（① 代码体检 / ② 业务漏洞攻击 / ③ 故障演练）。
// 点哪个只跑哪个：不连带、不排队、不覆盖另两块的结果 ——
// 每一块的结果只写自己那块面板（#board/#stage、#rtPanel、#relPanel）。
$('#btnRun').addEventListener('click', runEngineering);
$('#btnRedteam').addEventListener('click', () => runRedteamTest());
$('#btnReliability').addEventListener('click', () => runReliabilityTest());

// 勾了"顺带跑完整链路"才露出模式/剧本。
// 一直露着会让人以为"不勾也会调模型"，那是假的 —— 一切会花钱/花时间的开关都得有明确前提。
$('#deep').addEventListener('change', () => {
  $('#modeGroup').hidden = !$('#deep').checked;
  if ($('#deep').checked) $('#stage').hidden = false;
  paintDeepWarn();
});

$('#modeSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]');
  if (!b) return;
  mode = b.dataset.mode;
  [...$('#modeSeg').children].forEach(x => x.classList.toggle('on', x === b));
  syncScript();
});

// 剧本只在预演模式下有意义。
// 真实模式下留着它开着，就是骗人：用户选了"注入四类故障"，以为真注入了，
// 实际一个字节都没用上，然后报告正常 —— 这种"看起来配了其实没生效"最难查。
function syncScript() {
  const sel = $('#script');
  if (!sel) return;
  const on = mode === 'mock';
  sel.disabled = !on;
  sel.title = on ? '' : '故障剧本只在预演模式下生效';
  sel.style.opacity = on ? '' : '.45';
}
syncScript();

// ─────────────────────────── API key：按模型分行，点「填/更换」才出输入框 ───────────────────────────
//
// 用户反馈（2026-12-18）：「展示的方式有问题 … 第二个是不是要填多个 api 么 为什么没有地方可以填
// … 结构太乱了 人都看不懂」。所以弹层不再是一段散文 + 单个 DeepSeek 输入框，而是：
//   DeepSeek   ② 选招 · ① 顺带跑完整链路   已填 sk-…cdef   [更换] [测一下]
//   千问        ② 选招                     未填            [填]
//   豆包        ② 选招                     未填            [填]
//   其他(OpenAI 兼容) ② 选招               未填            [填]
// 一行一个模型，状态一眼看到；要填/要换才展开输入框。key 只往 ~/.xifu/keys.json 写，
// 页面只显示后四位（/api/key 不回显完整 key）。
// DeepSeek 行多一句：本机有没有 DeepSeek Harness（「顺带跑完整链路」还要它）。
const GUIDE_SEEN = 'xifu.guide.v1.seen';
let keyState = { present: false, source: null, masked: '', harness: false, providers: [] };
const escH = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function paintKey() {
  const on = !!(keyState.providers || []).some((p) => p.present) || !!keyState.present;
  $('#keyDot').dataset.on = on ? '1' : '0';
  const filled = (keyState.providers || []).filter((p) => p.present).map((p) => p.label);
  $('#keyLabel').textContent = 'API key';
  $('#btnKey').title = filled.length
    ? `已填：${filled.join('、')} —— 点开可更换或测一下`
    : '未填 —— ① 代码体检 / ② 业务漏洞攻击 / ③ 故障演练 都不要 key；只有「顺带跑完整链路」要 DeepSeek';
  paintKeyProv();
  paintDeepWarn();
}

// 一行一个模型。填过的只显示「已填 sk-…cdef」+ 换/测；没填的显示「未填」+ 填。
// 输入框默认收起（hidden）：没填的模型没必要占半屏输入框，填的时候再展开。
function paintKeyProv() {
  const box = $('#keyProv');
  if (!box) return;
  box.innerHTML = '';
  for (const p of (keyState.providers || [])) {
    const row = el('div', 'kp');
    row.dataset.id = p.id;
    const line = el('div', 'kp-line');
    line.appendChild(el('b', 'kp-name', p.label));
    line.appendChild(el('span', 'kp-use', p.usedBy || ''));
    line.appendChild(el('span', 'kp-state' + (p.present ? ' on' : ''), p.present ? `已填 ${p.masked}` : '未填'));
    const editBtn = el('button', 'quiet kp-btn', p.present ? '更换' : '填');
    editBtn.type = 'button';
    const testBtn = el('button', 'quiet kp-btn', '测一下');
    testBtn.type = 'button';
    testBtn.hidden = !p.present;
    line.appendChild(editBtn);
    line.appendChild(testBtn);
    row.appendChild(line);

    const edit = el('div', 'kp-edit');
    edit.hidden = true;
    const input = el('input');
    input.type = 'password';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = p.present ? `${p.label} 新 key（粘贴一整串）` : `${p.label} key（粘贴一整串）`;
    input.setAttribute('aria-label', `${p.label} API key`);
    const saveBtn = el('button', 'primary key-save', '保存');
    saveBtn.type = 'button';
    edit.appendChild(input);
    edit.appendChild(saveBtn);
    row.appendChild(edit);

    const msg = el('p', 'kp-msg');
    msg.hidden = true;
    row.appendChild(msg);

    // DeepSeek 才需要 harness（「顺带跑完整链路」），缺了就明说一句
    if (p.id === 'deepseek' && !keyState.harness) {
      const note = el('p', 'kp-note', '「顺带跑完整链路」还需要本机装 DeepSeek Harness —— 现在没找到');
      row.appendChild(note);
    }

    // 这里不用 dataset.tone：自测钉了「结论条（dataset.tone）不许出现 ok 绿底」，
    // 那是体检结论的语义；key 行的提示用 class 区分绿/红，不混同一套属性。
    const say = (text, tone) => {
      msg.hidden = !text;
      msg.textContent = text || '';
      msg.classList.toggle('ok', tone === 'ok');
      msg.classList.toggle('bad', tone === 'bad');
    };

    editBtn.addEventListener('click', () => {
      edit.hidden = !edit.hidden;
      if (!edit.hidden) setTimeout(() => { try { input.focus(); } catch { /* 聚焦不了不算错 */ } }, 20);
    });

    const doSave = async () => {
      const res = await saveKey(input.value, p.id);
      if (!res.ok) { say(res.error, 'bad'); return; }
      input.value = '';
      // saveKey 已把 keyState 换成服务端返回的全量状态 → 重画整张表；这条消息跟着新行显示
      paintKeyProv();
      const rowAfter = document.querySelector(`#keyProv .kp[data-id="${p.id}"] .kp-msg`);
      if (rowAfter) { rowAfter.hidden = false; rowAfter.classList.add('ok'); rowAfter.textContent = `已保存 ${keyState.providers.find((x) => x.id === p.id)?.masked || ''}`; }
    };
    saveBtn.addEventListener('click', doSave);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSave(); });

    testBtn.addEventListener('click', async () => {
      say('连一下…', null);
      try {
        const r = await fetch('/api/key/test', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: p.id }),
        });
        const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}，响应不是 JSON` }));
        if (j.ok) say(`${j.message || '能连上'}`, 'ok');
        else say(`没通过：${j.error || `HTTP ${r.status}`}`, 'bad');
      } catch (e) { say(`测不了：${e.message}`, 'bad'); }
    });

    box.appendChild(row);
  }
}

// 勾了「顺带跑完整链路」又缺东西：黄条说清缺什么，key 缺了直接给入口。
// 不拦着不让跑 —— 灯板永远先出结果，五阶段跑不起来是它自己的事。
function paintDeepWarn() {
  const box = $('#deepWarn');
  if (!box) return;
  const missKey = !keyState.present, missHarness = !keyState.harness;
  box.hidden = !($('#deep').checked && (missKey || missHarness));
  if (box.hidden) return;
  box.innerHTML = '';
  const needs = missKey && missHarness ? 'DeepSeek API key 和本机 DeepSeek Harness'
    : (missKey ? 'DeepSeek API key' : '本机 DeepSeek Harness');
  box.appendChild(document.createTextNode(`「顺带跑完整链路」还差 ${needs}，五阶段跑不起来（① 代码体检照样先出结果）。`));
  if (missKey) {
    const a = el('a', '', '去填 key');
    a.href = '#';
    a.onclick = (e) => { e.preventDefault(); openKeyModal(); };
    box.appendChild(document.createTextNode(' '));
    box.appendChild(a);
  }
}

async function refreshKey() {
  try {
    const r = await fetch('/api/key');
    const j = await r.json();
    if (r.ok && j && typeof j === 'object') keyState = { ...keyState, ...j };
  } catch { /* 读不到就按"没填"画：为这个弹错只会干扰"先让我跑灯板" */ }
  paintKey();
}

// 保存：provider 默认 deepseek（引导里那个框只填 DeepSeek）。
// 成功/失败都回 { ok, error }，由调用方决定话怎么说。
async function saveKey(raw, provider = 'deepseek') {
  const key = String(raw || '').trim();
  if (!key) return { ok: false, error: '先把 key 粘进去' };
  let r, j;
  try {
    r = await fetch('/api/key', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, key }),
    });
    j = await r.json().catch(() => ({ error: `HTTP ${r.status}，响应不是 JSON` }));
  } catch (e) { return { ok: false, error: `连不上本机服务：${e.message}` }; }
  if (!r.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
  keyState = { ...keyState, ...j };
  paintKey();
  return { ok: true };
}

function setKeyMsg(sel, text, tone) {
  const n = $(sel);
  if (!n) return;
  n.textContent = text;
  if (tone) n.dataset.tone = tone; else delete n.dataset.tone;
}

function openKeyModal() {
  $('#keyModal').hidden = false;
  paintKeyProv();
  setKeyMsg('#keyMsg', '不填也能用：② 没 key 就按剧本顺序出招，「顺带跑完整链路」不跑。key 只存本机 ~/.xifu/keys.json，保存后只显示后四位。', null);
}
function closeKeyModal() { $('#keyModal').hidden = true; }

$('#btnKey').addEventListener('click', openKeyModal);
$('#keyClose').addEventListener('click', closeKeyModal);
$('#keyMask').addEventListener('click', closeKeyModal);

function openGuide() {
  $('#guide').hidden = false;
  if (keyState.present) setKeyMsg('#guideMsg', `已填（${keyState.masked}），可留空直接进。`, 'ok');
  setTimeout(() => { try { $('#guideKey').focus(); } catch { /* 同一个坑：聚焦不了不算错 */ } }, 30);
}
function closeGuide() {
  $('#guide').hidden = true;
  try { localStorage.setItem(GUIDE_SEEN, '1'); } catch { /* 隐私模式记不了：下次再弹一次，不影响用 */ }
}
$('#guideClose').addEventListener('click', closeGuide);
$('#guideMask').addEventListener('click', closeGuide);
$('#guideKeySave').addEventListener('click', async () => {
  const typed = $('#guideKey').value.trim();
  if (typed) {
    const s = await saveKey(typed);
    if (!s.ok) { setKeyMsg('#guideMsg', s.error, 'bad'); return; }
  }
  closeGuide();
});
$('#guideKey').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#guideKeySave').click(); });

// Esc 关掉最上面那层弹层（引导 / key）—— 不关的话键盘用户只能去够鼠标。
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#keyModal').hidden) closeKeyModal();
  else if (!$('#guide').hidden) closeGuide();
});

// ─────────────────────────── 第 0 步：这是什么 ───────────────────────────
//
// 用户原话：「就跟挂错号一样 你明明是肚子疼 却给你腿去做CT」。
// 选完目录先问后端「这是什么」（POST /api/profile，只读文件做静态线索判断），然后：
//   · 展示：一句话这是什么（来源：package.json description / README / 按类型默认）
//   · 类型可手改（认错了按你选的算；后端如实记 source=manual）
//   · 三项测试各自适用 / 不适用 / 不确定
//   · ②③ 判「不适用」→ 下面那个按钮直接变灰、点不动（paintTestGates）。
//     用户原话：「既然说 业务漏洞攻击和故障演练 不适用 那么下面就应该是灰色的 不能点击」。
//     以前是点开面板再说一句「不适用 + 仍要演示」—— 人都被告知不适用了，还让他点一次才看到，等于没说。
//     接口仍留 demo:true（打内置沙箱），但页面不给入口；要演示走接口 / 命令行。
const KIND_WORD = { ok: '适用', na: '不适用', unsure: '不确定' };
const CONF_WORD = { high: '高', medium: '中', low: '低' };
let profile = null;        // 最近一次 /api/profile 的结果
let profilePath = null;    // 它对应哪个目录（目录改了旧画像就作废）
let profileSeq = 0;        // 响应可能乱序回来，只认最后一次请求
let pickedKind = '';       // 用户手选的类型（空 = 用自动判定）
// ②③ 卡片上那行小字的初始文案（不适用被换成「不适用 · 不会跑」，换目录后要还原成它）
const GATE_IDLE = {
  redteam: $('#stRedteam').textContent,
  reliability: $('#stReliability').textContent,
};

// 第 0 步判「不适用」→ ②③ 的按钮变灰、点不动（.test:disabled 在 style.css 里本来就变灰）。
//   · 旁边那行小字写「不适用 · 不会跑（理由见上面第 0 步）」，鼠标悬停 title 给完整理由；
//   · 适用 / 不确定 / 画像读不了 / 没选目录 → 恢复可点。
function paintTestGates(p) {
  const gates = [
    { btn: '#btnRedteam', meta: '#stRedteam', key: 'redteam', name: '② 业务漏洞攻击' },
    { btn: '#btnReliability', meta: '#stReliability', key: 'reliability', name: '③ 故障演练' },
  ];
  for (const g of gates) {
    const b = $(g.btn);
    const m = $(g.meta);
    const a = p && p.applicable ? p.applicable[g.key] : null;
    const na = !!a && a.state === 'na';
    if (na) {
      b.dataset.gate = 'na';
      b.disabled = true;
      b.setAttribute('aria-disabled', 'true');
      b.title = `${g.name} 对这个目录不适用：${a.why}`;
      m.textContent = '不适用 · 不会跑（理由见上面第 0 步）';
    } else {
      if (b.dataset.gate === 'na') {
        delete b.dataset.gate;
        b.disabled = false;
        m.textContent = GATE_IDLE[g.key];
      }
      b.removeAttribute('aria-disabled');
      b.removeAttribute('title');
    }
  }
}

async function refreshProfile() {
  const target = $('#target').value.trim();
  const box = $('#profile');
  if (!target) { profile = null; profilePath = null; box.hidden = true; paintTestGates(null); return null; }
  const seq = ++profileSeq;
  let p;
  try {
    p = await postJson('/api/profile', pickedKind ? { target, kind: pickedKind } : { target });
  } catch (e) {
    if (seq !== profileSeq) return profile;
    profile = null; profilePath = null;
    box.hidden = false;
    $('#pfKind').textContent = '读不了这个目录';
    $('#pfSrc').textContent = '';
    $('#pfWhat').textContent = e.message || '读不了';
    $('#pfFrom').textContent = '';
    $('#pfTypes').hidden = true;
    $('#pfApp').innerHTML = '';
    $('#pfEvBox').hidden = true;
    $('#pfNote').textContent = '';
    paintTestGates(null);   // 判不了就不锁按钮
    return null;
  }
  if (seq !== profileSeq) return profile;   // 过期响应直接丢掉
  profile = p;
  profilePath = target;
  renderProfile(p);
  return p;
}

function labelOfKind(id) {
  const k = (profile?.kindOptions || []).find((x) => x.id === id);
  return k ? k.label : id;
}

function renderProfile(p) {
  const box = $('#profile');
  box.hidden = false;
  $('#pfTypes').hidden = false;
  $('#pfEvBox').hidden = false;
  $('#pfKind').textContent = p.kindLabel;
  $('#pfSrc').textContent = p.source === 'manual'
    ? `你手选的 · 自动判的是「${labelOfKind(p.autoKind)}」`
    : '自动判定';
  $('#pfWhat').textContent = p.what;
  $('#pfFrom').textContent = `依据来源：${p.whatFrom}`;
  $('#pfConf').textContent = `置信度 ${CONF_WORD[p.confidence] || p.confidence}`;

  const sel = $('#pfType');
  if (!sel.options.length || sel.options.length !== p.kindOptions.length) {
    sel.innerHTML = '';
    for (const o of p.kindOptions) {
      const opt = el('option', '', o.label);
      opt.value = o.id;
      sel.appendChild(opt);
    }
  }
  sel.value = p.kind;

  const rows = [
    ['①', '代码体检', p.applicable.engineering],
    ['②', '业务漏洞攻击', p.applicable.redteam],
    ['③', '故障演练', p.applicable.reliability],
  ];
  const ul = $('#pfApp');
  ul.innerHTML = '';
  for (const [no, name, a] of rows) {
    const li = el('li', 'pf-item');
    li.dataset.state = a.state;
    li.appendChild(el('span', 'pf-no', no));
    li.appendChild(el('span', 'pf-name', name));
    li.appendChild(el('span', 'pf-state', KIND_WORD[a.state] || a.state));
    li.appendChild(el('span', 'pf-why', a.why));
    ul.appendChild(li);
  }

  $('#pfEvSum').textContent = `依据（${(p.evidence || []).length} 条 · 静态线索，不是把项目跑起来看）`;
  const ev = $('#pfEv');
  ev.innerHTML = '';
  for (const x of (p.evidence || [])) {
    ev.appendChild(el('li', '', x.line ? `${x.file}:${x.line} — ${x.note || x.text || ''}` : `${x.file} — ${x.note || ''}`));
  }
  $('#pfNote').textContent = p.note || '';
  paintTestGates(p);   // ②③ 不适用 → 下面那两个按钮变灰、点不动
}

// 选目录之后才刷新（别每敲一个字就打一次接口）
$('#target').addEventListener('change', () => { pickedKind = ''; refreshProfile(); });
$('#pfType').addEventListener('change', () => { pickedKind = $('#pfType').value; refreshProfile(); });

// 点 ②③ 之前先拿到画像：拿不到（没选目录 / 读不了）就不跑
async function ensureProfile() {
  const target = $('#target').value.trim();
  if (!target) { toast('先在上面选一个项目目录：第 0 步要先看这是什么'); $('#target').focus(); return null; }
  if (profile && profilePath === target) return profile;
  return await refreshProfile();
}

// 开屏：先问一次 key 状态（顶栏那个点 + 引导里的文案都靠它），没看过引导就弹一次。
(async () => {
  await refreshKey();
  refreshProfile().catch(() => { /* 读不了画像只影响第 0 步卡片，不影响其他 */ });
  let seen = false;
  try { seen = localStorage.getItem(GUIDE_SEEN) === '1'; } catch { /* 隐私模式：每次都当第一次 */ }
  if (!seen) openGuide();
})();

// ① 代码体检：灯板（几秒、不要 key）+ 勾了"顺带跑完整链路"才跑五阶段。
// 只有这一项读上面那个目录。
async function runEngineering() {
  if (running) return;
  const target = $('#target').value.trim();
  if (!target) { toast('先选个目录'); $('#target').focus(); return; }

  running = true;
  const btn = $('#btnRun');
  const meta = $('#stEngineering');
  // 第 0 步顺带刷新画像（不阻塞 ①：① 自己会报读不了的错）
  refreshProfile().catch(() => { /* 画像只是分诊卡，失败不影响 ① 跑 */ });
  btn.disabled = true;
  btn.dataset.state = 'running';
  meta.textContent = '检查中…';
  setDot('running');
  try { localStorage.setItem(LAST_KEY, target); } catch { /* 同上 */ }

  try {
    // 灯板永远先跑 —— 它是这次检查里唯一"不需要 key"的部分。
    // 五阶段挂了（没 key / harness 没装 / 模型不听话），灯板的结果仍然有效。
    const p = await runBoard(target);
    if (p) {
      const t = p.tally;
      meta.textContent = `通过 ${t.green} · 不通过 ${t.red} · 不确定因素 ${t.gray}`;
      // 卡片状态跟灯色一致。「不确定因素过半」只算有保留（warn），不算通过。
      btn.dataset.state = t.red > 0 ? 'bad' : (t.gray * 2 > (t.green + t.red + t.gray) ? 'warn' : 'ok');
    } else {
      meta.textContent = '没跑成';
      btn.dataset.state = 'bad';
    }
    if ($('#deep').checked) await runChain(target);
  } finally {
    running = false;
    btn.disabled = false;
  }
}

// ─────────────────────────── 灯板 ───────────────────────────

const STATE_WORD = { green: '通过', red: '不通过', gray: '不确定因素', unknown: '待定' };

async function runBoard(target) {
  $('#boardIdle').hidden = true;
  $('#lights').hidden = false;
  $('#lights').innerHTML = '';
  $('#boardMeta').textContent = '检查中…';
  // 先把 13 个"待定"骨架画出来（和 lib/checkup.mjs 的 CHECKS 同数）：3 秒的等待也需要进度感，
  // 否则点了没反应，人会以为按钮坏了再点一次。
  for (let i = 0; i < 13; i++) {
    const sk = el('div', 'light');
    sk.style.opacity = '.35';
    sk.appendChild(el('span', 'led'));
    sk.appendChild(el('span', 'lname', '　'));
    sk.appendChild(el('span', 'lval', ''));
    $('#lights').appendChild(sk);
  }

  let p;
  try {
    const r = await fetch('/api/checkup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target }),
    });
    p = await r.json();
    if (!r.ok) throw new Error(p.error || `HTTP ${r.status}`);
  } catch (e) {
    // 灯板失败必须显式说出来。悄悄留 13 个骨架，看起来像"还在跑"。
    $('#lights').innerHTML = '';
    $('#boardMeta').textContent = '没跑成';
    // 上一次的结论条和能力边界必须一起清掉 —— 留着就是拿上一次的结论
    // 给这一次的失败背书，比空着更坏。
    $('#conclusion').hidden = true;
    $('#scope').hidden = true;
    const box = el('div', 'board-idle');
    box.appendChild(el('p', '', `灯板没跑起来：${e.message}`));
    box.appendChild(el('p', 'sub', '这一屏不能当作"没有问题"。'));
    $('#lights').hidden = true;
    $('#board').appendChild(box);
    setDot('bad');
    toast(e.message);
    return null;
  }

  lastBoard = p;
  renderBoard(p);
  setDot(boardDot(p.tally));
  return p;
}

// 标题旁那个 7px 的点，是整页最显眼的信号 —— 它必须跟灯板的诚实程度一致。
//
// 原来写的是 `red ? 'bad' : (gray ? 'ok' : 'ok')`，三元两支都是 ok，等于
// **整排全灰（一个判据都不确定因素）时这个点还是绿的**。
// 实测场景：拿一个 Python 项目去体检，判据一条都跑不了，灯全灰，
// 而顶上的点绿着 —— 用户扫一眼就走，不会去数"不确定因素 9"。
// 数据层说完"这不是通过"，展示层替它说了句"通过"，等于白改。
//
// 判据：红优先；绿占不到一半（一半以上不确定因素）→ unknown（空心橙，不是绿）。
// 为什么是"过半"而不是"有灰就 unknown"：11 绿 1 灰是正常情况，
// 那种情况说 unknown 会让人以为整次体检作废，反而麻木。
function boardDot(t) {
  if (!t) return 'bad';
  if (t.red > 0) return 'bad';
  const total = (t.green || 0) + (t.red || 0) + (t.gray || 0);
  if (!total) return 'bad';
  if ((t.gray || 0) * 2 > total) return 'unknown';
  return 'ok';
}

function renderBoard(p) {
  const box = $('#lights');
  box.innerHTML = '';
  $('#tally').hidden = false;
  $('#pillG').textContent = `通过 ${p.tally.green}`;
  $('#pillR').textContent = `不通过 ${p.tally.red}`;
  $('#pillX').textContent = `不确定因素 ${p.tally.gray}`;
  const kl = (p.scale.lines / 1000).toFixed(1);
  // 跳过数跟在规模后面：这两句必须在同一行，因为"规模 0 个文件"和
  // "规模 0 个文件（另有 1 个被跳过）"读起来是两个完全相反的意思。
  const nSkip = (p.skipped || []).length;
  $('#boardMeta').textContent = `${p.scale.files} 个文件 / ${kl} 千行 · ${p.results.length} 项判据`
    + (nSkip ? ` · 跳过 ${nSkip} 个文件（没扫，不算进结论）` : '');
  $('#boardFoot').hidden = false;
  renderConclusion(p);

  // 「复制问题项」：有红/灰灯才出现。一盏一盏点开复制太慢，
  // 而"把这次的问题整段丢给 AI"是最常见的下一步。
  const issues = p.results.filter((r) => r.state === 'red' || r.state === 'gray');
  const ci = $('#copyIssues');
  if (ci) {
    ci.hidden = issues.length === 0;
    ci.textContent = issues.length ? `复制问题项 ${issues.length} 条` : '复制问题项';
    ci.onclick = () => copyText(
      `${issues.map(plainLight).join('\n\n————\n\n')}\n\n—— 来自「希孚之翼 · 代码体检」；这份只覆盖 ①（② 业务漏洞攻击、③ 故障演练是另外两项，各出各的结论）`,
      `已复制 ${issues.length} 条问题项 · 去粘给 AI 看`);
  }

  for (const r of p.results) {
    // 用 div 而不是 <button>：<button> 里的字在 Chrome 里拖不动、选不上，
    // 而"把这条错误复制给 AI"正是这块最常用的用法。键盘可达性自己补（role + tabindex + Enter/Space）。
    const card = el('div', 'light');
    card.dataset.state = r.state;
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    card.appendChild(el('span', 'led'));
    // 短标题管"一眼认出是哪一项"，完整标题在展开后的判据里逐字可核。
    card.appendChild(el('span', 'lname', r.short || r.title));
    card.appendChild(el('span', 'lval', valueOf(r)));

    const flip = () => {
      const open = card.classList.contains('open');
      // 一次只开一个：整排灯同时展开会把"哪盏红"这个信息冲淡。
      [...box.children].forEach((c) => {
        c.classList.remove('open');
        c.querySelector('.detail')?.remove();
      });
      if (open) return;
      card.classList.add('open');
      card.appendChild(buildDetail(r));
    };
    card.addEventListener('click', (e) => {
      // 点/拖选详情区里的字不算"开关"：选到一半卡片啪一下收起来，那就真的没法复制了。
      if (e.target && e.target.closest && e.target.closest('.detail')) return;
      flip();
    });
    card.addEventListener('keydown', (e) => {
      if (e.target !== card) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      flip();
    });

    box.appendChild(card);
  }
}

// 结论条 + 能力边界。
//
// 这两块补的是同一个洞：上一版页面只有一排灯和三个计数，
// 于是"全绿 / 不通过 0"被读成"这个项目没问题" —— 而实测里
// 2 个文件的样本拿到整排绿灯，代码里就有一条现成的 SQL 注入。
// 灯没撒荒，是页面**没说它能看多远**。
function renderConclusion(p) {
  const c = $('#conclusion');
  if (p && p.conclusion) {
    c.hidden = false;
    c.textContent = p.conclusion;
    // 颜色跟着判定走，不跟着"灯绿不绿"走。以前全绿无 hits 是 'ok'（绿底）——
    // 可那 6 类盲区当时一次没查，绿底本身就是一句"没事"的暗示。
    // 现在只有两档：判定为"不能上"是红，其余（没查完 / 不能当通过）一律黄。
    const vc = p.verdict ? p.verdict.code : (p.tally.red ? 'stop' : 'limited');
    c.dataset.tone = vc === 'stop' ? 'bad' : 'warn';
  } else {
    c.hidden = true;
  }

  const s = $('#scope');
  const cov = p && p.coverage;
  if (!cov || !Array.isArray(cov.notChecked)) { s.hidden = true; return; }
  s.hidden = false;

  const ul = $('#scopeList');
  ul.innerHTML = '';
  for (const t of cov.notChecked) ul.appendChild(el('li', '', t));

  const hits = cov.hits || [];
  const box = $('#scopeHits');
  const skip = (p && Array.isArray(p.skipped)) ? p.skipped : [];
  // 跳过的文件和"注入形态"、"不检查清单"是同一类信息：都属"这次没看"。
  // 放在同一个框里，是因为分开写会有两块"没查"，而读者只会盯着一块看。
  if (hits.length || skip.length) {
    const parts = [];
    if (hits.length) {
      const kinds = [...new Set(hits.map(h => h.kind))].join(' / ');
      const files = [...new Set(hits.map(h => h.file))].slice(0, 6).join('、');
      parts.push(`另外扫描到 ${kinds} 形态（${hits.length} 处，${files}）——`
        + '静态证不了会不会被利用，请人工确认。它不产生红灯，所以别因为这里没红就跳过。');
    }
    if (skip.length) {
      // 按原因归组（理由同 lib/checkup.mjs 的 groupSkipped）：
      // 本仓库自扫 148 条里 145 条是"静态 HTML 没有内嵌 script"，
      // 平铺出来会把真正该看的"超上限"淹掉。
      const gmap = new Map();
      for (const s of skip) {
        const key = String(s.reason || '').replace(/\d+(\.\d+)?/g, 'N');
        const g = gmap.get(key) || { reason: String(s.reason || ''), count: 0, files: [] };
        g.count++;
        if (g.files.length < 3) g.files.push(s.file);
        gmap.set(key, g);
      }
      const parts2 = [...gmap.values()].sort((a, b) => b.count - a.count).map(g =>
        `${g.count} 个「${g.reason}」${g.files.length ? `（${g.files.join('、')}${g.count > g.files.length ? ' 等' : ''}）` : ''}`);
      parts.push(`另有 ${skip.length} 个文件被跳过、没扫到：${parts2.join('；')}`
        + ' —— 这些文件里的问题一条都没看。超体积上限的可以拆开/缩小文件后重跑；'
        + '压缩产物和备份文件（.bak_*）本来就不该算进结论。');
    }
    box.hidden = false;
    box.textContent = parts.join(' ');
  } else {
    box.hidden = true;
  }
}

// 卡片右侧那个短值。不许空着 —— 空着会让人以为是没查到。
function valueOf(r) {
  if (r.state === 'green') {
    // "0 条"/"零依赖" 这种直接给，长的（比如测试脚本列表）截一下
    const d = String(r.detail || '');
    if (d.length <= 12) return d;
    return '通过';
  }
  if (r.state === 'red') {
    const m = String(r.detail || '').match(/^(\d+)/);
    return m ? `${m[1]} 处` : '不通过';
  }
  return '判不了';
}


// 一盏灯拼成一段纯文本。给 AI 看的时候少一样都白搭：
// 只给"类型误用必崩"它只能说"看起来有问题"；带上判据和证据（文件:行号）才帮得上。
function plainLight(r) {
  const L = [];
  L.push(`【${STATE_WORD[r.state] || r.state}】${r.short || r.title}（${valueOf(r)}）`);
  if (r.title && r.title !== (r.short || r.title)) L.push(`全名：${r.title}`);
  const say = r.state === 'red' ? r.detail : (r.detail || r.why);
  // 红灯的 detail 常常就是"1 条"（那是给右侧短值用的，valueOf 会把它变成"1 处"）。
  // 这种东西写进给 AI 的说明里等于没说 —— 把空间留给证据（文件:行号）和判据。
  if (say && String(say).replace(/[\s\d条个处]/g, '').length > 0) L.push(`说明：${say}`);
  if (r.state === 'gray' && r.why && r.why !== say) L.push(`原因：${r.why}`);
  // 灰 = 不确定因素：把口径一起给出去，AI（或人）才知道照着做什么能把它定下来。
  if (r.state === 'gray' && r.gauge) L.push(`口径（可自证）：${String(r.gauge).replace(/^口径：/, '')}`);
  for (const e of r.evidence || []) {
    const name = String(e.file || '').split(/[\\/]/).pop() || '?';
    L.push(`证据：${name}:${e.line}  ${e.message || ''}`);
  }
  L.push(`判据（${r.basis === 'empirical' ? '经验阈值，可调' : '客观'}）：${r.rule}`);
  return L.join('\n');
}

function buildDetail(r) {
  const d = el('div', 'detail');
  const say = r.state === 'red' ? r.detail : (r.detail || r.why);
  if (say) d.appendChild(el('p', 'why', say));
  if (r.state === 'gray' && r.why && r.why !== say) d.appendChild(el('p', 'why', r.why));
  if (r.state === 'gray' && r.gauge) d.appendChild(el('p', 'gauge', `口径（可自证）：${String(r.gauge).replace(/^口径：/, '')}`));

  if ((r.evidence || []).length) {
    const evs = el('div', 'evs');
    for (const e of r.evidence) {
      const name = String(e.file || '').split(/[\\/]/).pop() || '?';
      evs.appendChild(el('div', 'ev', `${name}:${e.line}  ${e.message || ''}`));
    }
    d.appendChild(evs);
  }

  const rule = el('div', 'rule');
  // 可靠度必须标在明面上。不标的话，读的人分不清"这是硬规矩"还是"这是他的偏好"，
  // 于是要么盲从经验阈值，要么连客观判据一起不信。
  rule.appendChild(el('span', 'rule-tag' + (r.basis === 'empirical' ? ' empirical' : ''),
    r.basis === 'empirical' ? '判据 · 经验阈值（可调）' : '判据 · 客观'));
  rule.appendChild(el('p', '', r.rule));
  d.appendChild(rule);

  // 复制这条：给的是纯文本整段（见 plainLight），不是"当前选中的那几个字"。
  const row = el('div', 'copy-row');
  const cp = el('button', 'copy', '复制这条');
  cp.type = 'button';
  cp.title = '把这一盏灯的状态、说明、证据（文件:行号）、判据整段复制走，可以直接粘给 AI';
  cp.addEventListener('click', (e) => {
    e.stopPropagation();
    copyText(plainLight(r), '已复制这条 · 去粘给 AI 看');
  });
  row.appendChild(cp);
  d.appendChild(row);
  return d;
}

// ─────────────────────────── ② ③ 两项独立测试 ───────────────────────────
//
// 这两项和 ① 有个根本区别：它们 **不看你选的目录**。
// 红队和故障演练都在本机沙箱里跑（虚拟用户 / 虚拟支付 / 虚拟投诉渠道，只监听 127.0.0.1）——
// 「恶意用户能不能钻规则漏洞」「数据库挂了业务会不会失控」这两件事，
// 只能在能随手造账号、造退款、造并发、真杀进程的地方测，不能拿真实项目当靶子。
// 所以这两个接口不接 target，页面也不拿目录去"代表"它们。
//
// 结果各自写进 #rtPanel / #relPanel：不互相覆盖，也不加任何「综合判定」。
// 顶部那个 7px 的状态点仍然只表示 ① 的灯板 —— 给它塞进三个结论就是替三份证据撒谎。

async function postJson(url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const p = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok) throw new Error(p.error || `HTTP ${r.status}`);
  return p;
}

// 开跑前先把这一块面板清空。
// 留着上一次的结论条，等于让旧结论给这一次的失败背书（① 的灯板踩过这个坑）。
function armTestPanel(panelSel) {
  const panel = $(panelSel);
  panel.hidden = false;
  const ui = {
    panel,
    meta: panel.querySelector('.board-meta'),
    tally: panel.querySelector('.tally'),
    concl: panel.querySelector('.conclusion'),
    scope: panel.querySelector('.scope'),
    notes: panel.querySelector('.scope ul'),
    sum: panel.querySelector('.summary'),
    copy: panel.querySelector('.rep-copy'),
    link: panel.querySelector('.rep-link'),
  };
  ui.meta.textContent = '跑着…（这一项只看自己这块面板，不影响另外两项的结果）';
  ui.tally.hidden = true;
  ui.tally.innerHTML = '';
  ui.concl.hidden = true;
  ui.concl.textContent = '';
  ui.scope.hidden = true;
  ui.notes.innerHTML = '';
  ui.sum.textContent = '';
  ui.copy.hidden = true;
  ui.copy.onclick = null;
  ui.link.hidden = true;
  ui.link.removeAttribute('href');
  try { panel.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch { /* 老浏览器没有 smooth */ }
  return ui;
}

function fillPanel(ui, { meta, pills, conclusion, tone, notes, summary, linkUrl, linkText }) {
  ui.meta.textContent = meta;
  ui.tally.innerHTML = '';
  for (const [txt, cls] of pills) ui.tally.appendChild(el('span', `pill ${cls}`, txt));
  ui.tally.hidden = pills.length === 0;
  ui.concl.hidden = false;
  ui.concl.textContent = conclusion;
  ui.concl.dataset.tone = tone;
  if (notes && notes.length) {
    ui.scope.hidden = false;
    ui.notes.innerHTML = '';
    for (const n of notes) ui.notes.appendChild(el('li', '', String(n)));
  }
  ui.sum.textContent = summary || '';
  // 终端原文那一大段也要能整段拿走（红队/可靠性报告里最长的就是它）。
  if (ui.copy) {
    ui.copy.hidden = !(summary && summary.length);
    ui.copy.onclick = () => {
      copyText(ui.sum.textContent || '', `已复制原文（${(ui.sum.textContent || '').length} 字）`);
    };
  }
  if (linkUrl) {
    ui.link.href = linkUrl;
    ui.link.textContent = linkText || '打开完整报告';
    ui.link.hidden = false;
  } else {
    ui.link.hidden = true;
  }
}

// 这一项跑挂了：面板里必须明说"没跑成"，不能留着"跑着…"。
function failTestPanel(ui, btn, cardMeta, e) {
  btn.dataset.state = 'bad';
  cardMeta.textContent = '没跑成';
  fillPanel(ui, {
    meta: '没跑成',
    pills: [],
    conclusion: `这一项没跑起来：${e.message}。这一屏不能当作「没有问题」。`,
    tone: 'bad',
    notes: null,
    summary: '',
    linkUrl: null,
  });
  toast(e.message || '出错了');
}

async function runRedteamTest() {
  const btn = $('#btnRedteam');
  if (btn.disabled) return;
  const prof = await ensureProfile();
  if (!prof) return;
  const cardMeta = $('#stRedteam');
  // 第 0 步判「不适用」：按钮本该已经灰了（paintTestGates）；画像刚到 / 手选类型刚改 → 现锁上，不跑
  if (prof.applicable.redteam.state === 'na') {
    paintTestGates(prof);
    toast('② 业务漏洞攻击 对这个目录不适用 —— 理由见上面第 0 步（按钮已锁）');
    return;
  }
  btn.disabled = true;
  btn.dataset.state = 'running';
  cardMeta.textContent = '正在打…（本机沙箱）';
  const ui = armTestPanel('#rtPanel');
  ui.sum.textContent = '跑着…（8 个角色 × 17 条剧本：攻击 → 打补丁（参考实现）→ 复测 → 第六问，通常几秒）';

  try {
    const p = await postJson('/api/redteam', {});
    const s = p.stats || {};
    const tone = p.verdict.code === 'stop' ? 'bad' : 'warn';
    btn.dataset.state = tone;
    cardMeta.textContent = `打穿 ${s.gapScenes} 个场景 · 已收口 ${s.closedScenes} · ${p.verdict.label}`;
    fillPanel(ui, {
      meta: `${s.personas} 个角色 × ${s.moves} 条剧本（${s.attack} 个攻击场景 + ${s.compliance} 项合规留痕验证）`
        + ` · ${s.providers} 个模型（真模型在选招的 ${s.liveProviders} 个） · 本次 ${p.ranAt}`,
      pills: [
        [`打穿的场景 ${s.gapScenes}`, 'x'],
        [`已收口 ${s.closedScenes}`, 'g'],
        [`未收口 ${s.openScenes}`, s.openScenes ? 'r' : 'x'],
        [`误伤正常用户 ${s.overblocks}`, s.overblocks ? 'r' : 'x'],
      ],
      conclusion: p.conclusion,
      tone,
      notes: p.notCovered,
      summary: p.summary,
      linkUrl: p.report?.url,
      linkText: p.report?.dir ? `打开完整报告（${p.report.dir}）` : '打开完整报告',
    });
  } catch (e) {
    failTestPanel(ui, btn, cardMeta, e);
  } finally {
    btn.disabled = false;
    // 跑的这一会儿里画像可能换过（换了目录 / 手选了类型）→ 按最新画像重新决定锁不锁
    if (profile && profile.applicable.redteam.state === 'na') paintTestGates(profile);
  }
}

async function runReliabilityTest() {
  const btn = $('#btnReliability');
  if (btn.disabled) return;
  const prof = await ensureProfile();
  if (!prof) return;
  const cardMeta = $('#stReliability');
  // 同 ②：不适用 → 锁上，不跑（按钮本该已经灰了）
  if (prof.applicable.reliability.state === 'na') {
    paintTestGates(prof);
    toast('③ 故障演练 对这个目录不适用 —— 理由见上面第 0 步（按钮已锁）');
    return;
  }
  btn.disabled = true;
  btn.dataset.state = 'running';
  cardMeta.textContent = '正在跑…（会真杀子进程再重启，约 10 秒）';
  const ui = armTestPanel('#relPanel');
  ui.sum.textContent = '跑着…（7 个故障场景 × 没保护与参考实现 + 正常用户对照组，通常十秒内）';

  try {
    const p = await postJson('/api/reliability', {});
    const s = p.stats || {};
    const tone = p.verdict.code === 'stop' ? 'bad' : 'warn';
    btn.dataset.state = tone;
    cardMeta.textContent = `没保护失控 ${s.baselineFailed}/${s.scenarios} · 参考实现通过 ${s.fixedPassed}/${s.scenarios}`;
    const ctrl = s.control?.fixed ? `${s.control.fixed.allowed}/${s.control.fixed.total}` : '未跑';
    fillPanel(ui, {
      meta: `${s.scenarios} 个故障场景（${s.fixable} 个单点 + ${s.overload} 个交叉地带）`
        + ` · ${s.runs} 次运行 · ${s.policies} 个可靠性开关 · 本次 ${p.ranAt}`,
      pills: [
        [`没保护失控 ${s.baselineFailed}/${s.scenarios}`, 'r'],
        [`参考实现通过 ${s.fixedPassed}/${s.scenarios}`, 'g'],
        [`正常用户对照组 ${ctrl}`, 'x'],
      ],
      conclusion: p.conclusion,
      tone,
      notes: p.notCovered,
      summary: p.summary,
      linkUrl: p.report?.url,
      linkText: p.report?.dir ? `打开完整报告（${p.report.dir}）` : '打开完整报告',
    });
  } catch (e) {
    failTestPanel(ui, btn, cardMeta, e);
  } finally {
    btn.disabled = false;
    if (profile && profile.applicable.reliability.state === 'na') paintTestGates(profile);
  }
}

// ─────────────────────────── 目录选择（浏览器兜底） ───────────────────────────

let pickerPath = null;

async function openPicker(start) {
  $('#picker').hidden = false;
  await loadDir(start);
}

async function loadDir(p) {
  const list = $('#listing');
  list.innerHTML = '<p class="dim" style="padding:14px 16px">加载中…</p>';
  let d;
  try {
    const r = await fetch('/api/fs' + (p ? `?path=${encodeURIComponent(p)}` : ''));
    d = await r.json();
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  } catch (e) {
    list.innerHTML = '';
    list.appendChild(el('p', 'dim', `读不了：${e.message}`));
    return;
  }

  pickerPath = d.path || p || null;
  $('#crumbs').textContent = pickerPath || '选一个盘';
  list.innerHTML = '';

  if (d.parent) {
    const up = el('button', 'entry up');
    up.type = 'button';
    up.appendChild(icon('up'));
    up.appendChild(el('span', 'ename', '..'));
    up.addEventListener('click', () => loadDir(d.parent));
    list.appendChild(up);
  }

  for (const e of d.entries) {
    const row = el('button', `entry ${e.dir ? '' : 'file'}`);
    row.type = 'button';
    row.appendChild(icon(e.dir ? 'dir' : 'file'));
    row.appendChild(el('span', 'ename', e.name));
    if (e.dir) row.addEventListener('click', () => loadDir(e.path));
    list.appendChild(row);
  }

  if (!d.entries.length) list.appendChild(el('p', 'dim', '这层是空的'));

  // 这一层是不是一个可以体检的目标（有 package.json / .git 之类）。
  // 有就明说，省得人自己猜"选到哪一层才对"。
  const foot = $('#pickerPick');
  foot.textContent = d.isProject ? '就用这个目录（看起来是个工程）' : '就用这个目录';
  foot.disabled = !pickerPath;
}

function icon(kind) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'eico');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('stroke', 'currentColor');
  p.setAttribute('stroke-width', '1.7');
  p.setAttribute('stroke-linejoin', 'round');
  p.setAttribute('stroke-linecap', 'round');
  p.setAttribute('d', kind === 'dir'
    ? 'M3 7.5A1.5 1.5 0 014.5 6h4l1.6 2H19.5A1.5 1.5 0 0121 9.5v8A1.5 1.5 0 0119.5 19h-15A1.5 1.5 0 013 17.5v-10z'
    : kind === 'up' ? 'M12 19V5m0 0l-6 6m6-6l6 6'
      : 'M7 3.5h6.5L18 8v12.5H7z');
  svg.appendChild(p);
  return svg;
}

$('#pickerMask').addEventListener('click', () => { $('#picker').hidden = true; });
$('#pickerClose').addEventListener('click', () => { $('#picker').hidden = true; });
$('#pickerPick').addEventListener('click', () => {
  if (pickerPath) { $('#target').value = pickerPath; pickedKind = ''; refreshProfile(); }
  $('#picker').hidden = true;
});

// ─────────────────────────── 五阶段链路 ───────────────────────────

async function runChain(target) {
  $('#stage').hidden = false;
  stopTick();
  $('#trace').innerHTML = '';
  $('#verdict').innerHTML = '<p class="dim">跑着…</p>';
  $('#usage').innerHTML = '';
  $('#causePanel').hidden = true;
  $('#gapsPanel').hidden = true;
  $('#stepCount').textContent = '0 步';

  // 真实模式还缺东西（没 key / 本机没 harness）：不发请求，当场说清缺哪样、去哪补。
  // 发出去也会挂，但挂回来的是一句模型/通道报错 —— 那会把人引去查网络、换 key，
  // 是典型的「错误的修法」。预演（mock）不要 key，照跑。
  if (mode === 'real' && (!keyState.present || !keyState.harness)) {
    const missing = [];
    if (!keyState.present) missing.push('DeepSeek API key（点上面「填 API key」，或右上角那个入口）');
    if (!keyState.harness) missing.push('本机装 DeepSeek Harness（或设环境变量 DSH_ROOT 指向安装目录）');
    failOut(`真实模式还差：${missing.join('；')}。也可以把「真实 / 预演」切到「预演」—— 预演不要 key。`);
    return;
  }

  try {
    const resp = await fetch('/api/run/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target, goal: '', mode, script: $('#script').value }),
    });

    if (!resp.ok || !resp.body) {
      const e = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }));
      failOut(e.error);
      return;
    }

    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });

      // SSE 帧以空行分隔
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        handleFrame(frame);
      }
    }
  } catch (e) {
    failOut(e.message);
  }
}

function handleFrame(frame) {
  let event = 'message', data = '';
  for (const line of frame.split('\n')) {
    if (line.startsWith('event: ')) event = line.slice(7).trim();
    else if (line.startsWith('data: ')) data += line.slice(6);
  }
  if (!data) return;
  let p;
  try { p = JSON.parse(data); } catch { return; }

  if (event === 'start') {
    // 不画。这一帧只是"请求已被接受"，而紧接着 trace 的 run_start 会作为
    // step 推过来 —— 同一件事画两次，链路里就有两行「开始」，而且两行内容
    // 还不一样（这帧没有 toolCount，那帧更全）。更麻烦的是：
    // 实时跑 53 行、回放 52 行，差的那一行没法解释，反过来让人怀疑链路本身。
    // 一个事实只画一次。
    return;
  }
  if (event === 'step') addStep(p);
  else if (event === 'done') renderDone(p);
  else if (event === 'fatal') failOut(p.error);
}

// 模型阶段是会静止的：拆域实测从 7 秒到 64 秒都出现过（同一份 prompt，
// 差别在模型自己思考多久）。这段时间 trace 里一行都不会多，
// 页面上看起来就是"点了没反应" —— 所以最后一行必须会走秒。
// 这不是装饰，是让"正在跑"和"已经死了"能被区分开。
let tickTimer = null;
function stopTick() {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
}
function startTick(row) {
  stopTick();
  const t0 = Date.now();
  const line = row.querySelector('.row');
  let meta = row.querySelector('.meta');
  if (!meta) { meta = el('span', 'meta'); line.appendChild(meta); }
  const tick = () => { meta.textContent = `模型思考中 ${Math.round((Date.now() - t0) / 1000)}s`; };
  tick();
  tickTimer = setInterval(tick, 500);
}

function addStep(ev) {
  const t = $('#trace');
  const empty = t.querySelector('.empty');
  if (empty) empty.remove();

  const row = el('div', 'step');
  let tag = '', label = '', text = '', meta = '', code = '', cls = '';
  let failed = false;

  switch (ev.kind) {
    case 'run_start':
      tag = 't-llm'; label = '开始';
      text = `${ev.meta?.mode === 'mock' ? '预演' : '真实'}模式 · ${ev.meta?.goal || ''}`;
      break;
    case 'plan':
      tag = 't-plan'; label = '规划'; text = ev.text || '';
      break;
    case 'decide':
      tag = 't-plan'; label = '决策'; text = ev.text || '';
      break;
    case 'tool_args':
      tag = 't-tool'; label = '入参'; text = ev.tool || '';
      code = JSON.stringify(ev.args || {});
      break;
    case 'guard_in': {
      const g = ev.guard || {};
      tag = 't-guard'; label = '入参校验';
      if (g.ok) { text = '通过'; cls = 'guard-ok'; }
      else { text = `✗ ${g.code} ${g.detail || ''}`; failed = true; code = g.errors ? JSON.stringify(g.errors) : (g.warning || ''); }
      break;
    }
    case 'tool_result': {
      const s = ev.summary || {};
      tag = 't-tool'; label = '返回';
      text = s.type === 'array' ? `数组 ${s.length} 项` : (s.type === 'object' ? `对象 ${s.size} 个字段` : JSON.stringify(s).slice(0, 90));
      meta = ev.durationMs ? `${ev.durationMs}ms` : '';
      break;
    }
    case 'guard_out': {
      const g = ev.guard || {};
      tag = 't-guard'; label = '出参校验';
      if (g.ok) { text = `通过（${g.count ?? 1} 项）`; cls = 'guard-ok'; }
      else { text = `✗ ${g.kind}/${g.code} ${g.detail || ''}`; failed = true; }
      break;
    }
    case 'llm': {
      tag = 't-llm'; label = '模型';
      text = ev.purpose || '';
      meta = `${ev.promptTokens || 0}+${ev.completionTokens || 0} tok`;
      if (ev.ok === false) {
        failed = true;
        text += `  ✗ ${ev.error || ''}`;
        // 失败原因必须在链路上直接能看到，不然又回到"回放也要猜"
        if (ev.detail) code = String(ev.detail).slice(0, 400);
      }
      break;
    }
    case 'error':
      tag = 't-err'; label = '失败'; text = `[${ev.where}] ${ev.message || ''}`; failed = true;
      break;
    case 'final':
      tag = 't-ok'; label = '结束'; text = ev.status || '';
      break;
    default:
      return; // 不认识的类型不画，保持干净
  }

  if (failed) cls = (cls + ' fail').trim();

  row.appendChild(el('div', 'n', String(ev.seq ?? '')));
  const body = el('div', 'body');
  const r = el('div', 'row');
  r.appendChild(el('span', `tag ${tag}`, label));
  if (text) r.appendChild(el('span', 'text', text));
  if (meta) r.appendChild(el('span', 'meta', meta));
  body.appendChild(r);
  if (code) body.appendChild(el('div', 'code', code));
  row.appendChild(body);
  if (cls) row.className = `step ${cls}`;

  t.appendChild(row);
  t.scrollTop = t.scrollHeight;

  const n = t.querySelectorAll('.step').length;
  $('#stepCount').textContent = `${n} 步`;
  if (failed) setDot('bad');

  // 只在"这一步之后要等模型"的时候走秒，工具执行是毫秒级，不需要
  stopTick();
  if (ev.kind === 'plan' || ev.kind === 'run_start') startTick(row);
}

// ─────────────────────────── 结果 ───────────────────────────

const FIX_HINT = {
  'HARNESS_BUSY': '等另一个体检跑完再点。这不是 key 问题，别去换 key、别去查网络。',
  'CHANNEL': '换 key / 查网络 / 看 harness 是否装好。不要改 prompt，不要改代码。',
  'DATA_DIRTY': '去修数据源或查询条件，不要改 prompt。',
  'ARGS_WRONG': '去修工具 schema，或让模型重新生成参数。',
  'PLAN_DRIFT': '去收紧可用工具集或拆域规则。',
  'TOOL_BROKEN': '修工具本身。',
  'TIMEOUT': '调超时，或拆分任务。',
  'EMPTY': '先分清是查询条件错还是数据真没有，别让模型猜。',
  'MODEL_BAD': '模型输出不可用。查 prompt 约束，或换模型。',
  'LOOP': '出现循环调用。这条最伤 token，必须立刻掐掉。',
};
const FIX_HINT_KEY = {
  HARNESS_BUSY: 'harness 被占用',
  CHANNEL: '通道故障', DATA_DIRTY: '数据脏', ARGS_WRONG: '参数错',
  PLAN_DRIFT: '规划跑偏', TOOL_BROKEN: '工具坏', TIMEOUT: '超时',
  EMPTY: '空结果', MODEL_BAD: '模型输出', LOOP: '循环调用',
};

function renderDone(p) {
  stopTick();
  const rep = p.report && typeof p.report === 'string' ? safeParse(p.report) : p.report;
  const v = rep?.verdict || '—';

  const vb = $('#verdict');
  vb.innerHTML = '';
  const big = el('p', 'big');
  big.appendChild(el('span', 'badge ' + (v.includes('不能') ? 'b-bad' : v.includes('有条件') ? 'b-warn' : 'b-ok'), v));
  vb.appendChild(big);

  if (rep?.conclusions?.length) {
    const box = el('div', 'concl');
    for (const c of rep.conclusions) {
      const item = el('div', 'item');
      item.appendChild(el('span', 'dom', c.domain || ''));
      item.appendChild(el('span', 'txt', c.text || ''));
      box.appendChild(item);
    }
    vb.appendChild(box);
  } else {
    vb.appendChild(el('p', 'dim', '没有结论'));
  }

  const u = p.usage || {};
  $('#usage').innerHTML = '';
  $('#usage').appendChild(html(`<span>模型调用 <b>${u.calls || 0}</b> 次</span>`));
  $('#usage').appendChild(html(`<span>输入 <b>${u.prompt || 0}</b> tok</span>`));
  $('#usage').appendChild(html(`<span>输出 <b>${u.completion || 0}</b> tok</span>`));
  if (u.cacheRead) $('#usage').appendChild(html(`<span>缓存命中 <b>${u.cacheRead}</b></span>`));

  const causes = p.causes || [];
  if (causes.length) {
    $('#causePanel').hidden = false;
    $('#causeCount').textContent = `${causes.length} 处`;
    const box = $('#causes');
    box.innerHTML = '';
    const byKind = new Map();
    for (const c of causes) {
      if (!byKind.has(c.cause)) byKind.set(c.cause, []);
      byKind.get(c.cause).push(c);
    }
    for (const [kind, list] of byKind) {
      const card = el('div', 'cause');
      const head = el('div', 'head');
      head.appendChild(el('span', 'name', kind));
      head.appendChild(el('span', 'num', `×${list.length}`));
      card.appendChild(head);
      // 修法优先用稳定代号查表；老 trace 没有 causeCode 时才退回中文匹配。
      card.appendChild(el('div', 'fix', guessFix(list[0].causeCode, kind)));
      for (const c of list.slice(0, 3)) {
        card.appendChild(el('div', 'ev', `step ${c.seq}  ${c.evidence || c.message || ''}`));
      }
      if (list.length > 3) card.appendChild(el('div', 'ev', `…还有 ${list.length - 3} 条`));
      box.appendChild(card);
    }
  }

  if (rep?.gaps?.length) {
    $('#gapsPanel').hidden = false;
    const g = $('#gaps');
    g.innerHTML = '';
    for (const x of rep.gaps) g.appendChild(el('div', 'gap', String(x)));
  }

  const bad = causes.some(c => /CHANNEL|PLAN_DRIFT|ARGS_WRONG/.test(c.cause));
  // 链路跑挂了不该把灯板刚给的"通过"盖掉：链路的失败是"这次没查出结论"，
  // 不是"这个项目不能上"。所以这里只在没有灯的情况下才改状态点。
  if (!lastBoard) setDot(bad ? 'bad' : 'ok');
  if (p.status && p.status !== 'ok') toast(`运行状态：${p.status}`);
}

// 修法表：用稳定代号做 key。
// 前一版用中文文案 includes 匹配，文案改一个字就静默返回空字符串 ——
// 修法那一栏空着，而用户不知道是漏配了还是本来就没有。
function guessFix(code, kind) {
  if (code && FIX_HINT[code]) return FIX_HINT[code];
  if (kind) {
    for (const [k, cn] of Object.entries(FIX_HINT_KEY)) {
      if (String(kind).includes(cn) && FIX_HINT[k]) return FIX_HINT[k];
    }
  }
  return '这条归因还没有对应的修法 —— 是这张表漏了，不是没有问题。';
}

function safeParse(s) { try { return JSON.parse(s); } catch { return null; } }
function html(s) { const d = el('div'); d.innerHTML = s; return d.firstElementChild; }
function setDot(state) { $('#dot').dataset.state = state; }

function failOut(msg) {
  $('#verdict').innerHTML = '';
  const big = el('p', 'big');
  big.appendChild(el('span', 'badge b-bad', '跑不起来'));
  $('#verdict').appendChild(big);
  $('#verdict').appendChild(el('p', 'dim', msg || '未知错误'));
  if (!lastBoard) setDot('bad');
  toast(msg || '出错了');
}

let toastTimer;
function toast(msg) {
  let t = document.querySelector('.toast');
  if (!t) { t = el('div', 'toast'); document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3000);
}

// ─────────────────────────── 历史 ───────────────────────────

$('#btnHistory').addEventListener('click', async () => {
  $('#drawer').hidden = false;
  const box = $('#runs');
  box.innerHTML = '<p class="dim" style="padding:0 16px">加载中…</p>';
  const r = await fetch('/api/runs').then(x => x.json()).catch(() => ({ runs: [] }));

  box.innerHTML = '';
  if (!r.runs?.length) { box.innerHTML = '<p class="dim" style="padding:0 16px">还没有记录</p>'; return; }

  for (const run of r.runs) {
    const item = el('div', 'run-item');
    const top = el('div', 'top');
    top.appendChild(el('span', 'id', run.runId));
    top.appendChild(el('span', 'st ' + (run.status === 'ok' ? 'b-ok' : 'b-warn'), run.status || '?'));
    item.appendChild(top);
    item.appendChild(el('div', 'obj', run.target || ''));
    item.appendChild(el('div', 'obj',
      `${run.steps || 0} 步 · ${run.usage?.prompt || 0}+${run.usage?.completion || 0} tok`));
    item.addEventListener('click', () => loadReplay(run.runId));
    box.appendChild(item);
  }
});

$('#btnCloseDrawer').addEventListener('click', () => { $('#drawer').hidden = true; });
$('#drawerMask').addEventListener('click', () => { $('#drawer').hidden = true; });

// 加载历史运行：把 trace 重画一遍
async function loadReplay(runId) {
  $('#drawer').hidden = true;
  $('#stage').hidden = false;
  const r = await fetch(`/api/replay?run=${encodeURIComponent(runId)}`).then(x => x.json()).catch(() => null);
  if (!r) { toast('读不到这次运行'); return; }

  const t = $('#trace');
  t.innerHTML = '';
  $('#stepCount').textContent = '0 步';

  const resp = await fetch(`/api/trace?run=${encodeURIComponent(runId)}`).then(x => x.json()).catch(() => null);
  let finalEv = null;
  let lastUsage = null;
  if (resp?.events) {
    for (const ev of resp.events) {
      addStep(ev);
      // token 是逐次累加的，取最后一个带 usage 的事件就是总计
      if (ev.usage) lastUsage = ev.usage;
      if (ev.kind === 'final') finalEv = ev;
    }
  }

  // 历史回放要看的东西和刚跑完一样：判定、结论、token、归因、缺口。
  // 上一版这里传了 report:null，于是回看历史时判定面板永远写"没有结论"、
  // token 永远 0 —— 回放反而比实时跑更没信息，那这个抽屉就废了。
  if (finalEv) {
    let rep = null;
    try { rep = JSON.parse(finalEv.text); } catch { rep = null; }
    renderDone({ runId, report: rep, usage: finalEv.usage || lastUsage || {}, status: finalEv.status, causes: r.causes || [] });
  } else if (r.causes) {
    renderDone({ runId, report: null, usage: lastUsage || {}, causes: r.causes, status: 'replay' });
    $('#verdict').innerHTML = '<p class="big"><span class="badge b-warn">历史回放</span></p>';
  }
  toast(`已载入 ${runId}`);
}
