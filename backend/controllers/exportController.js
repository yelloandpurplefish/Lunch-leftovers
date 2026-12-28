/**
 * 管理員報表（Excel）。
 *
 *   GET /api/admin/export/supply?date=YYYY-MM-DD&range=day|week
 *       團膳業者的建議供應量。range=day（預設）只算這一天；range=week 算這一天起連續 7 天，一個檔案。
 *       只列「納入範圍」的班（GET｜PUT /api/admin/supply-scope 設定，預設全部納入）。
 *       人數＝班級人數扣掉那天登記的缺席（管理員面板「出缺席」，見 lib/attendance.js）；
 *       整班缺席的班照樣列出，供應量是 0，備註寫原因。
 *       份量規則同今日菜單的建議打菜量（lib/serving.js）：
 *         主食每人 2 飯匙、共 stapleG 公克（預設 130 g）；其他菜一匙 scoopG 公克（預設 150 g）；
 *         兩道副菜依體位增減半匙（只算有來吃的學生的體位）；湯每人一碗（以碗數表示）。
 *       每班一列，供餐人數後面是有來吃的學生各體位幾人（標準、過輕、過重、無體位資料）。
 *       檔名帶日期：團膳建議供應量_2026-12-21.xlsx；一週是 團膳建議供應量_2026-12-21至2026-12-27.xlsx
 *
 *   GET /api/admin/export/serving?date=YYYY-MM-DD&range=day|week
 *       打菜志工表：每班每位同學每道菜打多少（飯匙、匙、碗），重點是匙數（使用者指定逐人列出，2026-12-28）。
 *       每班一段：表頭寫供餐人數與有來吃的人各體位幾人（標準、過輕、過重、無體位資料），
 *       一位同學一列（請假的寫「請假」），沒有帳號的人照標準份量一列，最後是全班合計。
 *       班級範圍、人數、份量跟團膳建議供應量同一套；跟午餐長、導師頁面的「今日打菜表」是同一張表。
 *       range=week 時一天一張工作表。檔名：打菜志工表_2026-12-21.xlsx
 *
 *   GET /api/admin/export/preferences?since=&until=
 *       學生的菜色喜好統計（每日菜色問卷）與菜色建議。建議的判斷規則寫在檔案的「說明」工作表。
 *
 * 團膳建議供應量與菜色喜好只有班級彙總與菜色彙總，沒有學生姓名、學號；缺席只寫人數與原因，不寫是誰。
 * 打菜志工表例外：有座號、姓名與每人份量（只有管理員能匯出）；個人的請假原因不寫。
 */
const { db } = require('../config/firebase');
const { COL, ROLES, MENU_SLOTS, SLOT_LABEL, STATS } = require('../config/schema');
const { today, isYmd, addDays, rangeYmd, ymd } = require('../lib/dates');
const { getSettings } = require('../lib/settings');
const { getDayMenu } = require('../lib/dailyMenu');
const { UNDERWEIGHT, NORMAL, OVERWEIGHT } = require('../lib/bmi');
const { amountFor, amountText, bodyGroups, studentServing, NO_DATA } = require('../lib/serving');
const { classLabel } = require('../lib/roster');
const { schoolClasses, inSupplyScope, absencesOn, headcounts, absenceNote } = require('../lib/attendance');
const { buildXlsx, sendXlsx } = require('../lib/xlsx');

