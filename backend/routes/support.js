/**
 * 跨班支援（每班每菜品剩餘量）。
 * 本班這一桶低於「空桶門檻」時，才回傳高於門檻的其他班（門檻在管理員面板調，support.emptyBucketG）。
 */
const express = require('express');
const router = express.Router();
const { getDishStatus, getDishAcrossClasses } = require('../controllers/supportController');
const { authenticate, requireClass } = require('../middleware/auth');

router.get('/dishes', authenticate, requireClass, getDishStatus);
router.get('/dish/:dishId', authenticate, requireClass, getDishAcrossClasses);

module.exports = router;
