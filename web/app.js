// 前端逻辑。两块东西：
//   1) 灯板 —— 首屏主体，3 秒出结果，不要 key
//   2) 五阶段链路 —— 勾了"顺带跑完整链路"才有，边跑边画
//
// 为什么灯板是主体而不是"附加功能"：
// 这个工具存在的意义是回答"能不能上"。而回答这个问题最快的路径不是
// 让模型读一遍代码（要 key、几分钟、还可能跑偏），是 12 条固定判据。
// 链路那部分是"为什么"，灯板是"什么"。先给什么，再给为什么。

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

let mode = 'real';
let running = false;
let lastBoard = null;   // 最近一次灯板结果，历史回看时用得上

// ─────────────────────────── 目标路径 ───────────────────────────

const LAST_KEY = 'dsh-agent.lastTarget';
try {
  const last = localStorage.getItem(LAST_KEY);
  if (last && !$('#target').value) $('#target').value = last;
} catch { /* 隐私模式下 localStorage 会抛，忽略即可，不影响功能 */ }

$('#target').addEventListener('keydown', (e) => { if (e.key === 'Enter') mainAction(); });

// 浏览按钮：Electron 里走系统原生对话框（能选就选，不要人敲路径），
// 浏览器里退回自己画的目录列表。
$('#btnPick').addEventListener('click', async () => {
  const native = globalThis.dsh?.pickDir;
  if (native) {
    const dir = await native().catch(() => null);
    if (dir) { $('#target').value = dir; }
    return;
  }
  openPicker($('#target').value.trim() || null);
});

// ─────────────────────────── 主按钮 ───────────────────────────

$('#btnRun').addEventListener('click', mainAction);

// 勾了"顺带跑完整链路"才露出模式/剧本。
// 一直露着会让人以为"不勾也会调模型"，那是假的 —— 一切会花钱/花时间的开关都得有明确前提。
$('#deep').addEventListener('change', () => {
  $('#modeGroup').hidden = !$('#deep').checked;
  if ($('#deep').checked) $('#stage').hidden = false;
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

async function mainAction() {
  if (running) return;
  const target = $('#target').value.trim();
  if (!target) { toast('先选个目录'); $('#target').focus(); return; }

  running = true;
  const btn = $('#btnRun');
  const label = btn.querySelector('.label');
  const keep = label.textContent;
  btn.disabled = true;
  label.textContent = '检查中…';
  setDot('running');
  try { localStorage.setItem(LAST_KEY, target); } catch { /* 同上 */ }

  try {
    // 灯板永远先跑 —— 它是这次检查里唯一"不需要 key"的部分。
    // 五阶段挂了（没 key / harness 没装 / 模型不听话），灯板的结果仍然有效。
    await runBoard(target);
    if ($('#deep').checked) await runChain(target);
  } finally {
    running = false;
    btn.disabled = false;
    label.textContent = keep;
  }
}

// ─────────────────────────── 灯板 ───────────────────────────

const STATE_WORD = { green: '通过', red: '不通过', gray: '没查成' };

async function runBoard(target) {
  $('#boardIdle').hidden = true;
  $('#lights').hidden = false;
  $('#lights').innerHTML = '';
  $('#boardMeta').textContent = '检查中…';
  // 先把 12 个"待定"骨架画出来：3 秒的等待也需要进度感，
  // 否则点了没反应，人会以为按钮坏了再点一次。
  for (let i = 0; i < 12; i++) {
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
    // 灯板失败必须显式说出来。悄悄留 12 个骨架，看起来像"还在跑"。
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
    return;
  }

  lastBoard = p;
  renderBoard(p);
  setDot(boardDot(p.tally));
}

// 标题旁那个 7px 的点，是整页最显眼的信号 —— 它必须跟灯板的诚实程度一致。
//
// 原来写的是 `red ? 'bad' : (gray ? 'ok' : 'ok')`，三元两支都是 ok，等于
// **12 盏全灰（一个判据都没查成）时这个点还是绿的**。
// 实测场景：拿一个 Python 项目去体检，判据一条都跑不了，灯全灰，
// 而顶上的点绿着 —— 用户扫一眼就走，不会去数"没查成 9"。
// 数据层说完"这不是通过"，展示层替它说了句"通过"，等于白改。
//
// 判据：红优先；绿占不到一半（一半以上没查成）→ unknown（空心橙，不是绿）。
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
  $('#pillX').textContent = `没查成 ${p.tally.gray}`;
  const kl = (p.scale.lines / 1000).toFixed(1);
  $('#boardMeta').textContent = `${p.scale.files} 个文件 / ${kl} 千行 · ${p.results.length} 项判据`;
  $('#boardFoot').hidden = false;
  renderConclusion(p);

  for (const r of p.results) {
    const card = el('button', 'light');
    card.dataset.state = r.state;
    card.type = 'button';
    card.appendChild(el('span', 'led'));
    // 短标题管"一眼认出是哪一项"，完整标题在展开后的判据里逐字可核。
    card.appendChild(el('span', 'lname', r.short || r.title));
    card.appendChild(el('span', 'lval', valueOf(r)));

    card.addEventListener('click', () => {
      const open = card.classList.contains('open');
      // 一次只开一个：12 盏灯同时展开会把"哪盏红"这个信息冲淡。
      [...box.children].forEach(c => {
        c.classList.remove('open');
        c.querySelector('.detail')?.remove();
      });
      if (open) return;
      card.classList.add('open');
      card.appendChild(buildDetail(r));
    });

    box.appendChild(card);
  }
}

// 结论条 + 能力边界。
//
// 这两块补的是同一个洞：上一版页面只有 12 盏灯和三个计数，
// 于是"通过 12 / 不通过 0"被读成"这个项目没问题" —— 而实测里
// 2 个文件的样本拿到 12 盏绿灯，代码里就有一条现成的 SQL 注入。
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
  if (hits.length) {
    const kinds = [...new Set(hits.map(h => h.kind))].join(' / ');
    const files = [...new Set(hits.map(h => h.file))].slice(0, 6).join('、');
    box.hidden = false;
    box.textContent = `另外扫描到 ${kinds} 形态（${hits.length} 处，${files}）——`
      + '静态证不了会不会被利用，请人工确认。它不产生红灯，所以别因为这里没红就跳过。';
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

function buildDetail(r) {
  const d = el('div', 'detail');
  const say = r.state === 'red' ? r.detail : (r.detail || r.why);
  if (say) d.appendChild(el('p', 'why', say));
  if (r.state === 'gray' && r.why && r.why !== say) d.appendChild(el('p', 'why', r.why));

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
  return d;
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
  if (pickerPath) $('#target').value = pickerPath;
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
