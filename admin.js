// ============================================================
// 管理員專區（任何班級、任何角色都能操作）
// ============================================================
//
// 設計：先找到班級或帳號，再對它操作。不再一次把全校的班級與帳號列成一長串——
// 學校一大，那種清單既找不到人、也會讓每次開頁都讀幾千筆資料。
//
//   總覽     今天各班稱重與拍餐盤的進度，點班級直接進去
//   班級     左邊選班 → 右邊是這班的全部：導師、午餐長、這天的稱重（含秤連不上時的手動輸入）、
//            學生名冊與餐盤結果（可以直接更正）
//   出缺席   登記學生請假或整班不吃午餐的日子（可以是未來）；某天各班的供餐人數；取消登記
//   帳號     搜尋或依角色瀏覽 → 點一個人打開操作面板，依角色顯示能做的事
//   設定／同步  發幣額度與建議攝取、打菜份量、剩食記錄方式、商城、抽獎獎池、廚餘桶皮重；Google 試算表同步
//   資料檢查  一致性檢查與 ESG 餘額對帳
//   獎勵     學生兌換與抽到的實體獎品：待處理 → 已發放；兌換可以取消並退幣
//            家長分享的物資：確認收到 → 加入抽獎獎池（或婉拒）
//   報表     Excel 匯出：團膳建議供應量（一天或一週；可設定納入哪些班）、菜色喜好統計與建議
//   公告     發布系統公告（全系統、年級、班級、個人，可含家長）與發布紀錄
//   回報     系統問題回報：標記處理階段，已結案的從「全部」調出來
//
// 本檔依賴 app.js 的 apiRequest、html、setHtml、ACTION_HANDLERS（同一個全域範圍）。
// 寫 HTML 一律 setHtml(el, html`…${值}…`)：值會自動跳脫，不要再直接寫 innerHTML（CSP 的 Trusted Types 會擋）。

const adminState = {
    tab: 'overview',
    classes: [],
    classId: null,
    date: null,
    detail: null,
    teachers: null,
    users: { q: '', role: '', pages: [null], page: 0 },
    drawerUserId: null,
    drawerData: null,
};

const todayStr = () => new Date().toLocaleDateString('sv');
const $id = (id) => document.getElementById(id);

/** 右下角的短暫提示（與 app.js 共用同一個 toast）。 */
function notify(message, ok = true) {
    toast(message, ok);
}

/** 呼叫 API，失敗就提示並回 null。成功時提示後端的訊息（若有）。 */
async function adminCall(method, path, body, { quiet = false } = {}) {
    try {
        const data = await apiRequest(path, method, body);
        if (!data.success) {
            notify(describeDeps(data), false);
            return null;
        }
        if (!quiet && data.message) notify(data.message, true);
        return data;
    } catch (error) {
        notify('操作失敗：' + (error.message || '請稍後再試'), false);
        return null;
    }
}

const opt = (value, label, selected) =>
    html`<option value="${value}" ${selected ? 'selected' : ''}>${label}</option>`;

const PLATE_LEVELS = [['clean', '光盤'], ['little', '剩一點'], ['half', '剩不少'], ['most', '剩一半以上']];

/** 更正用的下拉：選了就送出，所以第一個是不動作的提示，最後是「清除」。 */
function plateLevelOptions() {
    return html.join([['', '— 更正 —'], ...PLATE_LEVELS, ['__clear', '清除（可重拍）']].map(([v, l]) => opt(v, l)));
}

// ── 分頁與刷新 ───────────────────────────────────────────────────

/** 右上角 🔄（app.js refreshAll）：重新載入目前這一頁，帳號面板開著也一起更新。 */
async function refreshAdminActive() {
    const tab = adminState.tab;
    const tasks = [];
    if (tab === 'overview') tasks.push(loadAdminOverviewPane());
    if (tab === 'classes') tasks.push(loadClassPicker().then(() => (adminState.classId ? loadClassDetail() : null)));
    if (tab === 'users') tasks.push(ensureClassList(true).then(() => loadUserPage()));
    if (tab === 'settings') tasks.push(loadCoinRules(), loadShopState(), loadBucketTare());
    if (tab === 'health') tasks.push(ensureClassList(true));
    if (tab === 'attendance') tasks.push(loadAbsenceDay(), loadAbsenceUpcoming());
    if (adminState.drawerUserId) tasks.push(loadUserDrawer());
    await Promise.all(tasks);
}

/**
 * 每 60 秒的自動更新（app.js refreshLive）：只更新總覽。
 * 班級頁的稱重表、帳號面板都可能有填到一半的欄位，自動重畫會把它們清掉，所以不動。
 */
async function refreshAdminLive() {
    if (adminState.tab === 'overview') await loadAdminOverviewPane();
}

// 同步名冊後要更新的部分
async function loadAdminHome() {
    adminState.classes = [];
    await refreshAdminActive();
}

