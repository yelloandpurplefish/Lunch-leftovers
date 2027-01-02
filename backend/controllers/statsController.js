/**
 * 剩餘量變化曲線。
 *
 *  GET /api/stats/leftover-trend?scope=class|school&range=week|month&dishId=&classId=
 *
 *  · scope=class（預設）本班每日總剩食克數；給 dishId 就只看那道菜的變化。
 *  · scope=school 全校每日總剩食（各班加總），可看整體趨勢。
 *  · 日期會補齊（沒紀錄的日子填 null 而非 0）—— 0 代表「全部吃完」，
 *    沒量測代表「沒資料」，兩者在曲線上意義完全不同，不可混為一談。
 *
 *  · 每天另附人均剩食（perCapitaG）＝剩食克數 ÷ 供餐份數，**只算已經按下「完成紀錄」的班**：
 *    量到一半的數字會一路往上加，拿去跟昨天比會誤判成「少很多」。
 *  · today：今日人均與「跟上一次有完成紀錄的那天」比的增減百分比（通常就是昨天；
 *    週一跟上週五比）。前端的今日剩餘量框依增減變紅或變綠。
 *
 *  另外提供 GET /api/stats/dish-ranking：週期內最常被剩下的菜色，
 *  供排菜參考（資料來自 dish_leftovers，細到每班每菜品）。
 *
 *  GET /api/stats/grade?range=week|month&grade=   同年級各班比較（首頁的三張長條圖都用這支）
 *  · 每班一根：人均剩食克數、碳排量（人均剩食 × STATS.co2ePerGram）、光盤率，都是期間內每天的值取平均；
 *    最後一根是年級平均（各班平均再平均，每班一票）。另附每班每天的值，點一班看折線。
 *  · 學生、老師只能看自己的年級；管理員可以指定年級。
 *  · 各班的數字只是班級彙總，沒有任何個人資料。
 *
 *  GET /api/stats/clean-yesterday   上一個有人拍餐盤的日子（通常是昨天），全校各班的光盤率與全校平均
 *
 *  GET /api/stats/clean-rate?range=week|month&classId=   光盤率變化
 *  · 本班每天的光盤率＝餐盤剩 0–3%（光盤）的人數 ÷ 全班在籍學生數。
 *  · 全校平均＝當天有人拍餐盤的各班光盤率取平均（每班一票，不因人多而權重大）。
 *  · 那天沒有人拍就是 null（沒資料），不畫成 0。
 */
const { db } = require('../config/firebase');
const { COL, ids, COIN_HOLDER_ROLES, ROLES, STATS } = require('../config/schema');
const { daysAgo, rangeYmd, isYmd, today } = require('../lib/dates');
const { targetClassId } = require('../middleware/auth');
const { classLabel, canonicalClassName, boundStudentOf } = require('../lib/roster');
const { getSettings } = require('../lib/settings');

const bad = (res, status, message) => res.status(status).json({ success: false, message });
const round = (v, d = 1) => Math.round(Number(v) * Math.pow(10, d)) / Math.pow(10, d);

/** 稱重場次只讀算人均要的欄位（場次裡的菜色明細很大）。 */
const SESSION_FIELDS = ['classId', 'date', 'status', 'servings', 'schoolId'];

/** 期間內的稱重場次：本班直接用 doc id 取（不必建索引），全校用日期查再篩學校。 */
async function loadSessions({ scope, classId, since, days, schoolId }) {
  if (scope === 'class') {
    const refs = rangeYmd(since, days).map((date) => db.collection(COL.mealSessions).doc(ids.mealSession(classId, date)));
    const snaps = await db.getAll(...refs, { fieldMask: SESSION_FIELDS });
    return snaps.filter((x) => x.exists).map((x) => x.data());
  }
  const snap = await db.collection(COL.mealSessions).where('date', '>=', since).select(...SESSION_FIELDS).get();
  return snap.docs.map((d) => d.data()).filter((x) => (x.schoolId || null) === schoolId);
}

/**
 * 每天一個值的序列裡，今天跟前一個有值的日子比（通常是昨天；週一跟上週五比）。
 * 前一天是 0 而今天不是 0 時沒有百分比可說（changePct 為 null）。
 */
