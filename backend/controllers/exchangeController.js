const { db, admin } = require('../config/firebase');
const { COIN_HOLDER_ROLES } = require('../config/schema');
const { getShopState, closedReason, getLotteryState, lotteryClosedReason } = require('../lib/shop');
const { applyInTx } = require('../lib/coins');
const lotteryPool = require('../lib/lotteryPool');

/** 文件 id 只收英數、底線、連字號：擋掉「a/b/c」這種會指到別的集合的路徑。 */
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** 前端每按一次產生的請求編號（冪等鍵）：網路重送、連點都只扣一次。 */
const REQUEST_RE = /^[A-Za-z0-9_-]{8,64}$/;
const isPrice = (v) => Number.isSafeInteger(v) && v > 0;

// 兌換物品（當成真的金流處理）
//  · 「檢查餘額 → 扣款 → 扣庫存 → 交易紀錄」在同一個 transaction，餘額與庫存不會變負數
//  · 價格必須是正整數、商品必須是兌換類；價格缺漏不會變成免費
//  · 帶 requestId 時，同一個編號只會成交一次（重送回傳第一次的結果，不再扣幣）
const redeemItem = async (req, res) => {
  try {
    const userId = req.user.uid;
    const itemId = typeof (req.body && req.body.itemId) === 'string' ? req.body.itemId.trim() : '';
    const requestId = req.body && req.body.requestId != null ? String(req.body.requestId) : null;

    if (!ID_RE.test(itemId)) {
      return res.status(400).json({ success: false, message: '請提供正確的物品 ID' });
    }
    if (requestId !== null && !REQUEST_RE.test(requestId)) {
      return res.status(400).json({ success: false, message: '請求編號格式不正確' });
    }

    const itemRef = db.collection('reward_items').doc(itemId);
    const userRef = db.collection('users').doc(userId);
    const recordRef = requestId
      ? db.collection('exchange_records').doc(`${userId}_${requestId}`)
      : db.collection('exchange_records').doc();

    const result = await db.runTransaction(async (transaction) => {
      const [itemDoc, userDoc, prevDoc] = await Promise.all([
        transaction.get(itemRef),
        transaction.get(userRef),
        requestId ? transaction.get(recordRef) : Promise.resolve(null),
      ]);

      // 同一個請求已經成交過：不再扣幣，回傳那一筆
      if (prevDoc && prevDoc.exists) {
        const prev = prevDoc.data();
        return {
          replay: true,
          itemName: prev.itemName,
          cost: prev.cost,
          remainingCoin: userDoc.exists ? Number(userDoc.data().esgCoin || 0) : null,
          remainingStock: null,
        };
      }

      if (!itemDoc.exists) {
        return { error: { status: 404, message: '物品不存在' } };
      }
      if (!userDoc.exists) {
        return { error: { status: 404, message: '使用者不存在' } };
      }

      const item = itemDoc.data();
      const userData = userDoc.data();

      // 只有學生持幣（家長、教師沒有幣系統）——擋在扣款的同一個 transaction 內
      if (!COIN_HOLDER_ROLES.includes(userData.role)) {
        return { error: { status: 403, message: '此身份沒有兌換功能' } };
      }

      // 只有兌換類的商品可以換（reward_items 裡不一定只有兌換品）
      if (item.category !== 'exchange') {
        return { error: { status: 404, message: '物品不存在' } };
      }
      if (!item.isActive) {
        return { error: { status: 400, message: '物品已下架' } };
      }
      const cost = Number(item.cost);
      const hasStock = item.stock !== null && item.stock !== undefined;
      const stock = hasStock ? Number(item.stock) : null;
      if (!isPrice(cost) || (hasStock && !Number.isSafeInteger(stock))) {
        console.error(`商品 ${itemId} 的價格或庫存設定有誤：cost=${item.cost} stock=${item.stock}`);
        return { error: { status: 409, message: '這個物品的價格設定有誤，暫時不能兌換，請通知管理員' } };
      }
      if (hasStock && stock <= 0) {
        return { error: { status: 400, message: '物品庫存不足' } };
      }

      // 只有一種幣：價格就是 ESG 幣
      const balance = Number(userData.esgCoin || 0);
      if (balance < cost) {
        return {
          error: {
            status: 400,
            message: 'ESG 幣不足',
            required: cost,
            current: balance
          }
        };
      }

      // 扣幣與總帳走記帳層（同一個 transaction，餘額與總帳不會對不上）；總帳指向這筆兌換紀錄
      applyInTx(transaction, {
        userRef,
        user: userData,
        delta: -cost,
        reason: `兌換「${item.name}」`,
        refType: 'exchange',
        refId: recordRef.id,
      });

      if (hasStock) {
        transaction.update(itemRef, {
          stock: stock - 1,
          isActive: stock > 1
        });
      }

      transaction.set(recordRef, {
        userId,
        itemId,
        itemName: item.name,
        cost,
        requestId: requestId || null,
        exchangedAt: admin.firestore.FieldValue.serverTimestamp(),
        // 實體商品：先記待領取，管理員交給學生後在面板標記「已發放」（見 rewardController）
        status: 'pending'
      });

      return {
        itemName: item.name,
        cost,
        remainingCoin: balance - cost,
        remainingStock: hasStock ? stock - 1 : null
      };
    });

    if (result.error) {
      const { status, message, ...extra } = result.error;
      return res.status(status).json({ success: false, message, ...extra });
    }

    res.status(200).json({
      success: true,
      message: result.replay ? '這筆兌換已經完成（重複送出不會再扣幣）' : '兌換成功！',
      replay: Boolean(result.replay),
      remainingCoin: result.remainingCoin,
      remainingStock: result.remainingStock,
      exchangeRecord: {
        recordId: recordRef.id,
        itemName: result.itemName,
        cost: result.cost
      }
    });
  } catch (error) {
    console.error('兌換物品失敗:', error);
    res.status(500).json({
      success: false,
      message: error.message || '兌換物品失敗'
    });
  }
};

