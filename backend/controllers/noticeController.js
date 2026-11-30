/**
 * 系統公告（使用者端與管理員端）與系統問題回報。
 *
 *  使用者：
 *   GET  /api/notices            我看得到的公告（最新 30 則，標出未讀）
 *   GET  /api/notices/unread     未讀數量（首頁每分鐘更新綠點用）
 *   POST /api/notices/seen       打開通知面板：全部標為已讀
 *   POST /api/reports            回報系統問題
 *   GET  /api/reports/mine       我回報過的問題與處理進度
 *
 *  管理員：
 *   GET  /api/admin/notices                發布過的公告（最新 100 則）
 *   POST /api/admin/notices                發布：{ title, body, scope:{type,grade,classId,userId|account}, audience: members|both|parents }
 *   GET  /api/admin/reports?status=        問題回報（open＝還沒結案；all＝全部，含歷史）
 *   PATCH /api/admin/reports/:id           標記處理階段：{ status, note }，每一次都留在歷程裡
 */
const { db, admin } = require('../config/firebase');
const { COL, ROLES } = require('../config/schema');
const notices = require('../lib/notices');
const { classLabel } = require('../lib/roster');
const { findUserByIdentifier } = require('./authController');

const bad = (res, status, message) => res.status(status).json({ success: false, message });
const toIso = (v) => (v && v.toDate ? v.toDate().toISOString() : null);

/** 包一層：例外帶 status 的照實回，其餘記日誌回 500。 */
const handle = (label, fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (error) {
    if (error.status && error.status < 500) return bad(res, error.status, error.message);
    console.error(`${label}失敗:`, error);
    return bad(res, 500, `${label}失敗`);
  }
};

// ── 使用者：公告 ────────────────────────────────────────────────────

const getMyNotices = handle('取得公告', async (req, res) => {
  const list = await notices.listForUser(req.user, req.userDoc);
  return res.status(200).json({ success: true, notices: list, unread: list.filter((n) => n.unread).length });
});

const getUnread = handle('取得未讀數', async (req, res) => {
  const unread = await notices.unreadCount(req.user, req.userDoc);
  return res.status(200).json({ success: true, unread });
});

const markSeen = handle('標記已讀', async (req, res) => {
  await notices.markSeen(req.user.uid);
  return res.status(200).json({ success: true });
});

// ── 系統問題回報 ────────────────────────────────────────────────────

const REPORT_STATUS = {
  new: '新回報',
  in_progress: '處理中',
  resolved: '已解決',
  wontfix: '不處理',
};
const OPEN_STATUS = ['new', 'in_progress'];
const REPORT_MIN = 5;
const REPORT_MAX = 1000;
const REPORTS_PER_DAY = 5;

const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

function presentReport(id, r, { forAdmin = false } = {}) {
  const history = (r.history || []).map((h) => ({
    status: h.status,
    statusLabel: REPORT_STATUS[h.status] || h.status,
    note: h.note || '',
    at: toIso(h.at),
    ...(forAdmin ? { byName: h.byName || null } : {}),
  }));
  const lastNote = [...history].reverse().find((h) => h.note && h.status !== 'new');
  return {
    id,
    body: r.body,
    page: r.page || null,
    status: r.status,
    statusLabel: REPORT_STATUS[r.status] || r.status,
    open: OPEN_STATUS.includes(r.status),
    createdAt: toIso(r.createdAt),
    updatedAt: toIso(r.updatedAt),
    note: lastNote ? lastNote.note : null,
    ...(forAdmin ? {
      reporter: {
        userId: r.userId,
        displayName: r.displayName || '',
        account: r.account || null,
        role: r.role,
        classLabel: r.classLabel || null,
      },
      userAgent: r.userAgent || null,
      history,
    } : {}),
  };
}

