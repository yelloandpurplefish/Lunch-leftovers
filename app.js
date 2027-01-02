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
  // 【暫停】首次登入強制改密碼（使用者指定，2026-12-27）。要恢復：拿掉這裡和 loadUserData、apiRequest 的【暫停】註解，
  // 後端 middleware/auth.js、controllers/authController.js 也要一起恢復。
  // // 還在用學校發的密碼：先換密碼，其他 API 後端也會擋
  // if (currentUser.mustChangePassword) {
  //   showChangePasswordForm();
  //   return;
  // }
  showLoggedInState();
  await refreshAll({ quiet: true });
  startLiveRefresh();
  // 有還沒看過的公告就全螢幕跳出來（開場影片還在播的話，等影片收起來再跳）
  maybeShowNoticePopup();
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
      if (viewTags(currentUser).includes('lunch_leader')) tasks.push(loadWeighQueue());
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
  if (typeof resetAdminState === 'function') resetAdminState();
  currentUser = null;
  idToken = null;
  esgCoin = 0;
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
    const ids = ['plateResult', 'plateRecent', 'plateTiers', 'platePhoto', 'classPlateList', 'classPlateSummary',
        'childStatus', 'weighQueue', 'lotteryStatus', 'lotteryResult', 'lotteryPrizeList', 'lotteryWheel',
        'myDonations', 'donateResult', 'donateConfirm',
        'heroBoardList', 'heroMine', 'classBoardList', 'classMine', 'trendToday', 'carbonToday', 'carbonTree', 'leftoverBars', 'leftoverLine',
        'carbonBars', 'carbonLine', 'cleanBars', 'cleanLine', 'plateCleanYday', 'shopList', 'menuToday', 'intakePanel',
        'surveyDisplay', 'parentSignInResult', 'techDeviceList', 'techHealth', 'lastRefreshed',
        'parentMsgList', 'parentHistoryList', 'leaderServingSheet', 'teacherServingSheet'];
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
    hideNoticePopup();
    dismissAboutPrompt();
    closeBmiTable();
    lastIntake = null;
    closeParentHistory();
    closePhotoConsent();
    plateState = { ...PLATE_STATE_EMPTY };
    const parentMsg = document.getElementById('parentMsgCard');
    if (parentMsg) parentMsg.classList.add('hidden');
    ['noticePopupList', 'noticePopupCount'].forEach((id) => { const el = document.getElementById(id); if (el) el.textContent = ''; });
    ['trendToday', 'carbonToday'].forEach((id) => { const el = document.getElementById(id); if (el) el.className = 'trend-today'; });
    resetLotteryState();
    weighState = null;
    surveyDoneOn = null;
    donationDraft = null;
    ['donateItem', 'donateDesc'].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
    const qty = document.getElementById('donateQty');
    if (qty) qty.value = '1';
    const form = document.getElementById('donateForm');
    if (form) form.classList.remove('hidden');
    const confirmBox = document.getElementById('donateConfirm');
    if (confirmBox) confirmBox.classList.add('hidden');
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
        studentBinding: data.userData.studentBinding || null,
        account: data.userData.account || null,
        // 【暫停】首次登入強制改密碼：一律當作不用換（原本是 Boolean(data.userData.mustChangePassword)）。
        // 這個旗標也控制區塊與底部導覽要不要收起來（applyRoleView），所以這裡要是 false。
        mustChangePassword: false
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
  // 從「設定新密碼」回來（登出）時，換回登入／註冊兩個分頁
  const tabs = document.getElementById('authTabs');
  if (tabs) tabs.classList.remove('hidden');
  const change = document.getElementById('changePasswordForm');
  if (change && !change.classList.contains('hidden')) {
    change.classList.add('hidden');
    switchTab('login');
  }
  const err = document.getElementById('loginError');
  if (err) err.textContent = message || '';
  window.scrollTo({ top: 0, behavior: 'auto' });
}

/** 第一次登入（或被管理員重設後）：只顯示「設定新密碼」，換好才進 App。 */
function showChangePasswordForm(message) {
  stopLiveRefresh();
  applyRoleView();        // mustChangePassword 時所有區塊與底部導覽都收起來
  const auth = document.getElementById('authSection');
  if (auth) auth.classList.remove('hidden');
  const chip = document.getElementById('userChip');
  if (chip) chip.classList.add('hidden');
  ['authTabs', 'loginForm', 'registerForm'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
  });
  const form = document.getElementById('changePasswordForm');
  if (form) form.classList.remove('hidden');
  const who = document.getElementById('changePasswordWho');
  if (who) who.textContent = currentUser && currentUser.account ? `帳號 ${currentUser.account}：` : '';
  const err = document.getElementById('changePasswordError');
  if (err) err.textContent = message || '';
  // 登入用的學校密碼不留在畫面上
  const loginPw = document.getElementById('loginPassword');
  if (loginPw) loginPw.value = '';
  window.scrollTo({ top: 0, behavior: 'auto' });
  const first = document.getElementById('newPassword');
  if (first) first.focus();
}

/** 送出新密碼。成功後後端換發一張新的登入（舊的在所有裝置上失效），直接進 App。 */
async function submitNewPassword() {
  const pwEl = document.getElementById('newPassword');
  const confirmEl = document.getElementById('newPasswordConfirm');
  const errorElement = document.getElementById('changePasswordError');
  const btn = document.getElementById('submitNewPasswordBtn');
  const password = pwEl ? pwEl.value : '';
  const confirmPassword = confirmEl ? confirmEl.value : '';

  if (!password || !confirmPassword) { errorElement.textContent = '請輸入兩次新密碼'; return; }
  if (password.length < 8) { errorElement.textContent = '新密碼至少需要 8 個字元'; return; }
  if (password !== confirmPassword) { errorElement.textContent = '兩次輸入的密碼不一樣'; return; }

  btn.disabled = true;
  btn.textContent = '設定中...';
  errorElement.textContent = '';
  try {
    const data = await apiRequest('/auth/change-password', 'POST', { newPassword: password });
    if (!idToken) return;              // 登入已失效：apiRequest 已經帶回登入畫面
    if (!data.success) { errorElement.textContent = data.message || '設定失敗'; return; }
    pwEl.value = '';
    confirmEl.value = '';
    idToken = data.token;
    try { localStorage.setItem('token', idToken); } catch (error) { /* 無痕模式寫不進去也沒關係 */ }
    document.getElementById('changePasswordForm').classList.add('hidden');
    ['authTabs', 'loginForm'].forEach((id) => document.getElementById(id).classList.remove('hidden'));
    toast(data.message || '新密碼設定好了', true);
    await enterApp();
  } catch (error) {
    console.error('設定新密碼失敗:', error);
    errorElement.textContent = '設定失敗，請稍後再試';
  } finally {
    btn.disabled = false;
    btn.textContent = '設定新密碼';
  }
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
  renderLotteryStatus();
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

    // 每道菜建議打多少：主食 2 飯匙、其他幾匙、湯一碗；兩道副菜依體位增減半匙（見 backend/lib/serving.js）
    const serving = (d) => {
        const s = d.serving;
        if (!s) return html`<span class="menu-serving none">—</span>`;
        const cls = s.change || '';
        return html`<span class="menu-serving ${cls}" title="${s.change ? `一般 ${s.standardText}，${s.changeText}` : `一般份量 ${s.standardText}`}">${s.text}${s.change ? html`<small>一般 ${s.standardText}</small>` : ''}</span>`;
    };
    setHtml(box, html`<ul class="menu-list">${html.join((data.dishes || []).map((d) => html`
            <li>
                <span class="menu-slot">${d.label}</span>
                <span class="menu-dish">${SLOT_ICON[d.slot] || '🍽️'} ${d.name}</span>
                ${serving(d)}
            </li>`))}</ul>${servingHint(data)}${(data.note ? html`<p class="field-hint">${data.note}</p>` : '')}`);
}

/** 菜單下方的說明：份量怎麼定的、這個人的副菜要多打還是少打。 */
function servingHint(data) {
    const plan = data.serving || {};
    const intake = data.intake || {};
    const dishes = (data.dishes || []).filter((d) => d.serving);
    if (!dishes.length) return '';
    const rule = html`主食每人 2 飯匙（約 ${plan.stapleG || 130} 公克）；主菜、副菜、蔬菜各 1 匙（一匙約 ${plan.scoopG || 150} 公克）；湯 1 碗（約 ${plan.bowlG || 150} 公克）。`;
    const who = intake.forName ? html` ${intake.forName} 的` : '你的';
    const changed = dishes.filter((d) => d.serving.change);
    if (!intake.category) return html`<p class="field-hint menu-serving-hint">${rule}</p>`;
    if (!changed.length) {
        return html`<p class="field-hint menu-serving-hint">依${who}體位（${intake.category}），照一般份量打。${rule}</p>`;
    }
    const more = changed[0].serving.change === 'more';
    return html`<p class="field-hint menu-serving-hint">依${who}體位（${intake.category}），<strong>${html.join(changed.map((d) => d.label), '、')}各${more ? '多' : '少'}打半匙</strong>，其他照一般份量。${rule}</p>`;
}

/** 體位 → 顏色語意。過輕與過重都是「要注意」，不分好壞。 */
const INTAKE_CLASS = { 過輕: 'low', 正常: 'ok', 過重: 'high' };

/** BMI 公式與「12 歲標準表」的連結：每種身分的建議攝取下面都有。 */
const bmiFormula = html`<p class="bmi-formula"><strong>BMI 公式</strong><span>BMI ＝ 體重（公斤）÷ 身高（公尺）<sup>2</sup></span></p>`;
const bmiTableLink = html`<button type="button" class="bmi-table-link" data-action="openBmiTable">📋 看 12 歲 BMI 標準表</button>`;

/** 最近一次的建議攝取（後端給的），開標準表時用。 */
let lastIntake = null;

