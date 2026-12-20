/**
 * 刪除帳號與班級——連同所有相關資料一起刪乾淨。
 *
 * ## 為什麼要「連同」
 *
 * 這個系統到處都是「以 classId / userId 交叉參照」的資料：幣的總帳、餐盤、兌換、抽獎、
 * 家長簽到、稱重場次、各菜剩餘量、裝置讀數、公告。只刪本體，那些資料不會跟著消失，
 * 只會變成指向不存在對象的孤兒——排行、統計、資料檢查會靜靜地算錯。
 * 所以每一種參照都列在下面，刪的時候一起處理。
 *
 * 以前有歷史紀錄就拒絕刪除、只能停用；現在可以刪，但前端會先列出「會刪掉什麼」（preview），
 * 管理員還要再輸入自己的密碼才會真的刪（見 adminRosterController）。只是暫時不讓人登入，請用「停用」。
 *
 * ## 帳號（purgeUser）
 *   刪掉    ESG 幣總帳、餐盤、任務／問卷、兌換、抽獎、家長簽到、問題回報、發給他的個人通知、缺席登記、
 *           帳號保留表（帳號名稱可以重新使用）、帳號本身；餘額一併作廢
 *   學生    綁定他的家長帳號一起刪（家長帳號只為了這個孩子存在，一位學生只綁一位家長）
 *   待領取  還沒發出去的獎品把庫存補回（商品、獎池）
 *   清指標  班級的導師／午餐長、家長↔學生綁定、大獎公告
 *   不動    他發布的公告、他經手處理的別人的紀錄（那是別人的資料）
 *
 * ## 班級（purgeClass）
 *   學生    一個一個照上面刪（含家長）
 *   老師等  帳號保留，班級清空
 *   刪掉    稱重場次、各菜剩餘量、這班秤的讀數、發給這班的公告、整班的缺席登記、班級本身
 *   秤      解除綁定（裝置保留，之後可以綁到別班）
 *
 * ## 不是一個 transaction
 * 資料可能上千筆，超過單一 transaction 的上限。順序是「先附屬資料、最後才本體」：
 * 中途失敗時本體還在，再按一次刪除就會從剩下的繼續。補庫存逐筆在 transaction 裡把那筆標成 voided，
 * 重試不會補兩次。
 */
const { db, admin } = require('./../config/firebase');
const { COL, ROLES } = require('./../config/schema');

const serverTime = () => admin.firestore.FieldValue.serverTimestamp();

/** 數某個查詢有幾筆（只要筆數，用 count() 省讀取量）。value 是陣列時用 in。 */
async function countWhere(collection, field, value) {
  const q = Array.isArray(value)
    ? db.collection(collection).where(field, 'in', value)
    : db.collection(collection).where(field, '==', value);
  try {
    const snap = await q.count().get();
    return snap.data().count;
  } catch (error) {
    const snap = await q.limit(500).get();
    return snap.size;
  }
}

/** 一串 id 的筆數（in 一次最多 30 個，切塊加總）。 */
async function countIn(collection, field, values) {
  let total = 0;
  for (let i = 0; i < values.length; i += 30) total += await countWhere(collection, field, values.slice(i, i + 30));
  return total;
}

/**
 * 分批刪除一個查詢的全部結果。
 * Firestore 單次 batch 上限 500，所以要切塊；而且刪除期間不該一次讀進全部文件。
 */
async function deleteByQuery(collection, field, value, { chunk = 300 } = {}) {
  let removed = 0;
  for (;;) {
    const snap = await db.collection(collection).where(field, '==', value).limit(chunk).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    removed += snap.size;
    if (snap.size < chunk) break;
  }
  return removed;
}