const bad = (res, status, message) => res.status(status).json({ success: false, message });
const round = (v, d = 1) => Math.round(Number(v) * 10 ** d) / 10 ** d;
const byLabel = (a, b) => a.label.localeCompare(b.label, 'zh-Hant', { numeric: true });
const UNKNOWN = NO_DATA;
const CATEGORIES = [NORMAL, OVERWEIGHT, UNDERWEIGHT];
/** 體位人數欄（使用者指定：標準、過輕、過重；沒有資料的另外一欄，加起來才等於供餐人數）。 */
const BODY_COLS = [[NORMAL, '標準'], [UNDERWEIGHT, '過輕'], [OVERWEIGHT, '過重'], [UNKNOWN, UNKNOWN]];
const bodyHeaders = () => BODY_COLS.map(([, h]) => ({ header: h, width: h === UNKNOWN ? 11 : 7 }));
const bodyValues = (groups) => BODY_COLS.map(([k]) => (groups ? groups[k] : null));
const labelOf = (c) => classLabel(c.grade, c.name) || c.id;
const WEEK_DAYS = 7;
const weekday = (d) => '日一二三四五六'[new Date(`${d}T00:00:00Z`).getUTCDay()];
const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

// ── 團膳建議供應量：範圍 ────────────────────────────────────────────

/** GET /api/admin/supply-scope — 本校每班有沒有納入團膳建議供應量。 */
const getSupplyScope = async (req, res) => {
  try {
    const [classes, studentsSnap] = await Promise.all([
      schoolClasses(req.user.schoolId || null),
      db.collection(COL.users).where('role', '==', ROLES.STUDENT).select('classId', 'isActive').get(),
    ]);
    const roster = new Map();
    studentsSnap.docs.forEach((d) => {
      const u = d.data();
      if (u.isActive !== false) roster.set(u.classId, (roster.get(u.classId) || 0) + 1);
    });
    const rows = classes.map((c) => ({
      classId: c.id, label: labelOf(c), grade: c.grade || '',
      enrolled: Math.max(Number(c.headcount) || 0, roster.get(c.id) || 0),
      included: inSupplyScope(c),
    })).sort(byLabel);
    return res.status(200).json({ success: true, classes: rows });
  } catch (error) {
    console.error('取得供應範圍失敗:', error);
    return bad(res, 500, '取得供應範圍失敗');
  }
};

/** PUT /api/admin/supply-scope  body: { includedClassIds: [...] } — 沒列到的本校班級就是不納入。 */
const setSupplyScope = async (req, res) => {
  try {
    const ids = req.body && req.body.includedClassIds;
    if (!Array.isArray(ids)) return bad(res, 400, '請給 includedClassIds（陣列）');
    const want = new Set(ids.map(String));
    const classes = await schoolClasses(req.user.schoolId || null);
    const known = new Set(classes.map((c) => c.id));
    const unknown = [...want].filter((id) => !known.has(id));
    if (unknown.length) return bad(res, 400, `有 ${unknown.length} 個班級不存在，請重新整理`);
    if (!want.size) return bad(res, 400, '至少要納入一個班');
    const batch = db.batch();
    let changed = 0;
    classes.forEach((c) => {
      const excluded = !want.has(c.id);
      if ((c.supplyExcluded === true) === excluded) return;
      batch.update(db.collection(COL.classes).doc(c.id), { supplyExcluded: excluded });
      changed += 1;
    });
    if (changed) await batch.commit();
    const out = classes.length - want.size;
    return res.status(200).json({
      success: true, changed,
      message: `已更新範圍：納入 ${want.size} 班${out ? `，不納入 ${out} 班` : '（全部納入）'}`,
    });
  } catch (error) {
    console.error('更新供應範圍失敗:', error);
    return bad(res, 500, '更新供應範圍失敗');
  }
};

// ── 團膳建議供應量：計算 ────────────────────────────────────────────

/**
 * 一天的供應量。classes 只傳納入範圍的班。
 * 回傳 { date, served, note, dishes, classRows, isBowls(slot), qty(slot,row), total(fn) }；
 * 不供餐的日子 served=false、classRows 空。
 */
