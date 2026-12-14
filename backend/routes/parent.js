/** 家長：每日簽到（綁定學生得到 ESG 幣，數量在管理員面板調整）、查看孩子午餐狀況、分享物資。 */
const express = require('express');
const router = express.Router();
const { parentSignIn, getChildStatus } = require('../controllers/parentController');
const donation = require('../controllers/donationController');
const { authenticate, requireRole } = require('../middleware/auth');
const { ROLES } = require('../config/schema');

const parentOnly = requireRole(ROLES.PARENT);

router.post('/sign-in', authenticate, parentOnly, parentSignIn);
router.get('/child-status', authenticate, parentOnly, getChildStatus);
// 分享物資：登記、看處理進度、撤回還沒收到的（見 controllers/donationController.js）
router.get('/donations', authenticate, parentOnly, donation.myDonations);
router.post('/donations', authenticate, parentOnly, donation.createDonation);
router.post('/donations/:id/withdraw', authenticate, parentOnly, donation.withdrawDonation);

module.exports = router;
