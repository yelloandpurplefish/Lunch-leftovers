/** 系統公告（看、標已讀）與系統問題回報（送出、看自己的進度）。所有登入的人都能用。 */
const express = require('express');
const { authenticate } = require('../middleware/auth');
const ctl = require('../controllers/noticeController');

const notices = express.Router();
notices.get('/', authenticate, ctl.getMyNotices);
notices.get('/unread', authenticate, ctl.getUnread);
notices.post('/seen', authenticate, ctl.markSeen);

const reports = express.Router();
reports.post('/', authenticate, ctl.createReport);
reports.get('/mine', authenticate, ctl.getMyReports);

module.exports = { notices, reports };
