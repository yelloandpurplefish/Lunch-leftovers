// ======================
// 食安守護者 Demo
// ======================

// 全域變數與 API_BASE_URL 由 firebase-config.js 定義

// ============================================================
// 寫進頁面的 HTML 只有一條路：html`` 樣板 + setHtml()
// ============================================================
//
// 以前是 el.innerHTML = `…${escapeText(x)}…`：每個插進去的值都要記得自己包 escapeText，
// 漏一個就是一個 XSS 洞（問卷結果就漏了：選到的菜名原封不動進了 innerHTML）。現在反過來，預設就安全：
//
//   html`<p>${x}</p>`      樣板裡寫死的部分是 HTML；插進去的值一律當文字跳脫（& < > " ' 都處理，屬性裡也安全）。
//                          要嵌另一段 HTML，就插另一個 html`` 的結果。
//   html.join(list, sep)   把一串值接起來（取代 .map(...).join('')）；每一項照樣跳脫，除非它本身是 html``。
//   setHtml(el, value)     唯一把 HTML 寫進元素的地方；value 是一般字串時就只是純文字。
//   清空元素               el.textContent = ''
//
// 伺服器的 CSP 開了 Trusted Types：支援的瀏覽器（Chrome、Edge 等）會直接拒絕 el.innerHTML = 任何字串，
// 只收這裡的 policy 產生的值。以後誰又直接寫了 innerHTML，會在開發時當場報錯，而不是默默變成漏洞。
const { html, setHtml } = (() => {
    const trusted = new WeakSet();          // 只有 html`` 產生的物件算數；伺服器回來的 JSON 造不出這種物件
    const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    const render = (v) => {
        if (trusted.has(v)) return v.value;
        if (v == null || v === false) return '';
        if (Array.isArray(v)) return v.map(render).join('');
        return String(v).replace(/[&<>"']/g, (c) => ESC[c]);
    };
    // 空的輸出回傳 ''：跟以前的空字串一樣是假值，`rows ? … : ''`、`a || b` 這類判斷照舊
    const wrap = (s) => {
        if (s === '') return '';
        const h = Object.freeze({ value: s });
        trusted.add(h);
        return h;
    };
    function html(strings, ...values) {
        // 只接受真正的樣板字面值（瀏覽器給的是凍結的陣列，帶 raw）；不能拿來包任意字串
        if (!Array.isArray(strings) || !Array.isArray(strings.raw) || !Object.isFrozen(strings)) {
            throw new TypeError('html 只能當樣板標籤用（html`…${值}…`），不能拿來包任意字串');
        }
        let out = strings[0];
        for (let i = 0; i < values.length; i++) out += render(values[i]) + strings[i + 1];
        return wrap(out);
    }
    html.join = (list, sep = '') => wrap(Array.from(list || [], render).join(render(sep)));

    let policy = null;
    try {
        if (window.trustedTypes && window.trustedTypes.createPolicy) {
            policy = window.trustedTypes.createPolicy('lunch-html', { createHTML: (s) => s });
        }
    } catch (error) {
        console.error('Trusted Types policy 建立失敗，HTML 將無法寫入：', error);
    }
    function setHtml(el, value) {
        if (!el) return;
        const s = render(value);
        el.innerHTML = policy ? policy.createHTML(s) : s;
    }
    return { html, setHtml };
})();

// 顯示頂部錯誤橫幅
function showErrorBanner(message) {
  const banner = document.createElement('div');
  banner.className = 'error-banner';
  banner.textContent = message;
  document.body.prepend(banner);
}

// ============================================================
// 登入狀態與刷新
// ============================================================
//
// 進入 App 只有一條路 enterApp()：重新整理頁面、登入、註冊都走這裡。
// 以前登入後會停在「歡迎回來，按開始使用」，重新整理也要再按一次才有資料——拿掉了。
//
// 刷新分兩層：
//   refreshLive()  每 60 秒更新會變的小塊（餘額、今日午餐、本班結果、孩子狀況、午餐長紀錄、
//                  管理員總覽）。只在分頁在前景、15 分鐘內有操作、而且沒在輸入時才跑，
//                  不會把使用者正在填的東西蓋掉。
//   refreshAll()   右上角 🔄、分頁切回來超過 5 分鐘、跨過午夜時，整頁重新載入。
// 登出與登入過期一律走 logout()：停掉所有計時器，清掉畫面上屬於上一個人的資料。

const LIVE_REFRESH_MS = 60 * 1000;
const STALE_AFTER_MS = 5 * 60 * 1000;
let liveRefreshTimer = null;
let refreshing = false;
let lastFullRefreshAt = 0;
let lastRefreshAt = 0;
let currentDay = null;

const todayKey = () => new Date().toLocaleDateString('sv');

// 從 localStorage 還原登入狀態
async function restoreSession() {
  const token = localStorage.getItem('token');
  if (!token) {
    showAuthForm();
    return;
  }
  idToken = token;
  await enterApp();
}

/** 登入、註冊、重新整理後進入 App：讀自己的資料 → 依身分開區塊 → 載入資料 → 開始定時更新。 */
async function enterApp() {
  try {
    await loadUserData();
  } catch (error) {
    // 連不上伺服器不代表登入失效：token 留著，重新整理就能再試
    showAuthForm('連不到伺服器，請確認網路後重新整理頁面');
    return;
  }
  if (!currentUser) return;          // 登入已過期：apiRequest 已經處理（logout）
  showLoggedInState();
  await refreshAll({ quiet: true });
  startLiveRefresh();
}

// 舊名稱：測試與舊的按鈕還會呼叫
async function startApp() {
  return enterApp();
}

/** 右上角 🔄 與「分頁切回來很久」用：整頁重新載入。 */
async function refreshAll({ quiet = false } = {}) {
  if (!currentUser || refreshing) return;
  refreshing = true;
  setRefreshing(true);
  const startedAt = Date.now();
  try {
    await loadUserData();
    if (!currentUser) return;
    applyRoleView();
    const tasks = [loadTodayMenu(), loadRoleData(), loadNoticeBadge()];
    if (currentUser.role !== 'technician' && currentUser.role !== 'parent') tasks.push(loadLotteryAnnouncement());
    // allSettled：某一塊失敗不影響其他塊，也一定會走到最後把 ⟳ 停下來
    await Promise.allSettled(tasks);
    // 各區塊會自己吞掉錯誤；這次更新發出的請求有逾時的，就別說「已更新」
    if (lastTimedOutRequestAt >= startedAt) {
      toast('伺服器沒有回應（可能正在喚醒或網路不穩），畫面上的資料可能不是最新的，請稍後再按 ⟳', false);
      return;
    }
    lastFullRefreshAt = Date.now();
    currentDay = todayKey();
    markRefreshed();
    if (!quiet) toast('已更新到最新資料');
  } catch (error) {
    toast('更新失敗：' + (error.message || '請稍後再試'), false);
  } finally {
    refreshing = false;
    setRefreshing(false);
  }
}

/** 每 60 秒：只更新會變、而且不會打斷操作的部分。 */
async function refreshLive() {
  if (!currentUser || refreshing) return;
  refreshing = true;
  try {
    const before = viewTags(currentUser).join();
    await loadUserData();
    if (!currentUser) return;
    // 身分變了（例如剛被指定為午餐長）就整個重排，不必等使用者重新整理
    if (viewTags(currentUser).join() !== before) {
      applyRoleView();
      await loadRoleData();
    } else {
      const role = currentUser.role;
      const tasks = [loadNoticeBadge()];
      if (role === 'student') tasks.push(loadPlateToday());
      if (viewTags(currentUser).includes('lunch_leader')) tasks.push(loadRecordToday());
      if (role === 'teacher') tasks.push(loadClassPlates());
      if (role === 'parent') tasks.push(loadChildStatus(), loadPlateToday());
      if (role === 'admin' && typeof refreshAdminLive === 'function') tasks.push(refreshAdminLive());
      await Promise.allSettled(tasks);
    }
    markRefreshed();
  } finally {
    refreshing = false;
  }
}

/** 正在輸入或開著帳號面板時不自動更新，免得把填到一半的東西蓋掉。 */
function userIsEditing() {
  const a = document.activeElement;
  if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== 'button') return true;
  return typeof adminState !== 'undefined' && Boolean(adminState.drawerUserId);
}

function startLiveRefresh() {
  stopLiveRefresh();
  currentDay = todayKey();
  liveRefreshTimer = setInterval(() => {
    if (!currentUser || document.hidden) return;
    // 跨過午夜：「今天」變了，整頁重來（菜單、今日午餐、稱重都是以日期為準）
    if (todayKey() !== currentDay) {
      const dateInput = document.getElementById('teacherPlateDate');
      if (dateInput && dateInput.value === currentDay) dateInput.value = todayKey();
      refreshAll({ quiet: true });
      return;
    }
    if (Date.now() - lastInteractionAt > SCALE_IDLE_MS || userIsEditing()) return;
    refreshLive();
  }, LIVE_REFRESH_MS);
}

function stopLiveRefresh() {
  if (liveRefreshTimer) clearInterval(liveRefreshTimer);
  liveRefreshTimer = null;
}

// 分頁切回來：離開很久就整頁更新，短暫離開只更新會變的部分
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !currentUser || userIsEditing()) return;
  if (Date.now() - lastFullRefreshAt > STALE_AFTER_MS) refreshAll({ quiet: true });
  else if (Date.now() - lastRefreshAt > 20 * 1000) refreshLive();
});

function setRefreshing(on) {
  const btn = document.getElementById('refreshBtn');
  if (btn) {
    btn.classList.toggle('spinning', on);
    btn.disabled = on;
  }
}

function markRefreshed() {
  lastRefreshAt = Date.now();
  const el = document.getElementById('lastRefreshed');
  if (el) el.textContent = '更新於 ' + new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
}

/** 登出或登入過期：停掉所有計時器、清掉屬於這個人的畫面，回到登入。 */
function logout(message) {
  stopLiveRefresh();
  stopScalePolling();
  stopSupportPolling();
  if (typeof resetAdminState === 'function') resetAdminState();
  currentUser = null;
  idToken = null;
  esgCoin = 0;
  recordSession = null;
  try {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
  } catch (error) { /* 無痕模式寫不進去也沒關係 */ }
  clearUserContent();
  applyRoleView();        // 沒有使用者 → 所有區塊與底部導覽都收起來
  showAuthForm(message);
}

/**
 * 換人登入時，上一個人的資料不能留在畫面上（就算是藏著的）——
 * 共用的教室電腦上，下一個人打開開發者工具就看得到。
 */
function clearUserContent() {
    const ids = ['plateResult', 'plateRecent', 'plateTiers', 'classPlateList', 'classPlateSummary',
        'childStatus', 'weighQueue', 'recordStatus', 'recordSummary', 'supportDishList', 'supportMeta',
        'heroBoardList', 'heroMine', 'classBoardList', 'classMine', 'trendToday', 'leftoverBars', 'leftoverLine',
        'carbonBars', 'carbonLine', 'cleanBars', 'cleanLine', 'plateCleanYday', 'shopList', 'menuToday', 'intakePanel',
        'surveyDisplay', 'parentSignInResult', 'techDeviceList', 'techHealth', 'lastRefreshed'];
    ids.forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.textContent = '';
    });
    ['esgcoin'].forEach((id) => { const el = document.getElementById(id); if (el) el.textContent = '0'; });
    const rank = document.getElementById('myRank');
    if (rank) { rank.textContent = '—'; rank.title = '本週全校'; }
    const classRank = document.getElementById('myClassRank');
    if (classRank) { classRank.textContent = '—'; classRank.title = '本週本班'; }
    const parentCoins = document.getElementById('myParentCoins');
    if (parentCoins) parentCoins.textContent = '0';
    ['plateWho'].forEach((id) => { const el = document.getElementById(id); if (el) el.textContent = ''; });
    signInRewardNow = null;
    ['noticeList', 'myReports', 'myRewards', 'reportResult'].forEach((id) => { const el = document.getElementById(id); if (el) el.textContent = ''; });
    const reportBody = document.getElementById('reportBody');
    if (reportBody) reportBody.value = '';
    const dot = document.getElementById('noticeDot');
    if (dot) dot.classList.add('hidden');
    const drawer = document.getElementById('noticeDrawer');
    if (drawer) drawer.classList.add('hidden');
    const tt = document.getElementById('trendToday');
    if (tt) tt.className = 'trend-today';
    resetStats();
    ['loginPassword', 'registerPassword', 'registerConfirmPassword', 'parentStudentPassword',
        'parentComment', 'surveyReason'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) { el.value = ''; el.readOnly = false; }
    });
    const banner = document.getElementById('globalAnnouncement');
    if (banner) banner.classList.add('hidden');
    dismissedAnnouncement = null;         // 下一個登入的人還是要看得到公告
    const signIn = document.getElementById('parentSignInBtn');
    if (signIn) { signIn.disabled = false; signIn.textContent = signInLabel(); }
}

/** 右下角的短暫提示，取代會擋住畫面的 alert。ok 沒給時由訊息內容判斷。 */
function toast(message, ok) {
    const text = String(message == null ? '' : message);
    // 「請填寫…」「至少 5 個字」這類提醒也算要注意的，用提醒色
    const isOk = ok === undefined ? !/失敗|錯誤|不足|無法|不能|^請|至少|⚠️|❌|⏰/.test(text) : ok;
    let box = document.getElementById('appToast');
    if (!box) {
        box = document.createElement('div');
        box.id = 'appToast';
        box.className = 'toast';
        box.setAttribute('role', 'status');
        box.setAttribute('aria-live', 'polite');
        document.body.appendChild(box);
    }
    box.textContent = text;
    box.className = 'toast show ' + (isOk ? 'ok' : 'error');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { box.className = 'toast'; }, isOk ? 2800 : 5200);
}

// 切換登入/註冊標籤
function switchTab(tab) {
  const loginForm = document.getElementById('loginForm');
  const registerForm = document.getElementById('registerForm');
  const tabs = document.querySelectorAll('.auth-tab');

  tabs.forEach(t => t.classList.remove('active'));

  if (tab === 'login') {
    loginForm.classList.remove('hidden');
    registerForm.classList.add('hidden');
    tabs[0].classList.add('active');
  } else {
    loginForm.classList.add('hidden');
    registerForm.classList.remove('hidden');
    tabs[1].classList.add('active');
    const verifyResult = document.getElementById('verifyStudentResult');
    if (verifyResult) verifyResult.textContent = '';
  }
}

/** 家長註冊前先確認孩子的學號＋密碼，看到遮罩過的姓名，確定是自己的孩子再送註冊。 */
async function verifyStudentBinding() {
  const result = document.getElementById('verifyStudentResult');
  const btn = document.getElementById('verifyStudentBtn');
  if (!result) return;

  const payload = {
    studentAccount: (document.getElementById('parentStudentAccount').value || '').trim(),
    studentPassword: document.getElementById('parentStudentPassword').value || ''
  };
  if (!payload.studentAccount || !payload.studentPassword) {
    result.className = 'verify-result error';
    result.textContent = '請先填寫孩子的學號與密碼';
    return;
  }

  btn.disabled = true;
  btn.textContent = '確認中...';
  result.className = 'verify-result';
  result.textContent = '';

  try {
    const response = await fetchWithTimeout(`${API_BASE_URL}/auth/verify-student`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    result.className = 'verify-result ' + (data.verified ? 'ok' : 'error');
    result.textContent = (data.verified ? '✅ ' : '⚠️ ') + (data.message || '確認失敗');
  } catch (error) {
    result.className = 'verify-result error';
    result.textContent = '確認失敗：' + (error.message || '請稍後再試');
  } finally {
    btn.disabled = false;
    btn.textContent = '🔍 先確認是哪位孩子';
  }
}

// 處理登入
async function handleLogin() {
  const email = document.getElementById('loginEmail').value;
  const password = document.getElementById('loginPassword').value;
  const errorElement = document.getElementById('loginError');
  const loginBtn = document.querySelector('#loginForm .auth-btn');

  if (!email || !password) {
    errorElement.textContent = '請填寫所有欄位';
    return;
  }

  // 設置載入狀態
  loginBtn.disabled = true;
  loginBtn.textContent = '登入中...';
  errorElement.textContent = '';

  try {
    const response = await fetchWithTimeout(`${API_BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: email, password })
    });

    const data = await response.json().catch(() => ({ success: false, message: '伺服器回應錯誤' }));

    if (data.success) {
      idToken = data.token;
      currentUser = data.userData;
      localStorage.setItem('token', idToken);
      localStorage.setItem('user', JSON.stringify(currentUser));
      errorElement.textContent = '';
      await enterApp();
    } else {
      errorElement.textContent = data.message || '登入失敗';
    }
  } catch (error) {
    console.error('登入失敗:', error);
    errorElement.textContent = '登入失敗，請稍後再試';
  } finally {
    loginBtn.disabled = false;
    loginBtn.textContent = '登入';
  }
}

// 處理家長註冊（學生帳號由學校建立，不開放自行註冊）
async function handleRegister() {
  const val = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
  const name = val('registerName').trim();
  const account = val('registerAccount').trim();
  const password = val('registerPassword');
  const confirmPassword = val('registerConfirmPassword');
  const studentAccount = val('parentStudentAccount').trim();
  const studentPassword = val('parentStudentPassword');
  const errorElement = document.getElementById('registerError');
  const registerBtn = document.querySelector('#registerForm .auth-btn');

  if (!name || !account || !password || !confirmPassword) {
    errorElement.textContent = '請填寫姓名、Email 與密碼';
    return;
  }
  if (password.length < 8) {
    errorElement.textContent = '密碼至少需要 8 個字元';
    return;
  }
  if (password !== confirmPassword) {
    errorElement.textContent = '兩次輸入的密碼不一致';
    return;
  }
  if (!studentAccount || !studentPassword) {
    errorElement.textContent = '請填寫孩子的學號與密碼';
    return;
  }

  registerBtn.disabled = true;
  registerBtn.textContent = '註冊中...';
  errorElement.textContent = '';

  try {
    const response = await fetchWithTimeout(`${API_BASE_URL}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'parent', account, password, displayName: name, studentAccount, studentPassword })
    });
    const data = await response.json().catch(() => ({ success: false, message: '伺服器回應錯誤' }));

    if (data.success) {
      // 密碼（尤其是孩子的）不留在表單上
      ['registerPassword', 'registerConfirmPassword', 'parentStudentPassword'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      idToken = data.token;
      currentUser = data.userData;
      localStorage.setItem('token', idToken);
      localStorage.setItem('user', JSON.stringify(currentUser));
      errorElement.textContent = '';
      await enterApp();
    } else {
      errorElement.textContent = data.message || '註冊失敗';
    }
  } catch (error) {
    console.error('註冊失敗:', error);
    errorElement.textContent = '註冊失敗：' + (error.message || '請稍後再試');
  } finally {
    registerBtn.disabled = false;
    registerBtn.textContent = '註冊';
  }
}

// 處理登出：先請伺服器撤銷這個帳號已發出的登入（被複製走的 token 也一起失效），再清畫面。
// 伺服器連不上也照樣登出本機，不能因為網路問題卡在登入狀態。
async function handleLogout() {
  if (idToken) {
    try { await apiRequest('/auth/logout', 'POST'); } catch (error) { /* 連不上也照樣登出 */ }
  }
  if (currentUser) logout();
}

