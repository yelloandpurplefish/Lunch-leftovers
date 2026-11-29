/**
 * 系統公告與個人通知（同一套）。
 *
 * ## 怎麼決定誰收得到
 *
 * 一則公告只存一份，身上帶著「收件鍵」audienceKeys；每位使用者也算得出自己的收件鍵，
 * 兩邊有交集就收得到（Firestore 的 array-contains-any）。不必替每個人各寫一份：
 * 發給全校 1000 人也只寫一筆，轉班、換家長之後自然看到新範圍的公告。
 *
 *   範圍            公告的鍵                       誰有這個鍵
 *   全系統          all                            所有非家長帳號
 *   ＋含家長        all:parents                    所有家長
 *   某年級          grade:3                        3 年級的學生與老師
 *   ＋含家長        grade:3:parents                孩子在 3 年級的家長
 *   某班            class:cls-302                  302 班的學生與老師
 *   ＋含家長        class:cls-302:parents          孩子在 302 班的家長
 *   某個人          user:<uid>                     那個帳號本人
 *   ＋含家長        user:<uid>:parents             那位學生的家長
 *
 * 收件對象（audience）三選一：
 *   members  學生與老師（範圍本身的鍵）
 *   both     學生、老師與家長（兩種鍵都放）
 *   parents  只發家長（只放 :parents 的鍵）
 *
 * 家長的孩子以「兩邊都對得上的綁定」為準（lib/roster.js 的 boundStudentOf）。
 *
 * ## 個人通知
 *
 * 程式裡要通知某個人，呼叫 notifyUser({ userId, title, body, source })，
 * 就會出現在他的通知裡、亮綠點。目前用在：
 *   · 獎品標記「已發放」         source: 'reward'（controllers/rewardController.js）
 *   · 問題回報的處理階段有更新   source: 'report'（controllers/noticeController.js）
 * 自動發的通知不會出現在管理員的「發布紀錄」（那裡只放人工發布的公告）。
 *
 * ## 未讀
 *
 * 每個人記一個 noticesSeenAt（打開通知面板的時間）；比它新的公告就是未讀。
 * 首頁每分鐘自動更新時只算數量（count 查詢，每一千筆才算一次讀取），不把整串公告讀回來。
 */
const { db, admin } = require('../config/firebase');
const { COL, ROLES } = require('../config/schema');
const { boundStudentOf, classLabel } = require('./roster');

const SCOPES = ['all', 'grade', 'class', 'user'];
const AUDIENCES = ['members', 'both', 'parents'];
const AUDIENCE_SUFFIX = { members: '', both: '（含家長）', parents: '（只發家長）' };
const TITLE_MAX = 60;
const BODY_MAX = 2000;
const LIST_LIMIT = 30;

const fail = (status, message) => Object.assign(new Error(message), { status });
const serverTime = () => admin.firestore.FieldValue.serverTimestamp();

/** 一則公告的收件鍵。 */
function keysForScope(scope, audience = 'members') {
  let base;
  switch (scope.type) {
    case 'all': base = 'all'; break;
    case 'grade': base = `grade:${scope.grade}`; break;
    case 'class': base = `class:${scope.classId}`; break;
    case 'user': base = `user:${scope.userId}`; break;
    default: throw fail(400, '未知的發布範圍');
  }
  if (audience === 'parents') return [`${base}:parents`];
  if (audience === 'both') return [base, `${base}:parents`];
  return [base];
}

/** 一個使用者的收件鍵（最多 5 個，遠低於 array-contains-any 的 30 個上限）。 */
async function keysForUser(user) {
  const uid = user.uid || user.id;
  if (user.role === ROLES.PARENT) {
    const keys = ['all:parents', `user:${uid}`];
    const child = await boundStudentOf(user);
    if (child) {
      keys.push(`user:${child.id}:parents`);
      if (child.classId) keys.push(`class:${child.classId}:parents`);
      if (child.grade) keys.push(`grade:${child.grade}:parents`);
    }
    return keys;
  }
  const keys = ['all', `user:${uid}`];
  if (user.classId) keys.push(`class:${user.classId}`);
  if (user.grade) keys.push(`grade:${user.grade}`);
  return keys;
}

/**
 * 驗證並解析發布範圍。
 * @param {{type:string, grade?:string, classId?:string, userId?:string}} raw
 * @returns {Promise<{type, grade?, classId?, userId?, label:string}>}
 */
