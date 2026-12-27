/**
 * 登入 / 家長註冊 / 登出。
 *
 * ## 帳號從哪裡來
 *  學生    只由學校建立：Google 試算表名冊同步（學號＝帳號，密碼來自表上的密碼欄），
 *          或管理員手動新增。**不開放自助註冊**——以前任何人不用登入就能註冊成任何班的學生，
 *          搶走同學的座號或學號，讓名冊同步失敗。
 *  家長    自助註冊，Email 當帳號。綁定孩子要輸入**孩子的學號＋孩子自己設定的密碼**。
 *          以前驗的是年級、班級、座號、學號，同班同學都知道，能冒充家長綁走別人。
 *  老師、技術員、管理員   由管理員建立。
 *
 * ## 第一次登入要換密碼
 *  學校發的密碼（試算表、管理員設定或重設）都標成 mustChangePassword。學生的預設是
 *  班級＋座號，跟帳號一樣，同學都猜得到，所以：
 *  · 登入後只能先設定新密碼（POST /api/auth/change-password），其他 API 一律被
 *    middleware/auth.js 擋下，直到換好為止。
 *  · 孩子還在用學校發的密碼時不能拿來綁家長：那組密碼不是秘密。
 *  · 這個功能上線前就建好、從來沒登入過的帳號（沒有 lastLoginAt），第一次登入時一樣要換。
 *  【暫停】2026-12-27 起上面兩條（強制換密碼、綁定檢查）註解掉了，搜尋「【暫停】」可以找到每一處。
 *  沒有忘記密碼：忘記了找管理員重設，重設後下次登入再換一次。
 *  除此之外也不開放自己改密碼，change-password 只給待更換的帳號用。
 *
 * ## 登入的安全性
 *  · 帳號不存在、沒設密碼、密碼錯一律回「帳號或密碼錯誤」，而且花一樣的時間
 *    （帳號不存在也跑一次 bcrypt），從回應或時間都看不出帳號在不在。
 *  · 停用的帳號要密碼對了才說「已停用」，否則等於幫人確認帳號存在。
 *  · 只認登入索引（account_index）。users 上的 email 沒驗證過，不能拿來認人。
 *  · 失敗次數限制在 lib/rateLimit.js：同帳號＋同 IP、同帳號不分 IP。
 *    驗證孩子帳密失敗也算在孩子的帳號上，跟登入共用額度。
 */
const { db, admin } = require('../config/firebase');
const { COL, ROLES } = require('../config/schema');
const credentials = require('../lib/credentials');
const authToken = require('../lib/authToken');
const { markCredentialFailure } = require('../lib/rateLimit');
const { canonicalClassName, classLabel, maskName } = require('../lib/roster');

const { needsNewPassword } = credentials;

const serverTime = () => admin.firestore.FieldValue.serverTimestamp();
const norm = (v) => String(v == null ? '' : v).trim();
const key = (v) => norm(v).toLowerCase();
const fail = (status, message) => Object.assign(new Error(message), { status });

/** 回給前端的使用者資料（家長不含幣欄位）。*/
function buildUserResponse(u) {
  const base = {
    userId: u.userId,
    displayName: u.displayName,
    email: u.email || null,
    account: u.account || null,
    role: u.role,
    classId: u.classId || null,
    grade: u.grade || null,
    className: u.className || null,
    seatNo: u.seatNo || null,
    mustChangePassword: needsNewPassword(u),
  };
  if (u.role === ROLES.PARENT) {
    return { ...base, boundStudentId: u.boundStudentId || null };
  }
  return { ...base, esgCoin: Number(u.esgCoin || 0) };
}

const bad = (res, status, message, extra = {}) =>
  res.status(status).json({ success: false, message, ...extra });

/**
 * 依年級 + 班級名稱找班級（管理員新增帳號、班級用）。
 * 用標準寫法比對：年級 3 填「2」或「302」都找得到 302 班，還沒改成標準寫法的舊班級也找得到。
 */
async function findClass(grade, className) {
  const g = norm(grade);
  const want = canonicalClassName(g, className);
  if (!g || !want) return null;
  const snap = await db.collection(COL.classes).where('grade', '==', g).get();
  const hit = snap.docs.find((d) => canonicalClassName(g, d.data().name) === want);
  return hit ? { id: hit.id, ...hit.data() } : null;
}

/**
 * 登入索引的 doc id。Firestore 的 doc id 不能有斜線、不能是 . 或 ..、不能是 __x__，
 * 這些直接當成「查無此帳號」，不讓它變成 500。
 */
function indexKey(identifier) {
  const id = key(identifier);
  if (!id || id.length > 128 || id.includes('/') || id === '.' || id === '..' || /^__.*__$/.test(id)) return null;
  return id;
}

