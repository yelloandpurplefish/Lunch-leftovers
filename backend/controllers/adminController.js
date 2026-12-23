/**
 * 管理員專區：可調參數、Google 試算表同步（名冊、菜單）、商城開關、桶型皮重。
 * 班級與帳號的操作在 adminRosterController.js。
 *
 * 全部端點都要 admin 角色（middleware/auth.js 的 requireRole 會讓 admin 通行）。
 */
const { db, admin } = require('../config/firebase');
const { COL, ROLES, MENU_SLOTS, SLOT_LABEL, DEVICE, TUNABLE_DEFAULTS } = require('../config/schema');
const { createUserWithAccount } = require('./authController');
const credentials = require('../lib/credentials');
const { commitInChunks, classLabel } = require('../lib/roster');
const { getSettings, saveSettings } = require('../lib/settings');
const sheet = require('../lib/studentSheet');
const menu = require('../lib/menuSheet');
const shop = require('../lib/shop');
const bucketTare = require('../lib/bucketTare');
const scaleReadings = require('../lib/scaleReadings');

const serverTime = () => admin.firestore.FieldValue.serverTimestamp();
const norm = (v) => String(v == null ? '' : v).trim();
const bad = (res, status, message, extra = {}) => res.status(status).json({ success: false, message, ...extra });

// ── 可調參數（拍餐盤的 ESG 幣、建議攝取）──────────────────────────────────

/**
 * GET /api/admin/coin-rules
 * 回傳目前採用值與出廠預設值。
 *
 * 同時回傳預設值是刻意的：調參數的人需要知道「原廠是多少」才敢動，
 * 也才有辦法還原。
 */
const getCoinRules = async (req, res) => {
  try {
    const current = await getSettings({ force: true });
    return res.status(200).json({
      success: true,
      values: current,
      defaults: TUNABLE_DEFAULTS,
    });
  } catch (error) {
    console.error('讀取發幣參數失敗:', error);
    return bad(res, 500, error.message || '讀取發幣參數失敗');
  }
};

/**
 * PUT /api/admin/coin-rules
 * 只存與預設不同的欄位，讀取時再與預設合併（見 lib/settings.js）。
 */
const updateCoinRules = async (req, res) => {
  try {
    const result = await saveSettings(req.body && req.body.values, { uid: req.user.uid });
    return res.status(200).json({
      success: true,
      message: '已更新，之後的餐盤結果、家長簽到、英雄榜與建議值即生效（已發出的幣不會重算）',
      values: result.current,
      defaults: TUNABLE_DEFAULTS,
    });
  } catch (error) {
    if (error.status === 400) return bad(res, 400, error.message);
    console.error('更新發幣參數失敗:', error);
    return bad(res, 500, error.message || '更新發幣參數失敗');
  }
};



// ── 學生名冊同步（Google 試算表 → Firestore）────────────────────────

/** 同步報告裡「變動欄位」的顯示名稱。 */
const FIELD_LABEL = {
  email: 'Gmail', displayName: '姓名', studentNo: '學號', classId: '班級', grade: '年級', className: '班名',
  seatNo: '座號', gender: '性別', age: '年齡', heightCm: '身高', weightKg: '體重', bmi: 'BMI',
};
const ROLE_NAME = { student: '學生', parent: '家長', teacher: '老師', technician: '技術員', admin: '管理員' };

/**
 * POST /api/admin/sync/students
 * body: { dryRun?: boolean }
 *
 * 從 Apps Script 取回名冊，驗證後寫入。預設**真的寫入**；
 * 帶 dryRun 則只回報「會發生什麼」，不動資料庫——
 * 第一次接上試算表時應該先跑一次 dryRun 確認欄位對得上。
 *
 * 認人用學號（＝登入帳號），見 lib/studentSheet.js 檔頭。分三輪：
 *   1. 驗證每一列、找出對應的既有帳號（或判定要新建）
 *   2. 座號衝突：表內重複、或撞到「不在這張表上」的在籍學生
 *   3. 寫入：新建（含密碼）、更新（只改有變的欄位；表上密碼改了才重設密碼）
 *
 * 不碰的東西：幣、角色，以及試算表裡沒有的學生（只列出來）。
 */
