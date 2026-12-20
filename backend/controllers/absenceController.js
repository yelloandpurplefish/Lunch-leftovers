/**
 * 管理員：出缺席登記（資料格式與人數算法見 lib/attendance.js）。
 *
 *   GET    /api/admin/absences?date=     某天各班人數（班級人數、缺席、供餐）與缺席名單。
 *                                        團膳建議供應量用同一套算法，這裡看到的就是匯出檔裡的人數；
 *                                        沒納入供應範圍的班標 included:false，合計不算它
 *   GET    /api/admin/absences/upcoming  今天以後還有效的登記（to >= 今天），未來的也在內
 *   POST   /api/admin/absences           登記：{ classId, from, to?, wholeClass?, userIds?, reason? }
 *                                        一位學生寫一筆；整班寫一筆。這段期間已經登記過的學生略過
 *   DELETE /api/admin/absences/:id       取消一筆登記
 *
 * 供餐人數也是人均剩食的分母：登記或取消之後，那幾天已經記錄的剩食會重算人均
 * （recordController.refreshServings）。已經記錄剩食的日子不能登記整班缺席。
 *
 * 管理員只看得到、改得到自己學校的班級（沒有 schoolId 的資料一律算進來）。
 */
const { db, admin } = require('../config/firebase');
const { COL, ROLES, ABSENCE } = require('../config/schema');
const { today, isYmd, addDays } = require('../lib/dates');
const { classLabel } = require('../lib/roster');
const { schoolClasses, inSupplyScope, absencesOn, headcounts, absenceNote } = require('../lib/attendance');
const { refreshServings, recordedDates } = require('./recordController');

const bad = (res, status, message) => res.status(status).json({ success: false, message });
const fail = (status, message) => Object.assign(new Error(message), { status });
const handle = (label, fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (error) {
    if (error.status && error.status < 500) return bad(res, error.status, error.message);
    console.error(`${label}失敗:`, error);
    return bad(res, 500, `${label}失敗`);
  }
};

const byText = (a, b) => String(a || '').localeCompare(String(b || ''), 'zh-Hant', { numeric: true });
const labelOf = (c) => classLabel(c.grade, c.name) || c.id;
/** 真的存在的日期（擋掉 2026-02-31 這種格式對、日子不存在的）。 */
const realDate = (s) => isYmd(s) && addDays(s, 0) === s;
const dayNum = (s) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10))) / 86400000;
const rangeText = (from, to) => (from === to ? from : `${from} 到 ${to}`);