function compareLast(dates, daily) {
  const i = dates.indexOf(today());
  if (i < 0 || daily[i] === null) return null;
  for (let j = i - 1; j >= 0; j--) {
    if (daily[j] === null) continue;
    const prev = daily[j];
    const cur = daily[i];
    let changePct = null;
    if (prev > 0) changePct = Math.round(((cur - prev) / prev) * 100);
    else if (cur === 0) changePct = 0;
    return { date: dates[j], perCapitaG: prev, changePct, isYesterday: dates[j] === daysAgo(1) };
  }
  return null;
}

/** 今日人均跟上一次有完成紀錄的那天比。 */
function compareToday(points) {
  return compareLast(points.map((p) => p.date), points.map((p) => p.perCapitaG));
}

const getLeftoverTrend = async (req, res) => {
  try {
    const scope = req.query.scope === 'school' ? 'school' : 'class';
    const days = String(req.query.range || 'week').includes('month') ? 30 : 7;
    const since = daysAgo(days - 1);
    const dishId = req.query.dishId ? String(req.query.dishId) : null;
    // 只有管理員能指定別班；其他人一律是自己的班（跟稱重、餐盤同一套規則）
    const classId = targetClassId(req);
    if (classId === null) return bad(res, 403, '只能看自己班級');

    if (scope === 'class' && !classId) return bad(res, 400, '此帳號尚未編入班級');

    let q = db.collection(COL.dishLeftovers).where('date', '>=', since);
    q = scope === 'school'
      ? q.where('schoolId', '==', req.user.schoolId || null)
      : q.where('classId', '==', classId);
    if (dishId) q = q.where('dishId', '==', dishId);

    const schoolId = req.user.schoolId || null;
    const [snap, sessions] = await Promise.all([
      q.get(),
      loadSessions({ scope, classId, since, days, schoolId }),
    ]);

    // 依日期彙總（沒有資料的日子留 null）；另記每班每天的剩食，給人均用
    const byDate = new Map();
    const byClassDay = new Map();
    snap.docs.forEach((d) => {
      const x = d.data();
      const cur = byDate.get(x.date) || { leftoverG: 0, suppliedG: 0, co2e: 0, cost: 0, dishes: 0 };
      cur.leftoverG += Number(x.leftoverG || 0);
      cur.suppliedG += Number(x.suppliedG || 0);
      cur.co2e += Number(x.co2e || 0);
      cur.cost += Number(x.cost || 0);
      cur.dishes += 1;
      byDate.set(x.date, cur);
      const key = `${x.classId}|${x.date}`;
      byClassDay.set(key, (byClassDay.get(key) || 0) + Number(x.leftoverG || 0));
    });

    // 人均只算已完成紀錄的班：剩食 ÷ 份數（份數＝那天的供餐人數＝班級人數 − 缺席，見 lib/attendance.js）
    const perDay = new Map();
    sessions.forEach((x) => {
      const cur = perDay.get(x.date) || { leftoverG: 0, servings: 0, done: 0, measuring: 0 };
      if (x.status === 'done' && Number(x.servings) > 0) {
        cur.done += 1;
        cur.servings += Number(x.servings);
        cur.leftoverG += byClassDay.get(`${x.classId}|${x.date}`) || 0;
      } else {
        cur.measuring += 1;
      }
      perDay.set(x.date, cur);
    });
    const perCapita = (date) => {
      const v = perDay.get(date);
      return v && v.servings > 0 ? round(v.leftoverG / v.servings, 1) : null;
    };

    const points = rangeYmd(since, days).map((date) => {
      const v = byDate.get(date);
      if (!v) return { date, leftoverG: null, remainingPct: null, co2e: null, cost: null, perCapitaG: perCapita(date) };
      return {
        date,
        leftoverG: round(v.leftoverG, 1),
        remainingPct: v.suppliedG > 0 ? Math.round((v.leftoverG / v.suppliedG) * 100) : null,
        co2e: round(v.co2e, 3),
        cost: round(v.cost, 2),
        dishes: v.dishes,
        perCapitaG: perCapita(date),
      };
    });

    const t = perDay.get(today()) || { leftoverG: 0, servings: 0, done: 0, measuring: 0 };
    const todayBox = {
      date: today(),
      status: t.done ? 'done' : t.measuring ? 'measuring' : 'none',
      perCapitaG: perCapita(today()),
      leftoverG: t.done ? round(t.leftoverG, 1) : null,
      servings: t.servings,
      classesDone: t.done,
      classesMeasuring: t.measuring,
      compare: compareToday(points),
    };

    const measured = points.filter((p) => p.leftoverG !== null);
    return res.status(200).json({
      success: true,
      scope,
      range: `${days}d`,
      since,
      dishId,
      classId: scope === 'class' ? classId : null,
      points,
      today: todayBox,
      stats: {
        measuredDays: measured.length,
        totalLeftoverG: round(measured.reduce((a, p) => a + p.leftoverG, 0), 1),
        avgLeftoverG: measured.length ? round(measured.reduce((a, p) => a + p.leftoverG, 0) / measured.length, 1) : null,
        bestDay: measured.length ? measured.reduce((a, p) => (p.leftoverG < a.leftoverG ? p : a)).date : null,
        worstDay: measured.length ? measured.reduce((a, p) => (p.leftoverG > a.leftoverG ? p : a)).date : null,
      },
    });
  } catch (error) {
    console.error('取得剩餘量曲線失敗:', error);
    return bad(res, 500, error.message || '取得剩餘量曲線失敗');
  }
};