// 載入使用者資料
async function loadUserData() {
  try {
    const data = await apiRequest('/user/profile', 'GET');

    if (data.success) {
      esgCoin = data.userData.esgCoin || 0;

      // 同步前端 currentUser。isLunchLeader 由後端依班級名冊判斷：
      // 午餐長不是角色，是附加在學生帳號上的身分。
      currentUser = {
        uid: data.userData.userId,
        email: data.userData.email,
        displayName: data.userData.displayName,
        role: data.userData.role,
        classId: data.userData.classId || null,
        className: data.userData.className || null,
        isLunchLeader: Boolean(data.userData.isLunchLeader),
        studentBinding: data.userData.studentBinding || null
      };
      localStorage.setItem('user', JSON.stringify(currentUser));

      updateUI();
    } else if (idToken) {
      // 登入過期時 apiRequest 已經登出（idToken 變成 null），那是預期的，不必記錯誤
      console.error('載入使用者資料失敗:', data.message);
    }
  } catch (error) {
    console.error('載入使用者資料失敗:', error);
    throw error;
  }
}

// 顯示登入表單（未登入時畫面上只有登入區）
function showAuthForm(message) {
  const auth = document.getElementById('authSection');
  if (auth) auth.classList.remove('hidden');
  const chip = document.getElementById('userChip');
  if (chip) chip.classList.add('hidden');
  const err = document.getElementById('loginError');
  if (err) err.textContent = message || '';
  window.scrollTo({ top: 0, behavior: 'auto' });
}

// 顯示已登入狀態：登入區收起，右上角顯示使用者與登出
function showLoggedInState() {
  const auth = document.getElementById('authSection');
  if (auth) auth.classList.add('hidden');
  const chip = document.getElementById('userChip');
  if (chip) chip.classList.remove('hidden');
  updateUI();
  applyRoleView();
}

// 更新 UI（餘額與右上角的名字）
function updateUI() {
  const ec = document.getElementById('esgcoin');
  if (ec) ec.textContent = esgCoin;
  const name = document.getElementById('userDisplayName');
  if (name && currentUser) name.textContent = currentUser.displayName || currentUser.email || '使用者';
}

// ── 今日菜單（兩欄）────────────────────────────────────────────
/**
 * 左欄是真正的 daily_menu（由每月菜單同步寫入），右欄是依個人體位的建議攝取。
 * 體位分類與建議熱量都由後端算好，前端只負責呈現——判定界線是會被
 * 主管機關更新的數據，不該散落在瀏覽器裡。
 */
async function loadTodayMenu() {
    const list = document.getElementById('menuToday');
    const panel = document.getElementById('intakePanel');
    if (!list || !panel) return;

    try {
        const data = await apiRequest('/menu/today', 'GET');
        if (!data.success) {
            setHtml(list, html`<p class="field-hint">菜單載入失敗</p>`);
            panel.textContent = '';
            return;
        }
        renderTodayMenu(data);
        renderIntake(data.intake || {});
        fillSurveyDishes(data);
    } catch (error) {
        setHtml(list, html`<p class="field-hint">菜單載入失敗：${error.message || '請稍後再試'}</p>`);
        panel.textContent = '';
    }
}

/**
 * 問卷的菜色下拉由當日菜單產生。
 *
 * 原本是寫死的五道菜，和資料庫裡的菜單無關——學生只能評分根本沒吃到的菜，
 * 廚房收到的回饋也對不上。後端會再驗一次菜名是否屬於當天的菜單
 * （見 taskController.submitSurvey），前端這裡只負責讓人選得對。
 */
function fillSurveyDishes(data) {
    const selects = ['favoriteFood', 'hateFood']
        .map((id) => document.getElementById(id))
        .filter(Boolean);
    if (!selects.length) return;

    const submit = document.querySelector('[data-action="submitSurvey"]');
    const reason = document.getElementById('surveyReason');
    const hint = document.getElementById('surveyMenuHint');
    const dishes = (data && data.dishes) || [];
    const open = Boolean(data && data.served) && dishes.length > 0;

    selects.forEach((sel) => {
        const keep = sel.value;                 // 重新載入時盡量保住使用者已選的
        setHtml(sel, open ? html.join(dishes.map((d) =>
                html`<option value="${d.name}">${d.label}　${d.name}</option>`)) : html`<option value="">今天沒有菜色</option>`);
        sel.disabled = !open;
        if (open && keep && dishes.some((d) => d.name === keep)) sel.value = keep;
    });

    // 不供餐就不該讓人送出：後端也會擋，但先在這裡講清楚原因
    if (submit) submit.disabled = !open;
    if (reason) reason.disabled = !open;
    if (hint) {
        hint.textContent = open
            ? `選項來自 ${data.date} 的菜單，共 ${dishes.length} 道`
            : `${(data && data.date) || '今天'} 沒有供餐`
                + ((data && data.note) ? `（${data.note}）` : '')
                + '，今天不需要填問卷。';
    }
}

const SLOT_ICON = {
    staple: '🍚', main: '🍗', side1: '🥘', side2: '🍳', veg: '🥬', soup: '🥣',
};

function renderTodayMenu(data) {
    const box = document.getElementById('menuToday');
    if (!box) return;

    if (!data.served) {
        // 不供餐不是錯誤：段考、校外教學本來就沒有午餐
        setHtml(box, html`<p class="menu-empty">🚫 今天不供餐${(data.note ? html`<br><span class="field-hint">${data.note}</span>` : '')}</p>`);
        return;
    }

    // 每道菜建議打幾匙：後端由一般份量換成匙數，再依體位的熱量差額增減（見 backend/lib/serving.js）
    const serving = (d) => {
        const s = d.serving;
        if (!s) return html`<span class="menu-serving none">—</span>`;
        const cls = s.change > 0 ? 'more' : s.change < 0 ? 'less' : '';
        return html`<span class="menu-serving ${cls}" title="${s.change ? `一般 ${s.standard} 匙，依體位${s.changeText}` : `一般份量 ${s.standard} 匙`}">${s.advised} 匙${s.change ? html`<small>一般 ${s.standard}</small>` : ''}</span>`;
    };
    setHtml(box, html`<ul class="menu-list">${html.join((data.dishes || []).map((d) => html`
            <li>
                <span class="menu-slot">${d.label}</span>
                <span class="menu-dish">${SLOT_ICON[d.slot] || '🍽️'} ${d.name}</span>
                ${serving(d)}
            </li>`))}</ul>${servingHint(data)}${(data.note ? html`<p class="field-hint">${data.note}</p>` : '')}`);
}

/** 菜單下方的說明：這些匙數怎麼來的、這個人要多打或少打哪幾道。 */
function servingHint(data) {
    const plan = data.serving || {};
    const intake = data.intake || {};
    const dishes = (data.dishes || []).filter((d) => d.serving);
    if (!dishes.length) return '';
    const scoop = plan.scoopG ? html`一匙約 ${plan.scoopG} 公克` : '';
    const who = intake.forName ? html` ${intake.forName} 的` : '你的';
    if (!intake.category || !plan.kcalDelta) {
        const why = intake.category ? html`依${who}體位（${intake.category}），照一般份量打。` : '';
        return html`<p class="field-hint menu-serving-hint">${why}建議匙數＝每人份量換成匙數（${scoop}）。</p>`;
    }
    const less = plan.kcalDelta < 0;
    const changed = dishes.filter((d) => d.serving.change);
    const what = changed.length
        ? html.join(changed.map((d) => html`<strong>${d.label}${d.serving.changeText}</strong>`), '、')
        : html`差不到 1/8 匙，照一般份量即可`;
    return html`<p class="field-hint menu-serving-hint">依${who}體位（${intake.category}），建議熱量${less ? '少' : '多'} ${Math.abs(plan.kcalDelta)} 大卡：${what}。${less ? '蔬菜、主菜照一般份量——長大需要的蔬菜和蛋白質不減。' : ''}（${scoop}）</p>`;
}

/** 體位 → 顏色語意。過輕與過重都是「要注意」，不分好壞。 */
const INTAKE_CLASS = { 過輕: 'low', 正常: 'ok', 過重: 'high' };

function renderIntake(intake) {
    const box = document.getElementById('intakePanel');
    if (!box) return;

    // 沒有個人體位時仍顯示基準值，但要說清楚這不是個人化的建議
    if (!intake.category || intake.kcal == null) {
        const why = {
            no_data: '還沒有身高體重資料，請老師或管理員同步名冊',
            no_binding: '這個家長帳號還沒綁定學生',
            not_applicable: '這個身份沒有個人建議值',
        }[intake.source] || '還沒有體位資料';

        setHtml(box, html`${(intake.normalKcal != null ? html`<p class="intake-kcal"><span class="intake-n">${intake.normalKcal}</span>
                 <span class="intake-unit">kcal</span></p>
               <p class="intake-cat">全校基準</p>` : '')}<p class="field-hint">${why}</p>`);
        return;
    }

    const cls = INTAKE_CLASS[intake.category] || 'ok';
    const who = intake.forName ? html`${intake.forName} 的` : '你的';
    const diff = intake.normalKcal != null ? intake.kcal - intake.normalKcal : 0;

    setHtml(box, html`
        <p class="intake-kcal">
            <span class="intake-n">${intake.kcal}</span>
            <span class="intake-unit">kcal</span>
        </p>
        <p class="intake-cat ${cls}">體位：${intake.category}</p>
        ${diff !== 0 ? html`<p class="field-hint">
            比基準 ${intake.normalKcal} kcal ${diff > 0 ? '多' : '少'} ${Math.abs(diff)}
        </p>` : ''}
        <p class="field-hint">
            ${who} BMI ${intake.bmi}
            ${Array.isArray(intake.cutoffs) ? html`<span class="bmi-range">（正常範圍 ${intake.cutoffs[0]}–${intake.cutoffs[1]}）</span>` : ''}
        </p>
        <p class="field-hint">這是<strong>一餐</strong>的建議量，不是一整天。</p>`);
}

// 獲取有效的 JWT Token
function getValidIdToken() {
  if (!idToken) {
    throw new Error('使用者尚未登入');
  }
  return idToken;
}

// API 請求輔助函數
/**
 * 加上逾時的 fetch。以前沒有逾時：伺服器沒回應（主機剛喚醒、網路斷掉）時請求會一直掛著，
 * ⟳ 一直轉、之後的自動更新也全部卡住（refreshing 一直是 true）。現在時間到就中止並說明原因。
 */
let API_TIMEOUT_MS = 25000;        // let：測試可以調短
/**
 * 逾時請求之中，最晚「發出」的那一個是什麼時候發的（refreshAll 用來判斷這次有沒有真的更新到）。
 * 記發出時間而不是逾時的時間：上一次更新留下的請求可能晚幾毫秒才放棄，
 * 若記逾時的時間，會把下一次正常的更新也誤判成「伺服器沒有回應」。
 */