/**
 * 依帳號找使用者。只查登入索引：
 * 以前查不到時還會拿 users.account / users.email 欄位去找，而 email 是使用者自己填、沒驗證過的，
 * 有人把 email 填成別人的，登入就可能對到錯的帳號。索引缺漏由「資料檢查」補上。
 */
async function findUserByIdentifier(identifier) {
  const id = indexKey(identifier);
  if (!id) return null;
  const reserved = await db.collection(COL.accountIndex).doc(id).get();
  if (!reserved.exists || !reserved.data().userId) return null;
  const userSnap = await db.collection(COL.users).doc(String(reserved.data().userId)).get();
  return userSnap.exists ? { id: userSnap.id, ...userSnap.data() } : null;
}

/**
 * 建立使用者：在同一個 transaction 內「搶占帳號」再寫入，確保帳號唯一。
 *
 * Firestore 沒有唯一鍵，所以用 account_index/{小寫帳號} 當鎖。
 * 管理員建帳號、名冊同步都走這支，唯一性只有一套實作。
 *
 * @throws {Error & {status:409}} 帳號已被使用
 */
async function createUserWithAccount({ userId, account, userData, extraWrites = [] }) {
  const id = indexKey(account);
  if (!id) throw fail(400, '帳號格式不正確');
  await db.runTransaction(async (tx) => {
    const indexRef = db.collection(COL.accountIndex).doc(id);
    const existing = await tx.get(indexRef);
    if (existing.exists) throw fail(409, '此帳號已被註冊');
    tx.set(indexRef, { userId, role: userData.role, createdAt: serverTime() });
    tx.set(db.collection(COL.users).doc(userId), userData);
    extraWrites.forEach((w) => tx.set(w.ref, w.data, { merge: true }));
  });
  return userId;
}

/**
 * 驗證孩子的學號＋密碼。對了回學生資料，任何一項不對回 null（不說是哪一項）。
 * 帳號不存在、不是學生、被停用也照樣跑一次 bcrypt，時間上看不出差別。
 * 密碼對、但孩子還在用學校發的密碼時，呼叫端要另外擋（見 CHILD_DEFAULT_PASSWORD）。
 */
async function verifyChild(studentAccount, studentPassword) {
  const u = await findUserByIdentifier(studentAccount);
  const usable = u && u.role === ROLES.STUDENT && u.isActive !== false;
  const ok = await credentials.verify(studentPassword, usable ? u.passwordHash : null);
  return ok ? u : null;
}

/** 孩子還沒換掉學校發的密碼：那組密碼同學都猜得到，不能拿來證明是家長。 */
const CHILD_DEFAULT_PASSWORD = '孩子還在用學校發的預設密碼，不能用來綁定。'
  + '請孩子先登入一次、設定自己的新密碼，再用孩子的新密碼綁定';

// ── 家長註冊 ─────────────────────────────────────────────────────────
/**
 * POST /api/auth/register
 * body: { displayName, account(Email), password, studentAccount, studentPassword }
 */