function daySupply({ date, menu, settings, classes, students, absences }) {
  const serving = settings.serving || {};
  const opts = { scoopG: serving.scoopG, stapleG: serving.stapleG };
  const isBowls = (slot) => (amountFor(slot, null, opts) || {}).unit === 'bowls';
  if (!menu.served || !menu.dishes.length) {
    return { date, served: false, note: menu.note || '', dishes: [], classRows: [], opts, isBowls };
  }
  const dishes = menu.dishes.filter((d) => MENU_SLOTS.includes(d.slot));
  const heads = headcounts(classes, students, absences);

  // 每班有來吃的學生各體位幾人（缺席的不算；沒有資料的照一般份量，見 lib/serving.js 的 bodyGroups）
  const byClass = new Map(classes.map((c) => [c.id, []]));
  students.forEach((u) => { if (byClass.has(u.classId)) byClass.get(u.classId).push(u); });

  // 某體位某道菜每人的份量（湯用碗數，其他用公克）
  const perPerson = (slot, cat) => amountFor(slot, cat === UNKNOWN ? null : cat, opts);

  const classRows = classes.map((c) => {
    const h = heads.get(c.id);
    const groups = bodyGroups(byClass.get(c.id), h, settings);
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
    return {
      classId: c.id, label: labelOf(c), grade: c.grade || '',
      enrolled: h.enrolled, absent: h.absent, servings: h.servings, note: absenceNote(h), groups, amounts,
      head: h, members: byClass.get(c.id),   // 打菜志工表逐人列出時用
    };
  }).filter((r) => r.enrolled > 0).sort(byLabel);

  return { date, served: true, note: menu.note || '', dishes, classRows, opts, isBowls, settings };
}

const qtyOf = (day, slot, r) => {
  const a = r.amounts[slot];
  if (!a) return null;
  return day.isBowls(slot) ? a.bowls : a.grams;
};
const sumRows = (rows, fn) => rows.reduce((a, r) => a + (fn(r) || 0), 0);

/** 說明工作表共用的幾行。 */
function ruleLines(opts, excluded) {
  return [
    ['供餐人數＝班級人數 − 缺席。班級人數以班級設定為準；名冊上的在籍學生比班級人數多時，用名冊人數。'],
    ['缺席依管理員面板「出缺席」的登記（可以登記未來的日期）；整班缺席的班供應量是 0，備註寫原因。匯出之後才登記或取消的缺席不會反映在這份檔案，請重新匯出。'],
    [excluded.length
      ? `只列納入範圍的班（管理員面板「報表」設定）。這次沒有納入：${excluded.join('、')}。`
      : '納入範圍：全部的班（管理員面板「報表」可以設定不納入的班）。'],
    [`主食每人 2 飯匙，共 ${opts.stapleG || 130} 公克；其他菜一匙 ${opts.scoopG || 150} 公克（兩個公克數在管理員面板「設定」可調）。`],
    ['主菜、蔬菜每人 1 匙；湯每人 1 碗（約 150 公克，以碗數表示）。'],
    ['兩道副菜每人 1 匙，依體位增減半匙：過重少半匙、過輕多半匙（只算有來吃的學生）。其他菜不依體位增減。'],
    ['體位依衛福部「兒童及青少年生長身體質量指數建議值」（102.06.11），依年齡、性別判定；查不到年齡或性別時用管理員面板設定的界線。'],
    [`沒有身高體重資料的學生、班級人數比名冊多出來的人（${UNKNOWN}），照一般份量。`],
    ['這是建議量，沒有算進打菜損耗；實際叫餐量請依往年經驗加減。'],
  ];
}

