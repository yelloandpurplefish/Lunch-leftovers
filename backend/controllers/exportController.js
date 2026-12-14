/**
 * 管理員報表（Excel）。
 *
 *   GET /api/admin/export/supply?date=YYYY-MM-DD
 *       團膳業者的建議供應量：依每位學生的體位，算出每班、全校每道菜要準備多少。
 *       規則同今日菜單的建議打菜量（lib/serving.js）：
 *         主食每人 stapleG 公克（預設 180 g）；其他菜一匙 scoopG 公克（預設 150 g）；
 *         兩道副菜依體位增減半匙；湯每人一碗（以碗數表示）。
 *
 *   GET /api/admin/export/preferences?since=&until=
 *       學生的菜色喜好統計（每日菜色問卷）與菜色建議。建議的判斷規則寫在檔案的「說明」工作表。
 *
 * 只有班級彙總與菜色彙總，沒有學生姓名、學號；不喜歡的原因只標日期與班級。
 */
const { db } = require('../config/firebase');
const { COL, ROLES, MENU_SLOTS, SLOT_LABEL, STATS } = require('../config/schema');
const { today, isYmd, addDays, rangeYmd, ymd } = require('../lib/dates');
const { getSettings } = require('../lib/settings');
const { getDayMenu } = require('../lib/dailyMenu');
const { intakeAdvice, UNDERWEIGHT, NORMAL, OVERWEIGHT } = require('../lib/bmi');
const { amountFor, amountText } = require('../lib/serving');
const { classLabel } = require('../lib/roster');
const { buildXlsx, sendXlsx } = require('../lib/xlsx');

const bad = (res, status, message) => res.status(status).json({ success: false, message });
const round = (v, d = 1) => Math.round(Number(v) * 10 ** d) / 10 ** d;
const byLabel = (a, b) => a.label.localeCompare(b.label, 'zh-Hant', { numeric: true });
const UNKNOWN = '無體位資料';
const CATEGORIES = [NORMAL, OVERWEIGHT, UNDERWEIGHT];

/** 管理員所在學校的班級（沒有 schoolId 的資料一律算進來，跟年級統計同一套規則）。 */
async function schoolClasses(req) {
  const schoolId = req.user.schoolId || null;
  return (await db.collection(COL.classes).get()).docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((c) => !schoolId || (c.schoolId || null) === schoolId);
}

// ── 團膳建議供應量 ──────────────────────────────────────────────────

