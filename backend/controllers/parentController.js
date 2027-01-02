/**
 * 家長功能：每日簽到、查看孩子的午餐狀況。
 *
 * 簽到規則（使用者指定）：
 *  · 每位家長**每日一次**（doc id = `日期_家長id`，重複簽到不會重複發幣）
 *  · 獎勵記在**綁定的學生帳上**（家長自己沒有幣系統），給幾個在管理員面板調整（parent.signInReward，預設 1）
 *
 * 孩子「今天吃得怎麼樣」以孩子拍的餐盤結果為準（見 plateController）。
 *
 * 家長簽到時寫的話，孩子看得到（使用者指定，2026-12-27）：學生首頁的「家長的話」，
 * GET /api/user/parent-messages。只給 visibleToChild 為 true 的紀錄：這個功能上線前寫的話，
 * 家長寫的時候不知道孩子會看到，所以不給。
 */
const { db, admin } = require('../config/firebase');
const { COL, ids, ROLES } = require('../config/schema');
const { getSettings } = require('../lib/settings');
const { today, isYmd, daysAgo } = require('../lib/dates');
const { applyInTx } = require('../lib/coins');
const plates = require('../lib/plates');
const { recentOf, summarizeRecent } = require('./plateController');
const { classLabel, boundStudentOf } = require('../lib/roster');

const serverTime = () => admin.firestore.FieldValue.serverTimestamp();
const bad = (res, status, message, extra = {}) => res.status(status).json({ success: false, message, ...extra });

/** 綁定的孩子（兩邊都對得上才算，見 lib/roster.js 的 boundStudentOf）。 */
const loadBoundStudent = (req) => boundStudentOf(req.user);

/**
 * 評論的長度限制。
 *
 * 下限不是刁難，是為了讓這個欄位真的有內容——沒有下限的話，
 * 想快點拿幣的人會直接打一個句號。上限則是避免有人把整篇文章貼進資料庫。
 */
const COMMENT_MIN = 5;
const COMMENT_MAX = 200;

/** 清掉前後空白與連續空白行，再判斷長度。 */
function normalizeComment(raw) {
  return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
}

