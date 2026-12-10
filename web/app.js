// 前端逻辑：SSE 收每一步，边跑边画链路。
// 关键点：结果面板是次要的，链路是主体 —— 因为"改完看最终答案"正是要摆脱的习惯。

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

let mode = 'real';
let running = false;

// ---------- 模式切换 ----------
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

// ---------- 跑 ----------
$('#btnRun').addEventListener('click', startRun);
$('#target').addEventListener('keydown', (e) => { if (e.key === 'Enter') startRun(); });

// 记住上次检查的对象：这个工具是反复用的，每次重敲一遍绝对路径纯属折腾。
const LAST_KEY = 'dsh-agent.lastTarget';
try {
  const last = localStorage.getItem(LAST_KEY);
  if (last && !$('#target').value) $('#target').value = last;
} catch { /* 隐私模式下 localStorage 会抛，忽略即可，不影响功能 */ }

async function startRun() {
  if (running) return;
  const target = $('#target').value.trim();
  if (!target) { toast('先填个路径'); $('#target').focus(); return; }

  running = true;
  $('#btnRun').disabled = true;
  stopTick();
  try { localStorage.setItem(LAST_KEY, target); } catch { /* 同上 */ }
  $('#trace').innerHTML = '';
  $('#verdict').innerHTML = '<p class="dim">跑着…</p>';
  $('#usage').innerHTML = '';
  $('#causePanel').hidden = true;
  $('#gapsPanel').hidden = true;
  $('#stepCount').textContent = '0 步';
  setDot('running');

  try {
    const resp = await fetch('/api/run/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target, goal: $('#goal').value.trim(), mode, script: $('#script').value }),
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
  } finally {
    running = false;
    $('#btnRun').disabled = false;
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
    addStep({ kind: 'run_start', meta: p });
  } else if (event === 'step') {
    addStep(p);
  } else if (event === 'done') {
    renderDone(p);
  } else if (event === 'fatal') {
    failOut(p.error);
  }
}

// ---------- 链路渲染 ----------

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

  // 这一步是成功还是失败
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

// ---------- 结果 ----------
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

  // 归因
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

  // 缺口
  if (rep?.gaps?.length) {
    $('#gapsPanel').hidden = false;
    const g = $('#gaps');
    g.innerHTML = '';
    for (const x of rep.gaps) g.appendChild(el('div', 'gap', String(x)));
  }

  const bad = causes.some(c => /CHANNEL|PLAN_DRIFT|ARGS_WRONG/.test(c.cause));
  setDot(bad ? 'bad' : 'ok');
  if (p.status && p.status !== 'ok') toast(`运行状态：${p.status}`);
}

const FIX_HINT_KEY = {
  HARNESS_BUSY: 'harness 被占用',
  CHANNEL: '通道故障', DATA_DIRTY: '数据脏', ARGS_WRONG: '参数错',
  PLAN_DRIFT: '规划跑偏', TOOL_BROKEN: '工具坏', TIMEOUT: '超时',
  EMPTY: '空结果', MODEL_BAD: '模型输出', LOOP: '循环调用',
};

// 修法表：用稳定代号做 key。
// 前一版用中文文案 includes 匹配，文案改一个字就静默返回空字符串 ——
// 修法那一栏空着，而用户不知道是漏配了还是本来就没有。
function guessFix(code, kind) {
  if (code && FIX_HINT[code]) return FIX_HINT[code];
  // 老 trace（没有 causeCode）走旧路，但同样要给出结果，不许静默空着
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
  $('#verdict').appendChild(el('p', 'big')).appendChild(el('span', 'badge b-bad', '跑不起来'));
  $('#verdict').appendChild(el('p', 'dim', msg || '未知错误'));
  setDot('bad');
  toast(msg || '出错了');
}

let toastTimer;
function toast(msg) {
  let t = document.querySelector('.toast');
  if (!t) { t = el('div', 'toast'); document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---------- 历史 ----------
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
    const st = el('span', 'st ' + (run.status === 'ok' ? 'b-ok' : 'b-warn'), run.status || '?');
    top.appendChild(st);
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
  const r = await fetch(`/api/replay?run=${encodeURIComponent(runId)}`).then(x => x.json()).catch(() => null);
  if (!r) { toast('读不到这次运行'); return; }

  const t = $('#trace');
  t.innerHTML = '';
  $('#stepCount').textContent = '0 步';

  // 从原始 trace 重放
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