/** 屬於一個人的資料（刪帳號時一起刪）。同一個 label 的筆數會加在一起顯示。 */
const USER_DATA = [
  { col: COL.coinTx, field: 'ownerId', label: 'ESG 幣總帳分錄' },
  { col: COL.plateScans, field: 'userId', label: '餐盤紀錄' },
  { col: COL.taskRecords, field: 'userId', label: '任務／問卷紀錄' },
  { col: COL.exchangeRecords, field: 'userId', label: '兌換紀錄' },
  { col: COL.lotteryRecords, field: 'userId', label: '抽獎紀錄' },
  { col: COL.parentSignIns, field: 'studentId', label: '家長簽到紀錄' },
  { col: COL.parentSignIns, field: 'parentId', label: '家長簽到紀錄' },
  { col: COL.issueReports, field: 'userId', label: '問題回報' },
  { col: COL.notices, field: 'scope.userId', label: '個人通知' },
  // 家長分享物資的登記（含家長姓名）。已加入獎池的獎品留著：那是學校的東西，獎品上沒有家長的資料
  { col: COL.donations, field: 'parentUserId', label: '分享物資登記' },
  { col: COL.absences, field: 'userId', label: '缺席登記' },
];

/** 屬於一個班的資料（刪班級時一起刪）。 */
const CLASS_DATA = [
  { col: COL.mealSessions, field: 'classId', label: '稱重場次' },
  { col: COL.dishLeftovers, field: 'classId', label: '各菜剩餘量紀錄' },
  { col: COL.deviceReadings, field: 'classId', label: '秤的讀數' },
  { col: COL.notices, field: 'scope.classId', label: '發給這班的公告' },
  // 整班的缺席登記；學生個人的登記跟著帳號刪（上面 USER_DATA）
  { col: COL.absences, field: 'wholeClassId', label: '整班缺席登記' },
];

/** 把 [{label,count}] 依 label 加總、拿掉 0。 */
function tally(rows) {
  const m = new Map();
  rows.forEach(({ label, count }) => m.set(label, (m.get(label) || 0) + count));
  return [...m.entries()].filter(([, n]) => n > 0).map(([label, count]) => ({ label, count }));
}

const brief = (id, u) => ({ userId: id, displayName: u.displayName || '', account: u.account || u.email || null, role: u.role });

/** 綁定這位學生的家長帳號。 */
async function boundParents(studentId) {
  const snap = await db.collection(COL.users).where('boundStudentId', '==', studentId).get();
  return snap.docs.filter((d) => d.data().role === ROLES.PARENT);
}

/** 待領取（還沒發出去）的兌換與抽獎。 */
async function pendingRewards(userId) {
  const [ex, lo] = await Promise.all([
    db.collection(COL.exchangeRecords).where('userId', '==', userId).get(),
    db.collection(COL.lotteryRecords).where('userId', '==', userId).get(),
  ]);
  const pending = (d) => d.data().status === 'pending';
  return { exchanges: ex.docs.filter(pending), lotteries: lo.docs.filter(pending) };
}

// ── 預覽：會刪掉什麼 ─────────────────────────────────────────────────

async function userPreview(userId) {
  const snap = await db.collection(COL.users).doc(userId).get();
  if (!snap.exists) return null;
  const u = snap.data();
  const [counts, parents, pending] = await Promise.all([
    Promise.all(USER_DATA.map(async (d) => ({ label: d.label, count: await countWhere(d.col, d.field, userId) }))),
    u.role === ROLES.STUDENT ? boundParents(userId) : Promise.resolve([]),
    pendingRewards(userId),
  ]);
  const [leaderOf, homeroomOf] = await Promise.all([
    db.collection(COL.classes).where('lunchLeaderUserId', '==', userId).get(),
    db.collection(COL.classes).where('teacherUserId', '==', userId).get(),
  ]);
  return {
    target: brief(userId, u),
    balance: Number(u.esgCoin || 0),
    records: tally(counts),
    parents: parents.map((p) => brief(p.id, p.data())),
    pendingRewards: pending.exchanges.length + pending.lotteries.length,
    unassigned: [
      ...leaderOf.docs.map((d) => ({ classId: d.id, as: '午餐長' })),
      ...homeroomOf.docs.map((d) => ({ classId: d.id, as: '導師' })),
    ],
  };
}

