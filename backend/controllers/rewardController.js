/**
 * 獎勵的發放（兌換商品與抽獎獎品）。
 *
 * 兌換與抽到的獎品都是實體物品，成交時先記成「待領取」，交給學生之後由管理員標記「已發放」。
 * 兌換的還可以「取消並退幣」：退幣、補回庫存、紀錄改成已取消，三件事在同一個 transaction；
 * 抽獎是機率結果，不能退（取消抽獎等於讓人重抽到滿意為止）。
 *
 *   狀態      意思
 *   pending   待領取（新的兌換與抽獎都從這裡開始）
 *   fulfilled 已發放
 *   cancelled 已取消（兌換：已退幣）
 *   legacy    舊紀錄：這套流程之前成交的（當時沒有追蹤發放），不列入待處理
 *
 *  管理員：
 *   GET   /api/admin/rewards?view=pending|history
 *   PATCH /api/admin/rewards/:kind/:id   body: { action: 'fulfill'|'cancel', note? }   kind = exchange | lottery
 *  學生：
 *   GET   /api/exchange/mine             我的兌換與抽獎獎品（最新 20 筆）
 */
const { db, admin } = require('../config/firebase');
const { COL, COIN_HOLDER_ROLES } = require('../config/schema');
const { applyInTx } = require('../lib/coins');
const { classLabel } = require('../lib/roster');
const { notifyUser } = require('../lib/notices');

const bad = (res, status, message) => res.status(status).json({ success: false, message });
const toIso = (v) => (v && v.toDate ? v.toDate().toISOString() : null);
const fail = (status, message) => Object.assign(new Error(message), { status });

const STATUS_LABEL = {
  pending: '待領取',
  fulfilled: '已發放',
  cancelled: '已取消（已退幣）',
  legacy: '舊紀錄（未追蹤發放）',
};
const statusOf = (r) => (['pending', 'fulfilled', 'cancelled'].includes(r.status) ? r.status : 'legacy');

const KINDS = {
  exchange: { col: COL.exchangeRecords, at: 'exchangedAt', label: '兌換' },
  lottery: { col: COL.lotteryRecords, at: 'drawnAt', label: '抽獎' },
};

function present(kind, id, r, users) {
  const u = users ? users.get(r.userId) : null;
  const status = statusOf(r);
  return {
    kind,
    kindLabel: KINDS[kind].label,
    id,
    userId: r.userId,
    displayName: u ? u.displayName || '' : undefined,
    account: u ? u.account || null : undefined,
    classLabel: u && u.className ? classLabel(u.grade, u.className) : undefined,
    item: kind === 'exchange' ? r.itemName : r.prizeName,
    cost: kind === 'exchange' ? Number(r.cost || 0) : Number(r.cost || 0),
    status,
    statusLabel: STATUS_LABEL[status],
    at: toIso(r[KINDS[kind].at]),
    handledAt: toIso(r.fulfilledAt || r.cancelledAt),
    handledByName: r.fulfilledByName || r.cancelledByName || null,
    note: r.handleNote || null,
  };
}

async function loadUsers(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  const map = new Map();
  for (let i = 0; i < unique.length; i += 100) {
    const snaps = await db.getAll(...unique.slice(i, i + 100).map((id) => db.collection(COL.users).doc(id)));
    snaps.forEach((s) => { if (s.exists) map.set(s.id, s.data()); });
  }
  return map;
}

/** GET /api/admin/rewards?view=pending|history */
const listRewards = async (req, res) => {
  try {
    const view = req.query.view === 'history' ? 'history' : 'pending';
    const docs = [];
    for (const [kind, k] of Object.entries(KINDS)) {
      const snap = view === 'pending'
        ? await db.collection(k.col).where('status', '==', 'pending').get()
        : await db.collection(k.col).orderBy(k.at, 'desc').limit(100).get();
      snap.docs.forEach((d) => docs.push({ kind, id: d.id, data: d.data() }));
    }
    const users = await loadUsers(docs.map((d) => d.data.userId));
    let rows = docs.map((d) => present(d.kind, d.id, d.data, users));
    if (view === 'history') rows = rows.filter((r) => r.status !== 'pending');
    // 待處理：先成交的先發；歷史：新的在前
    rows.sort((a, b) => (view === 'pending'
      ? String(a.at).localeCompare(String(b.at))
      : String(b.handledAt || b.at).localeCompare(String(a.handledAt || a.at))));
    return res.status(200).json({ success: true, view, rewards: rows, statuses: STATUS_LABEL });
  } catch (error) {
    console.error('取得待處理獎勵失敗:', error);
    return bad(res, 500, '取得待處理獎勵失敗');
  }
};

