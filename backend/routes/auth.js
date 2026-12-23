const express = require('express');
const router = express.Router();
const { register, login, logout, verifyStudent, changePassword } = require('../controllers/authController');
const { authenticate } = require('../middleware/auth');

router.post('/register', register);
router.post('/login', login);
// 家長註冊前先驗證孩子資料（友善驗證按鈕用；不建立任何資料）
router.post('/verify-student', verifyStudent);
// 登出要撤銷這個帳號的 token，所以要先知道是誰
router.post('/logout', authenticate, logout);
// 第一次登入（或被重設後）把學校發的密碼換成自己的；只給待更換的帳號用
router.post('/change-password', authenticate, changePassword);

module.exports = router;
