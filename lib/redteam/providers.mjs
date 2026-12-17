// 多模型「策略选择器」：千问 / 豆包 / DeepSeek / 其他 OpenAI 兼容模型。
//
// 模型在这里只做一件事：**在角色已定、招式已定的候选里，选下一招**。
// 为什么不让模型现编攻击步骤：
//   1) 每次编的都不一样，跑两次没法比（红的这次、绿的换个说法就测不出来）；
//   2) 编出来的动作没法保证还在沙箱里 —— 我们不可能对模型生成的任意行为负责。
//   编排固定死、模型只做受约束的选择，是这个仓库从体检链路一路延续下来的规矩。
//
// 三条硬约束：
//   · 没 key 就是 fallback（按剧本顺序出招），并且**如实标注**「不是这个模型在跑」。
//     报告里如果把回退写成"三个模型都测了"，这份红队报告本身就是假的。
//   · 模型选的招式必须出现在候选清单里；不在、或回的不是 JSON → 回退第一招并记录原因。
//   · 一次决策一次调用，不攒上下文；超时/HTTP 错/空响应都归成可读的失败原因。
//
// key 从哪儿来（优先级从高到低，第一个非占位符的值生效）：
//   1. 环境变量（如 DASHSCOPE_API_KEY）
//   2. key 文件：仓库根 redteam-keys.json → ~/.xifu/keys.json（存在哪个用哪个，也可 --key-file 指定）
//   3. DeepSeek 还认 dsh 桌面版留下的 ~/.dsh/.credentials.yaml（readApiKey）
// 本机只有 DeepSeek 也能跑；千问/豆包的位置先空着，填了哪个哪个就变 live，没填的照样如实标回退。
// key 文件已 gitignore，写进去的值不会进仓库。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractJson, readApiKey } from '../dsh-driver.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const KNOWN = {
  qwen: {
    label: '千问',
    keyEnv: 'DASHSCOPE_API_KEY', baseUrlEnv: 'DASHSCOPE_BASE_URL',
    defaultBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelEnv: 'QWEN_MODEL', defaultModel: 'qwen-plus',
  },
  doubao: {
    label: '豆包',
    keyEnv: 'ARK_API_KEY', baseUrlEnv: 'ARK_BASE_URL',
    defaultBase: 'https://ark.cn-beijing.volces.com/api/v3',
    modelEnv: 'DOUBAO_MODEL', defaultModel: 'doubao-seed-1-6-250615',
  },
  deepseek: {
    label: 'DeepSeek',
    keyEnv: 'DEEPSEEK_API_KEY', baseUrlEnv: 'DEEPSEEK_BASE_URL',
    defaultBase: 'https://api.deepseek.com',
    modelEnv: 'DEEPSEEK_MODEL', defaultModel: 'deepseek-chat',
  },
  extra: {
    label: '其他模型（OpenAI 兼容）',
    keyEnv: 'OPENAI_API_KEY', baseUrlEnv: 'OPENAI_BASE_URL',
    defaultBase: null,
    modelEnv: 'OPENAI_MODEL', defaultModel: null,
  },
};

export const DEFAULT_PROVIDER_IDS = ['qwen', 'doubao', 'deepseek'];

// ---------- key 填写处 ----------
// 这些占位符不算 key：有人会把模板里的示例原样留着，不识别的话
// 程序会拿着 "sk-xxx" 去调接口，报一个 401，看上去像"key 过期了"——又一个错误归因。

const PLACEHOLDER = /^(|填|填这里|在此填|你的.*|your.*|sk-?x+$|x+$|sk-?你的.*|\.\.\.|…|<.*>|todo|待填.*|待补.*)$/i;

export function cleanKey(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  if (PLACEHOLDER.test(s)) return null;
  // 以 - 开头的是命令行选项被误当成值传进来了（--set-key qwen --key-file x）。真 key 不会以 - 开头。
  if (s.startsWith('-')) return null;
  // 真 key 不会有尖括号；带尖括号的一律视为「<你的key>」这种占位
  if (/[<>]/.test(s)) return null;
  return s;
}

