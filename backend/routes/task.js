const express = require('express');
const router = express.Router();
/**
 * 只剩每日菜色問卷（不發幣）。
 * ESG 幣看學生拍的餐盤結果（/api/plate）；全班剩食量由午餐長在 /api/record 稱重紀錄。
 */
const { submitSurvey, getSurveyToday } = require('../controllers/taskController');
const { authenticate, requireRole } = require('../middleware/auth');
const { ROLES } = require('../config/schema');

// 每日菜色問卷只給學生（畫面上也只有學生看得到）；以前任何登入的人都能交，家長、技術員的回答會混進統計
router.post('/submit-survey', authenticate, requireRole(ROLES.STUDENT), submitSurvey);
// 今天的問卷交了沒（每日任務的完成提示用）
router.get('/survey-today', authenticate, requireRole(ROLES.STUDENT), getSurveyToday);

module.exports = router;