async function resolveScope(raw) {
  const type = String((raw && raw.type) || '').trim();
  if (!SCOPES.includes(type)) throw fail(400, '請選擇發布範圍（全系統、年級、班級或個人）');
  if (type === 'all') return { type, label: '全系統' };
  if (type === 'grade') {
    const grade = String(raw.grade || '').trim();
    if (!/^[0-9A-Za-z一-龥]{1,8}$/.test(grade)) throw fail(400, '請選擇年級');
    const any = await db.collection(COL.classes).where('grade', '==', grade).limit(1).get();
    if (any.empty) throw fail(404, `沒有 ${grade} 年級的班級`);
    return { type, grade, label: `${grade} 年級` };
  }
  if (type === 'class') {
    const classId = String(raw.classId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(classId)) throw fail(400, '請選擇班級');
    const snap = await db.collection(COL.classes).doc(classId).get();
    if (!snap.exists) throw fail(404, '查無此班級');
    return { type, classId, label: classLabel(snap.data().grade, snap.data().name) || classId };
  }
  const userId = String(raw.userId || '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(userId)) throw fail(400, '請指定要通知的帳號');
  const snap = await db.collection(COL.users).doc(userId).get();
  if (!snap.exists) throw fail(404, '查無此帳號');
  const u = snap.data();
  return { type, userId, role: u.role, label: `${u.displayName || userId}${u.account ? `（${u.account}）` : ''}` };
}

/**
 * 發布一則公告或個人通知。回傳新公告的 id。
 * @param {{title:string, body:string, scope:object, includeParents?:boolean,
 *          kind?:'announcement'|'personal', by?:string|null, byName?:string|null}} p
 */
async function publishNotice({ title, body, scope, audience, includeParents = false, kind = 'announcement', by = null, byName = null, source = 'admin' }) {
  const t = String(title || '').trim();
  const b = String(body || '').replace(/\r\n/g, '\n').trim();
  if (!t) throw fail(400, '請填寫標題');
  if (t.length > TITLE_MAX) throw fail(400, `標題最多 ${TITLE_MAX} 字`);
  if (!b) throw fail(400, '請填寫內容');
  if (b.length > BODY_MAX) throw fail(400, `內容最多 ${BODY_MAX} 字`);
  const s = await resolveScope(scope);
  // 舊的呼叫方式（includeParents）照樣可以用
  let aud = audience || (includeParents ? 'both' : 'members');
  if (!AUDIENCES.includes(aud)) throw fail(400, '收件對象需為：學生與老師／含家長／只發家長');
  // 家長只對學生有意義：發給單一個人時，那個人要是學生
  if (s.type === 'user' && s.role !== ROLES.STUDENT) {
    if (aud === 'parents') throw fail(400, '只發家長時，對象要是學生（會發給他的家長）');
    aud = 'members';
  }
  const ref = db.collection(COL.notices).doc();
  await ref.set({
    title: t,
    body: b,
    kind: kind === 'personal' ? 'personal' : 'announcement',
    scope: { type: s.type, grade: s.grade || null, classId: s.classId || null, userId: s.userId || null, label: s.label },
    audience: aud,
    includeParents: aud !== 'members',
    audienceKeys: keysForScope(s, aud),
    createdAt: serverTime(),
    createdBy: by,
    createdByName: byName,
    // admin＝管理員在面板發布；其他（reward、report…）是系統自動發的個人通知
    source: String(source || 'admin').slice(0, 20),
  });
  return { id: ref.id, scopeLabel: s.label + AUDIENCE_SUFFIX[aud] };
}

/**
 * 發一則個人通知給某個帳號。**不會丟例外**：通知是附帶的，發不出去（例如帳號已刪除）
 * 不該讓已經完成的發放或回報更新跟著失敗，只記在日誌。
 * @returns {Promise<{ok:boolean, id?:string}>}
 */
async function notifyUser({ userId, title, body, source, by = null, byName = null }) {
  try {
    const r = await publishNotice({
      title, body, scope: { type: 'user', userId }, kind: 'personal', by, byName, source,
    });
    return { ok: true, id: r.id };
  } catch (error) {
    console.error(`個人通知沒有發出（${source}，${userId}）:`, error.message);
    return { ok: false };
  }
}

const toIso = (v) => (v && v.toDate ? v.toDate().toISOString() : null);
const seenAtOf = (userDoc) => (userDoc && userDoc.noticesSeenAt && userDoc.noticesSeenAt.toDate
  ? userDoc.noticesSeenAt.toDate() : new Date(0));

/** 這個人看得到的公告（最新的 30 則），並標出哪些是未讀。 */
async function listForUser(user, userDoc) {
  const keys = await keysForUser(user);
  const snap = await db.collection(COL.notices)
    .where('audienceKeys', 'array-contains-any', keys)
    .orderBy('createdAt', 'desc')
    .limit(LIST_LIMIT)
    .get();
  const seen = seenAtOf(userDoc);
  return snap.docs.map((d) => {
    const n = d.data();
    const at = n.createdAt && n.createdAt.toDate ? n.createdAt.toDate() : null;
    return {
      id: d.id,
      title: n.title,
      body: n.body,
      kind: n.kind || 'announcement',
      createdAt: toIso(n.createdAt),
      unread: Boolean(at && at > seen),
    };
  });
}

/** 未讀數量（count 查詢，給首頁的綠點用）。 */
async function unreadCount(user, userDoc) {
  const keys = await keysForUser(user);
  const snap = await db.collection(COL.notices)
    .where('audienceKeys', 'array-contains-any', keys)
    .where('createdAt', '>', admin.firestore.Timestamp.fromDate(seenAtOf(userDoc)))
    .orderBy('createdAt', 'desc')
    .count()
    .get();
  return snap.data().count;
}

/** 打開通知面板：全部標為已讀。 */
async function markSeen(uid) {
  await db.collection(COL.users).doc(uid).update({ noticesSeenAt: serverTime() });
}

module.exports = {
  SCOPES, AUDIENCES, AUDIENCE_SUFFIX, TITLE_MAX, BODY_MAX,
  keysForScope, keysForUser, resolveScope,
  publishNotice, notifyUser, listForUser, unreadCount, markSeen,
};