/** 一天：供應總表、全校總量、各班體位、說明。 */
function daySheets(day, excluded) {
  const { date, dishes, classRows, opts } = day;
  const total = (fn) => sumRows(classRows, fn);
  const colTitle = (d) => `${SLOT_LABEL[d.slot]}　${d.name}（${day.isBowls(d.slot) ? '碗' : 'g'}）`;
  const dishTotal = (d) => total((r) => qtyOf(day, d.slot, r));
  const groupTotal = (cat) => total((r) => r.groups[cat]);
  const enrolledTotal = total((r) => r.enrolled);
  const absentTotal = total((r) => r.absent);
  const servingsTotal = total((r) => r.servings);

  const summaryRows = dishes.map((d) => {
    const n = amountFor(d.slot, null, opts);
    const o = amountFor(d.slot, OVERWEIGHT, opts);
    const u = amountFor(d.slot, UNDERWEIGHT, opts);
    const bowls = n.unit === 'bowls';
    const sum = dishTotal(d);
    return [
      SLOT_LABEL[d.slot], d.name, amountText(n), amountText(o), amountText(u),
      bowls ? null : n.grams, sum, bowls ? '碗' : '公克', bowls ? null : round(sum / 1000, 2),
    ];
  });

  return [
    {
      name: '供應總表',
      columns: [
        { header: '班級', width: 10 }, { header: '班級人數', width: 9 }, { header: '缺席', width: 7 },
        { header: '供餐人數', width: 9 }, ...bodyHeaders(),
        ...dishes.map((d) => ({ header: colTitle(d), width: 18 })),
        { header: '備註', width: 26, wrap: true },
      ],
      rows: [
        ...classRows.map((r) => [r.label, r.enrolled, r.absent, r.servings, ...bodyValues(r.groups),
          ...dishes.map((d) => qtyOf(day, d.slot, r)), r.note]),
        { bold: true, values: ['全校合計', enrolledTotal, absentTotal, servingsTotal, ...BODY_COLS.map(([k]) => groupTotal(k)),
          ...dishes.map(dishTotal), ''] },
        ['換算公斤', null, null, null, ...BODY_COLS.map(() => null),
          ...dishes.map((d) => (day.isBowls(d.slot) ? null : round(dishTotal(d) / 1000, 2))), ''],
        [],
        [`菜單日期 ${date}（${weekday(date)}）`],
      ],
    },
    {
      name: '全校總量',
      columns: [
        { header: '欄位', width: 8 }, { header: '菜色', width: 16 },
        { header: '每人（標準）', width: 12 }, { header: '過重', width: 10 }, { header: '過輕', width: 10 },
        { header: '標準每人公克', width: 12 }, { header: '全校建議總量', width: 14 }, { header: '單位', width: 8 },
        { header: '換算公斤', width: 10 },
      ],
      rows: [
        ...summaryRows,
        [],
        { values: ['日期', date], bold: true },
        ['班級人數', null, enrolledTotal],
        ['缺席', null, absentTotal],
        ['供餐人數', null, servingsTotal],
        ['標準', null, groupTotal(NORMAL)],
        ['過重', null, groupTotal(OVERWEIGHT)],
        ['過輕', null, groupTotal(UNDERWEIGHT)],
        [UNKNOWN, null, groupTotal(UNKNOWN), '（照一般份量）'],
      ],
    },
    {
      name: '各班體位',
      columns: [
        { header: '班級', width: 10 }, { header: '供餐人數', width: 9 },
        { header: '標準', width: 9 }, { header: '過重', width: 7 }, { header: '過輕', width: 7 }, { header: UNKNOWN, width: 11 },
      ],
      rows: [
        ...classRows.map((r) => [r.label, r.servings, r.groups[NORMAL], r.groups[OVERWEIGHT], r.groups[UNDERWEIGHT], r.groups[UNKNOWN]]),
        { bold: true, values: ['合計', servingsTotal, groupTotal(NORMAL), groupTotal(OVERWEIGHT), groupTotal(UNDERWEIGHT), groupTotal(UNKNOWN)] },
      ],
    },
    {
      name: '說明',
      columns: [{ header: '團膳建議供應量怎麼算', width: 100, wrap: true }],
      freeze: false,
      rows: [
        [`菜單日期：${date}（${weekday(date)}）`],
        ['「供應總表」逐班列出有來吃的學生各體位幾人（標準、過輕、過重、無體位資料，加起來是供餐人數）和每道菜的建議量，最後是全校合計；湯以碗數表示，其他以公克表示。'],
        ...ruleLines(opts, excluded),
      ],
    },
  ];
}

