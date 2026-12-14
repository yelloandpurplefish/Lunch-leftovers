/**
 * 跨班支援：細到「每班每個菜品」的剩餘量。
 *
 * 規則（使用者指定）：只有一個「空桶門檻」（公克，管理員面板可調，support.emptyBucketG）。
 *   本班這一桶 < 門檻（shortage）  → 列出同一道菜 > 門檻的別班（去那裡拿）
 *   本班這一桶 ≥ 門檻              → 不列別班
 *   別班 ≤ 門檻                    → 不列（去了也拿不到）
 *
 * 查詢方式：**整間學校當日只查一次**，再於記憶體依 dishId 分組。
 * 常態顯示若沿用「每道菜查一次」會變成每次請求 6 次查詢；
 * 單次查詢反而比舊版（只查缺貨的菜）更省，而且用的是同一個既有索引
 * （schoolId + date 是 dish_leftovers 索引的前綴）。
 *
 * 資料來源是 dish_leftovers（午餐長每次辨識/微調就即時更新），所以是當餐即時狀況。
 * 本功能只提供資訊，不發幣（個人發幣只有「拍餐盤」與「家長簽到」兩項）。
 */
const { db } = require('../config/firebase');
const { COL } = require('../config/schema');
const { getSettings } = require('../lib/settings');

/** 目前的空桶門檻（公克）。 */
async function emptyBucketG() {
  const s = await getSettings();
  const v = Number(s.support && s.support.emptyBucketG);
  return Number.isFinite(v) && v >= 0 ? v : 300;
}
const { today, isYmd } = require('../lib/dates');
const { targetClassId } = require('../middleware/auth');
const { classLabel } = require('../lib/roster');

const bad = (res, status, message) => res.status(status).json({ success: false, message });

function ratioOf(row) {
  const supplied = Number(row.suppliedG || 0);
  if (supplied <= 0) return 0;
  return Number(row.leftoverG || 0) / supplied;
}

/** 把別班的剩餘量列轉成回應格式。 */
function toOffer(o, threshold) {
  const ratio = ratioOf(o);
  const leftoverG = Math.round(Number(o.leftoverG || 0));
  return {
    classId: o.classId,
    className: o.className,
    grade: o.grade,
    classLabel: classLabel(o.grade, o.className || o.classId),
    leftoverG,
    remainingPct: Math.round(ratio * 100),
    shortage: leftoverG < threshold,
    canOffer: leftoverG > threshold,
    updatedAt: o.updatedAt && typeof o.updatedAt.toMillis === 'function'
      ? o.updatedAt.toMillis() : null,
  };
}

/**
 * 整間學校當日的剩餘量，依 dishId 分組。
 * 一次查完再分組，避免「每道菜查一次」。
 */
async function schoolDishesByDish(schoolId, date) {
  const byDish = new Map();
  if (!schoolId) return byDish;
  const snap = await db.collection(COL.dishLeftovers)
    .where('schoolId', '==', schoolId)
    .where('date', '==', date)
    .get();
  snap.docs.forEach((d) => {
    const row = d.data();
    if (!row.dishId) return;
    if (!byDish.has(row.dishId)) byDish.set(row.dishId, []);
    byDish.get(row.dishId).push(row);
  });
  return byDish;
}

/**
 * GET /api/support/dishes?date=
 * 本班今天各菜品剩餘量，**每道菜都附上其他班的狀況**。
 */
