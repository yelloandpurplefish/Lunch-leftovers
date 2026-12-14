/**
 * 幸運抽獎。
 *
 * 獎品來自獎池（lottery_prizes，管理員在面板管理，見 lib/lotteryPool.js）：
 * 依權重抽、扣庫存、扣幣、寫抽獎紀錄（待領取）、大獎上全站公告，全部在同一個 transaction。
 * 獎池裡沒有抽得到的獎品時直接擋下，不扣幣。
 */
const { db, admin } = require('../config/firebase');
const { COL, COIN_HOLDER_ROLES } = require('../config/schema');
const { applyInTx } = require('../lib/coins');
const { maskName } = require('../lib/roster');
const pool = require('../lib/lotteryPool');
const { getLotteryState, lotteryClosedReason } = require('../lib/shop');

const fail = (status, message) => Object.assign(new Error(message), { status });
/** 前端每按一次產生的請求編號（冪等鍵）。 */
const REQUEST_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** 每抽一次的 ESG 幣。前端的「需要 40 ESG 幣」說明與這裡一致。 */
const LOTTERY_COST = 40;

// 進行抽獎（當成真的金流處理）
//  · 讀獎池、抽、扣庫存、扣幣、抽獎紀錄、大獎公告在同一個 transaction：
//    不會扣了幣卻沒有紀錄，最後一件獎品也只會被一個人抽到
//  · 帶 requestId 時，同一個編號只會抽一次（網路重送、連點不會重複扣幣，回傳第一次的結果）
//  · 抽獎用密碼學等級的亂數（lib/lotteryPool.js 的 drawFrom）
const spinLottery = async (req, res) => {
  try {
    const userId = req.user.uid;
    const requestId = req.body && req.body.requestId != null ? String(req.body.requestId) : null;
    if (requestId !== null && !REQUEST_RE.test(requestId)) {
      return res.status(400).json({ success: false, message: '請求編號格式不正確' });
    }
    const now = admin.firestore.FieldValue.serverTimestamp();
    const userRef = db.collection(COL.users).doc(userId);
    const recordRef = requestId
      ? db.collection(COL.lotteryRecords).doc(`${userId}_${requestId}`)
      : db.collection(COL.lotteryRecords).doc();

    let result;
    try {
      result = await db.runTransaction(async (tx) => {
        const [userSnap, prevSnap, poolSnap] = await Promise.all([
          tx.get(userRef),
          requestId ? tx.get(recordRef) : Promise.resolve(null),
          tx.get(pool.poolRef()),
        ]);
        if (!userSnap.exists) throw fail(404, '使用者不存在');
        const user = userSnap.data();
        if (prevSnap && prevSnap.exists) {
          const p = prevSnap.data();
          return {
            replay: true,
            prize: { id: p.prizeId || null, type: p.prizeType, name: p.prizeName },
            balanceAfter: Number(user.esgCoin || 0),
          };
        }
        if (!COIN_HOLDER_ROLES.includes(user.role)) throw fail(403, '此身份沒有抽獎功能');
        const choices = poolSnap.docs.map((d) => ({ id: d.id, ref: d.ref, ...d.data() })).filter(pool.available);
        const won = pool.drawFrom(choices);
        if (!won) throw fail(503, '獎池目前是空的，暫停抽獎');
        const spent = applyInTx(tx, {
          userRef, user, delta: -LOTTERY_COST, reason: '幸運抽獎', refType: 'lottery', refId: recordRef.id,
        });
        if (won.stock !== null && won.stock !== undefined) tx.update(won.ref, { stock: Number(won.stock) - 1 });
        tx.set(recordRef, {
          userId,
          cost: LOTTERY_COST,
          prizeId: won.id,
          prizeType: won.tier,
          prizeName: won.name,
          requestId: requestId || null,
          drawnAt: now,
          isGrandPrize: won.tier === 'grand',
          // 獎品是實體物品：先記待領取，管理員發給學生後標記「已發放」
          status: 'pending',
        });
        if (won.tier === 'grand') {
          tx.set(db.collection('lottery_announcements').doc('latest'), {
            userId,
            displayName: req.user.displayName || '匿名使用者',
            prizeName: won.name,
            createdAt: now,
          });
        }
        return { replay: false, prize: { id: won.id, type: won.tier, name: won.name }, balanceAfter: Number(user.esgCoin || 0) + spent };
      });
    } catch (err) {
      // 4xx 與「獎池空了」照實說；其他（交易衝突重試到上限等）整筆交易沒有成立，不會扣幣
      if (err.status && err.status !== 500) {
        return res.status(err.status).json({ success: false, message: err.message, required: LOTTERY_COST, ...(err.status === 503 ? { poolEmpty: true } : {}) });
      }
      console.error('抽獎交易失敗:', err.message);
      return res.status(503).json({ success: false, message: '系統忙碌，這次沒有扣幣，請再試一次' });
    }

    res.status(200).json({
      success: true,
      replay: result.replay,
      prize: {
        // 輪盤停在哪一格：前端用這個 id 找到那個獎品的扇形
        id: result.prize.id,
        type: result.prize.type,
        typeLabel: pool.TIERS[result.prize.type] || '',
        name: result.prize.name,
        isGrandPrize: result.prize.type === 'grand',
      },
      remainingCoin: result.balanceAfter,
    });
  } catch (error) {
    console.error('抽獎失敗:', error);
    res.status(500).json({
      success: false,
      message: '抽獎失敗'
    });
  }
};

