const express = require('express');
const router = express.Router();
const { register, login, logout, verifyStudent, changePassword } = require('../controllers/authController');
const { authenticate } = require('../middleware/auth');
const { createCredentialGuard } = require('../lib/rateLimit');

// 帳密錯太多次就鎖住。三條路由共用同一組計數器，從註冊頁猜孩子的密碼也會被擋。
// 每條路由各自指定「被猜的帳號」是哪個欄位，要跟 controller 實際用的一樣。
const guard = createCredentialGuard();
const loginAccount = (body) => body.account || body.email;
const childAccount = (body) => body.studentAccount;

router.post('/register', guard(childAccount), register);
router.post('/login', guard(loginAccount), login);
// 家長註冊前先驗證孩子資料（友善驗證按鈕用；不建立任何資料）
router.post('/verify-student', guard(childAccount), verifyStudent);
// 登出要撤銷這個帳號的 token，所以要先知道是誰
router.post('/logout', authenticate, logout);
// 第一次登入（或被重設後）把學校發的密碼換成自己的；只給待更換的帳號用
router.post('/change-password', authenticate, changePassword);

module.exports = router;