let lastTimedOutRequestAt = 0;
function timeoutFor(endpoint, method = 'GET') {
    if (String(endpoint).startsWith('/plate/scan')) return 90000;       // 上傳照片＋辨識
    if (String(endpoint).startsWith('/admin/sync')) return 180000;      // 名冊、菜單同步要數十秒
    if (method === 'DELETE' && String(endpoint).startsWith('/admin/')) return 180000;   // 刪整班連同全部紀錄
    return API_TIMEOUT_MS;
}
async function fetchWithTimeout(url, options = {}, ms = API_TIMEOUT_MS) {
    const ctrl = new AbortController();
    const sentAt = Date.now();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
        return await fetch(url, { ...options, signal: ctrl.signal });
    } catch (error) {
        if (error.name === 'AbortError') {
            lastTimedOutRequestAt = Math.max(lastTimedOutRequestAt, sentAt);
            throw new Error('伺服器沒有回應（可能正在喚醒或網路不穩），請稍後再按 ⟳ 重試');
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

async function apiRequest(endpoint, method = 'GET', body = null) {
  const token = getValidIdToken();
  
  const headers = {
    'Authorization': `Bearer ${token}`,
    'Content-Type': 'application/json'
  };

  const options = {
    method,
    headers
  };

  if (body) {
    options.body = JSON.stringify(body);
  }

  const response = await fetchWithTimeout(`${API_BASE_URL}${endpoint}`, options, timeoutFor(endpoint, method));
  
  // 解析回應，後端會在 body 中回傳 success/message
  const data = await response.json().catch(() => ({ 
    success: false, 
    message: '無法解析伺服器回應' 
  }));

  // 登入過期或帳號被停用：不讓每個區塊各自顯示「Token 無效」，直接回到登入畫面
  if (idToken && (response.status === 401 || (response.status === 403 && data.message === '此帳號已被停用'))) {
    logout(response.status === 401 ? '登入已過期，請重新登入' : data.message);
  }

  return data;
}

// 註：底部導覽改為「登入後常駐」（見 applyRoleView）。
// 原本綁在 scroll 事件上、只有滑到距底部 150px 才滑出，
// 使用者平常根本看不到導覽列，改掉。



// ============================================================
// 個人英雄榜
// ============================================================
//
// 排的是這段期間「獲得」的 ESG 幣（花掉不會掉名次），
// 同一列附上各來源（拍餐盤、家長簽到、管理員調整），看得出幣是從哪裡來的。

async function loadHeroBoard() {
    const tbody = document.getElementById('heroBoardList');
    if (!tbody) return;
    const period = (document.getElementById('heroPeriod') || {}).value || 'week';
    const within = (document.getElementById('heroWithin') || {}).value || 'school';
    const mineBox = document.getElementById('heroMine');

    try {
        // 顯示前幾名由管理員面板決定（leaderboard.size），這裡不帶 limit
        const data = await apiRequest(`/leaderboard?period=${period}&within=${within}`, 'GET');
        if (!data.success) {
            setHtml(tbody, html`<tr><td colspan="3">載入失敗</td></tr>`);
            return;
        }
        if (!data.rows.length) {
            setHtml(tbody, html`<tr><td colspan="3">這段期間還沒有人獲得幣</td></tr>`);
            if (mineBox) mineBox.textContent = '';
            return;
        }

        // 跟班際排行同一種表格：名次、姓名（班級小字）、ESG 幣靠右
        const medal = (r) => (r === 1 ? '🥇' : r === 2 ? '🥈' : r === 3 ? '🥉' : r);
        setHtml(tbody, html.join(data.rows.map((r) => html`
            <tr class="${r.me ? 'my-rank-row' : ''}">
                <td>${medal(r.rank)}</td>
                <td>${r.displayName}${classText(r) ? html`<small>　${classText(r)}</small>` : ''}</td>
                <td class="num">${r.ESG}</td>
            </tr>
        `)));

        if (mineBox) {
            setHtml(mineBox, data.me ? html`<p>你目前第 <strong>${data.me.rank}</strong> 名／共 ${data.population || data.total} 人　·　這段期間獲得 ESG ${data.me.ESG}</p>` : html`<p class="field-hint">你這段期間還沒有獲得幣，先把自己那份吃完吧。</p>`);
        }
    } catch (error) {
        setHtml(tbody, html`<tr><td colspan="3">載入失敗</td></tr>`);
    }
}

/**
 * 首頁 ESG 幣列的班排、校排（名次/總人數）與本週家長簽到給的幣。
 * 跟英雄榜同一個算法（本週獲得的幣，花掉不掉名次）；總人數是全班／全校在籍學生，
 * 這週還沒拿到幣的人不在榜上，名次顯示「—」。
 */
async function loadMyRank() {
    const school = document.getElementById('myRank');
    const klass = document.getElementById('myClassRank');
    const parent = document.getElementById('myParentCoins');
    if (!school || !currentUser || currentUser.role !== 'student') return;
    const show = (el, r, where) => {
        if (!el) return;
        setHtml(el, html`${r.rank || '—'}<small>/${r.population}</small>`);
        el.title = r.rank ? `本週${where}第 ${r.rank} 名，共 ${r.population} 人` : `本週還沒有獲得幣，${where}共 ${r.population} 人`;
    };
    try {
        const data = await apiRequest('/leaderboard/me?period=week', 'GET');
        if (!data.success) { school.textContent = '—'; if (klass) klass.textContent = '—'; return; }
        show(school, data.school, '全校');
        show(klass, data.class, '本班');
        if (parent) parent.textContent = `+${data.parentSignIn || 0}`;
    } catch (error) {
        school.textContent = '—';
        if (klass) klass.textContent = '—';
    }
}

/**
 * 「今日午餐」拍照鍵右邊：上一個有人拍餐盤的日子（通常是昨天），全校各班的光盤率與全校平均。
 * 全校平均是各班光盤率的平均，跟光盤率長條圖同一套算法。
 */
async function loadCleanYesterday() {
    const box = document.getElementById('plateCleanYday');
    if (!box) return;
    try {
        const d = await apiRequest('/stats/clean-yesterday', 'GET');
        if (!d.success) { box.textContent = ''; return; }
        if (!d.date) { setHtml(box, html`<span class="pcy-title">昨日光盤率：還沒有紀錄</span>`); return; }
        const when = d.isYesterday ? '昨日' : d.date.slice(5).replace('-', '/') + ' ';
        const pct = (v) => (v === null ? '—' : `${v}%`);
        setHtml(box, html`<span class="pcy-title">${when}光盤率</span>${html.join(d.classes.map((c) => html`<span class="pcy-item${c.mine ? ' mine' : ''}">${c.classLabel} <b>${pct(c.rate)}</b></span>`))}<span class="pcy-item avg">全校平均 <b>${pct(d.schoolAvg)}</b></span>`);
    } catch (error) {
        box.textContent = '';
    }
}

// ============================================================
// 系統公告（右上角 🔔，有未讀亮綠點）與系統問題回報
// ============================================================
//
// 每分鐘自動更新時只問「有幾則未讀」（後端用 count，不把整串公告讀回來）；
// 打開面板才讀公告內容，並把全部標成已讀。問題回報在面板最下面，管理員在「回報」分頁處理。

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

async function loadNoticeBadge() {
    const dot = document.getElementById('noticeDot');
    if (!dot || !currentUser) return;
    try {
        const d = await apiRequest('/notices/unread', 'GET');
        dot.classList.toggle('hidden', !(d.success && d.unread > 0));
        const btn = document.getElementById('noticeBtn');
        if (btn) btn.setAttribute('aria-label', d.success && d.unread > 0 ? `系統公告（${d.unread} 則未讀）` : '系統公告');
    } catch (error) { /* 綠點更新失敗不影響其他功能 */ }
}

async function openNotices() {
    const drawer = document.getElementById('noticeDrawer');
    const list = document.getElementById('noticeList');
    if (!drawer || !list) return;
    drawer.classList.remove('hidden');
    document.body.classList.add('drawer-open');
    setHtml(list, html`<p class="field-hint">載入中...</p>`);
    try {
        const d = await apiRequest('/notices', 'GET');
        if (!d.success) { setHtml(list, html`<p class="field-hint">${d.message || '載入失敗'}</p>`); return; }
        setHtml(list, d.notices.length ? html.join(d.notices.map((n) => html`
                <article class="notice-item${n.unread ? ' unread' : ''}">
                    <p class="notice-meta">${n.unread ? html`<span class="notice-new">新</span>` : ''}${n.kind === 'personal' ? html`<span class="notice-kind">個人通知</span>` : ''}${fmtTime(n.createdAt)}</p>
                    <h4>${n.title}</h4>
                    <p class="notice-body">${n.body}</p>
                </article>`)) : html`<p class="field-hint">目前沒有公告</p>`);
        // 看過了：全部標成已讀，綠點熄掉
        await apiRequest('/notices/seen', 'POST');
        const dot = document.getElementById('noticeDot');
        if (dot) dot.classList.add('hidden');
    } catch (error) {
        setHtml(list, html`<p class="field-hint">載入失敗</p>`);
    }
    loadMyReports();
}

function closeNotices() {
    const drawer = document.getElementById('noticeDrawer');
    if (drawer) drawer.classList.add('hidden');
    document.body.classList.remove('drawer-open');
}
document.addEventListener('keydown', (e) => {
    const drawer = document.getElementById('noticeDrawer');
    if (e.key === 'Escape' && drawer && !drawer.classList.contains('hidden')) closeNotices();
});

async function submitReport() {
    const box = document.getElementById('reportBody');
    const result = document.getElementById('reportResult');
    const btn = document.getElementById('reportBtn');
    const body = box ? box.value.trim() : '';
    if (body.length < 5) {
        if (result) { result.className = 'verify-result error'; result.textContent = '⚠️ 請描述遇到的問題（至少 5 個字）'; }
        return;
    }
    if (btn) btn.disabled = true;
    try {
        // 順便記下現在在哪個區塊，管理員比較好重現
        const active = document.querySelector('#bottomNav button.active');
        const role = currentUser ? (ROLE_LABEL[currentUser.role] || currentUser.role) : '';
        const page = `${role}${active ? '／' + active.textContent.replace(/[^\p{L}\p{N}]/gu, '') : ''}`;
        const d = await apiRequest('/reports', 'POST', { body, page });
        if (result) {
            result.className = 'verify-result ' + (d.success ? 'ok' : 'error');
            result.textContent = (d.success ? '✅ ' : '⚠️ ') + (d.message || '');
        }
        if (d.success && box) { box.value = ''; const c = document.getElementById('reportCount'); if (c) c.textContent = '0'; }
        await loadMyReports();
    } catch (error) {
        if (result) { result.className = 'verify-result error'; result.textContent = '送出失敗：' + (error.message || '請稍後再試'); }
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function loadMyReports() {
    const box = document.getElementById('myReports');
    if (!box) return;
    try {
        const d = await apiRequest('/reports/mine', 'GET');
        if (!d.success || !d.reports.length) { box.textContent = ''; return; }
        setHtml(box, html`<h5>我回報過的問題</h5>${html.join(d.reports.map((r) => html`
            <div class="my-report">
                <p><span class="status-chip st-${r.status}">${r.statusLabel}</span>
                   <span class="field-hint">${fmtTime(r.createdAt)}</span></p>
                <p class="report-text">${r.body}</p>
                ${r.note ? html`<p class="field-hint">管理員：${r.note}</p>` : ''}
            </div>`))}`);
    } catch (error) {
        box.textContent = '';
    }
}

// ============================================================
// 我的獎品（兌換與抽獎）：待領取 → 已發放
// ============================================================

async function loadMyRewards() {
    const box = document.getElementById('myRewards');
    if (!box || !currentUser || currentUser.role !== 'student') return;
    try {
        const d = await apiRequest('/exchange/mine', 'GET');
        if (!d.success || !d.rewards.length) { box.textContent = ''; return; }
        setHtml(box, html`<h3>🎒 我的獎品${d.pending ? html`<span class="pending-count">待領取 ${d.pending}</span>` : ''}</h3><ul class="reward-list">${html.join(d.rewards.map((r) => html`
                <li>
                    <span class="status-chip st-${r.status}">${r.statusLabel}</span>
                    <span class="reward-name">${r.item || ''}</span>
                    <span class="field-hint">${r.kindLabel}・${fmtTime(r.at)}</span>
                </li>`))}</ul>${(d.pending ? html`<p class="field-hint">待領取的獎品請找老師或管理員領取。</p>` : '')}`);
    } catch (error) {
        box.textContent = '';
    }
}

// ============================================================
// 班際排行榜（全校）
// ============================================================
//
// 全班同學這段期間獲得的 ESG 加總，跟個人英雄榜同一個算法。同分的班同名次。

async function loadClassBoard() {
    const tbody = document.getElementById('classBoardList');
    if (!tbody) return;
    const period = (document.getElementById('classPeriod') || {}).value || 'week';
    const mineBox = document.getElementById('classMine');
    try {
        const data = await apiRequest(`/leaderboard/classes?period=${period}`, 'GET');
        if (!data.success) {
            setHtml(tbody, html`<tr><td colspan="3">載入失敗</td></tr>`);
            return;
        }
        if (!data.rows.length) {
            setHtml(tbody, html`<tr><td colspan="3">還沒有任何班級</td></tr>`);
            if (mineBox) mineBox.textContent = '';
            return;
        }
        const medal = (r) => (r.ESG <= 0 ? r.rank : r.rank === 1 ? '🥇' : r.rank === 2 ? '🥈' : r.rank === 3 ? '🥉' : r.rank);
        setHtml(tbody, html.join(data.rows.map((r) => html`
            <tr class="${r.mine ? 'my-rank-row' : ''}">
                <td>${medal(r)}</td>
                <td>${r.classLabel}${r.mine ? html`<small>　本班</small>` : ''}</td>
                <td class="num">${r.ESG}</td>
            </tr>
        `)));
        if (mineBox) {
            setHtml(mineBox, data.mine ? html`<p>本班目前第 <strong>${data.mine.rank}</strong> 名／共 ${data.total} 班　·　全班這段期間獲得 ESG ${data.mine.ESG}</p>` : '');
            mineBox.classList.toggle('hidden', !data.mine);
        }
    } catch (error) {
        setHtml(tbody, html`<tr><td colspan="3">載入失敗</td></tr>`);
    }
}


// ============================================================
// 從 Google 試算表同步學生名冊
// ============================================================
//
// 真正的抓取在後端做，不在瀏覽器：試算表的存取密鑰只存在後端的環境變數裡，
// 放到前端等於公開它。這裡只負責按按鈕與呈現報告。

let syncRunning = false;

async function runStudentSync(dryRun) {
    if (syncRunning) return;
    const result = document.getElementById('syncStudentsResult');
    const report = document.getElementById('syncStudentsReport');
    const buttons = document.querySelectorAll('[data-action="syncStudents"], [data-action="syncStudentsDryRun"]');

    if (!dryRun && !confirm('確定要寫入嗎？建議先按「試算」確認欄位與班級都對得上。')) return;

    syncRunning = true;
    buttons.forEach((b) => { b.disabled = true; });
    if (result) {
        result.className = 'verify-result';
        result.textContent = dryRun ? '試算中…' : '同步中…（名冊較大時需要數十秒）';
    }
    if (report) report.textContent = '';

    try {
        const data = await apiRequest('/admin/sync/students', 'POST', { dryRun });
        if (!data.success) {
            if (result) {
                result.className = 'verify-result error';
                result.textContent = '⚠️ ' + (data.message || '同步失敗');
            }
            return;
        }
        if (result) {
            result.className = 'verify-result ok';
            result.textContent = (dryRun ? '🧪 ' : '✅ ') + data.message;
        }
        renderSyncReport(data);
        if (!dryRun) await loadAdminHome();
    } catch (error) {
        if (result) {
            result.className = 'verify-result error';
            result.textContent = '同步失敗：' + (error.message || '請稍後再試');
        }
    } finally {
        syncRunning = false;
        buttons.forEach((b) => { b.disabled = false; });
    }
}

// 用 function 宣告而不是 const：檔案裡其餘的動作處理函式都是這個形式，
// 而且 const 宣告的只存在於詞法作用域，從 window 取不到。
function syncStudents() { return runStudentSync(false); }
function syncStudentsDryRun() { return runStudentSync(true); }

/**
 * 同步報告。
 *
 * 錯誤列放最前面且永遠展開：那是管理員唯一需要動手處理的部分，
 * 成功的幾十筆反而只要知道數量就好。
 */
function renderSyncReport(data) {
    const box = document.getElementById('syncStudentsReport');
    if (!box) return;
    const s = data.summary || {};
    const src = data.source || {};

    const tile = (label, n, cls) =>
        html`<div class="sync-tile ${cls || ''}"><span class="sync-n">${n}</span><span>${label}</span></div>`;

    const errorRows = html.join((data.errors || []).map((e) => html`
        <tr>
            <td class="num">${e.row}</td>
            <td>${e.name || ''}</td>
            <td>${e.reason}</td>
        </tr>`));

    const createdRows = html.join((data.created || []).map((c) => html`
        <tr>
            <td class="num">${c.row}</td>
            <td>${c.name}</td>
            <td>${c.account}</td>
            <td class="num">${c.bmi == null ? '—' : c.bmi}</td>
        </tr>`));

    const updatedRows = html.join((data.updated || []).map((u) => html`
        <tr>
            <td class="num">${u.row}</td>
            <td>${u.name}</td>
            <td>${(u.changed || []).join('、')}</td>
            <td class="num">${u.bmi == null ? '—' : u.bmi}</td>
        </tr>`));

    const noPasswordRows = html.join((data.noPassword || []).map((m) => html`
        <tr>
            <td class="num">${m.row}</td>
            <td>${m.name}</td>
            <td>${m.account || ''}</td>
        </tr>`));

    const missingRows = html.join((data.notInSheet || []).map((m) => html`
        <tr>
            <td>${m.name}</td>
            <td>${classText(m)}</td>
            <td>${m.account || ''}</td>
        </tr>`));

    setHtml(box, html`
        <p class="field-hint">
            來源：${src.sheet || '—'}　共 ${src.rows || 0} 列
            匯出於 ${src.exportedAt ? new Date(src.exportedAt).toLocaleString('zh-TW') : '—'}
            ${data.dryRun ? html`　<strong>（試算，未寫入）</strong>` : ''}
        </p>

        <div class="sync-tiles">
            ${tile('新增', s.created || 0, 'ok')}
            ${tile('更新', s.updated || 0, 'ok')}
            ${tile('未變', s.unchanged || 0)}
            ${tile('待處理', s.errors || 0, (s.errors || 0) > 0 ? 'bad' : '')}
            ${tile('表中沒有', s.notInSheet || 0)}
            ${tile(data.dryRun ? '會設定密碼' : '設定密碼', s.passwordSet || 0)}
            ${tile('沒有密碼', s.noPassword || 0, (s.noPassword || 0) > 0 ? 'bad' : '')}
        </div>

        ${errorRows ? html`
        <details open class="sync-details bad">
            <summary>需要處理的 ${s.errors} 列</summary>
            <div class="table-scroll">
            <table><thead><tr><th>列</th><th>姓名</th><th>原因</th></tr></thead>
            <tbody>${errorRows}</tbody></table>
            </div>
        </details>` : ''}

        ${createdRows ? html`
        <details class="sync-details">
            <summary>新增的 ${s.created} 人</summary>
            <div class="table-scroll">
            <table><thead><tr><th>列</th><th>姓名</th><th>帳號（學號）</th><th>BMI</th></tr></thead>
            <tbody>${createdRows}</tbody></table>
            </div>
            <p class="field-hint">
                帳號就是學號，密碼是表上那一格。請把帳密單交給學生本人或家長。
            </p>
        </details>` : ''}

        ${noPasswordRows ? html`
        <details open class="sync-details bad">
            <summary>還沒有密碼、登不進來的 ${s.noPassword} 人</summary>
            <div class="table-scroll">
            <table><thead><tr><th>列</th><th>姓名</th><th>帳號</th></tr></thead>
            <tbody>${noPasswordRows}</tbody></table>
            </div>
            <p class="field-hint">在試算表的密碼欄填上密碼後再同步一次，或到帳號管理重設密碼。</p>
        </details>` : ''}

        ${updatedRows ? html`
        <details class="sync-details">
            <summary>更新的 ${s.updated} 人</summary>
            <div class="table-scroll">
            <table><thead><tr><th>列</th><th>姓名</th><th>變動欄位</th><th>BMI</th></tr></thead>
            <tbody>${updatedRows}</tbody></table>
            </div>
        </details>` : ''}

        ${missingRows ? html`
        <details class="sync-details">
            <summary>資料庫有、試算表沒有的 ${s.notInSheet} 人（未變動）</summary>
            <div class="table-scroll">
            <table><thead><tr><th>姓名</th><th>班級</th><th>帳號</th></tr></thead>
            <tbody>${missingRows}</tbody></table>
            </div>
            <p class="field-hint">
                可能是轉學、畢業，也可能只是這次匯出不完整。同步不會自動停用他們，
                確認後請到下方的帳號管理處理。
            </p>
        </details>` : ''}
    `);
}

/**
 * 把 data-bar-width / data-bar-height 的百分比套到元素上。
 *
 * 為什麼不直接寫 style="width:37%"：CSP 的 style-src 'self' 會讓
 * HTML 裡的 style 屬性被瀏覽器丟掉（不報錯，只是沒效果——實測算繪寬度
 * 會變成父層寬度）。改用 CSSOM 設定則不受限制，所以把數值先放進
 * data- 屬性，插入 DOM 後再呼叫這支套用。
 */
function applyBarSizes(root) {
    const scope = root || document;
    scope.querySelectorAll('[data-bar-width]').forEach((el) => {
        el.style.width = el.dataset.barWidth + '%';
    });
    scope.querySelectorAll('[data-bar-height]').forEach((el) => {
        el.style.height = el.dataset.barHeight + '%';
    });
}

/**
 * 班級的顯示名稱：一律用後端算好的 classLabel（「302 班」、非數字班名「3 年 忠 班」），
 * 規則只有 lib/roster.js 一份。舊回應沒有 classLabel 時才退回「班名 + 班」。
 */
function classText(o) {
    if (!o) return '';
    if (o.classLabel) return o.classLabel;
    return o.className ? `${o.className} 班` : '';
}


// ============================================================
// 從 Google 試算表同步每月菜單
// ============================================================

let menuSyncRunning = false;

async function runMenuSync(dryRun) {
    if (menuSyncRunning) return;
    const result = document.getElementById('syncMenusResult');
    const report = document.getElementById('syncMenusReport');
    const buttons = document.querySelectorAll('[data-action="syncMenus"], [data-action="syncMenusDryRun"]');
    const month = (document.getElementById('menuSyncMonth') || {}).value || '';
    const createMissingDishes = Boolean((document.getElementById('menuCreateDishes') || {}).checked);

    if (!dryRun && !confirm(
        '確定要寫入嗎？建議先按「試算」確認日期、星期與菜名都對得上。'
        + (createMissingDishes ? '\n\n注意：勾選了「一併建立菜色」，查不到的菜名會被建立成新菜色。' : ''))) {
        return;
    }

    menuSyncRunning = true;
    buttons.forEach((b) => { b.disabled = true; });
    if (result) {
        result.className = 'verify-result';
        result.textContent = dryRun ? '試算中…' : '同步中…';
    }
    if (report) report.textContent = '';

    try {
        const data = await apiRequest('/admin/sync/menus', 'POST',
            { month, dryRun, createMissingDishes });
        if (!data.success) {
            if (result) {
                result.className = 'verify-result error';
                result.textContent = '⚠️ ' + (data.message || '同步失敗');
            }
            return;
        }
        if (result) {
            result.className = 'verify-result ok';
            result.textContent = (dryRun ? '🧪 ' : '✅ ') + data.message;
        }
        renderMenuReport(data);
    } catch (error) {
        if (result) {
            result.className = 'verify-result error';
            result.textContent = '同步失敗：' + (error.message || '請稍後再試');
        }
    } finally {
        menuSyncRunning = false;
        buttons.forEach((b) => { b.disabled = false; });
    }
}

function syncMenus() { return runMenuSync(false); }
function syncMenusDryRun() { return runMenuSync(true); }

/** 商城關閉時要讓學生看得到原因，並且不要留著一顆按了會失敗的按鈕。 */
function applyShopState(enabled, reason) {
    const notice = document.getElementById('shopClosed');
    if (notice) {
        notice.classList.toggle('hidden', enabled !== false);
        if (enabled === false) {
            setHtml(notice, html`🚧 ${reason || '商城暫停開放中'}`);
        }
    }
    document.querySelectorAll('[data-action="buyItem"]').forEach((b) => {
        b.disabled = enabled === false;
        if (enabled === false) b.title = reason || '商城暫停開放中';
    });
}

/** 抽獎有自己的開關：關閉時抽獎鈕停用並寫出原因（兌換照常）。 */
let lotteryClosedText = null;
function applyLotteryState(enabled, reason) {
    lotteryClosedText = enabled === false ? (reason || '抽獎暫停中') : null;
    document.querySelectorAll('[data-action="openLottery"], [data-action="spinLottery"]').forEach((b) => {
        b.disabled = enabled === false;
        b.title = enabled === false ? lotteryClosedText : '';
    });
}

// ── 管理員：商城開關 ──────────────────────────────────────────
async function loadShopState() {
    const toggle = document.getElementById('shopToggle');
    if (!toggle) return;
    try {
        const data = await apiRequest('/admin/shop', 'GET');
        if (!data.success) return;
        renderShopAdmin(data.shop || {});
        renderLotteryAdmin(data.lottery || {});
    } catch (error) {
        const meta = document.getElementById('shopToggleMeta');
        if (meta) meta.textContent = '讀取失敗：' + (error.message || '請稍後再試');
    }
}

function renderShopAdmin(shop) {
    const toggle = document.getElementById('shopToggle');
    const msg = document.getElementById('shopMessage');
    const meta = document.getElementById('shopToggleMeta');
    if (!toggle) return;

    toggle.checked = shop.adminEnabled !== false;
    if (msg && shop.message) msg.value = shop.message;

    if (meta) {
        const bits = [];
        bits.push(shop.enabled ? '目前狀態：開張中' : '目前狀態：已關閉');
        // 環境變數鎖住時要明講，否則面板上勾了卻沒反應會像是壞了
        if (shop.lockedByEnv) {
            bits.push('⚠️ 這個環境的 SHOP_ENABLED=false，面板打開也不會生效');
        }
        if (shop.updatedBy) bits.push('最後變更：' + shop.updatedBy);
        meta.textContent = bits.join('　·　');
    }
}

function renderLotteryAdmin(st) {
    const toggle = document.getElementById('lotteryToggle');
    const msg = document.getElementById('lotteryMessage');
    const meta = document.getElementById('lotteryToggleMeta');
    if (!toggle) return;
    toggle.checked = st.adminEnabled !== false;
    if (msg && st.message) msg.value = st.message;
    if (meta) {
        const bits = [st.enabled ? '目前狀態：開放中' : '目前狀態：已暫停'];
        if (st.lockedByEnv) bits.push('⚠️ 這個環境的 LOTTERY_ENABLED=false，面板打開也不會生效');
        if (st.updatedBy) bits.push('最後變更：' + st.updatedBy);
        meta.textContent = bits.join('　·　');
    }
}

async function saveLotteryState() {
    const toggle = document.getElementById('lotteryToggle');
    const msg = document.getElementById('lotteryMessage');
    const result = document.getElementById('lotteryToggleResult');
    if (!toggle) return;
    try {
        const data = await apiRequest('/admin/lottery', 'PUT', { enabled: toggle.checked, message: msg ? msg.value : '' });
        if (result) {
            result.className = 'verify-result ' + (data.success ? 'ok' : 'error');
            result.textContent = (data.success ? '✅ ' : '⚠️ ') + (data.message || '');
        }
        if (data.lottery) renderLotteryAdmin(data.lottery);
    } catch (error) {
        if (result) { result.className = 'verify-result error'; result.textContent = '儲存失敗：' + (error.message || '請稍後再試'); }
    }
}

async function saveShopState() {
    const toggle = document.getElementById('shopToggle');
    const msg = document.getElementById('shopMessage');
    const result = document.getElementById('shopToggleResult');
    if (!toggle) return;

    if (result) {
        result.className = 'verify-result';
        result.textContent = '儲存中…';
    }
    try {
        const data = await apiRequest('/admin/shop', 'PUT', {
            enabled: toggle.checked,
            message: msg ? msg.value : '',
        });
        if (result) {
            result.className = 'verify-result ' + (data.success ? 'ok' : 'error');
            result.textContent = (data.success ? '✅ ' : '⚠️ ') + (data.message || '');
        }
        if (data.shop) renderShopAdmin(data.shop);
    } catch (error) {
        if (result) {
            result.className = 'verify-result error';
            result.textContent = '儲存失敗：' + (error.message || '請稍後再試');
        }
    }
}


// ══════════════════════════════════════════════════════════════════
//  依序稱重（午餐長）
// ══════════════════════════════════════════════════════════════════
//
//  一個班級一台秤，一桶一桶放上去。介面要做到三件事：
//   1. 清楚指出「現在該放哪一桶」——不然六道菜很容易漏或重複
//   2. 秤上的重量要即時看得到，放上去沒反應時人才知道是秤的問題
//   3. 每一筆都要能看出是量測、手動輸入，還是宣告吃光

let weighPollTimer = null;

async function loadWeighQueue() {
    const box = document.getElementById('weighQueue');
    if (!box) return;
    try {
        const data = await apiRequest('/record/weigh-queue', 'GET');
        if (!data.success) {
            setHtml(box, html`<p class="field-hint">${data.message || '尚未開始今日紀錄'}</p>`);
            stopScalePolling();
            return;
        }
        if (data.status === 'none') {
            // 還沒開始：不輪詢秤，也不顯示即時讀數
            setHtml(box, html`<p class="field-hint">${data.menuReady ? '按「開始今日紀錄」後，這裡會依序列出要量的菜。' : '今天沒有菜單（或不供餐），不需要稱重。'}</p>`);
            stopScalePolling();
            const live = document.getElementById('scaleLive');
            if (live) live.classList.add('hidden');
            return;
        }
        renderWeighQueue(data);
        // 量完最後一道時「完成今日紀錄」按鈕要跟著出現，不必等重新整理
        if (recordSession) {
            recordSession.progress = data.progress;
            recordSession.status = data.status;
            renderRecordSummary();
        }
        // 已結算就不需要即時讀數了
        if (data.status === 'done') stopScalePolling();
        else startScalePolling();
    } catch (error) {
        setHtml(box, html`<p class="field-hint">稱重清單載入失敗：${error.message || ''}</p>`);
    }
}

function renderWeighQueue(data) {
    const box = document.getElementById('weighQueue');
    if (!box) return;
    const queue = data.queue || [];
    const prog = data.progress || {};

    if (!queue.length) {
        setHtml(box, html`<p class="field-hint">今天的菜單還沒設定，無法稱重。</p>`);
        return;
    }

    // 皮重沒設好就先別讓人開始量——量了也算不出剩餘量
    const blocked = (data.blocked || []).filter(Boolean);
    const blockHtml = blocked.length ? html`<div class="weigh-block">⚠️ ${html.join(blocked, html`<br>`)}
             <br><span class="field-hint">請管理員到「桶型扣重」設定後再量</span></div>` : '';

    // 下一個要量的：第一個還沒量的
    const nextSlot = (queue.find((q) => !q.weighed) || {}).slot || null;

    const rows = html.join(queue.map((q) => {
        const isNext = q.slot === nextSlot;
        const cls = ['weigh-row'];
        if (q.weighed) cls.push('done');
        if (isNext) cls.push('next');
        return html`
        <div class="${cls.join(' ')}">
            <div class="weigh-main">
                <span class="weigh-bucket">${q.bucketLabel}</span>
                <span class="weigh-dish">${q.slotLabel}　${q.dishName}</span>
            </div>
            <div class="weigh-value">
                ${q.weighed ? html`<strong>${q.leftoverG}</strong> g` : html`<span class="weigh-pending">待量</span>`}
                ${q.tareG != null ? html`<span class="weigh-tare">皮重 ${q.tareG} g</span>` : ''}
            </div>
            <div class="weigh-actions">
                ${isNext && !blocked.length ? html`
                    <button data-action="weighDish" data-slot="${q.slot}">
                        ⚖️ 讀取並記錄
                    </button>
                    <button data-action="weighEmptied" data-slot="${q.slot}"
                            class="secondary-btn">吃光了</button>` : ''}
                ${q.weighed && !blocked.length ? html`
                    <button data-action="weighDish" data-slot="${q.slot}"
                            class="secondary-btn">重量一次</button>` : ''}
            </div>
        </div>`;
    }));

    const doneNote = data.status === 'done'
        ? '　✅ 今天已完成紀錄'
        : (prog.allDone ? '　✅ 都量完了，可以按下方「完成今日紀錄」' : '');
    setHtml(box, html`
        ${blockHtml}
        <p class="weigh-progress">
            進度 <strong>${prog.done || 0}</strong> / ${prog.total || 0}${doneNote}
        </p>
        <div class="weigh-list">${rows}</div>
        <p class="field-hint">
            「重量一次」會覆蓋原本那筆。秤故障時可以請管理員改用手動輸入。
        </p>`);
}

// ── 讀數輪詢什麼時候該打 API ───────────────────────────────────
//
// 每次輪詢後端要讀 4–5 份文件（驗證、場次、秤、最新讀數），
// 原本只要今天開始紀錄，頁面開著就整天每 2 秒打一次——結算後、切到背景都不停，
// 一個頁面每小時約 8,000 次讀取。現在只在「有人正在看稱重區」時才打：
//   · 分頁在前景
//   · 稱重區在畫面上（沒被角色檢視藏起來，也沒捲到別處）
//   · 15 分鐘內有人操作過（點、按鍵、捲動）
// 計時器照跑但不打 API，條件一恢復，下一拍（≤ 2 秒）就自動更新。
// 已結算則完全停止。
const SCALE_IDLE_MS = 15 * 60 * 1000;
let lastInteractionAt = Date.now();
let weighPanelOnScreen = true;
let weighPanelObserver = null;
['pointerdown', 'keydown', 'touchstart', 'wheel'].forEach((type) => {
    document.addEventListener(type, () => { lastInteractionAt = Date.now(); }, { passive: true });
});
window.addEventListener('scroll', () => { lastInteractionAt = Date.now(); }, { passive: true });

function watchWeighPanel() {
    const panel = document.getElementById('recordPanel');
    if (weighPanelObserver || !panel || typeof IntersectionObserver === 'undefined') return;
    weighPanelObserver = new IntersectionObserver((entries) => {
        weighPanelOnScreen = entries.some((e) => e.isIntersecting);
    });
    weighPanelObserver.observe(panel);
}

/** 現在該暫停輪詢的原因；null 代表該打。 */
function scalePollPausedReason() {
    if (document.hidden) return 'background';
    const panel = document.getElementById('recordPanel');
    if (!panel || panel.closest('.hidden')) return 'hidden';
    if (!weighPanelOnScreen) return 'offscreen';
    if (Date.now() - lastInteractionAt > SCALE_IDLE_MS) return 'idle';
    return null;
}

/** 秤的即時讀數。放上桶子後這裡要看得到數字在變，才知道秤是活的。 */
async function pollScale() {
    const box = document.getElementById('scaleLive');
    const val = document.getElementById('scaleLiveValue');
    const st = document.getElementById('scaleLiveState');
    if (!box || !val) return;
    const paused = scalePollPausedReason();
    if (paused) {
        if (paused === 'idle' && st) {
            st.textContent = '15 分鐘沒有操作，已暫停更新讀數；點一下畫面就恢復';
            st.className = 'scale-live-state warn';
        }
        return;
    }
    try {
        const data = await apiRequest('/record/weigh-queue', 'GET');
        if (!data.success) return;
        if (data.status === 'done') {
            stopScalePolling();
            if (st) {
                st.textContent = '今天已結算，不再更新讀數';
                st.className = 'scale-live-state ok';
            }
            return;
        }
        const s = data.scale || {};
        box.classList.remove('hidden');
        val.textContent = s.netG != null ? Math.round(s.netG) : '—';
        const label = {
            ok: '穩定', unstable: '還在晃，等一下', no_load: '秤上沒有東西',
            offline: '秤離線', overload: '超出量程', disabled: '未綁定秤',
        }[s.state] || s.state || '';
        st.textContent = label + (s.note ? `（${s.note}）` : '');
        st.className = 'scale-live-state ' + (s.state === 'ok' ? 'ok' : 'warn');
    } catch (error) {
        if (st) st.textContent = '讀不到秤的狀態';
    }
}

function startScalePolling() {
    if (weighPollTimer) return;
    watchWeighPanel();
    pollScale();
    // 2 秒一次：放上桶子到讀數穩定大約就這個量級，再快只是多打 API
    weighPollTimer = setInterval(pollScale, 2000);
}

function stopScalePolling() {
    if (!weighPollTimer) return;
    clearInterval(weighPollTimer);
    weighPollTimer = null;
}

async function weighDish(el) {
    const slot = el && el.dataset ? el.dataset.slot : null;
    if (!slot) return;
    el.disabled = true;
    const original = el.textContent;
    el.textContent = '讀取中…';
    try {
        const data = await apiRequest('/record/weigh', 'POST', { slot });
        if (!data.success) {
            toast(data.message || '稱重失敗');
        } else {
            let msg = data.message;
            if ((data.warnings || []).length) msg += '\n\n⚠️ ' + data.warnings.join('\n');
            toast(msg);
        }
        await loadWeighQueue();
    } catch (error) {
        toast('稱重失敗：' + (error.message || '請稍後再試'));
    } finally {
        el.disabled = false;
        el.textContent = original;
    }
}

async function weighEmptied(el) {
    const slot = el && el.dataset ? el.dataset.slot : null;
    if (!slot) return;
    if (!confirm('確定這道菜全部吃完、完全沒有剩？會記為 0 g。')) return;
    try {
        const data = await apiRequest('/record/weigh', 'POST', { slot, emptied: true });
        if (!data.success) toast(data.message || '記錄失敗');
        await loadWeighQueue();
    } catch (error) {
        toast('記錄失敗：' + (error.message || '請稍後再試'));
    }
}

// ══════════════════════════════════════════════════════════════════
//  桶型皮重（管理員）
// ══════════════════════════════════════════════════════════════════

let bucketTareState = { types: [], tares: {}, meta: {}, devices: [], range: [0, 20000] };

async function loadBucketTare() {
    const rows = document.getElementById('tareRows');
    if (!rows) return;
    try {
        const data = await apiRequest('/admin/bucket-tare', 'GET');
        if (!data.success) {
            setHtml(rows, html`<p class="field-hint">${data.message || '載入失敗'}</p>`);
            return;
        }
        bucketTareState = data;
        renderTareDevices(data.devices || []);
        renderTareRows(data);
    } catch (error) {
        setHtml(rows, html`<p class="field-hint">載入失敗：${error.message || ''}</p>`);
    }
}

function renderTareDevices(devices) {
    const sel = document.getElementById('tareDevice');
    if (!sel) return;
    const keep = sel.value;
    if (!devices.length) {
        setHtml(sel, html`<option value="">（沒有已註冊的秤）</option>`);
        return;
    }
    // 在線的排前面：要量皮重就得用在線的那台
    setHtml(sel, html.join(devices.map((d) => {
        const name = d.label ? `${d.deviceId}（${d.label}）` : d.deviceId;
        const cls = classText(d) ? `　${classText(d)}` : '';
        const state = d.online ? '🟢 在線' : '⚪ 離線';
        return html`<option value="${d.deviceId}" ${d.online ? '' : html`data-offline="1"`}>${name}${cls}　${state}</option>`;
    })));
    const stillThere = devices.some((d) => d.deviceId === keep);
    if (keep && stillThere) sel.value = keep;
}

function renderTareRows(data) {
    const box = document.getElementById('tareRows');
    if (!box) return;
    setHtml(box, html.join((data.types || []).map((ty) => {
        const v = (data.tares || {})[ty.id];
        const m = (data.meta || {})[ty.id];
        const info = m ? html`${m.method === 'measured' ? '量測' : '手動'}${(m.measuredWith ? html`　用 ${m.measuredWith}` : '')}${(m.updatedBy ? html`　by ${m.updatedBy}` : '')}` : '尚未設定';
        return html`
        <div class="tare-row ${v == null ? 'unset' : ''}">
            <div class="tare-label">
                <strong>${ty.label}</strong>
                <span class="field-hint">${html.join((ty.slots || []), '、')}</span>
            </div>
            <div class="tare-input">
                <input type="number" step="1" min="0" id="tare-${ty.id}"
                       value="${v == null ? '' : v}" placeholder="未設定">
                <span>g</span>
            </div>
            <div class="tare-actions">
                <button data-action="measureTare" data-bucket-type="${ty.id}">
                    ⚖️ 量測
                </button>
                <button data-action="saveTare" data-bucket-type="${ty.id}"
                        class="secondary-btn">儲存</button>
            </div>
            <p class="field-hint tare-meta">${info}</p>
        </div>`;
    })));
}

function tareResult(ok, message) {
    const el = document.getElementById('tareResult');
    if (!el) return;
    el.className = 'verify-result ' + (ok ? 'ok' : 'error');
    el.textContent = (ok ? '✅ ' : '⚠️ ') + message;
}

async function measureTare(el) {
    const bucketType = el && el.dataset ? el.dataset.bucketType : null;
    const sel = document.getElementById('tareDevice');
    const deviceId = sel ? sel.value : '';
    if (!bucketType) return;
    if (!deviceId) return tareResult(false, '請先選一台秤');

    const opt = sel.options[sel.selectedIndex];
    if (opt && opt.dataset.offline === '1'
        && !confirm('這台秤目前顯示離線，量到的可能是舊讀數。還是要量嗎？')) {
        return;
    }
    if (!confirm('請確認那台秤上放的是**空桶**，然後按確定。')) return;

    tareResult(true, '量測中…');
    try {
        const data = await apiRequest('/admin/bucket-tare/measure', 'POST',
            { deviceId, bucketType });
        tareResult(Boolean(data.success), data.message || '');
        if (data.success) await loadBucketTare();
    } catch (error) {
        tareResult(false, '量測失敗：' + (error.message || '請稍後再試'));
    }
}

async function saveTare(el) {
    const bucketType = el && el.dataset ? el.dataset.bucketType : null;
    if (!bucketType) return;
    const input = document.getElementById('tare-' + bucketType);
    if (!input || input.value === '') return tareResult(false, '請先填入皮重');
    try {
        const data = await apiRequest('/admin/bucket-tare', 'PUT',
            { bucketType, tareG: Number(input.value) });
        tareResult(Boolean(data.success), data.message || '');
        if (data.success) await loadBucketTare();
    } catch (error) {
        tareResult(false, '儲存失敗：' + (error.message || '請稍後再試'));
    }
}


// ══════════════════════════════════════════════════════════════════
//  刪除（班級／帳號／稱重模組）
// ══════════════════════════════════════════════════════════════════
//
//  後端只在「沒有任何依賴資料」時才真的刪，否則回 409 並附上每一種
//  依賴的筆數（見 backend/lib/deletion.js）。前端的責任是把那串原因
//  原樣顯示出來——管理員才知道是要先搬學生、還是該改用「停用」。

/** 把後端回的依賴清單整理成可讀的提示。 */
function describeDeps(data) {
    const deps = (data && data.dependencies) || [];
    if (!deps.length) return data && data.message ? data.message : '無法刪除';
    return (data.message || '無法刪除') + '\n\n'
        + deps.map((d) => `· ${d.label}：${d.count} 筆`).join('\n');
}

async function deleteDeviceRow(el) {
    const deviceId = el.dataset.deviceId;
    if (!deviceId) return;
    if (!confirm(`確定刪除稱重模組「${deviceId}」？\n\n`
        + '燒進韌體的 token 會立刻失效，那台秤就連不上了。\n'
        + '歷史讀數預設會保留。')) return;
    // 讀數是現場排查的依據，所以要不要一起刪另外問一次
    const purge = confirm('要連同這台的歷史讀數一起刪除嗎？\n\n'
        + '確定＝一起刪（不可復原）\n取消＝只刪裝置，保留讀數');
    el.disabled = true;
    try {
        const data = await apiRequest(
            `/tech/devices/${encodeURIComponent(deviceId)}?purgeReadings=${purge}`, 'DELETE');
        toast(data.success ? '✅ ' + data.message : '⚠️ ' + (data.message || '刪除失敗'));
        if (data.success) await loadDevices();
    } catch (error) {
        toast('刪除失敗：' + (error.message || '請稍後再試'));
    } finally {
        el.disabled = false;
    }
}

function renderMenuReport(data) {
    const box = document.getElementById('syncMenusReport');
    if (!box) return;
    const s = data.summary || {};
    const src = data.source || {};

    const tile = (label, n, cls) =>
        html`<div class="sync-tile ${cls || ''}"><span class="sync-n">${n}</span><span>${label}</span></div>`;

    const dayRows = (list) => html.join(list.map((d) => html`
        <tr>
            <td>${d.date}</td>
            <td>${(d.dishes || []).join('、')}</td>
        </tr>`));

    const errorRows = html.join((data.errors || []).map((e) => html`
        <tr>
            <td class="num">${e.row}</td>
            <td>${e.date || ''}</td>
            <td>${e.reason}</td>
        </tr>`));

    const closedRows = html.join((data.closed || []).map((c) => html`
        <tr><td>${c.date}</td><td>${c.note || ''}</td></tr>`));

    const dishRows = html.join((data.newDishes || []).map((d) => html`
        <tr>
            <td>${d.name}</td>
            <td>${d.category}</td>
            <td class="num">${d.portionG} g</td>
        </tr>`));

    setHtml(box, html`
        <p class="field-hint">
            來源：${src.sheet || '—'}　共 ${src.rows || 0} 列
            ${src.month ? html`　月份 ${src.month}` : '　（整張表）'}
            ${src.timeZone ? html`　時區 ${src.timeZone}` : ''}
            ${data.dryRun ? html`　<strong>（試算，未寫入）</strong>` : ''}
        </p>

        <div class="sync-tiles">
            ${tile('新增', s.created || 0, 'ok')}
            ${tile('更新', s.updated || 0, 'ok')}
            ${tile('未變', s.unchanged || 0)}
            ${tile('不供餐', s.closed || 0)}
            ${tile('待處理', s.errors || 0, (s.errors || 0) > 0 ? 'bad' : '')}
        </div>

        ${errorRows ? html`
        <details open class="sync-details bad">
            <summary>需要處理的 ${s.errors} 列</summary>
            <div class="table-scroll">
            <table><thead><tr><th>列</th><th>日期</th><th>原因</th></tr></thead>
            <tbody>${errorRows}</tbody></table>
            </div>
        </details>` : ''}

        ${dishRows ? html`
        <details open class="sync-details">
            <summary>新建立的 ${s.newDishes} 道菜色</summary>
            <div class="table-scroll">
            <table><thead><tr><th>菜名</th><th>分類</th><th>每人份量</th></tr></thead>
            <tbody>${dishRows}</tbody></table>
            </div>
            <p class="field-hint">
                份量是分類預設，會直接影響供應量與剩食比例——請到菜色管理複核。
            </p>
        </details>` : ''}

        ${(data.created || []).length ? html`
        <details class="sync-details">
            <summary>新增的 ${s.created} 天</summary>
            <div class="table-scroll">
            <table><thead><tr><th>日期</th><th>菜色</th></tr></thead>
            <tbody>${dayRows(data.created)}</tbody></table>
            </div>
        </details>` : ''}

        ${(data.updated || []).length ? html`
        <details class="sync-details">
            <summary>更新的 ${s.updated} 天</summary>
            <div class="table-scroll">
            <table><thead><tr><th>日期</th><th>菜色</th></tr></thead>
            <tbody>${dayRows(data.updated)}</tbody></table>
            </div>
        </details>` : ''}

        ${closedRows ? html`
        <details class="sync-details">
            <summary>不供餐的 ${s.closed} 天</summary>
            <div class="table-scroll">
            <table><thead><tr><th>日期</th><th>備註</th></tr></thead>
            <tbody>${closedRows}</tbody></table>
            </div>
        </details>` : ''}
    `);
}

// ============================================================
// 管理員面板：可調參數（拍餐盤的 ESG 幣、建議攝取）
// ============================================================

let coinRulesState = { values: null, defaults: null };

/** 參數說明：光看鍵名沒人知道要填什麼，一律附中文與單位。 */
const RULE_LABELS = {
    'plate.rewards.clean': ['光盤（剩 0–3%）', 'ESG'],
    'plate.rewards.little': ['剩一點（4–20%）', 'ESG'],
    'plate.rewards.half': ['剩不少（21–49%）', 'ESG'],
    'plate.rewards.most': ['剩一半以上（50% 以上）', 'ESG'],
    'intake.normalKcal': ['體位正常的建議熱量（一餐）', 'kcal'],
    'intake.adjustKcal': ['過重往下／過輕往上調整', 'kcal'],
    'intake.fallbackUnderweightBmi': ['查無年齡性別時的過輕界線', 'BMI'],
    'intake.fallbackOverweightBmi': ['查無年齡性別時的過重界線', 'BMI'],
    'parent.signInReward': ['家長每日簽到，孩子得到', 'ESG'],
    'leaderboard.size': ['個人英雄榜顯示前幾名', '人'],
    'support.emptyBucketG': ['空桶門檻：本班這桶低於、別班高於才顯示別班', 'g'],
    'serving.scoopG': ['今日菜單：一匙幾公克（換算建議匙數）', 'g'],
};

function ruleInput(path, value, def) {
    const [label, unit] = RULE_LABELS[path] || [path, ''];
    const changed = Number(value) !== Number(def);
    return html`
        <label class="rule-row ${changed ? 'changed' : ''}">
            <span class="rule-label">${label}</span>
            <input type="number" step="any" data-rule="${path}" value="${value}">
            <span class="rule-unit">${unit}</span>
            <span class="rule-default">預設 ${def}</span>
        </label>`;
}

function renderCoinRules() {
    const box = document.getElementById('coinRulesForm');
    if (!box || !coinRulesState.values) return;
    const v = coinRulesState.values;
    const d = coinRulesState.defaults;

    const scalar = html.join(Object.keys(RULE_LABELS).map((path) => {
        // 取不到就退回預設值，否則面板會整塊炸掉
        const at = (obj) => path.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
        const cur = at(v);
        const def = at(d);
        return ruleInput(path, cur === undefined ? def : cur, def);
    }));

    setHtml(box, html`<div class="rule-group">${scalar}</div>`);
}

/** 從表單讀回使用者填的值，組成後端要的巢狀結構。 */
function collectCoinRules() {
    const values = {};
    document.querySelectorAll('#coinRulesForm input[data-rule]').forEach((el) => {
        const keys = el.dataset.rule.split('.');
        let node = values;
        keys.slice(0, -1).forEach((k) => { node[k] = node[k] || {}; node = node[k]; });
        node[keys[keys.length - 1]] = Number(el.value);
    });
    return values;
}

async function loadCoinRules() {
    const box = document.getElementById('coinRulesForm');
    if (!box) return;
    try {
        const data = await apiRequest('/admin/coin-rules', 'GET');
        if (!data.success) {
            setHtml(box, html`<p>${data.message || '載入失敗'}</p>`);
            return;
        }
        coinRulesState = { values: data.values, defaults: data.defaults };
        renderCoinRules();
    } catch (error) {
        setHtml(box, html`<p>載入失敗</p>`);
    }
}

async function saveCoinRules() {
    const result = document.getElementById('coinRulesResult');
    if (!confirm('確定儲存？之後的餐盤結果與家長簽到就用新的額度（已發出的幣不會重算）。')) return;
    try {
        const data = await apiRequest('/admin/coin-rules', 'PUT',
            { values: collectCoinRules() });
        if (!data.success) {
            if (result) result.textContent = data.message || '儲存失敗';
            return;
        }
        coinRulesState = { values: data.values, defaults: data.defaults };
        renderCoinRules();
        if (result) result.textContent = data.message;
    } catch (error) {
        if (result) result.textContent = '儲存失敗：' + (error.message || '請稍後再試');
    }
}

async function resetCoinRules() {
    if (!confirm('還原成出廠預設值？目前的自訂參數會被清除。')) return;
    const result = document.getElementById('coinRulesResult');
    try {
        const data = await apiRequest('/admin/coin-rules', 'PUT', { values: {} });
        if (!data.success) {
            if (result) result.textContent = data.message || '還原失敗';
            return;
        }
        coinRulesState = { values: data.values, defaults: data.defaults };
        renderCoinRules();
        if (result) result.textContent = '已還原為出廠預設值。';
    } catch (error) {
        if (result) result.textContent = '還原失敗：' + (error.message || '請稍後再試');
    }
}

/**
 * 底部導覽標出「現在看到的是哪一區」。
 * 以畫面上方三分之一那條線落在哪個區塊為準；用 requestAnimationFrame 合併捲動事件。
 */
let navSpyQueued = false;
function updateActiveNav() {
    navSpyQueued = false;
    const nav = document.getElementById('bottomNav');
    if (!nav || !currentUser) return;
    const line = window.innerHeight * 0.33;
    let active = null;
    nav.querySelectorAll('button[data-arg]').forEach((btn) => {
        if (btn.classList.contains('hidden')) return;
        // data-also：同一顆按鈕也代表緊接在後的區塊（「排行」＝個人＋班際）
        [btn.dataset.arg].concat((btn.dataset.also || '').split(',').filter(Boolean)).forEach((id) => {
            const el = document.getElementById(id);
            if (!el || el.closest('.hidden')) return;
            const r = el.getBoundingClientRect();
            if (r.top <= line && r.bottom > line) active = btn;
        });
    });
    nav.querySelectorAll('button[data-arg]').forEach((btn) => btn.classList.toggle('active', btn === active));
}
window.addEventListener('scroll', () => {
    if (navSpyQueued) return;
    navSpyQueued = true;
    requestAnimationFrame(updateActiveNav);
}, { passive: true });

function scrollToSection(sectionId) {
    const section = document.getElementById(sectionId);
    if (section) {
        section.scrollIntoView({ behavior: 'smooth' });
    }
}

async function loadShopItems() {
    try {
        const data = await apiRequest('/exchange/items?limit=3', 'GET');
        const container = document.getElementById('shopList');
        if (!container) return;

        if (!data.success || !data.items || data.items.length === 0) {
            setHtml(container, html`<p>目前沒有可兌換的商品</p>`);
            applyShopState(data.shopEnabled, data.shopClosedReason);
            applyLotteryState(data.lotteryEnabled, data.lotteryClosedReason);
            return;
        }

        setHtml(container, html.join(data.items.map(item => {
            const stockText = item.stock === null || item.stock === undefined
                ? '剩餘：無限'
                : `剩餘：${item.stock}`;

            return html`
                <div class="gift">
                    <h3>${item.name}</h3>
                    <p>${item.description || ''}</p>
                    <p>需要：${item.cost} ESG 幣</p>
                    <p class="stock">${stockText}</p>
                    <button data-action="buyItem" data-item-id="${item.itemId}" data-name="${item.name}">兌換</button>
                </div>
            `;
        })));

        applyShopState(data.shopEnabled, data.shopClosedReason);
        applyLotteryState(data.lotteryEnabled, data.lotteryClosedReason);
    } catch (error) {
        console.error('載入商城失敗:', error);
        const container = document.getElementById('shopList');
        if (container) setHtml(container, html`<p>載入商城失敗</p>`);
    }
}

/**
 * 每一次「要花幣」的動作帶一個請求編號：伺服器用它保證同一個請求只扣一次。
 * 沒拿到回應（網路斷、逾時）時保留同一個編號，使用者再按一次就是重試同一筆，不會變成兩筆。
 * crypto.getRandomValues 在區網的 http 也能用（randomUUID 只有 https 才有）。
 */
function newRequestId() {
    const b = new Uint8Array(16);
    window.crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
const pendingSpend = { redeem: null, spin: null };
function requestIdFor(kind, key) {
    const p = pendingSpend[kind];
    if (p && p.key === key) return p.id;
    pendingSpend[kind] = { key, id: newRequestId() };
    return pendingSpend[kind].id;
}

async function buyItem(el){
    if (el.disabled) return;
    el.disabled = true;
    let answered = false;
    try {
        const itemId = el.dataset.itemId;
        const name = el.dataset.name;

        const data = await apiRequest('/exchange/redeem', 'POST', { itemId, requestId: requestIdFor('redeem', itemId) });
        answered = true;
        pendingSpend.redeem = null;

        if (data.success) {
            if (data.remainingCoin !== undefined) {
                esgCoin = data.remainingCoin;
            }
            updateUI();
            await Promise.all([loadShopItems(), loadMyRewards()]);
            toast("🎉 成功兌換：" + name + "（到「我的獎品」看領取狀態）");
        } else {
            toast(data.message || '兌換失敗');
            // 可能是剛剛被管理員關了商城：重抓一次就會顯示關閉提示並禁用按鈕
            if (data.shopClosed) await loadShopItems();
        }
    } catch (error) {
        if (answered) pendingSpend.redeem = null;
        console.error('兌換失敗:', error);
        toast('兌換失敗：' + (error.message || '請稍後再試'));
        await loadShopItems();
    }
    finally {
        el.disabled = false;
    }
}

function displaySurveyResult(favorite, hate) {
    const display = document.getElementById('surveyDisplay');
    if (!display) return;

    const today = new Date().toLocaleDateString('zh-TW');
    setHtml(display, html`
        <h3>📝 本次問卷結果（${today}）</h3>
        <p><strong>最喜歡：</strong> ${favorite}</p>
        <p><strong>最不喜歡：</strong> ${hate}</p>
    `);
}

async function submitSurvey(){
    try {
        let favorite = document.getElementById("favoriteFood").value;
        let hate = document.getElementById("hateFood").value;
        const reasonBox = document.getElementById("surveyReason");
        const reason = reasonBox ? reasonBox.value.replace(/\s+/g, ' ').trim() : '';

        // 同樣只是省一趟往返，後端仍會再驗一次
        if (reason.length < 5) {
            toast('請填寫不喜歡的原因（至少 5 個字）');
            if (reasonBox) reasonBox.focus();
            return;
        }

        const data = await apiRequest('/task/submit-survey', 'POST',
            { favoriteFood: favorite, hateFood: hate, reason });

        if (data.success) {
            displaySurveyResult(favorite, hate);
            if (reasonBox) {
                reasonBox.value = '';
                const c = document.getElementById('surveyReasonCount');
                if (c) c.textContent = '0';
            }
            toast(
                "✅ 問卷已送出！\n\n" +
                "最喜歡：" + favorite + "\n" +
                "最不喜歡：" + hate + "\n" +
                "原因：" + reason + "\n\n" +
                "⏰ 24小時後可再次送出"
            );
        } else {
            if (data.hoursRemaining) {
                toast(
                    "⏰ 尚未達到送出時間！\n\n" +
                    "距離下次送出還需 " + data.hoursRemaining + " 小時"
                );
            } else {
                toast(data.message || '問卷送出失敗');
            }
        }
    } catch (error) {
        console.error('提交問卷失敗:', error);
        toast('問卷送出失敗，請稍後再試');
    }
}
// 家長簽到
async function parentSignIn() {
    const result = document.getElementById('parentSignInResult');
    const btn = document.getElementById('parentSignInBtn');
    const box = document.getElementById('parentComment');
    const comment = box ? box.value.replace(/\s+/g, ' ').trim() : '';

    // 前端先擋一次只是為了少跑一趟；真正的規則在後端，改掉這段也沒用
    if (comment.length < 5) {
        if (result) {
            result.className = 'verify-result error';
            result.textContent = '⚠️ 請先寫下今天想說的話（至少 5 個字），才能完成簽到';
        }
        if (box) box.focus();
        return;
    }

    if (btn) { btn.disabled = true; btn.textContent = '簽到中...'; }
    try {
        const data = await apiRequest('/parent/sign-in', 'POST', { comment });
        if (result) {
            result.className = 'verify-result ' + (data.success ? 'ok' : 'error');
            result.textContent = (data.success ? '✅ ' : '⚠️ ') + (data.message || '');
        }
        if (btn) {
            btn.textContent = data.success ? '今天已簽到 ✅' : signInLabel();
            btn.disabled = Boolean(data.success);
        }
        // 成功後鎖住評論欄位，但保留內容——家長要看得到自己今天寫了什麼
        if (box && data.success) {
            box.value = data.comment || comment;
            box.readOnly = true;
        }
        await loadChildStatus();
    } catch (error) {
        if (result) {
            result.className = 'verify-result error';
            result.textContent = '簽到失敗：' + (error.message || '請稍後再試');
        }
        if (btn) { btn.disabled = false; btn.textContent = signInLabel(); }
    }
}

/** 家長簽到給幾個幣由管理員面板決定，按鈕上的數字跟著後端回傳的值。 */
let signInRewardNow = null;
function signInLabel() {
    return signInRewardNow > 0 ? `今日簽到（孩子 +${signInRewardNow} ESG）` : '今日簽到';
}

/**
 * 收起開場影片並真正停止播放。
 *
 * 原本是 `iframe.src = ''`，但空字串會被當成**相對路徑**解析成目前的文件網址，
 * 於是 iframe 會改載 index.html —— 整個 app 在隱藏的 iframe 裡又跑一遍
 * （重複註冊事件、重複打 API、重複寫 localStorage）。
 * 直接把 iframe 移掉才是乾淨的停止：覆蓋層已經收起來，沒有留著它的理由。
 */
function closeIntro() {
    const intro = document.getElementById('introVideo');
    if (!intro) return;
    intro.classList.add('hidden');
    const iframe = intro.querySelector('iframe');
    if (iframe) iframe.remove();
}

function skipIntro() {
    closeIntro();
    try {
        localStorage.setItem('lunchIntroSkipped', 'true');
    } catch (error) {
        // 無痕視窗或封鎖網站資料時會丟錯。記不住就記不住，
        // 下次重新看一次開場影片而已，不該讓「跳過」本身失敗。
        console.warn('無法記住已跳過開場影片:', error.message);
    }
}

function openLottery(){
    if (lotteryClosedText) { toast('🚧 ' + lotteryClosedText); return; }
    document.getElementById("lotteryModal").style.display = "block";
    document.getElementById("lotteryResult").textContent = '';
    const effectsDiv = document.getElementById("lotteryEffects");
    if (effectsDiv) effectsDiv.textContent = '';
}

/** 抽獎特效：清掉畫面上的特效並取消還沒到的清除計時。 */
let lotteryFxTimer = null;
function clearLotteryEffects() {
    clearTimeout(lotteryFxTimer);
    lotteryFxTimer = null;
    const fx = document.getElementById('lotteryEffects');
    if (fx) fx.textContent = '';
}

function closeLottery(){
    clearLotteryEffects();
    document.getElementById("lotteryModal").style.display = "none";
    const effectsDiv = document.getElementById("lotteryEffects");
    if (effectsDiv) effectsDiv.textContent = '';
}

let spinning = false;
async function spinLottery(){
    if (spinning) return;                    // 抽獎中不能再按（一次扣 40）
    if(esgCoin < 40){
        toast("❌ ESG 幣不足！需要 40 ESG 幣進行抽獎");
        return;
    }
    spinning = true;

    const resultDiv = document.getElementById("lotteryResult");
    const effectsDiv = document.getElementById("lotteryEffects");
    setHtml(resultDiv, html`<div class='spinning'>🎰 抽獎中...</div>`);
    clearLotteryEffects();

    try {
        const data = await apiRequest('/lottery/spin', 'POST', { requestId: requestIdFor('spin', 'spin') });
        pendingSpend.spin = null;            // 有回應就結案；下一次是新的一抽

        if (!data.success) {
            await loadUserData();
            toast(data.message || '❌ 抽獎失敗');
            resultDiv.textContent = '';
            return;
        }

        // 位置、顏色、動畫都寫在 style.css 的 class 裡：伺服器的 CSP 會擋掉 style="…" 屬性，
        // 以前寫在屬性裡的定位全部失效，「恭喜中獎」疊在獎品名稱上、流星卡在角落、光柱一直閃
        const prizeType = ['grand', 'rare', 'small'].includes(data.prize.type) ? data.prize.type : 'small';
        const typeLabel = data.prize.typeLabel || ({ grand: '大獎', rare: '稀有獎', small: '小獎' })[prizeType];
        const congrats = prizeType === 'grand' ? '✨ 恭喜抽中大獎 ✨' : '🎉 恭喜中獎';
        if (effectsDiv) {
            setHtml(effectsDiv, prizeType === 'grand' ? html`<div class="light-pillar"></div><div class="impact grand-hit"></div>` : prizeType === 'rare' ? html`<div class="meteor fly"></div><div class="impact rare-hit"></div>` : '');
            // 特效只播一次：播完就整個清掉，不留在畫面上擋住結果或按鈕
            lotteryFxTimer = setTimeout(clearLotteryEffects, prizeType === 'grand' ? 4200 : 2600);
        }
        setHtml(resultDiv, html`
            <div class="prize-result ${prizeType}">
                <div class="lottery-congrats">${congrats}</div>
                <div class="prize-name">${data.prize.name}</div>
                <div class="prize-type">${typeLabel}</div>
                <div class="prize-balance">ESG 餘額：${Number(data.remainingCoin) || 0}</div>
                <p class="prize-claim">獎品請找老師或管理員領取，可以在「我的獎品」看狀態。</p>
            </div>`);
        if (prizeType === 'grand') loadLotteryAnnouncement();

        // 同步 ESG 餘額（僅扣除抽獎成本，不返還獎品價值）
        esgCoin = data.remainingCoin;
        updateUI();
        loadMyRewards();

    } catch (error) {
        console.error('抽獎失敗:', error);
        toast('❌ 抽獎失敗，請稍後再試');
        resultDiv.textContent = '';
    } finally {
        spinning = false;
    }
}

// 載入並顯示全站大獎公告
//
// 橫幅放在頂端列「下方」、可以關掉：以前它固定在畫面最上層，會整條蓋住頂端列，
// 有大獎公告的時候連「登出」都按不到（教室共用電腦上這很要命）。
// 關掉的是這一則；有新的大獎才會再出現，換人登入也會再出現。
let dismissedAnnouncement = null;

async function loadLotteryAnnouncement() {
    try {
        const data = await apiRequest('/lottery/announcement', 'GET');
        const banner = document.getElementById('globalAnnouncement');
        if (!banner || !data.success || !data.announcement) return;
        const a = data.announcement;
        const key = `${a.createdAt || ''}|${a.prizeName || ''}`;
        if (key === dismissedAnnouncement) return;

        // 名字在後端就遮好了（得獎的本人看全名），這裡只負責跳脫
        setHtml(banner, html`<span>🎊 恭喜 <strong>${a.displayName}</strong> 抽到 <strong>${a.prizeName}</strong>！全站慶祝！ 🎊</span><button type="button" class="ann-close" data-action="dismissAnnouncement" aria-label="關閉公告">×</button>`);
        banner.dataset.key = key;
        banner.classList.remove('hidden');
        banner.classList.add('global-announcement');
        placeAnnouncement();
    } catch (error) {
        console.error('載入大獎公告失敗:', error);
    }
}

/** 橫幅貼在頂端列的正下方（頂端列的高度隨螢幕寬度變）。 */
function placeAnnouncement() {
    const banner = document.getElementById('globalAnnouncement');
    const bar = document.querySelector('header.app-bar');
    if (!banner || !bar || banner.classList.contains('hidden')) return;
    banner.style.top = Math.max(0, Math.round(bar.getBoundingClientRect().bottom)) + 'px';
}

function dismissAnnouncement() {
    const banner = document.getElementById('globalAnnouncement');
    if (!banner) return;
    dismissedAnnouncement = banner.dataset.key || null;
    banner.classList.add('hidden');
}
window.addEventListener('resize', placeAnnouncement);

// 大獎特效 - 彩帶效果
function createConfetti(){
    const colors = ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff', '#00ffff'];
    for(let i = 0; i < 50; i++){
        const confetti = document.createElement('div');
        confetti.className = 'confetti';
        confetti.style.left = Math.random() * 100 + '%';
        confetti.style.top = '-10px';
        confetti.style.backgroundColor = colors[Math.floor(Math.random() * colors.length)];
        confetti.style.animationDuration = (Math.random() * 2 + 2) + 's';
        document.querySelector('.lottery-content').appendChild(confetti);

        setTimeout(() => {
            confetti.remove();
        }, 4000);
    }
}

// ======================
// 事件綁定（取代 HTML 內聯 onclick，符合嚴格 CSP）
// ======================



// ============================================================
// 角色與頁面路由
// ============================================================

const ROLE_LABEL = {
    student: '學生',
    parent: '家長',
    teacher: '老師',
    technician: '技術員',
    admin: '管理員'
};

/**
 * 這個人身上的「身分標籤」，決定看得到哪些區塊。
 *
 * 午餐長不是帳號角色，而是附加在學生帳號上的身分（後端 profile 的 isLunchLeader），
 * 所以學生兼午餐長同時有 student 與 lunch_leader 兩個標籤：
 * 學生的區塊全部保留，再多一個午餐長專區。
 */
function viewTags(user) {
    if (!user) return [];
    const tags = [user.role || 'student'];
    if (user.isLunchLeader) tags.push('lunch_leader');
    return tags;
}

/** 依身分顯示／隱藏底部導覽與各專區，避免出現點了沒權限的按鈕。 */
function applyRoleView() {
    const role = (currentUser && currentUser.role) || 'student';
    const tags = viewTags(currentUser);
    const sees = (allowed) => allowed.some((t) => tags.includes(t));

    document.querySelectorAll('#bottomNav button[data-roles]').forEach((btn) => {
        btn.classList.toggle('hidden', !sees(btn.dataset.roles.split(',')));
    });

    // 每個區塊由誰看得到。未登入時沒有任何標籤，全部都會被關掉。
    // 管理員不再看午餐長／老師專區：任何班的稱重與餐盤都在管理員專區的「班級」裡操作。
    const panels = [
        ['home', ['student', 'teacher', 'admin', 'parent']],
        ['balanceStrip', ['student']],
        ['plateCard', ['student', 'parent']],
        ['ranking', ['student', 'teacher', 'admin']],
        ['classRanking', ['student', 'teacher', 'admin']],
        ['trend', ['student', 'teacher', 'admin']],
        ['carbon', ['student', 'teacher', 'admin']],
        ['cleanRate', ['student', 'teacher', 'admin']],
        ['shop', ['student']],
        ['survey', ['student']],
        ['leader', ['lunch_leader']],
        ['teacher', ['teacher']],
        ['adminZone', ['admin']],
        ['parentZone', ['parent']],
        ['techZone', ['technician', 'admin']],
        ['supportTaskCard', ['student', 'teacher', 'admin']]
    ];
    const signedIn = Boolean(currentUser);
    panels.forEach(([id, allowed]) => {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('hidden', !signedIn || !sees(allowed));
    });

    // 底部導覽只在登入後出現（原本綁在 scroll 事件上，平時整條藏在畫面外）
    const nav = document.getElementById('bottomNav');
    if (nav) nav.classList.toggle('visible', signedIn);

    const roleTag = document.getElementById('userRoleTag');
    if (roleTag) {
        roleTag.textContent = (ROLE_LABEL[role] || role) + (tags.includes('lunch_leader') ? '・午餐長' : '');
    }

    applyRoleOrder(tags.includes('lunch_leader') ? 'lunch_leader' : role);
    if (!signedIn) stopSupportPolling();     // 登出後不該繼續打 API
    updateActiveNav();
}

// ============================================================
// 角色化區塊排序
// ============================================================
//
// 原本所有角色看到的順序都一樣（首頁→排行→趨勢→兌換→問卷→紀錄→…），
// 但不同身分的高頻操作差很多：
//   · 午餐長最急的是「紀錄」（午餐時間就要稱重），卻要捲過四個區塊才看得到
//   · 家長只做「簽到」
//   · 學生才是真的以首頁與兌換為主
// 把最常用的排在最前面，少一次捲動就少一次摩擦。
//
// 這裡直接搬 DOM 節點而不是用 CSS order：
// 一來 #app 不是 flex 容器，二來搬節點連鍵盤 Tab 順序與螢幕閱讀器
// 的閱讀順序一起修正，純視覺的 order 做不到這件事。

const ROLE_PANEL_ORDER = {
    // 學生兼午餐長：紀錄 →（紀錄完最常接著找別班補菜）支援 → 其餘學生區塊
    lunch_leader: ['leader', 'supportTaskCard', 'home', 'shop', 'ranking', 'classRanking', 'trend', 'carbon', 'cleanRate', 'survey'],
    // 老師：先看本班今天的餐盤結果
    teacher: ['teacher', 'home', 'supportTaskCard', 'ranking', 'classRanking', 'trend', 'carbon', 'cleanRate'],
    // 學生：看自己的幣與午餐狀況，然後才是兌換
    student: ['home', 'supportTaskCard', 'shop', 'ranking', 'classRanking', 'trend', 'carbon', 'cleanRate', 'survey'],
    // 家長：先簽到，再看今日菜單與孩子的今日午餐（只能看）
    parent: ['parentZone', 'home'],
    technician: ['techZone'],
    admin: ['adminZone', 'techZone', 'home', 'supportTaskCard', 'ranking', 'classRanking', 'trend', 'carbon', 'cleanRate'],
};

/** 底部導覽也跟著同一套優先順序，避免畫面順序與導覽順序不一致。 */
function applyNavOrder(order) {
    const nav = document.getElementById('bottomNav');
    if (!nav) return;
    const rank = new Map(order.map((id, i) => [id, i]));
    Array.from(nav.querySelectorAll('button[data-arg]'))
        .sort((a, b) => (rank.has(a.dataset.arg) ? rank.get(a.dataset.arg) : 99)
                      - (rank.has(b.dataset.arg) ? rank.get(b.dataset.arg) : 99))
        .forEach((btn) => nav.appendChild(btn));
}

function applyRoleOrder(role) {
    const order = ROLE_PANEL_ORDER[role];
    if (!order) return;
    const app = document.getElementById('app');
    const anchor = document.getElementById('globalAnnouncement');
    if (!app || !anchor) return;

    // 依序插到公告區塊之前：公告與抽獎彈窗是 fixed/modal，位置無所謂，
    // 但保持它們在最後可以避免每次重排都動到它們。
    order.forEach((id) => {
        const el = document.getElementById(id);
        if (el && el.parentElement === app) app.insertBefore(el, anchor);
    });
    applyNavOrder(order);
}

/** 依身分載入該看的資料。 */
async function loadRoleData() {
    const role = (currentUser && currentUser.role) || 'student';
    const isLeader = viewTags(currentUser).includes('lunch_leader');

    // 各區塊互不相依，一起載入：原本一個等一個，登入後要好幾秒才全部出來
    if (role === 'parent') return Promise.all([loadChildStatus(), loadPlateToday(), loadCleanYesterday()]);
    if (role === 'technician') return loadDevices();   // 技術員只管硬體，不載入學生相關資料

    const tasks = [loadSupportDishes(), loadHeroBoard(), loadClassBoard(), loadStats()];
    if (role === 'admin') tasks.push(refreshAdminActive(), loadDevices());
    if (role === 'teacher') tasks.push(loadClassPlates());
    if (isLeader) tasks.push(loadRecordToday().then(() => loadWeighQueue()));
    if (role === 'student') tasks.push(loadPlateToday(), loadShopItems(), loadMyRank(), loadCleanYesterday(), loadMyRewards());
    await Promise.all(tasks);
}

// ============================================================
// 老師：本班餐盤結果（唯讀）
// ============================================================
//
// 「今天吃得怎麼樣」以學生自己拍的餐盤為準，老師不再逐生勾選。
// 這裡只讓老師看得到全班狀況；辨識錯了由管理員更正。

/** 級距 → 顏色標記（光盤綠、剩一點淺綠、剩不少與一半以上橘）。 */
function plateBadge(scan) {
    if (!scan) return html`<span class="badge badge-muted">還沒拍</span>`;
    return html`<span class="badge badge-${scan.level}">${scan.label}</span>`;
}

async function loadClassPlates() {
    const list = document.getElementById('classPlateList');
    const summary = document.getElementById('classPlateSummary');
    const dateInput = document.getElementById('teacherPlateDate');
    if (!list) return;
    if (dateInput && !dateInput.value) dateInput.value = new Date().toLocaleDateString('sv');
    const date = dateInput ? dateInput.value : '';
    try {
        const data = await apiRequest('/plate/class' + (date ? `?date=${encodeURIComponent(date)}` : ''), 'GET');
        if (!data.success) {
            setHtml(list, html`<p class="field-hint">${data.message || '載入失敗'}</p>`);
            if (summary) summary.textContent = '';
            return;
        }
        const s = data.summary || {};
        const label = (lv) => ((data.tiers || []).find((t) => t.level === lv) || {}).label || lv;
        if (summary) {
            setHtml(summary, html`
                <div class="stat"><span class="stat-n">${s.scanned || 0}<small>/${s.total || 0}</small></span><span>已拍</span></div>
                ${html.join(['clean', 'little', 'half', 'most'].map((lv) => html`
                <div class="stat stat-${lv}"><span class="stat-n">${s[lv] || 0}</span><span>${label(lv)}</span></div>`))}`);
        }
        if (!data.rows.length) {
            setHtml(list, html`<p class="field-hint">這個班級還沒有學生</p>`);
            return;
        }
        setHtml(list, html`
            <div class="table-scroll"><table class="data-table">
                <thead><tr><th>座號</th><th>姓名</th><th>結果</th><th class="num">剩餘</th></tr></thead>
                <tbody>${html.join(data.rows.map((r) => html`
                    <tr>
                        <td>${r.seatNo || '—'}</td>
                        <td>${r.displayName}${r.isLunchLeader ? html` <span class="badge badge-leader">午餐長</span>` : ''}</td>
                        <td>${plateBadge(r.scan)}</td>
                        <td class="num">${r.scan ? html`${r.scan.leftoverPct}%` : '—'}</td>
                    </tr>`))}
                </tbody>
            </table></div>`);
    } catch (error) {
        setHtml(list, html`<p class="field-hint">載入失敗，請稍後再試</p>`);
    }
}

// ============================================================
// 午餐長：全班剩食紀錄（開始 → 依序稱重 → 完成）
// ============================================================
//
// 這是單純的紀錄：結算只彙總全班剩了多少，不發幣。
// 稱重清單與即時讀數見上方的「依序稱重」。

let recordSession = null;

async function loadRecordToday() {
    const statusBox = document.getElementById('recordStatus');
    const startBtn = document.getElementById('startRecordBtn');
    if (!statusBox) return;

    try {
        const data = await apiRequest('/record/today', 'GET');
        if (!data.success) {
            setHtml(statusBox, html`<p>${data.message || '無法載入今日紀錄'}</p>`);
            if (startBtn) startBtn.classList.add('hidden');
            return;
        }
        if (data.status === 'none') {
            recordSession = null;
            setHtml(statusBox, html`<p>${data.message || '今日尚未開始紀錄'}</p>`);
            if (startBtn) startBtn.classList.toggle('hidden', !data.menuReady);
            renderRecordSummary();
            return;
        }
        recordSession = data.session;
        if (startBtn) startBtn.classList.add('hidden');
        setHtml(statusBox, html`<p>${recordSession.date}　供餐 ${recordSession.servings} 份　狀態：${recordSession.status === 'done' ? '已完成' : '進行中'}</p>`);
        renderRecordSummary();
    } catch (error) {
        setHtml(statusBox, html`<p>無法載入今日紀錄</p>`);
    }
}

async function startRecord() {
    try {
        const data = await apiRequest('/record/start', 'POST', {});
        if (!data.success) {
            toast(data.message || '無法開始紀錄');
            return;
        }
        await loadRecordToday();
        await loadWeighQueue();
    } catch (error) {
        toast('無法開始紀錄：' + (error.message || '請稍後再試'));
    }
}

/** 量完就能結算；已結算的顯示當天全班剩多少。 */
function renderRecordSummary() {
    const box = document.getElementById('recordSummary');
    if (!box) return;
    const s = recordSession && recordSession.summary;
    const p = (recordSession && recordSession.progress) || {};

    if (!recordSession) { box.textContent = ''; return; }
    if (recordSession.status === 'done' && s) {
        setHtml(box, html`
            <div class="record-summary">
                <p>今日全班剩食 <strong>${Math.round(s.totalG)}</strong> g
                   （人均 ${recordSession.wastePerCapitaG == null ? '—' : recordSession.wastePerCapitaG} g）
                   耗損 <strong>${s.totalCost}</strong> 元　碳排 <strong>${s.totalCo2e}</strong> kgCO₂e</p>
            </div>`);
        return;
    }
    setHtml(box, p.total > 0 && p.done === p.total ? html`<button data-action="finalizeRecord" class="auth-btn">完成今日紀錄</button>` : html`<p class="field-hint">每道菜都量完才能完成今日紀錄。</p>`);
}

async function finalizeRecord() {
    if (!confirm('確定完成今日紀錄？')) return;
    try {
        const data = await apiRequest('/record/finalize', 'POST', {});
        if (!data.success) {
            toast(data.message || '完成紀錄失敗');
            return;
        }
        const s = data.summary || {};
        toast(`${data.message}\n\n全班剩食 ${Math.round(s.totalG || 0)} g（${data.servings} 份，人均 ${data.wastePerCapitaG} g）`);
        stopScalePolling();
        await loadRecordToday();
        await loadWeighQueue();
        await loadSupportDishes();
    } catch (error) {
        toast('完成紀錄失敗：' + (error.message || '請稍後再試'));
    }
}

/** 壓縮後再上傳，校園網路友善。長邊預設 1024px、JPEG 85%。 */
function downscaleImage(file, maxSide = 1024) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const img = new Image();
            img.onload = () => {
                const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
                const canvas = document.createElement('canvas');
                canvas.width = Math.round(img.width * scale);
                canvas.height = Math.round(img.height * scale);
                canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
                resolve(canvas.toDataURL('image/jpeg', 0.85));
            };
            img.onerror = () => reject(new Error('影像讀取失敗'));
            img.src = reader.result;
        };
        reader.onerror = () => reject(new Error('檔案讀取失敗'));
        reader.readAsDataURL(file);
    });
}

// ============================================================
// 學生：今日午餐（拍自己的餐盤 → 剩多少 → 回饋與 ESG 幣）
// ============================================================
//
// 辨識在後端跑（模型端點見 backend/lib/plateModel.js）。照片只用來辨識，不會存下來。
// 一天只能拍一次；結果有誤請找管理員更正。

let plateState = { served: false, ready: false, scanned: false };

async function loadPlateToday() {
    const box = document.getElementById('plateResult');
    if (!box) return;
    try {
        const data = await apiRequest('/plate/today', 'GET');
        if (!data.success) {
            setHtml(box, html`<p class="field-hint">${data.message || '載入失敗'}</p>`);
            return;
        }
        renderPlateTiers(data.tiers || []);
        renderPlateRecent(data.stats);
        renderPlateViewer(data);
        renderPlate(data.scan, data);
    } catch (error) {
        setHtml(box, html`<p class="field-hint">載入失敗</p>`);
    }
}

/** 幣數帶正負號（剩一半以上可以設成扣幣）。 */
function signedCoins(n) {
    const v = Number(n) || 0;
    return v < 0 ? `−${-v}` : `+${v}`;          // 0 照舊顯示 +0
}

/** 四級與各自的 ESG 幣，拍之前就看得到規則。 */
function renderPlateTiers(tiers) {
    const box = document.getElementById('plateTiers');
    if (!box || !tiers.length) return;
    setHtml(box, html.join(tiers.map((t) => html`
        <div class="tier tier-${t.level}">
            <span class="tier-label">${t.label}</span>
            <span class="tier-range">${t.minPct}–${t.maxPct}%</span>
            <span class="tier-reward ${t.reward < 0 ? 'minus' : ''}">${signedCoins(t.reward)}</span>
        </div>`)));
}

function renderPlateRecent(stats) {
    const el = document.getElementById('plateRecent');
    if (!el || !stats) return;
    el.textContent = stats.scannedDays
        ? `近 ${stats.days} 天拍了 ${stats.scannedDays} 天，光盤 ${stats.cleanDays} 天`
        : '';
}

/** 家長看的是孩子的結果：標題加上孩子名字、說明改寫、拍照鍵拿掉（只能看）。 */
function renderPlateViewer(data) {
    const parent = Boolean(currentUser && currentUser.role === 'parent');
    const who = document.getElementById('plateWho');
    const hint = document.getElementById('plateHint');
    const btn = document.getElementById('plateBtn');
    if (who) who.textContent = parent && data.forChild ? `・${data.forChild}` : '';
    if (btn) btn.classList.toggle('hidden', parent);
    if (hint && parent) {
        hint.textContent = '孩子吃完後拍自己的餐盤，系統判斷剩多少並發 ESG 幣。這裡只顯示結果；結果有誤請找管理員更正。';
    }
}

function renderPlate(scan, ctx) {
    const box = document.getElementById('plateResult');
    const btn = document.getElementById('plateBtn');
    if (!box) return;
    if (currentUser && currentUser.role === 'parent') {
        setHtml(box, scan ? plateFeedbackHtml(scan) : html`<p class="field-hint">${ctx.served ? '⏳ 孩子今天還沒拍餐盤' : '今天沒有供餐'}</p>`);
        return;
    }
    plateState = {
        served: Boolean(ctx.served),
        ready: Boolean(ctx.model && ctx.model.ready),
        scanned: Boolean(scan),
    };

    let blocked = '';
    if (scan) blocked = '今天已經拍過了。結果有誤請找管理員更正。';
    else if (!ctx.served) blocked = '今天沒有供餐，不需要拍餐盤。';
    else if (!plateState.ready) blocked = `⚠️ ${(ctx.model && ctx.model.note) || '餐盤辨識模型暫時無法使用'}，暫時不能拍。`;

    if (btn) {
        btn.disabled = Boolean(blocked);
        btn.textContent = scan ? '✅ 今天已拍' : '📷 拍餐盤';
    }

    if (!scan) {
        setHtml(box, html`<p class="field-hint">${blocked || '吃完後拍一張，看看今天剩多少。'}</p>`);
        return;
    }

    setHtml(box, plateFeedbackHtml(scan));
}

/** 餐盤結果的回饋框（學生與家長共用）。 */
function plateFeedbackHtml(scan) {
    const f = scan.feedback || {};
    return html`
        <div class="plate-feedback ${f.level || ''}">
            <p class="plate-title">${f.title || ''}
                ${scan.coinsAwarded ? html`<span class="plate-coins ${scan.coinsAwarded < 0 ? 'minus' : ''}">ESG ${signedCoins(scan.coinsAwarded)}</span>` : ''}</p>
            <p>${f.message || ''}</p>
            <p class="field-hint">剩約 ${scan.leftoverPct}%（${scan.label || ''}）
                ${scan.source === 'admin' ? '　管理員已更正' : ''}
                ${scan.stub ? html`　<strong>（開發用假結果，不是模型判斷的）</strong>` : ''}</p>
        </div>`;
}

function capturePlate(el) {
    if (!plateState.served || !plateState.ready || plateState.scanned) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.capture = 'environment';
    input.addEventListener('change', async () => {
        const file = input.files && input.files[0];
        if (!file) return;
        if (!confirm('一天只能拍一次，確定用這張照片嗎？')) return;
        el.disabled = true;
        el.textContent = '辨識中…';
        try {
            const image = await downscaleImage(file);
            const data = await apiRequest('/plate/scan', 'POST', { image });
            if (!data.success) {
                toast(data.message || '辨識失敗');
                await loadPlateToday();
                return;
            }
            renderPlate(data.scan, { served: true, model: data.model });
            await loadUserData();
            await Promise.all([loadPlateToday(), loadMyRank()]);
        } catch (error) {
            toast('辨識失敗：' + (error.message || '請稍後再試'));
            await loadPlateToday();
        }
    });
    input.click();
}

// ============================================================
// 跨班支援：資料新鮮度與條件式輪詢
// ============================================================
//
// 跨班資料的本質是「別班此刻還剩多少」，而別班是**陸續**記錄的——
// 本班 12:10 記錄完時別班可能還沒開始。因此一次性載入必然會過期，
// 使用者卻看不出手上這份是什麼時候的，容易誤判「大家都沒了」。
//
// 但也不該無條件輪詢：本班沒有任何一道菜缺貨時，別班剩多少與我無關，
// 後端根本不會去查（見 supportController 的門檻設計）。
// 所以只在**真的有缺貨**時才輪詢，並且分頁切走就停。

const SUPPORT_POLL_MS = 30000;        // 午餐時段 30 秒一次，足夠即時又不擾民
let supportPollTimer = null;
let supportState = { hasShortage: false, awaitingHelp: 0, generatedAt: 0, loading: false };

function startSupportPolling() {
    if (supportPollTimer || document.hidden) return;
    supportPollTimer = setInterval(() => {
        if (document.hidden) return;      // 保險：分頁隱藏時不打 API
        loadSupportDishes({ silent: true });
    }, SUPPORT_POLL_MS);
}

function stopSupportPolling() {
    if (!supportPollTimer) return;
    clearInterval(supportPollTimer);
    supportPollTimer = null;
}

/**
 * 決定要不要繼續輪詢。
 *
 * 兩種情況需要持續更新：
 *   · 本班有菜缺貨 → 在等別班記錄出現
 *   · 正在紀錄中   → 跨班資訊現在是紀錄畫面的一部分，別班隨時在變
 * 其餘情況不輪詢，避免沒人在看的時候一直打 API。
 */
function isRecordingNow() {
    return Boolean(recordSession) && recordSession.status !== 'done';
}

function syncSupportPolling() {
    const needed = currentUser && (supportState.hasShortage || isRecordingNow());
    if (needed) startSupportPolling();
    else stopSupportPolling();
}

// 分頁切回來時立刻補一次：使用者離開這段期間別班可能已經記錄了，
// 等下一次 30 秒週期才更新會讓他看到明顯過期的數字。
document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        stopSupportPolling();
    } else if (supportState.hasShortage && currentUser) {
        loadSupportDishes({ silent: true });
        startSupportPolling();
    }
});

