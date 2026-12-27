/**
 * 個人 ESG 幣排行榜（英雄榜）。
 *
 *  GET /api/leaderboard?period=week|month|term&within=school|class&limit=
 *  GET /api/leaderboard/classes?period=week|month|term   班際排行（全校，比人均）
 *  GET /api/leaderboard/me?period=week                  首頁：我的班排、校排、這段期間家長簽到給的幣
 *
 * 沒有給 limit 時顯示幾名由管理員面板決定（leaderboard.size，預設 20）。
 *
 * 排的是週期內**獲得**的 ESG（只算正向增減）：把幣花掉不該掉名次。
 * 同一列附上各來源（拍餐盤、家長簽到、管理員調整）的拆解。
 * 姓名中間遮掉（王○明）：全校登入的人都看得到這張榜，包括家長與技術員；只有自己那一列看全名。
 *
 * population 是範圍內在籍學生總數（首頁「我的排名 名次/總人數」的分母），
 * total 是這段期間有拿到幣、真的上榜的人數。
 *
 * 班際排行：比**人均**——全班同學這段期間獲得的 ESG 加總 ÷ 全班在籍學生數（取到小數一位），
 * 人多的班不會因為人多就贏。加總跟個人榜同一個算法；學生算在他**現在**的班。
 *
 * 用 coin_transactions 依日期區間查（索引 ownerType, coin, date），
 * 不把 users 全表撈回 Node 端排序。
 */
const { db } = require('../config/firebase');
const { COL, COIN_HOLDER_ROLES, COIN_SOURCES, ESG } = require('../config/schema');
const { daysAgo } = require('../lib/dates');
const { classLabel, maskName } = require('../lib/roster');
const { getSettings } = require('../lib/settings');

const bad = (res, status, message) => res.status(status).json({ success: false, message });

const PERIOD_DAYS = { week: 7, month: 30, term: 120 };

/** 期間內每位使用者獲得的 ESG（只算正數）與各來源拆解。 */
async function earnedSince(since) {
  const snap = await db.collection(COL.coinTx)
    .where('ownerType', '==', 'user')
    .where('coin', '==', ESG)
    .where('date', '>=', since)
    .get();

  const agg = new Map();
  snap.docs.forEach((d) => {
    const t = d.data();
    const amount = Number(t.amount || 0);
    // 對帳補登只是讓總帳與餘額一致，不是這段期間「賺到」的
    // 對帳補登、取消兌換的退幣都不是「賺到」的；扣幣（負數）也不算
    if (amount <= 0 || t.refType === 'reconcile' || t.refType === 'exchange_refund') return;
    const cur = agg.get(t.ownerId) || { ESG: 0, bySource: {} };
    cur.ESG += amount;
    if (t.source && COIN_SOURCES[t.source]) cur.bySource[t.source] = (cur.bySource[t.source] || 0) + amount;
    agg.set(t.ownerId, cur);
  });
  return agg;
}

/** 一次取多位使用者（getAll 一次最多 30 筆）。 */
async function loadUsers(ids) {
  const users = new Map();
  for (let i = 0; i < ids.length; i += 30) {
    const chunk = ids.slice(i, i + 30);
    const snaps = await db.getAll(...chunk.map((id) => db.collection(COL.users).doc(id)));
    snaps.forEach((s) => { if (s.exists) users.set(s.id, s.data()); });
  }
  return users;
}

/**
 * 登入後英雄榜、首頁的排名、班際榜會同時打進來，查的是同一段期間：
 * 正在查的就共用同一次結果，查完立刻丟掉（不是快取，不會讀到舊資料）。
 */
const inflight = new Map();
function earnersSince(since) {
  if (!inflight.has(since)) {
    const job = (async () => {
      const agg = await earnedSince(since);
      const users = await loadUsers([...agg.keys()]);
      return { agg, users };
    })().finally(() => inflight.delete(since));
    inflight.set(since, job);
  }
  return inflight.get(since);
}