/**
 * GET /api/lottery/pool — 輪盤上的獎品（所有登入的人都能看，學生才抽得到）。
 * 只列現在抽得到的獎品：名稱、等級、中獎機率、剩幾個、是不是家長分享的。
 * 權重與內部欄位不送出去；機率就是權重 ÷ 抽得到的獎品權重總和，跟真正抽獎用的同一套（lib/lotteryPool.js）。
 */
const getLotteryPool = async (req, res) => {
  try {
    const [prizes, state] = await Promise.all([pool.listPrizes(), getLotteryState()]);
    const order = { grand: 0, rare: 1, small: 2 };
    const list = prizes.filter((p) => p.available)
      .sort((a, b) => (order[a.tier] ?? 9) - (order[b.tier] ?? 9) || String(a.name).localeCompare(String(b.name), 'zh-Hant'))
      .map((p) => ({
        id: p.id,
        name: p.name,
        tier: p.tier,
        tierLabel: p.tierLabel,
        chancePct: p.chancePct,
        stock: p.stock === null || p.stock === undefined ? null : Number(p.stock),
        donated: p.source === 'donation',
      }));
    const open = state.enabled && list.length > 0;
    return res.status(200).json({
      success: true,
      enabled: open,
      closedReason: open ? null : (!state.enabled ? lotteryClosedReason(state) : '獎池補貨中，暫停抽獎'),
      cost: LOTTERY_COST,
      prizes: list,
    });
  } catch (error) {
    console.error('取得獎池失敗:', error);
    return res.status(500).json({ success: false, message: '取得獎池失敗' });
  }
};

// 獲取抽獎歷史
const getLotteryHistory = async (req, res) => {
  try {
    const userId = req.user.uid;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);

    const historyQuery = await db.collection('lottery_records')
      .where('userId', '==', userId)
      .get();

    const history = historyQuery.docs
      .map(doc => {
        const data = doc.data();
        return {
          prizeName: data.prizeName,
          prizeType: data.prizeType,
          prizeValue: data.prizeValue ?? null,
          drawnAt: data.drawnAt ? data.drawnAt.toDate().toISOString() : null
        };
      })
      .sort((a, b) => new Date(b.drawnAt || 0) - new Date(a.drawnAt || 0))
      .slice(0, limit);

    res.status(200).json({
      success: true,
      history
    });
  } catch (error) {
    console.error('獲取抽獎歷史失敗:', error);
    res.status(500).json({
      success: false,
      message: error.message || '獲取抽獎歷史失敗'
    });
  }
};

// 獲取最新大獎公告。所有登入的人都看得到，跟英雄榜一樣把名字中間遮掉；得獎的本人看全名。
// 存的是全名（舊的公告也是），遮罩在讀的時候做，所以舊公告一樣會遮。
const getLatestGrandPrize = async (req, res) => {
  try {
    const doc = await db.collection('lottery_announcements').doc('latest').get();

    if (!doc.exists) {
      return res.status(200).json({
        success: true,
        announcement: null
      });
    }

    const data = doc.data();
    const mine = Boolean(data.userId) && data.userId === req.user.uid;
    res.status(200).json({
      success: true,
      announcement: {
        displayName: !data.displayName ? '匿名使用者' : mine ? data.displayName : maskName(data.displayName),
        mine,
        prizeName: data.prizeName,
        createdAt: data.createdAt ? data.createdAt.toDate().toISOString() : null
      }
    });
  } catch (error) {
    console.error('獲取大獎公告失敗:', error);
    res.status(500).json({
      success: false,
      message: error.message || '獲取大獎公告失敗'
    });
  }
};

module.exports = { spinLottery, getLotteryPool, getLotteryHistory, getLatestGrandPrize, LOTTERY_COST };
