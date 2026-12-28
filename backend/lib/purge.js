/**
 * 依日期區間清除全系統的紀錄（管理員面板「資料檢查」→「清除紀錄」；使用者指定，2026-12-28）。
 *
 * 管理員選一段日期（台灣時間）、勾要清的種類，先看預覽（各幾筆），再輸入自己的密碼才會真的刪。
 * 用途是清掉測試資料、或學期結束後清掉舊紀錄；刪掉的救不回來。
 *
 * ## 可以勾的種類（KINDS）
 *   收獎紀錄       抽獎、兌換的紀錄（依抽到／兌換的時間）。**還沒發放的獎品保留**：
 *                  刪掉的話管理員就不知道還欠學生一份獎品。範圍內的大獎公告一起清掉。
 *   拍照餐盤紀錄   學生拍餐盤的辨識結果（plate_scans）
 *   稱重輸入紀錄   午餐長、導師記的全班剩食（meal_sessions 稱重場次＋dish_leftovers 剩餘量）
 *   秤的讀數       稱重模組上傳的原始讀數（device_readings）
 *   今日菜色問卷   學生交的問卷（task_records 的 survey，依問卷的日期）
 *   家長簽到       家長簽到與寫給孩子的話（parent_sign_ins）
 *
 * ## 不動的
 *   ESG 幣的餘額與總帳（coin_transactions）：總帳加總＝餘額是資料檢查核對的規則，刪了就對不上；
 *   已經發出去的幣不收回。所以刪掉「今天」的餐盤或簽到之後，學生、家長可以重做一次，**會再拿一次幣**——
 *   預覽遇到範圍包含今天會提醒。
 *   帳號、班級、菜單、出缺席登記、公告、問題回報、物資分享也都不動。
 *
 * ## 怎麼刪
 * 依日期欄位做範圍查詢、一頁 300 筆分批刪（不一次讀進全部）。不是一個 transaction：
 * 中途失敗時已刪的就刪了，再按一次會從剩下的繼續。
 */
const { db } = require('../config/firebase');
const { COL } = require('../config/schema');
const { isYmd, addDays, today } = require('./dates');

const PAGE = 300;

/** 台灣某一天 00:00 的時間點。台灣沒有日光節約時間，固定 +08:00。 */
const taipeiMidnight = (ymd) => new Date(`${ymd}T00:00:00+08:00`);

/** 獎品還沒發放（pending）就保留。 */
const keepPending = (r) => r.status === 'pending';

const KINDS = [
  {
    key: 'rewards',
    label: '收獎紀錄',
    hint: '抽獎、兌換的紀錄；還沒發放的獎品保留',
    parts: [
      { col: COL.lotteryRecords, field: 'drawnAt', time: true, label: '抽獎紀錄', keep: keepPending, select: ['status'] },
      { col: COL.exchangeRecords, field: 'exchangedAt', time: true, label: '兌換紀錄', keep: keepPending, select: ['status'] },
    ],
    announcement: true,
  },
  {
    key: 'plates',
    label: '拍照餐盤紀錄',
    hint: '學生拍餐盤的辨識結果',
    parts: [{ col: COL.plateScans, field: 'date', label: '餐盤紀錄' }],
    redo: '學生今天可以再拍一次，會再拿一次 ESG 幣',
  },
  {
    key: 'weighing',
    label: '稱重輸入紀錄',
    hint: '午餐長、導師記的全班剩食（稱重場次與剩餘量）',
    parts: [
      { col: COL.mealSessions, field: 'date', label: '稱重場次' },
      { col: COL.dishLeftovers, field: 'date', label: '剩餘量' },
    ],
    redo: '午餐長今天要重新記錄全班剩食',
  },
  {
    key: 'readings',
    label: '秤的讀數',
    hint: '稱重模組上傳的原始讀數',
    parts: [{ col: COL.deviceReadings, field: 'date', label: '秤的讀數' }],
  },
  {
    key: 'surveys',
    label: '今日菜色問卷',
    hint: '學生交的問卷（菜色喜好統計會跟著變）',
    // task_records 只算問卷（only）；其他種類的任務紀錄不在範圍內，不刪也不算「保留」
    parts: [{ col: COL.taskRecords, field: 'metadata.date', label: '問卷', only: (r) => r.taskType === 'survey', select: ['taskType'] }],
  },
  {
    key: 'signins',
    label: '家長簽到',
    hint: '家長簽到與寫給孩子的話',
    parts: [{ col: COL.parentSignIns, field: 'date', label: '家長簽到' }],
    redo: '家長今天可以再簽到一次，孩子會再拿一次 ESG 幣',
  },
];
const KIND_BY_KEY = new Map(KINDS.map((k) => [k.key, k]));

const fail = (status, message) => Object.assign(new Error(message), { status });

/**
 * 檢查參數。kinds 可以是陣列或逗號分隔的字串。
 * @returns {{from, to, days, kinds: Array}}
 */
function parseRequest({ from, to, kinds }) {
  if (!isYmd(from) || !isYmd(to)) throw fail(400, '請選開始與結束日期');
  if (from > to) throw fail(400, '開始日期不能晚於結束日期');
  const keys = (Array.isArray(kinds) ? kinds : String(kinds || '').split(','))
    .map((k) => String(k).trim()).filter(Boolean);
  const unknown = keys.find((k) => !KIND_BY_KEY.has(k));
  if (unknown) throw fail(400, `不認得的紀錄種類：${unknown}`);
  const picked = KINDS.filter((k) => keys.includes(k.key));
  if (!picked.length) throw fail(400, '請至少勾一種要清除的紀錄');
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  return { from, to, days, kinds: picked };
}

