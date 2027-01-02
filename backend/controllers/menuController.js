/**
 * 今日菜單（唯讀）＋ 依個人體位的建議攝取熱量。
 *
 * 首頁右欄要顯示「你今天建議吃多少」，而建議值取決於體位分類，
 * 分類又取決於年齡與性別——這些都是不該送到瀏覽器再算的資料：
 *   · 判定邏輯放前端，改表格就得改前端、還會被使用者改
 *   · 年齡、性別、身高體重是個資，沒必要為了算一個數字就整包下發
 * 因此這支端點只回「結論」：體位分類、建議熱量、判定依據。
 * BMI 本人看得到（那是他自己的資料），但別人的看不到。
 */
const { db } = require('../config/firebase');
const { COL, MENU_SLOTS, SLOT_LABEL, ROLES } = require('../config/schema');
const { today, isYmd } = require('../lib/dates');
const { getSettings } = require('../lib/settings');
const { intakeAdvice, referenceTable, UNDERWEIGHT, NORMAL, OVERWEIGHT } = require('../lib/bmi');
const { servingPlan, studentServing, NO_DATA } = require('../lib/serving');
const { getDayMenu } = require('../lib/dailyMenu');
const { boundStudentOf, classLabel } = require('../lib/roster');
const { absencesOn, headcounts } = require('../lib/attendance');

const bad = (res, status, message, extra = {}) =>
  res.status(status).json({ success: false, message, ...extra });

/**
 * GET /api/menu/today?date=YYYY-MM-DD
 *
 * 回傳當日菜單與（若查得到體位）建議攝取熱量。
 * 沒有菜單不是錯誤：段考、校外教學本來就沒有供餐，
 * 回 200 搭配 served:false，前端才能顯示「今天不供餐」而不是跳錯誤。
 */
const getTodayMenu = async (req, res) => {
  try {
    const date = isYmd(req.query.date) ? req.query.date : today();

    const menu = await getDayMenu(date);

    const intake = await adviceFor(req);

    // 每道菜建議打多少：主食固定公克、其他幾匙，兩道副菜依體位增減半匙（見 lib/serving.js）。
    // 沒有體位資料（老師、管理員、沒填身高體重的學生）就照一般份量
    const settings = await getSettings();
    const serving = settings.serving || {};
    const plan = servingPlan(menu.dishes || [], {
      category: intake.category || null,
      scoopG: serving.scoopG,
      stapleG: serving.stapleG,
    });

    return res.status(200).json({
      success: true,
      date,
      served: menu.served,
      note: menu.note,
      dishes: plan.dishes,
      serving: plan.summary,
      intake,
    });
  } catch (error) {
    console.error('取得今日菜單失敗:', error);
    return bad(res, 500, error.message || '取得今日菜單失敗');
  }
};

/**
 * 建議熱量是給「要吃這一餐的人」看的。
 *  · 學生（含午餐長）→ 用自己的體位（req.userDoc 已經是本人的資料，不必再讀一次）
 *  · 家長         → 用綁定學生的體位（家長看的是孩子該吃多少）
 *  · 教師/管理員/技術員 → 不給個人建議，只回基準值供參考
 */
async function adviceFor(req) {
  const user = req.user;
  const settings = await getSettings();
  const intake = settings.intake || {};
  const base = {
    normalKcal: Number(intake.normalKcal) || null,
    adjustKcal: Number(intake.adjustKcal) || 0,
    reference: referenceTable(),         // 「12 歲 BMI 標準表」要顯示的界線
  };
  const none = (source) => ({ ...base, bmi: null, category: null, kcal: null, source });

  const isSelf = user.role === ROLES.STUDENT;
  if (!isSelf && user.role !== ROLES.PARENT) return none('not_applicable');

  let target = req.userDoc;
  let forName = null;

  if (user.role === ROLES.PARENT) {
    // 兩邊都對得上的綁定才給（見 lib/roster.js 的 boundStudentOf）
    target = await boundStudentOf(user);
    if (!target) return none('no_binding');
    forName = target.displayName || null;
  }

  if (!target) return none('no_data');

  return {
    ...base,
    ...intakeAdvice({
      bmi: target.bmi,
      heightCm: target.heightCm,
      weightKg: target.weightKg,
      age: target.age,
      gender: target.gender,
    }, settings),
    // 家長看的是孩子的數字，介面要講清楚是誰的
    forName,
  };
}

