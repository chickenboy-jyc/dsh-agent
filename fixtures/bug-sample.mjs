// 自测样例 A：故意写错。
// 每处都对应线上真实踩过的形态，工具必须逐条报出来，且严重度不能降级。
// 这份文件跑出来的结果写进 README，作为"工具准不准"的凭据。

// ---------- 1. 类型误用（就是线上那个 `_isSale7.test is not a function`）----------
function resolveSaleAnswer(q) {
  const _isSale7 = /满\d+减/.test(q);      // 这是个布尔
  try {
    if (_isSale7.test(q)) {                // 布尔没有 .test，必抛 TypeError
      return '活动专区';
    }
    return '普通报价';
  } catch (e277) {
    return null;                           // 异常被吞，后面三条分支永远不执行
  }
}

// ---------- 2. 空 catch：失败完全不留痕 ----------
function loadCatalogLoose(db) {
  try {
    return db.get('select * from catalog');
  } catch (e) {
    // 读不到就算了
  }
  return null;
}

// ---------- 3. catch 里 return：判断链从中间断掉 ----------
function pickPrice(row) {
  try {
    return row.price;
  } catch (e301) {
    return 0;                              // 出错就当 0 元，客户看到 0
  }
}

// ---------- 4. 模块级缓存，永不刷新 ----------
const _dispPriceCache = new Map();         // 无 delete / clear / size 上限

function setDispPrice(id, v) {
  _dispPriceCache.set(id, v);
}

// ---------- 5. 外部调用后不看结果 ----------
async function countSku(db) {
  const rows = await db.query('select sku from product');
  return rows[0].sku;
}

// ---------- 6. 巨型函数：无法验证 ----------
function _specDirectAnswer(ctx) {
  if (ctx.a) { return 1; }
  if (ctx.b) { return 2; }
  if (ctx.c) { return 3; }
  if (ctx.d) { return 4; }
  if (ctx.e) { return 5; }
  if (ctx.f) { return 6; }
  if (ctx.g) { return 7; }
  if (ctx.h) { return 8; }
  if (ctx.i) { return 9; }
  if (ctx.j) { return 10; }
  if (ctx.k) { return 11; }
  if (ctx.l) { return 12; }
  if (ctx.m) { return 13; }
  if (ctx.n) { return 14; }
  if (ctx.o) { return 15; }
  if (ctx.p) { return 16; }
  if (ctx.q) {
    if (ctx.r) {
      if (ctx.s) {
        if (ctx.t) {
          if (ctx.u) {
            if (ctx.v) {
              if (ctx.w) {
                if (ctx.x) {
                  if (ctx.y) {
                    if (ctx.z) {
                      return 17;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  return 0;
}

export { resolveSaleAnswer, loadCatalogLoose, pickPrice, setDispPrice, countSku, _specDirectAnswer };