/** 把「幾分鐘前」講成人話；資料新鮮度要一眼看得懂。 */
function freshnessText(ts) {
    if (!ts) return '';
    const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (sec < 45) return '剛剛更新';
    if (sec < 3600) return `${Math.round(sec / 60)} 分鐘前更新`;
    return `${Math.round(sec / 3600)} 小時前更新`;
}

// ============================================================
// 跨班菜品剩餘量（本班某道菜不足時才顯示其他班）
// ============================================================

/**
 * 載入本班各菜品剩餘量（缺貨的會附上其他班狀況）。
 * @param {{silent?:boolean}} opts silent = 輪詢觸發，不要顯示「載入中」閃爍
 */
async function loadSupportDishes(opts) {
    const box = document.getElementById('supportDishList');
    if (!box) return;
    const silent = Boolean(opts && opts.silent === true);
    if (supportState.loading) return;          // 避免輪詢與手動點擊疊在一起
    supportState.loading = true;
    if (!silent) box.setAttribute('aria-busy', 'true');
    try {
        const data = await apiRequest('/support/dishes', 'GET');
        if (!data.success) {
            setHtml(box, html`<p>${data.message || '載入失敗'}</p>`);
            supportState.hasShortage = false;
            syncSupportPolling();
            return;
        }

        supportState.generatedAt = data.generatedAt || Date.now();
        const summary = data.summary || {};
        supportState.hasShortage = Number(summary.shortages || 0) > 0;
        supportState.awaitingHelp = Number(summary.awaitingHelp || 0);

        if (!data.dishes.length) {
            setHtml(box, html`<p>${data.message || '今天還沒有紀錄'}</p>`);
            renderSupportMeta();
            syncSupportPolling();
            return;
        }

        setHtml(box, html.join(data.dishes.map((d) => html`
            <div class="dish-status ${d.shortage ? 'shortage' : ''}">
                <div class="dish-status-head">
                    <span>${d.dishName}</span>
                    <span>剩 ${d.remainingPct}%（${d.leftoverG}g）</span>
                </div>
                <div class="dish-bar"><div class="dish-bar-fill" data-bar-width="${Math.min(100, d.remainingPct)}"></div></div>
                ${renderCrossClass(d)}
            </div>
        `)));
        applyBarSizes(box);
        renderSupportMeta();
        syncSupportPolling();
    } catch (error) {
        setHtml(box, html`<p>載入失敗</p>`);
    } finally {
        supportState.loading = false;
        box.removeAttribute('aria-busy');
    }
}

