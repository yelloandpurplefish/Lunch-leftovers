const express = require('express');
const router = express.Router();
const { spinLottery, getLotteryHistory, getLatestGrandPrize } = require('../controllers/lotteryController');
const { authenticate } = require('../middleware/auth');
const { requireShopOpen } = require('../lib/shop');

// 抽獎也是花幣：商城關閉時跟兌換一起停（看紀錄、看公告不受影響）
router.post('/spin', authenticate, requireShopOpen, spinLottery);
router.get('/history', authenticate, getLotteryHistory);
router.get('/announcement', authenticate, getLatestGrandPrize);

module.exports = router;