/**
 * 一週：一週總表（每天每班一列，每天有當日合計，最後是一週合計）、每日合計、各班每日人數、說明。
 * 每天的菜不一樣，所以欄位用菜單欄位（主食、主菜…），菜名寫在當日合計那一列的備註與「每日合計」。
 */
function weekSheets(days, excluded) {
  const first = days[0];
  const last = days[days.length - 1];
  const served = days.filter((d) => d.served);
  const opts = first.opts;
  const unit = (slot) => (first.isBowls(slot) ? '碗' : 'g');
  const slotCols = MENU_SLOTS.map((slot) => ({ header: `${SLOT_LABEL[slot]}（${unit(slot)}）`, width: 12 }));
  const dayLabel = (d) => `${d.date}（${weekday(d.date)}）`;
  const menuText = (d) => d.dishes.map((x) => x.name).join('、');
  const dayTotal = (d, fn) => sumRows(d.classRows, fn);
  const slotTotal = (d, slot) => (d.dishes.some((x) => x.slot === slot) ? dayTotal(d, (r) => qtyOf(d, slot, r)) : null);
  const weekSlot = (slot) => served.reduce((a, d) => a + (slotTotal(d, slot) || 0), 0);
  const weekOf = (f) => served.reduce((a, d) => a + dayTotal(d, (r) => r[f]), 0);

  const mainRows = [];
  days.forEach((d) => {
    if (!d.served) {
      mainRows.push([d.date, weekday(d.date), d.note || '不供餐', null, null, null, ...bodyValues(null), ...MENU_SLOTS.map(() => null), '']);
      return;
    }
    d.classRows.forEach((r) => {
      mainRows.push([d.date, weekday(d.date), r.label, r.enrolled, r.absent, r.servings, ...bodyValues(r.groups),
        ...MENU_SLOTS.map((slot) => qtyOf(d, slot, r)), r.note]);
    });
    mainRows.push({
      bold: true,
      values: [d.date, weekday(d.date), '當日合計', dayTotal(d, (r) => r.enrolled), dayTotal(d, (r) => r.absent),
        dayTotal(d, (r) => r.servings), ...BODY_COLS.map(([k]) => dayTotal(d, (r) => r.groups[k])),
        ...MENU_SLOTS.map((slot) => slotTotal(d, slot)), menuText(d)],
    });
  });
  mainRows.push({
    bold: true,
    values: [`${first.date} 到 ${last.date}`, '', '一週合計', null, weekOf('absent'), weekOf('servings'),
      ...BODY_COLS.map(([k]) => served.reduce((a, d) => a + dayTotal(d, (r) => r.groups[k]), 0)),
      ...MENU_SLOTS.map((slot) => weekSlot(slot)), `供餐 ${served.length} 天（人數欄是人次）`],
  });
  mainRows.push(['', '', '換算公斤', null, null, null, ...bodyValues(null),
    ...MENU_SLOTS.map((slot) => (first.isBowls(slot) ? null : round(weekSlot(slot) / 1000, 2))), '']);

  // 各班每天的供餐人數（不供餐的日子空白）
  const classes = new Map();
  served.forEach((d) => d.classRows.forEach((r) => { if (!classes.has(r.classId)) classes.set(r.classId, r.label); }));
  const classList = [...classes.entries()].map(([id, label]) => ({ id, label })).sort(byLabel);
  const servingsOn = (d, id) => {
    if (!d.served) return null;
    const r = d.classRows.find((x) => x.classId === id);
    return r ? r.servings : null;
  };

  return [
    {
      name: '一週總表',
      columns: [
        { header: '日期', width: 11 }, { header: '星期', width: 5 }, { header: '班級', width: 10 },
        { header: '班級人數', width: 9 }, { header: '缺席', width: 7 }, { header: '供餐人數', width: 9 },
        ...bodyHeaders(),
        ...slotCols,
        { header: '備註', width: 34, wrap: true },
      ],
      rows: mainRows,
    },
    {
      name: '每日合計',
      columns: [
        { header: '日期', width: 11 }, { header: '星期', width: 5 }, { header: '菜單', width: 40, wrap: true },
        { header: '供餐人數', width: 9 }, ...slotCols,
      ],
      rows: [
        ...days.map((d) => (d.served
          ? [d.date, weekday(d.date), menuText(d), dayTotal(d, (r) => r.servings), ...MENU_SLOTS.map((slot) => slotTotal(d, slot))]
          : [d.date, weekday(d.date), d.note || '不供餐', null, ...MENU_SLOTS.map(() => null)])),
        { bold: true, values: ['一週合計', '', `供餐 ${served.length} 天`, weekOf('servings'), ...MENU_SLOTS.map((slot) => weekSlot(slot))] },
        ['換算公斤', '', '', null, ...MENU_SLOTS.map((slot) => (first.isBowls(slot) ? null : round(weekSlot(slot) / 1000, 2)))],
      ],
    },
    {
      name: '各班人數',
      columns: [
        { header: '班級', width: 10 },
        ...days.map((d) => ({ header: `${md(d.date)}（${weekday(d.date)}）`, width: 9 })),
        { header: '一週人次', width: 9 },
      ],
      rows: [
        ...classList.map((c) => {
          const per = days.map((d) => servingsOn(d, c.id));
          return [c.label, ...per, per.reduce((a, v) => a + (v || 0), 0)];
        }),
        {
          bold: true,
          values: ['合計', ...days.map((d) => (d.served ? dayTotal(d, (r) => r.servings) : null)), weekOf('servings')],
        },
      ],
    },
    {
      name: '說明',
      columns: [{ header: '團膳建議供應量（一週）怎麼算', width: 100, wrap: true }],
      freeze: false,
      rows: [
        [`期間：${dayLabel(first)} 到 ${dayLabel(last)}，共 ${days.length} 天，其中供餐 ${served.length} 天。`],
        ['「一週總表」每天每班一列，每天最後是當日合計（備註寫那天的菜），檔案最後是一週合計；每天的菜不同，欄位用菜單欄位（主食、主菜…）。供餐人數後面是那天有來吃的學生各體位幾人。'],
        ['「每日合計」一天一列；「各班人數」是各班每天的供餐人數，空白是不供餐。一週合計的人數是人次（每天加起來）。'],
        ['每天的人數各自扣掉那天的缺席。要看某一天每道菜的菜名欄，請匯出那一天。'],
        ...ruleLines(opts, excluded),
      ],
    },
  ];
}

