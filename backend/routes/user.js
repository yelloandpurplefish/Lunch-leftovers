const express = require('express');
const router = express.Router();
const { getProfile } = require('../controllers/userController');
const { getMessagesForChild } = require('../controllers/parentController');
const { authenticate, requireRole } = require('../middleware/auth');
const { ROLES } = require('../config/schema');

router.get('/profile', authenticate, getProfile);
// 學生首頁的「家長的話」：家長簽到時寫的話（見 controllers/parentController.js）
router.get('/parent-messages', authenticate, requireRole(ROLES.STUDENT), getMessagesForChild);

module.exports = router;