async function classPreview(classId) {
  const snap = await db.collection(COL.classes).doc(classId).get();
  if (!snap.exists) return null;
  const members = (await db.collection(COL.users).where('classId', '==', classId).get()).docs;
  const students = members.filter((d) => d.data().role === ROLES.STUDENT);
  const ids = students.map((d) => d.id);
  const parentIds = new Set();
  for (let i = 0; i < ids.length; i += 30) {
    const ps = await db.collection(COL.users).where('boundStudentId', 'in', ids.slice(i, i + 30)).get();
    ps.docs.filter((d) => d.data().role === ROLES.PARENT).forEach((d) => parentIds.add(d.id));
  }
  const kept = members.filter((d) => d.data().role !== ROLES.STUDENT && !parentIds.has(d.id));
  const [studentRecords, classRecords, devices] = await Promise.all([
    ids.length ? Promise.all(USER_DATA.map(async (d) => ({ label: d.label, count: await countIn(d.col, d.field, ids) }))) : [],
    Promise.all(CLASS_DATA.map(async (d) => ({ label: d.label, count: await countWhere(d.col, d.field, classId) }))),
    countWhere(COL.devices, 'classId', classId),
  ]);
  return {
    target: { classId, grade: snap.data().grade || null, name: snap.data().name || null },
    students: students.length,
    parents: parentIds.size,
    balance: students.reduce((s, d) => s + (Number(d.data().esgCoin) || 0), 0),
    studentRecords: tally(studentRecords),
    classRecords: tally(classRecords),
    kept: kept.map((d) => brief(d.id, d.data())),
    devices,
  };
}

// ── 真的刪 ─────────────────────────────────────────────────────────

/** 待領取的獎品還在學校手上：庫存補回去，那筆標成 voided（重試不會補兩次）。 */
async function restorePendingStock(userId) {
  const { exchanges, lotteries } = await pendingRewards(userId);
  let restored = 0;
  const restore = (recRef, itemRef, reactivate) => db.runTransaction(async (tx) => {
    const [rec, item] = await Promise.all([tx.get(recRef), itemRef ? tx.get(itemRef) : Promise.resolve(null)]);
    if (!rec.exists || rec.data().status !== 'pending') return;
    if (item && item.exists) {
      const it = item.data();
      if (it.stock !== null && it.stock !== undefined && Number.isSafeInteger(Number(it.stock))) {
        const stock = Number(it.stock);
        tx.update(itemRef, { stock: stock + 1, ...(reactivate && stock === 0 ? { isActive: true } : {}) });
        restored++;
      }
    }
    tx.update(recRef, { status: 'voided', voidedAt: serverTime() });
  });
  for (const d of exchanges) {
    const itemId = d.data().itemId;
    await restore(d.ref, itemId ? db.collection(COL.rewardItems).doc(itemId) : null, true);
  }
  for (const d of lotteries) {
    const prizeId = d.data().prizeId;
    await restore(d.ref, prizeId ? db.collection(COL.lotteryPrizes).doc(prizeId) : null, false);
  }
  return { pending: exchanges.length + lotteries.length, restored };
}

/**
 * 刪一個帳號與屬於他的全部資料。帳號已經不在就回 null（重試、或被別的刪除帶走了）。
 * @returns {{target, records:Array, parents:Array, pendingRewards:number, stockRestored:number, balance:number}}
 */
async function purgeUser(userId) {
  const ref = db.collection(COL.users).doc(userId);
  const snap = await ref.get();
  if (!snap.exists) return null;
  const u = snap.data();

  // 學生：家長帳號一起刪（先刪家長，他的簽到等資料走同一套）
  const parents = [];
  if (u.role === ROLES.STUDENT) {
    for (const p of await boundParents(userId)) {
      const r = await purgeUser(p.id);
      if (r) parents.push(r.target);
    }
  }

  const stock = await restorePendingStock(userId);

  const records = [];
  for (const d of USER_DATA) records.push({ label: d.label, count: await deleteByQuery(d.col, d.field, userId) });

  // 指向他的指標
  const batch = db.batch();
  const [leaderOf, homeroomOf, announcement] = await Promise.all([
    db.collection(COL.classes).where('lunchLeaderUserId', '==', userId).get(),
    db.collection(COL.classes).where('teacherUserId', '==', userId).get(),
    db.collection('lottery_announcements').doc('latest').get(),
  ]);
  leaderOf.docs.forEach((d) => batch.set(d.ref, { lunchLeaderUserId: null, updatedAt: serverTime() }, { merge: true }));
  homeroomOf.docs.forEach((d) => batch.set(d.ref, { teacherUserId: null, updatedAt: serverTime() }, { merge: true }));
  if (announcement.exists && announcement.data().userId === userId) batch.delete(announcement.ref);
  if (u.role === ROLES.PARENT && u.boundStudentId) {
    const s = await db.collection(COL.users).doc(u.boundStudentId).get();
    if (s.exists && s.data().parentUserId === userId) batch.set(s.ref, { parentUserId: null }, { merge: true });
  }
  // 帳號保留表（只刪指向自己的那一筆，帳號名稱才能重新使用）與本體：最後才做
  for (const key of [u.account, u.email].filter(Boolean).map((v) => String(v).toLowerCase())) {
    const idx = await db.collection(COL.accountIndex).doc(key).get();
    if (idx.exists && idx.data().userId === userId) batch.delete(idx.ref);
  }
  batch.delete(ref);
  await batch.commit();

  return {
    target: brief(userId, u),
    balance: Number(u.esgCoin || 0),
    records: tally(records),
    parents,
    pendingRewards: stock.pending,
    stockRestored: stock.restored,
  };
}

