/**
 * 學生名冊同步：抓 Google 試算表（經 Apps Script）→ 驗證 → 算 BMI → 寫入 users。
 *
 * ## 身分的錨點是學號（＝登入帳號）
 *
 * 登入是自建的帳密：學生用學號登入，密碼來自表上的「密碼」欄。
 * 所以比對既有學生一律用**學號**（查登入索引），不用 Gmail——
 * Gmail 沒有經過驗證，以前以 Gmail 認人時，任何人只要先註冊一個帳號、
 * Email 填成某位同學的 Gmail，同步就會把那位同學的姓名、班級、身高體重寫進他的帳號。
 * Gmail 現在是選填的聯絡資料，只拿來偵測「學號是不是改過」（見 adminController）。
 *
 * ## 密碼
 *
 * 表上的密碼只在兩種時候寫進帳號：新建帳號，或表上那一格跟上次同步時不一樣
 * （用 HMAC 指紋比對，見 lib/credentials.js）。管理員在面板重設過的、
 * 學生自己換過的，只要表上那格沒動，就不會被蓋回去。密碼不會出現在同步報告、錯誤訊息或紀錄裡。
 *
 * 表上的密碼是學校發的初始密碼（預設填班級＋座號，跟學號一樣），寫進帳號時一律標成
 * 「待更換」：學生第一次登入要先設定自己的新密碼。所以這裡只用初始密碼的規則檢查
 * （credentials.checkTemporaryPassword），可以跟學號相同。
 *
 * ## 不碰的東西
 *
 * 幣、角色、以及「試算表裡沒有的學生」一律不動。
 * 同步只覆寫明確來自試算表的欄位，其餘保持原樣——
 * 匯出不完整或篩選錯誤時才不會誤傷。
 */
const { db } = require('../config/firebase');
const { COL } = require('../config/schema');
const credentials = require('./credentials');
const { canonicalClassName } = require('./roster');

const SHEET_URL = process.env.STUDENT_SHEET_URL || '';
const SHEET_TOKEN = process.env.STUDENT_SHEET_TOKEN || '';
/**
 * Apps Script 的回應是兩段式的：script.google.com 先回 302 轉址，
 * 真正的內容在 script.googleusercontent.com。再加上網頁應用程式的冷啟動，
 * 整趟經常超過 20 秒——而執行紀錄只會顯示 doGet 已完成，看起來像我們這邊的問題。
 * 因此預設給 60 秒。這是管理員按按鈕觸發的動作，不是使用者等待中的頁面。
 */
const FETCH_TIMEOUT_MS = Number(process.env.STUDENT_SHEET_TIMEOUT_MS || 60000);

/** 一次同步最多處理幾筆，避免一張壞掉的表把整個流程拖垮。 */
const MAX_ROWS = Number(process.env.STUDENT_SHEET_MAX_ROWS || 2000);

const norm = (v) => String(v == null ? '' : v).trim();
const lower = (v) => norm(v).toLowerCase();

function configured() {
  return Boolean(SHEET_URL && SHEET_TOKEN);
}

/** 合理範圍。超出的多半是單位填錯（公尺當公分、公克當公斤）或打錯字。 */
const RANGE = {
  heightCm: [80, 220],
  weightKg: [15, 200],
  age: [3, 25],
};

/**
 * BMI = 體重(kg) ÷ 身高(m)²
 *
 * 回傳值刻意只到小數一位：量測本身的誤差遠大於小數第二位，
 * 多給位數只會讓人以為它比實際精確。
 */
function computeBmi(heightCm, weightKg) {
  const h = Number(heightCm);
  const w = Number(weightKg);
  if (!Number.isFinite(h) || !Number.isFinite(w) || h <= 0 || w <= 0) return null;
  const m = h / 100;
  return Math.round((w / (m * m)) * 10) / 10;
}

/** 從 Apps Script 取回名冊。 */
/** 列號會直接內插進前端報告，所以在這裡就釘成安全整數（試算表回什麼都不信）。 */
function rowNum(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 1e6 ? n : 0;
}