/** 目前家長簽到給幾個幣（管理員面板可調）。 */
async function signInReward() {
  const s = await getSettings();
  const n = Math.round(Number(s.parent && s.parent.signInReward));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** POST /api/parent/sign-in — 家長簽到 → 綁定學生得到 ESG 幣（數量見 signInReward），每日一次。 */
const parentSignIn = async (req, res) => {
  try {
    if (req.user.role !== ROLES.PARENT) {
      return bad(res, 403, '僅家長身份可簽到');
    }

    // 先擋評論再查資料庫：驗證失敗就不必白跑一次查詢
    const comment = normalizeComment(req.body && req.body.comment);
    if (!comment) {
      return bad(res, 400, '請先寫下今天想對孩子午餐說的話，才能完成簽到');
    }
    if (comment.length < COMMENT_MIN) {
      return bad(res, 400, `評論太短了，請至少寫 ${COMMENT_MIN} 個字`);
    }
    if (comment.length > COMMENT_MAX) {
      return bad(res, 400, `評論請控制在 ${COMMENT_MAX} 字以內（目前 ${comment.length} 字）`);
    }

    const student = await loadBoundStudent(req);
    if (!student) {
      return bad(res, 400, '此家長帳號尚未綁定學生，請重新註冊或聯絡老師');
    }

    const date = today();
    const ref = db.collection(COL.parentSignIns).doc(ids.parentSignIn(date, req.user.uid));
    const studentRef = db.collection(COL.users).doc(student.id);
    const amount = await signInReward();

    // 簽到紀錄與發幣在同一個 transaction：兩個分頁同時按也只會有一筆成功，
    // 也不會出現「有簽到紀錄但幣沒發」或反過來的情況
    const result = await db.runTransaction(async (tx) => {
      const [existing, studentSnap] = await Promise.all([tx.get(ref), tx.get(studentRef)]);
      if (existing.exists) return { already: true, comment: existing.data().comment || null };
      // 交易內再確認一次綁定：兩邊都對得上、學生仍在籍，才替他加幣
      const s = studentSnap.exists ? studentSnap.data() : null;
      if (!s || s.role !== ROLES.STUDENT || s.isActive === false || s.parentUserId !== req.user.uid) {
        throw Object.assign(new Error('綁定已經失效，請聯絡學校'), { status: 409 });
      }
      const reward = applyInTx(tx, {
        userRef: studentRef,
        user: studentSnap.data(),
        delta: amount,
        source: 'parent',
        reason: `家長簽到（${req.user.displayName}）`,
        refType: 'parent_sign_in',
        refId: ref.id,
        date,
      });
      tx.set(ref, {
        date,
        parentId: req.user.uid,
        parentName: req.user.displayName,
        studentId: student.id,
        studentName: student.displayName || '',
        classId: student.classId || null,
        schoolId: student.schoolId || null,
        comment,
        commentAt: serverTime(),
        visibleToChild: true,          // 這句話會出現在孩子的首頁（見檔頭）
        coinAwarded: reward > 0,
        rewardToStudent: reward,
        signedInAt: serverTime(),
      });
      return { already: false, reward };
    });

    if (result.already) {
      return res.status(200).json({
        success: true,
        alreadySignedIn: true,
        message: '今天已經簽到過了，明天再來關心孩子的午餐吧',
        date,
        student: { displayName: student.displayName, className: student.className },
        comment: result.comment,
        reward: 0,
      });
    }
    const { reward } = result;

    return res.status(201).json({
      success: true,
      alreadySignedIn: false,
      message: reward > 0 ? `簽到成功！已為 ${student.displayName} 加 ${reward} 個 ESG 幣` : '簽到成功！',
      date,
      student: { displayName: student.displayName, className: student.className },
      comment,
      reward,
    });
  } catch (error) {
    console.error('家長簽到失敗:', error);
    return bad(res, error.status || 500, error.message || '家長簽到失敗');
  }
};

/**
 * GET /api/parent/child-status?range=week|month
 * 家長關心孩子午餐狀況：今天的餐盤結果、孩子的幣、今天全班剩了什麼、近期紀錄與簽到。
 */
const getChildStatus = async (req, res) => {
  try {
    if (req.user.role !== ROLES.PARENT) return bad(res, 403, '僅家長身份可查看');
    const student = await loadBoundStudent(req);
    if (!student) return bad(res, 400, '此家長帳號尚未綁定學生');

    const date = isYmd(req.query.date) ? req.query.date : today();
    const days = String(req.query.range || 'week').includes('month') ? 30 : 7;
    const since = daysAgo(days - 1);

    const [todaySnap, recent, signInSnap, leftoverSnap, reward] = await Promise.all([
      plates.scanRef(student.id, date).get(),
      recentOf(student.id, days),
      db.collection(COL.parentSignIns)
        .where('studentId', '==', student.id)
        .orderBy('date', 'desc')
        .limit(days)
        .get(),
      student.classId
        ? db.collection(COL.dishLeftovers).where('classId', '==', student.classId).where('date', '==', date).get()
        : Promise.resolve({ docs: [] }),
      signInReward(),
    ]);

    // 今天全班剩多少（現在是所有菜色合併稱重的一筆，slot = all；以前的資料是各菜一筆）
    const classDishes = leftoverSnap.docs.map((d) => {
      const x = d.data();
      return {
        slot: x.slot || null,
        dishName: x.dishName,
        category: x.category,
        remainingPct: Math.round(Number(x.remainingRatio || 0) * 100),
        leftoverG: Math.round(Number(x.leftoverG || 0)),
      };
    });

    return res.status(200).json({
      success: true,
      date,
      child: {
        displayName: student.displayName,
        grade: student.grade,
        className: student.className,
        classLabel: student.className ? classLabel(student.grade, student.className) : null,
        seatNo: student.seatNo,
        coins: { ESG: Number(student.esgCoin || 0) },
      },
      todayPlate: todaySnap.exists ? plates.present(todaySnap.id, todaySnap.data()) : null,
      recentPlates: recent,
      classDishesToday: classDishes,
      stats: {
        range: `${days}d`,
        ...summarizeRecent(recent, days),
        mySignIns: signInSnap.docs.filter((d) => d.data().date >= since && d.data().parentId === req.user.uid).length,
      },
      signedInToday: signInSnap.docs.some((d) => d.data().date === date && d.data().parentId === req.user.uid),
      signInReward: reward,
    });
  } catch (error) {
    console.error('取得孩子狀況失敗:', error);
    return bad(res, error.status || 500, error.message || '取得孩子狀況失敗');
  }
};

/** 孩子首頁看得到最近幾天的家長的話；更早的在「歷史」裡。 */
const MESSAGE_DAYS = 7;
/** 「歷史」一次給幾筆（再往前按「看更早的」）。 */
const MESSAGE_PAGE = 50;

/** 這一筆可不可以給孩子看：這個功能上線前寫的話（沒有 visibleToChild）家長不知道孩子會看到，不給。 */
const childCanSee = (x) => x.visibleToChild === true && Boolean(x.comment);
const messageForChild = (x) => ({ date: x.date, parentName: x.parentName || '', comment: x.comment });

/**
 * GET /api/user/parent-messages — 學生：家長簽到時寫給我的話（新的在前）。
 *   不帶參數        首頁用：最近 7 天，hasHistory 表示「歷史」裡有東西可看
 *   ?all=1          歷史：全部，一次 50 筆；還有更早的就回 older（日期）
 *   ?all=1&until=…  歷史的下一頁：把上一頁的 older 帶回來（含那一天）
 * 其他身分回空的清單（管理員也會通過 requireRole，但他沒有家長）。
 */
const getMessagesForChild = async (req, res) => {
  try {
    if (req.user.role !== ROLES.STUDENT) return res.status(200).json({ success: true, days: MESSAGE_DAYS, messages: [] });
    // 跟家長的 child-status 同一個索引（studentId + date desc）
    let query = db.collection(COL.parentSignIns)
      .where('studentId', '==', req.user.uid)
      .orderBy('date', 'desc');

    if (req.query.all === '1') {
      if (req.query.until !== undefined) {
        if (!isYmd(req.query.until)) return bad(res, 400, '日期格式不正確');
        query = query.where('date', '<=', req.query.until);
      }
      const docs = (await query.limit(MESSAGE_PAGE).get()).docs.map((d) => d.data());
      // 整頁都滿，可能還有更早的：最後那一天留到下一頁，同一天有兩筆（換過家長）才不會漏掉一筆
      const older = docs.length === MESSAGE_PAGE ? docs[docs.length - 1].date : null;
      const messages = docs.filter((x) => childCanSee(x) && (!older || x.date > older)).map(messageForChild);
      return res.status(200).json({ success: true, today: today(), messages, older });
    }

    const since = daysAgo(MESSAGE_DAYS - 1);
    const seen = (await query.limit(MESSAGE_DAYS * 2).get()).docs.map((d) => d.data()).filter(childCanSee);
    return res.status(200).json({
      success: true, days: MESSAGE_DAYS, today: today(),
      messages: seen.filter((x) => x.date >= since).map(messageForChild),
      hasHistory: seen.length > 0,
    });
  } catch (error) {
    console.error('取得家長的話失敗:', error);
    return bad(res, 500, '取得家長的話失敗');
  }
};

module.exports = { parentSignIn, getChildStatus, getMessagesForChild, loadBoundStudent };
