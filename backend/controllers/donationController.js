/**
 * 家長分享物資：家長登記要送給學校的物資 → 管理員確認收到 → 加入抽獎獎池，成為學生的獎品來源。
 *
 * 流程跟獎品發放一樣當成正式紀錄處理：每一步都在 transaction 裡檢查目前狀態，
 * 記下誰、什麼時候、做了什麼（history），並通知登記的家長。
 *
 *   狀態       意思                          誰能把它改成下一步
 *   pending    已登記，等學校確認收到           管理員：確認收到／婉拒；家長：撤回
 *   received   學校已收到（記實收數量）          管理員：加入獎池／婉拒
 *   stocked    已加入抽獎獎池（終點）
 *   declined   學校婉拒（寫明原因，終點）
 *   withdrawn  家長撤回（終點）
 *
 *  家長：
 *   GET  /api/parent/donations                我登記的物資（最新 20 筆）
 *   POST /api/parent/donations                登記：{ itemName, quantity, description?, delivery }
 *   POST /api/parent/donations/:id/withdraw   撤回（只限還沒收到的）
 *  管理員：
 *   GET   /api/admin/donations?view=pending|history
 *   PATCH /api/admin/donations/:id   { action:'receive', receivedQty, note? }
 *                                    { action:'stock', tier, weight, name? }
 *                                    { action:'decline', note }
 *
 * 加入獎池時在同一個 transaction 建立 lottery_prizes 那一筆（庫存＝實收數量、source='donation'），
 * 輪盤上會標出「家長分享」。獎品本身不帶家長的任何資料。
 */
const { db, admin } = require('../config/firebase');
const { COL, ROLES } = require('../config/schema');
const { classLabel } = require('../lib/roster');
const { notifyUser } = require('../lib/notices');
const pool = require('../lib/lotteryPool');
const { boundStudentOf } = require('../lib/roster');

const bad = (res, status, message) => res.status(status).json({ success: false, message });
const fail = (status, message) => Object.assign(new Error(message), { status });
const toIso = (v) => (v && v.toDate ? v.toDate().toISOString() : null);
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const NAME_MAX = pool.NAME_MAX;            // 加入獎池時會當獎品名稱，跟獎品名稱同一個上限
const DESC_MAX = 200;
const QTY_MAX = 1000;
/** 同一位家長同時還沒處理完的登記上限：擋掉手滑連送或灌資料。 */
const OPEN_MAX = 10;

const STATUS_LABEL = {
  pending: '待確認收到',
  received: '學校已收到',
  stocked: '已加入抽獎獎池',
  declined: '學校婉拒',
  withdrawn: '已撤回',
};
/** 現在登記時能選的交付方式：交給孩子班上的午餐長，或其他（寫在說明裡）。 */
const DELIVERY = {
  leader: '交給孩子班上的午餐長',
  other: '其他（寫在說明裡）',
};
/** 顯示用：以前登記的紀錄還留著舊的選項，照樣顯示原本的文字（新登記不能再選）。 */
const DELIVERY_LABEL = {
  ...DELIVERY,
  child: '請孩子帶到學校交給導師',
  office: '家長送到學務處',
};
const OPEN = ['pending', 'received'];

const col = () => db.collection(COL.donations);

function present(id, d, { forAdmin = false } = {}) {
  const out = {
    id,
    itemName: d.itemName,
    quantity: Number(d.quantity || 0),
    description: d.description || '',
    delivery: d.delivery,
    deliveryLabel: DELIVERY_LABEL[d.delivery] || d.delivery,
    status: d.status,
    statusLabel: STATUS_LABEL[d.status] || d.status,
    createdAt: toIso(d.createdAt),
    receivedQty: d.receivedQty == null ? null : Number(d.receivedQty),
    prizeTier: d.prizeTier || null,
    prizeTierLabel: d.prizeTier ? pool.TIERS[d.prizeTier] || d.prizeTier : null,
    note: d.declineReason || d.receiveNote || null,
    history: (d.history || []).map((h) => ({ status: h.status, statusLabel: STATUS_LABEL[h.status] || h.status, at: h.at, byName: h.byName || null, note: h.note || null })),
  };
  if (forAdmin) {
    out.parentName = d.parentName || '';
    out.parentAccount = d.parentAccount || null;
    out.studentName = d.studentName || '';
    out.classLabel = d.classLabel || '';
    out.prizeId = d.prizeId || null;
  }
  return out;
}

const step = (status, by, note) => ({ status, at: new Date().toISOString(), byName: by || null, note: note || null });

// ── 家長 ────────────────────────────────────────────────────────────

/** GET /api/parent/donations */
const myDonations = async (req, res) => {
  try {
    if (req.user.role !== ROLES.PARENT) return bad(res, 403, '只有家長可以分享物資');
    const snap = await col().where('parentUserId', '==', req.user.uid).get();
    const rows = snap.docs.map((d) => present(d.id, d.data()))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return res.status(200).json({
      success: true,
      donations: rows.slice(0, 20),
      deliveries: DELIVERY,
      statuses: STATUS_LABEL,
    });
  } catch (error) {
    console.error('取得分享物資失敗:', error);
    return bad(res, 500, '取得分享物資失敗');
  }
};