async function fetchRoster() {
  if (!configured()) {
    const err = new Error('尚未設定 STUDENT_SHEET_URL 與 STUDENT_SHEET_TOKEN');
    err.status = 400;
    throw err;
  }

  const url = `${SHEET_URL}${SHEET_URL.includes('?') ? '&' : '?'}token=${encodeURIComponent(SHEET_TOKEN)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  // 計時器要一路保護到「內容讀完」為止。
  // 原本在拿到標頭後就 clearTimeout，於是標頭回來、內容卻卡住時會無限等下去。
  let text;
  try {
    // Apps Script 會 302 轉址到 googleusercontent，fetch 預設會跟隨
    const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    text = await res.text();
  } catch (error) {
    const err = new Error(
      error.name === 'AbortError'
        ? `試算表沒有在 ${FETCH_TIMEOUT_MS}ms 內回應。`
          + 'Apps Script 會先回 302 轉址到 script.googleusercontent.com，'
          + '內容在第二段才拿得到，所以執行紀錄顯示「已完成」仍可能逾時。'
          + `請看執行紀錄的「持續時間」：超過 ${Math.round(FETCH_TIMEOUT_MS / 1000)} 秒`
          + '就調高 STUDENT_SHEET_TIMEOUT_MS；'
          + '若遠低於此，多半是網路擋掉了 script.googleusercontent.com。'
        : `無法連線試算表：${error.message}`
    );
    err.status = 502;
    throw err;
  } finally {
    clearTimeout(timer);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    // 最常見的狀況：部署時「誰可以存取」沒選「任何人」，
    // Google 會回一頁登入 HTML 而不是 JSON。直接講清楚，別讓人去猜。
    const err = new Error(
      text.includes('<!DOCTYPE') || text.includes('accounts.google.com')
        ? '試算表回傳的是登入頁面，請確認 Apps Script 部署時「誰可以存取」選了「任何人」'
        : `試算表回應不是 JSON（前 80 字：${text.slice(0, 80)}）`
    );
    err.status = 502;
    throw err;
  }

  if (!body.ok) {
    const err = new Error(`試算表回報錯誤：${body.error || '未知'}`);
    err.status = body.error === '未授權' ? 401 : 502;
    throw err;
  }
  if (!Array.isArray(body.students)) {
    const err = new Error('試算表回應缺少 students 陣列');
    err.status = 502;
    throw err;
  }
  body.students = (body.students || []).map((s) => ({ ...s, rowNumber: rowNum(s.rowNumber) }));
  return body;
}

/**
 * 驗證單列。回傳 { ok, value } 或 { ok:false, reason }。
 * 所有錯誤都帶上試算表的列號，管理員才知道要去改哪一列。
 */
function validateRow(row) {
  const gmail = lower(row.gmail);
  const studentNo = norm(row.studentNo);
  const displayName = norm(row.displayName);
  const className = norm(row.className);
  const seatNo = norm(row.seatNo);
  const password = norm(row.password);

  if (!studentNo) return { ok: false, reason: '缺少學號' };
  if (credentials.checkAccount(studentNo)) {
    return { ok: false, reason: `學號「${studentNo}」不能當登入帳號（只能用英文字母、數字與 . _ -）` };
  }
  if (gmail && !credentials.isEmail(gmail)) return { ok: false, reason: `Gmail 格式不正確：${gmail}` };
  if (!displayName) return { ok: false, reason: '缺少姓名' };
  if (displayName.length > 40) return { ok: false, reason: '姓名超過 40 個字' };
  if (!className) return { ok: false, reason: '缺少班級' };
  if (!seatNo) return { ok: false, reason: '缺少座號' };
  // 錯誤訊息只說哪裡不合規則，絕不帶出密碼本身。這是初始密碼（第一次登入要換），可以跟學號相同
  if (password) {
    const pwError = credentials.checkTemporaryPassword(password);
    if (pwError) return { ok: false, reason: `密碼不符合規則：${pwError}` };
  }

  const out = { gmail: gmail || null, studentNo, displayName, className, seatNo, gender: norm(row.gender), password: password || null };

  // 身高體重缺一就不算 BMI，但其餘欄位照樣同步——
  // 名冊本身有用，不該因為沒量身高就整列丟掉。
  for (const [field, label] of [['age', '年齡'], ['heightCm', '身高'], ['weightKg', '體重']]) {
    const raw = row[field];
    if (raw === null || raw === undefined || raw === '') {
      out[field] = null;
      continue;
    }
    const n = Number(raw);
    if (!Number.isFinite(n)) return { ok: false, reason: `${label}不是數字：${raw}` };
    const [lo, hi] = RANGE[field];
    if (n < lo || n > hi) {
      return { ok: false, reason: `${label} ${n} 超出合理範圍 ${lo}–${hi}，請確認單位` };
    }
    out[field] = n;
  }

  out.bmi = computeBmi(out.heightCm, out.weightKg);
  return { ok: true, value: out };
}

/**
 * 班名 → 班級。試算表只有「班級」沒有「年級」，所以用班名查。
 * 用標準寫法（年級＋兩位班號）當鍵：表上寫 302，就算資料庫裡是還沒修正的舊班名「2」也對得到。
 */
async function loadClassesByName() {
  const snap = await db.collection(COL.classes).get();
  const byName = new Map();
  snap.docs.forEach((d) => {
    const c = d.data();
    const name = canonicalClassName(c.grade, c.name);
    if (!name) return;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push({ id: d.id, ...c });
  });
  return byName;
}

/**
 * 一次撈完所有使用者與登入索引再比對，避免每列查一次。
 *
 *   indexOwner   小寫帳號 → userId（登入索引，認人的依據）
 *   byStudentNo  小寫學號 → 學生（帳號不是學號的舊學生，例如管理員手動建的）
 *   byEmail      小寫 Gmail → 使用者（只拿來偵測學號改過，不拿來認人）
 *   all          完整清單：「資料庫有、試算表沒有」的報告要涵蓋每一位學生
 */
async function loadUsers() {
  const [snap, idxSnap] = await Promise.all([
    db.collection(COL.users).get(),
    db.collection(COL.accountIndex).get(),
  ]);
  const byId = new Map();
  const byEmail = new Map();
  const byStudentNo = new Map();
  const all = [];
  const push = (map, k, u) => { if (!k) return; if (!map.has(k)) map.set(k, []); map.get(k).push(u); };
  snap.docs.forEach((d) => {
    const u = { id: d.id, ref: d.ref, ...d.data() };
    all.push(u);
    byId.set(u.id, u);
    push(byEmail, lower(u.email), u);
    if (u.role === 'student') push(byStudentNo, lower(u.studentNo), u);
  });
  const indexOwner = new Map(idxSnap.docs.map((d) => [d.id, d.data().userId]));
  return { byId, byEmail, byStudentNo, indexOwner, all };
}

module.exports = {
  rowNum,
  configured,
  computeBmi,
  validateRow,
  fetchRoster,
  loadClassesByName,
  loadUsers,
  norm,
  lower,
  RANGE,
  MAX_ROWS,
  SHEET_URL,
};