async function loadStudents(fields = ['classId', 'isActive', 'displayName', 'seatNo']) {
  const snap = await db.collection(COL.users).where('role', '==', ROLES.STUDENT).select(...fields).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

/** 本校的某個班；別校或不存在都當作找不到。 */
async function loadSchoolClass(req, classId) {
  if (!classId) throw fail(400, '請選班級');
  const snap = await db.collection(COL.classes).doc(classId).get();
  const schoolId = req.user.schoolId || null;
  if (!snap.exists || (schoolId && (snap.data().schoolId || null) !== schoolId)) throw fail(404, '查無此班級');
  return { id: snap.id, ...snap.data() };
}

function present(a, student) {
  return {
    id: a.id,
    whole: Boolean(a.wholeClassId),
    userId: a.userId || null,
    displayName: student ? student.displayName || '' : (a.userId ? '（帳號已不存在）' : ''),
    seatNo: student ? student.seatNo || null : null,
    from: a.from,
    to: a.to,
    reason: a.reason || '',
    createdByName: a.createdByName || '',
  };
}

// ── 某天各班人數 ──────────────────────────────────────────────────────

const dayView = handle('取得出缺席', async (req, res) => {
  const date = realDate(req.query.date) ? req.query.date : today();
  const [classes, students, absences] = await Promise.all([
    schoolClasses(req.user.schoolId || null),
    loadStudents(),
    absencesOn(date),
  ]);
  const studentById = new Map(students.map((s) => [s.id, s]));
  const counts = headcounts(classes, students, absences);

  const rows = classes.map((c) => {
    const k = counts.get(c.id);
    const list = absences
      .filter((a) => (a.wholeClassId ? a.wholeClassId === c.id : k.absentees.has(a.userId)))
      .map((a) => present(a, studentById.get(a.userId)))
      .sort((a, b) => Number(b.whole) - Number(a.whole) || byText(a.seatNo, b.seatNo));
    return {
      classId: c.id, label: labelOf(c), grade: c.grade || '', included: inSupplyScope(c),
      enrolled: k.enrolled, absent: k.absent, servings: k.servings, note: absenceNote(k), absences: list,
    };
  }).filter((r) => r.enrolled > 0 || r.absences.length)
    .sort((a, b) => byText(a.label, b.label));

  const sum = (f) => rows.filter((r) => r.included).reduce((t, r) => t + r[f], 0);
  return res.status(200).json({
    success: true,
    date,
    classes: rows,
    totals: { enrolled: sum('enrolled'), absent: sum('absent'), servings: sum('servings') },
  });
});

// ── 今天以後的登記 ────────────────────────────────────────────────────

const listUpcoming = handle('取得缺席登記', async (req, res) => {
  const from = today();
  const [snap, classes] = await Promise.all([
    db.collection(COL.absences).where('to', '>=', from).get(),
    schoolClasses(req.user.schoolId || null),
  ]);
  const classById = new Map(classes.map((c) => [c.id, c]));
  const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((a) => classById.has(a.classId));

  const uids = [...new Set(docs.map((a) => a.userId).filter(Boolean))];
  const users = new Map();
  for (let i = 0; i < uids.length; i += 100) {
    const snaps = await db.getAll(...uids.slice(i, i + 100).map((id) => db.collection(COL.users).doc(id)),
      { fieldMask: ['displayName', 'seatNo', 'classId'] });
    snaps.forEach((s) => { if (s.exists) users.set(s.id, s.data()); });
  }

  const rows = docs.map((a) => {
    const u = users.get(a.userId);
    // 學生轉班後，登記跟著人走：顯示他現在的班
    const c = classById.get((u && u.classId) || a.classId) || classById.get(a.classId);
    return { ...present(a, u), classId: c.id, classLabel: labelOf(c) };
  }).sort((a, b) => byText(a.from, b.from) || byText(a.classLabel, b.classLabel)
    || Number(b.whole) - Number(a.whole) || byText(a.seatNo, b.seatNo));

  return res.status(200).json({ success: true, from, absences: rows, reasons: ABSENCE.reasons });
});

// ── 登記 ─────────────────────────────────────────────────────────────

const createAbsences = handle('登記缺席', async (req, res) => {
  const b = req.body || {};
  const from = String(b.from || '');
  const to = String(b.to || b.from || '');
  if (!realDate(from) || !realDate(to)) return bad(res, 400, '請選日期');
  if (to < from) return bad(res, 400, '結束日期不能早於開始日期');
  const days = dayNum(to) - dayNum(from) + 1;
  if (days > ABSENCE.maxDays) return bad(res, 400, `一次最多登記 ${ABSENCE.maxDays} 天；更長的請把帳號停用`);
  const now = today();
  if (dayNum(from) < dayNum(now) - ABSENCE.maxOffsetDays || dayNum(to) > dayNum(now) + ABSENCE.maxOffsetDays) {
    return bad(res, 400, '日期離今天太遠（前後一年內）');
  }
  const reason = String(b.reason || '').replace(/\s+/g, ' ').trim();
  if (reason.length > ABSENCE.reasonMax) return bad(res, 400, `原因最多 ${ABSENCE.reasonMax} 個字`);

  const klass = await loadSchoolClass(req, String(b.classId || ''));
  const label = labelOf(klass);
  const base = {
    classId: klass.id, from, to, reason,
    createdBy: req.user.uid, createdByName: req.user.displayName || '',
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  const existing = (await db.collection(COL.absences).where('classId', '==', klass.id).get()).docs.map((d) => d.data());
  const covered = (a) => a.from <= from && a.to >= to;

  if (b.wholeClass === true) {
    if (existing.some((a) => a.wholeClassId === klass.id && covered(a))) {
      return bad(res, 409, `${label} 全班 ${rangeText(from, to)} 已經登記過缺席`);
    }
    const recorded = await recordedDates(klass.id, from, to);
    if (recorded.length) {
      return bad(res, 409, `${label} ${recorded.join('、')} 已經記錄剩食，不能登記全班缺席；`
        + '那天真的沒吃，請先到「班級」重設那天的紀錄');
    }
    const ref = await db.collection(COL.absences).add({ ...base, userId: null, wholeClassId: klass.id });
    return res.status(201).json({
      success: true, created: 1, skipped: 0, ids: [ref.id],
      message: `已登記 ${label} 全班 ${rangeText(from, to)} 缺席`,
    });
  }

  const userIds = [...new Set((Array.isArray(b.userIds) ? b.userIds : []).map(String).filter(Boolean))];
  if (!userIds.length) return bad(res, 400, '請勾選缺席的學生，或選「全班」');
  if (userIds.length > 200) return bad(res, 400, '一次最多 200 位');
  const snaps = await db.getAll(...userIds.map((id) => db.collection(COL.users).doc(id)),
    { fieldMask: ['role', 'classId', 'isActive', 'displayName'] });
  const notHere = snaps.filter((s) => !s.exists || s.data().role !== ROLES.STUDENT
    || s.data().classId !== klass.id || s.data().isActive === false);
  if (notHere.length) return bad(res, 400, `有 ${notHere.length} 位不是 ${label} 的在籍學生，請重新整理名單`);

  const fresh = userIds.filter((id) => !existing.some((a) => a.userId === id && covered(a)));
  if (fresh.length) {
    const batch = db.batch();
    fresh.forEach((id) => batch.set(db.collection(COL.absences).doc(), { ...base, userId: id, wholeClassId: null }));
    await batch.commit();
  }
  const skipped = userIds.length - fresh.length;
  if (!fresh.length) return bad(res, 409, `勾選的學生 ${rangeText(from, to)} 都已經登記過缺席`);
  const refreshed = await refreshServings(klass.id, from, to);
  return res.status(201).json({
    success: true, created: fresh.length, skipped, refreshed,
    message: `已登記 ${label} ${fresh.length} 位學生 ${rangeText(from, to)} 缺席`
      + (skipped ? `；${skipped} 位這段期間已經登記過，略過` : '')
      + (refreshed ? `；${refreshed} 天已記錄的人均剩食已照新人數重算` : ''),
  });
});

// ── 取消 ─────────────────────────────────────────────────────────────

const deleteAbsence = handle('取消缺席登記', async (req, res) => {
  const ref = db.collection(COL.absences).doc(String(req.params.id));
  const snap = await ref.get();
  if (!snap.exists) return bad(res, 404, '找不到這筆登記（可能已經取消）');
  await loadSchoolClass(req, snap.data().classId);
  await ref.delete();
  const a = snap.data();
  // 學生轉過班的話，兩個班都重算（登記時的班、現在的班）
  const classIds = new Set([a.classId]);
  if (a.userId) {
    const u = await db.collection(COL.users).doc(a.userId).get();
    if (u.exists && u.data().classId) classIds.add(u.data().classId);
  }
  let refreshed = 0;
  for (const id of classIds) refreshed += await refreshServings(id, a.from, a.to);
  return res.status(200).json({
    success: true, refreshed,
    message: `已取消 ${rangeText(a.from, a.to)} 的缺席登記`
      + (refreshed ? `；${refreshed} 天已記錄的人均剩食已照新人數重算` : ''),
  });
});

module.exports = { dayView, listUpcoming, createAbsences, deleteAbsence };