/**
 * 一道菜的跨班狀況。支援卡片與紀錄面板共用這一段。
 *
 * 只有一個「空桶門檻」（管理員面板「設定」可調），後端已經照它篩好：
 *   本班這桶還高於門檻          → 不顯示別班
 *   本班低於門檻 + 別班高於門檻 → 去哪一班拿
 *   本班低於門檻 + 別班都不夠   → 明說沒有，並告知會自動更新，免得一直重按
 */
function renderCrossClass(d) {
    if (!d.shortage) return '';
    const others = d.otherClasses || [];
    if (!others.length) {
        return html`<p class="field-hint">本班這桶快空了，其他班目前也沒有剩夠多的——別班陸續記錄後會自動更新。</p>`;
    }
    return html`<p class="dish-help">🤝 去這些班拿：${html.join(others.map((o) => html`${classText(o)} ${o.leftoverG}g`), '、')}</p>`;
}

/** 在卡片上顯示資料截至時間與輪詢狀態。 */
function renderSupportMeta() {
    const meta = document.getElementById('supportMeta');
    if (!meta) return;
    const parts = [freshnessText(supportState.generatedAt)];
    if (supportState.hasShortage) {
        parts.push(supportState.awaitingHelp > 0
            ? '正在等其他班記錄，每 30 秒自動更新'
            : '每 30 秒自動更新');
    }
    meta.textContent = parts.filter(Boolean).join('　·　');
}