/** GET /api/stats/dish-ranking?scope=class|school&range= — 週期內最常被剩下的菜色 */
const getDishRanking = async (req, res) => {
  try {
    const scope = req.query.scope === 'school' ? 'school' : 'class';
    const days = String(req.query.range || 'month').includes('week') ? 7 : 30;
    const since = daysAgo(days - 1);
    const classId = targetClassId(req);
    if (classId === null) return bad(res, 403, '只能看自己班級');
    if (scope === 'class' && !classId) return bad(res, 400, '此帳號尚未編入班級');

    let q = db.collection(COL.dishLeftovers).where('date', '>=', since);
    q = scope === 'school'
      ? q.where('schoolId', '==', req.user.schoolId || null)
      : q.where('classId', '==', classId);
    const snap = await q.get();

    const byDish = new Map();
    snap.docs.forEach((d) => {
      const x = d.data();
      if (!x.dishId) return;
      const cur = byDish.get(x.dishId) || { dishName: x.dishName, category: x.category, leftoverG: 0, suppliedG: 0, times: 0 };
      cur.leftoverG += Number(x.leftoverG || 0);
      cur.suppliedG += Number(x.suppliedG || 0);
      cur.times += 1;
      byDish.set(x.dishId, cur);
    });

    const rows = [...byDish.entries()]
      .map(([dishId, v]) => ({
        dishId,
        dishName: v.dishName,
        category: v.category,
        times: v.times,
        totalLeftoverG: round(v.leftoverG, 1),
        avgRemainingPct: v.suppliedG > 0 ? Math.round((v.leftoverG / v.suppliedG) * 100) : 0,
      }))
      .sort((a, b) => b.avgRemainingPct - a.avgRemainingPct);

    rows.forEach((r, i) => { r.rank = i + 1; });

    return res.status(200).json({
      success: true,
      scope,
      range: `${days}d`,
      since,
      rows,
      mostLeftover: rows[0] || null,
      leastLeftover: rows[rows.length - 1] || null,
    });
  } catch (error) {
    console.error('取得菜色剩食排名失敗:', error);
    return bad(res, 500, error.message || '取得菜色剩食排名失敗');
  }
};

// ── 光盤率 ───────────────────────────────────────────────────────────

/**
 * 期間內每班每天拍了幾人、光盤幾人，以及各班在籍學生數。
 * 同時進來的請求（一個班的學生同時打開首頁）共用同一次查詢，查完就丟，不會讀到舊資料。
 */