const register = async (req, res) => {
  try {
    const body = req.body || {};
    if (body.role && body.role !== ROLES.PARENT) {
      return bad(res, 403, '學生帳號由學校建立，不開放自行註冊；請用學校給的學號與密碼登入');
    }
    const displayName = norm(body.displayName);
    const account = key(body.account || body.email);
    const password = String(body.password || '');
    const studentAccount = norm(body.studentAccount);
    const studentPassword = String(body.studentPassword || '');

    if (!displayName || !account || !password) return bad(res, 400, '請填寫姓名、Email 與密碼');
    if (displayName.length > 40) return bad(res, 400, '姓名最多 40 個字');
    if (!credentials.isEmail(account) || credentials.checkAccount(account)) {
      return bad(res, 400, '家長請用 Email 當登入帳號');
    }
    const pwError = credentials.checkPassword(password, { account });
    if (pwError) return bad(res, 400, pwError);
    if (!studentAccount || !studentPassword) return bad(res, 400, '請填寫孩子的學號與密碼');

    // 先驗孩子帳密，通過了才檢查 Email 有沒有人用：沒有孩子的帳密就試不出哪些 Email 註冊過
    const student = await verifyChild(studentAccount, studentPassword);
    if (!student) {
      markCredentialFailure(res);
      return bad(res, 401, '孩子的學號或密碼不正確');
    }
    // 【暫停】首次登入強制改密碼期間，孩子沒有地方換密碼，學校發的密碼也能拿來綁定（使用者指定，2026-12-27）。
    // 風險：學生的預設密碼跟帳號一樣，知道座號的人就能冒充家長註冊。恢復強制改密碼時，這一行要一起恢復。
    // if (needsNewPassword(student)) return bad(res, 409, CHILD_DEFAULT_PASSWORD);

    const userId = db.collection(COL.users).doc().id;
    const userData = {
      userId,
      role: ROLES.PARENT,
      displayName,
      account,
      email: account,
      passwordHash: await credentials.hash(password),
      tokenVersion: 0,
      isActive: true,
      // 家長沒有幣系統：不建立 esgCoin 欄位
      // 只存學生 id；學生的班級座號會變，存一份快照只會過期（要用就讀學生本人）
      boundStudentId: student.id,
      schoolId: student.schoolId || null,
      createdAt: serverTime(),
      lastLoginAt: serverTime(),
    };

    // 搶帳號、確認孩子還沒被綁、雙向寫入綁定，全部在同一個 transaction：
    // 兩位家長同時綁同一個孩子時，只有一位會成功
    await db.runTransaction(async (tx) => {
      const indexRef = db.collection(COL.accountIndex).doc(account);
      const studentRef = db.collection(COL.users).doc(student.id);
      const [idx, s] = await Promise.all([tx.get(indexRef), tx.get(studentRef)]);
      if (idx.exists) throw fail(409, '這個 Email 已經註冊過了，請直接登入');
      if (!s.exists || s.data().role !== ROLES.STUDENT || s.data().isActive === false) {
        throw fail(409, '孩子的帳號狀態改變了，請重新再試');
      }
      if (s.data().parentUserId) throw fail(409, '這位學生已經綁定家長帳號，如需更換請聯絡學校');
      tx.set(indexRef, { userId, role: ROLES.PARENT, createdAt: serverTime() });
      tx.set(db.collection(COL.users).doc(userId), userData);
      // 只在學生身上寫「家長是誰」，不改寫學生的名冊欄位
      tx.set(studentRef, { parentUserId: userId }, { merge: true });
    });

    return res.status(201).json({
      success: true,
      userId,
      token: authToken.sign(userId, 0),
      userData: buildUserResponse(userData),
    });
  } catch (error) {
    if (error.status && error.status < 500) return bad(res, error.status, error.message);
    console.error('註冊失敗:', error);
    return bad(res, 500, '註冊失敗，請稍後再試');
  }
};

// ── 登入 ────────────────────────────────────────────────────────────
const login = async (req, res) => {
  try {
    const body = req.body || {};
    const identifier = norm(body.account || body.email);
    const password = String(body.password || '');
    if (!identifier || !password) return bad(res, 400, '請填寫帳號與密碼');

    const user = await findUserByIdentifier(identifier);
    const ok = await credentials.verify(password, user ? user.passwordHash : null);
    if (!ok) {
      markCredentialFailure(res);
      return bad(res, 401, '帳號或密碼錯誤');
    }
    if (user.isActive === false) return bad(res, 403, '此帳號已被停用，請聯絡學校');

    // 功能上線前建的帳號第一次登入：把「要換密碼」寫進去，middleware 才擋得到
    const mustChange = needsNewPassword(user);
    await db.collection(COL.users).doc(user.id).update({
      lastLoginAt: serverTime(),
      ...(mustChange && user.mustChangePassword !== true ? { mustChangePassword: true } : {}),
    });

    return res.status(200).json({
      success: true,
      // 【暫停】首次登入強制改密碼：原本 mustChange 時是「登入成功，請先設定新密碼」
      message: '登入成功',
      token: authToken.sign(user.id, user.tokenVersion),
      userData: buildUserResponse({ ...user, userId: user.id, mustChangePassword: mustChange }),
    });
  } catch (error) {
    console.error('登入失敗:', error);
    return bad(res, 500, '登入失敗，請稍後再試');
  }
};

/** 登出只在瀏覽器端清掉 token；要讓所有裝置一起失效，請管理員重設密碼。 */
/**
 * POST /api/auth/logout（需要登入）
 * 登入是無狀態的 JWT，光是瀏覽器刪掉 token，被複製走的 token 仍然有效到過期。
 * 登出時把 tokenVersion 加一：這個帳號已經發出的所有登入一起失效（在所有裝置上登出）。
 */
const logout = async (req, res) => {
  try {
    await db.collection(COL.users).doc(req.user.uid).update({
      tokenVersion: admin.firestore.FieldValue.increment(1),
    });
    return res.status(200).json({ success: true, message: '已登出（所有裝置上的登入都已失效）' });
  } catch (error) {
    console.error('登出失敗:', error);
    return res.status(500).json({ success: false, message: '登出失敗' });
  }
};