// ============================================================
// 家長：簽到與孩子午餐狀況
// ============================================================

async function loadChildStatus() {
    const box = document.getElementById('childStatus');
    if (!box) return;
    try {
        const data = await apiRequest('/parent/child-status', 'GET');
        if (!data.success) {
            setHtml(box, html`<p>${data.message || '無法載入孩子資料'}</p>`);
            return;
        }
        const c = data.child;
        const p = data.todayPlate;
        const state = p ? html`<span class="badge badge-${p.level}">${p.label}</span>　剩約 ${p.leftoverPct}%${(p.coinsAwarded > 0 ? `，得到 ESG +${p.coinsAwarded}` : p.coinsAwarded < 0 ? `，扣了 ESG ${-p.coinsAwarded}` : '')}` : html`<span class="status-pending">⏳ 孩子今天還沒拍餐盤</span>`;
        const s = data.stats || {};

        setHtml(box, html`
            <p><strong>${c.displayName}</strong>　${classText(c)} ${c.seatNo || ''} 號</p>
            <p>今天：${state}</p>
            <p>孩子目前 ESG 幣 ${c.coins.ESG}</p>
            <p class="field-hint">近 ${s.days || 7} 天拍了 ${s.scannedDays || 0} 天，光盤 ${s.cleanDays || 0} 天</p>
            ${data.classDishesToday.length ? html`<p class="field-hint">今天全班剩餘：${html.join(data.classDishesToday.map((d) => html`${d.dishName} ${d.remainingPct}%`), '、')}</p>` : ''}
        `);
        signInRewardNow = Number(data.signInReward) || 0;
        const btn = document.getElementById('parentSignInBtn');
        if (btn && data.signedInToday) {
            btn.disabled = true;
            btn.textContent = '今天已簽到 ✅';
        } else if (btn && !btn.disabled) {
            btn.textContent = signInLabel();
        }
    } catch (error) {
        setHtml(box, html`<p>無法載入孩子資料</p>`);
    }
}