/** 登出時把管理員專區還原：關掉面板、清掉資料、回到總覽。 */
function resetAdminState() {
    if (adminState.drawerUserId) closeUserDrawer();
    Object.assign(adminState, {
        tab: 'overview', classes: [], classId: null, date: null, detail: null, teachers: null,
        users: { q: '', role: '', pages: [null], page: 0 }, drawerUserId: null, drawerData: null,
    });
    document.querySelectorAll('.admin-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'overview'));
    document.querySelectorAll('.admin-pane').forEach((p) => p.classList.toggle('hidden', p.id !== 'adminPane-overview'));
    ['adminOverview', 'classPickerList', 'userResults', 'consistencyResult', 'balanceResult', 'userDrawerBody',
        'adminRewardList', 'adminNoticeList', 'adminReportList', 'noticePublishResult',
        'absDayList', 'absUpcomingList', 'absResult', 'purgeResult']
        .forEach((id) => { const el = $id(id); if (el) el.textContent = ''; });
    const detail = $id('classDetail');
    if (detail) setHtml(detail, html`<p class="empty-state">從班級清單選一個班</p>`);
    const search = $id('userSearch');
    if (search) search.value = '';
    const absClass = $id('absClass');
    if (absClass) absClass.textContent = '';
    const absStudents = $id('absStudents');
    if (absStudents) setHtml(absStudents, html`<p class="field-hint">先選班級</p>`);
    absState.classId = null;
}

async function adminTab(el) {
    const tab = el.dataset.tab;
    adminState.tab = tab;
    document.querySelectorAll('.admin-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.admin-pane').forEach((p) => p.classList.toggle('hidden', p.id !== 'adminPane-' + tab));
    if (tab === 'overview') await loadAdminOverviewPane();
    if (tab === 'classes') {
        await loadClassPicker();
        if (adminState.classId) await loadClassDetail();
    }
    if (tab === 'users') {
        await ensureClassList();
        syncNewUserFields();
    }
    if (tab === 'settings') {
        await loadCoinRules();
        await loadShopState();
        await loadLotteryPool();
        await loadBucketTare();
    }
    if (tab === 'rewards') await Promise.all([loadAdminRewards(), loadAdminDonations()]);
    if (tab === 'attendance') await loadAttendancePane();
    if (tab === 'exports') { initExportDates(); await loadSupplyScope(); }
    if (tab === 'notices') await loadAdminNotices();
    if (tab === 'reports') await loadAdminReports();
    if (tab === 'health') {
        const t = new Date().toLocaleDateString('sv');
        ['purgeFrom', 'purgeTo'].forEach((id) => { const el = $id(id); if (el && !el.value) el.value = t; });
        await ensureClassList();
        const sel = $id('balanceClass');
        if (sel && !sel.options.length) {
            setHtml(sel, html.join(adminState.classes.map((c) => opt(c.classId, c.label))));
        }
    }
}

function showTab(tab) {
    const btn = document.querySelector(`.admin-tab[data-tab="${tab}"]`);
    return btn ? adminTab(btn) : null;
}

// ── 總覽 ─────────────────────────────────────────────────────────

const WEIGH_LABEL = { none: '未記錄', measuring: '記錄中', done: '已記錄' };

async function loadAdminOverviewPane() {
    const box = $id('adminOverview');
    if (!box) return;
    const data = await adminCall('GET', '/admin/overview', null, { quiet: true });
    if (!data) { setHtml(box, html`<p class="field-hint">載入失敗</p>`); return; }
    const t = data.totals;
    const roles = html.join(Object.entries(data.usersByRole || {})
        .map(([r, n]) => html`<div class="stat"><span class="stat-n">${n}</span><span>${(data.roleLabels || {})[r] || r}</span></div>`));

    const byGrade = new Map();
    data.classes.forEach((c) => {
        const g = c.grade || '其他';
        if (!byGrade.has(g)) byGrade.set(g, []);
        byGrade.get(g).push(c);
    });

    setHtml(box, html`
        <p class="field-hint">${data.date} 的狀況</p>
        <div class="stat-row">
            <div class="stat"><span class="stat-n">${t.weighed}<small>/${t.classes}</small></span><span>班已完成稱重</span></div>
            <div class="stat"><span class="stat-n">${t.plates}<small>/${t.students}</small></span><span>位學生拍了餐盤</span></div>
            ${roles}
        </div>
        <h4 class="section-title">各班今天</h4>
        ${html.join([...byGrade.entries()].map(([g, list]) => html`
            <div class="picker-group">
                <h5>${g} 年級</h5>
                <div class="chip-grid">
                    ${html.join(list.map((c) => html`
                        <button class="class-chip" data-action="openClassFromOverview" data-class-id="${c.classId}">
                            <strong>${c.label}</strong>
                            <span class="dot dot-${c.weighing}">${WEIGH_LABEL[c.weighing] || c.weighing}</span>
                            <span class="chip-sub">餐盤 ${c.plates}/${c.students}</span>
                        </button>`))}
                </div>
            </div>`)) || html`<p class="field-hint">還沒有任何班級，到「班級」新增。</p>`}`);
}

async function openClassFromOverview(el) {
    adminState.classId = el.dataset.classId;
    await showTab('classes');
}

// ── 班級：清單 ────────────────────────────────────────────────────

async function ensureClassList(force = false) {
    if (adminState.classes.length && !force) return adminState.classes;
    const data = await adminCall('GET', '/admin/classes', null, { quiet: true });
    adminState.classes = data ? data.classes : [];
    const fill = (id, withEmpty) => {
        const sel = $id(id);
        if (!sel) return;
        const keep = sel.value;
        setHtml(sel, html`${(withEmpty ? opt('', '（不指定）') : '')}${html.join(adminState.classes.map((c) => opt(c.classId, c.label)))}`);
        if (keep) sel.value = keep;
    };
    fill('newUserClass', true);
    fill('balanceClass', false);
    return adminState.classes;
}

async function loadClassPicker() {
    await ensureClassList(true);
    renderClassPicker();
}

function renderClassPicker() {
    const box = $id('classPickerList');
    if (!box) return;
    const q = (($id('classFilter') || {}).value || '').trim().toLowerCase();
    const list = adminState.classes.filter((c) => !q
        || c.label.toLowerCase().includes(q) || c.classId.toLowerCase().includes(q) || String(c.name).toLowerCase().includes(q));
    if (!list.length) {
        setHtml(box, html`<p class="field-hint">${adminState.classes.length ? '沒有符合的班級' : '還沒有任何班級，按「＋ 新增」建立。'}</p>`);
        return;
    }
    const byGrade = new Map();
    list.forEach((c) => {
        const g = c.grade || '其他';
        if (!byGrade.has(g)) byGrade.set(g, []);
        byGrade.get(g).push(c);
    });
    setHtml(box, html.join([...byGrade.entries()].map(([g, cs]) => html`
        <div class="picker-group">
            <h5>${g} 年級</h5>
            <div class="chip-grid compact">
                ${html.join(cs.map((c) => html`
                    <button class="class-chip ${c.classId === adminState.classId ? 'active' : ''}"
                            data-action="selectClass" data-class-id="${c.classId}">
                        <strong>${c.label}</strong>
                        <span class="chip-sub">${c.registered}/${c.headcount} 人${c.hasLeader ? '' : ' · 無午餐長'}</span>
                    </button>`))}
            </div>
        </div>`)));
}

function filterClassPicker() { renderClassPicker(); }

async function selectClass(el) {
    adminState.classId = el.dataset.classId;
    renderClassPicker();
    await loadClassDetail();
    const detail = $id('classDetail');
    if (detail && window.innerWidth < 900) detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function toggleNewClass() {
    const f = $id('newClassForm');
    if (f) f.classList.toggle('hidden');
}

async function createClass() {
    const payload = {
        grade: ($id('newClassGrade').value || '').trim(),
        name: ($id('newClassName').value || '').trim(),
        headcount: Number($id('newClassHeadcount').value),
    };
    const result = $id('newClassResult');
    if (!payload.grade || !payload.name || !payload.headcount) {
        result.className = 'verify-result error';
        result.textContent = '請填寫年級、班級名稱與人數';
        return;
    }
    const data = await adminCall('POST', '/admin/classes', payload);
    result.className = 'verify-result ' + (data ? 'ok' : 'error');
    result.textContent = data ? data.message : '';
    if (!data) return;
    ['newClassGrade', 'newClassName', 'newClassHeadcount'].forEach((id) => { $id(id).value = ''; });
    adminState.classId = data.class.classId;
    await loadClassPicker();
    await loadClassDetail();
}

// ── 班級：一個班的全部 ──────────────────────────────────────────

// 快速切換班級或日期時，先發的請求可能比較晚回來；畫面若停在舊班級，
// 按鈕卻是對 adminState.classId（新班級）操作，會改錯班。只採用最後一次請求的結果。
let classDetailSeq = 0;

async function loadClassDetail() {
    const box = $id('classDetail');
    if (!box || !adminState.classId) return;
    if (!adminState.date) adminState.date = todayStr();
    const seq = ++classDetailSeq;
    const data = await adminCall('GET',
        `/admin/classes/${encodeURIComponent(adminState.classId)}?date=${adminState.date}`, null, { quiet: true });
    if (seq !== classDetailSeq) return;
    if (!data) { setHtml(box, html`<p class="field-hint">載入失敗</p>`); return; }
    adminState.detail = data;
    if (!adminState.teachers) {
        const t = await adminCall('GET', '/admin/users?role=teacher&limit=50', null, { quiet: true });
        adminState.teachers = t ? t.users : [];
        if (seq !== classDetailSeq) return;
    }
    renderClassDetail(data);
    await loadClassWeighing();
}

function renderClassDetail(d) {
    const box = $id('classDetail');
    const c = d.class;
    const ps = d.plateSummary;
    const teacherOpts = html.join((adminState.teachers || [])
        .map((t) => opt(t.userId, `${t.displayName}（${t.account || ''}）`, d.teacher && d.teacher.userId === t.userId)));
    const studentOpts = html.join(d.students.filter((s) => s.isActive)
        .map((s) => opt(s.userId, `${s.seatNo || '--'} ${s.displayName}`, d.lunchLeader && d.lunchLeader.userId === s.userId)));

    setHtml(box, html`
        <header class="detail-head">
            <div>
                <h3>${c.label}</h3>
                <code class="row-id" title="綁定裝置、同步名冊時要用的 classId">${c.classId}</code>
                <span class="field-hint">${c.grade} 年級 · 人數 ${c.headcount} · 已註冊 ${d.students.length}</span>
            </div>
            <div class="detail-actions">
                <button class="secondary-btn small" data-action="toggleClassEdit">編輯</button>
                <button class="danger-btn small" data-action="deleteClass">刪除</button>
            </div>
        </header>

        <div id="classEditForm" class="inline-form hidden">
            <label>年級 <input type="text" id="editClassGrade" value="${c.grade}"></label>
            <label>班級名稱 <input type="text" id="editClassName" value="${c.name}"></label>
            <label>人數 <input type="number" id="editClassHeadcount" min="1" value="${c.headcount}"></label>
            <button data-action="saveClassEdit">儲存</button>
            <p class="field-hint">改年級或班名時，班上每個人帳號上的班名會一起更新。</p>
        </div>

        <div class="kv-grid">
            <div class="kv">
                <span class="kv-label">導師</span>
                <span class="kv-value">${d.teacher ? html`${d.teacher.displayName}${(d.teacher.account ? html`<small>（${d.teacher.account}）</small>` : '')}` : html`<em>未指定</em>`}</span>
                <div class="kv-actions">
                    <select id="classTeacherPick">${opt('', '選擇老師…')}${teacherOpts}</select>
                    <button class="small" data-action="setClassTeacher">設為導師</button>
                    ${d.teacher ? html`<button class="secondary-btn small" data-action="clearClassTeacher">清除</button>` : ''}
                </div>
            </div>
            <div class="kv">
                <span class="kv-label">午餐長</span>
                <span class="kv-value">${d.lunchLeader ? html`${d.lunchLeader.displayName}${(d.lunchLeader.account ? html`<small>（${d.lunchLeader.account}）</small>` : '')}` : html`<em>未指定</em>`}</span>
                <div class="kv-actions">
                    <select id="classLeaderPick">${opt('', '選擇本班學生…')}${studentOpts}</select>
                    <button class="small" data-action="setClassLeader">設為午餐長</button>
                    ${d.lunchLeader ? html`<button class="secondary-btn small" data-action="clearClassLeader">清除</button>` : ''}
                </div>
            </div>
        </div>

        <div class="date-bar">
            <label>日期 <input type="date" id="classDate" value="${d.date}" max="${todayStr()}" data-change="changeClassDate"></label>
            <span class="field-hint">稱重與餐盤都看這一天；可以補登過去的日期。</span>
        </div>

        <section class="detail-block">
            <h4>⚖️ 全班剩食紀錄（稱重）</h4>
            <div id="adminWeighBox"><p class="field-hint">載入中...</p></div>
        </section>

        <section class="detail-block">
            <h4>📷 餐盤結果 <small>${ps.scanned}/${ps.total} 人已有結果</small></h4>
            <div class="stat-row compact">
                ${html.join([['clean', '光盤'], ['little', '剩一點'], ['half', '剩不少'], ['most', '剩一半以上']].map(([lv, l]) => html`
                    <div class="stat stat-${lv}"><span class="stat-n">${ps.byLevel[lv] || 0}</span><span>${l}</span></div>`))}
            </div>
            <p class="field-hint">辨識錯了或模型沒接上時，直接在名冊的「餐盤」欄選結果；幣會自動補或收回差額。</p>
        </section>

        <section class="detail-block">
            <h4>👥 學生名冊 <small>${d.students.length} 人</small></h4>
            <div class="table-scroll"><table class="data-table roster-table">
                <thead><tr><th>座號</th><th>姓名</th><th>帳號</th><th class="num">ESG</th><th>餐盤（${d.date.slice(5)}）</th><th></th></tr></thead>
                <tbody>${html.join(d.students.map((s) => html`
                    <tr class="${s.isActive ? '' : 'inactive'}">
                        <td>${s.seatNo || '—'}</td>
                        <td>${s.displayName}${s.isLunchLeader ? html` <span class="badge badge-leader">午餐長</span>` : ''}${s.isActive ? '' : html` <span class="badge badge-muted">停用</span>`}</td>
                        <td>${s.account || ''}</td>
                        <td class="num">${s.esgCoin}</td>
                        <td>
                            ${plateBadge(s.plate)}${s.plate ? html` <small>${s.plate.leftoverPct}%</small>` : ''}
                            <select class="mini-select" data-change="quickPlate" data-user-id="${s.userId}" aria-label="更正餐盤結果">${plateLevelOptions()}</select>
                        </td>
                        <td><button class="secondary-btn small" data-action="openUser" data-user-id="${s.userId}">管理</button></td>
                    </tr>`)) || html`<tr><td colspan="6">這個班級還沒有學生</td></tr>`}
                </tbody>
            </table></div>

            <details class="inline-details">
                <summary>＋ 在這班新增學生</summary>
                <div class="inline-form">
                    <label>帳號 <input type="text" id="addStudentAccount" placeholder="例如 stu302-05"></label>
                    <label>姓名 <input type="text" id="addStudentName"></label>
                    <label>座號 <input type="text" id="addStudentSeat" placeholder="05"></label>
                    <label>初始密碼 <input type="text" id="addStudentPassword" placeholder="預設跟帳號一樣" autocomplete="off" maxlength="64"></label>
                    <button data-action="addStudentToClass">建立</button>
                </div>
            </details>
        </section>

        ${d.others.length ? html`
        <section class="detail-block">
            <h4>其他掛在這班的帳號</h4>
            <ul class="plain-list">${html.join(d.others.map((u) => html`
                <li>${u.displayName} <span class="badge badge-muted">${u.roleLabel}</span>
                    <button class="secondary-btn small" data-action="openUser" data-user-id="${u.userId}">管理</button></li>`))}
            </ul>
        </section>` : ''}`);
}

async function changeClassDate(el) {
    adminState.date = el.value || todayStr();
    await loadClassDetail();
}

function toggleClassEdit() {
    const f = $id('classEditForm');
    if (f) f.classList.toggle('hidden');
}

async function saveClassEdit() {
    const data = await adminCall('PATCH', `/admin/classes/${encodeURIComponent(adminState.classId)}`, {
        grade: $id('editClassGrade').value,
        name: $id('editClassName').value,
        headcount: Number($id('editClassHeadcount').value),
    });
    if (data) { await loadClassPicker(); await loadClassDetail(); }
}

async function deleteClass() {
    const c = adminState.detail && adminState.detail.class;
    if (c) await openDeleteDialog('class', c.classId);
}

async function setClassTeacher() {
    const userId = $id('classTeacherPick').value;
    if (!userId) return notify('請先選一位老師', false);
    if (await adminCall('POST', `/admin/classes/${encodeURIComponent(adminState.classId)}/teacher`, { userId })) {
        adminState.teachers = null;
        await loadClassDetail();
    }
}

async function clearClassTeacher() {
    if (!confirm('確定清除這班的導師？')) return;
    if (await adminCall('DELETE', `/admin/classes/${encodeURIComponent(adminState.classId)}/teacher`)) await loadClassDetail();
}

async function setClassLeader() {
    const userId = $id('classLeaderPick').value;
    if (!userId) return notify('請先選一位學生', false);
    if (await adminCall('POST', `/admin/classes/${encodeURIComponent(adminState.classId)}/lunch-leader`, { userId })) {
        await loadClassPicker();
        await loadClassDetail();
    }
}

async function clearClassLeader() {
    if (!confirm('確定清除這班的午餐長？清除後這班只有導師與管理員能稱重。')) return;
    if (await adminCall('DELETE', `/admin/classes/${encodeURIComponent(adminState.classId)}/lunch-leader`)) {
        await loadClassPicker();
        await loadClassDetail();
    }
}

async function addStudentToClass() {
    const data = await adminCall('POST', '/admin/users', {
        role: 'student',
        classId: adminState.classId,
        account: ($id('addStudentAccount').value || '').trim(),
        displayName: ($id('addStudentName').value || '').trim(),
        seatNo: ($id('addStudentSeat').value || '').trim(),
        password: $id('addStudentPassword').value || '',
    });
    if (data) { await loadClassPicker(); await loadClassDetail(); }
}

/** 名冊上直接更正某位學生這天的餐盤結果。 */
async function quickPlate(el) {
    const level = el.value;
    const userId = el.dataset.userId;
    if (!level) return;
    const date = adminState.date || todayStr();
    let data;
    if (level === '__clear') {
        if (!confirm(`清除 ${date} 的結果？會收回當初發的幣，學生可以重拍（當天才有意義）。`)) { el.value = ''; return; }
        data = await adminCall('DELETE', `/admin/users/${encodeURIComponent(userId)}/plates/${date}`);
    } else {
        data = await adminCall('PUT', `/admin/users/${encodeURIComponent(userId)}/plates/${date}`, { level, note: '管理員在班級名冊更正' });
    }
    el.value = '';
    if (data) await loadClassDetail();
}

// ── 班級：這天的剩食紀錄（所有菜色合併稱重；任何班、任何日期）──────────────

const SCALE_LABEL = {
    ok: '穩定', unstable: '還在晃', no_load: '秤上沒有東西', offline: '秤離線', overload: '超出量程', disabled: '這班沒有綁秤',
};

async function loadClassWeighing() {
    const box = $id('adminWeighBox');
    if (!box) return;
    const q = `classId=${encodeURIComponent(adminState.classId)}&date=${adminState.date}`;
    const data = await adminCall('GET', `/record/weigh-queue?${q}`, null, { quiet: true });
    if (!data) { setHtml(box, html`<p class="field-hint">載入失敗</p>`); return; }
    if (!data.menuReady || data.problem) {
        setHtml(box, html`<p class="field-hint">${data.problem || '這天沒有菜單（或不供餐），不需要記錄。'}</p>`);
        return;
    }
    const s = data.scale || {};
    const rec = data.recorded;
    const scaleLine = data.mode === 'scale'
        ? html`　秤：${SCALE_LABEL[s.state] || s.state || '—'}${s.netG !== null && s.netG !== undefined ? `（${Math.round(s.netG)} g）` : ''}
               ${data.tare && data.tare.ok ? html`，廚餘桶 ${data.tare.tareG} g` : html`，<strong>廚餘桶還沒設定空桶重</strong>`}`
        : '';
    setHtml(box, html`
        <p class="field-hint">記錄方式：<strong>${data.modeLabel}</strong>${scaleLine}　供餐 ${data.servings} 份${data.absent ? `（缺席 ${data.absent} 人）` : ''}</p>
        ${rec ? html`<p>這天全班剩食 <strong>${rec.leftoverG}</strong> g（人均 ${rec.perCapitaG === null ? '—' : rec.perCapitaG} g）
                <small class="field-hint">${rec.methodLabel}・${fmtAt(rec.weighedAt)}</small></p>`
            : html`<p class="field-hint">這天還沒記錄。</p>`}
        <div class="weigh-ops">
            ${data.mode === 'scale' ? html`<button class="small" data-action="adminWeighScale" ${data.tare && data.tare.ok ? '' : 'disabled'}>讀秤記錄</button>` : ''}
            <input type="number" class="mini-input" min="0" step="1" placeholder="剩食 g" id="adminWeighManualG" aria-label="全班剩食重量（公克，不含桶子）">
            <button class="secondary-btn small" data-action="adminWeighManual">${data.mode === 'scale' ? '代為手動輸入' : '手動輸入'}</button>
            <button class="secondary-btn small" data-action="adminWeighEmptied">全部吃光</button>
            ${rec ? html`<button class="danger-btn small" data-action="adminResetWeigh">清除這天</button>` : ''}
        </div>
        <p class="field-hint">手動輸入填的是剩食公克數，不含桶子。再記一次會覆蓋這天原本的紀錄。</p>`);
}

const weighBody = (extra) => ({ classId: adminState.classId, date: adminState.date, ...extra });

async function adminWeighScale() {
    if (await adminCall('POST', '/record/weigh', weighBody({}))) await loadClassDetail();
}

async function adminWeighManual() {
    const input = $id('adminWeighManualG');
    const v = input ? input.value.trim() : '';
    if (v === '') return notify('請先填全班剩食重量（公克，不含桶子）', false);
    if (await adminCall('POST', '/record/weigh', weighBody({ leftoverG: Number(v) }))) await loadClassDetail();
    return null;
}

async function adminWeighEmptied() {
    if (!confirm(`確定這班 ${adminState.date} 全部吃光？會記為 0 g。`)) return;
    if (await adminCall('POST', '/record/weigh', weighBody({ emptied: true }))) await loadClassDetail();
}

async function adminResetWeigh() {
    if (!confirm(`確定清除這班 ${adminState.date} 的剩食紀錄？`)) return;
    const q = `classId=${encodeURIComponent(adminState.classId)}&date=${adminState.date}`;
    if (await adminCall('DELETE', `/record/session?${q}`)) await loadClassDetail();
}

// ── 帳號：搜尋與瀏覽 ─────────────────────────────────────────────

async function searchUsers() {
    adminState.users = {
        q: (($id('userSearch') || {}).value || '').trim(),
        role: ($id('userRoleFilter') || {}).value || '',
        pages: [null],
        page: 0,
    };
    await loadUserPage();
}

async function userPage(el) {
    const st = adminState.users;
    st.page = Math.max(0, st.page + Number(el.dataset.step));
    await loadUserPage();
}

// 換角色篩選會立刻搜一次、接著按「搜尋」又一次；先發的若比較晚回來，
// 會把新結果蓋成舊的。只採用最後一次請求的結果。
let userPageSeq = 0;

async function loadUserPage() {
    const box = $id('userResults');
    const st = adminState.users;
    if (!box) return;
    const seq = ++userPageSeq;
    if (!st.q && !st.role) {
        setHtml(box, html`<p class="field-hint">輸入關鍵字搜尋，或選一個角色瀏覽。</p>`);
        return;
    }
    const params = new URLSearchParams();
    if (st.q) params.set('q', st.q);
    if (st.role) params.set('role', st.role);
    if (!st.q && st.pages[st.page]) params.set('after', st.pages[st.page]);
    const data = await adminCall('GET', '/admin/users?' + params.toString(), null, { quiet: true });
    if (seq !== userPageSeq || st !== adminState.users) return;
    if (!data) return;
    if (data.next) st.pages[st.page + 1] = data.next;

    const head = data.mode === 'search'
        ? `找到 ${data.users.length} 筆${data.truncated ? '（只顯示前 30 筆，請輸入更完整的關鍵字）' : ''}`
        : `共 ${data.total} 筆，第 ${st.page + 1} 頁`;
    setHtml(box, html`
        <p class="field-hint">${head}</p>
        ${data.users.length ? html`
        <div class="table-scroll"><table class="data-table">
            <thead><tr><th>姓名</th><th>角色</th><th>帳號</th><th>班級</th><th class="num">ESG</th><th></th></tr></thead>
            <tbody>${html.join(data.users.map((u) => html`
                <tr class="${u.isActive ? '' : 'inactive'}">
                    <td>${u.displayName}${u.isActive ? '' : html` <span class="badge badge-muted">停用</span>`}</td>
                    <td>${u.roleLabel}</td>
                    <td>${u.account || u.email || ''}</td>
                    <td>${u.classLabel || '—'}${u.seatNo ? html` <small>${u.seatNo} 號</small>` : ''}</td>
                    <td class="num">${u.esgCoin == null ? '—' : u.esgCoin}</td>
                    <td><button class="secondary-btn small" data-action="openUser" data-user-id="${u.userId}">管理</button></td>
                </tr>`))}
            </tbody>
        </table></div>` : html`<p class="field-hint">沒有符合的帳號</p>`}
        ${data.mode === 'list' ? html`
        <div class="pager">
            <button class="secondary-btn small" data-action="userPage" data-step="-1" ${st.page === 0 ? 'disabled' : ''}>上一頁</button>
            <button class="secondary-btn small" data-action="userPage" data-step="1" ${data.next ? '' : 'disabled'}>下一頁</button>
        </div>` : ''}`);
}

function toggleNewUser() {
    const f = $id('newUserForm');
    if (f) f.classList.toggle('hidden');
    syncNewUserFields();
}

/** 學生要班級＋座號；老師可選班級；技術員與管理員都不需要。 */
function syncNewUserFields() {
    const role = ($id('newUserRole') || {}).value || 'student';
    const cls = $id('newUserClassField');
    const seat = $id('newUserSeatField');
    if (cls) cls.classList.toggle('hidden', !['student', 'teacher'].includes(role));
    if (seat) seat.classList.toggle('hidden', role !== 'student');
}

async function createUserByAdmin() {
    const role = $id('newUserRole').value;
    const result = $id('newUserResult');
    const data = await adminCall('POST', '/admin/users', {
        role,
        account: ($id('newUserAccount').value || '').trim(),
        displayName: ($id('newUserName').value || '').trim(),
        password: $id('newUserPassword').value || '',
        classId: ['student', 'teacher'].includes(role) ? $id('newUserClass').value || undefined : undefined,
        seatNo: role === 'student' ? ($id('newUserSeat').value || '').trim() : undefined,
    });
    result.className = 'verify-result ' + (data ? 'ok' : 'error');
    result.textContent = data ? data.message : '';
    if (!data) return;
    ['newUserAccount', 'newUserName', 'newUserPassword', 'newUserSeat'].forEach((id) => { $id(id).value = ''; });
    if (role === 'teacher') adminState.teachers = null;
    await openUserById(data.user.userId);
}

// ── 帳號操作面板（依角色）─────────────────────────────────────────

async function openUser(el) {
    await openUserById(el.dataset.userId);
}

async function openUserById(userId) {
    adminState.drawerUserId = userId;
    $id('userDrawer').classList.remove('hidden');
    document.body.classList.add('drawer-open');
    setHtml($id('userDrawerBody'), html`<p class="field-hint">載入中...</p>`);
    await ensureClassList();
    await loadUserDrawer();
}

function closeUserDrawer() {
    adminState.drawerUserId = null;
    $id('userDrawer').classList.add('hidden');
    document.body.classList.remove('drawer-open');
}

// Esc 關閉面板（刪除確認開著時先關它；在密碼欄按 Enter 就是確認刪除）
document.addEventListener('keydown', (e) => {
    const dlg = $id('deleteDialog');
    if (dlg && !dlg.classList.contains('hidden')) {
        if (e.key === 'Escape') closeDeleteDialog();
        if (e.key === 'Enter' && e.target && e.target.id === 'deletePassword') { e.preventDefault(); confirmDelete(); }
        return;
    }
    if (e.key === 'Escape' && adminState.drawerUserId) closeUserDrawer();
});

// 面板上的操作都對 adminState.drawerUserId 送出；快速換人時舊的回應不能畫上去，
// 否則看著 A 的資料、調的卻是 B 的幣。
let drawerSeq = 0;

async function loadUserDrawer() {
    const id = adminState.drawerUserId;
    if (!id) return;
    const seq = ++drawerSeq;
    const data = await adminCall('GET', `/admin/users/${encodeURIComponent(id)}`, null, { quiet: true });
    if (seq !== drawerSeq || id !== adminState.drawerUserId) return;
    if (!data) { closeUserDrawer(); return; }
    renderUserDrawer(data);
}

/** 抽屜裡的操作做完後：面板、班級名冊、搜尋結果都要跟著更新。 */
async function afterUserChange() {
    await loadUserDrawer();
    if (adminState.tab === 'classes' && adminState.classId) await loadClassDetail();
    if (adminState.tab === 'users') await loadUserPage();
}

function renderUserDrawer(d) {
    adminState.drawerData = d;
    const u = d.user;
    const roleOpts = html.join([['student', '學生'], ['teacher', '老師'], ['technician', '技術員'], ['admin', '管理員']]
        .map(([v, l]) => opt(v, l, u.role === v)));
    const classOpts = html`${opt('', '（沒有班級）')}${html.join(adminState.classes.map((c) => opt(c.classId, c.label, c.classId === u.classId)))}`;
    const canMove = ['student', 'teacher'].includes(u.role);

    let roleSections = '';
    if (u.role === 'student') {
        roleSections = html`${roleSections}${html`
        <section class="drawer-section">
            <h4>💰 ESG 幣 <span class="big-number">${u.esgCoin}</span></h4>
            <div class="inline-form">
                <label>調整 <input type="number" id="coinDelta" step="1" placeholder="+10 或 -5"></label>
                <label class="grow">原因 <input type="text" id="coinReason" maxlength="100" placeholder="會記在總帳上"></label>
                <button class="small" data-action="adjustUserCoins">調整</button>
            </div>
            ${(d.ledger || []).length ? html`
            <div class="table-scroll"><table class="data-table compact">
                <thead><tr><th>日期</th><th>內容</th><th class="num">ESG</th></tr></thead>
                <tbody>${html.join(d.ledger.map((t) => html`
                    <tr><td>${t.date || ''}</td>
                        <td>${t.reason || ''}${t.source ? html` <small>${t.source}</small>` : ''}</td>
                        <td class="num ${t.amount < 0 ? 'neg' : 'pos'}">${t.amount > 0 ? '+' : ''}${t.amount}</td></tr>`))}
                </tbody>
            </table></div>` : html`<p class="field-hint">還沒有任何幣的紀錄</p>`}
        </section>

        <section class="drawer-section">
            <h4>📷 餐盤紀錄（近 14 天）</h4>
            ${(d.plates || []).length ? html`
            <div class="table-scroll"><table class="data-table compact">
                <thead><tr><th>日期</th><th>結果</th><th class="num">ESG</th><th>更正</th></tr></thead>
                <tbody>${html.join(d.plates.map((p) => html`
                    <tr><td>${p.date}</td>
                        <td>${plateBadge(p)} <small>${p.leftoverPct}%${p.source === 'admin' ? ' · 已更正' : ''}</small></td>
                        <td class="num">${p.coinsAwarded}</td>
                        <td><select class="mini-select" data-change="drawerPlate" data-date="${p.date}">${plateLevelOptions()}</select></td></tr>`))}
                </tbody>
            </table></div>` : html`<p class="field-hint">近 14 天沒有餐盤紀錄</p>`}
            <div class="inline-form">
                <label>補登日期 <input type="date" id="plateAddDate" max="${todayStr()}" value="${todayStr()}"></label>
                <label>結果 <select id="plateAddLevel">${html.join(PLATE_LEVELS.map(([v, l]) => opt(v, l)))}</select></label>
                <label class="grow">原因 <input type="text" id="plateAddNote" maxlength="100" placeholder="例如：秤／相機故障，老師口頭確認"></label>
                <button class="small" data-action="addPlateResult">標記</button>
            </div>
        </section>

        <section class="drawer-section">
            <h4>🍳 午餐長</h4>
            ${u.isLunchLeader ? html`<p>是 ${(d.class && d.class.label) || ''}的午餐長。</p><button class="secondary-btn small" data-action="drawerClearLeader">取消午餐長</button>` : (u.classId ? html`<button class="small" data-action="drawerSetLeader">設為本班午餐長</button>` : html`<p class="field-hint">先指定班級才能當午餐長</p>`)}
        </section>

        <section class="drawer-section">
            <h4>👨‍👩‍👧 家長</h4>
            ${(d.parents || []).length ? html.join(d.parents.map((p) => html`
                <p>${p.displayName} <small>${p.account || ''}</small>
                   <button class="secondary-btn small" data-action="openUser" data-user-id="${p.userId}">管理家長</button></p>`)) : html`<p class="field-hint">還沒有綁定家長（家長自行註冊時會驗證孩子資料）</p>`}
        </section>`}`;
    }

    if (u.role === 'parent') {
        const s = d.boundStudent;
        roleSections = html`${roleSections}${html`
        <section class="drawer-section">
            <h4>🧒 綁定的孩子</h4>
            ${s ? (s.missing ? html`<p class="field-hint">綁定的學生已不存在，請重新綁定</p>` : html`<p>${s.displayName} <small>${s.classLabel || ''} ${s.seatNo || ''} 號 · ${s.account || ''}</small>
                    <button class="secondary-btn small" data-action="openUser" data-user-id="${s.userId}">管理孩子</button></p>`) : html`<p class="field-hint">還沒有綁定</p>`}
            <div class="inline-form">
                <label class="grow">改綁學生帳號 <input type="text" id="bindStudentAccount" placeholder="例如 stu302-02"></label>
                <button class="small" data-action="bindParentStudent">綁定</button>
                ${s ? html`<button class="secondary-btn small" data-action="unbindParentStudent">解除綁定</button>` : ''}
            </div>
            <p class="field-hint">一位學生只能綁一位家長；學生已經被別人綁定時要先解除那邊。</p>
        </section>`}`;
    }

    if (u.role === 'teacher') {
        roleSections = html`${roleSections}${html`
        <section class="drawer-section">
            <h4>👩‍🏫 導師</h4>
            <p>${(d.homeroomOf || []).length ? html`目前是 ${html.join(d.homeroomOf.map((c) => c.label), '、')} 的導師` : '目前不是任何班的導師'}</p>
            <div class="inline-form">
                <label class="grow">設為導師 <select id="homeroomPick">${html.join(adminState.classes.map((c) => opt(c.classId, c.label, c.classId === u.classId)))}</select></label>
                <button class="small" data-action="drawerSetHomeroom">設定</button>
            </div>
            <p class="field-hint">一位老師只當一個班的導師；設定新班級時原本帶的班會自動清掉。</p>
        </section>`}`;
    }

    setHtml($id('userDrawerBody'), html`
        <header class="drawer-head">
            <h3 id="userDrawerTitle">${u.displayName}</h3>
            <p>
                <span class="badge">${u.roleLabel}</span>
                ${u.isLunchLeader ? html`<span class="badge badge-leader">午餐長</span>` : ''}
                ${u.isActive ? '' : html`<span class="badge badge-muted">停用中</span>`}
            </p>
            <p class="field-hint">${u.account || u.email || ''}${d.class ? html` · ${d.class.label || d.class.classId}` : ''}${u.seatNo ? html` ${u.seatNo} 號` : ''}
                ${d.class && d.class.missing ? html`　<strong>⚠️ 班級不存在，請重新指定</strong>` : ''}</p>
        </header>

        <section class="drawer-section">
            <h4>基本資料</h4>
            <div class="inline-form">
                <label class="grow">姓名 <input type="text" id="editUserName" value="${u.displayName}"></label>
                ${u.role === 'parent' ? '' : html`<label>角色 <select id="editUserRole">${roleOpts}</select></label>`}
                ${canMove || u.role === 'student' ? html`<label>班級 <select id="editUserClass">${classOpts}</select></label>` : ''}
                ${u.role === 'student' ? html`<label>座號 <input type="text" id="editUserSeat" value="${u.seatNo || ''}" size="4"></label>` : ''}
                <button class="small" data-action="saveUserBasics">儲存</button>
            </div>
            <div class="inline-form">
                <label class="grow">新密碼 <input type="text" id="editUserPassword" placeholder="${u.role === 'student' ? '例如跟帳號一樣，登入後要改' : '至少 8 個字元，登入後要改'}" autocomplete="off" maxlength="64"></label>
                <button class="secondary-btn small" data-action="resetUserPassword">重設密碼</button>
            </div>
            <p class="field-hint">${passwordStatus(d.password)}</p>
            <div class="card-actions">
                <button class="secondary-btn small" data-action="toggleDrawerUserActive" data-active="${u.isActive ? 'false' : 'true'}">${u.isActive ? '停用帳號' : '啟用帳號'}</button>
                <button class="danger-btn small" data-action="deleteDrawerUser">刪除帳號</button>
            </div>
        </section>
        ${roleSections}
        <p class="field-hint">最後登入：${d.lastLoginAt ? new Date(d.lastLoginAt).toLocaleString('zh-TW') : '—'}</p>`);
}

const drawerUrl = (suffix = '') => `/admin/users/${encodeURIComponent(adminState.drawerUserId)}${suffix}`;

async function saveUserBasics() {
    const body = { displayName: ($id('editUserName').value || '').trim() };
    if ($id('editUserRole')) body.role = $id('editUserRole').value;
    if ($id('editUserClass')) body.classId = $id('editUserClass').value || null;
    if ($id('editUserSeat')) body.seatNo = ($id('editUserSeat').value || '').trim();
    if (await adminCall('PATCH', drawerUrl(), body)) {
        adminState.teachers = null;
        await ensureClassList(true);
        await afterUserChange();
    }
}

/** 帳號面板上的密碼狀態：有沒有密碼、最近一次是誰設的、換掉學校給的了沒（雜湊本身不會傳到前端）。 */
function passwordStatus(p) {
    if (!p) return '';
    if (!p.set) return '⚠️ 這個帳號沒有密碼，登不進來。學生可以在試算表填密碼後同步，或直接在這裡設定。';
    const by = { sheet: '試算表名冊同步', admin: '管理員', console: '伺服器上的建立管理員指令', self: '本人' }[p.by] || '建立帳號時';
    return `密碼由${by}設定${p.at ? '（' + new Date(p.at).toLocaleString('zh-TW') + '）' : ''}。`
        // 【暫停】首次登入強制改密碼：原本是「還沒換掉學校給的密碼：下次登入要先設定新密碼。」
        // 與「…都會登出，下次登入要再設定新密碼。」
        + (p.mustChange ? '還在用學校給的密碼。' : '')
        + '重設（忘記密碼時）後，這個帳號在所有裝置上的登入都會登出。'
        + (p.by === 'sheet' || p.by === 'self' ? '試算表上的密碼格沒改的話，下次同步不會蓋掉現在的密碼。' : '');
}

async function resetUserPassword() {
    const password = $id('editUserPassword').value || '';
    // 規則看身分（學生可以用跟帳號一樣的初始密碼），由後端檢查
    if (!password) return notify('請輸入新密碼', false);
    if (await adminCall('PATCH', drawerUrl(), { password })) {
        $id('editUserPassword').value = '';
        // 重設的是自己：這張登入已經失效，下一個請求會帶回登入畫面
        if (currentUser && adminState.drawerUserId === currentUser.uid) return;
        await loadUserDrawer();
    }
}

async function toggleDrawerUserActive(el) {
    const isActive = el.dataset.active === 'true';
    if (!confirm(isActive ? '確定啟用這個帳號？' : '確定停用這個帳號？停用後無法登入，但資料都會保留。')) return;
    if (await adminCall('PATCH', drawerUrl(), { isActive })) await afterUserChange();
}

async function deleteDrawerUser() {
    if (adminState.drawerUserId) await openDeleteDialog('user', adminState.drawerUserId);
}

// ── 刪除帳號／班級：先列出會刪掉什麼，再輸入自己的密碼 ───────────────────
//
// 刪除會連同所有相關資料一起刪（見 backend/lib/deletion.js），救不回來。
// 只是不想讓人登入，請用「停用帳號」，資料會留著。

let pendingDelete = null;      // { kind: 'user' | 'class' | 'records', url, body? }

const recordItems = (rows, prefix = '') => html.join(rows.map((r) =>
    html`<li>${prefix}${prefix && /^[A-Za-z]/.test(r.label) ? ' ' : ''}${r.label} ${r.count} 筆</li>`));
const classLabelOf = (id) => ((adminState.classes || []).find((c) => c.classId === id) || {}).label || id;

function userDeletePreview(p) {
    const t = p.target;
    return html`
        <p class="delete-warn">這個動作無法復原。下面的資料會永久刪除：</p>
        <ul class="delete-list">
            <li>帳號：<strong>${t.displayName || '（未命名）'}</strong>（${t.account || '沒有帳號'}・${p.roleLabel}）</li>
            ${p.balance ? html`<li>ESG 幣餘額 <strong>${p.balance}</strong> 一併作廢</li>` : ''}
            ${recordItems(p.records)}
            ${html.join(p.parents.map((x) => html`<li>綁定的家長帳號 <strong>${x.displayName}</strong>（${x.account || '—'}）與他的紀錄</li>`))}
        </ul>
        ${p.records.length ? '' : html`<p class="field-hint">這個帳號沒有任何活動紀錄。</p>`}
        ${p.pendingRewards ? html`<p class="field-hint">有 ${p.pendingRewards} 件獎品還沒領：會一併取消，庫存補回。</p>` : ''}
        ${p.unassigned.length ? html`<p class="field-hint">會一併清掉他的身分：${html.join(p.unassigned.map((u) => html`${classLabelOf(u.classId)}的${u.as}`), '、')}</p>` : ''}
        <p class="field-hint">只是不想讓他登入？按「取消」，改用「停用帳號」，資料會留著。</p>`;
}

function classDeletePreview(p) {
    return html`
        <p class="delete-warn">這個動作無法復原。下面的資料會永久刪除：</p>
        <ul class="delete-list">
            <li>班級：<strong>${p.label}</strong>（${p.target.classId}）</li>
            ${p.students ? html`<li><strong>${p.students}</strong> 位學生的帳號${p.parents ? html`，與綁定他們的 <strong>${p.parents}</strong> 位家長帳號` : ''}</li>` : ''}
            ${p.balance ? html`<li>學生的 ESG 幣餘額共 <strong>${p.balance}</strong> 一併作廢</li>` : ''}
            ${recordItems(p.studentRecords, '學生的')}
            ${recordItems(p.classRecords)}
        </ul>
        ${p.kept.length ? html`<p class="field-hint">這些帳號保留，只是班級會清空：${html.join(p.kept.map((k) => k.displayName || k.account), '、')}</p>` : ''}
        ${p.devices ? html`<p class="field-hint">綁在這班的 ${p.devices} 台秤會解除綁定（裝置本身保留）。</p>` : ''}`;
}

async function openDeleteDialog(kind, id) {
    const url = kind === 'user' ? `/admin/users/${encodeURIComponent(id)}` : `/admin/classes/${encodeURIComponent(id)}`;
    const p = await adminCall('GET', `${url}/deletion-preview`, null, { quiet: true });
    if (!p) return;
    if (p.self) return notify('不能刪除自己的帳號', false);
    pendingDelete = { kind, url };
    $id('deleteDialogTitle').textContent = kind === 'user'
        ? `刪除帳號「${p.target.displayName || p.target.account || ''}」`
        : `刪除班級「${p.label}」`;
    setHtml($id('deleteDialogBody'), kind === 'user' ? userDeletePreview(p) : classDeletePreview(p));
    const input = $id('deletePassword');
    input.value = '';
    $id('deleteResult').className = 'verify-result hidden';
    $id('deleteResult').textContent = '';
    $id('deleteConfirmBtn').disabled = false;
    $id('deleteDialog').classList.remove('hidden');
    input.focus();
}

function closeDeleteDialog() {
    pendingDelete = null;
    const input = $id('deletePassword');
    if (input) input.value = '';
    const dlg = $id('deleteDialog');
    if (dlg) dlg.classList.add('hidden');
}

async function confirmDelete() {
    const job = pendingDelete;
    if (!job) return;
    const input = $id('deletePassword');
    const result = $id('deleteResult');
    const btn = $id('deleteConfirmBtn');
    const say = (msg) => { result.className = 'verify-result error'; result.textContent = '⚠️ ' + msg; };
    if (!input.value) { say('請輸入你自己的密碼'); input.focus(); return; }
    if (btn.disabled) return;
    btn.disabled = true;
    result.className = 'verify-result';
    result.textContent = '刪除中…（資料多的時候要一點時間，請不要關掉頁面）';
    try {
        const d = await apiRequest(job.url, 'DELETE', { ...(job.body || {}), password: input.value });
        input.value = '';
        if (!d.success) { say(d.message || '刪除失敗'); input.focus(); return; }
        if (pendingDelete === job) closeDeleteDialog();
        notify(d.message);
        adminState.teachers = null;
        if (job.kind === 'records') {
            const out = $id('purgeResult');
            if (out) { out.className = 'verify-result ok'; out.textContent = '✅ ' + d.message; }
        } else if (job.kind === 'user') {
            closeUserDrawer();
            if (adminState.tab === 'classes' && adminState.classId) await loadClassDetail();
            if (adminState.tab === 'users') await loadUserPage();
        } else {
            adminState.classId = null;
            setHtml($id('classDetail'), html`<p class="empty-state">從班級清單選一個班</p>`);
            await loadClassPicker();
        }
    } catch (error) {
        say('刪除失敗：' + (error.message || '請稍後再試'));
    } finally {
        btn.disabled = false;
    }
}

// ── 依日期清除紀錄（資料檢查分頁）：一樣先列出會刪幾筆，再輸入自己的密碼 ─────────
// 規則見 backend/lib/purge.js：還沒發放的獎品保留；ESG 幣的餘額與總帳不動。

function purgePreviewBody(p) {
    const kept = (x) => (x.kept ? html`（${x.kept} 筆還沒發放，保留）` : '');
    return html`
        <p class="delete-warn">這個動作無法復原。${p.from} 到 ${p.to}（${p.days} 天）的這些紀錄會永久刪除：</p>
        <ul class="delete-list">
            ${html.join(p.kinds.map((k) => html`<li><strong>${k.label}</strong> ${k.total} 筆${k.parts.length > 1
                ? html`：${html.join(k.parts.map((x) => html`${x.label} ${x.count} 筆${kept(x)}`), '、')}`
                : kept(k.parts[0] || {})}</li>`))}
        </ul>
        <p class="field-hint">ESG 幣的餘額與總帳不動，已經發的幣不會收回。</p>
        ${p.redo.length ? html`<p class="field-hint"><strong>範圍包含今天。</strong>${html.join(p.redo, '；')}。</p>` : ''}`;
}

async function purgePreview() {
    const from = $id('purgeFrom').value;
    const to = $id('purgeTo').value;
    const kinds = Array.from(document.querySelectorAll('input[name="purgeKind"]:checked'), (x) => x.value);
    const out = $id('purgeResult');
    const say = (msg, ok = false) => { out.className = `verify-result ${ok ? 'ok' : 'error'}`; out.textContent = msg; };
    if (!from || !to) return say('⚠️ 請選開始與結束日期');
    if (from > to) return say('⚠️ 開始日期不能晚於結束日期');
    if (!kinds.length) return say('⚠️ 請至少勾一種要清除的紀錄');
    out.className = 'verify-result';
    out.textContent = '計算中…';
    const q = new URLSearchParams({ from, to, kinds: kinds.join(',') });
    const p = await adminCall('GET', `/admin/records/purge-preview?${q}`, null, { quiet: true });
    if (!p) { out.textContent = ''; return undefined; }
    if (!p.total) return say(`${from} 到 ${to} 沒有可以清除的紀錄${p.kept ? `（${p.kept} 筆還沒發放的獎品紀錄會保留）` : ''}`, true);
    out.textContent = '';
    pendingDelete = { kind: 'records', url: '/admin/records', body: { from, to, kinds } };
    $id('deleteDialogTitle').textContent = `清除 ${from} 到 ${to} 的紀錄（共 ${p.total} 筆）`;
    setHtml($id('deleteDialogBody'), purgePreviewBody(p));
    const input = $id('deletePassword');
    input.value = '';
    $id('deleteResult').className = 'verify-result hidden';
    $id('deleteResult').textContent = '';
    $id('deleteConfirmBtn').disabled = false;
    $id('deleteDialog').classList.remove('hidden');
    input.focus();
    return undefined;
}

async function adjustUserCoins() {
    const amount = Number($id('coinDelta').value);
    const reason = ($id('coinReason').value || '').trim();
    if (!amount) return notify('請填調整量（正數加、負數扣）', false);
    if (!reason) return notify('請寫下原因，會記在總帳上', false);
    if (await adminCall('POST', drawerUrl('/coins'), { amount, reason })) await afterUserChange();
}

async function drawerPlate(el) {
    const level = el.value;
    if (!level) return;
    const date = el.dataset.date;
    let ok;
    if (level === '__clear') {
        ok = confirm(`清除 ${date} 的結果？會收回當初發的幣。`)
            && await adminCall('DELETE', drawerUrl(`/plates/${date}`));
    } else {
        ok = await adminCall('PUT', drawerUrl(`/plates/${date}`), { level, note: '管理員在帳號面板更正' });
    }
    el.value = '';
    if (ok) await afterUserChange();
}

async function addPlateResult() {
    const date = $id('plateAddDate').value;
    const level = $id('plateAddLevel').value;
    if (!date || !level) return notify('請選日期與結果', false);
    if (await adminCall('PUT', drawerUrl(`/plates/${date}`), { level, note: ($id('plateAddNote').value || '').trim() })) {
        await afterUserChange();
    }
}

async function drawerSetLeader() {
    const cid = adminState.drawerData && adminState.drawerData.user.classId;
    if (!cid) return notify('這位學生沒有班級', false);
    if (await adminCall('POST', `/admin/classes/${encodeURIComponent(cid)}/lunch-leader`, { userId: adminState.drawerUserId })) {
        await ensureClassList(true);
        await afterUserChange();
    }
}

async function drawerClearLeader() {
    const cid = adminState.drawerData && adminState.drawerData.user.classId;
    if (!cid || !confirm('確定取消這位學生的午餐長？')) return;
    if (await adminCall('DELETE', `/admin/classes/${encodeURIComponent(cid)}/lunch-leader`)) {
        await ensureClassList(true);
        await afterUserChange();
    }
}

async function bindParentStudent() {
    const studentAccount = ($id('bindStudentAccount').value || '').trim();
    if (!studentAccount) return notify('請填學生帳號', false);
    if (await adminCall('PUT', drawerUrl('/binding'), { studentAccount })) await afterUserChange();
}

async function unbindParentStudent() {
    if (!confirm('確定解除綁定？家長之後簽到就不會幫孩子加幣。')) return;
    if (await adminCall('DELETE', drawerUrl('/binding'))) await afterUserChange();
}

async function drawerSetHomeroom() {
    const classId = $id('homeroomPick').value;
    if (!classId) return;
    if (await adminCall('POST', `/admin/classes/${encodeURIComponent(classId)}/teacher`, { userId: adminState.drawerUserId })) {
        adminState.teachers = null;
        await afterUserChange();
    }
}

// ── 資料檢查 ─────────────────────────────────────────────────────

async function runConsistency() {
    const box = $id('consistencyResult');
    if (!box) return;
    setHtml(box, html`<p class="field-hint">檢查中…</p>`);
    const data = await adminCall('GET', '/admin/consistency', null, { quiet: true });
    if (!data) { box.textContent = ''; return; }
    if (!data.total) {
        setHtml(box, html`<p class="verify-result ok">✅ 沒有發現不一致的資料</p>`);
        return;
    }
    setHtml(box, html`
        <p class="field-hint">共 ${data.total} 筆需要注意（${new Date(data.checkedAt).toLocaleTimeString('zh-TW')}）</p>
        ${html.join(data.groups.filter((g) => g.count).map((g) => html`
            <details class="health-group" open>
                <summary>
                    <strong>${g.label}</strong> <span class="badge">${g.count}</span>
                    ${g.fixable ? html`<button class="small" data-action="fixConsistency" data-type="${g.type}">修正 ${g.fixable} 筆</button>` : html`<span class="field-hint">需要人工處理</span>`}
                </summary>
                <p class="field-hint">${g.why}</p>
                <ul class="plain-list">${html.join(g.items.map((i) => html`
                    <li>${i.fixable ? '🔧' : '👀'} ${i.text}
                        ${i.userId ? html`<button class="secondary-btn small" data-action="openUser" data-user-id="${i.userId}">管理</button>` : ''}</li>`))}
                </ul>
                ${g.count > g.items.length ? html`<p class="field-hint">（只列出前 ${g.items.length} 筆）</p>` : ''}
            </details>`))}`);
}

async function fixConsistency(el) {
    if (!confirm('確定修正這一類的問題？')) return;
    const data = await adminCall('POST', '/admin/consistency/fix', { type: el.dataset.type }, { quiet: true });
    if (data) notify(`已修正 ${data.fixed} 筆`);
    await runConsistency();
}

async function checkBalances() {
    const box = $id('balanceResult');
    const classId = ($id('balanceClass') || {}).value;
    if (!box || !classId) return;
    setHtml(box, html`<p class="field-hint">核對中…</p>`);
    const data = await adminCall('GET', `/admin/consistency/balances?classId=${encodeURIComponent(classId)}`, null, { quiet: true });
    if (!data) { box.textContent = ''; return; }
    if (!data.mismatched.length) {
        setHtml(box, html`<p class="verify-result ok">✅ ${data.checked} 位學生的餘額都與總帳一致</p>`);
        return;
    }
    setHtml(box, html`
        <p class="field-hint">${data.checked} 位學生中有 ${data.mismatched.length} 位對不上</p>
        <div class="table-scroll"><table class="data-table compact">
            <thead><tr><th>座號</th><th>姓名</th><th class="num">餘額</th><th class="num">總帳加總</th><th class="num">差額</th></tr></thead>
            <tbody>${html.join(data.mismatched.map((r) => html`
                <tr><td>${r.seatNo || '—'}</td><td>${r.displayName}</td>
                    <td class="num">${r.balance}</td><td class="num">${r.ledgerSum}</td><td class="num">${r.diff > 0 ? '+' : ''}${r.diff}</td></tr>`))}
            </tbody>
        </table></div>
        <button class="small" data-action="fixBalances">補登對帳分錄（餘額不動）</button>`);
}

async function fixBalances() {
    const classId = ($id('balanceClass') || {}).value;
    if (!classId || !confirm('為每位對不上的學生補一筆「對帳」分錄，讓總帳加總等於餘額。學生看到的餘額不會變。')) return;
    const data = await adminCall('POST', '/admin/consistency/balances/fix', { classId }, { quiet: true });
    if (data) notify(`已補登 ${data.fixed} 筆對帳分錄`);
    await checkBalances();
}

// ── 註冊到 app.js 的事件委派 ─────────────────────────────────────
// ── 獎勵：兌換與抽獎的實體獎品 ────────────────────────────────────

let rewardView = 'pending';
const fmtAt = (iso) => (iso ? new Date(iso).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

async function loadAdminRewards(el) {
    if (el && el.dataset && el.dataset.view) rewardView = el.dataset.view;
    document.querySelectorAll('[data-action="loadAdminRewards"]').forEach((b) => b.classList.toggle('active', b.dataset.view === rewardView));
    const box = $id('adminRewardList');
    if (!box) return;
    setHtml(box, html`<p>載入中...</p>`);
    const d = await adminCall('GET', `/admin/rewards?view=${rewardView}`, null, { quiet: true });
    if (!d) { setHtml(box, html`<p>載入失敗</p>`); return; }
    if (!d.rewards.length) {
        setHtml(box, html`<p class="empty-state">${rewardView === 'pending' ? '目前沒有待處理的獎勵' : '還沒有處理紀錄'}</p>`);
        return;
    }
    setHtml(box, html`${(rewardView === 'pending' ? html`<p class="field-hint">共 ${d.rewards.length} 筆待處理，先成交的排前面。</p>` : '')}<div class="table-scroll"><table class="data-table reward-table">
            <thead><tr><th>成交時間</th><th>學生</th><th>班級</th><th>種類</th><th>品項</th><th class="num">ESG</th><th>狀態</th><th></th></tr></thead>
            <tbody>${html.join(d.rewards.map((r) => html`
                <tr>
                    <td>${fmtAt(r.at)}</td>
                    <td>${r.displayName || ''}<br><small>${r.account || ''}</small></td>
                    <td>${r.classLabel || ''}</td>
                    <td>${r.kindLabel}</td>
                    <td>${r.item || ''}</td>
                    <td class="num">${Number(r.cost) || 0}</td>
                    <td><span class="status-chip st-${r.status}">${r.statusLabel}</span>
                        ${r.handledByName ? html`<br><small>${r.handledByName}・${fmtAt(r.handledAt)}</small>` : ''}
                        ${r.note ? html`<br><small>${r.note}</small>` : ''}</td>
                    <td class="reward-actions">${r.status === 'pending' ? html`
                        <button class="small" data-action="fulfillReward" data-kind="${r.kind}" data-id="${r.id}">已發放</button>
                        ${r.kind === 'exchange' ? html`<button class="small danger-btn" data-action="cancelReward" data-kind="exchange" data-id="${r.id}" data-name="${r.item || ''}">取消並退幣</button>` : ''}` : ''}</td>
                </tr>`))}</tbody></table></div>`);
}

async function fulfillReward(el) {
    el.disabled = true;
    const d = await adminCall('PATCH', `/admin/rewards/${encodeURIComponent(el.dataset.kind)}/${encodeURIComponent(el.dataset.id)}`, { action: 'fulfill' });
    if (d) await loadAdminRewards(); else el.disabled = false;
}

async function cancelReward(el) {
    if (!confirm(`確定取消「${el.dataset.name}」？會退回這筆的 ESG 幣並補回庫存。`)) return;
    el.disabled = true;
    const d = await adminCall('PATCH', `/admin/rewards/exchange/${encodeURIComponent(el.dataset.id)}`, { action: 'cancel' });
    if (d) await loadAdminRewards(); else el.disabled = false;
}

// ── 家長分享的物資：確認收到 → 加入抽獎獎池（或婉拒）───────────────
//
// 跟獎品發放一樣當成正式紀錄：東西真的拿到手才「確認收到」，而且要填實收數量；
// 加入獎池時選等級與權重，庫存就是實收數量。每一步後端都會檢查狀態、記下誰做的、通知家長。

let donationView = 'pending';
const DONATION_CHIP_ADMIN = { pending: 'pending', received: 'fulfilled', stocked: 'fulfilled', declined: 'cancelled', withdrawn: 'cancelled' };

async function loadAdminDonations(el) {
    if (el && el.dataset && el.dataset.view) donationView = el.dataset.view;
    document.querySelectorAll('[data-action="loadAdminDonations"]').forEach((b) => b.classList.toggle('active', b.dataset.view === donationView));
    const box = $id('adminDonationList');
    if (!box) return;
    setHtml(box, html`<p>載入中...</p>`);
    const d = await adminCall('GET', `/admin/donations?view=${donationView}`, null, { quiet: true });
    if (!d) { setHtml(box, html`<p>載入失敗</p>`); return; }
    if (!d.donations.length) {
        setHtml(box, html`<p class="empty-state">${donationView === 'pending' ? '目前沒有待處理的分享物資' : '還沒有處理紀錄'}</p>`);
        return;
    }
    const tierOpts = html.join(Object.entries(d.tiers || {}).map(([k, t]) => opt(k, t, k === 'small')));
    setHtml(box, html`<div class="table-scroll"><table class="data-table reward-table donation-table">
        <thead><tr><th>登記時間</th><th>家長</th><th>班級</th><th>物資</th><th class="num">數量</th><th>交付方式</th><th>狀態</th><th>處理</th></tr></thead>
        <tbody>${html.join(d.donations.map((x) => html`
            <tr>
                <td>${fmtAt(x.createdAt)}</td>
                <td>${x.parentName || ''}${x.studentName ? html`<br><small>孩子：${x.studentName}</small>` : ''}</td>
                <td>${x.classLabel || ''}</td>
                <td>${x.itemName}${x.description ? html`<br><small>${x.description}</small>` : ''}</td>
                <td class="num">${x.quantity}${x.receivedQty !== null ? html`<br><small>實收 ${x.receivedQty}</small>` : ''}</td>
                <td>${x.deliveryLabel}</td>
                <td><span class="status-chip st-${DONATION_CHIP_ADMIN[x.status] || 'pending'}">${x.statusLabel}</span>
                    ${x.history.length ? html`<br><small>${html.join(x.history.slice(1).map((h) => html`${h.statusLabel}${h.byName ? `・${h.byName}` : ''}・${fmtAt(h.at)}${h.note ? `（${h.note}）` : ''}`), html`<br>`)}</small>` : ''}</td>
                <td class="donation-ops">${donationOps(x, tierOpts)}</td>
            </tr>`))}</tbody></table></div>`);
}

function donationOps(x, tierOpts) {
    if (x.status === 'pending') {
        return html`
            <label class="mini-label">實收數量 <input type="number" class="mini-input" min="1" max="1000" step="1" value="${x.quantity}" id="dq-${x.id}"></label>
            <input type="text" class="mini-text" maxlength="200" placeholder="備註；婉拒時寫原因" id="dn-${x.id}">
            <button class="small" data-action="receiveDonation" data-id="${x.id}" data-name="${x.itemName}">確認收到</button>
            <button class="small danger-btn" data-action="declineDonation" data-id="${x.id}" data-name="${x.itemName}">婉拒</button>`;
    }
    if (x.status === 'received') {
        return html`
            <input type="text" class="mini-text" maxlength="30" value="${x.itemName}" id="dp-${x.id}" aria-label="獎品名稱">
            <select id="dt-${x.id}" aria-label="等級">${tierOpts}</select>
            <label class="mini-label">權重 <input type="number" class="mini-input" min="1" step="1" value="10" id="dw-${x.id}"></label>
            <button class="small" data-action="stockDonation" data-id="${x.id}" data-qty="${x.receivedQty}">加入獎池</button>
            <input type="text" class="mini-text" maxlength="200" placeholder="婉拒的原因" id="dn-${x.id}">
            <button class="small danger-btn" data-action="declineDonation" data-id="${x.id}" data-name="${x.itemName}">婉拒</button>`;
    }
    return '';
}

async function receiveDonation(el) {
    const id = el.dataset.id;
    const qty = Number(($id(`dq-${id}`) || {}).value);
    const note = (($id(`dn-${id}`) || {}).value || '').trim();
    if (!Number.isInteger(qty) || qty < 1) return notify('請填實收數量（1 以上的整數）', false);
    if (!confirm(`確認已經收到「${el.dataset.name}」${qty} 份？\n會通知家長學校已收到。`)) return null;
    el.disabled = true;
    const d = await adminCall('PATCH', `/admin/donations/${encodeURIComponent(id)}`, { action: 'receive', receivedQty: qty, note });
    if (d) await loadAdminDonations(); else el.disabled = false;
    return null;
}

async function stockDonation(el) {
    const id = el.dataset.id;
    const name = (($id(`dp-${id}`) || {}).value || '').trim();
    const tier = ($id(`dt-${id}`) || {}).value;
    const weight = Number(($id(`dw-${id}`) || {}).value);
    if (!name) return notify('請填獎品名稱', false);
    if (!Number.isInteger(weight) || weight < 1) return notify('權重請填 1 以上的整數', false);
    if (!confirm(`把「${name}」× ${el.dataset.qty} 加入抽獎獎池？\n學生馬上就抽得到，也會通知家長。`)) return null;
    el.disabled = true;
    const d = await adminCall('PATCH', `/admin/donations/${encodeURIComponent(id)}`, { action: 'stock', name, tier, weight });
    if (d) await Promise.all([loadAdminDonations(), typeof loadLotteryPool === 'function' ? loadLotteryPool() : null]);
    else el.disabled = false;
    return null;
}

async function declineDonation(el) {
    const note = (($id(`dn-${el.dataset.id}`) || {}).value || '').trim();
    if (!note) return notify('婉拒要在旁邊的欄位寫原因，家長會看到', false);
    if (!confirm(`婉拒「${el.dataset.name}」？\n原因：${note}\n會通知家長。`)) return null;
    el.disabled = true;
    const d = await adminCall('PATCH', `/admin/donations/${encodeURIComponent(el.dataset.id)}`, { action: 'decline', note });
    if (d) await loadAdminDonations(); else el.disabled = false;
}

// ── 出缺席：學生請假、整班不吃午餐的日子（可以是未來）；團膳建議供應量依此扣人數 ──────────
// 一筆登記＝一位學生（或整班）＋一段日期。請假提早結束就取消再登記較短的日期。

const absState = { classId: null };
const shortDate = (s) => String(s || '').slice(5).replace('-', '/');
const absRange = (a) => (a.from === a.to ? shortDate(a.from) : `${shortDate(a.from)}–${shortDate(a.to)}`);
const absWho = (a) => (a.whole ? '全班' : `${a.seatNo || '--'} ${a.displayName}`);

async function loadAttendancePane() {
    await ensureClassList();
    const sel = $id('absClass');
    if (sel) {
        const keep = sel.value;
        setHtml(sel, html`${opt('', '選擇班級…')}${html.join(adminState.classes.map((c) => opt(c.classId, c.label)))}`);
        if (keep) sel.value = keep;
    }
    const t = todayStr();
    ['absFrom', 'absTo', 'absDate'].forEach((id) => { const el = $id(id); if (el && !el.value) el.value = t; });
    await Promise.all([loadAbsenceDay(), loadAbsenceUpcoming()]);
}

/** 選了班級：列出在籍學生給人勾。 */
async function absClassChanged() {
    const classId = ($id('absClass') || {}).value || '';
    absState.classId = classId || null;
    const box = $id('absStudents');
    if (!box) return;
    if (!classId) { setHtml(box, html`<p class="field-hint">先選班級</p>`); return; }
    setHtml(box, html`<p class="field-hint">載入名單中...</p>`);
    const d = await adminCall('GET', `/admin/classes/${encodeURIComponent(classId)}`, null, { quiet: true });
    if (absState.classId !== classId) return;
    const list = d ? d.students.filter((s) => s.isActive) : [];
    if (!list.length) {
        setHtml(box, html`<p class="field-hint">${d ? '這班沒有在籍的學生帳號；整班不吃請選「全班」。' : '載入失敗'}</p>`);
        return;
    }
    setHtml(box, html`<div class="abs-student-grid">${html.join(list.map((s) => html`
        <label class="abs-student"><input type="checkbox" value="${s.userId}"><span class="abs-seat">${s.seatNo || '--'}</span>${s.displayName}</label>`))}</div>`);
    absScopeChanged();
}

function absScopeChanged() {
    const whole = (document.querySelector('input[name="absScope"]:checked') || {}).value === 'class';
    const box = $id('absStudents');
    if (box) box.classList.toggle('hidden', whole);
}

/** 「從」改了而「到」比它早（或還沒填），把「到」拉到同一天。 */
function absFromChanged() {
    const from = $id('absFrom').value;
    const to = $id('absTo');
    if (from && (!to.value || to.value < from)) to.value = from;
}

async function createAbsence(el) {
    const result = $id('absResult');
    const say = (ok, text) => { result.className = 'verify-result ' + (ok ? 'ok' : 'error'); result.textContent = text; };
    const classId = $id('absClass').value;
    const from = $id('absFrom').value;
    const to = $id('absTo').value || from;
    const whole = (document.querySelector('input[name="absScope"]:checked') || {}).value === 'class';
    const reason = ($id('absReason').value || '').trim();
    if (!classId) return say(false, '請選班級');
    if (!from) return say(false, '請選日期');
    if (to < from) return say(false, '「到」不能早於「從」');
    const userIds = whole ? [] : [...document.querySelectorAll('#absStudents input[type="checkbox"]:checked')].map((c) => c.value);
    if (!whole && !userIds.length) return say(false, '請勾選缺席的學生，或選「全班」');
    if (whole) {
        const c = adminState.classes.find((x) => x.classId === classId);
        const range = from === to ? from : `${from} 到 ${to}`;
        if (!confirm(`登記 ${c ? c.label : classId} 全班 ${range} 都不在學校吃午餐？\n這幾天這班的團膳供應量會是 0。`)) return null;
    }
    el.disabled = true;
    const d = await adminCall('POST', '/admin/absences', { classId, from, to, wholeClass: whole, userIds, reason }, { quiet: true });
    el.disabled = false;
    if (!d) { say(false, '沒有登記成功，請看右下角的訊息'); return null; }
    say(true, '✅ ' + d.message);
    document.querySelectorAll('#absStudents input[type="checkbox"]').forEach((c) => { c.checked = false; });
    // 剛登記的日期直接顯示在「某天各班人數」
    const day = $id('absDate');
    if (day) day.value = from;
    await Promise.all([loadAbsenceDay(), loadAbsenceUpcoming()]);
    return null;
}

function absCancelBtn(a, classLabel) {
    const label = `${classLabel ? classLabel + ' ' : ''}${absWho(a)} ${absRange(a)}`;
    return html`<button class="link-btn" data-action="cancelAbsence" data-id="${a.id}" data-label="${label}">取消</button>`;
}

async function loadAbsenceDay() {
    const box = $id('absDayList');
    if (!box) return;
    const date = ($id('absDate') || {}).value || todayStr();
    setHtml(box, html`<p>載入中...</p>`);
    const d = await adminCall('GET', `/admin/absences?date=${encodeURIComponent(date)}`, null, { quiet: true });
    if (!d) { setHtml(box, html`<p>載入失敗</p>`); return; }
    if (!d.classes.length) { setHtml(box, html`<p class="empty-state">還沒有班級</p>`); return; }
    setHtml(box, html`<div class="table-scroll"><table class="data-table compact abs-table">
        <thead><tr><th>班級</th><th class="num">班級人數</th><th class="num">缺席</th><th class="num">供餐人數</th><th>缺席的人</th></tr></thead>
        <tbody>${html.join(d.classes.map((c) => html`
            <tr class="${c.included ? (c.absent ? 'has-absent' : '') : 'inactive'}">
                <td>${c.label}${c.included ? '' : html` <span class="badge badge-muted" title="不列在團膳建議供應量，全校合計也不算">不納入</span>`}</td>
                <td class="num">${c.enrolled}</td>
                <td class="num">${c.absent || ''}</td>
                <td class="num"><strong>${c.servings}</strong></td>
                <td>${html.join(c.absences.map((a) => html`<span class="abs-chip ${a.whole ? 'whole' : ''}">${absWho(a)}<small>${a.reason ? `${a.reason}・` : ''}${absRange(a)}</small>${absCancelBtn(a, c.label)}</span>`))}</td>
            </tr>`))}
            <tr class="total-row"><td>全校合計</td><td class="num">${d.totals.enrolled}</td><td class="num">${d.totals.absent || ''}</td><td class="num"><strong>${d.totals.servings}</strong></td><td></td></tr>
        </tbody></table></div>`);
}

async function loadAbsenceUpcoming() {
    const box = $id('absUpcomingList');
    if (!box) return;
    setHtml(box, html`<p>載入中...</p>`);
    const d = await adminCall('GET', '/admin/absences/upcoming', null, { quiet: true });
    if (!d) { setHtml(box, html`<p>載入失敗</p>`); return; }
    const dl = $id('absReasonList');
    if (dl && !dl.options.length) setHtml(dl, html.join((d.reasons || []).map((r) => html`<option value="${r}"></option>`)));
    if (!d.absences.length) { setHtml(box, html`<p class="empty-state">今天以後沒有缺席登記</p>`); return; }
    setHtml(box, html`<div class="table-scroll"><table class="data-table compact abs-upcoming">
        <thead><tr><th>日期</th><th>班級</th><th>誰</th><th>原因</th><th>登記的人</th><th></th></tr></thead>
        <tbody>${html.join(d.absences.map((a) => html`
            <tr>
                <td>${a.from === a.to ? a.from : html`${a.from}<br><small>到 ${a.to}</small>`}</td>
                <td>${a.classLabel}</td>
                <td>${a.whole ? html`<strong>全班</strong>` : absWho(a)}</td>
                <td>${a.reason || ''}</td>
                <td>${a.createdByName || ''}</td>
                <td>${absCancelBtn(a, a.classLabel)}</td>
            </tr>`))}</tbody></table></div>`);
}

async function cancelAbsence(el) {
    if (!confirm(`取消「${el.dataset.label}」的缺席登記？\n整段日期都會取消；只要縮短就取消後再登記一次。`)) return null;
    el.disabled = true;
    const d = await adminCall('DELETE', `/admin/absences/${encodeURIComponent(el.dataset.id)}`);
    if (!d) { el.disabled = false; return null; }
    await Promise.all([loadAbsenceDay(), loadAbsenceUpcoming()]);
    return null;
}

// ── 報表：Excel 匯出 ─────────────────────────────────────────────

function initExportDates() {
    const t = todayStr();
    const sup = $id('exportSupplyDate');
    if (sup && !sup.value) sup.value = t;
    const srv = $id('exportServingDate');
    if (srv && !srv.value) srv.value = t;
    const until = $id('exportPrefUntil');
    if (until && !until.value) until.value = t;
    const since = $id('exportPrefSince');
    if (since && !since.value) {
        const d = new Date();
        d.setDate(d.getDate() - 89);
        since.value = d.toLocaleDateString('sv');
    }
}

/** 下載後端產生的檔案：帶著登入憑證 fetch，再交給瀏覽器存檔。 */
async function downloadExport(path, resultId, fallbackName) {
    const result = $id(resultId);
    const say = (ok, text) => { if (result) { result.className = 'verify-result ' + (ok ? 'ok' : 'error'); result.textContent = text; } };
    say(true, '產生中…');
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}${path}`, { headers: { Authorization: `Bearer ${getValidIdToken()}` } }, 120000);
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            say(false, '⚠️ ' + (data.message || `匯出失敗（${res.status}）`));
            return;
        }
        const blob = await res.blob();
        const cd = res.headers.get('Content-Disposition') || '';
        const m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
        const name = m ? decodeURIComponent(m[1]) : fallbackName;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
        say(true, `✅ 已下載：${name}`);
    } catch (error) {
        say(false, '匯出失敗：' + (error.message || '請稍後再試'));
    }
}

function exportSupply() {
    const date = ($id('exportSupplyDate') || {}).value || todayStr();
    const week = (document.querySelector('input[name="exportSupplyRange"]:checked') || {}).value === 'week';
    const end = (() => { const t = new Date(`${date}T00:00:00`); t.setDate(t.getDate() + 6); return t.toLocaleDateString('sv'); })();
    return downloadExport(`/admin/export/supply?date=${encodeURIComponent(date)}&range=${week ? 'week' : 'day'}`, 'exportSupplyResult',
        week ? `團膳建議供應量_${date}至${end}.xlsx` : `團膳建議供應量_${date}.xlsx`);
}

/** 打菜志工表：給各班打菜志工的每人份量（匙數），班級範圍與人數同團膳建議供應量。 */
function exportServing() {
    const date = ($id('exportServingDate') || {}).value || todayStr();
    const week = (document.querySelector('input[name="exportServingRange"]:checked') || {}).value === 'week';
    const end = (() => { const t = new Date(`${date}T00:00:00`); t.setDate(t.getDate() + 6); return t.toLocaleDateString('sv'); })();
    return downloadExport(`/admin/export/serving?date=${encodeURIComponent(date)}&range=${week ? 'week' : 'day'}`, 'exportServingResult',
        week ? `打菜志工表_${date}至${end}.xlsx` : `打菜志工表_${date}.xlsx`);
}

// 團膳建議供應量要列哪些班：勾選的班納入（預設全部），存在每個班級上

async function loadSupplyScope() {
    const box = $id('supplyScopeList');
    if (!box) return;
    const d = await adminCall('GET', '/admin/supply-scope', null, { quiet: true });
    if (!d) { setHtml(box, html`<p class="field-hint">載入失敗</p>`); return; }
    if (!d.classes.length) { setHtml(box, html`<p class="field-hint">還沒有班級</p>`); return; }
    setHtml(box, html`<div class="abs-student-grid">${html.join(d.classes.map((c) => html`
        <label class="abs-student scope-class"><input type="checkbox" value="${c.classId}" ${c.included ? 'checked' : ''} data-change="supplyScopeCount"><span>${c.label}</span><small class="abs-seat">${c.enrolled} 人</small></label>`))}</div>`);
    supplyScopeCount();
}

function supplyScopeCount() {
    const boxes = [...document.querySelectorAll('#supplyScopeList input[type="checkbox"]')];
    const on = boxes.filter((b) => b.checked).length;
    const sum = $id('supplyScopeSummary');
    if (sum) sum.textContent = boxes.length ? `（${on === boxes.length ? '全部' : `${on}/${boxes.length} 班`}納入）` : '';
}

function supplyScopeAll(el) {
    const on = el.dataset.on === '1';
    document.querySelectorAll('#supplyScopeList input[type="checkbox"]').forEach((b) => { b.checked = on; });
    supplyScopeCount();
}

async function saveSupplyScope(el) {
    const ids = [...document.querySelectorAll('#supplyScopeList input[type="checkbox"]:checked')].map((b) => b.value);
    const result = $id('supplyScopeResult');
    if (!ids.length) { result.className = 'verify-result error'; result.textContent = '至少要納入一個班'; return; }
    el.disabled = true;
    const d = await adminCall('PUT', '/admin/supply-scope', { includedClassIds: ids }, { quiet: true });
    el.disabled = false;
    result.className = 'verify-result ' + (d ? 'ok' : 'error');
    result.textContent = d ? '✅ ' + d.message : '沒有儲存成功，請看右下角的訊息';
    if (d) await loadSupplyScope();
}

function exportPreferences() {
    const since = ($id('exportPrefSince') || {}).value || '';
    const until = ($id('exportPrefUntil') || {}).value || '';
    return downloadExport(`/admin/export/preferences?since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}`,
        'exportPrefResult', `菜色喜好統計_${since}_${until}.xlsx`);
}

// ── 公告：發布範圍從全系統到個人，可選含不含家長 ───────────────────

async function loadAdminNotices() {
    await ensureClassList();
    const grades = [...new Set(adminState.classes.map((c) => String(c.grade || '')).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, 'zh-Hant', { numeric: true }));
    const g = $id('noticeGrade');
    if (g) setHtml(g, html.join(grades.map((x) => opt(x, `${x} 年級`))));
    const c = $id('noticeClass');
    if (c) setHtml(c, html.join(adminState.classes.map((x) => opt(x.classId, x.label))));
    syncNoticeScope();
    const box = $id('adminNoticeList');
    if (!box) return;
    const d = await adminCall('GET', '/admin/notices', null, { quiet: true });
    if (!d) { setHtml(box, html`<p>載入失敗</p>`); return; }
    setHtml(box, d.notices.length ? html.join(d.notices.map((n) => html`
        <article class="notice-item admin-notice">
            <p class="notice-meta">${fmtAt(n.createdAt)}・發給 ${n.scopeLabel}${n.createdByName ? html`・${n.createdByName}` : ''}${n.kind === 'personal' ? '・個人通知' : ''}</p>
            <h4>${n.title}</h4>
            <p class="notice-body">${n.body}</p>
            <div class="card-actions"><button class="small danger-btn" data-action="deleteNotice" data-id="${n.id}" data-title="${n.title}">刪除</button></div>
        </article>`)) : html`<p class="empty-state">還沒有發布過公告</p>`);
}

/** 刪掉一則公告：所有收件人那邊同時消失。 */
async function deleteNotice(el) {
    if (!confirm(`確定刪除公告「${el.dataset.title}」？\n所有收到的人那邊會同時消失，無法復原。`)) return;
    el.disabled = true;
    if (await adminCall('DELETE', `/admin/notices/${encodeURIComponent(el.dataset.id)}`)) await loadAdminNotices();
    else el.disabled = false;
}

/** 範圍是年級、班級、個人時，才顯示對應的選單。 */
function syncNoticeScope() {
    const t = ($id('noticeScope') || {}).value;
    [['noticeGrade', 'grade'], ['noticeClass', 'class'], ['noticeAccount', 'user']].forEach(([id, type]) => {
        const el = $id(id);
        if (el) el.classList.toggle('hidden', t !== type);
    });
}

async function publishNotice() {
    const title = ($id('noticeTitleInput').value || '').trim();
    const body = ($id('noticeBodyInput').value || '').trim();
    const type = $id('noticeScope').value;
    const audience = ($id('noticeAudience') || {}).value || 'members';
    const result = $id('noticePublishResult');
    const say = (ok, msg) => { if (result) { result.className = 'verify-result ' + (ok ? 'ok' : 'error'); result.textContent = (ok ? '✅ ' : '⚠️ ') + msg; } };
    if (!title || !body) return say(false, '請填寫標題與內容');
    const scope = { type };
    let label = '全系統';
    if (type === 'grade') { scope.grade = $id('noticeGrade').value; label = `${scope.grade} 年級`; }
    if (type === 'class') { scope.classId = $id('noticeClass').value; label = ($id('noticeClass').selectedOptions[0] || {}).textContent || scope.classId; }
    if (type === 'user') {
        scope.account = ($id('noticeAccount').value || '').trim();
        if (!scope.account) return say(false, '請填寫要通知的帳號');
        label = scope.account;
    }
    const suffix = { members: '', both: '（含家長）', parents: '（只發家長）' }[audience] || '';
    if (!confirm(`確定發布給「${label}${suffix}」？發出後收件人馬上看得到。`)) return;
    const d = await adminCall('POST', '/admin/notices', { title, body, scope, audience }, { quiet: true });
    if (!d) return say(false, '發布失敗');
    say(true, d.message);
    $id('noticeTitleInput').value = '';
    $id('noticeBodyInput').value = '';
    await loadAdminNotices();
}

// ── 抽獎獎池 ────────────────────────────────────────────────────────

async function loadLotteryPool() {
    const box = $id('lotteryPoolList');
    if (!box) return;
    const d = await adminCall('GET', '/admin/lottery-prizes', null, { quiet: true });
    if (!d) { setHtml(box, html`<p>載入失敗</p>`); return; }
    if (!d.prizes.length) {
        setHtml(box, html`<p class="empty-state">⚠️ 獎池是空的：學生現在不能抽獎。用下面加入獎品。</p>`);
        return;
    }
    const tierOpts = (cur) => html.join(Object.entries(d.tiers).map(([k, v]) => opt(k, v, k === cur)));
    setHtml(box, html`${(d.available ? '' : html`<p class="dish-help">⚠️ 目前沒有抽得到的獎品（都停用或沒庫存），學生不能抽獎。</p>`)}<div class="table-scroll"><table class="data-table pool-table">
            <thead><tr><th>獎品</th><th>等級</th><th class="num">權重</th><th class="num">庫存</th><th class="num">機率</th><th>啟用</th><th></th></tr></thead>
            <tbody>${html.join(d.prizes.map((p) => {
                const id = p.id;
                return html`<tr class="${p.available ? '' : 'inactive'}">
                    <td><input type="text" id="pool-name-${id}" maxlength="30" value="${p.name}" aria-label="獎品名稱"></td>
                    <td><select id="pool-tier-${id}" aria-label="等級">${tierOpts(p.tier)}</select></td>
                    <td class="num"><input type="number" id="pool-weight-${id}" min="1" step="1" value="${Number(p.weight) || 1}" aria-label="權重"></td>
                    <td class="num"><input type="number" id="pool-stock-${id}" min="0" step="1" value="${p.stock === null || p.stock === undefined ? '' : Number(p.stock)}" placeholder="不限" aria-label="庫存"></td>
                    <td class="num">${p.available ? `${p.chancePct}%` : '—'}</td>
                    <td><input type="checkbox" id="pool-active-${id}" ${p.active !== false ? 'checked' : ''} aria-label="啟用"></td>
                    <td class="reward-actions">
                        <button class="small" data-action="savePoolPrize" data-id="${id}">儲存</button>
                        <button class="small danger-btn" data-action="deletePoolPrize" data-id="${id}" data-name="${p.name}">刪除</button>
                    </td>
                </tr>`;
            }))}</tbody></table></div>`);
}

const poolStock = (v) => (String(v).trim() === '' ? null : Number(v));

async function addPoolPrize() {
    const name = ($id('poolNewName').value || '').trim();
    if (!name) return notify('請填寫獎品名稱', false);
    const d = await adminCall('POST', '/admin/lottery-prizes', {
        name,
        tier: $id('poolNewTier').value,
        weight: Number($id('poolNewWeight').value),
        stock: poolStock($id('poolNewStock').value),
        active: true,
    });
    if (!d) return;
    $id('poolNewName').value = '';
    $id('poolNewStock').value = '';
    await loadLotteryPool();
}

async function savePoolPrize(el) {
    const id = el.dataset.id;
    const d = await adminCall('PATCH', `/admin/lottery-prizes/${encodeURIComponent(id)}`, {
        name: $id(`pool-name-${id}`).value,
        tier: $id(`pool-tier-${id}`).value,
        weight: Number($id(`pool-weight-${id}`).value),
        stock: poolStock($id(`pool-stock-${id}`).value),
        active: $id(`pool-active-${id}`).checked,
    });
    if (d) await loadLotteryPool();
}

async function deletePoolPrize(el) {
    if (!confirm(`確定把「${el.dataset.name}」移出獎池？已經抽中的紀錄不受影響。`)) return;
    const d = await adminCall('DELETE', `/admin/lottery-prizes/${encodeURIComponent(el.dataset.id)}`);
    if (d) await loadLotteryPool();
}

// ── 系統問題回報：標記處理階段 ──────────────────────────────────────

async function loadAdminReports() {
    const box = $id('adminReportList');
    if (!box) return;
    const filter = ($id('reportFilter') || {}).value || 'open';
    setHtml(box, html`<p>載入中...</p>`);
    const d = await adminCall('GET', `/admin/reports?status=${encodeURIComponent(filter)}`, null, { quiet: true });
    if (!d) { setHtml(box, html`<p>載入失敗</p>`); return; }
    const counts = Object.entries(d.statuses).map(([k, v]) => `${v} ${d.counts[k] || 0}`).join('・');
    const statusOptions = (cur) => html.join(Object.entries(d.statuses).map(([k, v]) => opt(k, v, k === cur)));
    setHtml(box, html`<p class="field-hint">${counts}</p>${(d.reports.length ? html.join(d.reports.map((r) => html`
        <article class="report-card">
            <p class="notice-meta"><span class="status-chip st-${r.status}">${r.statusLabel}</span>
                ${fmtAt(r.createdAt)}・${r.reporter.displayName}${r.reporter.account ? html`（${r.reporter.account}）` : ''}
                ・${ROLE_LABEL[r.reporter.role] || r.reporter.role}${r.reporter.classLabel ? html`・${r.reporter.classLabel}` : ''}
                ${r.page ? html`・在「${r.page}」` : ''}</p>
            <p class="report-text">${r.body}</p>
            <details class="report-history"><summary>處理歷程（${r.history.length}）</summary>
                <ul>${html.join(r.history.map((h) => html`<li>${fmtAt(h.at)}　${h.statusLabel}${h.byName ? html`　${h.byName}` : ''}${h.note ? html`：${h.note}` : ''}</li>`))}</ul>
                ${r.userAgent ? html`<p class="field-hint">裝置：${r.userAgent}</p>` : ''}
            </details>
            <div class="inline-form report-update">
                <select id="reportStatus-${r.id}" aria-label="處理階段">${statusOptions(r.status)}</select>
                <input type="text" id="reportNote-${r.id}" maxlength="500" placeholder="說明（回報的人看得到，選填）">
                <button class="small" data-action="updateReport" data-id="${r.id}">更新</button>
                <button class="small danger-btn" data-action="deleteReport" data-id="${r.id}">刪除</button>
            </div>
        </article>`)) : html`<p class="empty-state">沒有符合的回報</p>`)}`);
}

/** 刪掉一則問題回報（連同處理歷程）；回報的人那邊也看不到了。 */
async function deleteReport(el) {
    if (!confirm('確定刪除這則問題回報（連同處理歷程）？\n回報的人那邊也會看不到，無法復原。')) return;
    el.disabled = true;
    if (await adminCall('DELETE', `/admin/reports/${encodeURIComponent(el.dataset.id)}`)) await loadAdminReports();
    else el.disabled = false;
}

async function updateReport(el) {
    const id = el.dataset.id;
    const status = $id(`reportStatus-${id}`).value;
    const note = ($id(`reportNote-${id}`).value || '').trim();
    el.disabled = true;
    const d = await adminCall('PATCH', `/admin/reports/${encodeURIComponent(id)}`, { status, note });
    if (d) await loadAdminReports(); else el.disabled = false;
}

Object.assign(ACTION_HANDLERS, {
    adminTab: (el) => adminTab(el),
    loadAdminRewards: (el) => loadAdminRewards(el),
    fulfillReward: (el) => fulfillReward(el),
    cancelReward: (el) => cancelReward(el),
    loadAdminDonations: (el) => loadAdminDonations(el),
    receiveDonation: (el) => receiveDonation(el),
    stockDonation: (el) => stockDonation(el),
    declineDonation: (el) => declineDonation(el),
    exportSupply: () => exportSupply(),
    exportServing: () => exportServing(),
    supplyScopeCount: () => supplyScopeCount(),
    supplyScopeAll: (el) => supplyScopeAll(el),
    saveSupplyScope: (el) => saveSupplyScope(el),
    absClassChanged: () => absClassChanged(),
    absScopeChanged: () => absScopeChanged(),
    absFromChanged: () => absFromChanged(),
    createAbsence: (el) => createAbsence(el),
    loadAbsenceDay: () => loadAbsenceDay(),
    cancelAbsence: (el) => cancelAbsence(el),
    exportPreferences: () => exportPreferences(),
    syncNoticeScope: () => syncNoticeScope(),
    publishNotice: () => publishNotice(),
    loadAdminReports: () => loadAdminReports(),
    addPoolPrize: () => addPoolPrize(),
    savePoolPrize: (el) => savePoolPrize(el),
    deletePoolPrize: (el) => deletePoolPrize(el),
    updateReport: (el) => updateReport(el),
    deleteReport: (el) => deleteReport(el),
    deleteNotice: (el) => deleteNotice(el),
    openClassFromOverview: (el) => openClassFromOverview(el),
    selectClass: (el) => selectClass(el),
    filterClassPicker: () => filterClassPicker(),
    toggleNewClass: () => toggleNewClass(),
    createClass: () => createClass(),
    changeClassDate: (el) => changeClassDate(el),
    toggleClassEdit: () => toggleClassEdit(),
    saveClassEdit: () => saveClassEdit(),
    deleteClass: () => deleteClass(),
    closeDeleteDialog: () => closeDeleteDialog(),
    purgePreview: () => purgePreview(),
    confirmDelete: () => confirmDelete(),
    setClassTeacher: () => setClassTeacher(),
    clearClassTeacher: () => clearClassTeacher(),
    setClassLeader: () => setClassLeader(),
    clearClassLeader: () => clearClassLeader(),
    addStudentToClass: () => addStudentToClass(),
    quickPlate: (el) => quickPlate(el),
    adminWeighScale: () => adminWeighScale(),
    adminWeighManual: () => adminWeighManual(),
    adminWeighEmptied: () => adminWeighEmptied(),
    adminResetWeigh: () => adminResetWeigh(),
    searchUsers: () => searchUsers(),
    userPage: (el) => userPage(el),
    toggleNewUser: () => toggleNewUser(),
    syncNewUserFields: () => syncNewUserFields(),
    createUserByAdmin: () => createUserByAdmin(),
    openUser: (el) => openUser(el),
    closeUserDrawer: () => closeUserDrawer(),
    saveUserBasics: () => saveUserBasics(),
    resetUserPassword: () => resetUserPassword(),
    toggleDrawerUserActive: (el) => toggleDrawerUserActive(el),
    deleteDrawerUser: () => deleteDrawerUser(),
    adjustUserCoins: () => adjustUserCoins(),
    drawerPlate: (el) => drawerPlate(el),
    addPlateResult: () => addPlateResult(),
    drawerSetLeader: () => drawerSetLeader(),
    drawerClearLeader: () => drawerClearLeader(),
    bindParentStudent: () => bindParentStudent(),
    unbindParentStudent: () => unbindParentStudent(),
    drawerSetHomeroom: () => drawerSetHomeroom(),
    runConsistency: () => runConsistency(),
    fixConsistency: (el) => fixConsistency(el),
    checkBalances: () => checkBalances(),
    fixBalances: () => fixBalances(),
});
