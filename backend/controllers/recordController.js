/**
 * 全班剩食紀錄：所有菜色倒進同一個廚餘桶，一班一天量一次。
 *
 * 輸入方式由管理員面板決定（settings.record.inputMode）：
 *   scale  ＝ 物聯網秤：廚餘桶放上這班的秤，按「讀取並記錄」，
 *            剩食 = 秤的 netG − 廚餘桶皮重（lib/bucketTare.js，全校共用）
 *   manual ＝ 手動輸入：午餐長或導師直接填剩食公克數（不含桶子）
 * 不管哪一種，都可以按「全部吃光」記 0。秤模式下秤壞了，管理員可以代為手動輸入。
 *
 * 量一次就完成當天紀錄（status: done），再量一次會覆蓋。寫入時同時更新：
 *   meal_sessions/{班_日期}            當天這班的場次：份數、供應量、這一次的結果
 *   dish_leftovers/{班_日期_all}       統計用的那一筆（slot = RECORD.COMBINED_SLOT）
 * 人均剩食、曲線、年級比較都是「依班級、日期加總 dish_leftovers」，不必因為改成合併稱重而改寫。
 * 以前逐道菜稱重留下的同一天各菜紀錄，在合併稱重時刪掉，不會跟合併那一筆重複加總。
 *
 * 份數（人均剩食的分母）＝當天的供餐人數＝班級人數 − 出缺席登記的缺席（lib/attendance.js），
 * 跟團膳建議供應量同一個數字。記錄之後才登記或取消缺席，refreshServings() 會把那幾天已記錄的人均重算。
 * 整班登記缺席的那天不用記錄。
 *
 * 這是**單純的紀錄**：不發幣、不排名。個人的回饋由學生拍自己的餐盤（plateController）。
 *
 * 權限：本班午餐長、導師、管理員（middleware/auth.js 的 requireRecorder）。
 * 午餐長、導師只能記今天；補登過去的日期只限管理員。
 */
const { db, admin } = require('../config/firebase');
const { COL, ids, ROLES, MENU_SLOTS, SLOT_LABEL, SLOT_CATEGORY, RECORD } = require('../config/schema');
const { today, isYmd, addDays, rangeYmd } = require('../lib/dates');
const { classServings } = require('../lib/attendance');
const { round } = require('../lib/scoring');
const { getSettings } = require('../lib/settings');
const bucketTare = require('../lib/bucketTare');
const scaleReadings = require('../lib/scaleReadings');

const COMBINED = RECORD.COMBINED_SLOT;
/** 手動輸入的上限：一班一餐剩 200 公斤以上一定是打錯。 */
const MAX_LEFTOVER_G = 200000;

const serverTime = () => admin.firestore.FieldValue.serverTimestamp();
const bad = (res, status, message, extra = {}) => res.status(status).json({ success: false, message, ...extra });
const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });

const sessionRef = (classId, date) => db.collection(COL.mealSessions).doc(ids.mealSession(classId, date));
const leftoverRef = (classId, date, slot) => db.collection(COL.dishLeftovers).doc(ids.dishLeftover(classId, date, slot));

const METHOD_LABEL = { scale: '物聯網秤', manual: '手動輸入', emptied: '全部吃光' };

/**
 * 寫入紀錄的日期。午餐長、導師只能記今天；補登過去的日期只限管理員；誰都不能記未來。
 * 回傳 { date } 或 { error }。
 */
function writeDate(req) {
  const asked = req.body && req.body.date;
  const date = isYmd(asked) ? asked : today();
  if (date > today()) return { error: '不能紀錄未來的日期' };
  if (date !== today() && req.user.role !== ROLES.ADMIN) return { error: '只能紀錄今天；補登過去的日期請找管理員' };
  return { date };
}

const dayWord = (date) => (date === today() ? '今日' : `${date} `);

async function inputMode() {
  const settings = await getSettings();
  return settings.record && settings.record.inputMode === 'manual' ? 'manual' : 'scale';
}

async function loadSession(classId, date) {
  const snap = await sessionRef(classId, date).get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}

/** daily_menu/{date}.dishes = { staple: dishId, ... }；不供餐或沒有菜色回 null。 */
async function getMenuSlots(date) {
  const snap = await db.collection(COL.dailyMenu).doc(date).get();
  if (!snap.exists) return null;
  const data = snap.data();
  if (data.isActive === false || !data.dishes) return null;
  return data.dishes;
}

