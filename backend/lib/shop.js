/**
 * 兌換商城與抽獎的開關（兩個獨立的總閘）。
 *
 * ## 為什麼每個開關都是兩層
 *
 *   環境變數 SHOP_ENABLED／LOTTERY_ENABLED —— 營運層的硬開關，部署時決定
 *   system_config/shop、system_config/lottery —— 管理員面板的日常開關，隨時可切
 *
 * 兩層都要通過才開張。理由是這兩件事的性質不同：
 *   · 「這次部署根本不提供兌換／抽獎」（示範站、尚未進貨、法遵未過）屬於營運決定，
 *     不該讓任何一個拿到管理員帳號的人在面板上打開。
 *   · 「今天獎品盤點、暫停兌換」屬於日常決定，不該要改環境變數重新部署。
 *
 * 因此環境變數關閉時面板上的開關會被標成「已被環境變數鎖定」，
 * 打開也沒有用——這比讓面板顯示「已開啟」但實際用不了要誠實得多。
 *
 * 兌換與抽獎分開：例如獎品盤點時只停兌換、抽獎照常，或反過來。
 * 預設都是開啟：這是既有功能，不該因為新增了開關就讓現有部署突然關閉。
 */
const { db } = require('../config/firebase');
const { COL } = require('../config/schema');

const CACHE_MS = 30 * 1000;

/** 環境變數只在啟動時讀一次：執行中被改動也不該讓行為在請求之間跳動。 */
function envFlag(name) {
  const raw = String(process.env[name] == null ? '' : process.env[name]).trim().toLowerCase();
  if (!raw) return true;                                  // 沒設定 → 沿用既有行為（開啟）
  return !['0', 'false', 'off', 'no', 'disabled'].includes(raw);
}

/**
 * 做一個開關。
 * @param {{docId:string, envName:string, lockedText:string, closedText:string}} spec
 */
function makeSwitch({ docId, envName, lockedText, closedText }) {
  const ENV_ENABLED = envFlag(envName);
  let cache = null;
  let cachedAt = 0;

  function invalidate() {
    cache = null;
    cachedAt = 0;
  }

  /**
   * @returns {Promise<{enabled:boolean, envEnabled:boolean, adminEnabled:boolean,
   *                    lockedByEnv:boolean, envName:string, message:string|null,
   *                    updatedAt:string|null, updatedBy:string|null}>}
   */
  async function getState({ force = false } = {}) {
    if (!force && cache && Date.now() - cachedAt < CACHE_MS) return cache;
    let stored = {};
    try {
      const snap = await db.collection(COL.systemConfig).doc(docId).get();
      if (snap.exists) stored = snap.data() || {};
    } catch (error) {
      // 讀不到設定時維持「開啟」而不是整個壞掉，但要留痕
      console.error(`讀取${docId}開關失敗，暫時沿用預設（開啟）:`, error.message);
    }
    const adminEnabled = stored.enabled === undefined ? true : Boolean(stored.enabled);
    cache = {
      enabled: ENV_ENABLED && adminEnabled,
      envEnabled: ENV_ENABLED,
      adminEnabled,
      lockedByEnv: !ENV_ENABLED,
      envName,
      message: typeof stored.message === 'string' && stored.message.trim() ? stored.message.trim() : null,
      updatedAt: stored.updatedAt && stored.updatedAt.toDate ? stored.updatedAt.toDate().toISOString() : null,
      updatedBy: stored.updatedByName || null,
    };
    cachedAt = Date.now();
    return cache;
  }

  /** 關閉時給使用者看的理由：管理員自訂訊息優先，否則給預設說法。 */
  function reason(state) {
    if (state.message) return state.message;
    if (state.lockedByEnv) return lockedText;
    return closedText;
  }

  /** 寫入管理員開關。環境變數鎖定時仍可寫入（記錄校方的意圖），但實際仍是關閉。 */
  async function setEnabled({ enabled, message, uid, displayName }) {
    const { admin } = require('../config/firebase');
    await db.collection(COL.systemConfig).doc(docId).set({
      enabled: Boolean(enabled),
      message: typeof message === 'string' ? message.trim().slice(0, 200) : '',
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedBy: uid || null,
      updatedByName: displayName || null,
    }, { merge: true });
    invalidate();
    return getState({ force: true });
  }

  /**
   * 擋下請求的中介層。放在路由層而不是只在前端隱藏：前端藏起來的按鈕用 curl 一樣打得到。
   */
  async function requireOpen(req, res, next) {
    try {
      const state = await getState();
      if (state.enabled) return next();
      return res.status(503).json({ success: false, message: reason(state), [`${docId}Closed`]: true });
    } catch (error) {
      return next(error);
    }
  }

  return { getState, reason, setEnabled, requireOpen, invalidate };
}

const shopSwitch = makeSwitch({
  docId: 'shop',
  envName: 'SHOP_ENABLED',
  lockedText: '這個環境沒有開放兌換商城',
  closedText: '商城暫停開放中，請稍後再試',
});

const lotterySwitch = makeSwitch({
  docId: 'lottery',
  envName: 'LOTTERY_ENABLED',
  lockedText: '這個環境沒有開放抽獎',
  closedText: '抽獎暫停中，請稍後再試',
});

module.exports = {
  // 兌換商城（沿用原本的名稱）
  getShopState: shopSwitch.getState,
  closedReason: shopSwitch.reason,
  setShopEnabled: shopSwitch.setEnabled,
  requireShopOpen: shopSwitch.requireOpen,
  invalidateShop: shopSwitch.invalidate,
  // 抽獎
  getLotteryState: lotterySwitch.getState,
  lotteryClosedReason: lotterySwitch.reason,
  setLotteryEnabled: lotterySwitch.setEnabled,
  requireLotteryOpen: lotterySwitch.requireOpen,
  invalidateLottery: lotterySwitch.invalidate,
};