const cleanInflight = new Map();
function cleanCounts(since, schoolId) {
  const key = `${since}|${schoolId || ''}`;
  if (!cleanInflight.has(key)) {
    const job = (async () => {
      const [classSnap, students, scans] = await Promise.all([
        db.collection(COL.classes).select('schoolId', 'grade', 'name').get(),
        db.collection(COL.users).where('role', 'in', COIN_HOLDER_ROLES).select('classId', 'isActive').get(),
        db.collection(COL.plateScans).where('date', '>=', since).select('classId', 'date', 'level').get(),
      ]);
      // 哪些班屬於這所學校，以班級本身為準（帳號與餐盤上的 schoolId 只是副本）
      const classes = new Map(classSnap.docs
        .filter((d) => !schoolId || (d.data().schoolId || null) === schoolId)
        .map((d) => [d.id, d.data()]));
      const inSchool = new Set(classes.keys());
      const size = new Map();
      students.docs.forEach((d) => {
        const u = d.data();
        if (u.isActive === false || !inSchool.has(u.classId)) return;
        size.set(u.classId, (size.get(u.classId) || 0) + 1);
      });
      const byClassDay = new Map();
      scans.docs.forEach((d) => {
        const x = d.data();
        if (!inSchool.has(x.classId)) return;
        const k = `${x.classId}|${x.date}`;
        const cur = byClassDay.get(k) || { scanned: 0, clean: 0 };
        cur.scanned += 1;
        if (x.level === 'clean') cur.clean += 1;
        byClassDay.set(k, cur);
      });
      return { size, byClassDay, classes };
    })().finally(() => cleanInflight.delete(key));
    cleanInflight.set(key, job);
  }
  return cleanInflight.get(key);
}

/** 光盤率（%）：光盤人數 ÷ 全班在籍學生數。學生中途轉班可能讓分子比分母大，夾在 100。 */
const cleanPct = (c, n) => (c && n > 0 ? Math.min(100, Math.round((c.clean / n) * 100)) : null);
const mean = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

/** GET /api/stats/clean-rate?range=week|month&classId= — 本班光盤率與全校平均 */
const getCleanRate = async (req, res) => {
  try {
    const days = String(req.query.range || 'week').includes('month') ? 30 : 7;
    const since = daysAgo(days - 1);
    const classId = targetClassId(req);
    if (classId === null) return bad(res, 403, '只能看自己班級');
    const schoolId = req.user.schoolId || null;

    const [{ size, byClassDay }, classSnap] = await Promise.all([
      cleanCounts(since, schoolId),
      classId ? db.collection(COL.classes).doc(classId).get() : null,
    ]);
    const klass = classSnap && classSnap.exists ? classSnap.data() : null;
    const classSize = classId ? size.get(classId) || 0 : 0;

    const points = rangeYmd(since, days).map((date) => {
      const mine = classId ? byClassDay.get(`${classId}|${date}`) || null : null;
      const rates = [];
      size.forEach((n, cid) => {
        const r = cleanPct(byClassDay.get(`${cid}|${date}`), n);
        if (r !== null) rates.push(r);
      });
      return {
        date,
        classRate: cleanPct(mine, classSize),
        classClean: mine ? mine.clean : null,
        classScanned: mine ? mine.scanned : null,
        schoolRate: mean(rates),
        schoolClasses: rates.length,
      };
    });

    const has = (k) => points.filter((p) => p[k] !== null).map((p) => p[k]);
    return res.status(200).json({
      success: true,
      range: `${days}d`,
      since,
      classId: classId || null,
      classLabel: klass ? classLabel(klass.grade, klass.name) : null,
      classSize,
      points,
      stats: {
        classDays: has('classRate').length,
        classAvg: mean(has('classRate')),
        schoolAvg: mean(has('schoolRate')),
      },
    });
  } catch (error) {
    console.error('取得光盤率失敗:', error);
    return bad(res, 500, error.message || '取得光盤率失敗');
  }
};

// ── 同年級各班比較 ───────────────────────────────────────────────────

const present = (xs) => xs.filter((v) => v !== null);
const mean1 = (xs) => (xs.length ? round(xs.reduce((a, b) => a + b, 0) / xs.length, 1) : null);
const co2 = (g) => (g === null ? null : round(g * STATS.co2ePerGram, 1));
const byLabel = (a, b) => a.classLabel.localeCompare(b.classLabel, 'zh-Hant', { numeric: true });

/** 這幾班在這幾天的稱重場次（用 doc id 直接取，只讀算人均要的欄位）。 */
async function loadGradeSessions(classIds, dates) {
  const refs = [];
  classIds.forEach((cid) => dates.forEach((date) => refs.push(db.collection(COL.mealSessions).doc(ids.mealSession(cid, date)))));
  const out = new Map();
  for (let i = 0; i < refs.length; i += 100) {
    const snaps = await db.getAll(...refs.slice(i, i + 100), { fieldMask: SESSION_FIELDS });
    snaps.filter((x) => x.exists).forEach((x) => { const s = x.data(); out.set(`${s.classId}|${s.date}`, s); });
  }
  return out;
}

