// 自测样例 B：全部写对。工具在这份文件上的输出必须是 0 处。
// 这是控假阳性的对照组 —— 一个"什么都报"的扫描器没有价值。
// 覆盖的形态都是最容易误报的：正则、布尔、兜底 catch、有 TTL 的缓存、有校验的调用。

function F() { /* 占位，模拟项目里的留痕工具 */ }
F.note = function (tag, e) { void tag; void e; };

// 1) 正则用法正确：正则本体调 .test，布尔结果只做 === 比较
const RE_SALE = /满\d+减/;

function resolveSaleAnswer(q) {
  const isSale7 = RE_SALE.test(q);          // 布尔
  try {
    if (isSale7 === true) return '活动专区';
    return '普通报价';
  } catch (e277) {
    F.note('resolveSale:L' + 9, e277);       // 用了异常变量 → 不算静默
    return null;
  }
}

// 2) catch 里留痕，且引用了异常
function pickPrice(row) {
  try {
    return row.price;
  } catch (e301) {
    F.note('pickPrice', e301);
    return 0;
  }
}

// 3) 缓存有 TTL 与上限
const _dispPriceCache = new Map();
const PRICE_TTL = 30 * 60 * 1000;

function setDispPrice(id, v) {
  if (_dispPriceCache.size > 5000) _dispPriceCache.clear();
  _dispPriceCache.set(id, { v, at: Date.now() });
}

function getDispPrice(id) {
  const hit = _dispPriceCache.get(id);
  if (!hit) return null;
  if (Date.now() - hit.at > PRICE_TTL) { _dispPriceCache.delete(id); return null; }
  return hit.v;
}

// 4) 外部调用后先归一，再判断
async function countSku(db) {
  const r = await db.query('select sku from product');
  const rows = r || [];
  if (!rows.length) return 0;
  return rows[0].sku;
}

// 5) 同名变量在不同作用域里是不同类型 —— 工具必须整体跳过，不能硬判
function scopeA() {
  const flag = /x/.test('x');       // 布尔
  return flag;
}
function scopeB() {
  const flag = [1, 2, 3];          // 数组（同名不同类型 → 不判）
  return flag.map(n => n * 2);
}

// 6) 字符串数组混用正常
const names = ['a', 'b'];
function joinNames() {
  return names.filter(Boolean).map(s => s.trim()).join(',');
}

export { resolveSaleAnswer, pickPrice, setDispPrice, getDispPrice, countSku, scopeA, scopeB, joinNames };
