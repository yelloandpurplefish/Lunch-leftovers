const crypto = require('crypto');
const { db, admin } = require('../config/firebase');
const { COIN_HOLDER_ROLES } = require('../config/schema');
const { applyInTx } = require('../lib/coins');
const { maskName } = require('../lib/roster');

const fail = (status, message) => Object.assign(new Error(message), { status });
/** 前端每按一次產生的請求編號（冪等鍵）。 */
const REQUEST_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** 每抽一次的 ESG 幣。前端的「需要 40 ESG 幣」說明與這裡一致。 */
const LOTTERY_COST = 40;

const PRIZES = {
  grand: [
    { name: '🎁 豪華文具組', value: 240 },
    { name: '🌟 特別獎勵包', value: 220 },
    { name: '💎 稀有空氣清新劑', value: 200 },
    { name: '🎧 無線藍牙耳機', value: 280 },
    { name: '🎮 掌上遊戲機', value: 260 },
    { name: '🎒 限量後背包', value: 232 },
  ],
  rare: [
    { name: '📝 筆記本', value: 120 },
    { name: '✏️ 鉛筆組', value: 100 },
    { name: '📏 尺', value: 80 },
    { name: '🔖 書籤', value: 60 },
    { name: '🖊️ 原子筆', value: 72 },
    { name: '🗂️ 資料夾', value: 88 },
    { name: '🧃 果汁', value: 48 },
    { name: '🍪 餅乾', value: 56 },
  ],
  small: [
    { name: '🍬 糖果', value: 20 },
    { name: '🧻 紙巾', value: 12 },
    { name: '💧 飲用水', value: 8 },
    { name: '🍭 棒棒糖', value: 16 },
    { name: '🍫 巧克力', value: 24 },
    { name: '🥠 幸運餅乾', value: 12 },
    { name: '🧼 小肥皂', value: 8 },
    { name: '🎈 氣球', value: 8 },
  ],
};

/**
 * 抽獎邏輯：大獎 2%、稀有 18%、小獎 80%。
 * 用密碼學等級的亂數（crypto.randomInt）：Math.random 的狀態可以從輸出推回去，
 * 牽涉到真的價值時不該用它決定誰中大獎。
 */
function drawPrize() {
  const roll = crypto.randomInt(0, 10000);          // 0–9999，萬分之一的精度
  const type = roll < 200 ? 'grand' : roll < 2000 ? 'rare' : 'small';
  const pool = PRIZES[type];
  return { type, ...pool[crypto.randomInt(0, pool.length)] };
}

// 進行抽獎（當成真的金流處理）
//  · 扣幣、抽獎紀錄、大獎公告在同一個 transaction：不會扣了幣卻沒有紀錄
//  · 帶 requestId 時，同一個編號只會抽一次（網路重送、連點不會重複扣幣，回傳第一次的結果）
const spinLottery = async (req, res) => {
  try {
    const userId = req.user.uid;
    const requestId = req.body && req.body.requestId != null ? String(req.body.requestId) : null;
    if (requestId !== null && !REQUEST_RE.test(requestId)) {
      return res.status(400).json({ success: false, message: '請求編號格式不正確' });
    }
    const prize = drawPrize();
    const now = admin.firestore.FieldValue.serverTimestamp();
    const userRef = db.collection('users').doc(userId);
    const recordRef = requestId
      ? db.collection('lottery_records').doc(`${userId}_${requestId}`)
      : db.collection('lottery_records').doc();

    let result;
    try {
      result = await db.runTransaction(async (tx) => {
        const [userSnap, prevSnap] = await Promise.all([
          tx.get(userRef),
          requestId ? tx.get(recordRef) : Promise.resolve(null),
        ]);
        if (!userSnap.exists) throw fail(404, '使用者不存在');
        const user = userSnap.data();
        if (prevSnap && prevSnap.exists) {
          const p = prevSnap.data();
          return {
            replay: true,
            prize: { type: p.prizeType, name: p.prizeName, value: p.prizeValue },
            balanceAfter: Number(user.esgCoin || 0),
          };
        }
        if (!COIN_HOLDER_ROLES.includes(user.role)) throw fail(403, '此身份沒有抽獎功能');
        const spent = applyInTx(tx, {
          userRef, user, delta: -LOTTERY_COST, reason: '幸運抽獎', refType: 'lottery', refId: recordRef.id,
        });
        tx.set(recordRef, {
          userId,
          cost: LOTTERY_COST,
          prizeType: prize.type,
          prizeName: prize.name,
          prizeValue: prize.value,
          requestId: requestId || null,
          drawnAt: now,
          isGrandPrize: prize.type === 'grand',
          // 獎品是實體物品：先記待領取，管理員發給學生後標記「已發放」
          status: 'pending',
        });
        if (prize.type === 'grand') {
          tx.set(db.collection('lottery_announcements').doc('latest'), {
            userId,
            displayName: req.user.displayName || '匿名使用者',
            prizeName: prize.name,
            createdAt: now,
          });
        }
        return { replay: false, prize, balanceAfter: Number(user.esgCoin || 0) + spent };
      });
    } catch (err) {
      if (err.status && err.status < 500) {
        return res.status(err.status).json({ success: false, message: err.message, required: LOTTERY_COST });
      }
      // 交易衝突重試到上限等內部狀況：整筆交易沒有成立，不會扣幣
      console.error('抽獎交易失敗:', err.message);
      return res.status(503).json({ success: false, message: '系統忙碌，這次沒有扣幣，請再試一次' });
    }

    res.status(200).json({
      success: true,
      replay: result.replay,
      prize: {
        type: result.prize.type,
        name: result.prize.name,
        value: result.prize.value,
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
          prizeValue: data.prizeValue,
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

module.exports = { spinLottery, getLotteryHistory, getLatestGrandPrize, drawPrize, LOTTERY_COST };
