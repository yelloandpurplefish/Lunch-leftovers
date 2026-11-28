/**
 * 登入憑證（JWT）：密鑰、簽發、驗證，全系統只有這一份。
 *
 * 以前 middleware/auth.js 與 authController.js 各自寫了一次
 * `process.env.JWT_SECRET || '寫死的預設值'`。正式環境沒設會拒絕啟動，
 * 但本機常常不設 NODE_ENV 卻連著正式資料庫——那時用的是原始碼裡公開的預設值，
 * 任何人都能自己簽一張管理員的 token。
 *
 * 現在的規則：
 *  · 沒設 JWT_SECRET：只有連模擬器時用開發用的密鑰，其他情況一律拒絕啟動
 *  · 設了但太短、或是照抄 .env.example 的範例字串：拒絕啟動（模擬器只警告）
 *  · 簽發與驗證都釘死 HS256，不接受 token 自己宣稱的演算法
 *  · token 帶 ver（使用者的 tokenVersion）。改密碼時 tokenVersion +1，
 *    舊的登入全部失效（見 middleware/auth.js）
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const MIN_SECRET_LENGTH = 32;
const TOKEN_TTL = '7d';
const ALGORITHM = 'HS256';
const EMULATOR_SECRET = 'lunch-leftovers-emulator-only-secret-do-not-use';
/** 文件裡的範例值：長度夠，但等於公開。 */
const PLACEHOLDERS = new Set([
  'your-random-jwt-secret-min-32-characters',
  'lunch-leftovers-default-secret-please-change',
]);

/** 抽出來是為了能單獨測試，不必真的啟動伺服器。 */
function resolveSecret(env = process.env) {
  const onEmulator = Boolean(env.FIRESTORE_EMULATOR_HOST) && env.NODE_ENV !== 'production';
  const secret = env.JWT_SECRET || '';
  if (!secret) {
    if (onEmulator) return { secret: EMULATOR_SECRET, warning: 'JWT_SECRET 未設定，連模擬器時使用開發用密鑰' };
    throw new Error('沒有設定 JWT_SECRET，拒絕啟動。'
      + '沒有它任何人都能偽造登入；請在 .env 設一串至少 32 字元的亂碼'
      + '（例如 node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64url\'))"）');
  }
  const problem = PLACEHOLDERS.has(secret) ? 'JWT_SECRET 還是範例字串'
    : secret.length < MIN_SECRET_LENGTH ? `JWT_SECRET 只有 ${secret.length} 字元，至少要 ${MIN_SECRET_LENGTH}`
      : null;
  if (problem) {
    if (onEmulator) return { secret, warning: `${problem}（模擬器先放行，部署前一定要換）` };
    throw new Error(`${problem}，拒絕啟動`);
  }
  return { secret };
}

const resolved = resolveSecret();
if (resolved.warning) console.warn('⚠️  ' + resolved.warning);
const SECRET = resolved.secret;

/** 簽發登入 token。只放 uid 與版本；角色、班級每次都從資料庫讀。 */
function sign(userId, tokenVersion) {
  return jwt.sign({ uid: String(userId), ver: Number(tokenVersion || 0) }, SECRET,
    { algorithm: ALGORITHM, expiresIn: TOKEN_TTL });
}

/** 驗證簽章與期限。成功回 { uid, ver }，失敗回 null。 */
function verify(token) {
  try {
    const d = jwt.verify(String(token || ''), SECRET, { algorithms: [ALGORITHM] });
    if (!d || typeof d.uid !== 'string' || !d.uid) return null;
    return { uid: d.uid, ver: Number(d.ver || 0) };
  } catch (_) {
    return null;
  }
}

/** 由 JWT_SECRET 衍生的子金鑰（不同用途不同 label，彼此推不回去）。 */
function derivedKey(label) {
  return crypto.createHmac('sha256', SECRET).update(String(label)).digest();
}

module.exports = { sign, verify, derivedKey, resolveSecret, TOKEN_TTL, MIN_SECRET_LENGTH };