async function getDishMap(dishIds) {
  const unique = [...new Set(dishIds.filter(Boolean))];
  if (unique.length === 0) return new Map();
  const snaps = await db.getAll(...unique.map((id) => db.collection(COL.dishes).doc(id)));
  const map = new Map();
  snaps.forEach((s) => { if (s.exists) map.set(s.id, { dishId: s.id, ...s.data() }); });
  return map;
}

/** 整班缺席的那天：不用記錄。 */
function wholeAbsentError(date, head) {
  return fail(409, `${date} 這班登記全班缺席${head.whole.reason ? `（${head.whole.reason}）` : ''}，不用記錄剩食；`
    + '要記錄請先到管理員面板「出缺席」取消那筆登記');
}

/**
 * 組出一場（還沒寫進資料庫）：份數＝當天供餐人數（班級人數 − 缺席），供應量＝各菜每人份量 × 份數。
 * 每道菜的單價與碳排係數一起記下來，合併稱重時用供應量的比例把剩食分攤回各菜，估算耗損與碳排。
 */
async function buildSession(classId, date, uid) {
  const menuSlots = await getMenuSlots(date);
  if (!menuSlots) throw fail(404, `${date} 沒有菜單（或不供餐），不需要紀錄`);
  const classSnap = await db.collection(COL.classes).doc(classId).get();
  if (!classSnap.exists) throw fail(404, '查無此班級');
  const klass = classSnap.data();
  const head = await classServings(classId, date);
  if (head && head.whole) throw wholeAbsentError(date, head);
  const servings = head ? head.servings : Number(klass.headcount || 0);
  if (servings <= 0) throw fail(400, '此班級尚未設定人數，無法換算人均剩食');

  const dishMap = await getDishMap(MENU_SLOTS.map((s) => menuSlots[s]));
  const dishes = {};
  for (const slot of MENU_SLOTS) {
    const dishId = menuSlots[slot] || null;
    if (!dishId) continue;
    const dish = dishMap.get(dishId);
    dishes[slot] = {
      slot,
      label: SLOT_LABEL[slot],
      category: (dish && dish.category) || SLOT_CATEGORY[slot],
      dishId,
      dishName: dish ? dish.name : SLOT_LABEL[slot],
      suppliedG: dish ? round(Number(dish.portionG || 0) * servings, 1) : 0,
      unitCost: dish ? Number(dish.unitCost || 0) : 0,
      emissionFactor: dish ? Number(dish.emissionFactor || 0) : 0,
    };
  }
  const suppliedG = round(Object.values(dishes).reduce((a, d) => a + d.suppliedG, 0), 1);
  return {
    sessionId: ids.mealSession(classId, date),
    classId,
    className: klass.name || null,
    grade: klass.grade || null,
    schoolId: klass.schoolId || null,
    date,
    menuId: date,
    mode: 'combined',
    status: 'measuring',
    servings,
    enrolled: head ? head.enrolled : servings,
    absent: head ? head.absent : 0,
    suppliedG,
    dishes,
    startedBy: uid,
  };
}

/**
 * 已經有的場次，份數跟著現在的出缺席走：各菜供應量等比例調整（每人份量不變）。
 * 份數沒變就回原物件；回傳的新物件還沒寫進資料庫。
 */
function withServings(session, head) {
  const old = Number(session.servings) || 0;
  if (!head || head.whole || head.servings <= 0 || old <= 0) return session;
  if (head.servings === old && session.absent === head.absent && session.enrolled === head.enrolled) return session;
  const f = head.servings / old;
  const dishes = {};
  Object.entries(session.dishes || {}).forEach(([k, d]) => {
    dishes[k] = d ? { ...d, suppliedG: round(Number(d.suppliedG || 0) * f, 1) } : d;
  });
  const suppliedG = round(Object.values(dishes).reduce((a, d) => a + Number((d && d.suppliedG) || 0), 0), 1);
  return { ...session, servings: head.servings, enrolled: head.enrolled, absent: head.absent, dishes, suppliedG };
}

/**
 * 登記或取消缺席之後：這班 from～to（最多到今天）已經有的場次，份數與人均剩食重算。
 * 整班缺席的日子不動（登記整班缺席時已經擋掉有紀錄的日子）。回傳重算了幾天。
 */