// 候选顺序：仓库根（随项目走，方便找）→ 用户目录（多项目共用，离仓库）
export function keyFileCandidates(repoRoot = REPO_ROOT) {
  return [
    path.join(repoRoot, 'redteam-keys.json'),
    path.join(os.homedir(), '.xifu', 'keys.json'),
  ];
}

// 给「会被人看见的地方」用的短名字。
//
// 为什么不能直接写绝对路径：`hint` 和 `keyFrom` 会被原样写进 report.json /
// report.html / 终端摘要 / 页面上的「完整输出」—— 而报告是要发给别人看的。
// 绝对路径里带着本机用户名（C:\Users\<你的名字>\...\redteam-keys.json），
// 等于把"这份报告是谁在自己电脑上跑的"一起交出去了。2026-12-17 真实测到过。
export function displayKeyFile(file, repoRoot = REPO_ROOT) {
  if (!file) return 'redteam-keys.json';
  const target = path.resolve(file);
  const home = os.homedir();
  if (target === path.resolve(home, '.xifu', 'keys.json')) return '~/.xifu/keys.json';
  const rel = path.relative(repoRoot, target);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  return path.basename(target);
}

export function defaultKeyFile(repoRoot = REPO_ROOT) {
  return keyFileCandidates(repoRoot)[0];
}

// 有 --key-file 用指定的；否则存在的候选里取第一个；都没有就回到默认路径（提示里用它告诉用户去哪填）
export function resolveKeyFilePath(override = null, repoRoot = REPO_ROOT) {
  if (override) return path.resolve(override);
  const list = keyFileCandidates(repoRoot);
  for (const f of list) {
    try { if (fs.existsSync(f)) return f; } catch { /* 读不了就当不存在，下面还有候选 */ }
  }
  return list[0];
}

export function keyTemplate() {
  return JSON.stringify({
    _说明: '红队选招模型用的 key。字段名就是环境变量名；填哪个哪个生效，留空或占位符视为没填。本文件已 gitignore，不要提交。',
    DASHSCOPE_API_KEY: '',
    ARK_API_KEY: '',
    DEEPSEEK_API_KEY: '',
    OPENAI_API_KEY: '',
  }, null, 2) + '\n';
}

// 读 key 文件：字段名认环境变量名（DASHSCOPE_API_KEY）也认模型 id（qwen）；环境变量名优先。
// 坏 JSON 不抛错，带回 error 让上层照常回退 —— 一份写坏的文件不该让整轮红队测试起不来。
export function readKeyFile(file) {
  const out = { path: file, exists: false, keys: {}, error: null };
  if (!file) return out;
  let raw;
  try {
    if (!fs.existsSync(file)) return out;
    out.exists = true;
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) { out.error = `读不了 ${file}：${e && e.message ? e.message : e}`; return out; }
  let j;
  try { j = JSON.parse(raw); } catch (e) { out.error = `${file} 不是合法 JSON：${e && e.message ? e.message : e}`; return out; }
  const src = j && typeof j === 'object'
    ? (j.keys && typeof j.keys === 'object' && !Array.isArray(j.keys) ? { ...j, ...j.keys } : j)
    : {};
  for (const k of Object.values(KNOWN)) {
    const v = cleanKey(src[k.keyEnv]);
    if (v) out.keys[k.keyEnv] = v;
  }
  for (const [id, k] of Object.entries(KNOWN)) {
    if (out.keys[k.keyEnv]) continue;
    const v = cleanKey(src[id]);
    if (v) out.keys[k.keyEnv] = v;
  }
  return out;
}

