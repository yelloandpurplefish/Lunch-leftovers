/**
 * 驗證與授權。
 *
 *  1. **每次請求都從資料庫讀使用者**，角色與啟用狀態以 DB 為準
 *     （改角色、停權立刻生效，不必等 token 過期）。
 *  2. `isActive=false` 一律擋下。
 *  3. token 的版本（ver）要等於使用者的 tokenVersion。改密碼（管理員重設、
 *     試算表密碼改了）時 tokenVersion +1，所有裝置上的舊登入一起失效。
 *  4. 密鑰與簽章規則在 lib/authToken.js（沒設 JWT_SECRET 只有模擬器能啟動）。
 *  5. 統一用 `requireRole()` 描述權限，路由一眼看得出誰能打。
 *  6. 還在用學校發的密碼（第一次登入、被重設過）的帳號，只能打 PASSWORD_SETUP_ROUTES
 *     這幾支：先換密碼，才能用其他功能（403，code: MUST_CHANGE_PASSWORD）。
 *     【暫停】目前這一條註解掉了（見 authenticate 裡的說明）。
 */
const { db } = require('../config/firebase');
const { COL, ROLES } = require('../config/schema');
const authToken = require('../lib/authToken');
const { needsNewPassword } = require('../lib/credentials');
const { securityEvent } = require('../lib/securityLog');

const fail = (res, status, message) => res.status(status).json({ success: false, message });

/** 還沒換掉學校發的密碼時能打的 API：讀自己的資料（前端判斷要不要顯示換密碼畫面）、換密碼、登出。 */
const PASSWORD_SETUP_ROUTES = new Set([
  'GET /api/user/profile',
  'POST /api/auth/change-password',
  'POST /api/auth/logout',
]);
const routeKey = (req) => `${req.method} ${String(req.originalUrl || '').split('?')[0].replace(/\/+$/, '')}`;

/**
 * 驗證 token → 載入使用者。成功後 req.user 為：
 * { uid, email, account, displayName, role, classId, schoolId, grade, className, seatNo, parentUserId }
 */
async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) {
      return fail(res, 401, '未提供認證 Token');
    }

    const decoded = authToken.verify(header.slice(7).trim());
    if (!decoded) return fail(res, 401, 'Token 無效或已過期');

    const snap = await db.collection(COL.users).doc(decoded.uid).get();
    if (!snap.exists) {
      return fail(res, 401, '使用者不存在，請重新登入');
    }
    const u = snap.data();
    if (u.isActive === false) {
      return fail(res, 403, '此帳號已被停用');
    }
    // 密碼被重設過或已登出：這張 token 已經被撤銷。還有人拿它來用就留紀錄（可能是被偷走的 token）
    if (decoded.ver !== Number(u.tokenVersion || 0)) {
      securityEvent('revoked_token', req, { uid: decoded.uid });
      return fail(res, 401, '登入已失效（密碼變更或已登出），請重新登入');
    }
    // 【暫停】首次登入強制改密碼（使用者指定，2026-12-27）：還在用學校發的密碼也能用全部功能。
    // 要恢復就把下面三行的註解拿掉；前端 app.js、authController.js 搜尋「【暫停】」一起恢復。
    // if (needsNewPassword(u) && !PASSWORD_SETUP_ROUTES.has(routeKey(req))) {
    //   return res.status(403).json({ success: false, code: 'MUST_CHANGE_PASSWORD', message: '請先設定新密碼，才能使用其他功能' });
    // }

    req.user = {
      uid: snap.id,
      email: u.email || null,
      account: u.account || null,
      displayName: u.displayName || '',
      role: u.role,                 // ← 以資料庫為準，不用 token 裡的
      classId: u.classId || null,
      schoolId: u.schoolId || null,
      grade: u.grade || null,
      className: u.className || null,
      seatNo: u.seatNo || null,
      parentUserId: u.parentUserId || null,
      boundStudentId: u.boundStudentId || null,
    };
    req.userDoc = u;
    return next();
  } catch (error) {
    console.error('驗證失敗:', error);
    return fail(res, 500, '伺服器錯誤');
  }
}