const syncStudents = async (req, res) => {
  try {
    if (!sheet.configured()) {
      return bad(res, 400,
        '尚未設定試算表來源，請在後端 .env 填入 STUDENT_SHEET_URL 與 STUDENT_SHEET_TOKEN');
    }
    const dryRun = Boolean(req.body && req.body.dryRun);

    const roster = await sheet.fetchRoster();
    if (roster.students.length > sheet.MAX_ROWS) {
      return bad(res, 400,
        `試算表有 ${roster.students.length} 列，超過單次上限 ${sheet.MAX_ROWS} 列`);
    }
    const report = await planAndApplyRoster(roster.students, { dryRun });
    return res.status(200).json({
      success: true,
      dryRun,
      message: (dryRun ? '試算完成：會' : '同步完成：')
        + `新增 ${report.summary.created}、更新 ${report.summary.updated}、未變 ${report.summary.unchanged}`
        + (report.summary.passwordSet ? `，${dryRun ? '會' : '已'}設定 ${report.summary.passwordSet} 組密碼` : ''),
      source: { sheet: roster.sheet, exportedAt: roster.exportedAt, rows: roster.students.length },
      ...report,
    });
  } catch (error) {
    console.error('學生名冊同步失敗:', error);
    return bad(res, error.status || 500, error.message || '學生名冊同步失敗');
  }
};

/**
 * 名冊 → 帳號。抽出來是為了能不經試算表、直接拿一份列表測（測試用）。
 * @param {object[]} rows 試算表的列（Apps Script 回傳的 students）
 */