/** 這幾班每天的剩食克數（dish_leftovers 加總；索引 classId + date，一次最多 30 班）。 */
async function loadGradeLeftovers(classIds, since) {
  const out = new Map();
  for (let i = 0; i < classIds.length; i += 30) {
    const snap = await db.collection(COL.dishLeftovers)
      .where('classId', 'in', classIds.slice(i, i + 30))
      .where('date', '>=', since)
      .select('classId', 'date', 'leftoverG')
      .get();
    snap.docs.forEach((d) => {
      const x = d.data();
      const k = `${x.classId}|${x.date}`;
      out.set(k, (out.get(k) || 0) + Number(x.leftoverG || 0));
    });
  }
  return out;
}

/** GET /api/stats/grade?range=week|month&grade= */
const getGradeStats = async (req, res) => {
  try {
    const days = String(req.query.range || 'week').includes('month') ? 30 : 7;
    const since = daysAgo(days - 1);
    const dates = rangeYmd(since, days);           // 最後一天就是今天
    const last = dates.length - 1;
    const schoolId = req.user.schoolId || null;
    const isAdmin = req.user.role === ROLES.ADMIN;

    const all = (await db.collection(COL.classes).get()).docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((c) => !schoolId || (c.schoolId || null) === schoolId);
    const mine = req.user.classId ? all.find((c) => c.id === req.user.classId) : null;
    const grades = [...new Set(all.map((c) => String(c.grade || '')).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'zh-Hant', { numeric: true }));
    const asked = String(req.query.grade || '').trim();

    let grade;
    if (isAdmin) {
      grade = asked || (mine ? String(mine.grade) : '') || grades[0] || null;
    } else {
      if (!mine) return bad(res, 400, '此帳號尚未編入班級');
      grade = String(mine.grade);
      if (asked && asked !== grade) return bad(res, 403, '只能看自己的年級');
    }

    const classes = all.filter((c) => grade && String(c.grade) === grade);
    const classIds = classes.map((c) => c.id);
    const [sessions, leftovers, clean, settings] = await Promise.all([
      loadGradeSessions(classIds, dates),
      loadGradeLeftovers(classIds, since),
      cleanCounts(since, schoolId),
      getSettings(),
    ]);
    // 比較基準：全校上學期的平均剩餘量（管理員面板可調，預設 110 g）與它換算的碳排
    const lastTerm = Number(settings.stats && settings.stats.lastTermAvgG);
    const benchmark = Number.isFinite(lastTerm) && lastTerm > 0
      ? { label: '全校上學期平均', leftoverG: round(lastTerm, 1), carbonG: co2(lastTerm) }
      : null;

    const rows = classes.map((c) => {
      // 人均只算按下「完成紀錄」的那天：量到一半的數字會一路往上加
      const lo = dates.map((date) => {
        const s = sessions.get(`${c.id}|${date}`);
        if (!s || s.status !== 'done' || !(Number(s.servings) > 0)) return null;
        return round((leftovers.get(`${c.id}|${date}`) || 0) / Number(s.servings), 1);
      });
      const n = clean.size.get(c.id) || 0;
      const detail = dates.map((date) => clean.byClassDay.get(`${c.id}|${date}`) || null);
      const rate = detail.map((x) => cleanPct(x, n));
      const loAvg = mean1(present(lo));
      // 全班合計（只加有完成紀錄、算得出人均的日子）：碳排量換算種幾棵樹用
      const totalG = dates.reduce((sum, date, i) => (lo[i] === null ? sum : sum + (leftovers.get(`${c.id}|${date}`) || 0)), 0);
      const ts = sessions.get(`${c.id}|${dates[last]}`);
      return {
        classId: c.id,
        classLabel: classLabel(c.grade, c.name) || c.id,
        shortLabel: canonicalClassName(c.grade, c.name) || c.id,
        mine: Boolean(mine) && c.id === mine.id,
        size: n,
        leftover: { daily: lo, avg: loAvg, days: present(lo).length, totalG: present(lo).length ? round(totalG, 1) : null },
        carbon: { daily: lo.map(co2), avg: co2(loAvg) },
        clean: { daily: rate, avg: mean(present(rate)), days: present(rate).length, detail },
        today: {
          status: !ts ? 'none' : ts.status === 'done' ? 'done' : 'measuring',
          perCapitaG: lo[last],
          leftoverG: ts && ts.status === 'done' ? round(leftovers.get(`${c.id}|${dates[last]}`) || 0, 1) : null,
          servings: ts ? Number(ts.servings) || 0 : 0,
          compare: compareLast(dates, lo),
        },
      };
    }).sort(byLabel);

    // 年級平均：每天是當天有資料的班取平均；長條那一根是各班的期間平均再平均（每班一票）
    const daily = (key, avg) => dates.map((_, i) => {
      const vs = present(rows.map((r) => r[key].daily[i]));
      return vs.length ? avg(vs) : null;
    });
    const loDaily = daily('leftover', mean1);
    const loAvg = mean1(present(rows.map((r) => r.leftover.avg)));
    const average = {
      label: grade ? `${grade} 年級平均` : '平均',
      leftover: { daily: loDaily, avg: loAvg },
      carbon: { daily: loDaily.map(co2), avg: co2(loAvg) },
      clean: {
        daily: daily('clean', mean),
        avg: mean(present(rows.map((r) => r.clean.avg))),
        classes: dates.map((_, i) => present(rows.map((r) => r.clean.daily[i])).length),
      },
      today: {
        status: rows.some((r) => r.today.status === 'done') ? 'done'
          : rows.some((r) => r.today.status === 'measuring') ? 'measuring' : 'none',
        perCapitaG: loDaily[last],
        classesDone: rows.filter((r) => r.today.status === 'done').length,
        classesMeasuring: rows.filter((r) => r.today.status === 'measuring').length,
        compare: compareLast(dates, loDaily),
      },
    };

    return res.status(200).json({
      success: true,
      range: `${days}d`,
      since,
      dates,
      grade,
      gradeLabel: grade ? `${grade} 年級` : null,
      grades: isAdmin ? grades : undefined,
      co2ePerGram: STATS.co2ePerGram,
      treeKgCo2e: STATS.treeKgCo2e,
      benchmark,
      myClassId: rows.some((r) => r.mine) ? mine.id : null,
      classes: rows,
      average,
    });
  } catch (error) {
    console.error('取得年級統計失敗:', error);
    return bad(res, 500, error.message || '取得年級統計失敗');
  }
};

