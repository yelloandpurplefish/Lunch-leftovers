/**
 * 開發用端點（只在連模擬器時掛上，見 lib/runtimeFlags.js）。
 *
 * 以前還有一支 POST /create-test-user：不用登入、可以自訂角色，
 * 而且是建 Firebase Authentication 的使用者——那是改用自建帳密之前留下的，
 * 建出來的帳號沒有密碼雜湊、也沒有登入索引，根本登不進來，只剩「不用登入就能建管理員」的風險。
 * 已移除；要測試帳號請用 seed（npm run seed）或管理員面板。
 */
const { admin, db } = require('../config/firebase');

/** GET /api/debug/firebase — 確認 Firestore 連得上。 */
const testFirebase = async (req, res) => {
  if (!admin || !db) {
    return res.status(500).json({ success: false, message: 'Firebase Admin SDK 未初始化' });
  }
  try {
    const snap = await db.collection('users').limit(1).get();
    return res.status(200).json({
      success: true,
      message: 'Firestore 連接正常',
      firestore: { success: true, sampleCount: snap.size },
      projectId: admin.app().options.projectId || 'unknown',
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Firestore 連接失敗', error: error.message });
  }
};

module.exports = { testFirebase };