/** POST /api/reports  body: { body, page? } */
const createReport = handle('送出問題回報', async (req, res) => {
  const body = clean(req.body && req.body.body, REPORT_MAX + 1);
  if (body.length < REPORT_MIN) return bad(res, 400, `請描述遇到的問題（至少 ${REPORT_MIN} 個字）`);
  if (body.length > REPORT_MAX) return bad(res, 400, `請在 ${REPORT_MAX} 字以內`);

  // 防洗版：一個人一天最多回報幾則（只讀自己的回報，不需要索引）
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const mine = await db.collection(COL.issueReports).where('userId', '==', req.user.uid).get();
  const recent = mine.docs.filter((d) => {
    const at = d.data().createdAt;
    return at && at.toMillis && at.toMillis() > since;
  }).length;
  if (recent >= REPORTS_PER_DAY) return bad(res, 429, `一天最多回報 ${REPORTS_PER_DAY} 則，已經收到你的回報了，謝謝`);

  const now = admin.firestore.Timestamp.now();
  const u = req.user;
  const ref = db.collection(COL.issueReports).doc();
  await ref.set({
    userId: u.uid,
    displayName: u.displayName || '',
    account: u.account || null,
    role: u.role,
    classId: u.classId || null,
    classLabel: u.className ? classLabel(u.grade, u.className) : null,
    body,
    page: clean(req.body && req.body.page, 40) || null,
    userAgent: clean(req.get('user-agent'), 200) || null,
    status: 'new',
    history: [{ status: 'new', note: '', at: now, by: u.uid, byName: u.displayName || '' }],
    createdAt: now,
    updatedAt: now,
  });
  return res.status(201).json({ success: true, message: '已收到你的回報，管理員處理後會在這裡更新進度', id: ref.id });
});

/** GET /api/reports/mine — 自己回報過的問題（最新 20 則） */
const getMyReports = handle('取得我的回報', async (req, res) => {
  const snap = await db.collection(COL.issueReports).where('userId', '==', req.user.uid).get();
  const rows = snap.docs
    .map((d) => presentReport(d.id, d.data()))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 20);
  return res.status(200).json({ success: true, reports: rows });
});

// ── 管理員：公告 ────────────────────────────────────────────────────

/** GET /api/admin/notices — 發布過的公告（含範圍、發布者） */
const adminListNotices = handle('取得公告紀錄', async (req, res) => {
  const snap = await db.collection(COL.notices).orderBy('createdAt', 'desc').limit(100).get();
  // 只列人工發布的；系統自動發的個人通知（獎品發放、回報進度）不放進發布紀錄
  const rows = snap.docs.filter((d) => !d.data().source || d.data().source === 'admin').map((d) => {
    const n = d.data();
    return {
      id: d.id,
      title: n.title,
      body: n.body,
      kind: n.kind || 'announcement',
      // 舊公告沒有 audience 欄位：用 includeParents 推回來
      scopeLabel: ((n.scope && n.scope.label) || '')
        + notices.AUDIENCE_SUFFIX[n.audience || (n.includeParents ? 'both' : 'members')],
      createdAt: toIso(n.createdAt),
      createdByName: n.createdByName || null,
    };
  });
  return res.status(200).json({ success: true, notices: rows });
});

/** POST /api/admin/notices */
const adminPublishNotice = handle('發布公告', async (req, res) => {
  const b = req.body || {};
  const scope = { ...(b.scope || {}) };
  // 個人：可以給 userId，也可以給帳號（學號、Email）
  if (scope.type === 'user' && !scope.userId && scope.account) {
    const u = await findUserByIdentifier(String(scope.account));
    if (!u) return bad(res, 404, '查無此帳號');
    scope.userId = u.id;
  }
  const r = await notices.publishNotice({
    title: b.title,
    body: b.body,
    scope,
    audience: typeof b.audience === 'string' ? b.audience : undefined,
    includeParents: b.includeParents === true,
    kind: 'announcement',
    by: req.user.uid,
    byName: req.user.displayName || null,
  });
  return res.status(201).json({ success: true, message: `已發布給 ${r.scopeLabel}`, id: r.id });
});

