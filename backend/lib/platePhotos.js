/**
 * 餐盤照片存檔：學生同意的話，辨識完把照片送到 Apps Script，依辨識結果存進 Google 雲端硬碟。
 *
 * 收件端是 google-apps-script/save-plate-photos.gs，設定步驟寫在那份檔案的開頭。
 *
 *  · 沒設 PLATE_PHOTO_URL 與 PLATE_PHOTO_TOKEN 就完全不啟用：不存、畫面上也不問學生
 *  · 只送「目前這一版說明」之下按了同意的學生的照片（consentOf 為 true）
 *  · 送出去的只有日期、級距、百分比、信心度和照片，不帶姓名、學號、班級、座號
 *  · 在背景送，不讓學生等；雲端硬碟出問題時只寫警告，辨識結果和 ESG 幣不受影響
 *
 * 排隊放在記憶體裡、失敗不重送：重送可能把同一張存成兩份（逾時不代表沒存進去），
 * 而少一張照片不影響任何功能。伺服器重新啟動時還沒送完的會遺失。
 */
const { PLATE } = require('../config/schema');

const URL_ = String(process.env.PLATE_PHOTO_URL || '').trim();
const TOKEN = String(process.env.PLATE_PHOTO_TOKEN || '').trim();
/** Apps Script 冷啟動加上轉址常常超過 20 秒（同 lib/studentSheet.js）。 */
const TIMEOUT_MS = Number(process.env.PLATE_PHOTO_TIMEOUT_MS || 60000);

/** 同時送幾張。Apps Script 每個帳號最多 30 個同時執行，名冊與菜單同步可能用同一個帳號，不要佔滿。 */
const CONCURRENCY = 4;
/** 排隊的照片總量上限：全校同時吃完、而雲端硬碟又沒回應時，不能把伺服器的記憶體吃光。 */
const MAX_PENDING_BYTES = 50 * 1024 * 1024;

const queue = [];
let active = 0;
let pendingBytes = 0;       // 排隊中＋傳送中

function configured() {
  return Boolean(URL_ && TOKEN);
}

/**
 * 這位學生對照片存檔的選擇：true 同意、false 不同意、null 還沒問過。
 * 說明內容改版後，以前的選擇不算數，要重新問一次。
 */
function consentOf(user) {
  const c = user && user.photoConsent;
  if (!c || c.version !== PLATE.photoConsentVersion) return null;
  return c.agreed === true;
}

const warn = (why) => console.warn(`📷 餐盤照片沒有存進雲端硬碟：${why}`);

async function send({ date, level, leftoverPct, confidence, buffer }) {
  // 逾時要一路算到內容讀完為止，不是拿到標頭就好
  const res = await fetch(URL_, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: TOKEN, date, level, leftoverPct, confidence, image: buffer.toString('base64'),
    }),
    redirect: 'follow',       // Apps Script 存完會 302 到 googleusercontent，結果在第二段
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(text.includes('accounts.google.com')
      ? '回應是登入頁面，請確認 Apps Script 部署時「誰可以存取」選了「任何人」'
      : `回應不是 JSON（HTTP ${res.status}），請確認 PLATE_PHOTO_URL 是 /exec 結尾的部署網址`);
  }
  if (!body || body.ok !== true) throw new Error(`Apps Script 回報：${(body && body.error) || '未知錯誤'}`);
}

function pump() {
  while (active < CONCURRENCY && queue.length) {
    const job = queue.shift();
    active += 1;
    send(job)
      .catch((error) => warn(error.name === 'TimeoutError' ? `${TIMEOUT_MS} 毫秒內沒有回應` : error.message))
      .finally(() => {
        active -= 1;
        pendingBytes -= job.buffer.length;
        pump();
      });
  }
}

/** 排進背景傳送，立刻返回、不會丟例外。呼叫前要先確認學生同意（consentOf）。 */
function archive(job) {
  if (!configured()) return;
  if (pendingBytes + job.buffer.length > MAX_PENDING_BYTES) {
    warn('等待傳送的照片太多，這張略過');
    return;
  }
  pendingBytes += job.buffer.length;
  queue.push(job);
  pump();
}

function statusText() {
  return configured()
    ? '📷 餐盤照片存檔：已啟用，學生同意才會存'
    : '📷 餐盤照片存檔：未啟用（要存的話設定 PLATE_PHOTO_URL 與 PLATE_PHOTO_TOKEN）';
}

module.exports = { configured, consentOf, archive, statusText };
