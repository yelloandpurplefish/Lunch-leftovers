/**
 * 安全事件紀錄（OWASP A09）。
 *
 * 一行一筆 JSON，開頭固定是 [security]，主機商的日誌介面可以直接搜尋或設警報：
 *   [security] {"at":"…","type":"credential_failure","ip":"…","path":"/api/auth/login","account":"stu302-02"}
 *
 * 記：發生什麼、什麼時候、哪個 IP、哪條路徑、哪個帳號或使用者。
 * **絕不記**密碼、token、請求內容：日誌外洩不該連帶外洩憑證。
 */
function securityEvent(type, req, extra = {}) {
  const entry = {
    at: new Date().toISOString(),
    type,
    ip: req ? req.ip : null,
    path: req ? String(req.originalUrl || req.url || '').split('?')[0] : null,
    uid: req && req.user ? req.user.uid : undefined,
    ...extra,
  };
  console.warn(`[security] ${JSON.stringify(entry)}`);
  return entry;
}

module.exports = { securityEvent };