// 獲取可兌換物品列表
const getExchangeItems = async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 3, 1), 50);

    const itemsQuery = await db.collection('reward_items')
      .where('category', '==', 'exchange')
      .get();

    const items = itemsQuery.docs
      .map(doc => {
        const data = doc.data();
        return {
          itemId: doc.id,
          name: data.name,
          description: data.description,
          cost: data.cost,
          stock: data.stock,
          imageUrl: data.imageUrl,
          isActive: data.isActive !== false
        };
      })
      // 價格不是正整數的商品換不了（見 redeemItem），也不列出來，免得排到最前面又按不下去
      .filter(item => item.isActive && isPrice(Number(item.cost))
        && (item.stock === null || item.stock === undefined || item.stock > 0))
      .sort((a, b) => Number(a.cost || 0) - Number(b.cost || 0))
      .slice(0, limit);

    // 關閉期間仍回商品清單（學生看得到獎品才有動機），
    // 但要讓前端知道現在換不了，否則按下去才吃 503 體驗很差。
    const [shop, lottery, poolReady] = await Promise.all([getShopState(), getLotteryState(), lotteryPool.hasAvailable()]);
    // 抽獎：開關打開、而且獎池裡有抽得到的獎品，才能抽
    const lotteryOpen = lottery.enabled && poolReady;
    res.status(200).json({
      success: true,
      items,
      shopEnabled: shop.enabled,
      shopClosedReason: shop.enabled ? null : closedReason(shop),
      lotteryEnabled: lotteryOpen,
      lotteryClosedReason: lotteryOpen ? null : (!lottery.enabled ? lotteryClosedReason(lottery) : '獎池目前是空的，暫停抽獎')
    });
  } catch (error) {
    console.error('獲取物品列表失敗:', error);
    res.status(500).json({
      success: false,
      message: error.message || '獲取物品列表失敗'
    });
  }
};

// 獲取兌換歷史
const getExchangeHistory = async (req, res) => {
  try {
    const userId = req.user.uid;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);

    const historyQuery = await db.collection('exchange_records')
      .where('userId', '==', userId)
      .orderBy('exchangedAt', 'desc')
      .limit(limit)
      .get();

    const history = historyQuery.docs.map(doc => {
      const data = doc.data();
      return {
        itemName: data.itemName,
        cost: data.cost,
        exchangedAt: data.exchangedAt.toDate().toISOString(),
        status: data.status
      };
    });

    res.status(200).json({
      success: true,
      history
    });
  } catch (error) {
    console.error('獲取兌換歷史失敗:', error);
    res.status(500).json({
      success: false,
      message: error.message || '獲取兌換歷史失敗'
    });
  }
};

module.exports = { redeemItem, getExchangeItems, getExchangeHistory };
