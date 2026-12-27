const express = require('express');
const router = express.Router();
const { getTodayMenu, getServingSheet } = require('../controllers/menuController');
const { authenticate, requireRecorder } = require('../middleware/auth');

// 唯讀。菜單本身不是機密，但建議攝取熱量是依個人體位算的，所以仍要登入。
router.get('/today', authenticate, getTodayMenu);
// 打菜志工表：本班午餐長、導師（管理員用 classId 指定），權限跟全班剩食紀錄一樣
router.get('/serving-sheet', authenticate, requireRecorder, getServingSheet);

module.exports = router;
