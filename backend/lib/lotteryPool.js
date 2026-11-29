/**
 * 抽獎獎池（管理員在面板管理，存在 lottery_prizes，一個獎品一筆）。
 *
 * 每個獎品：
 *   name    獎品名稱（顯示給學生）
 *   tier    grand 大獎／rare 稀有獎／small 小獎 —— 只決定顯示與特效，大獎會上全站公告
 *   weight  權重（正整數）：中這個獎的機率＝自己的權重 ÷ 目前抽得到的獎品權重總和
 *   stock   庫存：null＝不限；整數會在中獎時扣 1，扣到 0 就不會再被抽到
 *   active  停用的不會被抽到（不必刪掉，之後還能再開）
 *
 * 獎池裡沒有任何抽得到的獎品時，抽獎直接擋下（503），不會讓學生白白扣幣。
 * 抽獎在 transaction 裡讀獎池、抽、扣庫存：最後一件只會被一個人抽到。
 */
const crypto = require('crypto');
const { db } = require('../config/firebase');
const { COL } = require('../config/schema');

const TIERS = { grand: '大獎', rare: '稀有獎', small: '小獎' };
const NAME_MAX = 30;
const WEIGHT_MAX = 100000;
const STOCK_MAX = 100000;

const fail = (status, message) => Object.assign(new Error(message), { status });
const poolRef = () => db.collection(COL.lotteryPrizes);

/** 抽得到嗎：啟用、權重大於 0、還有庫存（或不限）。 */
const available = (p) => p.active !== false && Number(p.weight) > 0 && (p.stock === null || p.stock === undefined || Number(p.stock) > 0);

/**
 * 驗證面板送來的獎品欄位。partial＝更新時只驗有送的欄位。
 * @returns {object} 要寫進資料庫的欄位
 */
function validatePrize(input, { partial = false } = {}) {
  const b = input || {};
  const out = {};
  if (!partial || b.name !== undefined) {
    const name = String(b.name == null ? '' : b.name).replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!name) throw fail(400, '請填寫獎品名稱');
    if (name.length > NAME_MAX) throw fail(400, `獎品名稱最多 ${NAME_MAX} 字`);
    out.name = name;
  }
  if (!partial || b.tier !== undefined) {
    if (!TIERS[b.tier]) throw fail(400, '等級需為大獎、稀有獎或小獎');
    out.tier = b.tier;
  }
  if (!partial || b.weight !== undefined) {
    const w = Number(b.weight);
    if (!Number.isSafeInteger(w) || w < 1 || w > WEIGHT_MAX) throw fail(400, `權重需為 1–${WEIGHT_MAX} 的整數`);
    out.weight = w;
  }
  if (!partial || b.stock !== undefined) {
    if (b.stock === null || b.stock === '' || b.stock === undefined) {
      out.stock = null;
    } else {
      const s = Number(b.stock);
      if (!Number.isSafeInteger(s) || s < 0 || s > STOCK_MAX) throw fail(400, `庫存需為 0–${STOCK_MAX} 的整數（留空＝不限）`);
      out.stock = s;
    }
  }
  if (!partial || b.active !== undefined) out.active = b.active !== false;
  return out;
}

/** 依權重抽一個（密碼學亂數）。prizes 必須都是抽得到的。 */
function drawFrom(prizes) {
  const total = prizes.reduce((a, p) => a + Number(p.weight), 0);
  if (total <= 0) return null;
  let roll = crypto.randomInt(0, total);
  for (const p of prizes) {
    roll -= Number(p.weight);
    if (roll < 0) return p;
  }
  return prizes[prizes.length - 1];
}

/** 每個獎品現在的中獎機率（%，抽不到的是 0），給面板顯示。 */
function withChance(prizes) {
  const total = prizes.filter(available).reduce((a, p) => a + Number(p.weight), 0);
  return prizes.map((p) => ({
    ...p,
    tierLabel: TIERS[p.tier] || p.tier,
    available: available(p),
    chancePct: available(p) && total > 0 ? Math.round((Number(p.weight) / total) * 10000) / 100 : 0,
  }));
}

/** 整個獎池（管理員面板用）。 */
async function listPrizes() {
  const snap = await poolRef().get();
  const order = { grand: 0, rare: 1, small: 2 };
  const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (order[a.tier] ?? 9) - (order[b.tier] ?? 9) || String(a.name).localeCompare(String(b.name), 'zh-Hant'));
  return withChance(rows);
}

/** 現在有沒有抽得到的獎品（商品清單告訴前端要不要停用抽獎鈕）。 */
async function hasAvailable() {
  const snap = await poolRef().where('active', '==', true).get();
  return snap.docs.some((d) => available(d.data()));
}

module.exports = {
  TIERS, NAME_MAX,
  available, validatePrize, drawFrom, withChance, listPrizes, hasAvailable, poolRef,
};