/**
 * 團膳建議供應量與打菜志工表共用：讀日期、班級範圍、學生、菜單、缺席，算出每天每班的人數與份量。
 * 有問題回 { error: [status, message] }。
 */
async function loadSupplyDays(req) {
  const start = isYmd(req.query.date) ? req.query.date : today();
  const week = req.query.range === 'week';
  const dates = week ? rangeYmd(start, WEEK_DAYS) : [start];
  const [settings, allClasses, usersSnap, menus, absenceLists] = await Promise.all([
    getSettings(),
    schoolClasses(req.user.schoolId || null),
    db.collection(COL.users).where('role', '==', ROLES.STUDENT)
      .select('classId', 'isActive', 'seatNo', 'displayName', 'bmi', 'heightCm', 'weightKg', 'age', 'gender').get(),
    Promise.all(dates.map((d) => getDayMenu(d))),
    Promise.all(dates.map((d) => absencesOn(d))),
  ]);
  const end = dates[dates.length - 1];
  if (!menus.some((m) => m.served && m.dishes.length)) {
    return { error: [404, week
      ? `${start} 到 ${end} 都沒有菜單（或不供餐），沒有東西可以算`
      : `${start} 沒有菜單（或不供餐），沒有東西可以算`] };
  }
  const classes = allClasses.filter(inSupplyScope);
  const excluded = allClasses.filter((c) => !inSupplyScope(c)).map(labelOf)
    .sort((a, b) => a.localeCompare(b, 'zh-Hant', { numeric: true }));
  if (!classes.length) return { error: [404, '沒有納入範圍的班級，請到「報表」設定納入的班'] };
  const students = usersSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const days = dates.map((date, i) => daySupply({ date, menu: menus[i], settings, classes, students, absences: absenceLists[i] }));
  if (!days.some((d) => d.classRows.length)) return { error: [404, '納入範圍的班級都沒有人數，沒有東西可以算'] };
  return { start, end, week, days, excluded };
}