async function refreshServings(classId, from, to) {
  const last = to < today() ? to : today();
  if (!classId || from > last) return 0;
  const days = Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  const dates = rangeYmd(from, days);
  let changed = 0;
  for (let i = 0; i < dates.length; i += 100) {
    const snaps = await db.getAll(...dates.slice(i, i + 100).map((d) => sessionRef(classId, d)));
    for (const snap of snaps) {
      if (!snap.exists) continue;
      const session = { id: snap.id, ...snap.data() };
      const next = withServings(session, await classServings(classId, session.date));
      if (next === session) continue;
      const fields = {
        servings: next.servings, enrolled: next.enrolled, absent: next.absent,
        dishes: next.dishes, suppliedG: next.suppliedG, updatedAt: serverTime(),
      };
      const batch = db.batch();
      if (session.combined) {
        const leftoverG = Number(session.combined.leftoverG || 0);
        const ratio = next.suppliedG > 0 ? leftoverG / next.suppliedG : 0;
        Object.assign(fields, {
          wastePerCapitaG: round(leftoverG / next.servings, 1),
          'combined.suppliedG': next.suppliedG,
          'combined.remainingRatio': Math.min(1, Math.max(0, ratio)),
          'combined.rawRatio': round(ratio, 4),
        });
        const lref = leftoverRef(classId, session.date, COMBINED);
        if ((await lref.get()).exists) {
          batch.update(lref, { suppliedG: next.suppliedG, remainingRatio: Math.min(1, Math.max(0, ratio)), updatedAt: serverTime() });
        }
      }
      batch.update(snap.ref, fields);
      await batch.commit();
      changed += 1;
    }
  }
  return changed;
}

/** 這班這幾天有沒有已經記錄的剩食（登記整班缺席前檢查用）。回傳有紀錄的日期。 */
async function recordedDates(classId, from, to) {
  const last = to < today() ? to : today();
  if (from > last) return [];
  const days = Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  const dates = rangeYmd(from, days);
  const out = [];
  for (let i = 0; i < dates.length; i += 100) {
    const snaps = await db.getAll(...dates.slice(i, i + 100).map((d) => sessionRef(classId, d)), { fieldMask: ['date', 'combined'] });
    snaps.forEach((x) => { if (x.exists && x.data().combined) out.push(x.data().date); });
  }
  return out;
}

/** 依菜單順序列出當天的菜（給畫面顯示「今天的菜」）。 */
function dishList(session) {
  const dishes = (session && session.dishes) || {};
  return MENU_SLOTS.map((slot) => dishes[slot]).filter((d) => d && d.dishId)
    .map((d) => ({ slot: d.slot, slotLabel: SLOT_LABEL[d.slot] || d.slot, dishName: d.dishName }));
}

/** 場次的供應總量（舊場次沒有 suppliedG 欄位就從各菜加總）。 */
function suppliedOf(session) {
  if (Number(session.suppliedG) > 0) return Number(session.suppliedG);
  return round(Object.values(session.dishes || {}).reduce((a, d) => a + Number((d && d.suppliedG) || 0), 0), 1);
}

function presentRecorded(session) {
  const c = session && session.combined;
  if (!c) return null;
  return {
    leftoverG: Number(c.leftoverG || 0),
    perCapitaG: session.wastePerCapitaG == null ? null : Number(session.wastePerCapitaG),
    remainingPct: Math.round(Number(c.remainingRatio || 0) * 100),
    method: c.method,
    methodLabel: METHOD_LABEL[c.method] || c.method,
    scaleNetG: c.scaleNetG ?? null,
    tareG: c.tareG ?? null,
    weighedAt: c.weighedAt && c.weighedAt.toDate ? c.weighedAt.toDate().toISOString() : null,
  };
}

/** 對外的場次摘要（前端用）。 */
function presentSession(session) {
  return {
    sessionId: session.id || session.sessionId,
    classId: session.classId,
    className: session.className,
    date: session.date,
    status: session.status,
    servings: session.servings,
    absent: Number(session.absent || 0),
    suppliedG: suppliedOf(session),
    dishes: dishList(session),
    recorded: presentRecorded(session),
    summary: session.summary || null,
    wastePerCapitaG: session.wastePerCapitaG == null ? null : session.wastePerCapitaG,
    finalizedAt: session.finalizedAt && session.finalizedAt.toDate ? session.finalizedAt.toDate().toISOString() : null,
  };
}