function renderIntake(intake) {
    const box = document.getElementById('intakePanel');
    if (!box) return;
    lastIntake = intake;

    // 沒有個人體位時仍顯示基準值，但要說清楚這不是個人化的建議
    if (!intake.category || intake.kcal == null) {
        const why = {
            no_data: '還沒有身高體重資料，請老師或管理員同步名冊',
            no_binding: '這個家長帳號還沒綁定學生',
            not_applicable: '這個身份沒有個人建議值',
        }[intake.source] || '還沒有體位資料';

        setHtml(box, html`${(intake.normalKcal != null ? html`<p class="intake-kcal"><span class="intake-n">${intake.normalKcal}</span>
                 <span class="intake-unit">kcal</span></p>
               <p class="intake-cat">全校基準</p>` : '')}<p class="field-hint">${why}</p>${bmiFormula}${bmiTableLink}`);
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
        <p class="field-hint">這是<strong>一餐</strong>的建議量，不是一整天。</p>
        ${bmiFormula}${bmiTableLink}`);
}

// ── 12 歲 BMI 標準表（從「建議攝取」打開）──
// 界線由後端給（backend/lib/bmi.js 的 TABLE）。表列的是 12 歲，判定則依每個人自己的年齡與性別，
// 所以下面一定寫出「系統實際用的是哪一列」，免得拿 12 歲的數字去對 10 歲的孩子。

let bmiTableReturnFocus = null;
const bmiTableOpen = () => { const p = document.getElementById('bmiTable'); return Boolean(p && !p.classList.contains('hidden')); };
const bmiNormalText = ([low, high]) => `${low}–${high}`;

function openBmiTable() {
    const box = document.getElementById('bmiTable');
    const body = document.getElementById('bmiTableBody');
    const intake = lastIntake;
    if (!box || !body || !intake || !intake.reference) return;
    const ref = intake.reference;
    const row = (name, cut) => html`<tr><th scope="row">${name}</th><td>未滿 ${cut[0]}</td><td>${bmiNormalText(cut)}</td><td>${cut[1]} 以上</td></tr>`;

    const who = intake.forName || '你';
    let mine = html`系統判定每位學生的體位時，用的是名冊上自己的年齡和性別，不是一律用 ${ref.age} 歲。`;
    if (Array.isArray(intake.cutoffs) && intake.source === 'table') {
        const sex = intake.gender === 'female' ? '女生' : '男生';
        mine = intake.age === ref.age
            ? html`${who}在名冊上是 <strong>${intake.age} 歲${sex}</strong>，用的就是這張表。`
            : html`${who}在名冊上是 <strong>${intake.age} 歲${sex}</strong>，系統用的是 ${intake.age} 歲的標準：正常範圍 <strong>${bmiNormalText(intake.cutoffs)}</strong>。`;
    } else if (Array.isArray(intake.cutoffs)) {
        mine = html`名冊上查不到${who}的年齡或性別，系統先用全校共用的界線：正常範圍 <strong>${bmiNormalText(intake.cutoffs)}</strong>。`;
    }
    const kcal = intake.normalKcal != null
        ? html`<p>建議攝取（一餐）：正常 ${intake.normalKcal} kcal${intake.adjustKcal ? `，過重少 ${intake.adjustKcal}、過輕多 ${intake.adjustKcal}` : ''}。</p>` : '';

    setHtml(body, html`${bmiFormula}
        <table class="bmi-ref"><thead><tr><th scope="col">${ref.age} 歲</th><th scope="col">過輕</th><th scope="col">正常</th><th scope="col">過重</th></tr></thead>
            <tbody>${row('男生', ref.male)}${row('女生', ref.female)}</tbody></table>
        <p>${mine}</p>${kcal}`);
    bmiTableReturnFocus = document.activeElement;
    box.classList.remove('hidden');
    document.body.classList.add('about-prompt-open');
    const close = document.getElementById('bmiTableClose');
    if (close) close.focus({ preventScroll: true });   // 小螢幕上內容比較長，要從標題看起
    box.querySelector('.bmi-table-card').scrollTop = 0;
}

function closeBmiTable() {
    if (!bmiTableOpen()) return;
    document.getElementById('bmiTable').classList.add('hidden');
    document.body.classList.remove('about-prompt-open');
    const back = bmiTableReturnFocus;
    bmiTableReturnFocus = null;
    if (back && typeof back.focus === 'function' && document.contains(back)) back.focus();
}

/** 小視窗開著的時候：Esc 關閉；Tab（Shift+Tab 往回）只在視窗裡的連結與按鈕之間切換。 */
function dialogKeys(e, stopIds, close) {
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key !== 'Tab') return;
    const stops = stopIds.map((id) => document.getElementById(id)).filter((el) => el && !el.disabled && !el.classList.contains('hidden'));
    if (!stops.length) return;
    e.preventDefault();
    const at = stops.indexOf(document.activeElement);
    const next = e.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at + 1) % stops.length;
    stops[next].focus();
}

document.addEventListener('keydown', (e) => {
    if (bmiTableOpen()) dialogKeys(e, ['bmiTableSource', 'bmiTableClose'], closeBmiTable);
    else if (parentHistoryOpen()) dialogKeys(e, ['parentHistoryList', 'parentHistoryOlder', 'parentHistoryClose'], closeParentHistory);
    else if (photoConsentOpen()) dialogKeys(e, ['photoConsentBody', 'photoConsentYes', 'photoConsentNo', 'photoConsentCancel'], closePhotoConsent);
});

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
  // 【暫停】首次登入強制改密碼：後端暫時不會回 MUST_CHANGE_PASSWORD。
  // // 還沒換掉學校發的密碼（例如在用的時候被標成要換）：回到設定新密碼
  // if (idToken && currentUser && response.status === 403 && data.code === 'MUST_CHANGE_PASSWORD'
  //     && !currentUser.mustChangePassword) {
  //   currentUser.mustChangePassword = true;
  //   showChangePasswordForm(data.message);
  // }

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

// ── 還沒看過的公告：進網站時全螢幕跳出來 ─────────────────────────────
//
// 每次「進網站」（重新整理、登入、換好密碼）問一次：有還沒看過的公告，就整個畫面蓋上來列出那幾則，
// 按「我知道了」才標成已讀（跟打開 🔔 面板一樣，全部標成已讀）。沒按就關掉網頁，下次進來還會再跳。
// 開場影片還在播時先不跳，等影片收起來（closeIntro）再跳，不要兩層全螢幕疊在一起。
// 已經在網站裡、用到一半才收到的公告不跳（不打斷正在做的事），只亮 🔔 的綠點。

let noticePopupPending = false;     // 公告已經準備好，但開場影片還蓋著
let noticePopupReturnFocus = null;

const noticePopupEl = () => document.getElementById('noticePopup');
const noticePopupOpen = () => { const p = noticePopupEl(); return Boolean(p && !p.classList.contains('hidden')); };
const introShowing = () => { const v = document.getElementById('introVideo'); return Boolean(v && !v.classList.contains('hidden')); };

async function maybeShowNoticePopup() {
    if (!currentUser || currentUser.mustChangePassword) return;
    const uid = currentUser.uid;
    let d;
    try {
        d = await apiRequest('/notices', 'GET');
    } catch (error) { return; }      // 拿不到就算了：🔔 的綠點還是會亮
    // 等回應的時候登出或換了人，就不要把上一個人的公告跳出來
    if (!currentUser || currentUser.uid !== uid || !d || !d.success) return;
    const unread = (d.notices || []).filter((n) => n.unread);
    const list = document.getElementById('noticePopupList');
    if (!unread.length || !list) return;
    const count = document.getElementById('noticePopupCount');
    if (count) count.textContent = String(unread.length);
    setHtml(list, html.join(unread.map((n) => html`
            <article class="notice-item unread">
                <p class="notice-meta">${n.kind === 'personal' ? html`<span class="notice-kind">個人通知</span>` : ''}${fmtTime(n.createdAt)}</p>
                <h4>${n.title}</h4>
                <p class="notice-body">${n.body}</p>
            </article>`)));
    if (introShowing()) { noticePopupPending = true; return; }
    openNoticePopup();
}

function openNoticePopup() {
    const popup = noticePopupEl();
    if (!popup || !currentUser) return;
    noticePopupPending = false;
    noticePopupReturnFocus = document.activeElement;
    popup.classList.remove('hidden');
    document.body.classList.add('notice-popup-open');
    const list = document.getElementById('noticePopupList');
    if (list) list.scrollTop = 0;
    const ok = document.getElementById('noticePopupOk');
    if (ok) ok.focus();
}

/** 按「我知道了」：收起來、全部標成已讀、🔔 的綠點跟著更新。 */
async function dismissNoticePopup() {
    hideNoticePopup();
    try {
        await apiRequest('/notices/seen', 'POST');
    } catch (error) { /* 沒標到也沒關係：下次進網站會再跳一次 */ }
    loadNoticeBadge();
}

/** 只收起畫面，不標已讀（登出時用）。 */
function hideNoticePopup() {
    noticePopupPending = false;
    const popup = noticePopupEl();
    if (popup) popup.classList.add('hidden');
    document.body.classList.remove('notice-popup-open');
    const back = noticePopupReturnFocus;
    noticePopupReturnFocus = null;
    if (back && typeof back.focus === 'function' && document.contains(back)) back.focus();
}

// ── 每天要做的事做完了：跳一次提示，帶去「關於我們」 ─────────────────
//
// 各身分每天要做的事：
//   學生     今日菜色問卷（使用者指定，2026-12-28；以前是拍餐盤）
//   午餐長   今日菜色問卷＋記錄全班剩食（兩件都做完才跳，哪一件後做都一樣）
//   家長     每日簽到
// 老師、管理員、技術員沒有每天一定要做的事，不跳。
// 只在「剛做完」的那一刻檢查（交完問卷、記完、簽完），一天最多跳一次：記在這台裝置、分帳號記，
// 按「去看看」或「下次再說」都算今天跳過了。

const ABOUT_PROMPT_DELAY_MS = 1500;
/** 今天的問卷交了的話是今天的日期（loadSurveyToday 從伺服器讀；交出去的那一刻直接設），否則 null。 */
let surveyDoneOn = null;     // 先讓人看到結果（回饋框、記錄完成的提示）再跳
const aboutPromptKey = (uid) => `lunchAboutPrompt:${uid}`;
let aboutPromptReturnFocus = null;
const aboutPromptOpen = () => { const p = document.getElementById('aboutPrompt'); return Boolean(p && !p.classList.contains('hidden')); };

/** 今天該做的都做完了的話，回傳要顯示的那一句；還沒做完（或這個身分沒有每日任務）回 null。 */
function dailyTasksDoneText(reason) {
    if (!currentUser) return null;
    if (currentUser.role === 'parent') return reason === 'signin' ? '今天的簽到完成了。' : null;
    if (currentUser.role !== 'student' || surveyDoneOn !== todayKey()) return null;
    if (!viewTags(currentUser).includes('lunch_leader')) return '今天的問卷填好了。';
    if (!weighState || !weighState.recorded) return null;
    return '今天的問卷填好了，全班剩食也記好了。';
}

/** 交完問卷、記完全班剩食、家長簽到完成時呼叫。reason：survey | weigh | signin */
function maybePromptAbout(reason) {
    const done = dailyTasksDoneText(reason);
    if (!done) return;
    const uid = currentUser.uid;
    const today = todayKey();
    try {
        if (localStorage.getItem(aboutPromptKey(uid)) === today) return;
    } catch (error) { /* 讀不到就照跳：最多同一天多跳一次 */ }
    setTimeout(() => {
        // 等的這一下登出、換了人，或公告還蓋著，就不跳
        if (!currentUser || currentUser.uid !== uid || noticePopupOpen() || aboutPromptOpen()) return;
        try { localStorage.setItem(aboutPromptKey(uid), today); } catch (error) { /* 記不住就記不住 */ }
        openAboutPrompt(done);
    }, ABOUT_PROMPT_DELAY_MS);
}

function openAboutPrompt(doneText) {
    const box = document.getElementById('aboutPrompt');
    if (!box) return;
    const done = document.getElementById('aboutPromptDone');
    if (done) done.textContent = doneText;
    aboutPromptReturnFocus = document.activeElement;
    box.classList.remove('hidden');
    document.body.classList.add('about-prompt-open');
    const go = document.getElementById('aboutPromptGo');
    if (go) go.focus();
}

function dismissAboutPrompt() {
    const box = document.getElementById('aboutPrompt');
    if (box) box.classList.add('hidden');
    document.body.classList.remove('about-prompt-open');
    const back = aboutPromptReturnFocus;
    aboutPromptReturnFocus = null;
    if (back && typeof back.focus === 'function' && document.contains(back)) back.focus();
}

// 開著的時候：Esc 等於「下次再說」；Tab 只在兩個按鈕之間切換
document.addEventListener('keydown', (e) => {
    if (!aboutPromptOpen()) return;
    if (e.key === 'Escape') { e.preventDefault(); dismissAboutPrompt(); return; }
    if (e.key !== 'Tab') return;
    const stops = [document.getElementById('aboutPromptGo'), document.getElementById('aboutPromptLater')].filter(Boolean);
    if (!stops.length) return;
    e.preventDefault();
    const i = stops.indexOf(document.activeElement);
    const next = e.shiftKey ? (i <= 0 ? stops.length - 1 : i - 1) : (i + 1) % stops.length;
    stops[next].focus();
});

// 開著的時候：Esc 等於「我知道了」；Tab 只在公告列表與按鈕之間切換，不會跑到被蓋住的畫面
document.addEventListener('keydown', (e) => {
    if (!noticePopupOpen()) return;
    if (e.key === 'Escape') { e.preventDefault(); dismissNoticePopup(); return; }
    if (e.key !== 'Tab') return;
    const stops = [document.getElementById('noticePopupList'), document.getElementById('noticePopupOk')].filter(Boolean);
    if (!stops.length) return;
    e.preventDefault();
    const i = stops.indexOf(document.activeElement);
    const next = e.shiftKey ? (i <= 0 ? stops.length - 1 : i - 1) : (i + 1) % stops.length;
    stops[next].focus();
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
            setHtml(tbody, html`<tr><td colspan="4">載入失敗</td></tr>`);
            return;
        }
        if (!data.rows.length) {
            setHtml(tbody, html`<tr><td colspan="4">還沒有任何班級</td></tr>`);
            if (mineBox) mineBox.textContent = '';
            return;
        }
        // 比人均（後端已取到小數一位、依人均排好名次）；合計與人數放旁邊，看得出人均怎麼來的
        const medal = (r) => (r.perCapita <= 0 ? r.rank : r.rank === 1 ? '🥇' : r.rank === 2 ? '🥈' : r.rank === 3 ? '🥉' : r.rank);
        const avg = (n) => (Number(n) || 0).toFixed(1);
        setHtml(tbody, html.join(data.rows.map((r) => html`
            <tr class="${r.mine ? 'my-rank-row' : ''}">
                <td>${medal(r)}</td>
                <td>${r.classLabel}${r.mine ? html`<small>　本班</small>` : ''}</td>
                <td class="num"><strong>${avg(r.perCapita)}</strong></td>
                <td class="num">${r.ESG}<small class="class-size">／${r.students} 人</small></td>
            </tr>
        `)));
        if (mineBox) {
            setHtml(mineBox, data.mine ? html`<p>本班目前第 <strong>${data.mine.rank}</strong> 名／共 ${data.total} 班　·　人均 ESG ${avg(data.mine.perCapita)}（全班 ${data.mine.students} 人共獲得 ${data.mine.ESG}）</p>` : '');
            mineBox.classList.toggle('hidden', !data.mine);
        }
    } catch (error) {
        setHtml(tbody, html`<tr><td colspan="4">載入失敗</td></tr>`);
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
//  全班剩食紀錄（午餐長）：所有菜色倒進同一個廚餘桶，一天量一次
// ══════════════════════════════════════════════════════════════════
//
//  記錄方式由管理員在「設定」切換（backend/controllers/recordController.js）：
//   · 物聯網秤：廚餘桶放上這班的秤，畫面上看得到即時重量，按「讀取並記錄」
//   · 手動輸入：直接填剩食公克數（不含桶子）
//  兩種都可以按「全部吃光」記 0。記錄過還能「重新量一次」，會覆蓋原本那筆。

let weighPollTimer = null;
/** 最近一次 /record/weigh-queue 的回應；remeasure＝已經記錄過、使用者按了「重新量一次」。 */
let weighState = null;

async function loadWeighQueue() {
    const box = document.getElementById('weighQueue');
    if (!box) return;
    try {
        const data = await apiRequest('/record/weigh-queue', 'GET');
        if (!data.success) {
            setHtml(box, html`<p class="field-hint">${data.message || '無法載入今日紀錄'}</p>`);
            stopScalePolling();
            return;
        }
        // 「重新量一次」按到一半被自動更新蓋掉的話，畫面會跳回結果；同一天、還有紀錄就保留
        data.remeasure = Boolean(weighState && weighState.remeasure && weighState.date === data.date && data.recorded);
        weighState = data;
        renderWeighQueue(data);
        syncScaleLive();
    } catch (error) {
        setHtml(box, html`<p class="field-hint">今日紀錄載入失敗：${error.message || ''}</p>`);
    }
}

/** 秤模式、而且正要量（還沒記錄，或按了重新量）才顯示即時讀數、才輪詢。 */
function syncScaleLive() {
    const d = weighState;
    const live = document.getElementById('scaleLive');
    const want = Boolean(d && d.mode === 'scale' && d.menuReady && !d.problem && (!d.recorded || d.remeasure));
    if (live) live.classList.toggle('hidden', !want);
    if (want) {
        if (d.scale) showScaleReading(d.scale);
        startScalePolling();
    } else {
        stopScalePolling();
    }
}

const kgText = (g) => (g === null || g === undefined ? '—' : String(Math.round(Number(g) / 100) / 10));

function dayBefore(date) {
    const t = new Date(`${date}T00:00:00Z`);
    t.setUTCDate(t.getUTCDate() - 1);
    return t.toISOString().slice(0, 10);
}

/** 已記錄的結果，附上跟上一次（通常是昨天）比。 */
function recordedCard(rec, prev, date) {
    const per = rec.perCapitaG;
    let cmp = '';
    if (prev && prev.perCapitaG !== null && prev.perCapitaG !== undefined && per !== null) {
        const diff = Math.round((per - prev.perCapitaG) * 10) / 10;
        const when = prev.date === dayBefore(date) ? '昨天' : statMd(prev.date);
        cmp = diff < 0 ? html`<span class="weigh-cmp good">比${when}少 ${-diff} g</span>`
            : diff > 0 ? html`<span class="weigh-cmp bad">比${when}多 ${diff} g</span>`
                : html`<span class="weigh-cmp">跟${when}一樣</span>`;
    }
    const how = rec.method === 'scale' && rec.scaleNetG !== null
        ? `（秤上 ${Math.round(rec.scaleNetG)} g − 廚餘桶 ${rec.tareG} g）` : '';
    return html`<div class="record-summary ${rec.method === 'emptied' ? 'clean' : ''}">
            <p class="weigh-result">${rec.method === 'emptied' ? '今天全班全部吃光 🎉' : html`今天全班剩食 <strong>${rec.leftoverG}</strong> g`}</p>
            <p>人均 <strong>${per === null ? '—' : per}</strong> g　${cmp}</p>
            <p class="field-hint">${rec.methodLabel}${how}・${fmtTime(rec.weighedAt)}</p>
        </div>`;
}

function renderWeighQueue(data) {
    const box = document.getElementById('weighQueue');
    if (!box) return;
    if (!data.menuReady) {
        setHtml(box, html`<p class="field-hint">${data.problem || '今天沒有菜單（或不供餐），不需要記錄。'}</p>`);
        return;
    }
    if (data.problem) {
        setHtml(box, html`<div class="weigh-block">⚠️ ${data.problem}</div>`);
        return;
    }
    const menu = html`<p class="weigh-menu">今天的菜：${html.join((data.dishes || []).map((d) => d.dishName), '、')}</p>
        <p class="field-hint">供餐 ${data.servings} 份${data.absent ? `（缺席 ${data.absent} 人）` : ''}（約 ${kgText(data.suppliedG)} 公斤）　·　記錄方式：<strong>${data.modeLabel}</strong></p>`;
    const rec = data.recorded;
    if (rec && !data.remeasure) {
        setHtml(box, html`${menu}${recordedCard(rec, data.previous, data.date)}
            <div class="weigh-actions"><button class="secondary-btn" data-action="remeasureWeigh">重新量一次</button></div>`);
        return;
    }
    let controls;
    if (data.mode === 'scale') {
        const tareOk = Boolean(data.tare && data.tare.ok);
        controls = html`
            <p class="weigh-step">把全班的廚餘倒進廚餘桶、放上秤，上面的重量穩定後按「讀取並記錄」。</p>
            ${tareOk ? html`<p class="field-hint">廚餘桶的空桶重 ${data.tare.tareG} g，系統會自動扣掉。</p>`
                : html`<div class="weigh-block">⚠️ 廚餘桶還沒設定空桶重，量不出剩多少。<br><span class="field-hint">請管理員到「設定 → 廚餘桶扣重」設定後再量</span></div>`}
            <div class="weigh-actions">
                <button data-action="weighDish" ${tareOk ? '' : 'disabled'}>⚖️ 讀取並記錄</button>
                <button class="secondary-btn" data-action="weighEmptied">全部吃光 🎉</button>
            </div>`;
    } else {
        controls = html`
            <label for="weighManual" class="weigh-step">全班剩食重量（公克，不含桶子）</label>
            <div class="weigh-actions">
                <input type="number" id="weighManual" min="0" step="1" inputmode="numeric" placeholder="例如 1200" data-enter="weighManual">
                <button data-action="weighManual">記錄</button>
                <button class="secondary-btn" data-action="weighEmptied">全部吃光 🎉</button>
            </div>
            <p class="field-hint">用一般磅秤量的話，記得扣掉桶子的重量。</p>`;
    }
    const again = rec ? html`<p class="field-hint">重新量會覆蓋原本的 ${rec.leftoverG} g。
            <button class="link-btn" data-action="cancelRemeasure">不用了</button></p>` : '';
    setHtml(box, html`${menu}${controls}${again}`);
}

// ── 讀數輪詢什麼時候該打 API ───────────────────────────────────
//
// 每次輪詢後端要讀好幾份文件，只在「有人正在看記錄畫面、而且正要量」時才打：
//   · 分頁在前景
//   · 記錄區在畫面上（沒被角色檢視藏起來，也沒捲到別處）
//   · 15 分鐘內有人操作過（點、按鍵、捲動）
// 計時器照跑但不打 API，條件一恢復，下一拍（≤ 2 秒）就自動更新。記錄完就停。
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

const SCALE_STATE_LABEL = {
    ok: '穩定', unstable: '還在晃，等一下', no_load: '秤上沒有東西',
    offline: '秤離線', overload: '超出量程', disabled: '這班還沒綁秤',
};

function showScaleReading(s) {
    const val = document.getElementById('scaleLiveValue');
    const st = document.getElementById('scaleLiveState');
    if (!val || !st) return;
    val.textContent = s.netG !== null && s.netG !== undefined ? Math.round(s.netG) : '—';
    st.textContent = (SCALE_STATE_LABEL[s.state] || s.state || '') + (s.note ? `（${s.note}）` : '');
    st.className = 'scale-live-state ' + (s.state === 'ok' ? 'ok' : 'warn');
}

/** 秤的即時讀數。放上廚餘桶後這裡要看得到數字在變，才知道秤是活的。 */
async function pollScale() {
    const st = document.getElementById('scaleLiveState');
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
        if (!data.success || data.mode !== 'scale') return;
        if (data.scale) showScaleReading(data.scale);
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

async function submitWeigh(body, el) {
    if (el) el.disabled = true;
    try {
        const data = await apiRequest('/record/weigh', 'POST', body);
        if (!data.success) {
            toast(data.message || '記錄失敗');
        } else {
            let msg = data.message;
            if ((data.warnings || []).length) msg += '\n\n⚠️ ' + data.warnings.join('\n');
            toast(msg);
            if (weighState) weighState.remeasure = false;
        }
        await loadWeighQueue();
        if (data.success) maybePromptAbout('weigh');
    } catch (error) {
        toast('記錄失敗：' + (error.message || '請稍後再試'));
    } finally {
        if (el) el.disabled = false;
    }
}

/** 秤模式：讀這班的秤，扣掉廚餘桶重。 */
function weighDish(el) {
    return submitWeigh({}, el);
}

/** 手動模式：填的就是剩食公克數。 */
function weighManual(el) {
    const input = document.getElementById('weighManual');
    const v = input ? input.value.trim() : '';
    if (v === '') { toast('請先填全班剩食重量（公克）'); return null; }
    return submitWeigh({ leftoverG: Number(v) }, el && el.tagName === 'BUTTON' ? el : null);
}

function weighEmptied(el) {
    if (!confirm('確定全班今天全部吃光、完全沒有剩？會記為 0 g。')) return null;
    return submitWeigh({ emptied: true }, el);
}

function remeasureWeigh() {
    if (!weighState) return;
    weighState.remeasure = true;
    renderWeighQueue(weighState);
    syncScaleLive();
}

function cancelRemeasure() {
    if (!weighState) return;
    weighState.remeasure = false;
    renderWeighQueue(weighState);
    syncScaleLive();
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
    'serving.stapleG': ['今日菜單：主食每人幾公克（2 飯匙）', 'g'],
    'serving.scoopG': ['一匙幾公克（團膳建議量換算總量用）', 'g'],
    'stats.lastTermAvgG': ['全校上學期平均剩餘量（每人，首頁比較的基準）', 'g'],
};

/** 從幾個選項裡選一個的參數。 */
const RULE_CHOICES = {
    'record.inputMode': ['全班剩食的記錄方式（物聯網秤：廚餘桶放上秤讀取；手動：直接填公克數）', {
        scale: '物聯網秤',
        manual: '手動輸入',
    }],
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

    // 取不到就退回預設值，否則面板會整塊炸掉
    const at = (obj, path) => path.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
    const scalar = html.join(Object.keys(RULE_LABELS).map((path) => {
        const cur = at(v, path);
        const def = at(d, path);
        return ruleInput(path, cur === undefined ? def : cur, def);
    }));
    const choices = html.join(Object.entries(RULE_CHOICES).map(([path, [label, options]]) => {
        const def = at(d, path);
        const cur = at(v, path) === undefined ? def : at(v, path);
        return html`
        <label class="rule-row ${cur !== def ? 'changed' : ''}">
            <span class="rule-label">${label}</span>
            <select data-rule="${path}" data-kind="choice">${html.join(Object.entries(options).map(([k, t]) => html`<option value="${k}" ${k === cur ? 'selected' : ''}>${t}</option>`))}</select>
            <span class="rule-unit"></span>
            <span class="rule-default">預設 ${options[def] || def}</span>
        </label>`;
    }));

    setHtml(box, html`<div class="rule-group">${scalar}${choices}</div>`);
}

/** 從表單讀回使用者填的值，組成後端要的巢狀結構。 */
function collectCoinRules() {
    const values = {};
    document.querySelectorAll('#coinRulesForm [data-rule]').forEach((el) => {
        const keys = el.dataset.rule.split('.');
        let node = values;
        keys.slice(0, -1).forEach((k) => { node[k] = node[k] || {}; node = node[k]; });
        node[keys[keys.length - 1]] = el.dataset.kind === 'choice' ? el.value : Number(el.value);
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
    if (!confirm('確定儲存？之後的餐盤結果、家長簽到、打菜份量與剩食記錄方式都用新的設定（已發出的幣不會重算）。')) return;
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
            surveyDoneOn = todayKey();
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
            maybePromptAbout('survey');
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
        if (data.success) maybePromptAbout('signin');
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
    // 影片播的時候已經登入（重新整理）而且有沒看過的公告：影片收起來才跳
    if (noticePopupPending) openNoticePopup();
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

// ============================================================
// 惜食幸運輪盤
// ============================================================
//
// 輪盤上每一格是獎池裡一個抽得到的獎品，格子的角度＝中獎機率（伺服器算好的 chancePct），
// 所以看起來大的格子真的比較容易中。
// 抽中哪一個由伺服器決定（密碼學亂數，見 backend/lib/lotteryPool.js），輪盤只是把結果轉出來：
// 拿到中獎獎品的 id 之後，算出要轉幾度才會讓上面的指針停在那一格裡。

const WHEEL_COLORS = {
    grand: ['#f6b400'],
    rare: ['#8e63ce', '#b39ddb'],
    small: ['#43a047', '#81c784', '#26a69a', '#7cc7bd', '#66bb6a', '#a5d6a7'],
};
const TIER_ICON = { grand: '🏆', rare: '💎', small: '🎁' };
const lotteryState = { prizes: [], drawn: [], cost: 40, enabled: false, reason: null, rotation: 0, spinning: false, loaded: false };
let lotteryFxTimer = null;

function resetLotteryState() {
    Object.assign(lotteryState, { prizes: [], drawn: [], enabled: false, reason: null, rotation: 0, spinning: false, loaded: false });
    clearLotteryEffects();
}

/** 抽獎特效：清掉畫面上的特效並取消還沒到的清除計時。 */
function clearLotteryEffects() {
    clearTimeout(lotteryFxTimer);
    lotteryFxTimer = null;
    const fx = document.getElementById('lotteryEffects');
    if (fx) fx.textContent = '';
}

/** 依機率切扇形：每個獎品的起訖角度（從正上方順時針，度）。 */
function wheelSlices(prizes) {
    const total = prizes.reduce((a, p) => a + Math.max(0, Number(p.chancePct) || 0), 0) || 1;
    let at = 0;
    return prizes.map((p) => {
        const sweep = (Math.max(0, Number(p.chancePct) || 0) / total) * 360;
        const sl = { prize: p, start: at, end: at + sweep };
        at += sweep;
        return sl;
    });
}

/** 每個獎品一個顏色：大獎金色、稀有獎紫色、小獎綠色系輪流；輪盤和右邊清單用同一份。 */
function wheelColors(prizes) {
    const used = { grand: 0, rare: 0, small: 0 };
    return prizes.map((p) => {
        const tier = WHEEL_COLORS[p.tier] ? p.tier : 'small';
        const list = WHEEL_COLORS[tier];
        const c = list[used[tier] % list.length];
        used[tier] += 1;
        return c;
    });
}

const shortName = (name) => (String(name).length > 6 ? String(name).slice(0, 5) + '…' : String(name));

function wheelSvg(prizes) {
    const C = 150;
    const R = 146;
    const f = (v) => Math.round(v * 100) / 100;
    const at = (deg) => {
        const a = ((deg - 90) * Math.PI) / 180;
        return [f(C + R * Math.cos(a)), f(C + R * Math.sin(a))];
    };
    if (!prizes.length) {
        return html`<svg viewBox="0 0 300 300" class="wheel-svg" aria-hidden="true">
            <circle cx="150" cy="150" r="146" class="wheel-empty"></circle>
            <text x="150" y="156" text-anchor="middle" class="wheel-empty-text">獎池補貨中</text></svg>`;
    }
    const colors = wheelColors(prizes);
    const parts = wheelSlices(prizes).map((sl, i) => {
        const sweep = sl.end - sl.start;
        let shape;
        if (sweep >= 359.99) {
            shape = html`<circle cx="150" cy="150" r="146" fill="${colors[i]}"></circle>`;
        } else {
            const [x0, y0] = at(sl.start);
            const [x1, y1] = at(sl.end);
            shape = html`<path d="M150 150 L${x0} ${y0} A146 146 0 ${sweep > 180 ? 1 : 0} 1 ${x1} ${y1} Z" fill="${colors[i]}"></path>`;
        }
        // 夠大的格子才寫字（圖示；再大一點加上獎品名稱），沿著半徑朝外
        const mid = f((sl.start + sl.end) / 2);
        const icon = sweep >= 12 ? html`<text x="150" y="38" text-anchor="middle" class="wheel-icon">${sl.prize.donated ? '💝' : (TIER_ICON[sl.prize.tier] || '🎁')}</text>` : '';
        const name = sweep >= 24 ? html`<text x="150" y="62" text-anchor="middle" class="wheel-label">${shortName(sl.prize.name)}</text>` : '';
        return html`${shape}<g transform="rotate(${mid} 150 150)">${icon}${name}</g>`;
    });
    return html`<svg viewBox="0 0 300 300" class="wheel-svg" role="img" aria-label="${`抽獎輪盤，${prizes.length} 種獎品，格子越大越容易抽中`}">
        ${html.join(parts)}<circle cx="150" cy="150" r="146" class="wheel-rim"></circle></svg>`;
}

/** 轉輪盤：用 CSSOM 設 transform（CSP 擋的是 HTML 裡的 style 屬性，不擋程式設定）。 */
function setWheelRotation(deg, ms) {
    const wheel = document.getElementById('lotteryWheel');
    if (!wheel) return;
    wheel.style.transitionDuration = ms ? `${ms}ms` : '0ms';
    wheel.style.transform = `rotate(${deg}deg)`;
    lotteryState.rotation = deg;
}

function drawWheel() {
    const wheel = document.getElementById('lotteryWheel');
    if (!wheel) return;
    setWheelRotation(0, 0);
    setHtml(wheel, wheelSvg(lotteryState.prizes));
    lotteryState.drawn = lotteryState.prizes.slice();
}

const poolKey = (list) => list.map((p) => `${p.id}:${p.chancePct}`).join('|');

/** 讀獎池。輪盤剛轉完時不重畫（keepWheel），等下一次要轉之前才換，免得停好的指針突然指到別格。 */
async function loadLottery({ keepWheel = false } = {}) {
    const status = document.getElementById('lotteryStatus');
    if (!status || !currentUser || currentUser.role !== 'student') return;
    try {
        const d = await apiRequest('/lottery/pool', 'GET');
        if (!d.success) {
            setHtml(status, html`<p>${d.message || '獎池載入失敗'}</p>`);
            return;
        }
        Object.assign(lotteryState, {
            prizes: d.prizes || [], cost: Number(d.cost) || 40, enabled: Boolean(d.enabled), reason: d.closedReason || null, loaded: true,
        });
        const changed = poolKey(lotteryState.prizes) !== poolKey(lotteryState.drawn);
        if (!lotteryState.spinning && !keepWheel && (changed || !document.querySelector('#lotteryWheel svg'))) drawWheel();
        renderPrizeLegend();
        renderLotteryStatus();
    } catch (error) {
        setHtml(status, html`<p>獎池載入失敗：${error.message || ''}</p>`);
    }
}

function renderLotteryStatus() {
    const box = document.getElementById('lotteryStatus');
    const btn = document.getElementById('spinBtn');
    const st = lotteryState;
    if (!box || !st.loaded) return;
    const coins = Number(esgCoin) || 0;
    const short = Math.max(0, st.cost - coins);
    let msg;
    if (!st.enabled) msg = html`<p class="lottery-closed">🚧 ${st.reason || '抽獎暫停中'}</p>`;
    else if (short > 0) msg = html`<p>每轉一次 <strong>${st.cost}</strong> ESG 幣，你還差 <strong>${short}</strong> 幣。吃完午餐拍餐盤就能累積。</p>`;
    else msg = html`<p>每轉一次 <strong>${st.cost}</strong> ESG 幣，按輪盤中間的「轉！」。</p>`;
    setHtml(box, html`<p class="lottery-balance">我的 ESG 幣 <strong>${coins}</strong></p>${msg}`);
    if (btn) {
        btn.disabled = st.spinning || !st.enabled || short > 0;
        btn.textContent = st.spinning ? '…' : '轉！';
        btn.title = !st.enabled ? (st.reason || '抽獎暫停中') : short > 0 ? `還差 ${short} 幣` : `花 ${st.cost} 幣轉一次`;
    }
}

function renderPrizeLegend() {
    const list = document.getElementById('lotteryPrizeList');
    if (!list) return;
    const prizes = lotteryState.prizes;
    if (!prizes.length) {
        setHtml(list, html`<li class="field-hint">獎池補貨中，管理員放好獎品就能抽。</li>`);
        return;
    }
    const colors = wheelColors(prizes);
    setHtml(list, html.join(prizes.map((p, i) => html`
        <li>
            <span class="legend-swatch" data-swatch="${colors[i]}"></span>
            <span class="legend-tier tier-${p.tier}">${p.tierLabel || ''}</span>
            <span class="legend-name">${p.name}${p.donated ? html`<span class="legend-donated" title="家長分享的物資">💝 家長分享</span>` : ''}</span>
            <span class="legend-chance">${p.chancePct}%</span>
            <span class="legend-stock">${p.stock === null ? '不限量' : `剩 ${p.stock}`}</span>
        </li>`)));
    list.querySelectorAll('[data-swatch]').forEach((el) => { el.style.background = el.dataset.swatch; });
}

const reducedMotion = () => Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

function showLotteryResult(data) {
    const resultDiv = document.getElementById('lotteryResult');
    const effectsDiv = document.getElementById('lotteryEffects');
    if (!resultDiv) return;
    // 位置、顏色、動畫都寫在 style.css 的 class 裡：伺服器的 CSP 會擋掉 style="…" 屬性
    const prizeType = ['grand', 'rare', 'small'].includes(data.prize.type) ? data.prize.type : 'small';
    const typeLabel = data.prize.typeLabel || ({ grand: '大獎', rare: '稀有獎', small: '小獎' })[prizeType];
    const congrats = prizeType === 'grand' ? '✨ 恭喜抽中大獎 ✨' : '🎉 恭喜中獎';
    if (effectsDiv && !reducedMotion()) {
        setHtml(effectsDiv, prizeType === 'grand' ? html`<div class="light-pillar"></div><div class="impact grand-hit"></div>` : prizeType === 'rare' ? html`<div class="meteor fly"></div><div class="impact rare-hit"></div>` : '');
        // 特效只播一次：播完就整個清掉，不留在畫面上擋住輪盤
        lotteryFxTimer = setTimeout(clearLotteryEffects, prizeType === 'grand' ? 4200 : 2600);
    }
    setHtml(resultDiv, html`
        <div class="prize-result ${prizeType}">
            <div class="lottery-congrats">${congrats}</div>
            <div class="prize-name">${data.prize.name}</div>
            <div class="prize-type">${typeLabel}</div>
            <div class="prize-balance">ESG 餘額：${Number(data.remainingCoin) || 0}</div>
            <p class="prize-claim">獎品請找老師或管理員領取，下面「我的獎品」看得到狀態。</p>
        </div>`);
    if (prizeType === 'grand') {
        // 特效層 4.2 秒後會整個清掉，彩帶也一起收掉
        createConfetti();
        loadLotteryAnnouncement();
    }
}

async function spinLottery() {
    const st = lotteryState;
    if (st.spinning) return;                 // 轉的時候不能再按（一次扣 40）
    if (!st.enabled) { toast('🚧 ' + (st.reason || '抽獎暫停中')); return; }
    if ((Number(esgCoin) || 0) < st.cost) { toast(`❌ ESG 幣不足，每轉一次要 ${st.cost} 幣`); return; }

    // 上一次轉完之後獎池變了（庫存、機率），現在才換上新的輪盤
    if (poolKey(st.prizes) !== poolKey(st.drawn)) {
        drawWheel();
        const wheel = document.getElementById('lotteryWheel');
        if (wheel) void wheel.offsetWidth;   // 先套用「歸零」，下面的旋轉才會有動畫
    }
    st.spinning = true;
    renderLotteryStatus();
    const resultDiv = document.getElementById('lotteryResult');
    if (resultDiv) resultDiv.textContent = '';
    clearLotteryEffects();

    try {
        const data = await apiRequest('/lottery/spin', 'POST', { requestId: requestIdFor('spin', 'spin') });
        pendingSpend.spin = null;            // 有回應就結案；下一次是新的一抽
        if (!data.success) {
            st.spinning = false;
            await loadUserData();
            await loadLottery();
            toast(data.message || '❌ 抽獎失敗');
            return;
        }
        const hit = wheelSlices(st.drawn).find((sl) => sl.prize.id === data.prize.id);
        if (hit) {
            // 指針在正上方：停在這一格的中間 60% 之內，不會壓在分隔線上
            const ms = reducedMotion() ? 500 : 4200;
            const target = hit.start + (hit.end - hit.start) * (0.2 + 0.6 * Math.random());
            const base = st.rotation - (st.rotation % 360);
            setWheelRotation(base + 360 * (ms > 1000 ? 6 : 1) + (360 - target), ms);
            await new Promise((resolve) => setTimeout(resolve, ms + 120));
        }
        esgCoin = data.remainingCoin;
        st.spinning = false;
        showLotteryResult(data);
        updateUI();
        loadMyRewards();
        await loadLottery({ keepWheel: true });
    } catch (error) {
        console.error('抽獎失敗:', error);
        st.spinning = false;
        renderLotteryStatus();
        toast('❌ 抽獎失敗，請稍後再試（沒有回應的那一次不會重複扣幣）');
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
/** 抽中大獎的彩帶：灑在輪盤上的特效層（以前灑在抽獎彈窗裡，彈窗已經拿掉）。 */
function createConfetti(){
    const layer = document.getElementById('lotteryEffects');
    if (!layer || reducedMotion()) return;
    const colors = ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff', '#00ffff'];
    for(let i = 0; i < 50; i++){
        const confetti = document.createElement('div');
        confetti.className = 'confetti';
        confetti.style.left = Math.random() * 100 + '%';
        confetti.style.top = '-10px';
        confetti.style.backgroundColor = colors[Math.floor(Math.random() * colors.length)];
        confetti.style.animationDuration = (Math.random() * 2 + 2) + 's';
        layer.appendChild(confetti);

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

    document.querySelectorAll('#bottomNav [data-roles]').forEach((btn) => {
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
        ['lottery', ['student']],
        ['shop', ['student']],
        ['survey', ['student']],
        ['leader', ['lunch_leader']],
        ['teacher', ['teacher']],
        ['adminZone', ['admin']],
        ['parentZone', ['parent']],
        ['techZone', ['technician', 'admin']],
    ];
    // 還沒換掉學校發的密碼：跟未登入一樣，什麼區塊都不開
    const signedIn = Boolean(currentUser) && !currentUser.mustChangePassword;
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
    // 學生兼午餐長：紀錄 → 其餘學生區塊
    lunch_leader: ['leader', 'home', 'lottery', 'trend', 'carbon', 'cleanRate', 'ranking', 'classRanking', 'survey', 'shop'],
    // 老師：先看本班今天的餐盤結果
    teacher: ['teacher', 'home', 'trend', 'carbon', 'cleanRate', 'ranking', 'classRanking'],
    // 學生：看自己的幣與午餐狀況，然後是抽獎（商城大多數時間關著，排最後）
    student: ['home', 'lottery', 'trend', 'carbon', 'cleanRate', 'ranking', 'classRanking', 'survey', 'shop'],
    // 家長：先簽到，再看今日菜單與孩子的今日午餐（只能看）
    parent: ['parentZone', 'home'],
    technician: ['techZone'],
    admin: ['adminZone', 'techZone', 'home', 'trend', 'carbon', 'cleanRate', 'ranking', 'classRanking'],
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
    // 「關於」是連到另一頁的連結，不跟著區塊排序，固定在最後
    nav.querySelectorAll('a.nav-link').forEach((a) => nav.appendChild(a));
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
    if (role === 'parent') return Promise.all([loadChildStatus(), loadPlateToday(), loadCleanYesterday(), loadMyDonations()]);
    if (role === 'technician') return loadDevices();   // 技術員只管硬體，不載入學生相關資料

    const tasks = [loadHeroBoard(), loadClassBoard(), loadStats()];
    if (role === 'admin') tasks.push(refreshAdminActive(), loadDevices());
    if (role === 'teacher') tasks.push(loadClassPlates(), loadServingSheet());
    if (isLeader) tasks.push(loadWeighQueue(), loadServingSheet());
    if (role === 'student') tasks.push(loadPlateToday(), loadLottery(), loadShopItems(), loadMyRank(), loadCleanYesterday(), loadMyRewards(), loadParentMessages(), loadSurveyToday());
    await Promise.all(tasks);
}

/** 今天的問卷交了沒（每日任務的完成提示用；讀不到就當沒交，最多晚一點跳提示）。 */
async function loadSurveyToday() {
    if (!currentUser || currentUser.role !== 'student') return;
    try {
        const d = await apiRequest('/task/survey-today', 'GET');
        if (d && d.success) surveyDoneOn = d.done ? d.date : null;
    } catch (error) { /* 不影響其他畫面 */ }
}

// ============================================================
// 家長的話（學生首頁）：家長簽到時寫給孩子的話，最近 7 天、最多 3 則；全部的在右上角「歷史」
// ============================================================
// 只在整頁更新時載入（登入、⟳、隔很久切回來），不放進每 60 秒的更新：全校學生每分鐘都讀一次太多了。

const PARENT_MSG_SHOWN = 3;

async function loadParentMessages() {
    const card = document.getElementById('parentMsgCard');
    const list = document.getElementById('parentMsgList');
    if (!card || !list) return;
    const hide = () => { card.classList.add('hidden'); list.textContent = ''; };
    if (!currentUser || currentUser.role !== 'student') { hide(); return; }
    let d;
    try {
        d = await apiRequest('/user/parent-messages', 'GET');
    } catch (error) { return; }         // 拿不到就維持原樣，下次更新再試
    const msgs = (d && d.success && Array.isArray(d.messages)) ? d.messages : [];
    if (!msgs.length && !(d && d.hasHistory)) { hide(); return; }
    const today = d.today || todayKey();
    const when = (date) => (date === today ? '今天' : `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`);
    setHtml(list, msgs.length
        ? html`<ul class="parent-msg-list">${html.join(msgs.slice(0, PARENT_MSG_SHOWN).map((m) => parentMsgItem(m, today, when)))}</ul>`
        : html`<p class="field-hint">最近 7 天沒有新的留言，以前的在「歷史」裡。</p>`);
    card.classList.remove('hidden');
}

function parentMsgItem(m, today, when) {
    return html`
        <li class="${m.date === today ? 'is-today' : ''}">
            <p class="parent-msg-text">${m.comment}</p>
            <p class="parent-msg-meta">${when(m.date)}${m.parentName ? `・${m.parentName}` : ''}</p>
        </li>`;
}

// ── 歷史：所有家長的話。打開時才讀，一次 50 筆，再往前按「看更早的」──

let parentHistory = { run: 0, items: [], older: null };
let parentHistoryReturnFocus = null;
const parentHistoryOpen = () => { const p = document.getElementById('parentHistory'); return Boolean(p && !p.classList.contains('hidden')); };

function openParentHistory() {
    const box = document.getElementById('parentHistory');
    if (!box || !currentUser || currentUser.role !== 'student') return;
    parentHistoryReturnFocus = document.activeElement;
    parentHistory = { run: parentHistory.run + 1, items: [], older: null };
    setHtml(document.getElementById('parentHistoryList'), html`<p class="field-hint">載入中…</p>`);
    document.getElementById('parentHistoryOlder').classList.add('hidden');
    box.classList.remove('hidden');
    document.body.classList.add('about-prompt-open');
    document.getElementById('parentHistoryClose').focus({ preventScroll: true });
    return loadParentHistory();
}

/** 讀下一頁並接在後面。關掉或登出後才回來的結果不採用（run 不一樣）。 */
async function loadParentHistory() {
    const list = document.getElementById('parentHistoryList');
    const more = document.getElementById('parentHistoryOlder');
    const run = parentHistory.run;
    more.disabled = true;
    let d = null;
    try {
        d = await apiRequest(`/user/parent-messages?all=1${parentHistory.older ? `&until=${encodeURIComponent(parentHistory.older)}` : ''}`, 'GET');
    } catch (error) { /* 下面統一處理 */ }
    if (run !== parentHistory.run) return;
    more.disabled = false;
    if (!d || !d.success) {
        if (!parentHistory.items.length) setHtml(list, html`<p class="field-hint">載入失敗，請關掉後再試一次</p>`);
        else toast('載入失敗，請再按一次「看更早的」', false);
        return;
    }
    const firstNew = parentHistory.items.length;
    parentHistory.items = parentHistory.items.concat(d.messages);
    parentHistory.older = d.older || null;
    const today = d.today || todayKey();
    const when = (date) => `${date.replace(/-/g, '/')}（${'日一二三四五六'[new Date(`${date}T00:00:00`).getDay()]}）${date === today ? '今天' : ''}`;
    setHtml(list, parentHistory.items.length
        ? html`<ul class="parent-msg-list">${html.join(parentHistory.items.map((m) => parentMsgItem(m, today, when)))}</ul>`
        : html`<p class="field-hint">還沒有留言</p>`);
    more.classList.toggle('hidden', !parentHistory.older);
    if (!firstNew) { list.scrollTop = 0; return; }
    // 按「看更早的」之後停在新接上的第一則；按鈕不見了就把焦點交給清單，鍵盤才接得下去
    const first = list.querySelectorAll('li')[firstNew];
    if (first) list.scrollTop = first.offsetTop - list.offsetTop;
    if (!parentHistory.older) list.focus({ preventScroll: true });
}

function closeParentHistory() {
    parentHistory = { run: parentHistory.run + 1, items: [], older: null };
    if (!parentHistoryOpen()) return;
    document.getElementById('parentHistory').classList.add('hidden');
    document.getElementById('parentHistoryList').textContent = '';
    document.body.classList.remove('about-prompt-open');
    const back = parentHistoryReturnFocus;
    parentHistoryReturnFocus = null;
    if (back && typeof back.focus === 'function' && document.contains(back)) back.focus();
}

// ============================================================
// 打菜志工表（午餐長專區、導師頁面）：本班今天每位同學每道菜打多少、各體位人數、全班合計
// ============================================================
// 份量與人數都由後端算（backend/lib/serving.js、lib/attendance.js），跟團膳建議供應量同一套。
// 有座號、姓名與每人份量，只有本班午餐長、導師、管理員拿得到；個人的請假原因不回。

async function loadServingSheet() {
    if (!currentUser) return;
    const teacher = currentUser.role === 'teacher';
    if (!teacher && !viewTags(currentUser).includes('lunch_leader')) return;
    const box = document.getElementById(teacher ? 'teacherServingSheet' : 'leaderServingSheet');
    if (!box) return;
    let d;
    try {
        d = await apiRequest('/menu/serving-sheet', 'GET');
    } catch (error) {
        setHtml(box, html`<p class="field-hint">打菜表載入失敗，請稍後按右上角的 ⟳</p>`);
        return;
    }
    if (!d || !d.success) {
        setHtml(box, html`<p class="field-hint">${(d && d.message) || '打菜表載入失敗'}</p>`);
        return;
    }
    renderServingSheet(box, d);
}

/** 份量的數字：2、1、1.5、0.5（單位寫在欄名）。 */
const servingNum = (n) => (n === null || n === undefined ? '' : String(Math.round(Number(n) * 2) / 2));
const SERVING_UNIT = { rice: '飯匙', scoops: '匙', bowls: '碗' };

/**
 * 打菜志工表：本班每位同學每道菜打多少（使用者指定逐人列出，2026-12-28）。
 * 表頭是有來吃的人各體位幾人；一位同學一列，副菜多打標 ▲、少打標 ▼；請假的整列寫「請假」；
 * 沒有帳號的人（班級人數比帳號多）照標準份量一列；最後一列全班合計。
 */
function renderServingSheet(box, d) {
    const head = html`<p class="serving-head">${d.classLabel}　·　${d.date}　·　供餐 <strong>${d.servings}</strong> 人${d.absent ? `（班級 ${d.enrolled} 人、缺席 ${d.absent} 人）` : ''}</p>`;
    if (!d.served) {
        setHtml(box, html`${head}<p class="menu-empty">🚫 今天不供餐${d.note ? `（${d.note}）` : ''}</p>`);
        return;
    }
    if (d.wholeAbsent || d.servings <= 0) {
        const why = d.wholeAbsent && d.wholeAbsent.reason ? `（${d.wholeAbsent.reason}）` : '';
        setHtml(box, html`${head}<p class="menu-empty">今天全班不在學校吃午餐${why}</p>`);
        return;
    }
    const c = d.counts || {};
    const dishes = d.dishes || [];
    const counts = html`<ul class="serving-counts" aria-label="今天有來吃的同學各體位人數">
        <li><span>標準</span><strong>${c.standard || 0}</strong> 人</li>
        <li class="is-under"><span>過輕</span><strong>${c.underweight || 0}</strong> 人</li>
        <li class="is-over"><span>過重</span><strong>${c.overweight || 0}</strong> 人</li>
        ${c.noData ? html`<li class="is-none"><span>無體位資料</span><strong>${c.noData}</strong> 人</li>` : ''}
    </ul>`;
    const mark = { more: '▲', less: '▼' };
    const cell = (u, x) => {
        const ch = u.change && u.change[x.slot];
        return ch
            ? html`<td class="num serving-${ch}">${servingNum(u.amounts[x.slot])}<span aria-hidden="true">${mark[ch]}</span></td>`
            : html`<td class="num">${servingNum(u.amounts[x.slot])}</td>`;
    };
    const who = (seat, name) => html`<th scope="row" class="serving-who">${seat === null ? '' : html`<span class="serving-seat">${seat || '—'}</span>`}${name}</th>`;
    const rows = (d.students || []).map((u) => (u.absent
        ? html`<tr class="is-absent">${who(u.seatNo, u.name)}<td colspan="${dishes.length}" class="serving-off">請假</td></tr>`
        : html`<tr${u.note ? html` title="${u.note}"` : ''}>${who(u.seatNo, u.name)}${html.join(dishes.map((x) => cell(u, x)))}</tr>`));
    if (d.extra > 0) {
        rows.push(html`<tr class="is-extra">${who(null, `沒有帳號 ${d.extra} 人`)}${html.join(dishes.map((x) => html`<td class="num">${servingNum(x.standard * d.extra)}</td>`))}</tr>`);
    }
    const r = d.rule || {};
    setHtml(box, html`${head}${counts}
        <div class="table-scroll serving-scroll"><table class="serving-table">
            <thead><tr><th scope="col" class="serving-who">座號　姓名</th>${html.join(dishes.map((x) => html`<th scope="col" class="num">
                <span class="serving-slot">${x.label}</span><span class="serving-dishname">${x.name}</span><span class="serving-unit">${SERVING_UNIT[x.unit] || x.unitWord || ''}</span>
            </th>`))}</tr></thead>
            <tbody>${html.join(rows)}</tbody>
            <tfoot><tr>${who(null, '全班合計')}${html.join(dishes.map((x) => html`<td class="num">${servingNum(x.total)}<span class="serving-unit">${SERVING_UNIT[x.unit] || ''}</span></td>`))}</tr></tfoot>
        </table></div>
        <p class="field-hint serving-legend"><span class="serving-more">▲</span> 過輕：副菜多打半匙　<span class="serving-less">▼</span> 過重：副菜少打半匙</p>
        <p class="field-hint">標準：主食 2 飯匙（約 ${r.stapleG || 130} g）；主菜、副菜一、副菜二、蔬菜各 1 匙（一匙約 ${r.scoopG || 150} g）；湯 1 碗（約 ${r.bowlG || 150} g）。沒有身高體重資料的同學照標準份量。表格太寬時可以左右滑。</p>`);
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
// 辨識在後端跑（模型端點見 backend/lib/plateModel.js）。照片要學生同意才會存檔，第一次拍之前先問。
// 一天只能拍一次；結果有誤請找管理員更正。

const PLATE_STATE_EMPTY = { served: false, ready: false, scanned: false, photo: null };
let plateState = { ...PLATE_STATE_EMPTY };     // photo：{ enabled, consent: true｜false｜null（還沒問過） }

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
        photo: ctx.photo || plateState.photo,
    };
    renderPhotoConsent();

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

// ── 照片存檔的同意 ──────────────────────────────────────────

/** 「今日午餐」說明下面那一行：照片存不存、目前的選擇。沒開存檔時就是以前的說明。 */
function renderPhotoConsent() {
    const el = document.getElementById('platePhoto');
    if (!el) return;
    const photo = plateState.photo;
    if (!photo) { el.textContent = ''; return; }
    if (!photo.enabled) { el.textContent = '照片只用來辨識，不會存下來。'; return; }
    if (photo.consent === null) { el.textContent = '第一次拍之前，會先問你照片可不可以存下來。'; return; }
    setHtml(el, html`${photo.consent ? '你同意把餐盤照片存下來。' : '你選擇不存照片，辨識完就丟掉。'}<button
        type="button" class="link-btn" data-action="changePhotoConsent">變更</button>`);
}

let photoConsentNext = null;            // 選好之後要接著做的事（第一次拍照：打開相機）
let photoConsentReturnFocus = null;
const photoConsentOpen = () => { const p = document.getElementById('photoConsent'); return Boolean(p && !p.classList.contains('hidden')); };

function openPhotoConsent(next = null) {
    const box = document.getElementById('photoConsent');
    if (!box || !currentUser) return;
    photoConsentNext = next;
    photoConsentReturnFocus = document.activeElement;
    box.classList.remove('hidden');
    document.body.classList.add('about-prompt-open');
    const body = document.getElementById('photoConsentBody');
    body.scrollTop = 0;
    body.focus({ preventScroll: true });       // 停在說明上，不預先選好「同意」
}

function closePhotoConsent() {
    photoConsentNext = null;
    if (!photoConsentOpen()) return;
    document.getElementById('photoConsent').classList.add('hidden');
    document.body.classList.remove('about-prompt-open');
    const back = photoConsentReturnFocus;
    photoConsentReturnFocus = null;
    if (back && typeof back.focus === 'function' && document.contains(back)) back.focus();
}

/**
 * 按了「同意」或「不同意」。相機要在這次點擊裡直接打開（手機瀏覽器不讓程式等完網路再開），
 * 所以一邊存選擇、一邊繼續；拍好之後會先等選擇存好才送去辨識。
 */
function choosePhotoConsent(el) {
    const next = photoConsentNext;
    const saving = savePhotoConsent(el.dataset.agreed === 'yes', !next);
    closePhotoConsent();
    if (next) next(saving);
}

/** 第一次沒存成功就當作還沒選：後端不會存照片，下次拍之前再問一次。 */
async function savePhotoConsent(agreed, announce) {
    const uid = currentUser && currentUser.uid;
    let data = null;
    try {
        data = await apiRequest('/plate/photo-consent', 'PUT', { agreed });
    } catch (error) { /* 下面統一處理 */ }
    if (!currentUser || currentUser.uid !== uid) return;
    if (!data || !data.success) {
        // 變更時沒存到：後端還是原來的選擇，要講清楚，不能讓人以為已經改了
        toast(announce ? '沒有改成功，還是原來的選擇，請再試一次' : '沒有記住你的選擇，下次拍之前會再問一次', false);
        return;
    }
    plateState.photo = data.photo;
    renderPhotoConsent();
    if (announce) toast(agreed ? '好，之後的餐盤照片會存下來' : '好，之後的餐盤照片不會存');
}

function capturePlate(el) {
    if (!plateState.served || !plateState.ready || plateState.scanned) return;
    if (plateState.photo && plateState.photo.enabled && plateState.photo.consent === null) {
        openPhotoConsent((saving) => pickPlatePhoto(el, saving));
        return;
    }
    pickPlatePhoto(el);
}

/** 打開相機 → 確認 → 送去辨識。consentSaving：第一次拍時，同意與否還在存的那個請求。 */
function pickPlatePhoto(el, consentSaving = null) {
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
            await consentSaving;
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
            ${classLeftoverLine(data.classDishesToday || [])}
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

/** 今天全班剩多少：現在是所有菜色合併稱重的一筆（slot = all）；以前的資料是各菜一筆。 */
function classLeftoverLine(rows) {
    if (!rows.length) return '';
    const all = rows.find((d) => d.slot === 'all');
    if (all) return html`<p class="field-hint">今天全班剩食 ${all.leftoverG} g（供應量的 ${all.remainingPct}%）</p>`;
    return html`<p class="field-hint">今天全班剩餘：${html.join(rows.map((d) => html`${d.dishName} ${d.remainingPct}%`), '、')}</p>`;
}

// ============================================================
// 家長：分享物資（登記 → 學校確認收到 → 加入抽獎獎池）
// ============================================================
//
// 跟獎品發放一樣是正式的紀錄：送出前先看一次內容再確認；學校每處理一步都會通知家長，
// 下面的清單看得到進度。學校確認收到之前可以撤回。

const DELIVERY_TEXT = {
    leader: '交給孩子班上的午餐長',
    other: '其他（寫在說明裡）',
};
const DONATION_CHIP = { pending: 'pending', received: 'fulfilled', stocked: 'fulfilled', declined: 'cancelled', withdrawn: 'cancelled' };
let donationDraft = null;

function donateMessage(ok, text) {
    const el = document.getElementById('donateResult');
    if (!el) return;
    el.className = 'verify-result ' + (ok ? 'ok' : 'error');
    el.textContent = text;
}

function readDonationForm() {
    const val = (id) => ((document.getElementById(id) || {}).value || '').trim();
    const d = {
        itemName: val('donateItem'),
        quantity: Number(val('donateQty')),
        delivery: val('donateDelivery') || 'leader',
        description: val('donateDesc'),
    };
    if (!d.itemName) return { error: '請填寫物資名稱' };
    if (!Number.isInteger(d.quantity) || d.quantity < 1 || d.quantity > 1000) return { error: '數量請填 1–1000 的整數' };
    if (d.delivery === 'other' && !d.description) return { error: '選「其他」時，請在說明寫怎麼交給學校' };
    return d;
}

/** 第一步：檢查填的內容，列出來請家長再看一次。 */
function previewDonation() {
    const d = readDonationForm();
    if (d.error) { donateMessage(false, '⚠️ ' + d.error); return; }
    donationDraft = d;
    donateMessage(true, '');
    const box = document.getElementById('donateConfirm');
    setHtml(box, html`
        <p><strong>請確認要分享的物資：</strong></p>
        <ul class="plain-list">
            <li>物資：${d.itemName}</li>
            <li>數量：${d.quantity}</li>
            <li>交給學校：${DELIVERY_TEXT[d.delivery] || d.delivery}</li>
            ${d.description ? html`<li>說明：${d.description}</li>` : ''}
        </ul>
        <p class="field-hint">送出後學校會照這份登記準備接收；學校確認收到之前，你都可以撤回。</p>
        <div class="donate-actions">
            <button data-action="submitDonation" id="donateSubmitBtn">確認送出</button>
            <button class="secondary-btn" data-action="editDonation">回去修改</button>
        </div>`);
    box.classList.remove('hidden');
    document.getElementById('donateForm').classList.add('hidden');
}

function editDonation() {
    const box = document.getElementById('donateConfirm');
    if (box) { box.classList.add('hidden'); box.textContent = ''; }
    const form = document.getElementById('donateForm');
    if (form) form.classList.remove('hidden');
}

/** 第二步：確認後才真的送出。 */
async function submitDonation(el) {
    if (!donationDraft) return;
    if (el) el.disabled = true;
    try {
        const data = await apiRequest('/parent/donations', 'POST', donationDraft);
        if (!data.success) { donateMessage(false, '⚠️ ' + (data.message || '登記失敗')); return; }
        donateMessage(true, '✅ ' + data.message);
        donationDraft = null;
        ['donateItem', 'donateDesc'].forEach((id) => { const x = document.getElementById(id); if (x) x.value = ''; });
        const qty = document.getElementById('donateQty');
        if (qty) qty.value = '1';
        editDonation();
        await loadMyDonations();
    } catch (error) {
        donateMessage(false, '登記失敗：' + (error.message || '請稍後再試'));
    } finally {
        if (el) el.disabled = false;
    }
}

async function loadMyDonations() {
    const box = document.getElementById('myDonations');
    if (!box || !currentUser || currentUser.role !== 'parent') return;
    try {
        const d = await apiRequest('/parent/donations', 'GET');
        if (!d.success || !d.donations.length) { box.textContent = ''; return; }
        setHtml(box, html`<h4>我分享的物資</h4><ul class="reward-list donation-list">${html.join(d.donations.map((x) => html`
            <li>
                <span class="status-chip st-${DONATION_CHIP[x.status] || 'pending'}">${x.statusLabel}</span>
                <span class="reward-name">${x.itemName} × ${x.receivedQty === null ? x.quantity : x.receivedQty}</span>
                <span class="field-hint">${fmtTime(x.createdAt)}・${x.deliveryLabel}${x.note ? `・${x.note}` : ''}</span>
                ${x.status === 'pending' ? html`<button class="secondary-btn small" data-action="withdrawDonation" data-id="${x.id}" data-name="${x.itemName}">撤回</button>` : ''}
            </li>`))}</ul>`);
    } catch (error) {
        box.textContent = '';
    }
}

async function withdrawDonation(el) {
    if (!confirm(`確定撤回「${el.dataset.name}」這筆登記？`)) return;
    el.disabled = true;
    try {
        const data = await apiRequest(`/parent/donations/${encodeURIComponent(el.dataset.id)}/withdraw`, 'POST', {});
        toast(data.success ? '已撤回這筆登記' : (data.message || '撤回失敗'));
        await loadMyDonations();
    } catch (error) {
        toast('撤回失敗：' + (error.message || '請稍後再試'));
        el.disabled = false;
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
    carbon: { bars: 'carbonBars', line: 'carbonLine', name: '人均碳排量', unit: ' g CO₂e', digits: 1 },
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
        renderTodayCompare(section, null);
        renderCarbonTree(section);
        return;
    }
    if (data.grades) fillStatGrades(data.grades, data.grade);
    if (!statState.grade && data.grade) statState.grade = data.grade;
    st.data = data;
    if (!data.classes.length) {
        setHtml(bars, html`<p>這個年級還沒有班級</p>`);
        if (line) line.textContent = '';
        renderTodayCompare(section, null);
        renderCarbonTree(section);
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
    renderSelectedToday(section);
    renderCarbonTree(section);
}

/**
 * 碳排量換算種幾棵樹：選到的班（或整個年級）全班剩食的碳排 ÷ 每棵樹 11 kg CO₂e。
 * 用全班合計而不是人均：一個人一餐只有幾百公克，換成樹幾乎是 0。
 * 大字是選到的期間（近 7／30 天）合計，下面附今天的；沒有紀錄的日子不算。
 */
function renderCarbonTree(section) {
    if (section !== 'carbon') return;
    const box = document.getElementById('carbonTree');
    if (!box) return;
    const st = statState.sections.carbon;
    const data = st.data;
    const rows = !data ? [] : st.selected === STAT_AVG ? data.classes : data.classes.filter((c) => c.classId === st.selected);
    if (!rows.length) { box.textContent = ''; return; }

    const perG = Number(data.co2ePerGram) || 2.06;
    const perTree = Number(data.treeKgCo2e) || 11;
    const sum = (pick) => { const vs = rows.map(pick).filter((v) => v !== null && v !== undefined); return vs.length ? vs.reduce((a, b) => a + b, 0) : null; };
    const toKg = (g) => (g * perG) / 1000;
    const kgText = (kg) => `${kg < 1 ? Math.round(kg * 100) / 100 : Math.round(kg * 10) / 10} kg CO₂e`;
    const treeText = (kg) => {
        const n = Math.round((kg / perTree) * 10) / 10;
        return kg === 0 ? '0' : n < 0.1 ? '不到 0.1' : `約 ${n}`;
    };

    const who = st.selected === STAT_AVG ? `${data.gradeLabel}各班合計` : `${rows[0].classLabel}全班`;
    const span = data.range === '30d' ? '近 30 天' : '近 7 天';
    const total = sum((c) => c.leftover.totalG);
    const today = sum((c) => c.today.leftoverG);
    const head = html`<div class="tree-head">🌳 碳排量換算種幾棵樹？</div>`;
    if (total === null) {
        setHtml(box, html`${head}<p class="tree-note">${who}${span}還沒有剩食紀錄，有紀錄就會換算。</p>`);
        return;
    }
    const kg = toKg(total);
    setHtml(box, html`${head}
        <p class="tree-main"><strong>${treeText(kg)}</strong> 棵樹</p>
        <p class="tree-note">${kg === 0
            ? `${who}${span}全部吃光，剩食的碳排是 0！`
            : `${who}${span}的剩食共排出 ${kgText(kg)}，要種這麼多樹才能吸收。`}</p>
        ${today === null ? '' : html`<p class="tree-note">只看今天：${treeText(toKg(today))} 棵（${kgText(toKg(today))}）</p>`}
        <p class="field-hint">剩食公斤數 × ${perG} ÷ ${perTree}：每棵樹以 ${perTree} kg CO₂e 換算。</p>`);
}

/** 全校上學期平均（剩餘量或碳排量）；光盤率沒有基準。 */
function statBenchmark(section, data) {
    const b = data && data.benchmark;
    if (!b) return null;
    if (section === 'leftover') return b.leftoverG;
    if (section === 'carbon') return b.carbonG;
    return null;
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
    const bench = statBenchmark(section, data);
    if (bench !== null) cols.push({ id: '__bench__', label: '上學期', full: '全校上學期平均', v: bench, bench: true });
    const max = cfg.max || Math.max(1, ...cols.map((c) => c.v || 0));
    const days = data.dates.length;
    setHtml(box, html`<div class="sbar-plot" role="group" aria-label="${`${data.gradeLabel || ''}各班近 ${days} 天的${cfg.name}，點一班看每天的變化`}">${html.join(cols.map((c) => {
            const h = c.v === null ? 0 : Math.max(3, Math.round((c.v / max) * 100));
            if (c.bench) {
                // 比較的基準：不能點，虛線框
                return html`<div class="sbar-col bench" title="${`${c.full}：${statFmt(section, c.v)}`}">
                        <span class="sbar-v">${cfg.digits ? c.v : Math.round(c.v)}</span>
                        <span class="sbar-track"><span class="sbar" data-bar-height="${h}"></span></span>
                        <span class="sbar-x">${c.label}<small>全校</small></span>
                    </div>`;
            }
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
    const bench = statBenchmark(section, data);
    const ref = bench === null ? null : { value: bench, label: `上學期全校平均 ${statFmt(section, bench)}` };
    const max = cfg.max || statNiceMax(series.flatMap((s) => s.values).concat(ref ? [ref.value] : []));
    setHtml(box, html`<p class="stat-line-title">${title}</p><div class="cr-legend">${html.join(series.map((s) => html`<span class="cr-key ${s.cls}">${s.label}</span>`))}${ref ? html`<span class="cr-key bench">上學期全校平均</span>` : ''}</div><div class="cr-wrap">${statLineSvg(statWidth(section), data.dates, series, max, cfg, title, ref)}</div>`);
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
function statLineSvg(width, dates, series, max, cfg, label, ref = null) {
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

    // 比較基準（全校上學期平均）：一條水平虛線，右上角寫數字
    const refLine = ref ? html`<line class="cr-ref" x1="${L}" x2="${W - R}" y1="${f(y(ref.value))}" y2="${f(y(ref.value))}"></line>
        <text class="cr-ref-lab" x="${W - R}" y="${f(Math.max(T + 10, y(ref.value) - 5))}" text-anchor="end">${ref.label}</text>` : '';
    return html`<svg class="cr-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${label}">
            ${grid}${xlab}${unitLab}${refLine}
            ${html.join(series.slice().reverse().map(draw))}
            ${values}
        </svg>`;
}

/** 剩餘量、碳排量區塊的「今日」框跟著選到的班（或年級平均）。 */
function renderSelectedToday(section) {
    if (section !== 'leftover' && section !== 'carbon') return;
    const st = statState.sections[section];
    const data = st.data;
    if (!data) return renderTodayCompare(section, null);
    if (st.selected === STAT_AVG) return renderTodayCompare(section, data.average.today, data.average.label, true, data);
    const row = data.classes.find((c) => c.classId === st.selected);
    return renderTodayCompare(section, row ? row.today : null, row ? row.classLabel : '', false, data);
}

/**
 * 今日剩餘量／碳排量：今日、上一次（通常是昨天）、全校上學期平均畫成同一把尺的三條橫條。
 * 比上一次少 → 綠框，多 → 紅框；下面一句話跟上學期平均比（少了多少，就是減了多少碳）。
 * 人均只算已經記錄的班。碳排量＝人均剩食 × 2.06（後端 STATS.co2ePerGram）。
 */
function renderTodayCompare(section, t, label, isAverage, data) {
    const box = document.getElementById(section === 'carbon' ? 'carbonToday' : 'trendToday');
    if (!box) return;
    box.className = 'trend-today';
    if (!t) { box.textContent = ''; return; }
    const carbon = section === 'carbon';
    const k = carbon ? Number(data.co2ePerGram) || 2.06 : 1;
    const unit = carbon ? 'g CO₂e' : 'g';
    const r1 = (v) => Math.round(v * 10) / 10;
    const val = (g) => (g === null || g === undefined ? null : r1(g * k));
    const today = val(t.perCapitaG);
    const c = t.compare;
    const prev = c ? val(c.perCapitaG) : null;
    const bench = statBenchmark(section, data);
    const when = c ? (c.isYesterday ? '昨日' : statMd(c.date)) : '昨日';
    const head = html`<div class="tt-head">${carbon ? '今日碳排量' : '今日剩餘量'}・${label}</div>`;

    if (today === null) {
        setHtml(box, html`${head}<p class="tt-empty">${t.status === 'measuring' ? '還在記錄中' : '今天還沒有剩食紀錄'}</p>
            ${bench !== null ? html`<p class="tt-sub">目標：比全校上學期平均 ${bench} ${unit} 少。</p>` : ''}`);
        return;
    }

    let tone = '';
    let chip = '';
    if (c) {
        if (c.changePct === null) {
            tone = 'bad';                               // 上次 0、今天有剩：一定是變多，只是算不出百分比
            chip = html`<span class="tt-change up">增加</span>`;
        } else {
            tone = c.changePct > 0 ? 'bad' : 'good';
            const sign = c.changePct > 0 ? '+' : c.changePct < 0 ? '−' : '±';
            chip = html`<span class="tt-change ${c.changePct > 0 ? 'up' : 'down'}">較${when} ${sign}${Math.abs(c.changePct)}%</span>`;
        }
    }
    if (tone) box.classList.add(tone);

    const rows = [
        { key: 'prev', name: c ? when : '前一次', v: prev },
        { key: 'today', name: '今日', v: today },
        { key: 'bench', name: '上學期平均', v: bench },
    ].filter((r) => r.key !== 'bench' || r.v !== null);
    const max = Math.max(1, ...rows.map((r) => r.v || 0)) * 1.08;
    const bars = html.join(rows.map((r) => html`
        <div class="cmp-row ${r.key}">
            <span class="cmp-name">${r.name}</span>
            <span class="cmp-track"><span class="cmp-bar" data-bar-width="${r.v === null ? 0 : Math.max(2, Math.round((r.v / max) * 100))}"></span></span>
            <span class="cmp-val">${r.v === null ? '沒有紀錄' : `${r.v} ${unit}`}</span>
        </div>`));

    let goal = '';
    if (bench !== null) {
        const diff = r1(today - bench);
        const co2 = r1(Math.abs(diff) * (carbon ? 1 : Number(data.co2ePerGram) || 2.06));
        if (diff < 0) {
            goal = carbon
                ? html`<p class="tt-goal good">🌍 比上學期全校平均少排 <strong>${-diff} g CO₂e</strong>，這就是今天每人的減碳量！</p>`
                : html`<p class="tt-goal good">🎉 比上學期全校平均少剩 <strong>${-diff} g</strong>，等於每人少排 ${co2} g CO₂e，繼續保持！</p>`;
        } else if (diff > 0) {
            goal = html`<p class="tt-goal bad">還比上學期全校平均多 <strong>${diff} ${unit}</strong>，一起把午餐吃完，就能追上！</p>`;
        } else {
            goal = html`<p class="tt-goal">跟上學期全校平均一樣，再少一點就贏了！</p>`;
        }
    }
    const scale = isAverage
        ? `已記錄 ${t.classesDone} 班${t.classesMeasuring ? `，還有 ${t.classesMeasuring} 班在記錄` : ''}`
        : (t.leftoverG !== null && t.leftoverG !== undefined ? `全班剩食 ${Math.round(t.leftoverG)} g、${t.servings} 份` : '');
    setHtml(box, html`${head}
        <div class="tt-main">
            <span class="tt-label">人均</span>
            <span class="tt-value">${today}<small> ${unit}</small></span>
            ${chip}
        </div>
        <div class="cmp-bars">${bars}</div>
        ${goal}
        ${scale ? html`<p class="tt-sub">${scale}</p>` : ''}`);
    applyBarSizes(box);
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
    submitNewPassword,
    startApp,
    refreshNow: () => refreshAll(),
    verifyStudentBinding,
    parentSignIn,
    buyItem,
    submitSurvey,
    skipIntro,
    scrollToSection: (el) => scrollToSection(el.dataset.arg),
    spinLottery,
    // 老師：本班餐盤結果（唯讀）
    loadClassPlates: () => loadClassPlates(),
    // 學生：拍餐盤
    capturePlate: (el) => capturePlate(el),
    choosePhotoConsent: (el) => choosePhotoConsent(el),
    changePhotoConsent: () => openPhotoConsent(),
    cancelPhotoConsent: () => closePhotoConsent(),
    togglePassword: (el) => togglePassword(el),
    // 技術員：稱重模組
    loadDevices,
    registerDevices,
    bindDevice: (el) => bindDevice(el),
    setTareManual: (el) => setTareManual(el),
    setTareLatest: (el) => setTareLatest(el),
    showReadings: (el) => showReadings(el),
    // 剩餘量、碳排量、光盤率的長條圖
    setStatRange: (el) => setStatRange(el),
    selectStatClass: (el) => selectStatClass(el),
    setStatGrade: (el) => setStatGrade(el),
    dismissAnnouncement: () => dismissAnnouncement(),
    openNotices: () => openNotices(),
    closeNotices: () => closeNotices(),
    dismissNoticePopup: () => dismissNoticePopup(),
    dismissAboutPrompt: () => dismissAboutPrompt(),
    openBmiTable: () => openBmiTable(),
    closeBmiTable: () => closeBmiTable(),
    openParentHistory: () => openParentHistory(),
    olderParentHistory: () => loadParentHistory(),
    closeParentHistory: () => closeParentHistory(),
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
    // 午餐長：全班剩食紀錄（合併稱重）
    loadWeighQueue: () => loadWeighQueue(),
    weighDish: (el) => weighDish(el),
    weighManual: (el) => weighManual(el),
    weighEmptied: (el) => weighEmptied(el),
    remeasureWeigh: () => remeasureWeigh(),
    cancelRemeasure: () => cancelRemeasure(),
    // 家長：分享物資
    previewDonation: () => previewDonation(),
    editDonation: () => editDonation(),
    submitDonation: (el) => submitDonation(el),
    withdrawDonation: (el) => withdrawDonation(el),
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