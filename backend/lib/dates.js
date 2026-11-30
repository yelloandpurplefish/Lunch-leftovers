/**
 * 日期與時間工具。伺服器的時間一律以**台灣時間（Asia/Taipei）**為準。
 *
 * `date` 欄位一律是台灣的日曆日 `YYYY-MM-DD`。
 *
 * 為什麼不能用主機的本地時間：Render、Docker 的主機時區是 UTC，
 * 用 `getDate()`、`getHours()` 算出來的是 UTC 的日子——台灣 00:00–08:00
 * 會被算成「昨天」（家長一早簽到、清晨的稱重都會記到前一天）。
 * 所以這裡的函式不看主機時區：「現在」用 Intl 換成台灣時間，
 * 日期加減只在日曆日上做（UTC 計算），哪一台主機跑結果都一樣。
 *
 * 也不要用 `new Date().toISOString().slice(0,10)`：那是 UTC 的日子。
 */

/** 學校所在時區。server.js 也會把整個程序的 TZ 設成這個（日誌、其他用到本地時間的地方）。 */
const SCHOOL_TIME_ZONE = 'Asia/Taipei';

const pad = (n, w = 2) => String(n).padStart(w, '0');

const PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: SCHOOL_TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});

/** 某個時間點在台灣是幾年幾月幾日幾點（數字）。 */
function taipeiParts(d = new Date()) {
  const out = {};
  for (const p of PARTS.formatToParts(d)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return out;
}

/** 時間點 → 台灣的日曆日 `YYYY-MM-DD`（預設現在）。 */
function ymd(d = new Date()) {
  const p = taipeiParts(d);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** 今天（台灣）。 */
function today() {
  return ymd();
}

/** `YYYY-MM-DD` 往後（負數往前）n 天。只在日曆日上算，與主機時區無關。 */
function addDays(s, n) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s));
  if (!m) return addDays(ymd(new Date(s)), n);
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** n 天前（台灣）的日曆日；n=0 即今天。 */
function daysAgo(n, from = new Date()) {
  return addDays(ymd(from), -n);
}

/** 連續日期陣列（含頭含尾），用於剩餘量曲線補零。 */
function rangeYmd(sinceYmd, days) {
  const out = [];
  for (let i = 0; i < days; i++) out.push(addDays(sinceYmd, i));
  return out;
}

/** 是否為合法的 `YYYY-MM-DD`。 */
function isYmd(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
}

/** 台灣時間的 ISO 字串，例如 `2026-12-01T09:05:03.120+08:00`（日誌用：一看就是台灣幾點，也不會有歧義）。 */
function isoTaipei(d = new Date()) {
  const p = taipeiParts(d);
  const ms = d.getTime();
  // 偏移量用算的，不寫死 +08:00
  const offsetMin = Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - (ms - (ms % 1000 + 1000) % 1000)) / 60000);
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`
    + `.${pad(((ms % 1000) + 1000) % 1000, 3)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** 給人看的台灣時間 `2026-12-01 09:05`（訊息裡用）。 */
function timeText(d = new Date()) {
  const p = taipeiParts(d);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

module.exports = { SCHOOL_TIME_ZONE, ymd, today, addDays, daysAgo, rangeYmd, isYmd, isoTaipei, timeText, taipeiParts };
