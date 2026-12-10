// 两层防护：入参强校验 + 出参可信度校验
//
// 规矩只有一条：**校验不过的东西，绝不往下游喂。**
// 之前"能调通接口就完事"，返回空值/乱码/超时报错原样给模型 —— 错误层层放大，
// 到最后一步模型已经在拿一坨脏数据编答案了，而你以为它在"推理"。

// ---------- 第一层：入参 ----------
// 三种结果：
//   ok       → 放行
//   reject   → 参数本身不合法，重试也没用，直接兜底（不要 retry，会白烧 token）
//   retry    → 参数可能是暂时的（路径刚写、文件刚存），允许重试一次
//
// 区分 reject 和 retry 很关键：参数错却去重试，是最常见的 token 浪费。

const TYPES = {
  string: v => typeof v === 'string',
  number: v => typeof v === 'number' && Number.isFinite(v),
  integer: v => Number.isInteger(v),
  boolean: v => typeof v === 'boolean',
  array: v => Array.isArray(v),
  object: v => v !== null && typeof v === 'object' && !Array.isArray(v),
};

export function validateArgs(schema, args) {
  const errors = [];
  if (!TYPES.object(args)) {
    return { ok: false, kind: 'reject', code: 'ARGS_NOT_OBJECT', detail: `入参不是对象：${typeof args}` };
  }

  for (const [key, spec] of Object.entries(schema.properties || {})) {
    const v = args[key];
    const required = (schema.required || []).includes(key);

    if (v === undefined || v === null) {
      if (required) errors.push({ code: 'MISSING', field: key, detail: `必填参数 ${key} 缺失` });
      continue;
    }

    const want = spec.type;
    if (want && TYPES[want] && !TYPES[want](v)) {
      errors.push({ code: 'TYPE', field: key, detail: `${key} 应为 ${want}，实际 ${typeof v}` });
      continue;
    }

    if (spec.enum && !spec.enum.includes(v)) {
      errors.push({ code: 'ENUM', field: key, detail: `${key} 只能取 ${spec.enum.join('/')}，实际 ${v}` });
    }
    if (want === 'string') {
      if (spec.minLength != null && v.length < spec.minLength) {
        errors.push({ code: 'TOO_SHORT', field: key, detail: `${key} 长度 ${v.length} < ${spec.minLength}` });
      }
      if (spec.pattern && !new RegExp(spec.pattern).test(v)) {
        errors.push({ code: 'PATTERN', field: key, detail: `${key} 不匹配 ${spec.pattern}：${v.slice(0, 60)}` });
      }
    }
    if (want === 'array') {
      if (spec.minItems != null && v.length < spec.minItems) {
        errors.push({ code: 'TOO_FEW', field: key, detail: `${key} 至少 ${spec.minItems} 项，实际 ${v.length}` });
      }
      // 数组元素也要查。schema 里写了 items.type 却不校验，等于声明了不管。
      // 实测：模型返回 {"domains":[null]} —— 类型确实是 array，第一层放行，
      // 然后在语义校验里 TypeError 崩掉整个运行，trace 连 final 都没有。
      // 声明和校验必须是一回事，否则"两层防护"只在纸面上成立。
      if (spec.items && spec.items.type && TYPES[spec.items.type]) {
        const bad = v.findIndex(x => !TYPES[spec.items.type](x));
        if (bad >= 0) {
          const got = v[bad] === null ? 'null' : Array.isArray(v[bad]) ? 'array' : typeof v[bad];
          errors.push({ code: 'ITEM_TYPE', field: `${key}[${bad}]`, detail: `${key}[${bad}] 应为 ${spec.items.type}，实际 ${got}` });
        }
      }
    }
  }

  // 多传的参数不算错，但要记下来 —— 常常是模型自己编了一个字段名
  const extra = Object.keys(args).filter(k => !(schema.properties || {})[k]);
  if (extra.length) {
    return {
      ok: errors.length === 0,
      kind: errors.length ? 'reject' : 'ok',
      code: errors[0]?.code || 'EXTRA_FIELDS',
      errors,
      warning: `多传了未声明字段：${extra.join(', ')}（可能是模型自己编的）`,
    };
  }

  if (errors.length) return { ok: false, kind: 'reject', code: errors[0].code, errors };
  return { ok: true, kind: 'ok' };
}

// ---------- 第二层：出参可信度 ----------
// 这里查的不是"格式对不对"，是"这个结果值不值得让模型看见"。
// 五种不可信，每种都要能归因到一个明确的下一步动作：
//   empty        空结果 —— 可能是数据脏，也可能是查询条件错。喂给模型它就会编
//   malformed    结构不对 —— 工具自己坏了
//   suspicious   数值/分布异常 —— 最危险的一类，因为看起来是正常数据
//   timeout      超时 —— 拿到的可能是半截
//   stale        数据太旧 —— 结论可能早就过期