/** 這班在這一天之前最近一次（7 天內）完成的人均剩食，給「比上次」用。 */
async function previousPerCapita(classId, date) {
  const dates = [];
  for (let i = 1; i <= 7; i++) dates.push(addDays(date, -i));
  const snaps = await db.getAll(...dates.map((d) => sessionRef(classId, d)), { fieldMask: ['date', 'status', 'wastePerCapitaG'] });
  const found = snaps.filter((s) => s.exists).map((s) => s.data())
    .filter((s) => s.status === 'done' && s.wastePerCapitaG != null)
    .sort((a, b) => b.date.localeCompare(a.date))[0];
  return found ? { date: found.date, perCapitaG: Number(found.wastePerCapitaG) } : null;
}

// ── 端點 ────────────────────────────────────────────────────────────

/** GET /api/record/today — 今日場次狀態（沒有就回 status: none）*/
const getTodaySession = async (req, res) => {
  try {
    const { classId } = req;
    const date = isYmd(req.query.date) ? req.query.date : today();
    const [session, mode] = await Promise.all([loadSession(classId, date), inputMode()]);
    if (!session) {
      const menuSlots = await getMenuSlots(date);
      return res.status(200).json({
        success: true,
        status: 'none',
        date,
        classId,
        mode,
        menuReady: Boolean(menuSlots),
        message: menuSlots ? '今日還沒記錄剩食' : '今天沒有菜單（或不供餐），不需要紀錄',
      });
    }
    return res.status(200).json({ success: true, status: session.status, mode, session: presentSession(session) });
  } catch (error) {
    console.error('取得今日場次失敗:', error);
    return bad(res, error.status || 500, error.message || '取得今日場次失敗');
  }
};

/** POST /api/record/start — 建立當日場次（同班同日重複呼叫回同一場）。記錄時會自動建立，這支留著相容舊畫面。 */
const startSession = async (req, res) => {
  try {
    const { classId } = req;
    const { date, error: dateError } = writeDate(req);
    if (dateError) return bad(res, 403, dateError);
    const existing = await loadSession(classId, date);
    if (existing) {
      return res.status(200).json({ success: true, session: presentSession(existing), message: '沿用今日已開始的紀錄' });
    }
    const session = await buildSession(classId, date, req.user.uid);
    await sessionRef(classId, date).set({ ...session, startedAt: serverTime() });
    return res.status(201).json({ success: true, session: presentSession(session) });
  } catch (error) {
    console.error('建立場次失敗:', error);
    return bad(res, error.status || 500, error.message || '建立場次失敗');
  }
};

/**
 * GET /api/record/weigh-queue
 * 記錄畫面要的全部：輸入方式、今天的菜、供應量、廚餘桶皮重、秤的即時讀數、已記錄的結果。
 * （路徑沿用逐道菜稱重時的名字，前端與技術文件不必改網址。）
 */
const getWeighQueue = async (req, res) => {
  try {
    const { classId } = req;
    const date = isYmd(req.query.date) ? req.query.date : today();
    const [session, mode] = await Promise.all([loadSession(classId, date), inputMode()]);

    // 還沒記錄：試著組出今天的場次給畫面看（不寫入）；沒有菜單就說不用記
    let view = session;
    let menuReady = true;
    let problem = null;
    if (view) {
      // 已經有場次：份數照現在的出缺席顯示（記錄時也會照這個重算）
      const head = await classServings(classId, date);
      if (head && head.whole && !session.combined) problem = wholeAbsentError(date, head).message;
      else view = withServings(session, head);
    } else {
      try {
        view = await buildSession(classId, date, req.user.uid);
      } catch (e) {
        if (!e.status) throw e;
        menuReady = e.status !== 404;
        problem = e.message;
        view = null;
      }
    }

    let tare = null;
    let scale = null;
    if (mode === 'scale') {
      const [tares, reading] = await Promise.all([bucketTare.getTares(), scaleReadings.latestByClass(classId)]);
      const t = bucketTare.tareForSlot(COMBINED, tares);
      tare = t.ok ? { ok: true, tareG: t.tareG, label: t.label } : { ok: false, reason: t.reason };
      scale = { state: reading.state, note: reading.note || null, netG: reading.value_g ?? null };
    }

    return res.status(200).json({
      success: true,
      date,
      classId,
      mode,
      modeLabel: RECORD.INPUT_MODES[mode],
      status: session ? session.status : 'none',
      menuReady,
      problem,
      servings: view ? view.servings : null,
      absent: view ? Number(view.absent || 0) : 0,
      suppliedG: view ? suppliedOf(view) : null,
      dishes: dishList(view),
      tare,
      scale,
      recorded: presentRecorded(session),
      previous: await previousPerCapita(classId, date),
    });
  } catch (error) {
    console.error('取得記錄畫面失敗:', error);
    return bad(res, 500, error.message || '取得記錄畫面失敗');
  }
};

