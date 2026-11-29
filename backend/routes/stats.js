/** 剩餘量變化曲線、菜色剩食排名、光盤率變化。 */
const express = require('express');
const router = express.Router();
const { getLeftoverTrend, getDishRanking, getCleanRate } = require('../controllers/statsController');
const { authenticate } = require('../middleware/auth');

router.get('/leftover-trend', authenticate, getLeftoverTrend);
router.get('/dish-ranking', authenticate, getDishRanking);
router.get('/clean-rate', authenticate, getCleanRate);

module.exports = router;