export function validateResult(tool, result, spec = {}) {
  if (result == null) {
    return verdict('malformed', 'RESULT_NULL', '工具返回 null —— 工具本身可能坏了');
  }

  if (result.error) {
    const code = String(result.code || '');
    // 先把"其实是参数错"的那几类捞出来，不要让它们混进"工具坏"。
    // 判据很简单：换一组合法参数就能成功 → 参数错；换什么参数都失败 → 工具坏。
    //
    // 注意 code 可能来自三层：工具自己给的、Node 的 errno、编排接住异常时透传的 e.code。
    // 原先只比 code，于是"路径给了目录"抛出来的 EISDIR 根本没被认出来 ——
    // 因为抛出时只带了 message 没带 code，最后归成 TOOL_ERROR，
    // 报告上写"工具执行报错"，读的人就去修工具了，而工具本身没毛病。
    const ARG_LIKE = ['RULE_NOT_FOUND', 'ENOENT', 'ENOTDIR', 'PATH_NOT_FOUND', 'INVALID_ARG', 'EISDIR', 'NOT_A_FILE'];
    if (ARG_LIKE.includes(code)) {
      return verdict('reject', code, `参数不合法：${String(result.error).slice(0, 160)}`, {
        hint: result.hint,
      });
    }
    if (code === 'ETIMEDOUT' || /timeout/i.test(result.error)) {
      return verdict('timeout', 'TIMEOUT', `调用超时：${String(result.error).slice(0, 120)}`);
    }
    return verdict('malformed', 'TOOL_ERROR', `工具报错：${String(result.error).slice(0, 120)}`);
  }

  const data = result.data !== undefined ? result.data : result;

  // 1) 空
  const empty = (Array.isArray(data) && data.length === 0)
    || (TYPES.object(data) && Object.keys(data).length === 0)
    || data === '';
  if (empty) {
    // 「0 条」不等于「查不到」。这两件事必须分开归，否则干净代码永远被判成不能上。
    //   静态扫描 0 条 = 这条规则跑完了，没发现问题 —— 这是结论，不是故障。
    //   查库空结果   = 不知道是条件错还是真没有 —— 这才叫不可信。
    //
    // 判据不看"是不是空"，看"工具能不能自证它真的执行了"：
    // 只有工具明确回了 meta.executed === true，才承认这个空是结论。
    // 光凭 data:[] 一律不放行 —— 否则工具崩了、规则没加载、路径为空，
    // 都会伪装成"这块没问题"，那是最坏的一种假阴性。
    if (spec.allowEmpty && result && result.meta && result.meta.executed === true) {
      return { ok: true, kind: 'ok', count: 0, clean: true };
    }
    return verdict('empty', 'EMPTY', '结果为空。空结果喂给模型，它一定会编一个出来', {
      hint: '要么查询条件错（参数问题），要么库里真没有（数据问题）—— 不要让模型猜是哪一种',
    });
  }

  // 2) 结构：工具承诺了形状却没给，这是工具坏了，不是数据可疑。
  //    两者修法相反 —— 一个去修工具，一个去查数据源。所以必须分开归。
  const structIssues = [];
  if (spec.expectShape === 'array' && !Array.isArray(data)) {
    structIssues.push({ code: 'SHAPE', detail: `期望数组，实际 ${Array.isArray(data) ? 'array' : typeof data}` });
  }
  if (spec.requiredFields && TYPES.object(data)) {
    const missing = spec.requiredFields.filter(f => data[f] === undefined);
    if (missing.length) structIssues.push({ code: 'FIELDS', detail: `缺字段：${missing.join(',')}` });
  }
  if (structIssues.length) {
    return verdict('malformed', structIssues[0].code, structIssues[0].detail, { issues: structIssues });
  }

  // 3) 可疑数值（看的是分布，不是单值）
  const issues = [];
  if (Array.isArray(data) && data.length >= 5) {
    const ratios = data.map(x => Number(x?.score ?? x?.confidence ?? NaN)).filter(Number.isFinite);
    if (ratios.length >= 5) {
      const allSame = new Set(ratios.map(r => r.toFixed(4))).size === 1;
      if (allSame) issues.push({ code: 'FLAT_DISTRIBUTION', detail: `所有 score 完全相同（${ratios[0]}）—— 打分逻辑可能没生效` });
      if (ratios.every(r => r > 1.5)) issues.push({ code: 'OUT_OF_RANGE', detail: 'score 全部 > 1.5，量纲可能不对' });
    }
  }

  // 4) 陈旧
  if (spec.maxAgeMs && TYPES.object(result) && result.fetchedAt) {
    const age = Date.now() - new Date(result.fetchedAt).getTime();
    if (age > spec.maxAgeMs) {
      issues.push({ code: 'STALE', detail: `数据已 ${Math.round(age / 60000)} 分钟未更新` });
    }
  }

  if (issues.length) {
    const first = issues[0];
    return verdict('suspicious', first.code, first.detail, { issues });
  }

  return { ok: true, kind: 'ok', count: Array.isArray(data) ? data.length : 1 };
}

function verdict(kind, code, detail, extra = {}) {
  return { ok: false, kind, code, detail, ...extra };
}

// ---------- 编排层怎么用这两种判定 ----------
// 这是"错误不往下走"的实际执行点。注意不同 kind 的动作是**不同**的：
export function decideAfterGuard(g) {
  if (g.ok) return 'proceed';
  switch (g.kind) {
    case 'reject': return 'fallback';      // 参数错，重试无意义 → 直接兜底
    case 'empty': return 'fallback';        // 空结果 → 给"没找到"的合规话术，不交给模型编
    case 'malformed': return 'retry_once';  // 工具坏了 → 重试一次，还坏就报错
    case 'timeout': return 'retry_once';
    case 'suspicious': return 'fallback';   // 看着像数据但是脏 → 这个最危险，不许用
    case 'stale': return 'proceed_with_flag'; // 可以用，但结论里必须标"数据可能过期"
    default: return 'fallback';
  }
}