/**
 * GET /api/stats/clean-yesterday — 學生首頁「今日午餐」拍照鍵旁邊的數字。
 * 上一個有人拍餐盤的日子（通常是昨天；週一是上週五，往回最多找 6 天），全校各班的光盤率與全校平均。
 * 跟光盤率長條圖用同一套算法，近 7 天的查詢也跟它共用。
 */
const getCleanYesterday = async (req, res) => {
  try {
    const schoolId = req.user.schoolId || null;
    const since = daysAgo(6);
    const { size, byClassDay, classes } = await cleanCounts(since, schoolId);
    const classIds = [...size.keys()];               // 有在籍學生的班
    const date = rangeYmd(since, 7).filter((d) => d < today()).reverse()
      .find((d) => classIds.some((cid) => byClassDay.has(`${cid}|${d}`))) || null;
    if (!date) return res.status(200).json({ success: true, date: null, classes: [], schoolAvg: null });

    // 家長沒有班級：標出孩子的班
    let myClassId = req.user.classId || null;
    if (!myClassId && req.user.role === ROLES.PARENT) {
      const child = await boundStudentOf(req.user);
      myClassId = child ? child.classId || null : null;
    }
    const rows = classIds.map((cid) => {
      const c = classes.get(cid) || {};
      return {
        classId: cid,
        classLabel: classLabel(c.grade, c.name) || cid,
        rate: cleanPct(byClassDay.get(`${cid}|${date}`), size.get(cid)),
        mine: Boolean(myClassId) && cid === myClassId,
      };
    }).sort(byLabel);
    return res.status(200).json({
      success: true,
      date,
      isYesterday: date === daysAgo(1),
      classes: rows,
      schoolAvg: mean(present(rows.map((r) => r.rate))),
    });
  } catch (error) {
    console.error('取得昨日光盤率失敗:', error);
    return bad(res, 500, error.message || '取得昨日光盤率失敗');
  }
};

module.exports = { getLeftoverTrend, getDishRanking, getCleanRate, getGradeStats, getCleanYesterday };
