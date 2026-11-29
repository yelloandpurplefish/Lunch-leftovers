/**
 * 管理員：抽獎獎池。
 *
 *   GET    /api/admin/lottery-prizes        整個獎池（含每個獎品現在的中獎機率）
 *   POST   /api/admin/lottery-prizes        新增：{ name, tier, weight, stock?, active? }
 *   PATCH  /api/admin/lottery-prizes/:id    修改（只送要改的欄位）
 *   DELETE /api/admin/lottery-prizes/:id    刪除（已經抽出的紀錄留著獎品名稱，不受影響）
 */
const { admin } = require('../config/firebase');
const pool = require('../lib/lotteryPool');

const bad = (res, status, message) => res.status(status).json({ success: false, message });
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const handle = (label, fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (error) {
    if (error.status && error.status < 500) return bad(res, error.status, error.message);
    console.error(`${label}失敗:`, error);
    return bad(res, 500, `${label}失敗`);
  }
};

const listPrizes = handle('取得獎池', async (req, res) => {
  const prizes = await pool.listPrizes();
  return res.status(200).json({ success: true, prizes, tiers: pool.TIERS, available: prizes.some((p) => p.available) });
});

const createPrize = handle('新增獎品', async (req, res) => {
  const data = pool.validatePrize(req.body);
  const ref = pool.poolRef().doc();
  await ref.set({ ...data, createdAt: admin.firestore.FieldValue.serverTimestamp(), updatedBy: req.user.uid });
  return res.status(201).json({ success: true, message: `已加入獎池：${data.name}`, id: ref.id });
});

const updatePrize = handle('修改獎品', async (req, res) => {
  const id = String(req.params.id || '');
  if (!ID_RE.test(id)) return bad(res, 400, '獎品編號不正確');
  const data = pool.validatePrize(req.body, { partial: true });
  if (!Object.keys(data).length) return bad(res, 400, '沒有要修改的欄位');
  const ref = pool.poolRef().doc(id);
  if (!(await ref.get()).exists) return bad(res, 404, '查無這個獎品');
  await ref.update({ ...data, updatedAt: admin.firestore.FieldValue.serverTimestamp(), updatedBy: req.user.uid });
  return res.status(200).json({ success: true, message: '已更新獎品' });
});

const deletePrize = handle('刪除獎品', async (req, res) => {
  const id = String(req.params.id || '');
  if (!ID_RE.test(id)) return bad(res, 400, '獎品編號不正確');
  const ref = pool.poolRef().doc(id);
  const snap = await ref.get();
  if (!snap.exists) return bad(res, 404, '查無這個獎品');
  await ref.delete();
  return res.status(200).json({ success: true, message: `已從獎池移除：${snap.data().name}` });
});

module.exports = { listPrizes, createPrize, updatePrize, deletePrize };