/**
 * DELETE /api/admin/notices/:id
 * 刪掉一則公告：所有收件人那邊同時消失（一則公告只存一份），未讀數下次更新就會扣掉。
 */
const adminDeleteNotice = handle('刪除公告', async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return bad(res, 400, '公告編號不正確');
  const ref = db.collection(COL.notices).doc(id);
  const snap = await ref.get();
  if (!snap.exists) return bad(res, 404, '這則公告已經不存在');
  await ref.delete();
  return res.status(200).json({ success: true, message: `已刪除公告「${snap.data().title || ''}」`, id });
});

// ── 管理員：問題回報 ────────────────────────────────────────────────

/** GET /api/admin/reports?status=open|all|new|in_progress|resolved|wontfix */
const adminListReports = handle('取得問題回報', async (req, res) => {
  const want = String(req.query.status || 'open');
  const snap = await db.collection(COL.issueReports).orderBy('createdAt', 'desc').limit(300).get();
  const all = snap.docs.map((d) => presentReport(d.id, d.data(), { forAdmin: true }));
  const rows = all.filter((r) => (want === 'all' ? true : want === 'open' ? r.open : r.status === want));
  const counts = Object.keys(REPORT_STATUS).reduce((m, s) => ({ ...m, [s]: all.filter((r) => r.status === s).length }), {});
  return res.status(200).json({ success: true, reports: rows, counts, statuses: REPORT_STATUS });
});

/** PATCH /api/admin/reports/:id  body: { status, note? } */
const adminUpdateReport = handle('更新問題回報', async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return bad(res, 400, '回報編號不正確');
  const status = String((req.body && req.body.status) || '');
  if (!REPORT_STATUS[status]) return bad(res, 400, `狀態需為：${Object.values(REPORT_STATUS).join('／')}`);
  const note = clean(req.body && req.body.note, 500);
  const ref = db.collection(COL.issueReports).doc(id);
  const updated = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('查無這則回報'), { status: 404 });
    const r = snap.data();
    if (r.status === status && !note) throw Object.assign(new Error(`已經是「${REPORT_STATUS[status]}」`), { status: 409 });
    const now = admin.firestore.Timestamp.now();
    const history = [...(r.history || []), { status, note, at: now, by: req.user.uid, byName: req.user.displayName || '' }];
    tx.update(ref, { status, history, updatedAt: now });
    return { ...r, status, history, updatedAt: now };
  });
  // 通知回報的人（交易已經成立；通知發不出去不影響這次更新）
  const snippet = updated.body.length > 30 ? `${updated.body.slice(0, 30)}…` : updated.body;
  const n = await notices.notifyUser({
    userId: updated.userId,
    title: '🛠 你的問題回報有新進度',
    body: `你回報的「${snippet}」\n目前狀態：${REPORT_STATUS[status]}${note ? `\n管理員說明：${note}` : ''}`,
    source: 'report',
    by: req.user.uid,
    byName: req.user.displayName || null,
  });
  return res.status(200).json({
    success: true,
    message: `已標記為「${REPORT_STATUS[status]}」${n.ok ? '，已通知回報的人' : '（通知沒有發出）'}`,
    notified: n.ok,
    report: presentReport(id, updated, { forAdmin: true }),
  });
});

/** DELETE /api/admin/reports/:id — 刪掉一則問題回報（連同處理歷程）；回報的人那邊也看不到了。 */
const adminDeleteReport = handle('刪除問題回報', async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return bad(res, 400, '回報編號不正確');
  const ref = db.collection(COL.issueReports).doc(id);
  const snap = await ref.get();
  if (!snap.exists) return bad(res, 404, '這則回報已經不存在');
  await ref.delete();
  return res.status(200).json({ success: true, message: '已刪除這則問題回報', id });
});

module.exports = {
  REPORT_STATUS,
  getMyNotices, getUnread, markSeen,
  createReport, getMyReports,
  adminListNotices, adminPublishNotice, adminDeleteNotice,
  adminListReports, adminUpdateReport, adminDeleteReport,
};