/**
 * GET /api/menu/serving-sheet?date=YYYY-MM-DD（預設今天）
 * 打菜志工表：本班今天每位同學每道菜打多少（飯匙、匙、碗），加上全班合計與各體位人數。
 * 本班午餐長、導師看自己的班；管理員用 classId 指定（middleware/auth.js 的 requireRecorder）。
 *
 * 人數跟團膳建議供應量同一套（lib/attendance.js），份量同今日菜單（lib/serving.js 的 studentServing）。
 * 使用者指定要逐人列出（2026-12-28）：這張表有座號、姓名與每人份量，副菜的多寡看得出誰過輕、誰過重，
 * 所以只給本班的午餐長、導師、管理員（requireRecorder），不給一般學生。不回 BMI、身高體重本身。
 */
const getServingSheet = async (req, res) => {
  try {
    const date = isYmd(req.query.date) ? req.query.date : today();
    const classId = req.classId;
    const [menu, settings, classSnap, membersSnap, absences] = await Promise.all([
      getDayMenu(date),
      getSettings(),
      db.collection(COL.classes).doc(classId).get(),
      db.collection(COL.users).where('classId', '==', classId)
        .select('role', 'isActive', 'seatNo', 'displayName', 'bmi', 'heightCm', 'weightKg', 'age', 'gender').get(),
      absencesOn(date),
    ]);
    if (!classSnap.exists) return bad(res, 404, '查無此班級');
    const klass = { id: classId, ...classSnap.data() };
    const students = membersSnap.docs.filter((d) => d.data().role === ROLES.STUDENT)
      .map((d) => ({ id: d.id, classId, ...d.data() }));
    const head = headcounts([klass], students, absences).get(classId);
    const serving = settings.serving || {};
    const opts = { scoopG: serving.scoopG, stapleG: serving.stapleG };
    const plan = servingPlan([], opts).summary;

    const base = {
      success: true,
      date,
      classLabel: classLabel(klass.grade, klass.name) || classId,
      enrolled: head.enrolled,
      absent: head.absent,
      servings: head.servings,
      wholeAbsent: head.whole ? { reason: head.whole.reason || '' } : null,
      rule: { scoopG: plan.scoopG, stapleG: plan.stapleG, bowlG: plan.bowlG },
    };
    if (!menu.served || !menu.dishes.length) {
      return res.status(200).json({ ...base, served: false, note: menu.note || '', dishes: [], students: [] });
    }
    const dishes = menu.dishes.filter((d) => MENU_SLOTS.includes(d.slot));
    const sheet = studentServing(dishes, students, head, settings, opts);
    const g = sheet.groups;
    return res.status(200).json({
      ...base,
      served: true,
      note: menu.note || '',
      // 有來吃的人各體位幾人（加起來等於供餐人數；沒有帳號、沒有身高體重的算「無體位資料」）
      counts: { standard: g[NORMAL], underweight: g[UNDERWEIGHT], overweight: g[OVERWEIGHT], noData: g[NO_DATA] },
      dishes: sheet.dishes.map((d) => ({
        ...d,
        label: SLOT_LABEL[d.slot] || d.slot,
        standard: sheet.standard[d.slot],
        total: sheet.totals[d.slot],
      })),
      students: sheet.rows,
      extra: sheet.extra,
    });
  } catch (error) {
    console.error('取得打菜志工表失敗:', error);
    return bad(res, 500, '取得打菜志工表失敗');
  }
};

module.exports = { getTodayMenu, getServingSheet };