/** 範圍內的在籍學生人數（用 count，不把帳號撈回來）。停用的帳號 isActive 一定是 false。 */
async function countStudents({ within, classId, schoolId }) {
  let q = db.collection(COL.users).where('role', 'in', COIN_HOLDER_ROLES);
  if (within === 'class') {
    if (!classId) return 0;
    q = q.where('classId', '==', classId);
  } else if (schoolId) {
    q = q.where('schoolId', '==', schoolId);
  }
  const [all, off] = await Promise.all([
    q.count().get(),
    q.where('isActive', '==', false).count().get(),
  ]);
  return Math.max(0, all.data().count - off.data().count);
}

function inScope(u, { within, classId, schoolId }) {
  if (!u || u.isActive === false) return false;
  if (!COIN_HOLDER_ROLES.includes(u.role)) return false;        // 只有學生入榜
  if (within === 'class') return Boolean(classId) && u.classId === classId;
  return !schoolId || u.schoolId === schoolId;
}

const getLeaderboard = async (req, res) => {
  try {
    const period = PERIOD_DAYS[req.query.period] ? req.query.period : 'week';
    const within = req.query.within === 'class' ? 'class' : 'school';
    const settings = await getSettings();
    const size = Math.round(Number(settings.leaderboard && settings.leaderboard.size)) || 20;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || size, 1), 100);
    const since = daysAgo(PERIOD_DAYS[period] - 1);

    const scope = { within, classId: req.user.classId, schoolId: req.user.schoolId };
    // 總人數只是首頁排名的分母：數不出來（例如正式庫的索引還在建）就退回上榜人數，榜單照常出來
    const [{ agg, users }, population] = await Promise.all([
      earnersSince(since),
      countStudents(scope).catch((err) => { console.error('計算在籍學生數失敗:', err.message); return 0; }),
    ]);
    const ids = [...agg.keys()];

    const rows = ids
      .map((id) => ({ id, a: agg.get(id), u: users.get(id) }))
      .filter(({ u }) => inScope(u, scope))
      .map(({ id, a, u }) => ({
        id,
        // 全校都看得到這張榜（家長、技術員也是），別人的名字中間遮掉；自己那一列看全名
        displayName: !u.displayName ? '匿名' : id === req.user.uid ? u.displayName : maskName(u.displayName),
        className: u.className || null,
        classLabel: u.className ? classLabel(u.grade, u.className) : null,
        ESG: Math.round(a.ESG),
        bySource: Object.fromEntries(Object.entries(a.bySource).map(([k, v]) => [k, Math.round(v)])),
        me: id === req.user.uid,
      }))
      .filter((r) => r.ESG > 0)
      .sort((a, b) => b.ESG - a.ESG);

    rows.forEach((r, i) => { r.rank = i + 1; });

    return res.status(200).json({
      success: true,
      period,
      within,
      since,
      total: rows.length,
      population: Math.max(population, rows.length),
      rows: rows.slice(0, limit),
      me: rows.find((r) => r.me) || null,
      sources: COIN_SOURCES,
    });
  } catch (error) {
    console.error('取得排行榜失敗:', error);
    return bad(res, 500, error.message || '取得排行榜失敗');
  }
};

/**
 * GET /api/leaderboard/classes?period= — 班際排行，範圍全校。
 * 比人均 ESG＝全班獲得的 ESG 加總 ÷ 全班在籍學生數（停用的帳號不算），取到小數一位；
 * 名次也用取過的人均排，畫面上一樣的數字就是同一名。班上沒有在籍學生的人均是 0。
 */