/**
 * POST /api/record/weigh
 * body: { leftoverG?, emptied?, date?, classId? }
 *
 *   emptied: true      全部吃光，記 0
 *   leftoverG: 數字     手動輸入剩食公克數（不含桶子）。手動模式人人可用；秤模式只限管理員代填
 *   都沒有              秤模式：讀這班的秤最新讀數，扣掉廚餘桶皮重
 */
const weighDish = async (req, res) => {
  try {
    const { classId } = req;
    const { date, error: dateError } = writeDate(req);
    if (dateError) return bad(res, 403, dateError);
    const mode = await inputMode();
    const emptied = Boolean(req.body && req.body.emptied);
    const typed = req.body && req.body.leftoverG != null && req.body.leftoverG !== '' ? req.body.leftoverG : null;

    const warnings = [];
    let leftoverG = 0;
    let method = 'emptied';
    let scaleNetG = null;
    let tareG = null;

    if (!emptied && typed !== null) {
      if (mode !== 'manual' && req.user.role !== ROLES.ADMIN) {
        return bad(res, 403, '現在是物聯網秤記錄；要改成手動輸入，請管理員到「設定」切換');
      }
      const v = Number(typed);
      if (!Number.isFinite(v) || v < 0) return bad(res, 400, '剩食重量要填 0 以上的數字（公克）');
      if (v > MAX_LEFTOVER_G) return bad(res, 400, `剩食 ${v} g 太多了，請確認單位是公克`);
      leftoverG = round(v, 1);
      method = 'manual';
      if (mode !== 'manual') warnings.push('這筆是管理員手動輸入的重量，不是由秤讀取');
    } else if (!emptied) {
      if (mode === 'manual') return bad(res, 400, '請填剩食重量（公克，不含桶子）');
      const t = bucketTare.tareForSlot(COMBINED, await bucketTare.getTares());
      if (!t.ok) return bad(res, 409, t.reason);
      tareG = t.tareG;
      const reading = await scaleReadings.latestByClass(classId);
      if (reading.state !== 'ok') {
        return bad(res, 409,
          `秤目前讀不到有效重量：${reading.note || reading.state}。請確認裝置在線；秤壞了請管理員代為手動輸入。`,
          { scale: reading });
      }
      scaleNetG = Number(reading.value_g);
      const measured = scaleNetG - tareG;
      if (measured < -30) {
        return bad(res, 409,
          `扣掉廚餘桶皮重後是負的（${Math.round(measured)} g）。多半是皮重設錯，或放上去的不是廚餘桶。`,
          { measuredG: measured, tareG });
      }
      if (measured < 0) warnings.push('扣掉皮重後略小於 0，已當作 0（磅秤雜訊）');
      leftoverG = round(Math.max(0, measured), 1);
      method = 'scale';
    }

    let session = await loadSession(classId, date);
    const isNew = !session;
    if (!session) session = await buildSession(classId, date, req.user.uid);
    else {
      // 份數照現在的出缺席（開始記錄之後才登記的缺席也算進去）
      const head = await classServings(classId, date);
      if (head && head.whole) throw wholeAbsentError(date, head);
      session = withServings(session, head);
    }

    const suppliedG = suppliedOf(session);
    const ratio = suppliedG > 0 ? leftoverG / suppliedG : 0;
    if (suppliedG > 0 && leftoverG > suppliedG * 1.05) {
      warnings.push(`剩食 ${leftoverG} g 比供應量 ${suppliedG} g 還多，請確認重量或班級人數`);
    }
    // 耗損與碳排：剩食按各菜供應量的比例分攤回去，再用各菜的單價與碳排係數估算
    let cost = 0;
    let co2e = 0;
    Object.values(session.dishes || {}).forEach((d) => {
      if (!d || !(suppliedG > 0)) return;
      const share = Number(d.suppliedG || 0) / suppliedG;
      const kg = (leftoverG * share) / 1000;
      cost += kg * Number(d.unitCost || 0);
      co2e += kg * Number(d.emissionFactor || 0);
    });
    cost = round(cost, 2);
    co2e = round(co2e, 3);
    const perCapita = session.servings > 0 ? round(leftoverG / session.servings, 1) : 0;

    const combined = {
      leftoverG,
      suppliedG,
      remainingRatio: Math.min(1, Math.max(0, ratio)),
      rawRatio: round(ratio, 4),
      method,
      scaleNetG,
      tareG,
      cost,
      co2e,
      weighedBy: req.user.uid,
      weighedAt: serverTime(),
    };

    const batch = db.batch();
    const sref = sessionRef(classId, date);
    const fields = {
      mode: 'combined',
      servings: session.servings,
      enrolled: session.enrolled ?? session.servings,
      absent: Number(session.absent || 0),
      dishes: session.dishes || {},
      suppliedG,
      combined,
      status: 'done',
      summary: { totalG: leftoverG, totalCost: cost, totalCo2e: co2e },
      wastePerCapitaG: perCapita,
      finalizedBy: req.user.uid,
      finalizedAt: serverTime(),
      updatedAt: serverTime(),
    };
    if (isNew) batch.set(sref, { ...session, ...fields, startedAt: serverTime() });
    else batch.update(sref, fields);
    batch.set(leftoverRef(classId, date, COMBINED), {
      schoolId: session.schoolId || null,
      classId,
      className: session.className || null,
      grade: session.grade || null,
      date,
      slot: COMBINED,
      dishId: null,
      dishName: RECORD.COMBINED_LABEL,
      category: null,
      suppliedG,
      leftoverG,
      remainingRatio: combined.remainingRatio,
      cost,
      co2e,
      method,
      sessionId: ids.mealSession(classId, date),
      updatedAt: serverTime(),
    });
    // 同一天以前逐道菜量過的紀錄（改版當天可能有）刪掉，不然會跟合併那一筆重複加總
    MENU_SLOTS.forEach((slot) => batch.delete(leftoverRef(classId, date, slot)));
    await batch.commit();

    const previous = await previousPerCapita(classId, date);
    return res.status(200).json({
      success: true,
      message: method === 'emptied'
        ? `已記錄：${dayWord(date)}全部吃光 🎉`
        : `已記錄：${dayWord(date)}全班剩食 ${leftoverG} g（人均 ${perCapita} g）`,
      leftoverG,
      perCapitaG: perCapita,
      suppliedG,
      servings: session.servings,
      remainingPct: Math.round(combined.remainingRatio * 100),
      method,
      methodLabel: METHOD_LABEL[method],
      scaleNetG,
      tareG,
      previous,
      warnings,
    });
  } catch (error) {
    if (error.status && error.status < 500) return bad(res, error.status, error.message, error.extra || {});
    console.error('記錄剩食失敗:', error);
    return bad(res, 500, error.message || '記錄剩食失敗');
  }
};