/** PATCH /api/admin/rewards/:kind/:id  body: { action: 'fulfill'|'cancel', note? } */
const handleReward = async (req, res) => {
  try {
    const kind = String(req.params.kind || '');
    const id = String(req.params.id || '');
    const action = String((req.body && req.body.action) || '');
    const note = String((req.body && req.body.note) || '').trim().slice(0, 200);
    if (!KINDS[kind]) return bad(res, 400, '種類需為 exchange 或 lottery');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return bad(res, 400, '紀錄編號不正確');
    if (!['fulfill', 'cancel'].includes(action)) return bad(res, 400, '動作需為 fulfill（已發放）或 cancel（取消）');
    if (action === 'cancel' && kind === 'lottery') return bad(res, 400, '抽獎結果不能取消退幣（不然可以一直重抽）；不發放請寫在備註');

    const recRef = db.collection(KINDS[kind].col).doc(id);
    const now = admin.firestore.FieldValue.serverTimestamp();
    const who = { by: req.user.uid, name: req.user.displayName || null };

    const out = await db.runTransaction(async (tx) => {
      const recSnap = await tx.get(recRef);
      if (!recSnap.exists) throw fail(404, '查無這筆紀錄');
      const r = recSnap.data();
      const status = statusOf(r);
      if (status !== 'pending') throw fail(409, `這筆是「${STATUS_LABEL[status]}」，不能再${action === 'fulfill' ? '發放' : '取消'}`);

      if (action === 'fulfill') {
        tx.update(recRef, { status: 'fulfilled', fulfilledAt: now, fulfilledBy: who.by, fulfilledByName: who.name, handleNote: note || null });
        return {
          message: `已標記發放：${r.itemName || r.prizeName}`,
          fulfilled: { userId: r.userId, item: r.itemName || r.prizeName, note },
        };
      }

      // 取消兌換：退幣＋補庫存＋改狀態，同一個 transaction
      const userRef = db.collection(COL.users).doc(r.userId);
      const itemRef = r.itemId ? db.collection('reward_items').doc(r.itemId) : null;
      const [userSnap, itemSnap] = await Promise.all([tx.get(userRef), itemRef ? tx.get(itemRef) : Promise.resolve(null)]);
      if (!userSnap.exists) throw fail(409, '兌換的人已不存在，無法退幣');
      const user = userSnap.data();
      if (!COIN_HOLDER_ROLES.includes(user.role)) throw fail(409, '這個帳號現在不是學生，沒有幣可以退');
      const cost = Number(r.cost);
      if (!Number.isSafeInteger(cost) || cost <= 0) throw fail(409, '這筆兌換的金額不正確，請手動處理');
      applyInTx(tx, {
        userRef, user, delta: cost,
        reason: `取消兌換「${r.itemName}」，退回 ESG 幣${note ? '：' + note : ''}`,
        refType: 'exchange_refund', refId: recRef.id, by: who.by,
      });
      if (itemSnap && itemSnap.exists) {
        const it = itemSnap.data();
        if (it.stock !== null && it.stock !== undefined && Number.isSafeInteger(Number(it.stock))) {
          const stock = Number(it.stock);
          // 兌換到 0 時會自動下架；補回之後重新上架（管理員手動下架的商品庫存不會是 0）
          tx.update(itemRef, { stock: stock + 1, ...(stock === 0 ? { isActive: true } : {}) });
        }
      }
      tx.update(recRef, { status: 'cancelled', cancelledAt: now, cancelledBy: who.by, cancelledByName: who.name, handleNote: note || null });
      return { message: `已取消「${r.itemName}」，退回 ${cost} ESG 幣` };
    });
    // 發放之後通知學生（交易已經成立；通知發不出去不影響發放）
    let notified = null;
    if (out.fulfilled) {
      const f = out.fulfilled;
      const n = await notifyUser({
        userId: f.userId,
        title: '🎁 獎品已發放',
        body: `你${KINDS[kind].label}的「${f.item}」已經發放了。${f.note ? `\n說明：${f.note}` : ''}`,
        source: 'reward',
        by: who.by,
        byName: who.name,
      });
      notified = n.ok;
    }
    return res.status(200).json({
      success: true,
      message: out.message + (notified === true ? '，已通知學生' : notified === false ? '（通知沒有發出，請另外告知學生）' : ''),
      notified,
    });
  } catch (error) {
    if (error.status && error.status < 500) return bad(res, error.status, error.message);
    console.error('處理獎勵失敗:', error);
    return bad(res, 500, '處理獎勵失敗');
  }
};

/** GET /api/exchange/mine — 我的兌換與抽獎獎品（最新 20 筆） */
const myRewards = async (req, res) => {
  try {
    const uid = req.user.uid;
    const rows = [];
    for (const [kind, k] of Object.entries(KINDS)) {
      const snap = await db.collection(k.col).where('userId', '==', uid).get();
      snap.docs.forEach((d) => rows.push(present(kind, d.id, d.data(), null)));
    }
    rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const list = rows.slice(0, 20).map(({ displayName, account, classLabel: c, ...r }) => r);
    return res.status(200).json({ success: true, rewards: list, pending: rows.filter((r) => r.status === 'pending').length });
  } catch (error) {
    console.error('取得我的獎勵失敗:', error);
    return bad(res, 500, '取得我的獎勵失敗');
  }
};

module.exports = { listRewards, handleReward, myRewards, STATUS_LABEL };