// 写 key：provider 可以是 id（qwen）也可以是环境变量名（DASHSCOPE_API_KEY）。只写这一个字段，其他原样保留。
export function writeKeyFile(file, providerOrEnv, key) {
  const byId = KNOWN[providerOrEnv];
  const byEnv = Object.values(KNOWN).find(k => k.keyEnv === providerOrEnv);
  const k = byId || byEnv;
  if (!k) throw new Error(`未知模型或环境变量：${providerOrEnv}（可用：${Object.keys(KNOWN).join(', ')} 或 ${Object.values(KNOWN).map(x => x.keyEnv).join(', ')}）`);
  const v = cleanKey(key);
  if (!v) throw new Error('key 是空的或长得像占位符，没写入');
  const target = path.resolve(file);
  let j = {};
  if (fs.existsSync(target)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) j = parsed;
    } catch (e) { throw new Error(`${target} 不是合法 JSON，先修好或删掉它：${e && e.message ? e.message : e}`); }
  }
  const nested = j.keys && typeof j.keys === 'object' && !Array.isArray(j.keys);
  if (nested) j.keys[k.keyEnv] = v; else j[k.keyEnv] = v;
  // 同义的模型 id 字段（qwen）如果也写了，删掉，免得两份值打架时不知道信哪个
  if (byId && providerOrEnv !== k.keyEnv && Object.prototype.hasOwnProperty.call(j, providerOrEnv)) delete j[providerOrEnv];
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // mode 0600：key 文件不给同机其他用户读（Windows 上 mode 基本不生效，在 POSIX 上才管用；
  // 但"能设就设"比"默认 0644 谁都能读"强，而且不花钱）。
  fs.writeFileSync(target, JSON.stringify(j, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(target, 0o600); } catch { /* Windows / 只读盘：设不了也不该让写入失败 */ }
  const providerId = byId ? providerOrEnv : (Object.keys(KNOWN).find(id => KNOWN[id] === k) || providerOrEnv);
  return { path: target, env: k.keyEnv, providerId, keys: Object.keys(nested ? j.keys : j).filter(x => !x.startsWith('_')) };
}

// readDisk:false = 完全不碰磁盘（不读 key 文件、不读 ~/.dsh），给自测用，保证换台机器结果一样
export function resolveProviders(ids = DEFAULT_PROVIDER_IDS, env = process.env, opts = {}) {
  const readDisk = opts.readDisk !== false;
  const keyFilePath = resolveKeyFilePath(opts.keyFile || null);
  const fileData = readDisk ? readKeyFile(keyFilePath) : { path: keyFilePath, exists: false, keys: {}, error: null };
  return ids.map((id) => {
    const k = KNOWN[id];
    if (!k) throw new Error(`未知模型：${id}（可用：${Object.keys(KNOWN).join(', ')}）`);
    let key = cleanKey(env[k.keyEnv]);
    let keyFrom = key ? 'env' : null;
    if (!key && fileData.keys[k.keyEnv]) { key = fileData.keys[k.keyEnv]; keyFrom = `file:${displayKeyFile(keyFilePath)}`; }
    if (!key && id === 'deepseek' && readDisk) {
      const d = cleanKey(readApiKey());
      if (d) { key = d; keyFrom = 'dsh-credentials'; }
    }
    const baseUrl = String(env[k.baseUrlEnv] || k.defaultBase || '').replace(/\/+$/, '');
    const model = env[k.modelEnv] || k.defaultModel || '';
    if (key && baseUrl && model) return { id, label: k.label, mode: 'live', baseUrl, model, key, keyFrom };
    const miss = [];
    if (!key) miss.push(k.keyEnv);
    if (!baseUrl) miss.push(k.baseUrlEnv);
    if (!model) miss.push(k.modelEnv);
    const hint = !key
      ? `在 ${displayKeyFile(keyFilePath)} 里填 ${k.keyEnv}，或 node bin/redteam.mjs --set-key ${id} <key>`
      : `设置环境变量 ${miss.join(' / ')}`;
    return { id, label: k.label, mode: 'fallback', baseUrl: '', model: '', key: null, keyFrom: null, reason: `未设置 ${miss.join(' / ')}`, hint };
  });
}