const exportSupply = async (req, res) => {
  try {
    const r = await loadSupplyDays(req);
    if (r.error) return bad(res, ...r.error);
    const { start, end, week, days, excluded } = r;
    if (!week) {
      return sendXlsx(res, buildXlsx(daySheets(days[0], excluded)), `團膳建議供應量_${start}.xlsx`, `supply_${start}.xlsx`);
    }
    return sendXlsx(res, buildXlsx(weekSheets(days, excluded)),
      `團膳建議供應量_${start}至${end}.xlsx`, `supply_${start}_${end}.xlsx`);
  } catch (error) {
    console.error('匯出團膳建議供應量失敗:', error);
    return bad(res, 500, '匯出團膳建議供應量失敗');
  }
};

// ── 打菜志工表 ────────────────────────────────────────────────────

/** 欄位固定照六個菜單欄位；某天沒有那道菜就空著。 */
const SERVING_COLS = [
  { header: '班級', width: 9 }, { header: '座號', width: 6 }, { header: '姓名', width: 12 },
  ...MENU_SLOTS.map((slot) => {
    const a = amountFor(slot, null, {});
    return { header: `${SLOT_LABEL[slot]}（${a.unit === 'rice' ? '飯匙' : a.unit === 'bowls' ? '碗' : '匙'}）`, width: 11 };
  }),
  { header: '備註', width: 26 },
];

/** 各體位人數的一句話，表頭、頁面共用的寫法。 */
const groupText = (g) => `標準 ${g[NORMAL]} 人、過輕 ${g[UNDERWEIGHT]} 人、過重 ${g[OVERWEIGHT]} 人、${UNKNOWN} ${g[UNKNOWN]} 人`;

/**
 * 一天的打菜志工表：每班一段，班與班之間空一列。班級欄每一列都寫，篩選時不會掉。
 *   表頭列（粗體）：班級、供餐人數、各體位人數
 *   菜名列（粗體）：今天每個欄位是什麼菜
 *   每位同學一列：座號、姓名、每道菜的份量（數字，單位在欄名），備註寫多打／少打／請假
 *   沒有帳號的人一列（班級人數比帳號多時）、全班合計一列（粗體）
 * 整班缺席（或今天沒有人吃）的班只有表頭列，寫原因。
 */
function servingRowsOf(day) {
  const rows = [];
  day.classRows.forEach((r, i) => {
    if (i > 0) rows.push([]);
    const head = `供餐 ${r.servings} 人（班級 ${r.enrolled} 人、缺席 ${r.absent} 人）`;
    if (r.servings <= 0) {
      rows.push({ values: [r.label, '', head, ...MENU_SLOTS.map(() => null), r.note || '今天沒有人吃午餐'], bold: true });
      return;
    }
    const sheet = studentServing(day.dishes, r.members, r.head, day.settings, day.opts);
    const bySlot = new Map(sheet.dishes.map((d) => [d.slot, d]));
    rows.push({ values: [r.label, '', head, ...MENU_SLOTS.map(() => null), groupText(sheet.groups)], bold: true });
    rows.push({ values: [r.label, '', '今日菜色', ...MENU_SLOTS.map((s) => (bySlot.get(s) || {}).name || ''), ''], bold: true });
    const cells = (fn) => MENU_SLOTS.map((s) => (bySlot.has(s) ? fn(s) : null));
    sheet.rows.forEach((u) => {
      rows.push([r.label, u.seatNo, u.name, ...cells((s) => (u.absent ? null : u.amounts[s])), u.note]);
    });
    if (sheet.extra > 0) {
      rows.push([r.label, '', `沒有帳號 ${sheet.extra} 人`, ...cells((s) => sheet.standard[s] * sheet.extra),
        `班級人數比帳號多，每人照標準份量（${sheet.extra} 人合計）`]);
    }
    rows.push({ values: [r.label, '', '全班合計', ...cells((s) => sheet.totals[s]), ''], bold: true });
  });
  return rows;
}

