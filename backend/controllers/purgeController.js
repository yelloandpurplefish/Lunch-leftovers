/**
 * 管理員：依日期區間清除紀錄（規則與種類見 lib/purge.js）。
 *
 *   GET    /api/admin/records/purge-preview?from=&to=&kinds=rewards,plates,…
 *          不刪任何東西，回傳每一種各幾筆會刪、幾筆保留
 *   DELETE /api/admin/records   body: { from, to, kinds: [...], password }
 *          要輸入管理員自己的密碼（同刪帳號、刪班級；錯太多次會鎖，見 routes/admin.js 的 reauth）
 */
const purge = require('../lib/purge');
const { confirmAdminPassword } = require('./adminRosterController');
const { securityEvent } = require('../lib/securityLog');

const bad = (res, status, message) => res.status(status).json({ success: false, message });

const handle = (label, fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (error) {
    if (error.status && error.status < 500) return bad(res, error.status, error.message);
    console.error(`${label}失敗:`, error);
    return bad(res, 500, `${label}失敗`);
  }
};

const purgePreview = handle('讀取清除範圍', async (req, res) => {
  const p = await purge.preview(req.query);
  return res.status(200).json({ success: true, ...p });
});

const purgeRecords = handle('清除紀錄', async (req, res) => {
  const body = req.body || {};
  purge.parseRequest(body);                         // 參數不對先擋，不必先輸密碼才知道
  if (!(await confirmAdminPassword(req, res))) return undefined;
  const r = await purge.purge(body);
  securityEvent('records_purged', req, {
    from: r.from, to: r.to, kinds: r.kinds.map((k) => k.key), deleted: r.total, kept: r.kept,
  });
  const parts = r.kinds.map((k) => `${k.label} ${k.total} 筆`).join('、');
  return res.status(200).json({
    success: true,
    message: `已清除 ${r.from} 到 ${r.to} 的紀錄：${parts}`
      + (r.kept ? `；${r.kept} 筆還沒發放的獎品紀錄保留` : ''),
    ...r,
  });
});

module.exports = { purgePreview, purgeRecords };