/**
 * POST /api/auth/verify-student —— 家長註冊前先確認孩子的帳密（不建立任何資料）。
 * body: { studentAccount, studentPassword }
 *
 * 讓家長先確認是不是自己的孩子（回遮罩過的姓名），而不是填完整張表才被退回。
 * 這支等於「孩子的密碼對不對」的查詢口，所以失敗會跟登入一樣計次。
 */
const verifyStudent = async (req, res) => {
  try {
    const studentAccount = norm(req.body && req.body.studentAccount);
    const studentPassword = String((req.body && req.body.studentPassword) || '');
    if (!studentAccount || !studentPassword) return bad(res, 400, '請先填寫孩子的學號與密碼');

    const student = await verifyChild(studentAccount, studentPassword);
    if (!student) {
      markCredentialFailure(res);
      return res.status(401).json({ success: false, verified: false, message: '孩子的學號或密碼不正確' });
    }
    // 【暫停】同 register：學校發的密碼也能綁定。恢復強制改密碼時一起恢復。
    // if (needsNewPassword(student)) {
    //   return res.status(409).json({ success: false, verified: false, message: CHILD_DEFAULT_PASSWORD });
    // }
    if (student.parentUserId) {
      return res.status(200).json({
        success: true, verified: false, alreadyBound: true,
        message: '這位學生已經綁定家長帳號了，如需更換請聯絡學校',
      });
    }
    const masked = maskName(student.displayName);
    return res.status(200).json({
      success: true,
      verified: true,
      maskedName: masked,
      className: student.className || null,
      classLabel: classLabel(student.grade, student.className) || null,
      message: `找到 ${student.className ? classLabel(student.grade, student.className) + ' ' : ''}${masked}，可以完成註冊`,
    });
  } catch (error) {
    console.error('驗證學生資料失敗:', error);
    return bad(res, 500, '驗證失敗，請稍後再試');
  }
};

// ── 第一次登入換密碼 ─────────────────────────────────────────────────
/**
 * POST /api/auth/change-password（需要登入）  body: { newPassword }
 *
 * 只給還在用學校發的密碼的帳號（needsNewPassword）：第一次登入，或管理員／試算表重設之後。
 * 其他時候回 403：要換密碼請管理員重設，下次登入時再換。
 *
 * 不再問一次舊密碼：會被標成待更換的時候，舊的登入都已經失效
 * （重設時 tokenVersion +1，新帳號本來就沒有登入），手上這張登入一定是剛用學校發的密碼拿到的。
 * 換好後 tokenVersion +1：用學校發的密碼登入的其他裝置一起登出，這台換一張新的 token 繼續用。
 */
const changePassword = async (req, res) => {
  try {
    const u = req.userDoc;
    if (!needsNewPassword(u)) {
      return bad(res, 403, '密碼由學校管理，不開放自己更改；要換密碼請找管理員重設，下次登入時再設定新的');
    }
    const newPassword = String((req.body && req.body.newPassword) || '');
    const pwError = credentials.checkPassword(newPassword, { account: u.account });
    if (pwError) return bad(res, 400, pwError);
    if (await credentials.verify(newPassword, u.passwordHash)) {
      return bad(res, 400, '新密碼不能和學校給的密碼一樣');
    }

    const passwordHash = await credentials.hash(newPassword);
    const ref = db.collection(COL.users).doc(req.user.uid);
    const seen = Number(u.tokenVersion || 0);
    const version = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const cur = snap.exists ? snap.data() : null;
      // 送出的這段時間被管理員重設、停用，或在別的裝置換好了：這張登入不能再用
      if (!cur || cur.isActive === false || Number(cur.tokenVersion || 0) !== seen || !needsNewPassword(cur)) {
        throw fail(409, '帳號狀態剛改變了，請重新登入再試');
      }
      tx.update(ref, {
        passwordHash,
        mustChangePassword: false,
        passwordSetBy: 'self',
        passwordChangedAt: serverTime(),
        tokenVersion: seen + 1,
      });
      return seen + 1;
    });

    return res.status(200).json({
      success: true,
      message: '新密碼設定好了，之後請用新密碼登入',
      token: authToken.sign(req.user.uid, version),
      userData: buildUserResponse({ ...u, userId: req.user.uid, mustChangePassword: false }),
    });
  } catch (error) {
    if (error.status && error.status < 500) return bad(res, error.status, error.message);
    console.error('設定新密碼失敗:', error);
    return bad(res, 500, '設定新密碼失敗，請稍後再試');
  }
};

module.exports = {
  register, login, logout, verifyStudent, changePassword, needsNewPassword,
  buildUserResponse, findUserByIdentifier, findClass,
  createUserWithAccount, norm, key, serverTime,
};