const exportSupply = async (req, res) => {
  try {
    const date = isYmd(req.query.date) ? req.query.date : today();
    const [menu, settings, classes, usersSnap] = await Promise.all([
      getDayMenu(date),
      getSettings(),
      schoolClasses(req),
      db.collection(COL.users).where('role', '==', ROLES.STUDENT)
        .select('classId', 'isActive', 'bmi', 'heightCm', 'weightKg', 'age', 'gender').get(),
    ]);
    if (!menu.served || !menu.dishes.length) return bad(res, 404, `${date} 沒有菜單（或不供餐），沒有東西可以算`);

    const serving = settings.serving || {};
    const opts = { scoopG: serving.scoopG, stapleG: serving.stapleG };
    const dishes = menu.dishes.filter((d) => MENU_SLOTS.includes(d.slot));

    // 每班各體位幾人
    const counts = new Map(classes.map((c) => [c.id, { [NORMAL]: 0, [OVERWEIGHT]: 0, [UNDERWEIGHT]: 0, students: 0 }]));
    usersSnap.docs.forEach((d) => {
      const u = d.data();
      if (u.isActive === false || !counts.has(u.classId)) return;
      const k = counts.get(u.classId);
      k.students += 1;
      const cat = intakeAdvice(u, settings).category;
      if (CATEGORIES.includes(cat)) k[cat] += 1;
    });

    // 某體位某道菜每人幾公克（湯回 null，用碗數）
    const perPerson = (slot, cat) => amountFor(slot, cat === UNKNOWN ? null : cat, opts);

    const classRows = classes.map((c) => {
      const k = counts.get(c.id);
      // 份數以班級人數為準；名冊上的學生比較多時用名冊（人數沒更新）
      const servings = Math.max(Number(c.headcount) || 0, k.students);
      const known = k[NORMAL] + k[OVERWEIGHT] + k[UNDERWEIGHT];
      const groups = { ...k, [UNKNOWN]: Math.max(0, servings - known) };
      const amounts = {};
      dishes.forEach((d) => {
        let grams = 0;
        let bowls = 0;
        [...CATEGORIES, UNKNOWN].forEach((cat) => {
          const a = perPerson(d.slot, cat);
          if (!a || !groups[cat]) return;
          if (a.unit === 'bowls') bowls += a.amount * groups[cat];
          else grams += a.grams * groups[cat];
        });
        amounts[d.slot] = { grams: round(grams, 0), bowls };
      });
      return { label: classLabel(c.grade, c.name) || c.id, grade: c.grade || '', servings, groups, amounts };
    }).filter((r) => r.servings > 0).sort(byLabel);

    if (!classRows.length) return bad(res, 404, '還沒有班級（或班級都沒有人數），沒有東西可以算');

    const total = (fn) => classRows.reduce((a, r) => a + fn(r), 0);
    const unitOf = (d) => (amountFor(d.slot, null, opts) || {}).unit;
    const qty = (d, r) => (unitOf(d) === 'bowls' ? r.amounts[d.slot].bowls : r.amounts[d.slot].grams);
    const colTitle = (d) => `${SLOT_LABEL[d.slot]}　${d.name}（${unitOf(d) === 'bowls' ? '碗' : 'g'}）`;

    const summaryRows = dishes.map((d) => {
      const n = amountFor(d.slot, null, opts);
      const o = amountFor(d.slot, OVERWEIGHT, opts);
      const u = amountFor(d.slot, UNDERWEIGHT, opts);
      const bowls = n.unit === 'bowls';
      const sum = total((r) => qty(d, r));
      return [
        SLOT_LABEL[d.slot], d.name, amountText(n), amountText(o), amountText(u),
        bowls ? null : n.grams, sum, bowls ? '碗' : '公克', bowls ? null : round(sum / 1000, 2),
      ];
    });

    const servingsTotal = total((r) => r.servings);
    const groupTotal = (cat) => total((r) => r.groups[cat]);
    const sheets = [
      {
        name: '全校總量',
        columns: [
          { header: '欄位', width: 8 }, { header: '菜色', width: 16 },
          { header: '每人（一般）', width: 12 }, { header: '過重', width: 10 }, { header: '過輕', width: 10 },
          { header: '一般每人公克', width: 12 }, { header: '全校建議總量', width: 14 }, { header: '單位', width: 8 },
          { header: '換算公斤', width: 10 },
        ],
        rows: [
          ...summaryRows,
          [],
          { values: ['日期', date], bold: true },
          ['供餐人數', null, servingsTotal],
          ['體位正常', null, groupTotal(NORMAL)],
          ['過重', null, groupTotal(OVERWEIGHT)],
          ['過輕', null, groupTotal(UNDERWEIGHT)],
          [UNKNOWN, null, groupTotal(UNKNOWN), '（照一般份量）'],
        ],
      },
      {
        name: '各班',
        columns: [
          { header: '班級', width: 10 }, { header: '供餐人數', width: 9 },
          { header: '體位正常', width: 9 }, { header: '過重', width: 7 }, { header: '過輕', width: 7 }, { header: UNKNOWN, width: 11 },
          ...dishes.map((d) => ({ header: colTitle(d), width: 18 })),
        ],
        rows: [
          ...classRows.map((r) => [
            r.label, r.servings, r.groups[NORMAL], r.groups[OVERWEIGHT], r.groups[UNDERWEIGHT], r.groups[UNKNOWN],
            ...dishes.map((d) => qty(d, r)),
          ]),
          {
            bold: true,
            values: ['合計', servingsTotal, groupTotal(NORMAL), groupTotal(OVERWEIGHT), groupTotal(UNDERWEIGHT), groupTotal(UNKNOWN),
              ...dishes.map((d) => total((r) => qty(d, r)))],
          },
        ],
      },
      {
        name: '說明',
        columns: [{ header: '團膳建議供應量怎麼算', width: 100, wrap: true }],
        freeze: false,
        rows: [
          [`菜單日期：${date}`],
          [`主食每人 ${opts.stapleG || 180} 公克；其他菜一匙 ${opts.scoopG || 150} 公克（管理員面板「設定」可調）。`],
          ['主菜、蔬菜每人 1 匙；湯每人 1 碗（以碗數表示）。'],
          ['兩道副菜每人 1 匙，依體位增減半匙：過重少半匙、過輕多半匙。其他菜不依體位增減。'],
          ['體位依衛福部「兒童及青少年生長身體質量指數建議值」（102.06.11），依年齡、性別判定；查不到年齡或性別時用管理員面板設定的界線。'],
          [`供餐人數以班級人數為準；名冊上的在籍學生比班級人數多時，用名冊人數。沒有身高體重資料的學生（${UNKNOWN}）照一般份量。`],
          ['這是建議量，沒有算進打菜損耗；實際叫餐量請依往年經驗加減。'],
        ],
      },
    ];
    return sendXlsx(res, buildXlsx(sheets), `團膳建議供應量_${date}.xlsx`, `supply_${date}.xlsx`);
  } catch (error) {
    console.error('匯出團膳建議供應量失敗:', error);
    return bad(res, 500, '匯出團膳建議供應量失敗');
  }
};