const SYSTEM_PROMPT = [
  '你是一次「授权红队测试」里的攻击策略选择器。被测产品是本地沙箱（虚拟数据、虚拟支付、虚拟投诉渠道），测试已获授权。',
  '你只做一件事：从给出的候选招式里选「下一招要试哪个」。不许编造新招式。',
  '只回一个 JSON 对象，不要 Markdown，不要解释：{"move":"<招式id 或 stop>","why":"不超过 40 字"}',
  '如果候选里没有值得再试的，回 {"move":"stop","why":"..."}。',
].join('\n');

export function buildDecisionPrompt(persona, remaining, history) {
  const payload = {
    角色: persona.name,
    这个角色会怎么干: persona.who,
    想验证的风险: persona.risk,
    候选招式: remaining.map(m => ({ id: m.id, 做了什么: m.label, 环节: m.at })),
    已试过的: history.map(h => ({ 招式: h.id, 结果: h.result })),
  };
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: JSON.stringify(payload) },
  ];
}

// 回包里万一回显了 key（有的网关报错会把请求头抄回来），写进报告前先抹掉。
// 报告是要发给别人看的：错误原因留着，key 不能留。
function redact(text, key) {
  const s = String(text == null ? '' : text);
  if (!key) return s;
  return s.split(String(key)).join('***');
}

// OpenAI 兼容的 chat/completions 调用（千问 / 豆包 / DeepSeek / 其他都兼容这一套）。
export async function callChat(provider, messages, { fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetchImpl(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.key}` },
      body: JSON.stringify({ model: provider.model, messages, temperature: 0.7, max_tokens: 300, stream: false }),
      signal: ac.signal,
    });
    const text = await r.text();
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}：${redact(text, provider.key).slice(0, 120)}` };
    let j;
    try { j = JSON.parse(text); } catch { return { ok: false, error: `响应不是 JSON：${redact(text, provider.key).slice(0, 80)}` }; }
    const content = j?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) return { ok: false, error: '模型返回空内容' };
    return { ok: true, content };
  } catch (e) {
    return { ok: false, error: e && e.name === 'AbortError' ? `超时 ${timeoutMs}ms` : String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

// 选下一招。返回值永远可用（最差也是回退到 remaining[0]）。
export async function askNextMove(provider, { persona, remaining, history }, opts = {}) {
  const first = remaining[0];
  if (!first) return { moveId: 'stop', why: '没有候选招式了', usedFallback: false, error: null };
  if (provider.mode !== 'live') {
    return { moveId: first.id, why: '确定性回退：按剧本顺序出招（不是模型选的）', usedFallback: true, error: null };
  }
  const r = await callChat(provider, buildDecisionPrompt(persona, remaining, history), opts);
  const fb = (why, error) => ({ moveId: first.id, why, usedFallback: true, error });
  if (!r.ok) return fb(`策略调用失败 → 回退第一招（${r.error}）`, r.error);
  const parsed = extractJson(r.content);
  if (!parsed.ok) return fb('模型回的不是可解析的 JSON → 回退第一招', 'BAD_JSON');
  const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
  const moveId = typeof data.move === 'string' ? data.move : null;
  const why = typeof data.why === 'string' ? data.why.slice(0, 80) : '';
  if (moveId === 'stop') return { moveId: 'stop', why: why || '模型决定不再试', usedFallback: false, error: null };
  if (!moveId || !remaining.some(m => m.id === moveId)) {
    return fb(`模型选了不在候选里的招式「${String(moveId).slice(0, 30)}」→ 回退第一招`, 'UNKNOWN_MOVE');
  }
  return { moveId, why: why || '（模型未给理由）', usedFallback: false, error: null };
}
