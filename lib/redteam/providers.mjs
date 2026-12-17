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

import { extractJson, readApiKey } from '../dsh-driver.mjs';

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

export function resolveProviders(ids = DEFAULT_PROVIDER_IDS, env = process.env, opts = {}) {
  const readDisk = opts.readDisk !== false;
  return ids.map((id) => {
    const k = KNOWN[id];
    if (!k) throw new Error(`未知模型：${id}（可用：${Object.keys(KNOWN).join(', ')}）`);
    const key = env[k.keyEnv] || (id === 'deepseek' && readDisk ? readApiKey() : null);
    const baseUrl = String(env[k.baseUrlEnv] || k.defaultBase || '').replace(/\/+$/, '');
    const model = env[k.modelEnv] || k.defaultModel || '';
    if (key && baseUrl && model) return { id, label: k.label, mode: 'live', baseUrl, model, key };
    const miss = [];
    if (!key) miss.push(k.keyEnv);
    if (!baseUrl) miss.push(k.baseUrlEnv);
    if (!model) miss.push(k.modelEnv);
    return { id, label: k.label, mode: 'fallback', baseUrl: '', model: '', key: null, reason: `未设置 ${miss.join(' / ')}` };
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
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}：${text.slice(0, 120)}` };
    let j;
    try { j = JSON.parse(text); } catch { return { ok: false, error: `响应不是 JSON：${text.slice(0, 80)}` }; }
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
