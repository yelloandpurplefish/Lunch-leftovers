/**
 * 啟動時依環境變數決定的開關。抽出來是為了能單獨測試，不必真的啟動伺服器。
 */

/**
 * /api/debug 要不要掛上。
 *
 * 原本只看 NODE_ENV !== 'production'；但本機常常不設 NODE_ENV 卻連著正式資料庫，
 * 結果是「不需登入就能在正式庫建帳號、自訂角色」的端點開在區網上。
 * 現在預設只在連模擬器時開；真的要對正式庫開，必須明講 ENABLE_DEBUG_ROUTES=true。
 * NODE_ENV=production 時一律不開。
 */
function debugRoutesEnabled(env = process.env) {
  if (env.NODE_ENV === 'production') return false;
  if (env.ENABLE_DEBUG_ROUTES === 'true') return true;
  return Boolean(env.FIRESTORE_EMULATOR_HOST);
}

/**
 * 餐盤辨識要不要改用開發用的假結果（見 lib/plateModel.js）。
 *
 * 真模型已經接上，預設一律用模型。假結果只留給自動測試：
 * 同一張照片永遠得到同一個級距，測試才能指定「這張要判成光盤」。
 * 要用必須連模擬器、而且明講 PLATE_MODEL_STUB=true。
 */
function plateStubEnabled(env = process.env) {
  // 假結果會發真的 ESG 幣：只要連的不是模擬器就一律不給，不論 NODE_ENV 或 PLATE_MODEL_STUB 怎麼設
  if (!env.FIRESTORE_EMULATOR_HOST) return false;
  if (env.NODE_ENV === 'production') return false;
  return env.PLATE_MODEL_STUB === 'true';
}

/**
 * TRUST_PROXY → Express 的 'trust proxy' 設定。
 * 放在反向代理（Caddy、Render）後面時要設，req.ip 才會是使用者的 IP 而不是代理的。
 *   未設定      → undefined（不動 Express 預設：不信任）
 *   "1"、"2"…   → 信任幾層代理（建議用數字）
 *   "true"/"false"
 *   其他字串    → 原樣交給 Express（例如 "loopback, 10.0.0.0/8"）
 */
function parseTrustProxy(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v) return undefined;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

module.exports = { debugRoutesEnabled, plateStubEnabled, parseTrustProxy };
