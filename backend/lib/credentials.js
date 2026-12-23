/**
 * 帳號與密碼的規則、雜湊與比對。所有設定或檢查密碼的地方都走這裡：
 * 登入、家長註冊（含孩子帳密驗證）、管理員新增與重設、試算表名冊同步。
 *
 * ## 密碼規則
 *  8–64 字元、前後不能有空白、不能全是同一個字、不能和帳號相同、不能是常見密碼或連續字。
 *  沒有要求大小寫或符號：學生要記得住，而長度比字元種類更能擋猜測。
 *  只在「設定新密碼」時檢查；既有的舊密碼照樣能登入。
 *
 * ## 學校發的初始密碼（checkTemporaryPassword）
 *  學生的初始密碼由學校發：預設是班級＋座號，跟帳號一樣（試算表的密碼欄、管理員重設）。
 *  這種密碼一定會被標成「待更換」（users.mustChangePassword），第一次登入後要先換成
 *  符合上面規則的新密碼才能用其他功能，所以只擋格式問題，可以短、可以跟帳號相同。
 *  老師、技術員、管理員的帳號權限大，管理員替他們設的初始密碼仍用完整規則。
 *
 * ## 雜湊
 *  bcrypt（cost 10，一次約 60ms）。bcrypt 只看前 72 bytes，所以上限設在 72 bytes 內，
 *  免得兩組前段相同的長密碼被當成同一組。
 *
 * ## 試算表密碼的指紋
 *  名冊同步要知道「表上那格密碼有沒有改過」，才不會每次同步都把密碼蓋回去
 *  （管理員在面板重設過的就被打回原形）。每列都跑一次 bcrypt 比對太慢（上千人要好幾分鐘），
 *  所以另存一個 HMAC 指紋：金鑰由 JWT_SECRET 衍生、不在資料庫裡，
 *  資料庫外流也無法拿指紋去猜密碼。換掉 JWT_SECRET 之後指紋全部對不上，
 *  下一次同步會把表上的密碼重新套用一次。
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { derivedKey } = require('./authToken');

const ROUNDS = 10;
const MIN_LENGTH = 8;
const MAX_LENGTH = 64;
const MAX_BYTES = 72;

/** 帳號：英數開頭，之後可以有 . _ @ + -（Email 也符合）。不能有斜線，Firestore 會當成路徑。 */
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9._@+-]{1,63}$/;
const EMAIL_RE = /^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/;

/** 常見密碼（比對前轉小寫）。刻意只放最常被猜的那些，不是完整字典。 */
const COMMON = new Set([
  'password', 'password1', 'passw0rd', 'iloveyou', 'sunshine', 'princess', 'football', 'baseball',
  'superman', 'whatever', 'trustno1', 'welcome1', 'abc12345', 'abcd1234', '1234abcd', 'a1234567',
  'aa123456', 'qwer1234', '1q2w3e4r', '1qaz2wsx', 'zaq12wsx', 'asdf1234', 'zxcv1234', '1234qwer',
  '11223344', '12341234', '12121212', '520520520', '5201314', '52013140',
]);
/** 連續字：密碼整串落在這些字串裡就算太好猜（12345678、87654321、abcdefgh、qwertyui…）。 */
const SEQUENCES = [
  '01234567890123456789', '98765432109876543210',
  'abcdefghijklmnopqrstuvwxyz', 'zyxwvutsrqponmlkjihgfedcba',
  'qwertyuiop', 'poiuytrewq', 'asdfghjkl', 'lkjhgfdsa', 'zxcvbnm', 'mnbvcxz',
];

const norm = (v) => String(v == null ? '' : v).trim();

/** 帳號格式。回傳錯誤訊息，沒問題回 null。 */
function checkAccount(account) {
  const a = norm(account);
  if (!a) return '請填寫帳號';
  if (!ACCOUNT_RE.test(a)) return '帳號只能用英文字母、數字與 . _ @ + -（2–64 字，第一個字要是英數）';
  return null;
}

const isEmail = (v) => EMAIL_RE.test(norm(v)) && norm(v).length <= 64;

/** 新密碼是否符合規則。回傳錯誤訊息，沒問題回 null。 */
function checkPassword(password, { account } = {}) {
  const pw = String(password == null ? '' : password);
  if (pw.length < MIN_LENGTH) return `密碼至少需要 ${MIN_LENGTH} 個字元`;
  if (pw.length > MAX_LENGTH || Buffer.byteLength(pw, 'utf8') > MAX_BYTES) return `密碼最多 ${MAX_LENGTH} 個字元（中文字約 24 個）`;
  if (pw !== pw.trim()) return '密碼前後不能有空白';
  if (/^(.)\1+$/u.test(pw)) return '密碼不能全部是同一個字';
  const lower = pw.toLowerCase();
  if (account && lower === norm(account).toLowerCase()) return '密碼不能和帳號相同';
  if (COMMON.has(lower) || SEQUENCES.some((s) => s.includes(lower))) return '這個密碼太好猜了，請換一組';
  return null;
}

/** 學校發的學生初始密碼（見檔頭）：要填、長度上限、前後不能有空白。回傳錯誤訊息，沒問題回 null。 */
function checkTemporaryPassword(password) {
  const pw = String(password == null ? '' : password);
  if (!pw) return '請填寫密碼';
  if (pw.length > MAX_LENGTH || Buffer.byteLength(pw, 'utf8') > MAX_BYTES) return `密碼最多 ${MAX_LENGTH} 個字元（中文字約 24 個）`;
  if (pw !== pw.trim()) return '密碼前後不能有空白';
  return null;
}

const hash = (password) => bcrypt.hash(String(password), ROUNDS);

/** 帳號不存在時拿來比對的雜湊：讓「沒這個帳號」和「密碼錯」花一樣久。 */
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), ROUNDS);

/**
 * 比對密碼。hash 是空的（帳號不存在、沒設密碼）也照樣跑一次 bcrypt 再回 false，
 * 回應時間才不會洩漏帳號存不存在。
 */
async function verify(password, passwordHash) {
  const pw = String(password == null ? '' : password);
  if (!passwordHash || typeof passwordHash !== 'string') {
    await bcrypt.compare(pw, DUMMY_HASH);
    return false;
  }
  try {
    return await bcrypt.compare(pw, passwordHash);
  } catch (_) {
    return false;
  }
}

/**
 * 這個帳號是不是還在用學校發的密碼（要先換才能用其他功能）。
 * 新的帳號都有 mustChangePassword；沒有這個欄位的是功能上線前建的：
 * 密碼是學校設的（試算表或管理員）、而且從來沒登入過，就當作第一次登入。
 */
function needsNewPassword(u) {
  if (!u) return false;
  if (typeof u.mustChangePassword === 'boolean') return u.mustChangePassword;
  return !u.lastLoginAt && ['sheet', 'admin'].includes(u.passwordSetBy);
}

let fingerprintKey = null;
/** 試算表密碼的指紋（見檔頭）。綁 userId：兩個人表上同一組密碼，指紋也不同。 */
function sheetFingerprint(userId, password) {
  if (!fingerprintKey) fingerprintKey = derivedKey('sheet-password-fingerprint-v1');
  return crypto.createHmac('sha256', fingerprintKey)
    .update(`${userId}\n${String(password)}`).digest('base64url');
}

/** 指紋比對（定值時間）。 */
function sameFingerprint(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

module.exports = {
  ROUNDS, MIN_LENGTH, MAX_LENGTH,
  checkAccount, checkPassword, checkTemporaryPassword, isEmail,
  hash, verify, needsNewPassword,
  sheetFingerprint, sameFingerprint,
};
