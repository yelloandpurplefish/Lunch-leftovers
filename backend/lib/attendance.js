/**
 * 出缺席：哪些學生（或整班）哪幾天不在學校吃午餐。
 *
 * 管理員在面板「出缺席」分頁登記（controllers/absenceController.js），可以登記未來的日期。
 * 同一個 headcounts() 算出的「供餐人數」（班級人數 − 缺席）用在三個地方，數字一定一致：
 *   · 團膳建議供應量（controllers/exportController.js）
 *   · 面板「出缺席」的某天各班人數
 *   · 人均剩食的分母（controllers/recordController.js 記錄剩食時寫進場次的 servings）
 *
 * 團膳建議供應量只列「納入範圍」的班：classes/{id}.supplyExcluded 為 true 的班不列（預設納入，
 * 新建的班也是納入）。管理員在面板「報表」設定。
 *
 * 一筆登記 absences/{自動 id}：
 *   一位學生  { userId, classId, wholeClassId: null,    from, to, reason, createdBy, createdByName, createdAt }
 *   整班      { userId: null, classId, wholeClassId: classId, from, to, reason, … }
 * from、to 是台灣的日曆日 YYYY-MM-DD（含頭含尾）。
 * wholeClassId 只為了刪班級時找得到整班的登記；學生自己的登記跟著帳號刪（見 lib/deletion.js）。
 */
const { db } = require('../config/firebase');
const { COL, ROLES } = require('../config/schema');

/** 這班有沒有納入團膳建議供應量的範圍（預設納入）。 */
const inSupplyScope = (c) => c.supplyExcluded !== true;

/** 管理員所在學校的班級（沒有 schoolId 的資料一律算進來，跟年級統計同一套規則）。 */
async function schoolClasses(schoolId) {
  return (await db.collection(COL.classes).get()).docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((c) => !schoolId || (c.schoolId || null) === schoolId);
}

/** 某天有效的登記。to >= date 走單欄位索引，from <= date 在記憶體篩（還沒結束的登記不會多）。 */
async function absencesOn(date) {
  const snap = await db.collection(COL.absences).where('to', '>=', date).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((a) => a.from <= date);
}

/**
 * 每班這天幾人吃午餐。
 *   classes   [{ id, headcount }]
 *   students  [{ id, classId, isActive }]（學生帳號）
 *   absences  absencesOn(date) 的結果
 * 回傳 Map classId → {
 *   enrolled    班級人數；名冊上的在籍學生比較多時用名冊（人數沒更新）
 *   absentees   Map 缺席學生 userId → 原因（同一人有兩筆重疊的登記只算一次，原因取先讀到的）
 *   whole       整班缺席時 { id, reason }，否則 null
 *   absent      缺席人數（整班缺席＝enrolled）
 *   servings    供餐人數＝enrolled − absent
 * }
 * 缺席的學生依他「現在」所在的班扣（轉班後登記跟著人走）；停用的帳號不算在籍，也不扣。
 */
function headcounts(classes, students, absences) {
  const classOf = new Map();
  const registered = new Map();
  students.forEach((s) => {
    if (s.isActive === false || !s.classId) return;
    classOf.set(s.id, s.classId);
    registered.set(s.classId, (registered.get(s.classId) || 0) + 1);
  });

  const out = new Map(classes.map((c) => [c.id, {
    enrolled: Math.max(Number(c.headcount) || 0, registered.get(c.id) || 0),
    absentees: new Map(),
    whole: null,
  }]));

  absences.forEach((a) => {
    if (a.wholeClassId) {
      const k = out.get(a.wholeClassId);
      if (k && !k.whole) k.whole = { id: a.id, reason: a.reason || '' };
      return;
    }
    const k = out.get(classOf.get(a.userId));
    if (k && !k.absentees.has(a.userId)) k.absentees.set(a.userId, a.reason || '');
  });

  out.forEach((k) => {
    k.absent = k.whole ? k.enrolled : k.absentees.size;
    k.servings = k.enrolled - k.absent;
  });
  return out;
}

/**
 * 一個班某天的人數（記錄剩食時用）。班級不存在回 null。
 * 跟 headcounts() 同一套算法，只讀這一班的學生。
 */
async function classServings(classId, date) {
  const [classSnap, membersSnap, absences] = await Promise.all([
    db.collection(COL.classes).doc(classId).get(),
    db.collection(COL.users).where('classId', '==', classId).select('role', 'isActive').get(),
    absencesOn(date),
  ]);
  if (!classSnap.exists) return null;
  const students = membersSnap.docs.filter((d) => d.data().role === ROLES.STUDENT)
    .map((d) => ({ id: d.id, classId, isActive: d.data().isActive }));
  return headcounts([{ id: classId, ...classSnap.data() }], students, absences).get(classId);
}

/** 缺席原因的摘要：「病假 2、事假 1」；整班缺席是「全班缺席：校外教學」。沒有缺席回空字串。 */
function absenceNote(k) {
  if (k.whole) return `全班缺席${k.whole.reason ? `：${k.whole.reason}` : ''}`;
  if (!k.absentees.size) return '';
  const byReason = new Map();
  k.absentees.forEach((reason) => {
    const r = reason || '未填原因';
    byReason.set(r, (byReason.get(r) || 0) + 1);
  });
  return [...byReason.entries()].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r} ${n}`).join('、');
}

module.exports = { schoolClasses, inSupplyScope, absencesOn, headcounts, classServings, absenceNote };
