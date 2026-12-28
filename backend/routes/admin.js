/**
 * 管理員專區：任何班級、任何角色都能操作。
 * 全部端點僅 admin 可用（requireRole 內 admin 一律通行）。
 *
 *   班級與帳號        controllers/adminRosterController.js
 *   參數、同步、商城、皮重  controllers/adminController.js
 *   出缺席            controllers/absenceController.js（人數算法在 lib/attendance.js）
 *   資料檢查          lib/consistency.js
 *   稱重（任何班、手動輸入、重設）走 /api/record?classId=…，餐盤更正走這裡的 /users/:id/plates
 */
const express = require('express');
const router = express.Router();
const roster = require('../controllers/adminRosterController');
const {
  getCoinRules, updateCoinRules,
  syncStudents, syncMenus,
  getShop, updateShop, updateLottery,
  getBucketTare, measureBucketTare, updateBucketTare,
} = require('../controllers/adminController');
const consistency = require('../lib/consistency');
const noticeCtl = require('../controllers/noticeController');
const rewardCtl = require('../controllers/rewardController');
const poolCtl = require('../controllers/lotteryPoolController');
const donationCtl = require('../controllers/donationController');
const exportCtl = require('../controllers/exportController');
const absenceCtl = require('../controllers/absenceController');
const purgeCtl = require('../controllers/purgeController');
const { authenticate, requireRole } = require('../middleware/auth');
const { ROLES } = require('../config/schema');
const { createReauthLimiter } = require('../lib/rateLimit');

const adminOnly = [authenticate, requireRole(ROLES.ADMIN)];

// 總覽
router.get('/overview', ...adminOnly, roster.getOverview);

// 班級
router.get('/classes', ...adminOnly, roster.listClasses);
router.post('/classes', ...adminOnly, roster.createClass);
router.get('/classes/:classId', ...adminOnly, roster.getClassDetail);
router.patch('/classes/:classId', ...adminOnly, roster.updateClass);
// 刪除會連同所有相關資料：先看預覽，再帶自己的密碼送出（密碼錯太多次會鎖）
const reauth = createReauthLimiter();
router.get('/classes/:classId/deletion-preview', ...adminOnly, roster.classDeletionPreview);
router.delete('/classes/:classId', ...adminOnly, reauth, roster.deleteClass);
router.post('/classes/:classId/teacher', ...adminOnly, roster.setTeacher);
router.delete('/classes/:classId/teacher', ...adminOnly, roster.clearTeacher);
router.post('/classes/:classId/lunch-leader', ...adminOnly, roster.setLunchLeader);
router.delete('/classes/:classId/lunch-leader', ...adminOnly, roster.clearLunchLeader);

// 帳號
router.get('/users', ...adminOnly, roster.listUsers);
router.post('/users', ...adminOnly, roster.createUser);
router.get('/users/:userId', ...adminOnly, roster.getUserDetail);
router.patch('/users/:userId', ...adminOnly, roster.updateUser);
router.get('/users/:userId/deletion-preview', ...adminOnly, roster.userDeletionPreview);
router.delete('/users/:userId', ...adminOnly, reauth, roster.deleteUser);

// 依日期區間清除紀錄（收獎、餐盤、稱重、秤的讀數、問卷、家長簽到）：先預覽，再帶自己的密碼送出
router.get('/records/purge-preview', ...adminOnly, purgeCtl.purgePreview);
router.delete('/records', ...adminOnly, reauth, purgeCtl.purgeRecords);
router.post('/users/:userId/coins', ...adminOnly, roster.adjustCoins);
router.put('/users/:userId/plates/:date', ...adminOnly, roster.setPlate);
router.delete('/users/:userId/plates/:date', ...adminOnly, roster.clearPlate);
router.put('/users/:userId/binding', ...adminOnly, roster.setBinding);
router.delete('/users/:userId/binding', ...adminOnly, roster.clearBinding);