// ── 菜色喜好統計 ────────────────────────────────────────────────────

/** 建議的判斷門檻（也寫進「說明」工作表）。 */
const PREF = {
  minResponses: 10,       // 回覆少於這個數，不下結論
  dislikeHigh: 0.3,       // 不喜歡率到這裡算「不少人不喜歡」
  likeHigh: 0.3,          // 喜歡率到這裡算受歡迎
  dislikeLow: 0.15,       // 受歡迎還要不喜歡率低於這裡
  leftoverHigh: 1.1,      // 供應那幾天的人均剩食比期間平均高 10% 以上算偏高
};

function suggestion(r) {
  if (r.responses < PREF.minResponses) return { rank: 4, text: '回覆太少，先觀察' };
  const high = r.leftoverOnDays !== null && r.leftoverAll !== null && r.leftoverOnDays > r.leftoverAll * PREF.leftoverHigh;
  if (r.dislikeRate >= PREF.dislikeHigh && high) return { rank: 0, text: '建議換菜或大幅調整：不喜歡的人多，供應那幾天剩食也偏高' };
  if (r.dislikeRate >= PREF.dislikeHigh) return { rank: 1, text: '建議調整作法：參考不喜歡的原因（口味、口感、份量）' };
  if (high) return { rank: 2, text: '剩食偏高：檢討份量或搭配' };
  if (r.likeRate >= PREF.likeHigh && r.dislikeRate < PREF.dislikeLow) return { rank: 3, text: '受歡迎，建議保留' };
  return { rank: 3, text: '維持觀察' };
}