async function planAndApplyRoster(rows, { dryRun }) {
  const [classesByName, users] = await Promise.all([sheet.loadClassesByName(), sheet.loadUsers()]);
  const { byId, byEmail, byStudentNo, indexOwner, all: allUsers } = users;
  const classById = new Map([...classesByName.values()].flat().map((c) => [c.id, c]));

  const created = [];
  const updated = [];
  const unchanged = [];
  const errors = [];
  const noPassword = [];
  const fail = (row, name, reason) => errors.push({ row: row.rowNumber, name: name || sheet.norm(row.displayName), reason });

  // 這張表上所有的學號：用來判斷「同一個 Gmail 的另一位學生」是不是也在表上（兄弟姊妹共用 Gmail）
  const sheetNos = new Set(rows.map((r) => sheet.lower(r.studentNo)).filter(Boolean));

  // ── 第一輪：驗證與比對 ──
  const plan = [];
  const seenNos = new Set();
  const matchedIds = new Set();
  for (const row of rows) {
    const v = sheet.validateRow(row);
    if (!v.ok) { fail(row, null, v.reason); continue; }
    const s = v.value;
    const no = s.studentNo.toLowerCase();

    if (seenNos.has(no)) { fail(row, s.displayName, `學號在表中重複：${s.studentNo}`); continue; }
    seenNos.add(no);

    const matches = classesByName.get(s.className) || [];
    if (matches.length === 0) { fail(row, s.displayName, `查無「${s.className}」班，請先在上方新增班級`); continue; }
    if (matches.length > 1) {
      fail(row, s.displayName, `有多個班名為「${s.className}」的班級（${matches.map((m) => m.grade + '年').join('、')}），無法判斷`);
      continue;
    }
    const klass = matches[0];

    // 認人：學號的登入索引 → 帳號不是學號、但學號欄相同的舊學生
    let existing = null;
    const ownerId = indexOwner.get(no);
    if (ownerId) {
      const owner = byId.get(ownerId);
      if (!owner) { fail(row, s.displayName, `學號 ${s.studentNo} 的登入索引指向不存在的帳號，請先到「資料檢查」修正`); continue; }
      if (owner.role !== ROLES.STUDENT) {
        fail(row, s.displayName, `學號 ${s.studentNo} 已經是「${ROLE_NAME[owner.role] || owner.role}」帳號的登入帳號，同步不會改動非學生帳號`);
        continue;
      }
      existing = owner;
    } else {
      const same = byStudentNo.get(no) || [];
      if (same.length > 1) { fail(row, s.displayName, `資料庫有 ${same.length} 位學生的學號都是 ${s.studentNo}，請先人工處理`); continue; }
      existing = same[0] || null;
    }
    if (existing && matchedIds.has(existing.id)) { fail(row, s.displayName, '和表上另一列對到同一個帳號，請檢查學號'); continue; }

    // 學號改過？同一個 Gmail 的學生還在，但他的學號不在這張表上 → 新建會變成同一個人兩個帳號
    if (!existing && s.gmail) {
      const other = (byEmail.get(s.gmail) || []).find((u) => u.role === ROLES.STUDENT
        && !sheetNos.has(sheet.lower(u.studentNo || u.account)));
      if (other) {
        fail(row, s.displayName, `Gmail ${s.gmail} 屬於另一個學號（${other.studentNo || other.account}）的帳號；`
          + '如果是學號改了，請先在帳號管理處理舊帳號');
        continue;
      }
    }
    if (!existing && !s.password) { fail(row, s.displayName, '新帳號需要密碼（密碼欄是空的）'); continue; }

    if (existing) matchedIds.add(existing.id);
    plan.push({ row, s, klass, existing });
  }

  // ── 第二輪：座號衝突 ──
  // 不在這張表上的在籍學生保留原座號；表上的人以表為準（可以互換座號）
  const occupied = new Map();
  allUsers.forEach((u) => {
    if (u.role !== ROLES.STUDENT || u.isActive === false || !u.classId || !u.seatNo || matchedIds.has(u.id)) return;
    occupied.set(`${u.classId}#${sheet.norm(u.seatNo)}`, u.displayName || u.account || u.id);
  });
  const seated = [];
  for (const p of plan) {
    const k = `${p.klass.id}#${p.s.seatNo}`;
    if (occupied.has(k)) {
      fail(p.row, p.s.displayName, `${p.s.className} 班 ${p.s.seatNo} 號已經是「${occupied.get(k)}」的座號`);
      continue;
    }
    occupied.set(k, p.s.displayName);
    seated.push(p);
  }

  // ── 第三輪：寫入 ──
  const updateWrites = [];
  for (const { row, s, klass, existing } of seated) {
    // 只覆寫明確來自試算表的欄位；Gmail 留空就不動原本的
    const fields = {
      ...(s.gmail ? { email: s.gmail } : {}),
      displayName: s.displayName,
      studentNo: s.studentNo,
      classId: klass.id,
      grade: klass.grade,
      className: klass.name,
      seatNo: s.seatNo,
      gender: s.gender || null,
      age: s.age,
      heightCm: s.heightCm,
      weightKg: s.weightKg,
      bmi: s.bmi,
    };

    if (existing) {
      const diff = changedFields(existing, fields);
      const fp = s.password ? credentials.sheetFingerprint(existing.id, s.password) : null;
      const passwordChanged = Boolean(fp) && !credentials.sameFingerprint(fp, existing.sheetPasswordFp);
      if (!existing.passwordHash && !passwordChanged) {
        noPassword.push({ row: row.rowNumber, name: s.displayName, account: existing.account || null });
      }
      if (diff.length === 0 && !passwordChanged) {
        unchanged.push({ row: row.rowNumber, name: s.displayName, bmi: s.bmi });
        continue;
      }
      if (!dryRun) {
        const data = { ...fields, syncedAt: serverTime(), syncSource: 'google_sheet' };
        if (existing.authProvider) data.authProvider = admin.firestore.FieldValue.delete();
        if (passwordChanged) {
          Object.assign(data, {
            passwordHash: await credentials.hash(s.password),
            sheetPasswordFp: fp,
            passwordSetBy: 'sheet',
            passwordResetAt: serverTime(),
            // 表上的是學校發的初始密碼：下次登入要先換成自己的
            mustChangePassword: true,
            // 表上改了密碼＝重設：其他裝置上用舊密碼登入的一起登出
            tokenVersion: admin.firestore.FieldValue.increment(1),
          });
        }
        updateWrites.push({ ref: existing.ref, data });
        // 換班了：原班的午餐長指標不能留著（他已經不是那班的人）
        const old = existing.classId && existing.classId !== klass.id ? classById.get(existing.classId) : null;
        if (old && old.lunchLeaderUserId === existing.id) {
          updateWrites.push({ ref: db.collection(COL.classes).doc(old.id), data: { lunchLeaderUserId: null, updatedAt: serverTime() } });
        }
      }
      updated.push({
        row: row.rowNumber, name: s.displayName, bmi: s.bmi,
        changed: diff.map((k) => FIELD_LABEL[k] || k).concat(passwordChanged ? ['密碼'] : []),
      });
      continue;
    }

    // 新建：學號當帳號，密碼來自表上
    const account = s.studentNo;
    if (!dryRun) {
      const userId = db.collection(COL.users).doc().id;
      try {
        await createUserWithAccount({
          userId,
          account,
          userData: {
            userId,
            account,
            role: ROLES.STUDENT,
            isActive: true,
            schoolId: klass.schoolId || null,
            createdAt: serverTime(),
            esgCoin: 0,
            passwordHash: await credentials.hash(s.password),
            sheetPasswordFp: credentials.sheetFingerprint(userId, s.password),
            passwordSetBy: 'sheet',
            mustChangePassword: true,
            tokenVersion: 0,
            ...fields,
            syncedAt: serverTime(),
            syncSource: 'google_sheet',
          },
        });
      } catch (err) {
        if (err.status !== 409) throw err;
        fail(row, s.displayName, `學號 ${account} 剛被其他帳號使用`);
        continue;
      }
    }
    created.push({ row: row.rowNumber, name: s.displayName, account, bmi: s.bmi });
  }
  if (!dryRun) await commitInChunks(updateWrites);

  // 資料庫有、試算表沒有的學生：只列出來，不動它們
  const notInSheet = allUsers
    .filter((u) => u.role === ROLES.STUDENT && u.isActive !== false && !matchedIds.has(u.id))
    .map((u) => ({
      name: u.displayName || '(未命名)',
      className: u.className || null,
      classLabel: u.className ? classLabel(u.grade, u.className) : null,
      account: u.account || null,
    }));

  const passwordSet = created.length + updated.filter((u) => u.changed.includes('密碼')).length;
  errors.sort((a, b) => a.row - b.row);
  return {
    summary: {
      created: created.length,
      updated: updated.length,
      unchanged: unchanged.length,
      errors: errors.length,
      notInSheet: notInSheet.length,
      passwordSet,
      noPassword: noPassword.length,
    },
    created, updated, errors, notInSheet, noPassword,
  };
}