// 可調參數、同步、商城、皮重
router.get('/coin-rules', ...adminOnly, getCoinRules);
router.put('/coin-rules', ...adminOnly, updateCoinRules);
router.post('/sync/students', ...adminOnly, syncStudents);
router.post('/sync/menus', ...adminOnly, syncMenus);
router.get('/shop', ...adminOnly, getShop);
router.put('/shop', ...adminOnly, updateShop);
router.put('/lottery', ...adminOnly, updateLottery);
// 抽獎獎池
router.get('/lottery-prizes', ...adminOnly, poolCtl.listPrizes);
router.post('/lottery-prizes', ...adminOnly, poolCtl.createPrize);
router.patch('/lottery-prizes/:id', ...adminOnly, poolCtl.updatePrize);
router.delete('/lottery-prizes/:id', ...adminOnly, poolCtl.deletePrize);
// 系統公告（發布＋紀錄）、問題回報（處理階段）、待處理獎勵（發放／取消退幣）
router.get('/notices', ...adminOnly, noticeCtl.adminListNotices);
router.post('/notices', ...adminOnly, noticeCtl.adminPublishNotice);
router.delete('/notices/:id', ...adminOnly, noticeCtl.adminDeleteNotice);
router.get('/reports', ...adminOnly, noticeCtl.adminListReports);
router.patch('/reports/:id', ...adminOnly, noticeCtl.adminUpdateReport);
router.delete('/reports/:id', ...adminOnly, noticeCtl.adminDeleteReport);
router.get('/rewards', ...adminOnly, rewardCtl.listRewards);
router.patch('/rewards/:kind/:id', ...adminOnly, rewardCtl.handleReward);
// 家長分享的物資：確認收到 → 加入抽獎獎池（或婉拒）
router.get('/donations', ...adminOnly, donationCtl.listDonations);
router.patch('/donations/:id', ...adminOnly, donationCtl.handleDonation);
// 出缺席：登記哪些學生（或整班）哪幾天不吃午餐，可以是未來的日期；團膳建議供應量依此扣人數
router.get('/absences', ...adminOnly, absenceCtl.dayView);
router.get('/absences/upcoming', ...adminOnly, absenceCtl.listUpcoming);
router.post('/absences', ...adminOnly, absenceCtl.createAbsences);
router.delete('/absences/:id', ...adminOnly, absenceCtl.deleteAbsence);
// 報表（Excel）：團膳建議供應量（一天或一週）、菜色喜好統計
router.get('/export/supply', ...adminOnly, exportCtl.exportSupply);
router.get('/export/serving', ...adminOnly, exportCtl.exportServing);   // 打菜志工表
// 團膳建議供應量要列哪些班（預設全部納入）
router.get('/supply-scope', ...adminOnly, exportCtl.getSupplyScope);
router.put('/supply-scope', ...adminOnly, exportCtl.setSupplyScope);
router.get('/export/preferences', ...adminOnly, exportCtl.exportPreferences);
router.get('/bucket-tare', ...adminOnly, getBucketTare);
router.post('/bucket-tare/measure', ...adminOnly, measureBucketTare);
router.put('/bucket-tare', ...adminOnly, updateBucketTare);

// 資料檢查
const wrap = (fn) => async (req, res) => {
  try {
    return res.status(200).json({ success: true, ...(await fn(req)) });
  } catch (error) {
    if (error.status && error.status < 500) return res.status(error.status).json({ success: false, message: error.message });
    console.error('資料檢查失敗:', error);
    return res.status(500).json({ success: false, message: error.message || '資料檢查失敗' });
  }
};
router.get('/consistency', ...adminOnly, wrap(() => consistency.scan()));
router.post('/consistency/fix', ...adminOnly, wrap((req) => consistency.fix(String(req.body.type || ''))));
router.get('/consistency/balances', ...adminOnly, wrap((req) => consistency.checkBalances(String(req.query.classId || ''))));
router.post('/consistency/balances/fix', ...adminOnly, wrap((req) => consistency.fixBalances(String(req.body.classId || ''), req.user.uid)));

module.exports = router;