/** 密碼欄位顯示/隱藏切換。 */
function togglePassword(el) {
    const input = document.getElementById(el.dataset.target);
    if (!input) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    el.textContent = show ? '🙈' : '👁';
    el.setAttribute('aria-label', show ? '隱藏密碼' : '顯示密碼');
}

// ============================================================
// 剩餘量變化、減碳量、光盤率：同年級各班的長條圖，點一根看折線
// ============================================================
//
// 三張圖都來自 GET /api/stats/grade：每班一根（期間內每天的值取平均），最後一根是年級平均。
// 點一根長條，下方換成那一班（或年級平均）每天的折線，再疊上年級平均的虛線當參考。
// 三個區塊各自記住期間（近 7／30 天）與選到哪一班；同一個期間的資料只抓一次。
// 管理員沒有固定的年級，剩餘量區塊多一個年級選單，三張圖一起切。

const STAT_SECTIONS = {
    leftover: { bars: 'leftoverBars', line: 'leftoverLine', name: '人均剩食', unit: ' g', digits: 1 },
    carbon: { bars: 'carbonBars', line: 'carbonLine', name: '人均減碳量', unit: ' g CO₂e', digits: 1 },
    clean: { bars: 'cleanBars', line: 'cleanLine', name: '光盤率', unit: '%', digits: 0, max: 100 },
};
const STAT_AVG = '__avg__';
const statState = {
    grade: null,
    sections: {
        leftover: { range: 'week', selected: null, data: null },
        carbon: { range: 'week', selected: null, data: null },
        clean: { range: 'week', selected: null, data: null },
    },
};
const statCache = new Map();

/** 登出、換人：選到的班、期間、年級都回到預設。 */
function resetStats() {
    statCache.clear();
    statState.grade = null;
    Object.values(statState.sections).forEach((s) => { s.range = 'week'; s.selected = null; s.data = null; });
    const wrap = document.getElementById('statGradeWrap');
    if (wrap) wrap.classList.add('hidden');
}

/** 同一個年級＋期間只打一次 API（三張圖共用）；失敗的不留在快取裡。 */
function gradeStats(range) {
    const key = `${statState.grade || ''}|${range}`;
    if (!statCache.has(key)) {
        const q = `/stats/grade?range=${range}` + (statState.grade ? `&grade=${encodeURIComponent(statState.grade)}` : '');
        statCache.set(key, apiRequest(q, 'GET').then(
            (d) => { if (!d.success) statCache.delete(key); return d; },
            (e) => { statCache.delete(key); throw e; }));
    }
    return statCache.get(key);
}

/** 登入與重新整理：清掉舊資料，三張圖一起重抓。 */
async function loadStats() {
    statCache.clear();
    await Promise.all(Object.keys(STAT_SECTIONS).map((s) => renderStatSection(s)));
}

const statFmt = (section, v) => (v === null || v === undefined ? '—'
    : `${STAT_SECTIONS[section].digits ? v : Math.round(v)}${STAT_SECTIONS[section].unit}`);
const statMd = (d) => d.slice(5).replace('-', '/');

async function renderStatSection(section) {
    const cfg = STAT_SECTIONS[section];
    const st = statState.sections[section];
    const bars = document.getElementById(cfg.bars);
    const line = document.getElementById(cfg.line);
    if (!bars) return;
    markStatRange(section, st.range);
    if (!st.data) setHtml(bars, html`<p>載入中...</p>`);
    let data;
    try {
        data = await gradeStats(st.range);
    } catch (error) {
        setHtml(bars, html`<p>載入失敗</p>`);
        return;
    }
    if (!data.success) {
        st.data = null;
        setHtml(bars, html`<p>${data.message || '載入失敗'}</p>`);
        if (line) line.textContent = '';
        if (section === 'leftover') renderTrendToday(null);
        return;
    }
    if (data.grades) fillStatGrades(data.grades, data.grade);
    if (!statState.grade && data.grade) statState.grade = data.grade;
    st.data = data;
    if (!data.classes.length) {
        setHtml(bars, html`<p>這個年級還沒有班級</p>`);
        if (line) line.textContent = '';
        if (section === 'leftover') renderTrendToday(null);
        return;
    }
    // 預設選自己的班；換了年級、原本選的班不在這個年級就回到預設
    const valid = st.selected === STAT_AVG || data.classes.some((c) => c.classId === st.selected);
    if (!valid) st.selected = data.myClassId || STAT_AVG;
    drawStatSection(section);
}

function drawStatSection(section) {
    renderStatBars(section);
    renderStatLine(section);
    if (section === 'leftover') renderSelectedToday();
}

/** 期間按鈕標出目前選的是哪一個。 */
function markStatRange(section, range) {
    document.querySelectorAll(`[data-action="setStatRange"][data-section="${section}"]`).forEach((b) => {
        const on = b.dataset.range === range;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', String(on));
    });
}

function fillStatGrades(grades, current) {
    const wrap = document.getElementById('statGradeWrap');
    const sel = document.getElementById('statGrade');
    if (!wrap || !sel) return;
    setHtml(sel, html.join(grades.map((g) => html`<option value="${g}" ${g === current ? 'selected' : ''}>${g} 年級</option>`)));
    wrap.classList.toggle('hidden', grades.length === 0);
}

function renderStatBars(section) {
    const cfg = STAT_SECTIONS[section];
    const st = statState.sections[section];
    const data = st.data;
    const box = document.getElementById(cfg.bars);
    if (!box || !data) return;
    const cols = data.classes.map((c) => ({ id: c.classId, label: c.shortLabel, full: c.classLabel, v: c[section].avg, mine: c.mine }))
        .concat([{ id: STAT_AVG, label: '平均', full: data.average.label, v: data.average[section].avg, avg: true }]);
    const max = cfg.max || Math.max(1, ...cols.map((c) => c.v || 0));
    const days = data.dates.length;
    setHtml(box, html`<div class="sbar-plot" role="group" aria-label="${`${data.gradeLabel || ''}各班近 ${days} 天的${cfg.name}，點一班看每天的變化`}">${html.join(cols.map((c) => {
            const h = c.v === null ? 0 : Math.max(3, Math.round((c.v / max) * 100));
            const on = st.selected === c.id;
            return html`<button type="button" class="sbar-col${c.avg ? ' avg' : ''}${c.mine ? ' mine' : ''}${on ? ' selected' : ''}"
                        data-action="selectStatClass" data-section="${section}" data-class="${c.id}"
                        aria-pressed="${on}" title="${`${c.full}：${statFmt(section, c.v)}（點一下看每天的變化）`}">
                        <span class="sbar-v">${c.v === null ? '—' : (cfg.digits ? c.v : Math.round(c.v)) + (section === 'clean' ? '%' : '')}</span>
                        <span class="sbar-track">${c.v === null ? html`<span class="sbar none" title="沒有資料"></span>` : html`<span class="sbar" data-bar-height="${h}"></span>`}</span>
                        <span class="sbar-x">${c.label}${c.mine ? html`<small>本班</small>` : ''}</span>
                    </button>`;
        }))}</div>`);
    applyBarSizes(box);
}

/** 長條的刻度上限：取 1、2、5 的倍數，切 4 格。 */
function statNiceMax(values) {
    const m = Math.max(0, ...values.filter((v) => v !== null));
    if (m <= 0) return 4;
    const raw = (m * 1.05) / 4;
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 5, 10].map((k) => k * p).find((s) => s >= raw);
    return step * 4;
}

function renderStatLine(section) {
    const cfg = STAT_SECTIONS[section];
    const st = statState.sections[section];
    const data = st.data;
    const box = document.getElementById(cfg.line);
    if (!box || !data) return;
    const isAvg = st.selected === STAT_AVG;
    const row = isAvg ? null : data.classes.find((c) => c.classId === st.selected);
    const avg = data.average[section];
    const avgLabel = data.average.label;
    const fmt = (v) => statFmt(section, v);

    const series = [];
    if (row) {
        series.push({
            cls: 'class', label: row.classLabel, values: row[section].daily,
            tip: (i, v) => {
                const d = section === 'clean' ? row.clean.detail[i] : null;
                return `${statMd(data.dates[i])} ${row.classLabel} ${fmt(v)}`
                    + (d ? `（光盤 ${d.clean}／${row.size} 人，拍了 ${d.scanned} 人）` : '');
            },
        });
    }
    series.push({
        cls: 'avg', label: avgLabel, values: avg.daily,
        tip: (i, v) => `${statMd(data.dates[i])} ${avgLabel} ${fmt(v)}`
            + (section === 'clean' ? `（${avg.classes[i]} 班有資料）` : ''),
    });

    const who = row ? row.classLabel : avgLabel;
    const title = `${who}・近 ${data.dates.length} 天每天的${cfg.name}`;
    if (series.every((s) => s.values.every((v) => v === null))) {
        setHtml(box, html`<p class="stat-line-title">${title}</p><p class="field-hint">這段期間還沒有資料</p>`);
        return;
    }
    const max = cfg.max || statNiceMax(series.flatMap((s) => s.values));
    setHtml(box, html`<p class="stat-line-title">${title}</p><div class="cr-legend">${html.join(series.map((s) => html`<span class="cr-key ${s.cls}">${s.label}</span>`))}</div><div class="cr-wrap">${statLineSvg(statWidth(section), data.dates, series, max, cfg, title)}</div>`);
}

/**
 * 折線要畫多寬：量同一個區塊裡長條圖的寬度。折線區第一次畫之前是空的（不佔位、量不到），
 * 用它量會退回預設寬度，再被 .food-chart svg 拉滿整列，字就跟著放大。
 */
function statWidth(section) {
    const cfg = STAT_SECTIONS[section];
    const line = document.getElementById(cfg.line);
    const bars = document.getElementById(cfg.bars);
    return (line && line.clientWidth) || (bars && bars.clientWidth) || 640;
}

/**
 * 折線圖（SVG）。依容器實際寬度畫（1 單位＝1px），手機上字不會跟著縮小。
 * 沒資料的日子是 null：線在那裡斷開，不畫成 0。
 */
