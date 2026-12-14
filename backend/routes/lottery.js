const express = require('express');
const router = express.Router();
const { spinLottery, getLotteryPool, getLotteryHistory, getLatestGrandPrize } = require('../controllers/lotteryController');
const { authenticate } = require('../middleware/auth');
const { requireLotteryOpen } = require('../lib/shop');

// 抽獎有自己的開關（跟兌換商城分開）；關閉時看紀錄、看公告不受影響
router.post('/spin', authenticate, requireLotteryOpen, spinLottery);
router.get('/pool', authenticate, getLotteryPool);
router.get('/history', authenticate, getLotteryHistory);
router.get('/announcement', authenticate, getLatestGrandPrize);

module.exports = router;