/** 哪些欄位真的變了。沒變就不寫入，省掉一次寫入也讓報告看得出重點。 */
function changedFields(existing, fields) {
  const out = [];
  for (const [k, v] of Object.entries(fields)) {
    const before = existing[k];
    const same = (before == null && v == null) || String(before) === String(v);
    if (!same) out.push(k);
  }
  return out;
}


// ── 每月菜單同步（Google 試算表 → daily_menu）──────────────────────

/**
 * POST /api/admin/sync/menus
 * body: { month?: 'YYYY-MM', dryRun?: boolean, createMissingDishes?: boolean }
 *
 * 以日期為主鍵逐日寫入 daily_menu。只處理表上出現的日期，
 * 沒出現的日期不動——同步一個月不該影響其他月份。
 *
 * 菜名查不到對應菜色時**預設報錯不建立**：自動建立的話，
 * 一個打錯的菜名就會變成一道份量與營養都是預設值的新菜，
 * 而那些數字會直接影響供應量與發幣。要建立得明確勾選。
 */
const syncMenus = async (req, res) => {
  try {
    if (!menu.configured()) {
      return bad(res, 400,
        '尚未設定菜單來源，請在後端 .env 填入 MENU_SHEET_URL 與 MENU_SHEET_TOKEN');
    }
    const body = req.body || {};
    const dryRun = Boolean(body.dryRun);
    const createMissing = Boolean(body.createMissingDishes);
    const month = norm(body.month);
    if (month && !/^\d{4}-\d{2}$/.test(month)) {
      return bad(res, 400, '月份格式需為 YYYY-MM，例如 2026-11');
    }

    const sheetData = await menu.fetchMenus(month);
    if (sheetData.menus.length > menu.MAX_ROWS) {
      return bad(res, 400,
        `試算表有 ${sheetData.menus.length} 列，超過單次上限 ${menu.MAX_ROWS} 列，請指定月份`);
    }

    const dishesByName = await menu.loadDishesByName();

    const created = [];
    const updated = [];
    const unchanged = [];
    const closed = [];
    const errors = [];
    const newDishes = [];
    const seenDates = new Set();

    for (const row of sheetData.menus) {
      const v = menu.validateRow(row);
      if (!v.ok) {
        errors.push({ row: row.rowNumber, date: menu.norm(row.date), reason: v.reason });
        continue;
      }
      const day = v.value;

      if (seenDates.has(day.date)) {
        errors.push({ row: row.rowNumber, date: day.date, reason: '同一個日期在表中出現兩次' });
        continue;
      }
      seenDates.add(day.date);

      const ref = db.collection(COL.dailyMenu).doc(day.date);
      const before = (await ref.get()).data() || null;

      // 不供餐：只標 isActive=false，保留原本排好的菜色
      if (!day.served) {
        if (before && before.isActive === false) {
          unchanged.push({ date: day.date, served: false });
          continue;
        }
        if (!dryRun) {
          await ref.set({
            menuId: day.date, date: day.date, weekday: day.weekday,
            isActive: false, note: day.note,
            syncedAt: serverTime(), syncSource: 'google_sheet',
          }, { merge: true });
        }
        closed.push({ date: day.date, note: day.note });
        continue;
      }

      // 菜名 → dishId
      const dishes = {};
      const rowProblems = [];
      for (const slot of MENU_SLOTS) {
        const name = day.dishNames[slot];
        const matches = dishesByName.get(menu.dishKey(name)) || [];

        if (matches.length === 1) { dishes[slot] = matches[0].id; continue; }
        if (matches.length > 1) {
          rowProblems.push(`「${name}」有 ${matches.length} 道同名菜色，無法判斷`);
          continue;
        }

        if (!createMissing) {
          rowProblems.push(`查無菜色「${name}」（${SLOT_LABEL[slot]}）`);
          continue;
        }
        // 勾了才建立。同一次同步裡同名只建一次。
        const data = menu.newDishData(name, slot);
        const dishId = `dish-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
        if (!dryRun) {
          await db.collection(COL.dishes).doc(dishId).set({ dishId, ...data });
        }
        const entry = { id: dishId, dishId, ...data };
        dishesByName.set(menu.dishKey(name), [entry]);
        newDishes.push({ name: data.name, category: data.category, portionG: data.portionG });
        dishes[slot] = dishId;
      }

      if (rowProblems.length) {
        errors.push({ row: row.rowNumber, date: day.date, reason: rowProblems.join('；') });
        continue;
      }

      const sameDishes = before && before.dishes
        && MENU_SLOTS.every((s) => before.dishes[s] === dishes[s]);
      if (before && sameDishes && before.isActive !== false
          && menu.norm(before.note) === day.note) {
        unchanged.push({ date: day.date, served: true });
        continue;
      }

      if (!dryRun) {
        await ref.set({
          menuId: day.date, date: day.date, weekday: day.weekday,
          dishes, isActive: true, note: day.note,
          syncedAt: serverTime(), syncSource: 'google_sheet',
        }, { merge: true });
      }

      const names = MENU_SLOTS.map((s) => day.dishNames[s]);
      (before ? updated : created).push({ date: day.date, dishes: names });
    }

    return res.status(200).json({
      success: true,
      dryRun,
      message: `${dryRun ? '試算' : '同步'}完成：新增 ${created.length}、更新 ${updated.length}、`
        + `未變 ${unchanged.length}、不供餐 ${closed.length}`,
      source: {
        sheet: sheetData.sheet, exportedAt: sheetData.exportedAt,
        timeZone: sheetData.timeZone, rows: sheetData.menus.length,
        month: month || null,
      },
      summary: {
        created: created.length,
        updated: updated.length,
        unchanged: unchanged.length,
        closed: closed.length,
        errors: errors.length,
        newDishes: newDishes.length,
      },
      created, updated, closed, errors, newDishes,
    });
  } catch (error) {
    console.error('菜單同步失敗:', error);
    return bad(res, error.status || 500, error.message || '菜單同步失敗');
  }
};


// ── 商城開關 ────────────────────────────────────────────────────
/**
 * GET /api/admin/shop
 * 面板需要分別看到「環境變數允不允許」與「管理員開不開」，
 * 只回一個 enabled 的話，被環境變數鎖住時面板會看起來像壞了。
 */
const getShop = async (req, res) => {
  try {
    const [state, lottery] = await Promise.all([shop.getShopState({ force: true }), shop.getLotteryState({ force: true })]);
    return res.status(200).json({ success: true, shop: state, lottery });
  } catch (error) {
    console.error('讀取商城開關失敗:', error);
    return res.status(500).json({ success: false, message: error.message || '讀取商城開關失敗' });
  }
};

/**
 * PUT /api/admin/shop
 * body: { enabled: boolean, message?: string }
 * message 是關閉期間給學生看的說明（例如「獎品盤點中，下週一恢復」）。
 */
const updateShop = async (req, res) => {
  try {
    if (typeof req.body.enabled !== 'boolean') {
      return res.status(400).json({ success: false, message: 'enabled 需為 true 或 false' });
    }
    const state = await shop.setShopEnabled({
      enabled: req.body.enabled,
      message: req.body.message,
      uid: req.user.uid,
      displayName: req.user.displayName,
    });
    return res.status(200).json({
      success: true,
      message: state.enabled
        ? '商城已開張'
        : (state.lockedByEnv
          ? '已記錄為開啟，但這個環境的 SHOP_ENABLED 仍鎖著商城'
          : '商城已暫停'),
      shop: state,
    });
  } catch (error) {
    console.error('設定商城開關失敗:', error);
    return res.status(500).json({ success: false, message: error.message || '設定商城開關失敗' });
  }
};


/**
 * PUT /api/admin/lottery
 * body: { enabled: boolean, message?: string }   抽獎的開關，跟兌換商城分開
 */
const updateLottery = async (req, res) => {
  try {
    if (typeof req.body.enabled !== 'boolean') {
      return res.status(400).json({ success: false, message: 'enabled 需為 true 或 false' });
    }
    const state = await shop.setLotteryEnabled({
      enabled: req.body.enabled,
      message: req.body.message,
      uid: req.user.uid,
      displayName: req.user.displayName,
    });
    return res.status(200).json({
      success: true,
      message: state.enabled
        ? '抽獎已開放'
        : (state.lockedByEnv ? '已記錄為開啟，但這個環境的 LOTTERY_ENABLED 仍鎖著抽獎' : '抽獎已暫停'),
      lottery: state,
    });
  } catch (error) {
    console.error('設定抽獎開關失敗:', error);
    return res.status(500).json({ success: false, message: '設定抽獎開關失敗' });
  }
};

// ── 桶型皮重（空桶扣重）────────────────────────────────────────
/**
 * GET /api/admin/bucket-tare
 *
 * 一次回齊面板需要的三樣東西，省掉前端串接多支端點：
 *   桶型與目前皮重、是哪一台秤量的、以及可用的裝置清單（含在線狀態）。
 */
const getBucketTare = async (req, res) => {
  try {
    const tares = await bucketTare.getTares({ force: true });
    const snap = await db.collection(COL.devices).get();
    const now = Date.now();
    const devices = snap.docs.map((d) => {
      const v = d.data();
      const lastSeen = v.lastSeenAt ? v.lastSeenAt.toDate() : null;
      const secs = lastSeen ? Math.round((now - lastSeen.getTime()) / 1000) : null;
      return {
        deviceId: d.id,
        label: v.label || null,
        className: v.className || null,
        classLabel: v.className ? classLabel(null, v.className) : null,
        status: v.status || 'active',
        online: secs != null && secs < DEVICE.offlineAfterSeconds,
        secondsSinceSeen: secs,
      };
    }).sort((a, b) => Number(b.online) - Number(a.online)
      || String(a.deviceId).localeCompare(String(b.deviceId)));

    return res.status(200).json({
      success: true,
      types: bucketTare.BUCKET_TYPES.map((x) => ({
        id: x.id,
        label: x.label,
        slots: x.slots.map((s) => SLOT_LABEL[s] || s),
      })),
      tares: tares.values,
      meta: tares.meta,
      devices,
      range: bucketTare.TARE_RANGE,
    });
  } catch (error) {
    console.error('讀取桶型皮重失敗:', error);
    return bad(res, 500, error.message || '讀取桶型皮重失敗');
  }
};

/**
 * POST /api/admin/bucket-tare/measure
 * body: { deviceId, bucketType }
 *
 * 用指定的那台秤量現在放在上面的空桶。取 netG 而不是 grossG：
 * netG 已經扣掉裝置自身的 tareG（秤台上固定的托盤），
 * 所以量到的就是「容器本身」的重量，兩層扣重不會重複計算。
 */
const measureBucketTare = async (req, res) => {
  try {
    const deviceId = String(req.body.deviceId || '').trim();
    const bucketType = String(req.body.bucketType || '').trim();
    if (!deviceId) return bad(res, 400, '請選擇要用哪一台秤量測');
    if (!bucketType) return bad(res, 400, '請選擇桶型');

    const reading = await scaleReadings.latestByDevice(deviceId);
    if (reading.state !== 'ok') {
      return bad(res, 409, `這台秤現在讀不到有效重量：${reading.note || reading.state}`, {
        reading,
      });
    }
    // 重量欄位是 value_g（classify() 的輸出），不是 netG。
    // value_g 已經是 grossG − 裝置 tareG，也就是「放在秤上的容器」的重量。
    if (!Number.isFinite(Number(reading.value_g))) {
      return bad(res, 409, '讀數沒有有效的重量值', { reading });
    }

    const after = await bucketTare.setTare({
      bucketType,
      tareG: Number(reading.value_g),
      method: 'measured',
      deviceId,
      uid: req.user.uid,
      displayName: req.user.displayName,
    });

    return res.status(200).json({
      success: true,
      message: `已把「${bucketTare.bucketTypeLabel(bucketType)}」的皮重設為 `
        + `${Math.round(Number(reading.value_g) * 10) / 10} g（全校共用）`,
      measuredG: Number(reading.value_g),
      reading,
      tares: after.values,
      meta: after.meta,
    });
  } catch (error) {
    console.error('量測桶型皮重失敗:', error);
    return bad(res, error.status || 500, error.message || '量測桶型皮重失敗');
  }
};

/**
 * PUT /api/admin/bucket-tare
 * body: { bucketType, tareG }
 * 手動輸入（秤不在手邊、或拿別的磅秤量好了）。
 */
const updateBucketTare = async (req, res) => {
  try {
    const after = await bucketTare.setTare({
      bucketType: String(req.body.bucketType || '').trim(),
      tareG: req.body.tareG,
      method: 'manual',
      uid: req.user.uid,
      displayName: req.user.displayName,
    });
    return res.status(200).json({
      success: true,
      message: '已更新皮重（全校共用）',
      tares: after.values,
      meta: after.meta,
    });
  } catch (error) {
    return bad(res, error.status || 500, error.message || '更新皮重失敗');
  }
};


module.exports = {
  getCoinRules,
  updateCoinRules,
  syncStudents,
  syncMenus,
  getShop,
  updateShop,
  updateLottery,
  getBucketTare,
  measureBucketTare,
  updateBucketTare,
};