/** POST /api/parent/donations */
const createDonation = async (req, res) => {
  try {
    if (req.user.role !== ROLES.PARENT) return bad(res, 403, '只有家長可以分享物資');
    const b = req.body || {};
    const itemName = clean(b.itemName, NAME_MAX + 1);
    const description = clean(b.description, DESC_MAX + 1);
    const quantity = Number(b.quantity);
    const delivery = String(b.delivery || '');
    if (!itemName) return bad(res, 400, '請填寫物資名稱');
    if (itemName.length > NAME_MAX) return bad(res, 400, `物資名稱最多 ${NAME_MAX} 字`);
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > QTY_MAX) return bad(res, 400, `數量需為 1–${QTY_MAX} 的整數`);
    if (description.length > DESC_MAX) return bad(res, 400, `說明最多 ${DESC_MAX} 字`);
    if (!DELIVERY[delivery]) return bad(res, 400, '請選擇怎麼把物資交給學校');
    if (delivery === 'other' && !description) return bad(res, 400, '選「其他」時，請在說明寫怎麼交給學校');

    const student = await boundStudentOf(req.user);
    const open = await col().where('parentUserId', '==', req.user.uid).where('status', 'in', OPEN).get();
    if (open.size >= OPEN_MAX) return bad(res, 409, `還有 ${open.size} 筆在等學校處理，處理完再登記新的`);

    const ref = col().doc();
    const name = req.user.displayName || '';
    await ref.set({
      parentUserId: req.user.uid,
      parentName: name,
      parentAccount: req.user.account || req.user.email || null,
      studentId: student ? student.id : null,
      studentName: student ? student.displayName || '' : '',
      classId: student ? student.classId || null : null,
      classLabel: student && student.className ? classLabel(student.grade, student.className) : '',
      itemName,
      quantity,
      description,
      delivery,
      status: 'pending',
      history: [step('pending', name, null)],
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return res.status(201).json({
      success: true,
      id: ref.id,
      message: `已登記「${itemName}」× ${quantity}。學校確認收到後會通知你。`,
    });
  } catch (error) {
    console.error('登記分享物資失敗:', error);
    return bad(res, 500, '登記分享物資失敗');
  }
};

/** POST /api/parent/donations/:id/withdraw */
const withdrawDonation = async (req, res) => {
  try {
    if (req.user.role !== ROLES.PARENT) return bad(res, 403, '只有家長可以撤回');
    const id = String(req.params.id || '');
    if (!ID_RE.test(id)) return bad(res, 400, '登記編號不正確');
    const ref = col().doc(id);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      // 別人的登記一律當作不存在，不透露有沒有這一筆
      if (!snap.exists || snap.data().parentUserId !== req.user.uid) throw fail(404, '查無這筆登記');
      const d = snap.data();
      if (d.status !== 'pending') throw fail(409, `這筆是「${STATUS_LABEL[d.status] || d.status}」，不能撤回；有問題請聯絡學校`);
      tx.update(ref, {
        status: 'withdrawn',
        withdrawnAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        history: admin.firestore.FieldValue.arrayUnion(step('withdrawn', req.user.displayName || '', null)),
      });
    });
    return res.status(200).json({ success: true, message: '已撤回這筆登記' });
  } catch (error) {
    if (error.status && error.status < 500) return bad(res, error.status, error.message);
    console.error('撤回分享物資失敗:', error);
    return bad(res, 500, '撤回失敗');
  }
};

// ── 管理員 ──────────────────────────────────────────────────────────

/** GET /api/admin/donations?view=pending|history */
const listDonations = async (req, res) => {
  try {
    const view = req.query.view === 'history' ? 'history' : 'pending';
    const snap = view === 'pending'
      ? await col().where('status', 'in', OPEN).get()
      : await col().orderBy('createdAt', 'desc').limit(100).get();
    let rows = snap.docs.map((d) => present(d.id, d.data(), { forAdmin: true }));
    if (view === 'history') rows = rows.filter((r) => !OPEN.includes(r.status));
    // 待處理：先登記的先處理；已收到的排在還沒收到的前面（手上有東西，先決定怎麼用）
    rows.sort((a, b) => (view === 'pending'
      ? (a.status === b.status ? String(a.createdAt).localeCompare(String(b.createdAt)) : a.status === 'received' ? -1 : 1)
      : String(b.createdAt).localeCompare(String(a.createdAt))));
    return res.status(200).json({ success: true, view, donations: rows, statuses: STATUS_LABEL, tiers: pool.TIERS });
  } catch (error) {
    console.error('取得分享物資失敗:', error);
    return bad(res, 500, '取得分享物資失敗');
  }
};