/** 日期範圍的查詢。日期字串欄位用 YYYY-MM-DD 比大小；時間欄位用台灣的 00:00 當界線。 */
function rangeQuery(part, from, to) {
  const col = db.collection(part.col);
  if (part.time) {
    return col.where(part.field, '>=', taipeiMidnight(from))
      .where(part.field, '<', taipeiMidnight(addDays(to, 1)));
  }
  return col.where(part.field, '>=', from).where(part.field, '<=', to);
}

/**
 * 一頁一頁走過範圍內的文件（依日期欄位排序，用上一頁最後一筆接著讀）。
 * 只讀判斷要不要保留的欄位；日期欄位一定要讀，下一頁的起點要用它。
 */
async function eachPage(part, from, to, fn) {
  let last = null;
  for (;;) {
    let q = rangeQuery(part, from, to).orderBy(part.field).limit(PAGE)
      .select(...new Set([part.field, ...(part.select || [])]));
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    if (snap.empty) return;
    await fn(snap.docs);
    if (snap.size < PAGE) return;
    last = snap.docs[snap.docs.length - 1];
  }
}

/** 一個部分有幾筆會刪、幾筆保留。沒有篩選條件的用 count() 只算筆數。 */
async function countPart(part, from, to) {
  if (!part.keep && !part.only) {
    try {
      const snap = await rangeQuery(part, from, to).count().get();
      return { remove: snap.data().count, kept: 0 };
    } catch (error) { /* 不支援 count() 就一頁一頁數 */ }
  }
  let remove = 0;
  let kept = 0;
  await eachPage(part, from, to, async (docs) => {
    docs.forEach((d) => {
      const r = d.data();
      if (part.only && !part.only(r)) return;
      if (part.keep && part.keep(r)) kept += 1; else remove += 1;
    });
  });
  return { remove, kept };
}

async function deletePart(part, from, to) {
  let removed = 0;
  let kept = 0;
  await eachPage(part, from, to, async (docs) => {
    const inScope = docs.filter((d) => !part.only || part.only(d.data()));
    const doomed = inScope.filter((d) => !(part.keep && part.keep(d.data())));
    kept += inScope.length - doomed.length;
    if (!doomed.length) return;
    const batch = db.batch();
    doomed.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    removed += doomed.length;
  });
  return { removed, kept };
}

/** 大獎公告（lottery_announcements/latest）是在範圍內抽到的，就跟著收獎紀錄一起清。 */
async function announcementInRange(from, to) {
  const ref = db.collection('lottery_announcements').doc('latest');
  const snap = await ref.get();
  if (!snap.exists) return null;
  const at = snap.data().createdAt;
  const t = at && at.toDate ? at.toDate() : null;
  if (!t || t < taipeiMidnight(from) || t >= taipeiMidnight(addDays(to, 1))) return null;
  return ref;
}

/** 範圍包含今天時，會被重做的提醒。 */
function redoNotes(kinds, from, to) {
  const d = today();
  if (from > d || to < d) return [];
  return kinds.filter((k) => k.redo).map((k) => `${k.label}：${k.redo}`);
}

/** 預覽：每一種各幾筆會刪、幾筆保留。 */
async function preview(params) {
  const { from, to, days, kinds } = parseRequest(params);
  const out = [];
  for (const k of kinds) {
    const parts = [];
    for (const p of k.parts) {
      const c = await countPart(p, from, to);
      parts.push({ label: p.label, count: c.remove, kept: c.kept });
    }
    if (k.announcement && await announcementInRange(from, to)) parts.push({ label: '大獎公告', count: 1, kept: 0 });
    out.push({ key: k.key, label: k.label, parts, total: parts.reduce((n, x) => n + x.count, 0) });
  }
  return {
    from, to, days,
    kinds: out,
    total: out.reduce((n, k) => n + k.total, 0),
    kept: out.reduce((n, k) => n + k.parts.reduce((m, x) => m + x.kept, 0), 0),
    redo: redoNotes(kinds, from, to),
  };
}

/** 真的刪。回傳每一種刪了幾筆、保留幾筆。 */
async function purge(params) {
  const { from, to, days, kinds } = parseRequest(params);
  const out = [];
  for (const k of kinds) {
    const parts = [];
    for (const p of k.parts) {
      const r = await deletePart(p, from, to);
      parts.push({ label: p.label, count: r.removed, kept: r.kept });
    }
    if (k.announcement) {
      const ref = await announcementInRange(from, to);
      if (ref) { await ref.delete(); parts.push({ label: '大獎公告', count: 1, kept: 0 }); }
    }
    out.push({ key: k.key, label: k.label, parts, total: parts.reduce((n, x) => n + x.count, 0) });
  }
  return {
    from, to, days,
    kinds: out,
    total: out.reduce((n, k) => n + k.total, 0),
    kept: out.reduce((n, k) => n + k.parts.reduce((m, x) => m + x.kept, 0), 0),
  };
}

module.exports = { preview, purge, KINDS, parseRequest };