/**
 * 只驗簽、不查資料庫，取出 token 裡的 uid；無效或過期回 null。
 * 給速率限制用（以使用者而不是 IP 計次），**不能**拿來做授權——授權一律走 authenticate。
 */
function uidFromToken(token) {
  const decoded = authToken.verify(token);
  return decoded ? decoded.uid : null;
}

/** 限定角色。管理員永遠通行。*/
function requireRole(...roles) {
  const allowed = new Set([...roles, ROLES.ADMIN]);
  return (req, res, next) => {
    if (!req.user) return fail(res, 401, '未登入');
    if (!allowed.has(req.user.role)) {
      return fail(res, 403, '權限不足');
    }
    return next();
  };
}

/** 必須屬於某個班級（紀錄、勾選、班級排行都需要）。*/
function requireClass(req, res, next) {
  if (!req.user) return fail(res, 401, '未登入');
  if (!req.user.classId) {
    return fail(res, 400, '此帳號尚未編入班級，請聯絡老師');
  }
  return next();
}

// ── 午餐長（附加在學生帳號上的身分）────────────────────────────────

/**
 * 這位使用者是不是本班的午餐長。
 *
 * 午餐長不是角色，而是 classes/{classId}.lunchLeaderUserId 指向的那位學生。
 * 判斷時同時要求「他還在這個班」：學生轉班（名冊同步會改 classId）後，
 * 舊班級的指標可能還沒清，那時不能讓他繼續替舊班紀錄。
 *
 * @param {{uid:string, role:string, classId:string|null}} user req.user
 * @param {object} [classData] 已經讀過的班級資料，省一次讀取
 */
async function isLunchLeader(user, classData) {
  if (!user || user.role !== ROLES.STUDENT || !user.classId) return false;
  let c = classData;
  if (!c) {
    const snap = await db.collection(COL.classes).doc(user.classId).get();
    c = snap.exists ? snap.data() : null;
  }
  return Boolean(c && c.lunchLeaderUserId === user.uid);
}

/**
 * 這次請求操作的是哪一班。
 * 管理員可以用 classId（query 或 body）指定；其他人一律是自己的班，
 * 指定別班回 null（越權）。
 */
function targetClassId(req) {
  const asked = String((req.query && req.query.classId) || (req.body && req.body.classId) || '').trim();
  if (req.user.role === ROLES.ADMIN) return asked || req.user.classId || '';
  if (asked && asked !== req.user.classId) return null;
  return req.user.classId || '';
}

/**
 * 稱重紀錄的寫入權限：導師、管理員，或本班午餐長。
 * 通過後 req.classId 是要操作的班級（非管理員一律是自己的班）。
 */
async function requireRecorder(req, res, next) {
  try {
    if (!req.user) return fail(res, 401, '未登入');
    const denied = () => fail(res, 403, '只有本班午餐長、導師或管理員可以紀錄');
    const { role } = req.user;
    if (![ROLES.ADMIN, ROLES.TEACHER, ROLES.STUDENT].includes(role)) return denied();

    const classId = targetClassId(req);
    if (classId === null) return fail(res, 403, '只能紀錄自己班級');
    if (!classId) return fail(res, 400, '此帳號尚未編入班級，請聯絡老師');
    if (role === ROLES.STUDENT && !(await isLunchLeader(req.user))) return denied();

    req.classId = classId;
    return next();
  } catch (error) {
    console.error('檢查紀錄權限失敗:', error);
    return fail(res, 500, '伺服器錯誤');
  }
}

module.exports = {
  authenticate,
  requireRole,
  requireClass,
  requireRecorder,
  isLunchLeader,
  targetClassId,
  uidFromToken,
  ROLES,
};