/** 刪一個班級：學生（含家長）連同全部資料刪掉，其他帳號保留、班級清空，班級的紀錄刪掉，秤解除綁定。 */
async function purgeClass(classId) {
  const ref = db.collection(COL.classes).doc(classId);
  const snap = await ref.get();
  if (!snap.exists) return null;

  const students = (await db.collection(COL.users).where('classId', '==', classId).get()).docs
    .filter((d) => d.data().role === ROLES.STUDENT);
  const removedStudents = [];
  let parents = 0;
  let balance = 0;
  let stockRestored = 0;
  const studentRecords = [];
  // 一次 4 位：一整班一位一位刪要好幾十秒；全部同時開又會一次打出幾百個查詢
  for (let i = 0; i < students.length; i += 4) {
    const done = await Promise.all(students.slice(i, i + 4).map((s) => purgeUser(s.id)));
    for (const r of done.filter(Boolean)) {
      removedStudents.push(r.target);
      parents += r.parents.length;
      balance += r.balance;
      stockRestored += r.stockRestored;
      studentRecords.push(...r.records);
    }
  }

  // 還掛在這班的其他帳號（老師、改綁到別班孩子的家長…）：保留，班級清空
  const rest = (await db.collection(COL.users).where('classId', '==', classId).get()).docs;
  for (let i = 0; i < rest.length; i += 400) {
    const batch = db.batch();
    rest.slice(i, i + 400).forEach((d) => batch.set(d.ref, { classId: null, className: null, updatedAt: serverTime() }, { merge: true }));
    await batch.commit();
  }

  // 綁在這班的秤：解除綁定，設定版本 +1 讓裝置下次同步時知道
  const devices = (await db.collection(COL.devices).where('classId', '==', classId).get()).docs;
  if (devices.length) {
    const batch = db.batch();
    devices.forEach((d) => batch.set(d.ref, {
      classId: null, className: null, configVersion: admin.firestore.FieldValue.increment(1), updatedAt: serverTime(),
    }, { merge: true }));
    await batch.commit();
  }

  const classRecords = [];
  for (const d of CLASS_DATA) classRecords.push({ label: d.label, count: await deleteByQuery(d.col, d.field, classId) });

  await ref.delete();
  return {
    target: { classId, grade: snap.data().grade || null, name: snap.data().name || null },
    students: removedStudents.length,
    parents,
    balance,
    stockRestored,
    studentRecords: tally(studentRecords),
    classRecords: tally(classRecords),
    kept: rest.map((d) => brief(d.id, d.data())),
    devicesUnbound: devices.length,
  };
}

/** 裝置的依賴：只有讀數，而讀數本身帶 classId + date，拿掉裝置仍有意義。 */
async function deviceDependencies(deviceId) {
  const readings = await countWhere(COL.deviceReadings, 'deviceId', deviceId);
  return { readings };
}

module.exports = {
  countWhere,
  deleteByQuery,
  deviceDependencies,
  userPreview,
  classPreview,
  purgeUser,
  purgeClass,
  USER_DATA,
  CLASS_DATA,
};
