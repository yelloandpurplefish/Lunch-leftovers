const express = require('express');
const router = express.Router();
const { testFirebase } = require('../controllers/debugController');

// 只在連模擬器時掛上（server.js 與 lib/runtimeFlags.js）
router.get('/firebase', testFirebase);

module.exports = router;