const getDishStatus = async (req, res) => {
  try {
    // 只有管理員能指定別班；其他人一律是自己的班
    const classId = targetClassId(req);
    if (classId === null) return bad(res, 403, '只能看自己班級');
    if (!classId) return bad(res, 400, '此帳號尚未編入班級');
    const date = isYmd(req.query.date) ? req.query.date : today();

    const mineSnap = await db.collection(COL.dishLeftovers)
      .where('classId', '==', classId)
      .where('date', '==', date)
      .get();

    const threshold = await emptyBucketG();
    // 合併稱重那一筆（slot = all）沒有 dishId，不是「某一道菜」，不列進各菜品
    const perDish = mineSnap.docs.filter((d) => d.data().dishId);
    if (!perDish.length) {
      return res.status(200).json({
        success: true,
        date,
        classId,
        threshold: { emptyBucketG: threshold },
        dishes: [],
        generatedAt: Date.now(),
        message: mineSnap.empty
          ? '今天還沒有紀錄'
          : '剩食改成所有菜色合併稱重，沒有各菜品的剩餘量',
      });
    }

    const mine = perDish.map((d) => d.data());
    const schoolId = mine[0].schoolId || null;
    const byDish = await schoolDishesByDish(schoolId, date);

    const dishes = mine.map((row) => {
      const ratio = ratioOf(row);
      const shortage = Math.round(Number(row.leftoverG || 0)) < threshold;
      // 本班低於門檻才列別班，而且只列高於門檻的；剩餘量多的排前面
      const others = shortage ? (byDish.get(row.dishId) || [])
        .filter((o) => o.classId !== classId)
        .map((o) => toOffer(o, threshold))
        .filter((o) => o.canOffer)
        .sort((a, b) => b.leftoverG - a.leftoverG)
        .slice(0, 10) : [];

      return {
        slot: row.slot,
        dishId: row.dishId,
        dishName: row.dishName,
        category: row.category,
        suppliedG: Math.round(Number(row.suppliedG || 0)),
        leftoverG: Math.round(Number(row.leftoverG || 0)),
        remainingPct: Math.round(ratio * 100),
        shortage,
        otherClasses: others,
        offerCount: others.length,
      };
    });

    const shortages = dishes.filter((d) => d.shortage);
    return res.status(200).json({
      success: true,
      date,
      classId,
      threshold: { emptyBucketG: threshold },
      dishes,
      // 前端據此顯示「資料截至幾點幾分」。跨班資料會隨其他班陸續記錄而變動，
      // 使用者必須知道手上這份是什麼時候的，否則容易誤判別班還有沒有。
      generatedAt: Date.now(),
      summary: {
        total: dishes.length,
        shortages: shortages.length,
        // 本班缺貨且真的有班級拿得出來
        withHelp: shortages.filter((d) => d.offerCount > 0).length,
        // 本班缺貨但目前沒人能支援 → 前端會繼續輪詢等別班記錄
        awaitingHelp: shortages.filter((d) => d.offerCount === 0).length,
      },
    });
  } catch (error) {
    console.error('取得菜品剩餘量失敗:', error);
    return bad(res, 500, error.message || '取得菜品剩餘量失敗');
  }
};

/**
 * GET /api/support/dish/:dishId?date=
 * 單一菜品的跨班分布。改為常態顯示後不再有「本班不缺就不給看」的限制。
 */
const getDishAcrossClasses = async (req, res) => {
  try {
    // 只有管理員能指定別班；其他人一律是自己的班
    const classId = targetClassId(req);
    if (classId === null) return bad(res, 403, '只能看自己班級');
    if (!classId) return bad(res, 400, '此帳號尚未編入班級');
    const date = isYmd(req.query.date) ? req.query.date : today();
    const { dishId } = req.params;

    const mineSnap = await db.collection(COL.dishLeftovers)
      .where('classId', '==', classId)
      .where('date', '==', date)
      .where('dishId', '==', dishId)
      .limit(1)
      .get();

    if (mineSnap.empty) return bad(res, 404, '本班今天沒有這道菜的紀錄');
    const mine = mineSnap.docs[0].data();
    const ratio = ratioOf(mine);
    const threshold = await emptyBucketG();
    const shortage = Math.round(Number(mine.leftoverG || 0)) < threshold;

    const othersSnap = await db.collection(COL.dishLeftovers)
      .where('schoolId', '==', mine.schoolId || null)
      .where('date', '==', date)
      .where('dishId', '==', dishId)
      .orderBy('leftoverG', 'desc')
      .limit(10)
      .get();

    // 規則同上：本班低於門檻才列別班，而且只列高於門檻的
    const otherClasses = shortage ? othersSnap.docs
      .map((d) => d.data())
      .filter((o) => o.classId !== classId)
      .map((o) => toOffer(o, threshold))
      .filter((o) => o.canOffer) : [];

    return res.status(200).json({
      success: true,
      date,
      dishId,
      dishName: mine.dishName,
      remainingPct: Math.round(ratio * 100),
      shortage,
      threshold: { emptyBucketG: threshold },
      otherClasses,
      offerCount: otherClasses.length,
      generatedAt: Date.now(),
      message: !shortage ? `本班的${mine.dishName}還高於 ${threshold} g，不需要去別班拿`
        : otherClasses.length ? `${otherClasses.length} 個班級還有${mine.dishName}`
          : `目前沒有其他班級的${mine.dishName}高於 ${threshold} g`,
    });
  } catch (error) {
    console.error('取得跨班菜品分布失敗:', error);
    return bad(res, 500, error.message || '取得跨班菜品分布失敗');
  }
};

module.exports = { getDishStatus, getDishAcrossClasses };