/** POST /api/record/finalize — 合併稱重量一次就完成；這支留著相容舊畫面，回報目前狀態。 */
const finalizeSession = async (req, res) => {
  try {
    const { classId } = req;
    const { date, error: dateError } = writeDate(req);
    if (dateError) return bad(res, 403, dateError);
    const session = await loadSession(classId, date);
    if (!session || !session.combined) return bad(res, 400, `${dayWord(date)}還沒記錄剩食重量`);
    return res.status(200).json({
      success: true,
      message: '今日紀錄已完成',
      summary: session.summary || null,
      wastePerCapitaG: session.wastePerCapitaG,
      servings: session.servings,
    });
  } catch (error) {
    console.error('完成紀錄失敗:', error);
    return bad(res, error.status || 500, error.message || '完成紀錄失敗');
  }
};

/**
 * DELETE /api/record/session?classId=&date= （限管理員）
 * 整天重來：刪掉這班這天的場次與剩食紀錄（含以前逐道菜的紀錄）。
 */
const resetSession = async (req, res) => {
  try {
    if (req.user.role !== ROLES.ADMIN) return bad(res, 403, '只有管理員可以重設紀錄');
    const { classId } = req;
    const date = isYmd(req.query.date) ? req.query.date : today();
    const session = await loadSession(classId, date);
    if (!session) return bad(res, 404, '這天沒有紀錄');
    const batch = db.batch();
    batch.delete(sessionRef(classId, date));
    [...MENU_SLOTS, COMBINED].forEach((slot) => batch.delete(leftoverRef(classId, date, slot)));
    await batch.commit();
    return res.status(200).json({ success: true, message: `已清除 ${session.className || classId} 班 ${date} 的剩食紀錄` });
  } catch (error) {
    console.error('重設紀錄失敗:', error);
    return bad(res, 500, error.message || '重設紀錄失敗');
  }
};

module.exports = {
  refreshServings,
  recordedDates,
  resetSession,
  getTodaySession,
  startSession,
  getWeighQueue,
  weighDish,
  finalizeSession,
};
