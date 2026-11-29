/**
 * 每 10 分鐘請求自己一次（保持喚醒）。
 *
 * Render 這類免費主機 15 分鐘沒有外部流量就會休眠，下一個打開的人要等半分鐘以上冷啟動。
 * 伺服器每隔一段時間打一次自己「對外網址」的 /health，就算是外部流量，服務會一直醒著。
 * （打 localhost 沒有用：那不經過主機商的入口，不算流量。）
 *
 *  · 網址：SELF_PING_URL；沒設時用 Render 自動提供的 RENDER_EXTERNAL_URL；兩個都沒有就不啟動
 *  · 間隔：SELF_PING_INTERVAL_MIN（分鐘，預設 10，最少 1）
 *  · SELF_PING=off 可以關掉
 *
 * 網址只從環境變數來（不收任何使用者輸入），而且只接受 http(s)，所以不會變成 SSRF 的跳板。
 * /health 不在 /api 底下，不吃 API 速率限制，也不碰資料庫。
 */
const DEFAULT_MINUTES = 10;

function selfPingConfig(env = process.env) {
  if (String(env.SELF_PING || '').trim().toLowerCase() === 'off') return null;
  const raw = String(env.SELF_PING_URL || env.RENDER_EXTERNAL_URL || '').trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL('health', raw.endsWith('/') ? raw : `${raw}/`);
  } catch (error) {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const minutes = Number(env.SELF_PING_INTERVAL_MIN);
  const intervalMin = Number.isFinite(minutes) && minutes >= 1 ? minutes : DEFAULT_MINUTES;
  return { url: url.toString(), intervalMin, intervalMs: Math.round(intervalMin * 60 * 1000) };
}

/**
 * 開始定時請求自己。回傳 { timer, ping, url, intervalMin }；沒有設定網址時回 null。
 * 失敗只記警告、不丟例外：保活失敗不該讓伺服器掛掉。
 */
function startSelfPing(env = process.env, { fetchImpl = globalThis.fetch, log = console } = {}) {
  const cfg = selfPingConfig(env);
  if (!cfg || typeof fetchImpl !== 'function') return null;
  const ping = async () => {
    try {
      const r = await fetchImpl(cfg.url, {
        method: 'GET',
        headers: { 'User-Agent': 'lunch-leftovers-self-ping' },
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) log.warn(`⏰ 自我喚醒：${cfg.url} 回應 ${r.status}`);
      return r.ok;
    } catch (error) {
      log.warn(`⏰ 自我喚醒失敗：${error.message}`);
      return false;
    }
  };
  const timer = setInterval(ping, cfg.intervalMs);
  if (typeof timer.unref === 'function') timer.unref();      // 不要因為這個計時器讓程式關不掉
  log.log(`⏰ 每 ${cfg.intervalMin} 分鐘請求一次 ${cfg.url}，避免閒置休眠`);
  return { timer, ping, ...cfg };
}

module.exports = { selfPingConfig, startSelfPing, DEFAULT_MINUTES };