const exportPreferences = async (req, res) => {
  try {
    const until = isYmd(req.query.until) ? req.query.until : today();
    const since = isYmd(req.query.since) ? req.query.since : addDays(until, -89);
    if (since > until) return bad(res, 400, '開始日期不能晚於結束日期');
    const days = rangeYmd(since, 400).filter((d) => d <= until);
    if (days.length > 366) return bad(res, 400, '一次最多匯出一年');

    const schoolId = req.user.schoolId || null;
    const [surveySnap, dishSnap, sessionSnap, classes, settings] = await Promise.all([
      db.collection(COL.taskRecords).where('taskType', '==', 'survey').get(),
      db.collection(COL.dishes).get(),
      db.collection(COL.mealSessions).where('date', '>=', since)
        .select('date', 'status', 'servings', 'wastePerCapitaG', 'schoolId').get(),
      schoolClasses(req),
      getSettings(),
    ]);
    const dishById = new Map(dishSnap.docs.map((d) => [d.id, d.data()]));
    const classById = new Map(classes.map((c) => [c.id, c]));

    // 期間內每天的菜單：菜名 → 哪幾天有供應
    const menuRefs = days.map((d) => db.collection(COL.dailyMenu).doc(d));
    const served = new Map();       // 菜名 → { category, dates:Set }
    for (let i = 0; i < menuRefs.length; i += 100) {
      const snaps = await db.getAll(...menuRefs.slice(i, i + 100));
      snaps.forEach((s) => {
        if (!s.exists) return;
        const m = s.data();
        if (m.isActive === false || !m.dishes) return;
        MENU_SLOTS.forEach((slot) => {
          const dish = dishById.get(m.dishes[slot]);
          if (!dish || !dish.name) return;
          const cur = served.get(dish.name) || { category: dish.category || SLOT_LABEL[slot], dates: new Set() };
          cur.dates.add(s.id);
          served.set(dish.name, cur);
        });
      });
    }

    // 每天的全校人均剩食（只算已完成紀錄的班：剩食總量 ÷ 份數總和）
    const perDay = new Map();
    sessionSnap.docs.forEach((d) => {
      const s = d.data();
      if (s.date > until || s.status !== 'done' || !(Number(s.servings) > 0) || s.wastePerCapitaG == null) return;
      if (schoolId && (s.schoolId || null) !== schoolId) return;
      const cur = perDay.get(s.date) || { g: 0, n: 0 };
      cur.g += Number(s.wastePerCapitaG) * Number(s.servings);
      cur.n += Number(s.servings);
      perDay.set(s.date, cur);
    });
    const perCapitaOn = (dates) => {
      let g = 0; let n = 0;
      dates.forEach((dt) => { const v = perDay.get(dt); if (v) { g += v.g; n += v.n; } });
      return n > 0 ? round(g / n, 1) : null;
    };
    const leftoverAll = perCapitaOn([...perDay.keys()]);

    // 問卷：期間內的回覆
    const surveys = surveySnap.docs.map((d) => d.data()).map((r) => {
      const m = r.metadata || {};
      const date = isYmd(m.date) ? m.date : (r.completedAt && r.completedAt.toDate ? ymd(r.completedAt.toDate()) : null);
      return { userId: r.userId, date, favorite: m.favoriteFood || null, hate: m.hateFood || null, reason: m.reason || '' };
    }).filter((r) => r.date && r.date >= since && r.date <= until);

    // 回覆的人在哪一班（只拿班級，不拿姓名）
    const uids = [...new Set(surveys.map((s) => s.userId).filter(Boolean))];
    const userClass = new Map();
    for (let i = 0; i < uids.length; i += 100) {
      const snaps = await db.getAll(...uids.slice(i, i + 100).map((id) => db.collection(COL.users).doc(id)), { fieldMask: ['classId', 'grade', 'className'] });
      snaps.forEach((s) => { if (s.exists) userClass.set(s.id, s.data()); });
    }
    const classOf = (uid) => {
      const u = userClass.get(uid);
      if (!u) return '（已刪除的帳號）';
      const c = classById.get(u.classId);
      return c ? classLabel(c.grade, c.name) || c.id : (u.className ? classLabel(u.grade, u.className) : '（沒有班級）');
    };
    const responsesOn = new Map();
    surveys.forEach((s) => responsesOn.set(s.date, (responsesOn.get(s.date) || 0) + 1));

    // 菜色彙總：出現在菜單上的菜，加上問卷裡出現過、但期間菜單查不到的菜名
    const names = new Set([...served.keys(), ...surveys.flatMap((s) => [s.favorite, s.hate]).filter(Boolean)]);
    const rows = [...names].map((name) => {
      const info = served.get(name) || { category: '', dates: new Set() };
      const dates = [...info.dates];
      const responses = dates.reduce((a, d) => a + (responsesOn.get(d) || 0), 0);
      const likes = surveys.filter((s) => s.favorite === name).length;
      const dislikes = surveys.filter((s) => s.hate === name).length;
      const reasons = new Map();
      surveys.filter((s) => s.hate === name && s.reason).forEach((s) => {
        const k = s.reason.slice(0, 40);
        reasons.set(k, (reasons.get(k) || 0) + 1);
      });
      const r = {
        name,
        category: info.category,
        daysServed: dates.length,
        responses,
        likes,
        dislikes,
        likeRate: responses ? likes / responses : 0,
        dislikeRate: responses ? dislikes / responses : 0,
        leftoverOnDays: perCapitaOn(dates),
        leftoverAll,
        reasons: [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => (n > 1 ? `${k}（${n}）` : k)).join('；'),
      };
      return { ...r, suggest: suggestion(r) };
    }).sort((a, b) => a.suggest.rank - b.suggest.rank || b.dislikeRate - a.dislikeRate || b.likes - a.likes);

    // 各班最喜歡／最不喜歡
    const byClass = new Map();
    surveys.forEach((s) => {
      const label = classOf(s.userId);
      const cur = byClass.get(label) || { label, n: 0, fav: new Map(), hate: new Map() };
      cur.n += 1;
      if (s.favorite) cur.fav.set(s.favorite, (cur.fav.get(s.favorite) || 0) + 1);
      if (s.hate) cur.hate.set(s.hate, (cur.hate.get(s.hate) || 0) + 1);
      byClass.set(label, cur);
    });
    const top = (m) => {
      const e = [...m.entries()].sort((a, b) => b[1] - a[1])[0];
      return e ? `${e[0]}（${e[1]}）` : '';
    };

    const pct = (v) => round(v * 100, 1);
    const lastTerm = Number(settings.stats && settings.stats.lastTermAvgG) || null;
    const sheets = [
      {
        name: '菜色統計與建議',
        columns: [
          { header: '菜色', width: 14 }, { header: '類別', width: 7 }, { header: '供應天數', width: 8 },
          { header: '問卷回覆數', width: 9 }, { header: '最喜歡（票）', width: 9 }, { header: '最不喜歡（票）', width: 10 },
          { header: '喜歡率（%）', width: 9 }, { header: '不喜歡率（%）', width: 10 },
          { header: '供應那幾天的全校人均剩食（g）', width: 14 }, { header: '期間全校人均剩食（g）', width: 12 },
          { header: '常見的不喜歡原因', width: 40, wrap: true }, { header: '建議', width: 34, wrap: true },
        ],
        rows: rows.map((r) => [
          r.name, r.category, r.daysServed, r.responses, r.likes, r.dislikes,
          pct(r.likeRate), pct(r.dislikeRate), r.leftoverOnDays, r.leftoverAll, r.reasons, r.suggest.text,
        ]),
      },
      {
        name: '各班',
        columns: [{ header: '班級', width: 10 }, { header: '問卷回覆數', width: 10 }, { header: '最多人最喜歡', width: 22 }, { header: '最多人最不喜歡', width: 22 }],
        rows: [...byClass.values()].sort(byLabel).map((c) => [c.label, c.n, top(c.fav), top(c.hate)]),
      },
      {
        name: '不喜歡的原因',
        columns: [{ header: '日期', width: 11 }, { header: '班級', width: 10 }, { header: '菜色', width: 14 }, { header: '原因', width: 60, wrap: true }],
        rows: surveys.filter((s) => s.hate && s.reason)
          .sort((a, b) => b.date.localeCompare(a.date))
          .map((s) => [s.date, classOf(s.userId), s.hate, s.reason]),
      },
      {
        name: '說明',
        columns: [{ header: '菜色喜好統計怎麼算', width: 100, wrap: true }],
        freeze: false,
        rows: [
          [`期間：${since} 到 ${until}，問卷 ${surveys.length} 份。資料來自學生每天填的「今日菜色問卷」（最喜歡、最不喜歡一道菜與原因）。`],
          ['問卷回覆數：這道菜有供應的那幾天，全校共收到幾份問卷。喜歡率＝最喜歡票數 ÷ 回覆數；不喜歡率同理。'],
          [`供應那幾天的全校人均剩食：那幾天已完成剩食紀錄的班，剩食總量 ÷ 份數總和（剩食是所有菜色合併稱重，所以是「那一餐」的剩食，不只這道菜）。期間全校人均剩食是整段期間的同一個算法${lastTerm ? `；上學期全校平均是 ${lastTerm} g` : ''}。`],
          [`建議的判斷（依序，符合第一條就停）：回覆少於 ${PREF.minResponses} 份 → 先觀察；不喜歡率 ≥ ${PREF.dislikeHigh * 100}% 且供應那幾天人均剩食比期間平均高 ${Math.round((PREF.leftoverHigh - 1) * 100)}% 以上 → 換菜或大幅調整；不喜歡率 ≥ ${PREF.dislikeHigh * 100}% → 調整作法；人均剩食偏高 → 檢討份量；喜歡率 ≥ ${PREF.likeHigh * 100}% 且不喜歡率 < ${PREF.dislikeLow * 100}% → 保留；其他 → 維持觀察。`],
          ['這是輔助判斷的參考，請和營養師、廚房一起看原因再決定。'],
          [`剩食換算碳排的係數：每克剩食 ${STATS.co2ePerGram} g CO₂e。`],
        ],
      },
    ];
    return sendXlsx(res, buildXlsx(sheets), `菜色喜好統計_${since}_${until}.xlsx`, `preferences_${since}_${until}.xlsx`);
  } catch (error) {
    console.error('匯出菜色喜好統計失敗:', error);
    return bad(res, 500, '匯出菜色喜好統計失敗');
  }
};

module.exports = { exportSupply, exportPreferences, PREF };