function statLineSvg(width, dates, series, max, cfg, label) {
    const W = Math.max(280, Math.round(width - 8));
    const H = 220, L = 52, R = 26, T = 26, B = 30;     // 上面留給單位（g CO₂e 比較長）；高度不超過手機版的 220px 上限
    const n = dates.length;
    const x = (i) => L + (n === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (n - 1));
    const y = (v) => T + ((max - v) * (H - T - B)) / max;
    const f = (v) => Math.round(v * 10) / 10;
    const tick = (v) => `${Number(v.toFixed(2))}${cfg.unit === '%' ? '%' : ''}`;

    const grid = html.join([0, 1, 2, 3, 4].map((k) => (max * k) / 4).map((v) => html`
        <line class="cr-grid" x1="${L}" x2="${W - R}" y1="${f(y(v))}" y2="${f(y(v))}"></line>
        <text class="cr-ylab" x="${L - 6}" y="${f(y(v) + 4)}" text-anchor="end">${tick(v)}</text>`));
    // 日期標籤從今天往回每隔 step 天標一個，至少隔 44px，30 天的圖不會擠成一團
    const step = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((W - L - R) / 44))));
    const xlab = html.join(dates.map((d, i) => ((n - 1 - i) % step === 0 ? html`<text class="cr-xlab" x="${f(x(i))}" y="${H - 9}" text-anchor="middle">${statMd(d)}</text>` : '')));
    const unitLab = html`<text class="cr-ylab" x="4" y="12">${cfg.unit.trim()}</text>`;

    const draw = (s) => {
        const segs = [];
        let cur = [];
        s.values.forEach((v, i) => {
            if (v === null) { if (cur.length) segs.push(cur); cur = []; return; }
            cur.push([f(x(i)), f(y(v))]);
        });
        if (cur.length) segs.push(cur);
        const lines = html.join(segs.filter((sg) => sg.length > 1)
            .map((sg) => html`<polyline class="cr-line ${s.cls}" points="${html.join(sg.map((q) => q.join(',')), ' ')}"></polyline>`));
        const dots = html.join(s.values.map((v, i) => (v === null ? '' : html`
            <circle class="cr-dot ${s.cls}" cx="${f(x(i))}" cy="${f(y(v))}" r="${s.cls === 'class' ? 4 : 3.5}">
                <title>${s.tip(i, v)}</title></circle>`)));
        return html`${lines}${dots}`;
    };
    // 7 天的圖在第一條線（選到的班）的點上標數字；30 天太密就只靠滑過看。
    // 平均線的點剛好在正上方附近時，數字改放到點的下面，才不會疊在一起
    const first = series[0];
    const other = series[1];
    const labelY = (v, i) => {
        const yy = y(v);
        const o = other && other.values[i] !== null ? y(other.values[i]) : null;
        const crowded = o !== null && o < yy && yy - o < 20;
        return crowded ? Math.min(H - B - 4, yy + 17) : Math.max(T + 10, yy - 9);
    };
    const values = n <= 10 ? html.join(first.values.map((v, i) => (v === null ? '' : html`
        <text class="cr-val ${first.cls}" x="${f(x(i))}" y="${f(labelY(v, i))}" text-anchor="middle">${cfg.digits ? v : Math.round(v)}</text>`))) : '';

    return html`<svg class="cr-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${label}">
            ${grid}${xlab}${unitLab}
            ${html.join(series.slice().reverse().map(draw))}
            ${values}
        </svg>`;
}

/** 剩餘量區塊的「今日剩餘量」框跟著選到的班（或年級平均）。 */
function renderSelectedToday() {
    const st = statState.sections.leftover;
    const data = st.data;
    if (!data) return renderTrendToday(null);
    if (st.selected === STAT_AVG) return renderTrendToday(data.average.today, data.average.label, true);
    const row = data.classes.find((c) => c.classId === st.selected);
    return renderTrendToday(row ? row.today : null, row ? row.classLabel : '', false);
}

/**
 * 今日剩餘量框：今日人均剩食克數，右邊是跟上一次（通常是昨天）比的增減百分比。
 * 比較少（或持平）→ 綠框、綠字；比較多 → 紅框、紅字；沒得比 → 不上色。
 * 人均只算已經按下「完成紀錄」的班，量到一半的數字不拿來比。
 */
function renderTrendToday(t, label, isAverage) {
    const box = document.getElementById('trendToday');
    if (!box) return;
    box.className = 'trend-today';
    if (!t) { box.textContent = ''; return; }
    const head = html`<div class="tt-head">今日剩餘量・${label}</div>`;

    if (t.perCapitaG === null) {
        setHtml(box, html`${head}<p class="tt-empty">${t.status === 'measuring' ? '還在稱重，午餐長按下「完成紀錄」後就會算出今天的人均' : '今天還沒有稱重紀錄'}</p>`);
        return;
    }

    const c = t.compare;
    let tone = '';
    let chip = '';
    let versus = '前面沒有可以比較的紀錄';
    if (c) {
        const when = c.isYesterday ? '昨日' : statMd(c.date);
        versus = `較${when}（人均 ${c.perCapitaG} g）`;
        if (c.changePct === null) {
            tone = 'bad';                               // 上次 0 g、今天有剩：一定是變多，只是算不出百分比
            chip = html`<span class="tt-change up">增加</span>`;
        } else {
            tone = c.changePct > 0 ? 'bad' : 'good';
            const sign = c.changePct > 0 ? '+' : c.changePct < 0 ? '−' : '±';
            chip = html`<span class="tt-change ${c.changePct > 0 ? 'up' : 'down'}">${sign}${Math.abs(c.changePct)}%</span>`;
        }
    }
    if (tone) box.classList.add(tone);

    const scale = isAverage
        ? `已完成 ${t.classesDone} 班${t.classesMeasuring ? `，還有 ${t.classesMeasuring} 班在量` : ''}`
        : `全班共 ${Math.round(t.leftoverG)} g、${t.servings} 份`;
    setHtml(box, html`${head}
        <div class="tt-main">
            <span class="tt-label">人均</span>
            <span class="tt-value">${t.perCapitaG}<small> g</small></span>
            ${chip}
        </div>
        <p class="tt-sub">${versus}　·　${scale}</p>`);
}

function setStatRange(el) {
    const section = el.dataset.section;
    if (!STAT_SECTIONS[section]) return;
    statState.sections[section].range = el.dataset.range === 'month' ? 'month' : 'week';
    return renderStatSection(section);
}

function selectStatClass(el) {
    const section = el.dataset.section;
    const st = statState.sections[section];
    if (!st || !st.data) return;
    st.selected = el.dataset.class;
    drawStatSection(section);
}

/** 管理員換年級：三張圖一起換，選到的班回到預設。 */
function setStatGrade(el) {
    if (!el.value || el.value === statState.grade) return;
    statState.grade = el.value;
    Object.values(statState.sections).forEach((s) => { s.selected = null; });
    return loadStats();
}

// 轉向或拉寬視窗：折線照新的寬度重畫（字維持 1:1，不跟著縮放）
let statResizeTimer = null;
window.addEventListener('resize', () => {
    clearTimeout(statResizeTimer);
    statResizeTimer = setTimeout(() => {
        Object.keys(STAT_SECTIONS).forEach((s) => { if (statState.sections[s].data) renderStatLine(s); });
    }, 200);
});


// ============================================================
// 技術員：稱重模組（ESP32）佈建與維護
// ============================================================

let techBuckets = [];

async function loadDevices() {
    const box = document.getElementById('techDeviceList');
    if (!box) return;
    setHtml(box, html`<p>載入中...</p>`);
    try {
        const [list, health] = await Promise.all([
            apiRequest('/tech/devices', 'GET'),
            apiRequest('/tech/health', 'GET')
        ]);
        if (!list.success) { setHtml(box, html`<p>${list.message || '載入失敗'}</p>`); return; }
        techBuckets = list.buckets || [];
        renderFleetHealth(list.summary, health);

        if (!list.devices.length) {
            setHtml(box, html`<p>還沒有任何模組，先用上面的「註冊新模組」建立。</p>`);
            return;
        }
        setHtml(box, html.join(list.devices.map(renderDeviceCard)));
    } catch (error) {
        setHtml(box, html`<p>載入失敗</p>`);
    }
}

function renderFleetHealth(summary, health) {
    const box = document.getElementById('techHealth');
    if (!box || !summary) return;
    const attention = (health && health.attention) || [];
    setHtml(box, html`
        <p><strong>共 ${summary.total} 台</strong>　上線 ${summary.online}　離線 ${summary.offline}
           　未綁定 ${summary.unprovisioned}　停用 ${summary.disabled}</p>
        <p>近 24 小時讀數 ${health ? health.readingsLast24h : '-'} 筆
           ${summary.lowBattery ? `　⚠️ 低電量 ${summary.lowBattery} 台` : ''}
           ${summary.withAuthFailures ? `　⚠️ 憑證失敗 ${summary.withAuthFailures} 台` : ''}</p>
        ${attention.length ? html`<p class="dish-help">需要處理：${html.join(attention.map((a) =>
            html`${a.deviceId}（${a.reasons.join('、')}）`), '　')}</p>` : ''}
    `);
}

function renderDeviceCard(d) {
    // 裝置自己回報的欄位（韌體、MAC、原因）與編號、標籤都可能被動過手腳：全部當文字
    const id = d.deviceId;
    const state = d.status === 'disabled' ? '⛔ 已停用'
        : d.online ? '🟢 上線'
        : d.lastSeenAt ? '🔴 離線' : '⚪ 從未連線';
    const bucketOptions = html.join(techBuckets.map((b) =>
        html`<option value="${b.id}" ${d.bucketId === b.id ? 'selected' : ''}>${b.label}</option>`));

    return html`
        <div class="admin-row device-card ${d.provisioned ? '' : 'inactive'}">
            <div class="admin-row-main">
                <strong>${id}</strong> ${state}
                <span class="field-hint">
                    ${d.provisioned ? html`${classText(d) || d.classId} · ${d.bucketLabel}` : '⚠️ 尚未綁定班級／桶別'}
                    　扣重 ${d.tareG}g　係數 ${Math.round(d.calibrationFactor * 100) / 100}
                    ${d.batteryPct != null ? `　電量 ${d.batteryPct}%` : ''}
                    ${d.rssi != null ? `　訊號 ${d.rssi}dBm` : ''}
                    ${d.firmware ? html`　韌體 ${d.firmware}` : ''}
                </span>
                <span class="field-hint">
                    ${d.lastSeenAt ? `最後上線 ${new Date(d.lastSeenAt).toLocaleString('zh-TW')}` : '尚未上線'}
                    　設定版本 v${d.configVersion}
                    ${d.authFailures ? `　⚠️ 憑證失敗 ${d.authFailures} 次` : ''}
                </span>
            </div>
            <div class="admin-row-actions device-actions">
                <input type="text" class="inline-input" placeholder="班級ID" value="${d.classId || ''}"
                       data-role="dev-class" data-device-id="${id}">
                <select class="inline-input" data-role="dev-bucket" data-device-id="${id}">
                    <option value="">未指定桶別</option>${bucketOptions}
                </select>
                <button data-action="bindDevice" data-device-id="${id}" class="check-btn">綁定</button>
                <input type="number" class="inline-input" placeholder="盆重 g" data-role="dev-tare" data-device-id="${id}">
                <button data-action="setTareManual" data-device-id="${id}" class="check-btn">設扣重</button>
                <button data-action="setTareLatest" data-device-id="${id}" class="check-btn">空盆歸零</button>
                <button data-action="showReadings" data-device-id="${id}" class="check-btn">最近讀數</button>
                <button data-action="deleteDeviceRow" data-device-id="${d.deviceId}"
                        class="danger-btn">刪除</button>
            </div>
            <div class="device-readings hidden" id="readings-${id}"></div>
        </div>
    `;
}

const devInput = (role, deviceId) =>
    document.querySelector(`[data-role="${role}"][data-device-id="${deviceId}"]`);

async function registerDevices() {
    const result = document.getElementById('techRegisterResult');
    const count = Number(document.getElementById('techRegisterCount').value) || 1;
    const prefix = (document.getElementById('techRegisterPrefix').value || 'esp32').trim();
    try {
        const data = await apiRequest('/tech/devices', 'POST', { count, prefix });
        if (!data.success) {
            result.className = 'verify-result error';
            result.textContent = '⚠️ ' + (data.message || '註冊失敗');
            return;
        }
        result.className = 'verify-result ok';
        // token 只會出現這一次，直接列出來讓技術員複製到燒錄工具
        setHtml(result, html`✅ ${data.message}　<strong>${data.warning}</strong><br>${html.join(data.devices.map((x) => html`<code>${x.deviceId}</code> → <code>${x.token}</code>`), html`<br>`)}`);
        await loadDevices();
    } catch (error) {
        result.className = 'verify-result error';
        result.textContent = '註冊失敗：' + (error.message || '請稍後再試');
    }
}

async function bindDevice(el) {
    const deviceId = el.dataset.deviceId;
    const classId = (devInput('dev-class', deviceId) || {}).value || '';
    const bucketId = (devInput('dev-bucket', deviceId) || {}).value || '';
    try {
        const data = await apiRequest(`/tech/devices/${deviceId}`, 'PATCH', {
            classId: classId.trim(),
            bucketId
        });
        toast((data.success ? '✅ ' : '⚠️ ') + (data.message || ''));
        if (data.success) await loadDevices();
    } catch (error) {
        toast('綁定失敗：' + (error.message || '請稍後再試'));
    }
}

async function setTareManual(el) {
    const deviceId = el.dataset.deviceId;
    const input = devInput('dev-tare', deviceId);
    const tareG = Number(input && input.value);
    if (!Number.isFinite(tareG) || tareG < 0) { toast('請先填入盆重（公克）'); return; }
    await submitTare(deviceId, { mode: 'manual', tareG });
}

async function setTareLatest(el) {
    if (!confirm('請確認秤上放的是「空盆」，系統會把目前讀數設為盆體扣重。')) return;
    await submitTare(el.dataset.deviceId, { mode: 'latest' });
}

async function submitTare(deviceId, payload) {
    try {
        const data = await apiRequest(`/tech/devices/${deviceId}/tare`, 'POST', payload);
        toast((data.success ? '✅ ' : '⚠️ ') + (data.message || ''));
        if (data.success) await loadDevices();
    } catch (error) {
        toast('設定扣重失敗：' + (error.message || '請稍後再試'));
    }
}

async function showReadings(el) {
    const deviceId = el.dataset.deviceId;
    const box = document.getElementById(`readings-${deviceId}`);
    if (!box) return;
    if (!box.classList.contains('hidden')) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    setHtml(box, html`<p>載入中...</p>`);
    try {
        const data = await apiRequest(`/tech/devices/${deviceId}/readings?limit=10`, 'GET');
        if (!data.success || !data.readings.length) {
            setHtml(box, html`<p class="field-hint">這台還沒有讀數</p>`);
            return;
        }
        setHtml(box, html`<div class="table-scroll"><table class="reading-table"><tr><th>時間</th><th>原始值</th><th>毛重</th><th>淨重</th></tr>${html.join(data.readings.map((r) => html`
                <tr class="${r.outOfRange ? 'out-of-range' : ''}">
                    <td>${r.receivedAt ? new Date(r.receivedAt).toLocaleTimeString('zh-TW') : '-'}</td>
                    <td>${r.raw ?? '-'}</td>
                    <td>${r.grossG}g</td>
                    <td>${r.netG}g${r.stable === false ? '（不穩）' : ''}</td>
                </tr>`))}</table></div>`);
    } catch (error) {
        setHtml(box, html`<p>載入失敗</p>`);
    }
}

// data-action 對應的處理函數
const ACTION_HANDLERS = {
    switchTab: (el) => switchTab(el.dataset.arg),
    handleLogin,
    handleRegister,
    handleLogout,
    startApp,
    refreshNow: () => refreshAll(),
    verifyStudentBinding,
    parentSignIn,
    buyItem,
    submitSurvey,
    skipIntro,
    scrollToSection: (el) => scrollToSection(el.dataset.arg),
    openLottery,
    closeLottery,
    spinLottery,
    // 老師：本班餐盤結果（唯讀）
    loadClassPlates: () => loadClassPlates(),
    // 午餐長：全班剩食紀錄
    startRecord,
    finalizeRecord,
    // 學生：拍餐盤
    capturePlate: (el) => capturePlate(el),
    // 跨班菜品（包一層：data-action 會把按鈕元素當第一個參數傳進來，
    //           會被誤當成 opts，導致 silent 判斷讀到 HTMLElement）
    loadSupportDishes: () => loadSupportDishes(),
    togglePassword: (el) => togglePassword(el),
    // 技術員：稱重模組
    loadDevices,
    registerDevices,
    bindDevice: (el) => bindDevice(el),
    setTareManual: (el) => setTareManual(el),
    setTareLatest: (el) => setTareLatest(el),
    showReadings: (el) => showReadings(el),
    // 剩餘量、減碳量、光盤率的長條圖
    setStatRange: (el) => setStatRange(el),
    selectStatClass: (el) => selectStatClass(el),
    setStatGrade: (el) => setStatGrade(el),
    dismissAnnouncement: () => dismissAnnouncement(),
    openNotices: () => openNotices(),
    closeNotices: () => closeNotices(),
    submitReport: () => submitReport(),
    saveLotteryState: () => saveLotteryState(),
    // 個人英雄榜、班際排行
    loadHeroBoard: () => loadHeroBoard(),
    loadClassBoard: () => loadClassBoard(),
    // 管理員：從 Google 試算表同步名冊
    syncStudents: () => syncStudents(),
    syncStudentsDryRun: () => syncStudentsDryRun(),
    saveShopState: () => saveShopState(),
    deleteDeviceRow: (el) => deleteDeviceRow(el),
    loadWeighQueue: () => loadWeighQueue(),
    weighDish: (el) => weighDish(el),
    weighEmptied: (el) => weighEmptied(el),
    loadBucketTare: () => loadBucketTare(),
    measureTare: (el) => measureTare(el),
    saveTare: (el) => saveTare(el),
    syncMenus: () => syncMenus(),
    syncMenusDryRun: () => syncMenusDryRun(),
    // 管理員：可調參數
    loadCoinRules: () => loadCoinRules(),
    saveCoinRules: () => saveCoinRules(),
    resetCoinRules: () => resetCoinRules(),
    // 管理員的班級、帳號、資料檢查在 admin.js 補進來
};

// 使用事件委派，一次綁定處理所有 data-action 元素
document.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (!target) return;

    const handler = ACTION_HANDLERS[target.dataset.action];
    if (!handler) {
        console.warn('未知的 data-action:', target.dataset.action);
        return;
    }

    Promise.resolve(handler(target)).catch((error) => {
        console.error(`執行 ${target.dataset.action} 失敗:`, error);
    });
});

// 兩個必填的長文字欄位即時顯示字數：使用者要看得到自己離門檻多遠，
// 而不是按下送出才被退回。
document.addEventListener('input', (event) => {
    const COUNTERS = {
        parentComment: 'parentCommentCount',
        surveyReason: 'surveyReasonCount',
        reportBody: 'reportCount',
    };
    const counterId = COUNTERS[event.target && event.target.id];
    if (!counterId) return;
    const el = document.getElementById(counterId);
    // 用與送出時相同的正規化，否則使用者看到的字數會跟實際送出的不一樣
    if (el) el.textContent = String(event.target.value.replace(/\s+/g, ' ').trim().length);
});

document.addEventListener('change', (event) => {
    // 下拉選單上的 data-action 必須走 change 而不是 click：
    // 點開選單就會觸發 click，那時值還沒改，拿到的是改之前的選項。
    const sel = event.target && event.target.closest
        ? event.target.closest('select[data-action]')
        : null;
    const changeEl = event.target && event.target.closest ? event.target.closest('[data-change]') : null;
    if (changeEl) runAction(changeEl.dataset.change, changeEl);
    if (sel) {
        const handler = ACTION_HANDLERS[sel.dataset.action];
        if (handler) {
            Promise.resolve(handler(sel)).catch((error) => {
                console.error(`執行 ${sel.dataset.action} 失敗:`, error);
            });
        }
    }

});

/** 用名稱執行一個 ACTION_HANDLERS 裡的動作（給 data-change / data-input / data-enter 共用）。 */
function runAction(name, el) {
    const handler = ACTION_HANDLERS[name];
    if (!handler) return;
    Promise.resolve(handler(el)).catch((error) => console.error(`執行 ${name} 失敗:`, error));
}

// 輸入時即時動作（例如班級清單篩選）
document.addEventListener('input', (event) => {
    const el = event.target && event.target.closest ? event.target.closest('[data-input]') : null;
    if (el) runAction(el.dataset.input, el);
});

// 在搜尋框按 Enter 等於按搜尋
document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    const el = event.target && event.target.closest ? event.target.closest('[data-enter]') : null;
    if (!el) return;
    event.preventDefault();
    runAction(el.dataset.enter, el);
});

// 若已跳過開場影片，直接隱藏（連 iframe 都不要留，省掉一次 YouTube 載入）
try {
    if (localStorage.getItem('lunchIntroSkipped') === 'true') closeIntro();
} catch (error) {
    console.warn('讀不到開場影片的設定，照常播放:', error.message);
}

// 頁面載入時嘗試恢復登入狀態
restoreSession();