function servingRuleLines(opts, excluded) {
  return [
    ['給班上打菜志工看的總表：每班每位同學每道菜打多少，重點是匙數。數字的單位寫在欄名（飯匙、匙、碗）。'],
    [`標準份量：主食 2 飯匙（共約 ${opts.stapleG || 130} 公克）；主菜、副菜一、副菜二、蔬菜各 1 匙（一匙約 ${opts.scoopG || 150} 公克）；湯 1 碗（約 150 公克）。`],
    ['兩道副菜依體位增減半匙：過輕多半匙、過重少半匙，備註欄會寫；其他菜每個人都一樣。沒有身高體重資料的同學照標準份量。'],
    [`每班第一列寫供餐人數與有來吃的人各體位幾人（標準、過輕、過重、${UNKNOWN}）；請假的同學寫「請假」，不打菜。`],
    ['班級人數比帳號多時，多出來的人照標準份量另外一列。全班合計＝有來吃的同學＋沒有帳號的人。'],
    ['供餐人數＝班級人數 − 缺席（管理員面板「出缺席」）。匯出之後才登記或取消的缺席不會反映在這份檔案，請重新匯出。'],
    [excluded.length
      ? `只列納入範圍的班（跟團膳建議供應量一樣）。這次沒有納入：${excluded.join('、')}。`
      : '納入範圍：全部的班（跟團膳建議供應量一樣，管理員面板「報表」可以設定）。'],
    ['這張表有學生姓名與份量（看得出誰過輕、過重），請只發給該班的打菜志工與導師；個人的請假原因不寫。'],
  ];
}

const exportServing = async (req, res) => {
  try {
    const r = await loadSupplyDays(req);
    if (r.error) return bad(res, ...r.error);
    const { start, end, week, days, excluded } = r;
    const opts = days[0].opts;
    const label = (d) => `${d.date}（${weekday(d.date)}）`;
    const served = days.filter((d) => d.served && d.classRows.length);
    // 一天一張工作表（一週時每張的名字是日期）
    const main = served.map((d) => ({
      name: week ? `${d.date.slice(5)}（${weekday(d.date)}）` : '打菜志工表',
      columns: SERVING_COLS,
      rows: [...servingRowsOf(d), [], [`菜單日期 ${label(d)}`]],
    }));
    const skipped = days.filter((d) => !d.served).map((d) => `${label(d)}${d.note ? `：${d.note}` : ''}`);
    const sheets = [...main, {
      name: '說明',
      columns: [{ header: '打菜志工表怎麼看', width: 100, wrap: true }],
      freeze: false,
      rows: [
        [week ? `期間：${label(days[0])} 到 ${label(days[days.length - 1])}，共 ${days.length} 天，一天一張工作表。` : `菜單日期：${label(days[0])}`],
        ...(skipped.length ? [[`不供餐（沒有工作表）：${skipped.join('；')}`]] : []),
        ...servingRuleLines(opts, excluded),
      ],
    }];
    return sendXlsx(res, buildXlsx(sheets),
      week ? `打菜志工表_${start}至${end}.xlsx` : `打菜志工表_${start}.xlsx`,
      week ? `serving_${start}_${end}.xlsx` : `serving_${start}.xlsx`);
  } catch (error) {
    console.error('匯出打菜志工表失敗:', error);
    return bad(res, 500, '匯出打菜志工表失敗');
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
      schoolClasses(req.user.schoolId || null),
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

module.exports = { exportSupply, exportServing, exportPreferences, getSupplyScope, setSupplyScope, PREF };