const getClassBoard = async (req, res) => {
  try {
    const period = PERIOD_DAYS[req.query.period] ? req.query.period : 'week';
    const since = daysAgo(PERIOD_DAYS[period] - 1);
    const schoolId = req.user.schoolId || null;

    // 在籍人數跟光盤率統計同一種讀法（statsController）：只讀 classId 與 isActive 兩欄
    const [{ agg, users }, classSnap, studentSnap] = await Promise.all([
      earnersSince(since),
      db.collection(COL.classes).get(),
      db.collection(COL.users).where('role', 'in', COIN_HOLDER_ROLES).select('classId', 'isActive').get(),
    ]);
    const members = new Map();
    studentSnap.docs.forEach((d) => {
      const u = d.data();
      if (u.isActive === false || !u.classId) return;
      members.set(u.classId, (members.get(u.classId) || 0) + 1);
    });
    const classes = classSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((c) => !schoolId || (c.schoolId || null) === schoolId);

    // 算在學生現在的班；哪些班屬於這所學校以班級本身為準
    const totals = new Map(classes.map((c) => [c.id, 0]));
    agg.forEach((a, uid) => {
      const u = users.get(uid);
      if (!u || u.isActive === false || !COIN_HOLDER_ROLES.includes(u.role) || !totals.has(u.classId)) return;
      totals.set(u.classId, totals.get(u.classId) + a.ESG);
    });

    const rows = classes
      .map((c) => {
        const ESG = Math.round(totals.get(c.id));
        const students = members.get(c.id) || 0;
        return {
          classId: c.id,
          classLabel: classLabel(c.grade, c.name) || c.id,
          perCapita: students > 0 ? Math.round((ESG / students) * 10) / 10 : 0,
          ESG,
          students,
          mine: Boolean(req.user.classId) && c.id === req.user.classId,
        };
      })
      .sort((a, b) => b.perCapita - a.perCapita || a.classLabel.localeCompare(b.classLabel, 'zh-Hant', { numeric: true }));
    // 同分同名次（1、2、2、4）：沒拿到幣的班一起排在最後，不該分出先後
    rows.forEach((r, i) => { r.rank = i > 0 && r.perCapita === rows[i - 1].perCapita ? rows[i - 1].rank : i + 1; });

    return res.status(200).json({
      success: true,
      period,
      since,
      total: rows.length,
      rows,
      mine: rows.find((r) => r.mine) || null,
    });
  } catch (error) {
    console.error('取得班際排行失敗:', error);
    return bad(res, 500, error.message || '取得班際排行失敗');
  }
};

/**
 * GET /api/leaderboard/me?period=week — 首頁 ESG 幣列：班排、校排、家長簽到給的幣。
 * 跟英雄榜同一套算法（期間內獲得的幣，花掉不掉名次）；這段期間沒拿到幣就不在榜上（rank 為 null）。
 */
const getMyRanks = async (req, res) => {
  try {
    const period = PERIOD_DAYS[req.query.period] ? req.query.period : 'week';
    const since = daysAgo(PERIOD_DAYS[period] - 1);
    const base = { classId: req.user.classId, schoolId: req.user.schoolId };
    const safeCount = (scope) => countStudents(scope).catch((err) => {
      console.error('計算在籍學生數失敗:', err.message);
      return 0;
    });
    const [{ agg, users }, schoolPop, classPop] = await Promise.all([
      earnersSince(since),
      safeCount({ ...base, within: 'school' }),
      safeCount({ ...base, within: 'class' }),
    ]);

    const rankIn = (within) => {
      const ids = [...agg.keys()]
        .filter((id) => inScope(users.get(id), { ...base, within }) && agg.get(id).ESG > 0)
        .sort((a, b) => agg.get(b).ESG - agg.get(a).ESG);
      const i = ids.indexOf(req.user.uid);
      return { rank: i >= 0 ? i + 1 : null, ranked: ids.length };
    };
    const school = rankIn('school');
    const klass = req.user.classId ? rankIn('class') : { rank: null, ranked: 0 };
    const mine = agg.get(req.user.uid) || { ESG: 0, bySource: {} };

    return res.status(200).json({
      success: true,
      period,
      since,
      school: { rank: school.rank, population: Math.max(schoolPop, school.ranked) },
      class: { rank: klass.rank, population: Math.max(classPop, klass.ranked) },
      earned: Math.round(mine.ESG),
      parentSignIn: Math.round(mine.bySource.parent || 0),
    });
  } catch (error) {
    console.error('取得我的排名失敗:', error);
    return bad(res, 500, error.message || '取得我的排名失敗');
  }
};

module.exports = { getLeaderboard, getClassBoard, getMyRanks };
