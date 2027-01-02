/**
 * API 速率限制。
 *
 * 原本是「每個 IP 每 15 分鐘 100 次（production）」，在這個系統會擋掉正常使用：
 *  1. 學校對外通常只有一個 IP（NAT）；經 Caddy／Render 轉送時若沒設 trust proxy，
 *     後端看到的更全是代理的 IP —— 全校共用 100 次，幾分鐘就用完。
 *  2. 稱重頁每 2 秒更新一次讀數，正常使用 15 分鐘就要約 450 次。
 *
 * 現在：
 *  · 帶有效 token 的請求以「使用者」計次，同一個 NAT 後面的人互不影響
 *  · 沒有 token 的請求（登入、家長註冊、驗證孩子帳密）才以 IP 計次
 *  · /api/device 不在這裡計：它有自己依裝置計的限制（routes/device.js）
 *  · **帳密錯誤**另外計次，只算真的帳密不對的那幾次（controller 呼叫 markCredentialFailure）：
 *      同帳號＋同 IP   LOGIN_FAIL_MAX（預設 10）    擋一般的猜密碼
 *      同帳號、不分 IP  ACCOUNT_FAIL_MAX（預設 30）  換 IP 也擋得住，猜一個人的密碼
 *    帳號取的是被猜的那個：登入是 account，家長註冊／驗證孩子是 studentAccount——
 *    用註冊頁猜孩子的密碼，跟直接登入共用同一份額度。
 *    要看哪個欄位由路由指定（routes/auth.js），不從請求內容猜：以前是「有 studentAccount 就用它」，
 *    登入時多帶一個假的 studentAccount，計次就會記到別的名字上，等於沒有鎖定。
 *    沒有「同 IP 不分帳號」的上限：學校共用一個 IP，那會讓一個學生故意輸錯就鎖住全校。
 *  · 家長註冊沒有另外依 IP 限量：每建一個家長帳號都要先通過一位學生的帳密，
 *    而一位學生只能綁一位家長，大量註冊本來就做不到；限量反而會在家長日
 *    （大家用學校網路一起註冊）把真的家長擋在外面。
 */
const rateLimit = require('express-rate-limit');
const { uidFromToken } = require('../middleware/auth');

const WINDOW_MS = 15 * 60 * 1000;

function intEnv(name, fallback) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 計次的對象：有效 token → 使用者；否則 → IP。 */
function apiKey(req) {
  const header = String(req.headers.authorization || '');
  if (header.startsWith('Bearer ')) {
    const uid = uidFromToken(header.slice(7).trim());
    if (uid) return `u:${uid}`;
  }
  return `ip:${req.ip}`;
}

const { securityEvent } = require('./securityLog');

function isDevicePath(req) {
  return String(req.originalUrl || '').startsWith('/api/device/');
}

function createApiLimiter() {
  return rateLimit({
    windowMs: WINDOW_MS,
    max: intEnv('RATE_LIMIT_MAX', 1000),
    keyGenerator: apiKey,
    skip: isDevicePath,
    message: { success: false, message: '請求過於頻繁，請稍後再試' },
    handler: (req, res, next, options) => {
      securityEvent('rate_limited', req);
      res.status(options.statusCode).json(options.message);
    },
    standardHeaders: true,
    legacyHeaders: false,
  });
}

/** controller 判定「帳號或密碼不對」時呼叫；只有這種回應會佔用失敗額度，也會留一筆安全紀錄。 */
function markCredentialFailure(res) {
  res.locals.credentialFailure = true;
  if (res.req) securityEvent('credential_failure', res.req, { account: targetAccount(res.req) || null });
}

/** 這次請求在猜哪個帳號的密碼（由 createCredentialGuard 依路由記下來的）。 */
function targetAccount(req) {
  return req.credentialTarget || '';
}

function credentialLimiter({ max, key, message }) {
  return rateLimit({
    windowMs: WINDOW_MS,
    max,
    keyGenerator: key,
    // 先計次，回應後若不是帳密錯誤就退回（欄位沒填、密碼太短這類不算）
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) => !res.locals.credentialFailure,
    message: { success: false, message },
    // 被鎖住的那一刻留紀錄：同一個帳號一直被鎖，多半是有人在猜密碼
    handler: (req, res, next, options) => {
      securityEvent('credential_lockout', req, { account: targetAccount(req) || null });
      res.status(options.statusCode).json(options.message);
    },
    standardHeaders: true,
    legacyHeaders: false,
  });
}

/**
 * 帳密鎖定，掛在登入、家長註冊、驗證孩子帳密三條路由上（同一組計數器，共用同一份額度）。
 *
 * 用法：const guard = createCredentialGuard(); router.post('/login', guard((body) => body.account), login)
 * 一定要掛在路由本身，不要用 app.use('/api/auth/login') 另外比對網址：
 * 網址多一條斜線（/api/auth//login）照樣進得了登入，卻不會經過另外比對的那一層。
 *
 * @param pick 從請求內容取出「被猜的帳號」，要跟 controller 實際拿去查的欄位一樣
 */
function createCredentialGuard() {
  const limiters = createCredentialLimiters();
  return (pick) => [
    (req, res, next) => {
      const account = pick(req.body || {});
      // 跟登入查帳號時同一套寫法（去頭尾空白、不分大小寫），大小寫不同才不會各算各的
      req.credentialTarget = String(account == null ? '' : account).trim().toLowerCase().slice(0, 128);
      next();
    },
    ...limiters,
  ];
}

function createCredentialLimiters() {
  return [
    credentialLimiter({
      max: intEnv('LOGIN_FAIL_MAX', 10),
      key: (req) => `cred:${targetAccount(req)}:${req.ip}`,
      message: '這個帳號密碼錯太多次，請 15 分鐘後再試',
    }),
    credentialLimiter({
      max: intEnv('ACCOUNT_FAIL_MAX', 30),
      key: (req) => `acct:${targetAccount(req)}`,
      message: '這個帳號最近密碼錯太多次，暫時鎖住 15 分鐘；如果不是你本人在試，請告訴老師',
    }),
  ];
}

/**
 * 刪除帳號／班級前「再輸入一次自己的密碼」的失敗額度：以登入的人計（REAUTH_FAIL_MAX，預設 5 次／15 分鐘）。
 * token 被偷的人可以無限猜這個帳號的密碼，就等於繞過了登入的鎖定；所以這裡另外鎖，而且鎖得比登入緊。
 */
function createReauthLimiter() {
  return credentialLimiter({
    max: intEnv('REAUTH_FAIL_MAX', 5),
    key: (req) => `reauth:${apiKey(req)}`,
    message: '確認密碼錯太多次，刪除功能鎖住 15 分鐘',
  });
}

module.exports = {
  createApiLimiter, createCredentialGuard, createReauthLimiter,
  markCredentialFailure, apiKey, WINDOW_MS,
};