/** PATCH /api/admin/donations/:id */
const handleDonation = async (req, res) => {
  try {
    const id = String(req.params.id || '');
    if (!ID_RE.test(id)) return bad(res, 400, '登記編號不正確');
    const b = req.body || {};
    const action = String(b.action || '');
    if (!['receive', 'stock', 'decline'].includes(action)) return bad(res, 400, '動作需為 receive（確認收到）、stock（加入獎池）或 decline（婉拒）');
    const note = clean(b.note, 200);
    const by = req.user.displayName || '';
    const now = admin.firestore.FieldValue.serverTimestamp();
    const ref = col().doc(id);

    // 加入獎池的欄位先驗（不合法就不必開 transaction）
    let prize = null;
    if (action === 'stock') {
      prize = pool.validatePrize({ name: b.name || 'placeholder', tier: b.tier, weight: Number(b.weight), stock: 0, active: true });
    }
    if (action === 'decline' && !note) return bad(res, 400, '婉拒要寫原因，家長會看到');

    const out = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw fail(404, '查無這筆登記');
      const d = snap.data();
      const label = STATUS_LABEL[d.status] || d.status;

      if (action === 'receive') {
        if (d.status !== 'pending') throw fail(409, `這筆是「${label}」，不能再確認收到`);
        const qty = Number(b.receivedQty);
        if (!Number.isSafeInteger(qty) || qty < 1 || qty > QTY_MAX) throw fail(400, `實收數量需為 1–${QTY_MAX} 的整數`);
        tx.update(ref, {
          status: 'received', receivedQty: qty, receiveNote: note || null,
          receivedAt: now, receivedBy: req.user.uid, receivedByName: by, updatedAt: now,
          history: admin.firestore.FieldValue.arrayUnion(step('received', by, `實收 ${qty}${note ? `；${note}` : ''}`)),
        });
        return {
          message: `已確認收到「${d.itemName}」× ${qty}`,
          notify: { title: '💝 學校收到你分享的物資了', body: `「${d.itemName}」學校已經收到 ${qty} 份，謝謝你！${note ? `\n說明：${note}` : ''}\n接下來會加入抽獎獎池，成為孩子們的獎品。` },
          parentUserId: d.parentUserId,
        };
      }

      if (action === 'stock') {
        if (d.status !== 'received') throw fail(409, `這筆是「${label}」，要先確認收到才能加入獎池`);
        const name = clean(b.name, NAME_MAX + 1) || d.itemName;
        if (name.length > NAME_MAX) throw fail(400, `獎品名稱最多 ${NAME_MAX} 字`);
        const prizeRef = pool.poolRef().doc();
        tx.set(prizeRef, {
          name,
          tier: prize.tier,
          weight: prize.weight,
          stock: Number(d.receivedQty),
          active: true,
          source: 'donation',
          donationId: id,
          createdAt: now,
          updatedBy: req.user.uid,
        });
        tx.update(ref, {
          status: 'stocked', prizeId: prizeRef.id, prizeTier: prize.tier, prizeWeight: prize.weight,
          stockedAt: now, stockedBy: req.user.uid, stockedByName: by, updatedAt: now,
          history: admin.firestore.FieldValue.arrayUnion(step('stocked', by, `${pool.TIERS[prize.tier]}「${name}」× ${d.receivedQty}`)),
        });
        return {
          message: `已加入抽獎獎池：${pool.TIERS[prize.tier]}「${name}」× ${d.receivedQty}`,
          notify: { title: '🎡 你分享的物資上架了', body: `「${d.itemName}」已經加入抽獎獎池，孩子們好好吃完午餐、累積 ESG 幣就有機會抽到。謝謝你一起鼓勵惜食！` },
          parentUserId: d.parentUserId,
          prizeId: prizeRef.id,
        };
      }

      // decline
      if (!OPEN.includes(d.status)) throw fail(409, `這筆是「${label}」，不能婉拒`);
      tx.update(ref, {
        status: 'declined', declineReason: note,
        declinedAt: now, declinedBy: req.user.uid, declinedByName: by, updatedAt: now,
        history: admin.firestore.FieldValue.arrayUnion(step('declined', by, note)),
      });
      return {
        message: `已婉拒「${d.itemName}」`,
        notify: { title: '關於你分享的物資', body: `「${d.itemName}」這次學校沒辦法收下：${note}\n謝謝你的心意。` },
        parentUserId: d.parentUserId,
      };
    });

    let notified = null;
    if (out.notify && out.parentUserId) {
      const n = await notifyUser({ userId: out.parentUserId, ...out.notify, source: 'donation', by: req.user.uid, byName: by });
      notified = n.ok;
    }
    return res.status(200).json({
      success: true,
      message: out.message + (notified === true ? '，已通知家長' : notified === false ? '（通知沒有發出，請另外告知家長）' : ''),
      notified,
      prizeId: out.prizeId || null,
    });
  } catch (error) {
    if (error.status && error.status < 500) return bad(res, error.status, error.message);
    console.error('處理分享物資失敗:', error);
    return bad(res, 500, '處理分享物資失敗');
  }
};

module.exports = { myDonations, createDonation, withdrawDonation, listDonations, handleDonation, STATUS_LABEL, DELIVERY };
