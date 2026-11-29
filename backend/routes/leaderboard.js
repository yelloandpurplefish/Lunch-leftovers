/** 個人 ESG 幣排行榜與班際排行。 */
const express = require('express');
const router = express.Router();
const { getLeaderboard, getClassBoard, getMyRanks } = require('../controllers/leaderboardController');
const { authenticate } = require('../middleware/auth');

router.get('/', authenticate, getLeaderboard);
router.get('/classes', authenticate, getClassBoard);
router.get('/me', authenticate, getMyRanks);

module.exports = router;
